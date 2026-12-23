import type http from 'http';
import type { IncomingMessage } from 'http';
import type { WebSocketServer } from 'ws';
import jwt from 'jsonwebtoken';
import { DatabaseService, isUserRole, type ApiTokenScope, type UserRole } from '../services/DatabaseService';
import { LicenseService } from '../services/LicenseService';
import { NodeRegistry } from '../services/NodeRegistry';
import { COOKIE_NAME, MFA_PENDING_SCOPE } from '../helpers/constants';
import { handlePilotTunnel } from './pilotTunnel';
import { handleMeshProxyTunnel } from './meshProxyTunnel';
import { handleNotificationsWs } from './notifications';
import { handleRemoteForwarder } from './remoteForwarder';
import { handleLogsWs } from './logs';
import { handleHostConsoleWs } from './hostConsole';
import { handleGenericWs, attachGenericConnectionHandlers } from './generic';
import { ROLE_PERMISSIONS } from '../middleware/permissions';
import { rejectUpgrade as reject } from './reject';
import { MESH_REJECT_HEADER } from '../mesh/rejectReason';
import { looksLikeApiToken } from '../utils/apiTokenFormat';
import { PROXY_ROLE_HEADER, hasRelayedCallMarker } from '../services/license-headers';
import { validateApiToken, resolveApiTokenPrincipal, touchApiTokenLastUsed } from '../utils/apiTokenAuth';
import { isDebugEnabled } from '../utils/debug';
import { sanitizeForLog } from '../utils/safeLog';
import { API_TOKEN_ACTOR_ROLE_CAPABILITY, HOST_CONSOLE_COMMUNITY_CAPABILITY } from '../services/CapabilityRegistry';
import { probeTargetCapability, relayNeedsTokenNarrowing, remoteAdvertisesCapability } from '../helpers/remoteCapabilities';
import { isUserSessionNodeCredential, userSessionNodeCredentialMessage } from '../helpers/nodeCredential';
import { resolveUserSession } from '../helpers/userSession';
import { trackSessionSocket } from '../services/SessionConnectionRegistry';

import {
  consoleSessionPathForPathname,
  consumeConsoleSessionJti,
  isConsoleSessionScope,
} from '../helpers/consoleSession';

function parseCookies(req: IncomingMessage): Record<string, string> {
  const header = req.headers.cookie || '';
  return Object.fromEntries(
    header
      .split(';')
      .map((c) => c.trim().split('='))
      .filter(([k, v]) => k && v),
  );
}

/**
 * Parse ?nodeId= as a strict positive integer. Returns null when the param is
 * absent (caller should use the default node). Returns undefined when the
 * param is present but malformed (caller should 404).
 */
function parseStrictNodeIdParam(raw: string | null): number | null | undefined {
  if (raw == null || raw === '') return null;
  if (!/^[1-9][0-9]*$/.test(raw)) return undefined;
  return Number(raw);
}

// The two WebSocket paths open to any authenticated user (read-only/deploy-only
// API tokens and non-admin sessions on a remote node). Defined once so the
// scope gate and the remote-forward gate cannot drift apart.
function isLogsPath(pathname: string): boolean {
  return /^\/api\/stacks\/[^/]+\/logs$/.test(pathname);
}
function isNotificationsPath(pathname: string): boolean {
  return pathname === '/ws/notifications';
}

/**
 * Decide whether a principal may open a WebSocket to a REMOTE node, applying
 * the same gate the local handlers apply before the request is forwarded.
 *
 * Logs and notifications are the only remote paths a non-admin may open (they
 * mirror handleLogsWs and the notifications channel, neither of which gates on
 * admin). Every other path is treated as an interactive terminal (container
 * exec via `/ws` or host console) that handleGenericWs / handleHostConsoleWs
 * gate on admin / system:console; the remote authenticates the forwarded
 * upgrade as an admin-gated console_session, so the hub must apply that gate
 * itself. Machine (node_proxy) tokens are rejected on interactive paths,
 * matching local.
 */
