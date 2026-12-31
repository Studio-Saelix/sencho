/**
 * Brings containers back to the file in the stack folder after a rollback that
 * did not go through.
 *
 * A container follows the file it was started with (see `keptFiles.ts`). When a
 * failed rollback moves that file into the folder for kept files, the container
 * goes on writing there, and loses sight of it at its next restart. Docker looks
 * the path up again at every start, so a restart is enough. It does not go
 * through Compose: the `up` that has just failed can fail again.
 */
import { promises as fsPromises } from 'fs';
import path from 'path';
import DockerController from './DockerController';
import { FileSystemService } from './FileSystemService';
import { originalPathOf } from './keptFiles';
import { pathsInStack } from './mountedFiles';
import { withoutNames } from './recoveryReplacedProject';
import { isUndoneFile, type KeptFileUse } from '../helpers/keptFilesNote';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';

type ContainerRun = NonNullable<Awaited<ReturnType<DockerController['getContainerRun']>>>;

/** Docker can run in a virtual machine whose clock is slightly off. A restart too many does no harm. */
const CLOCK_SLACK_MS = 1_000;

/** The real path, or null when nothing is there. */
const realPath = (target: string): Promise<string | null> => fsPromises.realpath(target).catch(() => null);

interface Writer {
  id: string;
  /** A file it mounts is missing now: Docker would make a folder in its place, and the container would not start. */
  lacksFile: boolean;
}

/** Whether a mount of `source` is the stack file at `rel` or a folder it is in; null when it is neither. */
async function mountOf(source: string, rel: string, stackName: string, root: string): Promise<'file' | 'folder' | null> {
  const file = path.resolve(root, rel);
  const realFile = await realPath(file) ?? file;
  for (const inStack of pathsInStack(source, stackName)) {
    const target = path.resolve(root, inStack);
    if (target !== root && !target.startsWith(root + path.sep)) continue;
    const real = await realPath(target) ?? target;
    if (target === file || real === realFile) return 'file';
    if (file.startsWith(target + path.sep) || realFile.startsWith(real + path.sep)) return 'folder';
  }
  return null;
}

/** The containers that can still write to one of the kept files. */
async function writersOf(
  docker: DockerController,
  stack: { name: string; root: string },
  kept: readonly string[],
  since: number | null,
  until: number,
): Promise<Writer[]> {
  const writers: Writer[] = [];
  for (const { id, binds } of await docker.listRunningMounts()) {
    const mounted: Array<{ file: string; isMissing: boolean }> = [];
    for (const file of kept) {
      const rel = originalPathOf(file);
      const mounts = await Promise.all(binds.filter(({ writable }) => writable).map(({ source }) => mountOf(source, rel, stack.name, stack.root)));
      if (mounts.every((mount) => mount === null)) continue;
      mounted.push({ file, isMissing: mounts.includes('file') && await realPath(path.resolve(stack.root, rel)) === null });
    }
    const run = mounted.length > 0 ? await docker.getContainerRun(id) : null;
    // One that waits for its next restart looks the path up again by itself.
    if (!run?.running) continue;
    // The restored file was in the stack folder from `since` to `until`, and the replaced one before that.
    const held = mounted.filter(({ file }) => (isUndoneFile(file)
      ? run.startedAt >= (since ?? 0) - CLOCK_SLACK_MS && run.startedAt <= until + CLOCK_SLACK_MS
      : since === null || run.startedAt < since + CLOCK_SLACK_MS));
    if (held.length > 0) writers.push({ id, lacksFile: held.some(({ isMissing }) => isMissing) });
  }
  return writers;
}

/** Restart one container. Answers what became of it when that failed. */
async function restart(docker: DockerController, id: string, before: number): Promise<'restarted' | 'stopped' | 'writing'> {
  try {
    await docker.restartContainer(id);
    return 'restarted';
  } catch (error) {
    console.error('[KeptFileUse] %s', sanitizeForLog(withoutNames('restart', { id }, error).message));
    const run = await docker.getContainerRun(id);
    if (!run?.running) return 'stopped';
    return run.startedAt === before ? 'writing' : 'restarted';
  }
}

/** Restart the containers, and those that share a namespace with one, which would lose it. */
async function restartAll(
  docker: DockerController,
  wanted: readonly string[],
  runs: ReadonlyMap<string, ContainerRun>,
): Promise<Array<{ id: string; outcome: 'restarted' | 'stopped' | 'writing' }>> {
  const all = new Set(wanted);
  for (const [id, { joins }] of runs) if (joins.some((other) => all.has(other))) all.add(id);
  const joining = (id: string): boolean => (runs.get(id)?.joins.length ?? 0) > 0;
  const outcomes: Array<{ id: string; outcome: 'restarted' | 'stopped' | 'writing' }> = [];
  for (const group of [[...all].filter((id) => !joining(id)), [...all].filter(joining)]) {
    outcomes.push(...await Promise.all(group.map(async (id) => (
      { id, outcome: await restart(docker, id, runs.get(id)?.startedAt ?? 0) }
    ))));
  }
  return outcomes;
}

/** Whether a running container of the stack was started at `since` or later. Also true when that cannot be told. */
export async function hasStartedSince(nodeId: number, stackName: string, since: number): Promise<boolean> {
  try {
    const docker = DockerController.getInstance(nodeId);
    const members = (await docker.listProjectMembers(stackName)).filter(({ own, live }) => own && live);
    const runs = await Promise.all(members.map(({ id }) => docker.getContainerRun(id)));
    return runs.some((run) => run !== null && run.startedAt >= since);
  } catch (error) {
    console.warn('[KeptFileUse] Could not read when the containers of "%s" were started: %s', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
    return true;
  }
}

/**
 * Restart this stack's containers that still write to one of the `kept` files.
 * The restored files were put in place at `since`, or at an unknown time when
 * that is null, and an undo moved them away at `until`. A container is left
 * running, and reported, when it is not one of the stack's services (a job, or
 * another stack) or when a file it mounts is missing now. Never throws.
 */
export async function releaseKeptFiles(
  nodeId: number,
  stackName: string,
  kept: readonly string[],
  since: number | null,
  until = Date.now(),
): Promise<KeptFileUse> {
  const use: KeptFileUse = { restarted: false, stopped: [], writing: [], unchecked: false };
  if (kept.length === 0) return use;
  try {
    const docker = DockerController.getInstance(nodeId);
    const base = path.resolve(FileSystemService.getInstance(nodeId).getBaseDir());
    const root = path.resolve(base, stackName);
    if (!root.startsWith(base + path.sep)) throw new Error('Invalid stack path');
    const writers = await writersOf(docker, { name: stackName, root }, kept, since, until);
    if (writers.length === 0) return use;

    const runs = new Map<string, ContainerRun>();
    for (const { id, own, live } of await docker.listProjectMembers(stackName)) {
      const run = own && live ? await docker.getContainerRun(id) : null;
      if (run?.running) runs.set(id, run);
    }
    const wanted: string[] = [];
    for (const { id, lacksFile } of writers) {
      if (runs.has(id) && !lacksFile) {
        wanted.push(id);
        continue;
      }
      use.writing.push(id);
      // It is not restarted for the sake of another one either.
      runs.delete(id);
    }
    for (const { id, outcome } of await restartAll(docker, wanted, runs)) {
      if (outcome === 'restarted') use.restarted = true;
      else use[outcome].push(id);
    }
  } catch (error) {
    console.error(
      '[KeptFileUse] Could not check which containers of "%s" still write to kept files: %s',
      sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
    use.unchecked = true;
  }
  return use;
}
