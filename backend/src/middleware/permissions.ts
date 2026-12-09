import type { Request, Response } from 'express';
import { DatabaseService, isUserRole, type UserRole, type ResourceType } from '../services/DatabaseService';
import { isDebugEnabled } from '../utils/debug';
import { sanitizeForLog } from '../utils/safeLog';

// --- Scoped RBAC Permission Engine ---

/** Permission subject decoupled from Express Request; used by in-process callers like the scheduler. */
export interface PermissionSubject {
  username: string;
  role: UserRole;
  userId: number;
  /**
   * Set when an API token authenticated the subject. `userId` is then the token
   * owner, whose resource grants never extend the token.
   */
  apiToken?: boolean;
  /**
   * Set for a hub operator admitted by a verified assertion. Guards match this
   * type rather than a numeric id, because hub and node user ids are different
   * namespaces.
   */
  principalType?: 'hub_operator';
}

export type PermissionAction =
  | 'stack:read' | 'stack:edit' | 'stack:deploy' | 'stack:create' | 'stack:delete'
  | 'node:read' | 'node:manage'
  | 'system:settings' | 'system:users' | 'system:license' | 'system:webhooks'
  | 'system:tokens' | 'system:console' | 'system:audit' | 'system:registries';

export const ROLE_PERMISSIONS: Record<UserRole, PermissionAction[]> = {
  admin: [
    'stack:read', 'stack:edit', 'stack:deploy', 'stack:create', 'stack:delete',
    'node:read', 'node:manage',
    'system:settings', 'system:users', 'system:license', 'system:webhooks',
    'system:tokens', 'system:console', 'system:audit', 'system:registries',
  ],
  'node-admin': [
    'stack:read', 'stack:edit', 'stack:deploy', 'stack:create', 'stack:delete',
    'node:read', 'node:manage',
  ],
  deployer: [
    'stack:read', 'stack:deploy',
  ],
  viewer: [
    'stack:read', 'node:read',
  ],
  auditor: [
    'stack:read', 'node:read', 'system:audit',
  ],
};

/** Canonical PermissionAction set (admin matrix covers every action). */
export const ALL_PERMISSION_ACTIONS: readonly PermissionAction[] = ROLE_PERMISSIONS.admin;

export function isPermissionAction(value: string): value is PermissionAction {
  return (ALL_PERMISSION_ACTIONS as readonly string[]).includes(value);
}

/**
 * The narrower of two roles: the one whose every permission the other also
 * holds. Null when neither contains the other, or either role is unknown, so a
 * caller that must stay within both has nothing it can safely grant.
 */
export function narrowerRole(first: UserRole, second: UserRole): UserRole | null {
  if (!isUserRole(first) || !isUserRole(second)) return null;
  const isWithin = (inner: UserRole, outer: UserRole): boolean =>
    ROLE_PERMISSIONS[inner].every((action) => ROLE_PERMISSIONS[outer].includes(action));
  if (isWithin(first, second)) return first;
  if (isWithin(second, first)) return second;
  return null;
}

/**
 * Collect stack:* actions from role matrices. Used for remote evidence so
 * node:/system: never leave the hub on a machine-auth hop.
 */
function addStackActionsFromRole(
  actions: Set<PermissionAction>,
  role: UserRole,
): void {
  for (const action of ROLE_PERMISSIONS[role] ?? []) {
    if (action.startsWith('stack:')) {
      actions.add(action);
    }
  }
}

/**
 * Union of PermissionAction values conferred by the user's exact stack
 * grant for (nodeId, stackName), plus any node-scoped grant on that node
 * (node-wide roles cover every stack on the node). Used when the hub
 * builds bound evidence for a remote hop.
 */
export function scopedActionsForStack(
  subject: PermissionSubject,
  nodeId: number,
  stackName: string,
): PermissionAction[] {
  if (subject.apiToken) return [];
  const { userId } = subject;
  const db = DatabaseService.getInstance();
  const actions = new Set<PermissionAction>();
  for (const assignment of db.getRoleAssignments(userId, 'stack', stackName, nodeId)) {
    addStackActionsFromRole(actions, assignment.role);
  }
  for (const assignment of db.getRoleAssignments(userId, 'node', String(nodeId))) {
    addStackActionsFromRole(actions, assignment.role);
  }
  return [...actions];
}

/** Node-scoped evidence carries stack and node actions only, never system ones. */
export function isNodeEvidenceAction(action: PermissionAction): boolean {
  return action.startsWith('stack:') || action.startsWith('node:');
}

/**
 * The evidence a hop to `nodeId` carries for this subject: every stack and node
 * action its node assignments there confer. Empty when they add nothing to the
 * global role, and always for an API token.
 */
export function nodeEvidenceForSubject(subject: PermissionSubject, nodeId: number): PermissionAction[] {
  if (subject.apiToken) return [];
  const actions = new Set<PermissionAction>();
  for (const assignment of DatabaseService.getInstance().getRoleAssignments(subject.userId, 'node', String(nodeId))) {
    for (const action of ROLE_PERMISSIONS[assignment.role] ?? []) {
      if (isNodeEvidenceAction(action)) actions.add(action);
    }
  }
  const held = ROLE_PERMISSIONS[subject.role] ?? [];
  return [...actions].some((action) => !held.includes(action)) ? [...actions] : [];
}

