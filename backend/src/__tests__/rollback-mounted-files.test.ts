/**
 * Which files count as mounted, and what a rollback does with them on
 * filesystems with and without hard links. Real files in temporary folders; only
 * the list of container mounts comes from the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'os';
import path from 'path';
import { promises as fsp } from 'fs';
import { randomUUID } from 'crypto';

const state = { composeDir: '', sources: [] as string[] | Error };

vi.mock('../services/NodeRegistry', () => ({
  NodeRegistry: { getInstance: () => ({ getComposeDir: () => state.composeDir, getDefaultNodeId: () => 1 }) },
}));
vi.mock('../utils/debug', () => ({ isDebugEnabled: () => false }));
vi.mock('../services/DockerController', () => ({
  default: {
    getInstance: () => ({
      listBindSources: async () => {
        if (state.sources instanceof Error) throw state.sources;
        return state.sources;
      },
    }),
  },
}));

import { copyPreparedPayloadDirectory } from '../helpers/registryDeliveryMaterialize';
import { FileSystemService } from '../services/FileSystemService';
import { keepFiles, keptFileAt, returnAfterFailedKeep, returnFile, type KeptEntry } from '../services/keptFiles';
import { MountedFiles } from '../services/mountedFiles';
import { RollbackGenerationStore } from '../services/RollbackGenerationStore';
import type { ResolvedRollbackInventory, RollbackEntryKind } from '../types/rollbackGeneration';

const STACK = 'app';
const inStack = (...rel: string[]) => path.join(state.composeDir, STACK, ...rel);
const read = (file: string) => fsp.readFile(file, 'utf8');
const inode = async (file: string) => (await fsp.stat(file)).ino;

function inventory(kinds: Record<string, RollbackEntryKind>, extra: Partial<ResolvedRollbackInventory> = {}): ResolvedRollbackInventory {
  const files = Object.entries({ 'compose.yaml': 'compose-root' as RollbackEntryKind, ...kinds });
  return {
    entries: files.map(([relativePath, dependencyKind]) => ({
      relativePath, dependencyKind, provenance: 'authored', sensitivity: 'low', absolutePath: inStack(relativePath),
    })),
    invocation: {
      composeArgsPrefix: [], projectDirectory: null, projectName: STACK, explicitComposeFiles: ['compose.yaml'],
      meshEnabled: false, meshOverrideRelativePath: null,
    },
    git: null,
    appliedDeploySpec: null,
    lastAppliedContentHash: null,
    manifestState: null,
    manifestGeneration: null,
    coverageRefusal: null,
    recoveryRefusal: null,
    uncapturedInputs: [],
    uncapturedRelativePaths: [],
    ownedUncapturedRelativePaths: [],
    applicationDataPaths: files.filter(([, kind]) => kind === 'bind-mount').map(([rel]) => rel),
    applicationDataPathPrefixes: [],
    dynamicApplicationDataSources: [],
    unparsedComposeSources: [],
    ...extra,
  };
}

async function write(rel: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(inStack(rel)), { recursive: true });
  await fsp.writeFile(inStack(rel), content);
}

/** Every file in the stack folder, by path. */
async function contents(): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await fsp.readdir(inStack(), { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    if (entry.isFile()) found[path.relative(inStack(), file)] = await read(file);
  }
  return found;
}

async function capture(files: Record<string, string>, inv: ResolvedRollbackInventory): Promise<string> {
  for (const [rel, content] of Object.entries({ 'compose.yaml': 'services: {}\n', ...files })) await write(rel, content);
  const generationId = randomUUID();
  await RollbackGenerationStore.captureGeneration({
    nodeId: 1, stackName: STACK, generationId, inventory: inv, operationKind: 'deployment',
  });
  return generationId;
}

/** The path in the stack folder of a kept file, which is told with its path in the compose folder too. */
function pathOf({ place, inStack: file }: KeptEntry): string {
  expect(place).toBe(`${STACK}/${file}`);
  return file!;
}

/** Restore as a rollback does, and answer the kept files it named. */
async function restore(generationId: string, inv: ResolvedRollbackInventory): Promise<string[]> {
  const kept: string[] = [];
  await RollbackGenerationStore.restoreGeneration(1, STACK, generationId, [], undefined, false, false, [], [], {
    mounted: await MountedFiles.current(1, STACK, inv), onKept: (entry) => kept.push(pathOf(entry)),
  });
  return kept;
}

