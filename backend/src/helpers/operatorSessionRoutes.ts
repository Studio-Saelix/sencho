/**
 * Routes a node gates with `requireUserSession`. The remote proxy forwards a
 * machine credential, not the signed-in user's session, so a node that does not
 * enforce the session boundary accepts the relayed admin role on these routes.
 * The gateway refuses them before the hop when the target lacks
 * `operator-sessions-v1`.
 *
 * Paths are post-/`api` strip, as the remote proxy sees them. Case, repeated
 * slashes, dot segments and a trailing slash are normalized, as an upstream
 * proxy or a browser may resolve them before the request reaches this instance.
 *
 * The set itself lives in
 * `services/operatorAssertion/sessionGatedAdminRoutes.ts`, and the node guards
 * are checked against that table in
 * `__tests__/operator-session-route-coverage.test.ts`.
 *
 * Reads of stacks, containers, fleet, volumes, settings and the maintenance
 * listing routes are deliberately absent: they keep working on older nodes.
 */
import { createHash } from 'crypto';
import { isSessionGatedAdminRoute } from '../services/operatorAssertion/sessionGatedAdminRoutes';

/** The stable refusal code for a non-person credential on a session-gated route. */
export const OPERATOR_SESSION_REQUIRED_CODE = 'SESSION_REQUIRED';

/** The plain message an operator sees when a token hits the session boundary. */
export const OPERATOR_SESSION_REQUIRED_MESSAGE =
  'This administrative action requires a signed-in person session, or an API token an administrator has explicitly enabled for node administration. This credential is not authorized; sign in on the hub and retry.';

/** Cache namespace for the per-target operator-sessions capability answer. */
export const OPERATOR_SESSIONS_CACHE_NAMESPACE = 'operator-sessions';

/** The non-secret target identity a capability answer is cached against. */
export interface OperatorSessionsCacheTarget {
  apiUrl: string;
  trustedLoopback: boolean;
}

/**
 * The cache key for one hop target. Only the address and connection kind are
 * part of it: the node credential is deliberately excluded, because /api/meta
 * is public and a changed credential does not change what the node enforces.
 * The address is hashed so a Pilot loopback URL's bridge secret is not stored
 * as a cache key. A changed address is a different target and misses.
 */
export function operatorSessionsCacheKey(
  nodeId: number,
  target: OperatorSessionsCacheTarget,
): string {
  const fingerprint = createHash('sha256')
    .update(`${target.apiUrl}|${target.trustedLoopback ? 'loopback' : 'network'}`)
    .digest('hex');
  return `${OPERATOR_SESSIONS_CACHE_NAMESPACE}:${nodeId}:${fingerprint}`;
}

/**
 * Whether this request is one of the session-gated node administration routes.
 * The literal table is the only definition of the set; this function is the
 * hub-side name for the same decision.
 */
export function isOperatorSessionAdminRoute(method: string, requestPath: string): boolean {
  return isSessionGatedAdminRoute(method, requestPath);
}

/**
 * The refusal text for a node that answered without the capability. A Pilot
 * node has no UI of its own, so only a proxy-mode target is offered that path.
 */
export function operatorSessionsRefusalMessage(
  nodeName: string,
  mode: 'proxy' | 'pilot_agent',
): string {
  const alternative = mode === 'pilot_agent' ? '' : ", or use the node's own UI";
  return `Remote node "${nodeName}" does not enforce signed-in operator sessions, so changing its settings, users, diagnostics, maintenance, recovery data or security policy is refused. Upgrade the node to a release that enforces operator sessions${alternative}.`;
}
