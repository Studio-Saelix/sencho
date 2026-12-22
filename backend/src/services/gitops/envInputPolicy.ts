/**
 * Delivery policies for a Git-managed Blueprint rollout's environment inputs
 * that are product decisions rather than mechanics. Each lives here, alone, so
 * changing one is one edit plus its test.
 */

/**
 * How a plaintext environment file may travel to a remote node over this hop,
 * or null when it may not. A confidential hop (an `https://` node URL, or a
 * Pilot tunnel that reports itself confidential) always qualifies. Any other
 * hop qualifies only when an admin has marked the node as on a trusted
 * network; that mark is recorded in the rollout evidence whenever it is what
 * let a file through. It never applies to a private key import and does not
 * change how registry credentials travel.
 */
export function plaintextEnvTransport(hop: {
  confidential: boolean;
  trustedNetwork: boolean;
}): 'confidential' | 'trusted_network' | null {
  if (hop.confidential) return 'confidential';
  if (hop.trustedNetwork) return 'trusted_network';
  return null;
}

/**
 * Whether a materialized file that is not an environment input blocks a
 * rollout. It does not: the rollout does not deliver such files, and preflight
 * reports each one per target as "must exist on the node" instead.
 */
export const NON_ENV_INPUTS_BLOCK_ROLLOUT = false;
