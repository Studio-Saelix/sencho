import type { UserRole } from '../DatabaseService';
import type { PermissionAction } from '../../middleware/permissions';

/**
 * Wire and storage types for hub-delegated operator authorization.
 *
 * The protocol is deliberately small and fixed. A hub mints one signed
 * assertion per proxied hop; a node accepts it only on a request already
 * authenticated by that node's machine credential. Nothing here is exposed
 * through an API.
 */

/** The HTTP header a hub sets on a proxied hop. Stripped before it sets its own. */
export const OPERATOR_ASSERTION_HEADER = 'x-sencho-operator-assertion';

/** The JWS `typ` value. Distinct from a bearer JWT so a token cannot be confused for the other. */
export const OPERATOR_ASSERTION_TYP = 'sencho-operator-assertion+jws';

/** The only accepted JWS algorithm. */
export const OPERATOR_ASSERTION_ALG = 'EdDSA';

/** Assertion lifetime, in seconds, and the allowed clock skew. */
export const OPERATOR_ASSERTION_TTL_SECONDS = 60;
export const OPERATOR_ASSERTION_SKEW_SECONDS = 30;

/**
 * The negative local `userId` a hub operator carries on a node.
 *
 * Zero is the machine marker (`routes/license.ts` reads it and every machine
 * credential is mapped to it), so a person must never reuse it. Negative values
 * make every `> 0` and `=== 0` test in the tree false, so local-table lookups
 * return nothing for an operator rather than a real row.
 */
export const OPERATOR_USER_ID = -1;

/** Hub-side evidence bound into the assertion. At most one stack entry, matching the existing hop header model. */
export interface OperatorStackEvidence {
  stack: string;
  actions: PermissionAction[];
}

/** The credential behind an operator authority. Version 1 assertions are always a session. */
export type OperatorCredential = 'session' | 'api_token';

/** The fixed claim set. Every field is required; verification rejects any other key. */
export interface OperatorAssertionClaims {
  /** Hub instance id. */
  iss: string;
  /** Hub key id; repeated from the JWS header so the signed payload names its key. */
  kid: string;
  /** Target node installation identity. */
  aud: string;
  /** Hub user id, as a decimal string. */
  sub: string;
  /** Hub username, for attribution. */
  username: string;
  /** Effective role the hop carries (`proxyElevatedRole ?? role`). */
  role: UserRole;
  /** Scoped stack evidence the hub computed, if any. */
  stack_evidence: OperatorStackEvidence[];
  /** Scoped node evidence the hub computed, if any. */
  node_evidence: PermissionAction[];
  /** HTTP method. */
  htm: string;
  /** Exact forwarded path and query, unnormalised. */
  htu: string;
  /** How the body is bound: none for reads, sha256 for buffered JSON, channel for streamed bodies. */
  body_rule: OperatorBodyRule;
  /** Lowercase hex SHA-256 of the exact forwarded body bytes, or null when the rule is not sha256. */
  body_sha256: string | null;
  /**
   * Idempotency key for a mutating hop. The hub reuses it across retries of the
   * same logical request, while `jti` is fresh on every attempt. Null for reads.
   */
  idem: string | null;
  /** Random assertion id, consumed atomically on the node. */
  jti: string;
  /** Issued-at, seconds. */
  iat: number;
  /** Expiry, seconds. */
  exp: number;
  /** Correlation id, inside the signature so the two audit rows pair provably. */
  corr: string;
  /**
   * Version 2 only: how the hop was authorized. Absent on a version 1
   * assertion, which remains a person session.
   */
  cred?: OperatorCredential;
  /**
   * Version 2 only: the API token row id as a decimal string, or null for a
   * session. Absent on a version 1 assertion.
   */
  token_id?: string | null;
}

export type OperatorBodyRule = 'none' | 'sha256' | 'channel';

/** The version 1 claim keys, in the order they are serialised. */
export const OPERATOR_CLAIM_KEYS_V1 = [
  'iss',
  'kid',
  'aud',
  'sub',
  'username',
  'role',
  'stack_evidence',
  'node_evidence',
  'htm',
  'htu',
  'body_rule',
  'body_sha256',
  'idem',
  'jti',
  'iat',
  'exp',
  'corr',
] as const satisfies readonly (keyof OperatorAssertionClaims)[];

/**
 * The version 2 claim keys: version 1 plus `cred` and `token_id`. A node that
 * advertises `operator-assertion-v2` accepts either set; a version 1 node
 * rejects version 2 because its fixed set check sees the extra keys.
 */
export const OPERATOR_CLAIM_KEYS_V2 = [
  ...OPERATOR_CLAIM_KEYS_V1,
  'cred',
  'token_id',
] as const satisfies readonly (keyof OperatorAssertionClaims)[];

/** The version 1 keys, kept under the original name for existing callers. */
export const OPERATOR_CLAIM_KEYS = OPERATOR_CLAIM_KEYS_V1;

/** The verified operator identity attached to a request by the node. */
export interface HubOperatorIdentity {
  /** The hub instance that signed the assertion. */
  hubInstanceId: string;
  /** The hub user row that authorized the hop. */
  userId: number;
  username: string;
  /** Hub key id that signed this assertion. */
  keyId: string;
  /** The consumed assertion id. */
  jti: string;
  /** The signed correlation id. */
  correlationId: string;
  /** How this authority was authorized. Version 1 assertions are always a session. */
  credential: OperatorCredential;
  /** The API token row id for a version 2 token assertion; null for a session. */
  tokenId: number | null;
}

/** A stored public key pin. */
export interface OperatorKeyPin {
  kid: string;
  publicKeyPem: string;
  /** The hub instance this key belongs to, verified alongside the signature. */
  hubInstanceId: string;
  /** Unix ms after which the node may use the key. Null while activation is pending. */
  activatedAt: number | null;
  /**
   * Unix ms at which the hub retired this key, once a verified keyring or a
   * retirement proof has said so. Retirement is terminal. The key remains
   * usable for the assertion lifetime plus skew measured from this time, then
   * is refused with `retired_key`.
   */
  retiredAt?: number | null;
}

/** A refusal reason, always bounded so it is safe to log and return as a code. */
export type OperatorAssertionFailure =
  | 'malformed'
  | 'unknown_key'
  | 'retired_key'
  | 'bad_signature'
  | 'wrong_issuer'
  | 'wrong_audience'
  | 'expired'
  | 'not_yet_valid'
  | 'bad_claims'
  | 'bad_method'
  | 'bad_path'
  | 'bad_body'
  | 'role_mismatch'
  | 'evidence_mismatch'
  | 'replayed'
  | 'store_pressure';

export class OperatorAssertionError extends Error {
  constructor(
    public readonly reason: OperatorAssertionFailure,
    message: string,
  ) {
    super(message);
    this.name = 'OperatorAssertionError';
  }
}
