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
 * Keep this in step with the node's guards:
 *   - routes/settings.ts: POST and PATCH `/settings`
 *   - routes/users.ts: every `/users` route, including the reads
 *   - routes/systemMaintenance.ts: mutating routes only; prune plan/estimate
 *     and the `/internal/*` background aliases are not session-gated
 *   - routes/diagnostics.ts: `/diagnostics` and `/diagnostics/environment`
 *
 * Reads of stacks, containers, fleet, volumes, settings and the maintenance
 * listing routes are deliberately absent: they keep working on older nodes.
 */
import path from 'path';
import { createHash } from 'crypto';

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

/** Maintenance mutations that the node gates with `requireUserSession`. */
const MAINTENANCE_MUTATION_PATTERNS: readonly RegExp[] = [
  /^\/system\/prune\/orphans\/?$/i,
  /^\/system\/prune\/system\/?$/i,
  /^\/system\/images\/delete\/?$/i,
  /^\/system\/rollback\/generations\/[^/]+\/release\/?$/i,
  /^\/system\/volumes\/delete\/?$/i,
  /^\/system\/networks\/delete\/?$/i,
  /^\/system\/networks\/?$/i,
];

/** Resolve repeated slashes and dot segments the way a proxy in front would. */
function normalizeRequestPath(requestPath: string): string {
  const normalized = path.posix.normalize(requestPath.replace(/\/{2,}/g, '/'));
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

/**
 * Whether this request is one of the session-gated node administration routes.
 * Only those routes may be refused to a node that does not enforce operator
 * sessions; everything else is left to the node.
 */
export function isOperatorSessionAdminRoute(method: string, requestPath: string): boolean {
  if (typeof method !== 'string' || typeof requestPath !== 'string') return false;
  const upper = method.toUpperCase();
  const verb = upper === 'HEAD' ? 'GET' : upper;
  // Express strips the query before req.path. Normalize so a dot-segment or
  // doubled-slash form cannot resolve onto a gated route after this check.
  const normalized = normalizeRequestPath(requestPath);

  // A settings write. The read stays available: settings reads still answer a
  // machine credential on this fleet.
  if ((verb === 'POST' || verb === 'PATCH') && /^\/settings$/i.test(normalized)) return true;

  // Every users route requires a session, including the list and role reads.
  if (/^\/users(?:\/|$)/i.test(normalized)) return true;

  // Maintenance mutations. HEAD maps to GET above, so only real writes reach
  // here; plan and estimate are the two POSTs the node leaves open.
  if (verb !== 'GET' && MAINTENANCE_MUTATION_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return true;
  }

  // Diagnostics and the environment report.
  if (verb === 'GET' && /^\/diagnostics(?:\/environment)?$/i.test(normalized)) return true;

  return false;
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
  return `Remote node "${nodeName}" does not enforce signed-in operator sessions, so changing its settings, users, diagnostics or maintenance is refused. Upgrade the node to a release that enforces operator sessions${alternative}.`;
}
