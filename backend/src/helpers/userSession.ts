import crypto from 'crypto';
import {
  DatabaseService,
  type User,
  type UserSession,
  type UserSessionKind,
} from '../services/DatabaseService';
import { SessionConnectionRegistry, sessionStillActive } from '../services/SessionConnectionRegistry';
import { MAX_ACTIVE_SESSIONS_PER_USER } from './constants';

/**
 * Why a presented session was refused. The reason is logged. Over HTTP a
 * signed-in session's refusal names only a missing user separately, a refused
 * pending challenge gets one "expired" message, and every WebSocket refusal is
 * the same.
 */
export type SessionRefusal =
  | 'no-user'
  | 'no-sid'
  | 'unknown-session'
  | 'wrong-user'
  | 'wrong-kind'
  | 'revoked'
  | 'expired'
  | 'version';

export type SessionRefused = { ok: false; reason: SessionRefusal };
export type SessionRowCheck = { ok: true; session: UserSession } | SessionRefused;

/**
 * A session row is usable when it exists, belongs to `userId`, is of `kind`,
 * is not revoked and has not expired. A missing or malformed sid is refused:
 * the rule is default deny, so a token minted before sessions had ids, a lost
 * row or a restored database signs the user out rather than letting a token in.
 */
function checkSessionRow(sid: unknown, userId: number, kind: UserSessionKind): SessionRowCheck {
  if (typeof sid !== 'string' || sid.length === 0) return { ok: false, reason: 'no-sid' };
  const session = DatabaseService.getInstance().getUserSession(sid);
  if (!session) return { ok: false, reason: 'unknown-session' };
  if (session.user_id !== userId) return { ok: false, reason: 'wrong-user' };
  if (session.kind !== kind) return { ok: false, reason: 'wrong-kind' };
  if (session.revoked_at !== null) return { ok: false, reason: 'revoked' };
  if (session.expires_at < Date.now()) return { ok: false, reason: 'expired' };
  return { ok: true, session };
}

export type UserSessionResolution =
  | { ok: true; user: User; session: UserSession }
  | SessionRefused;

/**
 * The one check for a user-session token (a verified JWT without a scope), on
 * HTTP and on every WebSocket upgrade, so the two cannot drift. Accepts only
 * when the user exists, the token's session row is active and the user's
 * token version still matches. Costs one user lookup and one primary-key
 * lookup; it never writes.
 */
export function resolveUserSession(claims: { username?: unknown; tv?: unknown; sid?: unknown }): UserSessionResolution {
  const user = typeof claims.username === 'string'
    ? DatabaseService.getInstance().getUserByUsername(claims.username)
    : undefined;
  if (!user) return { ok: false, reason: 'no-user' };
  const row = checkSessionRow(claims.sid, user.id, 'session');
  if (!row.ok) return row;
  // A missing tv claim counts as version 1, as it always has.
  const tv = typeof claims.tv === 'number' ? claims.tv : 1;
  if (user.token_version !== tv) return { ok: false, reason: 'version' };
  return { ok: true, user, session: row.session };
}

/** The same check for a pending two-factor challenge token. */
export function resolvePendingSession(claims: { user_id?: unknown; sid?: unknown }): SessionRowCheck {
  if (typeof claims.user_id !== 'number') return { ok: false, reason: 'no-user' };
  return checkSessionRow(claims.sid, claims.user_id, 'mfa_pending');
}

/**
 * Record a new session or pending challenge and return its id. Every sign-in
 * gets a fresh, server-generated id. When the user is over the active-session
 * cap, the sessions this ends lose their live connections too. That waits for
 * the caller's surrounding transaction, if any: when it rolls back, those
 * sessions never ended and keep their connections.
 */
export function startUserSession(userId: number, kind: UserSessionKind, remember: boolean, expiresAt: number): string {
  const id = crypto.randomBytes(16).toString('base64url');
  const evicted = DatabaseService.getInstance().createUserSession(
    { id, userId, kind, remember, expiresAt },
    MAX_ACTIVE_SESSIONS_PER_USER,
  );
  const closeEnded = (): void => {
    for (const sid of evicted) {
      if (!sessionStillActive(sid)) SessionConnectionRegistry.getInstance().closeSession(sid);
    }
  };
  if (DatabaseService.getInstance().getDb().inTransaction) queueMicrotask(closeEnded);
  else closeEnded();
  return id;
}

/**
 * End one session: revoke its row and close the live connections it opened.
 * Returns the row when this call ended it, undefined when it was unknown or
 * already ended.
 */
export function endUserSession(sid: string): UserSession | undefined {
  const ended = DatabaseService.getInstance().revokeUserSession(sid);
  SessionConnectionRegistry.getInstance().closeSession(sid);
  return ended;
}
