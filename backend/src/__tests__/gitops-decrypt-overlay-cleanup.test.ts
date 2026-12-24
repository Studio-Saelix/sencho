/**
 * Decrypt overlay cleanup: an overlay exists only while the operation that
 * built it runs. Startup removes every one a stopped process left, whatever its
 * age, and deleting a stack removes that stack's. Files an operation is still
 * using, and anything outside the decrypt area, are never touched.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { cleanupTestDb, setupTestDb } from './helpers/setupTestDb';

const NODE = 1;
const LEFT_OP = '11111111-1111-4111-8111-111111111111';

let dataDir: string;
let secretsRoot: string;
let nodeId: number;
let overlayModule: typeof import('../services/gitops/sops/overlay');
let DeployedStackDeletionService: typeof import('../services/DeployedStackDeletionService').DeployedStackDeletionService;
let ComposeService: typeof import('../services/ComposeService').ComposeService;
let DockerController: typeof import('../services/DockerController').default;
let MeshService: typeof import('../services/MeshService').MeshService;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;

const children: ChildProcess[] = [];

beforeAll(async () => {
  dataDir = await setupTestDb();
  secretsRoot = path.join(dataDir, 'git-secrets');
  overlayModule = await import('../services/gitops/sops/overlay');
  ({ DeployedStackDeletionService } = await import('../services/DeployedStackDeletionService'));
  ({ ComposeService } = await import('../services/ComposeService'));
  ({ default: DockerController } = await import('../services/DockerController'));
  ({ MeshService } = await import('../services/MeshService'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  const { NodeRegistry } = await import('../services/NodeRegistry');
  nodeId = NodeRegistry.getInstance().getDefaultNodeId();
});

afterAll(() => cleanupTestDb(dataDir));

beforeEach(() => {
  overlayModule.GitOpsDecryptOverlay.resetForTests();
  fs.rmSync(secretsRoot, { recursive: true, force: true });
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  vi.restoreAllMocks();
});

const overlays = () => overlayModule.GitOpsDecryptOverlay.getInstance();

/** An overlay on disk with no operation behind it. */
function leaveOverlay(stackName: string, opts: { node?: number; op?: string; meta?: boolean } = {}): string {
  const dir = path.join(secretsRoot, String(opts.node ?? NODE), stackName, opts.op ?? LEFT_OP);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, '.env'), 'PASSWORD=synthetic\n', { mode: 0o600 });
  if (opts.meta !== false) fs.writeFileSync(path.join(dir, '.sencho-overlay.json'), '{}', { mode: 0o600 });
  return dir;
}

function stackSource(stackName: string): string {
  const dir = path.join(dataDir, 'compose', stackName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services: {}\n');
  fs.writeFileSync(path.join(dir, '.env'), 'PASSWORD=synthetic\n');
  return dir;
}

function buildOverlay(stackName: string, operationId = overlayModule.newOverlayOperationId()) {
  const binding = {
    applicationId: 'app', commitSha: 'a'.repeat(40), generationId: 'gen', operationId, stackName, nodeId,
  };
  return overlays().buildFromTree({
    sourceRoot: stackSource(stackName), binding, inputs: [], identityByRecipient: new Map(),
  }).then((overlayDir) => ({ overlayDir, binding }));
}

/** A second process with a live overlay for the stack; resolves once it is on disk. */
function processHoldingOverlay(stackName: string): Promise<{ child: ChildProcess; overlayDir: string }> {
  stackSource(stackName);
  const child = spawn(
    process.execPath,
    ['-r', 'ts-node/register/transpile-only', path.join(__dirname, 'helpers/overlayHolder.ts'), String(nodeId), stackName],
    { cwd: path.join(__dirname, '../..'), env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  children.push(child);
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      const match = /^OVERLAY (.+)$/m.exec(out);
      if (match) resolve({ child, overlayDir: match[1] });
    });
    child.once('exit', (code) => reject(new Error(`holder exited ${code}: ${err}`)));
  });
}

async function kill(child: ChildProcess): Promise<void> {
  const closed = new Promise((resolve) => child.once('close', resolve));
  child.kill('SIGKILL');
  await closed;
}

const lockFile = () => path.join(secretsRoot, '.sencho-overlay.lock');

/** Overwrite the lock file in place, as a damaged disk block would. */
function damageLockFile(): void {
  fs.mkdirSync(secretsRoot, { recursive: true });
  fs.writeFileSync(lockFile(), 'not a database '.repeat(400));
}

