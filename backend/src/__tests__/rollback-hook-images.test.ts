/**
 * The images the `pre_start` hooks of a recovery up start.
 *
 * Real: ComposeService, the database and the stack files. Docker is faked at the
 * process boundary: a `config` render answers with the project the test chose,
 * and the `up` records its arguments and the layer it was given.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import WebSocket from 'ws';
import { keptFilesNote } from '../helpers/keptFilesNote';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { makeRenderProc } from './helpers/mockComposeRender';

const fake = vi.hoisted(() => ({ docker: null as null | ((args: string[]) => unknown) }));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const spawn = (command: string, args: readonly string[] = [], options: import('child_process').SpawnOptions = {}) =>
    (command === 'docker' && fake.docker ? fake.docker([...args]) : actual.spawn(command, [...args], options));
  return { ...actual, default: { ...actual, spawn }, spawn };
});

const STACK = 'hooked';
const HELD = (service: string) => `sencho-rb/aaaaaaaaaaaa/${service}:hold`;
type Hook = Record<string, unknown>;
type Services = Record<string, { image?: string; build?: unknown; pre_start?: Hook[] }>;

let tmpDir: string;
let nodeId: number;
let override: string;
let compose: import('../services/ComposeService').ComposeService;
let docker: typeof import('../services/DockerController').default;
/** The project as its files say. The recovery override puts the services in `held` on their held image. */
let services: Services;
let held: string[];
let failRender: (args: string[]) => boolean;
let ups: Array<{ args: string[]; hooks: Record<string, Hook[]> | null }>;
/** The containers on the node, and what the rollback did in order. */
let containers: Array<{ Id: string; State: string; Labels: Record<string, string> }>;
let steps: string[];

/** The hook lists in the layer of an up, by service. */
function layerOf(args: string[]): Record<string, Hook[]> | null {
  const file = args.find((arg) => arg.endsWith('hook-images.yml'));
  if (!file) return null;
  expect(args.indexOf(file)).toBeGreaterThan(args.indexOf(override));
  const fd = fs.openSync(file, 'r');
  let text: string;
  try {
    expect(fs.fstatSync(fd).mode & 0o077).toBe(0);
    text = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  return Object.fromEntries([...text.matchAll(/^ {2}(".*"):\n {4}pre_start: !override (.*)$/gm)]
    .map(([, name, hooks]) => [JSON.parse(name), JSON.parse(hooks)]));
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const { ComposeService } = await import('../services/ComposeService');
  const { NodeRegistry } = await import('../services/NodeRegistry');
  docker = (await import('../services/DockerController')).default;
  nodeId = NodeRegistry.getInstance().getDefaultNodeId();
  compose = ComposeService.getInstance(nodeId);
  const dir = path.join(NodeRegistry.getInstance().getComposeDir(nodeId), STACK);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services: {}\n');
  override = path.join(dir, '.sencho-recovery-aaaaaaaaaaaa.yml');
  fs.writeFileSync(override, 'services: {}\n');
});
afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  ups = [];
  steps = [];
  containers = [];
  held = ['web'];
  const client = docker.getInstance(nodeId).getDocker();
  vi.spyOn(client, 'listContainers').mockImplementation((async () => containers) as never);
  vi.spyOn(client, 'getContainer').mockImplementation(((id: string) => ({
    inspect: async () => ({ HostConfig: { VolumesFrom: [`made-for-${id}`] } }),
    remove: async () => { steps.push(`remove ${id}`); },
  })) as never);
  failRender = () => false;
  for (const guard of ['evaluateDockerEndpoint', 'evaluateSecretVolumeUse', 'evaluateHookVolumeCleanup'] as const) {
    vi.spyOn(compose, guard).mockResolvedValue(null);
  }
  const inner = compose as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  vi.spyOn(inner, 'assertSafePilotBindMapping').mockResolvedValue(undefined);
  vi.spyOn(inner, 'assertRenderedUpProjectClaimSafe').mockResolvedValue(STACK);
  fake.docker = (args) => {
    if (args.includes('up')) {
      steps.push('up');
      ups.push({ args, hooks: layerOf(args) });
      return makeRenderProc('', 0);
    }
    if (failRender(args)) return makeRenderProc('', 1);
    const restored = args.includes(override);
    return makeRenderProc(JSON.stringify({
      name: STACK,
      services: Object.fromEntries(Object.entries(services).map(([name, service]) => {
        const image = restored && held.includes(name) ? HELD(name) : service.image;
        // As Compose renders it: a hook that names no image has the one of its service.
        return [name, { ...service, image, ...(service.pre_start ? { pre_start: service.pre_start.map((hook) => ({ image, ...hook })) } : {}) }];
      })),
    }), 0);
  };
});
afterEach(() => {
  fake.docker = null;
  vi.restoreAllMocks();
});

