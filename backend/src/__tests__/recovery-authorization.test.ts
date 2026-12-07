/**
 * Recovery authorization on the canonical RBAC engine: every stack that uses a
 * storage must allow the action, the dependents recorded earlier and those
 * found now are both checked, repository and key settings stay on
 * system:settings, and a request relayed by the hub is held to the same rule.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Request, Response } from 'express';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import type { PermissionAction } from '../middleware/permissions';
import type { UserRole } from '../services/DatabaseService';
import type { RecoveryAccess } from '../services/recovery/authorization';

let tmpDir: string;
let auth: typeof import('../services/recovery/authorization');
let identities: typeof import('../services/recovery/storageIdentity');
let nodeId: number;
let otherNodeId: number;
let scopedUserId: number;
let nodeOperatorId: number;
let nodeDeployerId: number;
let nodeAdminId: number;
let sharedKey: string;
let soloKey: string;
let orphanKey: string;

const ENGINE = 'docker-engine:authz-test';

function req(partial: {
  role: UserRole;
  userId?: number;
  nodeId?: number;
  evidence?: { stackName: string; actions: ReadonlySet<PermissionAction> };
  machine?: 'node_proxy' | 'pilot_tunnel';
}): Request {
  return {
    user: { username: 'u', role: partial.role, userId: partial.userId ?? 0 },
    nodeId: partial.nodeId ?? nodeId,
    proxyTier: 'community',
    scopedStackEvidence: partial.evidence,
    machineAuthScope: partial.machine,
  } as unknown as Request;
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const { DatabaseService } = await import('../services/DatabaseService');
  auth = await import('../services/recovery/authorization');
  identities = await import('../services/recovery/storageIdentity');
  const db = DatabaseService.getInstance();
  nodeId = db.getDefaultNode()!.id!;
  otherNodeId = db.addNode({ name: 'authz-other', type: 'remote', api_url: 'http://192.168.1.60:1852', api_token: '', compose_dir: '/tmp', is_default: false });
  scopedUserId = db.addUser({ username: 'scoped-operator', password_hash: 'x', role: 'viewer' });
  // Node Admin on `photos` only, on this node; and on `tools` only on another node.
  db.addRoleAssignment({ user_id: scopedUserId, role: 'node-admin', resource_type: 'stack', resource_id: 'photos', node_id: nodeId });
  db.addRoleAssignment({ user_id: scopedUserId, role: 'node-admin', resource_type: 'stack', resource_id: 'tools', node_id: otherNodeId });

  // A viewer with Node Admin on this node, and one with only Deployer on it.
  nodeOperatorId = db.addUser({ username: 'node-operator', password_hash: 'x', role: 'viewer' });
  db.addRoleAssignment({ user_id: nodeOperatorId, role: 'node-admin', resource_type: 'node', resource_id: String(nodeId) });
  nodeDeployerId = db.addUser({ username: 'node-deployer', password_hash: 'x', role: 'viewer' });
  db.addRoleAssignment({ user_id: nodeDeployerId, role: 'deployer', resource_type: 'node', resource_id: String(nodeId) });

  nodeAdminId = db.addUser({ username: 'node-scoped-admin', password_hash: 'x', role: 'viewer' });
  db.addRoleAssignment({ user_id: nodeAdminId, role: 'admin', resource_type: 'node', resource_id: String(nodeId) });

  const store = identities.StorageIdentityStore.getInstance();
  sharedKey = store.observe({
    ownerNodeKey: ENGINE, kind: 'named_volume', locator: 'shared_media', generationToken: 't',
    dependents: [{ stackName: 'photos', serviceName: 'app' }, { stackName: 'tools', serviceName: null }],
  }).storageKey;
  soloKey = store.observe({
    ownerNodeKey: ENGINE, kind: 'named_volume', locator: 'photos_only', generationToken: 't',
    dependents: [{ stackName: 'photos', serviceName: 'app' }],
  }).storageKey;
  orphanKey = store.observe({
    ownerNodeKey: ENGINE, kind: 'named_volume', locator: 'orphan_data', generationToken: 't', dependents: [],
  }).storageKey;
});

afterAll(() => cleanupTestDb(tmpDir));

const target = (storageKey: string, live: Array<{ stackName: string; serviceName: string | null }> = []) =>
  ({ storageKey, liveDependents: live });

describe('authorizeStorageAccess', () => {
  it('maps each access to the canonical action', () => {
    expect(auth.RECOVERY_ACCESS_ACTION).toEqual({
      read: 'stack:read', protect: 'stack:edit', restore: 'stack:edit', configure: 'system:settings',
    });
  });

  it('lets an Admin do everything', () => {
    for (const access of ['read', 'protect', 'restore'] as const) {
      expect(auth.authorizeStorageAccess(req({ role: 'admin' }), access, target(sharedKey)).allowed).toBe(true);
    }
    expect(auth.authorizeStorageAccess(req({ role: 'admin' }), 'configure', null).allowed).toBe(true);
  });

  it('lets a global Viewer read but not protect, restore or configure', () => {
    const viewer = req({ role: 'viewer', userId: 999 });
    expect(auth.authorizeStorageAccess(viewer, 'read', target(sharedKey)).allowed).toBe(true);
    expect(auth.authorizeStorageAccess(viewer, 'protect', target(sharedKey)).allowed).toBe(false);
    expect(auth.authorizeStorageAccess(viewer, 'restore', target(sharedKey)).allowed).toBe(false);
    expect(auth.authorizeStorageAccess(viewer, 'configure', null).allowed).toBe(false);
  });

  it('keeps a global Deployer, who cannot edit stacks, from protecting or restoring', () => {
    expect(auth.authorizeStorageAccess(req({ role: 'deployer', userId: 998 }), 'protect', target(soloKey)).allowed).toBe(false);
  });

  it('keeps repository and key settings on system:settings, even for a global Node Admin', () => {
    expect(auth.authorizeStorageAccess(req({ role: 'node-admin', userId: 997 }), 'configure', null).allowed).toBe(false);
    expect(auth.authorizeStorageAccess(req({ role: 'node-admin', userId: 997 }), 'protect', target(sharedKey)).allowed).toBe(true);
  });

  it('allows a stack-scoped operator on storage only their stack uses', () => {
    const verdict = auth.authorizeStorageAccess(req({ role: 'viewer', userId: scopedUserId }), 'restore', target(soloKey));
    expect(verdict).toMatchObject({ allowed: true, checkedStacks: ['photos'], deniedStacks: [] });
  });

  it('refuses shared storage unless the operator may act on every stack that uses it', () => {
    const verdict = auth.authorizeStorageAccess(req({ role: 'viewer', userId: scopedUserId }), 'protect', target(sharedKey));
    expect(verdict).toMatchObject({ allowed: false, action: 'stack:edit', checkedStacks: ['photos', 'tools'], deniedStacks: ['tools'] });
  });

  it('checks a stack that started using the storage since it was last observed', () => {
    const verdict = auth.authorizeStorageAccess(
      req({ role: 'viewer', userId: scopedUserId }), 'restore',
      target(soloKey, [{ stackName: 'photos', serviceName: 'app' }, { stackName: 'newcomer', serviceName: 'db' }]),
    );
    expect(verdict).toMatchObject({ allowed: false, checkedStacks: ['newcomer', 'photos'], deniedStacks: ['newcomer'] });
  });

  it('still checks a recorded dependent the caller left out of the live set', () => {
    const verdict = auth.authorizeStorageAccess(
      req({ role: 'viewer', userId: scopedUserId }), 'protect',
      target(sharedKey, [{ stackName: 'photos', serviceName: 'app' }]),
    );
    expect(verdict.allowed).toBe(false);
    expect(verdict.deniedStacks).toEqual(['tools']);
  });

  it('honors a grant only on the node it was given for', () => {
    // `tools` is granted on another node, so it does not count here.
    expect(auth.authorizeStorageAccess(req({ role: 'viewer', userId: scopedUserId }), 'protect', target(sharedKey)).allowed).toBe(false);
  });

  it('needs the action globally, or a role on this node, for storage no stack uses', () => {
    // A grant on one stack names no volume that stack does not use.
    expect(auth.authorizeStorageAccess(req({ role: 'viewer', userId: scopedUserId }), 'protect', target(orphanKey)).allowed).toBe(false);
    expect(auth.authorizeStorageAccess(req({ role: 'node-admin', userId: 997 }), 'protect', target(orphanKey)).allowed).toBe(true);
  });

  describe('a role assigned on the node itself', () => {
    const asNodeOperator = (access: RecoveryAccess, storage: ReturnType<typeof target> | null, node = nodeId, userId = nodeOperatorId) =>
      auth.authorizeStorageAccess(req({ role: 'viewer', userId, nodeId: node }), access, storage);

    it('covers storage no stack uses, for read, protect and restore', () => {
      expect(asNodeOperator('protect', target(orphanKey)).allowed).toBe(true);
      expect(asNodeOperator('restore', target(orphanKey)).allowed).toBe(true);
      expect(asNodeOperator('read', target(orphanKey)).allowed).toBe(true);
    });

    it('covers storage no stack uses when the dependents could not be resolved either', () => {
      // An unrenderable model arrives as a null target and is checked without a stack.
      expect(asNodeOperator('protect', null).allowed).toBe(true);
      expect(asNodeOperator('restore', null).allowed).toBe(true);
    });

    it('covers storage a stack uses and storage several stacks share', () => {
      expect(asNodeOperator('protect', target(soloKey)).allowed).toBe(true);
      expect(asNodeOperator('restore', target(sharedKey)).allowed).toBe(true);
    });

    it('does not cover repository and key settings', () => {
      expect(asNodeOperator('configure', null).allowed).toBe(false);
    });

    it('does not satisfy repository and key settings even when the role carries system:settings', () => {
      // A node-scoped Admin assignment carries system:settings in the role matrix;
      // settings are still never checked through a node assignment.
      expect(asNodeOperator('protect', target(orphanKey), nodeId, nodeAdminId).allowed).toBe(true);
      expect(asNodeOperator('configure', null, nodeId, nodeAdminId).allowed).toBe(false);
    });

    it('does not reach another node', () => {
      expect(asNodeOperator('protect', target(orphanKey), otherNodeId).allowed).toBe(false);
      expect(asNodeOperator('protect', target(sharedKey), otherNodeId).allowed).toBe(false);
    });

    it('does not reach beyond the edit access its role carries', () => {
      expect(asNodeOperator('protect', target(orphanKey), nodeId, nodeDeployerId).allowed).toBe(false);
      expect(asNodeOperator('restore', target(orphanKey), nodeId, nodeDeployerId).allowed).toBe(false);
      expect(asNodeOperator('read', target(orphanKey), nodeId, nodeDeployerId).allowed).toBe(true);
    });

    it('does not apply to a relayed hop, which carries no assignments of its own', () => {
      // The hub resolves the grant and forwards the role; a hop that arrives as a
      // viewer with user id 0 finds nothing on this node.
      const relayed = req({ role: 'viewer', userId: 0, machine: 'node_proxy' });
      expect(auth.authorizeStorageAccess(relayed, 'protect', target(orphanKey)).allowed).toBe(false);
      const elevated = req({ role: 'node-admin', userId: 0, machine: 'node_proxy' });
      expect(auth.authorizeStorageAccess(elevated, 'protect', target(orphanKey)).allowed).toBe(true);
      expect(auth.authorizeStorageAccess(elevated, 'configure', null).allowed).toBe(false);
    });
  });

  describe('a request relayed by the hub', () => {
    for (const machine of ['node_proxy', 'pilot_tunnel'] as const) {
      it(`over ${machine}: one stack's evidence cannot authorize storage another stack shares`, () => {
        const relayed = req({ role: 'viewer', machine, evidence: { stackName: 'photos', actions: new Set<PermissionAction>(['stack:read', 'stack:edit']) } });
        expect(auth.authorizeStorageAccess(relayed, 'protect', target(soloKey)).allowed).toBe(true);
        expect(auth.authorizeStorageAccess(relayed, 'protect', target(sharedKey))).toMatchObject({ allowed: false, deniedStacks: ['tools'] });
        expect(auth.authorizeStorageAccess(relayed, 'configure', null).allowed).toBe(false);
      });

      it(`over ${machine}: read evidence does not grant restore`, () => {
        const relayed = req({ role: 'deployer', machine, evidence: { stackName: 'photos', actions: new Set<PermissionAction>(['stack:read']) } });
        expect(auth.authorizeStorageAccess(relayed, 'read', target(soloKey)).allowed).toBe(true);
        expect(auth.authorizeStorageAccess(relayed, 'restore', target(soloKey)).allowed).toBe(false);
      });
    }
  });
});

describe('requireStorageAccess', () => {
  const denial = { error: 'You do not have permission for this recovery action.', code: 'PERMISSION_DENIED' };

  function answer(request: Request, access: RecoveryAccess, storage: ReturnType<typeof target> | null) {
    let status = 0;
    let body: unknown;
    const res = {
      status(code: number) { status = code; return this; },
      json(payload: unknown) { body = payload; return this; },
    } as unknown as Response;
    const allowed = auth.requireStorageAccess(request, res, access, storage);
    return { allowed, status, body };
  }

  it('answers 403 without naming the stacks', () => {
    const { allowed, status, body } = answer(req({ role: 'viewer', userId: scopedUserId }), 'protect', target(sharedKey));
    expect(allowed).toBe(false);
    expect(status).toBe(403);
    expect(body).toEqual(denial);
    expect(JSON.stringify(body)).not.toContain('tools');
  });

  it('answers the same sentence for a refused settings change as for a refused stack action', () => {
    // Stack actions and settings are refused by different rules; none names a stack.
    const viewer = req({ role: 'viewer', userId: scopedUserId });
    for (const [access, storage] of [['protect', target(sharedKey)], ['restore', target(sharedKey)], ['configure', null]] as const) {
      const { allowed, status, body } = answer(viewer, access, storage);
      expect(allowed, access).toBe(false);
      expect(status, access).toBe(403);
      expect(body, access).toEqual(denial);
    }
    // A relayed request (proxy or Pilot) refused for another stack's evidence gets the same sentence.
    for (const machine of ['node_proxy', 'pilot_tunnel'] as const) {
      const relayed = req({ role: 'viewer', machine, evidence: { stackName: 'photos', actions: new Set<PermissionAction>(['stack:read', 'stack:edit']) } });
      expect(answer(relayed, 'protect', target(sharedKey)), machine).toEqual({ allowed: false, status: 403, body: denial });
    }
  });
});

describe('authorizePointContentRead', () => {
  const contentTarget = (
    storageKey: string,
    options: { resolved?: boolean; current?: Array<{ stackName: string; serviceName: string | null }> } = {},
  ) => {
    const current = options.current ?? [];
    return auth.pointContentReadTargetFor(storageKey, {
      kind: options.resolved === false ? 'unrenderable' : 'resolved',
      dependents: current,
      current,
    });
  };
  const read = (request: Request, t: Parameters<typeof auth.authorizePointContentRead>[1]) =>
    auth.authorizePointContentRead(request, t);
  // Every built-in role reads stacks globally, so the per-stack rule is shown
  // with a relayed hop whose only read is its evidence for `photos`: a request
  // whose role carries no global action at all.
  const photosHop = () => ({
    ...req({
      role: 'viewer',
      machine: 'node_proxy',
      evidence: { stackName: 'photos', actions: new Set<PermissionAction>(['stack:read']) },
    }),
    user: { username: 'hop', role: 'no-global-role', userId: 0 },
  }) as unknown as Request;

  it('reads storage a stack uses now under stack:read on every recorded and current dependent', () => {
    const photosNow = contentTarget(soloKey, { current: [{ stackName: 'photos', serviceName: 'app' }] });
    expect(read(req({ role: 'viewer', userId: 996 }), photosNow)).toBe(true);
    expect(read(photosHop(), photosNow)).toBe(true);
  });

  it('refuses shared storage to a caller who reads only one of its stacks', () => {
    const sharedNow = contentTarget(sharedKey, { current: [{ stackName: 'photos', serviceName: 'app' }] });
    // `tools` is only a recorded dependent here, and it still counts.
    expect(read(photosHop(), sharedNow)).toBe(false);
  });

  it('refuses a stack found now that the caller cannot read, even when the recorded rows allow', () => {
    const grown = contentTarget(soloKey, { current: [{ stackName: 'photos', serviceName: 'app' }, { stackName: 'billing', serviceName: null }] });
    expect(read(photosHop(), grown)).toBe(false);
  });

  it('holds detached storage to system:settings, whatever the recorded rows say', () => {
    // `soloKey` still records `photos`, but nothing depends on it now.
    const detached = contentTarget(soloKey);
    expect(read(req({ role: 'viewer', userId: 996 }), detached)).toBe(false);
    expect(read(req({ role: 'viewer', userId: scopedUserId }), detached)).toBe(false);
    expect(read(req({ role: 'viewer', userId: nodeOperatorId }), detached)).toBe(false);
    expect(read(req({ role: 'viewer', userId: nodeAdminId }), detached)).toBe(false);
    expect(read(req({ role: 'admin', userId: 995 }), detached)).toBe(true);
  });

  it('holds storage no stack ever owned to system:settings', () => {
    expect(read(req({ role: 'viewer', userId: 996 }), contentTarget(orphanKey))).toBe(false);
    expect(read(req({ role: 'admin', userId: 995 }), contentTarget(orphanKey))).toBe(true);
  });

  it('falls back to node-wide stack:read when a model cannot be rendered but a stack uses the storage now', () => {
    const unrenderable = contentTarget(soloKey, { resolved: false, current: [{ stackName: 'photos', serviceName: 'app' }] });
    expect(read(req({ role: 'viewer', userId: 996 }), unrenderable)).toBe(true);
    expect(read(req({ role: 'viewer', userId: nodeOperatorId }), unrenderable)).toBe(true);
    // Evidence for one stack cannot vouch for a set nobody could finish resolving.
    expect(read(photosHop(), unrenderable)).toBe(false);
  });

  it('fails closed to system:settings when a model cannot be rendered and nothing uses the storage', () => {
    const unproven = contentTarget(soloKey, { resolved: false });
    expect(read(req({ role: 'viewer', userId: 996 }), unproven)).toBe(false);
    expect(read(req({ role: 'admin', userId: 995 }), unproven)).toBe(true);
  });

  it('classifies storage by what depends on it now, never by its recorded rows', () => {
    const recorded = [{ stackName: 'photos', serviceName: 'app' }];
    expect(auth.pointContentReadTargetFor(soloKey, { kind: 'resolved', dependents: recorded, current: [] })).toEqual({ kind: 'detached' });
    expect(auth.pointContentReadTargetFor(soloKey, { kind: 'unrenderable', dependents: recorded, current: [] })).toEqual({ kind: 'detached' });
    expect(auth.pointContentReadTargetFor(soloKey, { kind: 'unrenderable', dependents: recorded, current: recorded })).toEqual({ kind: 'unrenderable' });
    expect(auth.pointContentReadTargetFor(soloKey, { kind: 'resolved', dependents: recorded, current: recorded }))
      .toEqual({ kind: 'attached', storageKey: soloKey, dependents: recorded });
  });

  it('fails closed to detached when a resolution names current dependents but no dependents', () => {
    const now = [{ stackName: 'photos', serviceName: 'app' }];
    expect(auth.pointContentReadTargetFor(soloKey, { kind: 'resolved', dependents: [], current: now })).toEqual({ kind: 'detached' });
  });

  it('holds a point with no storage record to system:settings', () => {
    expect(read(req({ role: 'viewer', userId: 996 }), { kind: 'detached' })).toBe(false);
    expect(read(req({ role: 'admin', userId: 995 }), { kind: 'detached' })).toBe(true);
  });

  for (const machine of ['node_proxy', 'pilot_tunnel'] as const) {
    it(`over ${machine}: stack evidence cannot open detached storage`, () => {
      const evidence = { stackName: 'photos', actions: new Set<PermissionAction>(['stack:read']) };
      expect(read(req({ role: 'viewer', machine, evidence }), contentTarget(soloKey))).toBe(false);
    });
  }
});

describe('detached storage that once held points', () => {
  let detachedKey: string;
  let staleDependentKey: string;
  let deletedOnlyUserId: number;

  beforeAll(async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const db = DatabaseService.getInstance();
    const store = identities.StorageIdentityStore.getInstance();
    detachedKey = store.observe({
      ownerNodeKey: ENGINE, kind: 'named_volume', locator: 'detached_with_points', generationToken: 't',
      dependents: [],
    }).storageKey;
    staleDependentKey = store.observe({
      ownerNodeKey: ENGINE, kind: 'named_volume', locator: 'stale_dependent', generationToken: 't',
      dependents: [{ stackName: 'deleted-stack', serviceName: 'app' }],
    }).storageKey;
    deletedOnlyUserId = db.addUser({ username: 'deleted-stack-operator', password_hash: 'x', role: 'viewer' });
    db.addRoleAssignment({
      user_id: deletedOnlyUserId, role: 'node-admin', resource_type: 'stack', resource_id: 'deleted-stack', node_id: nodeId,
    });
  });

  it('requires global system:settings for read, protect and restore', () => {
    for (const access of ['read', 'protect', 'restore'] as const) {
      const target = { storageKey: detachedKey, liveDependents: [], hasHistoricalPoints: true };
      expect(auth.authorizeStorageAccess(req({ role: 'viewer', userId: 994 }), access, target).allowed, access).toBe(false);
      expect(auth.authorizeStorageAccess(req({ role: 'viewer', userId: nodeOperatorId }), access, target).allowed, access).toBe(false);
      expect(auth.authorizeStorageAccess(req({ role: 'viewer', userId: nodeAdminId }), access, target).allowed, access).toBe(false);
      expect(auth.authorizeStorageAccess(req({ role: 'admin', userId: 995 }), access, target).allowed, access).toBe(true);
    }
  });

  it('does not let a recorded row for a stack that no longer exists widen the check', () => {
    const verdict = auth.authorizeStorageAccess(
      req({ role: 'viewer', userId: deletedOnlyUserId }), 'protect',
      {
        storageKey: staleDependentKey,
        liveDependents: [],
        knownStackNames: ['photos'],
      },
    );
    expect(verdict).toMatchObject({ allowed: false, checkedStacks: [], deniedStacks: [] });
  });

  it('keeps node-wide stack access for a live unowned volume that never held a point', () => {
    for (const access of ['read', 'protect', 'restore'] as const) {
      const target = { storageKey: orphanKey, liveDependents: [], hasHistoricalPoints: false };
      expect(auth.authorizeStorageAccess(
        req({ role: 'viewer', userId: nodeOperatorId }), access, target,
      ).allowed, access).toBe(true);
    }
  });

  for (const machine of [undefined, 'node_proxy', 'pilot_tunnel'] as const) {
    it(`holds detached storage with points to global settings over ${machine ?? 'local'}`, () => {
      const target = { storageKey: detachedKey, liveDependents: [], hasHistoricalPoints: true };
      const evidence = { stackName: 'photos', actions: new Set<PermissionAction>(['stack:read', 'stack:edit']) };
      const relayed = req({ role: 'viewer', machine, evidence });
      expect(auth.authorizeStorageAccess(relayed, 'restore', target).allowed).toBe(false);
      expect(auth.authorizeStorageAccess(req({ role: 'admin', machine }), 'restore', target).allowed).toBe(true);
    });
  }
});
