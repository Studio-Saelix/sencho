import type { Request, Response, NextFunction, RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import {
  DatabaseService,
  isUserRole,
  type UserRole,
} from '../services/DatabaseService';
import { getErrorMessage } from '../utils/errors';
import {
  PROXY_TIER_HEADER,
  PROXY_ROLE_HEADER,
  PROXY_DEPLOY_SOURCE_HEADER,
  PROXY_DEPLOY_ACTOR_HEADER,
  PROXY_SCOPED_STACK_NAME_HEADER,
  PROXY_SCOPED_STACK_ACTIONS_HEADER,
  PROXY_SCOPED_NODE_ACTIONS_HEADER,
  PROXY_HUB_NODE_ID_HEADER,
  PROXY_HUB_NODE_NAME_HEADER,
  isDeploySourceHeader,
  parseHubNodeHeaders,
  hasRelayedCallMarker,
  splitProxyRoleHeader,
} from '../services/license-headers';
import { isHubBackgroundRoute } from '../helpers/hubBackgroundRoutes';
import type { DeployInvocationContext } from '../services/network/missingExternalNetworksError';
import { isLicenseTier, normalizeTier } from '../services/license-normalize';
import { isDebugEnabled } from '../utils/debug';
import { parseScopedStackActionsHeader } from '../helpers/stackRouteAuth';
import { parseScopedNodeActionsHeader } from '../helpers/remoteRouteAuth';
import { isValidStackName } from '../utils/validation';
import {
  COOKIE_NAME,
  MFA_PENDING_COOKIE_NAME,
  MFA_PENDING_SCOPE,
  MFA_PENDING_TTL_MS,
  SESSION_COOKIE_MAX_AGE_MS,
  REMEMBER_SESSION_MAX_AGE_MS,
  SESSION_REFRESH_THRESHOLD_MS,
} from '../helpers/constants';
import { getCookieOptions } from '../helpers/cookies';
import { looksLikeApiToken } from '../utils/apiTokenFormat';
import { validateApiToken, resolveApiTokenPrincipal, touchApiTokenLastUsed, type ApiTokenValidation } from '../utils/apiTokenAuth';
import { readOperatorAssertionHeader, verifyInboundOperatorAssertion } from '../services/operatorAssertion/verify';
import { resolvePendingSession, resolveUserSession, startUserSession } from '../helpers/userSession';

/** Whether this instance answers for the node itself rather than forwarding to it. */
function isServedLocally(nodeId: number): boolean {
  return DatabaseService.getInstance().getNode(nodeId)?.type === 'local';
}

/**
 * Authenticate a request via cookie session or Bearer token.
 *
 * Handles four auth modes: opaque sen_sk_ API tokens (routed before any JWT
 * work) plus the JWT-backed user-session, mfa_pending, and node_proxy scopes.
 * A Pilot tunnel credential is deliberately not an HTTP credential. Bearer
 * token is preferred over cookie so node-to-node proxy calls aren't shadowed
 * by a stale cross-instance cookie.
 */

/**
 * Record a refused operator assertion on the node. The request never reaches the
 * route or the ordinary audit middleware, so this is the only row an attempted
 * administration leaves. The token and the untrusted header are never stored;
 * only a bounded reason is.
 */
function auditRefusedAssertion(req: Request, status: number, reason: string): void {
  try {
    DatabaseService.getInstance().insertAuditLog({
      timestamp: Date.now(),
      username: 'operator-assertion',
      method: req.method,
      path: `/api${req.path}`,
      status_code: status,
      node_id: req.nodeId > 0 ? req.nodeId : null,
      ip_address: req.ip || '',
      summary: `Refused operator assertion: ${reason}`,
    });
  } catch (err) {
    console.error('[Auth] Failed to audit a refused operator assertion:', getErrorMessage(err, 'unknown'));
  }
}

export const authMiddleware: RequestHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  // authGate already authenticated this request; a router that also mounts
  // authMiddleware would otherwise verify the same assertion twice and consume
  // its jti on the second pass. The principal is only set after full
  // verification, so trusting it here trusts exactly what the first pass proved.
  if (req.operatorPrincipal) {
    next();
    return;
  }

  const cookieToken = req.cookies[COOKIE_NAME];
  const bearerToken = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7)
    : null;
  const token = bearerToken || cookieToken;

  // The assertion never authenticates on its own. An invalid shape is refused
  // here, and a well-formed one is only considered on the machine-credential
  // branch below; every other credential kind is a 403 below.
  const assertionHeader = readOperatorAssertionHeader(req);
  if (assertionHeader.kind === 'invalid') {
    auditRefusedAssertion(req, 403, 'invalid-header');
    res.status(403).json({ error: 'Invalid operator assertion header', code: 'OPERATOR_ASSERTION_REJECTED' });
    return;
  }
  const carriesAssertion = assertionHeader.kind === 'present';

  // The presence of the assertion header selects this refusal path. It cannot
  // select a less-protective path: a request without the header is handled by
  // the credential checks below, and one with it is refused unless it later
  // satisfies the node-credential branch and full verification.
  // codeql[js/user-controlled-bypass]
  if (!token) {
    if (carriesAssertion) {
      auditRefusedAssertion(req, 403, 'no-credential');
      res.status(403).json({ error: 'Operator assertion requires this node\'s node credential', code: 'OPERATOR_ASSERTION_REJECTED' });
      return;
    }
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  try {
    // Opaque sen_sk_ API tokens: scope-based programmatic access. Routed
    // before jwt.verify so the JWT path stays focused on session, mfa_pending,
    // node_proxy. validateApiToken rejects malformed/typoed
    // keys (prefix, length, checksum) without touching SQLite.
    if (looksLikeApiToken(token)) {
      // An opaque token cannot be upgraded to operator authority, and an
      // assertion presented beside one is refused rather than ignored.
      if (carriesAssertion) {
        auditRefusedAssertion(req, 403, 'api-token');
        res.status(403).json({ error: 'An operator assertion cannot be presented with an API token', code: 'OPERATOR_ASSERTION_REJECTED' });
        return;
      }
      req.authKind = 'api-token';
      // The rate limiter's key generator runs before this middleware and, for
      // this same bearer, memoizes the validated row on req._apiToken. Reuse it
      // when present so the token costs one DB lookup per request, not two;
      // otherwise validate now (e.g. a path the limiter skipped).
      const validation: ApiTokenValidation = req._apiToken
        ? { ok: true, token: req._apiToken }
        : validateApiToken(token);
      if (!validation.ok) {
        // Uniform 401 across checksum/unknown/expired/revoked so the response
        // body is not a token-existence oracle; the debug log keeps the reason.
        if (isDebugEnabled()) console.log('[Auth:diag] API token rejected:', validation.reason);
        res.status(401).json({ error: 'Invalid or expired token' });
        return;
      }
      const apiToken = validation.token;
      const principal = resolveApiTokenPrincipal(apiToken, req.headers[PROXY_ROLE_HEADER]);
      if (!principal.ok) {
        if (isDebugEnabled()) console.log('[Auth:diag] API token rejected:', principal.reason);
        res.status(401).json({ error: 'Invalid or expired token' });
        return;
      }
      touchApiTokenLastUsed(apiToken);
      req.user = principal.subject;
      req.apiTokenScope = apiToken.scope;
      req.apiTokenId = apiToken.id;
      if (isDebugEnabled()) console.log('[Auth:diag] API token authenticated:', { role: principal.subject.role, userId: principal.subject.userId });
      next();
      return;
    }

    const settings = DatabaseService.getInstance().getGlobalSettings();
    const jwtSecret = settings.auth_jwt_secret;
    if (!jwtSecret) throw new Error('No JWT secret');
    const decoded = jwt.verify(token, jwtSecret) as { username?: string; role?: string; scope?: string; aud?: unknown; tv?: number; user_id?: number; sso?: boolean; remember?: boolean; exp?: number; sid?: unknown };

    if (isDebugEnabled()) console.log('[Auth:diag] Token type:', bearerToken ? 'bearer' : 'cookie', 'scope:', decoded.scope || 'user-session');

    // Partial-auth session: a password/SSO credential has verified, but the
    // TOTP second factor is still required. Such a token can only be used to
    // complete the MFA challenge or to abort the flow by logging out. Every
    // other route must reject it so no privileged action is reachable before
    // the second factor clears.
    if (decoded.scope === MFA_PENDING_SCOPE) {
      if (carriesAssertion) {
        auditRefusedAssertion(req, 403, 'pending-session');
        res.status(403).json({ error: 'An operator assertion cannot be presented with a pending session', code: 'OPERATOR_ASSERTION_REJECTED' });
        return;
      }
      const allowedPath = req.path === '/api/auth/login/mfa' || req.path === '/api/auth/logout';
      if (!allowedPath) {
        res.status(403).json({ error: 'Two-factor authentication required', code: 'MFA_PENDING' });
        return;
      }
      const pending = resolvePendingSession(decoded);
      if (!pending.ok) {
        console.log('[Auth] Pending two-factor session rejected:', pending.reason);
        res.status(401).json({ error: 'Two-factor challenge expired. Please sign in again.' });
        return;
      }
      req.mfaPendingUserId = typeof decoded.user_id === 'number' ? decoded.user_id : undefined;
      req.mfaPendingSso = decoded.sso === true;
      next();
      return;
    }

    // An assertion authorises a hub operator only on the node-credential
    // branch. Any other credential kind carrying one is refused here, before
    // that credential's own handling, and never falls through to a session.
    if (carriesAssertion && decoded.scope !== 'node_proxy') {
      auditRefusedAssertion(req, 403, 'wrong-credential-kind');
      res.status(403).json({
        error: 'An operator assertion requires this node\'s node credential',
        code: 'OPERATOR_ASSERTION_REJECTED',
      });
      return;
    }

    // Tunnel credentials have exactly one consumer, the Pilot upgrade handler.
    // Reject legacy tunnel tokens too, even if they also name a real user.
    if (decoded.scope === 'pilot_tunnel' || decoded.scope === 'pilot_enroll' || decoded.aud === 'pilot-tunnel') {
      res.status(401).json({ error: 'Invalid token purpose' });
      return;
    }

    if (decoded.scope === 'node_proxy') {
      req.authKind = 'machine';
      const { role: forwardedRole, carriesNodeEvidence } =
        splitProxyRoleHeader(req.headers[PROXY_ROLE_HEADER] as string | undefined);
      const background = forwardedRole === undefined && isHubBackgroundRoute(req);
      const role: UserRole = forwardedRole === undefined
        ? (background ? 'admin' : 'viewer')
        : (isUserRole(forwardedRole) ? forwardedRole : 'viewer');
      req.user = { username: 'node-proxy', role, userId: 0 };
      req.machineAuthScope = 'node_proxy';
      req.hubBackgroundCall = background;
      // How the forwarding hub knows this node, for responses that name it.
      const hubNode = parseHubNodeHeaders(req.headers[PROXY_HUB_NODE_ID_HEADER], req.headers[PROXY_HUB_NODE_NAME_HEADER]);
      if (hubNode) req.hubNode = hubNode;

      // Distributed License Enforcement: trust tier headers only from authenticated node proxy requests.
      // Browser sessions and API tokens cannot set these; only a valid node_proxy JWT (signed with
      // this instance's JWT secret) unlocks the trusted path.
      const tierHeader = req.headers[PROXY_TIER_HEADER] as string | undefined;
      if (isLicenseTier(tierHeader)) {
        req.proxyTier = normalizeTier(tierHeader);
      }

      // Deploy provenance: only trust headers on this machine-auth path. The
      // gateway strips client values and overwrites interactive deploys with
      // manual + username; background callers set their own mapping.
      const sourceHeader = req.headers[PROXY_DEPLOY_SOURCE_HEADER];
      const actorHeader = req.headers[PROXY_DEPLOY_ACTOR_HEADER];
      if (isDeploySourceHeader(sourceHeader)) {
        const ctx: DeployInvocationContext = {
          source: sourceHeader,
          actor: typeof actorHeader === 'string' && actorHeader.trim()
            ? actorHeader.trim()
            : null,
        };
        req.deployContext = ctx;
      }

      // Scoped stack auth evidence: only trust on this machine-auth path.
      // Malformed or incomplete pairs are treated as absent (never as auth).
      const scopedNameRaw = req.headers[PROXY_SCOPED_STACK_NAME_HEADER];
      const scopedActionsRaw = req.headers[PROXY_SCOPED_STACK_ACTIONS_HEADER];
      const scopedName = typeof scopedNameRaw === 'string' ? scopedNameRaw.trim() : '';
      const scopedActionsStr = typeof scopedActionsRaw === 'string' ? scopedActionsRaw : '';
      if (scopedName && isValidStackName(scopedName) && scopedActionsStr) {
        const actions = parseScopedStackActionsHeader(scopedActionsStr);
        if (actions && actions.length > 0) {
          req.scopedStackEvidence = { stackName: scopedName, actions: new Set(actions) };
        }
      }

      // Node evidence: the sender must have marked a recognised role, and this
      // instance must serve the request itself, so evidence is never carried
      // onward.
      if (carriesNodeEvidence && isUserRole(forwardedRole) && isServedLocally(req.nodeId)) {
        const raw = req.headers[PROXY_SCOPED_NODE_ACTIONS_HEADER];
        const actions = typeof raw === 'string' ? parseScopedNodeActionsHeader(raw) : null;
        if (actions) req.scopedNodeEvidence = new Set(actions);
      }

      // The assertion header is the value under test; the branch it selects is
      // the only one that calls verification, and a request without it is
      // authorised by the node credential alone. There is no user-controlled
      // path to a weaker check.
      // codeql[js/user-controlled-bypass]
      if (carriesAssertion) {
        // The assertion is considered only on this machine-credential branch.
        // A browser cookie beside it means the request carries two credential
        // kinds, which the design refuses rather than choosing between them.
        if (req.cookies[COOKIE_NAME]) {
          auditRefusedAssertion(req, 403, 'user-cookie');
          res.status(403).json({ error: 'An operator assertion cannot be presented with a user cookie', code: 'OPERATOR_ASSERTION_REJECTED' });
          return;
        }
        const outcome = verifyInboundOperatorAssertion(req, assertionHeader.token);
        if (!outcome.ok) {
          auditRefusedAssertion(req, outcome.status, `verification:${outcome.reason}`);
          res.status(outcome.status).json({
            error: outcome.status === 503
              ? 'Operator assertion admission is temporarily unavailable'
              : 'Operator assertion rejected',
            // A key id the node has not pinned is the rotation-gap case, and a
            // key retired past its grace is the retirement case. Both are named
            // so an operator can tell them apart from a malformed or replayed
            // assertion. Neither code changes the 403, and neither falls back.
            code: outcome.reason === 'unknown_key'
              ? 'OPERATOR_KEY_NOT_PINNED'
              : outcome.reason === 'retired_key'
                ? 'OPERATOR_KEY_RETIRED'
                : outcome.code,
          });
          return;
        }
      }

      next();
      return;
    }

    // A user session is not a node credential. A relayed request carries the
    // forwarding hub's actor role or scoped permission evidence, and honoring
    // the session's own role there would let it act with more than the role that
    // was forwarded. A request that names a node is still being handled by its
    // own hub, which resolves and overwrites those headers before forwarding it.
    //
    // An assertion is refused on this branch: it authorises a hub operator only
    // when the request already authenticated with the node's machine
    // credential. There is no fallback from a rejected assertion to a session.
    if (carriesAssertion) {
      res.status(403).json({
        error: 'An operator assertion requires this node\'s node credential',
        code: 'OPERATOR_ASSERTION_REJECTED',
      });
      return;
    }
    req.authKind = bearerToken ? 'session-bearer' : 'session-cookie';

    const namesNode = req.headers['x-node-id'] !== undefined || req.query?.nodeId !== undefined;
    if (
      bearerToken !== null
      && !namesNode
      && !decoded.scope
      && typeof decoded.username === 'string'
      && hasRelayedCallMarker(req.headers)
    ) {
      console.warn('[Auth] Refused a relayed request authenticated by a user session token');
      res.status(403).json({
        error: 'A user session token cannot act as a node credential. Add the node with a node token or an API token instead.',
        code: 'NODE_CREDENTIAL_NOT_SUPPORTED',
      });
      return;
    }

    // User session tokens: the shared resolver checks that the user exists,
    // that the token's session is still active (not signed out, not expired)
    // and that the user's token version has not moved since it was issued.
    const resolved = resolveUserSession(decoded);
    if (!resolved.ok) {
      if (resolved.reason === 'no-user') {
        res.status(401).json({ error: 'User account no longer exists' });
        return;
      }
      console.log('[Auth] Session rejected:', resolved.reason, 'for:', decoded.username);
      res.status(401).json({ error: 'Session invalidated. Please log in again.' });
      return;
    }
    const { user: dbUser, session } = resolved;

    if (isDebugEnabled()) console.log('[Auth:diag] User resolved:', dbUser.username, 'role:', dbUser.role, 'tv:', dbUser.token_version);

    // Use the DB role (not the JWT role) so role changes take effect immediately
    req.user = { username: dbUser.username, role: dbUser.role as UserRole, userId: dbUser.id };
    const remember = session.remember === 1;
    req.sessionRemember = remember;
    req.sessionId = session.id;

    // Sliding refresh: a session nearing its expiry gets silently reissued with
    // a fresh full TTL (matching whichever TTL, 24h or "stay signed in" 30d, the
    // original login chose), so an actively-used tab never runs into the hard
    // cutoff. Disabled via the session_sliding_refresh setting (default on) for
    // admins who want a strict absolute session ceiling. This is a best-effort
    // optimization on an already-authenticated request, so its own try/catch
    // keeps a reissue failure from being reported as an invalid token.
    if (settings.session_sliding_refresh !== '0' && typeof decoded.exp === 'number') {
      const remainingMs = decoded.exp * 1000 - Date.now();
      const shouldRefresh = remainingMs < SESSION_REFRESH_THRESHOLD_MS;
      if (isDebugEnabled()) console.log('[Auth:diag] Sliding refresh check:', decoded.username, 'remainingMs:', remainingMs, 'refreshed:', shouldRefresh);
      if (shouldRefresh) {
        try {
          issueSessionCookie(res, req, dbUser, jwtSecret, remember, session.id);
        } catch (refreshErr) {
          console.error('[Auth] Sliding session refresh failed for', dbUser.username, getErrorMessage(refreshErr, 'unknown'));
        }
      }
    }

    next();
  } catch (err) {
    console.error('[Auth] Token validation failed:', getErrorMessage(err, 'unknown'));
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }
};

