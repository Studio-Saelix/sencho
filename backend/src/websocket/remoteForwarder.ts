import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import {
  PROXY_ROLE_HEADER,
  PROXY_SCOPED_NODE_ACTIONS_HEADER,
  PROXY_SCOPED_STACK_ACTIONS_HEADER,
  PROXY_SCOPED_STACK_NAME_HEADER,
  PROXY_TIER_HEADER,
} from '../services/license-headers';
import { LicenseService } from '../services/LicenseService';
import { resolveUpgradeClientIp, resolveUpgradeProtocol } from '../helpers/clientIp';
import { wsProxyServer } from '../proxy/websocketProxy';
import { getErrorMessage } from '../utils/errors';
import { rejectUpgrade as reject } from './reject';
import { consoleSessionPathForPathname } from '../helpers/consoleSession';
import type { ProxyTarget } from '../services/NodeRegistry';
import {
  assertSafeOutboundUrl,
  safeHttpAgent,
  safeHttpsAgent,
  safeRemoteFetch,
  UnsafeOutboundTargetError,
} from '../utils/outboundTarget';

/**
 * Forward a WebSocket upgrade to a remote Sencho instance. Handles the
 * console_session token exchange for interactive paths so the long-lived
 * api_token never reaches an interactive terminal (the remote's upgrade
 * handler rejects node_proxy tokens on those paths).
 *
 * Target resolution lives in the caller (parallel to the HTTP proxy in
 * `proxy/remoteNodeProxy.ts`), so this function works uniformly for
 * proxy-mode remotes (api_url + api_token) and pilot-mode remotes (loopback
 * URL + empty token). When the target carries an empty token, the loopback
 * bridge sits on 127.0.0.1, authenticates the base URL's bridge secret and
 * demuxes onto an already-authenticated tunnel: we skip the console-token
 * exchange and do not inject a Bearer.
 */
