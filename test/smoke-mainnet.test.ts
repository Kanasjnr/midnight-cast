import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { parseEnvelope } from "./schema.js";
import { liveEndpoints, uncheckableReason } from "../scripts/live-endpoints.js";

const execFileAsync = promisify(execFile);
// Through CI's own mainnet endpoints, or through Blockfrost with a project ID until Blockfrost closes mainnet.
const unchecked = uncheckableReason("mainnet");
if (process.env.INTEGRATION === "1" && unchecked) console.warn(`mainnet smoke tests skipped: ${unchecked}`);
const enabled =
  process.env.INTEGRATION === "1" &&
  !unchecked &&
  Boolean(liveEndpoints("mainnet") || process.env.BLOCKFROST_MAINNET_PROJECT_ID || process.env.BLOCKFROST_PROJECT_ID);
const cli = join(process.cwd(), "dist", "cli.js");

async function runMn(
  args: string[],
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync("node", [cli, ...args], {
      timeout: 45000,
    });
    return { stdout, stderr, code: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      code: e.code ?? 1,
    };
  }
}

describe.skipIf(!enabled)("smoke (live mainnet)", () => {
  it("midnight-cast ping mainnet", async () => {
    const { code, stdout } = await runMn(["ping", "mainnet", "--json"]);
    expect(code).toBe(0);
    const parsed = parseEnvelope(stdout) as {
      data: { network: string; table: Array<{ service: string; status: string }> };
    };
    expect(parsed.data.network).toBe("mainnet");
    expect(parsed.data.table.find((r) => r.service === "rpc")?.status).toBe("OK");
    expect(parsed.data.table.find((r) => r.service === "indexer")?.status).toBe("OK");
  });

  it("midnight-cast tip mainnet", async () => {
    const { stdout, code } = await runMn(["tip", "mainnet", "--json", "--threshold", "10000"]);
    expect(code).toBe(0);
    const parsed = parseEnvelope(stdout) as {
      data: { rpcHeight: number; indexerHeight: number };
    };
    expect(parsed.data.rpcHeight).toBeGreaterThan(0);
    expect(parsed.data.indexerHeight).toBeGreaterThan(0);
  });

  it("midnight-cast versions mainnet reports a consistent live stack", async () => {
    const { stdout } = await runMn(["versions", "mainnet", "--json", "--no-local"]);
    const parsed = parseEnvelope(stdout) as {
      error: { message: string } | null;
      data: {
        network: string;
        live: { nodeVersion: string; runtimeSpecVersion: number; indexerProtocolVersion: number };
        checks: Array<{ label: string; ok: boolean }>;
      };
    };
    expect(parsed.data, parsed.error?.message).toBeDefined();
    expect(parsed.data.network).toBe("mainnet");
    expect(parsed.data.live.nodeVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(parsed.data.live.indexerProtocolVersion).toBe(parsed.data.live.runtimeSpecVersion);
    expect(parsed.data.checks.find((c) => c.label === "indexer-api")?.ok).toBe(true);
  });
});
