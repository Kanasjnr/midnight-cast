import { uncheckableReason } from "../scripts/live-endpoints.js";

/**
 * Whether a suite that reaches a public network runs: only with INTEGRATION=1, and not for a network that can no
 * longer be reached, such as preprod once Blockfrost has closed it with no other endpoints, which is skipped with why.
 */
export function liveOn(network: string): boolean {
  if (process.env.INTEGRATION !== "1") return false;
  const unchecked = uncheckableReason(network);
  if (unchecked) console.warn(`${network} live tests skipped: ${unchecked}`);
  return !unchecked;
}
