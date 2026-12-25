/**
 * The preview and the start of a restore over a point's own volume share one
 * set of admission checks.
 *
 * The cases sign accounts in and drive both routes against a fake Docker, helper
 * and engine, and expect the same answer from each.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import { container, fakeDocker, scriptedEngine, scriptedHelper } from './__helpers__/overwriteFixture';
import { stackLabels } from './__helpers__/composeLabels';

const VOLUME = 'app_data';
/** A stack whose model declares the volume. */
const STACK = 'overwrite-access';
/** A second stack that declares the volume, created while a start is being checked. */
const LATE_STACK = 'overwrite-late';

/** Runs once, during the next render. */
const nextRender = vi.hoisted(() => ({ run: null as (() => void) | null }));

vi.mock('../services/ComposeService', () => ({
  ComposeService: {
    getInstance: () => ({
      renderConfig: async (stackName: string) => {
        const run = nextRender.run;
        nextRender.run = null;
        run?.();
        return {
          rendered: JSON.stringify({
            name: stackName,
            services: { db: { name: 'db', image: 'postgres', storageMounts: [] } },
            networks: {},
            volumes: { data: { name: 'app_data', external: false, internal: false } },
          }),
          stderr: '',
          timedOut: false,
        };
      },
    }),
  },
}));

const ACCOUNTS = ['administrator', 'operator', 'editor', 'reader'] as const;
type Account = typeof ACCOUNTS[number];

/** Who may restore over the volume, by what uses it. */
const ALLOWED = {
  'a stack with a container': ['administrator', 'operator', 'editor'],
  'a stack without a container': ['administrator', 'operator', 'editor'],
  'a container started by hand': ['administrator'],
  'nothing': ['administrator'],
} as const satisfies Record<string, readonly Account[]>;
type Use = keyof typeof ALLOWED;

let tmpDir: string;
let app: import('express').Express;
let runner: typeof import('../services/recovery/operationRunner');
let points: typeof import('../services/recovery/recoveryPoints');
let repositories: typeof import('../services/recovery/repositories');
let identityStore: typeof import('../services/recovery/storageIdentity');
let recoveryDbModule: typeof import('../services/recovery/recoveryDb');
let localRepository: typeof import('../services/recovery/localRepository');
let DockerController: typeof import('../services/DockerController').default;
let nodeId: number;
const cookies = {} as Record<Account, string>;

interface World {
  fake: ReturnType<typeof fakeDocker>;
  helper: ReturnType<typeof scriptedHelper>;
  pointId: string;
}

const stackDir = (name: string): string => path.join(process.env.COMPOSE_DIR as string, name);

function addStack(name: string): void {
  fs.mkdirSync(stackDir(name), { recursive: true });
  fs.writeFileSync(path.join(stackDir(name), 'docker-compose.yml'), 'services:\n  db:\n    image: postgres\n');
}

function removeStacks(): void {
  for (const name of [STACK, LATE_STACK]) fs.rmSync(stackDir(name), { recursive: true, force: true });
}