const undo = (generationId: string, onKept?: (file: string) => void) => (
  RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId, { onKept: (entry) => onKept?.(pathOf(entry)) })
);
const refusal = (code: string) => Object.assign(new Error(`refused: ${code}`), { code });

let dataDir = '';
let previousDataDir: string | undefined;

beforeEach(async () => {
  state.composeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mounted-compose-'));
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mounted-data-'));
  previousDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dataDir;
  state.sources = [];
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  for (const dir of [state.composeDir, dataDir]) await fsp.rm(dir, { recursive: true, force: true });
});

describe('which files count as mounted', () => {
  const current = (kinds: Record<string, RollbackEntryKind>, extra?: Partial<ResolvedRollbackInventory>) => (
    MountedFiles.current(1, STACK, inventory(kinds, extra))
  );

  it.each([
    'conf/x.env',
    'app/x.env',
    'app/app/x.env',
    'conf/app/x.env',
    'app/conf/app/x.env',
  ])('a file a container mounts from %s', async (rel) => {
    state.sources = [`/srv/compose/app/${rel}`];
    expect((await current({ [rel]: 'env_file' })).has(rel, 'env_file')).toBe(true);
  });

  it('only that file, and not one of a stack with a longer name', async () => {
    state.sources = ['/srv/compose/app/conf/x.env', '/srv/compose/my-app/y.env', '/srv/compose/app-two/y.env'];
    expect((await current({ 'y.env': 'env_file' })).has('y.env', 'env_file')).toBe(false);
  });

  it('the files in a folder a container mounts, but not the Compose files there', async () => {
    state.sources = ['/srv/compose/app'];
    const mounted = await current({ 'conf/x.env': 'env_file' });
    expect(mounted.has('conf/x.env', 'env_file')).toBe(true);
    expect(mounted.has('compose.yaml', 'compose-root')).toBe(false);
  });

  it('a Compose file only when a container mounts the file itself', async () => {
    state.sources = ['/srv/compose/app/compose.yaml'];
    expect((await current({})).has('compose.yaml', 'compose-root')).toBe(true);
  });

  it.each(['bind-mount', 'config', 'secret'] as const)('what the files use as a %s', async (kind) => {
    expect((await current({ 'x.conf': kind })).has('x.conf')).toBe(true);
  });

  it('what is in a declared folder, but no file of a build', async () => {
    const mounted = await current({ Dockerfile: 'dockerfile' }, { applicationDataPathPrefixes: ['data'], applicationDataPaths: ['Dockerfile'] });
    expect(mounted.has('data/x.db')).toBe(true);
    expect(mounted.has('database/x.db')).toBe(false);
    expect(mounted.has('Dockerfile', 'dockerfile')).toBe(false);
  });

  it('a path with a variable by its fixed end', async () => {
    const mounted = await current({}, { dynamicApplicationDataSources: ['${DATA}/state/x.db', '$OTHER/logs'] });
    expect(mounted.has('any/state/x.db')).toBe(true);
    expect(mounted.has('logs/today')).toBe(true);
    expect(mounted.has('any/y.db')).toBe(false);
  });

  it.each([
    ['a path is only a variable', { dynamicApplicationDataSources: ['${DATA}'] }],
    ['a Compose file cannot be read', { unparsedComposeSources: ['compose.yaml'] }],
    ['the stack cannot be described', { coverageRefusal: 'unreadable' }],
  ] as const)('every file but the Compose files when %s', async (_case, extra) => {
    const mounted = await current({}, extra as Partial<ResolvedRollbackInventory>);
    expect(mounted.has('x.env', 'env_file')).toBe(true);
    expect(mounted.has('compose.yaml')).toBe(false);
  });

  it('every file but the Compose files when the containers cannot be listed', async () => {
    state.sources = new Error('no answer');
    const mounted = await current({ 'x.env': 'env_file' });
    expect(mounted.has('x.env', 'env_file')).toBe(true);
    expect(mounted.has('compose.yaml')).toBe(false);
  });
});

