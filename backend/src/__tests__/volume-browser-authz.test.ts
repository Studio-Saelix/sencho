/**
 * The volume browser is an authorization boundary.
 *
 * Through the real HTTP surface: list/stat/read require an administrator, a
 * read-only API token is refused, Sencho's own volumes are refused for a
 * viewer, a token and an administrator, and an administrator still reads a
 * normal volume. A stack file root that resolves to one of Sencho's own named
 * volumes is refused through the same service choke point, so a route-only
 * guard cannot be bypassed by the stack file explorer.
 *
 * The service-level cases cover every public entry point, because they all pass
 * through assertVolumeExists. The identity cases cover the fail-closed path:
 * an unresolved identity is retried at the choke point, refuses browsing if it
 * still cannot be read, and does not block a normal volume once Docker answers.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { PassThrough, Readable } from 'stream';
import { promises as fs } from 'fs';
import path from 'path';
import request from 'supertest';
import bcrypt from 'bcrypt';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin, TEST_USERNAME } from './helpers/setupTestDb';
import { createTestApiToken } from './helpers/apiTokenTestHelper';
import type { StackFileRoot } from '../services/StackFileRootsService';

const NORMAL_VOLUME = 'app_data';
const SENCHO_VOLUME = 'sencho_data';
const STACK = 'volume-authz-stack';

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let viewerCookie: string;
let nodeAdminCookie: string;
let adminId: number;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let DockerController: typeof import('../services/DockerController').default;
let SelfIdentityService: typeof import('../services/SelfIdentityService').default;
let VolumeBrowserService: typeof import('../services/VolumeBrowserService').VolumeBrowserService;
let SenchoVolumeProtectedError: typeof import('../services/VolumeBrowserService').SenchoVolumeProtectedError;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ default: DockerController } = await import('../services/DockerController'));
  ({ default: SelfIdentityService } = await import('../services/SelfIdentityService'));
  ({ VolumeBrowserService, SenchoVolumeProtectedError } = await import('../services/VolumeBrowserService'));

  adminCookie = await loginAsTestAdmin(app);
  adminId = DatabaseService.getInstance().getUserByUsername(TEST_USERNAME)!.id;

  DatabaseService.getInstance().addUser({
    username: 'volume-viewer',
    password_hash: await bcrypt.hash('viewerpass', 1),
    role: 'viewer',
  });
  const login = await request(app).post('/api/auth/login').send({ username: 'volume-viewer', password: 'viewerpass' });
  const cookies = login.headers['set-cookie'] as string | string[];
  viewerCookie = Array.isArray(cookies) ? cookies[0] : cookies;

  DatabaseService.getInstance().addUser({
    username: 'volume-node-admin',
    password_hash: await bcrypt.hash('nodeadminpass', 1),
    role: 'node-admin',
  });
  const nodeAdminLogin = await request(app)
    .post('/api/auth/login')
    .send({ username: 'volume-node-admin', password: 'nodeadminpass' });
  const nodeAdminCookies = nodeAdminLogin.headers['set-cookie'] as string | string[];
  nodeAdminCookie = Array.isArray(nodeAdminCookies) ? nodeAdminCookies[0] : nodeAdminCookies;

  // A real stack-source directory, so the non-admin stack-source 200 case goes
  // through the same route without a stubbed root.
  const stackDir = path.join(process.env.COMPOSE_DIR!, STACK);
  await fs.mkdir(stackDir, { recursive: true });
  await fs.writeFile(path.join(stackDir, 'readme.txt'), 'stack source\n');
});

afterAll(() => cleanupTestDb(tmpDir));

const originalHostname = process.env.HOSTNAME;

afterEach(() => {
  vi.restoreAllMocks();
  if (originalHostname === undefined) delete process.env.HOSTNAME;
  else process.env.HOSTNAME = originalHostname;
  SelfIdentityService.getInstance().resetForTesting();
});

/** Refuse only Sencho's data volume, as the real identity service would. */
function stubOwnVolume(): void {
  vi.spyOn(SelfIdentityService.getInstance(), 'isOwnVolume').mockImplementation((name: string) => name === SENCHO_VOLUME);
}

