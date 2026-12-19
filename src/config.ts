import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import TOML from "@iarna/toml";
import {
  BUILTIN_NETWORKS,
  NETWORK_NAMES,
  type NetworkEndpoints,
} from "./networks.js";
import {
  BLOCKFROST_ENV,
  hasProjectId,
  blockfrostNetwork,
  isBlockfrostUrl,
  networkProjectIdEnv,
  pluginProjectIdEnv,
  projectIdNetwork,
  blockfrostParts,
  blockfrostShutdownWarning,
  isRetiredUrl,
  servedNetwork,
  missingProjectIdError,
  retiredEndpointWarning,
  takeProjectId,
  usesBlockfrost,
  withProjectId,
} from "./lib/blockfrost.js";
import { registerSecret } from "./lib/sanitize.js";
import { warn } from "./output.js";

export interface ConfigFile {
  networks?: Record<string, TomlNetworkSection>;
  defaults?: { network?: string };
}

interface TomlNetworkSection {
  network_id?: string;
  rpc?: string;
  rpc_ws?: string;
  indexer_http?: string;
  indexer_ws?: string;
  proof_server?: string;
  blockfrost_project_id?: string;
}

export interface ResolveFlags {
  network?: string;
  rpc?: string;
  rpcWs?: string;
  indexerHttp?: string;
  indexerWs?: string;
  proofServer?: string;
  projectId?: string;
}

export type ProjectIdSource = "flag" | "env" | "config" | "url";

export function configPath(): string {
  const base =
    process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(base, "midnight-cast", "config.toml");
}

/** The fallback's RPC WebSocket URL, only while the RPC is still the fallback's: another node has its own. */
function sameRpcWs(rpc: string | undefined, fallback: { rpc?: string; rpcWs?: string } | undefined): string | undefined {
  return rpc === undefined || rpc === fallback?.rpc ? fallback?.rpcWs : undefined;
}

function sectionToEndpoints(
  section: TomlNetworkSection,
  fallback?: NetworkEndpoints,
): NetworkEndpoints {
  return {
    networkId:
      section.network_id ?? fallback?.networkId ?? "unknown",
    rpc: section.rpc ?? fallback?.rpc ?? "",
    rpcWs: section.rpc_ws ?? sameRpcWs(section.rpc, fallback),
    indexerHttp: section.indexer_http ?? fallback?.indexerHttp ?? "",
    indexerWs: section.indexer_ws ?? fallback?.indexerWs ?? "",
    proofServer: section.proof_server ?? fallback?.proofServer,
  };
}

function endpointsToSection(
  endpoints: NetworkEndpoints,
): TomlNetworkSection {
  return {
    network_id: endpoints.networkId,
    rpc: endpoints.rpc,
    ...(endpoints.rpcWs ? { rpc_ws: endpoints.rpcWs } : {}),
    indexer_http: endpoints.indexerHttp,
    indexer_ws: endpoints.indexerWs,
    ...(endpoints.proofServer
      ? { proof_server: endpoints.proofServer }
      : {}),
  };
}

export function loadConfigFile(): ConfigFile {
  const path = configPath();
  if (!existsSync(path)) {
    return {};
  }
  const raw = readFileSync(path, "utf8");
  return TOML.parse(raw) as ConfigFile;
}

export function writeConfigFile(config: ConfigFile): void {
  const path = configPath();
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, TOML.stringify(config as TOML.JsonMap));
}

export function resolveNetwork(
  name?: string,
  flags: ResolveFlags = {},
  { requireProjectId = true }: { requireProjectId?: boolean } = {},
): NetworkEndpoints & { network: string; projectIdSource?: ProjectIdSource; projectIdEnv?: string } {
  const file = loadConfigFile();
  const networkName =
    flags.network ??
    name ??
    process.env.MN_NETWORK ??
    file.defaults?.network ??
    "preprod";

  const builtin = BUILTIN_NETWORKS[networkName];
  const fromFile = file.networks?.[networkName];
  const fromFileEndpoints = fromFile
    ? sectionToEndpoints(fromFile, builtin)
    : undefined;

  if (!builtin && !fromFileEndpoints) {
    throw new Error(
      `Unknown network "${networkName}". Known: ${NETWORK_NAMES.join(", ")}`,
    );
  }

  const base = fromFileEndpoints ?? builtin!;

  const merged: NetworkEndpoints = {
    networkId: base.networkId,
    rpc: flags.rpc ?? base.rpc,
    rpcWs: flags.rpcWs ?? sameRpcWs(flags.rpc, base),
    indexerHttp: flags.indexerHttp ?? base.indexerHttp,
    indexerWs: flags.indexerWs ?? base.indexerWs,
    proofServer: flags.proofServer ?? base.proofServer,
  };

  if (!merged.rpc || !merged.indexerHttp || !merged.indexerWs) {
    throw new Error(
      `Network "${networkName}" is missing required endpoints. Run: midnight-cast config init`,
    );
  }

  const retired = [merged.rpc, merged.indexerHttp].filter(isRetiredUrl);
  if (retired.length > 0) warn(retiredEndpointWarning(networkName, retired));
  else if (usesBlockfrost(merged)) {
    const shutdown = blockfrostShutdownWarning(networkName, servedNetwork(merged, networkName));
    if (shutdown) warn(shutdown);
  }

  const projectId = attachProjectId(merged, networkName, flags, fromFile, requireProjectId);
  return {
    ...merged,
    network: networkName,
    ...(projectId ? { projectIdSource: projectId.source } : {}),
    ...(projectId?.env ? { projectIdEnv: projectId.env } : {}),
  };
}