describe('a mount that the captured files no longer name', () => {
  const inv = inventory({ 'conf/x.env': 'env_file', 'other.env': 'env_file' });
  const captured = { 'conf/x.env': 'A=1\n', 'other.env': 'B=1\n' };

  async function rolledBack(sourcesAtCapture: string[] | Error): Promise<string[]> {
    state.sources = sourcesAtCapture;
    const id = await capture(captured, inv);
    state.sources = [];
    await write('conf/x.env', 'A=newer\n');
    await write('other.env', 'B=newer\n');
    return (await restore(id, inv)).map((file) => path.basename(file)).sort();
  }

  it('is kept when a container had the file mounted at capture', async () => {
    expect(await rolledBack(['/srv/compose/app/conf/x.env'])).toEqual(['x.env']);
  });

  it('is kept when a container had its folder mounted at capture', async () => {
    expect(await rolledBack(['/srv/compose/app/conf'])).toEqual(['other.env', 'x.env']);
  });

  it('keeps nothing when no container had a file mounted', async () => {
    expect(await rolledBack(['/srv/compose/elsewhere/x.env'])).toEqual([]);
  });

  it('keeps every changed file when the mounts could not be listed at capture', async () => {
    expect(await rolledBack(new Error('no answer'))).toEqual(['other.env', 'x.env']);
  });

  it('does not write a path to the recovery point that the files do not name', async () => {
    await write('hidden-name/y.db', 'x');
    state.sources = ['/srv/compose/app/hidden-name/y.db'];
    const id = await capture(captured, inv);
    const manifest = await RollbackGenerationStore.readVerifiedGeneration(1, STACK, id);
    expect(manifest.mountedAtCapture).toBeUndefined();
    expect(JSON.stringify(manifest)).not.toContain('hidden-name');
  });
});

