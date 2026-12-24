import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET, TEST_USERNAME } from './helpers/setupTestDb';
import { signTestSession } from './helpers/sessionToken';

const { mockDeployStack, mockDownStack, mockCreateStackFromGit } = vi.hoisted(() => ({
  mockDeployStack: vi.fn(),
  mockDownStack: vi.fn(),
  mockCreateStackFromGit: vi.fn(),
}));

vi.mock('../services/ComposeService', async () => {
  const actual = await vi.importActual<typeof import('../services/ComposeService')>('../services/ComposeService');
  return {
    ...actual,
    ComposeService: {
      getInstance: () => ({ deployStack: mockDeployStack, downStack: mockDownStack }),
    },
  };
});

vi.mock('../services/GitSourceService', async () => {
  const actual = await vi.importActual<typeof import('../services/GitSourceService')>('../services/GitSourceService');
  return {
    ...actual,
    GitSourceService: { getInstance: () => ({ createStackFromGit: mockCreateStackFromGit, assertDeployFilesReadable: async () => undefined }) },
  };
});

let tmpDir: string;
let app: import('express').Express;
let authToken: string;
let nodeId: number;
let StackOpLockService: typeof import('../services/StackOpLockService').StackOpLockService;
let FileSystemService: typeof import('../services/FileSystemService').FileSystemService;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ StackOpLockService } = await import('../services/StackOpLockService'));
  ({ FileSystemService } = await import('../services/FileSystemService'));
  const { NodeRegistry } = await import('../services/NodeRegistry');
  nodeId = NodeRegistry.getInstance().getDefaultNodeId();
  authToken = signTestSession({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '5m' });
});

afterAll(() => {
  vi.restoreAllMocks();
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  vi.restoreAllMocks();
  StackOpLockService.resetForTests();
  mockDeployStack.mockReset().mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
  mockDownStack.mockReset().mockResolvedValue(undefined);
  mockCreateStackFromGit.mockReset().mockResolvedValue({
    source: {}, commitSha: 'abcdef1234567890', envWritten: false, warnings: [],
  });
});

function createFromGit(stackName: string) {
  return request(app).post('/api/stacks/from-git')
    .set('Authorization', `Bearer ${authToken}`)
    .send({
      stack_name: stackName, repo_url: 'https://github.com/example/repo.git',
      branch: 'main', compose_path: 'compose.yaml', deploy_now: true, skip_scan: true,
    });
}

function createFromTemplate(stackName: string) {
  return request(app).post('/api/templates/deploy')
    .set('Authorization', `Bearer ${authToken}`)
    .send({ stackName, template: { title: 'lock-test', image: 'nginx:alpine' }, envVars: { PORT: '8080' }, skip_scan: true });
}

function expectDeployLock(stackName: string): void {
  const locks = StackOpLockService.getInstance();
  expect(locks.get(nodeId, stackName)).toMatchObject({ action: 'deploy', user: TEST_USERNAME });
  expect(locks.tryAcquire(nodeId, stackName, 'update', 'other').acquired).toBe(false);
}

function expectReleased(stackName: string): void {
  const locks = StackOpLockService.getInstance();
  expect(locks.get(nodeId, stackName)).toBeUndefined();
  expect(locks.tryAcquire(nodeId, stackName, 'update', 'other').acquired).toBe(true);
  locks.release(nodeId, stackName);
}

describe.each([
  { source: 'Git', create: createFromGit, failureStatus: 200 },
  { source: 'template without registry delivery', create: createFromTemplate, failureStatus: 500 },
])('$source creation deploy lock', ({ create, failureStatus }) => {
  it('returns 409 for an existing operation and preserves its lock without deploying or writing template files', async () => {
    const stackName = 'busy-create';
    const locks = StackOpLockService.getInstance();
    expect(locks.tryAcquire(nodeId, stackName, 'update', 'other').acquired).toBe(true);
    const existing = locks.get(nodeId, stackName);
    const createStack = vi.spyOn(FileSystemService.prototype, 'createStack');
    const save = vi.spyOn(FileSystemService.prototype, 'saveStackContent');
    const remove = vi.spyOn(FileSystemService.prototype, 'deleteStack');

    const res = await create(stackName);

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'stack_op_in_progress',
      inProgress: { action: 'update', user: 'other', startedAt: existing!.startedAt },
    });
    expect(mockDeployStack).not.toHaveBeenCalled();
    expect(mockDownStack).not.toHaveBeenCalled();
    expect(mockCreateStackFromGit).not.toHaveBeenCalled();
    expect(createStack).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(locks.get(nodeId, stackName)).toBe(existing);
    locks.release(nodeId, stackName);
    expect((await create(stackName)).status).toBe(200);
    expectReleased(stackName);
  });

  it('rejects a concurrent creation deploy and releases the lock when the first deploy finishes', async () => {
    const stackName = 'concurrent-create';
    let finishDeploy!: () => void;
    const gate = new Promise<void>(resolve => { finishDeploy = resolve; });
    mockDeployStack.mockImplementationOnce(async () => {
      expectDeployLock(stackName);
      await gate;
    });
    const first = create(stackName).then(res => res);
    try {
      await vi.waitFor(() => expect(mockDeployStack).toHaveBeenCalledOnce());
      const createdSources = mockCreateStackFromGit.mock.calls.length;
      const second = await create(stackName);
      expect(second.status).toBe(409);
      expect(second.body).toMatchObject({ code: 'stack_op_in_progress', inProgress: { action: 'deploy' } });
      expect(mockDeployStack).toHaveBeenCalledOnce();
      expect(mockCreateStackFromGit).toHaveBeenCalledTimes(createdSources);
    } finally {
      finishDeploy();
      expect((await first).status).toBe(200);
    }
    expectReleased(stackName);
  });

  it('releases the lock after a deploy failure', async () => {
    const stackName = 'failed-create';
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockDeployStack.mockImplementationOnce(async () => {
      expectDeployLock(stackName);
      throw new Error('deploy failed');
    });
    mockDownStack.mockImplementationOnce(async () => expectDeployLock(stackName));
    const fsService = FileSystemService.getInstance(nodeId);
    const deleteStack = fsService.deleteStack.bind(fsService);
    const remove = vi.spyOn(FileSystemService.prototype, 'deleteStack').mockImplementation(async name => {
      expectDeployLock(name);
      return deleteStack(name);
    });

    const res = await create(stackName);

    // Git creation reports deploy failures alongside the successfully created source.
    expect(res.status).toBe(failureStatus);
    expect(res.status === 200 ? res.body.deployError : res.body.error).toBe('deploy failed');
    if (res.status === 500) {
      expect(res.body.rolledBack).toBe(true);
      expect(mockDownStack).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledOnce();
      expect(await fsService.getStacks()).not.toContain(stackName);
    }
    expectReleased(stackName);
  });
});

