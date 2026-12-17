/**
 * Capability advertised by a node that implements hub-delegated operator
 * assertions: it verifies compact JWS assertions from a pinned hub key and
 * upgrades a node-credential request to a `hub_operator` principal.
 *
 * The hub refuses to mint for a node without it, which is the mixed-fleet rule.
 */
export const OP_ASSERTION_CAPABILITY = 'operator-assertion-v1';

/**
 * Capability advertised by a node that can parse the version 2 claim set: the
 * version 1 claims plus `cred` and `token_id`.
 *
 * A hub mints a version 2 token assertion only to a node that advertises this,
 * and never to a node that advertises only version 1. A version 2 node still
 * accepts a version 1 session assertion from an older hub.
 */
export const OP_ASSERTION_V2_CAPABILITY = 'operator-assertion-v2';

/** Cache namespace for the per-target version 2 capability answer. */
export const OP_ASSERTION_V2_CACHE_NAMESPACE = 'operator-assertion-v2';

/**
 * Capability advertised by a node that accepts retirement proofs for already
 * pinned hub keys on `POST /api/operator-trust/retirements`, using only its
 * node credential. The hub pushes a retirement to a proxy node only when this
 * is advertised; a proxy node without it keeps accepting a retired key until it
 * is updated.
 */
export const OP_KEY_RETIREMENT_CAPABILITY = 'operator-key-retirement-v1';
