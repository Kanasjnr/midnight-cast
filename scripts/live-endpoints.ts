// Where CI reaches each public network. Preprod and mainnet default to Blockfrost, which is shutting down; the
// LIVE_<NETWORK>_RPC, LIVE_<NETWORK>_INDEXER_HTTP and LIVE_<NETWORK>_INDEXER_WS repository secrets point them at
// other endpoints, written into the CLI's config by .github/actions/endpoints. They're secrets, not variables,
// because a provider's URL can hold its API key, and everything that reports on a live run redacts them.

import { blockfrostClosed, blockfrostClosingNote, servedNetwork, usesBlockfrost } from "../src/lib/blockfrost.js";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveNetwork } from "../src/config.js";
import { BUILTIN_NETWORKS } from "../src/networks.js";

const PARTS = { rpc: "RPC", indexerHttp: "INDEXER_HTTP", indexerWs: "INDEXER_WS" } as const;

/** The variable that holds one of a network's CI endpoints, such as LIVE_PREPROD_RPC. */
export const liveEndpointEnv = (network: string, part: keyof typeof PARTS) => `LIVE_${network.toUpperCase()}_${PARTS[part]}`;

export const isLiveEndpointEnv = (name: string) => /^LIVE_[A-Z0-9]+_(?:RPC|INDEXER_HTTP|INDEXER_WS)$/.test(name);

/** Every CI endpoint in the environment, to redact from what a run reports. */
export const liveEndpointSecrets = (env: NodeJS.ProcessEnv = process.env) =>
  Object.entries(env)
    .filter(([name, value]) => isLiveEndpointEnv(name) && value)
    .map(([, value]) => value!);

/** A network's CI endpoints, when all three are set. */
export function liveEndpoints(network: string, env: NodeJS.ProcessEnv = process.env) {
  const [rpc, indexerHttp, indexerWs] = (Object.keys(PARTS) as Array<keyof typeof PARTS>).map((part) => env[liveEndpointEnv(network, part)]?.trim());
  return rpc && indexerHttp && indexerWs ? { rpc, indexerHttp, indexerWs } : undefined;
}

/**
 * Why CI can't check a network, or undefined when it can: a network whose built-in endpoints are Blockfrost's, after
 * Blockfrost closes it, with no endpoints of its own in CI or in the config. Its checks are skipped with this reason, not failed.
 */
export function uncheckableReason(network: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): string | undefined {
  if (!BUILTIN_NETWORKS[network] || liveEndpoints(network, env)) return undefined;
  // The endpoints the CLI would use, so a config written with config init and other endpoints counts.
  let endpoints: { rpc: string; indexerHttp: string; indexerWs: string };
  try {
    endpoints = resolveNetwork(network, {}, { requireProjectId: false });
  } catch {
    return undefined;
  }
  if (!usesBlockfrost(endpoints)) return undefined;
  const served = servedNetwork(endpoints, network);
  if (!blockfrostClosed(served, now)) return undefined;
  const secrets = (Object.keys(PARTS) as Array<keyof typeof PARTS>).map((part) => liveEndpointEnv(network, part)).join(", ");
  return `${blockfrostClosingNote(served, now)} There are no other ${network} endpoints: set the ${secrets} repository secrets, or locally write others with midnight-cast config init, to check it again.`;
}

// For .github/actions/endpoints: prints why a network can't be checked, or nothing when it can.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const network = process.argv[2];
  if (!network) {
    console.error("usage: tsx scripts/live-endpoints.ts <network>");
    process.exitCode = 2;
  } else {
    const reason = uncheckableReason(network);
    if (reason) console.log(reason);
  }
}