describe('keeping a file and putting it back', () => {
  const inv = inventory({ 'data/x.db': 'bind-mount' });
  const oneFile = async () => {
    const id = await capture({ 'data/x.db': 'old\n' }, inv);
    await write('data/x.db', 'newer\n');
    return id;
  };

  it.each(['with', 'without'])('keeps the same file %s hard links, and the undo returns it', async (links) => {
    if (links === 'without') vi.spyOn(fsp, 'link').mockRejectedValue(refusal('EPERM'));
    const id = await oneFile();
    const before = await inode(inStack('data/x.db'));
    const app = await fsp.open(inStack('data/x.db'), 'a');
    try {
      const [kept] = await restore(id, inv);
      await app.write('during\n');
      expect(kept).toMatch(/^rollback-kept\/[^/]+\/data\/x\.db$/);
      expect(await read(inStack(kept))).toBe('newer\nduring\n');
      expect(await read(inStack('data/x.db'))).toBe('old\n');
      await fsp.appendFile(inStack('data/x.db'), 'restored\n');

      await undo(id);
      await app.write('after\n');
    } finally {
      await app.close();
    }
    expect(await inode(inStack('data/x.db'))).toBe(before);
    const { 'data/x.db': live, 'compose.yaml': _compose, ...rest } = await contents();
    expect(live).toBe('newer\nduring\nafter\n');
    expect(Object.keys(rest)).toEqual([expect.stringMatching(/^rollback-kept\/[^/]+-undone\/data\/x\.db$/)]);
    expect(Object.values(rest)).toEqual(['old\nrestored\n']);
  });

  it('keeps the file beside the original when the folder is on another filesystem', async () => {
    const link = fsp.link.bind(fsp);
    vi.spyOn(fsp, 'link').mockImplementation(async (from, to) => {
      if (String(to).includes('/rollback-kept/')) throw refusal('EXDEV');
      return link(from, to);
    });
    const id = await oneFile();
    const before = await inode(inStack('data/x.db'));

    const [kept] = await restore(id, inv);
    expect(kept).toMatch(/^data\/x\.db\.before-rollback-/);
    expect(await inode(inStack(kept))).toBe(before);

    await undo(id);
    expect(await inode(inStack('data/x.db'))).toBe(before);
    const { 'data/x.db': live, 'compose.yaml': _compose, ...rest } = await contents();
    expect(live).toBe('newer\n');
    expect(Object.keys(rest)).toEqual([expect.stringMatching(/^data\/x\.db\.before-rollback-[^/]+-undone$/)]);
    expect(Object.values(rest)).toEqual(['old\n']);
  });

  it('refuses the rollback and changes nothing when the file cannot be kept', async () => {
    vi.spyOn(fsp, 'link').mockRejectedValue(refusal('ENOSPC'));
    const id = await oneFile();
    const before = await contents();
    const rename = fsp.rename.bind(fsp);
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to).includes('/rollback-kept/')) throw refusal('ENOSPC');
      return rename(from, to);
    });

    await expect(restore(id, inv)).rejects.toMatchObject({ code: 'rollback_copy_failed' });
    expect(await contents()).toEqual(before);
  });

  it('writes nothing through a link in the folder for kept files, and the undo still completes', async () => {
    const id = await oneFile();
    const outside = path.join(state.composeDir, 'outside');
    await fsp.mkdir(outside);
    const [kept] = await restore(id, inv);
    await fsp.symlink(outside, inStack(`${path.dirname(path.dirname(kept))}-undone`));
    await fsp.appendFile(inStack('data/x.db'), 'restored\n');

    await undo(id);

    expect(await fsp.readdir(outside)).toEqual([]);
    expect(await read(inStack('data/x.db'))).toBe('newer\n');
    expect(Object.values(await contents())).toContain('old\nrestored\n');
  });

  describe('an undo that needs more than one try', () => {
    const both = inventory({ 'data/x.db': 'bind-mount', 'data/y.db': 'bind-mount' });
    const UNDONE = /^rollback-kept\/[^/]+-undone\/data\/x\.db$/;
    /** Restore a version in which `x` and `y` were `old`. The newer one had deleted `x` unless it is given. */
    const interrupted = async (x: string | null) => {
      const id = await capture({ 'data/x.db': 'old\n', 'data/y.db': 'old\n' }, both);
      if (x === null) await fsp.rm(inStack('data/x.db'));
      else await write('data/x.db', x);
      await write('data/y.db', 'newer\n');
      await restore(id, both);
      return id;
    };
    const block = async () => {
      await fsp.rm(inStack('data/y.db'));
      await write('data/y.db/in-the-way', '');
    };
    const unblock = () => fsp.rm(inStack('data/y.db'), { recursive: true });
    const tryUndo = async (id: string, isDone: boolean): Promise<string[]> => {
      const named: string[] = [];
      const result = undo(id, (file) => named.push(file));
      if (isDone) await result;
      else await expect(result).rejects.toThrow();
      return [...new Set(named)];
    };

    it('tells a file again in a later try, and the lookup names it once', async () => {
      const id = await interrupted('newer\n');
      await block();
      const entries: KeptEntry[] = [];
      const onKept = (entry: KeptEntry) => { entries.push(entry); };
      for (let i = 0; i < 2; i += 1) {
        await expect(RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, id, { onKept })).rejects.toThrow();
      }
      const places = [...new Set(entries.map(({ place }) => place))];
      expect(entries.length).toBeGreaterThan(places.length);
      const found = await FileSystemService.getInstance(1).keptFilesNow(STACK, entries);
      expect(found.map(({ entry }) => entry.place)).toEqual(places);
      expect(found.map(({ path: shown }) => `${STACK}/${shown}`)).toEqual(places);
    });

    it('names what an earlier try had kept again when a later one finishes', async () => {
      const id = await interrupted('newer\n');
      await block();
      const first = await tryUndo(id, false);
      expect(first).toEqual([expect.stringMatching(UNDONE)]);

      await unblock();
      expect(await tryUndo(id, true)).toEqual(first);
      expect(await read(inStack('data/x.db'))).toBe('newer\n');
      expect(await read(inStack('data/y.db'))).toBe('newer\n');
    });

    it.each(['with hard links', 'without hard links', 'on another filesystem'])(
      'keeps every file that the user put in the normal place before it was done, %s', async (where) => {
        const link = fsp.link.bind(fsp);
        vi.spyOn(fsp, 'link').mockImplementation(async (from, to) => {
          if (where === 'without hard links') throw refusal('EPERM');
          if (where === 'on another filesystem' && String(to).includes('/rollback-kept/')) throw refusal('EXDEV');
          return link(from, to);
        });
        const id = await interrupted(null);
        await block();
        const goOnWith = async (kept: string, line: string) => {
          await fsp.copyFile(inStack(kept), inStack('data/x.db'));
          await fsp.appendFile(inStack('data/x.db'), line);
        };

        const first = await tryUndo(id, false);
        expect(first).toHaveLength(1);
        await goOnWith(first[0], 'second\n');
        const second = await tryUndo(id, false);
        expect(second).toEqual([first[0], expect.stringMatching(/-undone-2(?:\/|$)/)]);
        await goOnWith(second[1], 'third\n');
        await unblock();
        const third = await tryUndo(id, true);

        expect(third).toEqual([...second, expect.stringMatching(/-undone-3(?:\/|$)/)]);
        expect(await Promise.all(third.map((file) => read(inStack(file))))).toEqual(['old\n', 'old\nsecond\n', 'old\nsecond\nthird\n']);
        expect(Object.keys(await contents())).not.toContain('data/x.db');
        expect(await read(inStack('data/y.db'))).toBe('newer\n');
      },
    );

    it.each([['deleted', null], ['changed', 'newer\n']])(
      'goes on when Docker made an empty folder in the place of a file that the newer version had %s', async (_what, x) => {
        const id = await interrupted(x);
        await fsp.rm(inStack('data/x.db'));
        await fsp.mkdir(inStack('data/x.db'));

        await tryUndo(id, true);

        const { 'data/x.db': live = null } = await contents();
        expect(live).toBe(x);
        expect(await fsp.readdir(inStack('data'))).toEqual(x === null ? ['y.db'] : ['x.db', 'y.db']);
      },
    );

    it('puts a kept file back when its folder is gone', async () => {
      const id = await interrupted('newer\n');
      await fsp.rm(inStack('data'), { recursive: true });

      await tryUndo(id, true);

      expect(await read(inStack('data/x.db'))).toBe('newer\n');
    });

    it('keeps the file beside its place when something else has the name of the folder for kept files', async () => {
      const id = await capture({ 'data/x.db': 'old\n' }, inv);
      await fsp.rm(inStack('data/x.db'));
      await restore(id, inv);
      await write('rollback-kept', 'mine\n');

      const [kept] = await tryUndo(id, true);

      expect(kept).toMatch(/^data\/x\.db\.before-rollback-[^/]+-undone$/);
      expect(await contents()).toEqual({ 'compose.yaml': 'services: {}\n', 'rollback-kept': 'mine\n', [kept]: 'old\n' });
    });

    it('finds what an earlier try kept when the restore itself had kept nothing', async () => {
      const id = await capture({ 'data/x.db': 'old\n' }, inv);
      await fsp.rm(inStack('data/x.db'));
      await restore(id, inv);
      const unlink = fsp.unlink.bind(fsp);
      const failing = vi.spyOn(fsp, 'unlink').mockImplementation(async (target) => {
        if (String(target) === inStack('data/x.db')) throw refusal('EIO');
        return unlink(target);
      });
      const first = await tryUndo(id, false).finally(() => failing.mockRestore());

      expect(first).toEqual([expect.stringMatching(UNDONE)]);
      expect(await tryUndo(id, true)).toEqual(first);
      expect((await fsp.readdir(inStack('rollback-kept'))).map((name) => `rollback-kept/${name}/data/x.db`)).toEqual(first);
    });

    it.each(['with', 'without'])('does not use a number again that is free because the user deleted the file, %s hard links', async (links) => {
      if (links === 'without') vi.spyOn(fsp, 'link').mockRejectedValue(refusal('EPERM'));
      const id = await interrupted(null);
      await block();
      const [first] = await tryUndo(id, false);
      await fsp.copyFile(inStack(first), inStack('data/x.db'));
      const [, second] = await tryUndo(id, false);
      await fsp.rm(inStack(first));
      await write('data/x.db', 'latest\n');

      const named = await tryUndo(id, false);

      expect(named).toEqual([second, expect.stringContaining('-undone-3/')]);
      expect(await read(inStack(named[1]))).toBe('latest\n');
    });

    it('remembers which files were told until it is done', async () => {
      const id = await interrupted('newer\n');
      await block();
      const files = await tryUndo(id, false);
      const told = files.map((file) => ({ place: `${STACK}/${file}`, inStack: file }));
      await RollbackGenerationStore.recordToldKeptFiles(1, STACK, id, told);
      expect(await RollbackGenerationStore.toldKeptFiles(1, STACK, id)).toEqual(told);
      // Another release reads and writes them relative to the stack folder.
      const notes = path.join(RollbackGenerationStore.getGenerationDir(1, STACK, id), 'undo-notes.json');
      expect(JSON.parse(await read(notes))).toMatchObject({ told: files });
      await fsp.writeFile(notes, JSON.stringify({ told: ['../other/x', ...files, '/etc/x'] }));
      expect(await RollbackGenerationStore.toldKeptFiles(1, STACK, id)).toEqual(told);

      await unblock();
      await tryUndo(id, true);
      expect(await RollbackGenerationStore.toldKeptFiles(1, STACK, id)).toEqual([]);
    });
  });
});