export function remoteWsForwardAllowed(
  pathname: string,
  ctx: {
    wsResolvedUser?: { role: UserRole };
    wsApiTokenScope: string | null;
    isProxyToken: boolean;
    decoded: { scope?: string };
  },
): boolean {
  if (isLogsPath(pathname) || isNotificationsPath(pathname)) return true;
  // Interactive terminal path (or any unrecognized path): admin-gated on the hub.
  if (ctx.isProxyToken) return false;
  // console_session is pre-gated as admin at issuance (routes/console.ts).
  if (ctx.decoded.scope === 'console_session') return true;
  // Reject opaque API tokens on remote Host Console forward (would mint
  // console_session and get a host shell). Local denial is enforced in
  // attachUpgrade before handleHostConsoleWs. Container exec (/ws) keeps
  // its existing full-admin API-token allow.
  if (pathname.startsWith('/api/system/host-console') && ctx.wsApiTokenScope) {
    return false;
  }
  // A read-only/deploy-only api_token is already rejected for these paths by
  // the scope gate; only full-admin survives to here (container exec /ws).
  if (ctx.wsApiTokenScope) return ctx.wsApiTokenScope === 'full-admin';
  const role = ctx.wsResolvedUser?.role;
  if (!role) return false;
  // Mirror the exact local authority: host console requires system:console
  // (handleHostConsoleWs); container exec and everything else require admin
  // (handleGenericWs). These coincide today (only admin holds system:console),
  // but keying off the permission keeps the remote gate in lockstep if the
  // role table changes.
  if (pathname.startsWith('/api/system/host-console')) {
    return ROLE_PERMISSIONS[role]?.includes('system:console') ?? false;
  }
  return role === 'admin';
}

type RelayedActorRole =
  | { ok: true; role: string | undefined }
  | { ok: false; status: 401 | 403 };

/**
 * What a relayed upgrade tells the node about who it serves. A signed-in user
 * and an API token carry their own resolved role. Only two callers relay without
 * one: a machine caller that named none, which the node treats as it treats that
 * caller directly, and a console session, admin-gated when it was issued. A
 * machine caller that names something other than a role is refused rather than
 * relayed as role-free, and so is any other caller with no role.
 */
export function relayedActorRole(
  principalRole: UserRole | undefined,
  scope: string | undefined,
  named: string | string[] | undefined,
): RelayedActorRole {
  if (principalRole !== undefined) return { ok: true, role: principalRole };
  if (scope === 'node_proxy') {
    if (named === undefined) return { ok: true, role: undefined };
    return isUserRole(named) ? { ok: true, role: named } : { ok: false, status: 401 };
  }
  return isConsoleSessionScope(scope) ? { ok: true, role: undefined } : { ok: false, status: 403 };
}

/**
 * Attach the upgrade dispatcher to the HTTP server and wire the generic
 * `connection` handler on the main wss.
 *
 * Dispatch order (first match wins):
 *   1. `/api/pilot/tunnel`                  -> handlePilotTunnel (own auth, own wss)
 *   2. shared cookie/Bearer auth + JWT verify (rejects unauthenticated)
 *   3. API token scope and owner-role gate (everything but logs + notifications needs a full-admin token whose owner is an admin)
 *   4. `/api/mesh/proxy-tunnel`             -> handleMeshProxyTunnel (machine-to-machine: node_proxy or full-admin api_token; bidirectional bridge for both forward and reverse mesh traffic)
 *   5. `/ws/notifications` local           -> handleNotificationsWs
 *   6. remote nodeId path                   -> handleRemoteForwarder
 *   7. `/api/stacks/:name/logs`             -> handleLogsWs
 *   8. `/api/system/host-console`           -> handleHostConsoleWs
 *   9. fallback                             -> handleGenericWs (`/ws` exec + stats)
 */
