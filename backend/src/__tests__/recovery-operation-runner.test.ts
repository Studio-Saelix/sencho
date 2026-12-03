/**
 * The operation runner: admission happens before the answer, and the work ends
 * the point before the operation.
 *
 * The engine is substituted here, so these tests are about the runner's own
 * decisions: which class an outcome gets, whether a repository-wide check result
 * reaches every point, whether a cancelled capture leaves a failed point and a
 * cancelled operation, and whether a restore only ever writes into the volume
 * this intent created.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'crypto';
import type Docker from 'dockerode';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import SelfIdentityService from '../services/SelfIdentityService';

const { renderVolumeNames, renderDisabledVolumeNames, renderProjectNames, renderUnrenderableAt, renderCalls } = vi.hoisted(() => ({
  renderVolumeNames: new Map<string, string[]>(),
  renderDisabledVolumeNames: new Map<string, string[]>(),
  renderProjectNames: new Map<string, string>(),
  renderUnrenderableAt: new Map<string, number>(),
  renderCalls: new Map<string, number>(),
}));

vi.mock('../services/ComposeService', () => ({
  ComposeService: {
    getInstance: () => ({
      renderConfig: async (stackName: string, opts?: { allProfiles?: boolean }) => {
        const call = (renderCalls.get(stackName) ?? 0) + 1;
        renderCalls.set(stackName, call);
        if (renderUnrenderableAt.get(stackName) === call) {
          return { rendered: null, stderr: 'temporary compose failure', timedOut: false };
        }
        const enabled = renderVolumeNames.get(stackName) ?? ['app_data'];
        const disabled = opts?.allProfiles ? renderDisabledVolumeNames.get(stackName) ?? [] : [];
        return {
          rendered: JSON.stringify({
            name: renderProjectNames.get(stackName) ?? stackName,
            services: { web: { name: 'web', image: 'nginx', storageMounts: [] } },
            networks: {},
            volumes: Object.fromEntries(
              [...enabled, ...disabled].map((name, index) => [
                `volume${index}`,
                { name, external: false, internal: false },
              ]),
            ),
          }),
          stderr: '',
          timedOut: false,
        };
      },
    }),
  },
}));

let tmpDir: string;
let runner: typeof import('../services/recovery/operationRunner');
let operations: typeof import('../services/recovery/operations');
let points: typeof import('../services/recovery/recoveryPoints');
let repositoryStore: typeof import('../services/recovery/repositories');
let identityStore: typeof import('../services/recovery/storageIdentity');
let intents: typeof import('../services/recovery/restoreIntents');
let recoveryDbModule: typeof import('../services/recovery/recoveryDb');
let DockerController: typeof import('../services/DockerController').default;
let CacheService: typeof import('../services/CacheService').CacheService;
let nodeId: number;

const ENGINE_KEY = 'docker-engine:runner-test';
const VOLUME = 'app_data';

interface FakeVolumeState {
  name: string;
  labels: Record<string, string>;
}

function fakeDocker(options: {
  volumes?: FakeVolumeState[];
  containers?: Array<{ Mounts?: Array<{ Type: string; Name: string }>; State?: string }>;
  createNoop?: boolean;
} = {}) {
  // Docker reports a stable CreatedAt for a volume; the generation token depends
  // on that stability, so the fake must not mint a new one per inspect.
  const createdAt = new Date().toISOString();
  const volumes = new Map((options.volumes ?? []).map((v) => [v.name, v]));
  const createdAtOf = new Map<string, string>();
  const removed: string[] = [];
  const created: string[] = [];
  const docker = {
    info: async () => ({ ID: 'engine-1' }),
    listVolumes: async () => ({
      Volumes: [...volumes.values()].map((v) => ({
        Name: v.name, Driver: 'local', Labels: v.labels, CreatedAt: createdAt,
      })),
    }),
    getVolume: (name: string) => ({
      inspect: async () => {
        const found = volumes.get(name);
        if (!found) throw Object.assign(new Error('no such volume'), { statusCode: 404 });
        return { Name: found.name, Driver: 'local', Labels: found.labels, CreatedAt: createdAtOf.get(name) ?? createdAt };
      },
      remove: async () => {
        if (!volumes.has(name)) throw Object.assign(new Error('no such volume'), { statusCode: 404 });
        volumes.delete(name);
        removed.push(name);
      },
    }),
    createVolume: async (spec: { Name: string; Labels?: Record<string, string> }) => {
      if (!options.createNoop && !volumes.has(spec.Name)) {
        created.push(spec.Name);
        volumes.set(spec.Name, { name: spec.Name, labels: spec.Labels ?? {} });
        // A volume made during the test is made now, however long the test has run:
        // a restore refuses a target older than its own intent.
        createdAtOf.set(spec.Name, new Date().toISOString());
      }
      return { Name: spec.Name };
    },
    listContainers: async () => options.containers ?? [],
    getImage: () => ({ inspect: async () => ({ Id: 'sha256:helper' }) }),
  } as unknown as Docker;
  return { docker, volumes, removed, created };
}

/** A helper runner that answers the generation probe and refuses anything else. */
function probeRunner(dev = 63, ino = 42) {
  return {
    run: async (spec: { profile: string; onStdoutLine?: (line: string) => void }) => {
      if (spec.profile === 'probe' && spec.onStdoutLine) {
        spec.onStdoutLine(JSON.stringify({ dev, ino, uid: 0, gid: 0, mode: 16877 }));
        return { exitCode: 0, stderrTail: '', aborted: false, killed: false };
      }
      if (spec.profile === 'unlock') {
        return { exitCode: 0, stderrTail: '', aborted: false, killed: false };
      }
      return { exitCode: 1, stderrTail: 'unexpected helper run', aborted: false, killed: false };
    },
    removeForeignEpochHelpers: async () => 0,
    countForeignEpochHelpers: async () => 0,
  } as unknown as import('../services/recovery/restic/helperRunner').RecoveryHelperRunner;
}

const REPOSITORY_FINGERPRINT = 'f'.repeat(32);

/**
 * A helper runner that answers `restic cat config` as the repository volume
 * would: a repository, an empty volume (exit 10), or a key that does not open it.
 */
function configRunner(answer: { exitCode: number; id?: string }) {
  const runs: string[] = [];
  const helper = {
    run: async (spec: { profile: string; onStdoutLine?: (line: string) => void }) => {
      runs.push(spec.profile);
      if (spec.profile === 'config' && answer.exitCode === 0 && spec.onStdoutLine) {
        spec.onStdoutLine(JSON.stringify({ version: 2, id: answer.id ?? REPOSITORY_FINGERPRINT }));
      }
      return { exitCode: answer.exitCode, stderrTail: '', aborted: false, killed: false };
    },
    removeForeignEpochHelpers: async () => 0,
    countForeignEpochHelpers: async () => 0,
  } as unknown as import('../services/recovery/restic/helperRunner').RecoveryHelperRunner;
  return { helper, runs };
}

function engineReturning(overrides: Partial<{
  createPoint: () => Promise<{ ok: true; evidence: unknown } | { ok: false; errorClass: string }>;
  verifyPoint: () => Promise<{ ok: true; evidence: { result: string } } | { ok: false; errorClass: string }>;
  restore: () => Promise<{ ok: true; evidence: unknown } | { ok: false; errorClass: string }>;
}>) {
  return {
    engineId: 'fake',
    contractVersion: 1 as const,
    storageKinds: ['named_volume'] as const,
    probe: async () => ({ engineId: 'fake', build: 'test', usable: true }),
    createPoint: overrides.createPoint ?? (async () => ({ ok: true as const, evidence: { snapshotId: 'snap-1', capture: { fileCount: 3, byteCount: 300, skippedCount: 0 }, exclusions: [], consistency: 'crash_consistent_stopped' } })),
    verifyPoint: overrides.verifyPoint ?? (async () => ({ ok: true as const, evidence: { result: 'verified' } })),
    restore: overrides.restore ?? (async () => ({ ok: true as const, evidence: { filesRestored: 4, bytesRestored: 400, verified: true } })),
  };
}

async function seedProtectableVolume(): Promise<{ storage: import('../services/recovery/types').StorageIdentity; repositoryId: string }> {
  const repository = repositoryStore.RecoveryRepositoryStore.getInstance().register({
    ownerNodeKey: ENGINE_KEY,
    kind: 'local_volume',
    locator: 'sencho-recovery-test-g1',
    failureDomain: 'same_failure_domain',
  });
  repositoryStore.RecoveryRepositoryStore.getInstance().storeSecret(repository.id, 'password-1');
  repositoryStore.RecoveryRepositoryStore.getInstance().setFingerprint(repository.id, 'f'.repeat(32));
  repositoryStore.RecoveryRepositoryStore.getInstance().setActive(repository.id);
  const storage = identityStore.StorageIdentityStore.getInstance().observe({
    ownerNodeKey: ENGINE_KEY,
    kind: 'named_volume',
    locator: VOLUME,
    generationToken: 'token-1',
    dependents: [{ stackName: 'stack-dir', serviceName: null }],
  });
  return { storage, repositoryId: repository.id };
}

/** The helper a case installs in place of the probe-only default, cleared before each case. */
let helperOverride: import('../services/recovery/restic/helperRunner').RecoveryHelperRunner | null = null;

function service() {
  const instance = runner.RecoveryEngineService.getInstance(nodeId);
  instance.setHelperRunnerForTests(helperOverride ?? probeRunner());
  return instance;
}

const allowAll = () => true;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  runner = await import('../services/recovery/operationRunner');
  operations = await import('../services/recovery/operations');
  points = await import('../services/recovery/recoveryPoints');
  repositoryStore = await import('../services/recovery/repositories');
  identityStore = await import('../services/recovery/storageIdentity');
  intents = await import('../services/recovery/restoreIntents');
  recoveryDbModule = await import('../services/recovery/recoveryDb');
  DockerController = (await import('../services/DockerController')).default;
  CacheService = (await import('../services/CacheService')).CacheService;
  const db = (await import('../services/DatabaseService')).DatabaseService.getInstance();
  nodeId = db.getDefaultNode()?.id ?? 1;
  // A stack directory exists so the dependent resolution has a name to check.
  const fs = await import('fs');
  const path = await import('path');
  fs.mkdirSync(path.join(process.env.COMPOSE_DIR as string, 'stack-dir'), { recursive: true });
  fs.writeFileSync(
    path.join(process.env.COMPOSE_DIR as string, 'stack-dir', 'docker-compose.yml'),
    'services:\n  web:\n    image: nginx\n',
  );
});

afterAll(async () => {
  await cleanupTestDb(tmpDir);
});

