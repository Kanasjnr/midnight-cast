import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildClientSchema, buildSchema, graphqlSync, parse, printSchema, validate, type IntrospectionQuery } from "graphql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { blockAtHeightCommand, blockLatestCommand } from "../src/commands/block.js";
import { dustEventCommand, dustEventsCommand } from "../src/commands/dust.js";
import { healthCommand } from "../src/commands/health.js";
import { pingCommand } from "../src/commands/ping.js";
import { tipCommand } from "../src/commands/tip.js";
import { txCommand } from "../src/commands/tx.js";
import { contractCommand } from "../src/commands/contract.js";
import { dustStatusCommand } from "../src/commands/dust-status.js";
import { versionsCommand } from "../src/commands/versions.js";
import { BUILTIN_NETWORKS } from "../src/networks.js";
import { toEnvelope, type EmitResult } from "../src/output.js";
import {
  compareShapes,
  deprecatedUses,
  dustExchanges,
  exchangeKey,
  indexerDocuments,
  recordingFetch,
  replayFetch,
  shapeOf,
  type Exchange,
  type FixtureFile,
} from "../scripts/fixtures.js";
import { FIXTURE_NETWORKS, fixtureDir, introspectionQuery, readFixture } from "../scripts/record-fixtures.js";
import { schemaErrors } from "./schema.js";

