// Live network drift check: compares what a Midnight network is actually
// running against the support matrix bundled in midnight-cast and the matrix
// Midnight publishes upstream.
//
//   tsx scripts/live-check.ts <network> [--out <dir>] [--attempts <n>] [--delay-ms <ms>]
//

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { release, type } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { chainGetHeader, parseBlockNumber } from "../src/clients/rpc.js";
import type { HealthReport, HealthUnreachable } from "../src/commands/health.js";
import { resolveNetwork } from "../src/config.js";
import { isBlockfrostUrl, isProjectIdEnv, takeProjectId } from "../src/lib/blockfrost.js";
import {
  UNOBSERVABLE,
  UPSTREAM_MATRIX_URL,
  parseUpstreamMatrix,
  type Component,
  type ComponentVersions,
  type UpstreamMatrix,
} from "../src/lib/upstream-matrix.js";
import {
  proofServerMatches,
  versionMatches,
  type MatrixNetwork,
  type SupportMatrixFile,
  type VersionsReport,
} from "../src/lib/versions.js";
import { headRegression, serviceDeskSection, type Attempt, type Evidence, type HeadSample, type ReportInput } from "./service-desk.js";
import { liveEndpointSecrets, uncheckableReason } from "./live-endpoints.js";

export { UPSTREAM_MATRIX_URL, parseUpstreamMatrix, versionFromTag } from "../src/lib/upstream-matrix.js";
export type { Component, ComponentVersions, UpstreamMatrix } from "../src/lib/upstream-matrix.js";

const execFileAsync = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export const EXIT = { clean: 0, drift: 10, outage: 20, degraded: 30, error: 2 } as const;

export type FindingKind =
  | "outage"
  | "protocol-split"
  | "bundled-drift"
  | "upstream-ahead"
  | "upstream-differs"
  | "upstream-lag"
  | "upstream-unavailable"
  | "indexer-api-undetected"
  | "rpc-inconsistent";

export type Severity = "outage" | "drift" | "degraded" | "info";
export type Status = "clean" | "drift" | "degraded" | "outage";

export interface Finding {
  kind: FindingKind;
  severity: Severity;
  component: string;
  message: string;
  bundled?: string;
  live?: string;
  upstream?: string;
}

export interface LiveSnapshot extends ComponentVersions {
  runtimeSpec?: number;
  indexerProtocol?: number;
}

export interface CheckResult {
  network: string;
  status: Status;
  findings: Finding[];
  live: LiveSnapshot;
  bundled: ComponentVersions;
  upstream?: ComponentVersions;
  /** What the check saw, kept for the service-desk draft. */
  evidence?: Evidence;
}

/** The fields of the `--json` envelope that live checks read. */
export interface Envelope<T> {
  ok: boolean;
  data?: T | null;
  error?: { message: string } | null;
}

const COMPONENTS: Component[] = [
  "node",
  "indexer",
  "proofServer",
  "onChainRuntime",
  "compactRuntime",
];

const SEVERITY: Record<FindingKind, Severity> = {
  outage: "outage",
  "protocol-split": "drift",
  "bundled-drift": "drift",
  "upstream-ahead": "drift",
  "upstream-differs": "info",
  "upstream-lag": "info",
  "upstream-unavailable": "info",
  "indexer-api-undetected": "info",
  "rpc-inconsistent": "degraded",
};

const UPSTREAM_KINDS = new Set<FindingKind>([
  "upstream-ahead",
  "upstream-differs",
  "upstream-lag",
  "upstream-unavailable",
]);

/** Bundled matrix entry for a network, with compact-runtime taken from the package pins. */
export function bundledVersions(
  matrix: SupportMatrixFile,
  network: string,
): ComponentVersions | undefined {
  const net = matrix.networks[network];
  return net ? rowVersions(net) : undefined;
}

/** JSON with object keys sorted at every level, for order-insensitive equality. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Why the CLI's matrix row differs from the shipped one, or undefined if it
 * doesn't. A user override (~/.config/midnight-cast/support-matrix.json) or a
 * stale build would otherwise make the verdict judge a matrix that isn't
 * being shipped.
 */
