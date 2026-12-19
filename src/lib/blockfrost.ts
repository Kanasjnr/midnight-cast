import { inMcpCall } from "./surface.js";
// The token is kept as a project_id URL parameter, since WebSockets can't send
// headers, and the HTTP clients move it into the project_id header.

// Any network's fallback. Tokens are per network, so BLOCKFROST_<NETWORK>_PROJECT_ID comes first.
export const BLOCKFROST_ENV = "BLOCKFROST_PROJECT_ID";

const envName = (network: string) => network.toUpperCase().replace(/[^A-Z0-9]+/g, "_");

/** The variable that holds one network's project ID, such as BLOCKFROST_PREPROD_PROJECT_ID. */
export const networkProjectIdEnv = (network: string) => `BLOCKFROST_${envName(network)}_PROJECT_ID`;

// The Claude Code plugin passes its Blockfrost options in variables of its own, so a
// BLOCKFROST_* the user exported still reaches the server when an option is empty.
export const pluginProjectIdEnv = (network: string) => `MIDNIGHT_CAST_PLUGIN_${envName(network)}_PROJECT_ID`;
const PLUGIN_OPTION = "the midnight-cast plugin's Blockfrost options (/plugin, then midnight-cast, then Configure options)";
const fromPlugin = (network: string) => pluginProjectIdEnv(network) in process.env;

/** Every environment variable a project ID can come from, for redaction. */
export const isProjectIdEnv = (name: string) => /^(BLOCKFROST_(?:[A-Z0-9_]+_)?PROJECT_ID|MIDNIGHT_CAST_PLUGIN_[A-Z0-9_]+_PROJECT_ID)$/.test(name);

export const BLOCKFROST_DOCS =
  "https://docs.midnight.network/guides/networks-and-environments#blockfrost-the-mainnet-indexer-and-rpc-provider";

const PARAM = "project_id";

/** Blockfrost's shutdown, as announced at BLOCKFROST_SHUTDOWN_URL: no new accounts, then each network closes. */
export const BLOCKFROST_SHUTDOWN_URL = "https://blog.blockfrost.io/blockfrost-is-shutting-down/";
export const BLOCKFROST_NO_NEW_ACCOUNTS = "2026-12-01";
export const BLOCKFROST_CLOSES: Record<string, string> = { preview: "2026-12-15", preprod: "2026-12-30", mainnet: "2027-01-31" };
const SELF_HOST_DOCS = "https://docs.midnight.network/nodes/rpc-node and https://docs.midnight.network/nodes/run-an-indexer";

/** A date as people write it, such as "30 December 2026". */
export const longDate = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** Whether Blockfrost has closed this network, counting its whole closing day as closed. */
export function blockfrostClosed(network: string | undefined, now = Date.now()): boolean {
  const date = network ? BLOCKFROST_CLOSES[network] : undefined;
  return date !== undefined && now >= Date.parse(`${date}T00:00:00Z`);
}

/** One sentence on where Blockfrost's shutdown stands for a network. */
export function blockfrostClosingNote(network: string, now = Date.now()): string {
  const date = BLOCKFROST_CLOSES[network];
  if (date && blockfrostClosed(network, now)) {
    return `Blockfrost closed ${blockfrostProject(network)} on ${longDate(date)} as part of its shutdown (${BLOCKFROST_SHUTDOWN_URL}).`;
  }
  const accounts = `Blockfrost is shutting down and has taken no new accounts since ${longDate(BLOCKFROST_NO_NEW_ACCOUNTS)}`;
  return date ? `${accounts}; it closes ${blockfrostProject(network)} on ${longDate(date)} (${BLOCKFROST_SHUTDOWN_URL}).` : `${accounts} (${BLOCKFROST_SHUTDOWN_URL}).`;
}

/** Blockfrost's shutdown for every Midnight network, for messages that don't know which one is meant. */
export function blockfrostShutdownSummary(now = Date.now()): string {
  const parts = Object.entries(BLOCKFROST_CLOSES).map(
    ([network, date]) => `${blockfrostProject(network)} ${blockfrostClosed(network, now) ? "closed" : "closes"} on ${longDate(date)}`,
  );
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts.join("");
  return `Blockfrost is shutting down: it has taken no new accounts since ${longDate(BLOCKFROST_NO_NEW_ACCOUNTS)}, and ${list} (${BLOCKFROST_SHUTDOWN_URL}).`;
}

/** How to reach a network without Blockfrost: another provider's endpoints or a node and indexer of one's own. */
export function otherEndpointsAdvice(network: string): string {
  const init = `midnight-cast config init --network ${network} --rpc <node RPC URL> --indexer-http <indexer GraphQL URL> --indexer-ws <indexer WebSocket URL>`;
  const run = inMcpCall() ? `run ${init} in a terminal, then restart this server` : `run ${init}`;
  return (
    `To keep using ${network}, point midnight-cast at another provider's endpoints or at a node and indexer of your own ` +
    `(${SELF_HOST_DOCS}): ${run}. Those need no Blockfrost project ID.`
  );
}

