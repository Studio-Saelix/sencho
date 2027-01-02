/**
 * What a Git-managed rollout leaves to roll back to, and which version that is.
 * Mostly for an apply of the version the node already has: a rollout the
 * control instance sends again after it restarted, or a new authorization of
 * the running version.
 *
 * Driven through the entry points a rollout uses: the control instance's own
 * deploy for its local node, and `POST /api/blueprints/apply-local` with the
 * machine credential a proxy and a Pilot node both receive it under. The
 * rollback goes through `POST /api/stacks/:name/rollback`.
 *
 * Real: the routes, the database, the stack files, the recovery capture and
 * restore. Stand-ins: the Docker daemon, and the Compose command, which
 * replaces a container only when its configuration changed, as Compose does.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import path from 'path';
import { existsSync, promises as fsPromises, readFileSync } from 'fs';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { parse as parseYaml } from 'yaml';
import { inlineBlueprintSource } from '../services/gitops/generationSource';
import { generationFixture } from './helpers/gitopsFixtures';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin, TEST_JWT_SECRET } from './helpers/setupTestDb';

interface FakeContainer {
  id: string; image: string; config: string; state: 'running' | 'exited' | 'created' | 'restarting' | 'paused';
  service?: string; oneOff?: boolean;
  /** Which of the service's replicas it is. The container that replaces another one gets its number. */
  number?: string;
}

const STACK = 'app';
const world = {
  stackDir: '',
  containers: [] as FakeContainer[],
  created: 0,
  /** Image ids by the recovery tag that holds them. */
  tags: new Map<string, string>(),
  /** Runs in place of the next `up` or `stop`: fail it, or never return from it. */
  up: null as null | (() => Promise<void>),
  /** What Compose writes about an env file it does not accept. */
  refusal: null as null | string,
  /** The services Compose renders, when not the ones of the compose file. */
  services: null as null | Record<string, unknown>,
  /** What the operator who asked for the operation sees of it meanwhile. */
  progress: '',
};

const fileText = (name: string) => {
  const file = path.join(world.stackDir, name);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
};
const editFile = (name: string, content: string) => fsPromises.writeFile(path.join(world.stackDir, name), content);
const overrideOf = (args: readonly string[]) => {
  const override = args.find((arg) => /\.sencho-recovery-[^/]+\.yml$/.test(arg));
  return override ? readFileSync(override, 'utf8') : null;
};
/** The image a compose file names; a recovery up is given its tag by the override. */
const imageOf = (args: readonly string[]) => {
  const text = overrideOf(args) ?? fileText('compose.yaml');
  return (/image:\s*"?([^"\s]+)/.exec(text) ?? [])[1] ?? 'none';
};

type Services = Record<string, { image?: string; scale?: number }>;
const servicesOf = (text: string): Services => (parseYaml(text) as { services?: Services } | null)?.services ?? {};

/**
 * `docker compose up` of these services, or of all of them: keep the container
 * whose configuration is unchanged, replace any other. One an earlier up
 * created and never started stays that way, and the up still succeeds. A
 * service at scale 0 keeps no container, and neither does one the file lacks.
 */
function composeUp(args: readonly string[], only?: string[]): void {
  const [file, override] = [servicesOf(fileText('compose.yaml')), servicesOf(overrideOf(args) ?? '')];
  const known = Object.keys({ ...file, ...override });
  const named = only ?? args.slice(args.lastIndexOf('up') + 1).filter((arg) => known.includes(arg));
  if (named.length === 0) world.containers = world.containers.filter((c) => known.includes(c.service ?? 'web'));
  for (const service of named.length > 0 ? named : known) {
    const others = world.containers.filter((c) => (c.service ?? 'web') !== service);
    if (override[service]?.scale === 0) {
      world.containers = others;
      continue;
    }
    const ref = override[service]?.image ?? file[service]?.image ?? 'none';
    const image = world.tags.get(ref) ?? `sha256:${ref}`;
    const config = `${image}|${JSON.stringify(file[service])}|${fileText('.env')}`;
    const kept = world.containers.find((c) => (c.service ?? 'web') === service && c.config === config);
    if (kept && kept.state !== 'created') kept.state = 'running';
    world.created += 1;
    world.containers = [...others, kept ?? { id: `container-${world.created}`, image, config, state: 'running', service }];
  }
}

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawn: vi.fn((_command: string, args: readonly string[]) => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true, args,
      });
      setImmediate(async () => {
        let code = 0;
        // The step that only fetches and builds images is an up that starts nothing.
        if ((args.includes('up') && !args.includes('--no-start')) || args.includes('stop')) {
          const instead = world.up;
          world.up = null;
          try {
            if (instead) await instead();
            else if (args.includes('stop')) world.containers.forEach((c) => { c.state = 'exited'; });
            else composeUp(args);
          } catch (error) {
            child.stderr.emit('data', Buffer.from((error as Error).message));
            code = 1;
          }
        }
        if (args.includes('config') && !args.includes('--no-env-resolution') && world.refusal) {
          child.stderr.emit('data', Buffer.from(world.refusal));
          code = 1;
        }
        child.stdout.emit('data', Buffer.from(JSON.stringify({ name: STACK, services: world.services ?? servicesOf(fileText('compose.yaml')) })));
        child.emit('close', code);
      });
      return child;
    }),
  };
});

vi.mock('../websocket/generic', async () => ({
  ...await vi.importActual<typeof import('../websocket/generic')>('../websocket/generic'),
  getTerminalWs: () => ({ readyState: 1, send: (text: string) => { world.progress += text; } }),
}));

vi.mock('../utils/debug', () => ({ isDebugEnabled: () => false }));

const docker = {
  listVolumes: async () => ({ Volumes: [] }),
  listNetworks: async () => [],
  listContainers: async (query?: { filters?: { label?: string[] } }) => {
    const service = query?.filters?.label?.map((label) => /^com\.docker\.compose\.service=(.*)/.exec(label)?.[1]).find(Boolean);
    return world.containers.filter((c) => !service || (c.service ?? 'web') === service).map((c) => ({
      Id: c.id, ImageID: c.image, State: c.state, Names: [`/${c.id}`], Mounts: [],
      Labels: {
        'com.docker.compose.project': STACK,
        'com.docker.compose.service': c.service ?? 'web',
        'com.docker.compose.container-number': c.number ?? '1',
        ...(c.oneOff ? { 'com.docker.compose.oneoff': 'True' } : {}),
      },
    }));
  },
  getContainer: (id: string) => ({
    inspect: async () => {
      const c = world.containers.find((row) => row.id === id);
      if (!c) throw Object.assign(new Error('no such container'), { statusCode: 404 });
      return { State: { Status: c.state, ExitCode: 0 }, Image: c.image };
    },
  }),
  getImage: (ref: string) => ({
    inspect: async () => ({ Id: world.tags.get(ref) ?? ref, RepoDigests: [], Os: 'linux', Architecture: 'amd64' }),
    tag: async ({ repo, tag }: { repo: string; tag: string }) => { world.tags.set(`${repo}:${tag}`, ref); },
    remove: async () => undefined,
  }),
};

let tmpDir: string;
let app: import('express').Express;
let nodeId: number;
let db: import('../services/DatabaseService').DatabaseService;
let recovery: import('../services/StackUpdateRecoveryService').StackUpdateRecoveryService;
let blueprintId: number;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  const { NodeRegistry } = await import('../services/NodeRegistry');
  nodeId = NodeRegistry.getInstance().getDefaultNodeId();
  db = (await import('../services/DatabaseService')).DatabaseService.getInstance();
  recovery = (await import('../services/StackUpdateRecoveryService')).StackUpdateRecoveryService.getInstance();
  world.stackDir = path.join(await fsPromises.realpath(process.env.COMPOSE_DIR as string), STACK);
  blueprintId = db.createBlueprint({
    name: STACK, description: null, compose_content: 'services: {}\n', selector: { type: 'nodes', ids: [nodeId] },
    drift_mode: 'observe', classification: 'stateless', classification_reasons: [], enabled: true, created_by: null,
  }).id;
});

afterAll(() => cleanupTestDb(tmpDir));

const compose = (version: string) => `services:\n  web:\n    image: web:${version}\n`;
/** A version whose build folder is outside the repository, and a failed up that quotes a file in it. */
const outside = (version: string) => `${compose(version)}    build: /srv/outside\n`;
// Plain words: anything that looks like a secret is redacted whatever the project is.
const QUOTED = 'unknown instruction: the seventh line of a file';
const quotesTheFile = async () => { throw new Error(QUOTED); };
const LEFT_OUT = 'Its message is left out, because this project can use';
const markerFor = (generationId: string, lastApplied: number) => JSON.stringify({
  blueprintId, revision: 1, lastApplied, applicationId: 'application', generationId, artifactSetId: `artifacts-${generationId}`,
});

/** What this release has recorded once an up of this version has gone through. */
const provenToRun = (version: string) => db.setStackVersion(nodeId, STACK, JSON.stringify({
  version: {
    generationId: version, artifactSetId: `artifacts-${version}`, fromGit: true,
    composeSha256: createHash('sha256').update(fileText('compose.yaml')).digest('hex'),
  },
  containers: world.containers.map((c) => c.id),
}));
/** The stack was last worked on by a release that records no version. */
const upgraded = () => db.setStackVersion(nodeId, STACK, null);

beforeEach(async () => {
  (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
  Object.assign(world, { containers: [], up: null, refusal: null, services: null, progress: '' });
  await fsPromises.rm(world.stackDir, { recursive: true, force: true });
  await fsPromises.mkdir(world.stackDir, { recursive: true });
  db.getDb().prepare('DELETE FROM stack_update_recovery_generations').run();
  db.closeComposeRun(nodeId, STACK);

  // Version A runs.
  await fsPromises.writeFile(path.join(world.stackDir, 'compose.yaml'), compose('A'));
  await fsPromises.writeFile(path.join(world.stackDir, '.env'), 'MODE=one\n');
  await fsPromises.writeFile(path.join(world.stackDir, '.blueprint.json'), markerFor('A', 1));
  composeUp([]);
  provenToRun('A');

  const { default: DockerController } = await import('../services/DockerController');
  vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue(docker as never);
  vi.spyOn(DockerController.prototype, 'getLegacyOrphanContainersByStack').mockResolvedValue([]);
  vi.spyOn(DockerController.prototype, 'removeOwnHooks').mockResolvedValue(undefined);
  vi.spyOn(DockerController.prototype, 'listProjectMembers').mockImplementation(async () => (await docker.listContainers()).map((c) => ({
    id: c.Id, name: c.Names[0].slice(1), fixedName: true, live: !['exited', 'created'].includes(c.State), project: c.Labels['com.docker.compose.project'],
    service: c.Labels['com.docker.compose.service'], number: c.Labels['com.docker.compose.container-number'], own: true,
  })));
  vi.spyOn(DockerController.prototype, 'getContainersByStack').mockImplementation(async () => (
    world.containers.map((c) => ({ Id: c.id, Names: [`/${c.id}`], State: c.state, Service: c.service ?? 'web' })) as never
  ));
  const { ComposeService } = await import('../services/ComposeService');
  const inner = ComposeService.prototype as unknown as Record<string, () => Promise<unknown>>;
  for (const guard of ['assertProjectClaimForUp', 'ensureExternalNetworksForDeploy', 'noteComposeVersionSkew', 'refreshExposureCache', 'assertNoHookVolumeCleanup', 'assertNoSecretVolumeUse', 'assertStackActionProjectClaimSafe']) {
    vi.spyOn(inner, guard).mockResolvedValue(undefined);
  }
  vi.spyOn(ComposeService.prototype, 'evaluateDockerEndpoint').mockResolvedValue(null);
  const { DriftLedgerService } = await import('../services/DriftLedgerService');
  vi.spyOn(DriftLedgerService.getInstance(), 'recordBaseline').mockResolvedValue(undefined as never);
  vi.spyOn(DriftLedgerService.getInstance(), 'reconcileStack').mockResolvedValue(undefined as never);
  // The settle waits after an up are the daemon's, and there is none.
  const later = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...rest: unknown[]) => (
    later(run, ms === 3000 ? 0 : ms, ...rest as [])
  )) as typeof setTimeout);
});

afterEach(() => vi.restoreAllMocks());

/** One apply of a rollout: `running` is the version the control instance last saw acknowledged, if any. */
type Apply = (version: string, running: string | null, content?: string) => Promise<{ ok: boolean; error?: string }>;
let applied = 10;

