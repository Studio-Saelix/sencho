/**
 * One settle of a restore at a time.
 *
 * A settle drives helpers over the volume and then releases the fence. The cases
 * hold one real request inside its helper and send another through the real
 * route, as a second tab, a reload or another person does.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import { container, fakeDocker, scriptedEngine, scriptedHelper } from './__helpers__/overwriteFixture';
import { composeLabels, stackLabels } from './__helpers__/composeLabels';

const VOLUME = 'app_data';
const STACK = 'settle-exclusive';

/** What the stack's rendered model says: its project name, and whether it declares the volume. */
const model = vi.hoisted(() => ({ project: null as string | null, declaresVolume: true }));

vi.mock('../services/ComposeService', () => ({
  ComposeService: {
    getInstance: () => ({
      evaluateDockerEndpoint: async () => null,
      renderConfig: async (stackName: string) => ({
        rendered: JSON.stringify({
          name: model.project ?? stackName,
          services: { db: { name: 'db', image: 'postgres', storageMounts: [] } },
          networks: {},
          volumes: model.declaresVolume ? { data: { name: 'app_data', external: false, internal: false } } : {},
        }),
        stderr: '',
        code: 0,
        timedOut: false,
      }),
    }),
  },
}));

let tmpDir: string;
let app: import('express').Express;
let runner: typeof import('../services/recovery/operationRunner');
let points: typeof import('../services/recovery/recoveryPoints');
let repositories: typeof import('../services/recovery/repositories');
let identityStore: typeof import('../services/recovery/storageIdentity');
let operations: typeof import('../services/recovery/operations');
let intents: typeof import('../services/recovery/restoreIntents');
let localRepository: typeof import('../services/recovery/localRepository');
let DockerController: typeof import('../services/DockerController').default;
let nodeId: number;
let admin: string;
let viewer: string;

/** A restore over the volume that ended without proving its result, with its container still held. */
async function parkedRestore(options: { labels?: Record<string, string>; recorded?: boolean } = {}): Promise<{ intentId: string; operationId: string; containerState: () => string | undefined }> {
  const fake = fakeDocker({
    volumes: [{ name: VOLUME }],
    containers: [container({
      Id: 'c1',
      Labels: options.labels ?? stackLabels(STACK, 'db'),
      Mounts: [{ Type: 'volume', Name: VOLUME }],
    })],
  });
  vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue(fake.docker);
  runner.RecoveryEngineService.setEngineFactoryForTests(() => scriptedEngine().engine);
  const service = runner.RecoveryEngineService.getInstance(nodeId);
  service.setHelperRunnerForTests(scriptedHelper({
    swapAnswers: [
      { action: 'prepare', exitCode: 0, status: 'planned' },
      { action: 'commit', exitCode: 1 },
      { action: 'status', exitCode: 0, status: 'moving_incoming' },
      { action: 'rollback', exitCode: 1 },
    ],
  }).helper);
  service.markReadyForTests();

  const ownerNodeKey = await localRepository.ownerNodeKeyFor(nodeId, fake.docker);
  const store = repositories.RecoveryRepositoryStore.getInstance();
  const repository = store.register({
    ownerNodeKey, kind: 'local_volume', locator: 'sencho-recovery-settle-g1', failureDomain: 'same_failure_domain',
  });
  store.storeSecret(repository.id, 'password');
  store.setFingerprint(repository.id, 'a'.repeat(32));
  store.setActive(repository.id);
  const generationToken = `${fake.volumes.get(VOLUME)?.createdAt ?? ''}|63:42`;
  const storage = identityStore.StorageIdentityStore.getInstance().observe({
    ownerNodeKey, kind: 'named_volume', locator: VOLUME, generationToken,
    dependents: options.recorded === false ? [] : [{ stackName: STACK, serviceName: 'db' }],
  });
  const point = points.RecoveryPointStore.getInstance().begin({
    kind: 'root',
    storageId: storage.id,
    expectedGenerationToken: generationToken,
    repositoryId: repository.id,
    trigger: 'manual',
    actor: 'admin',
    sourceOperationId: 'op-src',
    sourceNodeKey: ownerNodeKey,
    engineId: 'restic',
  });
  points.RecoveryPointStore.getInstance().finalize(point.id, {
    status: 'succeeded',
    evidence: { snapshotId: 'snap', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
  });

  const url = `/api/recovery/points/${point.id}/overwrite`;
  const preview = await request(app).post(`${url}/preview`).set('Cookie', admin).send({});
  const started = await request(app).post(url).set('Cookie', admin)
    .send({ idempotencyKey: 'start-1', confirmationToken: preview.body.confirmation.token, confirmVolumeName: VOLUME });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  await service.whenIdleForTests();
  const operationId = started.body.operation.id as string;
  const intent = intents.RestoreIntentStore.getInstance().getByOperation(operationId);
  expect(intent).toMatchObject({ phase: 'completion_unknown', fenceState: 'held' });
  return { intentId: intent!.id, operationId, containerState: () => fake.containers.get('c1')?.State };
}

/** A helper that puts the original data back, and waits inside that step until `release`. */
function heldRollback() {
  const { helper } = scriptedHelper({
    swapAnswers: [
      { action: 'status', exitCode: 0, status: 'moving_incoming' },
      { action: 'rollback', exitCode: 0, status: 'rolled_back' },
    ],
  });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered: () => void = () => {};
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  let rollbacks = 0;
  const run = helper.run.bind(helper);
  vi.spyOn(helper, 'run').mockImplementation(async (spec) => {
    if (spec.profile === 'swap' && spec.cmd.includes('rollback')) {
      rollbacks += 1;
      entered();
      await gate;
    }
    return run(spec);
  });
  runner.RecoveryEngineService.getInstance(nodeId).setHelperRunnerForTests(helper);
  return { inside, release: () => release(), rollbacks: () => rollbacks };
}

/** The stack's Compose file, with a project name of its own when one is given. */
function writeStack(project?: string): void {
  const dir = path.join(process.env.COMPOSE_DIR as string, STACK);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `${project ? `name: ${project}\n` : ''}services:\n  db:\n    image: postgres\n`);
}

