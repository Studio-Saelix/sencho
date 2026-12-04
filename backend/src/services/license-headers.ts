/**
 * HTTP header names used for Distributed License Enforcement between
 * Sencho instances. A primary instance proxies tier-gated requests to
 * its remote fleet nodes and asserts the license state via these
 * headers; the remote node trusts the headers when the request is
 * authenticated as a node_proxy bearer.
 */
export const PROXY_TIER_HEADER = 'x-sencho-tier';

/**
 * Carries the signed-in user's role from the forwarding primary to the remote
 * node, so the remote enforces that user's RBAC instead of treating every
 * proxied request as admin. Trusted under the same rule as PROXY_TIER_HEADER:
 * only a request authenticated as a node_proxy/pilot_tunnel bearer may set it,
 * and the gateway overwrites it on every proxied request so a browser or API
 * client cannot smuggle a role through.
 */
export const PROXY_ROLE_HEADER = 'x-sencho-actor-role';

/**
 * Trusted deploy provenance for machine-to-machine / proxied deploys.
 * The gateway always strips client-supplied values and, for interactive
 * proxied requests, overwrites with source=manual and the signed-in username.
 * Background callers (scheduler, fleet, blueprint, mesh) set these only on
 * direct machine-originated HTTP after the strip boundary.
 */
export const PROXY_DEPLOY_SOURCE_HEADER = 'x-sencho-deploy-source';
export const PROXY_DEPLOY_ACTOR_HEADER = 'x-sencho-deploy-actor';

/**
 * The selected node's identity in the hub's numbering, for a response the
 * remote produces about itself. A remote numbers its own nodes from one, so
 * without this its node-scoped answers report the remote's local node. Set
 * only by the hub on a socket-inventory hop and trusted only under the same
 * machine auth as the headers below; the gateway strips client values.
 */
export const PROXY_NODE_IDENTITY_HEADER = 'x-sencho-node-identity';

/**
 * Bound stack-scoped RBAC evidence for Proxy/Pilot hops. The hub strips any
 * client-supplied values and, when scoped elevation is required, sets the
 * exact stack name plus a comma-separated PermissionAction set conferred by
 * that tuple's hub assignments. Remotes trust these only under node_proxy /
 * pilot_tunnel machine auth.
 */
export const PROXY_SCOPED_STACK_NAME_HEADER = 'x-sencho-scoped-stack-name';
export const PROXY_SCOPED_STACK_ACTIONS_HEADER = 'x-sencho-scoped-stack-actions';

/**
 * Node-scoped RBAC evidence for Proxy/Pilot hops: the comma-separated stack and
 * node actions that the caller's role assignments on the target node confer.
 * The hub strips any client value and sets its own. A node reads it only under
 * machine auth, and only when the role header of the same request carries
 * NODE_EVIDENCE_ROLE_MARKER.
 */
export const PROXY_SCOPED_NODE_ACTIONS_HEADER = 'x-sencho-scoped-node-actions';

/**
 * Appended to the role on PROXY_ROLE_HEADER when the sending instance set the
 * node actions header. The sender writes the role header itself on every hop, so
 * the marker ties the evidence to that sender. A node that does not know the
 * marker reads the value as an unrecognised role, which is read-only.
 */
export const NODE_EVIDENCE_ROLE_MARKER = ';node-evidence';

/** The role a forwarding instance named, and whether it marked node evidence. */
export function splitProxyRoleHeader(value: string | undefined): { role: string | undefined; carriesNodeEvidence: boolean } {
  if (!value?.endsWith(NODE_EVIDENCE_ROLE_MARKER)) return { role: value, carriesNodeEvidence: false };
  return { role: value.slice(0, -NODE_EVIDENCE_ROLE_MARKER.length), carriesNodeEvidence: true };
}

/**
 * The hub's own record of the node a proxied request is for. A remote instance
 * numbers its nodes from one and names itself `Local`, so a response that names
 * "this node" (the overwrite preview) would otherwise tell a hub operator that the
 * target is the control node. The hub strips any client value, sets the id and the
 * URL-encoded name from its registry, and the remote trusts them only under
 * node_proxy / pilot_tunnel machine auth.
 */
export const PROXY_HUB_NODE_ID_HEADER = 'x-sencho-hub-node-id';
export const PROXY_HUB_NODE_NAME_HEADER = 'x-sencho-hub-node-name';

/** Longest node name, in characters, a hub sends and a remote accepts. */
const HUB_NODE_NAME_MAX = 128;

/**
 * The pair of header values for one hub node record, or null when the name cannot
 * be sent (a lone surrogate, which no URL encoding represents). The name is cut by
 * character, not by UTF-16 unit, so an emoji at the boundary is kept whole or
 * dropped whole. Null means no header: the remote then names itself, and the
 * request itself is never refused for the name of its node.
 */
export function hubNodeHeaderValues(node: { id: number; name: string }): { id: string; name: string } | null {
  try {
    return { id: String(node.id), name: encodeURIComponent(Array.from(node.name).slice(0, HUB_NODE_NAME_MAX).join('')) };
  } catch {
    return null;
  }
}

/**
 * Read the pair back. A pair that is absent, malformed or not a positive integer
 * id is absent, never an error: the remote then names itself, which is what it
 * did before a hub sent the headers.
 */
export function parseHubNodeHeaders(idRaw: unknown, nameRaw: unknown): { id: number; name: string } | null {
  if (typeof idRaw !== 'string' || typeof nameRaw !== 'string') return null;
  if (!/^[1-9]\d{0,9}$/.test(idRaw)) return null;
  let name: string;
  try {
    name = decodeURIComponent(nameRaw);
  } catch {
    return null;
  }
  if (name.length === 0 || Array.from(name).length > HUB_NODE_NAME_MAX) return null;
  return { id: Number(idRaw), name };
}

/**
 * The headers that carry a user's authority through a relayed hop: the actor
 * role the hub resolved, and the scoped permission evidence it built for that
 * role. Machine calls from the hub's own background work send the tier and
 * deploy-provenance headers without either of these, and carry no user action.
 * A user session that sees one of these headers is being used as a node
 * credential, which is refused rather than resolved as the user the session
 * belongs to.
 */
const RELAYED_ACTOR_HEADERS = [
  PROXY_ROLE_HEADER,
  PROXY_SCOPED_STACK_NAME_HEADER,
  PROXY_SCOPED_STACK_ACTIONS_HEADER,
  PROXY_SCOPED_NODE_ACTIONS_HEADER,
] as const;

/** Whether a request carries authority the hub relayed for a user. */
export function hasRelayedCallMarker(headers: Record<string, unknown>): boolean {
  return RELAYED_ACTOR_HEADERS.some((name) => headers[name] !== undefined);
}

export const DEPLOY_SOURCES = [
  'manual',
  'rollback',
  'template',
  'from_git',
  'git_apply',
  'fleet_snapshot',
  'labels',
  'scheduler',
  'webhook',
  'blueprint',
  'mesh_redeploy',
] as const;

export type DeploySourceHeader = (typeof DEPLOY_SOURCES)[number];

export function isDeploySourceHeader(value: unknown): value is DeploySourceHeader {
  return typeof value === 'string' && (DEPLOY_SOURCES as readonly string[]).includes(value);
}

/** Headers for direct machine-originated deploy HTTP (never for browser clients). */
export function deployProvenanceHeaders(
  source: DeploySourceHeader,
  actor: string,
): Record<string, string> {
  return {
    [PROXY_DEPLOY_SOURCE_HEADER]: source,
    [PROXY_DEPLOY_ACTOR_HEADER]: actor,
  };
}
