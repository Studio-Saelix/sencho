/**
 * A Compose run that can start containers is matched against every live data
 * restore by what its model mounts, by the same rule as a single container
 * start, whether or not the stack is one the restore recorded.
 *
 * Real: the stack files, the argv, the matching rule, the admission and the
 * drain. Stand-ins: `child_process.spawn` (a `config` answers the scripted
 * model, anything else is a Compose command that was started), the fence
 * store's list of what is held, the Docker client, Sencho's own mounts ("not in
 * a container"), and a minimal node registry and database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import path from 'path';
import os from 'os';
import { promises as fsPromises, writeFileSync } from 'fs';

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: (signal?: string) => boolean;
  args: readonly string[];
}

const state = {
  spawned: [] as FakeChild[],
  /** What `docker compose config` prints, or null for a render that fails. */
  model: { services: {} } as Record<string, unknown> | null,
  /** Runs while a render is in progress. */
  onRender: null as (() => void) | null,
  volumes: [] as Array<{ Name: string; Driver?: string; Options?: Record<string, string> | null }> | null,
  containers: [] as Array<{ Id: string; Labels: Record<string, string>; Mounts: Array<Record<string, unknown>> }>,
  inspect: {} as Record<string, Array<Record<string, unknown>>>,
  /** The paths each local image declares as a VOLUME. An image not here is not on the node. */
  images: {} as Record<string, string[]>,
};

const isRender = (args: readonly string[]): boolean => args.includes('config');

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawn: vi.fn((_command: string, args: readonly string[]) => {
      const child = new EventEmitter() as FakeChild;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => true;
      child.args = args;
      state.spawned.push(child);
      if (isRender(args)) {
        const model = state.model;
        setImmediate(() => {
          state.onRender?.();
          if (model !== null) child.stdout.emit('data', Buffer.from(JSON.stringify(model)));
          child.emit('close', model === null ? 1 : 0);
        });
      }
      return child;
    }),
  };
});

vi.mock('../services/NodeRegistry', () => ({
  NodeRegistry: {
    getInstance: () => ({
      // The default node can be a remote one; the daemon Compose talks to is
      // always this instance's own.
      getDefaultNodeId: () => 2,
      getLocalNodeId: () => 1,
      getComposeDir: () => path.join(root, 'compose'),
      getNode: (id: number) => ({ id, type: id === 1 ? 'local' : 'remote' }),
      getDocker: (id: number) => {
        if (id !== 1) throw new Error('a remote node has no Docker client');
        return {
          listContainers: async (options: { filters?: { label?: string[] } }) => {
            const wanted = options.filters?.label?.[0]?.split('=')[1];
            return state.containers.filter((c) => c.Labels['com.docker.compose.project'] === wanted);
          },
          listVolumes: async () => {
            if (state.volumes === null) throw new Error('volumes API refused');
            return { Volumes: state.volumes };
          },
          getContainer: (name: string) => ({
            inspect: async () => {
              if (!state.inspect[name]) throw Object.assign(new Error('no such container'), { statusCode: 404 });
              return { Mounts: state.inspect[name] };
            },
          }),
          getImage: (name: string) => ({
            inspect: async () => {
              if (!state.images[name]) throw Object.assign(new Error('no such image'), { statusCode: 404 });
              return { Config: { Volumes: Object.fromEntries(state.images[name].map((target) => [target, {}])) } };
            },
          }),
        };
      },
    }),
  },
}));

vi.mock('../services/DatabaseService', () => ({
  DatabaseService: {
    getInstance: () => ({
      getGlobalSettings: () => ({}),
    }),
  },
}));

import { RestoreFenceStore, setStartDrainTimeoutForTests, waitForWorkBeforeFence } from '../services/recovery/restoreFence';
import SelfIdentityService from '../services/SelfIdentityService';
import { prepareComposeAdmission } from '../helpers/composeArgvFence';
import { isDataRestoreFenceError } from '../helpers/dataRestoreFenceError';

const UP = ['compose', 'up', '-d', '--remove-orphans'];

let root: string;
let stackDir: string;
/** The directory a restore holds, outside every stack directory. */
let held: string;
let directories: Array<{ senchoPath: string; hostPath: string; aliases: string[] }>;
let volumes: string[];