/**
 * Drop any already-queued `Set-Cookie` entry for `name` on this response
 * before a caller appends a new one. `res.cookie()` appends rather than
 * replaces, so a request path that issues the same cookie twice (the
 * sliding refresh in `authMiddleware` followed by a token-bump reissue in
 * the same response, e.g. a password change inside the refresh window)
 * would otherwise send two `Set-Cookie` headers for one name: the first
 * carrying an already-superseded `token_version`. Browsers apply the last
 * one, but any other client taking the first would treat itself as
 * signed out on its very next request. Deduping keeps exactly one, correct
 * cookie in the response regardless of call order.
 */
function dropQueuedCookie(res: Response, name: string): void {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) return;
  const entries = Array.isArray(existing) ? existing : [String(existing)];
  const filtered = entries.filter((entry) => !entry.startsWith(`${name}=`));
  if (filtered.length !== entries.length) res.setHeader('Set-Cookie', filtered);
}

/**
 * Run the writes of one sign-in or account change, including the session or
 * challenge it issues, as one unit. When any write or the commit itself fails
 * (a full disk can fail either), nothing is stored and the response carries
 * only the cookies it had before, so a refused request leaves no half-made
 * account, no used-up code and no cookie for a session that does not exist.
 * It waits for another process that is writing, such as a command-line tool.
 */
