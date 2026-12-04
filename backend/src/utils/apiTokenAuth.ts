import crypto from 'crypto';
import {
  API_TOKEN_SCOPES,
  API_TOKEN_SCOPE_TO_ROLE,
  DatabaseService,
  isUserRole,
  type ApiToken,
  type UserRole,
} from '../services/DatabaseService';
import { narrowerRole, type PermissionSubject } from '../middleware/permissions';
import { looksLikeApiToken, verifyApiTokenChecksum } from './apiTokenFormat';

/**
 * Result of validating an opaque `sen_sk_` API token. The failure `reason` is
 * for diagnostic logging only; callers MUST surface a single uniform 401 so the
 * response body never becomes a token-existence oracle.
 */
export type ApiTokenValidation =
  | { ok: true; token: ApiToken }
  | {
      ok: false;
      reason: 'not-api-token' | 'checksum' | 'not-found' | 'revoked' | 'expired' | 'unknown-scope';
    };

/**
 * Validate an API token with no side effects: format, checksum (timing-safe),
 * hash lookup, revocation, and expiry. The format and checksum checks
 * short-circuit before the SQLite lookup so malformed or bad-checksum keys never
 * touch the database. Shared by the HTTP auth middleware, the WebSocket upgrade
 * handler, and the rate limiter's key generator so all three agree on what
 * counts as a live token.
 */
export function validateApiToken(token: string): ApiTokenValidation {
  if (!looksLikeApiToken(token)) return { ok: false, reason: 'not-api-token' };
  if (!verifyApiTokenChecksum(token)) return { ok: false, reason: 'checksum' };
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const apiToken = DatabaseService.getInstance().getApiTokenByHash(tokenHash);
  if (!apiToken) return { ok: false, reason: 'not-found' };
  if (apiToken.revoked_at) return { ok: false, reason: 'revoked' };
  if (apiToken.expires_at && apiToken.expires_at < Date.now()) return { ok: false, reason: 'expired' };
  if (!(API_TOKEN_SCOPES as readonly string[]).includes(apiToken.scope)) {
    return { ok: false, reason: 'unknown-scope' };
  }
  return { ok: true, token: apiToken };
}

export type ApiTokenPrincipal =
  | { ok: true; subject: PermissionSubject }
  | { ok: false; reason: 'owner-missing' | 'owner-role' | 'actor-role' };

/**
 * Who a validated API token acts as, and with which role. The role is the
 * narrower of the token scope and the owner's role as it stands now, so a token
 * never carries more than either. Refused when the owner no longer exists, or
 * when neither role contains the other. Every transport that accepts a token
 * resolves it here; callers surface the same 401 as for an invalid token.
 *
 * `actorRole` is the raw actor role header of the request. A hub whose node
 * credential is a token names there the user it relays, and that role narrows
 * the token further under the same rule. It needs no trust of its own because it
 * can only take authority away; an unrecognised value is refused.
 */
export function resolveApiTokenPrincipal(token: ApiToken, actorRole?: string | string[]): ApiTokenPrincipal {
  const owner = DatabaseService.getInstance().getUserById(token.user_id);
  if (!owner) return { ok: false, reason: 'owner-missing' };
  let role = narrowerRole(API_TOKEN_SCOPE_TO_ROLE[token.scope], owner.role as UserRole);
  if (!role) return { ok: false, reason: 'owner-role' };
  if (actorRole !== undefined) {
    role = isUserRole(actorRole) ? narrowerRole(role, actorRole) : null;
    if (!role) return { ok: false, reason: 'actor-role' };
  }
  return { ok: true, subject: { username: owner.username, role, userId: owner.id, apiToken: true } };
}

/** Minimum interval between `last_used_at` writes for a single token. */
const LAST_USED_THROTTLE_MS = 60_000;

/**
 * Record that a token was used, skipping the write when last_used_at is still
 * within the throttle window. Authenticated API requests fire on every
 * CI/script call, so an unconditional bump was a synchronous SQLite write per
 * request; the throttle keeps "last used" accurate to the minute while removing
 * that write amplification from the hot path. Best-effort: the check reads the
 * row fetched at request start, so concurrent requests for one token may each
 * write once.
 */
export function touchApiTokenLastUsed(token: ApiToken): void {
  if (token.last_used_at && Date.now() - token.last_used_at < LAST_USED_THROTTLE_MS) return;
  DatabaseService.getInstance().updateApiTokenLastUsed(token.id);
}
