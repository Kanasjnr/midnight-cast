import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { join } from "node:path";
import { loadSupportMatrix } from "../src/lib/versions.js";
import { parseEnvelope } from "./schema.js";
import { uncheckableReason } from "../scripts/live-endpoints.js";

const execFileAsync = promisify(execFile);
// Preprod through CI's own endpoints, or through Blockfrost until Blockfrost closes it.
const unchecked = uncheckableReason("preprod");
if (process.env.INTEGRATION === "1" && unchecked) console.warn(`preprod integration tests skipped: ${unchecked}`);
const integration = process.env.INTEGRATION === "1" && !unchecked;
const cli = join(process.cwd(), "dist", "cli.js");

async function runMn(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync("node", [cli, ...args], {
      timeout: 30000,
      env,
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

describe.skipIf(!integration)("integration (live preprod)", () => {
  it("midnight-cast ping preprod", async () => {
    const { code, stdout } = await runMn(["ping", "preprod", "--json"]);
    expect(stdout).toContain('"ok"');
    expect(code).toBe(0);
  });

  it("midnight-cast tip preprod", async () => {
    const { stdout } = await runMn(["tip", "preprod", "--json", "--threshold", "10000"]);
    const parsed = parseEnvelope(stdout) as { ok: boolean; error: { message: string } | null; data: { rpcHeight: number } };
    expect(parsed.ok, parsed.error?.message).toBe(true);
    expect(parsed.data.rpcHeight).toBeGreaterThan(0);
  });

  it("midnight-cast decode 170", async () => {
    const { stdout } = await runMn(["decode", "170", "--json"]);
    const parsed = parseEnvelope(stdout) as { data: { name: string } };
    expect(parsed.data.name).toBe("InvalidDustSpendProof");
  });

  it("midnight-cast tx by hash on preprod", async () => {
    const hash =
      "e5c86fcd43eb9707e8f23d940e59a6c12ca7ad3ca7e9d2f1232843cc62de1b8c";
    const { stdout, code } = await runMn([
      "tx",
      hash,
      "--network",
      "preprod",
      "--json",
    ]);
    expect(code).toBe(0);
    const parsed = parseEnvelope(stdout) as {
      data: { id: number; status: string };
    };
    expect(parsed.data.id).toBe(232830);
    expect(parsed.data.status).toBeDefined();
  });

  // Bundled-matrix vs live drift is a network event, not a code regression:
  // Here we only assert invariants that hold regardless of the matrix.
  it("midnight-cast versions preprod judges against Midnight's published matrix", async () => {
    const { MN_OFFLINE: _, ...online } = process.env;
    const env = { ...online, XDG_CACHE_HOME: mkdtempSync(join(tmpdir(), "mc-cache-")) };
    const { stdout } = await runMn(["versions", "preprod", "--json", "--no-local"], env);
    const parsed = parseEnvelope(stdout) as { data: { matrixSource: { kind: string } } };
    expect(parsed.data.matrixSource.kind).toBe("upstream");
    const again = parseEnvelope((await runMn(["versions", "preprod", "--json", "--no-local"], env)).stdout) as typeof parsed;
    expect(again.data.matrixSource.kind).toBe("cache");
  });

  it("midnight-cast versions preprod reports a consistent live stack", async () => {
    const expectedNode = loadSupportMatrix().networks.preprod!.node;
    const { stdout } = await runMn(["versions", "preprod", "--json", "--no-local"]);
    const parsed = parseEnvelope(stdout) as {
      error: { message: string } | null;
      data: {
        expected: { node: string };
        live: {
          nodeVersion: string;
          runtimeSpecVersion: number;
          indexerProtocolVersion: number;
        };
        checks: Array<{ label: string; ok: boolean }>;
      };
    };
    expect(parsed.data, parsed.error?.message).toBeDefined();
    expect(parsed.data.expected.node).toBe(expectedNode);
    expect(parsed.data.live.nodeVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(parsed.data.live.runtimeSpecVersion).toBeGreaterThan(0);
    expect(parsed.data.live.indexerProtocolVersion).toBe(
      parsed.data.live.runtimeSpecVersion,
    );
    expect(parsed.data.checks.find((c) => c.label === "indexer-api")?.ok).toBe(true);
  });
});

describe("integration placeholder", () => {
  it("skipped unless INTEGRATION=1", () => {
    expect(integration || true).toBe(true);
  });
});
