/**
 * The permissions a rollback leaves on files that can hold secrets, through the
 * real stores on real files. Only the list of container mounts comes from the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'os';
import path from 'path';
import { promises as fsp, type Stats } from 'fs';
import { randomUUID } from 'crypto';

const state = { composeDir: '' };

vi.mock('../services/NodeRegistry', () => ({
  NodeRegistry: { getInstance: () => ({ getComposeDir: () => state.composeDir, getDefaultNodeId: () => 1 }) },
}));
vi.mock('../utils/debug', () => ({ isDebugEnabled: () => false }));
vi.mock('../services/DockerController', () => ({
  default: { getInstance: () => ({ listBindSources: async () => [] }) },
}));

import { copyPreparedPayloadDirectory } from '../helpers/registryDeliveryMaterialize';
import { FileSystemService } from '../services/FileSystemService';
import { MountedFiles } from '../services/mountedFiles';
import { RollbackGenerationStore } from '../services/RollbackGenerationStore';
import type { ResolvedRollbackInventory, RollbackEntryKind, RollbackGenerationEntry } from '../types/rollbackGeneration';
import type { InputSensitivity } from '../types/gitProjectManifest';

const STACK = 'app';
const FILE = 'app.conf';
const inStack = (...rel: string[]) => path.join(state.composeDir, STACK, ...rel);
const modeOf = async (file: string) => (await fsp.stat(file)).mode & 0o777;
const octal = (mode: number | null) => (mode === null ? 'none' : mode.toString(8));

/** A second group that this process can give a file to; root can use any. */
const otherGroup = process.getuid?.() === 0
  ? (process.getgid?.() ?? 0) + 1
  : process.getgroups?.().find((gid) => gid !== process.getgid?.());

/** The class of open files is not exported, and only an open file leads to it. */
async function fileHandlePrototype(): Promise<fsp.FileHandle> {
  const handle = await fsp.open(inStack('compose.yaml'));
  await handle.close();
  return Object.getPrototypeOf(handle) as fsp.FileHandle;
}

let dataDir = '';
let previousDataDir: string | undefined;

beforeEach(async () => {
  state.composeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'modes-compose-'));
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'modes-data-'));
  previousDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dataDir;
  await put('compose.yaml', 'services: {}\n', 0o644);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  for (const dir of [state.composeDir, dataDir]) await fsp.rm(dir, { recursive: true, force: true });
});

async function put(rel: string, content: string, mode: number): Promise<void> {
  await fsp.mkdir(path.dirname(inStack(rel)), { recursive: true });
  await fsp.writeFile(inStack(rel), content);
  await fsp.chmod(inStack(rel), mode);
}

function inventory(kind: RollbackEntryKind, sensitivity: InputSensitivity): ResolvedRollbackInventory {
  const entry = (relativePath: string, dependencyKind: RollbackEntryKind, level: InputSensitivity) => ({
    relativePath, dependencyKind, provenance: 'authored' as const, sensitivity: level, absolutePath: inStack(relativePath),
  });
  return {
    entries: [entry(FILE, kind, sensitivity), entry('compose.yaml', 'compose-root', 'low')],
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
    applicationDataPaths: [],
    applicationDataPathPrefixes: [],
    dynamicApplicationDataSources: [],
    unparsedComposeSources: [],
  };
}

/** The ways the restore can treat the file, which each set its permissions in another place. */
const WAYS = {
  'kept and replaced, as a service mounts it': { kind: 'config', content: 'newer\n' },
  'left in place, as its content is right': { kind: 'config', content: 'captured\n' },
  'replaced, as no service mounts it': { kind: 'env_file', content: 'newer\n' },
} as const satisfies Record<string, { kind: RollbackEntryKind; content: string }>;

interface Setup {
  kind?: RollbackEntryKind;
  sensitivity?: InputSensitivity;
  captured: number;
  /** Null: the file was deleted after the capture. */
  live: number | null;
  content?: string;
  /** Changes the recovery point after the capture, to what an earlier release recorded. */
  edit?: (entry: RollbackGenerationEntry) => void;
}