beforeEach(async () => {
  helperOverride = null;
  renderVolumeNames.clear();
  renderDisabledVolumeNames.clear();
  renderProjectNames.clear();
  renderUnrenderableAt.clear();
  renderCalls.clear();
  CacheService.getInstance().invalidateNamespace('project-name-map');
  // Let the previous case's background work finish before the tables are cleared:
  // a leaked operation would otherwise write into this case's rows.
  await runner.RecoveryEngineService.getInstance(nodeId).whenIdleForTests();
  runner.RecoveryEngineService.resetForTests();
  const db = recoveryDbModule.recoveryDb();
  for (const table of [
    'recovery_restore_intents', 'recovery_repository_checks', 'recovery_locks', 'recovery_operations',
    'recovery_point_verifications', 'recovery_points', 'recovery_repositories',
    'recovery_storage_dependents', 'recovery_storage_identities',
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.prepare("DELETE FROM system_state WHERE key = 'recovery_active_repository_id'").run();
});

function stubDocker(fake: ReturnType<typeof fakeDocker>) {
  // DockerController.getInstance() builds a new wrapper on every call, so the
  // stub has to live on the prototype to reach every caller.
  vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue(fake.docker);
  return fake;
}

describe('create point', () => {
  it('records a complete capture as succeeded and verifies the repository', async () => {
    const fake = stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    await seedProtectableVolume();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    const admitted = await service().admitCreatePoint({
      nodeId,
      volumeName: VOLUME,
      actor: 'alice',
      idempotencyKey: 'key-1',
      requestDigest: runner.sha256Digest(['create_point', VOLUME]),
      transport: 'local',
      authorize: allowAll,
    });
    expect(admitted.replayed).toBe(false);
    expect(admitted.operation.kind).toBe('create_point');
    expect(admitted.operation.actor).toBe('alice');

    await service().whenIdleForTests();

    const operation = operations.RecoveryOperationStore.getInstance().get(admitted.operation.id);
    expect(operation?.state).toBe('succeeded');
    const point = points.RecoveryPointStore.getInstance().findBySourceOperation(admitted.operation.id);
    expect(point).toMatchObject({ status: 'succeeded', consistency: 'crash_consistent_stopped' });
    expect(points.RecoveryPointStore.getInstance().listVerifications(point?.id ?? '')).toHaveLength(1);
    expect(fake.volumes.has(VOLUME)).toBe(true);
  });

  it('records a capture with skipped data as partial, and the operation with it', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    await seedProtectableVolume();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({
      createPoint: async () => ({
        ok: true as const,
        evidence: {
          snapshotId: 'snap-2',
          capture: { fileCount: 2, byteCount: 20, skippedCount: 1 },
          exclusions: [{ path: 'secret', reason: 'permission_denied' }],
          consistency: 'crash_consistent_live',
        },
      }),
    }) as never);
    service().markReadyForTests();

    const admitted = await service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-2',
      requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local', authorize: allowAll,
    });
    await service().whenIdleForTests();

    const point = points.RecoveryPointStore.getInstance().findBySourceOperation(admitted.operation.id);
    expect(point?.status).toBe('partial');
    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id)?.state).toBe('partial');
  });

  it('settles a cancelled capture as a failed point and a cancelled operation', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    await seedProtectableVolume();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({
      createPoint: async () => ({ ok: false as const, errorClass: 'interrupted' }),
    }) as never);
    service().markReadyForTests();

    const admitted = await service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-3',
      requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local', authorize: allowAll,
    });
    await service().whenIdleForTests();

    const point = points.RecoveryPointStore.getInstance().findBySourceOperation(admitted.operation.id);
    expect(point).toMatchObject({ status: 'failed', failureClass: 'interrupted' });
    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id)?.state).toBe('cancelled');
    // The locks are released: nothing is left for a reviewer to release.
    expect(operations.RecoveryOperationStore.getInstance().getLock('repository', repositoryStore.RecoveryRepositoryStore.getInstance().getActive()?.id ?? '')).toBeNull();
  });

  it('clears restic locks when a capture is cancelled', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    await seedProtectableVolume();
    const profiles: string[] = [];
    helperOverride = {
      run: async (spec: { profile: string; onStdoutLine?: (line: string) => void }) => {
        profiles.push(spec.profile);
        if (spec.profile === 'probe' && spec.onStdoutLine) {
          spec.onStdoutLine(JSON.stringify({ dev: 63, ino: 42, uid: 0, gid: 0, mode: 16877 }));
          return { exitCode: 0, stderrTail: '', aborted: false, killed: false };
        }
        return { exitCode: spec.profile === 'unlock' ? 0 : 1, stderrTail: '', aborted: false, killed: false };
      },
      removeForeignEpochHelpers: async () => 0,
      countForeignEpochHelpers: async () => 0,
    } as unknown as import('../services/recovery/restic/helperRunner').RecoveryHelperRunner;
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({
      createPoint: async () => ({ ok: false as const, errorClass: 'interrupted' }),
    }) as never);
    service().markReadyForTests();

    await service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-cancel-unlock',
      requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local', authorize: allowAll,
    });
    await service().whenIdleForTests();

    // The backup profile keeps restic's lock; an interrupted run must clear it
    // while Sencho still holds the repository lock.
    expect(profiles).toContain('unlock');
  });

  it('keeps a cancelled capture completion_unknown when restic unlock fails', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const seeded = await seedProtectableVolume();
    helperOverride = {
      run: async (spec: { profile: string; onStdoutLine?: (line: string) => void }) => {
        if (spec.profile === 'probe' && spec.onStdoutLine) {
          spec.onStdoutLine(JSON.stringify({ dev: 63, ino: 42, uid: 0, gid: 0, mode: 16877 }));
          return { exitCode: 0, stderrTail: '', aborted: false, killed: false };
        }
        return { exitCode: spec.profile === 'unlock' ? 1 : 0, stderrTail: '', aborted: false, killed: false };
      },
      removeForeignEpochHelpers: async () => 0,
      countForeignEpochHelpers: async () => 0,
    } as unknown as import('../services/recovery/restic/helperRunner').RecoveryHelperRunner;
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({
      createPoint: async () => ({ ok: false as const, errorClass: 'interrupted' }),
    }) as never);
    service().markReadyForTests();

    const admitted = await service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-cancel-unlock-fails',
      requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local', authorize: allowAll,
    });
    await service().whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id))
      .toMatchObject({ state: 'completion_unknown', errorClass: 'interrupted' });
    // The repository lock must stay reviewable instead of being released under a
    // restic lock that may still be held.
    expect(operations.RecoveryOperationStore.getInstance().getLock('repository', seeded.repositoryId)?.staleSince)
      .not.toBeNull();
  });

  it('fails the point when the storage generation changed during the capture', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    await seedProtectableVolume();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({
      createPoint: async () => ({ ok: false as const, errorClass: 'identity_unknown' }),
    }) as never);
    service().markReadyForTests();

    const admitted = await service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-4',
      requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local', authorize: allowAll,
    });
    await service().whenIdleForTests();

    expect(points.RecoveryPointStore.getInstance().findBySourceOperation(admitted.operation.id))
      .toMatchObject({ status: 'failed', failureClass: 'identity_unknown' });
    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id))
      .toMatchObject({ state: 'failed', errorClass: 'identity_unknown' });
  });

  it('keeps a failed capture completion_unknown when restic unlock fails', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const seeded = await seedProtectableVolume();
    helperOverride = {
      run: async (spec: { profile: string; onStdoutLine?: (line: string) => void }) => {
        if (spec.profile === 'probe' && spec.onStdoutLine) {
          spec.onStdoutLine(JSON.stringify({ dev: 63, ino: 42, uid: 0, gid: 0, mode: 16877 }));
          return { exitCode: 0, stderrTail: '', aborted: false, killed: false };
        }
        return { exitCode: spec.profile === 'unlock' ? 1 : 0, stderrTail: '', aborted: false, killed: false };
      },
      removeForeignEpochHelpers: async () => 0,
      countForeignEpochHelpers: async () => 0,
    } as unknown as import('../services/recovery/restic/helperRunner').RecoveryHelperRunner;
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({
      createPoint: async () => ({ ok: false as const, errorClass: 'identity_unknown' }),
    }) as never);
    service().markReadyForTests();

    const admitted = await service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-failed-unlock',
      requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local', authorize: allowAll,
    });
    await service().whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id))
      .toMatchObject({ state: 'completion_unknown', errorClass: 'interrupted' });
    expect(operations.RecoveryOperationStore.getInstance().getLock('repository', seeded.repositoryId)?.staleSince)
      .not.toBeNull();
  });

  it('refuses a second request while the storage lock is held, before answering 202', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const seeded = await seedProtectableVolume();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({
      // Held open until the test lets go, so the storage lock stays taken.
      createPoint: async () => {
        await held;
        return { ok: false as const, errorClass: 'interrupted' };
      },
    }) as never);
    service().markReadyForTests();

    const first = await service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-5',
      requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local', authorize: allowAll,
    });
    expect(first.operation.state).toBe('running');

    await expect(service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'bob', idempotencyKey: 'key-6',
      requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local', authorize: allowAll,
    })).rejects.toMatchObject({ errorClass: 'lock_held' });

    // A refused request leaves nothing behind: no operation row, so its key is
    // still free, and no lock the refused attempt took before the one that failed.
    const refusedRows = recoveryDbModule.recoveryDb()
      .prepare("SELECT COUNT(*) AS n FROM recovery_operations WHERE idempotency_key = 'key-6'")
      .get() as { n: number };
    expect(refusedRows.n).toBe(0);
    const heldLocks = recoveryDbModule.recoveryDb()
      .prepare('SELECT COUNT(*) AS n FROM recovery_locks WHERE owner_operation_id <> ?')
      .get(first.operation.id) as { n: number };
    expect(heldLocks.n).toBe(0);
    service().cancel(first.operation.id);
    release();
    await service().whenIdleForTests();
    expect(seeded.repositoryId).toBeTruthy();

    // The same key, sent again once the lock is free, runs. It is not answered
    // with a failure that never ran.
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    const retried = await service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'bob', idempotencyKey: 'key-6',
      requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local', authorize: allowAll,
    });
    expect(retried.replayed).toBe(false);
    await service().whenIdleForTests();
    expect(operations.RecoveryOperationStore.getInstance().get(retried.operation.id)?.state).toBe('succeeded');
  });

  it('refuses a capture on a repository lock a verify holds, and the retry of the same key runs', async () => {
    // The capture's storage lock is free, so the refusal comes from the second
    // lock it asks for. The first lock it took must not survive the refusal.
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const seeded = await seedProtectableVolume();
    const store = operations.RecoveryOperationStore.getInstance();
    const holder = store.start({
      idempotencyKey: 'holder', kind: 'verify_point', actor: 'alice', transport: 'local',
      requestDigest: runner.sha256Digest(['holder']),
    }).operation;
    store.markRunning(holder.id);
    store.acquireLock('repository', seeded.repositoryId, holder.id);
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    const request = {
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-two-locks',
      requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local' as const, authorize: allowAll,
    };
    await expect(service().admitCreatePoint(request)).rejects.toMatchObject({ errorClass: 'lock_held' });
    expect(store.getLock('storage', seeded.storage.storageKey)).toBeNull();
    expect(recoveryDbModule.recoveryDb().prepare('SELECT COUNT(*) AS n FROM recovery_points').get())
      .toEqual({ n: 0 });

    store.finish(holder.id, { state: 'succeeded' });
    const retried = await service().admitCreatePoint(request);
    expect(retried.replayed).toBe(false);
    await service().whenIdleForTests();
    expect(store.get(retried.operation.id)?.state).toBe('succeeded');
  });

  it('treats a replay with the same digest as the same operation and a different one as invalid', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    await seedProtectableVolume();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    const digest = runner.sha256Digest(['create_point', VOLUME]);
    const first = await service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-7',
      requestDigest: digest, transport: 'local', authorize: allowAll,
    });
    await service().whenIdleForTests();

    const replay = await service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-7',
      requestDigest: digest, transport: 'local', authorize: allowAll,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.operation.id).toBe(first.operation.id);

    await expect(service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-7',
      requestDigest: runner.sha256Digest(['create_point', 'other_volume']), transport: 'local', authorize: allowAll,
    })).rejects.toMatchObject({ errorClass: 'invalid_request' });
  });

  it('answers a replay after the volume was removed instead of refusing it', async () => {
    const fake = stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    await seedProtectableVolume();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    const digest = runner.sha256Digest(['create_point', VOLUME]);
    const first = await service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-gone',
      requestDigest: digest, transport: 'local', authorize: allowAll,
    });
    await service().whenIdleForTests();

    // The caller removed the volume after the capture the first request admitted.
    fake.volumes.delete(VOLUME);
    const replay = await service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-gone',
      requestDigest: digest, transport: 'local', authorize: allowAll,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.operation.id).toBe(first.operation.id);
  });
});

