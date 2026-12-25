/**
 * The fail-closed teardown roster on a real Compose root.
 *
 * Each case reproduces a data-loss shape: the stack being deleted is readable,
 * but another folder that claims the same Compose project is not in the catalog
 * the ordinary listing returns. Its unused volume must stay, and the delete must
 * name why. A run with every folder readable still removes the deleted stack's
 * own unused volume.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const { mockDocker, composeDirRef, removedRef } = vi.hoisted(() => ({
  mockDocker: {
    listVolumes: vi.fn(),
    listContainers: vi.fn().mockResolvedValue([]),
    getVolume: vi.fn(),
    getContainer: vi.fn(),
    modem: { dial: vi.fn() },
  },
  composeDirRef: { current: '' },
  removedRef: { current: [] as string[] },
}));

vi.mock('../services/NodeRegistry', () => ({
  NodeRegistry: {
    getInstance: () => ({
      getDocker: () => mockDocker,
      getDefaultNodeId: () => 1,
      getComposeDir: () => composeDirRef.current,
    }),
  },
}));

// The Compose files outside a stack folder's own level that earlier deploys recorded.
const recordedFilesRef = vi.hoisted(() => ({ current: [] as string[] }));

vi.mock('../services/DatabaseService', () => ({
  DatabaseService: {
    getInstance: () => ({
      getGitSource: () => undefined,
      getStackProjectEnvFiles: () => [],
      getRecoverySchemaOutcome: () => ({ kind: 'current' }),
      getStackComposeFiles: () => recordedFilesRef.current,
      recordStackComposeFile: (_node: number, _stack: string, file: string) => { recordedFilesRef.current.push(file); },
    }),
  },
}));

import DockerController from '../services/DockerController';
import { CacheService } from '../services/CacheService';

const COPY = 'name: shared\nservices:\n  web:\n    image: alpine\n';

let roots: string[] = [];

async function write(stack: string, file: string, body: string): Promise<void> {
  const target = path.join(composeDirRef.current, stack, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, body, 'utf8');
}

function volumeUsage(): void {
  mockDocker.modem.dial.mockImplementation(
    (_opts: unknown, callback: (err: Error | null, data?: unknown) => void) => {
      callback(null, { Volumes: [{ Name: 'shared_data', UsageData: { RefCount: 0, Size: 10 } }] });
    },
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-teardown-roster-'));
  roots.push(root);
  composeDirRef.current = root;
  removedRef.current = [];
  recordedFilesRef.current = [];
  mockDocker.listContainers.mockResolvedValue([]);
  mockDocker.listVolumes.mockResolvedValue({ Volumes: [
    { Name: 'shared_data', Labels: { 'com.docker.compose.project': 'shared' } },
  ] });
  volumeUsage();
  mockDocker.getVolume.mockImplementation((name: string) => ({
    remove: vi.fn().mockImplementation(async () => { removedRef.current.push(name); }),
  }));
});

async function makeWritable(dir: string): Promise<void> {
  await fs.chmod(dir, 0o700).catch(() => undefined);
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory()) await makeWritable(path.join(dir, entry.name));
  }
}

afterEach(async () => {
  await Promise.all(roots.map(async (root) => {
    // A fixture left unreadable must be traversable again before removal.
    await makeWritable(root);
    await fs.rm(root, { recursive: true, force: true });
  }));
  roots = [];
  vi.restoreAllMocks();
});

describe('DockerController - what a stack is deployed from', () => {
  const at = (...parts: string[]) => path.join(composeDirRef.current, 'copy', ...parts);
  const container = (workingDir: string, configFiles: string | null, over: Record<string, unknown> = {}) => ({
    Id: 'c1', State: 'running', Names: ['/shared-web-1'],
    Labels: {
      'com.docker.compose.project': 'shared',
      'com.docker.compose.project.working_dir': workingDir,
      ...(configFiles === null ? {} : { 'com.docker.compose.project.config_files': configFiles }),
    },
    ...over,
  });
  const answers = async () => {
    const controller = DockerController.getInstance(1);
    return {
      up: await controller.upProjectClaim('copy', 'shared'),
      down: await controller.teardownProjectClaim('copy', 'shared', { confirmed: new Set(['c1']) }),
      delete: await controller.teardownProjectClaim('copy', 'shared', { forDelete: true }),
      deleteWithVolumes: await controller.teardownProjectClaim('copy', 'shared', { forDelete: true, requireVolumeAttribution: true }),
    };
  };

  beforeEach(async () => {
    await write('copy', 'compose.yaml', COPY);
    await write('copy', 'nested/compose.yaml', COPY);
  });

  it.each([
    ['a folder inside the stack folder', () => container(at('nested'), at('nested', 'compose.yaml')), () => at('nested')],
    ['a folder inside it that records no Compose file', () => container(at('nested'), null), () => at('nested')],
    ['a Compose file elsewhere with the stack folder as project directory', () => container(at(), path.join(os.tmpdir(), 'compose.yaml')), () => os.tmpdir()],
    ['standard input with the stack folder as project directory', () => container(at(), '-'), () => at()],
  ])('refuses every action over a container started from %s, whatever its state', async (_label, make, folder) => {
    for (const State of ['running', 'exited']) {
      mockDocker.listContainers.mockResolvedValue([{ ...make(), State }]);
      const reason = `the Compose project has a ${State === 'exited' ? 'stopped' : 'running'} container (shared-web-1) from another folder (${await fs.realpath(folder())})`;
      for (const [action, answer] of Object.entries(await answers())) {
        expect(answer, action).toMatchObject({ safe: false, reason });
        expect(answer, action).not.toHaveProperty('confirm');
      }
    }
  });

  it.each([
    ['the stack folder', () => container(at(), at('compose.yaml'))],
    ['the stack folder without a recorded file', () => container(at(), null)],
    ['the project directory of a Git source', () => container(at('nested'), `${at('compose.yaml')},${at('nested', 'prod.yaml')}`)],
    ['the stack folder with an override Sencho keeps elsewhere', () => container(at(), `${at('compose.yaml')},/srv/data/override.yaml`)],
  ])('lets a stack act on its containers started from %s', async (_label, make) => {
    mockDocker.listContainers.mockResolvedValue([make()]);
    for (const [action, answer] of Object.entries(await answers())) expect(answer, action).toMatchObject({ safe: true });
  });

  it('counts the file COMPOSE_FILE selects, and an earlier one a deploy recorded', async () => {
    await write('copy', '.env', 'COMPOSE_FILE=nested/compose.yaml\n');
    const nested = container(at('nested'), at('nested', 'compose.yaml'));
    mockDocker.listContainers.mockResolvedValue([nested]);
    const controller = DockerController.getInstance(1);
    expect(await controller.upProjectClaim('copy', 'shared')).toEqual({ safe: true });
    await controller.recordStackComposeFile('copy');

    await write('copy', '.env', 'COMPOSE_FILE=other/compose.yaml\n');
    await write('copy', 'other/compose.yaml', COPY);
    for (const [action, answer] of Object.entries(await answers())) expect(answer, action).toMatchObject({ safe: true });

    recordedFilesRef.current = [];
    expect(await controller.upProjectClaim('copy', 'shared')).toMatchObject({ safe: false });
  });

  it('counts a selected file by the path through a link in the stack folder, also after the setting changes', async () => {
    const shared = path.join(composeDirRef.current, 'shared-files');
    await fs.mkdir(shared);
    await fs.writeFile(path.join(shared, 'a.yaml'), COPY);
    await fs.symlink('../shared-files', at('linked'));
    const own = container(at('linked'), at('linked', 'a.yaml'));
    const outside = container(shared, path.join(shared, 'a.yaml'));
    const otherFile = container(at('linked'), at('linked', 'b.yaml'));
    const otherFolder = container(at('nested'), at('linked', 'a.yaml'));
    const expectAnswers = async () => {
      for (const [name, one, safe] of [['own', own, true], ['outside', outside, false], ['other file', otherFile, false], ['other folder', otherFolder, false]] as const) {
        mockDocker.listContainers.mockResolvedValue([one]);
        for (const [action, answer] of Object.entries(await answers())) expect(answer, `${name} ${action}`).toMatchObject({ safe });
      }
    };

    await write('copy', '.env', 'COMPOSE_FILE=linked/a.yaml\n');
    await expectAnswers();
    await DockerController.getInstance(1).recordStackComposeFile('copy');
    await write('copy', '.env', 'COMPOSE_FILE=compose.yaml\n');
    await expectAnswers();

    recordedFilesRef.current = [];
    mockDocker.listContainers.mockResolvedValue([own]);
    expect(await DockerController.getInstance(1).upProjectClaim('copy', 'shared')).toMatchObject({ safe: false });
  });

  it('does not count another file in the folder of the selected one', async () => {
    await write('copy', '.env', 'COMPOSE_FILE=nested/compose.yaml\n');
    mockDocker.listContainers.mockResolvedValue([container(at('nested'), at('nested', 'other.yaml'))]);
    for (const [action, answer] of Object.entries(await answers())) expect(answer, action).toMatchObject({ safe: false });
  });

  it('does not count a project that runs from outside the stack folder, whether its file is selected directly or through a link', async () => {
    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'selected-outside-')));
    try {
      await fs.writeFile(path.join(outside, 'compose.yaml'), COPY);
      await fs.symlink(outside, at('linked'));
      await fs.mkdir(at('filelink'));
      await fs.symlink(path.join(outside, 'compose.yaml'), at('filelink', 'compose.yaml'));
      mockDocker.listContainers.mockResolvedValue([container(outside, path.join(outside, 'compose.yaml'))]);
      for (const selected of [path.join(outside, 'compose.yaml'), 'linked/compose.yaml', 'filelink/compose.yaml']) {
        await write('copy', '.env', `COMPOSE_FILE=${selected}\n`);
        await DockerController.getInstance(1).recordStackComposeFile('copy');
        expect(recordedFilesRef.current).toEqual(path.isAbsolute(selected) ? [] : [await fs.realpath(at()) + path.sep + selected]);
        recordedFilesRef.current.push(path.join(outside, 'compose.yaml'));
        for (const [action, answer] of Object.entries(await answers())) {
          expect(answer, `${selected} ${action}`).toMatchObject({ safe: false });
        }
        recordedFilesRef.current = [];
      }
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  describe('with a comma or a space in the paths Compose records', () => {
    const everyAction = async (one: ReturnType<typeof container>, safe: boolean, name: string) => {
      mockDocker.listContainers.mockResolvedValue([one]);
      for (const [action, answer] of Object.entries(await answers())) expect(answer, `${name} ${action}`).toMatchObject({ safe });
    };

    it.each(['a,b', 'a,', ',a', 'a, b '])('lets a stack act on its containers when a folder above it is named "%s"', async (above) => {
      composeDirRef.current = path.join(composeDirRef.current, above, 'compose');
      await write('copy', 'compose.yaml', COPY);
      await write('copy', 'nested/compose.yaml', COPY);
      const file = at('compose.yaml');
      await everyAction(container(at(), file), true, 'plain');
      await everyAction(container(at(), `${file},${at('override.yaml')}`), true, 'override');
      await everyAction(container(at(), `${file},/srv/data/override.yaml`), true, 'override elsewhere');
      await everyAction(container('/srv/project-dir', file), true, 'project directory elsewhere');
      await everyAction(container(at('nested'), at('nested', 'compose.yaml')), false, 'nested project');

      await write('copy', '.env', 'COMPOSE_FILE=nested/compose.yaml\n');
      await everyAction(container(at('nested'), at('nested', 'compose.yaml')), true, 'selected');

      mockDocker.listContainers.mockResolvedValue([container('/srv/project-dir', file)]);
      expect(await DockerController.getInstance(1).listContainersBoundToStackDir('copy')).toHaveLength(1);
    });

    it('counts a selected file with a comma in its name, and no other', async () => {
      await write('copy', '.env', 'COMPOSE_FILE=nested/a,b.yaml\n');
      await write('copy', 'nested/a,b.yaml', COPY);
      await everyAction(container(at('nested'), at('nested', 'a,b.yaml')), true, 'selected');
      await everyAction(container(at('nested'), `${at('nested', 'a,b.yaml')},${at('nested', 'c.yaml')}`), true, 'selected with another');
      for (const other of ['a', 'a,c.yaml', 'a,b.yaml ']) await everyAction(container(at('nested'), at('nested', other)), false, other);
    });

    it.each([
      ['ext,db', true], ['ext,db', false], ['ext,/db', true], ['ext,/db', false], ['ext,-', false],
    ])('refuses a project in the folder %s of the stack folder (on disk: %s)', async (folder, onDisk) => {
      if (onDisk) await write('copy', `${folder}/compose.yaml`, COPY);
      const file = `${at()}/${folder}/compose.yaml`;
      await everyAction(container(`${at()}/${folder}`, file), false, 'own project directory');
      await everyAction(container(`${at()}/${folder}`, `${file},${at()}/${folder}/more.yaml`), false, 'two files');
      if (!onDisk && folder === 'ext,/db') return;
      await everyAction(container(at(), file), false, 'the stack folder as project directory');
      await everyAction(container('/srv/project-dir', file), false, 'project directory elsewhere');
    });

    it('reads the relative names of Compose v1', async () => {
      for (const files of ['docker-compose.yml', 'docker-compose.yml,docker-compose.override.yml', 'docker-compose.yml,nested/more.yml', 'docker-compose.yml,/srv/data/more.yml']) {
        await everyAction(container(at(), files), true, files);
      }
      await write('copy', 'ext,db/docker-compose.yml', COPY);
      await everyAction(container(at(), 'ext,db/docker-compose.yml'), false, 'a project in a folder with a comma');
    });

    it('does not take a file for the selected one that differs by a space', async () => {
      await write('copy', '.env', 'COMPOSE_FILE=nested/compose.yaml\n');
      await everyAction(container(at('nested'), at('nested', 'compose.yaml ')), false, 'space at the end');
    });
  });

  it('records no file for a stack deployed from its own folder', async () => {
    await DockerController.getInstance(1).recordStackComposeFile('copy');
    await write('copy', '.env', 'COMPOSE_FILE=compose.yaml\n');
    await DockerController.getInstance(1).recordStackComposeFile('copy');
    expect(recordedFilesRef.current).toEqual([]);
  });

  it('gives a delete the volumes the stack declares or its containers mount, and keeps the others', async () => {
    const volume = (Name: string) => ({ Name, CreatedAt: new Date().toISOString(), Labels: { 'com.docker.compose.project': 'shared' } });
    const names = ['shared_data', 'shared_old', 'shared_extdb', 'shared_borrowed'];
    mockDocker.listVolumes.mockResolvedValue({ Volumes: names.map(volume) });
    mockDocker.modem.dial.mockImplementation((_opts: unknown, callback: (err: Error | null, data?: unknown) => void) =>
      callback(null, { Volumes: names.map((Name) => ({ Name, UsageData: { RefCount: 0, Size: 1 } })) }));
    mockDocker.listContainers.mockResolvedValue([
      container(at(), at('compose.yaml'), { Mounts: [{ Type: 'volume', Name: 'shared_old' }, { Type: 'volume', Name: 'shared_borrowed' }] }),
      container('/srv/elsewhere', '/srv/elsewhere/compose.yaml', { Mounts: [{ Type: 'volume', Name: 'shared_extdb' }] }),
    ]);
    const controller = DockerController.getInstance(1);

    const own = await controller.stackVolumeNames('copy', [
      { name: 'shared_data', external: false },
      { name: 'shared_borrowed', external: true },
    ]);
    expect([...own].sort()).toEqual(['shared_data', 'shared_old']);

    mockDocker.listContainers.mockResolvedValue([]);
    expect(await controller.pruneVolumesForDeletedStack('copy', own))
      .toEqual({ removed: 2, remaining: [], kept: ['shared_extdb', 'shared_borrowed'] });
    expect(removedRef.current.sort()).toEqual(['shared_data', 'shared_old']);
  });
});

describe('DockerController - fail-closed teardown roster', () => {
  it('keeps a volume when a folder outside the readable roster cannot be read', async () => {
    await write('copy', 'compose.yaml', COPY);
    await write('original', 'compose.yaml', COPY);
    await fs.chmod(path.join(composeDirRef.current, 'original'), 0o000);

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('copy', new Set(['shared_data']));

    expect(result).toEqual({
      removed: 0,
      remaining: ['shared_data'], kept: [],
      reason: 'unreadable-stack',
      unreadableStack: 'original',
    });
    expect(removedRef.current).toEqual([]);
  });

  it('refuses a volume teardown before stopping when another folder cannot be read', async () => {
    await write('copy', 'compose.yaml', COPY);
    await write('original', 'compose.yaml', COPY);
    await fs.chmod(path.join(composeDirRef.current, 'original'), 0o000);

    const result = await DockerController.getInstance(1).teardownProjectClaim(
      'copy',
      'shared',
      { requireVolumeAttribution: true },
    );

    expect(result).toEqual({
      safe: false,
      reason: 'an unreadable stack (original) may claim the Compose project',
    });
  });

  it('keeps the unreadable original leftover volume when its copy is deleted with volumes', async () => {
    await write('original', 'compose.yaml', COPY);
    await write('copy', 'compose.yaml', COPY);
    // The original was taken down before its folder became unreadable, so it
    // has no container; only the leftover named volume ties it to the project.
    await fs.chmod(path.join(composeDirRef.current, 'original'), 0o000);

    const preflight = await DockerController.getInstance(1).teardownProjectClaim(
      'copy',
      'shared',
      { requireVolumeAttribution: true },
    );
    expect(preflight).toEqual({
      safe: false,
      reason: 'an unreadable stack (original) may claim the Compose project',
    });

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('copy', new Set(['shared_data']));

    expect(result).toEqual({
      removed: 0,
      remaining: ['shared_data'], kept: [],
      reason: 'unreadable-stack',
      unreadableStack: 'original',
    });
    expect(removedRef.current).toEqual([]);
  });

  it('keeps a leftover volume created before a never-deployed copy whose original folder is gone', async () => {
    await write('copy', 'compose.yaml', COPY);
    // The original was taken down and its folder removed, so no container and
    // no readable identity ties it to the project. Its volume predates the copy
    // folder, which has never been deployed.
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      {
        Name: 'shared_data',
        CreatedAt: '2020-01-01T00:00:00Z',
        Labels: { 'com.docker.compose.project': 'shared' },
      },
    ] });

    const preflight = await DockerController.getInstance(1).teardownProjectClaim(
      'copy',
      'shared',
      { requireVolumeAttribution: true },
    );
    expect(preflight).toEqual({
      safe: false,
      reason: 'a volume of the Compose project was created before this stack folder and may belong to another stack',
    });

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('copy', new Set(['shared_data']));

    expect(result).toEqual({
      removed: 0,
      remaining: ['shared_data'], kept: [],
      reason: 'volume-before-stack',
    });
    expect(removedRef.current).toEqual([]);
  });

  it('still removes a genuinely unused volume created after the stack folder', async () => {
    await write('copy', 'compose.yaml', COPY);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      {
        Name: 'shared_data',
        CreatedAt: new Date().toISOString(),
        Labels: { 'com.docker.compose.project': 'shared' },
      },
    ] });

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('copy', new Set(['shared_data']));

    expect(result).toEqual({ removed: 1, remaining: [], kept: [] });
    expect(removedRef.current).toEqual(['shared_data']);
  });

  it('still allows a plain teardown beside a folder it cannot read', async () => {
    await write('copy', 'compose.yaml', COPY);
    await write('original', 'compose.yaml', COPY);
    await fs.chmod(path.join(composeDirRef.current, 'original'), 0o000);

    const result = await DockerController.getInstance(1).teardownProjectClaim('copy', 'shared');

    expect(result).toEqual({ safe: true });
  });

  it('keeps a COMPOSE_FILE-only holder volume when a catalogued copy is deleted with volumes', async () => {
    await write('copy', 'compose.yaml', COPY);
    await write('holder', '.env', 'COMPOSE_FILE=prod.yml\n');
    await write('holder', 'prod.yml', 'name: shared\nservices: [\n');

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('copy', new Set(['shared_data']));

    expect(result).toEqual({
      removed: 0,
      remaining: ['shared_data'], kept: [],
      reason: 'unreadable-stack',
      unreadableStack: 'holder',
    });
    expect(removedRef.current).toEqual([]);
  });

  it('treats a readable COMPOSE_FILE-only holder as a claim on the project', async () => {
    await write('copy', 'compose.yaml', COPY);
    await write('holder', '.env', 'COMPOSE_FILE=prod.yml\n');
    await write('holder', 'prod.yml', COPY);

    const result = await DockerController.getInstance(1).teardownProjectClaim('copy', 'shared');

    expect(result).toEqual({
      safe: false,
      reason: 'the Compose project is claimed by more than one stack',
      remedy: expect.stringContaining('rename the Compose project "shared"'),
    });
  });

  it('still removes a genuinely unused volume when every folder is readable', async () => {
    await write('copy', 'compose.yaml', COPY);
    await write('other', 'compose.yaml', 'name: other\nservices:\n  web:\n    image: alpine\n');
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'shared_data', Labels: { 'com.docker.compose.project': 'shared' } },
      { Name: 'other_data', Labels: { 'com.docker.compose.project': 'other' } },
    ] });

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('copy', new Set(['shared_data']));

    expect(result).toEqual({ removed: 1, remaining: [], kept: [] });
    expect(removedRef.current).toEqual(['shared_data']);
  });

  it('identifies stacks through a symlinked compose root in the sidebar statuses', async () => {
    const root = composeDirRef.current;
    const realRoot = path.join(root, 'real');
    const linkRoot = path.join(root, 'link');
    const put = async (stack: string, file: string, body: string) => {
      await fs.mkdir(path.join(realRoot, stack), { recursive: true });
      await fs.writeFile(path.join(realRoot, stack, file), body, 'utf8');
    };
    await put('empty-stack', 'compose.yaml', 'services:\n  web:\n    image: alpine\n');
    await put('empty-stack', '.env', 'COMPOSE_PROJECT_NAME=\n');
    await put('shop-a', 'compose.yaml', 'name: shop\nservices:\n  web:\n    image: alpine\n');
    await put('shop-b', 'compose.yaml', 'name: shop\nservices:\n  web:\n    image: alpine\n');
    await put('broken-stack', 'compose.yaml', 'services: [\n');
    await fs.symlink(realRoot, linkRoot);
    composeDirRef.current = linkRoot;
    CacheService.getInstance().flush();

    const running = (id: string, project: string, dir: string) => ({
      Id: id,
      Names: [`/${id}`],
      State: 'running',
      Status: 'Up',
      Created: 1000,
      Labels: {
        'com.docker.compose.project': project,
        'com.docker.compose.project.working_dir': dir,
        'com.docker.compose.project.config_files': `${dir}/compose.yaml`,
      },
    });
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ State: { StartedAt: '2026-06-09T12:00:00.000Z' } }),
    });
    mockDocker.listContainers.mockResolvedValue([
      running('empty-c1', 'empty-stack', path.join(realRoot, 'empty-stack')),
      running('shop-a-c1', 'shop', path.join(realRoot, 'shop-a')),
      running('broken-c1', 'broken-stack', path.join(realRoot, 'broken-stack')),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses([
      'empty-stack', 'shop-a', 'shop-b', 'broken-stack',
    ]);

    // Compose records the resolved folder in its labels while the node stores a
    // symlinked compose_dir. The sidebar must still find each running stack.
    expect(result['empty-stack'].status).toBe('running');
    expect(result['shop-a'].status).toBe('running');
    expect(result['shop-b'].status).toBe('unknown');
    expect(result['broken-stack'].status).toBe('running');
  });
});
