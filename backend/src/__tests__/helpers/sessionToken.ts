/**
 * Sign a user-session token the way the server does: with the id (sid) of an
 * active session row. The server refuses a session token without one, so a
 * test that mints a session token directly goes through here instead of a
 * bare `jwt.sign`. Same call shape as `jwt.sign(payload, secret, options)`.
 *
 * The row is recorded for the user the `username` claim names and lives for
 * 30 days; the token's own expiry still applies. A username with no user row
 * gets an unrecorded sid, so the request is still refused for the missing
 * user, as it would be in production. An explicit `sid` claim is kept as is,
 * and a payload with a `scope` (a machine or pending-challenge token) is signed
 * unchanged.
 */
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { DatabaseService } from '../../services/DatabaseService';
import { TEST_JWT_SECRET } from './testConstants';

const ROW_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

type SessionStore = Pick<DatabaseService, 'getUserByUsername' | 'createUserSession'>;

/**
 * Record an active session row for `username` and return its id. `db` defaults
 * to the current singleton; a test that reloads modules passes the instance
 * the app it calls will read.
 */
export function testSessionId(username: unknown, remember = false, db: SessionStore = DatabaseService.getInstance()): string {
  const id = crypto.randomBytes(16).toString('base64url');
  const user = typeof username === 'string' ? db.getUserByUsername(username) : undefined;
  if (user) {
    db.createUserSession(
      { id, userId: user.id, kind: 'session', remember, expiresAt: Date.now() + ROW_LIFETIME_MS },
      Number.MAX_SAFE_INTEGER,
    );
  }
  return id;
}

export function signTestSession(
  claims: Record<string, unknown>,
  secret: string = TEST_JWT_SECRET,
  options?: jwt.SignOptions,
): string {
  // Scoped tokens (node, pilot, pending challenge) are not user sessions.
  if (claims.scope !== undefined) return jwt.sign(claims, secret, options);
  const sid = typeof claims.sid === 'string' ? claims.sid : testSessionId(claims.username, claims.remember === true);
  return jwt.sign({ ...claims, sid }, secret, options);
}
