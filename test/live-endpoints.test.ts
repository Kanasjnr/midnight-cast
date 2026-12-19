import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { liveEndpointSecrets, liveEndpoints, uncheckableReason } from "../scripts/live-endpoints.js";
import { initConfig } from "../src/config.js";

const previousXdg = process.env.XDG_CONFIG_HOME;
let configDir = "";
beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "mc-live-endpoints-"));
  process.env.XDG_CONFIG_HOME = configDir;
});
afterEach(() => {
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  rmSync(configDir, { recursive: true, force: true });
});

const OWN = {
  LIVE_PREPROD_RPC: "https://rpc.example.test/key123",
  LIVE_PREPROD_INDEXER_HTTP: "https://indexer.example.test/api/v4/graphql",
  LIVE_PREPROD_INDEXER_WS: "wss://indexer.example.test/api/v4/graphql/ws",
};
const BEFORE = Date.parse("2026-12-19T12:00:00Z");
const PREPROD_CLOSED = Date.parse("2026-12-30T00:00:00Z");
const ALL_CLOSED = Date.parse("2027-01-31T00:00:00Z");

describe("CI's endpoints for the public networks", () => {
  it("takes a network's own endpoints only when all three are set", () => {
    expect(liveEndpoints("preprod", OWN)).toEqual({ rpc: OWN.LIVE_PREPROD_RPC, indexerHttp: OWN.LIVE_PREPROD_INDEXER_HTTP, indexerWs: OWN.LIVE_PREPROD_INDEXER_WS });
    expect(liveEndpoints("preprod", { ...OWN, LIVE_PREPROD_INDEXER_WS: "" })).toBeUndefined();
    expect(liveEndpoints("mainnet", OWN)).toBeUndefined();
  });

  it("redacts every one of them, since a provider's URL can hold its key", () => {
    expect(liveEndpointSecrets({ ...OWN, LIVE_OTHER: "x", PATH: "/bin" }).sort()).toEqual(Object.values(OWN).sort());
  });

  it("can't check a network once Blockfrost has closed it, unless CI has its own endpoints", () => {
    expect(uncheckableReason("preprod", {}, BEFORE)).toBeUndefined();
    expect(uncheckableReason("preprod", {}, PREPROD_CLOSED)).toMatch(
      /^Blockfrost closed Midnight Preprod on 30 December 2026 .* set the LIVE_PREPROD_RPC, LIVE_PREPROD_INDEXER_HTTP, LIVE_PREPROD_INDEXER_WS repository secrets, or locally write others with midnight-cast config init/,
    );
    expect(uncheckableReason("preprod", OWN, ALL_CLOSED)).toBeUndefined();
    expect(uncheckableReason("mainnet", {}, PREPROD_CLOSED)).toBeUndefined();
    expect(uncheckableReason("mainnet", {}, ALL_CLOSED)).toContain("Blockfrost closed Midnight Mainnet on 31 January 2027");
    // Other endpoints in the config count too, as a maintainer writes them with config init.
    initConfig({ network: "mainnet", rpc: OWN.LIVE_PREPROD_RPC, indexerHttp: OWN.LIVE_PREPROD_INDEXER_HTTP, indexerWs: OWN.LIVE_PREPROD_INDEXER_WS });
    expect(uncheckableReason("mainnet", {}, ALL_CLOSED)).toBeUndefined();
    // Preview is Midnight's own, not Blockfrost's.
    expect(uncheckableReason("preview", {}, ALL_CLOSED)).toBeUndefined();
  });
});