export function attachUpgrade(
  server: http.Server,
  deps: { wss: WebSocketServer; pilotTunnelWss: WebSocketServer },
): void {
  const { wss, pilotTunnelWss } = deps;

  attachGenericConnectionHandlers(wss);

  server.on('upgrade', async (req, socket, head) => {
    // Node hands the socket over without listeners, so socket errors are ours
    // from here on. Listen before any await, and for every path below. Node
    // destroys the socket itself, and the `close` event that follows is what
    // releases the remote leg and the session entry.
    socket.on('error', (err) => {
      if (isDebugEnabled()) console.debug('[WS:diag] Client connection error:', sanitizeForLog(err.message));
    });

    // Pilot-agent tunnel ingress: machine credentials, no cookies. Runs its
    // own auth before the shared cookie/Bearer pipeline because the
    // credential is not a user session and would fail the shared
    // user-existence check.
    try {
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (reqUrl.pathname === '/api/pilot/tunnel') {
        await handlePilotTunnel(req, socket, head, pilotTunnelWss);
        return;
      }
    } catch {
      // URL parse error falls through and will be rejected below.
    }

    // Rejections on the mesh proxy-tunnel path carry a marker header so the
    // dialing central can tell this Sencho's refusal apart from one issued
    // by a reverse proxy or access gateway in front of it (Cloudflare
    // Access, Authelia, ...), and explain the right fix to the operator.
    let isMeshTunnelPath = false;
    try {
      isMeshTunnelPath = new URL(req.url || '/', 'http://localhost').pathname === '/api/mesh/proxy-tunnel';
    } catch { /* not the mesh path */ }
    const rejectWith = (status: number, message: string, meshReason: 'unauthorized' | 'scope' | 'tier' | 'forbidden'): void =>
      reject(socket, status, message, isMeshTunnelPath ? { [MESH_REJECT_HEADER]: meshReason } : undefined);

    const cookies = parseCookies(req);
    const cookieToken = cookies[COOKIE_NAME];
    const authHeader = req.headers['authorization'] as string | undefined;
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
    // Prefer Bearer over cookie: node-to-node proxy upgrades carry a Bearer
    // token and must not be shadowed by a browser cookie signed with a
    // different instance's JWT secret.
    const token = bearerToken || cookieToken;

    if (!token) return rejectWith(401, 'Unauthorized', 'unauthorized');

    try {
      // Opaque sen_sk_ API tokens: handled before jwt.verify. Prefix +
      // length + checksum reject malformed keys without touching SQLite.
      let decoded: {
        username?: string;
        scope?: string;
        role?: string;
        tv?: number;
        path?: string;
        acting_as?: string;
        jti?: string;
        exp?: number;
        sid?: unknown;
      };
      let wsApiTokenScope: string | null = null;
      let wsApiTokenRole: UserRole | null = null;
      if (looksLikeApiToken(token)) {
        const validation = validateApiToken(token);
        if (!validation.ok) {
          if (isDebugEnabled()) console.log('[Auth:diag] WS API token rejected:', validation.reason);
          return rejectWith(401, 'Unauthorized', 'unauthorized');
        }
        const principal = resolveApiTokenPrincipal(validation.token, req.headers[PROXY_ROLE_HEADER]);
        if (!principal.ok) {
          if (isDebugEnabled()) console.log('[Auth:diag] WS API token rejected:', principal.reason);
          return rejectWith(401, 'Unauthorized', 'unauthorized');
        }
        touchApiTokenLastUsed(validation.token);
        wsApiTokenScope = validation.token.scope;
        wsApiTokenRole = principal.subject.role;
        decoded = { scope: 'api_token' };
      } else {
        const settings = DatabaseService.getInstance().getGlobalSettings();
        const jwtSecret = settings.auth_jwt_secret;
        if (!jwtSecret) throw new Error('No JWT secret');
        try {
          decoded = jwt.verify(token, jwtSecret) as typeof decoded;
        } catch {
          // Expired, malformed, or wrong-signature JWTs are credential
          // failures, not the generic handler exception the outer catch
          // classifies as `forbidden`. Reporting them as `forbidden` told the
          // dialing central this Sencho refused for an unstated reason
          // instead of `unauthorized`.
          return rejectWith(401, 'Unauthorized', 'unauthorized');
        }
      }

      // Node proxy tokens are machine-to-machine credentials and must never be
      // granted interactive terminal access (host console or container exec).
      const isProxyToken = decoded.scope === 'node_proxy';

      // Every unscoped token is a user session and goes through the session
      // resolver (role, session and token_version), with no exception for a
      // token that names no user. Scoped tokens (api_token, node_proxy,
      // console_session) skip this: they are validated by their own logic
      // above or by the gateway that issued them.
      let wsResolvedUser: { username: string; role: UserRole; token_version: number } | undefined;
      if (!decoded.scope) {
        // The same resolver as authMiddleware: user exists, the token's session
        // is active, and the token version matches.
        const resolved = resolveUserSession(decoded);
        if (!resolved.ok) {
          console.log('[Auth] WS session rejected:', resolved.reason, 'for:', decoded.username);
          return rejectWith(401, 'Unauthorized', 'unauthorized');
        }
        const { user } = resolved;
        wsResolvedUser = {
          username: user.username,
          role: user.role as UserRole,
          token_version: user.token_version,
        };
        // Signing out of this session destroys the socket, whichever handler
        // (local or a bridge to a remote node) ends up owning it. Keep this
        // in the same synchronous step as the resolver: justResolved skips a
        // second read of the session, which is only safe with no await between.
        trackSessionSocket(resolved.session.id, socket, { justResolved: true });
      }

      // Partial-auth (mfa_pending) and enroll-only (pilot_enroll) JWTs must not
      // continue past shared cookie/Bearer auth. HTTP already rejects mfa_pending
      // outside MFA routes; pilot_enroll is only valid on /api/pilot/tunnel
      // (handled above). Reject here for every remaining WS path so handlers that
      // do not re-check scope (logs, notifications, host console, etc.) cannot
      // accept them. handleGenericWs used to treat any set scope as "already
      // gated" and skip admin; that path is now deny-by-default too.
      // Pilot loopback forwarding uses a separate local node_proxy credential.
      if (
        decoded.scope === MFA_PENDING_SCOPE
        || decoded.scope === 'pilot_enroll'
        || decoded.scope === 'pilot_tunnel'
      ) {
        return rejectWith(403, 'Forbidden', 'forbidden');
      }

      const parsedUrl = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
      const pathname = parsedUrl.pathname;

      // A user session is not a node credential. A relayed upgrade carries the
      // forwarding hub's actor role or scoped permission evidence, and honoring
      // the session's own role there would let it act with more than the role
      // that was forwarded. An upgrade that names a node is still being handled
      // by its own hub, which resolves and overwrites those headers first.
      if (
        wsResolvedUser
        && bearerToken !== null
        && !parsedUrl.searchParams.has('nodeId')
        && hasRelayedCallMarker(req.headers)
      ) {
        return rejectWith(
          403,
          'A user session token cannot act as a node credential. Add the node with a node token or an API token instead.',
          'forbidden',
        );
      }

      // Path-scoped, one-time console_session tokens for interactive surfaces.
      // Consume runs at upgrade acceptance (before PTY spawn); missing exp/jti fail closed.
      if (isConsoleSessionScope(decoded.scope)) {
        const requiredPath = consoleSessionPathForPathname(pathname);
        if (!requiredPath || decoded.path !== requiredPath) {
          return rejectWith(403, 'Forbidden', 'forbidden');
        }
        if (typeof decoded.exp !== 'number' || typeof decoded.jti !== 'string' || !decoded.jti) {
          return rejectWith(401, 'Unauthorized', 'unauthorized');
        }
        if (!consumeConsoleSessionJti(decoded.jti, decoded.exp * 1000)) {
          return rejectWith(401, 'Unauthorized', 'unauthorized');
        }
      }

      // Gate WebSocket paths by API token scope. An allowlist, not a denylist:
      // a scope this build does not recognize must not fall through to the
      // local exec handler, which accepts any decoded `api_token` principal.
      if (wsApiTokenScope) {
        const scope = wsApiTokenScope as ApiTokenScope;
        switch (scope) {
          case 'full-admin':
            break;
          case 'read-only':
          case 'deploy-only':
            if (!isLogsPath(pathname) && !isNotificationsPath(pathname)) return rejectWith(403, 'Forbidden', 'scope');
            break;
          case 'observe-only':
            // Observation is HTTP-only: no stream carries a projection, so the
            // scope has no WebSocket surface at all.
            return rejectWith(403, 'Forbidden', 'scope');
          default: {
            const unknownScope: never = scope;
            void unknownScope;
            return rejectWith(403, 'Forbidden', 'scope');
          }
        }
      }

      // Logs and notifications are open to any role. Every other socket (exec,
      // stats, mesh tunnel, and their remote forwards) is admin authority, which
      // a token holds only while its owner is still an admin.
      if (wsApiTokenRole && wsApiTokenRole !== 'admin' && !isLogsPath(pathname) && !isNotificationsPath(pathname)) {
        return rejectWith(403, 'Forbidden', 'scope');
      }

      // Mesh proxy-tunnel ingress: a sibling Sencho is dialing this node
      // to carry mesh TCP traffic. Accept any machine-to-machine credential:
      // node_proxy JWT (the token enrolled nodes carry) or a full-admin
      // api_token. Session cookies fall through to a 403 here because their
      // decoded scope is undefined (isProxyToken=false, wsApiTokenScope=null).
      // Every api_token scope except full-admin is blocked earlier by the scope
      // gate above before this branch is reached.
      // Mesh is a Community capability: neither the receiver's license nor
      // a forwarded x-sencho-tier header affects this upgrade.
      if (pathname === '/api/mesh/proxy-tunnel') {
        if (!isProxyToken && wsApiTokenScope !== 'full-admin') {
          return rejectWith(403, 'Forbidden', 'scope');
        }
        await handleMeshProxyTunnel(req, socket, head);
        return;
      }

      const parsedNodeId = parseStrictNodeIdParam(parsedUrl.searchParams.get('nodeId'));
      if (parsedNodeId === undefined) {
        return reject(socket, 404, 'Not Found');
      }
      const nodeId = parsedNodeId ?? NodeRegistry.getInstance().getDefaultNodeId();
      const node = NodeRegistry.getInstance().getNode(nodeId);

      // Notification push channel: local only when no remote nodeId is
      // specified. When a remote nodeId is provided, fall through to the
      // forwarder so the browser subscribes to that remote node's push stream.
      if (pathname === '/ws/notifications' && (!node || node.type !== 'remote')) {
        handleNotificationsWs(req, socket, head);
        return;
      }

      if (node && node.type === 'remote') {
        // Enforce the originating user's role on the hub BEFORE forwarding.
        // handleRemoteForwarder exchanges the node's api_token for an
        // admin-gated console_session on interactive paths, so the remote
        // accepts the upgrade without re-checking the user. Without this gate a
        // non-admin could open a remote container-exec or host-console socket
        // that the local handlers (handleGenericWs / handleHostConsoleWs) would
        // have refused. Logs and notifications stay open to any authenticated
        // user, mirroring their local handlers.
        if (!remoteWsForwardAllowed(pathname, { wsResolvedUser, wsApiTokenScope, isProxyToken, decoded })) {
          return reject(socket, 403, 'Forbidden');
        }
        // Community hubs require host-console-community before forwarding Host
        // Console (marks remotes that no longer paid-gate the console path).
        // Admiral hubs skip the probe for legacy host-console peers. Fail
        // closed on probe errors; never fall through to local handlers for a
        // named remote.
        if (
          pathname.startsWith('/api/system/host-console')
          && LicenseService.getInstance().getTier() !== 'paid'
        ) {
          const communityCapable = await remoteAdvertisesCapability(
            nodeId,
            HOST_CONSOLE_COMMUNITY_CAPABILITY,
          );
          if (!communityCapable) {
            return reject(socket, 403, 'Forbidden');
          }
        }
        // Resolve the proxy target through NodeRegistry so pilot-mode nodes
        // (empty api_url + api_token, loopback bridge instead) and proxy-mode
        // nodes share one dispatch path. Mirrors proxy/remoteNodeProxy.ts.
        const target = NodeRegistry.getInstance().getProxyTarget(nodeId);
        if (!target) {
          // Pilot tunnel disconnected, or proxy-mode node missing credentials.
          // Reject the upgrade cleanly; falling through to local handlers would
          // serve gateway-local data for a request that named a remote node.
          return reject(socket, 503, 'Service Unavailable');
        }
        const relay = relayedActorRole(
          wsResolvedUser?.role ?? wsApiTokenRole ?? undefined, decoded.scope, req.headers[PROXY_ROLE_HEADER],
        );
        if (!relay.ok) {
          return reject(socket, relay.status, relay.status === 401 ? 'Unauthorized' : 'Forbidden');
        }
        // A saved user session token authenticates as its own user on the node
        // and ignores the relayed role. An admin relay is no escalation, but a
        // non-admin one is, so refuse it here for every receiver, including one
        // that does not make this check itself.
        if (relay.role !== 'admin' && isUserSessionNodeCredential(target.apiToken)) {
          return reject(socket, 403, userSessionNodeCredentialMessage(node.name));
        }
        if (relayNeedsTokenNarrowing(target.apiToken, relay.role)) {
          const narrowing = await probeTargetCapability(target, API_TOKEN_ACTOR_ROLE_CAPABILITY);
          if (narrowing.kind === 'unsupported') return reject(socket, 403, 'Forbidden');
          if (narrowing.kind === 'unreachable') return reject(socket, 503, 'Service Unavailable');
        }
        await handleRemoteForwarder(req, socket, head, {
          pathname,
          target,
          actingAs: wsResolvedUser?.username || decoded.username,
          actorRole: relay.role,
        });
        return;
      }

      const logsMatch = pathname.match(/^\/api\/stacks\/([^/]+)\/logs$/);
      if (logsMatch) {
        handleLogsWs(req, socket, head, { nodeId, stackName: decodeURIComponent(logsMatch[1]) });
        return;
      }

      if (pathname.startsWith('/api/system/host-console')) {
        // Opaque API tokens never open a local host shell (parity with the
        // remote forward gate). Do not rely on missing wsResolvedUser alone.
        if (wsApiTokenScope) {
          return reject(socket, 403, 'Forbidden');
        }
        // Unknown / deleted nodeIds must not fall through to the hub compose
        // root via getComposeDir's env default.
        if (!node) {
          return reject(socket, 404, 'Not Found');
        }
        handleHostConsoleWs(req, socket, head, {
          nodeId,
          decoded,
          isProxyToken,
          wsResolvedUser,
          stackParam: parsedUrl.searchParams.get('stack'),
        });
        return;
      }

      handleGenericWs(req, socket, head, wss, { decoded, isProxyToken });
    } catch {
      // Deliberately not `unauthorized`: an exception here says nothing about
      // the credential, and claiming otherwise sends the operator off to
      // replace a token that may be perfectly valid.
      return rejectWith(401, 'Unauthorized', 'forbidden');
    }
  });
}
