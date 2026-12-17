/**
 * Volume-protection capability and the node dispatcher: no build advertises
 * protection without an engine, skew reads as update required only when the
 * contract really differs, and the hub reads a node's status in process for the
 * local node and over the proxy target for direct-proxy and Pilot nodes alike,
 * keeping only whitelisted metadata.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import type { NodeProxyJsonRead } from '../helpers/nodeProxyJson';
import type { BackupEngine } from '../services/recovery/types';
import { signTestSession } from './helpers/sessionToken';

const mockRead = vi.fn<(args: { nodeId: number; path: string; headers?: Record<string, string> }) => Promise<NodeProxyJsonRead>>();
vi.mock('../helpers/nodeProxyJson', () => ({
  readNodeProxyJson: (args: { nodeId: number; path: string; headers?: Record<string, string> }) => mockRead(args),
}));

// These cases exercise the recovery preflight, not the operator-session
// capability. Make every hop target advertise operator sessions so the session
// gate lets the request reach the preflight it is asserting.
vi.mock('../helpers/remoteCapabilities', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../helpers/remoteCapabilities')>();
  return {
    ...actual,
    probeTargetCapability: async () => ({ kind: 'supported' }),
  };
});

let tmpDir: string;
let app: import('express').Express;
let authHeader: string;
let capability: typeof import('../services/recovery/capability');
let dispatcher: typeof import('../services/recovery/dispatcher');
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let localNodeId: number;
let proxyNodeId: number;
let pilotNodeId: number;

const fakeEngine: BackupEngine = {
  engineId: 'fake',
  contractVersion: 1,
  storageKinds: ['named_volume'],
  probe: async () => ({ engineId: 'fake', build: 'sha256:0', usable: true }),
  createPoint: async () => ({ ok: false, errorClass: 'internal' }),
  verifyPoint: async () => ({ ok: false, errorClass: 'internal' }),
  restore: async () => ({ ok: false, errorClass: 'internal' }),
};

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  capability = await import('../services/recovery/capability');
  dispatcher = await import('../services/recovery/dispatcher');
  authHeader = `Bearer ${signTestSession({ username: TEST_USERNAME }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;
  const db = DatabaseService.getInstance();
  localNodeId = db.getDefaultNode()!.id!;
  proxyNodeId = db.addNode({ name: 'recovery-proxy', type: 'remote', api_url: 'http://192.168.1.61:1852', api_token: 't', compose_dir: '/srv', is_default: false });
  pilotNodeId = db.addNode({ name: 'recovery-pilot', type: 'remote', mode: 'pilot_agent', compose_dir: '/srv', is_default: false });
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(async () => {
  mockRead.mockReset();
  capability.resetBackupEnginesForTests();
  // The hub caches a node's support for 30 s, so each case starts cold.
  const { resetRemoteRecoverySupportCacheForTests } = await import('../services/recovery/remoteSupport');
  resetRemoteRecoverySupportCacheForTests();
  vi.restoreAllMocks();
});

const echoing = (descriptor: Record<string, unknown>) => async (args: { headers?: Record<string, string> }): Promise<NodeProxyJsonRead> =>
  ({ kind: 'ok', data: { ...descriptor, operationId: args.headers?.[dispatcher.RECOVERY_OPERATION_HEADER] } });

const descriptor = (state = 'unavailable', reason = 'engine_not_installed', contractVersion = 1, version = 1) => ({
  contractVersion,
  volumeProtection: { capability: 'volume-protection-v1', version, state, reason },
  restoreModes: ['new_volume', 'staged_overwrite'] as string[],
  pointReads: ['list', 'download'] as string[],
  // A node with no engine registered captures what a node that predates the
  // field is read as.
  storageKinds: ['named_volume'] as string[],
  restoreScopes: ['root', 'path'] as string[],
  retentionExecute: true,
  repositoryCheck: true,
  maintenanceApi: true,
});

/** The same answer from a node that predates the restore-mode and point-read fields. */
const legacyDescriptor = (state = 'available', reason = 'engine_registered') => ({
  contractVersion: 1,
  volumeProtection: { capability: 'volume-protection-v1', version: 1, state, reason },
});

describe('advertising', () => {
  it('advertises volume protection, because this build ships the engine', async () => {
    const { CAPABILITIES, getActiveCapabilities } = await import('../services/CapabilityRegistry');
    expect(CAPABILITIES as readonly string[]).toContain('volume-protection-v1');
    expect(getActiveCapabilities()).toContain('volume-protection-v1');
    const meta = await request(app).get('/api/meta');
    expect(meta.status).toBe(200);
    expect((meta.body.capabilities as string[])).toContain('volume-protection-v1');
  });

  it('reports this node as unavailable, not as update required, when it has no engine', () => {
    expect(capability.getLocalVolumeProtectionStatus()).toEqual({
      capability: 'volume-protection-v1', version: 1, state: 'unavailable', reason: 'engine_not_installed',
    });
  });

  it('reports available once an engine is registered', () => {
    capability.registerBackupEngine(fakeEngine);
    capability.registerBackupEngine(fakeEngine);
    expect(capability.getRegisteredEngines()).toHaveLength(1);
    expect(capability.getLocalVolumeProtectionStatus()).toMatchObject({ state: 'available', reason: 'engine_registered' });
  });

  it('fails closed when this build cannot use the recovery schema', async () => {
    const db = DatabaseService.getInstance();
    capability.registerBackupEngine(fakeEngine);
    vi.spyOn(db, 'getRecoverySchemaOutcome').mockReturnValue({ kind: 'newer', storedVersion: 2 });
    expect(capability.getLocalVolumeProtectionStatus()).toMatchObject({ state: 'unavailable', reason: 'schema_newer_than_build' });
    const { recoveryDb } = await import('../services/recovery/recoveryDb');
    expect(() => recoveryDb()).toThrow(expect.objectContaining({ errorClass: 'schema_unsupported' }));
    vi.spyOn(db, 'getRecoverySchemaOutcome').mockReturnValue({ kind: 'failed' });
    expect(capability.getLocalVolumeProtectionStatus()).toMatchObject({ state: 'unavailable', reason: 'recovery_store_unavailable' });
  });
});

