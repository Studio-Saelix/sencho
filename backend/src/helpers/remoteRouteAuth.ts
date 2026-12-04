/**
 * Resource identity of forwarded routes that `classifyStackApiPath` does not
 * cover. The node sees a forwarded user as its machine user, so the gateway has
 * to know what each of these routes checks when only a role assigned on the hub
 * grants it. A route that names a node or a stack in its permission check and is
 * reachable through such a role belongs in this table.
 */
import { isNodeEvidenceAction, type PermissionAction } from '../middleware/permissions';
import { isValidStackName } from '../utils/validation';
import { parseScopedStackActionsHeader } from './stackRouteAuth';

type ResourceRule =
  /** The route checks the node the request is for. */
  | { resource: 'node' }
  /** The stack is the first path capture. */
  | { resource: 'path-stack' }
  /** The stack is a field of the JSON body. */
  | { resource: 'body-stack'; field: string }
  /** The node reads the stack from its own records; the gateway cannot name it. */
  | { resource: 'stored-stack' };

type Rule = ResourceRule & { method: string; pattern: RegExp; action: PermissionAction };

// Paths are post-/api strip. Case and a trailing slash are ignored, as Express
// routing ignores them.
const RULES: readonly Rule[] = [
  { method: 'POST', pattern: /^\/security\/scan-node\/?$/i, resource: 'node', action: 'node:manage' },
  { method: 'POST', pattern: /^\/agents\/?$/i, resource: 'node', action: 'node:manage' },
  { method: 'GET', pattern: /^\/git-sources\/polling\/?$/i, resource: 'node', action: 'node:manage' },
  { method: 'POST', pattern: /^\/mesh\/nodes\/[^/]+\/(?:enable|disable)\/?$/i, resource: 'node', action: 'node:manage' },
  { method: 'GET', pattern: /^\/mesh\/nodes\/[^/]+\/(?:stacks|diagnostic)\/?$/i, resource: 'node', action: 'node:read' },
  { method: 'PUT', pattern: /^\/mesh\/local-override\/([^/]+)\/?$/i, resource: 'path-stack', action: 'stack:edit' },
  { method: 'DELETE', pattern: /^\/mesh\/local-override\/([^/]+)\/?$/i, resource: 'path-stack', action: 'stack:edit' },
  { method: 'POST', pattern: /^\/security\/scan\/stack\/?$/i, resource: 'body-stack', field: 'stackName', action: 'stack:deploy' },
  { method: 'DELETE', pattern: /^\/alerts\/[^/]+\/?$/i, resource: 'stored-stack', action: 'stack:edit' },
  { method: 'PATCH', pattern: /^\/auto-heal\/policies\/[^/]+\/?$/i, resource: 'stored-stack', action: 'stack:edit' },
  { method: 'DELETE', pattern: /^\/auto-heal\/policies\/[^/]+\/?$/i, resource: 'stored-stack', action: 'stack:edit' },
  { method: 'POST', pattern: /^\/labels\/[^/]+\/action\/?$/i, resource: 'stored-stack', action: 'stack:deploy' },
];

export type RemoteResourceRoute =
  | { resource: 'node' | 'stored-stack'; action: PermissionAction }
  | { resource: 'path-stack'; action: PermissionAction; stackName: string }
  | { resource: 'body-stack'; action: PermissionAction; field: string };

function decodeStackName(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return isValidStackName(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * The resource a forwarded route checks, or null for a route outside the table.
 * A path naming something that is not a stack is also null: the node rejects it
 * before any permission check.
 */
export function matchRemoteResourceRoute(method: string, path: string): RemoteResourceRoute | null {
  const upper = method.toUpperCase();
  const verb = upper === 'HEAD' ? 'GET' : upper;
  for (const rule of RULES) {
    if (rule.method !== verb) continue;
    const match = rule.pattern.exec(path);
    if (!match) continue;
    if (rule.resource === 'path-stack') {
      const stackName = decodeStackName(match[1]);
      return stackName ? { resource: rule.resource, action: rule.action, stackName } : null;
    }
    if (rule.resource === 'body-stack') return { resource: rule.resource, action: rule.action, field: rule.field };
    return { resource: rule.resource, action: rule.action };
  }
  return null;
}

/**
 * Parse the node actions header. Null, so the whole header is ignored, when it
 * is empty or holds anything other than known stack and node actions.
 */
export function parseScopedNodeActionsHeader(value: string): PermissionAction[] | null {
  const actions = parseScopedStackActionsHeader(value);
  return actions?.every(isNodeEvidenceAction) ? actions : null;
}