const holdDirectory = (dir = held, aliases: string[] = []): void => {
  directories = [{ senchoPath: dir, hostPath: dir, aliases }];
};

/** One service `web` with these mounts, and the top-level volumes given. */
function modelWith(mounts: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: 'fresh', services: { web: { image: 'nginx', volumes: mounts } }, ...extra };
}

const bind = (source: string, readOnly = false): Record<string, unknown> => ({
  type: 'bind', source, target: '/data', ...(readOnly ? { read_only: true } : {}),
});

const named = (source: string): Record<string, unknown> => ({ type: 'volume', source, target: '/data' });

async function refusalOf(args: readonly string[] = UP): Promise<string | null> {
  try {
    (await prepareComposeAdmission({ cwd: stackDir, args })).admit().release();
    return null;
  } catch (err) {
    if (!isDataRestoreFenceError(err)) throw err;
    return err.message;
  }
}

const settled = async (promise: Promise<unknown>): Promise<boolean> => Promise.race([
  promise.then(() => true, () => true),
  new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 100); }),
]);

beforeEach(async () => {
  root = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sencho-start-fence-')));
  stackDir = path.join(root, 'compose', 'fresh');
  held = path.join(root, 'srv', 'library');
  await fsPromises.mkdir(stackDir, { recursive: true });
  await fsPromises.mkdir(path.join(held, 'inside'), { recursive: true });
  await fsPromises.mkdir(path.join(root, 'elsewhere'), { recursive: true });
  await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
  state.spawned.length = 0;
  state.model = { services: {} };
  state.onRender = null;
  state.volumes = [];
  state.containers = [];
  state.inspect = {};
  state.images = { nginx: [] };
  directories = [];
  volumes = [];
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(SelfIdentityService.getInstance(), 'getBindMounts').mockResolvedValue(null);
  const store = RestoreFenceStore.getInstance();
  vi.spyOn(store, 'liveFencedFsTargets').mockImplementation(() => directories);
  vi.spyOn(store, 'liveFencedVolumeNames').mockImplementation(() => [...volumes, ...directories.map((_, i) => `fs:key-${i}`)]);
});

afterEach(async () => {
  for (const child of state.spawned) child.emit('close', 0);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setStartDrainTimeoutForTests(120_000);
  await fsPromises.rm(root, { recursive: true, force: true });
});