export function matrixRowMismatch(shipped: MatrixNetwork, used: MatrixNetwork): string | undefined {
  return canonicalJson(shipped) === canonicalJson(used)
    ? undefined
    : "the CLI loaded a different support matrix than src/data/support-matrix.json (user override in the config directory, or a stale build: run npm run build)";
}

/**
 * The shipped matrix has a row for every network we check, so a CLI that
 * reports none loaded a different matrix (override or stale build).
 */
export function cliMatrixLacksNetwork(error: string | undefined): string | undefined {
  return error?.startsWith("No support matrix entry for network")
    ? `${error}: the CLI loaded a different support matrix than src/data/support-matrix.json (user override in the config directory, or a stale build: run npm run build)`
    : undefined;
}

/** Component versions from one matrix row. */
export function rowVersions(net: MatrixNetwork): ComponentVersions {
  const compactRuntime = Object.entries(net.packages ?? {}).find(([name]) =>
    name.endsWith("/compact-runtime"),
  )?.[1];
  return {
    node: net.node,
    indexer: net.indexer,
    proofServer: net.proofServer,
    onChainRuntime: net.onChainRuntime,
    ...(compactRuntime ? { compactRuntime } : {}),
  };
}

export interface ClassifyInput {
  network: string;
  /** `midnight-cast health <net> --json`, or undefined if it produced nothing parseable. */
  health?: Envelope<HealthReport | HealthUnreachable>;
  /** `midnight-cast versions <net> --json --no-local`. */
  versions?: Envelope<VersionsReport>;
  upstream?: UpstreamMatrix;
  upstreamError?: string;
  bundled: ComponentVersions;
  /** Consecutive `chain_getHeader` results; a head that goes backwards means a lagging backend. */
  heads?: HeadSample[];
}

