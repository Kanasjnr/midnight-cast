// The service desk's runbooks (midnightntwrk/servicedesk), by the exact error strings its lookup table lists.
// scripts/runbooks-index.ts builds src/data/runbooks.json from that table; decode --raw links the runbook for
// each string it finds in a pasted error. Only the strings and links are bundled: a runbook's cause, fix and
// steps stay in the runbook, so its edits reach users without a midnight-cast release.

import { loadDataJson } from "./data-path.js";

export interface Runbook {
  title: string;
  url: string;
}

export interface RunbookLookup {
  /** Alternatives: the row matches when any of them is in the error. Each is substrings that must appear in order. */
  match: string[][];
  /** The rest of the row's error cell, when it says more than the strings: where the error comes from, or when it applies. */
  when?: string;
  /** Keys into runbooks: the runbooks the row links, the first being the one to read first. */
  runbooks: string[];
  /** The row's runbook cell, when it says more than one link: which runbook applies when. */
  advice?: string;
}

export interface RunbooksIndex {
  repo: string;
  /** The servicedesk commit the table was read at. */
  commit: string;
  runbooks: Record<string, Runbook>;
  lookups: RunbookLookup[];
}

export interface RunbookMatch {
  /** The error text that matched, its parts joined by " … ". */
  matched: string;
  runbooks: Runbook[];
  when?: string;
  advice?: string;
}

let cached: RunbooksIndex | undefined;
export const loadRunbooksIndex = (): RunbooksIndex => (cached ??= loadDataJson<RunbooksIndex>("runbooks.json"));

const NETWORKS = ["Preview", "Preprod", "Mainnet"];

/** Whether a row's context names only networks other than this one, such as "on Mainnet" for preview. */
function otherNetworksOnly(when: string | undefined, network: string): boolean {
  const named = NETWORKS.filter((name) => when?.includes(name));
  return named.length > 0 && !named.some((name) => name.toLowerCase() === network.toLowerCase());
}

/** Whether the parts appear in the text in order. */
// Strings the service desk lists bare that turn up in errors from any tool, not only Midnight's. A row that matches on
// one alone links its runbook only when the error also shows what the row is about, so a refused indexer connection
// isn't sent to the proof server's runbook, or an npm 404 for any package to the one for AI-written Midnight code.
const MIDNIGHT_PACKAGE = /@midnight-?ntwrk\//i;
const NEEDS_CONTEXT = new Map<string, RegExp>([
  ["connect ECONNREFUSED", /:6300\b|proof/i],
  ["Giving up.", /proof|proving/i],
  ["registry.npmjs.org", MIDNIGHT_PACKAGE],
  ["npm.pkg.github.com", MIDNIGHT_PACKAGE],
  ["No matching version found for", MIDNIGHT_PACKAGE],
  ["has no exported member named", MIDNIGHT_PACKAGE],
  ["is undefined for contract", /verifier|circuit|deploy/i],
  // Any web app's worker can fail this way: when the browser names the script, it has to be the prover's.
  ["Failed to construct 'Worker'", /^(?![\s\S]*Script at )|proof|prov(?:e|ing)|wasm|zkir|midnight/i],
  // The compiler's message. The runtime's ends "re-entrant cross-contract calls are not yet supported", with its own row.
  ["cross-contract calls are not yet supported", /^(?![\s\S]*re-entrant)/i],
]);

function inContext(text: string, parts: string[]): boolean {
  const needs = parts.length === 1 ? NEEDS_CONTEXT.get(parts[0]!) : undefined;
  return !needs || needs.test(text);
}

function inOrder(text: string, parts: string[]): boolean {
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    if (at === -1) return false;
    from = at + part.length;
  }
  return true;
}

/**
 * The runbook rows whose error strings appear in the text, longest match first, each runbook once: a shorter
 * row lists only the runbooks a longer one didn't, and none once its first runbook is listed, so "Invalid Transaction" adds nothing to
 * "1010: Invalid Transaction: Custom error:". With a network, a row whose context names only other networks,
 * such as "on Mainnet" on preview, is left out, and so is a match on a string too generic to stand alone without
 * what it's about in the error (NEEDS_CONTEXT).
 */
export function matchRunbooks(
  text: string,
  { network, index = loadRunbooksIndex() }: { network?: string; index?: RunbooksIndex } = {},
): RunbookMatch[] {
  const hits = index.lookups
    .flatMap((row, order) => {
      if (network && otherNetworksOnly(row.when, network)) return [];
      const hit = row.match.find((parts) => inOrder(text, parts) && inContext(text, parts));
      return hit ? [{ row, order, matched: hit.join(" … ") }] : [];
    })
    .sort((a, b) => b.matched.length - a.matched.length || a.order - b.order);
  const named = new Set<string>();
  return hits.flatMap(({ row, matched }) => {
    // A row's other runbooks apply only alongside its first, such as Blockfrost "with unshielded=false", so a row whose
    // first runbook a longer match already named adds nothing rather than putting a fallback first.
    if (named.has(row.runbooks[0]!)) return [];
    const keys = row.runbooks.filter((key) => !named.has(key));
    if (!keys.length) return [];
    for (const key of keys) named.add(key);
    const runbooks = keys.map((key) => index.runbooks[key]).filter((r): r is Runbook => r !== undefined);
    return [{ matched, runbooks, ...(row.when ? { when: row.when } : {}), ...(row.advice ? { advice: row.advice } : {}) }];
  });
}