/** The volume with one point of it, used the way `use` says. */
async function world(use: Use): Promise<World> {
  removeStacks();
  if (use === 'a stack with a container' || use === 'a stack without a container') addStack(STACK);
  const labels: Record<string, string> = use === 'a stack with a container'
    ? stackLabels(STACK, 'db')
    : {};
  const mounted = use === 'a stack with a container' || use === 'a container started by hand';
  const fake = fakeDocker({
    volumes: [{ name: VOLUME }],
    containers: mounted ? [container({ Id: 'c1', Labels: labels, Mounts: [{ Type: 'volume', Name: VOLUME }] })] : [],
  });
  vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue(fake.docker);
  const helper = scriptedHelper({
    swapAnswers: [
      { action: 'prepare', exitCode: 0, status: 'planned' },
      { action: 'commit', exitCode: 0, status: 'swapped' },
      { action: 'status', exitCode: 0, status: 'swapped' },
      { action: 'cleanup', exitCode: 0, status: 'cleaned' },
      { action: 'rollback', exitCode: 0, status: 'rolled_back' },
    ],
  });
  runner.RecoveryEngineService.setEngineFactoryForTests(() => scriptedEngine().engine);
  const service = runner.RecoveryEngineService.getInstance(nodeId);
  service.setHelperRunnerForTests(helper.helper);
  service.markReadyForTests();

  const ownerNodeKey = await localRepository.ownerNodeKeyFor(nodeId, fake.docker);
  const store = repositories.RecoveryRepositoryStore.getInstance();
  const repository = store.register({
    ownerNodeKey, kind: 'local_volume', locator: 'sencho-recovery-access-g1', failureDomain: 'same_failure_domain',
  });
  store.storeSecret(repository.id, 'password');
  store.setFingerprint(repository.id, 'a'.repeat(32));
  store.setActive(repository.id);
  const generationToken = `${fake.volumes.get(VOLUME)?.createdAt ?? ''}|63:42`;
  const storage = identityStore.StorageIdentityStore.getInstance().observe({
    ownerNodeKey, kind: 'named_volume', locator: VOLUME, generationToken, dependents: [],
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
  return { fake, helper, pointId: point.id };
}

function preview(w: World, who: Account) {
  return request(app).post(`/api/recovery/points/${w.pointId}/overwrite/preview`).set('Cookie', cookies[who]).send({});
}

function start(w: World, who: Account, confirmationToken: string, idempotencyKey = 'start-1') {
  return request(app).post(`/api/recovery/points/${w.pointId}/overwrite`).set('Cookie', cookies[who])
    .send({ idempotencyKey, confirmationToken, confirmVolumeName: VOLUME });
}

const rowsOf = (table: string): number =>
  (recoveryDbModule.recoveryDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** No operation, lock, intent, hold or fence was recorded, and Docker was not touched. */
function expectNothingWritten(w: World): void {
  for (const table of [
    'recovery_operations', 'recovery_locks', 'recovery_restore_intents', 'recovery_point_holds', 'recovery_restore_fence_members',
  ]) {
    expect(rowsOf(table), table).toBe(0);
  }
  expect(w.fake.calls).toEqual([]);
  expect(w.helper.runs.filter((run) => run.profile === 'swap')).toEqual([]);
}

async function settled(): Promise<void> {
  await runner.RecoveryEngineService.getInstance(nodeId).whenIdleForTests();
}

async function login(username: string, role: 'viewer' | 'node-admin', editsStack?: string): Promise<string> {
  const { DatabaseService } = await import('../services/DatabaseService');
  const bcrypt = (await import('bcrypt')).default;
  const db = DatabaseService.getInstance();
  db.addUser({ username, password_hash: await bcrypt.hash('overwrite-pass-123', 1), role });
  if (editsStack) {
    db.addRoleAssignment({
      user_id: db.getUserByUsername(username)!.id, role: 'node-admin', resource_type: 'stack', resource_id: editsStack, node_id: nodeId,
    });
  }
  const res = await request(app).post('/api/auth/login').send({ username, password: 'overwrite-pass-123' });
  expect(res.status).toBe(200);
  return ([] as string[]).concat(res.headers['set-cookie'] ?? []).join('; ');
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  app = (await import('../index')).app;
  runner = await import('../services/recovery/operationRunner');
  points = await import('../services/recovery/recoveryPoints');
  repositories = await import('../services/recovery/repositories');
  identityStore = await import('../services/recovery/storageIdentity');
  recoveryDbModule = await import('../services/recovery/recoveryDb');
  localRepository = await import('../services/recovery/localRepository');
  DockerController = (await import('../services/DockerController')).default;
  const { DatabaseService } = await import('../services/DatabaseService');
  nodeId = DatabaseService.getInstance().getDefaultNode()?.id ?? 1;
  cookies.administrator = await loginAsTestAdmin(app);
  cookies.operator = await login('overwrite-ops', 'node-admin');
  cookies.editor = await login('overwrite-editor', 'viewer', STACK);
  cookies.reader = await login('overwrite-viewer', 'viewer');
});

afterAll(async () => {
  await cleanupTestDb(tmpDir);
});

beforeEach(async () => {
  await settled();
  runner.RecoveryEngineService.resetForTests();
  localRepository.resetOwnerNodeKeyCacheForTests();
  vi.restoreAllMocks();
  nextRender.run = null;
  const db = recoveryDbModule.recoveryDb();
  for (const table of [
    'recovery_restore_fence_members', 'recovery_restore_intents', 'recovery_locks', 'recovery_operations',
    'recovery_point_verifications', 'recovery_point_holds', 'recovery_points', 'recovery_repositories',
    'recovery_storage_dependents', 'recovery_storage_identities',
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.prepare("DELETE FROM system_state WHERE key = 'recovery_active_repository_id'").run();
});

describe('the preview and the start of a restore over a volume share one set of admission checks', () => {
  const cases = (Object.keys(ALLOWED) as Use[]).flatMap((use) =>
    ACCOUNTS.map((who) => ({ use, who, status: (ALLOWED[use] as readonly Account[]).includes(who) ? 'admitted' : 'refused' })));

  it.each(cases)('agree when the volume is used by $use and the account is $who', async ({ use, who, status }) => {
    const w = await world(use);
    const token = (await preview(w, 'administrator')).body.confirmation.token as string;
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    expect((await preview(w, who)).status).toBe(status === 'admitted' ? 200 : 403);
    const res = await start(w, who, token);
    expect(res.status, JSON.stringify(res.body)).toBe(status === 'admitted' ? 202 : 403);
    await settled();
    if (status === 'refused') {
      expect(res.body).toMatchObject({ errorClass: 'permission_denied', code: 'PERMISSION_DENIED' });
      expectNothingWritten(w);
    }
  });

  it('answers a repeat of an admitted request with the operation it started', async () => {
    const w = await world('a stack without a container');
    const token = (await preview(w, 'operator')).body.confirmation.token as string;
    const first = await start(w, 'operator', token);
    expect(first.status, JSON.stringify(first.body)).toBe(202);
    await settled();

    removeStacks();
    const repeated = await start(w, 'operator', token);
    expect(repeated.status).toBe(200);
    expect(repeated.body.operation.id).toBe(first.body.operation.id);
    expect(repeated.body.intentId).toEqual(expect.any(String));
    expect(rowsOf('recovery_operations')).toBe(1);
  });

  it('includes a stack created while the start is being checked', async () => {
    const w = await world('a stack without a container');
    const token = (await preview(w, 'administrator')).body.confirmation.token as string;
    nextRender.run = () => addStack(LATE_STACK);
    const res = await start(w, 'administrator', token);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    await settled();
    const intent = recoveryDbModule.recoveryDb()
      .prepare('SELECT dependent_stacks_json AS stacks FROM recovery_restore_intents').get() as { stacks: string };
    expect(JSON.parse(intent.stacks)).toEqual([STACK, LATE_STACK].sort());
  });
});