export function classify(input: ClassifyInput): CheckResult {
  const { network, upstream, bundled } = input;
  const findings: Finding[] = [];
  const add = (
    kind: FindingKind,
    component: string,
    message: string,
    values: Pick<Finding, "bundled" | "live" | "upstream"> = {},
  ) => findings.push({ kind, severity: SEVERITY[kind], component, message, ...values });

  const health = input.health?.data;
  if (!health || typeof health.healthy !== "boolean") {
    add("outage", "health", input.health?.error?.message ?? "health check produced no usable output");
  } else {
    for (const s of health.services ?? []) {
      if (!s.optional && s.status !== "OK") add("outage", s.service, `${s.service} is ${s.status}`);
    }
    const sync = "sync" in health ? health.sync : undefined;
    if (sync?.inSync === false) {
      add(
        "outage",
        "sync",
        sync.delta >= 0
          ? `indexer is ${sync.delta} blocks behind the node (threshold ${sync.threshold})`
          : `RPC is ${-sync.delta} blocks behind the indexer (threshold ${sync.threshold})`,
      );
    }
  }

  const regression = headRegression(input.heads);
  if (regression) {
    add(
      "rpc-inconsistent",
      "rpc",
      `RPC head went back ${regression.drop} blocks between calls (${regression.from}, then ${regression.to})`,
    );
  }

  const versions = input.versions?.data;
  const live: LiveSnapshot = {};
  if (versions?.live) {
    live.node = versions.live.nodeVersion;
    live.runtimeSpec = versions.live.runtimeSpecVersion;
    live.indexerProtocol = versions.live.indexerProtocolVersion;
    const proof = versions.checks.find((c) => c.label === "proof-server");
    if (proof && /^\d+\.\d+\.\d+/.test(proof.live)) live.proofServer = proof.live;

    if (live.runtimeSpec !== live.indexerProtocol) {
      add(
        "protocol-split",
        "protocolVersion",
        `node runtime spec ${live.runtimeSpec} but indexer reports ${live.indexerProtocol}`,
      );
    }
    const api = versions.checks.find((c) => c.label === "indexer-api");
    if (api?.live === "unknown") {
      // midnight-cast infers the API from the URL path; providers such as
      // Blockfrost (/api/v0) don't expose it there, so we can't tell.
      add("indexer-api-undetected", "indexer-api", "indexer API version not detectable from the endpoint URL");
    } else if (api && !api.ok) {
      add("bundled-drift", "indexer-api", `indexer API ${api.live}, matrix expects ${api.expected}`, {
        bundled: api.expected,
        live: api.live,
      });
    }
  } else if (health) {
    add("outage", "versions", input.versions?.error?.message ?? "versions check produced no usable output");
  }

  // The CLI's own checks decide whether the live network satisfies the
  // bundled matrix (node minimum, exact runtime spec, proof server), so the
  // checker and `midnight-cast versions` can never disagree.
  const checked = [
    ["node", "node"],
    ["runtimeSpec", "runtimeSpec"],
    ["proof-server", "proofServer"],
  ] as const;
  for (const [label, component] of checked) {
    const check = versions?.checks.find((c) => c.label === label);
    if (!check || check.ok) continue;
    // An unreachable optional proof server is not drift.
    if (component === "proofServer" && !live.proofServer) continue;
    add("bundled-drift", component, `live ${check.live}, bundled matrix ${check.expected}`, {
      bundled: check.expected,
      live: check.live,
      upstream: component === "runtimeSpec" ? undefined : upstream?.versions[component],
    });
  }

  if (!upstream) {
    add(
      "upstream-unavailable",
      "upstream",
      `upstream matrix unavailable (${input.upstreamError ?? "unknown error"})`,
    );
  } else {
    for (const key of COMPONENTS) {
      const up = upstream.versions[key];
      if (!up) continue;
      const mine = bundled[key];
      if (mine && up !== mine) {
        // Drift only where upstream is the sole source of truth; for observed
        // components the live check above is what counts.
        add(
          UNOBSERVABLE.has(key) ? "upstream-ahead" : "upstream-differs",
          key,
          `upstream matrix ${up}, bundled matrix ${mine}`,
          { bundled: mine, upstream: up },
        );
      }
      const seen = live[key];
      // A newer proof-server patch than upstream lists isn't lag.
      const matches = key === "proofServer" ? proofServerMatches : versionMatches;
      if (seen && !matches(up, seen)) {
        add("upstream-lag", key, `live ${seen}, upstream matrix ${up}`, { live: seen, upstream: up });
      }
    }
    for (const note of upstream.notes) add("upstream-lag", "upstream", note);
  }

  const status: Status = findings.some((f) => f.severity === "outage")
    ? "outage"
    : findings.some((f) => f.severity === "drift")
      ? "drift"
      : findings.some((f) => f.severity === "degraded")
        ? "degraded"
        : "clean";

  return { network, status, findings, live, bundled, upstream: upstream?.versions };
}

/**
 * Which service an outage message is about ("RPC unreachable (503)" -> "rpc").
 * The fingerprint keys on what failed, not how: a timeout, a 502 and a 503
 * from the same service are one outage, and the sync message's block delta
 * changes every run.
 */
export function failingService(message: string): string {
  const match = /\b(rpc|indexer|proof[- ]server)\b/i.exec(message);
  return match ? match[1]!.toLowerCase().replace(" ", "-") : "";
}

/**
 * Findings that block a release. The live network is the truth where we can
 * see it: a release must not ship a bundled matrix the network doesn't
 * satisfy, or while node and indexer disagree, or during an outage. For
 * components the endpoints don't reveal, Midnight's matrix being ahead of the
 * bundled one (upstream-ahead) blocks too. For observed components a
 * differing upstream number is only upstream-differs: Midnight can publish a
 * version before a network runs it, or one that has no public release.
 */
const RELEASE_BLOCKING = new Set<FindingKind>([
  "outage",
  "bundled-drift",
  "protocol-split",
  "upstream-ahead",
]);

export function releaseBlockers(result: CheckResult): Finding[] {
  return result.findings.filter((f) => RELEASE_BLOCKING.has(f.kind));
}

