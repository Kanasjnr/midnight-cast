// Recorded RPC, indexer and proof-server responses: how requests are keyed,
// replayed and compared by shape.

import { NoDeprecatedCustomRule, buildSchema, parse, validate } from "graphql";
import { DUST_SUBSCRIPTION, UNSHIELDED_SUBSCRIPTION } from "../src/clients/indexer.js";

export interface Exchange {
  key: string;
  status: number;
  contentType: string;
  body: string;
}

export interface DustRecording {
  variables: Record<string, unknown>;
  payloads: unknown[];
}

export interface FixtureFile {
  network: string;
  recordedAt: string;
  /** Inputs the replayed commands use, found on the live network when recording. */
  inputs: {
    txHash: string;
    blockHeight: number;
    dustEventId: number;
    /** Absent when no recent block had a contract action to record. */
    contractAddress?: string;
    /** A well-formed reward address; whether it's registered doesn't matter, only the response shape. */
    rewardAddress: string;
  };
  exchanges: Exchange[];
  dust: DustRecording;
}

function normalizeQuery(query: string): string {
  return query.replace(/\s+/g, " ").trim();
}

/** What a request asks for, independent of host, headers and retries. */
export function exchangeKey(url: string, body: string | undefined, proofServer?: string): string {
  if (proofServer && url.startsWith(proofServer.replace(/\/+$/, ""))) {
    return `proof-server GET ${new URL(url).pathname}`;
  }
  const request = JSON.parse(body ?? "{}") as { method?: string; params?: unknown; query?: string; variables?: unknown };
  if (request.method) return `rpc ${request.method} ${JSON.stringify(request.params ?? [])}`;
  if (request.query) return `indexer ${normalizeQuery(request.query)} ${JSON.stringify(request.variables ?? {})}`;
  return `unknown ${url}`;
}

function bodyText(body: unknown): string | undefined {
  return typeof body === "string" ? body : undefined;
}

/** The GraphQL query in an indexer exchange key, without its trailing variables JSON. */
export function indexerQuery(key: string): string {
  const request = key.slice("indexer ".length);
  for (let at = request.lastIndexOf(" {"); at > 0; at = request.lastIndexOf(" {", at - 1)) {
    try {
      JSON.parse(request.slice(at + 1));
      return request.slice(0, at);
    } catch {
      // Not the variables yet: keep looking further left.
    }
  }
  return request;
}

export function recordingFetch(
  realFetch: typeof fetch,
  proofServer: string | undefined,
  exchanges: Map<string, Exchange>,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const response = await realFetch(input, init);
    const body = await response.clone().text();
    const key = exchangeKey(url, bodyText(init?.body), proofServer);
    if (exchanges.get(key)?.status === 200 && response.status !== 200) return response;
    exchanges.set(key, {
      key,
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      body,
    });
    return response;
  }) as typeof fetch;
}

export function replayFetch(fixture: FixtureFile, proofServer: string | undefined): typeof fetch {
  const byKey = new Map(fixture.exchanges.map((e) => [e.key, e]));
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const key = exchangeKey(url, bodyText(init?.body), proofServer);
    const exchange = byKey.get(key);
    if (!exchange) {
      throw new Error(`No recorded response for ${key}; run npm run fixtures to record it`);
    }
    return new Response(exchange.body, { status: exchange.status, headers: { "content-type": exchange.contentType } });
  }) as typeof fetch;
}

/** Keys and value types, not values: `{"a":[{"b":1}]}` -> `{a:[{b:number}]}`. */
export function shapeOf(value: unknown): unknown {
  if (value === null) return "null";
  if (Array.isArray(value)) return value.length ? [shapeOf(value[0])] : [];
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, v]) => [key, shapeOf(v)]),
    );
  }
  return typeof value;
}

function parsedBody(exchange: Exchange): unknown {
  try {
    return JSON.parse(exchange.body);
  } catch {
    return exchange.body.length ? "text" : "empty";
  }
}

export interface ShapeDrift {
  key: string;
  change: "missing" | "new" | "shape" | "status" | "unavailable";
  recorded?: string;
  live?: string;
}

export interface ShapeComparison {
  drift: ShapeDrift[];
  /** Paths one side had as null or an empty list, so their shape couldn't be compared this time. */
  unverified: string[];
}