export function signInTransaction<T>(res: Response, work: () => T): T {
  const queuedCookies = res.getHeader('Set-Cookie');
  try {
    return DatabaseService.getInstance().transaction(work, 'immediate');
  } catch (error) {
    if (queuedCookies === undefined) res.removeHeader('Set-Cookie');
    else res.setHeader('Set-Cookie', queuedCookies);
    throw error;
  }
}

/**
 * Sign a session JWT and set it as an httpOnly cookie. `remember` extends the
 * session to `REMEMBER_SESSION_MAX_AGE_MS` (30 days, "stay signed in") instead
 * of the default `SESSION_COOKIE_MAX_AGE_MS` (24h).
 *
 * Without `sessionId` this is a sign-in: a new session row is recorded and its
 * id goes into the token's `sid` claim. With `sessionId` (sliding refresh in
 * authMiddleware, reissue after a token-version bump) the token keeps the same
 * sid and the row's expiry moves forward, so every generation of one session's
 * token ends together when that session signs out. A session that has already
 * ended gets no cookie.
 */
export function issueSessionCookie(
  res: Response,
  req: Request,
  user: { id: number; username: string; role: string; token_version: number },
  jwtSecret: string,
  remember = false,
  sessionId?: string,
): void {
  const maxAgeMs = remember ? REMEMBER_SESSION_MAX_AGE_MS : SESSION_COOKIE_MAX_AGE_MS;
  const expiresAt = Date.now() + maxAgeMs;
  let sid: string;
  if (sessionId) {
    // A session that ended while this request was in flight (signed out on
    // another request) gets no new cookie: it would name a dead session.
    if (!DatabaseService.getInstance().extendUserSession(sessionId, expiresAt)) {
      if (isDebugEnabled()) console.log('[Auth:diag] Not reissuing a cookie for an ended session');
      return;
    }
    sid = sessionId;
  } else {
    sid = startUserSession(user.id, 'session', remember, expiresAt);
  }
  const token = jwt.sign(
    { username: user.username, role: user.role, tv: user.token_version, remember, sid },
    jwtSecret,
    { expiresIn: Math.floor(maxAgeMs / 1000) },
  );
  dropQueuedCookie(res, COOKIE_NAME);
  res.cookie(COOKIE_NAME, token, { ...getCookieOptions(req), maxAge: maxAgeMs });
}