describe('a deploy is matched by what its model mounts', () => {
  it.each([
    ['the directory', () => bind(held)],
    ['a path inside the directory', () => bind(path.join(held, 'inside'), true)],
    ['an ancestor it can write', () => bind(root)],
    ['the directory read-only', () => bind(held, true)],
  ])('refuses %s', async (_name, mount) => {
    holdDirectory();
    state.model = modelWith([mount()]);
    expect(await refusalOf()).toContain(`uses the directory "${held}"`);
  });

  it('refuses a link to the directory', async () => {
    holdDirectory();
    const link = path.join(root, 'link');
    await fsPromises.symlink(held, link);
    state.model = modelWith([bind(link)]);
    expect(await refusalOf()).toContain(held);
  });

  it('refuses a link into the directory while the restore has moved its target aside', async () => {
    holdDirectory();
    const link = path.join(root, 'link');
    await fsPromises.symlink(path.join(held, 'inside'), link);
    await fsPromises.mkdir(path.join(held, '.sencho-restore-work'));
    await fsPromises.rename(path.join(held, 'inside'), path.join(held, '.sencho-restore-work', 'inside'));
    state.model = modelWith([bind(link)]);
    expect(await refusalOf()).toContain(`uses the directory "${held}"`);
  });

  it('refuses a chain of links that grows too long to compare', async () => {
    holdDirectory();
    const link = path.join(root, 'grows');
    await fsPromises.symlink(path.join('grows', 'x'.repeat(200)), link);
    state.model = modelWith([bind(link)]);
    expect(await refusalOf()).toContain('cannot prove');
  });

  it('refuses a named volume that mounts the directory, by its declaration before it exists', async () => {
    holdDirectory();
    state.model = modelWith([named('media')], {
      volumes: { media: { name: 'fresh_media', driver: 'local', driver_opts: { type: 'none', o: 'bind', device: held } } },
    });
    expect(await refusalOf()).toContain(held);
  });

  it('refuses an external volume by the options of the volume that exists', async () => {
    holdDirectory();
    state.volumes = [{ Name: 'shared', Driver: 'local', Options: { type: 'none', o: 'bind', device: held } }];
    state.model = modelWith([named('media')], { volumes: { media: { name: 'shared', external: true } } });
    expect(await refusalOf()).toContain(held);
  });

  it('refuses a secret or a config whose file is in the directory', async () => {
    holdDirectory();
    for (const kind of ['secrets', 'configs']) {
      state.model = {
        name: 'fresh',
        services: { web: { image: 'nginx', [kind]: [{ source: 'token', target: '/run/token' }] } },
        [kind]: { token: { name: 'fresh_token', file: path.join(held, 'token.txt') } },
      };
      expect(await refusalOf(), kind).toContain(held);
    }
  });

  it('refuses a service that takes its volumes from a container on the directory', async () => {
    holdDirectory();
    state.model = { name: 'fresh', services: { web: { image: 'nginx', volumes_from: ['container:library:ro'] } } };
    state.inspect = { library: [{ Type: 'bind', Source: held, RW: true }] };
    expect(await refusalOf()).toContain(held);
  });

  it('refuses a stack that mounts a held volume', async () => {
    volumes = ['app_data'];
    state.model = modelWith([named('data')], { volumes: { data: { name: 'app_data', external: true } } });
    expect(await refusalOf()).toContain('uses the volume "app_data"');
  });

  it('admits a stack that reaches nothing held, a read-only ancestor included', async () => {
    holdDirectory();
    volumes = ['app_data'];
    state.volumes = [{ Name: 'fresh_media', Driver: 'local', Options: { type: 'none', o: 'bind', device: path.join(root, 'elsewhere') } }];
    state.model = modelWith([bind(root, true), bind(path.join(root, 'elsewhere')), named('media'), named('plain')], {
      volumes: { media: { name: 'fresh_media' }, plain: { name: 'fresh_plain' } },
    });
    expect(await refusalOf()).toBeNull();
  });
});

describe('a mount Compose carries from the container it replaces', () => {
  const elsewhere = () => path.join(root, 'elsewhere');

  /** The project's container of `service`, with the held directory at `/data`. */
  const existing = (service = 'web', mount: Record<string, unknown> = { Type: 'bind', Source: held }) => {
    state.containers = [{
      Id: 'c1',
      Labels: { 'com.docker.compose.project': 'fresh', 'com.docker.compose.service': service },
      Mounts: [{ Destination: '/data', RW: true, ...mount }],
    }];
  };

  beforeEach(() => {
    holdDirectory();
    existing();
  });

  it('refuses an up and a create when the image declares a volume at its path', async () => {
    state.images = { nginx: ['/data'] };
    state.model = modelWith([]);
    for (const args of [UP, ['compose', 'create']]) expect(await refusalOf(args), args[1]).toContain(`uses the directory "${held}"`);
  });

  it('refuses when the service declares an unnamed volume at its path', async () => {
    state.model = modelWith([{ type: 'volume', target: '/data' }]);
    expect(await refusalOf()).toContain(`uses the directory "${held}"`);
  });

  it('refuses a held volume the same way', async () => {
    directories = [];
    volumes = ['0a1b'];
    existing('web', { Type: 'volume', Name: '0a1b' });
    state.model = modelWith([{ type: 'volume', target: '/data' }]);
    expect(await refusalOf()).toContain('uses the volume "0a1b"');
  });

  it('refuses when the image cannot be read, or the command may fetch another one', async () => {
    state.images = {};
    state.model = modelWith([]);
    expect(await refusalOf()).toContain(held);
    state.images = { nginx: [] };
    state.model = { name: 'fresh', services: { web: { image: 'nginx', pull_policy: 'always' } } };
    expect(await refusalOf()).toContain(held);
    expect(await refusalOf([...UP, '--pull', 'never'])).toBeNull();
  });

  it('admits a stack whose new containers do not take the mount over', async () => {
    // Nothing is declared at the path any more.
    state.model = modelWith([]);
    expect(await refusalOf()).toBeNull();
    // The model mounts something else there, which replaces it.
    state.images = { nginx: ['/data'] };
    state.model = modelWith([bind(elsewhere())]);
    expect(await refusalOf()).toBeNull();
    // The container is of a service the model no longer has.
    existing('removed');
    state.model = modelWith([]);
    expect(await refusalOf()).toBeNull();
  });
});

