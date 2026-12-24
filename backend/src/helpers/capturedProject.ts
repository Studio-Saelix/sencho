import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { sweepTempDirs } from './digestPinTempDir';
import { isPathWithinBase } from '../utils/validation';

export const CAPTURED_PROJECT_TEMP_PREFIX = 'sencho-captured-project-';

/** A rollback point's project files, laid out so Compose reads what the rollback would read. */
export interface CapturedProject {
  /** The private folder that stands in for the stack folder. */
  dir: string;
  /** Refuse when a file Compose reads is the live copy of one the rollback replaces or removes. */
  assertInputs(paths: readonly string[]): Promise<void>;
  /**
   * Link the inputs Compose looked for that the point does not hold and the
   * live folder has, such as an `.env` added since. A rollback removes such a
   * file or keeps it, depending on what else the point recorded. True when
   * there was one, so a caller can see whether it makes a difference.
   */
  linkAddedInputs(): Promise<boolean>;
}

async function realPathOr(target: string, fallback: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    return fallback;
  }
}

/** The physical path of a target that may be missing, in part or whole. */
async function physicalPath(target: string): Promise<string> {
  const parent = path.dirname(target);
  if (parent === target) return target;
  return realPathOr(target, path.join(await physicalPath(parent), path.basename(target)));
}

/** The places a path stands for: its own, and where it leads when it is a link. */
async function placesOf(target: string): Promise<string[]> {
  return [path.join(await physicalPath(path.dirname(target)), path.basename(target)), await physicalPath(target)];
}

async function isPresent(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

/**
 * Lay a rollback point's files out in a private temporary folder, hand it to
 * `use`, and remove it.
 *
 * A project can read files outside its folder (`../common/base.yml`), which a
 * rollback uses as they are now. So the copy sits at the stack's own path
 * inside a mirror of the file system: each folder above it holds links to its
 * real neighbours, and a relative path that leaves the copy reaches the live
 * file, while one that comes back reaches the copy. Nothing is written outside
 * the mirror, and removing it removes the links, not what they point at.
 *
 * `liveInputs` are the stack-relative files the point could not hold. The
 * rollback leaves those in place and reads them, so they are linked too.
 * `changedPaths` names the stack-relative files the rollback may replace or
 * remove; it is asked only when Compose reaches into the live stack folder.
 */
export async function withCapturedProject<T>(
  liveStackDir: string,
  copyFiles: (dir: string) => Promise<void>,
  liveInputs: readonly string[],
  changedPaths: () => Promise<readonly string[]>,
  use: (project: CapturedProject) => Promise<T>,
): Promise<T> {
  // Compose resolves relative paths from the physical folder.
  const stackDir = await realPathOr(
    liveStackDir,
    path.join(await realPathOr(path.dirname(liveStackDir), path.dirname(liveStackDir)), path.basename(liveStackDir)),
  );
  const mirror = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), CAPTURED_PROJECT_TEMP_PREFIX)));
  try {
    const { root } = path.parse(stackDir);
    const segments = path.relative(root, stackDir).split(path.sep);
    const dir = path.join(mirror, ...segments);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await copyFiles(dir);
    for (const [depth, own] of segments.entries()) {
      const above = segments.slice(0, depth);
      const live = path.join(root, ...above);
      // A folder that cannot be listed has no links: an input there is then
      // missing, and the render fails instead of reading something else.
      for (const name of await fs.readdir(live).catch(() => [])) {
        if (name !== own) await fs.symlink(path.join(live, name), path.join(mirror, ...above, name));
      }
    }
    const links = liveInputs
      .map((rel) => ({ live: path.resolve(stackDir, rel), copy: path.resolve(dir, rel) }))
      .filter(({ live, copy }) => live.startsWith(stackDir + path.sep) && copy.startsWith(dir + path.sep));
    // Every folder exists before the first link does, so nothing is created
    // through a link to a live folder. An input that is a folder holding other
    // inputs is then already there, and those are linked one by one.
    for (const { copy } of links) await fs.mkdir(path.dirname(copy), { recursive: true, mode: 0o700 });
    for (const { live, copy } of links) {
      try {
        await fs.symlink(live, copy);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const inputs = new Set<string>();
    // Files added since are judged by the comparison `linkAddedInputs` allows.
    const compared = new Set<string>();
    let changed: Set<string> | undefined;
    const isChanged = async (place: string): Promise<boolean> => {
      if (!isPathWithinBase(place, stackDir) || compared.has(place)) return false;
      changed ??= new Set((await Promise.all(
        (await changedPaths()).map((rel) => placesOf(path.join(stackDir, rel))),
      )).flat());
      return changed.has(place);
    };
    return await use({
      dir,
      linkAddedInputs: async () => {
        let added = false;
        for (const copy of inputs) {
          if (!copy.startsWith(dir + path.sep) || await isPresent(copy)) continue;
          // Absent here and present live, so no folder above it is a link to a live one.
          const live = path.join(stackDir, path.relative(dir, copy));
          if (!await isPresent(live)) continue;
          await fs.mkdir(path.dirname(copy), { recursive: true, mode: 0o700 });
          await fs.symlink(live, copy);
          compared.add((await placesOf(live))[0]);
          added = true;
        }
        return added;
      },
      // An absolute path, or a link outside the stack that points back into it,
      // reaches the live folder. A file the rollback leaves alone is the one it
      // will read; any other there is still the version being replaced.
      assertInputs: async (paths) => {
        for (const input of paths) {
          inputs.add(input);
          for (const place of await placesOf(input)) {
            if (await isChanged(place)) {
              throw new Error('a captured file reads the stack folder by a path that still holds the current version');
            }
          }
        }
      },
    });
  } finally {
    await fs.rm(mirror, { recursive: true, force: true });
  }
}

/**
 * Remove captured projects a crashed process left behind. They can hold an env
 * file, so none that is older than this process is kept, however recent.
 */
export async function sweepOrphanedCapturedProjects(): Promise<void> {
  await sweepTempDirs(CAPTURED_PROJECT_TEMP_PREFIX, Date.now() - process.uptime() * 1000);
}
