import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  blockfrostClosed,
  blockfrostClosedError,
  blockfrostClosingNote,
  blockfrostShutdownSummary,
  isProjectIdEnv,
  missingProjectIdError,
} from "../src/lib/blockfrost.js";
import { initConfig, resolveNetwork } from "../src/config.js";
import { jsonRpc } from "../src/clients/rpc.js";
import { gqlPost, wsFailure } from "../src/clients/indexer.js";
import { NetworkError } from "../src/lib/network-error.js";
import { withOwnWarnings } from "../src/output.js";
import { healthCommand } from "../src/commands/health.js";
import { pingCommand } from "../src/commands/ping.js";

/** Sets the date the code sees, leaving timers real. */
function setDate(date: Date) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(date);
}

const configDir = join(tmpdir(), `midnight-cast-shutdown-${process.pid}`);
const previousXdg = process.env.XDG_CONFIG_HOME;
const projectIdEnvs = () => Object.keys(process.env).filter(isProjectIdEnv);
let previousIds: Record<string, string | undefined> = {};

const BEFORE = new Date("2026-12-19T12:00:00Z");
const PREPROD_CLOSED = new Date("2026-12-30T00:00:00Z");
const CUSTOM = {
  rpc: "https://rpc.example.test",
  indexerHttp: "https://indexer.example.test/api/v4/graphql",
  indexerWs: "wss://indexer.example.test/api/v4/graphql/ws",
};

beforeEach(() => {
  mkdirSync(configDir, { recursive: true });
  process.env.XDG_CONFIG_HOME = configDir;
  previousIds = Object.fromEntries(projectIdEnvs().map((name) => [name, process.env[name]]));
  for (const name of projectIdEnvs()) delete process.env[name];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  for (const name of projectIdEnvs()) delete process.env[name];
  for (const [name, value] of Object.entries(previousIds)) if (value !== undefined) process.env[name] = value;
  rmSync(configDir, { recursive: true, force: true });
});

describe("Blockfrost's shutdown", () => {
  it("counts a network as closed from the start of its closing day", () => {
    expect(blockfrostClosed("preprod", Date.parse("2026-12-29T23:59:59Z"))).toBe(false);
    expect(blockfrostClosed("preprod", PREPROD_CLOSED.getTime())).toBe(true);
    expect(blockfrostClosed("mainnet", PREPROD_CLOSED.getTime())).toBe(false);
    expect(blockfrostClosed("local", PREPROD_CLOSED.getTime())).toBe(false);
  });

  it("says when each network closes, or that it has", () => {
    expect(blockfrostClosingNote("preprod", BEFORE.getTime())).toBe(
      "Blockfrost is shutting down and has taken no new accounts since 1 December 2026; it closes Midnight Preprod on 30 December 2026 (https://blog.blockfrost.io/blockfrost-is-shutting-down/).",
    );
    expect(blockfrostClosingNote("preprod", PREPROD_CLOSED.getTime())).toMatch(/^Blockfrost closed Midnight Preprod on 30 December 2026/);
    expect(blockfrostShutdownSummary(PREPROD_CLOSED.getTime())).toContain(
      "Midnight Preview closed on 15 December 2026, Midnight Preprod closed on 30 December 2026 and Midnight Mainnet closes on 31 January 2027",
    );
  });

  it("no longer sends people to sign up, and says how to use other endpoints", () => {
    setDate(BEFORE);
    const error = missingProjectIdError("preprod");
    expect(error).not.toMatch(/Create a .* project/);
    expect(error).toContain("taken no new accounts since 1 December 2026");
    expect(error).toContain("midnight-cast config init --network preprod --rpc <node RPC URL>");
    expect(error).toContain("If you already have a Midnight Preprod project ID, it works until then");
    // Once closed, a project ID is no use, so it isn't offered.
    vi.setSystemTime(PREPROD_CLOSED);
    expect(missingProjectIdError("preprod")).not.toContain("project ID, it works");
    expect(missingProjectIdError("preprod")).toContain("Blockfrost closed Midnight Preprod on 30 December 2026");
  });

  it("tells any failure from a closed network's Blockfrost endpoint as the shutdown", async () => {
    setDate(PREPROD_CLOSED);
    expect(blockfrostClosedError("RPC", "https://rpc.midnight-mainnet.blockfrost.io")).toBeUndefined();
    expect(blockfrostClosedError("RPC", CUSTOM.rpc)).toBeUndefined();

    const dns = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(dns));
    const rpc = await jsonRpc("https://rpc.midnight-preprod.blockfrost.io", "chain_getHeader", [], { attempts: 1 }).catch((e: unknown) => e);
    expect(rpc).toBeInstanceOf(NetworkError);
    expect(rpc).toMatchObject({ kind: "dns", message: expect.stringContaining("Blockfrost closed Midnight Preprod"), hint: expect.stringContaining("--indexer-ws") });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("gone", { status: 410 })));
    const indexer = await gqlPost("https://midnight-preprod.blockfrost.io/api/v0", "{ block { height } }").catch((e: unknown) => e);
    expect(indexer).toMatchObject({ status: 410, message: expect.stringContaining("Indexer unreachable: Blockfrost closed Midnight Preprod") });

    expect(wsFailure({ code: 1006 }, "wss://midnight-preprod.blockfrost.io/api/v0/ws").message).toContain("Blockfrost closed Midnight Preprod");
    expect(wsFailure({ code: 1006 }, CUSTOM.indexerWs).message).not.toContain("Blockfrost");
  });

  it("also when the closed endpoint still answers, with a page that isn't JSON", async () => {
    setDate(PREPROD_CLOSED);
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response("<html>Blockfrost has shut down</html>", { status: 200 })));
    const rpc = await jsonRpc("https://rpc.midnight-preprod.blockfrost.io", "chain_getHeader", [], { attempts: 1 }).catch((e: unknown) => e);
    expect(rpc).toMatchObject({ kind: "invalid_response", message: expect.stringContaining("Blockfrost closed Midnight Preprod") });
    const indexer = await gqlPost("https://midnight-preprod.blockfrost.io/api/v0", "{ block { height } }").catch((e: unknown) => e);
    expect(indexer).toMatchObject({ message: expect.stringContaining("Blockfrost closed Midnight Preprod") });
  });

  it("health and ping keep the advice on how to switch", async () => {
    setDate(PREPROD_CLOSED);
    process.env.BLOCKFROST_PREPROD_PROJECT_ID = "nightpreprodTESTONLY";
    const dns = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(dns));
    const health = await healthCommand("preprod", { proofServer: "" }, { json: true });
    expect(health).toMatchObject({ ok: false, hint: expect.stringContaining("--indexer-ws <indexer WebSocket URL>") });
    const ping = await pingCommand("preprod", { proofServer: "" }, { json: true });
    expect(ping).toMatchObject({ ok: false, hint: expect.stringContaining("--indexer-ws <indexer WebSocket URL>") });
  }, 60_000);
});

