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
import path from 'path';
import { existsSync, promises as fsPromises, readFileSync } from 'fs';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';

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
  /** Runs in place of the next `up`: fail it, or never return from it. */
  up: null as null | (() => Promise<void>),
  listFails: false,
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

/**
 * `docker compose up`: keep the container whose configuration is unchanged,
 * replace any other. One an earlier up created and never started stays that
 * way, and the up still succeeds. A service at scale 0 keeps no container.
 */
function composeUp(args: readonly string[]): void {
  if (/scale: 0/.test(overrideOf(args) ?? '')) {
    world.containers = [];
    return;
  }
  const image = imageOf(args);
  const config = `${image}|${fileText('compose.yaml')}|${fileText('.env')}`;
  const kept = world.containers.find((c) => c.config === config);
  if (kept) {
    if (kept.state !== 'created') kept.state = 'running';
    world.containers = world.containers.filter((c) => c === kept || (c.service ?? 'web') !== 'web');
    return;
  }
  world.created += 1;
  world.containers = [{ id: `container-${world.created}`, image: world.tags.get(image) ?? `sha256:${image}`, config, state: 'running' }];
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
        if (args.includes('up')) {
          const instead = world.up;
          world.up = null;
          try {
            if (instead) await instead();
            else composeUp(args);
          } catch {
            code = 1;
          }
        }
        child.stdout.emit('data', Buffer.from(JSON.stringify({ name: STACK, services: { web: { image: imageOf([]) } } })));
        child.emit('close', code);
      });
      return child;
    }),
  };
});

vi.mock('../utils/debug', () => ({ isDebugEnabled: () => false }));