describe('resolveRemoteVolumeProtection', () => {
  const resolve = (read: NodeProxyJsonRead) => capability.resolveRemoteVolumeProtection(read);

  it('reads a node without the descriptor route as update required', () => {
    expect(resolve({ kind: 'route_missing' })).toMatchObject({ state: 'update_required', reason: 'node_contract_older' });
  });

  it('reads contract skew in either direction as update required, naming the side', () => {
    expect(resolve({ kind: 'ok', data: descriptor('available', 'engine_registered', 2) })).toMatchObject({ state: 'update_required', reason: 'hub_contract_older' });
    expect(resolve({ kind: 'ok', data: descriptor('available', 'engine_registered', 1, 2) })).toMatchObject({ state: 'update_required', reason: 'hub_contract_older' });
    expect(resolve({ kind: 'ok', data: descriptor('available', 'engine_registered', 1, 0) })).toMatchObject({ state: 'update_required', reason: 'node_contract_older' });
  });

  it('passes a same-contract node\'s own answer through', () => {
    expect(resolve({ kind: 'ok', data: descriptor() })).toMatchObject({ state: 'unavailable', reason: 'engine_not_installed' });
    expect(resolve({ kind: 'ok', data: descriptor('available', 'engine_registered') })).toMatchObject({ state: 'available' });
  });

  it('reads an unreachable node as unknown, never as available or unavailable', () => {
    for (const read of [{ kind: 'no_target' }, { kind: 'transport', detail: 'ECONNRESET' }] as NodeProxyJsonRead[]) {
      expect(resolve(read)).toMatchObject({ state: 'unknown', reason: 'node_unreachable' });
    }
  });

  it('tells a node that refused or failed the read apart from one that could not be reached', () => {
    expect(resolve({ kind: 'http', status: 401 })).toMatchObject({ state: 'unknown', reason: 'node_refused' });
    expect(resolve({ kind: 'http', status: 403 })).toMatchObject({ state: 'unknown', reason: 'node_refused' });
    expect(resolve({ kind: 'http', status: 500 })).toMatchObject({ state: 'unknown', reason: 'node_error' });
    expect(resolve({ kind: 'http', status: 502 })).toMatchObject({ state: 'unknown', reason: 'node_error' });
  });

  it('refuses a state and reason that contradict each other, or that only the hub may conclude', () => {
    for (const [state, reason] of [
      ['available', 'engine_not_installed'],
      ['unavailable', 'engine_registered'],
      ['available', 'node_unreachable'],
      ['update_required', 'node_contract_older'],
      ['unknown', 'descriptor_invalid'],
    ]) {
      expect(resolve({ kind: 'ok', data: descriptor(state, reason) })).toMatchObject({ state: 'unknown', reason: 'descriptor_invalid' });
    }
  });

  it('reads a malformed descriptor as unknown', () => {
    for (const data of [
      null, [], 'text', {}, { contractVersion: 1 },
      { contractVersion: 1.5, volumeProtection: descriptor().volumeProtection },
      { contractVersion: 1, volumeProtection: { ...descriptor().volumeProtection, capability: 'other' } },
      { contractVersion: 1, volumeProtection: { ...descriptor().volumeProtection, state: 'protected' } },
      { contractVersion: 1, volumeProtection: { ...descriptor().volumeProtection, reason: 'because' } },
      // A mode this build cannot read is refused whole, never narrowed to what
      // the hub happens to understand: it would otherwise send work the node
      // cannot finish.
      { ...descriptor(), restoreModes: ['new_volume', 'rewrite_in_place'] },
      { ...descriptor(), restoreModes: 'staged_overwrite' },
      { ...descriptor(), restoreModes: [7] },
      // A retention capability that is not a boolean is not a descriptor this build reads.
      { ...descriptor(), retentionExecute: 'yes' },
      { ...descriptor(), retentionExecute: 1 },
      // The same for the on-demand repository check.
      { ...descriptor(), repositoryCheck: 'yes' },
      { ...descriptor(), repositoryCheck: 0 },
      // And for the maintenance/settings routes.
      { ...descriptor(), maintenanceApi: 'yes' },
      { ...descriptor(), maintenanceApi: 1 },
    ]) {
      expect(resolve({ kind: 'ok', data })).toMatchObject({ state: 'unknown', reason: 'descriptor_invalid' });
    }
  });

  it('reads a descriptor without restore modes as new_volume only', async () => {
    const capability = await import('../services/recovery/capability');
    expect(capability.resolveRemoteRecoveryRead({ kind: 'ok', data: legacyDescriptor() }))
      .toEqual({
        status: { capability: 'volume-protection-v1', version: 1, state: 'available', reason: 'engine_registered' },
        restoreModes: ['new_volume'],
        pointReads: [],
        // A node that predates the fields captures named volumes, restores whole points
        // and cannot run a retention execution or an on-demand repository check.
        storageKinds: ['named_volume'],
        restoreScopes: ['root'],
        retentionExecute: false,
        repositoryCheck: false,
        maintenanceApi: false,
      });
  });

  it('reads the point reads a node advertises, dropping names this build does not know', async () => {
    const capability = await import('../services/recovery/capability');
    const read = (pointReads: unknown) =>
      capability.resolveRemoteRecoveryRead({ kind: 'ok', data: { ...descriptor('available', 'engine_registered'), pointReads } });
    expect(read(['list', 'download']).pointReads).toEqual(['list', 'download']);
    expect(read(['list', 'archive', 'list']).pointReads).toEqual(['list']);
    // A value that is not a list is not a descriptor this build reads.
    expect(read('list')).toMatchObject({ status: { state: 'unknown', reason: 'descriptor_invalid' }, pointReads: null });
    expect(read(null)).toMatchObject({ status: { state: 'unknown', reason: 'descriptor_invalid' } });
    // A read changes nothing, so an unknown name never invalidates the descriptor.
    expect(read(['archive']).status.state).toBe('available');
    expect(capability.resolveRemoteRecoveryRead({ kind: 'transport', detail: 'down' }).pointReads).toBeNull();
  });

  it('reads the modes a node advertises, and none when the status is not its own answer', async () => {
    const read = await import('../services/recovery/remoteSupport');
    const original = await import('../helpers/nodeProxyJson');
    const spy = vi.spyOn(original, 'readNodeProxyJson').mockImplementation(echoing({
      ...descriptor('available', 'engine_registered'),
      restoreModes: ['new_volume'],
    }) as never);
    read.resetRemoteRecoverySupportCacheForTests();
    const resolved = await read.resolveRemoteRecoverySupport(1);
    expect(resolved.restoreModes).toEqual(['new_volume']);
    spy.mockReset();

    read.resetRemoteRecoverySupportCacheForTests();
    vi.spyOn(original, 'readNodeProxyJson').mockImplementation(async () => ({ kind: 'transport', detail: 'no route' }));
    const unreachable = await read.resolveRemoteRecoverySupport(2);
    expect(unreachable.restoreModes).toBeNull();
  });
});

