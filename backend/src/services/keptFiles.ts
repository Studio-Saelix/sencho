/**
 * Keeps the content a rollback replaces in a file that a service mounts.
 *
 * A container with a single-file bind mount follows the file it was started
 * with, not the path: after an atomic replace it goes on writing to the old
 * file, which no longer has a name. So the old file itself is kept, under a
 * second name (a hard link), and not a copy of its bytes. Every write up to the
 * moment the container stops is then in the kept file, it keeps its mode and
 * owner, and it needs no space.
 *
 * The kept files are in `rollback-kept/<time>/<path>` in the stack folder: links
 * do not cross filesystems, and a name beside the file could be loaded by a
 * service that reads a whole folder. Sencho never removes them.
 */
import { createHash } from 'crypto';
import { constants as fsConstants, promises as fsPromises, type Stats } from 'fs';
import path from 'path';
import { RollbackCopyError } from '../helpers/keptFilesNote';

export const KEPT_FILES_DIR = 'rollback-kept';

/** Whether a stack-relative path is in the folder with the kept files. */
export function isKeptFilePath(rel: string): boolean {
  return rel === KEPT_FILES_DIR || rel.startsWith(`${KEPT_FILES_DIR}/`);
}

/** Whether `name` is that of the folder one rollback, or the undo of one, keeps its files in. */
export function isKeptFolderName(name: string): boolean {
  return /^\d{8}T\d{6}Z(?:-\d+)?(?:-undone(?:-\d+)?)?$/.test(name);
}

/** Where one file is and may have been kept. Paths are relative to the real stack folder. */
export interface KeptFile {
  /** Where the file really is, every link followed. */
  place: string;
  /** In the folder for kept files, or beside the file when that is another filesystem or not a real folder. */
  candidates: string[];
}

function inside(root: string, rel: string): string {
  const base = path.resolve(root);
  const target = path.resolve(base, rel);
  if (!target.startsWith(base + path.sep)) {
    throw Object.assign(new Error('Path escapes stack root'), { code: 'INVALID_PATH' });
  }
  return target;
}

async function statOf(target: string): Promise<Stats | null> {
  try {
    return await fsPromises.lstat(target);
  } catch (e) {
    // ENOTDIR: a folder above it is a file now.
    if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return null;
    throw e;
  }
}

function isSameFile(a: Stats, b: Stats): boolean {
  return a.ino === b.ino && a.dev === b.dev;
}

/** Make one private folder that belongs to the owner of the folder it is in, when the process may set that. */
async function makeFolder(target: string): Promise<void> {
  await fsPromises.mkdir(target, { mode: 0o700 });
  const { uid, gid } = await fsPromises.stat(path.dirname(target));
  await fsPromises.chown(target, uid, gid).catch(() => undefined);
}