/**
 * A Docker double that lets a normal volume pass inspect and runs the helper's
 * list/stat/read scripts against canned output, so the admin success path goes
 * through the real route, gateway and service. `selfVolumes` is what the fake
 * Sencho container reports as mounted, so the real SelfIdentityService can
 * resolve its identity from HOSTNAME.
 */
function stubBrowserDocker(selfVolumes: string[] = []): { getVolume: ReturnType<typeof vi.fn> } {
  const createContainer = vi.fn(async (opts: import('dockerode').ContainerCreateOptions) => {
    const stream = new PassThrough();
    const cmd = (opts.Cmd ?? []) as string[];
    const script = cmd[2] ?? '';
    const output = script.includes('for entry in *')
      ? 'f\t5\t1700000000\thello.txt\t\n'
      : script.includes('head -c')
        ? 'hello'
        : 'f\t5\t1700000000\tfile.txt\t\n';
    return {
      attach: async () => stream,
      start: async () => { stream.end(output); },
      wait: async () => ({ StatusCode: 0 }),
      remove: async () => undefined,
    };
  });

  const getVolume = vi.fn((name: string) => ({
    inspect: async () => {
      if (name !== NORMAL_VOLUME) throw Object.assign(new Error('no such volume'), { statusCode: 404 });
      return { Name: name, Labels: {} };
    },
  }));

  const docker = {
    getContainer: (id: string) => ({
      inspect: async () => {
        if (!process.env.HOSTNAME || id !== process.env.HOSTNAME) {
          throw Object.assign(new Error('no such container'), { statusCode: 404 });
        }
        return {
          Id: 'a'.repeat(64),
          Name: '/sencho',
          Image: '',
          Config: { Labels: {}, Image: '' },
          NetworkSettings: { Networks: {} },
          Mounts: selfVolumes.map((Name) => ({ Type: 'volume', Name })),
        };
      },
    }),
    getVolume,
    getImage: () => ({ inspect: async () => ({ Id: 'sha256:helper' }) }),
    createContainer,
    modem: {
      demuxStream: (stream: NodeJS.ReadableStream, stdout: NodeJS.WritableStream) => { stream.pipe(stdout); },
      followProgress: () => undefined,
    },
  };

  vi.spyOn(DockerController, 'getInstance').mockReturnValue({
    getDocker: () => docker,
  } as unknown as ReturnType<typeof DockerController.getInstance>);
  return { getVolume };
}

/**
 * Put the real SelfIdentityService into its documented unresolved state, with
 * Docker answering nothing, exactly as a boot while the daemon was down does.
 */
async function stubUnresolvedIdentity(): Promise<void> {
  process.env.HOSTNAME = 'sencho-identity-test';
  vi.spyOn(SelfIdentityService, 'readContainerIdFromCgroup').mockResolvedValue(null);
  vi.spyOn(SelfIdentityService, 'readContainerIdFromMountinfo').mockResolvedValue(null);
  vi.spyOn(DockerController, 'getInstance').mockReturnValue({
    getDocker: () => ({
      getContainer: () => ({
        inspect: async () => { throw Object.assign(new Error('daemon unavailable'), { statusCode: 500 }); },
      }),
    }),
  } as unknown as ReturnType<typeof DockerController.getInstance>);

  const self = SelfIdentityService.getInstance();
  self.resetForTesting();
  expect(await self.ensureResolved()).toBe('unresolved');
  expect(self.getState()).toBe('unresolved');
}