/** The error for a Blockfrost endpoint of a network Blockfrost has closed, whatever the failure looked like. */
export function blockfrostClosedError(service: "RPC" | "Indexer", url: string | undefined): { message: string; hint: string } | undefined {
  const network = isBlockfrostUrl(url) ? blockfrostNetwork(url) : undefined;
  if (!network || !blockfrostClosed(network)) return undefined;
  return { message: `${service} unreachable: ${blockfrostClosingNote(network)}`, hint: otherEndpointsAdvice(network) };
}

/** Midnight's hosted endpoints that Blockfrost replaced, with the network and the day they were retired. */
export const RETIRED: Record<string, { network: string; date: string }> = {
  "rpc.mainnet.midnight.network": { network: "mainnet", date: "2026-09-30" },
  "indexer.mainnet.midnight.network": { network: "mainnet", date: "2026-09-30" },
  "rpc.preprod.midnight.network": { network: "preprod", date: "2026-10-09" },
  "indexer.preprod.midnight.network": { network: "preprod", date: "2026-10-09" },
};
export const RETIRED_HOSTS = new Set(Object.keys(RETIRED));

export const networkTitle = (network: string) => network.charAt(0).toUpperCase() + network.slice(1);
/** Blockfrost's name for a network's project type, such as "Midnight Preprod". */
export const blockfrostProject = (network: string) => `Midnight ${networkTitle(network)}`;

function parse(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

export function isBlockfrostUrl(url: string | undefined): boolean {
  const host = url ? parse(url)?.hostname : undefined;
  return host === "blockfrost.io" || (host?.endsWith(".blockfrost.io") ?? false);
}

/** The Midnight network a Blockfrost host serves: midnight-preprod.blockfrost.io and rpc.midnight-preprod.blockfrost.io are preprod. */
export function blockfrostNetwork(url: string | undefined): string | undefined {
  const host = url ? parse(url)?.hostname : undefined;
  return host ? /(?:^|\.)midnight-([a-z0-9-]+)\.blockfrost\.io$/.exec(host)?.[1] : undefined;
}

/** The network a Midnight project ID was made for, from its prefix: Midnight Mainnet IDs start with "nightmainnet". */
export function projectIdNetwork(projectId: string): string | undefined {
  return /^night(mainnet|preprod|preview)/.exec(projectId.trim())?.[1];
}

// rpcWs isn't read by any client, so a Blockfrost one left in an older config doesn't count: configs written by
// config init before 0.3.1 kept it after their other endpoints were changed by hand.
export function usesBlockfrost(endpoints: { rpc?: string; indexerHttp?: string; indexerWs?: string }): boolean {
  return blockfrostParts(endpoints).length > 0;
}

/** Which of the endpoints midnight-cast calls are Blockfrost's, as people name them. */
export function blockfrostParts(endpoints: { rpc?: string; indexerHttp?: string; indexerWs?: string }): string[] {
  const parts: Array<[string | undefined, string]> = [
    [endpoints.rpc, "RPC"],
    [endpoints.indexerHttp, "indexer"],
    [endpoints.indexerWs, "indexer WebSocket"],
  ];
  const on = parts.filter(([url]) => isBlockfrostUrl(url)).map(([, name]) => name);
  // The indexer's two URLs are one service when both are Blockfrost's.
  return on.includes("indexer") ? on.filter((name) => name !== "indexer WebSocket") : on;
}

const partsPhrase = (parts: string[]) => {
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "RPC and indexer");
  return `${list} ${parts.length === 1 && parts[0] !== "RPC and indexer" ? "is" : "are"}`;
};

/** Where a network's project ID is read from. `served` is the network Blockfrost serves, when the config names it otherwise. */
export const projectIdSources = (network: string, served = network) =>
  `--project-id, the network's config section (blockfrost_project_id, or a project_id in its URLs), ${networkProjectIdEnv(served)}${served !== network ? ` or ${networkProjectIdEnv(network)}` : ""}, or ${BLOCKFROST_ENV}, in that order`;

export function isRetiredUrl(url: string | undefined): boolean {
  const host = url ? parse(url)?.hostname : undefined;
  return host !== undefined && RETIRED_HOSTS.has(host);
}

export function hasProjectId(url: string): boolean {
  return parse(url)?.searchParams.has(PARAM) ?? false;
}

export function withProjectId(url: string, projectId: string): string {
  const u = parse(url);
  if (!u) return url;
  u.searchParams.set(PARAM, projectId);
  return u.toString();
}

export function takeProjectId(url: string): { url: string; projectId?: string } {
  const u = parse(url);
  const projectId = u?.searchParams.get(PARAM) ?? undefined;
  if (!u || projectId === undefined) return { url };
  u.searchParams.delete(PARAM);
  return { url: u.toString(), projectId };
}

