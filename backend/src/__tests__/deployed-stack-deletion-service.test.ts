/**
 * Deployed-stack deletion: ready transaction retires both recovery models;
 * blocking intents gate same-name create.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import { randomUUID } from 'crypto';
import path from 'path';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import type {
  StackUpdateRecoveryGenerationRow,
  ServiceUpdateRecoveryRow,
  StackUpdateCleanupPendingRow,
} from '../services/DatabaseService';

let tmpDir: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let DeployedStackDeletionService: typeof import('../services/DeployedStackDeletionService').DeployedStackDeletionService;
let overrideDeletionContainmentBase: typeof import('../services/DeployedStackDeletionService').overrideDeletionContainmentBase;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ DeployedStackDeletionService, overrideDeletionContainmentBase } = await import('../services/DeployedStackDeletionService'));
});

afterAll(() => cleanupTestDb(tmpDir));

function db() {
  return DatabaseService.getInstance();
}

beforeEach(() => {
  const raw = (db() as unknown as { db: { prepare: (s: string) => { run: () => void } } }).db;
  raw.prepare('DELETE FROM stack_update_recovery_generations').run();
  raw.prepare('DELETE FROM service_update_recovery').run();
  raw.prepare('DELETE FROM stack_update_cleanup_pending').run();
  raw.prepare('DELETE FROM recovery_point_holds').run();
  raw.prepare('DELETE FROM recovery_points').run();
  raw.prepare('DELETE FROM recovery_storage_dependents').run();
  raw.prepare('DELETE FROM recovery_storage_identities').run();
  raw.prepare('DELETE FROM recovery_repositories').run();
  vi.restoreAllMocks();
});

const NODE = 1;

describe('DeployedStackDeletionService ready transaction', () => {
  it('commitStackDeletionReadyTransaction deletes full-stack and service recovery rows', () => {
    const now = Date.now();
    const stackName = 'del-stack';
    const gen: StackUpdateRecoveryGenerationRow = {
      id: randomUUID(),
      node_id: NODE,
      stack_name: stackName,
      status: 'active',
      phase: 'immediate_verified',
      is_current: 1,
      backup_slot_id: null,
      content_path: null,
      operation_kind: null,
      override_path: null,
      services_json: '[]',
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: now,
      updated_at: now,
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    };
    db().insertStackUpdateRecoveryGeneration(gen);
    const svc: ServiceUpdateRecoveryRow = {
      id: randomUUID(),
      node_id: NODE,
      stack_name: stackName,
      service_name: 'web',
      replicas_json: '[]',
      majority_image_id: 'sha256:abc',
      declared_image_ref: 'nginx:latest',
      weak_floating_tag: 0,
      health_gate_id: null,
      status: 'active',
      expires_at: now + 60_000,
      claim_expires_at: null,
      created_at: now,
      created_by: null,
    };
    db().insertServiceUpdateRecovery(svc);
    const intentId = randomUUID();
    const intent: StackUpdateCleanupPendingRow = {
      id: intentId,
      node_id: NODE,
      stack_name: stackName,
      status: 'prepared',
      target_kind: 'local_socket',
      rollback_tags_json: '[]',
      override_paths_json: '[]',
      prune_volumes_requested: 0,
      required_blueprint_id: null,
      created_at: now,
      updated_at: now,
    };
    db().insertCleanupPending(intent);
    db().openComposeRun(NODE, stackName);
    db().setStackVersion(NODE, stackName, '{}');

    expect(db().commitStackDeletionReadyTransaction(intentId, NODE, stackName)).toBe(true);
    expect(db().isComposeRunOpen(NODE, stackName)).toBe(false);
    expect(db().getStackVersion(NODE, stackName)).toBeNull();
    expect(db().listStackUpdateRecoveryForStack(NODE, stackName)).toHaveLength(0);
    expect(db().listActiveServiceUpdateRecoveries(NODE, stackName, 'web')).toHaveLength(0);
    expect(db().getCleanupPending(intentId)?.status).toBe('ready');
  });

  it('hasBlockingDeletionIntent is true for prepared intents', () => {
    const now = Date.now();
    db().insertCleanupPending({
      id: randomUUID(),
      node_id: NODE,
      stack_name: 'blocked',
      status: 'prepared',
      target_kind: 'local_socket',
      rollback_tags_json: '[]',
      override_paths_json: '[]',
      prune_volumes_requested: 0,
      required_blueprint_id: null,
      created_at: now,
      updated_at: now,
    });
    expect(db().hasBlockingDeletionIntent(NODE, 'blocked')).toBe(true);
    expect(db().hasBlockingDeletionIntent(NODE, 'other')).toBe(false);
  });

  it('assertNoBlockingDeletionIntent throws for prepared stacks', () => {
    const now = Date.now();
    db().insertCleanupPending({
      id: randomUUID(),
      node_id: NODE,
      stack_name: 'prep',
      status: 'prepared',
      target_kind: 'local_socket',
      rollback_tags_json: '[]',
      override_paths_json: '[]',
      prune_volumes_requested: 0,
      required_blueprint_id: null,
      created_at: now,
      updated_at: now,
    });
    expect(() => {
      DeployedStackDeletionService.getInstance().assertNoBlockingDeletionIntent(NODE, 'prep');
    }).toThrow(/deletion in progress/i);
  });
});

describe('overrideDeletionContainmentBase', () => {
  it('confines stack-scoped intents to the stack directory', () => {
    expect(overrideDeletionContainmentBase('/app/compose', 'my-stack')).toBe(
      path.resolve('/app/compose', 'my-stack'),
    );
    expect(overrideDeletionContainmentBase('/app/compose', null)).toBe(
      path.resolve('/app/compose'),
    );
  });

  it('rejects invalid stack names that could traverse', () => {
    expect(overrideDeletionContainmentBase('/app/compose', '../other')).toBeNull();
    expect(overrideDeletionContainmentBase('/app/compose', 'bad/name')).toBeNull();
  });
});

describe('DeployedStackDeletionService blueprint ownership probe', () => {
  it('returns failed (not name_conflict) when marker read fails with non-ENOENT I/O', async () => {
    const { promises: fsPromises } = await import('fs');
    const { vi } = await import('vitest');
    const composeDir = process.env.COMPOSE_DIR!;
    const stackName = `del-probe-${Date.now()}`;
    const stackDir = path.join(composeDir, stackName);
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n');
    await fsPromises.writeFile(
      path.join(stackDir, '.blueprint.json'),
      JSON.stringify({ blueprintId: 7, revision: 1, lastApplied: 0 }),
    );

    const accessErr = Object.assign(new Error('EACCES'), { code: 'EACCES' });
    const readSpy = vi.spyOn(fsPromises, 'readFile').mockRejectedValueOnce(accessErr);

    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE,
      stackName,
      pruneVolumes: false,
      actor: 'test',
      requireBlueprintId: 7,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('failed');
      expect(result.error).toMatch(/EACCES|Failed to read|permission/i);
    }
    expect(readSpy).toHaveBeenCalled();
    readSpy.mockRestore();
    await fsPromises.rm(stackDir, { recursive: true, force: true });
  });
});


describe('DeployedStackDeletionService when the Docker endpoint guard refuses the teardown', () => {
  it('keeps the stack, its files and its records, and reports the refusal instead of a deletion', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const { DockerEndpointProtectedError } = await import('../helpers/dockerEndpointGuard');
    const stackName = 'proxy-stack';
    const dir = path.join(process.env.COMPOSE_DIR!, stackName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  socket-proxy:\n    image: proxy\n');
    const down = vi.spyOn(ComposeService.prototype, 'downStack').mockRejectedValue(
      new DockerEndpointProtectedError({ reason: 'provider', service: 'socket-proxy', message: 'carries the Docker connection' }),
    );

    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE,
      stackName,
      pruneVolumes: false,
      actor: 'tester',
    });

    expect(result).toMatchObject({ ok: false, code: 'docker_endpoint_protected', error: 'carries the Docker connection' });
    expect(fs.existsSync(path.join(dir, 'compose.yaml'))).toBe(true);
    expect(db().hasBlockingDeletionIntent(NODE, stackName)).toBe(false);
    down.mockRestore();
  });

  it('refuses a delete when the Compose project is claimed by another stack', async () => {
    const { ComposeService, ComposeProjectClaimError } = await import('../services/ComposeService');
    const stackName = 'copied-stack';
    const dir = path.join(process.env.COMPOSE_DIR!, stackName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'name: shared\nservices:\n  web:\n    image: nginx\n');
    vi.spyOn(ComposeService.prototype, 'downStack').mockRejectedValue(
      new ComposeProjectClaimError('Sencho cannot take "copied-stack" down because the Compose project is claimed by more than one stack. Nothing was stopped.'),
    );

    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE,
      stackName,
      pruneVolumes: true,
      actor: 'tester',
    });

    expect(result).toMatchObject({ ok: false, code: 'project_claim_conflict' });
    expect((result as { error: string }).error).toContain('Nothing was stopped');
    expect(fs.existsSync(path.join(dir, 'compose.yaml'))).toBe(true);
    expect(db().hasBlockingDeletionIntent(NODE, stackName)).toBe(false);
  });

  it('keeps the stack when the node refuses to remove a recovery repository volume with it', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const { RecoveryVolumeProtectedError } = await import('../helpers/recoveryVolumeGuard');
    const stackName = 'repo-volume-stack';
    const dir = path.join(process.env.COMPOSE_DIR!, stackName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    const down = vi.spyOn(ComposeService.prototype, 'downStack').mockRejectedValue(
      new RecoveryVolumeProtectedError('declares a recovery repository volume'),
    );
    const prune = vi.spyOn((await import('../services/DockerController')).default.prototype, 'pruneVolumesForDeletedStack');

    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE,
      stackName,
      pruneVolumes: true,
      actor: 'tester',
    });

    expect(result).toMatchObject({ ok: false, code: 'recovery_volume_protected', error: 'declares a recovery repository volume' });
    expect(fs.existsSync(path.join(dir, 'compose.yaml'))).toBe(true);
    expect(db().hasBlockingDeletionIntent(NODE, stackName)).toBe(false);
    // The follow-up managed prune must not run either: the delete did not happen.
    expect(prune).not.toHaveBeenCalled();
    down.mockRestore();
    prune.mockRestore();
  });

  it('keeps the stack, and says nothing was stopped, when a data restore fence refuses its down', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    const stackName = 'fenced-down-stack';
    const dir = path.join(process.env.COMPOSE_DIR!, stackName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    const down = vi.spyOn(ComposeService.prototype, 'downStack').mockRejectedValue(
      new DataRestoreFenceError('/srv/data', 'browse', 'directory'),
    );
    const prune = vi.spyOn((await import('../services/DockerController')).default.prototype, 'pruneVolumesForDeletedStack');

    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE,
      stackName,
      pruneVolumes: true,
      actor: 'tester',
    });

    expect(result).toMatchObject({ ok: false, code: 'data_restore' });
    expect((result as { error: string }).error).toContain('Nothing was stopped');
    expect(fs.existsSync(path.join(dir, 'compose.yaml'))).toBe(true);
    expect(db().hasBlockingDeletionIntent(NODE, stackName)).toBe(false);
    expect(prune).not.toHaveBeenCalled();
    down.mockRestore();
    prune.mockRestore();
  });

  it('cancels a prepared prune deletion that the node refuses at startup, keeping the stack and not retrying', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const { RecoveryVolumeProtectedError } = await import('../helpers/recoveryVolumeGuard');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stackName = 'resume-repo-volume';
    const dir = path.join(process.env.COMPOSE_DIR!, stackName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    const now = Date.now();
    const intentId = randomUUID();
    db().insertCleanupPending({
      id: intentId,
      node_id: NODE,
      stack_name: stackName,
      status: 'prepared',
      target_kind: 'local_socket',
      rollback_tags_json: '[]',
      override_paths_json: '[]',
      prune_volumes_requested: 1,
      required_blueprint_id: null,
      created_at: now,
      updated_at: now,
    });
    const down = vi.spyOn(ComposeService.prototype, 'downStack').mockRejectedValue(
      new RecoveryVolumeProtectedError('declares a recovery repository volume'),
    );

    await DeployedStackDeletionService.getInstance().reconcileAtStartup();

    expect(down).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(dir, 'compose.yaml'))).toBe(true);
    expect(db().getDeletionIntentById(intentId)?.status).toBe('cancelled');
    expect(db().hasBlockingDeletionIntent(NODE, stackName)).toBe(false);

    await DeployedStackDeletionService.getInstance().reconcileAtStartup();
    expect(down).toHaveBeenCalledTimes(1);
    down.mockRestore();
  });

  it('refuses volume pruning and file removal when the teardown failed', async () => {
    const { ComposeService, ComposeDownFailedError } = await import('../services/ComposeService');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stackName = 'plain-stack';
    const dir = path.join(process.env.COMPOSE_DIR!, stackName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    const down = vi.spyOn(ComposeService.prototype, 'downStack').mockRejectedValue(
      new ComposeDownFailedError('Docker Compose down failed for "plain-stack".'),
    );
    const prune = vi.spyOn((await import('../services/DockerController')).default.prototype, 'pruneVolumesForDeletedStack');

    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE,
      stackName,
      pruneVolumes: true,
      actor: 'tester',
    });

    expect(result).toMatchObject({ ok: false, code: 'compose_down_failed' });
    expect(fs.existsSync(dir)).toBe(true);
    expect(prune).not.toHaveBeenCalled();
    // The failed attempt leaves no blocking tombstone; the files remain, so a
    // later create still answers that the stack exists.
    expect(db().hasBlockingDeletionIntent(NODE, stackName)).toBe(false);
    down.mockRestore();
    prune.mockRestore();
  });

  it('does not remove a volume by folder name when the stack directory is already gone', async () => {
    const DockerController = (await import('../services/DockerController')).default;
    const stackName = 'media-absent';
    const prune = vi.spyOn(DockerController.prototype, 'pruneVolumesForDeletedStack')
      .mockResolvedValue({ removed: 0, remaining: [], kept: [] });

    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE,
      stackName,
      pruneVolumes: true,
      actor: 'tester',
    });

    expect(result).toMatchObject({ ok: true, status: 'deleted' });
    expect(prune).not.toHaveBeenCalled();
    prune.mockRestore();
  });

  it('keeps the stack and reports failure when the deleted stack volumes cannot be removed', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const DockerController = (await import('../services/DockerController')).default;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stackName = 'volume-fail-stack';
    const dir = path.join(process.env.COMPOSE_DIR!, stackName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    const down = vi.spyOn(ComposeService.prototype, 'downStack').mockResolvedValue(undefined);
    const prune = vi.spyOn(DockerController.prototype, 'pruneVolumesForDeletedStack')
      .mockRejectedValue(new Error('the daemon refused the removal'));

    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE,
      stackName,
      pruneVolumes: true,
      actor: 'tester',
    });

    expect(result).toMatchObject({ ok: false, code: 'volume_cleanup_failed' });
    expect((result as { error: string }).error).toContain('because');
    expect(fs.existsSync(path.join(dir, 'compose.yaml'))).toBe(true);
    expect(db().hasBlockingDeletionIntent(NODE, stackName)).toBe(false);
    expect(prune).toHaveBeenCalledWith(stackName, expect.any(Set));
    down.mockRestore();
    prune.mockRestore();
  });

  it('reads the stack\'s own volumes before the take down and names the ones it kept', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const DockerController = (await import('../services/DockerController')).default;
    const stackName = 'volume-kept-stack';
    const dir = path.join(process.env.COMPOSE_DIR!, stackName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    const own = new Set(['volume-kept-stack_data']);
    db().recordStackComposeFile(NODE, stackName, path.join(dir, 'app', 'compose.yaml'));
    const read = vi.spyOn(ComposeService.prototype, 'stackVolumeNames').mockResolvedValue(own);
    const down = vi.spyOn(ComposeService.prototype, 'downStack').mockResolvedValue(undefined);
    const prune = vi.spyOn(DockerController.prototype, 'pruneVolumesForDeletedStack')
      .mockResolvedValue({ removed: 1, remaining: [], kept: ['volume-kept-stack_extdb'] });

    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE, stackName, pruneVolumes: true, actor: 'tester',
    });

    expect(result).toEqual({ ok: true, status: 'deleted', keptVolumes: ['volume-kept-stack_extdb'] });
    expect(db().getStackComposeFiles(NODE, stackName)).toEqual([]);
    expect(prune).toHaveBeenCalledWith(stackName, own);
    expect(read.mock.invocationCallOrder[0]).toBeLessThan(down.mock.invocationCallOrder[0]);
    expect(fs.existsSync(dir)).toBe(false);
    for (const spy of [read, down, prune]) spy.mockRestore();
  });

  it('names the unreadable folder that blocked volume cleanup and returns the kept volume names', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const DockerController = (await import('../services/DockerController')).default;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stackName = 'volume-blocked-stack';
    const dir = path.join(process.env.COMPOSE_DIR!, stackName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    const down = vi.spyOn(ComposeService.prototype, 'downStack').mockResolvedValue(undefined);
    const prune = vi.spyOn(DockerController.prototype, 'pruneVolumesForDeletedStack')
      .mockResolvedValue({
        removed: 0,
        remaining: ['volume-blocked-stack_data'],
        kept: [],
        reason: 'unreadable-stack',
        unreadableStack: 'broken-peer',
      });

    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE,
      stackName,
      pruneVolumes: true,
      actor: 'tester',
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'volume_cleanup_failed',
      keptVolumes: ['volume-blocked-stack_data'],
    });
    const error = (result as { error: string }).error;
    expect(error).toContain('the stack folder "broken-peer" cannot be read');
    expect(error).toContain('fix or remove it and retry');
    // The public message names the stack folder, never its absolute host path.
    expect(error).not.toContain(process.env.COMPOSE_DIR!);
    expect(fs.existsSync(path.join(dir, 'compose.yaml'))).toBe(true);
    down.mockRestore();
    prune.mockRestore();
  });

  it('warns about a failed teardown with line breaks and credentials removed', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const stackName = 'warn-stack';
    const dir = path.join(process.env.COMPOSE_DIR!, stackName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    // Compose quotes the stack's own files and stderr, so a forged log line and
    // a credential can both reach this warn.
    const down = vi.spyOn(ComposeService.prototype, 'downStack').mockRejectedValue(
      new Error('compose down failed\npassword=hunter2'),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
        nodeId: NODE,
        stackName,
        pruneVolumes: false,
        actor: 'tester',
      });

      expect(result).toMatchObject({ ok: false, code: 'compose_down_failed' });
      expect(fs.existsSync(dir)).toBe(true);
      const call = warn.mock.calls.find(
        (args) => args[0] === '[DeployedStackDeletion] Compose down failed or no-op for %s:',
      );
      expect(call).toBeDefined();
      const logged = String(call?.[2]);
      expect(logged).toContain('compose down failed');
      expect(logged).not.toContain('\n');
      expect(logged).not.toContain('hunter2');
    } finally {
      warn.mockRestore();
      down.mockRestore();
    }
  });
});

describe('recovery storage dependents at deletion', () => {
  const ENGINE = 'docker-engine:deletion-test';

  async function importRecovery() {
    const { StorageIdentityStore } = await import('../services/recovery/storageIdentity');
    const { RecoveryPointStore } = await import('../services/recovery/recoveryPoints');
    const { RecoveryRepositoryStore } = await import('../services/recovery/repositories');
    return { StorageIdentityStore, RecoveryPointStore, RecoveryRepositoryStore };
  }

  async function seedStackDir(stackName: string): Promise<void> {
    const dir = path.join(process.env.COMPOSE_DIR!, stackName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
  }

  it('removes only the deleted stack rows and leaves points and holds', async () => {
    const { StorageIdentityStore, RecoveryPointStore, RecoveryRepositoryStore } = await importRecovery();
    const { ComposeService } = await import('../services/ComposeService');
    const { FileSystemService } = await import('../services/FileSystemService');
    const { MeshService } = await import('../services/MeshService');

    const repository = RecoveryRepositoryStore.getInstance().register({
      ownerNodeKey: ENGINE, kind: 'local_volume', locator: 'deletion-repo-g1', failureDomain: 'same_failure_domain',
    });
    const identities = StorageIdentityStore.getInstance();
    const points = RecoveryPointStore.getInstance();
    const shared = identities.observe({
      ownerNodeKey: ENGINE, kind: 'named_volume', locator: 'shared_data', generationToken: 't',
      dependents: [{ stackName: 'shared-a', serviceName: null }, { stackName: 'shared-b', serviceName: 'db' }],
    });
    const solo = identities.observe({
      ownerNodeKey: ENGINE, kind: 'named_volume', locator: 'a_only', generationToken: 't',
      dependents: [{ stackName: 'shared-a', serviceName: null }],
    });
    const beginPoint = (storageId: string, token: string, source: string) => points.begin({
      kind: 'root', storageId, expectedGenerationToken: token, repositoryId: repository.id,
      trigger: 'manual', actor: 'admin', sourceOperationId: source, sourceNodeKey: ENGINE, engineId: 'restic',
    });
    const sharedPoint = beginPoint(shared.id, 't', 'shared-op');
    const soloPoint = beginPoint(solo.id, 't', 'solo-op');
    points.addHold({ pointId: sharedPoint.id, holderKind: 'operator', holderRef: 'keep-me' });

    await seedStackDir('shared-a');
    vi.spyOn(ComposeService.prototype, 'downStack').mockResolvedValue(undefined);
    vi.spyOn(FileSystemService.prototype, 'deleteStack').mockResolvedValue(undefined);
    vi.spyOn(MeshService.getInstance(), 'optOutStack').mockResolvedValue(undefined);

    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE, stackName: 'shared-a', pruneVolumes: false, actor: 'tester',
    });

    expect(result).toMatchObject({ ok: true, status: 'deleted' });
    expect(identities.listDependents(shared.storageKey)).toEqual([{ stackName: 'shared-b', serviceName: 'db' }]);
    expect(identities.listDependents(solo.storageKey)).toEqual([]);
    expect(points.listForStorageKey(shared.storageKey).map((point) => point.id)).toEqual([sharedPoint.id]);
    expect(points.listForStorageKey(solo.storageKey).map((point) => point.id)).toEqual([soloPoint.id]);
    expect(points.listHolds(sharedPoint.id)).toHaveLength(1);
  });

  it('keeps the rows when the ready commit fails, so a retry still owns the storage', async () => {
    const { StorageIdentityStore } = await importRecovery();
    const { ComposeService } = await import('../services/ComposeService');
    const { FileSystemService } = await import('../services/FileSystemService');
    const { MeshService } = await import('../services/MeshService');
    const identities = StorageIdentityStore.getInstance();
    const storage = identities.observe({
      ownerNodeKey: ENGINE, kind: 'named_volume', locator: 'retry_data', generationToken: 't',
      dependents: [{ stackName: 'retry-stack', serviceName: null }],
    });

    await seedStackDir('retry-stack');
    vi.spyOn(ComposeService.prototype, 'downStack').mockResolvedValue(undefined);
    vi.spyOn(FileSystemService.prototype, 'deleteStack').mockResolvedValue(undefined);
    vi.spyOn(MeshService.getInstance(), 'optOutStack').mockResolvedValue(undefined);
    const commit = vi.spyOn(DatabaseService.getInstance(), 'commitStackDeletionReadyTransaction')
      .mockReturnValueOnce(false);

    const failed = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE, stackName: 'retry-stack', pruneVolumes: false, actor: 'tester',
    });

    expect(failed).toMatchObject({ ok: false, code: 'db_failed' });
    expect(identities.listDependents(storage.storageKey)).toEqual([{ stackName: 'retry-stack', serviceName: null }]);

    commit.mockRestore();
    const retried = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE, stackName: 'retry-stack', pruneVolumes: false, actor: 'tester',
    });
    expect(retried).toMatchObject({ ok: true, status: 'deleted' });
    expect(identities.listDependents(storage.storageKey)).toEqual([]);
  });

  it('keeps a held point and the last verified good root after deletion', async () => {
    const { StorageIdentityStore, RecoveryPointStore, RecoveryRepositoryStore } = await importRecovery();
    const { ComposeService } = await import('../services/ComposeService');
    const { FileSystemService } = await import('../services/FileSystemService');
    const { MeshService } = await import('../services/MeshService');
    const { buildRetentionPlan } = await import('../services/recovery/retentionPlan');

    const repository = RecoveryRepositoryStore.getInstance().register({
      ownerNodeKey: ENGINE, kind: 'local_volume', locator: 'retention-repo-g1', failureDomain: 'same_failure_domain',
    });
    RecoveryRepositoryStore.getInstance().setActive(repository.id);
    const storage = StorageIdentityStore.getInstance().observe({
      ownerNodeKey: ENGINE, kind: 'named_volume', locator: 'orphan_data', generationToken: 't',
      dependents: [{ stackName: 'retention-stack', serviceName: null }],
    });
    const points = RecoveryPointStore.getInstance();
    const startedAt = Date.now();
    const held = points.begin({
      kind: 'root', storageId: storage.id, expectedGenerationToken: 't', repositoryId: repository.id,
      trigger: 'manual', actor: 'admin', sourceOperationId: 'held-op', sourceNodeKey: ENGINE, engineId: 'restic',
    }, startedAt);
    const lastGood = points.begin({
      kind: 'root', storageId: storage.id, expectedGenerationToken: 't', repositoryId: repository.id,
      trigger: 'manual', actor: 'admin', sourceOperationId: 'last-good-op', sourceNodeKey: ENGINE, engineId: 'restic',
    }, startedAt + 1_000);
    const evidence = {
      status: 'succeeded' as const,
      evidence: {
        snapshotId: 'a'.repeat(64),
        capture: { fileCount: 1, byteCount: 1, skippedCount: 0 },
        exclusions: [],
        consistency: 'unknown' as const,
      },
    };
    points.finalize(held.id, evidence, startedAt + 2_000);
    points.finalize(lastGood.id, evidence, startedAt + 3_000);
    points.addHold({ pointId: held.id, holderKind: 'operator', holderRef: 'keep' });
    points.recordVerification(lastGood.id, 'engine_check_metadata', 'verified', null, startedAt + 4_000);

    await seedStackDir('retention-stack');
    vi.spyOn(ComposeService.prototype, 'downStack').mockResolvedValue(undefined);
    vi.spyOn(FileSystemService.prototype, 'deleteStack').mockResolvedValue(undefined);
    vi.spyOn(MeshService.getInstance(), 'optOutStack').mockResolvedValue(undefined);

    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE, stackName: 'retention-stack', pruneVolumes: false, actor: 'tester',
    });
    expect(result).toMatchObject({ ok: true });

    const plan = buildRetentionPlan({ now: startedAt + 40 * 24 * 60 * 60 * 1000 });
    const planned = plan.storages
      .find((entry) => entry.storageKey === storage.storageKey)!
      .points;
    const heldPlan = planned.find((point) => point.pointId === held.id)!;
    const lastGoodPlan = planned.find((point) => point.pointId === lastGood.id)!;
    expect(heldPlan).toMatchObject({ decision: 'keep' });
    expect(heldPlan.reasons).toContain('held');
    expect(lastGoodPlan).toMatchObject({ decision: 'keep' });
    expect(lastGoodPlan.reasons).toContain('last_verified_good_root');
  });
});
