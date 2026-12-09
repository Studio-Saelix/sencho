import {
  base64UrlDecode,
  base64UrlEncode,
  signEd25519,
  verifyEd25519,
} from './crypto';
import { isPermissionAction } from '../../middleware/permissions';
import {
  OPERATOR_ASSERTION_ALG,
  OPERATOR_ASSERTION_SKEW_SECONDS,
  OPERATOR_ASSERTION_TTL_SECONDS,
  OPERATOR_ASSERTION_TYP,
  OPERATOR_CLAIM_KEYS,
  OperatorAssertionError,
  type OperatorAssertionClaims,
  type OperatorKeyPin,
  type OperatorStackEvidence,
} from './types';

const ROLES = new Set(['admin', 'node-admin', 'deployer', 'viewer', 'auditor']);
const MAX_STRING = 256;
const MAX_EVIDENCE = 64;

/**
 * Compact JWS codec for operator assertions.
 *
 * The signed bytes are the exact `header.payload` text, never a re-encoding of
 * parsed claims. Verification therefore fails for a payload whose JSON was
 * reordered or re-serialised even when it carries the same values: two sides
 * signing different bytes is the classic failure this format exists to avoid.
 */

function bad(reason: OperatorAssertionError['reason'], message: string): never {
  throw new OperatorAssertionError(reason, message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_STRING) {
    bad('bad_claims', `${field} must be a non-empty string`);
  }
  return value;
}

function isRole(value: unknown): boolean {
  return typeof value === 'string' && ROLES.has(value);
}

function validateStackEvidence(value: unknown): OperatorStackEvidence[] {
  if (!Array.isArray(value) || value.length > 1) {
    bad('bad_claims', 'stack_evidence must hold at most one entry');
  }
  return value.map((entry) => {
    if (!isPlainObject(entry)) bad('bad_claims', 'stack_evidence entry must be an object');
    const stack = boundedString(entry.stack, 'stack_evidence.stack');
    if (!Array.isArray(entry.actions) || entry.actions.length > MAX_EVIDENCE) {
      bad('bad_claims', 'stack_evidence.actions must be an array');
    }
    const actions = entry.actions.map((action) => {
      if (typeof action !== 'string' || !isPermissionAction(action)) {
        bad('bad_claims', 'stack_evidence action is unknown');
      }
      return action;
    });
    return { stack, actions };
  });
}

function validateNodeEvidence(value: unknown): OperatorAssertionClaims['node_evidence'] {
  if (!Array.isArray(value) || value.length > MAX_EVIDENCE) {
    bad('bad_claims', 'node_evidence must be an array');
  }
  return value.map((action) => {
    if (typeof action !== 'string' || !isPermissionAction(action)) {
      bad('bad_claims', 'node_evidence action is unknown');
    }
    return action;
  });
}

function validateClaims(payload: Record<string, unknown>): OperatorAssertionClaims {
  const expected = [...OPERATOR_CLAIM_KEYS].sort();
  const actual = Object.keys(payload).sort();
  if (expected.length !== actual.length || expected.some((key, index) => key !== actual[index])) {
    bad('bad_claims', 'claim set is not the fixed set');
  }

  const iss = boundedString(payload.iss, 'iss');
  const kid = boundedString(payload.kid, 'kid');
  const aud = boundedString(payload.aud, 'aud');
  const sub = boundedString(payload.sub, 'sub');
  const username = boundedString(payload.username, 'username');
  const htm = boundedString(payload.htm, 'htm');
  const htu = boundedString(payload.htu, 'htu');
  const jti = boundedString(payload.jti, 'jti');
  const corr = boundedString(payload.corr, 'corr');

  if (!isRole(payload.role)) bad('bad_claims', 'role is unknown');
  if (!/^[1-9][0-9]*$/.test(sub)) bad('bad_claims', 'sub is not a hub user id');

  const stackEvidence = validateStackEvidence(payload.stack_evidence);
  const nodeEvidence = validateNodeEvidence(payload.node_evidence);

  const bodyRule = payload.body_rule;
  if (bodyRule !== 'none' && bodyRule !== 'sha256' && bodyRule !== 'channel') {
    bad('bad_claims', 'body_rule is unknown');
  }
  const bodySha = payload.body_sha256;
  if (bodyRule === 'sha256') {
    if (typeof bodySha !== 'string' || !/^[0-9a-f]{64}$/.test(bodySha)) {
      bad('bad_claims', 'body_sha256 must be a lowercase hex digest for a hashed body');
    }
  } else if (bodySha !== null) {
    bad('bad_claims', 'body_sha256 must be null unless the body rule is sha256');
  }

  // Reads are exempt from idempotency and carry null. Every mutating hop carries
  // a bounded key so the node can return the first outcome on a retry.
  const idem = payload.idem;
  if (htm === 'GET' || htm === 'HEAD') {
    if (idem !== null) bad('bad_claims', 'idem must be null for a read');
  } else if (typeof idem !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(idem)) {
    bad('bad_claims', 'idem must be a bounded key on a mutating request');
  }

  const iat = payload.iat;
  const exp = payload.exp;
  if (!Number.isInteger(iat) || !Number.isInteger(exp)) bad('bad_claims', 'iat and exp must be integers');
  if ((exp as number) - (iat as number) !== OPERATOR_ASSERTION_TTL_SECONDS) {
    bad('bad_claims', 'lifetime is not the fixed assertion lifetime');
  }

  return {
    iss,
    kid,
    aud,
    sub,
    username,
    role: payload.role as OperatorAssertionClaims['role'],
    stack_evidence: stackEvidence,
    node_evidence: nodeEvidence,
    htm,
    htu,
    body_rule: bodyRule,
    body_sha256: bodySha as string | null,
    idem: idem as string | null,
    jti,
    iat: iat as number,
    exp: exp as number,
    corr,
  };
}

