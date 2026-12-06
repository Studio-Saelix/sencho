/**
 * Docker-backed: real restic, a real repository, real helper containers.
 *
 * This is the suite that proves guarded retention against the binary an
 * operator's host runs. The unit tests pin argv and state transitions; this one
 * forgets a real subset, lists what survived, prunes, restores a remaining
 * snapshot, and proves a killed helper's restic lock is what blocks the next run
 * until it is cleared.
 *
 * Skipped when Docker is unavailable, or when the helper image has not been
 * built and pinned for the run (`SENCHO_RECOVERY_HELPER_IMAGE`, set by the
 * integration job to the image id it built).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import type Docker from 'dockerode';
import { setupTestDb, cleanupTestDb } from '../helpers/setupTestDb';
import { RecoveryHelperRunner } from '../../services/recovery/restic/helperRunner';
import { ResticEngine } from '../../services/recovery/restic/ResticEngine';
import {
  RepositoryProvisioner,
  checkRepository,
  forgetSnapshots,
  listSnapshotIds,
  pruneRepository,
  unlockRepository,
} from '../../services/recovery/localRepository';
import { RecoveryRepositoryStore } from '../../services/recovery/repositories';
import { getRecoveryAuthorityId } from '../../services/recovery/recoveryDb';
import DockerController from '../../services/DockerController';
import { observeVolumeInUse, probeGenerationToken } from '../../services/recovery/volumeSources';
import type { EngineExecutionContext, StorageIdentity } from '../../services/recovery/types';

function dockerAvailable(): boolean {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

const HELPER_IMAGE = process.env.SENCHO_RECOVERY_HELPER_IMAGE ?? '';
const BUSYBOX = 'busybox:1.36.1';
const EPOCH = 'integration-retention-epoch';
const hasDocker = dockerAvailable();
const describeIf = hasDocker && HELPER_IMAGE !== '' ? describe : describe.skip;

function docker(args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 300_000, maxBuffer: 8 * 1024 * 1024 });
}

const createdVolumes = new Set<string>();

function volumeName(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

function createVolume(name: string, labels: Record<string, string> = {}): void {
  const labelArgs = Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]);
  docker(['volume', 'create', ...labelArgs, name]);
  createdVolumes.add(name);
}

function removeVolume(name: string): void {
  try {
    docker(['volume', 'rm', '--force', name]);
  } catch {
    // Already gone.
  }
  createdVolumes.delete(name);
}

function runInVolume(volume: string, script: string, mount = '/data'): string {
  return docker(['run', '--rm', '--network', 'none', '-v', `${volume}:${mount}`, BUSYBOX, 'sh', '-c', `cd ${mount} && ${script}`]);
}

let tmpDir: string;
let nodeId: number;

interface Repository {
  id: string;
  locator: string;
  secret: string;
}

function dockerClient(): Docker {
  return DockerController.getInstance(nodeId).getDocker() as Docker;
}

function runner(): RecoveryHelperRunner {
  return new RecoveryHelperRunner({
    docker: dockerClient(),
    authorityId: getRecoveryAuthorityId(),
    processEpoch: EPOCH,
    imageRef: HELPER_IMAGE,
  });
}

function context(operationId: string): EngineExecutionContext {
  return {
    operationId,
    pointId: 'retention-integration-point',
    lock: {
      scope: 'repository',
      resourceKey: 'retention-integration-repository',
      ownerOperationId: operationId,
      processEpoch: EPOCH,
      acquiredAt: Date.now(),
      leaseExpiresAt: null,
      staleSince: null,
    },
    signal: new AbortController().signal,
    onProgress: () => undefined,
  };
}

async function provisionRepository(owner: string): Promise<Repository> {
  const provisioned = await new RepositoryProvisioner().provision(
    {
      nodeId,
      docker: dockerClient(),
      authorityId: getRecoveryAuthorityId(),
      ownerNodeKey: owner,
      runner: runner(),
      operationId: `provision-${owner}`,
    },
    { generation: 1 },
  );
  createdVolumes.add(provisioned.repository.locator);
  return {
    id: provisioned.repository.id,
    locator: provisioned.repository.locator,
    secret: RecoveryRepositoryStore.getInstance().readSecret(provisioned.repository.id),
  };
}

async function tokenFor(volume: string): Promise<string> {
  const inspected = await dockerClient().getVolume(volume).inspect() as { CreatedAt?: string };
  return probeGenerationToken({
    runner: runner(),
    operationId: 'retention-integration-probe',
    volumeName: volume,
    createdAt: inspected.CreatedAt ?? null,
  });
}

function storageFor(volume: string, token: string): StorageIdentity {
  return {
    id: randomUUID(),
    authorityId: getRecoveryAuthorityId(),
    ownerNodeKey: 'docker-engine:retention-integration',
    kind: 'named_volume',
    locator: volume,
    storageKey: 'retention-integration',
    generation: 1,
    generationToken: token,
    lineageParentId: null,
    state: 'current',
    firstSeenAt: Date.now(),
    lastSeenAt: Date.now(),
  };
}

function engineFor(repository: Repository): ResticEngine {
  const helper = runner();
  return new ResticEngine({
    runner: helper,
    secret: repository.secret,
    helperImageRef: HELPER_IMAGE,
    inspectHelperImage: async () => ({ state: 'present' }),
    parentSnapshot: () => null,
    readGenerationToken: async (name) => {
      const inspected = await dockerClient().getVolume(name).inspect() as { CreatedAt?: string };
      return probeGenerationToken({
        runner: helper,
        operationId: 'retention-integration-token',
        volumeName: name,
        createdAt: inspected.CreatedAt ?? null,
      });
    },
    observeInUse: (name) => observeVolumeInUse(dockerClient(), name),
    repositoryFor: () => ({ id: repository.id, locator: repository.locator }),
    runCheck: async (volume, method, ctx) =>
      checkRepository(
        { runner: helper, repositoryVolume: volume, secret: repository.secret, operationId: ctx.operationId },
        method,
      ),
  });
}

function maintenanceContext(repository: Repository, operationId: string) {
  return {
    runner: runner(),
    repositoryVolume: repository.locator,
    secret: repository.secret,
    operationId,
  };
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  nodeId = (await import('../../services/DatabaseService')).DatabaseService.getInstance().getDefaultNode()?.id ?? 1;
});

afterAll(() => {
  if (!hasDocker || HELPER_IMAGE === '') return;
  for (const volume of createdVolumes) removeVolume(volume);
  createdVolumes.clear();
  cleanupTestDb(tmpDir);
});

describeIf('guarded retention against real restic', () => {
  it('forgets a subset, lists the survivors, prunes, and still restores what remains', async () => {
    const source = volumeName('sencho-it-retention-src');
    const target = volumeName('sencho-it-retention-dst');
    const intentId = randomUUID();
    try {
      createVolume(source);
      const repository = await provisionRepository(`retention-${randomUUID().slice(0, 8)}`);
      const token = await tokenFor(source);
      const engine = engineFor(repository);
      const descriptor = RecoveryRepositoryStore.getInstance().get(repository.id);
      expect(descriptor).not.toBeNull();

      const snapshotIds: string[] = [];
      for (let generation = 1; generation <= 3; generation += 1) {
        runInVolume(source, `printf 'generation-${generation}' > marker.txt`);
        const capture = await engine.createPoint(
          {
            storage: storageFor(source, token),
            repository: descriptor as never,
            trigger: 'manual',
            actor: 'integration',
            kind: 'root',
          },
          context(`retention-capture-${generation}`),
        );
        expect(capture.ok, JSON.stringify(capture)).toBe(true);
        if (!capture.ok) return;
        snapshotIds.push(capture.evidence.snapshotId);
      }
      expect(new Set(snapshotIds).size).toBe(3);

      const keep = snapshotIds[1] as string;
      const drop = [snapshotIds[0] as string, snapshotIds[2] as string];
      const ctx = maintenanceContext(repository, 'retention-forget');

      const forget = await forgetSnapshots(ctx, drop);
      expect(forget, JSON.stringify(forget)).toEqual({ ok: true });
      const afterForget = await listSnapshotIds(ctx);
      expect(afterForget.ok, JSON.stringify(afterForget)).toBe(true);
      if (!afterForget.ok) return;
      expect(new Set(afterForget.snapshotIds)).toEqual(new Set([keep]));
      for (const dropped of drop) expect(afterForget.snapshotIds).not.toContain(dropped);

      const prune = await pruneRepository(ctx);
      expect(prune, JSON.stringify(prune)).toEqual({ ok: true });
      const afterPrune = await listSnapshotIds(ctx);
      expect(afterPrune.ok, JSON.stringify(afterPrune)).toBe(true);
      if (!afterPrune.ok) return;
      expect(new Set(afterPrune.snapshotIds)).toEqual(new Set([keep]));

      createVolume(target, { 'dev.sencho.recovery.restore-intent': intentId });
      const restore = await engine.restore(
        {
          id: intentId,
          operationId: 'retention-restore',
          pointId: 'retention-integration-point',
          repositoryId: repository.id,
          snapshotId: keep,
          target: { mode: 'new_volume', volumeName: target },
          pathScope: null,
          phase: 'staging',
          actor: 'integration',
          createdAt: Date.now(),
        },
        context('retention-restore'),
      );
      expect(restore.ok, JSON.stringify(restore)).toBe(true);
      if (!restore.ok) return;
      expect(restore.evidence.verified).toBe(true);
      expect(runInVolume(target, 'cat marker.txt')).toBe('generation-2');
    } finally {
      removeVolume(source);
      removeVolume(target);
    }
  }, 300_000);

  it('clears a restic lock left by a killed helper so the next maintenance run succeeds', async () => {
    const helperName = `sencho-it-retention-lock-${randomUUID().slice(0, 8)}`;
    let child: ReturnType<typeof spawn> | null = null;
    try {
      const repository = await provisionRepository(`retention-lock-${randomUUID().slice(0, 8)}`);
      child = spawn('docker', [
        'run', '--rm', '-i', '--name', helperName, '--network', 'none',
        '-e', 'RESTIC_PASSWORD',
        '-v', `${repository.locator}:/repo`,
        '--entrypoint', '/restic', HELPER_IMAGE,
        '--repo', '/repo', '--no-cache', 'backup', '--stdin', '--stdin-filename', 'held',
      ], { env: { ...process.env, RESTIC_PASSWORD: repository.secret }, stdio: ['pipe', 'pipe', 'pipe'] });
      const exited = new Promise<void>((resolve) => { child!.once('exit', () => resolve()); });

      let lockCount = 0;
      for (let attempt = 0; attempt < 120 && lockCount === 0; attempt += 1) {
        lockCount = Number(runInVolume(repository.locator, 'ls /repo/locks 2>/dev/null | wc -l', '/repo').trim());
        if (lockCount === 0) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(lockCount, 'the helper never took restic\'s lock').toBeGreaterThan(0);

      docker(['kill', '-s', 'KILL', helperName]);
      await exited;
      expect(Number(runInVolume(repository.locator, 'ls /repo/locks | wc -l', '/repo').trim())).toBeGreaterThan(0);

      const ctx = maintenanceContext(repository, 'retention-blocked');
      // The stale restic lock is real: a lock-taking maintenance command fails.
      const blocked = await pruneRepository(ctx);
      expect(blocked.ok, JSON.stringify(blocked)).toBe(false);

      expect(await unlockRepository({
        runner: runner(), repositoryVolume: repository.locator, secret: repository.secret, operationId: 'retention-unlock',
      })).toBe(true);
      expect(Number(runInVolume(repository.locator, 'ls /repo/locks | wc -l', '/repo').trim())).toBe(0);

      // The next lock-taking run succeeds once the dead helper's lock is gone.
      expect(await pruneRepository({ ...ctx, operationId: 'retention-next' })).toEqual({ ok: true });
    } finally {
      if (child) {
        try {
          docker(['rm', '-f', helperName]);
        } catch {
          // Already gone.
        }
      }
    }
  }, 300_000);
});
