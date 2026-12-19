import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { missingProjectIdError } from "../src/lib/blockfrost.js";
import { NetworkError } from "../src/lib/network-error.js";
import { runAsMcpCall } from "../src/lib/surface.js";

/** Sets the date the code sees, leaving timers real. */
function setDate(date: Date) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(date);
}

describe("messages for MCP calls", () => {
  // The project-ID advice holds until Blockfrost closes a network, so the clock is set before preprod's closes.
  beforeEach(() => setDate(new Date("2026-12-19T12:00:00Z")));
  afterEach(() => vi.useRealTimers());

  it("say where an MCP server gets the Blockfrost ID instead of naming CLI flags", () => {
    // Outside the plugin: the plugin's variable, if this machine has one, changes the advice.
    const plugin = process.env.MIDNIGHT_CAST_PLUGIN_MAINNET_PROJECT_ID;
    delete process.env.MIDNIGHT_CAST_PLUGIN_MAINNET_PROJECT_ID;
    try {
      expect(missingProjectIdError("mainnet")).toContain("--project-id");
      const mcp = runAsMcpCall(() => missingProjectIdError("mainnet"));
      expect(mcp).toContain("this server's env in the MCP client's configuration");
      expect(mcp).not.toContain("--project-id");
    } finally {
      if (plugin !== undefined) process.env.MIDNIGHT_CAST_PLUGIN_MAINNET_PROJECT_ID = plugin;
    }
  });

  it("send Claude Code plugin users to the plugin's option", () => {
    process.env.MIDNIGHT_CAST_PLUGIN_PREPROD_PROJECT_ID = "";
    try {
      const plugin = runAsMcpCall(() => missingProjectIdError("preprod"));
      expect(plugin).toContain("Configure options");
      expect(plugin).toContain("export BLOCKFROST_PREPROD_PROJECT_ID");
      expect(plugin).toContain("Midnight Preprod project");
    } finally {
      delete process.env.MIDNIGHT_CAST_PLUGIN_PREPROD_PROJECT_ID;
    }
  });

  it("drop flag advice from network hints", () => {
    const cli = new NetworkError("RPC unreachable", "timeout", "RPC").hint!;
    const mcp = runAsMcpCall(() => new NetworkError("RPC unreachable", "timeout", "RPC").hint!);
    expect(cli).toContain("--rpc");
    expect(mcp).not.toMatch(/--\w/);
  });
});