function compatible(recorded: unknown, live: unknown, path: string, unverified: string[]): boolean {
  if (recorded === "null" || live === "null") {
    if (recorded !== live) unverified.push(`${path} (${recorded === "null" ? "recorded" : "live"} null)`);
    return true;
  }
  if (Array.isArray(recorded) && Array.isArray(live)) {
    if (!recorded.length || !live.length) {
      if (recorded.length !== live.length) unverified.push(`${path}[] (${recorded.length ? "live" : "recorded"} empty)`);
      return true;
    }
    return compatible(recorded[0], live[0], `${path}[]`, unverified);
  }
  if (typeof recorded === "object" && typeof live === "object" && recorded && live) {
    const a = recorded as Record<string, unknown>;
    const b = live as Record<string, unknown>;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((k) => k in a && k in b && compatible(a[k], b[k], `${path}.${k}`, unverified));
  }
  return recorded === live;
}

// Heights and hashes differ between recordings; the request kind doesn't.
function requestKind(key: string): string {
  return key
    .replace(/"(0x)?[0-9a-f]{16,}"/gi, '"0x"')
    .replace(/"0x[0-9a-f]+"/gi, '"0x"')
    .replace(/\b\d+\b/g, "#");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const contractActionTypes = new Set<unknown>(["ContractDeploy", "ContractCall", "ContractUpdate"]);

function comparisonBodies(key: string, recorded: unknown, live: unknown): [unknown, unknown] {
  if (!key.startsWith("indexer query ContractLookup(")) return [recorded, live];
  const before = asRecord(recorded);
  const after = asRecord(live);
  const beforeData = asRecord(before?.data);
  const afterData = asRecord(after?.data);
  const beforeAction = asRecord(beforeData?.contractAction);
  const afterAction = asRecord(afterData?.contractAction);
  if (
    !beforeAction || !afterAction ||
    beforeAction.__typename === afterAction.__typename ||
    !contractActionTypes.has(beforeAction.__typename) || !contractActionTypes.has(afterAction.__typename)
  ) return [recorded, live];

  // ContractLookup selects these two fields only for ContractCall. Compare all the
  // other fields across variants, and keep the full comparison within a variant.
  const shared = (action: Record<string, unknown>) => {
    const { entryPoint: _entryPoint, deploy: _deploy, ...common } = action;
    return common;
  };
  return [
    { ...before, data: { ...beforeData, contractAction: shared(beforeAction) } },
    { ...after, data: { ...afterData, contractAction: shared(afterAction) } },
  ];
}

export function compareShapes(recorded: Exchange[], live: Exchange[]): ShapeComparison {
  const liveByKey = new Map(live.map((e) => [requestKind(e.key), e]));
  const recordedKeys = new Set(recorded.map((e) => requestKind(e.key)));
  const drift: ShapeDrift[] = [];
  const unverified: string[] = [];
  for (const before of recorded) {
    const after = liveByKey.get(requestKind(before.key));
    if (!after) {
      drift.push({ key: before.key, change: "missing" });
    } else if (before.status !== after.status) {
      const change = after.status >= 500 ? "unavailable" : "status";
      drift.push({ key: before.key, change, recorded: String(before.status), live: String(after.status) });
    } else {
      const [recordedBody, liveBody] = comparisonBodies(before.key, parsedBody(before), parsedBody(after));
      const a = shapeOf(recordedBody);
      const b = shapeOf(liveBody);
      const paths: string[] = [];
      if (compatible(a, b, "", paths)) {
        unverified.push(...paths.map((path) => `${before.key.slice(0, 60)}: ${path}`));
      } else {
        drift.push({ key: before.key, change: "shape", recorded: JSON.stringify(a), live: JSON.stringify(b) });
      }
    }
  }
  for (const after of live) {
    if (!recordedKeys.has(requestKind(after.key))) drift.push({ key: after.key, change: "new" });
  }
  return { drift, unverified };
}

/** Every GraphQL document midnight-cast sends: the recorded queries, and the subscriptions, which aren't exchanges. */
export function indexerDocuments(exchanges: Exchange[]): string[] {
  const queries = exchanges.filter((e) => e.key.startsWith("indexer ")).map((e) => indexerQuery(e.key));
  return [...queries, DUST_SUBSCRIPTION, UNSHIELDED_SUBSCRIPTION];
}

/** What the queries use that the schema marks deprecated, with the schema's reason, once each. */
export function deprecatedUses(schemaText: string, queries: string[]): string[] {
  const schema = buildSchema(schemaText);
  const messages = queries.flatMap((query) => validate(schema, parse(query), [NoDeprecatedCustomRule]).map((e) => e.message));
  return [...new Set(messages)];
}

/** DUST subscription payloads as exchanges, so they're compared like any response. */
export function dustExchanges(dust: { payloads: unknown[] }): Exchange[] {
  return dust.payloads.slice(0, 1).map((payload) => ({
    key: "dust subscription next",
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(payload),
  }));
}
