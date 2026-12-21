import { describe, expect, it } from "vitest";
import { compare, deployedNodeReleases, NoReleaseForLedger,
  uncoveredReleases, hasDrift, parseCodeTable, requireCodeTable, tableDifference } from "../scripts/error-code-parity.js";

const NODE_SOURCE = `
  LedgerApiError::Deserialization(error) => match error {
    DeserializationError::NetworkId => 0,
    DeserializationError::LedgerState => 2,
  },
  MalformedError::NotNormalized => 117,
  InvalidError::ReplayProtectionViolation(rpv) => 193,
  MalformedError::Zswap(z) => match z {
    MalformedZswapErrorCode::Unknown => 127,
  },
`;

const expert = (code: string, name: string, description = "") => ({ code, name, source: "midnight-node", description });

describe("error code parity", () => {
  it("reads the node's LedgerApiError table", () => {
    expect([...parseCodeTable(NODE_SOURCE)]).toEqual([
      [0, ["NetworkId"]],
      [2, ["LedgerState"]],
      [117, ["NotNormalized"]],
      [193, ["ReplayProtectionViolation"]],
      [127, ["Unknown"]],
    ]);
  });

  it("treats a file without the table as a parser problem, not drift", () => {
    expect(() => requireCodeTable("pub fn unrelated() {}", "node-9/types.rs")).toThrow(/parser needs updating/);
  });

  it("accepts the type name for a prefixed (de)serialization variant", () => {
    const node = new Map([[2, ["DeserializationLedgerState"]]]);
    expect(hasDrift(compare({ "2": { name: "LedgerState" } }, node, [], "node-1"))).toBe(false);
  });

  it("reports codes missing from the map, extra codes and renames", () => {
    const node = new Map([
      [0, ["NetworkId"]],
      [117, ["NotNormalized"]],
    ]);
    const report = compare({ "0": { name: "NetworkIdentifier" }, "5": { name: "Gone" } }, node, [], "node-1");
    expect(report.missing).toEqual([{ code: 117, names: ["NotNormalized"] }]);
    expect(report.extra).toEqual([{ code: 5, name: "Gone" }]);
    expect(report.renamed).toEqual([{ code: 0, ours: "NetworkIdentifier", node: ["NetworkId"] }]);
    expect(hasDrift(report)).toBe(true);
  });

  it("fails on a Midnight Expert name conflict but only notes retired and undeployed codes", () => {
    const node = new Map([
      [117, ["NotNormalized"]],
      [193, ["ReplayProtectionViolation"]],
    ]);
    const ours = { "117": { name: "NotNormalized" }, "193": { name: "ReplayProtectionViolation" } };
    const notes = compare(
      ours,
      node,
      [expert("193", "ReplayProtectionViolation", "[RETIRED in current ledger] ..."), expert("242", "IntentTtlExpired")],
      "node-1",
    );
    expect(notes.expertRetiredButLive).toEqual([193]);
    expect(notes.expertNotDeployed).toEqual([242]);
    expect(hasDrift(notes)).toBe(false);

    const conflict = compare(ours, node, [expert("117", "NotNormalised")], "node-1");
    expect(conflict.expertConflicts).toEqual([{ code: 117, ours: "NotNormalized", expert: "NotNormalised" }]);
    expect(hasDrift(conflict)).toBe(true);
  });

  it("follows mainnet's node release and lists networks ahead of it", () => {
    const network = (minNode: string, ledger = "8.1.2") => ({ minNode, ledger }) as never;
    const { reference, others } = deployedNodeReleases({
      networks: { preview: network("2.0.0", "9.0.0"), preprod: network("1.0.300"), mainnet: network("1.0.300") },
    } as never);
    expect(reference).toEqual({ tag: "node-1.0.300", ledger: "8.1.2", networks: ["preprod", "mainnet"] });
    expect(others).toEqual([{ tag: "node-2.0.0", ledger: "9.0.0", networks: ["preview"] }]);
  });

  it("follows the release on the map's own ledger when mainnet has moved ahead of it", () => {
    const network = (minNode: string, ledger: string) => ({ minNode, ledger }) as never;
    const { reference, others } = deployedNodeReleases(
      { networks: { preview: network("2.1.101", "9.1.0.0"), preprod: network("1.0.400", "8.1.3"), mainnet: network("2.1.101", "9.1.0.0") } } as never,
      "8.1.3",
    );
    expect(reference).toEqual({ tag: "node-1.0.400", ledger: "8.1.3", networks: ["preprod"] });
    // A release on another ledger has its own map, so it isn't compared with this one.
    expect(others).toEqual([]);
  });

  it("checks a map for a ledger no network runs against the release it records", () => {
    const network = (minNode: string, ledger: string) => ({ minNode, ledger }) as never;
    const nine = { preview: network("2.1.101", "9.1.0.0"), preprod: network("2.1.101", "9.1.0.0"), mainnet: network("2.1.101", "9.1.0.0") };
    expect(deployedNodeReleases({ networks: nine } as never, "8.1.3", "node-1.0.400")).toEqual({
      reference: { tag: "node-1.0.400", ledger: "8.1.3", networks: [] },
      others: [],
    });
    expect(deployedNodeReleases({ networks: { ...nine, preview: network("2.2.0", "9.1.0.0") } } as never, "9.1.0.0").others).toEqual([
      { tag: "node-2.2.0", ledger: "9.1.0.0", networks: ["preview"] },
    ]);
    // Without a release of its own, it isn't compared with mainnet's, which is another ledger's table.
    expect(() => deployedNodeReleases({ networks: nine } as never, "8.1.3")).toThrow(NoReleaseForLedger);
  });

  it("matches a map to its ledger's major, and finds networks no map covers", () => {
    const network = (minNode: string, ledger: string) => ({ minNode, ledger }) as never;
    const matrix = { networks: { preview: network("2.2.0", "9.1.1.0"), preprod: network("3.0.0", "10.0.0"), mainnet: network("2.1.101", "9.1.0.0") } } as never;
    expect(deployedNodeReleases(matrix, "9.1.0.0").others).toEqual([{ tag: "node-2.2.0", ledger: "9.1.1.0", networks: ["preview"] }]);
    expect(uncoveredReleases(matrix, ["9.1.0.0", "8.1.3"])).toEqual([{ tag: "node-3.0.0", ledger: "10.0.0", networks: ["preprod"] }]);
  });

  it("still prefers mainnet's release among those on the map's ledger", () => {
    const network = (minNode: string, ledger: string) => ({ minNode, ledger }) as never;
    const { reference } = deployedNodeReleases(
      { networks: { preview: network("2.2.0", "9.1.0.0"), preprod: network("1.0.400", "8.1.3"), mainnet: network("2.1.101", "9.1.0.0") } } as never,
      "9.1.0.0",
    );
    expect(reference.tag).toBe("node-2.1.101");
  });

  it("describes how a newer node's table differs", () => {
    const reference = new Map([[182, ["TransactionApplicationError"]], [117, ["NotNormalized"]]]);
    const newer = new Map([[117, ["NotNormalized"]], [228, ["IntentTtlExpired"]]]);
    expect(tableDifference(reference, newer)).toEqual({ added: [228], removed: [182] });
  });
});