describe('startup cleanup', () => {
  it('removes a leftover overlay whatever its age', async () => {
    const fresh = leaveOverlay('demo');

    expect(await overlays().sweepLeftovers()).toEqual({ status: 'swept', removed: 1, failed: 0 });
    expect(fs.existsSync(fresh)).toBe(false);
  });

  it('removes one whose build stopped before its metadata was written, and those of other nodes', async () => {
    const partial = leaveOverlay('demo', { meta: false });
    const otherNode = leaveOverlay('demo', { node: 7 });

    await overlays().sweepLeftovers();
    expect(fs.existsSync(partial)).toBe(false);
    expect(fs.existsSync(otherNode)).toBe(false);
  });

  it('does nothing, and creates nothing, when there is no decrypt area', async () => {
    expect(await overlays().sweepLeftovers()).toEqual({ status: 'swept', removed: 0, failed: 0 });
    expect(fs.existsSync(secretsRoot)).toBe(false);
  });

  it('never follows a link out of the decrypt area', async () => {
    const outside = path.join(dataDir, 'outside');
    const outsideOverlay = path.join(outside, 'demo', LEFT_OP);
    fs.mkdirSync(outsideOverlay, { recursive: true });
    fs.writeFileSync(path.join(outsideOverlay, 'keep'), 'keep');
    fs.mkdirSync(path.join(secretsRoot, '3', 'demo'), { recursive: true });
    fs.symlinkSync(outside, path.join(secretsRoot, '2'));
    fs.symlinkSync(path.join(outside, 'demo'), path.join(secretsRoot, '3', 'linked-stack'));
    fs.symlinkSync(outsideOverlay, path.join(secretsRoot, '3', 'demo', LEFT_OP));
    fs.symlinkSync(outside, path.join(leaveOverlay('inner'), 'link'));

    await overlays().sweepLeftovers();
    expect(fs.readFileSync(path.join(outsideOverlay, 'keep'), 'utf8')).toBe('keep');
    expect(fs.existsSync(path.join(secretsRoot, String(NODE), 'inner', LEFT_OP))).toBe(false);
  });

  it('cleans a decrypt area that sits behind a relocated data folder', async () => {
    const link = path.join(dataDir, 'relocated');
    fs.symlinkSync(dataDir, link);
    const leftover = leaveOverlay('demo');
    process.env.DATA_DIR = link;
    try {
      await overlays().sweepLeftovers();
    } finally {
      process.env.DATA_DIR = dataDir;
    }
    expect(fs.existsSync(leftover)).toBe(false);
  });

  it('keeps going past an overlay it cannot remove', async () => {
    const stuck = leaveOverlay('stuck');
    const next = leaveOverlay('zz-next');
    const realRm = fs.promises.rm.bind(fs.promises);
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
      if (String(target).includes(`${path.sep}stuck${path.sep}`)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return realRm(target, options);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await overlays().sweepLeftovers()).toEqual({ status: 'swept', removed: 1, failed: 1 });
    expect(fs.existsSync(stuck)).toBe(true);
    expect(fs.existsSync(next)).toBe(false);
    expect(warn).toHaveBeenCalled();
  });

  it('keeps going past a node folder it cannot read', async () => {
    leaveOverlay('demo', { node: 1 });
    const next = leaveOverlay('demo', { node: 2 });
    const realReaddir = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<never>;
    vi.spyOn(fs.promises, 'readdir').mockImplementation(async (...args: unknown[]) => {
      if (args[0] === path.join(secretsRoot, '1')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return realReaddir(...args);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await overlays().sweepLeftovers()).toEqual({ status: 'swept', removed: 1, failed: 1 });
    expect(fs.existsSync(next)).toBe(false);
    expect(warn).toHaveBeenCalled();
  });

  it('leaves the files of an operation running in this process', async () => {
    const running = await buildOverlay('demo');

    expect((await overlays().sweepLeftovers()).status).toBe('in_use');
    expect(fs.existsSync(path.join(running.overlayDir, '.env'))).toBe(true);

    await overlays().destroy(nodeId, 'demo', running.binding.operationId);
    expect((await overlays().sweepLeftovers()).status).toBe('swept');
  });

  it('leaves the files of another live process, and removes them once that process is killed', async () => {
    const { child, overlayDir } = await processHoldingOverlay('demo');

    expect((await overlays().sweepLeftovers()).status).toBe('in_use');
    expect(fs.existsSync(path.join(overlayDir, '.env'))).toBe(true);

    await kill(child);
    expect(fs.existsSync(path.join(overlayDir, '.env'))).toBe(true);

    expect((await overlays().sweepLeftovers()).status).toBe('swept');
    expect(fs.existsSync(overlayDir)).toBe(false);
  }, 60_000);

  it('runs before any startup step that can deploy, roll back or recover a stack', () => {
    // startServer drives many unrelated services, so its order is read from the source.
    const source = fs.readFileSync(path.join(__dirname, '../bootstrap/startup.ts'), 'utf-8');
    const code = source.slice(source.indexOf('export async function startServer'))
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const sweep = code.search(/await\s+sweepLeftoverDecryptOverlays\s*\(/);
    expect(sweep).toBeGreaterThan(-1);
    for (const step of [
      /DeployedStackDeletionService\s*\.getInstance/,
      /reconcileInterruptedRestoresAtStartup/,
      /startRecoveryEngine\s*\(/,
      /resolveInterruptedCreates\s*\(/,
      /reconstructBlueprintRolloutQueue\s*\(/,
      /runGitOpsSourceRecovery\s*\(/,
      /SchedulerService\s*\.getInstance/,
      /server\s*\.listen\s*\(/,
    ]) {
      expect(code.search(step), String(step)).toBeGreaterThan(sweep);
    }
  });
});

describe('a damaged lock file', () => {
  it('does not stop the startup cleanup', async () => {
    const leftover = leaveOverlay('demo');
    damageLockFile();

    expect(await overlays().sweepLeftovers()).toEqual({ status: 'swept', removed: 1, failed: 0 });
    expect(fs.existsSync(leftover)).toBe(false);
  });

  it('does not stop a build', async () => {
    damageLockFile();

    const running = await buildOverlay('demo');
    expect(fs.existsSync(path.join(running.overlayDir, '.env'))).toBe(true);
    await overlays().destroy(nodeId, 'demo', running.binding.operationId);
  });

  it('is reset without taking the lock from another live process', async () => {
    const { child, overlayDir } = await processHoldingOverlay('demo');
    damageLockFile();

    expect((await overlays().sweepLeftovers()).status).toBe('in_use');
    expect(fs.existsSync(path.join(overlayDir, '.env'))).toBe(true);

    await kill(child);
    expect((await overlays().sweepLeftovers()).status).toBe('swept');
    expect(fs.existsSync(overlayDir)).toBe(false);
  }, 60_000);

  it('is never reset through a link', async () => {
    const outside = path.join(dataDir, 'outside-lock');
    fs.writeFileSync(outside, 'not a database '.repeat(400));
    fs.mkdirSync(secretsRoot, { recursive: true });
    fs.symlinkSync(outside, lockFile());

    await expect(overlays().sweepLeftovers()).rejects.toThrow('git-secrets/.sencho-overlay.lock');
    expect(fs.readFileSync(outside, 'utf8')).toContain('not a database');
  });
});

describe('a build that fails', () => {
  it('reports the build error when its files cannot be removed either', async () => {
    vi.spyOn(fs.promises, 'copyFile').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }));
    const realRm = fs.promises.rm.bind(fs.promises);
    // The first removal is the one before the build.
    vi.spyOn(fs.promises, 'rm').mockImplementationOnce(realRm)
      .mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(buildOverlay('demo', LEFT_OP)).rejects.toThrow('full');
    expect(warn).toHaveBeenCalled();
    expect(await overlays().sweepLeftovers()).toEqual({ status: 'swept', removed: 1, failed: 0 });
  });

  it('leaves nothing behind when copying the files fails', async () => {
    vi.spyOn(fs.promises, 'copyFile').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }));

    await expect(buildOverlay('demo', LEFT_OP)).rejects.toThrow('full');
    expect(fs.existsSync(path.join(secretsRoot, String(nodeId), 'demo', LEFT_OP))).toBe(false);
    expect((await overlays().sweepLeftovers()).status).toBe('swept');
  });

  it('refuses to build through a link that leaves the decrypt area', async () => {
    const outside = path.join(dataDir, 'outside-build');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(secretsRoot, { recursive: true });
    fs.symlinkSync(outside, path.join(secretsRoot, String(nodeId)));

    await expect(buildOverlay('demo')).rejects.toThrow(/link/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});

describe('deleting a stack', () => {
  beforeEach(() => {
    vi.spyOn(ComposeService.prototype, 'downStack').mockResolvedValue(undefined);
    vi.spyOn(DockerController.prototype, 'listContainersBoundToStackDir').mockResolvedValue([]);
    vi.spyOn(MeshService.getInstance(), 'optOutStack').mockResolvedValue(undefined);
  });

  const deleteStack = (stackName: string) => DeployedStackDeletionService.getInstance().deleteDeployedStack({
    nodeId, stackName, pruneVolumes: false, actor: 'test',
  });

  it('removes the leftovers of that stack only', async () => {
    stackSource('demo');
    const own = [leaveOverlay('demo', { node: nodeId }), leaveOverlay('demo', { node: nodeId, op: 'partial', meta: false })];
    const others = [leaveOverlay('demo-2', { node: nodeId }), leaveOverlay('demo', { node: nodeId + 1 })];

    expect(await deleteStack('demo')).toMatchObject({ ok: true });
    for (const dir of own) expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(path.join(secretsRoot, String(nodeId), 'demo'))).toBe(false);
    for (const dir of others) expect(fs.existsSync(path.join(dir, '.env'))).toBe(true);
  });

  it('removes them when the stack folder was already gone', async () => {
    const leftover = leaveOverlay('gone', { node: nodeId });

    expect(await deleteStack('gone')).toMatchObject({ ok: true });
    expect(fs.existsSync(leftover)).toBe(false);
  });

  it('waits for a run in this process, then removes the leftovers', async () => {
    const running = await buildOverlay('demo');
    const leftover = leaveOverlay('demo', { node: nodeId });

    expect(await deleteStack('demo')).toMatchObject({ ok: true });
    expect(fs.existsSync(path.join(running.overlayDir, '.env'))).toBe(true);

    await overlays().destroy(nodeId, 'demo', running.binding.operationId);
    expect(fs.existsSync(leftover)).toBe(false);
    expect(fs.existsSync(path.dirname(leftover))).toBe(false);
  });

  it('leaves the files of another live process, and the next start removes them once it is gone', async () => {
    const { child, overlayDir } = await processHoldingOverlay('demo');
    const leftover = leaveOverlay('demo', { node: nodeId });

    expect(await deleteStack('demo')).toMatchObject({ ok: true });
    expect(fs.existsSync(path.join(overlayDir, '.env'))).toBe(true);

    await kill(child);
    expect(await overlays().sweepLeftovers()).toEqual({ status: 'swept', removed: 2, failed: 0 });
    expect(fs.existsSync(leftover)).toBe(false);
  }, 60_000);

  it('succeeds when the decrypt area cannot be locked', async () => {
    stackSource('demo');
    leaveOverlay('demo', { node: nodeId });
    fs.mkdirSync(lockFile());

    expect(await deleteStack('demo')).toMatchObject({ ok: true });
  });

  it.each(['prepared', 'ready'] as const)('removes them when a restart resumes a %s deletion whose stack folder is gone', async (status) => {
    const leftover = leaveOverlay('resumed', { node: nodeId });
    DatabaseService.getInstance().insertCleanupPending({
      id: `resume-${status}`, node_id: nodeId, stack_name: 'resumed', status, target_kind: 'local_socket',
      rollback_tags_json: '[]', override_paths_json: '[]', prune_volumes_requested: 0,
      required_blueprint_id: null, created_at: Date.now(), updated_at: Date.now(),
    });

    await DeployedStackDeletionService.getInstance().reconcileAtStartup();
    expect(fs.existsSync(leftover)).toBe(false);
  });

  it('does not follow a link out of the decrypt area', async () => {
    stackSource('linked');
    const outside = path.join(dataDir, 'outside-delete');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'keep'), 'keep');
    fs.mkdirSync(path.join(secretsRoot, String(nodeId)), { recursive: true });
    fs.symlinkSync(outside, path.join(secretsRoot, String(nodeId), 'linked'));

    expect(await deleteStack('linked')).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(outside, 'keep'), 'utf8')).toBe('keep');
  });
});