/**
 * Exit code for a result. Without upstream data a drift verdict is incomplete
 * (upstream-ahead findings vanish, and they can block a release for components
 * we can't observe), so it must not open, edit or close the issue, or pass a
 * release: report an error instead. An outage is still reported as such.
 */
export function exitCodeFor(result: CheckResult): number {
  if (result.status === "outage") return EXIT.outage;
  if (!result.upstream) return EXIT.error;
  return EXIT[result.status];
}

/** Stable across runs as long as the findings themselves don't change. */
export function fingerprint(result: CheckResult): string {
  // An outage is still synced when the upstream fetch fails, and a failed
  // fetch drops every upstream-derived finding and field. During an outage,
  // leave those out so a flaky fetch can't rewrite an unchanged issue, while
  // drift that doesn't depend on upstream (node upgrade, protocol split) still
  // updates it. Otherwise upstream is always present: the check exits 2
  // without it.
  const outage = result.status === "outage";
  const key = result.findings
    .filter((f) => (outage ? !UPSTREAM_KINDS.has(f.kind) : f.kind !== "upstream-unavailable"))
    .map((f) =>
      [
        f.kind,
        f.component,
        f.bundled,
        f.live,
        outage ? "" : f.upstream,
        f.kind === "outage" ? failingService(f.message) : "",
      ].join("|"),
    )
    .sort()
    .join("\n");
  return createHash("sha256").update(`${result.status}\n${key}`).digest("hex").slice(0, 16);
}

/**
 * Remove anything that could be a credential before output leaves the runner. A shell
 * variable such as `$BLOCKFROST_PROJECT_ID` in a reproduction isn't one, so it stays.
 */
export function redact(text: string, secrets: Array<string | undefined> = []): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join("***");
  return out
    .replace(/(project_id=)(?!\$)[^&\s"'<>]+/gi, "$1***")
    .replace(/(project_id["']?\s*[:=]\s*["']?)(?!\$)[^&\s"'<>,}]+/gi, "$1***");
}

export function reportInput(result: CheckResult): ReportInput {
  return { network: result.network, nodeVersion: result.live.node, attempts: [], ...result.evidence };
}

export function renderMarkdown(
  result: CheckResult,
  meta: { checkedAt?: string; runUrl?: string } = {},
): string {
  const icon = { clean: "✅", drift: "⚠️", degraded: "🟠", outage: "❌" }[result.status];
  const cell = (x: string | number | undefined) => (x === undefined ? "—" : `\`${x}\``);
  const lines = [
    `### ${icon} ${result.network}: ${result.status}`,
    "",
    "| component | live | bundled matrix | upstream matrix |",
    "|---|---|---|---|",
    ...COMPONENTS.map(
      (k) =>
        `| ${k} | ${cell(result.live[k])} | ${cell(result.bundled[k])} | ${cell(result.upstream?.[k])} |`,
    ),
    "",
    `Runtime spec: ${cell(result.live.runtimeSpec)}, indexer protocol: ${cell(result.live.indexerProtocol)}`,
    "",
  ];
  if (result.findings.length) {
    lines.push("| severity | kind | component | detail |", "|---|---|---|---|");
    for (const f of result.findings) {
      lines.push(`| ${f.severity} | ${f.kind} | ${f.component} | ${f.message} |`);
    }
  } else {
    lines.push("No findings.");
  }
  lines.push("");
  if (meta.checkedAt) lines.push(`Checked at ${meta.checkedAt}.`);
  if (meta.runUrl) lines.push(`Run: ${meta.runUrl}`);
  const serviceDesk = serviceDeskSection(reportInput(result));
  if (serviceDesk) lines.push("", serviceDesk);
  return lines.join("\n");
}

// ---------------------------------------------------------------- CLI ------

async function runCli<T>(args: string[]): Promise<Envelope<T> | undefined> {
  const cli = join(root, "dist", "cli.js");
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(process.execPath, [cli, ...args], {
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024,
    }));
  } catch (err) {
    // A non-zero exit still prints a JSON envelope (e.g. versions mismatch).
    stdout = (err as { stdout?: string }).stdout ?? "";
  }
  try {
    return JSON.parse(stdout) as Envelope<T>;
  } catch {
    return undefined;
  }
}