describe('a capture while an overwrite of the volume is open', () => {
  /** An overwrite of VOLUME at `phase`, with the operation it ended and the storage lock released, as a `partial` restore leaves them. */
  async function seedOpenOverwrite(
    seeded: Awaited<ReturnType<typeof seedProtectableVolume>>,
    phase: 'swapped' | 'committed' | 'rolled_back' | 'completion_unknown',
    fenceState: 'held' | 'released' | 'release_failed',
    volume = VOLUME,
  ) {
    const point = points.RecoveryPointStore.getInstance().begin({
      kind: 'root',
      storageId: seeded.storage.id,
      expectedGenerationToken: 'token-1',
      repositoryId: seeded.repositoryId,
      trigger: 'manual',
      actor: 'alice',
      sourceOperationId: 'op-src',
      sourceNodeKey: ENGINE_KEY,
      engineId: 'restic',
    });
    points.RecoveryPointStore.getInstance().finalize(point.id, {
      status: 'succeeded',
      evidence: {
        snapshotId: 'snap-1',
        capture: { fileCount: 3, byteCount: 300, skippedCount: 0 },
        exclusions: [],
        consistency: 'crash_consistent_live',
      },
    });
    const operationId = `op-restore-${phase}-${fenceState}-${volume}`;
    const db = recoveryDbModule.recoveryDb();
    db.prepare(`INSERT INTO recovery_operations (id, idempotency_key, kind, storage_id, point_id, actor, transport, state, error_class, process_epoch, created_at, updated_at)
      VALUES (?, ?, 'restore', ?, ?, 'alice', 'local', 'partial', 'cleanup_failed', 'old', 1, 1)`)
      .run(operationId, `key-${operationId}`, seeded.storage.id, point.id);
    const intent = intents.RestoreIntentStore.getInstance().recordOverwrite({
      operationId,
      pointId: point.id,
      targetVolume: volume,
      actor: 'alice',
      processEpoch: 'old',
      stagingVolume: 'sencho-recovery-stage-test',
      expectedGenerationToken: 'token-1',
    });
    db.prepare('UPDATE recovery_restore_intents SET phase = ?, fence_state = ? WHERE id = ?').run(phase, fenceState, intent.id);
    return intent;
  }

  const captureRequest = (key: string) => ({
    nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: key,
    requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local' as const, authorize: allowAll,
  });

  for (const [phase, fenceState] of [
    ['swapped', 'held'],
    ['swapped', 'released'],
    ['committed', 'held'],
    ['committed', 'release_failed'],
    ['rolled_back', 'release_failed'],
    ['completion_unknown', 'held'],
  ] as const) {
    it(`refuses a capture while a restore at ${phase} still has its fence ${fenceState}, and leaves nothing behind`, async () => {
      stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
      const seeded = await seedProtectableVolume();
      await seedOpenOverwrite(seeded, phase, fenceState);
      runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
      service().markReadyForTests();
      const pointsBefore = recoveryDbModule.recoveryDb().prepare('SELECT COUNT(*) AS n FROM recovery_points').get();
      const operationsBefore = recoveryDbModule.recoveryDb().prepare('SELECT COUNT(*) AS n FROM recovery_operations').get();

      await expect(service().admitCreatePoint(captureRequest('key-owed'))).rejects.toMatchObject({ errorClass: 'lock_held' });

      expect(recoveryDbModule.recoveryDb().prepare('SELECT COUNT(*) AS n FROM recovery_points').get()).toEqual(pointsBefore);
      expect(recoveryDbModule.recoveryDb().prepare('SELECT COUNT(*) AS n FROM recovery_operations').get()).toEqual(operationsBefore);
      expect(operations.RecoveryOperationStore.getInstance().getLock('storage', seeded.storage.storageKey)).toBeNull();
    });
  }

  it('captures once the restore has settled and its fence is released, with the same key', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const seeded = await seedProtectableVolume();
    const intent = await seedOpenOverwrite(seeded, 'swapped', 'held');
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();
    await expect(service().admitCreatePoint(captureRequest('key-after'))).rejects.toMatchObject({ errorClass: 'lock_held' });

    recoveryDbModule.recoveryDb().prepare("UPDATE recovery_restore_intents SET phase = 'committed', fence_state = 'released' WHERE id = ?").run(intent.id);
    const admitted = await service().admitCreatePoint(captureRequest('key-after'));
    expect(admitted.replayed).toBe(false);
    await service().whenIdleForTests();
    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id)?.state).toBe('succeeded');
  });

  it('still answers a replay of an earlier capture while a restore is open', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const seeded = await seedProtectableVolume();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();
    const first = await service().admitCreatePoint(captureRequest('key-replay'));
    await service().whenIdleForTests();
    await seedOpenOverwrite(seeded, 'swapped', 'released');

    const replay = await service().admitCreatePoint(captureRequest('key-replay'));
    expect(replay.replayed).toBe(true);
    expect(replay.operation.id).toBe(first.operation.id);
  });

  it('does not refuse a capture for a restore that settled and released its fence', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const seeded = await seedProtectableVolume();
    await seedOpenOverwrite(seeded, 'rolled_back', 'released');
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();
    const admitted = await service().admitCreatePoint(captureRequest('key-settled'));
    expect(admitted.replayed).toBe(false);
    await service().whenIdleForTests();
  });

  it('does not refuse a capture for an open restore of another volume', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const seeded = await seedProtectableVolume();
    await seedOpenOverwrite(seeded, 'swapped', 'held', 'other_volume');
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();
    const admitted = await service().admitCreatePoint(captureRequest('key-other'));
    expect(admitted.replayed).toBe(false);
    await service().whenIdleForTests();
  });
});