async function prepare({ kind = 'config', sensitivity = 'high', captured, live, content = 'newer\n', edit }: Setup) {
  const inv = inventory(kind, sensitivity);
  await put(FILE, 'captured\n', captured);
  const generationId = randomUUID();
  await RollbackGenerationStore.captureGeneration({
    nodeId: 1, stackName: STACK, generationId, inventory: inv, operationKind: 'deployment',
  });
  const genDir = RollbackGenerationStore.getGenerationDir(1, STACK, generationId);
  if (edit) {
    const manifestPath = path.join(genDir, 'generation.json');
    const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    edit(manifest.entries.find((entry: RollbackGenerationEntry) => entry.relativePath === FILE));
    await fsp.writeFile(manifestPath, JSON.stringify(manifest));
  }
  await fsp.rm(inStack(FILE));
  if (live !== null) await put(FILE, content, live);
  const restore = async () => RollbackGenerationStore.restoreGeneration(1, STACK, generationId, [], undefined, false, false, [], [], {
    mounted: await MountedFiles.current(1, STACK, inv),
  });
  return { generationId, genDir, restore };
}

const noMode = (entry: RollbackGenerationEntry) => { entry.mode = null; delete entry.uid; delete entry.gid; };
const noOwner = (entry: RollbackGenerationEntry) => { delete entry.uid; delete entry.gid; };