export async function handleRemoteForwarder(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  opts: {
    pathname: string;
    target: ProxyTarget;
    /** Hub browser operator; recorded as acting_as on the remote audit trail. */
    actingAs?: string;
    /** Role of the user being relayed; replaces whatever the caller sent. */
    actorRole?: string;
  },
): Promise<void> {
  const { pathname, target, actingAs, actorRole } = opts;
  if (!target.apiUrl) return reject(socket, 503, 'Service Unavailable');

  const wsTarget = target.apiUrl.replace(/\/$/, '').replace(/^https?/, (m) => m === 'https' ? 'wss' : 'ws');
  const isPilotLoopback = target.trustedLoopback;
  if (!isPilotLoopback) {
    try {
      await assertSafeOutboundUrl(target.apiUrl);
    } catch (error: unknown) {
      const reason = error instanceof UnsafeOutboundTargetError ? error.reason : 'validation-error';
      console.error(`[WS Proxy] Refused remote target (${reason}):`, getErrorMessage(error, 'unknown'));
      return reject(socket, 502, 'Bad Gateway');
    }
  }

  // Interactive console paths (host console / container exec) are guarded on
  // the remote by an isProxyToken check that rejects the long-lived api_token.
  // Exchange it for a short-lived console_session token before forwarding so
  // the remote allows the connection while keeping the guard intact for
  // direct api_token access. Pilot loopback targets skip this: there is no
  // long-lived api_token to exchange, and host-console is disabled on pilot
  // mode at the capability registry anyway.
  const sessionPath = consoleSessionPathForPathname(pathname);
  let bearerTokenForProxy = target.apiToken;
  // A client that left during the target check needs no console token.
  if (socket.destroyed) return;
  if (sessionPath && !isPilotLoopback) {
    try {
      const consoleHeaders = LicenseService.getInstance().getProxyHeaders();
      const tokenRes = await safeRemoteFetch(`${target.apiUrl.replace(/\/$/, '')}/api/system/console-token`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${target.apiToken}`,
          'Content-Type': 'application/json',
          [PROXY_TIER_HEADER]: consoleHeaders.tier,
        },
        body: JSON.stringify({
          path: sessionPath,
          ...(actingAs ? { acting_as: actingAs } : {}),
        }),
      });
      if (!tokenRes.ok) {
        console.error(`[WS Proxy] Remote console-token request failed: ${tokenRes.status}`);
        const body = await tokenRes.json().catch(() => null) as { code?: unknown; error?: unknown } | null;
        if (body?.code === 'NODE_CREDENTIAL_NOT_SUPPORTED') {
          const message = typeof body.error === 'string' && body.error.trim()
            ? body.error.trim()
            : 'This node uses a user session token as its node credential. Replace it with a node token or an API token in Settings, Nodes.';
          return reject(socket, 403, message);
        }
        return reject(socket, 502, 'Bad Gateway');
      }
      const data = await tokenRes.json() as { token?: string };
      if (typeof data.token !== 'string' || !data.token) {
        console.error('[WS Proxy] Remote console-token response missing token');
        return reject(socket, 502, 'Bad Gateway');
      }
      bearerTokenForProxy = data.token;
    } catch (e) {
      console.error('[WS Proxy] Failed to fetch remote console token:', getErrorMessage(e, 'unknown'));
      return reject(socket, 502, 'Bad Gateway');
    }
  }

  if (isPilotLoopback) {
    // The loopback bridge authenticates the request from the bridge secret in
    // its base URL; an Authorization header inherited from the browser would
    // only confuse the agent. Strip it explicitly.
    delete req.headers['authorization'];
  } else {
    req.headers['authorization'] = `Bearer ${bearerTokenForProxy}`;
  }
  delete req.headers['x-node-id'];
  // Strip the browser's session cookie: signed by this instance's JWT secret
  // and would fail verification on the remote. Auth is handled exclusively
  // via the Bearer token (or, for pilot loopback, the tunnel itself).
  delete req.headers['cookie'];
  // Forwarding headers must describe what THIS instance validated, not what
  // the caller sent: a remote that trusts this instance resolves the client
  // from them. Same rule as the HTTP proxy hop in remoteNodeProxy.ts. Resolve
  // the validated values first, then strip every x-forwarded-* name so the
  // invariant does not depend on which names this file knows about.
  const validatedClientIp = resolveUpgradeClientIp(req);
  const validatedProtocol = resolveUpgradeProtocol(req);
  for (const name of Object.keys(req.headers)) {
    if (name.startsWith('x-forwarded-')) delete req.headers[name];
  }
  delete req.headers['x-real-ip'];
  delete req.headers['forwarded'];
  if (validatedClientIp) req.headers['x-forwarded-for'] = validatedClientIp;
  req.headers['x-forwarded-proto'] = validatedProtocol;
  const fwdHeaders = LicenseService.getInstance().getProxyHeaders();
  req.headers[PROXY_TIER_HEADER] = fwdHeaders.tier;
  // Same rule as the HTTP hop: a node whose credential is an API token narrows
  // it to this role. Connection options of the caller must not name it as one to
  // drop on the way.
  delete req.headers[PROXY_ROLE_HEADER];
  if (actorRole !== undefined) req.headers[PROXY_ROLE_HEADER] = actorRole;
  // A socket carries no scoped evidence, so a caller's copy never crosses.
  delete req.headers[PROXY_SCOPED_NODE_ACTIONS_HEADER];
  delete req.headers[PROXY_SCOPED_STACK_NAME_HEADER];
  delete req.headers[PROXY_SCOPED_STACK_ACTIONS_HEADER];
  req.headers.connection = 'Upgrade';
  // Strip nodeId from the forwarded URL so the remote treats the request as
  // local. The remote has no record of the gateway's nodeId; leaving it would
  // trigger nodeContext's 404 branch.
  const fwdUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  fwdUrl.searchParams.delete('nodeId');
  req.url = fwdUrl.pathname + (fwdUrl.searchParams.toString() ? `?${fwdUrl.searchParams.toString()}` : '');
  const agent = target.apiUrl.startsWith('https:') ? safeHttpsAgent : safeHttpAgent;
  // The awaits above leave time for the client to go away (or for sign out to
  // close it). Do not open the remote leg for a socket that is already gone.
  if (socket.destroyed) return;
  wsProxyServer.ws(req, socket, head, isPilotLoopback ? { target: wsTarget } : { target: wsTarget, agent });
}