/** Make the folders above `rel` that are missing. A link in their place would lead the file somewhere else. */
async function makeParents(root: string, rel: string): Promise<void> {
  const parents: string[] = [];
  for (let dir = path.dirname(rel); dir !== '.'; dir = path.dirname(dir)) parents.unshift(dir);
  for (const dir of parents) {
    const target = inside(root, dir);
    try {
      await makeFolder(target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (!(await fsPromises.lstat(target)).isDirectory()) throw Object.assign(new Error(`"${dir}" is not a folder`), { code: 'ENOTDIR' });
    }
  }
}

function timeStamp(): string {
  return new Date().toISOString().replace(/[-:]|\.\d+/g, '');
}

/**
 * Make a new, empty folder for the files one rollback replaces, and answer its
 * path relative to `root`. `stack` is the stack folder when `root` is above it.
 */
export async function reserveKeptFolder(root: string, stack = ''): Promise<string> {
  const top = path.posix.join(stack, KEPT_FILES_DIR);
  const parent = inside(root, top);
  try {
    await makeFolder(parent);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    if (!(await fsPromises.lstat(parent)).isDirectory()) {
      throw Object.assign(new Error(`${KEPT_FILES_DIR} is not a folder`), { code: 'ENOTDIR' });
    }
  }
  const stamp = timeStamp();
  for (let n = 1; ; n += 1) {
    const rel = `${top}/${stamp}${n === 1 ? '' : `-${n}`}`;
    try {
      await makeFolder(inside(root, rel));
      return rel;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}

/**
 * The same for an undo, which must go on when something else is in the place of
 * the folder: the files are then kept beside their places, under the same name.
 */
export async function reserveUndoFolder(root: string, stack = ''): Promise<string> {
  try {
    return await reserveKeptFolder(root, stack);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e;
    return path.posix.join(stack, KEPT_FILES_DIR, timeStamp());
  }
}

/** Where `rel`, which really is at `place`, goes when it is kept in `folder`. */
export function keptFileAt(folder: string, rel: string, place: string): KeptFile {
  return { place, candidates: [`${folder}/${rel}`, `${place}.before-rollback-${path.basename(folder)}`] };
}

/**
 * Give the file a second name, or move it where links are not possible (some
 * filesystems, or a file of another user). Either way it stays the same file.
 * Fails with EEXIST when the name belongs to something else.
 */
async function linkOrMove(source: string, target: string): Promise<void> {
  try {
    await fsPromises.link(source, target);
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === 'EXDEV' || code === 'ENOENT') throw e;
    const there = await statOf(target);
    if (!there) return fsPromises.rename(source, target);
    // An undo that was cut short has done this step already.
    if (!isSameFile(there, await fsPromises.lstat(source))) {
      throw Object.assign(new Error('The name for the kept file is taken', { cause: e }), { code: 'EEXIST' });
    }
  }
}

/** Keep the file, and answer the path of the kept one. The name at `place` can be gone afterwards. */
export async function keepFile(root: string, file: KeptFile): Promise<string> {
  let failure: unknown;
  for (const candidate of file.candidates) {
    try {
      await makeParents(root, candidate);
      await linkOrMove(inside(root, file.place), inside(root, candidate));
      return candidate;
    } catch (e) {
      failure = e;
      if (!['EXDEV', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) break;
    }
  }
  throw failure;
}

/** Keep every file, or none and refuse the rollback. */
export async function keepFiles(root: string, files: ReadonlyMap<string, KeptFile>): Promise<string[]> {
  const kept: string[] = [];
  for (const [rel, file] of files) {
    try {
      kept.push(await keepFile(root, file));
    } catch (e) {
      for (const done of files.values()) await returnFile(root, done);
      throw new RollbackCopyError(rel, e);
    }
  }
  return kept;
}

/** The path the file was kept under, or null when it was not kept or is back already. */
export async function keptPathOf(root: string, file: KeptFile): Promise<string | null> {
  for (const candidate of file.candidates) {
    if ((await statOf(inside(root, candidate)))?.isFile()) return candidate;
  }
  return null;
}

/** Whether the file at the place is still the kept one, so nothing has replaced it. */
export async function isKeptInPlace(root: string, file: KeptFile): Promise<boolean> {
  const kept = await keptPathOf(root, file);
  const [there, held] = [await statOf(inside(root, file.place)), kept && await statOf(inside(root, kept))];
  return !!there && !!held && isSameFile(there, held);
}

/**
 * Put a kept file back at its place. It is the file itself that returns, so a
 * container that still has it mounted and the path agree again. What is at the
 * place then is dropped: `setAsideWritten` first keeps what is worth it.
 */
export async function returnFile(root: string, file: KeptFile): Promise<void> {
  const kept = await keptPathOf(root, file);
  if (!kept) return;
  const [source, target] = [inside(root, kept), inside(root, file.place)];
  let there = await statOf(target);
  if (await dropEmptyFolder(target)) there = null;
  if (there && !there.isFile()) {
    throw Object.assign(new Error(`"${file.place}" is no longer a file; refusing to replace it`), { code: 'DIRECTORY_COLLISION' });
  }
  // Renaming one name of a file over another name of it does nothing.
  if (there && isSameFile(there, await fsPromises.lstat(source))) await fsPromises.unlink(source);
  else {
    await makeParents(root, file.place);
    await fsPromises.rename(source, target);
  }
}

/**
 * Docker makes an empty folder in the place of a mounted file that is missing
 * when a container starts, which can be between two tries of an undo. Removes
 * that, and answers whether it did. Anything with content stays.
 */
export async function dropEmptyFolder(target: string): Promise<boolean> {
  try {
    await fsPromises.rmdir(target);
    return true;
  } catch {
    // Not a folder, not empty, or not there: the caller looks at what it is.
    return false;
  }
}

/** Where an undo sets `rel` aside. The first name can be taken by an earlier try of the same undo. */
function undoneFileAt(folder: string, rel: string, place: string, nth: number): KeptFile {
  return keptFileAt(`${folder}-undone${nth === 1 ? '' : `-${nth}`}`, rel, place);
}

/** The numbers that `undoneFileAt` has files under, the lowest first. The user can have deleted some. */
async function undoneNumbers(root: string, folder: string, rel: string, place: string): Promise<number[]> {
  const numbers = new Set<number>();
  for (const candidate of [`${folder}-undone`, `${place}.before-rollback-${path.basename(folder)}-undone`]) {
    const first = path.basename(candidate);
    // Where the names cannot be listed, a taken one still shows when it is used.
    for (const name of await fsPromises.readdir(path.dirname(inside(root, candidate))).catch(() => [])) {
      if (!name.startsWith(first)) continue;
      const nth = name === first ? 1 : Number(/^-(\d{1,9})$/.exec(name.slice(first.length))?.[1]);
      if (nth > 0 && await keptPathOf(root, undoneFileAt(folder, rel, place, nth))) numbers.add(nth);
    }
  }
  return [...numbers].sort((a, b) => a - b);
}

/**
 * Before an undo replaces or removes a file that the restore wrote: keep it when
 * it no longer holds what the restore wrote, or when a container may still be
 * writing to it. Answers the path of the kept file, if any. After an earlier try
 * the place can hold a new file, such as a copy that the user made, so each one
 * gets its own name.
 */
export async function setAsideWritten(
  root: string,
  folder: () => Promise<string>,
  rel: string,
  place: string,
  restoredSha256: string | null,
  mayBeInUse: boolean,
): Promise<string | null> {
  const there = await statOf(inside(root, place));
  if (!there?.isFile()) return null;
  if (!mayBeInUse && restoredSha256 !== null && await holds(inside(root, place), restoredSha256)) return null;
  const kept = await folder();
  const numbers = await undoneNumbers(root, kept, rel, place);
  for (const nth of numbers) {
    const earlier = await keptPathOf(root, undoneFileAt(kept, rel, place, nth));
    const held = earlier && await statOf(inside(root, earlier));
    // A try that was cut short has done this step already.
    if (held && isSameFile(there, held)) return earlier;
  }
  // Not a lower number that is free, as the highest one is said to be the latest version.
  for (let nth = Math.max(0, ...numbers) + 1; ; nth += 1) {
    try {
      return await keepFile(root, undoneFileAt(kept, rel, place, nth));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}

/** Where earlier tries of the same undo have set `rel` aside, the first one first. */
export async function setAsideBefore(root: string, folder: string, rel: string, place: string): Promise<string[]> {
  const found: string[] = [];
  for (const nth of await undoneNumbers(root, folder, rel, place)) {
    const kept = await keptPathOf(root, undoneFileAt(folder, rel, place, nth));
    if (kept) found.push(kept);
  }
  return found;
}

/** Whether the file has this checksum, read in pieces as a mounted file can be large. False when it cannot be read. */
export async function holds(target: string, sha256: string): Promise<boolean> {
  let fh: import('fs/promises').FileHandle;
  try {
    fh = await fsPromises.open(target, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  } catch {
    return false;
  }
  try {
    if (!(await fh.stat()).isFile()) return false;
    const hash = createHash('sha256');
    for await (const chunk of fh.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
    return hash.digest('hex') === sha256;
  } catch {
    return false;
  } finally {
    await fh.close();
  }
}

/** Remove the folder of one rollback, and the folder above it, when nothing is left in them. */
export async function dropEmptyKeptFolder(root: string, folder: string): Promise<void> {
  const drop = async (rel: string): Promise<void> => {
    const target = inside(root, rel);
    const entries = await fsPromises.readdir(target, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) if (entry.isDirectory()) await drop(`${rel}/${entry.name}`);
    // Not empty, or gone already.
    await fsPromises.rmdir(target).catch(() => undefined);
  };
  await drop(folder);
  await fsPromises.rmdir(inside(root, path.dirname(folder))).catch(() => undefined);
}

/** Whether the entry is there, in a folder that really is in `root`, which is a real path. */
async function isThere(root: string, target: string): Promise<boolean> {
  try {
    const folder = await fsPromises.realpath(path.dirname(target));
    if (folder !== root && !folder.startsWith(root + path.sep)) return false;
    return await statOf(target) !== null;
  } catch {
    return false;
  }
}

/**
 * The paths of `files` that still exist: an undo returns some of them. They are
 * relative to `folder`, the real stack folder in `root`, the real compose folder.
 * A file kept beside its place can be elsewhere in `root`, when a link of the
 * stack leads there. A path out of `root` is refused.
 */
export async function stillKept(root: string, folder: string, files: readonly string[]): Promise<string[]> {
  const base = path.resolve(root);
  const found = await Promise.all(files.map(async (rel) => isThere(base, inside(base, path.resolve(folder, rel)))));
  return [...new Set(files.filter((_rel, i) => found[i]))];
}