function whereFrom(network: string): string {
  if (!inMcpCall()) return `It is read from ${projectIdSources(network)}`;
  const plugin = fromPlugin(network) ? `${PLUGIN_OPTION}, then ` : "";
  return `This MCP server reads it from the network's config.toml section, then ${plugin}${networkProjectIdEnv(network)}, then ${BLOCKFROST_ENV} in its environment`;
}

export function blockfrostHttpError(service: "RPC" | "Indexer", status: number, url?: string): string | undefined {
  if (status === 403) {
    const network = blockfrostNetwork(url);
    const needs = network
      ? `${networkTitle(network)} needs a ${blockfrostProject(network)} project ID${network === "mainnet" ? ' (it starts with "nightmainnet")' : ""}. `
      : "";
    return (
      `${service} rejected by Blockfrost (403): the project token is missing, invalid, ` +
      `or for a different network; each network needs its own. ${needs}` +
      `${whereFrom(network ?? "<network>")}. ${blockfrostClosingNote(network ?? "")} ` +
      (network ? otherEndpointsAdvice(network) : `See ${BLOCKFROST_DOCS}`)
    );
  }
  if (status === 402 || status === 429) {
    return `${service} rate-limited by Blockfrost (${status}): your project's plan limit was reached. ${blockfrostClosingNote(blockfrostNetwork(url) ?? "")}`;
  }
  return undefined;
}

/**
 * The error for a Blockfrost network with no project ID. `network` is the config's name for it, which names
 * its config section; `served` is the network Blockfrost serves, which names the project and the variable.
 * `skipped` names a variable whose ID was made for another network, so it wasn't used.
 */
export function missingProjectIdError(
  network: string,
  skipped?: { env: string; network: string },
  served = network,
  parts = ["RPC", "indexer"],
): string {
  const which = `The ${network} ${partsPhrase(parts)}`;
  const wrong = skipped
    ? `${skipped.env} holds a ${blockfrostProject(skipped.network)} project ID, and ${network} rejects IDs from other networks. `
    : "";
  const shutdown = `${blockfrostClosingNote(served)} ${otherEndpointsAdvice(network)}`;
  if (blockfrostClosed(served)) {
    return `${which} Blockfrost's in the config. ${shutdown}`;
  }
  if (inMcpCall()) {
    const fix = fromPlugin(served)
      ? `enter it in ${PLUGIN_OPTION}, or export ${networkProjectIdEnv(served)} before starting Claude Code`
      : `add ${networkProjectIdEnv(served)} with it to this server's env in the MCP client's configuration and restart the server`;
    return (
      `${which} served by Blockfrost and need${parts.length === 1 ? "s" : ""} a project ID, and this MCP server has none for ${network}. ${wrong}` +
      `${shutdown} If you already have a ${blockfrostProject(served)} project ID, it works until then: ${fix}.`
    );
  }
  return (
    `${which} served by Blockfrost and need${parts.length === 1 ? "s" : ""} a project token. ${wrong}` +
    `${shutdown} If you already have a ${blockfrostProject(served)} project ID, it works until then: set ${networkProjectIdEnv(served)}=<project id>, ` +
    `pass --project-id, or set blockfrost_project_id under [networks.${network}] in the config.`
  );
}

/** The network Blockfrost serves at these endpoints, from its hosts, or the config's name for it. */
export function servedNetwork(endpoints: { rpc?: string; indexerHttp?: string }, network: string): string {
  return blockfrostNetwork(endpoints.rpc) ?? blockfrostNetwork(endpoints.indexerHttp) ?? network;
}

/** A command's warning while a network still runs on Blockfrost, before it closes; after, its errors say so. */
export function blockfrostShutdownWarning(network: string, served = network): string | undefined {
  if (blockfrostClosed(served)) return undefined;
  const show = `midnight-cast config show --network ${network}`;
  const how = inMcpCall() ? `Run ${show} in a terminal` : `Run ${show}`;
  return `Warning: ${network} uses Blockfrost's endpoints. ${blockfrostClosingNote(served)} ${how} for how to switch.`;
}

export function retiredEndpointWarning(network: string, urls: string[]): string {
  const hosts = [...new Set(urls.map((u) => parse(u)?.hostname ?? u))];
  const dates = [...new Set(hosts.map((h) => RETIRED[h]?.date).filter(Boolean))];
  const list = hosts.join(" and ");
  return (
    `Warning: ${list} ${hosts.length > 1 ? "were" : "was"} retired on ${dates.join(" and ")} and no longer answers, or can stop at any time. ` +
    `Midnight moved the ${network} RPC and indexer to Blockfrost. ${blockfrostClosingNote(network)} ${otherEndpointsAdvice(network)}`
  );
}