const rollBack = () => compose.composeUpWithRecoveryOverride(STACK, override);

describe('a pre_start hook of a recovery up', () => {
  it.each([
    ['as its service does', 'repo:v', 'repo:v'],
    ['without the default tag', 'repo:latest', 'repo'],
    ['with the default registry', 'repo:v', 'docker.io/library/repo:v'],
    ['by a digest, with another tag', `repo:v@sha256:${'a'.repeat(64)}`, `repo@sha256:${'a'.repeat(64)}`],
  ])('runs the held image when it names the image of its service %s', async (_how, image, named) => {
    const hook = { image: named, command: ['sh', '-c', 'echo $$HOME'], environment: { A: 'x$$y', B: null }, user: '0' };
    services = { web: { image, pre_start: [hook] } };
    await rollBack();
    expect(ups).toHaveLength(1);
    expect(ups[0].hooks).toEqual({ web: [{ ...hook, image: HELD('web') }] });
    const layer = ups[0].args.find((arg) => arg.endsWith('hook-images.yml'))!;
    expect(fs.existsSync(path.dirname(layer))).toBe(false);
  });

  it('runs the held image in an up that makes every container again because a file was kept', async () => {
    services = { web: { image: 'repo:v', pre_start: [{ image: 'repo:v', command: ['true'] }] } };
    const sent: string[] = [];
    const ws = { readyState: WebSocket.OPEN, send: (data: string) => { sent.push(data); } } as unknown as WebSocket;
    const FILE = 'rollback-kept/20260114T093012Z/data/app.db';
    const keptFiles = [{ place: `${STACK}/${FILE}`, inStack: FILE }];
    const { FileSystemService } = await import('../services/FileSystemService');
    vi.spyOn(FileSystemService.prototype, 'keptFilesNow').mockResolvedValueOnce([{ entry: keptFiles[0], path: FILE }]);
    await compose.composeUpWithRecoveryOverride(STACK, override, ws, undefined, undefined, async () => ({ keptFiles }));
    expect(ups).toHaveLength(1);
    expect(ups[0].hooks).toEqual({ web: [{ image: HELD('web'), command: ['true'] }] });
    expect(ups[0].args.slice(ups[0].args.indexOf('up'))).toEqual([
      'up', '-d', '--remove-orphans', '--pull', 'never', '--no-build', '--force-recreate',
    ]);
    expect(sent.join('')).toContain(`=== ${keptFilesNote([FILE])} ===`);
  });

  /** A hook that failed before, and its service container, which an earlier rollback with a layer started. */
  const leftover = (id: string, folder: string) => {
    const labels = { 'com.docker.compose.project': STACK, 'com.docker.compose.service': 'web' };
    return [
      { Id: id, State: 'exited', Labels: { ...labels, 'com.docker.compose.hook': 'pre_start' } },
      {
        Id: `made-for-${id}`,
        State: 'created',
        Labels: {
          ...labels,
          'com.docker.compose.version': '5.8.1',
          'com.docker.compose.project.working_dir': folder,
          'com.docker.compose.project.config_files': `${path.join(folder, 'compose.yaml')},/tmp/sencho-digest-pins-a/hook-images.yml`,
        },
      },
    ];
  };

  it('runs the held image after the one that failed before is removed', async () => {
    services = { web: { image: 'repo:v', pre_start: [{ image: 'repo:v', command: ['true'] }] } };
    containers = [...leftover('failed', path.dirname(override)), ...leftover('foreign', '/srv/other')];
    await compose.composeUpWithRecoveryOverride(STACK, override, undefined, undefined, undefined, async () => { steps.push('beforeUp'); });
    expect(steps).toEqual(['beforeUp', 'remove failed', 'up']);
    expect(ups[0].hooks).toEqual({ web: [{ image: HELD('web'), command: ['true'] }] });
  });

  it('leaves the one that failed before when the last check refuses the rollback', async () => {
    services = { web: { image: 'repo:v', pre_start: [{ image: 'repo:v' }] } };
    containers = leftover('failed', path.dirname(override));
    await expect(compose.composeUpWithRecoveryOverride(STACK, override, undefined, undefined, undefined, async () => { throw new Error('refused'); }))
      .rejects.toThrow('refused');
    expect(steps).toEqual([]);
  });

  it('runs the held image when it names the one Compose builds for its service', async () => {
    services = { web: { build: { context: '.' }, pre_start: [{ image: `${STACK}-web`, command: ['true'] }] } };
    await rollBack();
    expect(ups[0].hooks).toEqual({ web: [{ image: HELD('web'), command: ['true'] }] });
  });

  it('runs the held image of its own service before that of another one with the same image', async () => {
    held = ['api', 'web', 'side'];
    services = {
      api: { image: 'repo:v' },
      web: { image: 'repo:v', pre_start: [{ image: 'repo:v' }] },
      side: { image: 'other:1', pre_start: [{ image: 'repo:v' }] },
    };
    await rollBack();
    expect(ups[0].hooks).toEqual({ web: [{ image: HELD('web') }], side: [{ image: HELD('api') }] });
  });

  it('keeps an image of its own, next to one that is held', async () => {
    services = { web: { image: 'repo:v', pre_start: [{ image: 'tool:1' }, { image: 'repo:v2' }, { command: ['true'] }, { image: 'repo:v' }] } };
    await rollBack();
    expect(ups[0].hooks!.web.map(({ image }) => image)).toEqual(['tool:1', 'repo:v2', HELD('web'), HELD('web')]);
  });

  it.each<[string, Services]>([
    ['no hook', { web: { image: 'repo:v' } }],
    ['a hook that names no image', { web: { image: 'repo:v', pre_start: [{ command: ['true'] }] } }],
    ['only a hook with an image of its own', { web: { image: 'repo:v', pre_start: [{ image: 'tool:1' }] } }],
  ])('leaves the up as it was for a project with %s', async (_what, project) => {
    services = project;
    await rollBack();
    expect(ups).toHaveLength(1);
    expect(ups[0].hooks).toBeNull();
  });

  it.each([
    ['with', (args: string[]) => args.includes(override)],
    ['without', (args: string[]) => !args.includes(override)],
  ])('refuses the rollback before anything starts when the project cannot be read %s the held images', async (_what, fails) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    services = { web: { image: 'repo:v', pre_start: [{ image: 'repo:v' }] } };
    failRender = fails;
    containers = leftover('failed', path.dirname(override));
    const beforeUp = vi.fn();
    await expect(compose.composeUpWithRecoveryOverride(STACK, override, undefined, undefined, undefined, beforeUp))
      .rejects.toMatchObject({ code: 'ROLLBACK_PROHIBITED', message: expect.stringContaining('pre_start hooks') });
    expect(beforeUp).not.toHaveBeenCalled();
    expect(steps).toEqual([]);
  });

  it('is judged as the variant Docker picks, however it spells the image of its service', async () => {
    fake.docker = () => makeRenderProc(JSON.stringify({
      'x-sencho-platform': '',
      services: {
        web: { image: 'repo', platform: 'linux/386', pre_start: [{ image: 'docker.io/library/repo:latest' }] },
        api: { image: 'repo:v2', platform: 'linux/386', pre_start: [{ image: 'repo:v3' }] },
      },
    }), 0);
    expect(Object.fromEntries(await compose.servicePlatforms(STACK))).toEqual({
      web: { platform: 'linux/386', hook: true }, api: { platform: 'linux/386', hook: false },
    });
  });
});