function attachProjectId(
  endpoints: NetworkEndpoints,
  network: string,
  flags: ResolveFlags,
  section: TomlNetworkSection | undefined,
  required: boolean,
): { source: ProjectIdSource; env?: string } | undefined {
  if (!usesBlockfrost(endpoints)) return undefined;
  const keys = ["rpc", "rpcWs", "indexerHttp", "indexerWs"] as const;
  const blockfrost = keys.filter((k) => isBlockfrostUrl(endpoints[k]));

  const fromUrl = blockfrost
    .map((k) => takeProjectId(endpoints[k]!).projectId)
    .find((id) => id !== undefined);
  // The network Blockfrost serves here, from its host: a config network of any name can point at preprod.
  const served = blockfrost.map((k) => blockfrostNetwork(endpoints[k])).find((n) => n !== undefined) ?? network;
  const names = [...new Set([served, network])];
  // A variable whose ID was made for another network is skipped, since Blockfrost would reject it.
  let skipped: { env: string; network: string } | undefined;
  const fromEnv = (env: string): [ProjectIdSource, string | undefined, string] => {
    const value = process.env[env]?.trim();
    const madeFor = value ? projectIdNetwork(value) : undefined;
    if (madeFor && madeFor !== served) {
      skipped ??= { env, network: madeFor };
      return ["env", undefined, env];
    }
    return ["env", value, env];
  };
  const candidates: Array<[ProjectIdSource, string | undefined, string?]> = [
    ["flag", flags.projectId],
    ["config", section?.blockfrost_project_id],
    ["url", fromUrl],
    ...names.map((n) => fromEnv(pluginProjectIdEnv(n))),
    ...names.map((n) => fromEnv(networkProjectIdEnv(n))),
    fromEnv(BLOCKFROST_ENV),
  ];
  const found = candidates.find(([, value]) => value && value.trim() !== "");
  if (!found) {
    if (required) throw new Error(missingProjectIdError(network, skipped, served, blockfrostParts(endpoints)));
    return undefined;
  }

  const [source, raw, env] = found;
  const projectId = raw!.trim();
  registerSecret(projectId);
  for (const k of blockfrost) {
    const url = endpoints[k]!;
    // A flag, env or config token overrides one already written into a URL.
    if (source !== "url" || !hasProjectId(url)) endpoints[k] = withProjectId(url, projectId);
  }
  return { source, ...(env ? { env } : {}) };
}

export function initConfig(options: {
  network: string;
  rpc?: string;
  indexerHttp?: string;
  indexerWs?: string;
  proofServer?: string;
}): string {
  const builtin = BUILTIN_NETWORKS[options.network];
  if (!builtin && !options.rpc) {
    throw new Error(
      `Unknown network "${options.network}". Provide --rpc and indexer URLs, or pick: ${NETWORK_NAMES.join(", ")}`,
    );
  }

  const endpoints: NetworkEndpoints = {
    networkId: options.network,
    rpc: options.rpc ?? builtin!.rpc,
    rpcWs: sameRpcWs(options.rpc, builtin),
    indexerHttp: options.indexerHttp ?? builtin!.indexerHttp,
    indexerWs: options.indexerWs ?? builtin!.indexerWs,
    proofServer: options.proofServer ?? builtin?.proofServer,
  };

  const file = loadConfigFile();
  file.defaults = { network: options.network };
  file.networks = file.networks ?? {};
  const projectId = file.networks[options.network]?.blockfrost_project_id;
  file.networks[options.network] = {
    ...endpointsToSection(endpoints),
    ...(projectId ? { blockfrost_project_id: projectId } : {}),
  };

  writeConfigFile(file);
  return configPath();
}