describe('repository provisioning', () => {
  const HELPER_PIN = 'SENCHO_RECOVERY_HELPER_IMAGE';
  let previousPin: string | undefined;

  beforeEach(() => {
    previousPin = process.env[HELPER_PIN];
    process.env[HELPER_PIN] = `sha256:${'b'.repeat(64)}`;
  });

  afterEach(() => {
    if (previousPin === undefined) delete process.env[HELPER_PIN];
    else process.env[HELPER_PIN] = previousPin;
  });

  it('a repeated request keeps the working repository instead of replacing it', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: 'sencho-recovery-test-g1', labels: {} }] }));
    const seeded = await seedProtectableVolume();
    helperOverride = configRunner({ exitCode: 0 }).helper;
    service().markReadyForTests();

    const again = await service().admitRepositoryInit({
      actor: 'alice',
      idempotencyKey: 'provision-again',
      replace: false,
      transport: 'local',
    });
    await service().whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(again.operation.id)?.state).toBe('succeeded');
    // The pointer did not move, and no second repository row was registered: a
    // new generation here would strand every point the old one holds.
    expect(repositoryStore.RecoveryRepositoryStore.getInstance().getActive()?.id).toBe(seeded.repositoryId);
    const rows = recoveryDbModule.recoveryDb().prepare('SELECT id FROM recovery_repositories').all();
    expect(rows).toHaveLength(1);
  });

  it('a failed replace retry continues the half-built generation', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: 'sencho-recovery-test-g1', labels: {} }] }));
    await seedProtectableVolume();
    helperOverride = configRunner({ exitCode: 0 }).helper;
    service().markReadyForTests();
    // The failed attempt registered g2 before it could make it active.
    const halfBuilt = repositoryStore.RecoveryRepositoryStore.getInstance().register({
      ownerNodeKey: ENGINE_KEY,
      kind: 'local_volume',
      locator: 'sencho-recovery-test-g2',
      failureDomain: 'same_failure_domain',
    });
    const localRepository = await import('../services/recovery/localRepository');
    const provision = vi.spyOn(localRepository.RepositoryProvisioner.prototype, 'provision')
      .mockImplementation(async () => ({ repository: halfBuilt, created: false }));
    try {
      await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'replace-half-built', replace: true, transport: 'local',
      });
      await service().whenIdleForTests();
      expect(provision.mock.calls[0][1]).toMatchObject({ generation: 2 });
    } finally {
      provision.mockRestore();
    }
  });

  it('records a successful provision as succeeded when the health refresh fails', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: 'sencho-recovery-test-g1', labels: {} }] }));
    await seedProtectableVolume();
    helperOverride = configRunner({ exitCode: 0 }).helper;
    service().markReadyForTests();
    const localRepository = await import('../services/recovery/localRepository');
    const provision = vi.spyOn(localRepository.RepositoryProvisioner.prototype, 'provision')
      .mockImplementation(async () => {
        const replacement = repositoryStore.RecoveryRepositoryStore.getInstance().register({
          ownerNodeKey: ENGINE_KEY,
          kind: 'local_volume',
          locator: 'sencho-recovery-test-g2',
          failureDomain: 'same_failure_domain',
        });
        repositoryStore.RecoveryRepositoryStore.getInstance().setFingerprint(replacement.id, 'd'.repeat(32));
        repositoryStore.RecoveryRepositoryStore.getInstance().setActive(replacement.id);
        return { repository: replacement, created: true };
      });
    const health = vi.spyOn(
      service() as unknown as { refreshHealthDeep: (operationId: string) => Promise<void> },
      'refreshHealthDeep',
    ).mockRejectedValue(new Error('health read failed'));
    try {
      const admitted = await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'replace-health-fails', replace: true, transport: 'local',
      });
      await service().whenIdleForTests();
      expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id)?.state).toBe('succeeded');
    } finally {
      provision.mockRestore();
      health.mockRestore();
    }
  });

  describe('a plain provision succeeds only for a repository that opens', () => {
    const LOCATOR = 'sencho-recovery-test-g1';

    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function plainProvision(
      key: string,
      options: { volumes?: FakeVolumeState[]; answer: { exitCode: number; id?: string } },
    ) {
      stubDocker(fakeDocker({ volumes: options.volumes ?? [{ name: LOCATOR, labels: {} }] }));
      const seeded = await seedProtectableVolume();
      const helper = configRunner(options.answer);
      helperOverride = helper.helper;
      service().markReadyForTests();
      const admitted = await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: key, replace: false, transport: 'local',
      });
      await service().whenIdleForTests();
      const stored = operations.RecoveryOperationStore.getInstance().get(admitted.operation.id);
      return { stored, helper, seeded };
    }

    it('answers failed repository_unavailable when the volume holds no repository, and says why in the node health', async () => {
      const { stored, seeded } = await plainProvision('plain-empty', { answer: { exitCode: 10 } });
      expect(stored).toMatchObject({ state: 'failed', errorClass: 'repository_unavailable' });
      expect(service().health()).toEqual({ state: 'unavailable', reason: 'repository_not_initialized' });
      // Nothing was repaired: the same repository stays active, with no second row.
      expect(repositoryStore.RecoveryRepositoryStore.getInstance().getActive()?.id).toBe(seeded.repositoryId);
      expect(recoveryDbModule.recoveryDb().prepare('SELECT id FROM recovery_repositories').all()).toHaveLength(1);
    });

    it('answers failed repository_unavailable when the volume is gone, without starting a helper that would recreate it', async () => {
      const { stored, helper } = await plainProvision('plain-removed', { volumes: [], answer: { exitCode: 0 } });
      expect(stored).toMatchObject({ state: 'failed', errorClass: 'repository_unavailable' });
      expect(helper.runs).toEqual([]);
      expect(service().health()).toEqual({ state: 'unavailable', reason: 'repository_unavailable' });
    });

    it('answers failed repository_unavailable when the volume opens with this key but holds a different repository id', async () => {
      const { stored } = await plainProvision('plain-other', { answer: { exitCode: 0, id: 'a'.repeat(32) } });
      expect(stored).toMatchObject({ state: 'failed', errorClass: 'repository_unavailable' });
      expect(service().health()).toEqual({ state: 'unavailable', reason: 'repository_unavailable' });
    });

    it('answers failed repository_key_unavailable when the stored key does not open the repository', async () => {
      const { stored } = await plainProvision('plain-key', { answer: { exitCode: 12 } });
      expect(stored).toMatchObject({ state: 'failed', errorClass: 'repository_key_unavailable' });
    });

    it('answers failed capability_unavailable when no helper image is pinned', async () => {
      delete process.env[HELPER_PIN];
      const { stored, helper } = await plainProvision('plain-no-helper', { answer: { exitCode: 0 } });
      expect(stored).toMatchObject({ state: 'failed', errorClass: 'capability_unavailable' });
      expect(helper.runs).toEqual([]);
    });

    it('clears an earlier unavailable health once the repository opens again', async () => {
      const first = await plainProvision('plain-empty-first', { answer: { exitCode: 10 } });
      expect(first.stored?.state).toBe('failed');
      const helper = configRunner({ exitCode: 0 });
      helperOverride = helper.helper;
      const again = await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'plain-opens-now', replace: false, transport: 'local',
      });
      await service().whenIdleForTests();
      expect(operations.RecoveryOperationStore.getInstance().get(again.operation.id)?.state).toBe('succeeded');
      expect(service().health()).toEqual({ state: 'available' });
    });

    it('does not record a repeated key twice and runs one helper', async () => {
      stubDocker(fakeDocker({ volumes: [{ name: LOCATOR, labels: {} }] }));
      await seedProtectableVolume();
      const helper = configRunner({ exitCode: 0 });
      helperOverride = helper.helper;
      service().markReadyForTests();
      const request = { actor: 'alice', idempotencyKey: 'plain-twice', replace: false, transport: 'local' as const };
      const first = await service().admitRepositoryInit(request);
      await service().whenIdleForTests();
      const second = await service().admitRepositoryInit(request);
      await service().whenIdleForTests();
      expect(second).toMatchObject({ replayed: true });
      expect(second.operation.id).toBe(first.operation.id);
      expect(helper.runs).toEqual(['config']);
    });

    it('pulls the pinned helper image when it is missing, then confirms', async () => {
      process.env[HELPER_PIN] = `registry.example/helper@sha256:${'c'.repeat(64)}`;
      const fake = fakeDocker({ volumes: [{ name: LOCATOR, labels: {} }] });
      let pulled = false;
      const base = fake.docker as unknown as Record<string, unknown>;
      base.getImage = () => ({
        inspect: async () => {
          if (!pulled) throw Object.assign(new Error('no such image'), { statusCode: 404 });
          return { Id: 'sha256:helper' };
        },
      });
      base.pull = (_ref: string, cb: (err: Error | null, stream: unknown) => void) => cb(null, {});
      base.modem = { followProgress: (_stream: unknown, done: (err: Error | null) => void) => { pulled = true; done(null); } };
      stubDocker(fake);
      await seedProtectableVolume();
      helperOverride = configRunner({ exitCode: 0 }).helper;
      const registerHelper = vi.spyOn(SelfIdentityService.getInstance(), 'registerRecoveryImage');
      service().markReadyForTests();
      const admitted = await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'plain-pulls', replace: false, transport: 'local',
      });
      await service().whenIdleForTests();
      expect(pulled).toBe(true);
      // A digest pull leaves the image untagged and a prune would remove it, so
      // the confirm path registers what it just pulled.
      expect(registerHelper).toHaveBeenCalledWith('sha256:helper');
      expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id)?.state).toBe('succeeded');
    });

    it('answers failed capability_unavailable when the helper image is missing and cannot be pulled', async () => {
      // An image id cannot be pulled, so a missing one on this pin is a failed pull.
      const fake = fakeDocker({ volumes: [{ name: LOCATOR, labels: {} }] });
      (fake.docker as unknown as Record<string, unknown>).getImage = () => ({
        inspect: async () => { throw Object.assign(new Error('no such image'), { statusCode: 404 }); },
      });
      stubDocker(fake);
      await seedProtectableVolume();
      const helper = configRunner({ exitCode: 0 });
      helperOverride = helper.helper;
      service().markReadyForTests();
      const admitted = await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'plain-no-pull', replace: false, transport: 'local',
      });
      await service().whenIdleForTests();
      expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id))
        .toMatchObject({ state: 'failed', errorClass: 'capability_unavailable' });
      expect(helper.runs).toEqual([]);
      expect(service().health()).toEqual({ state: 'unavailable', reason: 'helper_unavailable' });
    });

    it('records nothing about the repository when the read is aborted', async () => {
      stubDocker(fakeDocker({ volumes: [{ name: LOCATOR, labels: {} }] }));
      await seedProtectableVolume();
      helperOverride = {
        run: async () => ({ exitCode: null, stderrTail: '', aborted: true, killed: false }),
        removeForeignEpochHelpers: async () => 0,
        countForeignEpochHelpers: async () => 0,
      } as unknown as import('../services/recovery/restic/helperRunner').RecoveryHelperRunner;
      service().markReadyForTests();
      const admitted = await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'plain-aborted', replace: false, transport: 'local',
      });
      await service().whenIdleForTests();
      expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id))
        .toMatchObject({ state: 'failed', errorClass: 'interrupted' });
      expect(service().health()).toEqual({ state: 'available' });
    });

    it('ends failed, and marks the node unavailable, when the daemon errors while checking the volume', async () => {
      const fake = fakeDocker({ volumes: [{ name: LOCATOR, labels: {} }] });
      (fake.docker as unknown as Record<string, unknown>).getVolume = () => ({
        inspect: async () => { throw Object.assign(new Error('daemon unreachable'), { statusCode: 500 }); },
      });
      stubDocker(fake);
      await seedProtectableVolume();
      helperOverride = configRunner({ exitCode: 0 }).helper;
      service().markReadyForTests();
      const admitted = await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'plain-daemon-error', replace: false, transport: 'local',
      });
      await service().whenIdleForTests();
      expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id)?.state).toBe('failed');
      expect(service().health()).toEqual({ state: 'unavailable', reason: 'repository_unavailable' });
    });

    describe.each(['before the helper runs', 'while the helper reads'] as const)(
      'when a replace moves the active repository %s', (when) => {
        it('refuses with lock_held and leaves the node health alone', async () => {
          stubDocker(fakeDocker({ volumes: [{ name: LOCATOR, labels: {} }] }));
          await seedProtectableVolume();
          const moveActive = (): void => {
            const store = repositoryStore.RecoveryRepositoryStore.getInstance();
            const replacement = store.register({
              ownerNodeKey: ENGINE_KEY, kind: 'local_volume', locator: 'sencho-recovery-test-g2', failureDomain: 'same_failure_domain',
            });
            store.storeSecret(replacement.id, 'password-2');
            store.setFingerprint(replacement.id, 'e'.repeat(32));
            store.setActive(replacement.id);
          };
          helperOverride = {
            // The old repository answers empty, which would mark the node unavailable.
            run: async () => {
              if (when === 'while the helper reads') moveActive();
              return { exitCode: 10, stderrTail: '', aborted: false, killed: false };
            },
            removeForeignEpochHelpers: async () => 0,
            countForeignEpochHelpers: async () => 0,
          } as unknown as import('../services/recovery/restic/helperRunner').RecoveryHelperRunner;
          service().markReadyForTests();
          const admitted = await service().admitRepositoryInit({
            actor: 'alice', idempotencyKey: `plain-races-replace-${when}`, replace: false, transport: 'local',
          });
          if (when === 'before the helper runs') moveActive();
          await service().whenIdleForTests();
          expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id))
            .toMatchObject({ state: 'failed', errorClass: 'lock_held' });
          expect(service().health()).toEqual({ state: 'available' });
        });
      },
    );

    it('still resumes a repository a crash left without a fingerprint, under the repository lock', async () => {
      const localRepository = await import('../services/recovery/localRepository');
      stubDocker(fakeDocker({ volumes: [{ name: LOCATOR, labels: {} }] }));
      const store = repositoryStore.RecoveryRepositoryStore.getInstance();
      const half = store.register({
        ownerNodeKey: ENGINE_KEY, kind: 'local_volume', locator: LOCATOR, failureDomain: 'same_failure_domain',
      });
      store.storeSecret(half.id, 'password-1');
      store.setActive(half.id);
      const helper = configRunner({ exitCode: 0 });
      helperOverride = helper.helper;
      const spy = vi.spyOn(localRepository.RepositoryProvisioner.prototype, 'provision')
        .mockImplementation(async (deps) => {
          deps.acquireLock?.(half.id);
          return { repository: half, created: false };
        });
      service().markReadyForTests();
      const admitted = await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'plain-resume', replace: false, transport: 'local',
      });
      await service().whenIdleForTests();
      expect(spy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ replace: false, generation: 1 }));
      // The confirm path did not run: it is the only one that reads the config here.
      expect(helper.runs).toEqual([]);
      expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id)?.state).toBe('succeeded');
    });

    it('a replace still repairs the empty volume', async () => {
      const localRepository = await import('../services/recovery/localRepository');
      stubDocker(fakeDocker({ volumes: [{ name: LOCATOR, labels: {} }] }));
      await seedProtectableVolume();
      service().markReadyForTests();
      const spy = vi.spyOn(localRepository.RepositoryProvisioner.prototype, 'provision')
        .mockResolvedValue({ repository: repositoryStore.RecoveryRepositoryStore.getInstance().getActive()!, created: true });
      const replaced = await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'replace-empty', replace: true, transport: 'local',
      });
      await service().whenIdleForTests();
      expect(spy).toHaveBeenCalledOnce();
      expect(operations.RecoveryOperationStore.getInstance().get(replaced.operation.id)?.state).toBe('succeeded');
    });
  });

  describe('provisioning is serialized with the work that uses the repository', () => {
    const HELPER_ENV = 'SENCHO_RECOVERY_HELPER_IMAGE';
    let previousHelperEnv: string | undefined;

    beforeEach(() => {
      previousHelperEnv = process.env[HELPER_ENV];
      process.env[HELPER_ENV] = `sha256:${'b'.repeat(64)}`;
    });

    afterEach(() => {
      if (previousHelperEnv === undefined) delete process.env[HELPER_ENV];
      else process.env[HELPER_ENV] = previousHelperEnv;
      vi.restoreAllMocks();
    });

    function holdActiveRepository(repositoryId: string, kind: 'create_point' | 'verify_point' | 'restore'): () => void {
      const store = operations.RecoveryOperationStore.getInstance();
      const holder = store.start({
        idempotencyKey: `holder-${kind}`, kind, actor: 'alice', transport: 'local',
        requestDigest: runner.sha256Digest(['holder', kind]),
      }).operation;
      store.markRunning(holder.id);
      store.acquireLock('repository', repositoryId, holder.id);
      return () => { store.finish(holder.id, { state: 'succeeded' }); };
    }

    async function stubProvisioner(gate: Promise<void>) {
      const localRepository = await import('../services/recovery/localRepository');
      const spy = vi.spyOn(localRepository.RepositoryProvisioner.prototype, 'provision')
        .mockImplementation(async (deps) => {
          await gate;
          const registered = repositoryStore.RecoveryRepositoryStore.getInstance().register({
            ownerNodeKey: ENGINE_KEY, kind: 'local_volume', locator: 'sencho-recovery-test-g2',
            failureDomain: 'same_failure_domain',
          });
          deps.acquireLock?.(registered.id);
          repositoryStore.RecoveryRepositoryStore.getInstance().setFingerprint(registered.id, 'e'.repeat(32));
          repositoryStore.RecoveryRepositoryStore.getInstance().setActive(registered.id);
          return { repository: registered, created: true };
        });
      return spy;
    }

    for (const kind of ['create_point', 'verify_point', 'restore'] as const) {
      it(`refuses a replace while a ${kind} holds the repository, records nothing, and runs the same key afterwards`, async () => {
        stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
        const seeded = await seedProtectableVolume();
        service().markReadyForTests();
        const release = holdActiveRepository(seeded.repositoryId, kind);
        // Provisioning is stubbed so a replace that is wrongly admitted ends, instead of building a volume.
        await stubProvisioner(Promise.resolve());
        const request = { actor: 'alice', idempotencyKey: `replace-during-${kind}`, replace: true, transport: 'local' as const };

        await expect(service().admitRepositoryInit(request)).rejects.toMatchObject({ errorClass: 'lock_held' });
        expect(recoveryDbModule.recoveryDb()
          .prepare('SELECT COUNT(*) AS n FROM recovery_operations WHERE idempotency_key = ?')
          .get(request.idempotencyKey)).toEqual({ n: 0 });
        expect(repositoryStore.RecoveryRepositoryStore.getInstance().getActive()?.id).toBe(seeded.repositoryId);

        release();
        const retried = await service().admitRepositoryInit(request);
        expect(retried.replayed).toBe(false);
        await service().whenIdleForTests();
        expect(operations.RecoveryOperationStore.getInstance().get(retried.operation.id)?.state).toBe('succeeded');
      });
    }

    it('keeps the capture and a second replace out while a replace is running, then lets the capture in', async () => {
      stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
      const seeded = await seedProtectableVolume();
      runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
      service().markReadyForTests();
      let open: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      await stubProvisioner(gate);

      const replace = await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'replace-1', replace: true, transport: 'local',
      });
      expect(replace.operation.state).toBe('running');
      expect(operations.RecoveryOperationStore.getInstance().getLock('repository', seeded.repositoryId)?.ownerOperationId)
        .toBe(replace.operation.id);

      const captureRequest = {
        nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'capture-during-replace',
        requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local' as const, authorize: allowAll,
      };
      try {
        await expect(service().admitCreatePoint(captureRequest)).rejects.toMatchObject({ errorClass: 'lock_held' });
        await expect(service().admitRepositoryInit({
          actor: 'alice', idempotencyKey: 'replace-2', replace: true, transport: 'local',
        })).rejects.toMatchObject({ errorClass: 'lock_held' });
        expect(recoveryDbModule.recoveryDb()
          .prepare("SELECT COUNT(*) AS n FROM recovery_operations WHERE idempotency_key IN ('capture-during-replace', 'replace-2')")
          .get()).toEqual({ n: 0 });
        // The refused capture took no storage lock, so the volume is free for the retry.
        expect(operations.RecoveryOperationStore.getInstance().getLock('storage', seeded.storage.storageKey)).toBeNull();
      } finally {
        open();
      }
      await service().whenIdleForTests();
      expect(operations.RecoveryOperationStore.getInstance().get(replace.operation.id)?.state).toBe('succeeded');

      const retried = await service().admitCreatePoint(captureRequest);
      expect(retried.replayed).toBe(false);
      await service().whenIdleForTests();
      expect(operations.RecoveryOperationStore.getInstance().get(retried.operation.id)?.state).toBe('succeeded');
      // The capture ran against the repository the replace made, not the one it replaced.
      const newest = repositoryStore.RecoveryRepositoryStore.getInstance().getActive();
      expect(newest?.id).not.toBe(seeded.repositoryId);
      const point = recoveryDbModule.recoveryDb().prepare('SELECT repository_id FROM recovery_points').get() as { repository_id: string };
      expect(point.repository_id).toBe(newest?.id);
    });

    it('refuses a capture whose repository was replaced while the request was being checked', async () => {
      stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
      const seeded = await seedProtectableVolume();
      runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
      service().markReadyForTests();

      // A replace finishing is simulated inside the capture's own authorization
      // step, which runs between reading the repository and taking its lock: the
      // active pointer moves to a new repository.
      const request = {
        nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'capture-across-replace',
        requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local' as const,
        authorize: () => {
          const store = operations.RecoveryOperationStore.getInstance();
          const replaced = repositoryStore.RecoveryRepositoryStore.getInstance().register({
            ownerNodeKey: ENGINE_KEY, kind: 'local_volume', locator: 'sencho-recovery-test-g2',
            failureDomain: 'same_failure_domain',
          });
          repositoryStore.RecoveryRepositoryStore.getInstance().setActive(replaced.id);
          expect(store.getLock('repository', seeded.repositoryId)).toBeNull();
          return true;
        },
      };
      await expect(service().admitCreatePoint(request)).rejects.toMatchObject({ errorClass: 'lock_held' });
      expect(recoveryDbModule.recoveryDb().prepare('SELECT COUNT(*) AS n FROM recovery_points').get()).toEqual({ n: 0 });
      expect(recoveryDbModule.recoveryDb().prepare('SELECT COUNT(*) AS n FROM recovery_operations').get()).toEqual({ n: 0 });
    });

    it('answers repository_replaced to a restore whose repository was replaced while the request was being checked', async () => {
      stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
      const seeded = await seedProtectableVolume();
      const point = points.RecoveryPointStore.getInstance().begin({
        kind: 'root', storageId: seeded.storage.id, expectedGenerationToken: 'token-1',
        repositoryId: seeded.repositoryId, trigger: 'manual', actor: 'alice', sourceOperationId: 'op-x',
        sourceNodeKey: ENGINE_KEY, engineId: 'restic',
      });
      points.RecoveryPointStore.getInstance().finalize(point.id, {
        status: 'succeeded',
        evidence: { snapshotId: 'snap-x', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
      });
      runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
      service().markReadyForTests();

      const request = {
        nodeId, pointId: point.id, targetVolumeName: 'across_replace', actor: 'alice', idempotencyKey: 'restore-across-replace',
        requestDigest: runner.sha256Digest(['restore', point.id, 'across_replace', 'new_volume']),
        transport: 'local' as const, authorizeCrossStack: allowAll,
        authorize: () => {
          const replaced = repositoryStore.RecoveryRepositoryStore.getInstance().register({
            ownerNodeKey: ENGINE_KEY, kind: 'local_volume', locator: 'sencho-recovery-test-g2',
            failureDomain: 'same_failure_domain',
          });
          repositoryStore.RecoveryRepositoryStore.getInstance().setActive(replaced.id);
          return true;
        },
      };
      await expect(service().admitRestore(request)).rejects.toMatchObject({
        errorClass: 'repository_unavailable', reason: 'repository_replaced',
      });
      expect(recoveryDbModule.recoveryDb().prepare('SELECT COUNT(*) AS n FROM recovery_restore_intents').get()).toEqual({ n: 0 });
    });

    it('refuses a verify and a restore while a replace is running, and runs them once it ends', async () => {
      stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
      const seeded = await seedProtectableVolume();
      const point = points.RecoveryPointStore.getInstance().begin({
        kind: 'root', storageId: seeded.storage.id, expectedGenerationToken: 'token-1',
        repositoryId: seeded.repositoryId, trigger: 'manual', actor: 'alice', sourceOperationId: 'op-y',
        sourceNodeKey: ENGINE_KEY, engineId: 'restic',
      });
      points.RecoveryPointStore.getInstance().finalize(point.id, {
        status: 'succeeded',
        evidence: { snapshotId: 'snap-y', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
      });
      runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
      service().markReadyForTests();
      let open: () => void = () => undefined;
      await stubProvisioner(new Promise<void>((resolve) => { open = resolve; }));
      const replace = await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'replace-vs-verify', replace: true, transport: 'local',
      });

      const verifyRequest = {
        nodeId, pointId: point.id, actor: 'alice', idempotencyKey: 'verify-during-replace',
        requestDigest: runner.sha256Digest(['verify_point', point.id, 'engine_check_metadata']),
        transport: 'local' as const, method: 'engine_check_metadata' as const, authorize: allowAll,
      };
      const restoreRequest = {
        nodeId, pointId: point.id, targetVolumeName: 'during_replace', actor: 'alice', idempotencyKey: 'restore-during-replace',
        requestDigest: runner.sha256Digest(['restore', point.id, 'during_replace', 'new_volume']),
        transport: 'local' as const, authorize: allowAll, authorizeCrossStack: allowAll,
      };
      try {
        await expect(service().admitVerify(verifyRequest)).rejects.toMatchObject({ errorClass: 'lock_held' });
        await expect(service().admitRestore(restoreRequest)).rejects.toMatchObject({ errorClass: 'lock_held' });
        expect(recoveryDbModule.recoveryDb()
          .prepare("SELECT COUNT(*) AS n FROM recovery_operations WHERE idempotency_key IN ('verify-during-replace', 'restore-during-replace')")
          .get()).toEqual({ n: 0 });
        expect(recoveryDbModule.recoveryDb().prepare('SELECT COUNT(*) AS n FROM recovery_restore_intents').get()).toEqual({ n: 0 });
      } finally {
        open();
      }
      await service().whenIdleForTests();
      expect(operations.RecoveryOperationStore.getInstance().get(replace.operation.id)?.state).toBe('succeeded');

      // The point is in the repository the replace moved past, so a restore of it
      // is refused as replaced, and a verify of it runs against its own repository.
      await expect(service().admitRestore(restoreRequest)).rejects.toMatchObject({ reason: 'repository_replaced' });
      const verified = await service().admitVerify(verifyRequest);
      expect(verified.replayed).toBe(false);
      await service().whenIdleForTests();
      expect(operations.RecoveryOperationStore.getInstance().get(verified.operation.id)?.state).toBe('succeeded');
    });

    it('answers a repeated replace key with the replace that is running, not with lock_held', async () => {
      stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
      await seedProtectableVolume();
      service().markReadyForTests();
      let open: () => void = () => undefined;
      await stubProvisioner(new Promise<void>((resolve) => { open = resolve; }));
      const request = { actor: 'alice', idempotencyKey: 'replace-twice', replace: true, transport: 'local' as const };
      const first = await service().admitRepositoryInit(request);
      try {
        const again = await service().admitRepositoryInit(request);
        expect(again.replayed).toBe(true);
        expect(again.operation.id).toBe(first.operation.id);
        expect(recoveryDbModule.recoveryDb()
          .prepare("SELECT COUNT(*) AS n FROM recovery_operations WHERE kind = 'repository_init'")
          .get()).toEqual({ n: 1 });
      } finally {
        open();
      }
      await service().whenIdleForTests();
    });

    it('releases the active repository when a replace fails, so a capture is admitted afterwards', async () => {
      stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
      const seeded = await seedProtectableVolume();
      runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
      service().markReadyForTests();
      const localRepository = await import('../services/recovery/localRepository');
      vi.spyOn(localRepository.RepositoryProvisioner.prototype, 'provision')
        .mockRejectedValue(new Error('volume could not be created'));

      const replace = await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'replace-fails', replace: true, transport: 'local',
      });
      expect(operations.RecoveryOperationStore.getInstance().getLock('repository', seeded.repositoryId)?.ownerOperationId)
        .toBe(replace.operation.id);
      await service().whenIdleForTests();

      expect(operations.RecoveryOperationStore.getInstance().get(replace.operation.id)?.state).toBe('failed');
      expect(operations.RecoveryOperationStore.getInstance().getLock('repository', seeded.repositoryId)).toBeNull();
      expect(repositoryStore.RecoveryRepositoryStore.getInstance().getActive()?.id).toBe(seeded.repositoryId);
      const captured = await service().admitCreatePoint({
        nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'capture-after-failed-replace',
        requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local', authorize: allowAll,
      });
      await service().whenIdleForTests();
      expect(operations.RecoveryOperationStore.getInstance().get(captured.operation.id)?.state).toBe('succeeded');
    });

    it('refuses a replace as stale while an interrupted operation still holds the active repository', async () => {
      stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
      const seeded = await seedProtectableVolume();
      service().markReadyForTests();
      await stubProvisioner(Promise.resolve());
      recoveryDbModule.recoveryDb().prepare(`
        INSERT INTO recovery_operations (id, idempotency_key, kind, state, actor, transport, process_epoch, created_at, updated_at)
        VALUES ('dead-op', 'dead-key', 'create_point', 'completion_unknown', 'alice', 'local', 'dead-epoch', 1, 1)
      `).run();
      recoveryDbModule.recoveryDb().prepare(`
        INSERT INTO recovery_locks (scope, resource_key, owner_operation_id, process_epoch, acquired_at, stale_since)
        VALUES ('repository', ?, 'dead-op', 'dead-epoch', 1, 2)
      `).run(seeded.repositoryId);

      await expect(service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'replace-vs-stale', replace: true, transport: 'local',
      })).rejects.toMatchObject({ errorClass: 'lock_stale' });
      expect(recoveryDbModule.recoveryDb()
        .prepare("SELECT COUNT(*) AS n FROM recovery_operations WHERE idempotency_key = 'replace-vs-stale'")
        .get()).toEqual({ n: 0 });
    });

    it('lets a repeated provision confirm the working repository while a capture holds it', async () => {
      stubDocker(fakeDocker({ volumes: [{ name: 'sencho-recovery-test-g1', labels: {} }] }));
      const seeded = await seedProtectableVolume();
      const helper = configRunner({ exitCode: 0 });
      helperOverride = helper.helper;
      service().markReadyForTests();
      holdActiveRepository(seeded.repositoryId, 'create_point');

      const again = await service().admitRepositoryInit({
        actor: 'alice', idempotencyKey: 'provision-during-capture', replace: false, transport: 'local',
      });
      await service().whenIdleForTests();
      // It opened the repository beside the capture, not only read the row.
      expect(helper.runs).toEqual(['config']);
      expect(operations.RecoveryOperationStore.getInstance().get(again.operation.id)?.state).toBe('succeeded');
    });
  });

  it('names the generation it resumes, and only a replacement moves past it', async () => {
    const { generationOfLocator, repositoryVolumeName } = await import('../services/recovery/localRepository');
    const name = repositoryVolumeName('authority', 'docker-engine:x', 3);
    expect(generationOfLocator(name)).toBe(3);
    expect(generationOfLocator('some-other-volume')).toBeNull();
  });
});