const machineCredential = () => `Bearer ${jwt.sign({ scope: 'node_proxy', nodeId }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;

const onRemoteNode: Apply = async (version, running, content = compose(version)) => {
  const res = await request(app)
    .post('/api/blueprints/apply-local')
    .set('Authorization', machineCredential())
    .send({
      stackName: STACK,
      composeContent: content,
      markerContent: markerFor(version, applied += 1),
      allowGitManagedContent: true,
      captureRecovery: true,
      recoveryBinding: { generationId: running, artifactSetId: running && `artifacts-${running}`, sourceAcceptanceRef: null },
    });
  return { ok: res.status === 200, error: res.body.error };
};

/** An apply of the version the node acknowledged that takes no point, as Enforce sends it. */
const enforce = async (version: string, content = compose(version)) => (await request(app)
  .post('/api/blueprints/apply-local')
  .set('Authorization', machineCredential())
  .send({
    stackName: STACK, composeContent: content, markerContent: markerFor(version, applied += 1), allowGitManagedContent: true,
  })).status;

const onControlInstance: Apply = async (version, running, content = compose(version)) => {
  const { BlueprintService } = await import('../services/BlueprintService');
  const outcome = await BlueprintService.getInstance().deployAuthorizedMaterialization({
    blueprint: db.getBlueprint(blueprintId)!,
    node: db.getNode(nodeId)!,
    composeContent: content,
    marker: JSON.parse(markerFor(version, applied += 1)),
    auditPath: '/test',
    captureRecovery: true,
    recoveryBinding: { gitops_generation_id: running, gitops_artifact_set_id: running && `artifacts-${running}`, gitops_source_acceptance_ref: null },
  });
  return { ok: outcome.status === 'active', error: outcome.error };
};

async function applies(apply: Apply, version: string, running: string | null, content?: string) {
  expect(await apply(version, running, content)).toEqual({ ok: true, error: undefined });
}

const current = () => db.getCurrentStackUpdateRecovery(nodeId, STACK);
/** Every point the stack has or had, newest first. */
const allPoints = () => db.listStackUpdateRecoveryGenerationsForNode(nodeId).map(({ id, status, is_current: isCurrent }) => ({ id, status, isCurrent }));
const candidates = () => db.listStackUpdateRecoveryGenerationsForNode(nodeId).filter((row) => row.status === 'candidate');

async function rollBack(expectedGitopsGenerationId?: string) {
  return request(app)
    .post(`/api/stacks/${STACK}/rollback`)
    .set('Authorization', machineCredential())
    .send(expectedGitopsGenerationId ? { expectedGitopsGenerationId } : {});
}

const stopStack = () => { for (const container of world.containers) container.state = 'exited'; };

/** The rollback an operator asks for returns version A: its file and its image. */
async function expectRollbackReturnsA() {
  expect(current()).toMatchObject({ gitops_generation_id: 'A' });
  const res = await rollBack('A');
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(fileText('compose.yaml')).toBe(compose('A'));
  expect(fileText('.env')).toBe('MODE=one\n');
}

/** Sencho stops while its `up` runs, and starts again. */
async function stopDuringUp(apply: Apply, version: string, running: string | null, partial: () => void = () => undefined, content?: string) {
  await new Promise<void>((reached) => {
    world.up = () => { partial(); reached(); return new Promise(() => undefined); };
    void apply(version, running, content);
  });
  (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
  const { BlueprintService } = await import('../services/BlueprintService');
  BlueprintService.getInstance().releaseAuthorizedDeployLock(blueprintId, nodeId);
  await recovery.reconcileInterruptedRestoresAtStartup();
}

/** Sencho stops after this apply wrote its files and before it started Compose, and starts again. */
async function stopsBeforeUp(send: () => Promise<unknown>) {
  const { ComposeService } = await import('../services/ComposeService');
  const deploy = vi.spyOn(ComposeService.prototype, 'deployStack').mockImplementationOnce(() => new Promise(() => undefined));
  deploy.mockClear();
  void send();
  await vi.waitFor(() => expect(deploy).toHaveBeenCalled(), { timeout: 10_000 });
  (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
  (await import('../services/BlueprintService')).BlueprintService.getInstance().releaseAuthorizedDeployLock(blueprintId, nodeId);
  await recovery.reconcileInterruptedRestoresAtStartup();
}

/** Sencho starts once more, and its sweep runs after every lease has expired. */
async function startAgainAndSweep() {
  await recovery.reconcileInterruptedRestoresAtStartup();
  for (const row of candidates()) db.updateStackUpdateRecoveryGeneration(row.id, { operation_lease_expires_at: 1 });
  const service = recovery as unknown as { started: boolean };
  service.started = true;
  await recovery.reconcileIncomplete();
  service.started = false;
}

/** What Compose leaves when it is killed right after it created the container that replaces the old one. */
const successorCreated = () => {
  const config = `${imageOf([])}|${fileText('compose.yaml')}|${fileText('.env')}`;
  world.containers.push({ ...world.containers[0], id: 'successor', config, state: 'created' });
};
const failingUp = async () => { world.containers = []; throw new Error('up failed'); };

describe.each<[string, Apply]>([
  ['the control instance itself', onControlInstance],
  ['a remote node', onRemoteNode],
])('applying the version %s already has', (_where, apply) => {
  it('keeps the point that holds the previous version when the same rollout is sent again', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    // The control instance never saw the answer, so it still names A as running.
    await applies(apply, 'B', 'A');
    expect(current()?.id).toBe(point);
    expect(candidates()).toEqual([]);
    await expectRollbackReturnsA();
  });

  it('keeps it when the running version is authorized again', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await applies(apply, 'B', 'B');
    await applies(apply, 'B', 'B');
    expect(current()?.id).toBe(point);
    expect(candidates()).toEqual([]);
    await expectRollbackReturnsA();
  });

  it('takes a new point for a new version', async () => {
    await applies(apply, 'B', 'A');
    await applies(apply, 'B', 'B');
    await applies(apply, 'C', 'B');
    expect(current()).toMatchObject({ gitops_generation_id: 'B', status: 'active', phase: 'immediate_verified' });
    expect((await rollBack('B')).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('B'));
  });

  it('keeps the previous version when Sencho stops during the up and the rollout is sent again', async () => {
    await stopDuringUp(apply, 'B', 'A', () => composeUp([]));
    const point = current()!.id;
    await applies(apply, 'B', 'A');
    expect(current()).toMatchObject({ id: point, status: 'active', phase: 'immediate_verified' });
    await expectRollbackReturnsA();
  });
});

describe('a repeat apply that changes something', () => {
  const apply = onRemoteNode;
  const newPoint = async (previous: string, names: string | null = 'B') => {
    expect(current()?.id).not.toBe(previous);
    expect(current()).toMatchObject({ gitops_generation_id: names, status: 'active', phase: 'immediate_verified' });
    expect(candidates()).toEqual([]);
  };

  it('takes a point of an edited compose file before it puts the version back', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    const edited = `${compose('B')}    command: edited\n`;
    await fsPromises.writeFile(path.join(world.stackDir, 'compose.yaml'), edited);
    composeUp([]);
    await applies(apply, 'B', 'B');
    expect(fileText('compose.yaml')).toBe(compose('B'));
    // An edited file is not the one of B.
    await newPoint(point, null);
    const res = await rollBack();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(fileText('compose.yaml')).toBe(edited);
  });

  it.each([
    ['a changed env file makes Compose replace the container', () => editFile('.env', 'MODE=two\n')],
    ['Compose replaces a container someone recreated by hand', async () => {
      world.containers = [{ id: 'by-hand', image: 'sha256:by-hand', config: 'by-hand', state: 'running' }];
    }],
  ])('keeps the earlier point when %s', async (_what, change) => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    const [before] = world.containers;
    await change();
    await applies(apply, 'B', 'B');
    expect(world.containers[0].id).not.toBe(before.id);
    expect(current()).toMatchObject({ id: point, status: 'active' });
    expect(candidates()).toEqual([]);
    expect(await rollBackTo('B')).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('B') });
    await expectRollbackReturnsA();
  });

  it('takes a point when a leftover compose file would be removed', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await fsPromises.writeFile(path.join(world.stackDir, 'docker-compose.yml'), 'services: {}\n');
    await applies(apply, 'B', 'B');
    await newPoint(point);
  });

  it('keeps the earlier point when it only starts a container that had stopped', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    world.containers[0].state = 'exited';
    await applies(apply, 'B', 'B');
    expect(world.containers[0].state).toBe('running');
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });
});

describe('applying the newer version again after a rollback', () => {
  // The rollback leaves the marker of the version it left.
  it.each([
    ['', compose('B')],
    [' when both versions have the same compose file', compose('A')],
  ])('takes a point of the version that was restored%s', async (_case, content) => {
    await applies(onRemoteNode, 'B', 'A', content);
    const point = current()!.id;
    await editFile('.env', 'MODE=two\n');
    expect((await rollBack('A')).status).toBe(200);
    await applies(onRemoteNode, 'B', 'A', content);
    expect(current()?.id).not.toBe(point);
    await expectRollbackReturnsA();
  });
});

describe('a repeat apply that fails or is cut short', () => {
  const apply = onRemoteNode;
  /** The capture the apply took was dropped, and was never a point of the stack. */
  const expectOnlyPoint = (point: string) => {
    expect(allPoints()).toHaveLength(2);
    expect(allPoints()).toEqual(expect.arrayContaining([
      { id: point, status: 'active', isCurrent: 1 },
      { id: expect.not.stringMatching(point), status: 'abandoned', isCurrent: 0 },
    ]));
  };

  it('puts back what ran before it when the up fails after it replaced a container', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    const { image } = world.containers[0];
    world.up = failingUp;
    expect((await apply('B', 'B')).ok).toBe(false);
    expect(world.containers).toMatchObject([{ image, state: 'running' }]);
    expectOnlyPoint(point);
    await expectRollbackReturnsA();
  });

  it('keeps the earlier point when putting back what ran before it fails too', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    world.up = async () => { world.up = failingUp; await failingUp(); };
    expect((await apply('B', 'B')).ok).toBe(false);
    expectOnlyPoint(point);
    await expectRollbackReturnsA();
  });

  it('keeps the earlier point when Sencho stops while what ran before it is put back', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await editFile('.env', 'MODE=two\n');
    await new Promise<void>((reached) => {
      world.up = async () => {
        world.up = () => { reached(); return new Promise(() => undefined); };
        await failingUp();
      };
      void apply('B', 'B');
    });
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    expect(await RollbackGenerationStore.hasPendingRestoreIntent(nodeId, STACK, candidates()[0].id)).toBe(true);
    // Its files are still being put back, so nothing may drop it yet.
    expect(await recovery.dropCandidate(candidates()[0].id)).toBe(false);
    vi.spyOn(RollbackGenerationStore, 'isRestoreInFlight').mockReturnValue(false);
    (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
    await startAgainAndSweep();
    expect(fileText('.env')).toBe('MODE=two\n');
    expect(candidates()).toEqual([]);
    expect(current()).toMatchObject({ id: point, status: 'active' });
    await applies(apply, 'B', 'B');
    await expectRollbackReturnsA();
  });

  it.each<[string, () => void, () => Promise<unknown>]>([
    ['nothing else happens', () => undefined, async () => undefined],
    ['it had replaced the container', () => { world.containers = [{ ...world.containers[0], id: 'replaced' }]; }, async () => undefined],
    ['the machine restarted and every container is only stopped', () => { world.containers[0].state = 'exited'; }, async () => undefined],
    ['the old container stops only after Sencho is back', successorCreated, async () => { world.containers[0].state = 'exited'; }],
    ['a container is recreated by hand', () => undefined, async () => { world.containers = [{ ...world.containers[0], id: 'by-hand' }]; }],
    ['the running version is repaired after an env change', () => undefined, async () => {
      await editFile('.env', 'MODE=two\n');
      expect(await enforce('B')).toBe(200);
    }],
    ["the stack's rollback fails", () => undefined, async () => {
      world.up = failingUp;
      expect((await rollBack('A')).status).toBe(500);
    }],
    ["the stack's rollback is cut short", () => undefined, () => stopDuringRollback(() => {
      world.containers = [{ id: 'half-made', image: 'sha256:web:A', config: 'half-made', state: 'exited' }];
    })],
    ['a backup is asked for twice', () => { world.containers[0].state = 'exited'; }, async () => {
      for (let i = 0; i < 2; i += 1) await expect(backup()).rejects.toMatchObject({ code: 'RECOVERY_POINT_UNCERTAIN' });
    }],
  ])('keeps the earlier point after a stop during the up when %s', async (_what, partial, event) => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await stopDuringUp(apply, 'B', 'B', partial);
    await event();
    await startAgainAndSweep();
    expect(current()?.id).toBe(point);
    expect(candidates()).toEqual([]);
    for (let i = 0; i < 2; i += 1) {
      await applies(apply, 'B', 'B');
      expect(current()).toMatchObject({ id: point, status: 'active' });
    }
    await startAgainAndSweep();
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });

  it('can be sent again when the cut-short apply left containers of two images, and says when nothing was put back', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await stopDuringUp(apply, 'B', 'B', () => {
      world.containers.push({ ...world.containers[0], id: 'successor', image: 'sha256:moved', config: 'moved', state: 'created' });
    });
    world.up = async () => { throw new Error('up failed'); };
    expect((await apply('B', 'B')).error).toMatch(/containers of two images, so nothing was put back\. Use the stack's Rollback/);
    expect(current()?.id).toBe(point);
    await applies(apply, 'B', 'B');
    expect(current()?.id).toBe(point);
  });

  it('is refused, as any apply is, when a service has containers of two images and nothing was cut short', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    world.containers.push({ ...world.containers[0], id: 'other-replica', image: 'sha256:moved', config: 'moved', number: '2' });
    const before = structuredClone(world.containers);
    const up = vi.fn(async () => undefined);
    world.up = up;
    expect((await apply('B', 'B')).error).toMatch(/mixed replica images/);
    expect(up).not.toHaveBeenCalled();
    expect(world.containers).toEqual(before);
    expect(current()?.id).toBe(point);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['was cut short', () => stopDuringUp(apply, 'B', 'B')],
    ['left its container between two restarts', async () => {
      world.up = async () => { world.containers[0].state = 'restarting'; };
      await applies(apply, 'B', 'B');
      world.containers[0].state = 'running';
    }],
  ])('puts back what ran when it fails after an apply that %s', async (_what, before) => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await before();
    const { image } = world.containers[0];
    world.up = failingUp;
    const outcome = await apply('B', 'B');
    expect(outcome.ok).toBe(false);
    expect(outcome.error).not.toMatch(/nothing was put back/);
    expect(world.containers).toMatchObject([{ image, state: 'running' }]);
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });

  it('takes up an unfinished point the sweep has flagged since', async () => {
    await stopDuringUp(apply, 'B', 'A', () => composeUp([]));
    const point = current()!.id;
    db.updateStackUpdateRecoveryGeneration(point, { status: 'recovery_required', operation_lease_expires_at: null });
    await applies(apply, 'B', 'A');
    expect(current()).toMatchObject({ id: point, status: 'active', phase: 'immediate_verified' });
    await expectRollbackReturnsA();
  });

  it('keeps the previous version when Sencho stops after the marker and before the point is verified', async () => {
    vi.spyOn(recovery, 'markImmediateVerified').mockReturnValueOnce(false);
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    expect(current()?.phase).toBe('reconciling');
    await applies(apply, 'B', 'B');
    expect(current()).toMatchObject({ id: point, status: 'active', phase: 'immediate_verified' });
    await expectRollbackReturnsA();
  });

  it('refuses to be sent again while a file restore of the stack is still open', async () => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'B', 'B');
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    vi.spyOn(RollbackGenerationStore, 'hasPendingRestoreIntent').mockResolvedValue(true);
    expect((await apply('B', 'B')).error).toMatch(/interrupted restore in progress/);
  });

  it('keeps the earlier point when the container it replaces never ran', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    world.containers[0].state = 'created';
    await editFile('.env', 'MODE=two\n');
    await applies(apply, 'B', 'B');
    expect(world.containers).toMatchObject([{ state: 'running' }]);
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });
});

describe.each<[string, Apply]>([
  ['the control instance itself', onControlInstance],
  ['a remote node', onRemoteNode],
])('a failed apply on %s and files changed since the capture', (_where, apply) => {
  const note = /files of the stack were changed since its recovery point was taken/;

  it('leaves the change alone when a repeat apply was cut short, sent again and failed', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await stopDuringUp(apply, 'B', 'B');
    await editFile('.env', 'MODE=operator\n');
    world.up = failingUp;
    expect((await apply('B', 'B')).ok).toBe(false);
    expect(fileText('.env')).toBe('MODE=operator\n');
    await startAgainAndSweep();
    expect(fileText('.env')).toBe('MODE=operator\n');
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });

  it('leaves the change alone when it was made before or while a repeat apply ran', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await editFile('.env', 'MODE=before\n');
    world.up = failingUp;
    expect((await apply('B', 'B')).ok).toBe(false);
    expect(fileText('.env')).toBe('MODE=before\n');
    expect(world.containers).toMatchObject([{ state: 'running' }]);
    world.up = async () => { await editFile('.env', 'MODE=during\n'); await failingUp(); };
    expect((await apply('B', 'B')).error).toMatch(note);
    expect(fileText('.env')).toBe('MODE=during\n');
    expect(candidates()).toEqual([]);
    expect(current()?.id).toBe(point);
  });

  it.each<[string, () => Promise<unknown>, () => void]>([
    ['edited', () => editFile('.env', 'MODE=operator\n'), () => expect(fileText('.env')).toBe('MODE=operator\n')],
    ['removed', () => fsPromises.rm(path.join(world.stackDir, '.env')), () => expect(existsSync(path.join(world.stackDir, '.env'))).toBe(false)],
    ['added', () => editFile('compose.override.yaml', 'services: {}\n'), () => expect(fileText('compose.override.yaml')).toBe('services: {}\n')],
  ])('leaves a file that was %s after a cut-short new version alone, and keeps the point', async (_what, change, expectKept) => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'C', 'B', () => { world.containers = []; });
    const point = current()!.id;
    await change();
    for (let i = 0; i < 2; i += 1) {
      world.up = failingUp;
      expect((await apply('C', 'B')).error).toMatch(note);
      expectKept();
      await startAgainAndSweep();
      expect(current()).toMatchObject({ id: point, gitops_generation_id: 'B' });
    }
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
    expect(fileText('.env')).toBe('MODE=one\n');
    expect(world.containers).toMatchObject([{ state: 'running' }]);
  });

  it('puts back a cut-short new version that runs, with a file edited since, and still goes back to the version before it', async () => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'C', 'B', () => composeUp([]));
    const point = current()!.id;
    await editFile('.env', 'MODE=operator\n');
    for (let i = 0; i < 2; i += 1) {
      world.up = failingUp;
      expect((await apply('C', 'B')).error).not.toMatch(note);
      expect(fileText('compose.yaml')).toBe(compose('C'));
      expect(fileText('.env')).toBe('MODE=operator\n');
      expect(world.containers).toMatchObject([{ image: 'sha256:web:C', state: 'running' }]);
      await startAgainAndSweep();
      expect(candidates()).toEqual([]);
      expect(current()).toMatchObject({ id: point, gitops_generation_id: 'B' });
    }
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
    expect(world.containers).toMatchObject([{ image: 'sha256:web:B', state: 'running' }]);
  });

  it('still puts the earlier version back when nothing was changed since', async () => {
    await applies(apply, 'B', 'A');
    const { image } = world.containers[0];
    await stopDuringUp(apply, 'C', 'B');
    world.up = failingUp;
    const outcome = await apply('C', 'B');
    expect(outcome.ok).toBe(false);
    expect(outcome.error).not.toMatch(note);
    expect(fileText('compose.yaml')).toBe(compose('B'));
    expect(world.containers).toMatchObject([{ image, state: 'running' }]);
    expect(current()).toMatchObject({ gitops_generation_id: 'B', status: 'restored_current' });
  });

  it.each([
    ['knows that the failed apply made the containers of a service that had none', false],
    ['does not assume it when an earlier apply took the point', true],
  ])('%s', async (_name, cutShort) => {
    const withDb = (version: string) => `${compose(version)}  db:\n    image: db:1\n`;
    await applies(apply, 'B', 'A', withDb('B'));
    world.containers = world.containers.filter((container) => container.service !== 'db');
    if (cutShort) await stopDuringUp(apply, 'C', 'B', undefined, withDb('C'));
    const { ComposeService } = await import('../services/ComposeService');
    const up = vi.spyOn(ComposeService.prototype, 'composeUpWithRecoveryOverride');
    world.up = failingUp;
    expect((await apply('C', 'B', withDb('C'))).ok).toBe(false);
    expect(up).toHaveBeenCalledOnce();
    expect(up.mock.calls[0][6]).toEqual(cutShort ? undefined : new Set(['db']));
  });
});

describe.each<[string, string, Apply, string]>([
  ['the control instance itself', 'a file several stacks share', onControlInstance, '../shared.env'],
  ['a remote node', 'a file several stacks share', onRemoteNode, '../shared.env'],
  ['the control instance itself', 'the file of another stack', onControlInstance, '../neighbour/.env'],
  ['a remote node', 'the file of another stack', onRemoteNode, '../neighbour/.env'],
])('a rollout on %s when .env has always been a link to %s', (_where, _what, apply, link) => {
  const shared = () => path.join(world.stackDir, link);
  const neighbour = () => path.join(world.stackDir, '..', 'neighbour');
  beforeEach(async () => {
    await fsPromises.mkdir(neighbour());
    await fsPromises.writeFile(path.join(neighbour(), 'compose.yaml'), compose('neighbour'));
    await fsPromises.writeFile(shared(), 'MODE=shared\n');
    await fsPromises.rm(path.join(world.stackDir, '.env'));
    await fsPromises.symlink(link, path.join(world.stackDir, '.env'));
    composeUp([]);
  });
  afterEach(async () => {
    await fsPromises.rm(shared());
    await fsPromises.rm(neighbour(), { recursive: true });
  });

  it.each<[string, () => Promise<unknown>]>([
    ['the version it runs', async () => 'B'],
    ['a new version that was cut short', async () => { await stopDuringUp(apply, 'C', 'B'); return 'C'; }],
  ])('puts back what ran before when it brings %s', async (_what, prepare) => {
    await applies(apply, 'B', 'A');
    const { image } = world.containers[0];
    const version = await prepare() as string;
    world.up = failingUp;
    const outcome = await apply(version, 'B');
    expect(outcome.ok).toBe(false);
    expect(outcome.error).not.toMatch(/nothing was put back/);
    expect(fileText('compose.yaml')).toBe(compose('B'));
    expect(world.containers).toMatchObject([{ image, state: 'running' }]);
    expect(await fsPromises.readlink(path.join(world.stackDir, '.env'))).toBe(link);
    expect(fileText('.env')).toBe('MODE=shared\n');
  });

  it('rolls back to the version before by name, and leaves the link and its file alone', async () => {
    await applies(apply, 'A', 'A');
    await applies(apply, 'B', 'A');
    expect(await rollBackTo('A')).toMatchObject({ status: 200, compose: compose('A') });
    expect(await fsPromises.readlink(path.join(world.stackDir, '.env'))).toBe(link);
    expect(fileText('.env')).toBe('MODE=shared\n');
  });
});

describe('comparing the files of a stack with a recovery point', () => {
  it('counts them as changed when what the point captured is gone', async () => {
    await applies(onRemoteNode, 'B', 'A');
    expect(await recovery.hasFilesChangedSinceCapture(current()!.id)).toBe(false);
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    await fsPromises.rm(RollbackGenerationStore.getGenerationDir(nodeId, STACK, current()!.content_path!), { recursive: true });
    expect(await recovery.hasFilesChangedSinceCapture(current()!.id)).toBe(true);
    expect(await recovery.hasFilesChangedSinceCapture('no-such-point')).toBe(true);
  });
});

/** Sencho stops while the stack's own rollback has taken the old container away, and starts again. */
async function stopDuringRollback(partial: () => void) {
  await new Promise<void>((reached) => {
    world.up = () => { partial(); reached(); return new Promise(() => undefined); };
    void rollBack().then(() => undefined);
  });
  const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
  // The process that drove the restore is gone.
  vi.spyOn(RollbackGenerationStore, 'isRestoreInFlight').mockReturnValue(false);
  (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
  await recovery.reconcileInterruptedRestoresAtStartup();
}

describe.each<[string, Apply]>([
  ['the control instance itself', onControlInstance],
  ['a remote node', onRemoteNode],
])('sending a version again to %s after its rollback was cut short', (_where, apply) => {
  const cutShort = async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await stopDuringRollback(() => {
      world.containers = [{ id: 'half-made', image: 'sha256:web:A', config: 'half-made', state: 'exited' }];
    });
    expect(current()).toMatchObject({ id: point, status: 'recovery_required' });
    expect(fileText('compose.yaml')).toBe(compose('B'));
    return point;
  };

  it('keeps the earlier point when the apply fails, and a rollback starts what it holds', async () => {
    const point = await cutShort();
    world.up = async () => { world.containers = []; throw new Error('up failed'); };
    expect((await apply('B', 'B')).ok).toBe(false);
    expect(current()?.id).toBe(point);
    expect(candidates()).toEqual([]);
    await expectRollbackReturnsA();
    expect(world.containers).toMatchObject([{ state: 'running' }]);
  });

  it('keeps the earlier point when the apply succeeds, and names the version of the next one', async () => {
    const point = await cutShort();
    await applies(apply, 'B', 'B');
    expect(current()).toMatchObject({ id: point, gitops_generation_id: 'A', status: 'active', phase: 'immediate_verified' });
    await applies(apply, 'C', 'B');
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
  });

  it('refuses the apply while the file restore of the earlier point is still open', async () => {
    const point = await cutShort();
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    vi.spyOn(RollbackGenerationStore, 'hasPendingRestoreIntent').mockResolvedValue(true);
    const up = vi.fn(async () => undefined);
    world.up = up;
    const outcome = await apply('B', 'B');
    expect(outcome.ok, JSON.stringify(outcome)).toBe(false);
    expect(JSON.stringify(outcome)).toMatch(/interrupted restore in progress/);
    expect(up).not.toHaveBeenCalled();
    expect(world.containers).toMatchObject([{ id: 'half-made' }]);
    expect(current()).toMatchObject({ id: point, status: 'recovery_required' });
  });

});

it('says which services a rollback leaves stopped because they were stopped when captured', async () => {
  world.containers[0].state = 'exited';
  await applies(onRemoteNode, 'B', 'A');
  world.up = async () => { world.containers = []; };
  const res = await rollBack('A');
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ stoppedServices: ['web'] });
  expect(res.body.message).toMatch(/Not running when captured, so left stopped: web\./);
  expect(res.body.note).toMatch(/including edits made on the node before the capture/);
});

describe('a Rollback to a point taken while no service ran', () => {
  beforeEach(async () => {
    stopStack();
    await applies(onRemoteNode, 'B', 'A');
    expect(whatRuns()).toBe('B running');
  });

  it.each([
    ['', '', 'stop the stack first, then roll back.'],
    ['', '/rollback-readiness', 'stop the stack first, then roll back.'],
    [' for a stack that Stop does not find', '', undefined],
    [' for a stack that Stop does not find', '/rollback-readiness', undefined],
  ])('is refused while the stack runs, and says what to do%s%s', async (_which, panel, advice) => {
    const up = vi.fn(async () => undefined);
    if (!advice) {
      const { default: DockerController } = await import('../services/DockerController');
      vi.spyOn(DockerController.prototype, 'getContainersByStack').mockResolvedValue([]);
    }
    world.up = up;
    const res = panel
      ? await request(app).get(`/api/stacks/${STACK}${panel}`).set('Authorization', machineCredential())
      : await rollBack();
    expect(res.status).toBe(panel ? 200 : 409);
    if (panel) expect(res.body.overall).toBe('not_ready');
    else expect(res.body).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
    expect(JSON.stringify(res.body)).toMatch(/no service was running/i);
    expect(JSON.stringify(res.body)).toContain(`To go back anyway, ${advice
      ?? `stop the containers on the host first, because Stop does not find them (container ids: ${world.containers[0].id.slice(0, 12)}), then roll back.`}`);
    expect(up).not.toHaveBeenCalled();
    expect(whatRuns()).toBe('B running');
    expect(fileText('compose.yaml')).toBe(compose('B'));
    expect(db.isComposeRunOpen(nodeId, STACK)).toBe(false);
  });

  it('puts the files back once the stack is stopped, and names the service it leaves stopped', async () => {
    stopStack();
    const res = await rollBack();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ gitopsGenerationId: 'A', stoppedServices: ['web'] });
    expect(fileText('compose.yaml')).toBe(compose('A'));
    expect(whatRuns()).toBe('');
  });

  it('goes back to that version by name while the stack runs, and a second time', async () => {
    for (const [next, before] of [['C', 'A'], ['D', 'A']]) {
      expect(await rollBackTo('A')).toEqual({ status: 200, code: undefined, compose: compose('A') });
      expect(world.containers).toEqual([]);
      await applies(onRemoteNode, next, before);
      expect(whatRuns()).toBe(`${next} running`);
    }
    expect(await rollBackTo('A')).toEqual({ status: 200, code: undefined, compose: compose('A') });
  });

  it('goes back by name to a version that Take down had left no container of', async () => {
    world.containers = [];
    await applies(onRemoteNode, 'C', 'B');
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
    expect(world.containers).toEqual([]);
  });
});

const PROVIDER_REFUSED = 'A stack from Git cannot use it';
const ordinaryStack = async () => {
  await fsPromises.rm(path.join(world.stackDir, '.blueprint.json'), { force: true });
  upgraded();
};
const linkGitSource = () => db.upsertGitSource({
  stack_name: STACK, repo_url: 'https://git.example.com/team/app.git', branch: 'main', compose_path: 'compose.yaml',
  compose_paths: ['compose.yaml'], context_dir: null, sync_env: false, env_path: null, auth_type: 'none',
  encrypted_token: null, encrypted_deploy_key: null, ssh_known_hosts_entry: null, ssh_host_key_fingerprint: null,
  encrypted_ca_bundle: null, auto_apply_on_webhook: false, auto_deploy_on_apply: false,
} as Parameters<typeof db.upsertGitSource>[0]);

/** An earlier release recorded neither Git nor the version of the stack on a point. */
const takenByAnEarlierRelease = (columns = 'from_git = NULL') => {
  upgraded();
  db.getDb().prepare(`UPDATE stack_update_recovery_generations SET ${columns} WHERE id = ?`).run(current()!.id);
};

/** A deploy that fails on a project with a `provider` is undone, and the Rollback after it works, with nothing left out. */
async function expectHandledAsNotFromGit() {
  const { ComposeService } = await import('../services/ComposeService');
  const logs = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
  world.services = { web: { image: imageOf([]), provider: { type: 'any-program' } } };
  const image = world.containers[0].image;

  world.up = async () => { world.containers = []; throw new Error(QUOTED); };
  await expect(ComposeService.getInstance(nodeId).deployStack(STACK, undefined, true)).rejects.toMatchObject({
    message: expect.stringContaining(QUOTED), rolledBack: true,
  });
  expect(world.containers).toMatchObject([{ image, state: 'running' }]);
  expect(current()).toMatchObject({ status: 'restored_current', from_git: 0 });

  world.containers = [];
  const res = await rollBack();
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(world.containers).toMatchObject([{ image, state: 'running' }]);
  expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(PROVIDER_REFUSED);
}

/** An Inline marker names no application. From the second deploy of a version on, it names the generation frozen for that. */
const inlineMarker = (version: string) => {
  const { applicationId: _application, ...marker } = JSON.parse(markerFor(`inline-${version}`, applied += 1));
  return marker;
};

describe.each<[string, (version: string) => Promise<unknown>, Apply]>([
  ['the control instance itself', async (version) => {
    const { BlueprintService } = await import('../services/BlueprintService');
    const outcome = await BlueprintService.getInstance().deployAuthorizedMaterialization({
      blueprint: db.getBlueprint(blueprintId)!, node: db.getNode(nodeId)!, composeContent: compose(version), marker: inlineMarker(version), auditPath: '/test',
    });
    expect(outcome).toMatchObject({ status: 'active' });
  }, onControlInstance],
  ['a remote node', async (version) => {
    const res = await request(app).post('/api/blueprints/apply-local').set('Authorization', machineCredential())
      .send({ stackName: STACK, composeContent: compose(version), markerContent: JSON.stringify(inlineMarker(version)) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }, onRemoteNode],
])('a stack on %s after its Blueprint was detached from Git', (_where, inlineApply, apply) => {
  it('can be backed up after each apply, and its Rollback brings the backup back', async () => {
    await applies(apply, 'B', 'A');
    for (const version of ['B', 'C', 'C']) {
      await inlineApply(version);
      expect(await backup()).toMatchObject({ is_current: 1, gitops_generation_id: null });
    }
    await inlineApply('D');
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('C'));
    await backup();
  });

  it('can be backed up while one of its services keeps restarting, because no rollout can be rolled back', async () => {
    await applies(apply, 'B', 'A');
    await inlineApply('B');
    world.containers[0].state = 'restarting';
    await backup();
  });

  it('is not one from Git again after a Rollback to the project from before', async () => {
    await inlineApply('A');
    // The control instance names the Inline version it had there.
    await applies(apply, 'B', 'inline-A');
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('A'));
    for (let taken = 0; taken < 3; taken += 1) {
      expect(await backup()).toMatchObject({ gitops_generation_id: null, from_git: 0 });
    }
    // Until the next apply, the marker of B still speaks for what is on disk.
    await inlineApply('E');
    world.services = { web: { image: 'web:A', provider: { type: 'any-program' } } };
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('A'));
  });

  it('leaves out what Compose quotes in a Rollback to a version an earlier release took the point of', async () => {
    await applies(apply, 'B', 'A', outside('B'));
    await applies(apply, 'C', 'B');
    await inlineApply('D');
    takenByAnEarlierRelease();
    world.up = quotesTheFile;
    const errors = vi.spyOn(console, 'error');
    expect((await rollBack()).status).toBe(500);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(QUOTED);
  });

  it('leaves out what Compose quotes after a Rollback to a point of an earlier release that names no version', async () => {
    await applies(apply, 'B', 'A', outside('B'));
    await backup();
    takenByAnEarlierRelease('from_git = NULL, gitops_generation_id = NULL');
    expect((await rollBack()).status).toBe(200);
    // Nothing says what that point held, so the marker of B decides.
    expect(await backup()).toMatchObject({ from_git: 1 });
    await inlineApply('D');
    world.up = quotesTheFile;
    const logs = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    const res = await rollBack();
    expect(res.status).toBe(500);
    expect(JSON.stringify([res.body, logs.map((log) => log.mock.calls)])).not.toContain(QUOTED);
  });

  it('is an ordinary one again with the next Inline apply when such a point held an Inline version', async () => {
    await inlineApply('A');
    await applies(apply, 'B', null);
    takenByAnEarlierRelease();
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('A'));
    expect(await backup()).toMatchObject({ from_git: 1 });
    await inlineApply('C');
    expect(await backup()).toMatchObject({ from_git: 0 });
    await expectHandledAsNotFromGit();
  });

  it('is one from Git after such a Rollback once a repair brought the version from Git back', async () => {
    await inlineApply('A');
    await applies(apply, 'B', null);
    expect((await rollBack()).status).toBe(200);
    expect(await enforce('B')).toBe(200);
    expect(await backup()).toMatchObject({ from_git: 1 });
  });

  it('is still an ordinary one after a Rollback to a version from Git that failed', async () => {
    await applies(apply, 'B', 'A');
    await inlineApply('D');
    world.up = failingUp;
    expect((await rollBack()).status).toBe(500);
    expect(fileText('compose.yaml')).toBe(compose('D'));
    composeUp([]);
    expect(await backup()).toMatchObject({ from_git: 0 });
    await expectHandledAsNotFromGit();
  });

  it('gets a new point when the version that was cut short before an Inline apply is rolled out again', async () => {
    await inlineApply('A');
    await stopDuringUp(apply, 'B', null);
    await inlineApply('B');
    await applies(apply, 'B', null);
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('B'));
  });

  // The project a point holds stays one from Git, whatever the stack is now.
  describe.each<[string, () => Promise<unknown>, string?]>([
    ['after a version that was cut short', async () => {
      await applies(apply, 'B', 'A');
      await stopDuringUp(apply, 'C', 'B', () => composeUp([]), outside('C'));
      await applies(apply, 'D', 'B');
    }],
    ['after the first version from Git was cut short', async () => {
      await inlineApply('A');
      await stopDuringUp(apply, 'B', null, () => composeUp([]), outside('B'));
      await applies(apply, 'C', null);
    }],
    ['while a service kept restarting', async () => {
      await applies(apply, 'B', 'A', outside('B'));
      world.containers[0].state = 'restarting';
      await applies(apply, 'C', 'B');
      world.containers[0].state = 'running';
    }],
    ['by the second backup of what a stack Rollback had brought back', async () => {
      await applies(apply, 'B', 'A', outside('B'));
      await applies(apply, 'C', 'B');
      await inlineApply('D');
      expect((await rollBack()).status).toBe(200);
      await backup();
      await backup();
    }, 'B'],
  ])('and rolled back to a point taken %s', (_when, takePoint, name) => {
    beforeEach(async () => {
      await takePoint();
      await inlineApply('E');
      expect(current()).toMatchObject({ gitops_generation_id: name ?? null });
      world.progress = '';
    });

    it('is no longer one from Git once the Inline version has a point of its own', async () => {
      expect(await backup()).toMatchObject({ gitops_generation_id: null, from_git: 0 });
      await expectHandledAsNotFromGit();
    });

    /** The Rollback, with everything Sencho answered, logged and streamed. */
    async function rollBackAndRead() {
      const logs = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
      stopStack();
      const res = await rollBack();
      return { status: res.status, written: JSON.stringify([res.body, ...logs.map((log) => log.mock.calls)]) };
    }

    it('shows nothing Compose quotes from outside the repository when the restore fails', async () => {
      world.up = quotesTheFile;
      const { status, written } = await rollBackAndRead();
      expect(status).toBe(500);
      expect(written).toContain(LEFT_OUT);
      expect(written).not.toContain(QUOTED);
      expect(world.progress).toContain('The output of Docker Compose is left out');
      expect(world.progress).not.toContain(QUOTED);
    });

    it('does not run a program that the project names', async () => {
      world.services = { web: { provider: { type: 'any-program' } } };
      const up = vi.fn(async () => undefined);
      world.up = up;
      const { status, written } = await rollBackAndRead();
      expect(status).toBe(500);
      expect(written).toContain('A stack from Git cannot use it');
      expect(up).not.toHaveBeenCalled();
    });

    it('shows nothing Compose quotes when the check before the restore cannot read the project', async () => {
      await editFile('compose.yaml', `${compose('E')}    env_file: /srv/outside.env\n`);
      const { ComposeService } = await import('../services/ComposeService');
      vi.mocked(ComposeService.prototype.evaluateDockerEndpoint).mockImplementation(async () => {
        const { stderr } = await ComposeService.getInstance(nodeId).renderConfig(STACK);
        return { reason: 'unresolved', service: null, message: stderr };
      });
      world.refusal = QUOTED;
      const { status, written } = await rollBackAndRead();
      expect(status).toBe(409);
      expect(written).toContain('The message from Docker Compose is left out');
      expect(written).not.toContain(QUOTED);
    });
  });
});

it('does not say that a Rollback left a service stopped that a provider runs, which has no container', async () => {
  await ordinaryStack();
  world.services = { web: { image: 'web:A' }, ext: { provider: { type: 'any-program' } } };
  await backup();
  world.up = async () => composeUp([]);
  const res = await rollBack();
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).not.toHaveProperty('stoppedServices');
  expect(res.body.message).not.toContain('left stopped');
});

describe('a stack with a Git source', () => {
  beforeEach(async () => {
    await ordinaryStack();
    linkGitSource();
  });
  afterEach(() => db.deleteGitSource(STACK));

  /** The stack gets a record from its own Rollback to a project that is not from Git. */
  const rolledBackBeforeGit = async () => {
    expect(await backup()).toMatchObject({ from_git: 0 });
    expect((await rollBack()).status).toBe(200);
  };
  const detach = async () => {
    await recovery.recordDetachedProject(nodeId, STACK);
    db.deleteGitSource(STACK);
  };

  it.each([['deployed', byLabel], ['not deployed', async () => undefined]])(
    'still counts its project as from Git after the source was removed, when it was applied after a Rollback and %s',
    async (_how, deploy) => {
      await rolledBackBeforeGit();
      db.markGitSourceApplied(STACK, 'a'.repeat(40), 'hash');
      await editFile('compose.yaml', outside('B'));
      await deploy();
      await detach();
      expect(await backup()).toMatchObject({ from_git: 1 });
    },
  );

  it('does not count a project as from Git after the source was removed, when a Rollback had brought back the one before Git', async () => {
    await rolledBackBeforeGit();
    await backup();
    db.markGitSourceApplied(STACK, 'a'.repeat(40), 'hash');
    await editFile('compose.yaml', outside('B'));
    await byLabel();
    expect((await rollBack()).status).toBe(200);
    await detach();
    expect(await backup()).toMatchObject({ from_git: 0 });
  });

  it('does not count a project as from Git after a source that was never applied was removed', async () => {
    await rolledBackBeforeGit();
    await detach();
    await editFile('compose.yaml', compose('Z'));
    expect(await backup()).toMatchObject({ from_git: 0 });
  });

  it('leaves out what Compose quotes in a Rollback to a point taken while the source was applied and named no version', async () => {
    await editFile('compose.yaml', outside('A'));
    db.markGitSourceApplied(STACK, 'a'.repeat(40), 'hash');
    const { GitProjectManifestService } = await import('../services/GitProjectManifestService');
    vi.spyOn(GitProjectManifestService.getInstance(), 'readManifest').mockResolvedValue({
      schemaVersion: 1, manifestVersion: 1, state: 'active', repo: { url: 'https://git.example.com/team/app.git', branch: 'main' }, resolvedRevision: { commitSha: 'a'.repeat(40), fetchedAt: 1 },
      project: { root: null, composeFiles: ['compose.yaml'], effectiveProjectDir: null, projectName: STACK, invocation: ['-f', 'compose.yaml'] },
      inputs: [{ sourcePath: 'compose.yaml', materializedPath: 'compose.yaml', role: 'compose-primary', dependencyKind: 'explicit', ownership: 'managed', sensitivity: 'low', state: 'present' }],
      refusals: [], buildContexts: [], counts: { refused: 0 },
    } as never);
    await backup();
    db.deleteGitSource(STACK);
    expect(current()).toMatchObject({ gitops_generation_id: null, from_git: 1 });

    world.up = quotesTheFile;
    const errors = vi.spyOn(console, 'error');
    const res = await rollBack();
    expect(res.status).toBe(500);
    const written = JSON.stringify([res.body, errors.mock.calls]);
    expect(written).toContain(LEFT_OUT);
    expect(written).not.toContain(QUOTED);
  });

  it('is not one from Git after the source is removed without having been applied', async () => {
    await backup();
    db.deleteGitSource(STACK);
    await backup();
    await expectHandledAsNotFromGit();
  });
});

describe.each<[string, (version: string, marker: ReturnType<typeof inlineMarker>) => Promise<unknown>]>([
  ['the control instance itself', async (version, marker) => {
    const { BlueprintService } = await import('../services/BlueprintService');
    expect(await BlueprintService.getInstance().deployAuthorizedMaterialization({
      blueprint: db.getBlueprint(blueprintId)!, node: db.getNode(nodeId)!, composeContent: compose(version), marker, auditPath: '/test',
    })).toMatchObject({ status: 'active' });
  }],
  ['a remote node', async (version, marker) => {
    const res = await request(app).post('/api/blueprints/apply-local').set('Authorization', machineCredential())
      .send({ stackName: STACK, composeContent: compose(version), markerContent: JSON.stringify(marker) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }],
])('an Inline Blueprint on %s that a drift repair put back', (where, inlineApply) => {
  const isControlInstance = where !== 'a remote node';

  beforeEach(async () => {
    if (isControlInstance) {
      const { GitOpsStore } = await import('../services/gitops/store');
      const store = GitOpsStore.getInstance();
      if (!store.getGeneration('inline-I')) {
        store.insertGeneration({ ...generationFixture('inline-I', 'inline-application'), repo_url: inlineBlueprintSource(blueprintId) });
      }
      vi.spyOn(store, 'getLiveBlueprintApplicationByDeployStack').mockReturnValue({ id: 'inline-application', target_mode: 'inline_blueprint' } as never);
      vi.spyOn(store, 'getTarget').mockReturnValue({ applied_generation_id: 'inline-I' } as never);
    }
    // The first deploy names no generation yet, the repair does.
    const { generationId: _generation, artifactSetId: _artifacts, ...first } = inlineMarker('I');
    await editFile('.blueprint.json', JSON.stringify(first));
    await inlineApply('I', first);
    world.containers = [];
    await inlineApply('I', inlineMarker('I'));
  });

  it('can be backed up, also while a service keeps restarting, and never counts as one from Git', async () => {
    const name = isControlInstance ? 'inline-I' : null;
    expect(await backup()).toMatchObject({ gitops_generation_id: name, from_git: 0 });
    world.containers[0].state = 'restarting';
    expect(await backup()).toMatchObject({ gitops_generation_id: null, from_git: 0 });
    world.containers[0].state = 'running';
    expect(await backup()).toMatchObject({ gitops_generation_id: name, from_git: 0 });
  });

  it('has a failed deploy undone and can be rolled back when its project uses a provider', async () => {
    await backup();
    await backup();
    await expectHandledAsNotFromGit();
  });

  if (isControlInstance) {
    it('is judged by the generation the control instance recorded once its marker is gone', async () => {
      await ordinaryStack();
      expect(await backup()).toMatchObject({ gitops_generation_id: null, from_git: 0 });
      const { GitOpsStore } = await import('../services/gitops/store');
      vi.mocked(GitOpsStore.getInstance().getTarget).mockReturnValue({ applied_generation_id: 'from-git' } as never);
      expect(await backup()).toMatchObject({ gitops_generation_id: null, from_git: 1 });
    });
  }

  it('is judged by its generation when an earlier release took the point', async () => {
    await backup();
    takenByAnEarlierRelease();
    world.services = { web: { image: imageOf([]), provider: { type: 'any-program' } } };
    expect((await rollBack()).status).toBe(200);
  });
});

/** What the operator is answered when they name a version, and what the node then has. */
async function rollBackTo(version: string) {
  const res = await rollBack(version);
  return { status: res.status, code: res.body.code, compose: fileText('compose.yaml') };
}
const backup = () => recovery.captureCurrentBackup({ nodeId, stackName: STACK, createdBy: 'operator' });

describe.each<[string, Apply]>([
  ['the control instance itself', onControlInstance],
  ['a remote node', onRemoteNode],
])('naming the version a rollback of %s restores', (_where, apply) => {
  it('names none when Sencho stopped after the up of the version before', async () => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'C', 'B', () => composeUp([]));
    await applies(apply, 'D', 'B');
    for (const version of ['B', 'C']) {
      expect(await rollBackTo(version)).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('D') });
    }
    // The point is still there for a rollback that names no version.
    const res = await rollBack();
    expect(res.body).toMatchObject({ gitopsGenerationId: null });
    expect(fileText('compose.yaml')).toBe(compose('C'));
  });

  it('names the version the node finished when the control instance never saw the answer', async () => {
    await applies(apply, 'B', 'A');
    await applies(apply, 'C', 'B');
    await applies(apply, 'D', 'B');
    expect(await rollBackTo('B')).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('D') });
    expect(await rollBackTo('C')).toEqual({ status: 200, code: undefined, compose: compose('C') });
  });

  it('names the version again on the rollout after one that could not', async () => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'C', 'B', () => composeUp([]));
    await applies(apply, 'D', 'B');
    await applies(apply, 'E', 'D');
    expect(await rollBackTo('D')).toEqual({ status: 200, code: undefined, compose: compose('D') });
  });

  it('takes a new version for one even when its compose file is the same', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await applies(apply, 'C', 'B', compose('B'));
    expect(current()?.id).not.toBe(point);
    expect(await rollBackTo('A')).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('B') });
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
  });

  it('takes a point of the restored version when the one it left comes back with the same compose file', async () => {
    await applies(apply, 'B', 'A');
    await applies(apply, 'C', 'B', compose('B'));
    const point = current()!.id;
    expect((await rollBack('B')).status).toBe(200);
    // Compose finds nothing to replace, so the containers do not show the change.
    world.up = async () => undefined;
    await applies(apply, 'C', 'B', compose('B'));
    expect(current()).toMatchObject({ gitops_generation_id: 'B', status: 'active' });
    expect(current()?.id).not.toBe(point);
  });

  it('takes a point of the running version when the stack holds none', async () => {
    await applies(apply, 'B', 'A');
    expect(await recovery.releaseGeneration(current()!.id, 'operator')).toMatchObject({ ok: true });
    expect(current()).toBeUndefined();
    await applies(apply, 'B', 'B');
    expect(current()).toMatchObject({ gitops_generation_id: 'B', status: 'active' });
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
  });

  it('names the restored version, not the one the marker kept, when a backup taken after a rollback was released', async () => {
    await applies(apply, 'B', 'A');
    expect((await rollBack('A')).status).toBe(200);
    await backup();
    expect(await recovery.releaseGeneration(current()!.id, 'operator')).toMatchObject({ ok: true });
    await applies(apply, 'C', 'B');
    expect(await rollBackTo('B')).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('C') });
    expect(await rollBackTo('A')).toEqual({ status: 200, code: undefined, compose: compose('A') });
  });

  it.each([
    ['the point of the last rollout', async () => undefined],
    ['a backup taken after the last rollout', async () => { await backup(); }],
  ])('still names the version after %s was released', async (_what, prepare) => {
    await applies(apply, 'B', 'A');
    await prepare();
    expect(await recovery.releaseGeneration(current()!.id, 'operator')).toMatchObject({ ok: true });
    await applies(apply, 'C', 'A');
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
  });

  it('takes up a point left before the up although the control instance names an older version', async () => {
    await applies(apply, 'B', 'A');
    await applies(apply, 'C', 'B');
    const { BlueprintService } = await import('../services/BlueprintService');
    const { ComposeService } = await import('../services/ComposeService');
    vi.spyOn(ComposeService.prototype, 'deployStack').mockImplementationOnce(() => new Promise(() => undefined));
    void apply('D', 'B');
    await vi.waitFor(() => expect(fileText('compose.yaml')).toBe(compose('D')));
    (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
    BlueprintService.getInstance().releaseAuthorizedDeployLock(blueprintId, nodeId);
    await recovery.reconcileInterruptedRestoresAtStartup();
    await applies(apply, 'D', 'B');
    expect(await rollBackTo('C')).toEqual({ status: 200, code: undefined, compose: compose('C') });
  });
});

describe.each<[string, Apply]>([
  ['the control instance itself', onControlInstance],
  ['a remote node', onRemoteNode],
])('what Compose says about a project of %s that builds from outside the repository', (_where, apply) => {
  it('is left out when an apply fails and nothing is put back', async () => {
    await applies(apply, 'B', 'A', outside('B'));
    await stopDuringUp(apply, 'B', 'B', () => {
      world.containers.push({ ...world.containers[0], id: 'successor', image: 'sha256:moved', config: 'moved', state: 'created' });
    }, outside('B'));
    world.up = quotesTheFile;
    const { error } = await apply('B', 'B', outside('B'));
    expect(error).toContain(LEFT_OUT);
    expect(error).toMatch(/so nothing was put back\. Use the stack's Rollback/);
    expect(error).not.toContain(QUOTED);
  });

  it('is left out when the Rollback to a point that names no version fails', async () => {
    await applies(apply, 'B', 'A', outside('B'));
    await stopDuringUp(apply, 'C', 'B', () => composeUp([]), outside('C'));
    await applies(apply, 'D', 'B');
    expect(current()).toMatchObject({ gitops_generation_id: null });
    world.up = quotesTheFile;
    const logs = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    const res = await rollBack();
    expect(res.status).toBe(500);
    const written = JSON.stringify([res.body, ...logs.map((log) => log.mock.calls)]);
    expect(written).toContain(LEFT_OUT);
    expect(written).not.toContain(QUOTED);
  });
});

describe.each<[string, Apply]>([
  ['the control instance itself', onControlInstance],
  ['a remote node', onRemoteNode],
])('versions on %s with one compose text, whose image tag moves', (_where, apply) => {
  const TEXT = compose('latest');
  /** The tag points at the image of this version from now on. */
  const publish = (version: string) => { world.tags.set('web:latest', `sha256:web:${version}`); };
  const rollOut = async (version: string, running: string) => {
    publish(version);
    await applies(apply, version, running, TEXT);
    expect(runs()).toBe(version);
  };
  const runs = () => world.containers.map((c) => `${c.image.replace('sha256:web:', '')}${c.state === 'running' ? '' : ` ${c.state}`}`).join();
  /** An apply that takes no point, as Enforce and a retry of a rollout send it. */
  const withoutPoint = async (version: string) => {
    publish(version);
    return enforce(version, TEXT);
  };
  /** What an up that ends early has done by then. */
  const replaced = (version: string) => { world.containers = [{ ...world.containers[0], id: `replaced-${version}`, config: 'replaced', image: `sha256:web:${version}` }]; };
  const stopsWithoutPoint = async (version: string) => {
    publish(version);
    await new Promise<void>((reached) => {
      world.up = () => { replaced(version); reached(); return new Promise(() => undefined); };
      void enforce(version, TEXT);
    });
    (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
    await recovery.reconcileInterruptedRestoresAtStartup();
  };
  const rollBackAndSee = async (version: string) => ({ status: (await rollBack(version)).status, runs: runs() });

  beforeEach(async () => {
    publish('A');
    world.containers = [];
    await editFile('compose.yaml', TEXT);
    composeUp([]);
    provenToRun('A');
    await rollOut('B', 'A');
  });
  afterEach(() => world.tags.delete('web:latest'));

  const goBackToA = async () => {
    expect((await rollBack('A')).status).toBe(200);
    expect(runs()).toBe('A');
  };

  it.each<[string, () => Promise<unknown>]>([
    ['Enforce put back after the Rollback', async () => { expect(await withoutPoint('B')).toBe(200); }],
    ['Enforce put back after the Rollback and a backup', async () => { await backup(); expect(await withoutPoint('B')).toBe(200); }],
    ['a rollout put back after the Rollback', () => rollOut('B', 'B')],
    ['a rollout put back after the Rollback and a backup', async () => { await backup(); await rollOut('B', 'B'); }],
    ['a rollout put back after Enforce was cut short', async () => { await stopsWithoutPoint('B'); await rollOut('B', 'B'); }],
    ['Enforce put back on its second try', async () => { await stopsWithoutPoint('B'); expect(await withoutPoint('B')).toBe(200); }],
  ])('names version B, which %s, and brings it back', async (_what, putBack) => {
    await goBackToA();
    await putBack();
    expect(runs()).toBe('B');
    await rollOut('C', 'B');
    expect(await rollBackAndSee('A')).toEqual({ status: 409, runs: 'C' });
    expect(await rollBackAndSee('B')).toEqual({ status: 200, runs: 'B' });
  });

  it('keeps a point of A when B is rolled out again after a Rollback and a backup', async () => {
    await goBackToA();
    await backup();
    await editFile('.env', 'MODE=two\n');
    await rollOut('B', 'B');
    expect(await rollBackAndSee('A')).toEqual({ status: 200, runs: 'A' });
    expect(fileText('.env')).toBe('MODE=two\n');
  });

  it('names the version a retry of a failed rollout brought', async () => {
    publish('C');
    world.up = failingUp;
    expect((await apply('C', 'B', TEXT)).ok).toBe(false);
    expect(runs()).toBe('B');
    expect(await withoutPoint('C')).toBe(200);
    await rollOut('D', 'C');
    expect(await rollBackAndSee('B')).toEqual({ status: 409, runs: 'D' });
    expect(await rollBackAndSee('C')).toEqual({ status: 200, runs: 'C' });
  });

  it.each<[string, () => Promise<unknown>]>([
    ['was cut short', () => stopsWithoutPoint('B')],
    ['failed', async () => {
      world.up = async () => { replaced('B'); throw new Error('up failed'); };
      expect(await withoutPoint('B')).not.toBe(200);
    }],
  ])('does not take B for A when Enforce %s after the Rollback', async (_what, enforced) => {
    await goBackToA();
    await enforced();
    expect(runs()).toBe('B');
    // The point still holds A, so nothing replaces it before a run has gone through.
    await expect(backup()).rejects.toMatchObject({ code: 'RECOVERY_POINT_UNCERTAIN' });
    publish('C');
    await applies(apply, 'C', 'B', compose('C'));
    for (const version of ['A', 'B']) {
      const res = await rollBackAndSee(version);
      if (res.status === 200) expect(res.runs).toBe(version);
      else expect(res.status).toBe(409);
    }
  });

  it('still brings A back when Enforce was cut short after the Rollback', async () => {
    await goBackToA();
    await stopsWithoutPoint('B');
    expect(await rollBackAndSee('A')).toEqual({ status: 200, runs: 'A' });
  });

  it.each<[string, string, (version: string) => string]>([
    ['the same version is', 'C', () => TEXT],
    ['another version is', 'D', compose],
  ])('does not name B for what an apply of C without a point left when it was cut short, and %s rolled out', async (_what, version, text) => {
    const pointOfA = current()!.id;
    await stopsWithoutPoint('C');
    await applies(apply, version, 'B', text(version));
    // The point of A is two versions back, so this rollout has its own.
    expect(current()?.id).not.toBe(pointOfA);
    expect(await rollBackAndSee('B')).toEqual({ status: 409, runs: version });
  });

  it('is repaired by an apply without a point although its recovery point holds no files', async () => {
    await goBackToA();
    db.getDb().prepare('UPDATE stack_update_recovery_generations SET content_path = NULL WHERE id = ?').run(current()!.id);
    expect(await withoutPoint('B')).toBe(200);
    expect(runs()).toBe('B');
  });

  it.each<[string, () => Promise<unknown>]>([
    ['can be backed up', backup],
    ['keeps the point of B when it is sent again', async () => {
      await rollOut('C', 'B');
      expect(current()).toMatchObject({ gitops_generation_id: 'B', phase: 'immediate_verified' });
    }],
    ['is named by the next rollout', async () => undefined],
  ])('completes a rollout of C that was cut short by an apply without a point, and then it %s', async (_what, next) => {
    await stopsBeforeUp(() => apply('C', 'B', TEXT));
    expect(current()).toMatchObject({ gitops_generation_id: 'B' });
    expect(await withoutPoint('C')).toBe(200);
    await next();
    await rollOut('D', 'C');
    expect(await rollBackAndSee('C')).toEqual({ status: 200, runs: 'C' });
  });

  it('keeps the backup of A when Enforce was cut short before it started anything', async () => {
    await goBackToA();
    const { id } = await backup();
    await stopsBeforeUp(() => withoutPoint('B'));
    await rollOut('C', 'B');
    expect(current()?.id).toBe(id);
    expect(await rollBackAndSee('A')).toEqual({ status: 200, runs: 'A' });
  });

  it('still names B when putting B back over itself failed', async () => {
    world.up = async () => { throw new Error('up failed'); };
    expect(await withoutPoint('B')).not.toBe(200);
    expect(runs()).toBe('B');
    await rollOut('C', 'B');
    expect(await rollBackAndSee('B')).toEqual({ status: 200, runs: 'B' });
  });

  it('counts the stack as one from Git when Enforce was cut short after a Rollback to an Inline version', async () => {
    db.getDb().prepare('UPDATE stack_update_recovery_generations SET from_git = 0, gitops_generation_id = NULL WHERE id = ?').run(current()!.id);
    expect((await rollBack()).status).toBe(200);
    expect(await backup()).toMatchObject({ from_git: 0 });
    await stopsWithoutPoint('B');
    db.closeComposeRun(nodeId, STACK);
    expect(await backup()).toMatchObject({ from_git: 1 });
  });

  it('still names A when an apply without a point was refused before it started anything', async () => {
    await goBackToA();
    const { ComposeService } = await import('../services/ComposeService');
    vi.spyOn(ComposeService.prototype, 'deployStack').mockRejectedValueOnce(new Error('refused by a policy'));
    expect(await withoutPoint('B')).not.toBe(200);
    expect(current()).toMatchObject({ gitops_generation_id: 'A', status: 'restored_current', phase: 'immediate_verified' });
    expect(await backup()).toMatchObject({ gitops_generation_id: 'A' });
    await rollOut('C', 'B');
    expect(await rollBackAndSee('A')).toEqual({ status: 200, runs: 'A' });
  });

  it('names B after an ordinary deploy that was cut short, and once it was sent again', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    await new Promise<void>((reached) => {
      world.up = () => { reached(); return new Promise(() => undefined); };
      void ComposeService.getInstance(nodeId).deployStack(STACK, undefined, true);
    });
    (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
    await recovery.reconcileInterruptedRestoresAtStartup();
    // The deploy wrote no file, so B is all the stack can run.
    expect(current()).toMatchObject({ gitops_generation_id: 'B', phase: 'reconciling' });
    expect(await backup()).toMatchObject({ gitops_generation_id: 'B' });
    for (let sent = 0; sent < 2; sent += 1) await rollOut('B', 'B');
    expect(await backup()).toMatchObject({ gitops_generation_id: 'B' });
    await rollOut('C', 'B');
    expect(await rollBackAndSee('B')).toEqual({ status: 200, runs: 'B' });
  });
});

describe('naming the version a stack backup holds', () => {
  const apply = onRemoteNode;

  /** An up that leaves the new container created and reports success. */
  const neverStarts = async () => { composeUp([]); world.containers[0].state = 'created'; };

  const uncertain = { code: 'RECOVERY_POINT_UNCERTAIN' };

  it('is refused for a version whose container never started, and the next rollout names none', async () => {
    await applies(apply, 'B', 'A');
    world.up = neverStarts;
    await applies(apply, 'C', 'B');
    const point = current()!.id;
    await expect(backup()).rejects.toMatchObject(uncertain);
    expect(current()).toMatchObject({ id: point, gitops_generation_id: 'B' });
    await applies(apply, 'D', 'C');
    expect(await rollBackTo('C')).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('D') });
  });

  it.each(['created', 'restarting'] as const)('is taken and named once a container that was %s right after the up runs', async (state) => {
    await applies(apply, 'B', 'A');
    world.up = async () => { composeUp([]); world.containers[0].state = state; };
    await applies(apply, 'C', 'B');
    await expect(backup()).rejects.toMatchObject(uncertain);
    world.containers[0].state = 'running';
    await backup();
    expect(await rollBackTo('C')).toEqual({ status: 200, code: undefined, compose: compose('C') });
  });

  it('is still taken for a stack no Blueprint manages', async () => {
    await ordinaryStack();
    db.openComposeRun(nodeId, STACK);
    expect(await backup()).toMatchObject({ is_current: 1, gitops_generation_id: null });
  });

  /** The two requests that take a backup: the stack's own, and the restore of a fleet snapshot. */
  const askBackup = () => request(app).post(`/api/stacks/${STACK}/backup`).set('Authorization', machineCredential());
  const restoreSnapshot = () => request(app).post(`/api/stacks/${STACK}/fleet-snapshot-apply`)
    .set('Authorization', machineCredential()).send({ files: [{ filename: 'compose.yaml', content: compose('S') }] });

  it('answers the refusal with a conflict that names the service that is down, and its advice works', async () => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'B', 'B', () => { world.containers[0].state = 'exited'; });
    for (const ask of [askBackup, restoreSnapshot]) {
      const res = await ask();
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject(uncertain);
      expect(res.body.error).toMatch(/^Nothing was changed: .*not every service runs normally \(web\)\..*Get it running, or roll out the Blueprint again/);
    }
    expect(fileText('compose.yaml')).toBe(compose('B'));
    world.containers[0].state = 'running';
    expect((await askBackup()).status).toBe(200);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['rolling out again', () => applies(apply, 'C', 'B')],
    ["the stack's Rollback", rollBack],
  ])('answers the refusal with a conflict when a rollout did not finish, and %s ends it', async (_what, advice) => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'C', 'B', () => composeUp([]));
    for (const ask of [askBackup, restoreSnapshot]) {
      const res = await ask();
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject(uncertain);
      expect(res.body.error).toMatch(/^Nothing was changed: .*did not finish.*Roll out the Blueprint again, or use the stack's Rollback/);
    }
    await advice();
    expect((await askBackup()).status).toBe(200);
  });

  it("is refused after the stack's rollback was cut short, although a container runs", async () => {
    await applies(apply, 'B', 'A');
    await stopDuringRollback(() => { world.containers = [{ ...world.containers[0], id: 'half-made', image: 'sha256:web:A' }]; });
    expect(fileText('compose.yaml')).toBe(compose('B'));
    const res = await askBackup();
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/: a deployment or rollback of "app" did not finish/);
    await expectRollbackReturnsA();
    expect((await askBackup()).status).toBe(200);
  });

  it("is refused after the stack's rollback was cut short while it stopped the replaced version, and the next point names none", async () => {
    await applies(apply, 'B', 'A');
    const { ReplacedProject } = await import('../services/recoveryReplacedProject');
    await new Promise<void>((reached) => {
      vi.spyOn(ReplacedProject.prototype, 'stepAside').mockImplementationOnce(() => {
        stopStack();
        reached();
        return new Promise(() => undefined);
      });
      void rollBack().then(() => undefined);
    });
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    vi.spyOn(RollbackGenerationStore, 'isRestoreInFlight').mockReturnValue(false);
    (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
    await recovery.reconcileInterruptedRestoresAtStartup();
    expect(whatRuns()).toBe('B exited');
    expect((await askBackup()).status).toBe(409);
    expect(current()).toMatchObject({ gitops_generation_id: 'A' });
    await applies(apply, 'C', 'B');
    expect(current()?.gitops_generation_id ?? 'none').not.toBe('B');
    expect((await rollBackTo('B')).status).toBe(409);
  });

  it('stays refused when a failed repeat apply put back a state in which a service was already down', async () => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'B', 'B', () => { world.containers[0].state = 'exited'; });
    world.up = failingUp;
    expect((await apply('B', 'B')).ok).toBe(false);
    await expect(backup()).rejects.toMatchObject(uncertain);
    await expectRollbackReturnsA();
  });

  it('is refused while the point has the only copy of the files, although no run was cut short', async () => {
    await applies(apply, 'B', 'A');
    const { ComposeService } = await import('../services/ComposeService');
    vi.spyOn(ComposeService.prototype, 'deployStack').mockImplementationOnce(() => new Promise(() => undefined));
    void apply('C', 'B');
    await vi.waitFor(() => expect(fileText('compose.yaml')).toBe(compose('C')));
    (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
    await recovery.reconcileInterruptedRestoresAtStartup();
    expect(db.isComposeRunOpen(nodeId, STACK)).toBe(false);
    await expect(backup()).rejects.toMatchObject(uncertain);
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
  });

  it.each<[string, () => Promise<unknown>]>([
    ['a repeat apply was cut short', () => stopDuringUp(apply, 'B', 'B')],
    ['a stop failed once and a restart worked', async () => {
      const { ComposeService } = await import('../services/ComposeService');
      const compose = ComposeService.getInstance(nodeId);
      world.up = async () => { throw new Error('stop failed'); };
      await expect(compose.runCommand(STACK, 'stop')).rejects.toThrow();
      await compose.runCommand(STACK, 'restart');
    }],
    ['a new version was cut short and the stack was deployed by hand', async () => {
      const { ComposeService } = await import('../services/ComposeService');
      await stopDuringUp(apply, 'C', 'B');
      await ComposeService.getInstance(nodeId).deployStack(STACK, undefined, false);
    }],
    ['drift repair brought the version back after a rollback', async () => {
      await rollBack('A');
      expect(await enforce('B')).toBe(200);
    }],
  ])('is taken on a stack that runs after %s', async (_what, event) => {
    await applies(apply, 'B', 'A');
    await event();
    expect(world.containers).toMatchObject([{ state: 'running' }]);
    expect((await askBackup()).status).toBe(200);
    expect((await restoreSnapshot()).status).toBe(200);
  });

  it.each([1, 3])('never restores a version whose service a cut-short apply left down, after %d backups', async (backups) => {
    await applies(apply, 'B', 'A');
    await editFile('.env', 'MODE=two\n');
    const [old] = world.containers;
    await stopDuringUp(apply, 'B', 'B');
    old.state = 'exited';
    for (let i = 0; i < backups; i += 1) await expect(backup()).rejects.toMatchObject(uncertain);
    await applies(apply, 'C', 'B');
    const refused = await rollBack('B');
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'RECOVERY_POINT_MISMATCH' });
    expect(refused.body.error).toMatch(/while a service was not running normally \(web\).*stack's own Rollback/);
    expect(refused.body.error).toMatch(/Stop the stack before that/);
    expect(await rollBack()).toMatchObject({ status: 409, body: { code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' } });
    expect(whatRuns()).toBe('C running');
    // Restoring it leaves the service down, so what follows is still uncertain.
    stopStack();
    expect((await rollBack()).body).toMatchObject({ gitopsGenerationId: null, stoppedServices: ['web'] });
    await startAgainAndSweep();
    expect(await backup()).toMatchObject({ gitops_generation_id: null });
    await applies(apply, 'D', 'C');
    for (const version of ['B', 'C']) expect((await rollBackTo(version)).status).toBe(409);
  });

  it('is refused after a stack stop that was cut short, and taken after one that finished', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const stop = () => ComposeService.getInstance(nodeId).runCommand(STACK, 'stop');
    await applies(apply, 'B', 'A');
    await stop();
    await backup();
    expect((await rollBack('B')).body).toMatchObject({ gitopsGenerationId: 'B', stoppedServices: ['web'] });

    await applies(apply, 'C', 'B');
    await new Promise<void>((reached) => {
      world.up = () => { world.containers[0].state = 'exited'; reached(); return new Promise(() => undefined); };
      void stop();
    });
    await expect(backup()).rejects.toMatchObject(uncertain);
    // A stop that finishes says nothing about the one before it.
    await stop();
    await expect(backup()).rejects.toMatchObject(uncertain);
    await applies(apply, 'C', 'C');
    await stop();
    await backup();
    expect((await rollBack('C')).status).toBe(200);
  });

  it("is taken again once the stack's rollback has restored a named version", async () => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'B', 'B', () => { world.containers[0].state = 'exited'; });
    await expect(backup()).rejects.toMatchObject(uncertain);
    await expectRollbackReturnsA();
    await backup();
    await expectRollbackReturnsA();
  });

  it('is taken after a rollback to a named version with a service someone had stopped', async () => {
    world.containers[0].state = 'exited';
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'B', 'B', () => { world.containers[0].state = 'exited'; });
    expect((await rollBack('A')).body).toMatchObject({ gitopsGenerationId: 'A', stoppedServices: ['web'] });
    expect(db.isComposeRunOpen(nodeId, STACK)).toBe(false);
    expect(await backup()).toMatchObject({ gitops_generation_id: 'A' });
  });

  it('names none while a container keeps restarting', async () => {
    await applies(apply, 'B', 'A');
    world.containers[0].state = 'restarting';
    const point = current()!.id;
    await expect(backup()).rejects.toMatchObject(uncertain);
    expect(current()?.id).toBe(point);
    expect(candidates()).toEqual([]);
    await applies(apply, 'C', 'B');
    expect(await rollBackTo('B')).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('C') });
  });

  it('names none when one replica was stopped for a successor that never started', async () => {
    await applies(apply, 'B', 'A');
    const [first] = world.containers;
    world.containers.push(
      { ...first, id: 'second', number: '2', state: 'exited' },
      { ...first, id: 'second-successor', number: '2', state: 'created' },
    );
    await applies(apply, 'C', 'B');
    expect((await rollBackTo('B')).status).toBe(409);
  });

  it('names none when a run that was cut short left no container of the service', async () => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'B', 'B', () => { world.containers = []; });
    await applies(apply, 'C', 'B');
    expect((await rollBackTo('B')).status).toBe(409);
  });

  it('names none while the stack has a container that no up of Sencho made', async () => {
    await applies(apply, 'B', 'A');
    world.containers.push({ ...world.containers[0], id: 'successor', state: 'created' });
    await backup();
    expect((await rollBackTo('B')).status).toBe(409);
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('B'));
  });

  it.each(['exited', 'paused'] as const)('names the version of a service someone left %s, and leaves it stopped', async (state) => {
    await applies(apply, 'B', 'A');
    world.containers[0].state = state;
    await backup();
    const res = await rollBack('B');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ gitopsGenerationId: 'B', stoppedServices: ['web'] });
  });

  it('names the version the last rollout brought', async () => {
    await applies(apply, 'B', 'A');
    await applies(apply, 'C', 'B');
    await backup();
    expect(await rollBackTo('B')).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('C') });
    expect(await rollBackTo('C')).toEqual({ status: 200, code: undefined, compose: compose('C') });
  });

  it('is refused after a stop during a rollout, which keeps the version before it', async () => {
    await stopDuringUp(apply, 'B', 'A', () => composeUp([]));
    for (let i = 0; i < 2; i += 1) await expect(backup()).rejects.toMatchObject(uncertain);
    await expectRollbackReturnsA();
  });

  it('names the restored version after a rollback, and so does the rollout that follows', async () => {
    await applies(apply, 'B', 'A');
    expect((await rollBack('A')).status).toBe(200);
    await backup();
    await backup();
    await expectRollbackReturnsA();
    await backup();
    await applies(apply, 'C', 'B');
    await expectRollbackReturnsA();
  });

  it('names the restored version when its protection was released before the next rollout', async () => {
    await applies(apply, 'B', 'A');
    expect((await rollBack('A')).status).toBe(200);
    expect(await recovery.releaseGeneration(current()!.id, 'operator')).toMatchObject({ ok: true });
    await applies(apply, 'C', 'A');
    await expectRollbackReturnsA();
  });

  it('names the version also when the marker on the node cannot be read, and is refused if a service is down as well', async () => {
    await applies(apply, 'B', 'A');
    await editFile('.blueprint.json', 'not a marker');
    world.containers[0].state = 'restarting';
    await expect(backup()).rejects.toMatchObject(uncertain);
    world.containers[0].state = 'running';
    expect(await backup()).toMatchObject({ gitops_generation_id: 'B', from_git: 1 });
  });

  it('goes by the rollout a repair names, which an older control instance sends without the application', async () => {
    const { applicationId: _application, ...marker } = JSON.parse(markerFor('B', 1));
    const res = await request(app).post('/api/blueprints/apply-local').set('Authorization', machineCredential()).send({
      stackName: STACK, composeContent: compose('B'), allowGitManagedContent: true,
      markerContent: JSON.stringify({ ...marker, rolloutGenerationId: 'rollout' }),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await backup()).toMatchObject({ gitops_generation_id: 'B', from_git: 1 });
  });

  it('names the version an apply that takes no point brought after a rollback', async () => {
    await applies(apply, 'B', 'A');
    expect((await rollBack()).status).toBe(200);
    expect(await enforce('B')).toBe(200);
    await applies(apply, 'C', 'B');
    expect(await rollBackTo('A')).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('C') });
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
  });

});

/** Deploys of the whole stack that no rollout asked for and that take no point. */
const byLabel = async (): Promise<void> => {
  const cookie = await loginAsTestAdmin(app);
  const label = await request(app).post('/api/labels').set('Cookie', cookie).send({ name: `bulk ${applied += 1}`, color: 'teal' });
  await request(app).put(`/api/stacks/${STACK}/labels`).set('Cookie', cookie).send({ labelIds: [label.body.id] });
  const res = await request(app).post(`/api/labels/${label.body.id}/action`).set('Cookie', cookie).send({ action: 'deploy' });
  // A node holds a limited number of labels.
  await request(app).delete(`/api/labels/${label.body.id}`).set('Cookie', cookie);
  expect(res.body.results).toMatchObject([{ stackName: STACK, success: true }]);
};
const onSchedule = async () => {
  const { SchedulerService } = await import('../services/SchedulerService');
  const now = Date.now();
  const task = db.createScheduledTask({
    name: 'start', target_type: 'stack', target_id: STACK, node_id: nodeId, action: 'auto_start', cron_expression: '0 0 * * *',
    enabled: 1, created_by: 'operator', created_at: now, updated_at: now, last_run_at: null, next_run_at: null,
    last_status: null, last_error: null, prune_targets: null, target_services: null, prune_label_filter: null, delete_after_run: 0,
  } as never);
  await SchedulerService.getInstance().triggerTask(task);
  expect(db.getScheduledTask(task)).toMatchObject({ last_status: 'success' });
};
const byHand = async () => {
  const { ComposeService } = await import('../services/ComposeService');
  await ComposeService.getInstance(nodeId).deployStack(STACK, undefined, true);
};
const outsideSencho = async () => composeUp([]);

describe.each<[string, () => Promise<unknown>]>([
  ['a deploy by label', byLabel],
  ['a scheduled deploy', onSchedule],
  ['a deploy by hand, which takes a point', byHand],
  ['an up from outside Sencho', outsideSencho],
])('a rollout after %s completed one that Sencho stopped before Compose', (_how, deploy) => {
  const apply = onRemoteNode;
  const runs = () => world.containers.map((c) => `${c.image.replace('sha256:web:', '')} ${c.state}`).join();
  const waysIn: [string, () => Promise<unknown>][] = [
    ['a rollout of B', () => stopsBeforeUp(() => apply('B', 'A'))],
    ['a repair to B after a Rollback', async () => {
      await applies(apply, 'B', 'A');
      expect((await rollBack('A')).status).toBe(200);
      await stopsBeforeUp(() => enforce('B'));
    }],
    ['a repair to B after a Rollback and a backup', async () => {
      await applies(apply, 'B', 'A');
      expect((await rollBack('A')).status).toBe(200);
      await backup();
      await stopsBeforeUp(() => enforce('B'));
    }],
  ];
  const edits: [string, string][] = [['', 'MODE=one\n'], [' and an env file edit', 'MODE=two\n']];
  const cases = waysIn.flatMap(([way, cut]) => edits.map(([edit, env]) => [`${way}${edit}`, cut, env] as const));

  beforeEach(async () => { world.containers = []; composeUp([]); provenToRun('A'); });

  it.each(cases)('rolls back to B, with %s', async (_what, cut, env) => {
    await cut();
    await editFile('.env', env);
    await deploy();
    expect(runs()).toBe('B running');
    await applies(apply, 'C', 'A');
    expect(await rollBackTo('A')).toMatchObject({ status: 409, compose: compose('C') });
    // Compose was started outside Sencho, so nothing here proves that all of B ran.
    if (deploy !== outsideSencho) expect((await rollBackTo('B')).status).toBe(200);
    else expect((await rollBack()).status).toBe(200);
    expect(runs()).toBe('B running');
    expect(fileText('compose.yaml')).toBe(compose('B'));
    expect(fileText('.env')).toBe(env);
  });

  it.each(cases)('puts B back when it fails, with %s', async (_what, cut, env) => {
    await cut();
    await editFile('.env', env);
    await deploy();
    world.up = failingUp;
    expect((await apply('C', 'A')).ok).toBe(false);
    expect(runs()).toBe('B running');
    expect(fileText('compose.yaml')).toBe(compose('B'));
    expect(fileText('.env')).toBe(env);
    // B is back whole, so it can be backed up and the next one has it to go back to.
    await backup();
    await applies(apply, 'D', 'A');
    expect((await rollBackTo('B')).status).toBe(deploy === outsideSencho ? 409 : 200);
  });
});

describe('a rollout after one that Sencho stopped before Compose', () => {
  it('keeps the point of A next to a one-off task and an older leftover of the project', async () => {
    const other = { image: 'sha256:other', config: 'other', state: 'exited' } as const;
    world.containers.push({ ...other, id: 'leftover', service: 'gone' });
    provenToRun('A');
    await stopsBeforeUp(() => onRemoteNode('B', 'A'));
    const point = current()!.id;
    world.containers.push({ ...other, id: 'task', oneOff: true });
    await applies(onRemoteNode, 'C', 'A');
    expect(current()?.id).toBe(point);
  });

  it('keeps the point of A when a Rollback had started its container anew', async () => {
    await applies(onRemoteNode, 'B', 'A');
    expect((await rollBack('A')).status).toBe(200);
    const point = current()!.id;
    await stopsBeforeUp(() => enforce('B'));
    await applies(onRemoteNode, 'C', 'B');
    expect(current()?.id).toBe(point);
    expect(await rollBackTo('A')).toEqual({ status: 200, code: undefined, compose: compose('A') });
  });

  it('still holds A after a repair that failed before it replaced a container', async () => {
    await applies(onRemoteNode, 'B', 'A');
    expect((await rollBack('A')).status).toBe(200);
    world.up = async () => { throw new Error('up failed'); };
    expect(await enforce('B')).not.toBe(200);
    await applies(onRemoteNode, 'C', 'B');
    expect(await rollBackTo('A')).toEqual({ status: 200, code: undefined, compose: compose('A') });
  });

  it('keeps the point of A when an earlier release took it', async () => {
    await stopsBeforeUp(() => onRemoteNode('B', 'A'));
    takenByAnEarlierRelease();
    const point = current()!.id;
    await applies(onRemoteNode, 'C', 'A');
    expect(current()?.id).toBe(point);
    expect((await rollBackTo('A')).status).toBe(409);
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('A'));
  });

  it('keeps the point of A however often it is cut short and sent again, also when an earlier release took it', async () => {
    await stopDuringUp(onRemoteNode, 'B', 'A', () => composeUp([]));
    takenByAnEarlierRelease();
    for (let sent = 0; sent < 2; sent += 1) await stopDuringUp(onRemoteNode, 'B', 'A');
    await applies(onRemoteNode, 'B', 'A');
    expect((await rollBackTo('A')).status).toBe(409);
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('A'));
  });

  it('keeps the point of A when only a file was edited in between', async () => {
    await stopsBeforeUp(() => onRemoteNode('B', 'A'));
    const point = current()!.id;
    await editFile('.env', 'MODE=two\n');
    await applies(onRemoteNode, 'C', 'A');
    expect(current()?.id).toBe(point);
    expect(await rollBackTo('A')).toEqual({ status: 200, code: undefined, compose: compose('A') });
  });

  it.each([['nothing', undefined], ['only a restart', 'restart']] as const)('keeps the point of A when %s ran in between', async (_what, command) => {
    await stopsBeforeUp(() => onRemoteNode('B', 'A'));
    const point = current()!.id;
    const { ComposeService } = await import('../services/ComposeService');
    if (command) await ComposeService.getInstance(nodeId).runCommand(STACK, command);
    await applies(onRemoteNode, 'C', 'A');
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });
});

describe('naming the version after an apply that takes no point', () => {
  const apply = onRemoteNode;
  beforeEach(async () => {
    world.containers = [];
    composeUp([]);
    provenToRun('A');
    await applies(apply, 'B', 'A');
    expect((await rollBack('A')).status).toBe(200);
  });
  const nextRolloutNames = async (version: string) => {
    await applies(apply, 'C', 'B');
    expect(await rollBackTo(version)).toEqual({ status: 200, code: undefined, compose: compose(version) });
  };

  it('names B when a backup was taken before and after the repair that brought it', async () => {
    await backup();
    expect(await enforce('B')).toBe(200);
    expect(await backup()).toMatchObject({ gitops_generation_id: 'B' });
    await nextRolloutNames('B');
  });

  it('repairs the stack, and names B, when the recovery folder is gone', async () => {
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    await fsPromises.rm(RollbackGenerationStore.getGenerationDir(nodeId, STACK, current()!.content_path!), { recursive: true });
    expect(await enforce('B')).toBe(200);
    await nextRolloutNames('B');
  });

  it('names what a deploy completed after a Rollback that failed', async () => {
    expect(await enforce('B')).toBe(200);
    world.up = async () => { throw new Error('up failed'); };
    expect((await rollBack()).status).not.toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('B'));
    await byLabel();
    await nextRolloutNames('B');
  });

  it('still brings A back when nothing was deployed after a Rollback that failed', async () => {
    expect(await enforce('B')).toBe(200);
    world.up = async () => { throw new Error('up failed'); };
    expect((await rollBack()).status).not.toBe(200);
    expect((await rollBack('A')).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('A'));
  });
});

describe('a rollout after one that Sencho stopped while Compose ran', () => {
  const apply = onRemoteNode;

  it('keeps the point of A when Compose had created no container yet', async () => {
    await stopDuringUp(apply, 'B', 'A');
    const point = current()!.id;
    await applies(apply, 'C', 'A');
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });

  it('keeps the point of A when the container Compose had created to replace the old one never ran', async () => {
    await stopDuringUp(apply, 'B', 'A', successorCreated);
    const point = current()!.id;
    await applies(apply, 'C', 'A');
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });

  it('takes a point of what is there, which names no version, when Compose had replaced the container', async () => {
    await stopDuringUp(apply, 'B', 'A', () => composeUp([]));
    const point = current()!.id;
    await applies(apply, 'C', 'A');
    expect(current()?.id).not.toBe(point);
    for (const version of ['A', 'B']) expect((await rollBackTo(version)).status).toBe(409);
  });

  it('puts back what was there, with an edit made since, when the next rollout fails', async () => {
    await stopDuringUp(apply, 'B', 'A');
    await editFile('.env', 'MODE=two\n');
    world.up = failingUp;
    expect((await apply('C', 'A')).ok).toBe(false);
    expect(world.containers).toMatchObject([{ image: 'sha256:web:A', state: 'running' }]);
    expect(fileText('.env')).toBe('MODE=two\n');
  });

  it('takes a point of the compose file someone edited before the same rollout is sent again', async () => {
    await stopDuringUp(apply, 'B', 'A', () => composeUp([]));
    const edited = `${compose('B')}    command: edited\n`;
    await editFile('compose.yaml', edited);
    await applies(apply, 'B', 'A');
    expect(fileText('compose.yaml')).toBe(compose('B'));
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(edited);
  });

  it('names no version on the word of the control instance after a Rollback to such a point and a deploy', async () => {
    await stopDuringUp(apply, 'B', 'A', () => composeUp([]));
    await applies(apply, 'C', 'A');
    expect((await rollBack()).status).toBe(200);
    await byLabel();
    await applies(apply, 'D', 'C');
    expect((await rollBackTo('C')).status).toBe(409);
  });

  it('takes a point of what is there when the rollout that replaced the container was sent again and cut short again', async () => {
    await stopDuringUp(apply, 'B', 'A', () => composeUp([]));
    const point = current()!.id;
    await stopDuringUp(apply, 'B', 'A');
    expect(current()?.id).toBe(point);
    await applies(apply, 'C', 'A');
    expect(current()?.id).not.toBe(point);
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('B'));
  });

  it('keeps the point of A when the next version has the same compose file, and then names that version', async () => {
    await stopDuringUp(apply, 'B', 'A', () => composeUp([]));
    const point = current()!.id;
    await applies(apply, 'C', 'A', compose('B'));
    expect(current()?.id).toBe(point);
    expect(await backup()).toMatchObject({ gitops_generation_id: 'C' });
    await applies(apply, 'D', 'C');
    expect((await rollBackTo('B')).status).toBe(409);
    expect((await rollBackTo('C')).status).toBe(200);
  });
});

describe('naming a version that was applied over itself and cut short', () => {
  it.each<[string, () => Promise<unknown>]>([
    ['and nothing followed', async () => undefined],
    ['and a deploy failed after it', async () => {
      const { ComposeService } = await import('../services/ComposeService');
      world.up = async () => { throw new Error('up failed'); };
      await expect(ComposeService.getInstance(nodeId).deployStack(STACK)).rejects.toThrow();
    }],
  ])('names it %s', async (_what, next) => {
    // The stack holds no point yet, so this apply of what runs takes one.
    await stopDuringUp(onRemoteNode, 'A', 'A');
    await next();
    await applies(onRemoteNode, 'B', 'A');
    await expectRollbackReturnsA();
  });

  it('names none once Compose had replaced its container, until an up goes through', async () => {
    await stopDuringUp(onRemoteNode, 'A', 'A');
    world.containers = [{ ...world.containers[0], id: 'recreated' }];
    await applies(onRemoteNode, 'B', 'A');
    expect((await rollBackTo('A')).status).toBe(409);
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('A'));
  });

  it.each<[string, () => Promise<void>]>([['nothing', async () => undefined], ['a deploy', byLabel]])('names it after a Rollback to it that failed before it replaced anything, and %s followed', async (_what, next) => {
    await stopDuringUp(onRemoteNode, 'A', 'A');
    await applies(onRemoteNode, 'A', 'A');
    world.up = async () => { throw new Error('up failed'); };
    expect((await rollBack()).status).not.toBe(200);
    await next();
    await applies(onRemoteNode, 'B', 'A');
    expect((await rollBackTo('A')).status).toBe(200);
    await applies(onRemoteNode, 'B', 'A');
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('A'));
  });
});

it('names no version after a Rollback to another one that failed once Compose had replaced the container', async () => {
  world.containers = [];
  composeUp([]);
  await applies(onRemoteNode, 'B', 'A');
  world.up = async () => { composeUp([]); world.containers[0].id = 'half'; throw new Error('up failed'); };
  expect((await rollBack()).status).not.toBe(200);
  await applies(onRemoteNode, 'C', 'B');
  for (const version of ['A', 'B']) expect((await rollBackTo(version)).status).toBe(409);
});

describe('a stack an earlier release worked on after this one', () => {
  const apply = onRemoteNode;
  beforeEach(async () => { world.containers = []; composeUp([]); provenToRun('A'); await applies(apply, 'B', 'A'); });

  it('names neither what an apply of that release brought nor what ran before', async () => {
    await editFile('compose.yaml', compose('C'));
    await editFile('.blueprint.json', markerFor('C', applied += 1));
    composeUp([]);
    await applies(apply, 'D', 'C');
    for (const version of ['B', 'C']) expect((await rollBackTo(version)).status).toBe(409);
    // This rollout is the first one that this release saw through.
    await applies(apply, 'E', 'D');
    expect(await rollBackTo('D')).toEqual({ status: 200, code: undefined, compose: compose('D') });
  });

  it('names no version that release restored', async () => {
    const before = db.getStackVersion(nodeId, STACK);
    expect((await rollBack('A')).status).toBe(200);
    db.setStackVersion(nodeId, STACK, before);
    await applies(apply, 'C', 'A');
    for (const version of ['A', 'B']) expect((await rollBackTo(version)).status).toBe(409);
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('A'));
  });
});

/** What answers a rollback by name: it either starts what it is asked for or refuses and starts nothing. */
const whatRuns = () => world.containers.map((c) => `${c.image.replace('sha256:web:', '')} ${c.state}`).join();
const ask = async (version: string) => {
  const { status } = await rollBack(version);
  return `${status} ${whatRuns()}`;
};

describe('a version is only named when Compose was given its file', () => {
  const apply = onRemoteNode;
  beforeEach(async () => { world.containers = []; composeUp([]); provenToRun('A'); });

  /** Sencho stops when it is about to write the compose file. */
  const stopsAtTheWrite = async (send: () => Promise<unknown>) => {
    const { FileSystemService } = await import('../services/FileSystemService');
    const write = vi.spyOn(FileSystemService.prototype, 'writeStackFile').mockImplementationOnce(() => new Promise(() => undefined));
    void send();
    await vi.waitFor(() => expect(write).toHaveBeenCalled());
    write.mockRestore();
    (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
    (await import('../services/BlueprintService')).BlueprintService.getInstance().releaseAuthorizedDeployLock(blueprintId, nodeId);
    await recovery.reconcileInterruptedRestoresAtStartup();
  };
  const cannotWrite = async (send: () => Promise<unknown>) => {
    await fsPromises.chmod(world.stackDir, 0o555);
    await send();
    await fsPromises.chmod(world.stackDir, 0o755);
  };
  const cannotPutBack = async (send: () => Promise<unknown>) => {
    const { ComposeService } = await import('../services/ComposeService');
    vi.spyOn(ComposeService.prototype, 'deployStack').mockRejectedValueOnce(new Error('refused'));
    vi.spyOn(recovery, 'revertToGenerationContent').mockResolvedValueOnce(false);
    await send();
    await editFile('compose.yaml', compose('A'));
  };
  const goBackToA = async () => {
    await applies(apply, 'B', 'A');
    expect(await ask('A')).toBe('200 A running');
  };

  describe.each<[string, () => Promise<unknown>]>([
    ['before Compose', () => stopsBeforeUp(() => apply('B', 'A'))],
    ['while Compose ran', () => stopDuringUp(apply, 'B', 'A', () => composeUp([]))],
  ])("after a rollout of B that stopped %s, and A's file was put back and deployed", (_when, cut) => {
    it.each([
      ['by label', byLabel, 'B'], ['by label', byLabel, 'C'],
      ['on a schedule', onSchedule, 'B'],
      ['by hand', byHand, 'B'], ['by hand', byHand, 'C'],
    ] as const)('%s, the next rollout leaves A to go back to', async (_how, deploy, next) => {
      await cut();
      await editFile('compose.yaml', compose('A'));
      await deploy();
      expect(whatRuns()).toBe('A running');
      expect(await backup()).toMatchObject({ gitops_generation_id: 'A' });
      await applies(apply, next, 'A');
      if (next === 'C') expect(await ask('B')).toBe('409 C running');
      expect(await ask('A')).toBe('200 A running');
      expect(fileText('compose.yaml')).toBe(compose('A'));
    });
  });

  it.each<[string, () => Promise<unknown>]>([
    ['stopped at the write', () => stopsAtTheWrite(() => apply('B', 'A'))],
    ['could not write', () => cannotWrite(() => apply('B', 'A'))],
    ['was refused and could not put the files back', () => cannotPutBack(() => apply('B', 'A'))],
    ['was a repair and stopped at the write', async () => { await goBackToA(); await stopsAtTheWrite(() => enforce('B')); }],
    ['was a repair and could not write', async () => { await goBackToA(); await cannotWrite(() => enforce('B')); }],
  ])('does not take A for B when the apply of B %s', async (_what, never) => {
    await never();
    await byLabel();
    expect(whatRuns()).toBe('A running');
    await applies(apply, 'C', 'A');
    expect(await ask('B')).toBe('409 C running');
    expect(await ask('A')).toBe('200 A running');
  });

  it('still leaves out what Compose quotes when an Inline version was never written', async () => {
    await editFile('compose.yaml', outside('A'));
    world.containers = [];
    composeUp([]);
    const inline = (version: string) => request(app).post('/api/blueprints/apply-local').set('Authorization', machineCredential()).send({
      stackName: STACK, composeContent: compose(version), allowGitManagedContent: true, captureRecovery: true,
      markerContent: JSON.stringify({ blueprintId, revision: 2, lastApplied: applied += 1 }),
      recoveryBinding: { generationId: 'A', artifactSetId: 'artifacts-A', sourceAcceptanceRef: null },
    });
    await stopsAtTheWrite(async () => inline('B').then(() => undefined));
    await byLabel();
    expect((await inline('B')).status).toBe(200);
    expect(current()).toMatchObject({ from_git: 1 });
    world.progress = '';
    world.up = quotesTheFile;
    const res = await rollBack();
    expect(res.status).not.toBe(200);
    expect(JSON.stringify(res.body) + world.progress).not.toContain(QUOTED);
  });

  describe('files a cut-short repair to B from Git left on a stack that ran an Inline version', () => {
    beforeEach(async () => {
      await applies(apply, 'B', 'A');
      db.getDb().prepare('UPDATE stack_update_recovery_generations SET from_git = 0, gitops_generation_id = NULL WHERE id = ?').run(current()!.id);
      expect((await rollBack()).status).toBe(200);
      expect(await backup()).toMatchObject({ from_git: 0 });
    });

    it('still count as from Git once they were edited and deployed', async () => {
      await stopsBeforeUp(() => enforce('B'));
      await editFile('compose.yaml', `${compose('B')}# edited\n`);
      await byLabel();
      expect(await backup()).toMatchObject({ from_git: 1 });
    });

    it('still count as from Git when an Inline apply was stopped before it replaced them', async () => {
      const inline = (version: string) => request(app).post('/api/blueprints/apply-local').set('Authorization', machineCredential()).send({
        stackName: STACK, composeContent: compose(version), allowGitManagedContent: true,
        markerContent: JSON.stringify({ blueprintId, revision: 2, lastApplied: applied += 1 }),
      }).then((res) => res.status);
      expect(await inline('I')).toBe(200);
      expect(await backup()).toMatchObject({ from_git: 0 });
      await stopsBeforeUp(() => enforce('B'));
      await stopsAtTheWrite(() => inline('J'));
      expect(await backup()).toMatchObject({ from_git: 1 });
    });

    it('are not presumed when no apply from Git was cut short', async () => {
      expect((await request(app).post('/api/blueprints/apply-local').set('Authorization', machineCredential()).send({
        stackName: STACK, composeContent: compose('I'), allowGitManagedContent: true,
        markerContent: JSON.stringify({ blueprintId, revision: 2, lastApplied: applied += 1 }),
      })).status).toBe(200);
      await editFile('compose.yaml', compose('Z'));
      expect(await backup()).toMatchObject({ from_git: 0 });
      await byLabel();
      expect(await backup()).toMatchObject({ from_git: 0 });
    });

    it('no longer count once the file of the Inline version is back', async () => {
      const before = fileText('compose.yaml');
      await stopsBeforeUp(() => enforce('B'));
      await editFile('compose.yaml', before);
      await byLabel();
      expect(await backup()).toMatchObject({ from_git: 0 });
    });
  });

  describe('an apply without a point that failed while B ran', () => {
    const failures: [string, () => Promise<unknown>][] = [
      ['a repair to A', () => enforce('A')],
      ['an Inline apply', () => request(app).post('/api/blueprints/apply-local').set('Authorization', machineCredential()).send({
        stackName: STACK, composeContent: compose('I'), allowGitManagedContent: true,
        markerContent: JSON.stringify({ blueprintId, revision: 2, lastApplied: applied += 1 }),
      }).then((res) => res.status)],
    ];

    it.each(failures)('before it replaced anything leaves B to go back to: %s', async (_what, send) => {
      for (const works of [false, true]) {
        await applies(apply, 'B', 'A');
        world.up = async () => { throw new Error('no such image'); };
        expect(await send()).not.toBe(200);
        if (!works) world.up = failingUp;
        expect((await apply('C', 'B')).ok).toBe(works);
        if (works) expect(await ask('B')).toBe('200 B running');
        expect(whatRuns()).toBe('B running');
        expect(fileText('compose.yaml')).toBe(compose('B'));
      }
    });

    it('after it replaced the container leaves what was there, and names nothing', async () => {
      await applies(apply, 'B', 'A');
      world.up = async () => { composeUp([]); throw new Error('up failed'); };
      expect(await enforce('A')).not.toBe(200);
      const left = whatRuns();
      await applies(apply, 'C', 'B');
      for (const version of ['A', 'B']) expect(await ask(version)).toBe('409 C running');
      expect((await rollBack()).status).toBe(200);
      expect(whatRuns()).toBe(left);
    });
  });

  it('goes by the marker of an earlier release that brought B again after a Rollback to A', async () => {
    await goBackToA();
    await editFile('compose.yaml', compose('B'));
    composeUp([]);
    await editFile('.blueprint.json', markerFor('B', applied += 1));
    await applies(apply, 'C', 'B');
    expect(await ask('A')).toBe('409 C running');
  });

  it('names neither when an earlier release was stopped before it wrote its marker', async () => {
    await goBackToA();
    await editFile('compose.yaml', compose('B'));
    composeUp([]);
    await applies(apply, 'C', 'B');
    for (const version of ['A', 'B']) expect(await ask(version)).toBe('409 C running');
  });

  it("does not take A for B when A's file was put back and deployed after B had finished", async () => {
    await applies(apply, 'B', 'A');
    await editFile('compose.yaml', compose('A'));
    await byLabel();
    await applies(apply, 'C', 'B');
    expect(await ask('B')).toBe('409 C running');
    expect((await rollBack()).status).toBe(200);
    expect(whatRuns()).toBe('A running');
  });

  it.each<[string, () => Promise<unknown>]>([
    ['the whole stack', byLabel],
    ['one service', async () => {
      const { ComposeService } = await import('../services/ComposeService');
      await ComposeService.getInstance(nodeId).updateService(STACK, 'web', false);
    }],
    ['one service from local images', async () => {
      const { ComposeService } = await import('../services/ComposeService');
      await ComposeService.getInstance(nodeId).recreateServiceFromLocal(STACK, 'web');
    }],
  ])('names B again only once its own file was deployed after another one was, for %s', async (_what, deploy) => {
    await applies(apply, 'B', 'A');
    await editFile('compose.yaml', compose('Z'));
    await deploy();
    await editFile('compose.yaml', compose('B'));
    expect(whatRuns()).toBe('Z running');
    await applies(apply, 'C', 'B');
    expect(await ask('B')).toBe('409 C running');
    expect((await rollBack()).status).toBe(200);
    await byLabel();
  });

  it('still names B when the stack was only restarted while another file was there', async () => {
    await applies(apply, 'B', 'A');
    await editFile('compose.yaml', compose('Z'));
    const { ComposeService } = await import('../services/ComposeService');
    await ComposeService.getInstance(nodeId).runCommand(STACK, 'restart');
    await editFile('compose.yaml', compose('B'));
    await applies(apply, 'C', 'B');
    expect(await ask('B')).toBe('200 B running');
  });

  it('does not take the point of A for one of B after a repeated apply of B failed and was undone', async () => {
    await applies(apply, 'B', 'A');
    world.up = async () => { throw new Error('up failed'); };
    expect((await apply('B', 'A')).ok).toBe(false);
    await stopsBeforeUp(() => enforce('C'));
    await applies(apply, 'D', 'C');
    expect((await rollBack()).status).toBe(200);
    expect(whatRuns()).toBe('B running');
  });

  describe('a rollout of B, completed in a shell, and one of C that stopped too', () => {
    beforeEach(async () => {
      await stopsBeforeUp(() => apply('B', 'A'));
      composeUp([]);
      await stopsBeforeUp(() => apply('C', 'A'));
    });

    it("does not name A when only its file was put back", async () => {
      await editFile('compose.yaml', compose('A'));
      await applies(apply, 'D', 'A');
      expect(await ask('A')).toBe('409 D running');
    });

    it("does not name a backup after A when only its file was put back", async () => {
      await editFile('compose.yaml', compose('A'));
      expect(whatRuns()).toBe('B running');
      expect(await backup()).toMatchObject({ gitops_generation_id: null });
      expect(await ask('A')).toBe('409 B running');
    });

    it('keeps the project of B to go back to', async () => {
      await applies(apply, 'D', 'A');
      expect((await rollBack()).status).toBe(200);
      expect(whatRuns()).toBe('B running');
      expect(fileText('compose.yaml')).toBe(compose('B'));
    });
  });

  it('names B again after its own file was deployed', async () => {
    await applies(apply, 'B', 'A');
    await editFile('compose.yaml', compose('Z'));
    await byLabel();
    await editFile('compose.yaml', compose('B'));
    await byLabel();
    await applies(apply, 'C', 'B');
    expect(await ask('B')).toBe('200 B running');
  });

  it("names nothing when Compose was run in a shell after a rollout that stopped, although A's file is back", async () => {
    await stopsBeforeUp(() => apply('B', 'A'));
    composeUp([]);
    await editFile('compose.yaml', compose('A'));
    await applies(apply, 'C', 'A');
    for (const version of ['A', 'B']) expect(await ask(version)).toBe('409 C running');
    expect((await rollBack()).status).toBe(200);
    expect(whatRuns()).toBe('B running');
  });

  it('does not keep a point that lacks an edit which was deployed before the unfinished repair', async () => {
    await goBackToA();
    await editFile('.env', 'MODE=two\n');
    await byLabel();
    await stopsBeforeUp(() => enforce('B'));
    await applies(apply, 'C', 'B');
    expect((await rollBack()).status).toBe(200);
    expect(fileText('.env')).toBe('MODE=two\n');
  });

  it.each([['not deployed', false], ['deployed', true]] as const)('does not go by the control instance after a Rollback to A and a file that was edited and %s', async (_what, isDeployed) => {
    await goBackToA();
    await editFile('compose.yaml', compose('Z'));
    if (isDeployed) await byLabel();
    await applies(apply, 'C', 'A');
    expect(await ask('A')).toBe('409 C running');
  });

  it('does not go by the control instance after a Rollback to A, another file, and an edit of the one of A', async () => {
    await goBackToA();
    for (const version of ['Z', 'A']) {
      await editFile('compose.yaml', compose(version));
      await byLabel();
    }
    await editFile('compose.yaml', compose('Y'));
    await applies(apply, 'C', 'A');
    expect(await ask('A')).toBe('409 C running');
  });

  it('names none that an earlier release brought back after this one', async () => {
    await applies(apply, 'B', 'A');
    await editFile('compose.yaml', compose('A'));
    composeUp([]);
    await editFile('.blueprint.json', markerFor('A', applied += 1));
    await applies(apply, 'C', 'A');
    expect(await ask('A')).toBe('409 C running');
  });

  it("does not name A when only its file was put back after another one was deployed", async () => {
    await goBackToA();
    await editFile('compose.yaml', compose('Z'));
    await byLabel();
    await editFile('compose.yaml', compose('A'));
    await applies(apply, 'C', 'A');
    expect(await ask('A')).toBe('409 C running');
  });

  describe('Compose was run in a shell with another file, then a version was cut short and the file of A was put back', () => {
    const cutShort = async (send: () => Promise<unknown>) => {
      await goBackToA();
      await editFile('compose.yaml', compose('Z'));
      composeUp([]);
      await stopsBeforeUp(send);
      await editFile('compose.yaml', compose('A'));
    };

    it('does not name A when it was a rollout', async () => {
      await cutShort(() => apply('B', 'A'));
      await applies(apply, 'C', 'A');
      expect(await ask('A')).toBe('409 C running');
    });

    it('takes no backup named A when it was a repair', async () => {
      await cutShort(() => enforce('B'));
      await expect(backup()).rejects.toThrow('did not finish');
    });
  });

  it('still completes the rollout of B by a deploy after a backup of A', async () => {
    await stopsBeforeUp(() => apply('B', 'A'));
    await editFile('compose.yaml', compose('A'));
    expect(await backup()).toMatchObject({ gitops_generation_id: 'A' });
    await editFile('compose.yaml', compose('B'));
    await byLabel();
    await applies(apply, 'C', 'A');
    expect(await ask('B')).toBe('200 B running');
  });

  it('can be backed up again once another file was deployed after a rollout that stopped', async () => {
    await stopsBeforeUp(() => apply('B', 'A'));
    await expect(backup()).rejects.toThrow();
    await editFile('compose.yaml', compose('Z'));
    await byLabel();
    expect(await backup()).toMatchObject({ gitops_generation_id: null });
  });

  it("still names A after two rollouts that stopped before Compose, once A's file is back", async () => {
    for (const version of ['B', 'C']) await stopsBeforeUp(() => apply(version, 'A'));
    await editFile('compose.yaml', compose('A'));
    expect(await backup()).toMatchObject({ gitops_generation_id: 'A' });
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ['another file that was deployed since', async () => undefined, 'Z'],
    ["A's file that was deployed after a backup of another one", async () => {
      await backup();
      await editFile('compose.yaml', compose('A'));
      await byLabel();
    }, 'A'],
  ])('does not keep a point that lacks %s', async (_what, next, runs) => {
    await goBackToA();
    await editFile('compose.yaml', compose('Z'));
    await byLabel();
    await next();
    await stopsBeforeUp(() => enforce('B'));
    await applies(apply, 'C', 'B');
    expect((await rollBack()).status).toBe(200);
    expect(whatRuns()).toBe(`${runs} running`);
  });

  it('keeps the file that ran when putting A over it was cut short before Compose', async () => {
    await goBackToA();
    await editFile('compose.yaml', compose('Z'));
    await byLabel();
    await stopsBeforeUp(() => apply('A', 'A'));
    await applies(apply, 'C', 'A');
    expect((await rollBack()).status).toBe(200);
    expect(whatRuns()).toBe('Z running');
    expect(fileText('compose.yaml')).toBe(compose('Z'));
  });

  it('is proven by an update of the whole stack as well', async () => {
    await stopsBeforeUp(() => apply('B', 'A'));
    const { default: DockerController } = await import('../services/DockerController');
    vi.spyOn(DockerController.prototype, 'classifyLegacyOrphansForUpdate').mockResolvedValue({ status: 'none' } as never);
    const { ComposeService } = await import('../services/ComposeService');
    await ComposeService.getInstance(nodeId).updateStack(STACK);
    expect(whatRuns()).toBe('B running');
    await applies(apply, 'C', 'A');
    expect(await ask('B')).toBe('200 B running');
  });
});

