/**
 * The folders above the files of a rollback. A folder can be all that keeps
 * other users from a file, so one that was deleted must not come back more open
 * than it was.
 */
import { constants as fsConstants, promises as fsPromises, type Stats } from 'fs';
import path from 'path';
import { chownStaged } from '../services/FileSystemService';
import type { FileAccess } from './restoredFileAccess';
import { sanitizeForLog } from '../utils/safeLog';

/** Permissions and owner of a folder in the stack. */
export interface FolderAccess extends FileAccess {
  /** Stack-relative POSIX path. */
  relativePath: string;
}

/** The folders between the stack folder and `rel`, the highest first. */
function foldersAbove(rel: string): string[] {
  const folders: string[] = [];
  for (let dir = path.posix.dirname(rel); dir !== '.'; dir = path.posix.dirname(dir)) folders.unshift(dir);
  return folders;
}

function inside(root: string, rel: string): string {
  const base = path.resolve(root);
  const target = path.resolve(base, rel);
  if (!target.startsWith(base + path.sep)) {
    throw Object.assign(new Error('Path escapes stack root'), { code: 'INVALID_PATH' });
  }
  return target;
}

/**
 * What is above these files now: the folders with their permissions, and the
 * paths where nothing is. A link to a folder is in neither list, as its own
 * permissions say nothing about who can pass.
 */
export async function lookAtFolders(root: string, files: Iterable<string>): Promise<{ found: FolderAccess[]; missing: string[] }> {
  const found: FolderAccess[] = [];
  const missing: string[] = [];
  if (process.platform === 'win32') return { found, missing };
  const base = path.resolve(root);
  for (const relativePath of new Set([...files].flatMap(foldersAbove))) {
    // Canonical js/path-injection barrier inline with the lstat sink.
    const target = path.resolve(base, relativePath);
    if (!target.startsWith(base + path.sep)) continue;
    try {
      const stat = await fsPromises.lstat(target);
      if (stat.isDirectory()) found.push({ relativePath, mode: stat.mode & 0o7777, uid: stat.uid, gid: stat.gid });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') missing.push(relativePath);
      else if ((e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e;
    }
  }
  return { found, missing };
}

/** Makes the missing folders above the files that a restore, or the undo of one, puts back. */
export class RestoredFolders {
  private readonly recorded: Map<string, FolderAccess>;
  private readonly hasRecords: boolean;
  private readonly aboveSecrets: Set<string>;
  private made: Array<{ folder: string; stat: Stats }> = [];

  /** `recorded` is undefined for a recovery point that holds no folders. `secrets` are the files whose folders stay private without a record. */
  constructor(private readonly root: string, recorded: readonly FolderAccess[] | undefined, secrets: Iterable<string>) {
    this.hasRecords = recorded !== undefined;
    this.recorded = new Map((recorded ?? []).map((folder) => [folder.relativePath, folder]));
    this.aboveSecrets = new Set([...secrets].flatMap(foldersAbove));
  }

  /**
   * Make what is missing above `rel`, before a file is written there. A folder
   * that has a record, or that is above one of `secrets`, is private until
   * `finish`. One that is there already stays as it is.
   */
  async makeAbove(rel: string): Promise<void> {
    if (process.platform === 'win32') return;
    for (const folder of foldersAbove(rel)) {
      const target = inside(this.root, folder);
      const isPrivate = this.recorded.has(folder) || this.aboveSecrets.has(folder);
      try {
        await fsPromises.mkdir(target, isPrivate ? { mode: 0o700 } : {});
        this.made.unshift({ folder, stat: await fsPromises.lstat(target) });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
  }

  /**
   * What of the captured `mode` a file that can hold secrets gets back in
   * `group`. The folder that kept others from it can have other permissions now,
   * as Docker makes a missing mount source open to everyone. Each such folder
   * takes away the access that it did not let through at the capture. A folder
   * that this object made takes nothing away, so for a deleted file `makeAbove`
   * comes first.
   *
   * Where nothing says what a folder let through, in a recovery point without
   * records or behind a link, a deleted file is for its owner only. One that is
   * still there is in use, and keeps the captured mode.
   */
  async limitMode(rel: string, mode: number, group: number | undefined, isDeleted: boolean): Promise<number> {
    const above = foldersAbove(rel);
    if (!this.hasRecords) return isDeleted && above.length > 0 ? 0o600 : mode;
    const now = new Map((await lookAtFolders(this.root, [rel])).found.map((folder) => [folder.relativePath, folder]));
    let allowed = 0o7777;
    for (const folder of above) {
      const was = this.recorded.get(folder);
      if (this.made.some((made) => made.folder === folder) || (!was && !isDeleted)) continue;
      allowed &= letThrough(was, now.get(folder), group);
    }
    return mode & allowed;
  }

  /**
   * Give the folders that were made their recorded permissions and owner. A
   * restore does it when every file is in place. One without a record that was
   * made private stays so: nothing says who was kept out.
   */
  async finish(): Promise<void> {
    for (const { folder, stat } of this.made) {
      const recorded = this.recorded.get(folder);
      if (recorded) await applyAccess(inside(this.root, folder), recorded, stat);
    }
    this.made = [];
  }
}

/**
 * The permission bits that `was` left of a file in `group`: all of them when the
 * folder is the same now. Undefined stands for a link to a folder
 * (`lookAtFolders`), and nothing says what the folder behind it let through.
 */
function letThrough(was: FolderAccess | undefined, now: FolderAccess | undefined, group: number | undefined): number {
  if (!was) return 0o700;
  const isSame = was.mode === now?.mode && was.uid === now.uid && was.gid === now.gid;
  if (isSame || was.mode & 0o001) return 0o7777;
  return was.mode & 0o010 && was.gid === group ? 0o770 : 0o700;
}

async function applyAccess(target: string, recorded: FolderAccess, made: Stats): Promise<void> {
  try {
    // Only the folder that was made, and through its descriptor: a container can put a link in the place of it or of one above it.
    const handle = await fsPromises.open(target, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
    try {
      const opened = await handle.stat();
      if (opened.ino !== made.ino || opened.dev !== made.dev) throw new Error('another folder is in its place');
      await chownStaged(handle, recorded);
      const held = await handle.stat();
      let { mode } = recorded;
      // The captured group is among everyone else when the folder could not get it.
      if (held.gid !== recorded.gid) mode &= 0o5707 | ((mode & 0o7) << 3);
      // An undo has to be able to take the files out again.
      if (held.uid === process.getuid?.()) mode |= 0o700;
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
  } catch (e) {
    console.warn('[RestoredFolders] Could not set the permissions of %s; only its owner can open it:', sanitizeForLog(recorded.relativePath), sanitizeForLog((e as Error).message));
  }
}

/** Remove the folders that were missing before a restore, as far as nothing is in them. */
export async function dropMadeFolders(root: string, missing: readonly string[]): Promise<void> {
  for (const rel of [...missing].sort((a, b) => b.length - a.length)) {
    // Not empty, or gone already.
    await fsPromises.rmdir(inside(root, rel)).catch(() => undefined);
  }
}

/** Whether a record read from disk has the right form. */
export function isFolderAccessList(value: unknown): value is FolderAccess[] {
  const isNumber = (n: unknown, max: number): boolean => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= max;
  return Array.isArray(value) && value.every((folder: Partial<FolderAccess> | null) => (
    typeof folder?.relativePath === 'string' && isNumber(folder.mode, 0o7777)
    && isNumber(folder.uid, 0xffffffff) && isNumber(folder.gid, 0xffffffff)
  ));
}