describe('verify', () => {
  it('answers a replay after the point changed state instead of refusing it', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const seeded = await seedProtectableVolume();
    const store = points.RecoveryPointStore.getInstance();
    const point = store.begin({
      kind: 'root',
      storageId: seeded.storage.id,
      expectedGenerationToken: 'token-1',
      repositoryId: seeded.repositoryId,
      trigger: 'manual',
      actor: 'alice',
      sourceOperationId: 'op-verify-replay',
      sourceNodeKey: ENGINE_KEY,
      engineId: 'restic',
    });
    store.finalize(point.id, {
      status: 'succeeded',
      evidence: { snapshotId: 'snap-replay', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
    });
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    const request = {
      nodeId,
      pointId: point.id,
      actor: 'alice',
      idempotencyKey: 'verify-replay',
      requestDigest: runner.sha256Digest(['verify_point', point.id, 'engine_check_metadata']),
      transport: 'local' as const,
      method: 'engine_check_metadata' as const,
      authorize: allowAll,
    };
    const first = await service().admitVerify(request);
    await service().whenIdleForTests();

    // The point is gone before the retry: re-reading it would refuse the request
    // the first attempt already admitted and ran.
    recoveryDbModule.recoveryDb().prepare('DELETE FROM recovery_points WHERE id = ?').run(point.id);
    const replay = await service().admitVerify(request);
    expect(replay.replayed).toBe(true);
    expect(replay.operation.id).toBe(first.operation.id);
  });

  it('records a repository-wide result on every point of the repository', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const seeded = await seedProtectableVolume();
    const store = points.RecoveryPointStore.getInstance();
    const makePoint = (id: string): void => {
      const point = store.begin({
        kind: 'root',
        storageId: seeded.storage.id,
        expectedGenerationToken: 'token-1',
        repositoryId: seeded.repositoryId,
        trigger: 'manual',
        actor: 'alice',
        sourceOperationId: `op-${id}`,
        sourceNodeKey: ENGINE_KEY,
        engineId: 'restic',
      });
      store.finalize(point.id, {
        status: 'succeeded',
        evidence: { snapshotId: id, capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
      });
    };
    makePoint('snap-a');
    makePoint('snap-b');
    const target = store.listForStorage(seeded.storage.id)[0];

    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({
      verifyPoint: async () => ({ ok: true as const, evidence: { result: 'mismatch' } }),
    }) as never);
    service().markReadyForTests();

    const admitted = await service().admitVerify({
      nodeId,
      pointId: target.id,
      actor: 'alice',
      idempotencyKey: 'verify-1',
      requestDigest: runner.sha256Digest(['verify_point', target.id]),
      transport: 'local',
      method: 'engine_check_metadata',
      authorize: allowAll,
    });
    await service().whenIdleForTests();

    // The check ran; what it found is "not intact", and the operation says so.
    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id))
      .toMatchObject({ state: 'failed', errorClass: 'integrity_mismatch' });
    // Both points carry the mismatch, not just the one the operation named.
    for (const point of store.listForStorage(seeded.storage.id)) {
      expect(store.listVerifications(point.id).map((v) => v.result)).toEqual(['mismatch']);
    }
    expect(store.latestRepositoryCheck(seeded.repositoryId)).toMatchObject({ result: 'mismatch' });
  });
});