/** The node has no other evidence of a version than its record: neither the marker nor the control instance names one. */
describe.each<[string, Apply]>([
  ['the control instance itself', onControlInstance],
  ['a remote node', onRemoteNode],
])('a version is only named from what this node has recorded, on %s', (_where, apply) => {
  const edited = `${compose('A')}    command: edited\n`;
  /** Every version it could be asked for is refused with a reason, and the own Rollback still works. */
  const refusesAll = async (reason: RegExp, runs: string) => {
    for (const version of ['A', 'B', 'inline-I']) {
      const before = whatRuns();
      const res = await rollBack(version);
      expect(res.status, version).toBe(409);
      expect(res.body).toMatchObject({ code: 'RECOVERY_POINT_MISMATCH', error: expect.stringMatching(reason) });
      expect(res.body.error).toContain("The stack's own Rollback");
      expect(whatRuns()).toBe(before);
    }
    expect((await rollBack()).status).toBe(200);
    expect(whatRuns()).toBe(runs);
  };

  describe('after a first rollout', () => {
    beforeEach(async () => {
      await fsPromises.rm(world.stackDir, { recursive: true });
      world.containers = [];
      upgraded();
      await applies(apply, 'A', null);
      expect(current()).toBeUndefined();
    });

    it('names it on the next rollout, also when the control instance never saw it finish', async () => {
      await applies(apply, 'B', null);
      expect(await ask('A')).toBe('200 A running');
      await applies(apply, 'C', null);
      expect(await ask('A')).toBe('200 A running');
    });

    it.each<[string, () => Promise<unknown>]>([
      ['deployed and backed up', async () => { await byLabel(); await backup(); }],
      ['deployed before the next rollout', async () => { await byLabel(); await applies(apply, 'B', 'A'); }],
      ['not deployed before the next rollout', () => applies(apply, 'B', 'A')],
    ])('does not name a Compose file that was edited and %s', async (_what, next) => {
      await editFile('compose.yaml', edited);
      await next();
      await refusesAll(/names no version.*The Compose file was edited/, 'A running');
      expect(fileText('compose.yaml')).toBe(edited);
    });

    it('does not name it once Compose was run in a shell with another file, although its own is back', async () => {
      await editFile('compose.yaml', edited);
      composeUp([]);
      await editFile('compose.yaml', compose('A'));
      await applies(apply, 'B', 'A');
      await refusesAll(/containers were created outside Sencho/, 'A running');
    });

    it('keeps A to go back to when the next one is cut short, sent again and cut short again', async () => {
      await stopDuringUp(apply, 'B', null, () => composeUp([]));
      await stopDuringUp(apply, 'B', null, () => { world.containers = []; });
      await applies(apply, 'B', null);
      expect(await ask('A')).toBe('200 A running');
      expect(fileText('compose.yaml')).toBe(compose('A'));
    });
  });

  it('leaves no record of a first rollout that failed', async () => {
    await fsPromises.rm(world.stackDir, { recursive: true });
    world.containers = [];
    upgraded();
    world.up = failingUp;
    expect((await apply('A', null)).ok).toBe(false);
    expect(existsSync(world.stackDir)).toBe(false);
    expect(db.getStackVersion(nodeId, STACK)).toBeNull();
  });

  describe('after an update from a release that kept no record', () => {
    /** B runs, brought by the earlier release, with the point of A it took. */
    beforeEach(async () => {
      await applies(apply, 'B', 'A');
      takenByAnEarlierRelease();
    });

    it('refuses the points of that release and the first new one, and names what the next rollout replaces', async () => {
      await refusesAll(/taken by an earlier version of Sencho/, 'A running');
      upgraded();
      await applies(apply, 'C', 'B');
      await refusesAll(/no rollout had gone through since Sencho was updated/, 'A running');
      await applies(apply, 'D', 'C');
      await applies(apply, 'E', 'D');
      expect(await ask('D')).toBe('200 D running');
    });

    it.each<[string, () => Promise<unknown>, string]>([
      ['a backup', backup, 'B'],
      ['an edited Compose file, a deploy and a backup', async () => { await editFile('compose.yaml', `${compose('B')}# edited\n`); await byLabel(); await backup(); }, 'B'],
      ['a backup without the marker of the Blueprint', async () => { await fsPromises.rm(path.join(world.stackDir, '.blueprint.json')); await backup(); }, 'B'],
      ['a deploy that completed a rollout the earlier release had cut short', async () => {
        await editFile('compose.yaml', compose('C'));
        await byHand();
        await applies(apply, 'D', 'B');
      }, 'C'],
    ])('names nothing after %s', async (_what, next, runs) => {
      await next();
      await refusesAll(/names no version/, `${runs} running`);
    });

    it('names the running version again once it was authorized again', async () => {
      await applies(apply, 'B', 'B');
      expect(await backup()).toMatchObject({ gitops_generation_id: 'B' });
      await applies(apply, 'C', 'B');
      expect(await ask('B')).toBe('200 B running');
    });
  });

  it.each<[string, () => Promise<unknown>]>([
    ['with a point', () => apply('A', 'A')],
    ['without one', () => enforce('A')],
  ])('does not name A after a repair to it that was refused before Compose, %s', async (_what, repair) => {
    await stopsBeforeUp(() => apply('B', 'A'));
    composeUp([]);
    await editFile('compose.yaml', compose('A'));
    const { ComposeService } = await import('../services/ComposeService');
    const before = db.getStackVersion(nodeId, STACK);
    vi.spyOn(ComposeService.prototype, 'deployStack').mockRejectedValueOnce(new Error('refused'));
    await repair();
    expect(db.getStackVersion(nodeId, STACK)).toBe(before);
    await applies(apply, 'C', 'A');
    await refusesAll(/an operation did not finish/, 'B running');
  });

  it('does not name the Inline version the control instance names once another one was deployed', async () => {
    expect((await request(app).post('/api/blueprints/apply-local').set('Authorization', machineCredential()).send({
      stackName: STACK, composeContent: compose('I'), allowGitManagedContent: true, markerContent: JSON.stringify(inlineMarker('I')),
    })).status).toBe(200);
    await stopsBeforeUp(() => apply('C', 'inline-I'));
    await byLabel();
    await applies(apply, 'D', 'inline-I');
    expect(await ask('inline-I')).toBe('409 D running');
    expect(await ask('C')).toBe('200 C running');
  });

  it('gives the file of B back, not one that was saved over it, after B was sent again and cut short', async () => {
    for (const works of [true, false]) {
      await applies(apply, 'B', 'A');
      await editFile('compose.yaml', compose('Z'));
      await stopDuringUp(apply, 'B', 'B', () => composeUp([]));
      if (!works) world.up = failingUp;
      expect((await apply('C', 'B')).ok).toBe(works);
      if (works) expect((await rollBack()).status).toBe(200);
      expect(fileText('compose.yaml')).toBe(compose('B'));
      expect(whatRuns()).toBe('B running');
    }
  });

  it('keeps naming a version when one of its services was updated, and not when that one had an edited file', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const update = async () => {
      world.up = async () => { composeUp([]); world.containers = world.containers.map((c) => ({ ...c, id: `updated-${applied += 1}` })); };
      await ComposeService.getInstance(nodeId).updateService(STACK, 'web', false);
    };
    await applies(apply, 'B', 'A');
    await update();
    expect(await backup()).toMatchObject({ gitops_generation_id: 'B' });
    await editFile('compose.yaml', compose('Z'));
    await update();
    await editFile('compose.yaml', compose('B'));
    expect(await backup()).toMatchObject({ gitops_generation_id: null });
  });

  it('leaves the record alone when a rollback is refused', async () => {
    await applies(apply, 'B', 'A');
    const before = db.getStackVersion(nodeId, STACK);
    const eligibility = await import('../services/rollbackEligibility');
    vi.spyOn(eligibility, 'assessGenerationEligibility').mockResolvedValue('prohibited' as never);
    expect((await rollBack('A')).status).not.toBe(200);
    expect(db.getStackVersion(nodeId, STACK)).toBe(before);
  });

  it('still deploys when the containers cannot be listed afterwards, and names nothing until the next up', async () => {
    const { default: DockerController } = await import('../services/DockerController');
    await applies(apply, 'B', 'A');
    const list = docker.listContainers;
    const real = DockerController.prototype.getDocker;
    world.up = async () => {
      composeUp([]);
      vi.mocked(real).mockReturnValue({ ...docker, listContainers: async (query?: Parameters<typeof list>[0]) => {
        if (/listStackContainers/.test(new Error().stack ?? '')) throw new Error('daemon busy');
        return list(query);
      } } as never);
    };
    await applies(apply, 'C', 'B');
    vi.mocked(real).mockReturnValue(docker as never);
    expect(await backup().then(() => current()?.gitops_generation_id, (error: { code?: string }) => error.code)).toBeNull();
    await byLabel();
    expect(await backup()).toMatchObject({ gitops_generation_id: 'C' });
  });

  it('says which version the point holds when it is another one', async () => {
    await applies(apply, 'B', 'A');
    const res = await rollBack('Z');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/holds another version than the one selected.*own Rollback restores the one it holds.*roll it out again/);
  });
});

