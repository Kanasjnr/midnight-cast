import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { decodeCommand } from "../src/commands/decode.js";
import { explainCommand } from "../src/commands/explain.js";
import { ALL_REFS, examplesForLedgerCode, examplesForTopic, examplesLedgerNote, resolveLinks } from "../src/lib/example-links.js";
import { loadExamplesIndex } from "../src/lib/examples-index.js";
import { loadDataJson } from "../src/lib/data-path.js";
import { formatDate, type BundledReports } from "../src/lib/examples-report.js";
import { examplesToolchainChecks, examplesUpgrade, findCompactFiles, findPragmas, nodeAdmits, satisfies } from "../src/lib/examples-toolchain.js";
import { LEDGER_8_ROW, withSupportMatrix } from "./support-matrix-override.js";

const root = mkdtempSync(join(tmpdir(), "examples-links-"));
// The ledger notes read the support matrix, which a user's own override would change: use an empty config home.
const configHome = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = join(root, "config");
afterAll(() => {
  if (configHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = configHome;
  rmSync(root, { recursive: true, force: true });
});
const toolchain = loadExamplesIndex().toolchain;

function project(name: string, packageJson: object, files: Record<string, string> = {}): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(packageJson));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

describe("the examples' toolchain against a project", () => {
  it("reads pragma constraints the way Compact writes them", () => {
    expect(satisfies("0.23", "0.23")).toBe(true);
    expect(satisfies("0.23.0", "0.23")).toBe(true);
    expect(satisfies("0.23", "0.24")).toBe(false);
    expect(satisfies(">= 0.25.0", "0.23")).toBe(false);
    expect(satisfies(">= 0.16 && <= 0.23", "0.23")).toBe(true);
    expect(satisfies(">= 0.16 && <= 0.20", "0.23")).toBe(false);
    expect(satisfies(">= 0.16 || 0.23", "0.23")).toBe(true);
    expect(satisfies("(>= 0.20)", "0.23")).toBeUndefined();
  });

  it("reads package ranges, and leaves out what isn't a version", () => {
    expect(satisfies("^4.1.0", "4.1.1")).toBe(true);
    expect(satisfies("^1.0.4", "1.2.0")).toBe(true);
    expect(satisfies("~4.0.0", "4.1.1")).toBe(false);
    expect(satisfies("4.0.0", "4.1.1")).toBe(false);
    expect(satisfies("latest", "4.1.1")).toBeUndefined();
    expect(satisfies("workspace:^", "4.1.1")).toBeUndefined();
  });

  it("reads a declared Node.js version or range", () => {
    expect(nodeAdmits("22", "22")).toBe(true);
    expect(nodeAdmits("v22.3.0", "22")).toBe(true);
    expect(nodeAdmits(">=22.0.0", "22")).toBe(true);
    expect(nodeAdmits(">=18 <21", "22")).toBe(false);
    expect(nodeAdmits("20 || 22", "22")).toBe(true);
    expect(nodeAdmits("^20.19.0 || >=22.12.0", "22")).toBe(true);
    expect(nodeAdmits("^20", "22")).toBe(false);
    expect(nodeAdmits("lts/*", "22")).toBeUndefined();
  });

  it("flags what differs from the examples, and checks only what the project declares", () => {
    const dir = project(
      "old",
      { engines: { node: "^20" } },
      { "contract/c.compact": "pragma language_version >= 0.16 && <= 0.20;\n", "node_modules/x/d.compact": "pragma language_version 0.99;\n" },
    );
    const checks = examplesToolchainChecks(toolchain, {
      dir,
      packages: {
        "@midnight-ntwrk/midnight-js-contracts": "4.0.0",
        "@midnightntwrk/midnight-js-types": "4.1.1",
        "@midnight-ntwrk/wallet-sdk": "1.0.4",
        "@midnight-ntwrk/testkit-js": "^6.0.0",
        "@midnightntwrk/compact-runtime": "0.21.0",
      },
    });
    // The examples name their packages in the @midnightntwrk scope since Midnight.js 6, and compact-runtime in the old
    // one; a project's packages are matched in either.
    expect(checks.map((c) => [c.label, c.live, c.ok])).toEqual([
      ["midnight-js", "4.0.0, 4.1.1", false],
      ["testkit-js", "^6.0.0", true],
      ["compact-runtime", "0.21.0", false],
      ["wallet-sdk", "1.0.4", false],
      ["pragma language_version", ">= 0.16 && <= 0.20", false],
      ["node.js", "^20", false],
    ]);
    expect(checks[3]!.note).toBe(`the official examples run ${toolchain["wallet SDK"]}`);
    expect(findPragmas(dir).map((p) => p.constraint)).toEqual([">= 0.16 && <= 0.20"]);
  });

  it("checks a midnight-js package the examples pin on their own against that pin, prereleases exactly", () => {
    // The examples pinned midnight-js-network-id to an rc this way until 5.0.1; a made-up toolchain keeps the path tested.
    const pinned = { "@midnight-ntwrk/midnight-js-*": "5.0.0", "@midnight-ntwrk/midnight-js-network-id": "5.0.0-rc.5" };
    const verdicts = (packages: Record<string, string>) =>
      examplesToolchainChecks(pinned, { dir: join(root, "none"), packages }).map((c) => [c.label, c.live, c.ok]);
    expect(verdicts({ "@midnight-ntwrk/midnight-js-network-id": "5.0.0-rc.5", "@midnight-ntwrk/midnight-js-contracts": "5.0.0" })).toEqual([
      ["midnight-js", "5.0.0", true],
      ["midnight-js-network-id", "5.0.0-rc.5", true],
    ]);
    expect(verdicts({ "@midnight-ntwrk/midnight-js-network-id": "^5.0.0" })).toEqual([["midnight-js-network-id", "^5.0.0", false]]);
    expect(verdicts({ "@midnight-ntwrk/midnight-js-network-id": "^5.0.0-rc.5" })).toEqual([["midnight-js-network-id", "^5.0.0-rc.5", true]]);
    // A spec that isn't a version can't be compared with the pin, so it's left out rather than called different.
    expect(verdicts({ "@midnight-ntwrk/midnight-js-network-id": "workspace:*" })).toEqual([]);
  });

  it("points a project a major version behind at the examples' own move, in the example closest to it", () => {
    const index = loadExamplesIndex();
    expect(index.migration).toEqual({ pr: 88, url: "https://github.com/midnightntwrk/midnight-examples/pull/88", midnightJs: 5, examples: expect.any(Object) });
    for (const [name, files] of Object.entries(index.migration!.examples)) {
      for (const file of files) {
        expect(file.path.startsWith(`examples/${name}/`), file.path).toBe(true);
        expect(file.url).toMatch(/^https:\/\/github\.com\/midnightntwrk\/midnight-examples\/pull\/88\/files#diff-[0-9a-f]{64}$/);
      }
    }
    const upgrade = (name: string, packages: Record<string, string>, files: Record<string, string> = {}) => {
      const dir = project(name, { dependencies: packages }, files);
      const compactFiles = findCompactFiles(dir);
      return examplesUpgrade(index, examplesToolchainChecks(toolchain, { dir, packages, compactFiles }), compactFiles);
    };
    const party = upgrade("party", { "@midnight-ntwrk/midnight-js-contracts": "4.1.1" }, { "contract/private-party.compact": "pragma language_version 0.23;\n" });
    expect(party).toMatchObject({ pr: 88, example: "private-party", files: expect.arrayContaining([expect.objectContaining({ path: "examples/private-party/src/sponsor.ts" })]) });
    expect(upgrade("other", { "@midnight-ntwrk/midnight-js-contracts": "^4.0.0" })?.example).toBe("hello-world");
    // An example gone upstream since the migration still points its projects at their own changes.
    expect(upgrade("election", { "@midnight-ntwrk/midnight-js-contracts": "4.1.1" }, { "contract/election.compact": "pragma language_version 0.23;\n" })?.example).toBe("election");
    // On the Midnight.js #88 moved to, or later: the ledger move is made. A project on 5 is behind the examples' 6, and
    // the check says so, but #88 isn't the move it needs.
    expect(upgrade("ledger-9", { "@midnight-ntwrk/midnight-js-contracts": "5.0.1" })).toBeUndefined();
    expect(upgrade("current", { "@midnightntwrk/midnight-js-contracts": "6.0.0" })).toBeUndefined();
    // A range that also admits 5 has made the move, though it fails the check against the examples' 6.
    expect(upgrade("either", { "@midnight-ntwrk/midnight-js-contracts": "^4.0.0 || ^5.0.0" })).toBeUndefined();
    expect(upgrade("span", { "@midnight-ntwrk/midnight-js-contracts": ">=4.0.0 <6" })).toBeUndefined();
    // Halfway through the move is still behind.
    expect(upgrade("mixed", { "@midnight-ntwrk/midnight-js-contracts": "4.1.1", "@midnight-ntwrk/midnight-js-types": "5.0.0" })?.example).toBe("hello-world");
    expect(upgrade("none", {})).toBeUndefined();
    // A package pinned on its own, an upper bound below the major, and a contract without a pragma.
    expect(upgrade("network-id", { "@midnight-ntwrk/midnight-js-contracts": "5.0.0", "@midnight-ntwrk/midnight-js-network-id": "^4.0.0" })).toBeDefined();
    expect(upgrade("upper", { "@midnight-ntwrk/midnight-js-contracts": "<5.0.0" })).toBeDefined();
    expect(upgrade("no-pragma", { "@midnight-ntwrk/midnight-js-contracts": "4.1.1" }, { "contract/private-bid.compact": "export circuit bid(): [] {}\n" })?.example).toBe("private-bid");
  });

  it("skips unreadable contracts and only looks for pragmas inside a project", () => {
    const dir = project("broken", {}, { "contract/ok.compact": "pragma language_version 0.23;\n" });
    symlinkSync(join(dir, "missing.compact"), join(dir, "contract", "dangling.compact"));
    expect(() => examplesToolchainChecks(toolchain, { dir })).not.toThrow();
    expect(findPragmas(dir).map((p) => p.constraint)).toEqual(["0.23"]);
    const loose = join(root, "not-a-project");
    mkdirSync(join(loose, "contract"), { recursive: true });
    writeFileSync(join(loose, "contract", "c.compact"), "pragma language_version 0.10;\n");
    expect(examplesToolchainChecks(toolchain, { dir: loose })).toEqual([]);
  });

  it("finds nothing to compare in a project with no Midnight packages, pragmas or Node version", () => {
    expect(examplesToolchainChecks(toolchain, { dir: project("empty", {}) })).toEqual([]);
  });
});

describe("working code for what decode and explain identify", () => {
  it("links each kind of ledger error to the code that fixes it in practice, and nothing else", () => {
    expect(examplesForLedgerCode(170)).toEqual([expect.objectContaining({ example: "hello-world", path: "examples/hello-world/src/wallet.ts" })]);
    expect(examplesForLedgerCode(138)).toEqual([expect.objectContaining({ example: "private-party", path: "examples/private-party/src/sponsor.ts" })]);
    expect(examplesForLedgerCode(126)[0]).toMatchObject({ example: "token-transfers" });
    expect(examplesForLedgerCode(124)[0]?.about).toContain("Receiving a shielded coin");
    for (const code of [155, 168, 169, 189, 190, 191]) expect(examplesForLedgerCode(code), String(code)).toEqual([]);
    for (const link of examplesForLedgerCode(170)) expect(link.url).toContain(loadExamplesIndex().commit);
  });

  it("puts the links in decode's output", () => {
    const ledger = decodeCommand(["170"], { json: true });
    expect(ledger.data).toMatchObject({ code: 170, examples: [expect.objectContaining({ example: "hello-world" })] });
    const message = decodeCommand([], { json: true, raw: "Wallet.InsufficientFunds: Insufficient Funds: could not balance dust" });
    const decoded = (message.data as { decodings: Array<{ id?: string; examples?: Array<{ example: string; path: string }> }> }).decodings[0]!;
    expect(decoded.id).toBe("wallet-insufficient-dust");
    expect(decoded.examples?.map((e) => e.path)).toEqual([
      "examples/hello-world/ui/src/lib/errors.ts",
      "examples/private-party/src/sponsor.ts",
      "examples/hello-world/src/wallet.ts",
    ]);
    expect(decodeCommand([], { json: true, raw: "Wallet.InsufficientFunds: not enough NIGHT" }).ok).toBe(false);
  });

  // Every network runs Ledger 9 now, so these use a matrix override with preprod still on Ledger 8.
  const onLedger8 = <T>(work: () => T) => withSupportMatrix({ preprod: LEDGER_8_ROW }, work);

  it("adds no ledger note while every network runs the examples' ledger", () => {
    for (const network of [undefined, "preview", "preprod", "mainnet"]) expect(examplesLedgerNote(network), network).toBeUndefined();
    expect(decodeCommand(["170"], { json: true, network: "preprod" }).data).not.toHaveProperty("examplesNote");
    expect(explainCommand("dust", { json: true }).data).not.toHaveProperty("examplesNote");
  });

  it("says which ledger the linked code targets when a network runs another", () =>
    onLedger8(() => {
      expect(examplesLedgerNote("preprod")).toBe("This code targets Ledger 9, and Preprod runs Ledger 8, so its APIs may not match.");
      expect(examplesLedgerNote("preview")).toBeUndefined();
      expect(examplesLedgerNote()).toBe("This code targets Ledger 9, which Preview and Mainnet run; Preprod runs Ledger 8, so its APIs may not match there.");
      expect(decodeCommand(["170"], { json: true, network: "preprod" }).data).toMatchObject({ examplesNote: examplesLedgerNote("preprod") });
      expect(decodeCommand(["170"], { json: true, network: "mainnet" }).data).not.toHaveProperty("examplesNote");
      expect(decodeCommand(["155"], { json: true, network: "preprod" }).data).not.toHaveProperty("examplesNote");
      expect(explainCommand("dust", { json: true }).data).toMatchObject({ examplesNote: examplesLedgerNote() });
      expect(explainCommand("1010", { json: true }).data).not.toHaveProperty("examplesNote");
      expect(explainCommand("dust", { json: true, network: "preprod" }).data).toMatchObject({ examplesNote: examplesLedgerNote("preprod") });
      expect(explainCommand("dust", { json: true, network: "mainnet" }).data).not.toHaveProperty("examplesNote");
      // A network the matrix gives no ledger for gets the general note.
      expect(examplesLedgerNote("local")).toBe(examplesLedgerNote());
    }));

  it("says the note once when a raw error decodes to several codes", () =>
    onLedger8(() => {
      const text = decodeCommand([], { raw: "Custom error: 170 then Custom error: 196", network: "preprod" }).data as string;
      expect(text.match(/^Kind: {3}ledger/gm)).toHaveLength(2);
      expect(text.match(/^Note: {3}This code targets/gm)).toHaveLength(1);
    }));

  it("leaves the note out rather than fail on a broken support-matrix override", () => {
    const dir = join(root, "config", "midnight-cast");
    mkdirSync(dir, { recursive: true });
    for (const broken of ["{ not json", "{}"]) {
      writeFileSync(join(dir, "support-matrix.json"), broken);
      expect(examplesLedgerNote("preprod")).toBeUndefined();
      expect(explainCommand("dust", { json: true }).ok).toBe(true);
    }
    rmSync(join(dir, "support-matrix.json"));
  });

  it("names only declarations the pinned index has", () => {
    expect(resolveLinks(ALL_REFS)).toHaveLength(ALL_REFS.length);
  });

  it("explains a slow wallet sync with the examples' measurements, and links the code", () => {
    const sync = explainCommand("sync", { json: true }).data as { text: string; examples: Array<{ example: string }> };
    const latest = Object.values(loadDataJson<BundledReports>("examples-reports.json").reports)
      .filter((r) => r.timings?.coldSyncMinutes !== undefined)
      .sort((a, b) => b.date.localeCompare(a.date))[0]!;
    expect(sync.text).toContain(`node ${latest.nodeVersion} run (${formatDate(latest.date)})`);
    expect(sync.text).toContain(`${latest.timings!.coldSyncMinutes} minutes for a first sync from genesis`);
    expect(sync.text).toContain(`/blob/${loadExamplesIndex().commit}/FAST-SYNC.md`);
    expect(sync.examples).toEqual([expect.objectContaining({ example: "hello-world" })]);
    expect(examplesForTopic("dust").map((l) => l.example)).toEqual(["private-party", "hello-world"]);
    expect((explainCommand("1010", { json: true }).data as object)).not.toHaveProperty("examples");
    expect(explainCommand("constructor", { json: true })).toMatchObject({ ok: false, error: expect.stringContaining("Unknown topic") });
  });
});
