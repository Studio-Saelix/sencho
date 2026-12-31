/**
 * What becomes of the containers that still write to a kept file after a
 * rollback that did not go through. Real files in a temporary folder; only
 * Docker's answers come from the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'os';
import path from 'path';
import { promises as fsp } from 'fs';

const docker = vi.hoisted(() => ({
  listRunningMounts: vi.fn(),
  listProjectMembers: vi.fn(),
  getContainerRun: vi.fn(),
  restartContainer: vi.fn(),
}));
const state = vi.hoisted(() => ({ composeDir: '' }));

vi.mock('../services/NodeRegistry', () => ({
  NodeRegistry: { getInstance: () => ({ getComposeDir: () => state.composeDir, getDefaultNodeId: () => 1 }) },
}));
vi.mock('../services/DockerController', () => ({ default: { getInstance: () => docker } }));

import { keptFilesNote, keptFilesNoteIn } from '../helpers/keptFilesNote';
import { rollbackErrorNote } from '../helpers/rollbackNote';
import { releaseKeptFiles } from '../services/keptFileUse';

const STACK = 'app';
const REPLACED = 'rollback-kept/20260114T093012Z/data/app.db';
const UNDONE = 'rollback-kept/20260114T093012Z-undone/data/app.db';
const [RESTORED_AT, UNDONE_AT] = [1_000_000, 1_060_000];
const [WEB, SIDE, JOB] = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
const short = (id: string) => id.slice(0, 12);

interface Container { id: string; source?: string; writable?: boolean; own?: boolean; startedAt?: number; joins?: string[] }

/** `source` is relative to the stack folder; `own` is false for a job and for another stack. */
function running(...containers: Container[]): void {
  docker.listRunningMounts.mockResolvedValue(containers.map(({ id, source, writable = true }) => ({
    id, binds: source === undefined ? [] : [{ source: path.join(state.composeDir, STACK, source), writable }],
  })));
  docker.listProjectMembers.mockResolvedValue(containers.map(({ id, own = true }) => ({ id, own, live: true })));
  docker.getContainerRun.mockImplementation(async (id: string) => {
    const { startedAt = RESTORED_AT + 30_000, joins = [] } = containers.find((container) => container.id === id)!;
    return { restarts: 0, running: true, endedWell: false, startedAt, joins };
  });
}
const release = async (kept: string[]) => keptFilesNote(kept, await releaseKeptFiles(1, STACK, kept, RESTORED_AT, UNDONE_AT));
const restarted = () => docker.restartContainer.mock.calls.map(([id]) => id);

beforeEach(async () => {
  state.composeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kept-use-'));
  await fsp.mkdir(path.join(state.composeDir, STACK, 'data'), { recursive: true });
  await fsp.writeFile(path.join(state.composeDir, STACK, 'data', 'app.db'), 'original');
  docker.restartContainer.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fsp.rm(state.composeDir, { recursive: true, force: true });
});