const docker = {
  listVolumes: async () => ({ Volumes: [] }),
  listNetworks: async () => [],
  listContainers: async () => {
    if (world.listFails) throw new Error('daemon unreachable');
    return world.containers.map((c) => ({
      Id: c.id, State: c.state, Names: [`/${c.id}`], Mounts: [],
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
const markerFor = (generationId: string, lastApplied: number) => JSON.stringify({
  blueprintId, revision: 1, lastApplied, applicationId: 'application', generationId, artifactSetId: `artifacts-${generationId}`,
});

beforeEach(async () => {
  (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
  Object.assign(world, { containers: [], up: null, listFails: false });
  await fsPromises.rm(world.stackDir, { recursive: true, force: true });
  await fsPromises.mkdir(world.stackDir, { recursive: true });
  db.getDb().prepare('DELETE FROM stack_update_recovery_generations').run();

  // Version A runs.
  await fsPromises.writeFile(path.join(world.stackDir, 'compose.yaml'), compose('A'));
  await fsPromises.writeFile(path.join(world.stackDir, '.env'), 'MODE=one\n');
  await fsPromises.writeFile(path.join(world.stackDir, '.blueprint.json'), markerFor('A', 1));
  composeUp([]);

  const { default: DockerController } = await import('../services/DockerController');
  vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue(docker as never);
  vi.spyOn(DockerController.prototype, 'getLegacyOrphanContainersByStack').mockResolvedValue([]);
  const { ComposeService } = await import('../services/ComposeService');
  const inner = ComposeService.prototype as unknown as Record<string, () => Promise<unknown>>;
  for (const guard of ['assertProjectClaimForUp', 'ensureExternalNetworksForDeploy', 'noteComposeVersionSkew', 'refreshExposureCache', 'assertNoHookVolumeCleanup', 'assertNoSecretVolumeUse']) {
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

/** One apply of a rollout: `running` is the version the control instance last saw acknowledged. */
type Apply = (version: string, running: string, content?: string) => Promise<{ ok: boolean; error?: string }>;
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
      recoveryBinding: { generationId: running, artifactSetId: `artifacts-${running}`, sourceAcceptanceRef: null },
    });
  return { ok: res.status === 200, error: res.body.error };
};

/** An apply of the version the node acknowledged that takes no point, as Enforce sends it. */
const enforce = async (version: string) => (await request(app)
  .post('/api/blueprints/apply-local')
  .set('Authorization', machineCredential())
  .send({
    stackName: STACK, composeContent: compose(version), markerContent: markerFor(version, applied += 1), allowGitManagedContent: true,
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
    recoveryBinding: { gitops_generation_id: running, gitops_artifact_set_id: `artifacts-${running}`, gitops_source_acceptance_ref: null },
  });
  return { ok: outcome.status === 'active', error: outcome.error };
};

async function applies(apply: Apply, version: string, running: string, content?: string) {
  expect(await apply(version, running, content)).toEqual({ ok: true, error: undefined });
}

const current = () => db.getCurrentStackUpdateRecovery(nodeId, STACK);
const candidates = () => db.listStackUpdateRecoveryGenerationsForNode(nodeId).filter((row) => row.status === 'candidate');

async function rollBack(expectedGitopsGenerationId?: string) {
  return request(app)
    .post(`/api/stacks/${STACK}/rollback`)
    .set('Authorization', machineCredential())
    .send(expectedGitopsGenerationId ? { expectedGitopsGenerationId } : {});
}

/** The rollback an operator asks for returns version A: its file and its image. */
async function expectRollbackReturnsA() {
  expect(current()).toMatchObject({ gitops_generation_id: 'A' });
  const res = await rollBack('A');
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(fileText('compose.yaml')).toBe(compose('A'));
  expect(fileText('.env')).toBe('MODE=one\n');
}

/** Sencho stops while its `up` runs, and starts again. */
async function stopDuringUp(apply: Apply, version: string, running: string, partial: () => void = () => undefined) {
  await new Promise<void>((reached) => {
    world.up = () => { partial(); reached(); return new Promise(() => undefined); };
    void apply(version, running);
  });
  (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
  const { BlueprintService } = await import('../services/BlueprintService');
  BlueprintService.getInstance().releaseAuthorizedDeployLock(blueprintId, nodeId);
  await recovery.reconcileInterruptedRestoresAtStartup();
}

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
  const newPoint = async (previous: string) => {
    expect(current()?.id).not.toBe(previous);
    expect(current()).toMatchObject({ gitops_generation_id: 'B', status: 'active', phase: 'immediate_verified' });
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
    await newPoint(point);
    const res = await rollBack();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(fileText('compose.yaml')).toBe(edited);
  });

  it('takes a point when a changed env file makes Compose replace the container', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await editFile('.env', 'MODE=two\n');
    await applies(apply, 'B', 'B');
    await newPoint(point);
  });

  it('takes a point when Compose replaces a container someone recreated by hand', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    world.containers = [{ id: 'by-hand', image: 'sha256:by-hand', config: 'by-hand', state: 'running' }];
    await applies(apply, 'B', 'B');
    await newPoint(point);
    expect(JSON.parse(current()!.services_json)[0].replicas[0]).toMatchObject({ containerId: 'by-hand', imageId: 'sha256:by-hand' });
  });

  it('labels the point with the version the node has when the control instance still names the one before', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await editFile('.env', 'MODE=two\n');
    await applies(apply, 'B', 'A');
    await newPoint(point);
    expect((await rollBack('A')).body.code).toBe('RECOVERY_POINT_MISMATCH');
  });

  it('takes a point when a leftover compose file would be removed', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await fsPromises.writeFile(path.join(world.stackDir, 'docker-compose.yml'), 'services: {}\n');
    await applies(apply, 'B', 'B');
    await newPoint(point);
  });

  it('takes a point when it cannot tell what happened to the containers', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    const settle = recovery.keepIfContainersReplaced.bind(recovery);
    vi.spyOn(recovery, 'keepIfContainersReplaced').mockImplementationOnce(async (...args) => {
      world.listFails = true;
      try {
        return await settle(...args);
      } finally {
        world.listFails = false;
      }
    });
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

  it('leaves the earlier point and the containers alone when the up fails before it changes one', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    const container = world.containers[0].id;
    world.up = async () => { throw new Error('up failed'); };
    expect((await apply('B', 'B')).ok).toBe(false);
    expect(world.containers[0].id).toBe(container);
    expect(current()?.id).toBe(point);
    expect(candidates()).toEqual([]);
    await expectRollbackReturnsA();
  });

  it('puts back what ran before it when the up fails after it replaced a container', async () => {
    await applies(apply, 'B', 'A');
    const container = world.containers[0].image;
    world.up = async () => {
      world.containers = [{ id: 'half-made', image: 'sha256:half-made', config: 'half-made', state: 'exited' }];
      throw new Error('up failed');
    };
    const compensate = vi.spyOn(recovery, 'compensateWithCandidate');
    expect((await apply('B', 'B')).ok).toBe(false);
    expect(compensate).toHaveBeenCalledTimes(1);
    expect(JSON.parse(current()!.services_json)[0].replicas[0].imageId).toBe(container);
    expect(world.containers[0]).toMatchObject({ state: 'running' });
    expect(world.containers[0].id).not.toBe('half-made');
  });

  it('keeps the earlier point when Sencho stops during the up and no container was replaced', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await stopDuringUp(apply, 'B', 'B');
    expect(current()?.id).toBe(point);
    await applies(apply, 'B', 'B');
    expect(current()?.id).toBe(point);
    expect(candidates()).toEqual([]);
    await expectRollbackReturnsA();
  });

  it('keeps its own point when Sencho stops during the up after a container was replaced', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    const [container] = world.containers;
    await stopDuringUp(apply, 'B', 'B', () => {
      world.containers = [{ ...container, id: 'replaced' }];
    });
    expect(current()?.id).not.toBe(point);
    expect(JSON.parse(current()!.services_json)[0].replicas[0].containerId).toBe(container.id);
    expect(candidates()).toEqual([]);
  });

  it('leaves its point for a later sweep when the containers cannot be listed at the next start', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    const [container] = world.containers;
    await stopDuringUp(apply, 'B', 'B', () => {
      world.containers = [{ ...container, id: 'replaced' }];
      world.listFails = true;
    });
    expect(current()?.id).toBe(point);
    expect(candidates()).toHaveLength(1);
    world.listFails = false;
    await recovery.reconcileInterruptedRestoresAtStartup();
    expect(current()?.id).not.toBe(point);
    expect(candidates()).toEqual([]);
  });

  it('takes up its own point when it is sent again after a stop that had replaced a container', async () => {
    await applies(apply, 'B', 'A');
    const [container] = world.containers;
    await stopDuringUp(apply, 'B', 'B', () => {
      world.containers = [{ ...container, id: 'replaced', config: 'half-made' }];
    });
    const point = current()!.id;
    await applies(apply, 'B', 'B');
    expect(current()).toMatchObject({ id: point, status: 'active', phase: 'immediate_verified' });
    expect(JSON.parse(current()!.services_json)[0].replicas[0].containerId).toBe(container.id);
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

  it('keeps its own point when Sencho stops after the old container was stopped and before it was removed', async () => {
    await applies(apply, 'B', 'A');
    const [container] = world.containers;
    await editFile('.env', 'MODE=two\n');
    await stopDuringUp(apply, 'B', 'B', () => {
      container.state = 'exited';
      world.containers.push({ ...container, id: 'half-made', config: 'half-made' });
    });
    const point = current()!;
    expect(point).toMatchObject({ gitops_generation_id: 'B', status: 'active' });
    expect(candidates()).toEqual([]);
    await applies(apply, 'B', 'B');
    expect(current()?.id).toBe(point.id);
    expect((await rollBack('B')).status).toBe(200);
    expect(fileText('compose.yaml')).toBe(compose('B'));
    expect(world.containers).toMatchObject([{ image: container.image, state: 'running' }]);
  });

  it('keeps the earlier point when the machine restarts during the up and every container is only stopped', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await stopDuringUp(apply, 'B', 'B', () => {
      world.containers[0].state = 'exited';
      // Neither another service nor a one-off run replaces it.
      world.containers.push(
        { ...world.containers[0], id: 'other-service', service: 'worker' },
        { ...world.containers[0], id: 'one-off', oneOff: true },
      );
    });
    expect(current()?.id).toBe(point);
    await applies(apply, 'B', 'B');
    expect(current()?.id).toBe(point);
    expect(candidates()).toEqual([]);
    await expectRollbackReturnsA();
  });

  /** What Compose leaves when it is killed right after it created the container that replaces the old one. */
  const successorCreated = () => {
    const config = `${imageOf([])}|${fileText('compose.yaml')}|${fileText('.env')}`;
    world.containers.push({ ...world.containers[0], id: 'successor', config, state: 'created' });
  };

  it('keeps its own point when Sencho is back while the old container is still stopping', async () => {
    await applies(apply, 'B', 'A');
    const [old] = world.containers;
    await editFile('.env', 'MODE=two\n');
    await stopDuringUp(apply, 'B', 'B', successorCreated);
    old.state = 'exited';
    await applies(apply, 'B', 'B');
    expect(world.containers).toMatchObject([{ id: 'successor', state: 'created' }]);
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
    expect(world.containers).toMatchObject([{ image: old.image, state: 'running' }]);
  });

  it('goes on with its own point when the old container stopped only after Sencho was back', async () => {
    await applies(apply, 'B', 'A');
    const [old] = world.containers;
    await editFile('.env', 'MODE=two\n');
    // Compose had asked for the stop, and nothing else shows yet.
    await stopDuringUp(apply, 'B', 'B');
    old.state = 'exited';
    await backup();
    expect(await rollBackTo('B')).toMatchObject({ status: 409, code: 'RECOVERY_POINT_MISMATCH' });
  });

  it('restores what ran before the apply when a container it stopped is replaced by the next one', async () => {
    await applies(apply, 'B', 'A');
    const [old] = world.containers;
    await editFile('.env', 'MODE=two\n');
    await stopDuringUp(apply, 'B', 'B');
    old.state = 'exited';
    await applies(apply, 'B', 'B');
    expect(candidates()).toEqual([]);
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
    expect(world.containers).toMatchObject([{ image: old.image, state: 'running' }]);
  });

  it('keeps the point it left when it is sent again and refused before Compose starts', async () => {
    await applies(apply, 'B', 'A');
    const [old] = world.containers;
    await editFile('.env', 'MODE=two\n');
    await stopDuringUp(apply, 'B', 'B');
    old.state = 'exited';
    const { ComposeService } = await import('../services/ComposeService');
    vi.spyOn(ComposeService.prototype, 'deployStack').mockRejectedValueOnce(new Error('refused before Compose'));
    expect(await apply('B', 'B')).toMatchObject({ ok: false });
    expect(candidates()).toHaveLength(1);
    await applies(apply, 'B', 'B');
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
    expect(world.containers).toMatchObject([{ image: old.image, state: 'running' }]);
  });

  it('starts again what the cut-short apply stopped when the next one fails', async () => {
    await applies(apply, 'B', 'A');
    const [old] = world.containers;
    await stopDuringUp(apply, 'B', 'B');
    old.state = 'exited';
    world.up = async () => { throw new Error('up failed'); };
    expect((await apply('B', 'B')).ok).toBe(false);
    expect(world.containers).toMatchObject([{ image: old.image, state: 'running' }]);
  });

  it('does not go on with the point it left once a newer version has been applied', async () => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'B', 'B');
    await applies(apply, 'C', 'B');
    await editFile('.env', 'MODE=two\n');
    await applies(apply, 'C', 'C');
    expect(await rollBackTo('C')).toEqual({ status: 200, code: undefined, compose: compose('C') });
  });

  it('refuses to go on with the point it left while a file restore of the stack is still open', async () => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'B', 'B');
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    vi.spyOn(RollbackGenerationStore, 'hasPendingRestoreIntent').mockResolvedValue(true);
    expect((await apply('B', 'B')).error).toMatch(/interrupted restore in progress/);
  });

  it('takes a new point when the one it left is no longer complete', async () => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'B', 'B');
    const [left] = candidates();
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    await fsPromises.rm(path.join(RollbackGenerationStore.getGenerationDir(nodeId, STACK, left.id), 'files', 'compose.yaml'));
    await editFile('.env', 'MODE=two\n');
    await applies(apply, 'B', 'B');
    expect(current()?.id).not.toBe(left.id);
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
  });

  it('still holds the point it left when it is cut short a second time, long after the first', async () => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'B', 'B');
    const [left] = candidates();
    db.updateStackUpdateRecoveryGeneration(left.id, { operation_lease_expires_at: 1 });
    await stopDuringUp(apply, 'B', 'B');
    expect(candidates()).toMatchObject([{ id: left.id }]);
  });

  it('drops the point it left once its operation is long over and nothing has changed', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await stopDuringUp(apply, 'B', 'B');
    const [left] = candidates();
    const expireAndSweep = async () => {
      db.updateStackUpdateRecoveryGeneration(left.id, { operation_lease_expires_at: 1 });
      await recovery.reconcileInterruptedRestoresAtStartup();
    };
    world.containers[0].state = 'exited';
    await expireAndSweep();
    expect(candidates()).toHaveLength(1);
    world.containers[0].state = 'running';
    await expireAndSweep();
    expect(candidates()).toEqual([]);
    expect(current()?.id).toBe(point);
  });

  it('keeps the earlier point when the up was only adding a replica', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await stopDuringUp(apply, 'B', 'B', () => {
      world.containers.push({ ...world.containers[0], id: 'second', number: '2', state: 'created' });
    });
    expect(current()?.id).toBe(point);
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

  it('does not let a point it left replace one that was restored since', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    await stopDuringUp(apply, 'B', 'B', () => { world.listFails = true; });
    expect(candidates()).toHaveLength(1);
    world.listFails = false;
    expect((await rollBack('A')).status).toBe(200);
    await recovery.reconcileInterruptedRestoresAtStartup();
    expect(current()).toMatchObject({ id: point, status: 'restored_current' });
    expect(candidates()).toEqual([]);
    await expectRollbackReturnsA();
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

  it('does not let a point left by an earlier apply replace the one the rollback was restoring', async () => {
    await applies(apply, 'B', 'A');
    const point = current()!.id;
    // Docker cannot be read at either start, so the leftover waits for the next sweep.
    await stopDuringUp(apply, 'B', 'B', () => { world.listFails = true; });
    world.listFails = false;
    await stopDuringRollback(() => {
      world.containers = [{ id: 'half-made', image: 'sha256:web:A', config: 'half-made', state: 'exited' }];
      world.listFails = true;
    });
    expect(current()).toMatchObject({ id: point, status: 'recovery_required' });
    expect(candidates()).toHaveLength(1);
    world.listFails = false;
    await recovery.reconcileInterruptedRestoresAtStartup();
    expect(candidates()).toEqual([]);
    expect(current()).toMatchObject({ id: point, status: 'recovery_required' });
    await expectRollbackReturnsA();
  });

  it('takes a point when what the earlier one holds is no longer complete', async () => {
    const point = await cutShort();
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    await fsPromises.rm(RollbackGenerationStore.getGenerationDir(nodeId, STACK, point), { recursive: true });
    await applies(apply, 'B', 'B');
    expect(current()?.id).not.toBe(point);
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

  it('does not name the version the marker kept when a backup taken after a rollback was released', async () => {
    await applies(apply, 'B', 'A');
    expect((await rollBack('A')).status).toBe(200);
    await backup();
    expect(await recovery.releaseGeneration(current()!.id, 'operator')).toMatchObject({ ok: true });
    await applies(apply, 'C', 'B');
    expect(await rollBackTo('B')).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('C') });
    expect((await rollBack()).body).toMatchObject({ gitopsGenerationId: null });
    expect(fileText('compose.yaml')).toBe(compose('A'));
  });

  it('does not name the version the marker kept when a backup taken after a stop was released', async () => {
    await applies(apply, 'B', 'A');
    await stopDuringUp(apply, 'C', 'B', () => composeUp([]));
    await backup();
    expect(await recovery.releaseGeneration(current()!.id, 'operator')).toMatchObject({ ok: true });
    await applies(apply, 'D', 'B');
    expect(await rollBackTo('B')).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('D') });
    expect((await rollBack()).body).toMatchObject({ gitopsGenerationId: null });
    expect(fileText('compose.yaml')).toBe(compose('C'));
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

describe('naming the version a stack backup holds', () => {
  const apply = onRemoteNode;

  /** An up that leaves the new container created and reports success. */
  const neverStarts = async () => { composeUp([]); world.containers[0].state = 'created'; };

  it('names none for a version whose container was created and never started', async () => {
    await applies(apply, 'B', 'A');
    world.up = neverStarts;
    await applies(apply, 'C', 'B');
    await backup();
    await applies(apply, 'D', 'C');
    expect(await rollBackTo('C')).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('D') });
  });

  it('names it once its container has run', async () => {
    await applies(apply, 'B', 'A');
    world.up = neverStarts;
    await applies(apply, 'C', 'B');
    await backup();
    world.containers[0].state = 'running';
    await backup();
    expect(await rollBackTo('C')).toEqual({ status: 200, code: undefined, compose: compose('C') });
  });

  it('names none while a container keeps restarting', async () => {
    await applies(apply, 'B', 'A');
    world.containers[0].state = 'restarting';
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
    await backup();
    expect((await rollBackTo('B')).status).toBe(409);
  });

  it('names the version while its container is still the one that runs', async () => {
    await applies(apply, 'B', 'A');
    world.containers.push({ ...world.containers[0], id: 'successor', state: 'created' });
    await backup();
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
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

  it('names none after a stop during a rollout', async () => {
    await stopDuringUp(apply, 'B', 'A', () => composeUp([]));
    await backup();
    await backup();
    for (const version of ['A', 'B']) expect((await rollBackTo(version)).status).toBe(409);
    await applies(apply, 'C', 'A');
    for (const version of ['A', 'B']) expect((await rollBackTo(version)).status).toBe(409);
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

  it('names none when the marker on the node cannot be read', async () => {
    await applies(apply, 'B', 'A');
    await editFile('.blueprint.json', 'not a marker');
    await backup();
    expect(await rollBackTo('A')).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('B') });
  });

  it('names no version once an apply that takes no point replaced a restored one', async () => {
    await applies(apply, 'B', 'A');
    expect((await rollBack()).status).toBe(200);
    expect(await enforce('B')).toBe(200);
    await applies(apply, 'C', 'B');
    expect(await rollBackTo('A')).toEqual({ status: 409, code: 'RECOVERY_POINT_MISMATCH', compose: compose('C') });
  });

  it('goes by the node when an earlier release named a backup after the wrong version', async () => {
    await applies(apply, 'B', 'A');
    const { id } = await backup();
    db.getDb().prepare('UPDATE stack_update_recovery_generations SET gitops_generation_id = ? WHERE id = ?').run('A', id);
    await applies(apply, 'C', 'B');
    expect(await rollBackTo('B')).toEqual({ status: 200, code: undefined, compose: compose('B') });
  });
});