describe('Git creation deploy admission', () => {
  it('holds the operation lock while creating the source, before deployment begins', async () => {
    const stackName = 'source-create';
    mockCreateStackFromGit.mockImplementationOnce(async () => {
      expectDeployLock(stackName);
      return { source: {}, commitSha: 'abcdef1234567890', envWritten: false, warnings: [] };
    });

    const res = await createFromGit(stackName);

    expect(res.status).toBe(200);
    expect(res.body.deployed).toBe(true);
    expect(mockDeployStack).toHaveBeenCalledOnce();
    expectReleased(stackName);
  });

  it('releases the operation lock if source creation fails', async () => {
    const stackName = 'source-failed-create';
    let lockDuringCreation;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockCreateStackFromGit.mockImplementationOnce(async () => {
      lockDuringCreation = StackOpLockService.getInstance().get(nodeId, stackName);
      throw new Error('source creation failed');
    });

    const res = await createFromGit(stackName);

    expect(res.status).toBe(500);
    expect(lockDuringCreation).toMatchObject({ action: 'deploy', user: TEST_USERNAME });
    expect(mockDeployStack).not.toHaveBeenCalled();
    expectReleased(stackName);
  });
});

describe('template creation deploy lock lifetime', () => {
  it('holds the lock across stack creation and compose and environment writes', async () => {
    const stackName = 'write-create';
    const fsService = FileSystemService.getInstance(nodeId);
    for (const method of ['createStack', 'saveStackContent', 'saveEnvContent'] as const) {
      const original = fsService[method].bind(fsService);
      vi.spyOn(FileSystemService.prototype, method).mockImplementation(async (name: string, content?: string) => {
        expectDeployLock(name);
        return original(name, content!);
      });
    }

    const res = await createFromTemplate(stackName);

    expect(res.status).toBe(200);
    expect(fsService.createStack).toHaveBeenCalledOnce();
    expect(fsService.saveStackContent).toHaveBeenCalledOnce();
    expect(fsService.saveEnvContent).toHaveBeenCalledOnce();
    expectReleased(stackName);
  });

  it('releases the lock when saving files fails before deploy', async () => {
    const stackName = 'save-failed-create';
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(FileSystemService.prototype, 'saveStackContent').mockImplementationOnce(async () => {
      expectDeployLock(stackName);
      throw new Error('write failed');
    });

    const res = await createFromTemplate(stackName);

    expect(res.status).toBe(500);
    expect(res.body.error).toBe('write failed');
    expect(mockDeployStack).not.toHaveBeenCalled();
    expectReleased(stackName);
  });

  it('releases the lock even when rollback cannot take down the stack', async () => {
    const stackName = 'rollback-failed-create';
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockDeployStack.mockRejectedValueOnce(new Error('deploy failed'));
    let lockDuringDown;
    mockDownStack.mockImplementationOnce(async () => {
      lockDuringDown = StackOpLockService.getInstance().get(nodeId, stackName);
      throw new Error('down failed');
    });

    const res = await createFromTemplate(stackName);

    expect(res.status).toBe(500);
    expect(res.body.rolledBack).toBe(false);
    expect(lockDuringDown).toMatchObject({ action: 'deploy', user: TEST_USERNAME });
    expect(await FileSystemService.getInstance(nodeId).getStacks()).toContain(stackName);
    expectReleased(stackName);
  });
});

it('releases the Git creation deploy lock when policy evaluation throws', async () => {
  const stackName = 'policy-failed-create';
  const policy = await import('../services/PolicyEnforcement');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  let lockDuringPolicy;
  vi.spyOn(policy, 'enforcePolicyPreDeploy').mockImplementationOnce(async () => {
    lockDuringPolicy = StackOpLockService.getInstance().get(nodeId, stackName);
    throw new Error('policy unavailable');
  });

  const res = await createFromGit(stackName);

  expect(res.status).toBe(500);
  expect(lockDuringPolicy).toMatchObject({ action: 'deploy', user: TEST_USERNAME });
  expect(mockDeployStack).not.toHaveBeenCalled();
  expectReleased(stackName);
});