/**
 * Whether the hub's node evidence answers this check. It speaks only for the
 * node the request is for: that node itself, and the stacks on it.
 */
function nodeEvidenceAllows(
  req: Request,
  action: PermissionAction,
  resourceType: ResourceType,
  resourceId: string,
  resourceNodeId: number | null | undefined,
): boolean {
  if (!req.scopedNodeEvidence?.has(action)) return false;
  if (resourceType === 'node') return resourceId === String(req.nodeId);
  return action.startsWith('stack:') && (resourceNodeId === undefined || resourceNodeId === req.nodeId);
}

/**
 * Core permission resolver without a Request dependency. Admin bypasses
 * all checks; scoped assignments are evaluated on every tier. Used by
 * in-process callers (e.g. the scheduler) that have a subject but no HTTP
 * context. Does NOT handle scopedStackEvidence or scopedNodeEvidence
 * (machine-auth hop elevation); those paths require a Request.
 */
export function checkPermissionForSubject(
  subject: PermissionSubject,
  action: PermissionAction,
  resourceType?: ResourceType,
  resourceId?: string,
  resourceNodeId?: number | null,
): boolean {
  if (isDebugEnabled()) console.log('[RBAC:diag] checkPermissionForSubject:', sanitizeForLog(action), 'user:', sanitizeForLog(subject.username), 'globalRole:', sanitizeForLog(subject.role), 'resource:', sanitizeForLog(resourceType), sanitizeForLog(resourceId));

  if (subject.role === 'admin') return true;
  if (ROLE_PERMISSIONS[subject.role]?.includes(action)) return true;

  if (subject.apiToken || !resourceType || !resourceId) return false;

  const db = DatabaseService.getInstance();
  const nodeId = resourceType === 'stack' ? (resourceNodeId ?? undefined) : null;
  const assignments = db.getRoleAssignments(
    subject.userId,
    resourceType,
    resourceId,
    nodeId as number | undefined,
  );
  if (isDebugEnabled()) console.log('[RBAC:diag] Scoped assignments found:', assignments.length, 'for user:', subject.userId);
  for (const assignment of assignments) {
    if (ROLE_PERMISSIONS[assignment.role]?.includes(action)) return true;
  }

  // Node-scoped grants are node-wide: a Node Admin / Deployer / Admin on
  // node N authorizes that role's stack actions for every stack on N.
  if (resourceType === 'stack' && nodeId != null) {
    const nodeAssignments = db.getRoleAssignments(
      subject.userId,
      'node',
      String(nodeId),
    );
    for (const assignment of nodeAssignments) {
      if (ROLE_PERMISSIONS[assignment.role]?.includes(action)) return true;
    }
  }

  return false;
}

/** Core permission resolver. Admin bypasses all checks; scoped assignments apply on every tier. */
export function checkPermission(
  req: Request,
  action: PermissionAction,
  resourceType?: ResourceType,
  resourceId?: string,
  resourceNodeId?: number | null,
): boolean {
  if (!req.user) return false;

  const globalRole = req.user.role;

  if (isDebugEnabled()) console.log('[RBAC:diag] checkPermission:', sanitizeForLog(action), 'user:', sanitizeForLog(req.user.username), 'globalRole:', globalRole, 'resource:', sanitizeForLog(resourceType), sanitizeForLog(resourceId));

  if (globalRole === 'admin') return true;
  if (ROLE_PERMISSIONS[globalRole]?.includes(action)) return true;

  if (!resourceType || !resourceId) return false;

  // Bound machine evidence from the hub (node_proxy / pilot_tunnel only).
  // Authorizes exact stack + action members of the evidenced set without a
  // local role_assignments row (remote userId is 0).
  const evidence = req.scopedStackEvidence;
  if (
    evidence
    && resourceType === 'stack'
    && resourceId === evidence.stackName
    && action.startsWith('stack:')
    && evidence.actions.has(action)
  ) {
    return true;
  }
  if (nodeEvidenceAllows(req, action, resourceType, resourceId, resourceNodeId)) return true;

  if (req.user.apiToken) return false;

  const db = DatabaseService.getInstance();
  const nodeId = resourceType === 'stack'
    ? (resourceNodeId === undefined ? req.nodeId : resourceNodeId)
    : null;
  const assignments = db.getRoleAssignments(
    req.user.userId,
    resourceType,
    resourceId,
    nodeId,
  );
  for (const assignment of assignments) {
    if (ROLE_PERMISSIONS[assignment.role]?.includes(action)) return true;
  }

  // Node-scoped grants are node-wide: a Node Admin / Deployer / Admin on
  // node N authorizes that role's stack actions for every stack on N.
  if (resourceType === 'stack' && nodeId != null) {
    const nodeAssignments = db.getRoleAssignments(
      req.user.userId,
      'node',
      String(nodeId),
    );
    for (const assignment of nodeAssignments) {
      if (ROLE_PERMISSIONS[assignment.role]?.includes(action)) return true;
    }
  }

  return false;
}

/** Generic permission guard: sends 403 if denied. */
export function requirePermission(
  req: Request,
  res: Response,
  action: PermissionAction,
  resourceType?: ResourceType,
  resourceId?: string,
  resourceNodeId?: number | null,
): boolean {
  if (checkPermission(req, action, resourceType, resourceId, resourceNodeId)) return true;
  res.status(403).json({ error: 'Permission denied.', code: 'PERMISSION_DENIED' });
  return false;
}