describe('/api/volumes route authorization', () => {
  it.each(['list', 'stat', 'read'])('refuses a viewer on %s with 403', async (route) => {
    const res = await request(app)
      .get(`/api/volumes/${NORMAL_VOLUME}/${route}`)
      .query({ path: route === 'list' ? '' : 'hello.txt' })
      .set('Cookie', viewerCookie);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ADMIN_REQUIRED');
  });

  it.each(['list', 'stat', 'read'])('refuses a read-only API token on %s with 403', async (route) => {
    const token = createTestApiToken({ db: DatabaseService, scope: 'read-only', userId: adminId });
    const res = await request(app)
      .get(`/api/volumes/${NORMAL_VOLUME}/${route}`)
      .query({ path: route === 'list' ? '' : 'hello.txt' })
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it.each(['list', 'stat', 'read'])('refuses Sencho\'s own volume for a viewer on %s', async (route) => {
    stubOwnVolume();
    const res = await request(app)
      .get(`/api/volumes/${SENCHO_VOLUME}/${route}`)
      .query({ path: route === 'list' ? '' : 'sencho.db' })
      .set('Cookie', viewerCookie);
    expect(res.status).toBe(403);
  });

  it.each(['list', 'stat', 'read'])('refuses Sencho\'s own volume for a read-only API token on %s', async (route) => {
    stubOwnVolume();
    const token = createTestApiToken({ db: DatabaseService, scope: 'read-only', userId: adminId });
    const res = await request(app)
      .get(`/api/volumes/${SENCHO_VOLUME}/${route}`)
      .query({ path: route === 'list' ? '' : 'sencho.db' })
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it.each(['list', 'stat', 'read'])('refuses Sencho\'s own volume for an administrator on %s', async (route) => {
    stubOwnVolume();
    const res = await request(app)
      .get(`/api/volumes/${SENCHO_VOLUME}/${route}`)
      .query({ path: route === 'list' ? '' : 'sencho.db' })
      .set('Cookie', adminCookie);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('sencho_volume_protected');
    expect(JSON.stringify(res.body)).not.toMatch(/content|entries/);
  });

  it('still lets an administrator browse a normal volume', async () => {
    stubOwnVolume();
    stubBrowserDocker();

    const list = await request(app)
      .get(`/api/volumes/${NORMAL_VOLUME}/list`)
      .set('Cookie', adminCookie);
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0].name).toBe('hello.txt');

    const stat = await request(app)
      .get(`/api/volumes/${NORMAL_VOLUME}/stat`)
      .query({ path: 'file.txt' })
      .set('Cookie', adminCookie);
    expect(stat.status).toBe(200);
    expect(stat.body.name).toBe('file.txt');

    const read = await request(app)
      .get(`/api/volumes/${NORMAL_VOLUME}/read`)
      .query({ path: 'hello.txt' })
      .set('Cookie', adminCookie);
    expect(read.status).toBe(200);
    expect(read.body.content).toBe('hello');
  });
});

describe('unresolved self identity', () => {
  it('refuses Sencho\'s own volume once Docker recovers, resolving at the browse choke point', async () => {
    await stubUnresolvedIdentity();
    // Docker is back, but nothing has retried identity yet.
    vi.restoreAllMocks();
    const { getVolume } = stubBrowserDocker([SENCHO_VOLUME]);
    const self = SelfIdentityService.getInstance();
    expect(self.getState()).toBe('unresolved');

    const res = await request(app)
      .get(`/api/volumes/${SENCHO_VOLUME}/list`)
      .set('Cookie', adminCookie);

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('sencho_volume_protected');
    expect(self.getState()).toBe('resolved');
    expect(getVolume).not.toHaveBeenCalled();
  });

  it('still browses a normal volume once Docker recovers from the unresolved state', async () => {
    await stubUnresolvedIdentity();
    vi.restoreAllMocks();
    stubBrowserDocker([SENCHO_VOLUME]);
    const self = SelfIdentityService.getInstance();
    expect(self.getState()).toBe('unresolved');

    const res = await request(app)
      .get(`/api/volumes/${NORMAL_VOLUME}/list`)
      .set('Cookie', adminCookie);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(self.getState()).toBe('resolved');
  });

  it('refuses every volume with the stable code while identity still cannot be resolved', async () => {
    await stubUnresolvedIdentity();
    const self = SelfIdentityService.getInstance();

    for (const volume of [SENCHO_VOLUME, NORMAL_VOLUME]) {
      const res = await request(app)
        .get(`/api/volumes/${volume}/list`)
        .set('Cookie', adminCookie);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('sencho_volume_protected');
      expect(res.body.error).toMatch(/cannot confirm/);
    }
    expect(self.getState()).toBe('unresolved');
  });

  it('does not retry identity or call Docker for a resolved miss', async () => {
    process.env.HOSTNAME = 'sencho-identity-test';
    stubBrowserDocker([SENCHO_VOLUME]);
    const self = SelfIdentityService.getInstance();
    self.resetForTesting();
    expect(await self.ensureResolved()).toBe('resolved');
    const ensureResolved = vi.spyOn(self, 'ensureResolved');

    const res = await request(app)
      .get(`/api/volumes/${NORMAL_VOLUME}/list`)
      .set('Cookie', adminCookie);

    expect(res.status).toBe(200);
    expect(ensureResolved).not.toHaveBeenCalled();
  });

  it('does not refuse in the none state (host/dev deployment) and browses a normal volume', async () => {
    stubBrowserDocker([]);
    const self = SelfIdentityService.getInstance();
    self.resetForTesting();
    expect(self.getState()).toBe('none');
    const ensureResolved = vi.spyOn(self, 'ensureResolved');

    const res = await request(app)
      .get(`/api/volumes/${NORMAL_VOLUME}/list`)
      .set('Cookie', adminCookie);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(ensureResolved).not.toHaveBeenCalled();
  });
});

describe('stack file roots that name Sencho\'s own volume', () => {
  /** A stack file root exactly as discovery would build for a named volume. */
  const volumeRoot: StackFileRoot = {
    id: `volume:${SENCHO_VOLUME}`,
    kind: 'volume',
    label: SENCHO_VOLUME,
    hostPathOrName: SENCHO_VOLUME,
    mounts: [{ service: 'app', containerPath: '/data', readOnly: false }],
    readonly: false,
    accessible: true,
    browsable: true,
    writable: true,
    chmodable: false,
    dangerous: false,
    managedSourceOverlap: false,
    warning: null,
    backend: 'helper',
  };

  const normalVolumeRoot: StackFileRoot = {
    ...volumeRoot,
    id: `volume:${NORMAL_VOLUME}`,
    label: NORMAL_VOLUME,
    hostPathOrName: NORMAL_VOLUME,
  };

  async function stubVolumeRoot(root: StackFileRoot = volumeRoot): Promise<void> {
    const { StackFileRootsService } = await import('../services/StackFileRootsService');
    vi.spyOn(StackFileRootsService.prototype, 'resolveRoot').mockResolvedValue(root);
  }

  it('refuses a non-admin on a volume root before reaching the service', async () => {
    stubOwnVolume();
    await stubVolumeRoot();
    const res = await request(app)
      .get(`/api/stacks/${STACK}/files`)
      .query({ rootId: volumeRoot.id })
      .set('Cookie', viewerCookie);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ADMIN_REQUIRED');
  });

  it.each([
    ['viewer read', () => request(app).get(`/api/stacks/${STACK}/files`).query({ rootId: normalVolumeRoot.id }).set('Cookie', viewerCookie)],
    ['viewer write', () => request(app).put(`/api/stacks/${STACK}/files/content`).query({ rootId: normalVolumeRoot.id, path: 'config.txt' }).set('Cookie', viewerCookie).send({ content: 'x' })],
  ])('refuses a %s on a normal named-volume root with 403', async (_name, send) => {
    stubBrowserDocker();
    await stubVolumeRoot(normalVolumeRoot);
    const res = await send();
    expect(res.status).toBe(403);
  });

  it.each([
    ['read', () => request(app).get(`/api/stacks/${STACK}/files`).query({ rootId: normalVolumeRoot.id })],
    ['write', () => request(app).put(`/api/stacks/${STACK}/files/content`).query({ rootId: normalVolumeRoot.id, path: 'config.txt' }).send({ content: 'x' })],
  ])('refuses a read-only API token on a normal named-volume root %s with 403', async (_name, send) => {
    stubBrowserDocker();
    await stubVolumeRoot(normalVolumeRoot);
    const token = createTestApiToken({ db: DatabaseService, scope: 'read-only', userId: adminId });
    const res = await send().set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it('refuses a node-admin write on a normal named-volume root at the admin gate', async () => {
    stubBrowserDocker();
    await stubVolumeRoot(normalVolumeRoot);
    const res = await request(app)
      .put(`/api/stacks/${STACK}/files/content`)
      .query({ rootId: normalVolumeRoot.id, path: 'config.txt' })
      .set('Cookie', nodeAdminCookie)
      .send({ content: 'x' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ADMIN_REQUIRED');
  });

  it('still lets a non-admin list the stack-source root', async () => {
    const res = await request(app)
      .get(`/api/stacks/${STACK}/files`)
      .set('Cookie', viewerCookie);
    expect(res.status).toBe(200);
    expect((res.body as Array<{ name: string }>).map((entry) => entry.name)).toContain('readme.txt');
  });

  it('still lets an administrator list a normal volume root', async () => {
    stubOwnVolume();
    stubBrowserDocker();
    await stubVolumeRoot(normalVolumeRoot);

    const res = await request(app)
      .get(`/api/stacks/${STACK}/files`)
      .query({ rootId: normalVolumeRoot.id })
      .set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].name).toBe('hello.txt');
  });

  it('refuses an administrator reading a stack root that names Sencho\'s data volume', async () => {
    stubOwnVolume();
    await stubVolumeRoot();
    const res = await request(app)
      .get(`/api/stacks/${STACK}/files`)
      .query({ rootId: volumeRoot.id })
      .set('Cookie', adminCookie);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('sencho_volume_protected');
  });

  it('refuses an administrator writing through a stack root that names Sencho\'s data volume', async () => {
    stubOwnVolume();
    await stubVolumeRoot();
    const res = await request(app)
      .put(`/api/stacks/${STACK}/files/content`)
      .query({ rootId: volumeRoot.id, path: 'config.txt' })
      .set('Cookie', adminCookie)
      .send({ content: 'x' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('sencho_volume_protected');
  });
});

describe('VolumeBrowserService refuses every entry point for Sencho\'s own volume', () => {
  const ops: Array<[string, (svc: import('../services/VolumeBrowserService').VolumeBrowserService, name: string) => Promise<unknown>]> = [
    ['listDir', (svc, name) => svc.listDir(name, '')],
    ['stat', (svc, name) => svc.stat(name, 'file.txt')],
    ['readFile', (svc, name) => svc.readFile(name, 'file.txt')],
    ['downloadFile', (svc, name) => svc.downloadFile(name, 'file.txt')],
    ['pathKind', (svc, name) => svc.pathKind(name, 'file.txt')],
    ['writeFile', (svc, name) => svc.writeFile(name, 'file.txt', Buffer.from('x'))],
    ['writeFileStream', (svc, name) => svc.writeFileStream(name, 'file.txt', Readable.from([Buffer.from('x')]), 1)],
    ['mkdir', (svc, name) => svc.mkdir(name, 'dir')],
    ['deletePath', (svc, name) => svc.deletePath(name, 'file.txt', false)],
    ['rename', (svc, name) => svc.rename(name, 'file.txt', 'other.txt')],
    ['copy', (svc, name) => svc.copy(name, 'file.txt', 'copy.txt')],
  ];

  it.each(ops)('%s refuses before Docker is asked', async (_op, run) => {
    stubOwnVolume();
    const docker = { getVolume: vi.fn(), getImage: vi.fn(), createContainer: vi.fn() };
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({
      getDocker: () => docker,
    } as unknown as ReturnType<typeof DockerController.getInstance>);

    await expect(run(VolumeBrowserService.getInstance(1), SENCHO_VOLUME)).rejects.toBeInstanceOf(SenchoVolumeProtectedError);
    expect(docker.getVolume).not.toHaveBeenCalled();
    expect(docker.createContainer).not.toHaveBeenCalled();
  });
});