describe('what cannot be read or compared', () => {
  it('refuses a model that does not render', async () => {
    holdDirectory();
    state.model = null;
    expect(await refusalOf()).toContain('cannot tell what this stack mounts');
  });

  it('compares a deploy and a restored version that run in a decrypt overlay', async () => {
    vi.stubEnv('DATA_DIR', path.join(root, 'data'));
    stackDir = path.join(root, 'data', 'git-secrets', '1', 'fresh', 'operation');
    await fsPromises.mkdir(stackDir, { recursive: true });
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n');
    holdDirectory();
    const recovery = ['compose', '-p', 'fresh', '-f', 'compose.yaml', 'up', '-d', '--remove-orphans', '--pull', 'never', '--no-build'];
    for (const args of [UP, recovery]) {
      state.model = modelWith([bind(held)]);
      expect(await refusalOf(args)).toContain(`uses the directory "${held}"`);
      state.model = modelWith([bind(path.join(root, 'elsewhere'))]);
      expect(await refusalOf(args)).toBeNull();
    }
  });

  it('refuses a command that runs outside the directories a stack runs in', async () => {
    holdDirectory();
    stackDir = path.join(root, 'elsewhere');
    expect(await refusalOf()).toMatch(/cannot tell what this stack mounts/);
    expect(state.spawned).toHaveLength(0);
  });

  it('refuses a named volume when Docker does not list the volumes', async () => {
    holdDirectory();
    state.volumes = null;
    state.model = modelWith([named('data')], { volumes: { data: { name: 'fresh_data' } } });
    expect(await refusalOf()).toContain('cannot prove');
  });

  it('refuses a volume whose device cannot be placed', async () => {
    holdDirectory();
    state.model = modelWith([named('data')], {
      volumes: { data: { name: 'fresh_data', driver_opts: { o: 'bind', device: '/srv/../library' } } },
    });
    expect(await refusalOf()).toContain('cannot prove');
  });

  it('refuses a host path when Sencho cannot read its own mounts', async () => {
    holdDirectory();
    vi.spyOn(SelfIdentityService.getInstance(), 'getBindMounts').mockRejectedValue(new Error('inspect refused'));
    state.model = modelWith([bind(path.join(root, 'elsewhere'))]);
    expect(await refusalOf()).toContain('cannot prove');
  });
});

describe('while nothing is held', () => {
  it('neither renders nor asks Docker, and admits a deploy whose model could not be read', async () => {
    state.model = null;
    state.volumes = null;
    expect(await refusalOf()).toBeNull();
    expect(state.spawned).toHaveLength(0);
  });

  it('does not ask for a command that starts no container', async () => {
    holdDirectory();
    state.model = modelWith([bind(held)]);
    for (const action of [['config', '--format', 'json'], ['pull'], ['stop'], ['down'], ['ps', '-a']]) {
      expect(await refusalOf(['compose', ...action]), action[0]).toBeNull();
    }
    expect(state.spawned).toHaveLength(0);
  });
});

describe('the invocation that is read', () => {
  it('is the one Compose is given, with every global flag, and all profiles for a named service', async () => {
    holdDirectory();
    await refusalOf(['compose', '-f', 'compose.yaml', '--env-file', '.env', '-p', 'fresh', ...UP.slice(1)]);
    expect(state.spawned[0].args).toEqual(['compose', '-f', 'compose.yaml', '--env-file', '.env', '-p', 'fresh', 'config', '--format', 'json']);
    await refusalOf(['compose', 'up', '-d', '--no-deps', '--force-recreate', '--pull', 'never', 'web']);
    expect(state.spawned[1].args).toEqual(['compose', '--profile', '*', 'config', '--format', 'json']);
  });

  it('compares a start or a restart by the containers of the project, not by the model', async () => {
    holdDirectory();
    state.model = modelWith([bind(held)]);
    const mounts = [{ Type: 'bind', Source: path.join(root, 'elsewhere'), RW: true }];
    state.containers = [{ Id: 'c1', Labels: { 'com.docker.compose.project': 'fresh' }, Mounts: mounts }];
    expect(await refusalOf(['compose', 'restart'])).toBeNull();
    mounts[0].Source = held;
    for (const action of ['start', 'restart']) expect(await refusalOf(['compose', action]), action).toContain(held);
  });
});