describe('releaseKeptFiles', () => {
  it.each([
    ['mounts the file', 'data/app.db'],
    ['mounts the folder of the file', 'data'],
  ])('restarts a container that was started on the restored file and %s', async (_what, source) => {
    running({ id: WEB, source });

    const note = await release([UNDONE]);

    expect(restarted()).toEqual([WEB]);
    expect(note).toContain(`"${UNDONE}"`);
    expect(note).toContain('were restarted');
    expect(note).not.toContain('content that the rollback replaced');
  });

  it.each<[string, Partial<Container>, string]>([
    ['was started before the restore, and so has the original file', { startedAt: RESTORED_AT - 60_000 }, UNDONE],
    ['was started after the undo', { startedAt: UNDONE_AT + 60_000 }, UNDONE],
    ['was started on the restored file, which was not moved', {}, REPLACED],
    ['cannot write to the file', { writable: false }, UNDONE],
    ['mounts another file', { source: 'data/other.db' }, UNDONE],
  ])('leaves a container alone that %s', async (_what, container, kept) => {
    running({ id: WEB, source: 'data/app.db', ...container });

    expect(await release([kept])).toBe(keptFilesNote([kept]));
    expect(restarted()).toEqual([]);
  });

  it('restarts a container that still writes to the replaced file because nothing was undone', async () => {
    running({ id: WEB, source: 'data/app.db', startedAt: RESTORED_AT - 60_000 });

    expect(await release([REPLACED])).toContain('were restarted');
    expect(restarted()).toEqual([WEB]);
  });

  it('restarts a container that shares the network of a restarted one, after it', async () => {
    running({ id: SIDE, joins: [WEB] }, { id: WEB, source: 'data/app.db' });

    await release([UNDONE]);

    expect(restarted()).toEqual([WEB, SIDE]);
  });

  it('does not restart one with a missing file for the network of another', async () => {
    await fsp.rm(path.join(state.composeDir, STACK, 'data', 'app.db'));
    const other = 'rollback-kept/20260114T093012Z-undone/data/log';
    await fsp.writeFile(path.join(state.composeDir, STACK, 'data', 'log'), '');
    running({ id: SIDE, source: 'data/app.db', joins: [WEB] }, { id: WEB, source: 'data/log' });

    expect(await release([UNDONE, other])).toContain(`still write to the kept files (container ids: ${short(SIDE)})`);
    expect(restarted()).toEqual([WEB]);
  });

  it('does not run a job again, and says that it still writes to the kept file', async () => {
    running({ id: WEB, source: 'data/app.db' }, { id: JOB, source: 'data/app.db', own: false });

    const note = await release([UNDONE]);

    expect(restarted()).toEqual([WEB]);
    expect(note).toContain(`still write to the kept files (container ids: ${short(JOB)}), so do not delete these files`);
  });

  it('leaves a container running when the file it mounts is missing now', async () => {
    await fsp.rm(path.join(state.composeDir, STACK, 'data', 'app.db'));
    running({ id: WEB, source: 'data/app.db' });

    expect(await release([UNDONE])).toContain(`(container ids: ${short(WEB)}), so do not delete`);
    expect(restarted()).toEqual([]);
  });

  it.each([
    ['still runs', true, 'still write to the kept files'],
    ['is stopped', false, 'did not start again and are stopped'],
  ])('says so when the restart fails and the container %s', async (_what, isRunning, text) => {
    running({ id: WEB, source: 'data/app.db' });
    docker.restartContainer.mockImplementation(async () => {
      const before = await docker.getContainerRun(WEB);
      docker.getContainerRun.mockResolvedValue({ ...before, running: isRunning });
      throw new Error('refused');
    });

    const note = await release([UNDONE]);

    expect(note).toContain(text);
    expect(note).toContain(`(container ids: ${short(WEB)})`);
    expect(note).not.toContain('were restarted');
  });

  it('warns against deleting the files when Docker does not answer', async () => {
    docker.listRunningMounts.mockRejectedValue(new Error('connect ECONNREFUSED'));

    expect(await release([UNDONE])).toContain('could not check whether running containers still write to the kept files, so do not delete');
  });
});

describe('the note about kept files', () => {
  const use = { restarted: true, stopped: [WEB], writing: [SIDE, JOB], unchecked: true };

  it('is repeated whole from the answer of another node, and nothing after it', () => {
    const note = keptFilesNote([REPLACED, UNDONE], use);

    expect(keptFilesNoteIn(`Rollback failed. ${note} secret=1`)).toBe(note);
  });

  it('stays in the reason of an automatic rollback that failed', () => {
    const note = keptFilesNote([UNDONE], { ...use, unchecked: false });
    const error = Object.assign(new Error(`Recovery health probe failed. ${note}`), { code: 'RECOVERY_PROBE_FAILED' });

    expect(rollbackErrorNote(error)).toContain(note);
  });
});