describe('what shows that a kept file is back', () => {
  const FOLDER = 'rollback-kept/t';
  const file = (rel: string) => keptFileAt(FOLDER, rel, rel);
  const keepBoth = async () => {
    const both = new Map(['x', 'y'].map((rel) => [rel, file(rel)]));
    for (const rel of both.keys()) await write(rel, rel);
    await fsp.mkdir(inStack('rollback-kept'));
    return { both, kept: await keepFiles(inStack(), both) };
  };

  it.each(['with', 'without'])('is the return itself, %s hard links, so a second one shows nothing', async (links) => {
    if (links === 'without') vi.spyOn(fsp, 'link').mockRejectedValue(refusal('EPERM'));
    const { both, kept } = await keepBoth();
    expect(await returnAfterFailedKeep(inStack(), both.values(), kept)).toBe(true);
    expect(await returnFile(inStack(), file('x'))).toBe(false);
    expect(await returnAfterFailedKeep(inStack(), both.values(), kept)).toBe(false);
    expect(await contents()).toEqual({ x: 'x', y: 'y' });
  });

  it('is not there when one of them is gone, and the others still go back', async () => {
    const { both, kept } = await keepBoth();
    await fsp.rm(inStack(kept[0]));
    expect(await returnAfterFailedKeep(inStack(), both.values(), kept)).toBe(false);
    expect(await contents()).toEqual({ x: 'x', y: 'y' });
  });

  describe('when two names lead to one file', () => {
    const other = 'rollback-kept/other';
    const gone = ['gone', file('gone')] as const;
    beforeEach(async () => {
      await write('real', 'r');
      await fsp.mkdir(inStack('rollback-kept'));
    });

    it('is the return for both when they share the kept path', async () => {
      const inode = (await fsp.stat(inStack('real'))).ino;
      const shared = keptFileAt(FOLDER, 'real', 'real');
      await expect(keepFiles(inStack(), new Map([['a', shared], ['b', shared], gone])))
        .rejects.toMatchObject({ code: 'rollback_copy_failed', restoreRevertFailed: false });
      expect(await contents()).toEqual({ real: 'r' });
      expect((await fsp.stat(inStack('real'))).ino).toBe(inode);
    });

    it('is not there when the kept path they share is gone', async () => {
      const shared = keptFileAt(FOLDER, 'real', 'real');
      const kept = await keepFiles(inStack(), new Map([['a', shared], ['b', shared]]));
      await fsp.rm(inStack(kept[0]));
      expect(await returnAfterFailedKeep(inStack(), [shared, shared], kept)).toBe(false);
    });

    it.each([[0, false], [1, false], [null, true]])('asks each of two kept paths for itself (gone: %s)', async (missing, expected) => {
      const two = [keptFileAt(FOLDER, 'real', 'real'), keptFileAt(other, 'real', 'real')];
      const kept = await keepFiles(inStack(), new Map(two.map((entry, i) => [String(i), entry])));
      expect(kept).toEqual([`${FOLDER}/real`, `${other}/real`]);
      if (missing !== null) await fsp.rm(inStack(kept[missing]));
      expect(await returnAfterFailedKeep(inStack(), two, kept)).toBe(expected);
      expect(await contents()).toEqual({ real: 'r' });
    });
  });

  it('is not asked of a file that was never kept', async () => {
    await write('x', 'x');
    await fsp.mkdir(inStack('rollback-kept'));
    const told: string[] = [];
    const failed = keepFiles(inStack(), new Map([['x', file('x')], ['gone', file('gone')]]), (path) => told.push(path));
    await expect(failed).rejects.toMatchObject({ code: 'rollback_copy_failed', restoreRevertFailed: false });
    // It is told at once, and was returned after that.
    expect(told).toEqual([`${FOLDER}/x`]);
    expect(await contents()).toEqual({ x: 'x' });
  });

  it('is left open by an error, which says so', async () => {
    const { both, kept } = await keepBoth();
    vi.spyOn(fsp, 'unlink').mockRejectedValue(refusal('EIO'));
    await expect(returnAfterFailedKeep(inStack(), both.values(), kept)).rejects.toMatchObject({ code: 'EIO', restoreRevertFailed: true });
  });
});