const settle = (intentId: string, action: 'retry' | 'release_fence', cookie = admin) =>
  request(app).post(`/api/recovery/restores/${intentId}/resolve`).set('Cookie', cookie).send({ action });

beforeAll(async () => {
  tmpDir = await setupTestDb();
  app = (await import('../index')).app;
  runner = await import('../services/recovery/operationRunner');
  points = await import('../services/recovery/recoveryPoints');
  repositories = await import('../services/recovery/repositories');
  identityStore = await import('../services/recovery/storageIdentity');
  operations = await import('../services/recovery/operations');
  intents = await import('../services/recovery/restoreIntents');
  localRepository = await import('../services/recovery/localRepository');
  DockerController = (await import('../services/DockerController')).default;
  const { DatabaseService } = await import('../services/DatabaseService');
  const db = DatabaseService.getInstance();
  nodeId = db.getDefaultNode()?.id ?? 1;
  writeStack();
  admin = await loginAsTestAdmin(app);
  const bcrypt = (await import('bcrypt')).default;
  db.addUser({ username: 'settle-viewer', password_hash: await bcrypt.hash('settle-pass-123', 1), role: 'viewer' });
  const res = await request(app).post('/api/auth/login').send({ username: 'settle-viewer', password: 'settle-pass-123' });
  expect(res.status).toBe(200);
  viewer = ([] as string[]).concat(res.headers['set-cookie'] ?? []).join('; ');
});

afterAll(async () => {
  await cleanupTestDb(tmpDir);
});

beforeEach(async () => {
  runner.RecoveryEngineService.resetForTests();
  localRepository.resetOwnerNodeKeyCacheForTests();
  vi.restoreAllMocks();
  const { recoveryDb } = await import('../services/recovery/recoveryDb');
  for (const table of [
    'recovery_restore_fence_members', 'recovery_restore_intents', 'recovery_locks', 'recovery_operations',
    'recovery_point_verifications', 'recovery_point_holds', 'recovery_points', 'recovery_repositories',
    'recovery_storage_dependents', 'recovery_storage_identities',
  ]) {
    recoveryDb().prepare(`DELETE FROM ${table}`).run();
  }
  recoveryDb().prepare("DELETE FROM system_state WHERE key = 'recovery_active_repository_id'").run();
});