describe('restore', () => {
  async function seedPoint(): Promise<{ pointId: string; repositoryId: string }> {
    const seeded = await seedProtectableVolume();
    const store = points.RecoveryPointStore.getInstance();
    const point = store.begin({
      kind: 'root',
      storageId: seeded.storage.id,
      expectedGenerationToken: 'token-1',
      repositoryId: seeded.repositoryId,
      trigger: 'manual',
      actor: 'alice',
      sourceOperationId: 'op-source',
      sourceNodeKey: ENGINE_KEY,
      engineId: 'restic',
    });
    store.finalize(point.id, {
      status: 'succeeded',
      evidence: { snapshotId: 'snap-r', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
    });
    return { pointId: point.id, repositoryId: seeded.repositoryId };
  }

  it('refuses a point whose snapshot id is only whitespace', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const seeded = await seedProtectableVolume();
    const pointId = randomUUID();
    const db = recoveryDbModule.recoveryDb();
    const now = Date.now();
    db.prepare(`
      INSERT INTO recovery_points
        (id, schema_version, storage_id, storage_generation, kind, path_scope, repository_id,
         snapshot_id, status, consistency, capture_json, exclusions_json, trigger_kind, actor,
         source_operation_id, source_node_key, engine_id, capability_version, started_at,
         completed_at, failure_class)
      VALUES (?, 1, ?, ?, 'root', NULL, ?, '   ', 'succeeded', 'unknown', ?, '[]', 'manual', 'alice',
              ?, ?, 'restic', 1, ?, ?, NULL)
    `).run(
      pointId,
      seeded.storage.id,
      seeded.storage.generation,
      seeded.repositoryId,
      JSON.stringify({ fileCount: 1, byteCount: 1, skippedCount: 0 }),
      'op-blank-snapshot',
      ENGINE_KEY,
      now - 60_000,
      now,
    );
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    await expect(service().admitRestore({
      nodeId,
      pointId,
      targetVolumeName: 'blank_target',
      actor: 'alice',
      idempotencyKey: 'restore-blank-snapshot',
      requestDigest: runner.sha256Digest(['restore', pointId, 'blank_target', 'new_volume']),
      transport: 'local',
      authorize: allowAll,
      authorizeCrossStack: allowAll,
    })).rejects.toMatchObject({ errorClass: 'invalid_request' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM recovery_operations WHERE idempotency_key = ?')
      .get('restore-blank-snapshot')).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM recovery_restore_intents').get()).toEqual({ n: 0 });
  });

  it('writes only into the volume this intent created, and commits it', async () => {
    const fake = stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const { pointId } = await seedPoint();
    let intentAtEngineCall: string | null = null;
    let createdBeforeEngine = false;
    runner.RecoveryEngineService.setEngineFactoryForTests(({ operationId }) => engineReturning({
      restore: async () => {
        const intent = intents.RestoreIntentStore.getInstance().getByOperation(operationId);
        intentAtEngineCall = intent?.phase ?? null;
        createdBeforeEngine = [...fake.volumes.keys()].includes('restored_data');
        return { ok: true as const, evidence: { filesRestored: 4, bytesRestored: 400, verified: true } };
      },
    }) as never);
    service().markReadyForTests();

    const admitted = await service().admitRestore({
      nodeId,
      pointId,
      targetVolumeName: 'restored_data',
      actor: 'alice',
      idempotencyKey: 'restore-1',
      requestDigest: runner.sha256Digest(['restore', pointId, 'restored_data', 'new_volume']),
      transport: 'local',
      authorize: allowAll,
      authorizeCrossStack: allowAll,
    });
    await service().whenIdleForTests();

    // The intent existed, and was staging, before the engine moved a byte; and the
    // target volume existed with this intent's label.
    expect(intentAtEngineCall).toBe('staging');
    expect(createdBeforeEngine).toBe(true);
    expect(fake.volumes.get('restored_data')?.labels).toEqual({
      'dev.sencho.recovery.restore-intent': intents.RestoreIntentStore.getInstance().getByOperation(admitted.operation.id)?.id,
    });
    expect(intents.RestoreIntentStore.getInstance().getByOperation(admitted.operation.id))
      .toMatchObject({ phase: 'committed', verified: true, filesRestored: 4 });
    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id)?.state).toBe('succeeded');
  });

  it('requires the target stack\'s access for a name that matches its Compose project', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const { pointId } = await seedPoint();
    // The stack directory is `stack-dir`, but Compose names its volumes after the
    // project, so a target called `stack-dir_data` is still that stack's namespace.
    const fs = await import('fs');
    const path = await import('path');
    fs.mkdirSync(path.join(process.env.COMPOSE_DIR as string, 'renamed'), { recursive: true });
    fs.writeFileSync(
      path.join(process.env.COMPOSE_DIR as string, 'renamed', 'docker-compose.yml'),
      'name: stack-dir\nservices:\n  web:\n    image: nginx\n',
    );
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    await expect(service().admitRestore({
      nodeId,
      pointId,
      targetVolumeName: 'stack-dir_data',
      actor: 'mallory',
      idempotencyKey: 'restore-cross',
      requestDigest: runner.sha256Digest(['restore', pointId, 'stack-dir_data', 'new_volume']),
      transport: 'local',
      authorize: allowAll,
      authorizeCrossStack: () => false,
    })).rejects.toMatchObject({ errorClass: 'permission_denied' });
  });

  it('refuses one of Sencho\'s own volumes as a restore target', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const { pointId } = await seedPoint();
    SelfIdentityService.getInstance().registerRecoveryVolume('sencho_data');
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    await expect(service().admitRestore({
      nodeId,
      pointId,
      targetVolumeName: 'sencho_data',
      actor: 'alice',
      idempotencyKey: 'restore-own',
      requestDigest: runner.sha256Digest(['restore', pointId, 'sencho_data', 'new_volume']),
      transport: 'local',
      authorize: allowAll,
      authorizeCrossStack: allowAll,
    })).rejects.toMatchObject({ errorClass: 'invalid_request' });
  });

  it('requires the target stack\'s access for an uppercase directory\'s normalized project', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const { pointId } = await seedPoint();
    // Compose lowercases a directory-derived project name: MyApp runs as myapp.
    const fs = await import('fs');
    const path = await import('path');
    fs.mkdirSync(path.join(process.env.COMPOSE_DIR as string, 'MyApp'), { recursive: true });
    fs.writeFileSync(
      path.join(process.env.COMPOSE_DIR as string, 'MyApp', 'docker-compose.yml'),
      'services:\n  web:\n    image: nginx\n',
    );
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    await expect(service().admitRestore({
      nodeId,
      pointId,
      targetVolumeName: 'myapp_data',
      actor: 'mallory',
      idempotencyKey: 'restore-uppercase',
      requestDigest: runner.sha256Digest(['restore', pointId, 'myapp_data', 'new_volume']),
      transport: 'local',
      authorize: allowAll,
      authorizeCrossStack: () => false,
    })).rejects.toMatchObject({ errorClass: 'permission_denied' });
  });

  it('requires the target stack\'s access for a volume the stack declares by name', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const { pointId } = await seedPoint();
    const fs = await import('fs');
    const path = await import('path');
    fs.mkdirSync(path.join(process.env.COMPOSE_DIR as string, 'declared-stack'), { recursive: true });
    fs.writeFileSync(
      path.join(process.env.COMPOSE_DIR as string, 'declared-stack', 'docker-compose.yml'),
      'services:\n  web:\n    image: nginx\n',
    );
    // The rendered model resolves the top-level volume name outside the project prefix.
    renderVolumeNames.set('declared-stack', ['shared-data']);
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    await expect(service().admitRestore({
      nodeId,
      pointId,
      targetVolumeName: 'shared-data',
      actor: 'mallory',
      idempotencyKey: 'restore-declared',
      requestDigest: runner.sha256Digest(['restore', pointId, 'shared-data', 'new_volume']),
      transport: 'local',
      authorize: allowAll,
      authorizeCrossStack: () => false,
    })).rejects.toMatchObject({ errorClass: 'permission_denied' });
  });

  it('uses the effective project name resolved by the rendered model', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const { pointId } = await seedPoint();
    const fs = await import('fs');
    const path = await import('path');
    fs.mkdirSync(path.join(process.env.COMPOSE_DIR as string, 'effective-stack'), { recursive: true });
    fs.writeFileSync(
      path.join(process.env.COMPOSE_DIR as string, 'effective-stack', 'docker-compose.yml'),
      'services:\n  web:\n    image: nginx\n',
    );
    // The project name comes from an override or interpolation, not the root file.
    renderProjectNames.set('effective-stack', 'interpolated-project');
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    await expect(service().admitRestore({
      nodeId,
      pointId,
      targetVolumeName: 'interpolated-project_data',
      actor: 'mallory',
      idempotencyKey: 'restore-effective-project',
      requestDigest: runner.sha256Digest(['restore', pointId, 'interpolated-project_data', 'new_volume']),
      transport: 'local',
      authorize: allowAll,
      authorizeCrossStack: () => false,
    })).rejects.toMatchObject({ errorClass: 'permission_denied' });
  });

  it('requires every owner of a shared declared volume name', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const { pointId } = await seedPoint();
    const fs = await import('fs');
    const path = await import('path');
    for (const stackName of ['a-first', 'b-second']) {
      fs.mkdirSync(path.join(process.env.COMPOSE_DIR as string, stackName), { recursive: true });
      fs.writeFileSync(
        path.join(process.env.COMPOSE_DIR as string, stackName, 'docker-compose.yml'),
        'services:\n  web:\n    image: nginx\n',
      );
      renderVolumeNames.set(stackName, ['shared-target']);
    }
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    await expect(service().admitRestore({
      nodeId,
      pointId,
      targetVolumeName: 'shared-target',
      actor: 'mallory',
      idempotencyKey: 'restore-shared-volume',
      requestDigest: runner.sha256Digest(['restore', pointId, 'shared-target', 'new_volume']),
      transport: 'local',
      authorize: allowAll,
      authorizeCrossStack: (stackName) => stackName !== 'a-first',
    })).rejects.toMatchObject({ errorClass: 'permission_denied' });
  });

  it('requires the target stack\'s access for a volume declared only in a disabled profile', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const { pointId } = await seedPoint();
    const fs = await import('fs');
    const path = await import('path');
    fs.mkdirSync(path.join(process.env.COMPOSE_DIR as string, 'profile-stack'), { recursive: true });
    fs.writeFileSync(
      path.join(process.env.COMPOSE_DIR as string, 'profile-stack', 'docker-compose.yml'),
      'services:\n  web:\n    image: nginx\n',
    );
    renderDisabledVolumeNames.set('profile-stack', ['profile-only-target']);
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    await expect(service().admitRestore({
      nodeId,
      pointId,
      targetVolumeName: 'profile-only-target',
      actor: 'mallory',
      idempotencyKey: 'restore-disabled-profile',
      requestDigest: runner.sha256Digest(['restore', pointId, 'profile-only-target', 'new_volume']),
      transport: 'local',
      authorize: allowAll,
      authorizeCrossStack: () => false,
    })).rejects.toMatchObject({ errorClass: 'permission_denied' });
  });

  it('requires node-wide access when a stack model cannot be established for the target', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const { pointId } = await seedPoint();
    const fs = await import('fs');
    const path = await import('path');
    fs.mkdirSync(path.join(process.env.COMPOSE_DIR as string, 'fragile-stack'), { recursive: true });
    fs.writeFileSync(
      path.join(process.env.COMPOSE_DIR as string, 'fragile-stack', 'docker-compose.yml'),
      'services:\n  web:\n    image: nginx\n',
    );
    // The source check renders this stack successfully; the later target check does not.
    renderUnrenderableAt.set('fragile-stack', 2);
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    await expect(service().admitRestore({
      nodeId,
      pointId,
      targetVolumeName: 'fresh_target',
      actor: 'mallory',
      idempotencyKey: 'restore-unrenderable-target',
      requestDigest: runner.sha256Digest(['restore', pointId, 'fresh_target', 'new_volume']),
      transport: 'local',
      authorize: (context) => context.storageKey !== null,
      authorizeCrossStack: allowAll,
    })).rejects.toMatchObject({ errorClass: 'permission_denied' });
  });

  it('aborts without touching a target it did not create', async () => {
    // createVolume is a no-op, so the name belongs to a volume with no label.
    const fake = stubDocker(fakeDocker({
      volumes: [{ name: VOLUME, labels: {} }, { name: 'someone_elses', labels: {} }],
      createNoop: true,
    }));
    const { pointId } = await seedPoint();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    const admitted = await service().admitRestore({
      nodeId,
      pointId,
      targetVolumeName: 'someone_elses',
      actor: 'alice',
      idempotencyKey: 'restore-2',
      requestDigest: runner.sha256Digest(['restore', pointId, 'someone_elses', 'new_volume']),
      transport: 'local',
      authorize: allowAll,
      authorizeCrossStack: allowAll,
    });
    await service().whenIdleForTests();

    expect(fake.removed).toEqual([]);
    expect(fake.volumes.has('someone_elses')).toBe(true);
    expect(intents.RestoreIntentStore.getInstance().getByOperation(admitted.operation.id)?.phase).toBe('rolled_back');
    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id)?.state).toBe('failed');
  });

  it('removes its own target after a failed restore, and only when nothing uses it', async () => {
    const fake = stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const { pointId } = await seedPoint();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({
      restore: async () => ({ ok: false as const, errorClass: 'node_error' }),
    }) as never);
    service().markReadyForTests();

    const admitted = await service().admitRestore({
      nodeId,
      pointId,
      targetVolumeName: 'failed_target',
      actor: 'alice',
      idempotencyKey: 'restore-3',
      requestDigest: runner.sha256Digest(['restore', pointId, 'failed_target', 'new_volume']),
      transport: 'local',
      authorize: allowAll,
      authorizeCrossStack: allowAll,
    });
    await service().whenIdleForTests();

    expect(fake.removed).toEqual(['failed_target']);
    expect(intents.RestoreIntentStore.getInstance().getByOperation(admitted.operation.id)?.phase).toBe('rolled_back');
    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id))
      .toMatchObject({ state: 'failed', errorClass: 'node_error' });
  });

  it('reports an extended-attribute-only restore as partial and keeps the volume', async () => {
    const fake = stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const { pointId } = await seedPoint();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({
      restore: async () => ({
        ok: true as const,
        evidence: { filesRestored: 2, bytesRestored: 20, verified: false, xattrWarnings: 3 },
      }),
    }) as never);
    service().markReadyForTests();

    const admitted = await service().admitRestore({
      nodeId,
      pointId,
      targetVolumeName: 'partial_target',
      actor: 'alice',
      idempotencyKey: 'restore-4',
      requestDigest: runner.sha256Digest(['restore', pointId, 'partial_target', 'new_volume']),
      transport: 'local',
      authorize: allowAll,
      authorizeCrossStack: allowAll,
    });
    await service().whenIdleForTests();

    expect(fake.removed).toEqual([]);
    expect(fake.volumes.has('partial_target')).toBe(true);
    expect(intents.RestoreIntentStore.getInstance().getByOperation(admitted.operation.id))
      .toMatchObject({ phase: 'committed', xattrWarnings: 3 });
    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id))
      .toMatchObject({ state: 'partial', errorClass: 'attributes_not_restored' });
  });
});

