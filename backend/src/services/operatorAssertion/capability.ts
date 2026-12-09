/**
 * Capability advertised by a node that implements hub-delegated operator
 * assertions: it verifies compact JWS assertions from a pinned hub key and
 * upgrades a node-credential request to a `hub_operator` principal.
 *
 * The hub refuses to mint for a node without it, which is the mixed-fleet rule.
 */
export const OP_ASSERTION_CAPABILITY = 'operator-assertion-v1';