describe.each<[string, Apply]>([
  ['the control instance itself', onControlInstance],
  ['a remote node', onRemoteNode],
])('what a node holds after a rollout that did not finish, on %s', (_where, apply) => {
  const edited = `${compose('Z')}    command: edited\n`;
  /** The new container is created, and ends at once. */
  const crashingUp = async () => {
    composeUp([]);
    world.containers.forEach((c) => { c.state = 'exited'; });
    throw new Error('container exited');
  };
  const crashesTwice = async () => { world.up = crashingUp; await crashingUp(); };

  beforeEach(async () => { world.containers = []; composeUp([]); provenToRun('A'); });

  it.each<[string, () => Promise<unknown>]>([
    ['a rollout was cut short after Compose started', () => stopDuringUp(apply, 'B', 'A')],
    ['a repair after the own Rollback was cut short before Compose', async () => {
      await applies(apply, 'B', 'A');
      expect((await rollBack()).status).toBe(200);
      await stopsBeforeUp(() => enforce('B'));
    }],
  ])('captures an edited compose file before the next version overwrites it, when %s', async (_what, cut) => {
    await cut();
    await editFile('compose.yaml', edited);
    await applies(apply, 'C', 'A');
    expect(fileText('compose.yaml')).toBe(compose('C'));
    expect(await ask('A')).toBe('409 C running');
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(edited);
  });

  it.each(['A', 'B'])('keeps the point of A for the next version while the compose file is still the one of %s', async (version) => {
    await stopDuringUp(apply, 'B', 'A');
    await editFile('compose.yaml', compose(version));
    const point = current()!.id;
    await applies(apply, 'C', 'A');
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });

  it('keeps the point of A when two repairs in a row did not finish and B is then rolled out', async () => {
    await applies(apply, 'B', 'A');
    expect((await rollBack()).status).toBe(200);
    const point = current()!.id;
    for (let i = 0; i < 2; i += 1) await stopDuringUp(async () => ({ ok: await enforce('B') === 200 }), 'B', 'B', () => composeUp([]));
    expect(whatRuns()).toBe('B running');
    await applies(apply, 'B', 'B');
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });

  it('keeps the point of A when the cut-short up had started a service that was stopped at the capture, and B is sent again', async () => {
    const task = { image: 'sha256:db', config: 'db', service: 'db' } as const;
    world.containers.push({ ...task, id: 'db', state: 'exited' });
    provenToRun('A');
    await stopDuringUp(apply, 'B', 'A', () => { composeUp([]); world.containers.push({ ...task, id: 'db', state: 'running' }); });
    const point = current()!.id;
    await applies(apply, 'B', 'A');
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });

  it('keeps the point of A when an edit was made before Compose started, and the next version overwrites the compose file', async () => {
    await stopsBeforeUp(() => apply('B', 'A'));
    await editFile('compose.yaml', edited);
    await editFile('.env', 'MODE=two\n');
    const point = current()!.id;
    await applies(apply, 'C', 'A');
    expect(current()?.id).toBe(point);
    expect(fileText('compose.yaml')).toBe(compose('C'));
    await expectRollbackReturnsA();
  });

  it.each<[string, string, string]>([
    ['the compose file was edited since', edited, 'B'],
    ['another version is sent', compose('A'), 'C'],
  ])('takes a new point after a version and its automatic restore both crashed when %s', async (_what, content, version) => {
    world.up = crashesTwice;
    expect((await apply('B', 'A')).ok).toBe(false);
    const point = current()!.id;
    await editFile('compose.yaml', content);
    await applies(apply, version, 'A');
    expect(current()?.id).not.toBe(point);
    stopStack();
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(content);
  });

  it.each([['', 'MODE=one\n'], [' and an env file was edited to fix the cause', 'MODE=two\n']])(
    'keeps the good point when a version and its automatic restore both crash%s, and it is sent again', async (_what, env) => {
      world.up = crashesTwice;
      expect((await apply('B', 'A')).ok).toBe(false);
      const point = current()!.id;
      expect(whatRuns()).toBe('A exited');
      expect(fileText('compose.yaml')).toBe(compose('A'));
      await editFile('.env', env);
      await applies(apply, 'B', 'A');
      expect(current()?.id).toBe(point);
      await expectRollbackReturnsA();
      expect(whatRuns()).toBe('A running');
    });

  it('keeps the good point when the repeat crashes as well', async () => {
    world.up = crashesTwice;
    expect((await apply('B', 'A')).ok).toBe(false);
    const point = current()!.id;
    world.up = crashesTwice;
    expect((await apply('B', 'A')).ok).toBe(false);
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });

  it('takes a new point for the repeat when the automatic restore worked and an env file was edited since', async () => {
    world.up = crashingUp;
    expect((await apply('B', 'A')).ok).toBe(false);
    expect(whatRuns()).toBe('A running');
    await editFile('.env', 'MODE=two\n');
    composeUp([]);
    await applies(apply, 'B', 'A');
    expect((await rollBack()).status).toBe(200);
    expect(fileText('.env')).toBe('MODE=two\n');
    expect(whatRuns()).toBe('A running');
  });

  // Whatever changed what runs since an apply that did not finish, the next one
  // that fails puts that back, and the earlier point stays for a rollback.
  describe('when something else runs by the time the version is sent again', () => {
    const imageMoved = () => { const [, version] = /web:(\w+)/.exec(fileText('compose.yaml'))!; world.tags.set(`web:${version}`, `sha256:web:${version}2`); };
    const fails = async (version: string) => { world.up = failingUp; expect((await apply(version, 'A')).ok).toBe(false); };
    const unfinished: [string, string, () => Promise<unknown>][] = [
      ['A', 'A failed', async () => { world.up = async () => { throw new Error('port is already allocated'); }; await apply('A', 'A'); }],
      ['A', 'A was cut short', () => stopDuringUp(apply, 'A', 'A')],
      ['A', 'A was cut short before Compose', () => stopsBeforeUp(() => apply('A', 'A'))],
      ['B', 'B was cut short', () => stopDuringUp(apply, 'B', 'A')],
      ['B', 'B was cut short before Compose', () => stopsBeforeUp(() => apply('B', 'A'))],
      ['B', 'B was cut short with its container made', () => stopDuringUp(apply, 'B', 'A', () => composeUp([]))],
    ];
    const changes: [string, () => Promise<unknown>][] = [
      ['one service was updated', async () => {
        const { ComposeService } = await import('../services/ComposeService');
        await ComposeService.getInstance(nodeId).updateService(STACK, 'web', false);
      }],
      ['Compose pulled and started it in a shell', async () => composeUp([])],
    ];
    const cases = unfinished.flatMap(([version, what, stop]) => changes.map(([how, change]) => [what, how, version, stop, change] as const));

    beforeEach(async () => {
      const { default: DockerController } = await import('../services/DockerController');
      vi.spyOn(DockerController.prototype, 'classifyLegacyOrphansForUpdate').mockResolvedValue({ status: 'none' } as never);
      await backup();
    });
    afterEach(() => { for (const version of ['A', 'B']) world.tags.delete(`web:${version}`); });

    it.each(cases)('puts the newer image back after %s and %s', async (_what, _how, version, stop, change) => {
      await stop();
      // One that was cut short leaves its own capture for the next sweep.
      const [point, left] = [current()!.id, candidates().length];
      imageMoved();
      await change();
      for (let i = 0; i < 2; i += 1) {
        await fails(version);
        expect(whatRuns()).toBe(`${version}2 running`);
        expect(current()?.id).toBe(point);
        expect(candidates()).toHaveLength(left);
      }
      expect(await ask('A')).toBe('200 A running');
    });

    it.each(cases)('has the newer image in a new point for the next version after %s, %s and a repeat failed', async (_what, _how, version, stop, change) => {
      await stop();
      imageMoved();
      await change();
      await fails(version);
      await fails('C');
      expect(whatRuns()).toBe(`${version}2 running`);
      await applies(apply, 'C', 'A');
      expect((await rollBack()).status).toBe(200);
      expect(whatRuns()).toBe(`${version}2 running`);
    });

    it.each(unfinished)('leaves a service running that was started since, when %s is sent again after %s', async (version, _what, stop) => {
      world.containers.forEach((c) => { c.state = 'exited'; });
      await backup();
      await stop();
      world.containers.forEach((c) => { c.state = 'running'; });
      const ran = whatRuns();
      await fails(version);
      expect(whatRuns()).toBe(ran);
    });

    it.each(unfinished.filter(([version]) => version === 'B'))('goes back to A when %s goes through in the end after %s', async (version, _what, stop) => {
      await stop();
      imageMoved();
      composeUp([]);
      await fails(version);
      await applies(apply, version, 'A');
      await expectRollbackReturnsA();
      expect(whatRuns()).toBe('A running');
    });

    it('puts A back as it was when nothing changed since B was cut short', async () => {
      const madeFrom = () => world.containers.map((c) => c.config.split('|').slice(1));
      const before = madeFrom();
      await stopDuringUp(apply, 'B', 'A');
      await fails('B');
      expect(fileText('compose.yaml')).toBe(compose('A'));
      expect(madeFrom()).toEqual(before);
      expect(whatRuns()).toBe('A running');
    });

    it.each<[string, () => Promise<unknown>]>([
      ['before Compose', () => stopsBeforeUp(() => apply('B', 'A'))],
      ['during the up', () => stopDuringUp(apply, 'B', 'A')],
    ])('keeps the service running and an env file that was edited since B was cut short %s', async (_when, stop) => {
      await stop();
      const point = current()!.id;
      await editFile('.env', 'MODE=two\n');
      await fails('B');
      expect(whatRuns()).toBe('A running');
      expect(fileText('.env')).toBe('MODE=two\n');
      expect(fileText('compose.yaml')).toBe(compose('B'));
      expect(current()?.id).toBe(point);
    });

    it('puts A back when one service runs two images by the time B is sent again and fails', async () => {
      await stopsBeforeUp(() => apply('B', 'A'));
      const point = current()!.id;
      world.containers.push({ id: 'second', image: 'sha256:other', config: 'other', state: 'running', number: '2' });
      await fails('B');
      expect(whatRuns()).toBe('A running');
      expect(fileText('compose.yaml')).toBe(compose('A'));
      expect(current()?.id).toBe(point);
    });

    it('puts the running version back, not the earlier one with the same image, when it fails twice', async () => {
      const withCommand = `${compose('A')}    command: serve\n`;
      await applies(apply, 'B', 'A', withCommand);
      const point = current()!.id;
      for (let i = 0; i < 2; i += 1) {
        world.up = failingUp;
        expect((await apply('B', 'B', withCommand)).ok).toBe(false);
        expect(fileText('compose.yaml')).toBe(withCommand);
        expect(whatRuns()).toBe('A running');
        expect(current()?.id).toBe(point);
      }
      await expectRollbackReturnsA();
    });

    it('refuses the repeat and keeps the point when what runs cannot be captured', async () => {
      await stopDuringUp(apply, 'B', 'A', () => composeUp([]));
      const [before, point] = [[...world.containers], current()!.id];
      vi.spyOn(recovery, 'captureCandidate').mockRejectedValueOnce(new Error('disk full'));
      expect((await apply('B', 'A')).error).toMatch('disk full');
      expect(world.containers).toEqual(before);
      expect(current()?.id).toBe(point);
      await applies(apply, 'B', 'A');
      await expectRollbackReturnsA();
    });

    it('puts A back when the cut-short up had only created the container of B and the repeat fails', async () => {
      await stopDuringUp(apply, 'B', 'A', successorCreated);
      await fails('B');
      expect(whatRuns()).toBe('A running');
      expect(fileText('compose.yaml')).toBe(compose('A'));
    });
  });

  it.each(['B', 'C'])('captures a second compose file that was added after B was cut short, before %s removes it', async (version) => {
    await stopsBeforeUp(() => apply('B', 'A'));
    await editFile('docker-compose.yml', edited);
    await applies(apply, version, 'A');
    expect(existsSync(path.join(world.stackDir, 'docker-compose.yml'))).toBe(false);
    expect((await rollBack()).status).toBe(200);
    expect(fileText('docker-compose.yml')).toBe(edited);
  });

  it.each(['B', 'C'])('keeps the point of A that holds the second compose file, when Sencho stops before B removes it and %s is sent', async (version) => {
    const { FileSystemService } = await import('../services/FileSystemService');
    await editFile('docker-compose.yml', edited);
    const remove = vi.spyOn(FileSystemService.prototype, 'removeAlternateRootComposeFiles').mockImplementationOnce(() => new Promise(() => undefined));
    void apply('B', 'A');
    await vi.waitFor(() => expect(remove).toHaveBeenCalled());
    (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
    (await import('../services/BlueprintService')).BlueprintService.getInstance().releaseAuthorizedDeployLock(blueprintId, nodeId);
    await startAgainAndSweep();
    expect(fileText('compose.yaml')).toBe(compose('B'));
    const point = current()!.id;
    await applies(apply, version, 'A');
    expect(existsSync(path.join(world.stackDir, 'docker-compose.yml'))).toBe(false);
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
    expect(fileText('docker-compose.yml')).toBe(edited);
  });

  it('captures an edited compose file when B was cut short before Compose and a repair has started Compose since', async () => {
    await stopsBeforeUp(() => apply('B', 'A'));
    await stopDuringUp(async () => ({ ok: await enforce('B') === 200 }), 'B', 'A');
    await editFile('compose.yaml', edited);
    await applies(apply, 'C', 'A');
    expect((await rollBack()).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(edited);
  });

  it.each(['{"version":', '{}', 'null'])('goes on without a version record that cannot be read: %s', async (unreadable) => {
    await applies(apply, 'B', 'A');
    db.setStackVersion(nodeId, STACK, unreadable);
    expect((await rollBack()).status).toBe(200);
    db.setStackVersion(nodeId, STACK, unreadable);
    await byLabel();
    await applies(apply, 'C', 'A');
    expect(await ask('A')).toBe('409 C running');
    await applies(apply, 'D', 'C');
    expect(await ask('C')).toBe('200 C running');
  });

  it('names a point by the compose file it captured, not by one saved since', async () => {
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    const attach = RollbackGenerationStore.attachImages.bind(RollbackGenerationStore);
    await editFile('compose.yaml', edited);
    vi.spyOn(RollbackGenerationStore, 'attachImages').mockImplementationOnce(async (...args) => {
      await editFile('compose.yaml', compose('A'));
      return attach(...args);
    });
    await applies(apply, 'B', 'A');
    expect(await ask('A')).toBe('409 B running');
  });

  it('does not take a compose file that was saved right after a Rollback for the one it restored', async () => {
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    const commit = RollbackGenerationStore.commitRestoreTransaction.bind(RollbackGenerationStore);
    await applies(apply, 'B', 'A');
    vi.spyOn(RollbackGenerationStore, 'commitRestoreTransaction').mockImplementationOnce(async (...args) => {
      await commit(...args);
      await editFile('compose.yaml', edited);
    });
    expect((await rollBack('A')).status).toBe(200);
    await applies(apply, 'C', 'A');
    expect(await ask('A')).toBe('409 C running');
  });

  // A point can name the version that runs and still not hold what runs: the
  // image behind its tag moved, or a service was stopped when it was taken.
  describe('when the current point names the version that runs', () => {
    const failsBeforeAnyChange = (send: () => Promise<unknown>) => async () => {
      world.up = async () => { throw new Error('port is already allocated'); };
      await send();
      world.up = null;
    };
    const unfinished: [string, () => Promise<unknown>][] = [
      ['a repair of it failed', failsBeforeAnyChange(() => enforce('A'))],
      ['it was authorized again and failed', failsBeforeAnyChange(() => apply('A', 'A'))],
      ['a repair of it was cut short before Compose', () => stopsBeforeUp(() => enforce('A'))],
      ['a repair of it was cut short after Compose started', () => stopDuringUp(async () => ({ ok: await enforce('A') === 200 }), 'A', 'A')],
      ['another version failed without a point', failsBeforeAnyChange(() => enforce('B'))],
      ['another version was cut short before Compose', () => stopsBeforeUp(() => enforce('B'))],
    ];
    const service = async () => (await import('../services/ComposeService')).ComposeService.getInstance(nodeId);
    const moveTag = () => { world.tags.set('web:A', 'sha256:web:A2'); };
    const setAll = (state: 'running' | 'exited') => world.containers.forEach((c) => { c.state = state; });
    const outdated: [string, string, () => Promise<unknown>][] = [
      ['holds an older image, after a stack update', 'A2 running', async () => { moveTag(); await (await service()).updateStack(STACK); }],
      ['holds an older image, after a deploy', 'A2 running', async () => { moveTag(); await (await service()).deployStack(STACK, undefined, true); }],
      ['holds an older image, after a backup and a deploy', 'A2 running', async () => { await backup(); moveTag(); await byLabel(); }],
      ['holds an older image, after the own Rollback and a deploy', 'A2 running', async () => {
        await applies(apply, 'B', 'A');
        expect((await rollBack()).status).toBe(200);
        moveTag();
        world.containers = [];
        await byLabel();
      }],
      ['was taken while the service was stopped, and it was started since', 'A running', async () => { setAll('exited'); await backup(); setAll('running'); }],
      ['was taken while the service was stopped, and it was deployed since', 'A running', async () => {
        setAll('exited');
        await (await service()).deployStack(STACK, undefined, true);
      }],
    ];
    const cases = outdated.flatMap(([how, ran, prepare]) => unfinished.map(([what, stop]) => [how, what, ran, prepare, stop] as const));

    beforeEach(async () => {
      const { default: DockerController } = await import('../services/DockerController');
      vi.spyOn(DockerController.prototype, 'classifyLegacyOrphansForUpdate').mockResolvedValue({ status: 'none' } as never);
    });
    afterEach(() => { world.tags.delete('web:A'); });

    it.each(cases)('and %s, brings back what ran after %s', async (_how, _what, ran, prepare, stop) => {
      await prepare();
      expect(whatRuns()).toBe(ran);
      expect(current()).toMatchObject({ gitops_generation_id: 'A' });
      await stop();
      expect(whatRuns()).toBe(ran);
      world.up = failingUp;
      expect((await apply('C', 'A')).ok).toBe(false);
      expect(whatRuns()).toBe(ran);
      await applies(apply, 'C', 'A');
      expect((await rollBack()).status).toBe(200);
      expect(whatRuns()).toBe(ran);
    });

    it.each(outdated)('and %s, brings back what ran when the repeat of a cut-short repair fails', async (_how, ran, prepare) => {
      await prepare();
      await stopDuringUp(async () => ({ ok: await enforce('A') === 200 }), 'A', 'A');
      world.up = failingUp;
      expect((await apply('A', 'A')).ok).toBe(false);
      expect(whatRuns()).toBe(ran);
    });

    const goBack = async () => {
      await applies(apply, 'B', 'A');
      expect((await rollBack()).status).toBe(200);
    };
    const upToDate: [string, () => Promise<unknown>][] = [
      ['the own Rollback', goBack],
      ['the own Rollback and a deploy that changed nothing', async () => { await goBack(); await byLabel(); }],
      ['the own Rollback and an authorization that was undone', async () => {
        await goBack();
        const [{ id }] = world.containers;
        world.up = failingUp;
        expect((await apply('A', 'A')).ok).toBe(false);
        expect(world.containers[0].id).not.toBe(id);
      }],
      ['a backup', backup],
    ];
    it.each(upToDate.flatMap(([how, prepare]) => unfinished.map(([what, stop]) => [how, what, prepare, stop] as const)))(
      'and holds what runs since %s, goes back to it after %s', async (_how, _what, prepare, stop) => {
        await prepare();
        await stop();
        await applies(apply, 'C', 'A');
        expect(await ask('A')).toBe('200 A running');
      });

    it.each([['A', 'C'], ['B', 'C'], ['B', 'B']])('leaves a service running that was started after %s was cut short before Compose, when %s fails', async (cut, next) => {
      setAll('exited');
      await stopsBeforeUp(() => apply(cut, 'A'));
      setAll('running');
      world.up = failingUp;
      const file = fileText('compose.yaml');
      expect((await apply(next, 'A')).ok).toBe(false);
      expect(whatRuns()).toBe('A running');
      expect(fileText('compose.yaml')).toBe(file);
    });
  });

  it('keeps the good point when the container the failed restore left has recovered by itself', async () => {
    world.up = crashesTwice;
    expect((await apply('B', 'A')).ok).toBe(false);
    const point = current()!.id;
    world.containers.forEach((c) => { c.state = 'running'; });
    await applies(apply, 'B', 'A');
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ['another image', async () => { world.tags.set('web:A', 'sha256:web:A2'); }, 'A2 running'],
    ['an edited env file', () => editFile('.env', 'MODE=two\n'), 'A running'],
  ])('takes a new point when both crashed and someone brought the stack up with %s since', async (_what, change, ran) => {
    world.up = crashesTwice;
    expect((await apply('B', 'A')).ok).toBe(false);
    await change();
    composeUp([]);
    expect(whatRuns()).toBe(ran);
    const env = fileText('.env');
    await applies(apply, 'B', 'A');
    world.tags.delete('web:A');
    expect((await rollBack()).status).toBe(200);
    expect(whatRuns()).toBe(ran);
    expect(fileText('.env')).toBe(env);
  });
});

describe('a stack with several services, when the rollout after one that was cut short fails', () => {
  /** `web` and `worker` change with every version and `db` never does. Only A has `old`, and only B has `extra`. */
  const several = (version: string) => {
    const only: Record<string, string> = { A: 'old', B: 'extra' };
    return ['web', 'worker', ...(only[version] ? [only[version]] : [])]
      .reduce((text, service) => `${text}  ${service}:\n    image: ${service}:${version}\n`, 'services:\n  db:\n    image: db:one\n');
  };
  const apply: Apply = (version, running) => onRemoteNode(version, running, several(version));
  const service = (name: string) => world.containers.find((c) => c.service === name)!;
  const images = () => world.containers.map((c) => `${c.image.replace('sha256:', '')} ${c.state}`).sort();
  /** The compose file on disk, and for each service its image, its state and what it was made from. */
  const project = () => ({
    file: fileText('compose.yaml'),
    services: world.containers.map((c) => `${c.service} ${c.state} ${c.config}`).sort(),
  });
  const remove = (name: string) => { world.containers = world.containers.filter((c) => c.service !== name); };
  const updateByHand = async (name: string) => {
    const { image } = servicesOf(fileText('compose.yaml'))[name];
    world.tags.set(image!, `sha256:${image}2`);
    await (await import('../services/ComposeService')).ComposeService.getInstance(nodeId).updateService(STACK, name, false);
    expect(service(name).image).toBe(`sha256:${image}2`);
  };
  const fails = async (version: string) => {
    world.up = failingUp;
    expect((await apply(version, 'A')).ok).toBe(false);
  };

  beforeEach(async () => {
    const { default: DockerController } = await import('../services/DockerController');
    vi.spyOn(DockerController.prototype, 'classifyLegacyOrphansForUpdate').mockResolvedValue({ status: 'none' } as never);
    await editFile('compose.yaml', several('A'));
    composeUp([]);
    provenToRun('A');
    await backup();
  });
  afterEach(() => { for (const version of ['A', 'B']) world.tags.delete(`worker:${version}`); });

  const beforeCompose = () => stopsBeforeUp(() => apply('B', 'A'));
  const changes: [string, () => unknown][] = [
    ['nothing changed since', () => undefined],
    ['one service stopped since', () => { service('worker').state = 'exited'; }],
    ['the service B drops is gone', () => remove('old')],
    ['one service was updated by hand', () => updateByHand('worker')],
    ['one service was updated by hand and another stopped', async () => { await updateByHand('worker'); service('web').state = 'exited'; }],
    ['one service was replaced by hand', () => { Object.assign(service('worker'), { id: 'by-hand', image: 'sha256:worker:X', config: 'by hand' }); }],
  ];
  const cuts: [string, () => Promise<unknown>, typeof changes][] = [
    ['before Compose', beforeCompose, changes],
    ['before it had stopped anything', () => stopDuringUp(apply, 'B', 'A'), changes.slice(0, 3)],
    ['after it had removed a service', () => stopDuringUp(apply, 'B', 'A', () => remove('web')), changes.slice(0, 3)],
    ['after it had created a service and not started it', () => stopDuringUp(apply, 'B', 'A', () => {
      composeUp([], ['web']);
      service('web').state = 'created';
    }), changes.slice(0, 3)],
  ];
  it.each(cuts.flatMap(([when, cut, since]) => since.flatMap(([what, change]) => (
    ['A', 'B', 'C'].map((next) => [next, when, what, cut, change] as const)
  ))))('puts all of A back when %s fails after B was cut short %s and %s', async (next, _when, _what, cut, change) => {
    const [before, point] = [project(), current()!.id];
    expect(before.services).toHaveLength(4);
    await cut();
    await change();
    await fails(next);
    expect(project()).toEqual(before);
    expect(current()?.gitops_generation_id).toBe('A');
    expect(current()?.id).not.toBe(point);
    service('web').state = 'exited';
    expect((await rollBack('A')).status).toBe(200);
    expect(project()).toEqual(before);
  });

  it.each(['A', 'B', 'C'])('puts A back with the service that was down then, when it was started before %s fails', async (next) => {
    service('worker').state = 'exited';
    await backup();
    await beforeCompose();
    service('worker').state = 'running';
    await fails(next);
    expect(images()).toEqual(['db:one running', 'old:A running', 'web:A running']);
    expect(fileText('compose.yaml')).toBe(several('A'));
  });

  it.each(['B', 'C'])('puts back a new service that already ran, with the file it was made from, when %s fails', async (next) => {
    await stopDuringUp(apply, 'B', 'A', () => composeUp([], ['web']));
    await fails(next);
    expect(images()).toEqual(['db:one running', 'web:B running', 'worker:A running']);
    expect(fileText('compose.yaml')).toBe(several('B'));
  });

  it('leaves a service stopped that someone stopped, when A was cut short and fails again', async () => {
    await stopsBeforeUp(() => apply('A', 'A'));
    service('worker').state = 'exited';
    await fails('A');
    expect(images()).toEqual(['db:one running', 'old:A running', 'web:A running']);
    expect(fileText('compose.yaml')).toBe(several('A'));
    expect((await rollBack('A')).status).toBe(200);
    expect(images()).toEqual(['db:one running', 'old:A running', 'web:A running', 'worker:A running']);
  });

  it('puts all of A back when an earlier release had cut B short, and a service was down for one more try', async () => {
    const before = project();
    await beforeCompose();
    takenByAnEarlierRelease();
    service('web').state = 'exited';
    await stopDuringUp(apply, 'B', 'A');
    service('web').state = 'running';
    await fails('B');
    expect(project()).toEqual(before);
  });
});

/**
 * A link that leads into another stack stops a rollback before it writes. What
 * the node says about the versions must then be what it said before.
 */
describe('a link that stands in the way of putting files back', () => {
  const apply = onRemoteNode;
  const NOTE = 'The automatic rollback failed: a link in the stack leads somewhere a rollback must not write. It did not restore the previous version.';
  const other = () => path.join(path.dirname(world.stackDir), 'other');
  const env = () => path.join(world.stackDir, '.env');
  const linkEnv = async () => {
    await fsPromises.rm(env(), { force: true });
    await fsPromises.symlink('../other/.env', env());
  };
  const unlinkEnv = async () => {
    await fsPromises.rm(env());
    await editFile('.env', 'MODE=one\n');
  };
  /** Every file of both stacks, a link by where it leads. */
  const files = async () => Object.fromEntries(await Promise.all([world.stackDir, other()].flatMap(async (dir) => (
    Promise.all((await fsPromises.readdir(dir)).sort().map(async (name) => {
      const file = path.join(dir, name);
      return [file, await fsPromises.readlink(file).then((to) => `-> ${to}`, () => fsPromises.readFile(file, 'utf8'))];
    }))
  ))).then((perStack) => perStack.flat())) as Record<string, string>;
  const otherIsUntouched = async () => {
    expect(await fsPromises.readFile(path.join(other(), '.env'), 'utf8')).toBe('OTHER=1\n');
    expect(await fsPromises.readFile(path.join(other(), 'compose.yaml'), 'utf8')).toBe(compose('other'));
  };
  /** All that a rollback which is refused must leave as it is. */
  const state = async () => ({
    files: await files(), record: db.getStackVersion(nodeId, STACK), runOpen: db.isComposeRunOpen(nodeId, STACK),
    points: allPoints(), current: current(), containers: structuredClone(world.containers),
  });
  const refusedByTheLink = { status: 409, body: { code: 'restore_link_refused', failureClass: 'pre_mutation' } };

  beforeEach(async () => {
    await fsPromises.mkdir(other(), { recursive: true });
    await fsPromises.writeFile(path.join(other(), 'compose.yaml'), compose('other'));
    await fsPromises.writeFile(path.join(other(), '.env'), 'OTHER=1\n');
  });
  afterEach(() => fsPromises.rm(other(), { recursive: true, force: true }));

  it.each([['by name', 'A'], ['without a name', undefined]])('changes no record when a rollback %s is refused, and the version stays available', async (_how, version) => {
    await applies(apply, 'B', 'A');
    await linkEnv();
    const before = await state();
    expect(await rollBack(version)).toMatchObject(refusedByTheLink);
    expect(await state()).toEqual(before);
    await unlinkEnv();
    await expectRollbackReturnsA();
    expect(world.containers).toMatchObject([{ image: 'sha256:web:A', state: 'running' }]);
  });

  it('still names the running version on the next rollout after a refused rollback', async () => {
    await applies(apply, 'B', 'A');
    await linkEnv();
    expect(await rollBack()).toMatchObject(refusedByTheLink);
    await unlinkEnv();
    await applies(apply, 'C', 'B');
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
  });

  it('refuses the rollback of a rollout on this node with the same answer', async () => {
    await applies(onControlInstance, 'B', 'A');
    await linkEnv();
    const before = await state();
    const { restoreTargetToGeneration } = await import('../services/gitops/rolloutRecovery');
    const send = () => restoreTargetToGeneration({
      app: { id: 'application' } as never, stackName: STACK, nodeId, generationId: 'A', actor: 'operator', role: 'admin', scopedActions: ['stack:deploy'],
    });
    expect(await send()).toMatchObject({ ok: false, code: 'restore_link_refused', failureClass: 'pre_mutation' });
    expect(await state()).toEqual(before);
    await unlinkEnv();
    expect(await send()).toMatchObject({ ok: true });
    expect(fileText('compose.yaml')).toBe(compose('A'));
  });

  it.each<[string, Apply]>([
    ['the control instance itself', onControlInstance],
    ['a remote node', onRemoteNode],
  ])('keeps the version before a rollout on %s that fails while the link appears', async (where, send) => {
    const point = await (async () => {
      world.up = async () => { composeUp([]); await linkEnv(); throw new Error('crashed'); };
      const outcome = await send('B', 'A');
      expect(outcome.ok).toBe(false);
      expect(outcome.error, where).toContain(NOTE);
      return current()!;
    })();
    await otherIsUntouched();
    expect(await fsPromises.readlink(env())).toBe('../other/.env');
    expect(point).toMatchObject({ gitops_generation_id: 'A', status: 'active' });
    expect(db.isComposeRunOpen(nodeId, STACK)).toBe(true);
    expect(JSON.parse(db.getStackVersion(nodeId, STACK)!)).toMatchObject({ version: { generationId: 'A' }, next: { generationId: 'B' } });

    await unlinkEnv();
    await expectRollbackReturnsA();
    expect(db.isComposeRunOpen(nodeId, STACK)).toBe(false);
    await applies(send, 'C', 'A');
    expect(await rollBackTo('A')).toEqual({ status: 200, code: undefined, compose: compose('A') });
  });

  it('keeps the earlier point when the running version is sent again and fails while the link appears', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    world.up = async () => { world.containers = []; await linkEnv(); throw new Error('crashed'); };
    const outcome = await apply('B', 'B');
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain('were changed since its recovery point was taken, so nothing was put back');
    await otherIsUntouched();
    expect(candidates()).toEqual([]);
    expect(current()).toMatchObject({ id: point, status: 'active' });
    await unlinkEnv();
    await expectRollbackReturnsA();
  });

  it('puts nothing back through a link made after a rollout was cut short, and keeps its point', async () => {
    await stopDuringUp(apply, 'B', 'A', () => composeUp([]));
    const point = current()!.id;
    world.containers.forEach((c) => { c.state = 'exited'; });
    await linkEnv();
    world.up = failingUp;
    const outcome = await apply('B', 'A');
    expect(outcome.ok).toBe(false);
    await otherIsUntouched();
    expect(await fsPromises.readlink(env())).toBe('../other/.env');
    expect(await rollBack()).toMatchObject(refusedByTheLink);
    await unlinkEnv();
    expect(current()?.id).toBe(point);
    await expectRollbackReturnsA();
  });

  it('names what ran when a rollout stops before Compose and its files cannot go back for the link', async () => {
    await applies(apply, 'B', 'A');
    const { ComposeService } = await import('../services/ComposeService');
    vi.spyOn(ComposeService.prototype, 'deployStack').mockImplementationOnce(async () => { await linkEnv(); throw new Error('refused'); });
    expect((await apply('C', 'B')).ok).toBe(false);
    await otherIsUntouched();
    expect(fileText('compose.yaml')).toBe(compose('B'));
    expect(db.isComposeRunOpen(nodeId, STACK)).toBe(false);
    await unlinkEnv();
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
    expect(world.containers).toMatchObject([{ image: 'sha256:web:B', state: 'running' }]);
  });
});

/** A stack without a recovery point: its Rollback restores the backup of its files. */
describe('a rollback from the file backup of a stack that has a version', () => {
  beforeEach(async () => {
    const { FileSystemService } = await import('../services/FileSystemService');
    await FileSystemService.getInstance(nodeId).backupStackFiles(STACK);
    await applies(onRemoteNode, 'B', 'A');
    expect(await recovery.releaseGeneration(current()!.id, 'operator')).toMatchObject({ ok: true });
    expect(current()).toBeUndefined();
    // Released points leave their empty folder next to the backup's files.
    await fsPromises.rm(path.join(process.env.DATA_DIR!, 'backups', String(nodeId), STACK, 'generations'), { recursive: true });
  });

  const all = () => ({ compose: fileText('compose.yaml'), record: db.getStackVersion(nodeId, STACK), runOpen: db.isComposeRunOpen(nodeId, STACK) });

  it.each<[string, () => Promise<unknown>]>([
    ['the image could not be downloaded', async () => {
      const { ComposeService } = await import('../services/ComposeService');
      vi.spyOn(ComposeService.prototype as unknown as { acquireImagesForUp: () => Promise<string[]> }, 'acquireImagesForUp')
        .mockRejectedValueOnce(new Error('the image could not be downloaded'));
    }],
    ['the name is in use', async () => {
      const { ComposeService, ComposeProjectClaimError } = await import('../services/ComposeService');
      vi.spyOn(ComposeService.prototype as unknown as { assertDeployProjectClaimSafe: () => Promise<void> }, 'assertDeployProjectClaimSafe')
        .mockRejectedValue(new ComposeProjectClaimError('the name is in use'));
    }],
  ])('still names the running version when it is undone because %s', async (why, stop) => {
    const before = all();
    expect(before.runOpen).toBe(false);
    await stop();
    const res = await rollBack();
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.error).toContain(why);
    expect(all()).toEqual(before);
    expect(await backup()).toMatchObject({ gitops_generation_id: 'B' });
  });

  it('names no version when Compose fails after it began, and keeps the restored files', async () => {
    world.up = async () => { throw new Error('up failed'); };
    const res = await rollBack();
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(all()).toMatchObject({ compose: compose('A'), runOpen: true });
    expect(await backup()).toMatchObject({ gitops_generation_id: null });
  });

  it('names no version when it goes through, because nothing says which one the backup was', async () => {
    const res = await rollBack();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(all()).toMatchObject({ compose: compose('A'), runOpen: false });
    expect(await backup()).toMatchObject({ gitops_generation_id: null });
  });
});