describe('a file that already holds what is restored, written to before the restore gets to it', () => {
  beforeEach(async () => {
    await write('compose.yaml', 'services: {}\n');
    await write('.env', 'A=1\n');
    await fsp.chmod(inStack('.env'), 0o640);
  });
  const files = () => FileSystemService.getInstance(1);

  /** What the app writes after the comparison must still be there after `restoreFrom`. */
  async function expectKept(folder: string, restoreFrom: (unchanged: ReadonlySet<string>) => Promise<void>, payloadDir?: string): Promise<void> {
    await fsp.mkdir(folder, { recursive: true });
    await fsp.writeFile(path.join(folder, 'compose.yaml'), 'services: {}\n');
    await fsp.writeFile(path.join(folder, '.env'), 'A=1\n');
    const { unchanged, files: kept } = await files().keepReplacedMounts(STACK, MountedFiles.unknown(), payloadDir);
    expect(kept.size).toBe(0);
    await fsp.appendFile(inStack('.env'), 'WRITTEN=1\n');
    await restoreFrom(unchanged);
    expect(await read(inStack('.env'))).toBe('A=1\nWRITTEN=1\n');
  }

  it('keeps the write when the file backup is restored', async () => {
    await expectKept(path.join(dataDir, 'backups', '1', STACK), (unchanged) => files().restoreStackFiles(STACK, unchanged));
  });

  describe('and the rollback is then refused before Compose starts', () => {
    /**
     * The order of calls in the rollback route. `written` runs between the restore
     * and the record, `appeared` between the snapshot and the comparison.
     */
    async function refusedRollback(written: () => Promise<void>, appeared = async (): Promise<void> => undefined): Promise<void> {
      const slot = path.join(dataDir, 'backups', '1', STACK);
      await fsp.mkdir(slot, { recursive: true });
      await fsp.writeFile(path.join(slot, 'compose.yaml'), 'services: { old: {} }\n');
      await fsp.writeFile(path.join(slot, '.env'), 'A=1\n');
      const undo = await files().snapshotStackFiles(STACK);
      await appeared();
      const kept = await files().keepReplacedMounts(STACK, MountedFiles.unknown());
      undo.adoptKept(kept);
      expect([...kept.unchanged]).toEqual(['.env']);
      await files().restoreStackFiles(STACK, kept.unchanged);
      await written();
      await undo.recordRestored();
      await undo.revert();
      expect(await read(inStack('compose.yaml'))).toBe('services: {}\n');
    }

    it('keeps the write and the permissions in the undo', async () => {
      const before = await inode(inStack('.env'));
      await refusedRollback(() => fsp.appendFile(inStack('.env'), 'WRITTEN=1\n'));
      expect(await contents()).toEqual({ 'compose.yaml': 'services: {}\n', '.env': 'A=1\nWRITTEN=1\n' });
      expect(await inode(inStack('.env'))).toBe(before);
      expect((await fsp.stat(inStack('.env'))).mode & 0o777).toBe(0o640);
    });

    it('does not remove a file that a service created after the snapshot', async () => {
      await fsp.rm(inStack('.env'));
      await refusedRollback(async () => undefined, () => write('.env', 'A=1\n'));
      expect(await read(inStack('.env'))).toBe('A=1\n');
    });

    it('does not open the file for writing', async () => {
      const open = vi.spyOn(fsp, 'open');
      const truncate = (await import('fs')).constants.O_TRUNC;
      await refusedRollback(async () => undefined);
      const opened = open.mock.calls.filter(([file]) => file === inStack('.env'));
      expect(opened.filter(([, flags]) => typeof flags !== 'number' || (flags & truncate) !== 0)).toEqual([]);
      expect((await fsp.stat(inStack('.env'))).mode & 0o777).toBe(0o640);
    });
  });

  it('keeps the write when a delivered version is restored', async () => {
    const payload = path.join(dataDir, 'payload');
    await expectKept(payload, (unchanged) => copyPreparedPayloadDirectory(payload, inStack(), unchanged), payload);
  });
});
