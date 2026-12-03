/**
 * Deletion safety around an absent stack directory, safe client-facing teardown
 * errors, and the stack compose lock that must also cover env-file selection.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import { withStackComposeLock } from '../helpers/stackComposeLock';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let ComposeService: typeof import('../services/ComposeService').ComposeService;
let FileSystemService: typeof import('../services/FileSystemService').FileSystemService;
let MeshService: typeof import('../services/MeshService').MeshService;
let DockerController: typeof import('../services/DockerController').default;
let DeployedStackDeletionService: typeof import('../services/DeployedStackDeletionService').DeployedStackDeletionService;
let FileRootGateway: typeof import('../services/FileRootGateway').FileRootGateway;
let stackSourceFileRoot: typeof import('../services/StackFileRootsService').stackSourceFileRoot;
let adminCookie: string;
let nodeId: number;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ ComposeService } = await import('../services/ComposeService'));
  ({ FileSystemService } = await import('../services/FileSystemService'));
  ({ MeshService } = await import('../services/MeshService'));
  ({ default: DockerController } = await import('../services/DockerController'));
  ({ DeployedStackDeletionService } = await import('../services/DeployedStackDeletionService'));
  ({ FileRootGateway } = await import('../services/FileRootGateway'));
  ({ stackSourceFileRoot } = await import('../services/StackFileRootsService'));
  ({ app } = await import('../index'));
  adminCookie = await loginAsTestAdmin(app);
  nodeId = DatabaseService.getInstance().getNodes()[0].id;
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(path.join(process.env.COMPOSE_DIR!, 'web'), { recursive: true, force: true });
  fs.rmSync(path.join(process.env.COMPOSE_DIR!, 'ghost'), { recursive: true, force: true });
  vi.spyOn(FileSystemService.prototype, 'deleteStack').mockResolvedValue(undefined);
  vi.spyOn(MeshService.getInstance(), 'optOutStack').mockResolvedValue(undefined);
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('project env-file selection', () => {
  it('waits for the stack compose lock before changing the guarded selection', async () => {
    const stackDir = path.join(process.env.COMPOSE_DIR!, 'web');
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: nginx:latest\n');
    fs.writeFileSync(path.join(stackDir, 'custom.env'), 'PORT=3000\n');

    let release: (() => void) | undefined;
    const holder = withStackComposeLock(nodeId, 'web', () => new Promise<void>((resolve) => {
      release = resolve;
    }));

    const pending = request(app)
      .put('/api/stacks/web/project-env-files')
      .set('Cookie', adminCookie)
      .send({ envFiles: ['custom.env'] })
      .then((response) => response);

    await delay(100);
    expect(DatabaseService.getInstance().getStackProjectEnvFiles(nodeId, 'web')).toEqual([]);

    release?.();
    await holder;
    const res = await pending;

    expect(res.status).toBe(200);
    expect(DatabaseService.getInstance().getStackProjectEnvFiles(nodeId, 'web')).toEqual(['custom.env']);
  });
});

describe('file publication under the stack compose lock', () => {
  it('waits before an upload replaces a selected env file', async () => {
    const stackDir = path.join(process.env.COMPOSE_DIR!, 'web');
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: nginx:latest\n');
    const envPath = path.join(stackDir, 'custom.env');
    fs.writeFileSync(envPath, 'PORT=3000\n');

    let release: (() => void) | undefined;
    const holder = withStackComposeLock(nodeId, 'web', () => new Promise<void>((resolve) => {
      release = resolve;
    }));

    const pending = request(app)
      .post('/api/stacks/web/files/upload?overwrite=1')
      .set('Cookie', adminCookie)
      .attach('file', Buffer.from('PORT=9999\n'), 'custom.env')
      .then((response) => response);

    await delay(150);
    expect(fs.readFileSync(envPath, 'utf8')).toBe('PORT=3000\n');

    release?.();
    await holder;
    const res = await pending;

    expect(res.status).toBe(204);
    expect(fs.readFileSync(envPath, 'utf8')).toBe('PORT=9999\n');
  });

  it('waits before a write through an in-stack bind root rewrites an included file', async () => {
    const stackDir = path.join(process.env.COMPOSE_DIR!, 'web');
    const configDir = path.join(stackDir, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'include:\n  - config/base.yaml\nservices:\n  web:\n    image: nginx:latest\n');
    const includePath = path.join(configDir, 'base.yaml');
    fs.writeFileSync(includePath, 'services:\n  db:\n    image: redis:7\n');

    let release: (() => void) | undefined;
    const holder = withStackComposeLock(nodeId, 'web', () => new Promise<void>((resolve) => {
      release = resolve;
    }));

    const gateway = FileRootGateway.getInstance(nodeId);
    const bindRoot = {
      id: 'bind:test-config',
      kind: 'bind' as const,
      label: 'config',
      hostPathOrName: configDir,
      mounts: [],
      readonly: false,
      accessible: true,
      browsable: true,
      writable: true,
      chmodable: true,
      dangerous: false,
      managedSourceOverlap: false,
      warning: null,
      backend: 'fs' as const,
    };
    const write = gateway.writeIfUnchanged(
      bindRoot,
      'web',
      'base.yaml',
      'services:\n  db:\n    image: redis:8\n',
      undefined,
    );

    await delay(100);
    expect(fs.readFileSync(includePath, 'utf8')).toBe('services:\n  db:\n    image: redis:7\n');

    release?.();
    await holder;
    const result = await write;

    expect(result.ok).toBe(true);
    expect(fs.readFileSync(includePath, 'utf8')).toBe('services:\n  db:\n    image: redis:8\n');
  });

  it('waits before an editor save rewrites a selected env file', async () => {
    const stackDir = path.join(process.env.COMPOSE_DIR!, 'web');
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: nginx:latest\n');
    const envPath = path.join(stackDir, 'custom.env');
    fs.writeFileSync(envPath, 'PORT=3000\n');

    let release: (() => void) | undefined;
    const holder = withStackComposeLock(nodeId, 'web', () => new Promise<void>((resolve) => {
      release = resolve;
    }));

    const gateway = FileRootGateway.getInstance(nodeId);
    const write = gateway.writeIfUnchanged(
      stackSourceFileRoot(),
      'web',
      'custom.env',
      'PORT=9999\n',
      undefined,
    );

    await delay(100);
    expect(fs.readFileSync(envPath, 'utf8')).toBe('PORT=3000\n');

    release?.();
    await holder;
    const result = await write;

    expect(result.ok).toBe(true);
    expect(fs.readFileSync(envPath, 'utf8')).toBe('PORT=9999\n');
  });
});

describe('absent stack directory deletion', () => {
  it('refuses to finalize while a container is still bound to the directory', async () => {
    vi.spyOn(DockerController.prototype, 'listContainersBoundToStackDir').mockResolvedValue([
      { Id: 'abc', Name: 'web-1', State: 'running' },
    ]);

    const res = await request(app).delete('/api/stacks/ghost').set('Cookie', adminCookie);

    expect(res.status).not.toBe(200);
    expect(res.body.error).toMatch(/container/i);
    expect(FileSystemService.prototype.deleteStack).not.toHaveBeenCalled();
    expect(MeshService.getInstance().optOutStack).not.toHaveBeenCalled();
  });

  it('refuses when Docker evidence for the absent directory cannot be read', async () => {
    vi.spyOn(DockerController.prototype, 'listContainersBoundToStackDir')
      .mockRejectedValue(new Error('docker socket unavailable'));

    const res = await request(app).delete('/api/stacks/ghost').set('Cookie', adminCookie);

    expect(res.status).not.toBe(200);
    expect(res.body.error).toMatch(/could not check/i);
    expect(FileSystemService.prototype.deleteStack).not.toHaveBeenCalled();
  });

  it('settles an absent directory once no container remains', async () => {
    vi.spyOn(DockerController.prototype, 'listContainersBoundToStackDir').mockResolvedValue([]);
    const downStack = vi.spyOn(ComposeService.prototype, 'downStack').mockResolvedValue(undefined);

    const res = await request(app).delete('/api/stacks/ghost').set('Cookie', adminCookie);

    expect(res.status).toBe(200);
    expect(downStack).not.toHaveBeenCalled();
    expect(FileSystemService.prototype.deleteStack).toHaveBeenCalled();
  });
});

describe('startup replay of a prepared deletion', () => {
  beforeEach(() => {
    DatabaseService.getInstance().getDb()
      .prepare("DELETE FROM stack_update_cleanup_pending WHERE stack_name LIKE 'boot-%'")
      .run();
  });

  const seedPreparedIntent = (stackName: string): string => {
    const id = randomUUID();
    const now = Date.now();
    DatabaseService.getInstance().insertCleanupPending({
      id,
      node_id: nodeId,
      stack_name: stackName,
      status: 'prepared',
      target_kind: 'local_socket',
      rollback_tags_json: '[]',
      override_paths_json: '[]',
      prune_volumes_requested: 0,
      required_blueprint_id: null,
      created_at: now,
      updated_at: now,
    });
    return id;
  };

  it('keeps a prepared intent when a container is still bound to the missing directory', async () => {
    const id = seedPreparedIntent('boot-live');
    vi.spyOn(DockerController.prototype, 'listContainersBoundToStackDir').mockResolvedValue([
      { Id: 'abc', Name: 'boot-live-1', State: 'running' },
    ]);

    await DeployedStackDeletionService.getInstance().reconcileAtStartup();

    expect(DatabaseService.getInstance().getCleanupPending(id)?.status).toBe('prepared');
    expect(MeshService.getInstance().optOutStack).not.toHaveBeenCalled();
  });

  it('keeps a prepared intent when Docker evidence cannot be read', async () => {
    const id = seedPreparedIntent('boot-unknown');
    vi.spyOn(DockerController.prototype, 'listContainersBoundToStackDir')
      .mockRejectedValue(new Error('docker socket unavailable'));

    await DeployedStackDeletionService.getInstance().reconcileAtStartup();

    expect(DatabaseService.getInstance().getCleanupPending(id)?.status).toBe('prepared');
    expect(MeshService.getInstance().optOutStack).not.toHaveBeenCalled();
  });

  it('settles a prepared intent once no container remains', async () => {
    const id = seedPreparedIntent('boot-clear');
    vi.spyOn(DockerController.prototype, 'listContainersBoundToStackDir').mockResolvedValue([]);

    await DeployedStackDeletionService.getInstance().reconcileAtStartup();

    expect(DatabaseService.getInstance().getCleanupPending(id)?.status).not.toBe('prepared');
    expect(MeshService.getInstance().optOutStack).toHaveBeenCalled();
  });
});

describe('unexpected teardown errors', () => {
  it('does not return the raw Compose exception text to the client', async () => {
    fs.mkdirSync(path.join(process.env.COMPOSE_DIR!, 'web'), { recursive: true });
    vi.spyOn(ComposeService.prototype, 'downStack')
      .mockRejectedValue(new Error('connect failed for postgres://admin:hunter2@db/app'));

    const res = await request(app).delete('/api/stacks/web').set('Cookie', adminCookie);

    expect(res.status).not.toBe(200);
    expect(res.body.error).not.toContain('hunter2');
    expect(res.body.error).toMatch(/could not finish|did not finish|failed/i);
    expect(FileSystemService.prototype.deleteStack).not.toHaveBeenCalled();
  });
});