/**
 * Sign a short-lived `mfa_pending` JWT and set it as an httpOnly cookie. This
 * represents the partial-auth session that exists between password (or SSO)
 * success and TOTP verification. The scope is enforced in `authMiddleware`, so
 * this cookie cannot be used to reach any route other than
 * `/api/auth/login/mfa` or `/api/auth/logout`.
 */
export function issueMfaPendingCookie(
  res: Response,
  req: Request,
  user: { id: number; username: string },
  jwtSecret: string,
  opts: { sso?: boolean; remember?: boolean } = {},
): void {
  // The pending challenge is a session row of its own, so signing out (or
  // cancelling the challenge) ends it, and completing it can happen once.
  const sid = startUserSession(user.id, 'mfa_pending', opts.remember === true, Date.now() + MFA_PENDING_TTL_MS);
  const token = jwt.sign(
    { scope: MFA_PENDING_SCOPE, user_id: user.id, username: user.username, sso: opts.sso === true, remember: opts.remember === true, sid },
    jwtSecret,
    { expiresIn: Math.floor(MFA_PENDING_TTL_MS / 1000) },
  );
  res.cookie(MFA_PENDING_COOKIE_NAME, token, {
    ...getCookieOptions(req),
    maxAge: MFA_PENDING_TTL_MS,
  });
}

/** Clear the partial-auth cookie. Called on successful MFA verification and on logout. */
export function clearMfaPendingCookie(res: Response, req: Request): void {
  res.clearCookie(MFA_PENDING_COOKIE_NAME, getCookieOptions(req));
}

/**
 * Re-issue the session cookie after bumping `token_version`. Routes that
 * call `bumpTokenVersion` (password change, MFA enrol, MFA disable) use this
 * so the caller stays signed in after their previous cookie is invalidated.
 * No-ops silently when the JWT secret is missing, the user has been deleted
 * mid-request, the request carries no session, or its session has ended.
 */
export function reissueSessionAfterTokenBump(req: Request, res: Response, userId: number): void {
  const db = DatabaseService.getInstance();
  const refreshed = db.getUserById(userId);
  const settings = db.getGlobalSettings();
  // Only a request authenticated by a session has one to keep. Never start a
  // new session here: that is a sign-in.
  if (refreshed && settings.auth_jwt_secret && req.sessionId) {
    issueSessionCookie(res, req, refreshed, settings.auth_jwt_secret, req.sessionRemember === true, req.sessionId);
  }
}