describe('readRecoveryNodeStatus', () => {
  it('answers in process for the local node, without a network read', async () => {
    const result = await dispatcher.readRecoveryNodeStatus(localNodeId);
    expect(result).toMatchObject({ nodeId: localNodeId, transport: 'local', errorClass: null, volumeProtection: { state: 'unavailable' } });
    expect(result.operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(mockRead).not.toHaveBeenCalled();
  });

  for (const [label, getId, transport] of [
    ['a direct-proxy node', () => proxyNodeId, 'node_proxy'],
    ['a Pilot node', () => pilotNodeId, 'pilot_tunnel'],
  ] as const) {
    describe(label, () => {
      it('reads the node\'s own descriptor over its proxy target, carrying the operation id', async () => {
        mockRead.mockImplementation(echoing(descriptor('available', 'engine_registered')));
        const result = await dispatcher.readRecoveryNodeStatus(getId());
        expect(mockRead).toHaveBeenCalledWith(expect.objectContaining({
          nodeId: getId(), path: '/api/recovery/node',
          headers: { [dispatcher.RECOVERY_OPERATION_HEADER]: result.operationId },
        }));
        expect(result).toMatchObject({ transport, errorClass: null, volumeProtection: { state: 'available', reason: 'engine_registered' } });
      });

      it('keeps only whitelisted metadata from the answer', async () => {
        mockRead.mockImplementation(echoing({ ...descriptor(), repositoryPassword: 'hunter2', paths: ['/srv/data'] }));
        const result = await dispatcher.readRecoveryNodeStatus(getId());
        expect(JSON.stringify(result)).not.toContain('hunter2');
        expect(JSON.stringify(result)).not.toContain('/srv/data');
      });

      it('rejects and logs an answer that belongs to another dispatch, or that lost the operation id', async () => {
        const { resetRemoteRecoverySupportCacheForTests } = await import('../services/recovery/remoteSupport');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mockRead.mockResolvedValue({ kind: 'ok', data: { ...descriptor('available', 'engine_registered'), operationId: '00000000-0000-4000-8000-000000000000' } });
        expect(await dispatcher.readRecoveryNodeStatus(getId())).toMatchObject({
          transport, errorClass: 'internal', volumeProtection: { state: 'unknown', reason: 'descriptor_mismatch' },
        });
        resetRemoteRecoverySupportCacheForTests();
        mockRead.mockResolvedValue({ kind: 'ok', data: descriptor('available', 'engine_registered') });
        expect((await dispatcher.readRecoveryNodeStatus(getId())).volumeProtection).toMatchObject({ state: 'unknown', reason: 'descriptor_mismatch' });
        expect(warn).toHaveBeenCalledTimes(2);
      });

      it('reports a node that refused or failed the read with its own class', async () => {
        const { resetRemoteRecoverySupportCacheForTests } = await import('../services/recovery/remoteSupport');
        mockRead.mockResolvedValue({ kind: 'http', status: 401 });
        expect(await dispatcher.readRecoveryNodeStatus(getId())).toMatchObject({ transport, errorClass: 'node_refused' });
        resetRemoteRecoverySupportCacheForTests();
        mockRead.mockResolvedValue({ kind: 'http', status: 500 });
        expect(await dispatcher.readRecoveryNodeStatus(getId())).toMatchObject({ transport, errorClass: 'node_error' });
      });

      it('reads a node with no engine as an older build, the same way the preflight will', async () => {
        mockRead.mockImplementation(echoing(descriptor('unavailable', 'engine_not_installed')));
        expect(await dispatcher.readRecoveryNodeStatus(getId())).toMatchObject({
          transport, errorClass: 'update_required',
          volumeProtection: { state: 'update_required', reason: 'node_contract_older' },
        });
      });

      it('caches the answer for 30 s, so a poll does not read the descriptor every time', async () => {
        const { resolveRemoteRecoverySupport } = await import('../services/recovery/remoteSupport');
        mockRead.mockImplementation(echoing(descriptor('available', 'engine_registered')));
        await resolveRemoteRecoverySupport(getId());
        await resolveRemoteRecoverySupport(getId());
        expect(mockRead).toHaveBeenCalledTimes(1);
        await resolveRemoteRecoverySupport(getId(), () => Date.now() + 31_000);
        expect(mockRead).toHaveBeenCalledTimes(2);
      });

      it('reports an old node as update required', async () => {
        mockRead.mockResolvedValue({ kind: 'route_missing' });
        expect(await dispatcher.readRecoveryNodeStatus(getId())).toMatchObject({
          transport, errorClass: 'update_required', volumeProtection: { state: 'update_required' },
        });
      });

      it('reports an unreachable node, or a dropped connection, as unknown', async () => {
        mockRead.mockResolvedValue({ kind: 'no_target' });
        expect(await dispatcher.readRecoveryNodeStatus(getId())).toMatchObject({
          transport, errorClass: 'transport_unreachable', volumeProtection: { state: 'unknown' },
        });
        mockRead.mockResolvedValue({ kind: 'transport', detail: 'socket hang up' });
        expect((await dispatcher.readRecoveryNodeStatus(getId())).errorClass).toBe('transport_unreachable');
      });
    });
  }

  it('does not treat a node this instance does not know as local', async () => {
    expect(await dispatcher.readRecoveryNodeStatus(987654)).toMatchObject({
      transport: null, errorClass: 'invalid_request', volumeProtection: { state: 'unknown' },
    });
    expect(mockRead).not.toHaveBeenCalled();
  });
});

describe('GET /api/recovery/node', () => {
  it('requires a signed-in caller', async () => {
    expect((await request(app).get('/api/recovery/node')).status).toBe(401);
  });

  it('requires stack:read', async () => {
    const { ROLE_PERMISSIONS } = await import('../middleware/permissions');
    const bcrypt = (await import('bcrypt')).default;
    const db = DatabaseService.getInstance();
    db.addUser({ username: 'recovery-viewer', password_hash: await bcrypt.hash('x', 1), role: 'viewer' });
    const token = `Bearer ${signTestSession({ username: 'recovery-viewer' }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;
    expect((await request(app).get('/api/recovery/node').set('Authorization', token)).status).toBe(200);
    const original = [...ROLE_PERMISSIONS.viewer];
    ROLE_PERMISSIONS.viewer.splice(0, ROLE_PERMISSIONS.viewer.length, ...original.filter((a) => a !== 'stack:read'));
    try {
      const denied = await request(app).get('/api/recovery/node').set('Authorization', token);
      expect(denied.status).toBe(403);
    } finally {
      ROLE_PERMISSIONS.viewer.splice(0, ROLE_PERMISSIONS.viewer.length, ...original);
    }
  });

  it('returns this node\'s descriptor and nothing else', async () => {
    const res = await request(app).get('/api/recovery/node').set('Authorization', authHeader);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...descriptor(), operationId: null });
  });

  it('echoes a well-formed operation id and ignores anything else', async () => {
    const id = '5b0c1f3e-6a7d-4e8f-9a0b-1c2d3e4f5a6b';
    const ok = await request(app).get('/api/recovery/node').set('Authorization', authHeader).set(dispatcher.RECOVERY_OPERATION_HEADER, id.toUpperCase());
    expect(ok.body.operationId).toBe(id);
    const bad = await request(app).get('/api/recovery/node').set('Authorization', authHeader).set(dispatcher.RECOVERY_OPERATION_HEADER, 'not-a-uuid; drop');
    expect(bad.body.operationId).toBeNull();
  });

  it('is what the hub\'s resolver reads as this node\'s answer', async () => {
    const res = await request(app).get('/api/recovery/node').set('Authorization', authHeader);
    expect(capability.resolveRemoteVolumeProtection({ kind: 'ok', data: res.body })).toMatchObject({ state: 'unavailable', reason: 'engine_not_installed' });
  });
});

describe('the hop to a node that is not there', () => {
  // The preflight answers a node the hub already knows is down. These are the
  // refusals that come before it (no tunnel, no target) and the ones inside the
  // hub's 30-second view of a node that just went away: all of them are the same
  // condition and carry the same recovery error shape.
  it('answers a Pilot node with no tunnel in the recovery error shape', async () => {
    const res = await request(app)
      .get('/api/recovery/storage')
      .set('Authorization', authHeader)
      .set('x-node-id', String(pilotNodeId));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ errorClass: 'transport_unreachable', code: 'TRANSPORT_UNREACHABLE' });
    expect(res.body.error).toMatch(/Pilot tunnel/);
  });

  it('answers a Pilot node with no tunnel the same way for a write', async () => {
    const res = await request(app)
      .post('/api/recovery/storage/points')
      .set('Authorization', authHeader)
      .set('x-node-id', String(pilotNodeId))
      .send({ volumeName: 'data_volume', idempotencyKey: 'k1' });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ errorClass: 'transport_unreachable', code: 'TRANSPORT_UNREACHABLE' });
  });

  const upToDate = () => mockRead.mockImplementation(echoing(descriptor('available', 'engine_registered')));
  const expectTransportRefusal = async (nodeId: number) => {
    const res = await request(app)
      .get('/api/recovery/storage')
      .set('Authorization', authHeader)
      .set('x-node-id', String(nodeId));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ errorClass: 'transport_unreachable', code: 'TRANSPORT_UNREACHABLE' });
    return res;
  };

  it('answers a direct-proxy node whose target the hub will not call', async () => {
    // Loopback is not a target the hub calls (outside the end-to-end allowance).
    const id = DatabaseService.getInstance().addNode({ name: 'recovery-blocked-proxy', type: 'remote', api_url: 'http://127.0.0.1:9', api_token: 't', compose_dir: '/srv', is_default: false });
    upToDate();
    await expectTransportRefusal(id);
  });

  it('answers a direct-proxy node that refuses the connection, inside the hub\'s view of it', async () => {
    const previous = process.env.SENCHO_E2E_ALLOW_LOOPBACK_OUTBOUND;
    process.env.SENCHO_E2E_ALLOW_LOOPBACK_OUTBOUND = 'true';
    try {
      const id = DatabaseService.getInstance().addNode({ name: 'recovery-dead-proxy', type: 'remote', api_url: 'http://127.0.0.1:9', api_token: 't', compose_dir: '/srv', is_default: false });
      upToDate();
      const res = await expectTransportRefusal(id);
      expect(res.body.error).toMatch(/could not be reached/);
    } finally {
      if (previous === undefined) delete process.env.SENCHO_E2E_ALLOW_LOOPBACK_OUTBOUND;
      else process.env.SENCHO_E2E_ALLOW_LOOPBACK_OUTBOUND = previous;
    }
  });

  it('answers a direct-proxy node with no API URL or token', async () => {
    const id = DatabaseService.getInstance().addNode({ name: 'recovery-no-target', type: 'remote', api_url: '', api_token: '', compose_dir: '/srv', is_default: false });
    upToDate();
    const res = await expectTransportRefusal(id);
    expect(res.body.error).toMatch(/no API URL or token/);
  });

  it('leaves a request that is not a recovery request in the generic shape', async () => {
    const res = await request(app)
      .get('/api/stacks')
      .set('Authorization', authHeader)
      .set('x-node-id', String(pilotNodeId));
    expect(res.status).toBe(503);
    expect(res.body.errorClass).toBeUndefined();
  });
});


describe('the hub preflight and a node without the overwrite surface', () => {
  it('answers 409 UPDATE_REQUIRED when the node never advertised staged_overwrite', async () => {
    const support = await import('../services/recovery/remoteSupport');
    const original = await import('../helpers/nodeProxyJson');
    // An older node: it has volume protection, but it answers the descriptor
    // without restoreModes, which this build reads as new_volume only.
    vi.spyOn(original, 'readNodeProxyJson').mockImplementation(echoing(legacyDescriptor()) as never);
    support.resetRemoteRecoverySupportCacheForTests();
    const preflight = await support.preflightRecoveryRequest(1, 'staged_overwrite');
    expect(preflight).toMatchObject({
      ok: false,
      httpStatus: 409,
      code: 'UPDATE_REQUIRED',
      errorClass: 'update_required',
    });
    // The same node still accepts work it does advertise.
    support.resetRemoteRecoverySupportCacheForTests();
    expect(await support.preflightRecoveryRequest(1, 'new_volume')).toMatchObject({ ok: true });
  });

  // The hub middleware, not only the preflight, has to pick the mode from the
  // path: a route that slips out of the pattern reaches an older node unchecked.
  // Both nodes point at a closed loopback port, so a broken guard fails this test
  // with a fast transport refusal instead of sending the request to a real host.
  const overwriteSurface = [
    '/api/recovery/points/pt-1/overwrite/preview',
    '/api/recovery/points/pt-1/overwrite',
    '/api/recovery/restores/intent-1/resolve',
  ];
  const otherPosts = [
    '/api/recovery/points/pt-1/restore',
    '/api/recovery/points/pt-1/verify',
    '/api/recovery/operations/op-1/cancel',
  ];
  let closedProxyNodeId: number;

  beforeAll(() => {
    closedProxyNodeId = DatabaseService.getInstance().addNode({
      name: 'recovery-overwrite-closed-port', type: 'remote', api_url: 'http://127.0.0.1:9', api_token: 't', compose_dir: '/srv', is_default: false,
    });
  });

  const transports = [
    ['a direct-proxy node', () => closedProxyNodeId],
    ['a Pilot node', () => pilotNodeId],
  ] as const;

  /** A Pilot node with no live tunnel is refused before the preflight; stub a loopback URL so a request reaches it. */
  const giveTunnel = async (nodeId: number) => {
    if (nodeId !== pilotNodeId) return;
    const { PilotTunnelManager } = await import('../services/PilotTunnelManager');
    vi.spyOn(PilotTunnelManager.getInstance(), 'getLoopbackUrl').mockReturnValue('http://127.0.0.1:9');
  };

  const post = (path: string, nodeId: number) => request(app)
    .post(path)
    .set('Authorization', authHeader)
    .set('x-node-id', String(nodeId))
    .send({});

  for (const [label, getId] of transports) {
    describe(label, () => {
      for (const path of overwriteSurface) {
        it(`refuses POST ${path} when the node never advertised the overwrite, before forwarding it`, async () => {
          mockRead.mockImplementation(echoing(legacyDescriptor()) as never);
          await giveTunnel(getId());
          const res = await post(path, getId());
          expect(res.status).toBe(409);
          expect(res.body).toMatchObject({ code: 'UPDATE_REQUIRED', errorClass: 'update_required' });
          expect(res.body.error).toMatch(/restore over an existing volume/);
          // Only the hub's own descriptor read happened; nothing was forwarded.
          expect(mockRead.mock.calls.map(([args]) => args.path)).toEqual(['/api/recovery/node']);
        });

        it(`lets POST ${path} through to a node that advertises the overwrite`, async () => {
          mockRead.mockImplementation(echoing(descriptor('available', 'engine_registered')) as never);
          await giveTunnel(getId());
          const res = await post(path, getId());
          expect(res.body.code).not.toBe('UPDATE_REQUIRED');
          expect(res.status).not.toBe(409);
        });
      }

      for (const path of ['/api/recovery/points/pt-1/browse?path=/', '/api/recovery/points/pt-1/download?path=/a.txt']) {
        it(`refuses GET ${path} when the node never advertised point reads, before forwarding it`, async () => {
          mockRead.mockImplementation(echoing(legacyDescriptor()) as never);
          await giveTunnel(getId());
          const res = await request(app).get(path).set('Authorization', authHeader).set('x-node-id', String(getId()));
          expect(res.status).toBe(409);
          expect(res.body).toMatchObject({ code: 'UPDATE_REQUIRED', errorClass: 'update_required' });
          expect(res.body.error).toMatch(/browse or download/);
          expect(mockRead.mock.calls.map(([args]) => args.path)).toEqual(['/api/recovery/node']);
        });
      }

      for (const [path, message] of [
        ['/api/recovery/storage/roots/points', /directory a stack binds/],
        ['/api/recovery/points/pt-1/restore/path', /one path of a recovery point/],
      ] as const) {
        it(`refuses POST ${path} when the node never advertised it, before forwarding it`, async () => {
          mockRead.mockImplementation(echoing(legacyDescriptor()) as never);
          await giveTunnel(getId());
          const res = await post(path, getId());
          expect(res.status).toBe(409);
          expect(res.body).toMatchObject({ code: 'UPDATE_REQUIRED', errorClass: 'update_required' });
          expect(res.body.error).toMatch(message);
          expect(mockRead.mock.calls.map(([args]) => args.path)).toEqual(['/api/recovery/node']);
        });

        it(`lets POST ${path} through to a node that advertises it`, async () => {
          mockRead.mockImplementation(echoing({
            ...descriptor('available', 'engine_registered'),
            storageKinds: ['named_volume', 'bind_root'],
            restoreScopes: ['root', 'path'],
          }) as never);
          await giveTunnel(getId());
          const res = await post(path, getId());
          expect(res.body.code).not.toBe('UPDATE_REQUIRED');
        });
      }

      for (const path of otherPosts) {
        it(`does not refuse POST ${path} as an update-required request for a node without the overwrite`, async () => {
          mockRead.mockImplementation(echoing(legacyDescriptor()) as never);
          await giveTunnel(getId());
          const res = await post(path, getId());
          expect(res.body.code).not.toBe('UPDATE_REQUIRED');
        });
      }
    });
  }

  it('maps only the three overwrite routes, on POST, to the overwrite mode', async () => {
    const { requiredRestoreModeFor } = await import('../proxy/remoteNodeProxy');
    const narrowed = [
      '/recovery/points/pt-1/overwrite/preview',
      '/recovery/points/pt-1/overwrite/preview/',
      '/recovery/points/pt-1/overwrite',
      '/recovery/points/pt-1/overwrite/',
      '/recovery/restores/intent-1/resolve',
      '/recovery/restores/intent-1/resolve/',
      '/recovery/Points/pt-1/Overwrite',
      '/RECOVERY/RESTORES/intent-1/RESOLVE',
    ];
    for (const path of narrowed) {
      expect(requiredRestoreModeFor('POST', path), path).toBe('staged_overwrite');
      expect(requiredRestoreModeFor('post', path), `post ${path}`).toBe('staged_overwrite');
      for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']) {
        expect(requiredRestoreModeFor(method, path), `${method} ${path}`).toBeUndefined();
      }
    }
    const open = [
      '/recovery/points/pt-1/restore',
      '/recovery/points/pt-1/verify',
      '/recovery/operations/op-1/cancel',
      '/recovery/storage/points',
      '/recovery/repository',
      '/recovery/locks/release',
      '/recovery/restores/intent-1',
      '/recovery/restores/intent-1/other',
      '/recovery/restores/a/b/resolve',
      '/recovery/points/pt-1/overwrite/extra',
      '/recovery/points/pt-1/overwrite-x',
      '/recovery/points/overwrite',
    ];
    for (const path of open) {
      expect(requiredRestoreModeFor('POST', path), path).toBeUndefined();
    }
  });

  it('does not narrow the preflight for a request that needs no mode', async () => {
    const support = await import('../services/recovery/remoteSupport');
    const original = await import('../helpers/nodeProxyJson');
    vi.spyOn(original, 'readNodeProxyJson').mockImplementation(echoing(legacyDescriptor()) as never);
    support.resetRemoteRecoverySupportCacheForTests();
    expect(await support.preflightRecoveryRequest(1)).toMatchObject({ ok: true });
  });
});

describe('guarded retention execution on a remote node', () => {
  let closedNodeId: number;
  beforeAll(() => {
    closedNodeId = DatabaseService.getInstance().addNode({
      name: 'recovery-retention-closed-port', type: 'remote', api_url: 'http://127.0.0.1:9', api_token: 't', compose_dir: '/srv', is_default: false,
    });
  });

  it('maps only POST /recovery/retention/execute to the retention requirement', async () => {
    const { requiredRecoveryScopeFor } = await import('../proxy/remoteNodeProxy');
    for (const path of ['/recovery/retention/execute', '/recovery/retention/execute/', '/RECOVERY/RETENTION/EXECUTE']) {
      expect(requiredRecoveryScopeFor('POST', path), path).toEqual({ retentionExecute: true });
      for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']) {
        expect(requiredRecoveryScopeFor(method, path), `${method} ${path}`).toEqual({});
      }
    }
    expect(requiredRecoveryScopeFor('POST', '/recovery/retention/plan')).toEqual({});
    expect(requiredRecoveryScopeFor('POST', '/recovery/retention/execute/extra')).toEqual({});
  });

  it('answers 409 UPDATE_REQUIRED before forwarding to a node that does not advertise it', async () => {
    mockRead.mockImplementation(echoing(legacyDescriptor('available', 'engine_registered')) as never);
    const res = await request(app)
      .post('/api/recovery/retention/execute')
      .set('Authorization', authHeader)
      .set('x-node-id', String(closedNodeId))
      .send({ idempotencyKey: 'k-retention', planDigest: 'a'.repeat(64) });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'UPDATE_REQUIRED', errorClass: 'update_required' });
    expect(res.body.error).toMatch(/retention execution/);
    expect(mockRead.mock.calls.map(([args]) => args.path)).toEqual(['/api/recovery/node']);
  });

  it('lets the request through to a node that advertises it', async () => {
    mockRead.mockImplementation(echoing(descriptor('available', 'engine_registered')) as never);
    const res = await request(app)
      .post('/api/recovery/retention/execute')
      .set('Authorization', authHeader)
      .set('x-node-id', String(closedNodeId))
      .send({ idempotencyKey: 'k-retention', planDigest: 'a'.repeat(64) });
    expect(res.body.code).not.toBe('UPDATE_REQUIRED');
    expect(res.status).not.toBe(409);
  });
});

describe('an on-demand repository check on a remote node', () => {
  let closedNodeId: number;
  beforeAll(() => {
    closedNodeId = DatabaseService.getInstance().addNode({
      name: 'recovery-check-closed-port', type: 'remote', api_url: 'http://127.0.0.1:9', api_token: 't', compose_dir: '/srv', is_default: false,
    });
  });

  it('advertises the check, so the field is not dead code', async () => {
    const res = await request(app).get('/api/recovery/node').set('Authorization', authHeader);
    expect(res.body.repositoryCheck).toBe(true);
  });

  it('maps only POST /recovery/repository/check to the repository-check requirement', async () => {
    const { requiredRecoveryScopeFor } = await import('../proxy/remoteNodeProxy');
    for (const path of ['/recovery/repository/check', '/recovery/repository/check/', '/RECOVERY/REPOSITORY/CHECK']) {
      expect(requiredRecoveryScopeFor('POST', path), path).toEqual({ repositoryCheck: true });
      for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']) {
        expect(requiredRecoveryScopeFor(method, path), `${method} ${path}`).toEqual({});
      }
    }
    expect(requiredRecoveryScopeFor('POST', '/recovery/repository')).toEqual({});
    expect(requiredRecoveryScopeFor('POST', '/recovery/repository/check/extra')).toEqual({});
  });

  it('answers 409 UPDATE_REQUIRED before forwarding to a node that does not advertise it', async () => {
    mockRead.mockImplementation(echoing(legacyDescriptor('available', 'engine_registered')) as never);
    const res = await request(app)
      .post('/api/recovery/repository/check')
      .set('Authorization', authHeader)
      .set('x-node-id', String(closedNodeId))
      .send({ idempotencyKey: 'k-repository-check' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'UPDATE_REQUIRED', errorClass: 'update_required' });
    expect(res.body.error).toMatch(/repository check/);
    expect(mockRead.mock.calls.map(([args]) => args.path)).toEqual(['/api/recovery/node']);
  });

  it('lets the request through to a node that advertises it', async () => {
    mockRead.mockImplementation(echoing(descriptor('available', 'engine_registered')) as never);
    const res = await request(app)
      .post('/api/recovery/repository/check')
      .set('Authorization', authHeader)
      .set('x-node-id', String(closedNodeId))
      .send({ idempotencyKey: 'k-repository-check' });
    expect(res.body.code).not.toBe('UPDATE_REQUIRED');
    expect(res.status).not.toBe(409);
  });
});

describe('the maintenance and retention settings routes on a remote node', () => {
  let closedNodeId: number;
  beforeAll(() => {
    closedNodeId = DatabaseService.getInstance().addNode({
      name: 'recovery-settings-closed-port', type: 'remote', api_url: 'http://127.0.0.1:9', api_token: 't', compose_dir: '/srv', is_default: false,
    });
  });

  it('advertises the maintenance API, so the field is not dead code', async () => {
    const res = await request(app).get('/api/recovery/node').set('Authorization', authHeader);
    expect(res.body.maintenanceApi).toBe(true);
  });

  it('maps the maintenance read and both settings routes to the maintenance requirement', async () => {
    const { requiredRecoveryScopeFor } = await import('../proxy/remoteNodeProxy');
    for (const path of ['/recovery/maintenance', '/recovery/maintenance/', '/RECOVERY/MAINTENANCE']) {
      expect(requiredRecoveryScopeFor('GET', path), path).toEqual({ maintenanceApi: true });
      for (const method of ['POST', 'HEAD', 'PUT', 'PATCH', 'DELETE']) {
        expect(requiredRecoveryScopeFor(method, path), `${method} ${path}`).toEqual({});
      }
    }
    for (const path of ['/recovery/settings', '/recovery/settings/', '/RECOVERY/SETTINGS']) {
      expect(requiredRecoveryScopeFor('GET', path), path).toEqual({ maintenanceApi: true });
      expect(requiredRecoveryScopeFor('PUT', path), path).toEqual({ maintenanceApi: true });
      for (const method of ['POST', 'HEAD', 'PATCH', 'DELETE']) {
        expect(requiredRecoveryScopeFor(method, path), `${method} ${path}`).toEqual({});
      }
    }
    expect(requiredRecoveryScopeFor('GET', '/recovery/settings/extra')).toEqual({});
  });

  it.each([
    ['GET', '/api/recovery/maintenance'],
    ['GET', '/api/recovery/settings'],
    ['PUT', '/api/recovery/settings'],
  ])('answers 409 UPDATE_REQUIRED for %s %s on a node that does not advertise it', async (method, path) => {
    mockRead.mockImplementation(echoing(legacyDescriptor('available', 'engine_registered')) as never);
    const req = method === 'PUT'
      ? request(app).put(path).set('Authorization', authHeader).set('x-node-id', String(closedNodeId)).send({ enabled: true })
      : request(app).get(path).set('Authorization', authHeader).set('x-node-id', String(closedNodeId));
    const res = await req;
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'UPDATE_REQUIRED', errorClass: 'update_required' });
    expect(mockRead.mock.calls.map(([args]) => args.path)).toEqual(['/api/recovery/node']);
  });

  it('lets the request through to a node that advertises it', async () => {
    mockRead.mockImplementation(echoing(descriptor('available', 'engine_registered')) as never);
    const res = await request(app)
      .get('/api/recovery/settings')
      .set('Authorization', authHeader)
      .set('x-node-id', String(closedNodeId));
    expect(res.body.code).not.toBe('UPDATE_REQUIRED');
    expect(res.status).not.toBe(409);
  });
});

describe('a directory capture and a path restore reach the owning node, or nothing does', () => {
  // A stand-in for the owning node: records every request the hub forwards and
  // answers it as accepted, so a forward is observed rather than inferred.
  let owner: import('http').Server;
  let ownerUrl: string;
  const received: Array<{ method: string; url: string; body: string }> = [];
  let ownerProxyNodeId: number;

  beforeAll(async () => {
    const http = await import('http');
    owner = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        received.push({ method: req.method ?? '', url: req.url ?? '', body });
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ operationId: 'op-owner', accepted: true }));
      });
    });
    await new Promise<void>((resolve) => owner.listen(0, '127.0.0.1', resolve));
    const address = owner.address() as import('net').AddressInfo;
    ownerUrl = `http://127.0.0.1:${address.port}`;
    ownerProxyNodeId = DatabaseService.getInstance().addNode({
      name: 'recovery-owner-proxy', type: 'remote', api_url: ownerUrl, api_token: 't', compose_dir: '/srv', is_default: false,
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => owner.close(() => resolve()));
  });

  const transports = [
    ['a direct-proxy node', () => ownerProxyNodeId],
    ['a Pilot node', () => pilotNodeId],
  ] as const;

  const routeTo = async (nodeId: number) => {
    if (nodeId !== pilotNodeId) return;
    const { PilotTunnelManager } = await import('../services/PilotTunnelManager');
    vi.spyOn(PilotTunnelManager.getInstance(), 'getLoopbackUrl').mockReturnValue(ownerUrl);
  };

  for (const [label, getId] of transports) {
    describe(label, () => {
      for (const [path, body, message] of [
        ['/api/recovery/storage/roots/points', { stackName: 'app', rootId: 'root-1' }, /directory a stack binds/],
        ['/api/recovery/points/pt-1/restore/path', { path: '/db/data.sqlite', targetVolumeName: 'restored' }, /one path of a recovery point/],
      ] as const) {
        it(`forwards POST ${path} with its body to the owning node when it advertises the capability`, async () => {
          received.length = 0;
          mockRead.mockImplementation(echoing({
            ...descriptor('available', 'engine_registered'),
            storageKinds: ['named_volume', 'bind_root'],
            restoreScopes: ['root', 'path'],
          }) as never);
          await routeTo(getId());
          const res = await request(app).post(path).set('Authorization', authHeader).set('x-node-id', String(getId())).send(body);
          expect(res.status, JSON.stringify(res.body)).toBe(202);
          expect(res.body).toMatchObject({ operationId: 'op-owner' });
          expect(received).toHaveLength(1);
          expect(received[0].method).toBe('POST');
          expect(received[0].url.split('?')[0]).toBe(path);
          expect(JSON.parse(received[0].body)).toMatchObject(body);
        });

        it(`answers POST ${path} with exactly 409 UPDATE_REQUIRED for an older node, and forwards nothing to it`, async () => {
          received.length = 0;
          mockRead.mockImplementation(echoing(legacyDescriptor()) as never);
          await routeTo(getId());
          const res = await request(app).post(path).set('Authorization', authHeader).set('x-node-id', String(getId())).send(body);
          expect(res.status).toBe(409);
          expect(res.body).toMatchObject({ code: 'UPDATE_REQUIRED', errorClass: 'update_required' });
          expect(res.body.error).toMatch(message);
          expect(received).toEqual([]);
        });
      }
    });
  }
});

describe('the hub preflight and a node without point reads', () => {
  it('advertises both point reads, so the field is not dead code', async () => {
    const res = await request(app).get('/api/recovery/node').set('Authorization', authHeader);
    expect(res.body.pointReads).toEqual(['list', 'download']);
  });

  it('answers 409 UPDATE_REQUIRED for a browse or a download on a node that never advertised it', async () => {
    const support = await import('../services/recovery/remoteSupport');
    const original = await import('../helpers/nodeProxyJson');
    vi.spyOn(original, 'readNodeProxyJson').mockImplementation(echoing(legacyDescriptor()) as never);
    for (const read of ['list', 'download'] as const) {
      support.resetRemoteRecoverySupportCacheForTests();
      expect(await support.preflightRecoveryRequest(1, undefined, read), read).toMatchObject({
        ok: false, httpStatus: 409, code: 'UPDATE_REQUIRED', errorClass: 'update_required',
      });
    }
    // The same node still takes every other recovery request.
    support.resetRemoteRecoverySupportCacheForTests();
    expect(await support.preflightRecoveryRequest(1)).toMatchObject({ ok: true });
  });

  it('lets a browse through to a node that advertises it, and answers an unreachable one as such', async () => {
    const support = await import('../services/recovery/remoteSupport');
    const original = await import('../helpers/nodeProxyJson');
    const spy = vi.spyOn(original, 'readNodeProxyJson').mockImplementation(echoing(descriptor('available', 'engine_registered')) as never);
    support.resetRemoteRecoverySupportCacheForTests();
    expect(await support.preflightRecoveryRequest(1, undefined, 'download')).toMatchObject({ ok: true });
    spy.mockReset();
    vi.spyOn(original, 'readNodeProxyJson').mockImplementation(async () => ({ kind: 'transport', detail: 'no route' }));
    support.resetRemoteRecoverySupportCacheForTests();
    expect(await support.preflightRecoveryRequest(1, undefined, 'list')).toMatchObject({
      ok: false, httpStatus: 503, errorClass: 'transport_unreachable',
    });
  });
});

describe('a node that cannot restore over an existing volume', () => {
  it('advertises staged_overwrite, so the field is not dead code', async () => {
    const res = await request(app).get('/api/recovery/node').set('Authorization', authHeader);
    expect(res.body.restoreModes).toEqual(['new_volume', 'staged_overwrite']);
  });

  it('refuses an overwrite with 409 UPDATE_REQUIRED when the node never advertised it', async () => {
    const remote = await import('../services/recovery/remoteSupport');
    remote.resetRemoteRecoverySupportCacheForTests();
    // This build, but a node that only ever learned the first restore shape.
    mockRead.mockImplementation(echoing({
      contractVersion: 1,
      volumeProtection: { capability: 'volume-protection-v1', version: 1, state: 'available', reason: 'engine_registered' },
      restoreModes: ['new_volume'],
    }));
    const refused = await remote.preflightRecoveryRequest(proxyNodeId, 'staged_overwrite');
    expect(refused).toMatchObject({
      ok: false, httpStatus: 409, code: 'UPDATE_REQUIRED', errorClass: 'update_required',
    });
    // The same node still serves a restore into a new volume.
    expect(await remote.preflightRecoveryRequest(proxyNodeId, 'new_volume')).toMatchObject({ ok: true });
    // And a request that names no mode is not narrowed by the list.
    expect(await remote.preflightRecoveryRequest(proxyNodeId)).toMatchObject({ ok: true });
    remote.resetRemoteRecoverySupportCacheForTests();
  });

  it('reads a node with no restore-mode field as new_volume only', async () => {
    const remote = await import('../services/recovery/remoteSupport');
    remote.resetRemoteRecoverySupportCacheForTests();
    mockRead.mockImplementation(echoing({
      contractVersion: 1,
      volumeProtection: { capability: 'volume-protection-v1', version: 1, state: 'available', reason: 'engine_registered' },
    }));
    const read = await remote.resolveRemoteRecoverySupport(proxyNodeId);
    expect(read.restoreModes).toEqual(['new_volume']);
    remote.resetRemoteRecoverySupportCacheForTests();
  });
});

describe('storage kinds and restore scopes', () => {
  it('advertises host directories and path restores from this build', async () => {
    const { RESTIC_STORAGE_KINDS } = await import('../services/recovery/restic/ResticEngine');
    expect(RESTIC_STORAGE_KINDS).toEqual(['named_volume', 'bind_root']);
    const res = await request(app).get('/api/recovery/node').set('Authorization', authHeader);
    expect(res.body.restoreScopes).toEqual(['root', 'path']);
  });

  it('reads a missing field as what an older node can do, drops names it does not know, and refuses a non-list', async () => {
    const parse = (extra: Record<string, unknown>) =>
      capability.parseRecoveryNodeDescriptor({ ...descriptor('available', 'engine_registered'), ...extra });
    const base = { ...descriptor('available', 'engine_registered') } as Record<string, unknown>;
    delete base.storageKinds;
    delete base.restoreScopes;
    expect(capability.parseRecoveryNodeDescriptor(base)).toMatchObject({ storageKinds: ['named_volume'], restoreScopes: ['root'] });
    expect(parse({ storageKinds: ['bind_root', 'object_store', 'bind_root'], restoreScopes: ['path', 'subtree'] }))
      .toMatchObject({ storageKinds: ['bind_root'], restoreScopes: ['path'] });
    expect(parse({ storageKinds: 'bind_root' })).toBeNull();
    expect(parse({ restoreScopes: { path: true } })).toBeNull();
  });

  it('names the two routes an older node lacks, and no other', async () => {
    const { requiredRecoveryScopeFor } = await import('../proxy/remoteNodeProxy');
    expect(requiredRecoveryScopeFor('POST', '/recovery/storage/roots/points')).toEqual({ storageKind: 'bind_root' });
    expect(requiredRecoveryScopeFor('post', '/recovery/storage/roots/points/')).toEqual({ storageKind: 'bind_root' });
    expect(requiredRecoveryScopeFor('POST', '/recovery/points/p1/restore/path')).toEqual({ restoreScope: 'path' });
    for (const [method, path] of [
      ['GET', '/recovery/storage/roots/points'],
      ['POST', '/recovery/storage/points'],
      ['POST', '/recovery/points/p1/restore'],
      ['POST', '/recovery/points/p1/restore/path/extra'],
      ['POST', '/recovery/storage/roots/points/x'],
    ] as const) {
      expect(requiredRecoveryScopeFor(method, path), `${method} ${path}`).toEqual({});
    }
  });

  it('refuses a directory capture or a path restore to a node that does not advertise it, and nothing else', async () => {
    const support = await import('../services/recovery/remoteSupport');
    const original = await import('../helpers/nodeProxyJson');
    vi.spyOn(original, 'readNodeProxyJson').mockImplementation(echoing(legacyDescriptor()) as never);
    support.resetRemoteRecoverySupportCacheForTests();
    expect(await support.preflightRecoveryRequest(1, undefined, undefined, { storageKind: 'bind_root' }))
      .toMatchObject({ ok: false, httpStatus: 409, errorClass: 'update_required' });
    support.resetRemoteRecoverySupportCacheForTests();
    expect(await support.preflightRecoveryRequest(1, undefined, undefined, { restoreScope: 'path' }))
      .toMatchObject({ ok: false, httpStatus: 409, errorClass: 'update_required' });
    support.resetRemoteRecoverySupportCacheForTests();
    expect(await support.preflightRecoveryRequest(1, undefined, undefined, { storageKind: 'named_volume', restoreScope: 'root' }))
      .toMatchObject({ ok: true });
  });
});
