import { describe, expect, it } from "vitest";
import { decodeCommand } from "../src/commands/decode.js";
import { LEDGER_8_ROW, withSupportMatrix } from "./support-matrix-override.js";

function decodeRaw(raw: string, network?: string) {
  const result = decodeCommand([], { json: true, raw, ...(network ? { network } : {}) });
  const data = result.data as { decodings: Array<Record<string, unknown>> };
  return { ok: result.ok, decodings: data?.decodings ?? [], next: (result.next ?? []).map((s) => s.command) };
}

describe("decode --raw recognises messages from current tooling", () => {
  it("UnsupportedBlockVersion from toolkit 1.0.0 on runtime 1.0.300, from before the Ledger 9 upgrade", () => {
    const result = decodeRaw("Error: UnsupportedBlockVersion(1000300)", "preprod");
    expect(result.decodings).toEqual([
      expect.objectContaining({
        kind: "message",
        id: "unsupported-block-version",
        description: expect.stringContaining("which Preprod ran before its Ledger 9 upgrade. Those blocks are still in the chain's history"),
        fix: "Upgrade the node and toolkit to 2.1.300 or later, which Preprod runs now.",
      }),
    ]);
    expect(result.next).toEqual(["midnight-cast versions preprod"]);
  });

  it("says only the networks that forked in place hold the pre-fork runtime, and nothing about other old ones", () => {
    const [any] = decodeRaw("UnsupportedBlockVersion(1000300)").decodings;
    expect(any).toMatchObject({ description: expect.stringContaining("which Preview, Preprod and Mainnet ran before their Ledger 9 upgrade"), fix: expect.stringContaining("2.1.101 or later for Preview, 2.1.300 or later for Preprod and Mainnet") });
    // Preview crossed the fork in place too, at block 1572, so its history holds those blocks.
    const [preview] = decodeRaw("UnsupportedBlockVersion(1000300)", "preview").decodings;
    expect(preview).toMatchObject({ description: expect.stringContaining("which Preview ran before its Ledger 9 upgrade. Those blocks are still in the chain's history") });
    // A network not known to have forked in place gets what the public networks did.
    const [local] = decodeRaw("UnsupportedBlockVersion(1000300)", "local").decodings;
    expect(local!.description).toContain("which Preview, Preprod and Mainnet ran before their Ledger 9 upgrade");
    expect(local!.description).toContain("Those blocks are still in each of those chains' history, so a node or toolkit syncing one of them");
    expect(decodeRaw("UnsupportedBlockVersion(42)").decodings[0]).toMatchObject({
      description: "The tool reading the chain doesn't know runtime spec_version 42.",
      fix: "Upgrade the node, toolkit or indexer to a release that supports this runtime.",
    });
  });

  it("gives the neutral message for the pre-fork runtime when the matrix has none of the public networks", () =>
    withSupportMatrix({ local: { node: "2.1.101", runtimeSpec: 2001100, ledger: "9.1.0.0" } }, () => {
      expect(decodeRaw("UnsupportedBlockVersion(1000300)", "local").decodings[0]).toMatchObject({
        description: "The tool reading the chain doesn't know runtime spec_version 1000300.",
      });
    }, { only: true }));

  it("UnsupportedBlockVersion on a Ledger 9 runtime names the networks that run it", () => {
    expect(decodeRaw("Error: UnsupportedBlockVersion(2001300)").decodings).toEqual([
      expect.objectContaining({
        id: "unsupported-block-version",
        description: expect.stringContaining("which Preprod and Mainnet run"),
        fix: "Upgrade the node and toolkit to 2.1.300 or later, which Preprod and Mainnet run on this runtime.",
      }),
    ]);
  });

  it("treats the first Ledger 9 runtime as history on the networks that moved past it", () => {
    const [any] = decodeRaw("UnsupportedBlockVersion(2001100)").decodings;
    expect(any).toMatchObject({
      description: expect.stringContaining("which Preview runs, and Preprod and Mainnet ran from their Ledger 9 fork until moving to a later runtime"),
      fix: "Upgrade the node and toolkit to the version the network runs now: 2.1.101 or later for Preview, 2.1.300 or later for Preprod and Mainnet.",
    });
    expect(decodeRaw("UnsupportedBlockVersion(2001100)", "mainnet").decodings[0]).toMatchObject({
      description: expect.stringContaining("which Mainnet ran from its Ledger 9 fork until moving to a later runtime"),
      fix: "Upgrade the node and toolkit to 2.1.300 or later, which Mainnet runs now.",
    });
    expect(decodeRaw("UnsupportedBlockVersion(2001100)", "preview").decodings[0]).toMatchObject({
      fix: "Upgrade the node and toolkit to 2.1.101 or later, which Preview runs on this runtime.",
    });
  });

  it("the indexer's wording of the same error, for another runtime", () => {
    const result = decodeRaw("Unsupported node version 2000000");
    expect(result.decodings).toEqual([
      expect.objectContaining({ id: "unsupported-block-version", description: expect.stringContaining("2000000") }),
    ]);
  });

  it("Blockfrost without a project token", () => {
    const result = decodeRaw(
      '{"error":"Forbidden","message":"Missing project token. Please include project_id in your request.","status_code":403}',
    );
    expect(result.decodings).toEqual([expect.objectContaining({ id: "blockfrost-missing-token" })]);
    expect(result.next).toEqual(["midnight-cast config show --network <network>"]);
  });

  it("Blockfrost with a wrong or other-network token", () => {
    const result = decodeRaw('{"error":"Forbidden","message":"Invalid project token.","status_code":403}', "preprod");
    expect(result.decodings).toEqual([expect.objectContaining({ id: "blockfrost-invalid-token" })]);
    expect(result.next).toEqual(["midnight-cast config show --network preprod"]);
  });

  it("a failure from a retired mainnet or preprod host", () => {
    const mainnet = decodeRaw("getaddrinfo ENOTFOUND indexer.mainnet.midnight.network");
    expect(mainnet.decodings).toEqual([expect.objectContaining({ id: "retired-midnight-host", name: "Retired mainnet endpoint" })]);
    expect(mainnet.next).toEqual(["midnight-cast config init --network mainnet --rpc <node RPC URL> --indexer-http <indexer GraphQL URL> --indexer-ws <indexer WebSocket URL>"]);
    // Blockfrost, which served them after, is shutting down too, so the fix doesn't send people to it.
    expect(mainnet.decodings[0]).toMatchObject({ description: expect.stringMatching(/Midnight Mainnet clos(?:es|ed) on 31 January 2027/), fix: expect.not.stringContaining("project ID") });
    // What the preprod indexer answers since its shutdown, with HTTP 410.
    const preprod = decodeRaw(
      '{"errors":[{"message":"indexer.preprod.midnight.network was decommissioned on 2026-10-09. Use indexer.preprod.shielded.tools, or the Blockfrost-hosted indexer.","extensions":{"code":"ENDPOINT_DECOMMISSIONED"}}],"data":null}',
    );
    expect(preprod.decodings).toEqual([
      expect.objectContaining({ id: "retired-midnight-host", description: expect.stringContaining("retired on 2026-10-09"), fix: expect.stringContaining("a node and indexer of your own") }),
    ]);
    expect(preprod.next).toEqual(["midnight-cast config init --network preprod --rpc <node RPC URL> --indexer-http <indexer GraphQL URL> --indexer-ws <indexer WebSocket URL>"]);
  });

  it("output from Compact 0.35, which targets ledger 9", () => {
    for (const raw of [
      "this circuit requires --feature-zkir-v3",
      "proof server does not support ZKIR 3.1",
      "TypeError: ContractModuleProvider.resolve is not a function",
      "Cannot find module '@midnight-ntwrk/ledger-v9'",
      '"@midnight-ntwrk/compact-runtime": "^0.20.0"',
      "compact-runtime@~0.20.1",
    ]) {
      expect(decodeRaw(raw).decodings, raw).toEqual([expect.objectContaining({ id: "compact-ledger-9" })]);
    }
  });

  it("leaves Ledger 9 builds alone on Ledger 9 networks", () => {
    const raw = '"@midnight-ntwrk/compact-runtime": "^0.21.0"';
    // Every network runs Ledger 9, where these are the normal packages, so decode doesn't claim the message.
    for (const network of ["preview", "preprod", "mainnet"]) expect(decodeRaw(raw, network).decodings, network).toEqual([]);
    // Whatever Compact runtime it names: checking a project's pins against the network is versions --project-dir's job.
    expect(decodeRaw('"@midnight-ntwrk/compact-runtime": "^0.20.0" and @midnight-ntwrk/ledger-v9', "preview").decodings).toEqual([]);
    expect(decodeRaw("Error: proof failed at node_modules/@midnight-ntwrk/ledger-v9/dist/index.js:12", "preview").ok).toBe(false);
    // A paste that is only a marker says it's normal there, rather than failing as an unknown ledger name.
    for (const marker of ["ContractModuleProvider", "--feature-zkir-v3"]) {
      const result = decodeCommand([], { json: true, raw: marker, network: "preprod" });
      expect(result.ok, marker).toBe(false);
      expect(result.error, marker).toContain("normal on Preprod: it runs Ledger 9");
    }
    const anyNetwork = decodeRaw(raw);
    expect(anyNetwork.decodings[0]).toMatchObject({
      description: expect.stringContaining("Preview, Preprod and Mainnet run Ledger 9."),
      fix: "Keep this build, and pin the Compact runtime from the support matrix.",
    });
    expect(anyNetwork.next.some((command) => command.startsWith("midnight-cast decode"))).toBe(false);
  });

  it("advises Compact 0.31 only for a network whose matrix still says Ledger 8", () =>
    withSupportMatrix({ preprod: LEDGER_8_ROW }, () => {
      const raw = '"@midnight-ntwrk/compact-runtime": "^0.21.0"';
      const [preprod] = decodeRaw(raw, "preprod").decodings;
      expect(preprod).toMatchObject({ description: expect.stringContaining("still runs Ledger 8"), fix: expect.stringContaining("compact update 0.31") });
      expect(preprod!.fix).toContain("0.16.0");
      expect(decodeRaw(raw).decodings[0]).toMatchObject({
        description: expect.stringContaining("Preview and Mainnet run Ledger 9; Preprod still runs Ledger 8"),
        fix: expect.stringMatching(/^On Preview and Mainnet, keep this build.*On Preprod, run compact update 0\.31.*--network/),
      });
    }));

  it("recognises any Compact runtime from 0.20 on, not only 0.2x", () => {
    for (const raw of ['"@midnight-ntwrk/compact-runtime": "^0.30.0"', "compact-runtime@1.0.2"]) {
      expect(decodeRaw(raw).decodings, raw).toEqual([expect.objectContaining({ id: "compact-ledger-9" })]);
    }
    expect(decodeRaw('"@midnight-ntwrk/compact-runtime": "0.16.0"').ok).toBe(false);
    expect(decodeRaw("compact-runtime 0.16.0").ok).toBe(false);
    expect(decodeRaw('"@midnight-ntwrk/compact-runtime": "0.20.x"').decodings).toEqual([expect.objectContaining({ id: "compact-ledger-9" })]);
    // Versions are compared as numbers, and read whole.
    expect(decodeRaw('"@midnight-ntwrk/compact-runtime": "0.100.0"').decodings).toEqual([expect.objectContaining({ id: "compact-ledger-9" })]);
    expect(decodeRaw("compact-runtime: 3.1.").ok).toBe(false);
    expect(decodeRaw('"@midnight-ntwrk/compact-runtime": "0.16.0", then "@midnight-ntwrk/compact-runtime": "0.22.0"').decodings).toEqual([
      expect.objectContaining({ id: "compact-ledger-9" }),
    ]);
  });

  it("gives each network its own version when they differ", () =>
    withSupportMatrix({ preprod: { indexer: "4.4.200" } }, () => {
      expect(decodeRaw("Unsupported node version 2001300").decodings[0]).toMatchObject({
        fix: "Upgrade the indexer to the version the network runs on this runtime: 4.4.200 or later for Preprod, 4.4.101 or later for Mainnet.",
      });
    }));

  it("tells the indexer, not the node, to upgrade when the indexer reports the runtime", () => {
    expect(decodeRaw("Unsupported node version 2001300").decodings).toEqual([
      expect.objectContaining({
        description: expect.stringContaining("An indexer built for an older runtime"),
        fix: "Upgrade the indexer to 4.4.101 or later, which Preprod and Mainnet run on this runtime.",
      }),
    ]);
  });

  it("OutOfDustValidityWindow notes the first-in-block indexer bug", () => {
    const result = decodeRaw("1010: Invalid Transaction: Custom error: 171", "preprod");
    expect(result.decodings.map((d) => d.kind)).toEqual(["substrate", "ledger"]);
    expect(result.decodings[1]).toMatchObject({ name: "OutOfDustValidityWindow", relatedHint: expect.stringContaining("4.3.5") });
    expect(result.next).toContain("midnight-cast versions preprod");
  });

  it("TransactionApplicationError notes the node 1.0.300 mainnet sync halt", () => {
    const result = decodeRaw("Transaction(3) failed due to Invalid(Custom(182)). Aborting the rest of the block execution.", "mainnet");
    expect(result.decodings).toEqual([
      expect.objectContaining({ code: 182, name: "TransactionApplicationError", relatedHint: expect.stringContaining("#1788979") }),
    ]);
    expect(result.next).toContain("midnight-cast versions mainnet");
    expect(decodeRaw("Invalid(Custom(182))", "preprod").decodings[0]).not.toHaveProperty("relatedHint");
  });

  it("deserialization codes note the stricter encoding of ledgers 8.1.2 and 8.1.3", () => {
    const result = decodeRaw("1010: Invalid Transaction: Custom error: 1");
    expect(result.decodings[1]).toMatchObject({ code: 1, relatedHint: expect.stringContaining("8.1.2") });
    expect(result.decodings[1]).toMatchObject({ relatedHint: expect.stringContaining("Since ledger 8.1.3 (node 1.0.400)") });
  });

  it("reads \"ledger N\" as a code only when the text says it is one", () => {
    expect(decodeRaw("ledger error 9").decodings).toEqual([expect.objectContaining({ kind: "ledger", code: 9 })]);
    expect(decodeRaw("compact-runtime 0.20.0 targets ledger 9").decodings).toEqual([
      expect.objectContaining({ id: "compact-ledger-9" }),
    ]);
    expect(decodeRaw("rejected by ledger 8.1.2").ok).toBe(false);
  });

  it("still fails for text it doesn't know", () => {
    expect(decodeRaw("something unrelated went wrong").ok).toBe(false);
  });
});
