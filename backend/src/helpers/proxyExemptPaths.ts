/**
 * Paths that always act on the instance that received the request, whatever
 * node the client names or has selected as its default. The signing secret is
 * instance-local state, so its rotation must never be forwarded or silently
 * resolved to the default node.
 */
export const LOCAL_INSTANCE_PREFIXES: readonly string[] = [
  '/api/system/rotate-signing-secret',
];

// Path prefixes whose /api/* requests are handled locally even when an
// x-node-id header targets a remote node. These endpoints are gateway-level
// concerns (auth, node registry, licensing, fleet aggregation, webhooks,
// meta) that must never be proxied to a remote Sencho instance.
//
// Consumed by:
//   - middleware/jsonParser.ts  → skip JSON parsing only for non-exempt remote proxy requests
//   - middleware/nodeContext.ts → skip node resolution for exempt paths
export const PROXY_EXEMPT_PREFIXES: readonly string[] = [
  '/api/auth/',
  '/api/nodes',
  '/api/license',
  '/api/fleet/',
  '/api/webhooks',
  '/api/gitops/hooks',
  '/api/meta',
  '/api/build-info',
  // Sealed secrets are served by whichever instance receives the request, and
  // only to the hub's own background call (the route refuses a signed-in
  // session, an API token and any request with a forwarded role). Exempt, not
  // hub-only: the hub never forwards a request here, and a receiving node whose
  // operator made a remote node its default still serves the call itself
  // instead of resolving it to that remote node.
  '/api/sealed-secrets',
  ...LOCAL_INSTANCE_PREFIXES,
  // Hub operator trust pins are installed on the node by its local administrator.
  // Never forwarded, never accepted from a remote node id.
  '/api/operator-trust',
];

/**
 * Returns true when the path should bypass the remote proxy (handled locally).
 * Case-insensitive, as Express routing is: `/api/Sealed-Secrets` reaches the
 * same local router, so it must not be forwarded either.
 */
export function isProxyExemptPath(path: string): boolean {
  const normalized = path.toLowerCase();
  for (const prefix of PROXY_EXEMPT_PREFIXES) {
    if (normalized.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * True for the sealed secret routes, which act on this instance's own Docker
 * daemon whatever node the request names, so the request belongs to the local
 * node (for its audit row too), never to the default node.
 */
export function isSealedSecretPath(path: string): boolean {
  return path.toLowerCase().startsWith('/api/sealed-secrets');
}

/**
 * True for a route that always acts on this instance, even when the request
 * names a node or the client's default node is a remote. Matches the exact
 * path (with or without a trailing slash), not an arbitrary suffix.
 */
export function isLocalInstancePath(path: string): boolean {
  const normalized = path.toLowerCase().replace(/\/+$/, '');
  return LOCAL_INSTANCE_PREFIXES.some((prefix) => normalized === prefix.toLowerCase());
}

// Path prefixes that are hub-only: they must be served on the instance you are
// signed into and never proxied to a remote node. This covers state owned by
// the local hub (centralized audit, fleet schedules, notification routing
// rules, the admin-only aggregated logs feed and its stream counters), SSO
// configuration and authentication mode (control-plane identity state), and
// private registry credentials, which are stored and managed per instance.
// Blueprints and node labels are hub-owned too: the hub is the only instance
// that holds the desired-state definitions and the label set its placement
// selectors resolve against, so a proxied request would read or write a remote
// node's unrelated copy instead of the fleet's actual intent.
// The GitOps portfolio read surface (`/api/gitops/applications`) is hub-owned
// for the same reason: it aggregates Direct applications across every node
// with the hub's blueprint application roster, so asking a remote node for it
// would answer with that node's partial view of the control plane.
// Per-user interface preferences follow the same rule: they live in the hub's
// SQLite database keyed by the hub's user ids, so a proxied request would read
// or write a remote instance's unrelated per-user rows.
// Routed to the local hub when nodeId resolves to local, but rejected when
// nodeId resolves to a remote node so a script/curl call cannot trick the proxy
// into forwarding the request across a node boundary. This matters for the logs
// feed (its admin gate lives in the local route handler, which the proxy would
// skip when forwarding a remote nodeId) and for registries and Fleet Secrets (a
// proxied request would otherwise carry a plaintext secret to, or read stored
// secret values from, the remote; the secrets routes' admin gate also lives in
// the local route handler, which the proxy would skip).
// The public exposure account follows the same rule: only the hub holds the
// Cloudflare token, and every Cloudflare call starts on the hub.
//
// Entries are stored with a trailing slash; the matcher accepts the exact
// collection path (without the trailing slash) AND any sub-path under it,
// so e.g. `/api/scheduled-tasks` and `/api/scheduled-tasks/42` both match.
// A bare startsWith() would let the collection path silently fall through
// and be forwarded by the remote proxy.
//
// Frontend nav surfaces are gated separately via `HUB_ONLY_VIEWS` in
// useViewNavigationState.ts; this list is the backend defense-in-depth.
//
// Consumed by:
//   - middleware/hubOnlyGuard.ts → 403 when nodeId is remote
export const HUB_ONLY_PREFIXES: readonly string[] = [
  '/api/scheduled-tasks/',
  '/api/audit-log/',
  '/api/notification-routes/',
  '/api/notification-suppression-rules/',
  '/api/logs/global/',
  '/api/system/log-stream-metrics/',
  '/api/registries/',
  '/api/secrets/',
  '/api/blueprints/',
  '/api/gitops/applications/',
  '/api/node-labels/',
  '/api/registry-delivery/',
  '/api/image-updates/inspect-facts/',
  '/api/image-updates/overlay-status/',
  '/api/image-updates/fleet/detail/',
  '/api/auto-update/execute-checked/',
  '/api/sso/',
  '/api/api-tokens/',
  '/api/user-preferences/',
  '/api/community-support/',
  '/api/cloud-backup/',
  '/api/nodes/bootstrap/',
  '/api/public-exposure/',
  '/api/operator-trust/',
];

/** Returns true when the path is hub-only and must not be proxied to a remote node. */
export function isHubOnlyPath(path: string): boolean {
  const normalized = path.toLowerCase();
  for (const prefix of HUB_ONLY_PREFIXES) {
    const normalizedPrefix = prefix.toLowerCase();
    if (normalized.startsWith(normalizedPrefix)) return true;
    if (normalized === normalizedPrefix.slice(0, -1)) return true;
  }
  return false;
}