describe('a settle sent while another settle of the same restore works', () => {
  it.each(['retry', 'release_fence'] as const)('%s is answered as still under way, and starts nothing', async (action) => {
    const parked = await parkedRestore();
    const held = heldRollback();
    const first = settle(parked.intentId, 'retry').then((res) => res);
    await held.inside;

    // The wait for the second answer is bounded, because the first one is held until `release`.
    const second = settle(parked.intentId, action).then((res) => res);
    const answered = await Promise.race([second, new Promise<null>((resolve) => { setTimeout(() => resolve(null), 1500); })]);
    const during = { rollbacks: held.rollbacks(), container: parked.containerState() };
    held.release();
    const [firstAnswer] = await Promise.all([first, second]);

    expect(answered?.status, JSON.stringify(answered?.body)).toBe(409);
    expect(answered?.body).toMatchObject({ errorClass: 'lock_held', error: expect.stringMatching(/already being settled/) });
    expect(during).toEqual({ rollbacks: 1, container: 'exited' });
    // The first one ends as if it had been alone.
    expect(firstAnswer.status, JSON.stringify(firstAnswer.body)).toBe(200);
    expect(firstAnswer.body).toEqual({ outcome: 'rolled_back' });
    expect(held.rollbacks()).toBe(1);
    expect(parked.containerState()).toBe('running');
    expect(intents.RestoreIntentStore.getInstance().get(parked.intentId)).toMatchObject({ phase: 'rolled_back', fenceState: 'released' });
    expect(operations.RecoveryOperationStore.getInstance().get(parked.operationId)?.state).toBe('failed');
  });

  it('still answers a session without access with a refusal, not with what is under way', async () => {
    const parked = await parkedRestore();
    const held = heldRollback();
    const first = settle(parked.intentId, 'retry').then((res) => res);
    await held.inside;
    const refused = await settle(parked.intentId, 'retry', viewer);
    held.release();
    await first;
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ errorClass: 'permission_denied' });
  });

  it('accepts the next settle once the one before it ended without settling the restore', async () => {
    const parked = await parkedRestore();
    // The helper of the parked restore still cannot put the data back.
    const failed = await settle(parked.intentId, 'retry');
    expect(failed.body).toEqual({ outcome: 'unknown' });

    const held = heldRollback();
    held.release();
    const next = await settle(parked.intentId, 'retry');
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    expect(next.body).toEqual({ outcome: 'rolled_back' });
  });
});

describe('a restore of a volume that only another project of the same name uses', () => {
  afterEach(async () => {
    model.project = null;
    model.declaresVolume = true;
    writeStack();
    await forgetProjectNames();
  });

  /** The project names Sencho read are cached; the cases below change one on disk. */
  async function forgetProjectNames(): Promise<void> {
    const { invalidateNodeCaches } = await import('../helpers/cacheInvalidation');
    invalidateNodeCaches(nodeId);
  }

  it.each([
    ['its folder', undefined],
    ['its Compose file', 'shared-project'],
  ])('keeps the stack closed until it settles, when the stack takes its project name from %s', async (_from, project) => {
    model.declaresVolume = false;
    model.project = project ?? null;
    writeStack(project);
    await forgetProjectNames();
    const { intentId, operationId, containerState } = await parkedRestore({
      labels: composeLabels(project ?? STACK, '/srv/elsewhere', 'db'), recorded: false,
    });

    const read = (cookie: string) => request(app).get(`/api/recovery/operations/${operationId}`).set('Cookie', cookie);
    expect((await read(admin)).status).toBe(200);
    expect((await read(viewer)).status).toBe(403);
    expect(containerState()).toBe('exited');
    expect(intents.RestoreIntentStore.getInstance().get(intentId)?.lockOnlyStacks).toEqual([STACK]);

    const down = await request(app).post(`/api/stacks/${STACK}/down`).set('Cookie', admin).send({});
    expect(down.status, JSON.stringify(down.body)).toBe(409);
    expect(down.body).toMatchObject({ code: 'stack_op_in_progress', inProgress: { action: 'data_restore' } });

    const held = heldRollback();
    held.release();
    expect((await settle(intentId, 'retry')).body).toEqual({ outcome: 'rolled_back' });
    expect(containerState()).toBe('running');
    const { RestoreFenceStore } = await import('../services/recovery/restoreFence');
    expect(RestoreFenceStore.getInstance().isStackFenced(STACK)).toBe(false);
  });
});