describe('a deploy and a restore that begin together', () => {
  const target = (): Parameters<typeof waitForWorkBeforeFence>[0] => ({ targetVolume: 'fs:key-0', targetPaths: directories[0] });
  const admitUp = async () => (await prepareComposeAdmission({ cwd: stackDir, args: UP })).admit();

  it('refuses a deploy when a restore takes the directory between its check and its start', async () => {
    state.model = modelWith([bind(held)]);
    const admission = await prepareComposeAdmission({ cwd: stackDir, args: UP });
    holdDirectory();
    expect(() => admission.admit()).toThrow(/Try again/);
  });

  it('refuses a deploy when a restore takes a volume between its check and its start', async () => {
    state.model = modelWith([named('data')], { volumes: { data: { name: 'app_data' } } });
    const unread = await prepareComposeAdmission({ cwd: stackDir, args: UP });
    volumes = ['app_data'];
    expect(() => unread.admit()).toThrow(/Try again/);
    // The same when another restore already had the stack compared.
    volumes = ['other_data'];
    const compared = await prepareComposeAdmission({ cwd: stackDir, args: UP });
    volumes = ['other_data', 'app_data'];
    expect(() => compared.admit()).toThrow(/Try again/);
  });

  it('refuses a deploy whose files change while they are compared', async () => {
    holdDirectory();
    state.model = modelWith([]);
    state.onRender = () => writeFileSync(path.join(stackDir, 'compose.yaml'), 'services: {}\n# edited\n');
    expect(await refusalOf()).toMatch(/Try again/);
    state.onRender = null;
    expect(await refusalOf()).toBeNull();
  });

  it('makes the restore wait for a deploy that was already running on the directory', async () => {
    state.model = modelWith([bind(held)]);
    const lease = await admitUp();
    holdDirectory();
    const waiting = waitForWorkBeforeFence(target());
    expect(await settled(waiting)).toBe(false);
    lease.release();
    expect(await waiting).toBeNull();
  });

  it('makes a volume restore wait the same way', async () => {
    state.model = modelWith([named('data')], { volumes: { data: { name: 'app_data' } } });
    const lease = await admitUp();
    volumes = ['app_data'];
    const waiting = waitForWorkBeforeFence({ targetVolume: 'app_data', targetPaths: null });
    expect(await settled(waiting)).toBe(false);
    lease.release();
    expect(await waiting).toBeNull();
  });

  it('refuses the restore when that deploy does not finish in time', async () => {
    setStartDrainTimeoutForTests(50);
    state.model = modelWith([bind(held)]);
    const lease = await admitUp();
    holdDirectory();
    expect(await waitForWorkBeforeFence(target())).toBe('deploy');
    lease.release();
  });

  it('does not wait for a running deploy that reaches something else', async () => {
    state.model = modelWith([bind(path.join(root, 'elsewhere'))]);
    const lease = await admitUp();
    holdDirectory();
    expect(await waitForWorkBeforeFence(target())).toBeNull();
    lease.release();
  });

  it('waits for a running deploy whose model cannot be read, or whose files changed since it started', async () => {
    setStartDrainTimeoutForTests(50);
    const lease = await admitUp();
    holdDirectory();
    state.model = null;
    expect(await waitForWorkBeforeFence(target())).toBe('deploy');
    state.model = modelWith([]);
    expect(await waitForWorkBeforeFence(target())).toBeNull();
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services: {}\n');
    expect(await waitForWorkBeforeFence(target())).toBe('deploy');
    lease.release();
  });

  it.each(['include:\n  - other.yaml\n', 'services:\n  web:\n    extends:\n      file: other.yaml\n      service: web\n', '"\\x69nclude":\n  - other.yaml\n'])(
    'waits for a running deploy that reads files its own Compose file names: %j',
    async (content) => {
      setStartDrainTimeoutForTests(50);
      await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), content);
      state.model = modelWith([]);
      const lease = await admitUp();
      holdDirectory();
      expect(await waitForWorkBeforeFence(target())).toBe('deploy');
      lease.release();
    },
  );
});