describe("other endpoints for preprod and mainnet", () => {
  it("warns while a command uses Blockfrost, and not once the network has other endpoints", async () => {
    setDate(BEFORE);
    const onBlockfrost = await withOwnWarnings(async () => resolveNetwork("preprod", {}, { requireProjectId: false }));
    expect(onBlockfrost.warnings).toEqual([expect.stringContaining("preprod uses Blockfrost's endpoints")]);
    const custom = await withOwnWarnings(async () => resolveNetwork("mainnet", CUSTOM));
    expect(custom.warnings).toEqual([]);
  });

  it("needs no project ID with other endpoints, from flags or from config init", () => {
    // Blockfrost's RPC WebSocket URL isn't kept for another node, or the network would still count as Blockfrost's.
    expect(resolveNetwork("mainnet", CUSTOM)).toMatchObject({ rpc: CUSTOM.rpc, rpcWs: undefined });
    initConfig({ network: "preprod", ...CUSTOM });
    expect(readFileSync(join(configDir, "midnight-cast", "config.toml"), "utf8")).not.toContain("blockfrost");
    expect(resolveNetwork("preprod")).toMatchObject({ rpc: CUSTOM.rpc, rpcWs: undefined, indexerWs: CUSTOM.indexerWs });
  });

  it("ignores a Blockfrost RPC WebSocket URL left in an older config", () => {
    // config init wrote rpc_ws before 0.3.1, and nothing reads it, so moving the other endpoints off Blockfrost is enough.
    initConfig({ network: "preprod", ...CUSTOM });
    const path = join(configDir, "midnight-cast", "config.toml");
    const toml = readFileSync(path, "utf8").replace('rpc = "https://rpc.example.test"', 'rpc = "https://rpc.example.test"\nrpc_ws = "wss://rpc.midnight-preprod.blockfrost.io"');
    writeFileSync(path, toml);
    expect(() => resolveNetwork("preprod")).not.toThrow();
  });

  it("names the endpoint still on Blockfrost when only some were moved", async () => {
    setDate(BEFORE);
    const { stdout } = await promisify(execFile)(
      "node",
      [join(process.cwd(), "dist", "cli.js"), "config", "init", "--network", "preprod", "--rpc", CUSTOM.rpc, "--indexer-http", CUSTOM.indexerHttp, "--json"],
      { env: { ...process.env, XDG_CONFIG_HOME: configDir }, timeout: 15_000 },
    );
    expect(JSON.parse(stdout).data.next).toMatch(/^preprod is served by Blockfrost \(its indexer WebSocket\)/);
    expect(() => resolveNetwork("preprod")).toThrow(/^The preprod indexer WebSocket is served by Blockfrost and needs a project token/);
  });

  it("config init takes the endpoint flags, which are also the program's options", async () => {
    const { stdout } = await promisify(execFile)(
      "node",
      [join(process.cwd(), "dist", "cli.js"), "config", "init", "--network", "preprod", "--rpc", CUSTOM.rpc, "--indexer-http", CUSTOM.indexerHttp, "--indexer-ws", CUSTOM.indexerWs, "--json"],
      { env: { ...process.env, XDG_CONFIG_HOME: configDir }, timeout: 15_000 },
    );
    expect(JSON.parse(stdout).data.next ?? null).toBeNull();
    expect(readFileSync(join(configDir, "midnight-cast", "config.toml"), "utf8")).toContain(`rpc = "${CUSTOM.rpc}"`);
  });
});