describe.skipIf(process.platform === 'win32')('a recovery generation', () => {
  describe.each(Object.entries(WAYS))('with a sensitive file that is %s', (_way, { kind, content }) => {
    it.each([
      { captured: 0o644, live: 0o644, restored: 0o644, why: 'another user keeps the access it had' },
      { captured: 0o640, live: 0o640, restored: 0o640, why: 'the group keeps the access it had' },
      { captured: 0o644, live: 0o600, restored: 0o600, why: 'a file that was made private stays private' },
      { captured: 0o600, live: 0o644, restored: 0o600, why: 'a file that was private at capture is private again' },
      { captured: 0o640, live: 0o604, restored: 0o600, why: 'no class gets access that only one side gave' },
    ])('$why', async ({ captured, live, restored }) => {
      const { generationId, restore } = await prepare({ kind, content, captured, live });

      await restore();
      expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe('captured\n');
      expect(octal(await modeOf(inStack(FILE)))).toBe(octal(restored));

      await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
      expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe(content);
      expect(octal(await modeOf(inStack(FILE)))).toBe(octal(live));
    });

    it('uses the permissions of the live file when none were recorded', async () => {
      const { restore } = await prepare({ kind, content, captured: 0o600, live: 0o640, edit: noMode });
      await restore();
      expect(octal(await modeOf(inStack(FILE)))).toBe('640');
    });
  });

  it('applies the same to an env file, of medium sensitivity', async () => {
    const { restore } = await prepare({ kind: 'env_file', sensitivity: 'medium', captured: 0o644, live: 0o640 });
    await restore();
    expect(octal(await modeOf(inStack(FILE)))).toBe('640');
  });

  it('gives a file that is not sensitive the captured permissions', async () => {
    const { restore } = await prepare({ kind: 'other', sensitivity: 'low', captured: 0o755, live: 0o600 });
    await restore();
    expect(octal(await modeOf(inStack(FILE)))).toBe('755');
  });

  it.each([
    { name: 'the captured permissions', captured: 0o644, edit: undefined, restored: 0o644 },
    { name: 'the access everyone had when the group was not recorded', captured: 0o644, edit: noOwner, restored: 0o644 },
    { name: 'no access for an unknown group that not everyone had', captured: 0o640, edit: noOwner, restored: 0o600 },
    { name: 'owner-only access when nothing was recorded', captured: 0o644, edit: noMode, restored: 0o600 },
  ])('gives a deleted file $name, and the undo removes it', async ({ captured, edit, restored }) => {
    const { generationId, restore } = await prepare({ captured, live: null, edit });
    await restore();
    expect(octal(await modeOf(inStack(FILE)))).toBe(octal(restored));

    await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
    await expect(fsp.access(inStack(FILE))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe.skipIf(otherGroup === undefined)('when the group was changed after the capture', () => {
    const [own, other] = [process.getgid?.() ?? 0, otherGroup ?? 0];
    const groupOf = async () => (await fsp.stat(inStack(FILE))).gid;

    describe.each(Object.entries(WAYS))('with a file that is %s', (_way, { kind, content }) => {
      it.each([
        { captured: 0o644, live: 0o640, restored: 0o640, group: other, why: 'the live group keeps what it had both times' },
        { captured: 0o640, live: 0o644, restored: 0o640, group: own, why: 'the captured group keeps what it had both times' },
        { captured: 0o640, live: 0o640, restored: 0o600, group: own, why: 'neither group gets what it had only once' },
        { captured: 0o644, live: 0o604, restored: 0o604, group: other, why: 'the group that is shut out stays shut out' },
        { captured: 0o644, live: 0o644, restored: 0o644, group: own, why: 'the file goes back to the captured group' },
      ])('$why', async ({ captured, live, restored, group }) => {
        const { generationId, restore } = await prepare({ kind, content, captured, live });
        await fsp.chown(inStack(FILE), process.getuid?.() ?? 0, other);
        await fsp.chmod(inStack(FILE), live);

        await restore();
        expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe('captured\n');
        expect([octal(await modeOf(inStack(FILE))), await groupOf()]).toEqual([octal(restored), group]);

        await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
        expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe(content);
        expect([octal(await modeOf(inStack(FILE))), await groupOf()]).toEqual([octal(live), other]);
      });

      it('keeps the live group when the capture recorded none', async () => {
        const { restore } = await prepare({ kind, content, captured: 0o640, live: 0o640, edit: noOwner });
        await fsp.chown(inStack(FILE), process.getuid?.() ?? 0, other);
        await restore();
        expect([octal(await modeOf(inStack(FILE))), await groupOf()]).toEqual(['640', other]);
      });
    });

    it('never has the old permissions on a file left in place while it changes group', async () => {
      const { generationId, restore } = await prepare({ content: 'captured\n', captured: 0o640, live: 0o640 });
      await fsp.chown(inStack(FILE), process.getuid?.() ?? 0, other);
      const handle = await fileHandlePrototype();
      const { chown } = handle;
      const { ino } = await fsp.stat(inStack(FILE));
      const seen: string[] = [];
      vi.spyOn(handle, 'chown').mockImplementation(async function (this: fsp.FileHandle, uid, gid) {
        await chown.call(this, uid, gid);
        const now = await this.stat();
        if (now.ino === ino) seen.push(`${octal(now.mode & 0o777)} in ${now.gid}`);
      });

      await restore();
      expect(seen).toEqual([`600 in ${own}`]);

      await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
      expect(seen).toEqual([`600 in ${own}`, `600 in ${other}`]);
      expect(octal(await modeOf(inStack(FILE)))).toBe('640');
    });

    it.each([
      { sensitivity: 'high' as const, outcome: 'fails and changes nothing' },
      { sensitivity: 'low' as const, outcome: 'goes on' },
    ])('$outcome when the system refuses to narrow a $sensitivity sensitivity file left in place', async ({ sensitivity }) => {
      const { restore } = await prepare({ sensitivity, content: 'captured\n', captured: 0o600, live: 0o640 });
      await fsp.chown(inStack(FILE), process.getuid?.() ?? 0, other);
      vi.spyOn(await fileHandlePrototype(), 'chmod').mockRejectedValue(Object.assign(new Error('refused'), { code: 'EPERM' }));

      if (sensitivity === 'high') await expect(restore()).rejects.toMatchObject({ code: 'RESTORE_CHMOD_FAILED' });
      else await restore();
      expect([octal(await modeOf(inStack(FILE))), await groupOf()]).toEqual(['640', other]);
    });
  });

  // As root the captured owner would be root, who can read every file.
  describe.skipIf(process.getuid?.() === 0)('when the owner was changed after the capture', () => {
    const [user, group] = [process.getuid?.() ?? 0, process.getgid?.() ?? 0];
    const SERVICE = 54321;

    /**
     * Only root can give a file away, so this keeps the owners by itself: each
     * change goes into a list, and each look at a file answers from it.
     */
    async function simulateOwners() {
      const owners = new Map<string, { uid: number; gid: number }>();
      const key = (found: Stats) => `${found.ino}:${found.birthtimeMs}`;
      const shown = (found: Stats) => Object.assign(found, owners.get(key(found)));
      const handle = await fileHandlePrototype();
      const handleStat = handle.stat as (this: fsp.FileHandle) => Promise<Stats>;
      const { stat, lstat } = fsp;
      vi.spyOn(handle, 'stat').mockImplementation((async function (this: fsp.FileHandle) {
        return shown(await handleStat.call(this));
      }) as typeof handle.stat);
      vi.spyOn(handle, 'chown').mockImplementation(async function (this: fsp.FileHandle, uid, gid) {
        owners.set(key(await handleStat.call(this)), { uid, gid });
      });
      vi.spyOn(fsp, 'stat').mockImplementation((async (file: string) => shown(await stat(file))) as typeof fsp.stat);
      vi.spyOn(fsp, 'lstat').mockImplementation((async (file: string) => shown(await lstat(file))) as typeof fsp.lstat);
      return async (uid: number, gid: number) => void owners.set(key(await stat(inStack(FILE))), { uid, gid });
    }
    const accessNow = async () => {
      const { mode, uid, gid } = await fsp.stat(inStack(FILE));
      return { mode: octal(mode & 0o777), uid, gid };
    };

    describe.each(Object.entries(WAYS))('with a file that is %s', (_way, { kind, content }) => {
      it.each([
        { captured: 0o644, live: 0o600, uid: SERVICE, gid: SERVICE, restored: { mode: '600', uid: SERVICE, gid: SERVICE }, why: 'a service that was given the file keeps it' },
        { captured: 0o644, live: 0o640, uid: SERVICE, gid: SERVICE, restored: { mode: '640', uid: SERVICE, gid: SERVICE }, why: 'so does its group' },
        { captured: 0o600, live: 0o644, uid: SERVICE, gid: SERVICE, restored: { mode: '600', uid: user, gid: group }, why: 'the captured owner, who can read it now, gets it back' },
        { captured: 0o600, live: 0o600, uid: SERVICE, gid: SERVICE, restored: { mode: '600', uid: user, gid: group }, why: 'so does one whose file was handed to the service user of a newer version' },
        { captured: 0o600, live: 0o640, uid: 0, gid: SERVICE, restored: { mode: '600', uid: user, gid: group }, why: 'and one who may read it through a group now' },
        { captured: 0o600, live: 0o600, uid: 0, gid: 0, restored: { mode: '600', uid: 0, gid: 0 }, why: 'a file that root took back stays with root' },
      ])('$why', async ({ captured, live, uid, gid, restored }) => {
        const { generationId, restore } = await prepare({ kind, content, captured, live });
        const giveTo = await simulateOwners();
        await giveTo(uid, gid);

        await restore();
        expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe('captured\n');
        expect(await accessNow()).toEqual(restored);

        await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
        expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe(content);
        expect(await accessNow()).toEqual({ mode: octal(live), uid, gid });
      });
    });
  });

  it('keeps its own copies owner-only', async () => {
    const { genDir, restore } = await prepare({ kind: 'env_file', captured: 0o644, live: 0o644 });
    await restore();
    const blobs = path.join(genDir, 'pre-restore', 'blobs');
    const stored = [path.join(genDir, 'files', FILE), ...(await fsp.readdir(blobs)).map((name) => path.join(blobs, name))];
    expect(stored.length).toBeGreaterThan(1);
    for (const file of stored) expect(octal(await modeOf(file))).toBe('600');
  });
});

describe.skipIf(process.platform === 'win32')('a file backup', () => {
  /** A stored copy has the permissions Sencho made it with, not those of the original. */
  async function store(folder: string, mode: number): Promise<void> {
    await fsp.mkdir(folder, { recursive: true });
    for (const [name, content] of [['compose.yaml', 'services: {}\n'], ['.env', 'A=1\n']]) {
      await fsp.writeFile(path.join(folder, name), content);
      await fsp.chmod(path.join(folder, name), mode);
    }
  }
  const files = () => FileSystemService.getInstance(1);
  const sources = {
    'on this node': async (): Promise<void> => {
      await store(path.join(dataDir, 'backups', '1', STACK), 0o644);
      const { unchanged } = await files().keepReplacedMounts(STACK, MountedFiles.unknown());
      await files().restoreStackFiles(STACK, unchanged);
    },
    'delivered to this node': async (): Promise<void> => {
      const payload = path.join(dataDir, 'payload');
      await store(payload, 0o600);
      const { unchanged } = await files().keepReplacedMounts(STACK, MountedFiles.unknown(), payload);
      await copyPreparedPayloadDirectory(payload, inStack(), unchanged);
    },
  };

  describe.each(Object.entries(sources))('%s', (_source, restore) => {
    it.each([
      { live: 0o600, content: 'A=2\n', why: '600, with other content' },
      { live: 0o644, content: 'A=2\n', why: '644, with other content' },
      { live: 0o600, content: 'A=1\n', why: '600, with the same content' },
      { live: 0o644, content: 'A=1\n', why: '644, with the same content' },
    ])('leaves the permissions of the env file as they are ($why)', async ({ live, content }) => {
      await put('.env', content, live);
      await restore();
      expect(await fsp.readFile(inStack('.env'), 'utf8')).toBe('A=1\n');
      expect(octal(await modeOf(inStack('.env')))).toBe(octal(live));
    });

    it('gives a deleted env file back owner-only', async () => {
      await restore();
      expect(octal(await modeOf(inStack('.env')))).toBe('600');
    });
  });
});