/** Serialise claims in the fixed order. Used only on the minting side. */
function serialiseClaims(claims: OperatorAssertionClaims): string {
  const ordered: OperatorAssertionClaims = {
    iss: claims.iss,
    kid: claims.kid,
    aud: claims.aud,
    sub: claims.sub,
    username: claims.username,
    role: claims.role,
    stack_evidence: claims.stack_evidence.map((entry) => ({ stack: entry.stack, actions: [...entry.actions] })),
    node_evidence: [...claims.node_evidence],
    htm: claims.htm,
    htu: claims.htu,
    body_rule: claims.body_rule,
    body_sha256: claims.body_sha256,
    idem: claims.idem,
    jti: claims.jti,
    iat: claims.iat,
    exp: claims.exp,
    corr: claims.corr,
  };
  return JSON.stringify(ordered);
}

/** Mint a compact JWS. `kid` is duplicated in header and payload by design. */
export function signOperatorAssertion(claims: OperatorAssertionClaims, privateKeyPem: string): string {
  const header = JSON.stringify({ alg: OPERATOR_ASSERTION_ALG, typ: OPERATOR_ASSERTION_TYP, kid: claims.kid });
  const payload = serialiseClaims(claims);
  const signingInput = `${base64UrlEncode(header)}.${base64UrlEncode(payload)}`;
  const signature = signEd25519(signingInput, privateKeyPem);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export interface OperatorTokenHeader {
  kid: string;
}

/**
 * Verify the compact JWS structure and signature against the pinned key.
 *
 * Order matters: the key id selects exactly one pin (never "try every key"),
 * the signature is checked over the raw signing input, and only then is the
 * payload parsed. Issuer, audience, lifetime, binding and replay are separate
 * steps in `verify.ts`.
 */
export function verifyOperatorAssertionSignature(
  token: string,
  resolvePin: (kid: string) => OperatorKeyPin | null,
): { claims: OperatorAssertionClaims; header: OperatorTokenHeader } {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    bad('malformed', 'assertion is not a compact JWS');
  }
  const [headerPart, payloadPart, signaturePart] = parts;

  let headerValue: unknown;
  try {
    headerValue = JSON.parse(base64UrlDecode(headerPart).toString('utf8'));
  } catch {
    bad('malformed', 'assertion header is not base64url JSON');
  }
  if (!isPlainObject(headerValue)) bad('malformed', 'assertion header is not an object');
  const headerKeys = Object.keys(headerValue).sort();
  if (headerKeys.length !== 3 || headerKeys[0] !== 'alg' || headerKeys[1] !== 'kid' || headerKeys[2] !== 'typ') {
    bad('malformed', 'assertion header is not the fixed header');
  }
  if (headerValue.alg !== OPERATOR_ASSERTION_ALG) bad('malformed', 'assertion algorithm is not EdDSA');
  if (headerValue.typ !== OPERATOR_ASSERTION_TYP) bad('malformed', 'assertion type is not the operator assertion');
  const kid = boundedString(headerValue.kid, 'kid');

  const pin = resolvePin(kid);
  if (!pin) bad('unknown_key', 'assertion key id is not pinned');
  if (pin.kid !== kid) bad('unknown_key', 'assertion key id does not match its pin');

  let signature: Buffer;
  try {
    signature = base64UrlDecode(signaturePart);
  } catch {
    bad('malformed', 'assertion signature is not base64url');
  }
  const signingInput = `${headerPart}.${payloadPart}`;
  if (!verifyEd25519(signingInput, signature, pin.publicKeyPem)) {
    bad('bad_signature', 'assertion signature does not verify');
  }

  let payloadValue: unknown;
  try {
    payloadValue = JSON.parse(base64UrlDecode(payloadPart).toString('utf8'));
  } catch {
    bad('malformed', 'assertion payload is not base64url JSON');
  }
  if (!isPlainObject(payloadValue)) bad('malformed', 'assertion payload is not an object');

  const claims = validateClaims(payloadValue);
  if (claims.kid !== kid) bad('bad_claims', 'key id differs between header and payload');
  if (claims.iss !== pin.hubInstanceId) bad('wrong_issuer', 'assertion issuer is not the pinned hub instance');
  return { claims, header: { kid } };
}

/**
 * Time validity with the documented skew. Kept separate so the caller can
 * enforce it after issuer and audience, in the written order.
 */
export function checkAssertionLifetime(claims: OperatorAssertionClaims, nowMs = Date.now()): void {
  const now = Math.floor(nowMs / 1000);
  if (now > claims.exp + OPERATOR_ASSERTION_SKEW_SECONDS) {
    bad('expired', 'assertion has expired');
  }
  if (now < claims.iat - OPERATOR_ASSERTION_SKEW_SECONDS) {
    bad('not_yet_valid', 'assertion was issued in the future');
  }
}