// Replays a recorded subscription the way a Midnight indexer speaks graphql-transport-ws.
async function recordedIndexer(dust: FixtureFile["dust"]) {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw)) as { type: string; id?: string };
      if (message.type === "connection_init") socket.send(JSON.stringify({ type: "connection_ack" }));
      if (message.type === "subscribe") {
        for (const payload of dust.payloads) socket.send(JSON.stringify({ type: "next", id: message.id, payload }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stop: () => {
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.close();
    },
  };
}

function expectValid(command: string, result: EmitResult) {
  expect(result.ok, `${command}: ${result.error}`).toBe(true);
  expect(schemaErrors(toEnvelope(result, command, []))).toEqual([]);
}

for (const network of FIXTURE_NETWORKS) {
  const fixture = readFixture(network)!;

  describe(`recorded ${network} responses`, () => {
    const realFetch = globalThis.fetch;
    const realConfigHome = process.env.XDG_CONFIG_HOME;
    const projectIdEnv = `BLOCKFROST_${network.toUpperCase()}_PROJECT_ID`;
    const realProjectId = process.env[projectIdEnv];
    const json = { json: true };
    const { inputs } = fixture;

    beforeAll(() => {
      process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "mc-replay-"));
      // Preprod and mainnet go through Blockfrost, which the CLI won't call without a project ID; replay never sends it.
      process.env[projectIdEnv] = `night${network}REPLAY`;
      globalThis.fetch = replayFetch(fixture, BUILTIN_NETWORKS[network]!.proofServer);
    });
    afterAll(() => {
      globalThis.fetch = realFetch;
      for (const [name, value] of [
        ["XDG_CONFIG_HOME", realConfigHome],
        [projectIdEnv, realProjectId],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    it("parse into output that matches the published schemas", async () => {
      expectValid("ping", await pingCommand(network, {}, json));
      expectValid("tip", await tipCommand(network, {}, json));
      expectValid("health", await healthCommand(network, {}, json));
      expectValid("versions", await versionsCommand(network, { local: false }, json));
      expectValid("block", await blockLatestCommand(network, {}, json));
      expectValid("block", await blockAtHeightCommand(String(inputs.blockHeight), network, {}, json));
    });

    it("read the recorded contract and DUST status", async () => {
      if (inputs.contractAddress) {
        const contract = await contractCommand(inputs.contractAddress, network, {}, json);
        expectValid("contract", contract);
        expect((contract.data as { address: string }).address).toBe(inputs.contractAddress);
      }
      expectValid("dust-status", await dustStatusCommand([inputs.rewardAddress], network, {}, json));
    });

    it("decode the recorded transaction and its DUST events", async () => {
      const tx = await txCommand(inputs.txHash, network, {}, json);
      expectValid("tx", tx);
      expect((tx.data as { hash: string }).hash).toBe(inputs.txHash);
      expect(tx.next?.map((s) => s.command)).toContain(`midnight-cast dust-event ${inputs.dustEventId} ${network}`);
      const recorded = JSON.parse(fixture.exchanges.find((e) => e.key.includes("TransactionLookup"))!.body).data.transactions[0];
      expect(tx.data).toMatchObject({
        fees: { paidFees: recorded.fee },
        startIndex: recorded.zswapStartIndex,
        endIndex: recorded.zswapEndIndex,
      });
    });

    it("read the recorded DUST subscription", async () => {
      const indexer = await recordedIndexer(fixture.dust);
      try {
        const flags = { indexerWs: indexer.url, timeoutMs: 5_000 };
        const one = await dustEventCommand(inputs.dustEventId, network, flags, json);
        expectValid("dust-event", one);
        expect((one.data as { id: number }).id).toBe(inputs.dustEventId);
        const many = await dustEventsCommand(
          network,
          { ...flags, from: inputs.dustEventId, limit: fixture.dust.payloads.length },
          json,
        );
        expectValid("dust-events", many);
      } finally {
        indexer.stop();
      }
    });

    it("send only queries the indexer's schema accepts, without deprecated fields", () => {
      const schemaText = readFileSync(join(fixtureDir(network), "indexer-schema.graphql"), "utf8");
      const schema = buildSchema(schemaText);
      const documents = indexerDocuments(fixture.exchanges);
      for (const document of documents) {
        expect(validate(schema, parse(document)).map((e) => e.message), document).toEqual([]);
      }
      expect(deprecatedUses(schemaText, documents)).toEqual([]);
    });
  });
}

describe("fixture shapes", () => {
  const exchange = (key: string, body: unknown, status = 200): Exchange => ({
    key,
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });

  it("key requests by what they ask for, not where they go", () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "chain_getHeader", params: [] });
    expect(exchangeKey("https://rpc.a/", body)).toBe(exchangeKey("https://rpc.b/", body.replace('"id":7', '"id":8')));
    expect(exchangeKey("https://proof.x/version", undefined, "https://proof.x")).toBe("proof-server GET /version");
  });

  it("compare keys and types, not values", () => {
    expect(shapeOf({ b: [{ c: 1 }], a: "x" })).toEqual({ a: "string", b: [{ c: "number" }] });
    const before = [exchange("rpc chain_getBlockHash [\"0x10\"]", { result: "0xaa" })];
    expect(compareShapes(before, [exchange("rpc chain_getBlockHash [\"0x20\"]", { result: "0xbb" })]).drift).toEqual([]);
    expect(compareShapes(before, [exchange("rpc chain_getBlockHash [\"0x20\"]", { result: 5 })]).drift[0]?.change).toBe(
      "shape",
    );
  });

  it("allow a field to be null on one run, but say it went unchecked, and not let it disappear", () => {
    const before = [exchange("indexer q {}", { data: { segments: null, id: 1 } })];
    const filled = compareShapes(before, [exchange("indexer q {}", { data: { segments: [{ id: 1 }], id: 2 } })]);
    expect(filled.drift).toEqual([]);
    expect(filled.unverified).toEqual(["indexer q {}: .data.segments (recorded null)"]);
    expect(compareShapes(before, [exchange("indexer q {}", { data: { id: 2 } })]).drift[0]?.change).toBe("shape");
  });

  it("treat the same lookup for a different address as the same request", () => {
    const before = [exchange('indexer query C {} {"address":"a0885870e2650aa2213a44e348371b00"}', { data: {} })];
    const after = [exchange('indexer query C {} {"address":"c5f1ad3c0e2650aa2213a44e348371ff"}', { data: {} })];
    expect(compareShapes(before, after).drift).toEqual([]);
  });

  describe("contract action variants", () => {
    const key = "indexer query ContractLookup($address: HexEncoded!) { contractAction(address: $address) { __typename address state transaction { hash } unshieldedBalances { amount } ... on ContractCall { entryPoint deploy { transaction { hash } } } } } {}";
    const common = { address: "a", state: "b", transaction: { hash: "c" }, unshieldedBalances: [{ amount: "1" }] };
    const deploy = { ...common, __typename: "ContractDeploy" };
    const call = { ...common, __typename: "ContractCall", entryPoint: "increment", deploy: { transaction: { hash: "d" } } };
    const response = (action: unknown, request = key) => exchange(request, { data: { contractAction: action } });

    it("does not report drift when the latest action changes between known variants", () => {
      expect(compareShapes([response(deploy)], [response(call)]).drift).toEqual([]);
      expect(compareShapes([response(call)], [response({ ...deploy, __typename: "ContractUpdate" })]).drift).toEqual([]);
    });

    it("still checks the shared fields across different variants", () => {
      expect(compareShapes([response(deploy)], [response({ ...call, transaction: { hash: 1 } })]).drift[0]?.change).toBe("shape");
    });

    it("still checks the variant-specific fields when both actions are calls", () => {
      expect(compareShapes([response(call)], [response({ ...call, entryPoint: 1 })]).drift[0]?.change).toBe("shape");
    });

    it("does not apply this exception to other queries or unknown action variants", () => {
      const other = key.replace("ContractLookup", "Other");
      expect(compareShapes([response(deploy, other)], [response(call, other)]).drift[0]?.change).toBe("shape");
      expect(compareShapes([response(deploy)], [response({ ...call, __typename: "FutureAction" })]).drift[0]?.change).toBe("shape");
    });
  });

  it("report requests that are no longer made, new ones, and outages separately", () => {
    const { drift } = compareShapes([exchange("rpc a []", {})], [exchange("rpc b []", {})]);
    expect(drift.map((d) => d.change)).toEqual(["missing", "new"]);
    const outage = compareShapes([exchange("proof-server GET /", {})], [exchange("proof-server GET /", {}, 502)]);
    expect(outage.drift.map((d) => d.change)).toEqual(["unavailable"]);
  });

  it("keep a good answer when a later call to the same endpoint fails", async () => {
    const exchanges = new Map<string, Exchange>();
    let status = 200;
    const fake = (async () => new Response("ok", { status })) as unknown as typeof fetch;
    const recording = recordingFetch(fake, "https://proof.x", exchanges);
    await recording("https://proof.x/version");
    status = 502;
    await recording("https://proof.x/version");
    expect(exchanges.get("proof-server GET /version")?.status).toBe(200);
  });

  it("compare DUST payloads like responses", () => {
    const committed = dustExchanges({ payloads: [{ data: { dustLedgerEvents: { id: 1, raw: "0x" } } }] });
    const renamed = dustExchanges({ payloads: [{ data: { dustLedgerEvents: { id: 1, bytes: "0x" } } }] });
    expect(compareShapes(committed, renamed).drift[0]?.change).toBe("shape");
  });
});

describe("the deprecation check", () => {
  const schemaText = `
    type Query { item(offset: Offset, id: Int @deprecated(reason: "Use offset instead")): Int }
    input Offset { hash: String, height: Int @deprecated(reason: "Use hash instead") }
  `;

  it("names deprecated arguments and input fields, not only fields", () => {
    const queries = ["{ item(id: 1) }", "{ item(offset: { height: 1 }) }", '{ item(offset: { hash: "a" }) }'];
    expect(deprecatedUses(schemaText, queries)).toEqual([
      'Field "Query.item" argument "id" is deprecated. Use offset instead',
      "The input field Offset.height is deprecated. Use hash instead",
    ]);
  });

  it("gets them into the recorded schema through the introspection the recorder sends", () => {
    const result = graphqlSync({ schema: buildSchema(schemaText), source: introspectionQuery() });
    const recorded = printSchema(buildClientSchema(result.data as unknown as IntrospectionQuery));
    expect(recorded).toContain('id: Int @deprecated(reason: "Use offset instead")');
    expect(recorded).toContain('height: Int @deprecated(reason: "Use hash instead")');
  });
});