describe('a point whose volume no longer exists', () => {
  // `docker compose down -v` and a prune remove the volume; the point is what is
  // left, and every action on it has to work without the live volume.
  async function seedOrphanPoint(): Promise<{ pointId: string; storage: import('../services/recovery/types').StorageIdentity; repositoryId: string }> {
    const seeded = await seedProtectableVolume();
    const store = points.RecoveryPointStore.getInstance();
    const point = store.begin({
      kind: 'root',
      storageId: seeded.storage.id,
      expectedGenerationToken: 'token-1',
      repositoryId: seeded.repositoryId,
      trigger: 'manual',
      actor: 'alice',
      sourceOperationId: 'op-orphan',
      sourceNodeKey: ENGINE_KEY,
      engineId: 'restic',
    });
    store.finalize(point.id, {
      status: 'succeeded',
      evidence: { snapshotId: 'snap-o', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
    });
    return { pointId: point.id, storage: seeded.storage, repositoryId: seeded.repositoryId };
  }

  it('restores to a new volume', async () => {
    const fake = stubDocker(fakeDocker({ volumes: [] }));
    const { pointId } = await seedOrphanPoint();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    const admitted = await service().admitRestore({
      nodeId, pointId, targetVolumeName: 'rescued_data', actor: 'alice', idempotencyKey: 'orphan-restore',
      requestDigest: runner.sha256Digest(['restore', pointId, 'rescued_data', 'new_volume']),
      transport: 'local', authorize: allowAll, authorizeCrossStack: allowAll,
    });
    await service().whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id)?.state).toBe('succeeded');
    expect(fake.volumes.has('rescued_data')).toBe(true);
  });

  it('verifies', async () => {
    stubDocker(fakeDocker({ volumes: [] }));
    const { pointId } = await seedOrphanPoint();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    const admitted = await service().admitVerify({
      nodeId, pointId, actor: 'alice', idempotencyKey: 'orphan-verify',
      requestDigest: runner.sha256Digest(['verify_point', pointId, 'engine_check_metadata']),
      transport: 'local', method: 'engine_check_metadata', authorize: allowAll,
    });
    await service().whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id)?.state).toBe('succeeded');
  });

  it('still checks access against the stacks recorded for the volume', async () => {
    stubDocker(fakeDocker({ volumes: [] }));
    const { pointId, storage } = await seedOrphanPoint();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();
    const seen: Array<{ storageKey: string | null; stacks: string[] }> = [];

    await expect(service().admitRestore({
      nodeId, pointId, targetVolumeName: 'rescued_data', actor: 'mallory', idempotencyKey: 'orphan-denied',
      requestDigest: runner.sha256Digest(['restore', pointId, 'rescued_data', 'new_volume']),
      transport: 'local',
      authorize: (context) => {
        seen.push({ storageKey: context.storageKey, stacks: context.dependents.map((d) => d.stackName) });
        return false;
      },
      authorizeCrossStack: allowAll,
    })).rejects.toMatchObject({ errorClass: 'permission_denied' });
    // The recorded dependent is part of the decision even though no container or
    // volume label names it any more.
    expect(seen).toHaveLength(1);
    expect(seen[0].storageKey).toBe(storage.storageKey);
    expect(seen[0].stacks).toContain('stack-dir');
    expect(recoveryDbModule.recoveryDb().prepare('SELECT COUNT(*) AS n FROM recovery_operations').get())
      .toEqual({ n: 0 });
  });
});