describe('with the project check and the data restore check', () => {
  const nodeDocker = async (containers: Array<Record<string, unknown>>) => {
    const { NodeRegistry } = await import('../services/NodeRegistry');
    const { CacheService } = await import('../services/CacheService');
    CacheService.getInstance().flush();
    vi.spyOn(NodeRegistry.getInstance(), 'getDocker').mockReturnValue({
      listContainers: async () => containers,
      listVolumes: async () => ({ Volumes: [] }),
    } as unknown as ReturnType<typeof NodeRegistry.prototype.getDocker>);
  };

  it('lets the next deploy run over a container whose overlay the startup cleanup removed', async () => {
    const { child, overlayDir } = await processHoldingOverlay('demo');
    await kill(child);
    expect(await overlays().sweepLeftovers()).toEqual({ status: 'swept', removed: 1, failed: 0 });
    await nodeDocker([{
      Id: 'web', State: 'running',
      Labels: {
        'com.docker.compose.project': 'demo',
        'com.docker.compose.project.working_dir': overlayDir,
        'com.docker.compose.project.config_files': path.join(overlayDir, 'compose.yaml'),
      },
    }]);

    expect(await DockerController.getInstance(nodeId).upProjectClaim('demo', 'demo')).toEqual({ safe: true });
  }, 60_000);

  it('records an overlay once its lock is held and before its folder exists', async () => {
    const db = DatabaseService.getInstance();
    const record = db.recordStackDecryptOverlay.bind(db);
    let seen: { folder: boolean; lock: string } | undefined;
    vi.spyOn(db, 'recordStackDecryptOverlay').mockImplementation((node, stack, operation) => {
      const probe = new Database(lockFile(), { timeout: 0 });
      let lock = 'free';
      try {
        probe.exec('BEGIN EXCLUSIVE');
      } catch (err) {
        lock = (err as { code: string }).code;
      } finally {
        probe.close();
      }
      seen = { folder: fs.existsSync(path.join(secretsRoot, String(node), stack, operation)), lock };
      record(node, stack, operation);
    });

    const running = await buildOverlay('demo');
    expect(seen).toEqual({ folder: false, lock: 'SQLITE_BUSY' });
    expect(db.hasStackDecryptOverlay(nodeId, 'demo', running.binding.operationId)).toBe(true);
    await overlays().destroy(nodeId, 'demo', running.binding.operationId);
  });

  it('builds nothing and frees the lock when the overlay cannot be recorded', async () => {
    vi.spyOn(DatabaseService.getInstance(), 'recordStackDecryptOverlay').mockImplementation(() => {
      throw new Error('database is read-only');
    });

    await expect(buildOverlay('demo', LEFT_OP)).rejects.toThrow('database is read-only');
    expect(fs.existsSync(path.join(secretsRoot, String(nodeId), 'demo', LEFT_OP))).toBe(false);
    expect((await overlays().sweepLeftovers()).status).toBe('swept');
  });

  it('refuses a deploy from an overlay that mounts restored data, and removes the overlay after it', async () => {
    const { RestoreFenceStore } = await import('../services/recovery/restoreFence');
    const { default: SelfIdentityService } = await import('../services/SelfIdentityService');
    const { prepareComposeAdmission } = await import('../helpers/composeArgvFence');
    const held = path.join(fs.realpathSync(dataDir), 'library');
    fs.mkdirSync(held, { recursive: true });
    await nodeDocker([]);
    vi.spyOn(SelfIdentityService.getInstance(), 'getBindMounts').mockResolvedValue(null);
    const store = RestoreFenceStore.getInstance();
    vi.spyOn(store, 'liveFencedFsTargets').mockReturnValue([{ senchoPath: held, hostPath: held, aliases: [] }]);
    vi.spyOn(store, 'liveFencedVolumeNames').mockReturnValue(['fs:key-0']);

    // The mount source comes from the env file, so only the overlay names it.
    const source = stackSource('library');
    const admit = async (mounted: string) => {
      fs.writeFileSync(path.join(source, 'compose.yaml'), 'services:\n  web:\n    image: alpine\n    volumes: ["${LIBRARY}:/data"]\n');
      const binding = { applicationId: 'app', commitSha: 'a'.repeat(40), generationId: 'gen', operationId: overlayModule.newOverlayOperationId(), stackName: 'library', nodeId };
      fs.writeFileSync(path.join(source, '.env'), `LIBRARY=${mounted}\n`);
      const cwd = await overlays().buildFromTree({ sourceRoot: source, binding, inputs: [], identityByRecipient: new Map() });
      try {
        (await prepareComposeAdmission({ cwd, args: ['compose', 'up', '-d'] })).admit().release();
      } finally {
        await overlays().destroy(nodeId, 'library', binding.operationId);
        expect(fs.existsSync(cwd)).toBe(false);
      }
    };

    await expect(admit(held)).rejects.toMatchObject({ code: 'data_restore', message: expect.stringContaining(`uses the directory "${held}"`) });
    await expect(admit(path.join(dataDir, 'elsewhere'))).resolves.toBeUndefined();
    expect((await overlays().sweepLeftovers()).status).toBe('swept');
  }, 60_000);
});
