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
import { lookAtFolders } from '../helpers/restoredFolders';
import type { ResolvedRollbackInventory, RollbackEntryKind, RollbackGenerationEntry, RollbackGenerationManifest } from '../types/rollbackGeneration';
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

function inventory(kind: RollbackEntryKind, sensitivity: InputSensitivity, file = FILE): ResolvedRollbackInventory {
  const entry = (relativePath: string, dependencyKind: RollbackEntryKind, level: InputSensitivity) => ({
    relativePath, dependencyKind, provenance: 'authored' as const, sensitivity: level, absolutePath: inStack(relativePath),
  });
  return {
    entries: [entry(file, kind, sensitivity), entry('compose.yaml', 'compose-root', 'low')],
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
      { captured: 0o640, live: 0o604, restored: 0o640, why: 'a private file that was opened to everyone is as it was captured' },
    ])('$why', async ({ captured, live, restored }) => {
      const { generationId, restore } = await prepare({ kind, content, captured, live });

      await restore();
      expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe('captured\n');
      expect(octal(await modeOf(inStack(FILE)))).toBe(octal(restored));

      await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
      expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe(content);
      expect(octal(await modeOf(inStack(FILE)))).toBe(octal(live));
    });

    it.each([
      { captured: 0o644, live: 0o700 },
      { captured: 0o644, live: 0o660 },
      { captured: 0o640, live: 0o700 },
      { captured: 0o644, live: 0o2600 },
      { captured: 0o2660, live: 0o2600 },
    ].map((modes) => ({ ...modes, name: `${octal(modes.captured)}, and is ${octal(modes.live)} now` })))('stays closed after a chmod when it was $name', async ({ captured, live }) => {
      const { generationId, restore } = await prepare({ kind, content, captured, live });
      const now = async () => octal((await fsp.stat(inStack(FILE))).mode & 0o7777);
      await restore();
      expect([await fsp.readFile(inStack(FILE), 'utf8'), await now()]).toEqual(['captured\n', octal(live)]);
      await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
      expect([await fsp.readFile(inStack(FILE), 'utf8'), await now()]).toEqual([content, octal(live)]);
    });

    it('uses the permissions of the live file when none were recorded', async () => {
      const { restore } = await prepare({ kind, content, captured: 0o600, live: 0o640, edit: noMode });
      await restore();
      expect(octal(await modeOf(inStack(FILE)))).toBe('640');
    });
  });

  it.each([
    { name: '2770', captured: 0o2770, live: 0o2770 },
    { name: '2660', captured: 0o2660, live: 0o2660 },
    { name: '2750 and was 755', captured: 0o755, live: 0o2750, restored: 0o755 },
    { name: '2755 and has no recorded mode', captured: 0o755, live: 0o2755, edit: noMode },
  ])('restores a file that is not sensitive without its special bits, and the undo gives them back, when it is $name', async ({ captured, live, restored = live & 0o777, edit }) => {
    const { generationId, restore } = await prepare({ kind: 'other', sensitivity: 'low', captured, live, edit });
    await restore();
    const now = async () => octal((await fsp.stat(inStack(FILE))).mode & 0o7777);
    expect([await fsp.readFile(inStack(FILE), 'utf8'), await now()]).toEqual(['captured\n', octal(restored)]);
    await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
    expect([await fsp.readFile(inStack(FILE), 'utf8'), await now()]).toEqual(['newer\n', octal(live)]);
  });

  it.each([
    { state: 'changed', content: 'services: {} # newer\n' },
    { state: 'unchanged', content: 'services: {}\n' },
  ])('restores a stack whose $state Compose file has a special bit and is closed to others', async ({ content }) => {
    await put('compose.yaml', 'services: {}\n', 0o2770);
    const { restore } = await prepare({ captured: 0o2770, live: 0o2770 });
    await put('compose.yaml', content, 0o2770);
    await restore();
    expect(await fsp.readFile(inStack('compose.yaml'), 'utf8')).toBe('services: {}\n');
    expect(octal((await fsp.stat(inStack('compose.yaml'))).mode & 0o7777)).toBe('770');
  });

  describe('with a file that was left in place and is gone', () => {
    const NEWER = 'services: {} # newer\n';
    async function leftInPlace() {
      const prepared = await prepare({ content: 'captured\n', captured: 0o644, live: 0o640 });
      await put('compose.yaml', NEWER, 0o644);
      return prepared;
    }

    it.each([
      { name: 'the file was deleted', lose: () => fsp.rm(inStack(FILE)) },
      { name: 'Docker made a folder in its place', lose: async () => { await fsp.rm(inStack(FILE)); await fsp.mkdir(inStack(FILE)); } },
      { name: 'a link that leads nowhere is in its place', lose: async () => { await fsp.rm(inStack(FILE)); await fsp.symlink('gone.conf', inStack(FILE)); } },
    ])('finishes the undo, and puts the other files back, when $name', async ({ lose }) => {
      const { generationId, genDir, restore } = await leftInPlace();
      await restore();
      await lose();

      await expect(RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId)).resolves.toBe(true);
      expect(await fsp.readFile(inStack('compose.yaml'), 'utf8')).toBe(NEWER);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('is gone since the rollback left it in place'), FILE);
      await expect(fsp.access(path.join(genDir, 'pre-restore'))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('writes the file when it disappears during the restore, and the undo keeps it', async () => {
      const { generationId, restore } = await leftInPlace();
      const { writeFile } = fsp;
      // The last thing the restore writes down before it touches the stack.
      vi.spyOn(fsp, 'writeFile').mockImplementation(async (...args) => {
        await writeFile(...args);
        if (String(args[0]).endsWith('restore-intent.json')) await fsp.rm(inStack(FILE));
      });

      await restore();
      expect([await fsp.readFile(inStack(FILE), 'utf8'), octal(await modeOf(inStack(FILE)))]).toEqual(['captured\n', '640']);

      await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
      expect([await fsp.readFile(inStack(FILE), 'utf8'), octal(await modeOf(inStack(FILE)))]).toEqual(['captured\n', '640']);
      expect(await fsp.readFile(inStack('compose.yaml'), 'utf8')).toBe(NEWER);
    });
  });

  it('applies the same to an env file, of medium sensitivity', async () => {
    const { restore } = await prepare({ kind: 'env_file', sensitivity: 'medium', captured: 0o644, live: 0o640 });
    await restore();
    expect(octal(await modeOf(inStack(FILE)))).toBe('640');
  });

  it.each([
    { captured: 0o755, live: 0o644, restored: 0o755, why: 'the captured permissions' },
    { captured: 0o644, live: 0o600, restored: 0o644, why: 'them also when it was made private since' },
    { captured: 0o600, live: 0o644, restored: 0o600, why: 'them also when it was private' },
  ])('gives a file that is not sensitive $why', async ({ captured, live, restored }) => {
    for (const content of ['newer\n', 'captured\n']) {
      const { restore } = await prepare({ kind: 'other', sensitivity: 'low', captured, live, content });
      await restore();
      expect(octal(await modeOf(inStack(FILE)))).toBe(octal(restored));
    }
  });

  it.each(Object.entries(WAYS))('gives a file that is %s its special bits back in the undo', async (_way, { kind, content }) => {
    const { generationId, restore } = await prepare({ kind, content, captured: 0o600, live: 0o2644 });
    await restore();
    expect(octal(await modeOf(inStack(FILE)))).toBe('600');
    await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
    expect(octal((await fsp.stat(inStack(FILE))).mode & 0o7777)).toBe('2644');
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
        { captured: 0o644, live: 0o640, restored: 0o644, group: own, why: 'everyone can read a file again that was given to a group' },
        { captured: 0o640, live: 0o644, restored: 0o640, group: own, why: 'the captured group keeps what it had both times' },
        { captured: 0o640, live: 0o640, restored: 0o640, group: own, why: 'the captured group gets its file back' },
        { captured: 0o644, live: 0o604, restored: 0o644, group: own, why: 'so can a group that was shut out' },
        { captured: 0o644, live: 0o644, restored: 0o644, group: own, why: 'a file that everyone can read goes back to the captured group' },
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
      const { generationId, restore } = await prepare({ content: 'captured\n', captured: 0o640, live: 0o660 });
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
      expect(seen).toEqual([`640 in ${own}`]);

      await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
      expect(seen).toEqual([`640 in ${own}`, `640 in ${other}`]);
      expect(octal(await modeOf(inStack(FILE)))).toBe('660');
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
    async function simulateOwners(isAllowed: (uid: number, gid: number) => boolean = () => true) {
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
        if (!isAllowed(uid, gid)) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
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
        { captured: 0o644, live: 0o600, uid: SERVICE, gid: SERVICE, restored: { mode: '644', uid: user, gid: group }, why: 'everyone can read a file again that was given to a service' },
        { captured: 0o644, live: 0o640, uid: SERVICE, gid: group, restored: { mode: '644', uid: user, gid: group }, why: 'also when its group is the same' },
        { captured: 0o640, live: 0o600, uid: SERVICE, gid: SERVICE, restored: { mode: '640', uid: user, gid: group }, why: 'a service that read it through the captured group gets that group back' },
        { captured: 0o644, live: 0o640, uid: SERVICE, gid: SERVICE, restored: { mode: '644', uid: user, gid: group }, why: 'also when it was given to the service and its group' },
        { captured: 0o600, live: 0o644, uid: SERVICE, gid: SERVICE, restored: { mode: '600', uid: user, gid: group }, why: 'the captured owner, who can read it now, gets it back' },
        { captured: 0o600, live: 0o600, uid: SERVICE, gid: SERVICE, restored: { mode: '600', uid: user, gid: group }, why: 'so does one whose file was handed to the service user of a newer version' },
        { captured: 0o600, live: 0o640, uid: 0, gid: SERVICE, restored: { mode: '600', uid: user, gid: group }, why: 'and one who may read it through a group now' },
        { captured: 0o600, live: 0o600, uid: 0, gid: 0, restored: { mode: '600', uid: user, gid: group }, why: 'and one whose file root took' },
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

    describe('and Sencho cannot give a file to another user or group', () => {
      const isOwn = (uid: number, gid: number) => uid === user && gid === group;
      const inode = async () => (await fsp.lstat(inStack(FILE))).ino;
      const ofRoot = (entry: RollbackGenerationEntry) => { Object.assign(entry, { uid: 0, gid: 0 }); };

      it.each([
        { way: 'left in place', kind: 'config', content: 'captured\n' },
        { way: 'replaced', kind: 'env_file', content: 'newer\n' },
      ] as const)('fails and changes nothing when the undo of a file that is $way could not give it back', async ({ kind, content }) => {
        const { restore } = await prepare({ kind, content, captured: 0o600, live: 0o640 });
        const giveTo = await simulateOwners(isOwn);
        await giveTo(user, SERVICE);
        const before = await inode();

        await expect(restore()).rejects.toMatchObject({ code: 'RESTORE_CHMOD_FAILED', message: expect.stringContaining(`"${FILE}"`) });
        expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe(content);
        expect(await accessNow()).toEqual({ mode: '640', uid: user, gid: SERVICE });
        expect(await inode()).toBe(before);
        expect((await fsp.readdir(inStack())).filter((name) => name.includes('sencho-tmp'))).toEqual([]);
      });

      it.each([
        { name: 'config', kind: 'config', captured: 0o640 },
        { name: 'env_file', kind: 'env_file', captured: 0o644 },
      ] as const)('fails and is undone for a changed $name that is private', async ({ kind, captured }) => {
        const { restore } = await prepare({
          kind, captured, live: 0o640, edit: (entry) => Object.assign(entry, { uid: SERVICE + 1, gid: SERVICE + 1 }),
        });
        const giveTo = await simulateOwners(isOwn);
        await giveTo(SERVICE, SERVICE);

        await expect(restore()).rejects.toMatchObject({ code: 'RESTORE_CHMOD_FAILED', message: expect.stringContaining(`"${FILE}"`) });
        expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe('newer\n');
        expect(await accessNow()).toEqual({ mode: '640', uid: SERVICE, gid: SERVICE });
      });

      it.each([
        { kind: 'config', live: 0o644, restored: '644' },
        { kind: 'env_file', live: 0o644, restored: '644' },
        { kind: 'env_file', live: 0o664, restored: '644' },
      ] as const)('goes on for a changed $kind that everyone can read, without write access for another group ($restored)', async ({ kind, live, restored }) => {
        const { generationId, restore } = await prepare({ kind, captured: 0o644, live });
        const giveTo = await simulateOwners(isOwn);
        await giveTo(SERVICE, SERVICE);

        await restore();
        expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe('captured\n');
        expect(await accessNow()).toEqual({ mode: restored, uid: user, gid: group });

        await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
        expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe('newer\n');
        expect((await accessNow()).mode).toBe(kind === 'config' ? octal(live) : restored);
      });

      it.each([
        { captured: 0o644, outcome: 'comes back' },
        { captured: 0o640, outcome: 'fails the rollback' },
      ])('a deleted file of another user that had mode $captured $outcome', async ({ captured, outcome }) => {
        const { restore } = await prepare({
          kind: 'env_file', captured, live: null, edit: (entry) => Object.assign(entry, { uid: SERVICE, gid: SERVICE }),
        });
        await simulateOwners(isOwn);
        if (outcome === 'comes back') {
          await restore();
          expect(await accessNow()).toEqual({ mode: '644', uid: user, gid: group });
        } else {
          await expect(restore()).rejects.toMatchObject({ code: 'RESTORE_CHMOD_FAILED' });
          await expect(fsp.access(inStack(FILE))).rejects.toMatchObject({ code: 'ENOENT' });
        }
      });

      it.each([
        { way: 'left in place', kind: 'config', content: 'captured\n' },
        { way: 'replaced', kind: 'env_file', content: 'newer\n' },
      ] as const)('closes a file that is $way and that everyone can read, and the undo opens it to everyone again', async ({ kind, content }) => {
        const { generationId, restore } = await prepare({ kind, content, captured: 0o600, live: 0o644 });
        const giveTo = await simulateOwners(isOwn);
        await giveTo(user, SERVICE);
        await restore();
        expect(await accessNow()).toEqual({ mode: '600', uid: user, gid: group });
        await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
        expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe(content);
        expect((await accessNow()).mode).toBe('644');
      });

      it('gives a changed file back that a service mounts and that everyone could read', async () => {
        const { restore } = await prepare({ captured: 0o644, live: 0o640, edit: ofRoot });
        const giveTo = await simulateOwners(isOwn);
        await giveTo(SERVICE, SERVICE);
        await restore();
        expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe('captured\n');
        expect(await accessNow()).toEqual({ mode: '644', uid: user, gid: group });
      });

      describe.each(['config', 'env_file'] as const)('with an unchanged %s', (kind) => {
        it.each([
          { name: 'belongs to a service', live: 0o640, uid: SERVICE },
          { name: 'belongs to Sencho, in the group of a service', live: 0o640, uid: user },
          { name: 'belongs to a service and has more permissions', live: 0o664, uid: SERVICE },
        ])('leaves it alone when everyone could read it and it $name now', async ({ live, uid }) => {
          const { generationId, restore } = await prepare({ kind, content: 'captured\n', captured: 0o644, live, edit: ofRoot });
          const giveTo = await simulateOwners(isOwn);
          await giveTo(uid, SERVICE);
          const before = await inode();
          await restore();
          expect(await accessNow()).toEqual({ mode: octal(live), uid, gid: SERVICE });
          expect(await inode()).toBe(before);
          await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
          expect(await accessNow()).toEqual({ mode: octal(live), uid, gid: SERVICE });
        });

        it('leaves it alone when the captured owner is Sencho and the system refuses to take it back', async () => {
          const { restore } = await prepare({ kind, content: 'captured\n', captured: 0o644, live: 0o664 });
          const giveTo = await simulateOwners();
          await giveTo(SERVICE, SERVICE);
          const handle = await fileHandlePrototype();
          const refused = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
          vi.spyOn(handle, 'chmod').mockRejectedValue(refused);
          await restore();
          expect(await accessNow()).toEqual({ mode: '664', uid: SERVICE, gid: SERVICE });
        });

        it.each([0o2660, 0o2640, 0o2770].map((mode) => ({ mode, name: octal(mode) })))('does not touch it when it has mode $name since the capture', async ({ mode }) => {
          const { restore } = await prepare({
            kind, content: 'captured\n', captured: mode, live: mode, edit: (entry) => Object.assign(entry, { uid: SERVICE, gid: group }),
          });
          const giveTo = await simulateOwners(isOwn);
          await giveTo(SERVICE, group);
          const chmod = vi.spyOn(await fileHandlePrototype(), 'chmod')
            .mockRejectedValue(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
          const before = await inode();
          await restore();
          chmod.mockRestore();
          const { mode: now, uid, gid } = await fsp.stat(inStack(FILE));
          expect([octal(now & 0o7777), uid, gid, await inode()]).toEqual([octal(mode), SERVICE, group, before]);
        });

        it('leaves it alone in a folder that Sencho cannot write to', async () => {
          const { restore } = await prepare({ kind, content: 'captured\n', captured: 0o644, live: 0o640, edit: ofRoot });
          const giveTo = await simulateOwners(isOwn);
          await giveTo(SERVICE, SERVICE);
          const { open } = fsp;
          vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof open>) => {
            if (String(args[0]).includes(`${FILE}.sencho-tmp-`)) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
            return open(...args);
          }) as typeof open);
          await restore();
          expect(await accessNow()).toEqual({ mode: '640', uid: SERVICE, gid: SERVICE });
        });

        it('writes it when it disappears during the restore', async () => {
          const { restore } = await prepare({ kind, content: 'captured\n', captured: 0o644, live: 0o640, edit: ofRoot });
          const giveTo = await simulateOwners(isOwn);
          await giveTo(SERVICE, SERVICE);
          const { writeFile } = fsp;
          vi.spyOn(fsp, 'writeFile').mockImplementation(async (...args) => {
            await writeFile(...args);
            if (String(args[0]).endsWith('restore-intent.json')) await fsp.rm(inStack(FILE));
          });
          await restore();
          expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe('captured\n');
          expect(await accessNow()).toEqual({ mode: '644', uid: user, gid: group });
        });

        it('fails when not everyone could read it', async () => {
          const { restore } = await prepare({ kind, content: 'captured\n', captured: 0o640, live: 0o640, edit: ofRoot });
          const giveTo = await simulateOwners(isOwn);
          await giveTo(SERVICE, SERVICE);
          await expect(restore()).rejects.toMatchObject({ code: 'RESTORE_CHMOD_FAILED' });
          expect(await accessNow()).toEqual({ mode: '640', uid: SERVICE, gid: SERVICE });
        });
      });

      it('does not put a special bit on a file that the undo cannot give back', async () => {
        const { generationId, restore } = await prepare({ kind: 'env_file', captured: 0o644, live: 0o4644 });
        const allowed = { all: true };
        const giveTo = await simulateOwners((uid, gid) => allowed.all || (uid === user && gid === group));
        await giveTo(SERVICE, group);
        await restore();
        allowed.all = false;
        await put(FILE, 'changed\n', 0o644);
        await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
        expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe('newer\n');
        expect(octal((await fsp.stat(inStack(FILE))).mode & 0o7777)).toBe('644');
      });

      it('goes on for a file that is not sensitive', async () => {
        const { restore } = await prepare({ kind: 'other', sensitivity: 'low', captured: 0o644, live: 0o644 });
        const giveTo = await simulateOwners(isOwn);
        await giveTo(SERVICE, SERVICE);
        await restore();
        expect(await fsp.readFile(inStack(FILE), 'utf8')).toBe('captured\n');
      });

      it.each(['config', 'env_file'] as const)('does not touch a %s that has the right content, owner and permissions', async (kind) => {
        const { generationId, restore } = await prepare({ kind, content: 'captured\n', captured: 0o644, live: 0o640 });
        const giveTo = await simulateOwners(isOwn);
        await giveTo(SERVICE, SERVICE);
        const before = await inode();

        await restore();
        await RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
        expect(await accessNow()).toEqual({ mode: '640', uid: SERVICE, gid: SERVICE });
        expect(await inode()).toBe(before);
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

describe.skipIf(process.platform === 'win32')('a folder that a rollback makes again', () => {
  const SECRET = 'd1/sub/s.txt';
  const folderMode = async (rel: string) => octal((await fsp.stat(inStack(rel))).mode & 0o7777);
  const isThere = (rel: string) => fsp.access(inStack(rel)).then(() => true, () => false);

  interface Folders {
    kind?: RollbackEntryKind;
    sensitivity?: InputSensitivity;
    d1?: number;
    sub?: number;
    /** The permissions of the file. */
    file?: number;
    edit?: (manifest: RollbackGenerationManifest) => void;
  }

  async function capture({ kind = 'secret', sensitivity = 'high', d1 = 0o700, sub = 0o755, file = 0o644, edit }: Folders = {}) {
    const inv = inventory(kind, sensitivity, SECRET);
    await put(SECRET, 'captured\n', file);
    await fsp.chmod(inStack('d1'), d1);
    await fsp.chmod(inStack('d1/sub'), sub);
    const generationId = randomUUID();
    await RollbackGenerationStore.captureGeneration({
      nodeId: 1, stackName: STACK, generationId, inventory: inv, operationKind: 'deployment',
    });
    if (edit) {
      const manifestPath = path.join(RollbackGenerationStore.getGenerationDir(1, STACK, generationId), 'generation.json');
      const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
      edit(manifest);
      await fsp.writeFile(manifestPath, JSON.stringify(manifest));
    }
    const restore = async () => RollbackGenerationStore.restoreGeneration(1, STACK, generationId, [], undefined, false, false, [], [], {
      mounted: await MountedFiles.current(1, STACK, inv),
    });
    const undo = () => RollbackGenerationStore.reconcileInterruptedRestore(1, STACK, generationId);
    return { restore, undo };
  }
  const dropFolder = () => fsp.rm(inStack('d1'), { recursive: true });
  const unrecorded = (manifest: RollbackGenerationManifest) => { delete manifest.folders; };

  /** What the folders let others do each time a file is written in them, its temporary copy included. */
  function watchWrites(): string[] {
    const seen: string[] = [];
    const { open } = fsp;
    vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof open>) => {
      if (String(args[0]).includes('s.txt.sencho-tmp-')) seen.push(`${await folderMode('d1')} ${await folderMode('d1/sub')}`);
      return open(...args);
    }) as typeof open);
    return seen;
  }

  it.each([
    { kind: 'secret', sensitivity: 'high', d1: 0o700, sub: 0o755 },
    { kind: 'env_file', sensitivity: 'medium', d1: 0o750, sub: 0o711 },
    { kind: 'config', sensitivity: 'high', d1: 0o2755, sub: 0o700 },
    { kind: 'other', sensitivity: 'low', d1: 0o700, sub: 0o755 },
  ] as const)('has its captured permissions for a $kind, and is private until then', async ({ d1, sub, ...file }) => {
    const { restore, undo } = await capture({ ...file, d1, sub });
    await dropFolder();
    const seen = watchWrites();

    await restore();
    expect(seen).toEqual(['700 700']);
    expect([await folderMode('d1'), await folderMode('d1/sub')]).toEqual([octal(d1), octal(sub)]);
    expect([await fsp.readFile(inStack(SECRET), 'utf8'), octal(await modeOf(inStack(SECRET)))]).toEqual(['captured\n', '644']);

    await undo();
    expect(await isThere('d1')).toBe(false);
  });

  it.skipIf(otherGroup === undefined)('has its captured group', async () => {
    await put(SECRET, '', 0o644);
    await fsp.chown(inStack('d1'), process.getuid?.() ?? 0, otherGroup ?? 0);
    const { restore } = await capture({ d1: 0o750 });
    await dropFolder();
    await restore();
    expect([await folderMode('d1'), (await fsp.stat(inStack('d1'))).gid]).toEqual(['750', otherGroup]);
  });

  /** Makes the folders again in the way Docker makes a missing mount source. */
  const makeOpenFolders = async () => {
    for (const rel of ['d1', 'd1/sub']) {
      await fsp.mkdir(inStack(rel), { recursive: true });
      await fsp.chmod(inStack(rel), 0o755);
    }
  };
  const secretNow = async () => [await fsp.readFile(inStack(SECRET), 'utf8'), octal((await fsp.stat(inStack(SECRET))).mode & 0o7777)];

  describe('when the recovery point has no record of it', () => {
    it.each([
      { sensitivity: 'high', kind: 'secret', file: 0o644, restored: '600' },
      { sensitivity: 'medium', kind: 'env_file', file: 0o640, restored: '600' },
      { sensitivity: 'high', kind: 'config', file: 0o400, restored: '600' },
      { sensitivity: 'low', kind: 'other', file: 0o644, restored: '644' },
    ] as const)('has the usual permissions, and a file of $sensitivity sensitivity in it has $restored', async ({ restored, ...options }) => {
      const { restore, undo } = await capture({ ...options, edit: unrecorded });
      await dropFolder();
      const umask = process.umask(0o022);
      try {
        await restore();
      } finally {
        process.umask(umask);
      }
      expect([await folderMode('d1'), await folderMode('d1/sub')]).toEqual(['755', '755']);
      expect(await secretNow()).toEqual(['captured\n', restored]);
      await undo();
      expect(await isThere('d1')).toBe(false);
    });

    it('gives a deleted secret back owner-only when the folder is there again', async () => {
      const { restore } = await capture({ edit: unrecorded });
      await dropFolder();
      await makeOpenFolders();
      await restore();
      expect(await secretNow()).toEqual(['captured\n', '600']);
    });

    it('keeps the permissions of a secret that is still there', async () => {
      const { restore } = await capture({ edit: unrecorded });
      await put(SECRET, 'newer\n', 0o644);
      await restore();
      expect(await secretNow()).toEqual(['captured\n', '644']);
    });
  });

  describe('when a deleted secret comes back to a folder that is there', () => {
    it.each([
      { why: 'the folder was private and is open now', d1: 0o700, restored: '600' },
      { why: 'so was the folder in it', d1: 0o755, sub: 0o700, restored: '600' },
      { why: 'its group could pass', d1: 0o750, restored: '640' },
      { why: 'its group could pass and read it', d1: 0o750, file: 0o640, restored: '640' },
      { why: 'the group could pass one folder only', d1: 0o750, sub: 0o700, file: 0o640, restored: '600' },
      { why: 'everyone could pass', d1: 0o711, restored: '644' },
      { why: 'the file is not a secret', d1: 0o700, sensitivity: 'low', kind: 'other', restored: '644' },
    ] as const)('gives it $restored when $why', async ({ why: _why, restored, ...options }) => {
      const { restore } = await capture(options);
      await dropFolder();
      await makeOpenFolders();
      await restore();
      expect(await secretNow()).toEqual(['captured\n', restored]);
      expect(await folderMode('d1')).toBe('755');
    });

    it('keeps its permissions when the folder is as it was', async () => {
      const { restore } = await capture({ d1: 0o700 });
      await fsp.rm(inStack(SECRET));
      await restore();
      expect(await secretNow()).toEqual(['captured\n', '644']);
    });

    it('keeps its permissions when the rollback makes the folder that kept others out', async () => {
      const { restore } = await capture({ d1: 0o755, sub: 0o700 });
      await fsp.rm(inStack('d1/sub'), { recursive: true });
      await restore();
      expect([...await secretNow(), await folderMode('d1/sub')]).toEqual(['captured\n', '644', '700']);
    });

    it.skipIf(otherGroup === undefined)('takes it from a group that could not pass', async () => {
      await put(SECRET, '', 0o640);
      await fsp.chown(inStack(SECRET), process.getuid?.() ?? 0, otherGroup ?? 0);
      const { restore } = await capture({ d1: 0o750, file: 0o640 });
      await dropFolder();
      await makeOpenFolders();
      await restore();
      expect(await secretNow()).toEqual(['captured\n', '600']);
    });

    it('closes it when a link is in the place of the folder', async () => {
      const { restore } = await capture({ d1: 0o700 });
      await dropFolder();
      await fsp.mkdir(inStack('open', 'sub'), { recursive: true });
      await fsp.symlink('open', inStack('d1'));
      await restore();
      expect(await secretNow()).toEqual(['captured\n', '600']);
    });

    it.each(['a folder', 'the same link', 'the same link to a folder that was made again'])('closes it when the folder was a link and is %s now', async (now) => {
      await put('real/sub/s.txt', '', 0o644);
      await fsp.symlink('real', inStack('d1'));
      const { restore } = await capture({ d1: 0o700 });
      await fsp.rm(inStack(SECRET));
      if (now === 'a folder') {
        await fsp.rm(inStack('d1'));
        await makeOpenFolders();
      }
      if (now.endsWith('made again')) {
        await fsp.rm(inStack('real'), { recursive: true });
        await fsp.mkdir(inStack('real', 'sub'), { recursive: true });
      }
      await restore();
      expect(await secretNow()).toEqual(['captured\n', '600']);
    });
  });

  describe('when a secret is still there and its folder was opened', () => {
    async function openFolder(options: Folders = {}) {
      const captured = await capture(options);
      await fsp.chmod(inStack('d1'), 0o755);
      return captured;
    }

    it.each([
      { state: 'changed', kind: 'secret', content: 'newer\n' },
      { state: 'changed', kind: 'env_file', content: 'newer\n' },
      { state: 'unchanged', kind: 'secret', content: 'captured\n' },
    ] as const)('gives a $state $kind back without the access that the folder kept from others', async ({ kind, content }) => {
      const { restore, undo } = await openFolder({ kind });
      await put(SECRET, content, 0o664);
      await restore();
      expect(await secretNow()).toEqual(['captured\n', '600']);
      await undo();
      expect(await secretNow()).toEqual([content, '664']);
    });

    it.skipIf(otherGroup === undefined)('does not open a secret to everyone that was given to a group', async () => {
      const { restore } = await openFolder();
      await put(SECRET, 'newer\n', 0o640);
      await fsp.chown(inStack(SECRET), process.getuid?.() ?? 0, otherGroup ?? 0);
      await restore();
      expect(await secretNow()).toEqual(['captured\n', '600']);
      expect((await fsp.stat(inStack(SECRET))).gid).toBe(process.getgid?.());
    });

    it.each([
      { why: 'its permissions are the captured ones', live: 0o644, restored: '644' },
      { why: 'it was only closed since', live: 0o640, restored: '640' },
      { why: 'the recovery point has no record of the folder', live: 0o664, edit: unrecorded, restored: '644' },
      { why: 'everyone could open the folder', d1: 0o711, live: 0o664, restored: '644' },
    ])('gives it $restored when $why', async ({ why: _why, live, restored, ...options }) => {
      const { restore } = await openFolder(options);
      await put(SECRET, 'newer\n', live);
      await restore();
      expect(await secretNow()).toEqual(['captured\n', restored]);
    });

    it('gives it the captured permissions when its folder is a link', async () => {
      await put('real/sub/s.txt', '', 0o644);
      await fsp.symlink('real', inStack('d1'));
      const { restore } = await capture({ d1: 0o700 });
      await put(SECRET, 'newer\n', 0o664);
      await restore();
      expect(await secretNow()).toEqual(['captured\n', '644']);
    });
  });

  describe('when Sencho cannot give a deleted secret back to its owner', () => {
    it.each([
      { point: 'without folder records', edit: unrecorded },
      { point: 'with folder records', edit: () => undefined },
    ])('closes it when everyone could read it, and refuses otherwise ($point)', async ({ edit }) => {
      const ofAnotherUser = (manifest: RollbackGenerationManifest) => {
        edit(manifest);
        Object.assign(manifest.entries.find((entry) => entry.relativePath === SECRET)!, { uid: 54321, gid: 54321 });
      };
      vi.spyOn(await fileHandlePrototype(), 'chown').mockRejectedValue(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
      for (const file of [0o644, 0o640, 0o600]) {
        const { restore } = await capture({ file, edit: ofAnotherUser });
        await dropFolder();
        await makeOpenFolders();
        if (file === 0o644) {
          await restore();
          expect(await secretNow()).toEqual(['captured\n', '600']);
        } else {
          await expect(restore()).rejects.toMatchObject({ code: 'RESTORE_CHMOD_FAILED' });
          expect(await isThere(SECRET)).toBe(false);
        }
      }
    });
  });

  it('is not needed for a deleted secret directly in the stack folder, which keeps its permissions', async () => {
    const { genDir, restore } = await prepare({ captured: 0o644, live: null });
    const manifestPath = path.join(genDir, 'generation.json');
    const { folders, ...older } = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    expect(folders).toEqual([]);
    await restore();
    expect(octal(await modeOf(inStack(FILE)))).toBe('644');

    await fsp.rm(inStack(FILE));
    await fsp.writeFile(manifestPath, JSON.stringify(older));
    await restore();
    expect(octal(await modeOf(inStack(FILE)))).toBe('644');
  });

  it('may be gone with a file that was left in place, and the undo still puts the other files back', async () => {
    const { restore, undo } = await capture();
    await put('compose.yaml', 'services: {} # newer\n', 0o644);
    await restore();
    await dropFolder();
    await undo();
    expect(await fsp.readFile(inStack('compose.yaml'), 'utf8')).toBe('services: {} # newer\n');
    expect(await isThere('d1')).toBe(false);
  });

  it('is removed when the rollback fails', async () => {
    const { restore } = await capture();
    await dropFolder();
    await put('compose.yaml', 'services: {} # newer\n', 0o644);
    const seen = watchWrites();
    const { rename } = fsp;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('compose.yaml.sencho-tmp-') && await isThere('d1')) throw new Error('disk full');
      return rename(from, to);
    });
    await expect(restore()).rejects.toThrow('disk full');
    expect(seen).toEqual(['700 700']);
    expect(await isThere('d1')).toBe(false);
  });

  it('stays when something else is in it by the time of the undo', async () => {
    const { restore, undo } = await capture();
    await dropFolder();
    await restore();
    await put('d1/mine.txt', 'mine\n', 0o644);
    await undo();
    expect([await isThere(SECRET), await isThere('d1/mine.txt'), await folderMode('d1')]).toEqual([false, true, '700']);
  });

  it.each(['secret', 'env_file'] as const)('has the permissions from before the rollback when the undo makes it for a %s', async (kind) => {
    const { restore, undo } = await capture({ kind, d1: 0o755 });
    await put(SECRET, 'newer\n', 0o644);
    await fsp.chmod(inStack('d1'), 0o710);
    await restore();
    await dropFolder();

    await undo();
    expect([await folderMode('d1'), await folderMode('d1/sub')]).toEqual(['710', '755']);
    expect(await fsp.readFile(inStack(SECRET), 'utf8')).toBe('newer\n');
  });

  it('changes nothing about another folder that is in its place', async () => {
    const { restore } = await capture({ d1: 0o755 });
    await dropFolder();
    await fsp.mkdir(inStack('other', 'sub'), { recursive: true });
    await fsp.chmod(inStack('other', 'sub'), 0o700);
    const { rename } = fsp;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      if (!String(to).endsWith(SECRET)) return;
      await rename(inStack('d1'), inStack('moved'));
      await fsp.symlink('other', inStack('d1'));
    });
    await restore();
    expect(await folderMode('other/sub')).toBe('700');
  });

  describe('above the file that a link led to', () => {
    const LINK = 's.txt';
    async function captureLink(sensitivity: InputSensitivity) {
      const inv = inventory(sensitivity === 'low' ? 'other' : 'secret', sensitivity, LINK);
      await put('private/s.txt', 'captured\n', 0o644);
      await fsp.chmod(inStack('private'), 0o700);
      await fsp.symlink('private/s.txt', inStack(LINK));
      const generationId = randomUUID();
      await RollbackGenerationStore.captureGeneration({
        nodeId: 1, stackName: STACK, generationId, inventory: inv, operationKind: 'deployment',
      });
      const restore = async () => RollbackGenerationStore.restoreGeneration(1, STACK, generationId, [], undefined, false, false, [], [], {
        mounted: await MountedFiles.current(1, STACK, inv),
      });
      return { restore, manifestPath: path.join(RollbackGenerationStore.getGenerationDir(1, STACK, generationId), 'generation.json') };
    }

    it.each([
      { sensitivity: 'high' as const, gone: [LINK, 'private'], mode: '600' },
      { sensitivity: 'high' as const, gone: [LINK], mode: '600' },
      { sensitivity: 'low' as const, gone: [LINK, 'private'], mode: '644' },
    ])('gives a $sensitivity sensitivity file in the place of the link $mode when $gone are gone', async ({ sensitivity, gone, mode }) => {
      const { restore } = await captureLink(sensitivity);
      for (const rel of gone) await fsp.rm(inStack(rel), { recursive: true });
      await restore();
      expect((await fsp.lstat(inStack(LINK))).isFile()).toBe(true);
      expect(await fsp.readFile(inStack(LINK), 'utf8')).toBe('captured\n');
      expect(octal(await modeOf(inStack(LINK)))).toBe(mode);
    });

    it('closes a secret that everyone could read when Sencho cannot give it back to its owner', async () => {
      const { restore, manifestPath } = await captureLink('high');
      const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
      Object.assign(manifest.entries.find((entry: RollbackGenerationEntry) => entry.relativePath === LINK), { uid: 54321, gid: 54321 });
      await fsp.writeFile(manifestPath, JSON.stringify(manifest));
      vi.spyOn(await fileHandlePrototype(), 'chown').mockRejectedValue(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
      await fsp.rm(inStack(LINK));
      await restore();
      expect([await fsp.readFile(inStack(LINK), 'utf8'), octal(await modeOf(inStack(LINK)))]).toEqual(['captured\n', '600']);
    });

    it('keeps the permissions of the file when the link is still there', async () => {
      const { restore } = await captureLink('high');
      await put('private/s.txt', 'newer\n', 0o644);
      await restore();
      expect((await fsp.lstat(inStack(LINK))).isSymbolicLink()).toBe(true);
      expect(octal(await modeOf(inStack('private/s.txt')))).toBe('644');
    });
  });

  it('leaves a folder that is there as it is', async () => {
    const { restore, undo } = await capture({ d1: 0o700 });
    await put(SECRET, 'newer\n', 0o644);
    await fsp.chmod(inStack('d1'), 0o755);
    await restore();
    expect(await folderMode('d1')).toBe('755');
    await undo();
    expect(await folderMode('d1')).toBe('755');
  });

  it('is not made from a damaged record', async () => {
    const { restore } = await capture({ edit: (manifest) => { manifest.folders![0].mode = -1; } });
    await dropFolder();
    await expect(restore()).rejects.toThrow('malformed folders');
    expect(await isThere('d1')).toBe(false);
  });

  it('has no record of a link, whose own permissions say nothing', async () => {
    await put('real/s.txt', 'x', 0o644);
    await fsp.symlink('real', inStack('linked'));
    const { found, missing } = await lookAtFolders(inStack(), ['linked/s.txt', 'gone/s.txt']);
    expect([found.map((folder) => folder.relativePath), missing]).toEqual([[], ['gone']]);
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