describe('refused admissions can be retried with the same key', () => {
  async function seedVerifiablePoint(): Promise<{ pointId: string; repositoryId: string }> {
    const seeded = await seedProtectableVolume();
    const store = points.RecoveryPointStore.getInstance();
    const point = store.begin({
      kind: 'root', storageId: seeded.storage.id, expectedGenerationToken: 'token-1',
      repositoryId: seeded.repositoryId, trigger: 'manual', actor: 'alice', sourceOperationId: 'op-retry',
      sourceNodeKey: ENGINE_KEY, engineId: 'restic',
    });
    store.finalize(point.id, {
      status: 'succeeded',
      evidence: { snapshotId: 'snap-retry', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
    });
    return { pointId: point.id, repositoryId: seeded.repositoryId };
  }

  function holdRepository(repositoryId: string): () => void {
    const store = operations.RecoveryOperationStore.getInstance();
    const holder = store.start({
      idempotencyKey: `holder-${repositoryId}`, kind: 'verify_point', actor: 'alice', transport: 'local',
      requestDigest: runner.sha256Digest(['holder']),
    }).operation;
    store.markRunning(holder.id);
    store.acquireLock('repository', repositoryId, holder.id);
    return () => { store.finish(holder.id, { state: 'succeeded' }); };
  }

  it('for a verify', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const { pointId, repositoryId } = await seedVerifiablePoint();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();
    const release = holdRepository(repositoryId);
    const request = {
      nodeId, pointId, actor: 'alice', idempotencyKey: 'verify-retry',
      requestDigest: runner.sha256Digest(['verify_point', pointId, 'engine_check_metadata']),
      transport: 'local' as const, method: 'engine_check_metadata' as const, authorize: allowAll,
    };

    await expect(service().admitVerify(request)).rejects.toMatchObject({ errorClass: 'lock_held' });
    expect(operations.RecoveryOperationStore.getInstance().findReplay({
      idempotencyKey: 'verify-retry', kind: 'verify_point', actor: 'alice', transport: 'local',
      requestDigest: request.requestDigest, pointId,
    })).toBeNull();

    release();
    const retried = await service().admitVerify(request);
    expect(retried.replayed).toBe(false);
    await service().whenIdleForTests();
    expect(operations.RecoveryOperationStore.getInstance().get(retried.operation.id)?.state).toBe('succeeded');
  });

  it('for a restore', async () => {
    const fake = stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const { pointId, repositoryId } = await seedVerifiablePoint();
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();
    const release = holdRepository(repositoryId);
    const request = {
      nodeId, pointId, targetVolumeName: 'retry_target', actor: 'alice', idempotencyKey: 'restore-retry',
      requestDigest: runner.sha256Digest(['restore', pointId, 'retry_target', 'new_volume']),
      transport: 'local' as const, authorize: allowAll, authorizeCrossStack: allowAll,
    };

    await expect(service().admitRestore(request)).rejects.toMatchObject({ errorClass: 'lock_held' });
    // No intent was left behind to block the retry as a second live restore into
    // the same target, and no target volume was created.
    expect(recoveryDbModule.recoveryDb().prepare('SELECT COUNT(*) AS n FROM recovery_restore_intents').get())
      .toEqual({ n: 0 });
    expect(fake.created).toEqual([]);

    release();
    const retried = await service().admitRestore(request);
    expect(retried.replayed).toBe(false);
    await service().whenIdleForTests();
    expect(operations.RecoveryOperationStore.getInstance().get(retried.operation.id)?.state).toBe('succeeded');
    expect(fake.volumes.has('retry_target')).toBe(true);
  });
});

describe('restore target creation', () => {
  // A name the daemon rejects is the caller's; a socket proxy forbidding volume
  // creation is a missing capability; anything else is the node failing.
  it.each([
    [400, 'invalid_request'],
    [403, 'capability_unavailable'],
    [404, 'capability_unavailable'],
    [500, 'node_error'],
    [undefined, 'node_error'],
  ] as const)('reads a daemon answer of %s when creating the target as %s', async (statusCode, errorClass) => {
    const fake = stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    fake.docker.createVolume = (async () => {
      throw Object.assign(new Error('create failed'), statusCode === undefined ? {} : { statusCode });
    }) as never;
    const seeded = await seedProtectableVolume();
    const store = points.RecoveryPointStore.getInstance();
    const point = store.begin({
      kind: 'root', storageId: seeded.storage.id, expectedGenerationToken: 'token-1',
      repositoryId: seeded.repositoryId, trigger: 'manual', actor: 'alice', sourceOperationId: 'op-name',
      sourceNodeKey: ENGINE_KEY, engineId: 'restic',
    });
    store.finalize(point.id, {
      status: 'succeeded',
      evidence: { snapshotId: 'snap-name', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
    });
    runner.RecoveryEngineService.setEngineFactoryForTests(() => engineReturning({}) as never);
    service().markReadyForTests();

    const admitted = await service().admitRestore({
      nodeId, pointId: point.id, targetVolumeName: 'name_the_daemon_rejects', actor: 'alice', idempotencyKey: 'restore-name',
      requestDigest: runner.sha256Digest(['restore', point.id, 'name_the_daemon_rejects', 'new_volume']),
      transport: 'local', authorize: allowAll, authorizeCrossStack: allowAll,
    });
    await service().whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(admitted.operation.id))
      .toMatchObject({ state: 'failed', errorClass });
  });
});

describe('admission refusals that say what is missing', () => {
  it('answers a capture on a node with no repository as not provisioned, not unreachable', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    service().markReadyForTests();

    await expect(service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-none',
      requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local', authorize: allowAll,
    })).rejects.toMatchObject({
      errorClass: 'capability_unavailable',
      reason: 'repository_not_initialized',
    });
  });

  it('answers a restore of a point in a replaced repository as replaced, not unreachable', async () => {
    stubDocker(fakeDocker({ volumes: [{ name: VOLUME, labels: {} }] }));
    const seeded = await seedProtectableVolume();
    const store = points.RecoveryPointStore.getInstance();
    const point = store.begin({
      kind: 'root', storageId: seeded.storage.id, expectedGenerationToken: 'token-1',
      repositoryId: seeded.repositoryId, trigger: 'manual', actor: 'alice', sourceOperationId: 'op-old',
      sourceNodeKey: ENGINE_KEY, engineId: 'restic',
    });
    store.finalize(point.id, {
      status: 'succeeded',
      evidence: { snapshotId: 'snap-old', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
    });
    const repositories = repositoryStore.RecoveryRepositoryStore.getInstance();
    const replacement = repositories.register({
      ownerNodeKey: ENGINE_KEY, kind: 'local_volume', locator: 'sencho-recovery-test-g2',
      failureDomain: 'same_failure_domain',
    });
    repositories.storeSecret(replacement.id, 'password-2');
    repositories.setFingerprint(replacement.id, 'e'.repeat(32));
    repositories.setActive(replacement.id);
    service().markReadyForTests();

    await expect(service().admitRestore({
      nodeId, pointId: point.id, targetVolumeName: 'from_old', actor: 'alice', idempotencyKey: 'restore-old',
      requestDigest: runner.sha256Digest(['restore', point.id, 'from_old', 'new_volume']),
      transport: 'local', authorize: allowAll, authorizeCrossStack: allowAll,
    })).rejects.toMatchObject({ errorClass: 'repository_unavailable', reason: 'repository_replaced' });
  });
});

describe('readiness', () => {
  it('refuses work while boot has not finished', async () => {
    stubDocker(fakeDocker());
    await expect(service().admitCreatePoint({
      nodeId, volumeName: VOLUME, actor: 'alice', idempotencyKey: 'key-boot',
      requestDigest: runner.sha256Digest(['create_point', VOLUME]), transport: 'local', authorize: allowAll,
    })).rejects.toMatchObject({ errorClass: 'capability_unavailable', reason: 'engine_starting' });
  });
});