async function fetchUpstream(network: string): Promise<UpstreamMatrix> {
  const res = await fetch(UPSTREAM_MATRIX_URL, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseUpstreamMatrix(await res.json(), network);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Asks the RPC for its head a few times in a row; a load-balanced RPC with a lagging node goes backwards. */
export async function probeHeads(rpc: string, samples = 10, intervalMs = 2_000): Promise<HeadSample[]> {
  const heads: HeadSample[] = [];
  for (let i = 0; i < samples; i++) {
    if (i) await sleep(intervalMs);
    const at = new Date().toISOString();
    const start = Date.now();
    try {
      const header = await chainGetHeader(rpc);
      const head = parseBlockNumber(String(header.number));
      heads.push(
        Number.isFinite(head)
          ? { at, ms: Date.now() - start, head }
          : { at, ms: Date.now() - start, error: `unexpected block number ${JSON.stringify(header.number)}` },
      );
    } catch (err) {
      heads.push({ at, ms: Date.now() - start, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return heads;
}

function attemptOf(at: string, health: Envelope<HealthReport | HealthUnreachable> | undefined): Attempt {
  const data = health?.data;
  const sync = data && "sync" in data ? data.sync : undefined;
  return {
    at,
    services: data?.services ?? [],
    ...(data ? {} : { error: health?.error?.message ?? "health check produced no usable output" }),
    ...(sync ? { sync } : {}),
  };
}

interface Options {
  network?: string;
  out: string;
  attempts: number;
  delayMs: number;
}

export function parseArgs(argv: string[]): Options {
  const opts: Options = { out: "live-check", attempts: 3, delayMs: 20_000 };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--out") opts.out = argv[++i] ?? opts.out;
    else if (a === "--attempts") opts.attempts = Number(argv[++i]);
    else if (a === "--delay-ms") opts.delayMs = Number(argv[++i]);
    else rest.push(a);
  }
  opts.network = rest[0];
  return opts;
}

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  if (
    !opts.network ||
    !Number.isInteger(opts.attempts) ||
    opts.attempts < 1 ||
    !Number.isFinite(opts.delayMs) ||
    opts.delayMs < 0
  ) {
    console.error(
      "usage: tsx scripts/live-check.ts <network> [--out dir] [--attempts n] [--delay-ms ms]",
    );
    return EXIT.error;
  }
  const network = opts.network;
  const secrets = [
    ...Object.entries(process.env).filter(([name]) => isProjectIdEnv(name)).map(([, value]) => value),
    ...liveEndpointSecrets(),
  ];

  // A network CI can no longer reach, such as preprod once Blockfrost has closed it, is reported as unchecked:
  // not an outage of the network, and nothing for its issue to track.
  const unchecked = uncheckableReason(network);
  if (unchecked) {
    const report = `## ⏭️ Live check: ${network} not checked\n\n${unchecked}\n`;
    const out = resolve(opts.out);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "report.md"), report);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "status=unchecked\nfingerprint=unchecked\nblockers=\n");
    console.log(report);
    return EXIT.clean;
  }

  const matrix = JSON.parse(
    readFileSync(join(root, "src", "data", "support-matrix.json"), "utf8"),
  ) as SupportMatrixFile;
  const bundled = bundledVersions(matrix, network);
  if (!bundled) {
    console.error(`network "${network}" is not in the bundled support matrix`);
    return EXIT.error;
  }

  let upstream: UpstreamMatrix | undefined;
  let upstreamError: string | undefined;
  for (let attempt = 1; attempt <= opts.attempts && !upstream; attempt++) {
    try {
      upstream = await fetchUpstream(network);
      upstreamError = undefined;
    } catch (err) {
      upstreamError = err instanceof Error ? err.message : String(err);
      if (attempt < opts.attempts) await sleep(opts.delayMs);
    }
  }

  let endpoints: ReturnType<typeof resolveNetwork> | undefined;
  try {
    endpoints = resolveNetwork(network);
  } catch (err) {
    console.error(
      redact(`live-check: no endpoints for the head probe or the reproductions: ${err instanceof Error ? err.message : String(err)}`, secrets),
    );
  }

  // Retry so one slow response isn't reported as an outage.
  let result: CheckResult | undefined;
  let last: Pick<ClassifyInput, "health" | "versions"> = {};
  const attempts: Attempt[] = [];
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    const at = new Date().toISOString();
    const [health, versions] = await Promise.all([
      runCli<HealthReport | HealthUnreachable>(["health", network, "--json", "--offline"]),
      runCli<VersionsReport>(["versions", network, "--json", "--no-local", "--offline"]),
    ]);
    // The verdict must be about the matrix that ships. If the CLI judged a
    // different one, its checks don't apply: refuse rather than mislead.
    const used = versions?.data?.expected;
    const mismatch = used
      ? matrixRowMismatch(matrix.networks[network]!, used)
      : cliMatrixLacksNetwork(versions?.error?.message ?? health?.error?.message);
    if (mismatch) {
      console.error(`live-check: ${mismatch}`);
      return EXIT.error;
    }
    attempts.push(attemptOf(at, health));
    last = { health, versions };
    result = classify({ network, ...last, upstream, upstreamError, bundled });
    if (result.status !== "outage" || attempt === opts.attempts) break;
    console.error(
      `attempt ${attempt}/${opts.attempts}: outage, retrying in ${opts.delayMs / 1000}s`,
    );
    await sleep(opts.delayMs);
  }
  if (!result) return EXIT.error;

  // Once the retries settle, and only if the network is up: during an outage it adds nothing.
  let heads: HeadSample[] | undefined;
  const rpcUp = attempts.at(-1)?.services.some((s) => s.service === "rpc" && s.status === "OK");
  if (result.status !== "outage" && rpcUp && endpoints) {
    heads = await probeHeads(endpoints.rpc);
    result = classify({ network, ...last, upstream, upstreamError, bundled, heads });
  }

  const runUrl = process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : undefined;
  result.evidence = {
    attempts,
    ...(heads ? { heads } : {}),
    ...(endpoints
      ? {
          endpoints: {
            rpc: takeProjectId(endpoints.rpc).url,
            indexerHttp: takeProjectId(endpoints.indexerHttp).url,
            blockfrost: isBlockfrostUrl(endpoints.rpc) || isBlockfrostUrl(endpoints.indexerHttp),
          },
        }
      : {}),
    environment: `${type()} ${release()}${process.env.GITHUB_ACTIONS ? " (GitHub Actions runner)" : ""}`,
    ...(process.env.GITHUB_ACTIONS ? { trigger: process.env.GITHUB_EVENT_NAME ?? "unknown" } : {}),
    ...(runUrl ? { runUrl } : {}),
  };
  const fp = fingerprint(result);
  const report = redact(
    `${renderMarkdown(result, { checkedAt: new Date().toISOString(), runUrl })}\n\n<!-- live-check fingerprint: ${fp} -->\n`,
    secrets,
  );

  const out = resolve(opts.out);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "report.md"), report);
  writeFileSync(
    join(out, "result.json"),
    redact(JSON.stringify({ ...result, fingerprint: fp }, null, 2), secrets),
  );
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  if (process.env.GITHUB_OUTPUT) {
    const blockers = releaseBlockers(result)
      .map((f) => `${f.kind}: ${f.component}`)
      .join(", ");
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `status=${result.status}\nfingerprint=${fp}\nblockers=${redact(blockers, secrets)}\n`,
    );
  }

  console.log(report);
  return exitCodeFor(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(redact(err instanceof Error ? (err.stack ?? err.message) : String(err)));
      process.exitCode = EXIT.error;
    },
  );
}
