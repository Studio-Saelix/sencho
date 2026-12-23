/**
 * What a Git-managed rollout leaves to roll back to when the version it
 * applies is the one the node already has: a rollout the control instance sends
 * again after it restarted, or a new authorization of the running version.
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

interface FakeContainer { id: string; image: string; config: string; state: 'running' | 'exited' }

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
/** The image a compose file names; a recovery up is given its tag by the override. */
const imageOf = (args: readonly string[]) => {
  const override = args.find((arg) => /\.sencho-recovery-[^/]+\.yml$/.test(arg));
  const text = override ? readFileSync(override, 'utf8') : fileText('compose.yaml');
  return (/image:\s*"?([^"\s]+)/.exec(text) ?? [])[1] ?? 'none';
};

/** `docker compose up`: keep the container whose configuration is unchanged, replace any other. */
function composeUp(args: readonly string[]): void {
  const image = imageOf(args);
  const config = `${image}|${fileText('compose.yaml')}|${fileText('.env')}`;
  const kept = world.containers.find((c) => c.config === config);
  if (kept) {
    kept.state = 'running';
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
      Labels: { 'com.docker.compose.project': STACK, 'com.docker.compose.service': 'web' },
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
    await fsPromises.writeFile(path.join(world.stackDir, '.env'), 'MODE=two\n');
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
    await fsPromises.writeFile(path.join(world.stackDir, '.env'), 'MODE=two\n');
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
    await fsPromises.writeFile(path.join(world.stackDir, '.env'), 'MODE=two\n');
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
    expect(candidates()).toEqual([]);
    await applies(apply, 'B', 'B');
    expect(current()?.id).toBe(point);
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
    await stopDuringUp(apply, 'B', 'B', () => { world.listFails = true; });
    expect(current()?.id).toBe(point);
    expect(candidates()).toHaveLength(1);
    world.listFails = false;
    await recovery.reconcileInterruptedRestoresAtStartup();
    expect(current()?.id).toBe(point);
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

  it('takes a point for a different version after Sencho stopped during an up', async () => {
    await stopDuringUp(apply, 'B', 'A', () => composeUp([]));
    const point = current()!.id;
    await applies(apply, 'C', 'A');
    expect(current()?.id).not.toBe(point);
  });
});
