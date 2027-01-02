import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { promises as fsPromises, constants as fsConstants, createReadStream } from 'fs';
import type { Dirent } from 'fs';
import { Readable } from 'stream';
import { NodeRegistry } from './NodeRegistry';
import { DatabaseService } from './DatabaseService';
import { isPathWithinBase, isValidRelativeStackPath, isValidStackName } from '../utils/validation';
import { COMPOSE_OVERRIDE_FILENAMES, COMPOSE_ROOT_FILENAMES } from '../utils/composeFilenames';
import { isBinaryBuffer } from '../utils/binaryDetect';
import { sanitizeForLog } from '../utils/safeLog';
import { everyoneReads } from '../helpers/restoredFileAccess';
import { sha256HexBuffer } from '../utils/hashing';
import { withStackComposeLock } from '../helpers/stackComposeLock';

export interface FileEntry {
  name: string;
  // 'other' covers non-regular helper-volume entries (fifo/socket/device): they
  // are unrepresentable on the fs backend but the helper can surface them, and
  // they must stay distinct from 'file' so the archive guard can reject them.
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  mtime: number;
  isProtected: boolean;
}

/**
 * Optional scope for a file-explorer operation. When `rootAbsDir` is set, the
 * operation resolves and is contained within that absolute directory instead of
 * the stack source dir, so the same primitives serve volume-aware bind-mount
 * roots. `protectedEnabled` (compose/.env protection) defaults to true and is
 * set false by the route for non-stack-source roots, where a file named
 * compose.yaml/.env is just an ordinary editable file. The caller is
 * responsible for pre-authorizing `rootAbsDir` (it may legitimately sit outside
 * the compose base dir); this service only enforces containment within it.
 */
export interface FileRootScope {
  rootAbsDir?: string;
  protectedEnabled?: boolean;
}

/**
 * Resolves the writable Sencho data directory (same one DatabaseService /
 * CryptoService use). Recomputed lazily so test harnesses that override
 * `process.env.DATA_DIR` after module load still take effect.
 */
function getBackupBaseDir(): string {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  return path.join(dataDir, 'backups');
}

import { isDebugEnabled } from '../utils/debug';
import { isDataRestoreFenceError, DataRestoreFenceError } from '../helpers/dataRestoreFenceError';
import { linkSpellings, UNPLACEABLE_LINK_CHAIN } from '../helpers/linkSpellings';
import { RestoreEntryChangedError, RestoreLinkRefusedError, RestoreUndoIncompleteError, type RestoreLinkDestination } from '../helpers/restoreLinkRefusal';
import { RollbackCopyError } from '../helpers/keptFilesNote';
import { dropEmptyKeptFolder, findKept, keepFiles, keptEntryAt, keptFileAt, reserveKeptFolder, reserveUndoFolder, returnAfterFailedKeep, returnFile, setAsideWritten, type KeptEntry, type KeptFile } from './keptFiles';

/**
 * Identity of a file as it was published: the inode and mtime a staged file
 * carries through the rename that publishes it. An in-place writer changes the
 * mtime or size of whatever it touches, so a file that still matches was not
 * modified after Sencho published it.
 */
interface PublishedFileIdentity {
  ino: number;
  size: number;
  mtimeMs: number;
}

/**
 * Files Sencho published whole through the stage-and-rename helper, by real
 * path. A reader that must tell a finished document from the visible prefix of
 * someone else's in-progress write cannot do it from the file alone: a writer
 * that has paused looks exactly like one that has finished. A publication
 * Sencho made is the one case where completion is known. In memory by design:
 * after a restart no file counts as published until it is saved again, which
 * errs toward keeping whatever the file's readers were protecting.
 */
const MAX_TRACKED_PUBLICATIONS = 4096;
const atomicPublications = new Map<string, PublishedFileIdentity>();

async function recordAtomicPublication(
  publishedPath: string,
  staged: { ino: number; size: number; mtimeMs: number },
): Promise<void> {
  try {
    const realPath = await fsPromises.realpath(publishedPath);
    atomicPublications.delete(realPath);
    atomicPublications.set(realPath, { ino: staged.ino, size: staged.size, mtimeMs: staged.mtimeMs });
    if (atomicPublications.size > MAX_TRACKED_PUBLICATIONS) {
      const oldest = atomicPublications.keys().next().value;
      if (oldest !== undefined) atomicPublications.delete(oldest);
    }
  } catch {
    // An unrecorded publication only withholds the completion evidence.
  }
}

/**
 * Whether the files that together declare one stack are whole. Each file is
 * published on its own, so a refresh that runs between two publications of a
 * multi-file operation (a Git apply, a rollback restore) reads a mixture of old
 * and new layers: a service moved from one layer to another is in neither
 * layer's union for a moment, and a reader that releases claims on the strength
 * of that union releases them for good. A writer that touches several layers
 * brackets the whole operation with a publication. While one is open, or after
 * one was abandoned and nothing has made the set whole again, the declaration
 * is unknown. The clock advances whenever a bracket opens or closes, so a read
 * that spans a whole operation can tell. In memory by design, like the
 * per-file publication record: after a restart nothing counts as published.
 */
interface DeclarationSetState {
  open: number;
  incomplete: boolean;
  tainted: boolean;
}
const declarationSets = new Map<string, DeclarationSetState>();
// Advances whenever any bracket opens or closes. Process-wide on purpose: a
// false "changed" only makes a reader keep claims it could have released.
let declarationSetClock = 0;

/**
 * The stacks the last listing of each compose root found, so a stack whose
 * compose file a data restore has moved aside mid-swap stays listed. One entry
 * per compose root; in memory, so after a restart only the restore's own record
 * of the stacks depending on the directory keeps one listed.
 */
const listedStacks = new Map<string, Set<string>>();

export interface DeclarationSetPublication {
  /** The layers are whole again: the operation finished or its writes were undone. */
  complete(): void;
  /** The layers may be a mixture. The declaration stays unknown until a later publication completes. */
  abandon(): void;
  /** The operation wrote nothing. It leaves an earlier abandoned state as it found it. */
  skip(): void;
}

export type DeclarationSetSettlement = 'whole' | 'partial' | 'untouched';

function forgetAbandonedDeclarationSet(key: string): void {
  const state = declarationSets.get(key);
  if (state && state.open === 0) declarationSets.delete(key);
}

function openDeclarationSet(key: string): DeclarationSetPublication {
  let state = declarationSets.get(key);
  if (!state) {
    state = { open: 0, incomplete: false, tainted: false };
    declarationSets.set(key, state);
  }
  const live = state;
  live.open += 1;
  declarationSetClock += 1;
  let closed = false;
  const close = (settlement: DeclarationSetSettlement): void => {
    if (closed) return;
    closed = true;
    live.open -= 1;
    declarationSetClock += 1;
    if (settlement === 'partial') {
      live.incomplete = true;
      live.tainted = true;
    }
    if (live.open === 0) {
      // Only a bracket that wrote something can make a mixture whole again.
      if (settlement === 'whole' && !live.tainted) live.incomplete = false;
      live.tainted = false;
      // A whole set with no open bracket carries no information to keep.
      if (!live.incomplete && declarationSets.get(key) === live) declarationSets.delete(key);
    }
  };
  return { complete: () => close('whole'), abandon: () => close('partial'), skip: () => close('untouched') };
}

/**
 * Keep the original owner on a staging file when the process is allowed to set
 * it (the common root-in-a-container case). A non-root process cannot hand a
 * file to another user; the replacement stays owned by the process, keeping
 * the owner's group when the process belongs to it. The change goes through
 * the open descriptor: a path-based chown would follow a link swapped in for
 * the staging name by a container that shares the directory.
 */
export async function chownStaged(
  handle: { chown(uid: number, gid: number): Promise<void> },
  owner: { uid: number; gid: number } | undefined,
): Promise<void> {
  if (!owner) return;
  if (await tryChown(handle, owner.uid, owner.gid)) return;
  // A process that cannot give the file to another user can still keep it in
  // the owner's group when it is a member of that group: a group-shared file
  // stays shared after a save instead of falling to the process's own group.
  const ownUid = process.getuid?.();
  if (ownUid !== undefined && ownUid !== owner.uid) await tryChown(handle, ownUid, owner.gid);
}

/** The errors a filesystem or kernel gives for an owner or mode change it will not make. */
const CHANGE_REFUSED_CODES = new Set(['EPERM', 'EINVAL', 'ENOSYS', 'ENOTSUP']);

function isChangeRefused(err: unknown): boolean {
  return CHANGE_REFUSED_CODES.has((err as NodeJS.ErrnoException).code ?? '');
}

/** One ownership change through the descriptor; false when the system refuses it. */
async function tryChown(
  handle: { chown(uid: number, gid: number): Promise<void> },
  uid: number,
  gid: number,
): Promise<boolean> {
  try {
    await handle.chown(uid, gid);
    return true;
  } catch (err: unknown) {
    if (!isChangeRefused(err)) throw err;
    return false;
  }
}

/**
 * A refusal to apply an explicit permission mode to a staged file. The write
 * did not publish, so a caller that treats the mode as best effort can tell
 * this from every other write failure (an I/O error on the same call is not
 * one) and publish the bytes with the mode the file already had.
 */
function modeApplicationError(err: unknown): Error {
  const error = err instanceof Error ? err : new Error(String(err));
  return Object.assign(error, { modeApplication: true as const });
}

/**
 * For a write that must not change who can read the file when it cannot get its
 * owner and group. `keep` comes as close as it can. `require` fails when someone
 * would lose or gain the file, which is never so when everyone can read it.
 */
type ReaderRule = 'keep' | 'require';

/**
 * What of `mode` a file gets that may not have got `owner`. The group bits are
 * for that group, and the special bits would run the file as someone else. To
 * keep the readers, another group gets what everyone has.
 */
function modeFor(
  mode: number,
  owner: { uid: number; gid: number },
  held: { uid: number; gid: number },
  readers?: ReaderRule,
): number {
  if (held.gid !== owner.gid) return (mode & 0o707) | (readers ? (mode & 0o7) << 3 : 0);
  return held.uid === owner.uid ? mode : mode & 0o777;
}

/** Fail when the file did not get its permissions, or not its owner and group while those decide who can read it. */
function assertAccess(
  held: { mode: number; uid: number; gid: number },
  mode: number,
  owner: { uid: number; gid: number } | undefined,
): void {
  const isHandedOver = !owner || (held.uid === owner.uid && held.gid === owner.gid);
  const expected = owner ? modeFor(mode, owner, held, 'require') : mode;
  if ((held.mode & 0o7777) === expected && (isHandedOver || everyoneReads(mode))) return;
  const wanted = `${mode.toString(8)}${owner ? ` ${owner.uid}:${owner.gid}` : ''}`;
  throw modeApplicationError(new Error(`the system does not let Sencho set ${wanted}`));
}

export function isModeApplicationError(err: unknown): boolean {
  return err instanceof Error && (err as { modeApplication?: unknown }).modeApplication === true;
}

/** Every file below `dir`, by its path relative to it. */
async function listFiles(dir: string, rel = ''): Promise<string[]> {
  const entries = await fsPromises.readdir(path.join(dir, rel), { withFileTypes: true });
  const lists = await Promise.all(entries.map((entry) => {
    const at = path.posix.join(rel, entry.name);
    return entry.isDirectory() ? listFiles(dir, at) : entry.isFile() ? [at] : [];
  }));
  return lists.flat();
}

/**
 * Write the content of `source` over `target`, or nothing when its content is to
 * stay. That is for a file that may be mounted and already held what is restored:
 * a service can have written to it since.
 *
 * A target that exists keeps its permissions. `copyFile` would give it those of
 * `source`, a stored copy, which say nothing about the file it was made from.
 * `newMode` is for a target that is missing.
 */
export async function restoreFile(source: string, target: string, keepContent: boolean, newMode: number): Promise<void> {
  if (keepContent) return fsPromises.access(target);
  await fsPromises.writeFile(target, await fsPromises.readFile(source), { mode: newMode });
}

/** Mode and owner of a regular file at `filePath`, or undefined for anything else. */
async function existingFileIdentity(
  filePath: string,
): Promise<{ mode: number; uid: number; gid: number } | undefined> {
  try {
    const stat = await fsPromises.lstat(filePath);
    return stat.isFile() ? { mode: stat.mode & 0o777, uid: stat.uid, gid: stat.gid } : undefined;
  } catch {
    return undefined;
  }
}

const PROTECTED_STACK_FILES = new Set([
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
  '.env',
]);

/**
 * Refuse a compose file that is not a regular file. A directory or a special
 * file (FIFO, socket, device) cannot be read as a compose project, and opening a
 * FIFO in blocking mode has no writer to end the wait. The code lets a route
 * report the stack as unreadable without guessing at a project.
 */
function nonRegularComposeFileError(file: string): Error & { code: 'NOT_A_FILE' } {
  return Object.assign(new Error(`Compose file ${file} is not a regular file`), {
    code: 'NOT_A_FILE' as const,
  });
}

/**
 * Read a resolved compose file and its mtime through one descriptor, opened
 * non-blocking before asking it what it is. O_NONBLOCK has no effect on a
 * regular file, but a FIFO that replaced the resolved file in the check/open
 * gap gives this call a descriptor to inspect instead of sleeping until a
 * writer appears. The read is registered under the directory fences, so a
 * sleeping one would also hold a fence's drain until its wait ran out and the
 * restore aborted. The descriptor's own type is authoritative, so only
 * a regular compose file is ever returned.
 */
async function readRegularComposeFile(filePath: string): Promise<{ content: string; mtimeMs: number }> {
  const { fh, stat } = await openRegularFile(filePath, fsConstants.O_RDONLY, nonRegularComposeFileError);
  try {
    return { content: await fh.readFile('utf-8'), mtimeMs: stat.mtimeMs };
  } finally {
    await fh.close();
  }
}

type OpenedFile = { fh: import('fs/promises').FileHandle; stat: import('fs').Stats };

/**
 * Open `filePath` with `flags` plus O_NONBLOCK and refuse it with `refuse`
 * unless the descriptor is a regular file. O_NONBLOCK has no effect on a
 * regular file, but a FIFO swapped in for one opens at once (or, for writing
 * with no reader, fails with ENXIO) instead of sleeping until the other end
 * appears, which under the directory fences would hold a fence's drain until
 * its wait ran out. A directory opened for writing keeps its EISDIR; one
 * opened for reading is handed to `refuse` with its stat. On success the
 * caller owns the handle and closes it; on any refusal or error this function
 * has already closed it.
 */
async function openRegularFile(
  filePath: string,
  flags: number,
  refuse: (file: string, stat?: import('fs').Stats) => Error,
): Promise<OpenedFile> {
  let fh: import('fs/promises').FileHandle;
  try {
    fh = await fsPromises.open(filePath, flags | fsConstants.O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENXIO') throw refuse(path.basename(filePath));
    throw err;
  }
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) throw refuse(path.basename(filePath), stat);
    return { fh, stat };
  } catch (err) {
    await fh.close().catch(() => undefined);
    throw err;
  }
}

/**
 * Write an env file through openRegularFile, creating or truncating it as
 * fsPromises.writeFile does, so a FIFO in its place is refused instead of
 * holding the write (and any fence registration) open.
 */
async function writeRegularEnvFile(filePath: string, content: string, encoding: BufferEncoding): Promise<void> {
  const { fh } = await openRegularFile(
    filePath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC, nonRegularEnvTargetError,
  );
  try {
    await fh.writeFile(content, encoding);
  } finally {
    await fh.close();
  }
}

/**
 * Refuse an env file that is not a regular file. Compose loads these for
 * interpolation on every run, and opening a FIFO in blocking mode has no writer
 * to end the wait. The code lets the caller name the invalid input instead of
 * reporting it as merely unreadable.
 */
function nonRegularEnvFileError(file: string): Error & { code: 'NOT_A_FILE' } {
  return Object.assign(new Error(`Env file ${file} is not a regular file`), {
    code: 'NOT_A_FILE' as const,
  });
}

/**
 * nonRegularEnvFileError for the editor and Secrets sinks, except that a
 * directory keeps the EISDIR a plain read or write of it gives, which the env
 * routes answer as a path that is a directory.
 */
function nonRegularEnvTargetError(file: string, stat?: import('fs').Stats): Error {
  if (stat?.isDirectory()) {
    return Object.assign(new Error(`EISDIR: illegal operation on a directory, ${file}`), { code: 'EISDIR' });
  }
  return nonRegularEnvFileError(file);
}

// Explorer-only protection: includes the blueprint ownership marker without
// putting it in PROTECTED_STACK_FILES (backup/rollback orphan removal).
const EXPLORER_PROTECTED_STACK_FILES = new Set([
  ...PROTECTED_STACK_FILES,
  '.blueprint.json',
]);

// What the backup slot holds besides the backed-up files. It is never copied
// back into the stack directory on restore: `.timestamp` records when the backup
// was taken; `.checksums` is the integrity manifest verified before a restore;
// `generations` is the folder RollbackGenerationStore keeps recovery points in.
const BACKUP_MARKER_FILES = new Set(['.timestamp', '.checksums', 'generations']);

// Compose filenames Sencho recognizes as a managed stack, in the resolution
// order Compose itself uses. Used by getStacks / hasComposeFile /
// firstComposeFilename, and by every read or save that has to pick the same
// file Compose loads.
const IMPORT_COMPOSE_FILENAME_SET = new Set<string>(COMPOSE_ROOT_FILENAMES);

/** True when `name` is one of the four compose filenames Sencho resolves, and nothing else. */
export function isComposeBasename(name: string): boolean {
  return IMPORT_COMPOSE_FILENAME_SET.has(name);
}
// Override filenames docker compose can auto-discover, in the resolution order
// Compose itself uses (first match wins, not paired to the chosen base file's
// family). We resolve the first that exists, mirroring compose's default
// override resolution, to re-add it when an explicit -f list (mesh injection)
// would otherwise suppress that discovery.
const COMPOSE_OVERRIDE_FILENAME_SET = new Set<string>(COMPOSE_OVERRIDE_FILENAMES);

/** True for adopt-scan candidates: any .yml/.yaml that is not a compose override. */
function isAdoptYamlFilename(name: string): boolean {
  return !COMPOSE_OVERRIDE_FILENAME_SET.has(name) && (name.endsWith('.yml') || name.endsWith('.yaml'));
}

function assertSafeComposeBasename(name: string): void {
  // Basename only: reject path separators and the special entries . / .., but allow
  // names that merely contain ".." as a substring (e.g. foo..bar.yml).
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw Object.assign(new Error('Invalid path'), { code: 'INVALID_PATH' });
  }
}

/** Canonical names keep their basename; everything else lands as compose.yaml. */
function adoptDestComposeBasename(name: string): string {
  return IMPORT_COMPOSE_FILENAME_SET.has(name) ? name : 'compose.yaml';
}
// Skip reading compose files larger than this into the import preview.
const IMPORT_MAX_PREVIEW_BYTES = 1_048_576; // 1 MiB

/**
 * A compose file discovered on disk during the guided import scan that is not yet
 * a stack. `status` records why: a compose file loose at the compose-dir root
 * (`loose-root`) or one directory too deep (`nested`) will not auto-register and
 * needs the user to move it. A top-level subdirectory with a compose file is
 * already a stack (it shows in the sidebar), so the scan skips it and it never
 * appears here. `content` is null when the file was oversized or unreadable.
 */
export interface ImportCandidateRaw {
  name: string;
  composeFile: string;
  location: string;
  status: 'loose-root' | 'nested';
  content: string | null;
  oversized: boolean;
}

/**
 * The subset of an import candidate the move path needs: where the compose file
 * sits and whether it is loose at the root or nested. The scan only surfaces
 * these two placements, so any candidate it returns can be moved into place.
 */
export type MovableImportCandidate = Pick<ImportCandidateRaw, 'location' | 'composeFile' | 'status'>;

/** Placement metadata for a single import candidate (no file read). */
export interface ImportCandidateMeta {
  name: string;
  composeFile: string;
  location: string;
  status: 'loose-root' | 'nested';
}

// Strips at most one trailing slash. The upstream validator
// (isValidRelativeStackPath) rejects any '//' sequence, so a string reaching
// this helper can carry at most one trailing slash, and a single slice is
// sufficient. Avoids the polynomial regex /\/+$/ that CodeQL would flag for
// callers without the upstream length guarantee.
function stripTrailingSlash(s: string): string {
  return s.endsWith('/') ? s.slice(0, -1) : s;
}

// On a case-insensitive filesystem (Windows, default macOS) two paths that differ
// only in case point at the same entry, so comparisons that gate filesystem
// mutations must fold case to stay authoritative. On Linux (where Sencho runs in
// production) paths are case-sensitive and this returns the input unchanged.
function fsCaseKey(s: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s;
}

/**
 * True when resolved absolute path `candidate` is `parent` itself or sits inside
 * it, compared case-folded so the guard stays authoritative on a case-insensitive
 * filesystem. Used to block moving/copying a directory into its own subtree.
 */
function isSameOrDescendantFsPath(parent: string, candidate: string): boolean {
  const parentKey = fsCaseKey(parent);
  const parentKeyWithSep = parentKey.endsWith(path.sep) ? parentKey : parentKey + path.sep;
  const candidateKey = fsCaseKey(candidate);
  return candidateKey === parentKey || candidateKey.startsWith(parentKeyWithSep);
}

function isProtectedRelPath(relPath: string): boolean {
  if (!relPath) return false;
  const normalized = stripTrailingSlash(relPath);
  // Only files at the stack root are protected; compose CLI reads compose.yaml from
  // the stack directory itself, so a subdirectory entry named compose.yaml is just
  // an arbitrary file and the user may want to delete it.
  if (normalized.includes('/')) return false;
  // Fold case so e.g. a request for COMPOSE.YAML cannot dodge the gate on a
  // case-insensitive filesystem where it resolves to the real compose.yaml.
  return EXPLORER_PROTECTED_STACK_FILES.has(fsCaseKey(normalized));
}

function protectedFileError(relPath: string): Error & { code: string } {
  const basename = stripTrailingSlash(relPath).split('/').pop() ?? relPath;
  return Object.assign(
    new Error(`${basename} is a protected stack file. Delete the stack itself via Stack Actions instead.`),
    { code: 'PROTECTED_FILE' as const },
  );
}

const MIME_MAP: Record<string, string> = {
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.json': 'application/json',
  '.sh': 'text/x-sh',
  '.env': 'text/plain',
};

/**
 * FileSystemService - local-only file I/O for compose stack management.
 *
 * In the Distributed API model, remote node file operations are handled
 * by the remote Sencho instance itself. This service only operates on
 * the local filesystem.
 */
/** One managed stack file as it was before a rollback restored over it. */
interface StackEntryBefore {
  /** Undefined when there was nothing to read. */
  content?: Buffer;
  /** What the link named, when the file was a link. */
  link: string | undefined;
  /** Where the folder it sits in really was. */
  folder: string;
  /** Where the file really was, or would have been created. */
  place: string;
  /** A link to nothing, through which a restore may create the file. */
  creatable: boolean;
  /** The file's permissions, when there was something to read. */
  mode?: number;
  /** What the restore left there. Undefined until that is recorded. */
  left?: StackEntryLeft;
  /** The file itself, when it was kept because a service may have it mounted. */
  kept?: { root: string; file: KeptFile };
  /** The restore left the content alone, so what changed in it is not the restore's work. */
  contentUntouched?: boolean;
}

/** Why the undo keeps a file that is not as the restore left it. */
const CHANGED_DURING_ROLLBACK = 'was changed while the rollback ran';

/** What a restore left of one stack file. */
interface StackEntryLeft {
  /** The entry itself, when it was not a link. */
  entry: LeftContent;
  /** The file at the place the entry led to before the restore. */
  atPlace: LeftContent;
}

/** `bytes` is null when nothing was there. Undefined when it could not be read, so nothing is known to be the restore's. */
type LeftContent = { bytes: Buffer | null; mode?: number } | undefined;

/** The way back from a restore: `recordRestored` once it has written, `revert` when it must be undone. */
export interface StackFilesUndo {
  /**
   * Hand over what `keepReplacedMounts` did, so the undo puts the kept files back
   * and not a copy, and leaves the content of the unchanged ones alone.
   */
  adoptKept(kept: ReplacedMounts): void;
  recordRestored(): Promise<void>;
  /**
   * `mayHaveRun` is for a container that may have started since the restore: it
   * has the restored files open, so those are kept, and `onKept` is told each one.
   */
  revert(options?: { mayHaveRun?: boolean; onKept?: (entry: KeptEntry) => void }): Promise<void>;
}

/** Keeps the restored file at `place` before an undo replaces or removes it, when a container may have it open. */
type SetAside = (file: string, place: string) => Promise<void>;

/** The files a backup restore is about to replace that were kept first. */
export interface ReplacedMounts {
  /** The real compose folder, which the other paths are relative to. */
  root: string;
  files: Map<string, KeptFile>;
  /** Files that hold what is restored already, by their path in the stack folder. The restore leaves their content alone. */
  unchanged: Set<string>;
  /** The folder that was made for them. Undefined when nothing was kept. */
  folder?: string;
}

export class FileSystemService {
  private baseDir: string;
  private nodeId: number;

  constructor(nodeId?: number) {
    this.nodeId = nodeId ?? NodeRegistry.getInstance().getDefaultNodeId();
    this.baseDir = NodeRegistry.getInstance().getComposeDir(this.nodeId);
  }

  public static getInstance(nodeId?: number): FileSystemService {
    return new FileSystemService(nodeId);
  }

  private assertWithinBase(filePath: string): void {
    if (!isPathWithinBase(filePath, this.baseDir)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
  }

  private resolveStackDir(stackName: string): string {
    if (!isValidStackName(stackName)) {
      throw Object.assign(new Error('Invalid stack name'), { code: 'INVALID_STACK_NAME' });
    }
    const stackDir = path.join(this.baseDir, stackName);
    this.assertWithinBase(stackDir);
    return stackDir;
  }

  private getBackupDir(stackName: string): string {
    if (!isValidStackName(stackName)) {
      throw Object.assign(new Error('Invalid stack name'), { code: 'INVALID_STACK_NAME' });
    }
    return path.join(getBackupBaseDir(), String(this.nodeId), stackName);
  }

  /**
   * True when the stack directory has a compose file, false when it has none.
   * Throws the fence's `DataRestoreFenceError` instead of answering false when
   * a missing compose file sits in a directory a data restore is overwriting
   * (the stack's own, or one a link to it points into), or cannot be checked
   * against a held fence: it may only be mid-swap, so the stack is not known
   * to be gone.
   *
   * A compose file at one of the `except` places (real paths) does not count. A
   * link does, wherever it leads: a file made there is not a link.
   */
  async hasComposeFile(dir: string, except: ReadonlySet<string> = new Set()): Promise<boolean> {
    // Canonical inline js/path-injection barrier at the fs sink below: CodeQL
    // credits neither the wrapped isPathWithinBase helper nor a check in a
    // caller's scope, so the containment check has to be here. The compose base
    // itself is not a stack, and every caller passes a stack directory, so the
    // prefix check is the whole rule.
    const baseResolved = path.resolve(this.baseDir);
    const resolvedDir = path.resolve(dir);
    if (!resolvedDir.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    let unreadable: unknown = null;
    for (const file of COMPOSE_ROOT_FILENAMES) {
      try {
        await fsPromises.access(path.join(resolvedDir, file));
        if (except.size > 0) {
          const entry = path.join(await this.realPlace(resolvedDir), file);
          if (except.has(entry) && await this.realPlace(entry) === entry) continue;
        }
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        // Only a missing name proves the file is absent. A permission, I/O or
        // loop error proves nothing, so it is not allowed to read as absence.
        if (code !== 'ENOENT' && code !== 'ENOTDIR') unreadable ??= err;
      }
    }
    const refusal = await this.composeFenceRefusal(resolvedDir);
    if (refusal) throw refusal;
    if (unreadable) {
      throw Object.assign(
        new Error(`Could not read the compose files of ${path.basename(resolvedDir)}`),
        { code: 'STACK_UNREADABLE', cause: unreadable },
      );
    }
    return false;
  }

  /**
   * The fence's refusal when any root compose file of `stackDir` (or each of
   * `files`, resolved against it, when given), or a path a link on the way to
   * it names, sits in a directory a data restore is overwriting; null
   * otherwise. A check that fails while a fence is held (`files` throwing
   * included) proves nothing either way, so it is logged and answered as the
   * fence's `unproven` refusal: a compose file Sencho could not check is not
   * gone. That refusal names the first held fence, which need not be the one
   * the stack touches, since the failed check could not say which.
   * Asked after a step on the compose file failed, and up front by
   * refuseIfComposeFenced; no filesystem work, and one store lookup, when
   * nothing is fenced (`files` is not called then).
   */
  private async composeFenceRefusal(
    stackDir: string,
    files: () => readonly string[] | Promise<readonly string[]> = () => COMPOSE_ROOT_FILENAMES,
  ): Promise<DataRestoreFenceError | null> {
    const { RestoreFenceStore } = await import('./recovery/restoreFence');
    const fenced = RestoreFenceStore.getInstance().liveFencedFsTargets();
    if (fenced.length === 0) return null;
    try {
      const { refuseIfFencedSource } = await import('../helpers/envFileResolution');
      for (const file of await files()) {
        await refuseIfFencedSource(path.resolve(stackDir, file));
      }
    } catch (err) {
      if (isDataRestoreFenceError(err)) return err;
      console.warn(
        '[FileSystemService] Could not check the compose files of %s against a data restore; answering as unproven: %s',
        sanitizeForLog(stackDir),
        sanitizeForLog((err as Error)?.message ?? String(err)),
      );
      return new DataRestoreFenceError(fenced[0].hostPath, 'unproven', 'directory');
    }
    return null;
  }

  /**
   * Run `step`, which resolves or checks a stack's compose file before its
   * read or write is admitted, or is that admitted read itself. When it fails
   * for any reason while a root compose file of the stack sits in, or links
   * into, a directory a data restore is overwriting, the fence's refusal is
   * thrown instead: a link that dangles there mid-swap is not a link out of
   * the stack, and a file missing there is not gone. A check that could not
   * run while a fence is held is answered as the fence's `unproven` refusal.
   * Otherwise the step's own error is kept.
   */
  private async composeStepUnderFences<T>(stackName: string, step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (err) {
      if (isDataRestoreFenceError(err)) throw err;
      throw (await this.composeFenceRefusal(this.resolveStackDir(stackName))) ?? err;
    }
  }

  /**
   * The compose file this stack resolves to, or null when none of the four
   * filenames exists.
   *
   * `access` decides what a link may point at. A read ('read', the default)
   * follows a compose file that links anywhere inside the shared compose
   * directory, which is how a stack shares a main file or an override; the
   * stack's own directory is never followed, so a stack directory that is
   * itself a link to another location is refused either way. A write ('write')
   * additionally requires the file to resolve inside the stack directory, so a
   * save never lands in another stack's file. A link that reaches outside the
   * compose directory, or a dangling one, is rejected in both modes and is not
   * treated as a missing file.
   */
  private async resolveComposeFile(
    stackName: string,
    access: 'read' | 'write' = 'read',
  ): Promise<{ filename: string; absolute: string } | null> {
    const stackDir = this.resolveStackDir(stackName);
    await this.assertRealWithinBase(stackDir);
    await this.assertRealWithinStack(stackName, stackDir);
    // Containment sits on the lstat. The stack dir is already checked above,
    // and static analysis only credits the check that sits at the sink.
    const baseResolved = path.resolve(this.baseDir);
    for (const file of COMPOSE_ROOT_FILENAMES) {
      const filePath = path.resolve(stackDir, file);
      if (!filePath.startsWith(baseResolved + path.sep)) {
        throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
      }
      try {
        await fsPromises.lstat(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
      await this.assertRealWithinBase(filePath);
      if (access === 'write') await this.assertRealWithinStack(stackName, filePath);
      // Containment says where the path lands, not what it lands on. A shared
      // main file or override is a legitimate regular file; a directory or a
      // FIFO is not a project, and opening the FIFO in blocking mode would wait
      // for a writer that never comes. Refuse before any read opens it.
      if (!(await fsPromises.stat(filePath)).isFile()) {
        throw nonRegularComposeFileError(file);
      }
      if (isDebugEnabled()) console.debug('[FileSystemService:debug] Resolved compose file', { stackName, file });
      return { filename: file, absolute: filePath };
    }
    return null;
  }

  private async getComposeFilePath(stackName: string, access: 'read' | 'write' = 'read'): Promise<string> {
    const resolved = await this.resolveComposeFile(stackName, access);
    if (!resolved) throw new Error(`No compose file found for stack: ${stackName}`);
    return resolved.absolute;
  }

  async getComposeFilename(stackName: string): Promise<string> {
    return path.basename(await this.getComposeFilePath(stackName));
  }

  /**
   * Reject a compose file a read or a render must not follow. A missing file is
   * not an error: there is nothing to follow. A link into the shared compose
   * directory is allowed, because Compose itself loads it and the stack
   * legitimately deploys it. A link that leaves the compose directory, and a
   * stack directory that is itself a link, are rejected. Also rejects the first
   * override file docker compose merges on its own, which is a different path
   * from the compose file read and save check.
   */
  async assertComposeFileReadable(stackName: string): Promise<void> {
    await this.resolveComposeFile(stackName, 'read');
    await this.assertDiscoveredOverrideReadable(stackName);
  }

  private async assertDiscoveredOverrideReadable(stackName: string): Promise<void> {
    const stackDir = this.resolveStackDir(stackName);
    const baseResolved = path.resolve(this.baseDir);
    for (const file of COMPOSE_OVERRIDE_FILENAMES) {
      const target = path.resolve(stackDir, file);
      if (!target.startsWith(baseResolved + path.sep)) {
        throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
      }
      try {
        await fsPromises.lstat(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
      await this.assertRealWithinBase(target);
      // Discovery stops at the first name that exists, exactly as Compose does,
      // but only a regular file can be merged. A directory/FIFO/socket here would
      // make the render block or fail, so it is refused at the admission point.
      if (!(await fsPromises.stat(target)).isFile()) {
        throw nonRegularComposeFileError(file);
      }
      return;
    }
  }

  /**
   * Open a publication bracket for a writer that touches several of a stack's
   * compose layers. See `DeclarationSetState`.
   */
  beginDeclarationSetPublication(stackName: string): DeclarationSetPublication {
    return openDeclarationSet(this.resolveStackDir(stackName));
  }

  /**
   * Run `write` as one declaration-set publication. `settle` classifies the
   * result: whole by default, partial when the writes may have left a mixture,
   * untouched when nothing was written. A throw is partial.
   */
  async publishDeclarationSet<T>(
    stackName: string,
    write: () => Promise<T>,
    settle: (result: T) => DeclarationSetSettlement = () => 'whole',
  ): Promise<T> {
    const publication = this.beginDeclarationSetPublication(stackName);
    let result: T;
    try {
      result = await write();
    } catch (err) {
      publication.abandon();
      throw err;
    }
    let settlement: DeclarationSetSettlement;
    try {
      settlement = settle(result);
    } catch (err) {
      publication.abandon();
      throw err;
    }
    if (settlement === 'whole') publication.complete();
    else if (settlement === 'partial') publication.abandon();
    else publication.skip();
    return result;
  }

  /**
   * An opaque marker of the stack's declaration set, or null while the set is
   * not whole. Equal markers from before and after a read mean no multi-file
   * publication started, finished, or failed in between.
   */
  declarationSetEpoch(stackName: string): number | null {
    const state = declarationSets.get(this.resolveStackDir(stackName));
    return state && (state.open > 0 || state.incomplete) ? null : declarationSetClock;
  }

  /**
   * The stack's hand-authored compose override filename (bare basename, e.g.
   * `compose.override.yml`), or `null` when none exists. Mirrors how docker compose
   * itself resolves the default override: the first existing variant in priority order.
   * Callers building an explicit `-f` list (which suppresses compose's built-in override
   * discovery) use this to re-add the implicit override. Applies the same stack-name and
   * symlink-containment guards as `getComposeFilePath`.
   */
  async getOverrideFilename(stackName: string): Promise<string | null> {
    const stackDir = this.resolveStackDir(stackName);
    await this.assertRealWithinBase(stackDir);
    // Canonical js/path-injection barrier inline with the access sink (same pattern as
    // envExists): stackName is already validated by resolveStackDir and assertRealWithinBase
    // above, but static analysis only credits the containment check when it sits at the sink.
    const baseResolved = path.resolve(this.baseDir);
    for (const file of COMPOSE_OVERRIDE_FILENAMES) {
      const target = path.resolve(stackDir, file);
      if (!target.startsWith(baseResolved + path.sep)) continue;
      try {
        await fsPromises.access(target);
        return file;
      } catch {
        // continue
      }
    }
    return null;
  }

  private async listStacksRaw(strict = false): Promise<string[]> {
    const items = await fsPromises.readdir(this.baseDir, { withFileTypes: true });
    const stackNames: string[] = [];

    for (const item of items) {
      if (!item.isDirectory()) continue;
      if (!item.name || typeof item.name !== 'string') continue;

      const stackDir = path.join(this.baseDir, item.name);
      try {
        if (await this.hasComposeFile(stackDir)) stackNames.push(item.name);
      } catch (err) {
        if (!isDataRestoreFenceError(err)) {
          // The non-strict listing keeps serving the stacks it could read. The
          // strict listing must not turn one unreadable directory into a shorter
          // list: recovery treats that list as the complete dependent set.
          if (!strict && (err as NodeJS.ErrnoException).code === 'STACK_UNREADABLE') {
            console.warn('Could not read a stack directory while listing stacks:', sanitizeForLog((err as Error).message));
            continue;
          }
          throw err;
        }
        // A stack whose compose file is mid-swap under a data restore is still
        // a stack: dropping it would read as deleted to every consumer (the
        // sidebar, the scan reconcile that purges a missing stack's rows). A
        // fenced directory that never was one (a bind at the top of the
        // compose root) is not listed; see wasStack.
        if (await this.wasStack(item.name, stackDir)) stackNames.push(item.name);
      }
    }

    listedStacks.set(path.resolve(this.baseDir), new Set(stackNames));
    return stackNames;
  }

  /**
   * Whether a fenced directory whose compose file cannot be found was a stack:
   * a compose filename is still there as a link (one that dangles into the
   * fenced directory mid-swap), the restore's fence names the stack (by stack
   * or Compose project name, as a stopped container's or a recorded
   * dependent), or this process listed it before. The last is in memory, so
   * after a restart only the first two keep a stack listed.
   */
  private async wasStack(name: string, stackDir: string): Promise<boolean> {
    for (const file of COMPOSE_ROOT_FILENAMES) {
      try {
        if ((await fsPromises.lstat(path.join(stackDir, file))).isSymbolicLink()) return true;
      } catch {
        // Not there: try the next name.
      }
    }
    if (listedStacks.get(path.resolve(this.baseDir))?.has(name)) return true;
    const { RestoreFenceStore } = await import('./recovery/restoreFence');
    return RestoreFenceStore.getInstance().isStackFenced(name);
  }

  async getStacks(): Promise<string[]> {
    try {
      return await this.listStacksRaw();
    } catch (error: any) {
      if (error?.code === 'ENOMEM') {
        const freeMiB = Math.round(os.freemem() / (1024 * 1024));
        console.warn(`[FileSystemService] Failed to list stacks: ENOMEM (host free memory: ${freeMiB} MiB). Returning empty list.`);
      } else {
        console.warn(`[FileSystemService] Failed to list stacks: ${error.message}`);
      }
      return [];
    }
  }

  /**
   * Like getStacks(), but PROPAGATES listing errors instead of returning an
   * empty list. Callers that must distinguish "no stacks" from "could not
   * list stacks" (the boot orphan sweep) use this variant: a swallowed read
   * failure must never look like every stack disappeared.
   */
  async getStacksStrict(): Promise<string[]> {
    return this.listStacksRaw(true);
  }

  /**
   * Whether a folder with no standard Compose filename is still a stack because
   * its environment selects the Compose files through a non-empty
   * `COMPOSE_FILE`. An unreadable or invalid selection is `unknown`: the folder
   * may hold a claim this roster cannot see. The selection reader is the same
   * one deploy and identity use, so a form it honours (a project env file, a
   * `COMPOSE_PATH_SEPARATOR`, an interpolation) is not guessed here.
   */
  private async teardownComposeFileSelection(stackName: string): Promise<'stack' | 'not-stack' | 'unknown'> {
    const { composeFileEnvVarSelection } = await import('../utils/authoredComposeArgs');
    try {
      const selection = await composeFileEnvVarSelection(stackName, this.nodeId);
      if (selection.kind === 'absent') return 'not-stack';
      if (selection.kind !== 'value') return 'unknown';
      const entries = selection.value
        .split(selection.pathSeparator)
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '');
      return entries.length > 0 ? 'stack' : 'not-stack';
    } catch (err) {
      if (isDataRestoreFenceError(err)) throw err;
      return 'unknown';
    }
  }

  /**
   * The stack roster plus the entries that could not be checked. A destructive
   * caller can then decide per unreadable entry instead of one unreadable
   * non-stack folder (lost+found, a data directory) blocking every operation.
   *
   * A folder with no standard Compose filename is still a stack when its `.env`
   * selects the files through `COMPOSE_FILE`. It is a claim on the project and
   * its volumes, so a teardown roster that omitted it could attribute those
   * volumes to another stack being deleted. A selection that cannot be read is
   * unreadable, not absent, for the same reason.
   */
  async listStacksForTeardown(): Promise<{ stacks: string[]; unreadable: string[] }> {
    const items = await fsPromises.readdir(this.baseDir, { withFileTypes: true });
    const stacks: string[] = [];
    const unreadable: string[] = [];
    for (const item of items) {
      if (!item.isDirectory() || !item.name || typeof item.name !== 'string') continue;
      const stackDir = path.join(this.baseDir, item.name);
      try {
        if (await this.hasComposeFile(stackDir)) {
          stacks.push(item.name);
          continue;
        }
        const selection = await this.teardownComposeFileSelection(item.name);
        if (selection === 'stack') stacks.push(item.name);
        else if (selection === 'unknown') unreadable.push(item.name);
      } catch (err) {
        if (isDataRestoreFenceError(err)) {
          if (await this.wasStack(item.name, stackDir)) stacks.push(item.name);
          else unreadable.push(item.name);
          continue;
        }
        if ((err as NodeJS.ErrnoException).code === 'STACK_UNREADABLE') {
          unreadable.push(item.name);
          continue;
        }
        throw err;
      }
    }
    return { stacks, unreadable };
  }

  /**
   * Run `work`, which reads or writes `target` (a file or directory under the
   * compose root), as file work the directory fences of a data restore know
   * about: refused with a `DataRestoreFenceError` when `target` is equal to,
   * inside, or around a directory a restore is overwriting (by any spelling,
   * a link included), or cannot be proven clear of one; otherwise registered
   * until `work` settles, so a fence recorded meanwhile waits for it before it
   * captures or swaps anything. Used by the single-file sinks the Compose and
   * env editors and the local Secrets read and write go through
   * (getStackContent, getStackContentWithMtime, saveStackContent, saveStackContentIfUnchanged
   * and the conflict read it answers with, writeFileIfUnchanged,
   * createFileExclusive, readFile, writeFile, saveEnvContent) and by
   * deleteStack; the Files routes have their own admission. When nothing is
   * fenced it costs one spelling walk (a readlink per path component, from the
   * filesystem root, and per component of every link target it follows) and
   * one fence query.
   *
   * `target` is matched and registered by every spelling a link on the way to
   * it gives it, not by its own path alone: a link whose target a restore moved
   * aside after the caller's checks resolves to nothing, and by its own path
   * would look unrelated to the directory it points into, so a write would
   * recreate the file inside that directory or replace the link itself. The
   * spellings are worked out even when nothing is fenced, because a fence
   * recorded while the work runs compares them in its drain.
   */
  private async underDirectoryFences<T>(target: string, work: () => Promise<T>): Promise<T> {
    const { matchFsWorkToFences, admitFsWork } = await import('./recovery/restoreFence');
    const spellings = await linkSpellings(target);
    const match = await matchFsWorkToFences(spellings);
    const admitted = match.refusal ?? admitFsWork(spellings, match.checked);
    if (isDataRestoreFenceError(admitted)) throw admitted;
    try {
      return await work();
    } finally {
      admitted.release();
    }
  }

  /**
   * The stack's compose file as text. The read itself is file work under the
   * directory fences, as in getStackContentWithMtime: refused while the file
   * sits in, or links into, a directory a data restore is overwriting, and
   * otherwise registered so a fence waits for it. A read that fails is asked
   * about the fence again, so a file gone mid-swap answers with the fence.
   */
  async getStackContent(stackName: string): Promise<string> {
    try {
      return await this.readStackContentUnderFences(stackName);
    } catch (error) {
      if (isDataRestoreFenceError(error)) throw error;
      const code = error && typeof error === 'object' && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined;
      if (code === 'SYMLINK_ESCAPE' || code === 'INVALID_PATH' || code === 'INVALID_STACK_NAME') throw error;
      console.error('Error reading stack content:', sanitizeForLog((error as Error)?.message ?? String(error)));
      throw new Error(`Failed to read stack: ${stackName}`);
    }
  }

  /** getStackContent's read, with its failures as they are: no log, no rewording. */
  private async readStackContentUnderFences(stackName: string): Promise<string> {
    const filePath = await this.composeStepUnderFences(stackName, () => this.getComposeFilePath(stackName));
    return this.composeStepUnderFences(
      stackName,
      () => this.underDirectoryFences(filePath, async () => (await readRegularComposeFile(filePath)).content),
    );
  }

  /**
   * Throw the fence's refusal when a compose file the stack's next Compose
   * command opens sits in, or links into, a directory a data restore is
   * overwriting: asked up front by an update, a deploy, an image pull, a
   * rollback, and a recovery generation's restore, which would otherwise
   * write gate evidence, start Compose, restore files, or spend a checked
   * observation before their own read is refused. Any other read failure is not
   * this check's to answer: it is neither logged nor thrown here, and the
   * caller reports it from its own read. A fence recorded after this check is
   * still answered by that later read, by the assembled argv
   * (`refuseIfComposeArgvFenced` in helpers/composeArgvFence), and by each
   * Compose process's own admission at its spawn (`prepareComposeAdmission`).
   *
   * The files asked are the ones that command opens (`composeFilesForCommand`).
   * A root file clear of the fence does not make the project clear when
   * another of those files links into, or is missing from, a directory a
   * restore is overwriting, and a root file an applied Git deployment leaves
   * out is not a refusal. A check of those files that cannot run while a fence is held is
   * answered as the fence's `unproven` refusal, as for the root file. Files an
   * `include:` or `extends:` pulls in are not asked.
   *
   * `pinsComposeFiles` is set by a caller whose command names the discovered
   * files with `-f` whatever the stack's Mesh state: a recovery up, which
   * layers the recovery override last, and a digest-pinned deploy up.
   */
  async refuseIfComposeFenced(stackName: string, options: { pinsComposeFiles?: boolean } = {}): Promise<void> {
    let stackDir: string;
    try {
      stackDir = this.resolveStackDir(stackName);
    } catch {
      // An invalid name has no compose files to ask about; the caller's own read reports it.
      return;
    }
    let readsRoot = true;
    const refusal = await this.composeFenceRefusal(stackDir, async () => {
      const files = await this.composeFilesForCommand(stackName, options.pinsComposeFiles === true);
      readsRoot = files.readsRoot;
      return files.others;
    });
    if (refusal) throw refusal;
    if (!readsRoot) return;
    try {
      await this.readStackContentUnderFences(stackName);
    } catch (error) {
      if (isDataRestoreFenceError(error)) throw error;
    }
  }

  /**
   * The compose files a mutating Compose command for the stack opens, as paths
   * resolved against the stack directory, and whether the root file Sencho
   * reads (getStackContent) is one of them. This is the selection the argv
   * builders in ComposeService make, so it has to follow them:
   * - an applied Git deploy spec's `-f` files; Compose then reads neither
   *   COMPOSE_FILE nor an override, nor the discovered root unless the spec
   *   names it, and Sencho's own update reads render the spec rather than
   *   read the root. An entry the spawn sink refuses (empty, absolute, or escaping
   *   the stack) is left out; the sink refuses the whole deploy for it, so
   *   Compose reads none of them.
   * - else, when the command names its files itself (a recovery up, or a Mesh
   *   or Pilot override layer: `authoredComposePrefix` and
   *   `ensureExplicitComposeFiles`), the root file and the implicit override
   *   it adds. Any `-f` turns COMPOSE_FILE off, so that selection is not this
   *   command's. A recovery up that replays a captured file set names those
   *   files instead; they are known only once the generation is restored, so
   *   that up's own argv asks them (`refuseIfComposeArgvFenced`).
   * - else the entries of a COMPOSE_FILE the stack's env sets, split as
   *   Compose splits them; it replaces override discovery for Compose. The
   *   root file is asked as well, because Sencho reads it itself.
   * - else the root file and the implicit override (see below).
   * Without a spec, when the env sources a COMPOSE_FILE selection comes from
   * cannot be read here, those sources (and the stack `.env`) are asked too:
   * a source a restore holds refuses, and otherwise the selection is not the
   * fence's to answer.
   * The override names are asked in priority order up to the first one
   * present, which is the one Compose and `getOverrideFilename` take
   * (`orderedComposeCandidates`).
   */
  private async composeFilesForCommand(
    stackName: string,
    pinsComposeFiles: boolean,
  ): Promise<{ readsRoot: boolean; others: readonly string[] }> {
    const spec = DatabaseService.getInstance().getGitSource(stackName)?.applied_deploy_spec;
    if (spec && Array.isArray(spec.files) && spec.files.length > 0) {
      return {
        readsRoot: false,
        others: spec.files.filter((file): file is string =>
          typeof file === 'string' && file !== '' && isValidRelativeStackPath(file)),
      };
    }
    const { composeFileEnvVarSelection } = await import('../utils/authoredComposeArgs');
    const selection = await composeFileEnvVarSelection(stackName, this.nodeId);
    // An env source a restore holds may be why a selection is unread: asking
    // them refuses then. A source the reader refuses for its own rules (a link
    // outside the compose root, a size limit) is one Compose may still read,
    // so a selection unread for that reason does not refuse a stack whose
    // sources the fence does not hold. Compose reads those sources for
    // interpolation whichever files the command names.
    const unreadSources = selection.kind === 'value' || selection.kind === 'absent'
      ? []
      : ['.env', ...selection.loadedEnvFiles];
    const { MeshService } = await import('./MeshService');
    const pinned = pinsComposeFiles || await MeshService.getInstance().stackOverrideApplies(this.nodeId, stackName);
    if (!pinned && selection.kind === 'value') {
      // Compose ignores empty entries. Sencho itself still reads the root file
      // during the update (the build-service lookup reads it when no applied
      // Git deployment names the files), so it is asked too.
      return { readsRoot: true, others: selection.value.split(selection.pathSeparator).filter((entry) => entry !== '') };
    }
    // An unread selection's layers are not known here, so the root file and
    // the override are what is asked for it. The override is the one Compose
    // and `getOverrideFilename` pick, the first name present; the names before
    // it are asked too (one that dangles into, or is missing from, a fenced
    // directory may be mid-swap), and the ones after it are not, because no
    // command opens a sibling that the winner shadows.
    const { orderedComposeCandidates } = await import('../helpers/composeExpansionGuard');
    const overrides = await orderedComposeCandidates(this.resolveStackDir(stackName), COMPOSE_OVERRIDE_FILENAMES);
    return { readsRoot: true, others: [...unreadSources, ...overrides] };
  }

  /**
   * Read the resolved compose file along with its mtimeMs, which the route
   * layer surfaces as an ETag for optimistic-concurrency on PUT. The stat
   * and read share a single file descriptor so they observe the same inode
   * state, even if the file is replaced (rename) between the two calls.
   */
  async getStackContentWithMtime(stackName: string): Promise<{ content: string; mtimeMs: number; filename: string }> {
    const untrustedFilePath = await this.composeStepUnderFences(stackName, () => this.getComposeFilePath(stackName));
    // Canonical js/path-injection barrier: resolve against a known-safe root
    // then check the result is contained in that root. The form mirrors
    // CodeQL's documented sanitizer exactly so taint flow recognizes it.
    const baseResolved = path.resolve(this.baseDir);
    const safePath = path.resolve(baseResolved, untrustedFilePath);
    if (!safePath.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    // The stat and read share one non-blocking descriptor (readRegularComposeFile).
    // A read that fails is asked about the fence again: a file gone mid-swap
    // answers with the fence, not as missing.
    return this.composeStepUnderFences(stackName, () => this.underDirectoryFences(safePath, async () => {
      const { content, mtimeMs } = await readRegularComposeFile(safePath);
      return { content, mtimeMs, filename: path.basename(safePath) };
    }));
  }

  /**
   * Publish a managed compose file as a whole. The target may be a link that
   * stays inside the compose root (a stack sharing a main file or an
   * override), so the link is resolved first and its target is replaced;
   * renaming onto the link path would replace the link itself. A reader
   * therefore sees the previous document or the new one, never a prefix, and a
   * failed publication leaves the previous document intact. The existing
   * mode is kept so a restrictive compose file does not widen on save.
   */
  private async publishManagedFile(safePath: string, content: string | Buffer): Promise<void> {
    // Canonical js/path-injection barrier inline with the sinks below. The
    // callers have already contained this path, but static analysis only
    // credits the path.resolve + startsWith form when it sits at the sink.
    const baseResolved = path.resolve(this.baseDir);
    const containedPath = path.resolve(baseResolved, safePath);
    if (!containedPath.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    let target = containedPath;
    let mode: number | undefined;
    let owner: { uid: number; gid: number } | undefined;
    try {
      const stat = await fsPromises.stat(containedPath);
      mode = stat.mode & 0o777;
      owner = { uid: stat.uid, gid: stat.gid };
      target = await fsPromises.realpath(containedPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    await this.writeStackFileAtomic(target, content, {
      createParent: false,
      ...(mode === undefined ? {} : { mode }),
      ...(owner === undefined ? {} : { owner }),
    });
  }

  async saveStackContent(stackName: string, content: string | Buffer): Promise<void> {
    return withStackComposeLock(this.nodeId, stackName, async () => {
      const stackDir = this.resolveStackDir(stackName);
      const filePath = path.join(stackDir, 'compose.yaml');
      await this.composeStepUnderFences(stackName, async () => {
        await this.assertRealWithinBase(filePath);
        await this.assertRealWithinStack(stackName, stackDir);
        await this.assertRealWithinStack(stackName, filePath);
      });
      try {
        // Buffer input is published byte-exact (the encoding option is ignored
        // for Buffers); string input keeps the utf-8 write. Byte-exactness
        // matters to the Git materializer, whose content hashes are computed
        // over raw bytes.
        await this.underDirectoryFences(filePath, () => this.publishManagedFile(filePath, content));
      } catch (error) {
        if (isDataRestoreFenceError(error)) throw error;
        console.error('Error writing file:', error);
        throw new Error(`Failed to save stack: ${stackName}`);
      }
    });
  }

  /**
   * Optimistic-concurrency write: if `expectedMtimeMs` is provided, stat the
   * write target first and return `{ok: false}` with the current content and
   * mtime when they don't match. The route maps that to 412. Mtime comparison
   * uses Math.floor to absorb sub-millisecond jitter from different file
   * systems / Node versions.
   *
   * If the file doesn't exist yet, the write proceeds (no mtime to compare).
   * Returns the new mtimeMs so the route can emit a fresh ETag.
   */
  async saveStackContentIfUnchanged(
    stackName: string,
    content: string,
    expectedMtimeMs: number | null,
    expectedFilename: string | null = null,
  ): Promise<
    | { ok: true; mtimeMs: number; filename: string }
    | { ok: false; reason: 'mtime' | 'source'; currentMtimeMs: number; currentContent: string; filename: string | null }
  > {
    return withStackComposeLock(
      this.nodeId,
      stackName,
      () => this.saveStackContentIfUnchangedUnlocked(stackName, content, expectedMtimeMs, expectedFilename),
    );
  }

  private async saveStackContentIfUnchangedUnlocked(
    stackName: string,
    content: string,
    expectedMtimeMs: number | null,
    expectedFilename: string | null = null,
  ): Promise<
    | { ok: true; mtimeMs: number; filename: string }
    | { ok: false; reason: 'mtime' | 'source'; currentMtimeMs: number; currentContent: string; filename: string | null }
  > {
    // A write resolution refuses a compose file that links out of the stack
    // directory: the save would otherwise land in the shared target, which the
    // read path deliberately follows. A link that dangles into a directory a
    // data restore is overwriting is the fence, not a link out of the stack.
    const resolved = await this.composeStepUnderFences(stackName, () => this.resolveComposeFile(stackName, 'write'));
    if (expectedFilename !== null && (!resolved || resolved.filename !== expectedFilename)) {
      if (!resolved) {
        // The opened file missing from a fenced directory may only be
        // mid-swap: that is the fence, not a different file.
        const refusal = await this.composeFenceRefusal(this.resolveStackDir(stackName));
        if (refusal) throw refusal;
        return { ok: false, reason: 'source', currentMtimeMs: 0, currentContent: '', filename: null };
      }
      const current = await this.readContainedCompose(resolved.absolute);
      return {
        ok: false,
        reason: 'source',
        currentMtimeMs: current.mtimeMs,
        currentContent: current.content,
        filename: resolved.filename,
      };
    }

    const stackDir = this.resolveStackDir(stackName);
    const untrustedFilePath = resolved ? resolved.absolute : path.join(stackDir, 'compose.yaml');
    const filename = resolved ? resolved.filename : 'compose.yaml';
    // Canonical js/path-injection barrier: path.resolve(SAFE_ROOT, untrusted)
    // followed by a single startsWith check, both inline with the sink.
    const baseResolved = path.resolve(this.baseDir);
    const safePath = path.resolve(baseResolved, untrustedFilePath);
    if (!safePath.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    // The resolved file is where the write lands, so ownership is checked again
    // at the sink: a link that appeared after the resolution above is refused
    // rather than followed into another stack's file.
    await this.composeStepUnderFences(stackName, async () => {
      await this.assertRealWithinBase(safePath);
      await this.assertRealWithinStack(stackName, safePath);
    });

    // The comparison and the write are one piece of file work: a fence on the
    // directory the file sits in (through a link into a bind, too) refuses it
    // or waits for it.
    return this.underDirectoryFences(safePath, async () => {
      if (expectedMtimeMs !== null && resolved) {
        let opened: OpenedFile | null = null;
        try {
          // Non-blocking and regular files only, so a FIFO swapped in after
          // the admission fails at once instead of holding the fence's drain.
          opened = await openRegularFile(safePath, fsConstants.O_RDONLY, nonRegularComposeFileError);
          if (Math.floor(opened.stat.mtimeMs) !== Math.floor(expectedMtimeMs)) {
            const currentContent = await opened.fh.readFile('utf-8');
            return { ok: false, reason: 'mtime', currentMtimeMs: opened.stat.mtimeMs, currentContent, filename };
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          if (expectedFilename !== null) {
            return { ok: false, reason: 'source', currentMtimeMs: 0, currentContent: '', filename: null };
          }
        } finally {
          await opened?.fh.close();
        }
      }

      if (expectedFilename !== null) {
        const latest = await this.resolveComposeFile(stackName, 'write');
        if (!latest || latest.filename !== expectedFilename) {
          if (!latest) {
            return { ok: false, reason: 'source', currentMtimeMs: 0, currentContent: '', filename: null };
          }
          const current = await this.readContainedCompose(latest.absolute);
          return {
            ok: false,
            reason: 'source',
            currentMtimeMs: current.mtimeMs,
            currentContent: current.content,
            filename: latest.filename,
          };
        }
      }

      await this.publishManagedFile(safePath, content);
      const newStat = await fsPromises.stat(safePath);
      return { ok: true, mtimeMs: newStat.mtimeMs, filename };
    });
  }

  private async readContainedCompose(untrustedFilePath: string): Promise<{ content: string; mtimeMs: number }> {
    const baseResolved = path.resolve(this.baseDir);
    const safePath = path.resolve(baseResolved, untrustedFilePath);
    if (!safePath.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    await this.assertRealWithinBase(safePath);
    // The conflict answer carries these bytes back to the editor, so the read is
    // file work on the file actually read: a link into a fenced directory is
    // refused like the editor's own read, never answered with what is mid-restore.
    // Opened as the editor's read is, so a FIFO cannot hold the fence's drain.
    return this.underDirectoryFences(safePath, () => readRegularComposeFile(safePath));
  }

  /**
   * Read one layer of a stack's compose declaration: the resolved main file,
   * an applied Git file, or the hand-authored override. The mesh declaration
   * reader uses the returned names to decide whether a saved port claim is
   * still owned, so this read has to be at least as strict as the canonical
   * compose read.
   *
   * Containment is checked on the real target, so a link that stays inside the
   * compose root is followed (the supported sharing shape) and one that leaves
   * it is refused. The descriptor is opened non-blocking and its own type is
   * authoritative, so a directory, FIFO, or socket named like a compose layer
   * is refused instead of parking the caller on a read that waits for a writer.
   * A file that changes while it is being read is refused too: a half-written
   * save is not an authored declaration.
   *
   * Throws for every refusal, including `SYMLINK_ESCAPE`, `NOT_A_FILE`, and
   * `COMPOSE_LAYER_UNSTABLE`. Callers that release a saved claim must treat any
   * throw as unknown and keep the claim.
   *
   * `publishedBySencho` is true only when the layer is still the document
   * Sencho published through the stage-and-rename helper in this process. A
   * file read from disk cannot show that its writer has finished, so a caller
   * that releases a saved claim trusts a layer only when this holds.
   *
   * `ownerFolder` names the top-level folder of the compose root that holds the
   * layer's real file, or null when it sits directly in the root. It differs
   * from `stackName` for a layer shared through an in-root link. A multi-file
   * publication brackets the folder it writes, so a caller that trusts the
   * layer as part of a whole declaration also checks that folder's bracket.
   */
  async readComposeLayer(
    stackName: string,
    relFile: string,
  ): Promise<{ content: string; mtimeMs: number; publishedBySencho: boolean; ownerFolder: string | null }> {
    if (relFile === '' || !isValidRelativeStackPath(relFile)) {
      throw Object.assign(new Error('Invalid compose layer path'), { code: 'INVALID_PATH' });
    }
    const stackDir = this.resolveStackDir(stackName);
    await this.assertRealWithinBase(stackDir);
    await this.assertRealWithinStack(stackName, stackDir);

    // Canonical js/path-injection barrier inline with the open sink, mirroring
    // the other compose reads in this file.
    const baseResolved = path.resolve(this.baseDir);
    const layerPath = path.resolve(baseResolved, stackName, relFile);
    if (!layerPath.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    await this.assertRealWithinBase(layerPath);

    // Resolve the leaf first and refuse a leaf that is a link at open time.
    // A link swapped between the containment check and the open would
    // otherwise be followed to a file the compose root does not own.
    const realLayerPath = await fsPromises.realpath(layerPath);
    const realBase = path.resolve(await fsPromises.realpath(this.baseDir));
    if (!realLayerPath.startsWith(realBase + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory via symlink'), { code: 'SYMLINK_ESCAPE' });
    }

    const fh = await fsPromises.open(
      realLayerPath,
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW || 0),
    );
    try {
      const before = await fh.stat();
      if (!before.isFile()) throw nonRegularComposeFileError(path.basename(layerPath));
      const content = await fh.readFile('utf-8');
      const after = await fh.stat();
      if (after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        throw Object.assign(
          new Error('Compose layer changed while it was being read'),
          { code: 'COMPOSE_LAYER_UNSTABLE' },
        );
      }
      const published = atomicPublications.get(realLayerPath);
      const publishedBySencho = published !== undefined
        && published.ino === after.ino
        && published.size === after.size
        && published.mtimeMs === after.mtimeMs;
      const [ownerFolder, ...rest] = path.relative(realBase, realLayerPath).split(path.sep);
      return {
        content,
        mtimeMs: after.mtimeMs,
        publishedBySencho,
        ownerFolder: rest.length > 0 ? ownerFolder : null,
      };
    } finally {
      await fh.close();
    }
  }

  /**
   * Optimistic-concurrency write for an env file under a stack directory (the
   * path was already validated by the caller).
   *
   * `stackName` is the stack the write is authorized for, and the target must
   * resolve inside that stack's own directory: an env file that links into
   * another stack is refused, exactly like a compose save, so a stack-scoped
   * save never lands in another stack's file. A link that stays inside the
   * stack keeps working.
   */
  async writeFileIfUnchanged(
    stackName: string,
    untrustedTargetPath: string,
    content: string,
    expectedMtimeMs: number | null,
  ): Promise<
    | { ok: true; mtimeMs: number }
    | { ok: false; currentMtimeMs: number; currentContent: string }
  > {
    return withStackComposeLock(
      this.nodeId,
      stackName,
      () => this.writeFileIfUnchangedUnlocked(stackName, untrustedTargetPath, content, expectedMtimeMs),
    );
  }

  private async writeFileIfUnchangedUnlocked(
    stackName: string,
    untrustedTargetPath: string,
    content: string,
    expectedMtimeMs: number | null,
  ): Promise<
    | { ok: true; mtimeMs: number }
    | { ok: false; currentMtimeMs: number; currentContent: string }
  > {
    // Canonical js/path-injection barrier: path.resolve(SAFE_ROOT, untrusted)
    // followed by a single startsWith check, both inline with the sink.
    const baseResolved = path.resolve(this.baseDir);
    const safePath = path.resolve(baseResolved, untrustedTargetPath);
    if (!safePath.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    await this.assertRealWithinBase(safePath);
    await this.assertRealWithinStack(stackName, safePath);

    return this.underDirectoryFences(safePath, async () => {
      if (expectedMtimeMs !== null) {
        let opened: OpenedFile | null = null;
        try {
          // Non-blocking and regular files only, here and at the write below,
          // so a FIFO swapped in after the admission fails at once instead of
          // holding the fence's drain.
          opened = await openRegularFile(safePath, fsConstants.O_RDONLY, nonRegularEnvTargetError);
          if (Math.floor(opened.stat.mtimeMs) !== Math.floor(expectedMtimeMs)) {
            const currentContent = await opened.fh.readFile('utf-8');
            return { ok: false, currentMtimeMs: opened.stat.mtimeMs, currentContent };
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        } finally {
          await opened?.fh.close();
        }
      }

      // The containment barrier sits inline with the sink, where static
      // analysis credits it.
      const baseResolved = path.resolve(this.baseDir);
      const contained = path.resolve(baseResolved, safePath);
      if (!contained.startsWith(baseResolved + path.sep)) {
        throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
      }
      await writeRegularEnvFile(contained, content, 'utf-8');
      const newStat = await fsPromises.stat(contained);
      return { ok: true, mtimeMs: newStat.mtimeMs };
    });
  }

  /**
   * Exclusive create for the editor's first save on a stack with no env file.
   * Fails when the target already exists so a stale client can never overwrite
   * a file it has not read; the caller turns that into the same 412 conflict
   * the optimistic-concurrency path uses. The path is resolved and contained
   * like writeFileIfUnchanged.
   */
  async createFileExclusive(
    untrustedTargetPath: string,
    content: string,
  ): Promise<
    | { ok: true; mtimeMs: number }
    | { ok: false; currentMtimeMs: number; currentContent: string }
  > {
    const target = path.resolve(this.baseDir, untrustedTargetPath);
    const stackName = path.relative(this.baseDir, target).split(path.sep)[0] || '';
    return withStackComposeLock(
      this.nodeId,
      stackName,
      () => this.createFileExclusiveUnlocked(untrustedTargetPath, content),
    );
  }

  private async createFileExclusiveUnlocked(
    untrustedTargetPath: string,
    content: string,
  ): Promise<
    | { ok: true; mtimeMs: number }
    | { ok: false; currentMtimeMs: number; currentContent: string }
  > {
    const baseResolved = path.resolve(this.baseDir);
    const safePath = path.resolve(baseResolved, untrustedTargetPath);
    if (!safePath.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    await this.assertRealWithinBase(safePath);
    return this.underDirectoryFences(safePath, () => this.createContainedFileExclusive(safePath, content));
  }

  private async createContainedFileExclusive(
    safePath: string,
    content: string,
  ): Promise<
    | { ok: true; mtimeMs: number }
    | { ok: false; currentMtimeMs: number; currentContent: string }
  > {

    let fh: import('fs/promises').FileHandle | null = null;
    try {
      // O_EXCL makes creation atomic; O_NOFOLLOW keeps a symlink planted after
      // the containment check from ever being followed. On Linux a symlink at
      // the target surfaces as EEXIST and goes through the conflict read below.
      // A missing parent (the stack directory was deleted after the caller's
      // existence check) surfaces as ENOENT and is left to the route, which
      // reports the vanished stack instead of recreating the directory.
      fh = await fsPromises.open(
        safePath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
      );
      await fh.writeFile(content, 'utf-8');
      await fh.close();
      fh = null;
      const newStat = await fsPromises.stat(safePath);
      return { ok: true, mtimeMs: newStat.mtimeMs };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        // The path exists. A symlink can be planted at the target between the
        // pre-open containment check and the failed exclusive open, so repeat
        // the check and read through a handle that never follows a link: the
        // conflict payload must not become a way to read outside the compose
        // root. A vanished or linked target is refused as an invalid path;
        // EISDIR (a directory) and NOT_A_FILE (a FIFO or socket) propagate and
        // the route answers 409.
        await this.assertRealWithinBase(safePath);
        let reader: OpenedFile | null = null;
        try {
          // Non-blocking and regular files only, so a FIFO at the target
          // cannot hold the lease this read runs under.
          reader = await openRegularFile(safePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW, nonRegularEnvTargetError);
          const currentContent = await reader.fh.readFile('utf-8');
          return { ok: false, currentMtimeMs: reader.stat.mtimeMs, currentContent };
        } catch (readErr) {
          const code = (readErr as NodeJS.ErrnoException).code;
          if (code === 'ELOOP') {
            throw Object.assign(new Error('Env target is a symlink; refusing to follow it'), { code: 'INVALID_PATH' });
          }
          if (code === 'ENOENT') {
            throw Object.assign(new Error('Env target vanished during the conflict read'), { code: 'INVALID_PATH' });
          }
          throw readErr;
        } finally {
          await reader?.fh.close();
        }
      }
      if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
        throw Object.assign(new Error('Env target is a symlink; refusing to follow it'), { code: 'INVALID_PATH' });
      }
      // The exclusive open may have created the file before the write failed
      // (ENOSPC, EIO): remove the leftover so a retry can create again and
      // Compose never reads a partial env file the operator never wrote. The
      // path must still name the same file this call created (same inode and
      // size), so a replacement by another actor is never deleted; the window
      // between that check and the unlink is accepted (a stack-dir writer can
      // already do worse, and leaving the file is the safe failure). Best
      // effort, preserving the original error.
      if (fh) {
        let createdIno: number | null = null;
        let createdSize = -1;
        try {
          const created = await fh.stat();
          createdIno = created.ino;
          createdSize = created.size;
        } catch { /* ignore: still close below */ }
        await fh.close().catch(() => {});
        fh = null;
        try {
          const current = await fsPromises.lstat(safePath);
          if (createdIno !== null && current.ino === createdIno && current.size === createdSize) {
            await fsPromises.unlink(safePath);
          }
        } catch { /* best effort */ }
      }
      throw err;
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }

  async statMtime(untrustedTargetPath: string): Promise<number | null> {
    const baseResolved = path.resolve(this.baseDir);
    const safePath = path.resolve(baseResolved, untrustedTargetPath);
    if (!safePath.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    await this.assertRealWithinBase(safePath);
    try {
      const stat = await fsPromises.stat(safePath);
      return stat.mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async envExists(stackName: string): Promise<boolean> {
    const stackDir = this.resolveStackDir(stackName);
    // Canonical js/path-injection barrier inline with the access sink, the
    // same pattern backupStackFiles/restoreStackFiles use: stackName is
    // already validated by resolveStackDir above, but static analysis only
    // credits the containment check when it sits at the sink itself.
    const baseResolved = path.resolve(this.baseDir);
    const target = path.resolve(stackDir, '.env');
    if (!target.startsWith(baseResolved + path.sep)) {
      return false;
    }
    try {
      await this.assertRealWithinBase(target);
      await fsPromises.access(target);
      return true;
    } catch {
      return false;
    }
  }

  async readFile(filePath: string, encoding: BufferEncoding = 'utf-8'): Promise<string> {
    this.assertWithinBase(filePath);
    // Canonical js/path-injection barrier inline with the read sink: static
    // analysis only credits the containment check when it sits here, the same
    // pattern envExists and backupStackFiles use.
    const baseResolved = path.resolve(this.baseDir);
    const safePath = path.resolve(baseResolved, filePath);
    if (!safePath.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    await this.assertRealWithinBase(safePath);
    return this.underDirectoryFences(safePath, async () => {
      // The containment barrier sits inline with the sink, where static
      // analysis credits it.
      const baseResolved = path.resolve(this.baseDir);
      const contained = path.resolve(baseResolved, safePath);
      if (!contained.startsWith(baseResolved + path.sep)) {
        throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
      }
      // Non-blocking and regular files only, so a FIFO cannot hold the lease.
      const { fh } = await openRegularFile(contained, fsConstants.O_RDONLY, nonRegularEnvTargetError);
      try {
        return await fh.readFile(encoding);
      } finally {
        await fh.close();
      }
    });
  }

  /**
   * Open an env file without blocking and refuse the descriptor unless it is a
   * regular file.
   *
   * Compose loads env files for interpolation on every run, and a path that
   * became a FIFO after a caller-side check would hold a blocking read until a
   * writer appears. The type is decided on the descriptor that is then read
   * (O_NONBLOCK has no effect on a regular file), so no check/open gap can
   * sleep and no second lookup can redirect the read to another file. A socket
   * cannot be opened at all and a directory is not openable for reading on
   * every platform, so both are refused as the same unusable input.
   */
  private async openRegularEnvFile(
    filePath: string,
    label: string,
  ): Promise<import('fs/promises').FileHandle> {
    let fh: import('fs/promises').FileHandle;
    try {
      fh = await fsPromises.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENXIO' || code === 'EISDIR') throw nonRegularEnvFileError(label);
      throw error;
    }
    try {
      if (!(await fh.stat()).isFile()) throw nonRegularEnvFileError(label);
      return fh;
    } catch (error) {
      await fh.close().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Read an env file only when the descriptor is a regular file. Used for the
   * interpolation env files a Compose run is told to load, where a FIFO with no
   * writer must produce a refusal instead of a wait.
   */
  async readEnvFile(filePath: string, encoding: BufferEncoding = 'utf-8'): Promise<string> {
    this.assertWithinBase(filePath);
    await this.assertRealWithinBase(filePath);
    const fh = await this.openRegularEnvFile(filePath, path.basename(filePath));
    try {
      return await fh.readFile(encoding);
    } finally {
      await fh.close();
    }
  }

  async writeFile(filePath: string, content: string, encoding: BufferEncoding = 'utf-8'): Promise<void> {
    const relative = path.relative(this.baseDir, path.resolve(this.baseDir, filePath));
    const stackName = relative.split(path.sep)[0] || '';
    return withStackComposeLock(this.nodeId, stackName, () => this.writeFileUnlocked(filePath, content, encoding));
  }

  private async writeFileUnlocked(filePath: string, content: string, encoding: BufferEncoding = 'utf-8'): Promise<void> {
    this.assertWithinBase(filePath);
    await this.assertRealWithinBase(filePath);
    return this.underDirectoryFences(filePath, async () => {
      // The containment barrier sits inline with the sink, where static
      // analysis credits it.
      const baseResolved = path.resolve(this.baseDir);
      const contained = path.resolve(baseResolved, filePath);
      if (!contained.startsWith(baseResolved + path.sep)) {
        throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
      }
      return writeRegularEnvFile(contained, content, encoding);
    });
  }

  async access(filePath: string): Promise<void> {
    this.assertWithinBase(filePath);
    await this.assertRealWithinBase(filePath);
    return fsPromises.access(filePath);
  }

  async getEnvContent(stackName: string): Promise<string> {
    const base = path.resolve(this.baseDir);
    const envPath = path.resolve(base, path.basename(stackName), '.env');
    if (!isPathWithinBase(envPath, base)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    await this.assertRealWithinBase(envPath);
    try {
      // The project .env is read for interpolation on every Compose run, so a
      // FIFO that replaced it would hold this read until a writer appears. The
      // descriptor is opened non-blocking and its type is checked before the
      // read, so no check/open gap can sleep.
      const fh = await this.openRegularEnvFile(envPath, `${path.basename(stackName)}/.env`);
      try {
        return await fh.readFile('utf-8');
      } finally {
        await fh.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('Error reading env file:', error);
      }
      throw error;
    }
  }

  async saveEnvContent(stackName: string, content: string): Promise<void> {
    return withStackComposeLock(this.nodeId, stackName, () => this.saveEnvContentUnlocked(stackName, content));
  }

  private async saveEnvContentUnlocked(stackName: string, content: string): Promise<void> {
    const stackDir = this.resolveStackDir(stackName);
    const envPath = path.join(stackDir, '.env');
    await this.assertRealWithinBase(envPath);
    // The write follows the path, so ownership is checked at the sink: a .env
    // that links into another stack is refused rather than overwritten.
    await this.assertRealWithinStack(stackName, envPath);
    try {
      await this.underDirectoryFences(envPath, async () => {
        // The containment barrier sits inline with the sink, where static
        // analysis credits it.
        const baseResolved = path.resolve(this.baseDir);
        const contained = path.resolve(baseResolved, envPath);
        if (!contained.startsWith(baseResolved + path.sep)) {
          throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
        }
        await writeRegularEnvFile(contained, content, 'utf-8');
      });
    } catch (error) {
      if (isDataRestoreFenceError(error)) throw error;
      console.error('Error writing env file:', error);
      throw new Error(`Failed to save env file for stack: ${stackName}`);
    }
  }

  /**
   * Create a stack directory when it is absent, without publishing a compose
   * file. Fleet snapshot restore uses this so an archive can be applied to a
   * stack that does not exist on the target node yet, which every stack in a
   * recovered archive is on a fresh instance.
   */
  async ensureStackDir(stackName: string): Promise<boolean> {
    const stackDir = this.resolveStackDir(stackName);
    await this.assertRealWithinBase(stackDir);
    if (DatabaseService.getInstance().hasBlockingDeletionIntent(this.nodeId, stackName)) {
      throw Object.assign(
        new Error(`Stack "${stackName}" has a deletion in progress and cannot be restored until cleanup finishes.`),
        { code: 'stack_deletion_in_progress' },
      );
    }
    const baseResolved = path.resolve(this.baseDir);
    const resolvedDir = path.resolve(stackDir);
    if (!resolvedDir.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    try {
      await fsPromises.access(resolvedDir);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await fsPromises.mkdir(resolvedDir, { recursive: true });
    return true;
  }

  async createStack(stackName: string): Promise<void> {
    if (DatabaseService.getInstance().hasBlockingDeletionIntent(this.nodeId, stackName)) {
      throw new Error(
        `Stack "${stackName}" has a deletion in progress and cannot be created until cleanup finishes.`,
      );
    }
    const stackDir = this.resolveStackDir(stackName);
    await this.assertRealWithinBase(stackDir);

    try {
      await fsPromises.access(stackDir);
      throw new Error(`Stack "${stackName}" already exists`);
    } catch (error: any) {
      if (error.message.includes('already exists')) throw error;
    }

    await fsPromises.mkdir(stackDir, { recursive: true });

    const boilerplate = `services:
  app:
    image: nginx:latest
    restart: always
    # Uncomment to expose a host port:
    # ports:
    #   - "8080:80"
`;
    try {
      await this.publishManagedFile(path.join(stackDir, 'compose.yaml'), boilerplate);
    } catch (error) {
      console.error('Error creating stack:', error);
      throw new Error(`Failed to create stack: ${stackName}`);
    }
  }

  /**
   * Remove non-canonical root Compose filenames so discovery cannot shadow
   * compose.yaml. Filename set is fixed inside this method. ENOENT is success;
   * other unlink failures are logged and skipped.
   */
  async removeAlternateRootComposeFiles(stackName: string): Promise<void> {
    const stackDir = this.resolveStackDir(stackName);
    await this.assertRealWithinBase(stackDir);
    const baseResolved = path.resolve(this.baseDir);
    for (const file of COMPOSE_ROOT_FILENAMES) {
      if (file === 'compose.yaml') continue;
      // Containment barrier at the unlink sink (same pattern as rollback orphan removal).
      const target = path.resolve(baseResolved, path.join(stackDir, file));
      if (!target.startsWith(baseResolved + path.sep)) {
        throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
      }
      try {
        await fsPromises.unlink(target);
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        console.warn(
          `[FileSystemService] Could not remove alternate compose file ${sanitizeForLog(file)} in stack ${sanitizeForLog(stackName)}:`,
          sanitizeForLog((e as Error)?.message ?? String(e)),
        );
      }
    }
  }

  /**
   * Whether `removeAlternateRootComposeFiles` would find a file to remove. A
   * name that cannot be checked counts as one.
   */
  async hasAlternateRootComposeFiles(stackName: string): Promise<boolean> {
    const stackDir = this.resolveStackDir(stackName);
    await this.assertRealWithinBase(stackDir);
    const baseResolved = path.resolve(this.baseDir);
    for (const file of COMPOSE_ROOT_FILENAMES) {
      if (file === 'compose.yaml') continue;
      // Containment barrier at the lstat sink.
      const target = path.resolve(baseResolved, path.join(stackDir, file));
      if (!target.startsWith(baseResolved + path.sep)) {
        throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
      }
      try {
        await fsPromises.lstat(target);
        return true;
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return true;
      }
    }
    return false;
  }

  public async deleteStack(stackName: string): Promise<void> {
    return withStackComposeLock(this.nodeId, stackName, () => this.deleteStackUnlocked(stackName));
  }

  private async deleteStackUnlocked(stackName: string): Promise<void> {
    const stackDir = this.resolveStackDir(stackName);
    await this.assertRealWithinBase(stackDir);
    try {
      // Removing the stack directory removes every directory inside it, so it
      // is refused while a restore overwrites one of them.
      await this.underDirectoryFences(stackDir, async () => {
        // The containment barrier sits inline with the sink, where static
        // analysis credits it.
        const baseResolved = path.resolve(this.baseDir);
        const contained = path.resolve(baseResolved, stackDir);
        if (!contained.startsWith(baseResolved + path.sep)) {
          throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
        }
        await fsPromises.rm(contained, { recursive: true, force: true });
      });
    } catch (error: unknown) {
      if (isDataRestoreFenceError(error)) throw error;
      const fsError = error as NodeJS.ErrnoException;
      if (fsError.code === 'ENOENT') return;
      console.error('Error deleting stack directory:', fsError.message);
      throw new Error(`Failed to delete stack directory: ${fsError.message}`);
    }
    // A mixture of layers that no longer exists must not mark a stack created
    // later under the same name as unknown.
    forgetAbandonedDeclarationSet(stackDir);
  }

  getBaseDir(): string {
    return this.baseDir;
  }

  private async firstComposeFilename(dir: string): Promise<string | null> {
    this.assertWithinBase(dir);
    for (const file of COMPOSE_ROOT_FILENAMES) {
      try {
        await fsPromises.access(path.join(dir, file));
        return file;
      } catch {
        // continue
      }
    }
    return null;
  }

  /**
   * Compose file to surface for adopt: prefer the four canonical names (same
   * access probe as firstComposeFilename, including weird/unreadable entries),
   * then any other regular .yml/.yaml file that is not a compose override.
   */
  private async firstAdoptComposeFilename(dir: string): Promise<string | null> {
    const canonical = await this.firstComposeFilename(dir);
    if (canonical) return canonical;

    this.assertWithinBase(dir);
    let entries: Dirent[];
    try {
      entries = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch (error) {
      console.warn(
        '[FileSystemService] Failed to read directory during adopt scan:',
        sanitizeForLog((error as Error)?.message ?? String(error)),
      );
      return null;
    }
    const yamlFiles = entries
      .filter((e) => e.isFile() && typeof e.name === 'string' && isAdoptYamlFilename(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
    return yamlFiles[0] ?? null;
  }

  private async readComposeCandidate(filePath: string): Promise<{ content: string | null; oversized: boolean }> {
    this.assertWithinBase(filePath);
    let fh: import('fs/promises').FileHandle | null = null;
    try {
      // Resolve symlinks and confirm the real target is still inside the compose
      // directory before reading (matches resolveSafeStackPath). A symlinked
      // compose file or symlinked parent must not expose a file outside the
      // compose dir through the preview.
      const realPath = await fsPromises.realpath(filePath);
      if (!isPathWithinBase(realPath, this.baseDir)) {
        console.warn('[FileSystemService] Skipping import candidate that escapes the compose directory:', sanitizeForLog(filePath));
        return { content: null, oversized: false };
      }
      // Open the canonical path once and stat/read on the same descriptor so the
      // size check and the read observe the same inode (no time-of-check/use race).
      fh = await fsPromises.open(realPath, 'r');
      const stat = await fh.stat();
      if (!stat.isFile()) return { content: null, oversized: false };
      if (stat.size > IMPORT_MAX_PREVIEW_BYTES) return { content: null, oversized: true };
      // Read at most stat.size (<= cap) bytes so a file that grows after the
      // stat cannot push this buffer past the cap.
      const buffer = Buffer.alloc(stat.size);
      const { bytesRead } = await fh.read(buffer, 0, stat.size, 0);
      return { content: buffer.subarray(0, bytesRead).toString('utf-8'), oversized: false };
    } catch (error) {
      // The file existed at probe time, so a failure here (permission, I/O) is
      // worth a server-side line even though the scan degrades gracefully and the
      // route reports it to the user.
      console.warn('[FileSystemService] Failed to read import candidate:', sanitizeForLog((error as Error)?.message ?? String(error)));
      return { content: null, oversized: false };
    } finally {
      if (fh) await fh.close();
    }
  }

  /**
   * Shared placement walk for import discovery and counting. Yields the same
   * candidates findImportCandidates surfaces (including weird/unreadable files
   * that readComposeCandidate returns content:null for). Loose-root and nested
   * candidates accept any .yml/.yaml except compose override filenames; a
   * top-level subdirectory is still a stack only when it has a canonical
   * compose filename. Stops after `limit` yields.
   */
  private async *enumerateImportCandidates(limit: number): AsyncGenerator<ImportCandidateMeta> {
    let yielded = 0;
    let entries: Dirent[];
    try {
      entries = await fsPromises.readdir(this.baseDir, { withFileTypes: true });
    } catch (error) {
      console.warn('[FileSystemService] Failed to scan compose directory for import:', sanitizeForLog((error as Error)?.message ?? String(error)));
      return;
    }

    for (const entry of entries) {
      if (yielded >= limit) return;
      if (!entry.name || typeof entry.name !== 'string') continue;

      if (entry.isFile()) {
        if (isAdoptYamlFilename(entry.name)) {
          yielded++;
          yield { name: '', composeFile: entry.name, location: entry.name, status: 'loose-root' };
        }
        continue;
      }
      if (!entry.isDirectory()) continue;

      const dir = path.join(this.baseDir, entry.name);
      // Canonical compose here means already a stack. Non-canonical yaml in this
      // folder (e.g. plex/plex.yml) is neither a stack nor an adopt candidate:
      // promoting with destName equal to the folder would conflict on disk.
      const topCompose = await this.firstComposeFilename(dir);
      if (topCompose) continue;

      let children: Dirent[];
      try {
        children = await fsPromises.readdir(dir, { withFileTypes: true });
      } catch (error) {
        console.warn('[FileSystemService] Failed to read subdirectory during import scan:', sanitizeForLog((error as Error)?.message ?? String(error)));
        continue;
      }
      for (const child of children) {
        if (yielded >= limit) return;
        if (!child.isDirectory() || !child.name || typeof child.name !== 'string') continue;
        const childDir = path.join(dir, child.name);
        const childCompose = await this.firstAdoptComposeFilename(childDir);
        if (childCompose) {
          yielded++;
          yield {
            name: child.name,
            composeFile: childCompose,
            location: `${entry.name}/${child.name}/${childCompose}`,
            status: 'nested',
          };
        }
      }
    }
  }

  /**
   * Count adopt candidates with 101st lookahead: truncated is true only when
   * more than maxCandidates exist.
   */
  async countImportCandidates(maxCandidates = 100): Promise<{ count: number; truncated: boolean }> {
    let count = 0;
    for await (const _ of this.enumerateImportCandidates(maxCandidates + 1)) {
      count++;
    }
    if (count > maxCandidates) {
      return { count: maxCandidates, truncated: true };
    }
    return { count, truncated: false };
  }

  /**
   * Scan the compose directory for compose files that are not yet stacks: loose
   * files at the root and compose files one directory too deep. A top-level
   * subdirectory with a compose file is already a stack, so it is skipped, not
   * surfaced. Read-only. Bounded by `maxCandidates` and by a single level of
   * nesting so a deep tree cannot make this walk unbounded.
   */
  async findImportCandidates(maxCandidates = 100): Promise<ImportCandidateRaw[]> {
    const candidates: ImportCandidateRaw[] = [];
    for await (const meta of this.enumerateImportCandidates(maxCandidates)) {
      const filePath = meta.status === 'loose-root'
        ? path.join(this.baseDir, meta.composeFile)
        : path.join(this.baseDir, ...meta.location.split('/'));
      const loaded = await this.readComposeCandidate(filePath);
      candidates.push({ ...meta, ...loaded });
    }
    return candidates;
  }

  /**
   * Move a discovered import candidate into its own top-level stack directory so
   * auto-discovery (getStacks) picks it up. This is the single write path of the
   * guided import flow and only runs on an explicit, per-file user action.
   *
   * A `loose-root` file is moved into <base>/<destName>/: only the chosen
   * compose file moves, so sibling files referenced by a relative path
   * (e.g. a root .env) stay where they are. A `nested` stack directory
   * (<parent>/<child>) is promoted whole to <base>/<destName>, preserving its
   * .env and any other files. Non-canonical basenames (anything other than the
   * four managed compose names) are renamed to compose.yaml so getStacks sees
   * the new stack, matching migrateFlatToDirectory.
   *
   * Never overwrites: a pre-existing destination is a conflict. Source and
   * destination are both confirmed to resolve inside the compose directory
   * before the rename, mirroring readComposeCandidate / resolveSafeStackPath.
   */
  async importCandidateIntoStack(
    candidate: MovableImportCandidate,
    destName: string,
  ): Promise<void> {
    // Validate the name, then re-establish containment inline at the sinks below
    // (path.resolve against the safe base + a single startsWith). resolveStackDir
    // applies the same check, but only the inline form is credited by static
    // analysis, matching the read and backup paths in this file.
    if (!isValidStackName(destName)) {
      throw Object.assign(new Error('Invalid stack name'), { code: 'INVALID_STACK_NAME' });
    }
    const baseResolved = path.resolve(this.baseDir);
    const destDir = path.resolve(baseResolved, destName);
    if (!destDir.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Invalid stack name'), { code: 'INVALID_STACK_NAME' });
    }

    // No overwrite: the destination stack must not already exist. ENOENT is the
    // expected happy path; any other access error (e.g. EACCES) should surface.
    try {
      await fsPromises.access(destDir);
      throw Object.assign(new Error(`A stack named "${destName}" already exists`), { code: 'DEST_EXISTS' });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'DEST_EXISTS') throw error;
      if (code !== 'ENOENT') throw error;
    }

    // The on-disk source the candidate points at, confirmed within the base.
    const source = path.resolve(this.baseDir, candidate.location);
    this.assertWithinBase(source);

    if (candidate.status === 'loose-root') {
      const realSource = await this.realPathWithinBase(source);
      // Build the relocated file path through the same inline containment barrier so
      // the rename target is a credited safe path. composeFile is a basename from
      // the scan (any .yml/.yaml except overrides); containment is re-checked here.
      assertSafeComposeBasename(candidate.composeFile);
      // Non-canonical names (e.g. nginx.yml) become compose.yaml so getStacks picks
      // them up, matching migrateFlatToDirectory. Canonical names keep their basename.
      const destComposePath = path.resolve(baseResolved, destName, adoptDestComposeBasename(candidate.composeFile));
      if (!destComposePath.startsWith(baseResolved + path.sep)) {
        throw Object.assign(new Error('Invalid path'), { code: 'INVALID_PATH' });
      }
      // Non-recursive mkdir is the atomic no-overwrite guard: if the destination
      // appeared between the access() precheck above and here, this throws
      // EEXIST (mapped to a 409 conflict) instead of merging into the existing
      // directory and letting the rename clobber a same-named file.
      await fsPromises.mkdir(destDir);
      try {
        await fsPromises.rename(realSource, destComposePath);
      } catch (error) {
        // mkdir just created destDir empty; a failed rename would otherwise strand
        // it, and a retry with the same name would then hit the access() precheck
        // and 409 for a stack that was never created. Remove the empty dir we made
        // (best-effort, only ever empty) and rethrow the original failure.
        await fsPromises.rmdir(destDir).catch(() => undefined);
        throw error;
      }
      return;
    }

    if (candidate.status === 'nested') {
      // Promote the whole child directory (<parent>/<child>) one level up so the
      // stack keeps its .env and any sibling files.
      const sourceDir = path.dirname(source);
      this.assertWithinBase(sourceDir);
      const realSourceDir = await this.realPathWithinBase(sourceDir);
      // The directory can be real and within the base while the compose file inside
      // it symlinks out of the base. Confirm the compose file resolves within the
      // (real) source directory, otherwise the symlink rides the directory move into
      // a stack folder and the editor would later follow it to the out-of-base file.
      const realCompose = await this.realPathWithinBase(source);
      if (!isPathWithinBase(realCompose, realSourceDir)) {
        throw Object.assign(new Error('Compose file escapes the import directory'), { code: 'INVALID_PATH' });
      }
      // Non-canonical basenames become compose.yaml after promotion. Preflight so a
      // sibling compose.yaml cannot strand the folder after the directory move.
      const destBasename = adoptDestComposeBasename(candidate.composeFile);
      const needsComposeRename = destBasename !== candidate.composeFile;
      if (needsComposeRename) {
        assertSafeComposeBasename(candidate.composeFile);
        try {
          await fsPromises.access(path.join(realSourceDir, destBasename));
          throw Object.assign(
            new Error(`Cannot rename ${candidate.composeFile} to ${destBasename}: destination already exists`),
            { code: 'DEST_EXISTS' },
          );
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code === 'DEST_EXISTS') throw error;
          if (code !== 'ENOENT') throw error;
        }
      }
      await fsPromises.rename(realSourceDir, destDir);
      if (needsComposeRename) {
        const fromPath = path.resolve(destDir, candidate.composeFile);
        const toPath = path.resolve(destDir, destBasename);
        if (!fromPath.startsWith(destDir + path.sep) || !toPath.startsWith(destDir + path.sep)) {
          // Directory already moved; roll it back before failing.
          await fsPromises.rename(destDir, realSourceDir).catch(() => undefined);
          throw Object.assign(new Error('Invalid path'), { code: 'INVALID_PATH' });
        }
        try {
          await fsPromises.rename(fromPath, toPath);
        } catch (error) {
          // Roll the directory back to its nested path so the candidate stays
          // adoptable and a retry is not blocked by DEST_EXISTS on destName.
          await fsPromises.rename(destDir, realSourceDir).catch(() => undefined);
          throw error;
        }
      }
      return;
    }

    // Exhaustiveness guard: the union is loose-root | nested. A status added later
    // fails to compile here until it is handled, rather than silently taking a move
    // path that does not fit it.
    const unhandled: never = candidate.status;
    throw new Error(`Unhandled import candidate status: ${String(unhandled)}`);
  }

  /**
   * Resolve symlinks and confirm the real target is still inside the compose
   * directory before a write moves it, so a symlinked source cannot relocate a
   * file from outside the base. Returns the canonical path to operate on.
   */
  private async realPathWithinBase(p: string): Promise<string> {
    const real = await fsPromises.realpath(p);
    if (!isPathWithinBase(real, this.baseDir)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    return real;
  }

  /**
   * Reject when an existing stack file resolves outside that stack's own
   * directory. Root containment alone lets `a/docker-compose.yml ->
   * ../b/compose.yaml` pass, so a read or save authorized for stack `a` would
   * act on stack `b`. The stack dir is compared as `<real root>/<stackName>`,
   * so a stack dir that is itself a link to a sibling is refused too. Links
   * that stay inside the stack dir keep working. A path that does not exist
   * yet has nothing to follow and passes. Call after assertRealWithinBase,
   * which rejects dangling links.
   */
  private async assertRealWithinStack(stackName: string, targetPath: string): Promise<void> {
    const baseResolved = path.resolve(this.baseDir);
    const safePath = path.resolve(baseResolved, targetPath);
    if (!safePath.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    let realTarget: string;
    try {
      realTarget = await fsPromises.realpath(safePath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    const realStackDir = path.join(await fsPromises.realpath(this.baseDir), stackName);
    if (realTarget !== realStackDir && !realTarget.startsWith(realStackDir + path.sep)) {
      throw Object.assign(new Error('Compose file resolves outside its stack directory'), { code: 'SYMLINK_ESCAPE' });
    }
  }

  /**
   * Where a restore's write to `relPath` in the stack folder really lands, links
   * followed the way the kernel follows them. A link whose target does not exist
   * is followed too, because a copy through it creates the target.
   *
   * Another stack is what the stack list says it is: a folder directly under the
   * compose folder that holds a compose file. `shared` is any other place inside
   * the compose folder, and the compose folder itself. Compose files at the
   * places in `except` do not make a folder a stack.
   */
  private async restoreDestination(
    stackName: string,
    relPath: string,
    except?: ReadonlySet<string>,
  ): Promise<'own' | 'shared' | 'other_stack' | 'unreadable' | 'outside_compose' | 'unresolved'> {
    const stackDir = this.resolveStackDir(stackName);
    const lexical = path.resolve(stackDir, relPath);
    if (lexical !== path.resolve(stackDir) && !lexical.startsWith(path.resolve(stackDir) + path.sep)) {
      throw Object.assign(new Error('Path escapes stack directory'), { code: 'INVALID_PATH' });
    }
    // The last spelling is the path with every link on the way replaced.
    const target = (await linkSpellings(lexical)).at(-1) ?? lexical;
    if (target === UNPLACEABLE_LINK_CHAIN) return 'unresolved';
    const realBase = (await linkSpellings(this.baseDir)).at(-1) ?? this.baseDir;
    if (target === realBase) return 'shared';
    if (!target.startsWith(realBase + path.sep)) return 'outside_compose';
    const folder = path.relative(realBase, target).split(path.sep)[0];
    if (folder === stackName) return 'own';
    try {
      return await this.hasComposeFile(path.join(this.baseDir, folder), except) ? 'other_stack' : 'shared';
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'STACK_UNREADABLE') return 'unreadable';
      throw err;
    }
  }

  /**
   * Whether a link takes `relPath` to a folder that does not exist, where a copy
   * would fail part way through the restore. A link to a file that does not
   * exist yet is fine, the copy creates it. So is a missing folder with no link
   * on it, the restore creates that.
   */
  private async linksIntoMissingFolder(stackName: string, relPath: string): Promise<boolean> {
    // Inline containment check, repeated here so it guards the lookups below.
    const base = path.resolve(this.baseDir);
    const lexical = path.resolve(base, stackName, relPath);
    if (!lexical.startsWith(base + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    const isLink = (abs: string) => fsPromises.lstat(abs).then((stat) => stat.isSymbolicLink(), () => false);
    if (!(await isLink(lexical)) && !(await isLink(path.dirname(lexical)))) return false;
    const target = (await linkSpellings(lexical)).at(-1) ?? lexical;
    return fsPromises.stat(path.dirname(target)).then(() => false, (err: NodeJS.ErrnoException) => err.code === 'ENOENT');
  }

  /**
   * Refuse a restore before its first write when a link would carry any of
   * `relPaths` (files it writes, or folders it creates) into another stack, out
   * of the compose folder, or into a folder that does not exist. Links inside the
   * stack, and into a folder beside it that is not a stack, are followed.
   *
   * Asked when the restore runs, never remembered from the capture, so a link
   * added since then, or a shared folder that has become a stack, is judged by
   * what it is now. An undo passes the places of the files that the restore made
   * as `except`: a compose file among them does not make a folder a stack.
   */
  async assertRestoreLinksAllowed(stackName: string, relPaths: Iterable<string>, except?: ReadonlySet<string>): Promise<void> {
    // The stack folder first: one that is itself a link carries every write.
    for (const relPath of new Set(['', ...relPaths])) {
      const destination = await this.restoreDestination(stackName, relPath, except);
      if (destination !== 'own' && destination !== 'shared') throw new RestoreLinkRefusedError(relPath, destination);
      if (await this.linksIntoMissingFolder(stackName, relPath)) throw new RestoreLinkRefusedError(relPath, 'missing');
    }
  }

  /**
   * The refusal for a path a recovery generation cannot restore because a link
   * takes it out of the stack folder, saying where the link leads.
   */
  async restoreLinkRefusal(stackName: string, relPath: string): Promise<RestoreLinkRefusedError> {
    const destination = await this.restoreDestination(stackName, relPath);
    const named: RestoreLinkDestination = destination === 'shared'
      ? 'outside_stack'
      : destination === 'own' ? 'missing' : destination;
    return new RestoreLinkRefusedError(relPath, named);
  }

  /**
   * Reject when `targetPath` (an absolute managed stack dir, or a managed file
   * inside it) would let an operation escape the real compose root via a
   * symlink/junction. Complements the lexical inline barrier at each sink, which
   * cannot see symlinks: path.resolve does not follow links.
   *
   * Walks up to the deepest path component that actually exists and confirms its
   * canonical (realpath'd) location is inside the canonical compose root. The
   * base is realpath'd too, so a legitimately symlinked compose root is not a
   * false positive (both canonicalize through the same root link). Two escape
   * shapes are rejected: an existing path that resolves outside the root, and a
   * dangling symlink (a link whose target does not exist) anywhere on the path,
   * since a write/mkdir would follow it out of tree. Components that are simply
   * absent are safe (they get created as real entries), so they are walked past.
   *
   * No-op when the compose root itself does not exist yet (first-run
   * create/migrate): nothing can exist under it, so no link can be followed.
   *
   * `targetPath` must be absolute; realpath of a relative path would resolve
   * against the process cwd.
   */
  private async assertRealWithinBase(targetPath: string): Promise<void> {
    // Canonical js/path-injection barrier (mirrors every other sink in this
    // file): resolve the untrusted target against the compose root and confirm
    // lexical containment before any filesystem probe, so static analysis
    // credits the sanitizer for the realpath/lstat calls below. Callers already
    // build targetPath under the base, so this never rejects a legitimate or a
    // symlink-escaping path (both are lexically contained); the realpath walk
    // below is what actually catches symlink/junction escapes.
    const baseResolved = path.resolve(this.baseDir);
    const safeTarget = path.resolve(baseResolved, targetPath);
    if (!safeTarget.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }

    let realBase: string;
    try {
      realBase = await fsPromises.realpath(this.baseDir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      return;
    }

    const escape = () =>
      Object.assign(new Error('Path escapes compose directory via symlink'), { code: 'SYMLINK_ESCAPE' });

    let cursor = safeTarget;
    for (;;) {
      let realCursor: string;
      try {
        realCursor = await fsPromises.realpath(cursor);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        // cursor did not resolve. A dangling symlink still lstat's (the link
        // exists); a genuinely absent component does not. Reject the dangling
        // link; walk up past an absent component to the nearest real ancestor.
        // The lstat must be asked whether it is a link, not merely whether it
        // succeeds: realpath and lstat are two syscalls, so a concurrent writer
        // can leave a plain file at cursor in the gap. Reading any successful
        // lstat as a dangling link then refused a path inside the base, which
        // turned two racing creates of one env file into a 409 instead of the
        // 412 the loser is meant to get. Containment is unaffected: a real
        // symlink is still refused here, and the walk up confirms the nearest
        // real ancestor is under realBase.
        let danglingLink = false;
        try {
          danglingLink = (await fsPromises.lstat(cursor)).isSymbolicLink();
        } catch (le) {
          if ((le as NodeJS.ErrnoException).code !== 'ENOENT') throw le;
        }
        if (danglingLink) throw escape();
        const parent = path.dirname(cursor);
        if (parent === cursor) throw escape();
        cursor = parent;
        continue;
      }
      if (realCursor !== realBase && !realCursor.startsWith(realBase + path.sep)) {
        throw escape();
      }
      return;
    }
  }

  async migrateFlatToDirectory(): Promise<void> {
    try {
      try {
        await fsPromises.access(this.baseDir);
      } catch {
        await fsPromises.mkdir(this.baseDir, { recursive: true });
        return;
      }

      const items = await fsPromises.readdir(this.baseDir, { withFileTypes: true });

      for (const item of items) {
        if (!item.isFile()) continue;
        if (!item.name.endsWith('.yml') && !item.name.endsWith('.yaml')) continue;

        const stackName = item.name.replace(/\.(yml|yaml)$/, '');
        const stackDir = path.join(this.baseDir, stackName);
        try {
          await this.assertRealWithinBase(stackDir);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'SYMLINK_ESCAPE') throw e;
          // A symlinked entry escaping the compose root is hostile/anomalous;
          // skip just it so the remaining flat stacks still migrate.
          console.warn(`[FileSystemService] Skipping migration of ${stackName}: stack path escapes the compose directory`);
          continue;
        }

        try {
          await fsPromises.access(stackDir);
          continue;
        } catch {
          // Directory doesn't exist, proceed
        }

        await fsPromises.mkdir(stackDir, { recursive: true });

        const oldComposePath = path.join(this.baseDir, item.name);
        const newComposePath = path.join(stackDir, 'compose.yaml');
        await fsPromises.rename(oldComposePath, newComposePath);

        const oldEnvPath = path.join(this.baseDir, `${stackName}.env`);
        const newEnvPath = path.join(stackDir, '.env');
        try {
          await fsPromises.access(oldEnvPath);
          await fsPromises.rename(oldEnvPath, newEnvPath);
        } catch (e: unknown) {
          const code = (e as NodeJS.ErrnoException)?.code;
          if (code !== 'ENOENT') {
            console.warn(`[FileSystemService] Could not migrate env file for ${stackName}:`, (e as Error).message);
          }
        }

      }
    } catch (error) {
      console.error('Migration error:', error);
    }
  }

  /**
   * Backup stack files (compose.yaml + .env) into Sencho's data dir.
   *
   * Backups live at <DATA_DIR>/backups/<nodeId>/<stackName>/ (NOT inside the user's
   * compose folder) so the operation always succeeds even when the stack
   * folder is owned by another UID (e.g., a container running as root has
   * chowned its bind mount). DATA_DIR is the same writable location that
   * holds sencho.db and encryption.key.
   */
  async backupStackFiles(stackName: string): Promise<void> {
    const debug = isDebugEnabled();
    const t0 = Date.now();
    const stackDir = this.resolveStackDir(stackName);
    await this.assertRealWithinBase(stackDir);
    // Canonical js/path-injection barrier (mirrors restoreStackFiles): resolve the
    // backup path against the backup root and confirm containment inline, so the
    // mkdir/copy/write sinks below operate on a validated path. stackName is
    // already validated by resolveStackDir above; this re-establishes containment
    // at the backup sinks themselves so static analysis sees the barrier.
    const backupRoot = path.resolve(getBackupBaseDir());
    const backupDir = path.resolve(backupRoot, String(this.nodeId), stackName);
    if (!backupDir.startsWith(backupRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes backup directory'), { code: 'INVALID_PATH' });
    }
    await fsPromises.mkdir(backupDir, { recursive: true });

    // Clear ALL non-marker files from the backup slot before writing the current
    // set. The slot is reused across runs, so a file removed from the stack since
    // the last backup (e.g. a deleted .env, a switched compose variant, or a
    // removed project env file like old.env) would otherwise linger here and a
    // later restore would resurrect it, breaking the faithful-revert guarantee.
    // Marker files (.timestamp, .checksums) are preserved until rewritten below.
    // A clear failure is logged but not fatal: it only risks a stale future
    // rollback, so it should not block an otherwise valid deploy.
    try {
      const existing = await fsPromises.readdir(backupDir);
      for (const item of existing) {
        if (BACKUP_MARKER_FILES.has(item)) continue;
        const stale = path.resolve(backupRoot, path.join(backupDir, item));
        if (!stale.startsWith(backupRoot + path.sep)) continue;
        try {
          await fsPromises.unlink(stale);
        } catch (e: unknown) {
          if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            console.warn(`[FileSystemService] Could not clear stale backup ${item}:`, (e as Error).message);
          }
        }
      }
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn('[FileSystemService] Could not read backup directory for stale cleanup:', (e as Error).message);
      }
    }

    // Copy each managed file by reading it into memory, writing it to the backup
    // slot, and recording the SHA-256 of the source bytes. Hashing the source
    // (not the destination) means a truncated copy is caught when restore re-hashes
    // the backup and finds it no longer matches. Managed files (compose, .env) are
    // small; revisit this read-into-memory if a large file is ever added to
    // PROTECTED_STACK_FILES.
    // Canonical js/path-injection barrier inline with each source read sink:
    // resolve against the compose base and confirm containment, mirroring
    // snapshotStackFiles. stackDir is already validated by resolveStackDir, but
    // re-establishing containment at the readFile sink itself lets static analysis
    // credit the barrier, which it does not through the helper.
    const baseResolved = path.resolve(this.baseDir);
    const checksums: Record<string, string> = {};
    const writeManagedBackupFile = async (file: string, src: string): Promise<void> => {
      let buf: Buffer;
      try {
        buf = await fsPromises.readFile(src);
      } catch (e: unknown) {
        const code = (e as NodeJS.ErrnoException)?.code;
        // ENOENT means the file genuinely is not present: most stacks use one
        // compose variant and have no .env, so an absent managed file is expected
        // and simply skipped. Any other code (EACCES on a chowned bind mount,
        // EBUSY on a held file) means the file exists but could not be read.
        // Skipping it would produce a backup that silently omits a live managed
        // file, so a later rollback would delete that file as an orphan and
        // restore nothing. Fail the backup so the caller aborts before mutating.
        if (code === 'ENOENT') return;
        throw new Error(`Could not read ${file} for backup: ${(e as Error).message}`, { cause: e });
      }

      const dest = path.join(backupDir, file);
      try {
        await fsPromises.writeFile(dest, buf);
      } catch (e: unknown) {
        try {
          await fsPromises.unlink(dest);
        } catch {
          // Best-effort cleanup only. The write failure below is the actionable error.
        }
        throw new Error(`Could not write backup ${file}: ${(e as Error).message}`, { cause: e });
      }
      checksums[file] = sha256HexBuffer(buf);
    };

    for (const file of COMPOSE_ROOT_FILENAMES) {
      const src = path.resolve(baseResolved, path.join(stackDir, file));
      if (!src.startsWith(baseResolved + path.sep)) {
        throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
      }
      await writeManagedBackupFile(file, src);
    }

    // Copy .env if it exists (same inline containment barrier as above).
    const envSrc = path.resolve(baseResolved, path.join(stackDir, '.env'));
    if (!envSrc.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    await writeManagedBackupFile('.env', envSrc);

    // Backup configured project env files (e.g. stack.env, .env.production).
    // Dedup against .env (already in PROTECTED_STACK_FILES) so it is not
    // duplicated. Stale dynamic files from a prior backup are cleared below so a
    // previously-backed-up old.env does not linger.
    let projectEnvFiles: string[] = [];
    try {
      projectEnvFiles = DatabaseService.getInstance().getStackProjectEnvFiles(this.nodeId, stackName);
    } catch {
      // DB read failure is not fatal to the deploy; skip project env file backup.
    }
    for (const file of projectEnvFiles) {
      if (file === '.env') continue; // already handled above
      const src = path.resolve(baseResolved, path.join(stackDir, file));
      if (!src.startsWith(baseResolved + path.sep)) continue;
      await writeManagedBackupFile(file, src);
    }

    // Write the integrity manifest before the timestamp marker, so a crash
    // between the two leaves the checksums present (a backup that restore can
    // verify) rather than a timestamp with no integrity data. Only files that
    // were actually written above appear here, so the manifest never claims a
    // file the slot does not hold.
    await fsPromises.writeFile(path.join(backupDir, '.checksums'), JSON.stringify(checksums), 'utf-8');

    // Write timestamp marker
    await fsPromises.writeFile(path.join(backupDir, '.timestamp'), Date.now().toString(), 'utf-8');
    if (debug) console.debug(`[FileSystemService:debug] Backup completed in ${Date.now() - t0}ms`, { stackName });
  }

  /**
   * The files the backup slot holds. A backup restore copies every one of them
   * back into the stack, whatever the project env list says now. Empty when
   * there is no slot to read: the restore itself reports that.
   */
  private async backupSlotFiles(stackName: string): Promise<string[]> {
    const backupRoot = path.resolve(getBackupBaseDir());
    const backupDir = path.resolve(backupRoot, String(this.nodeId), stackName);
    if (!backupDir.startsWith(backupRoot + path.sep)) return [];
    try {
      return (await fsPromises.readdir(backupDir)).filter((item) => !BACKUP_MARKER_FILES.has(item));
    } catch {
      return [];
    }
  }

  /** Whether the backup slot holds `file` with exactly `content`. */
  private async backupSlotHolds(stackName: string, file: string, content: Buffer): Promise<boolean> {
    const backupRoot = path.resolve(getBackupBaseDir());
    const saved = path.resolve(backupRoot, String(this.nodeId), stackName, file);
    return saved.startsWith(backupRoot + path.sep) && this.fileHolds(saved, content);
  }

  /**
   * Register a stack file transaction (a rollback's restore and the revert it
   * may need, a backup restore and its undo, a files-only Git revert) with a
   * data restore's directory fences, before its first write, or throw the
   * fence's refusal. The files asked are the ones it can read or write: the
   * managed stack files and project env files, `relativePaths` (a recovery
   * point's own managed set), the files the stack's live Compose selection
   * opens, and the files each of `invocationPrefixes` (a recovery point's
   * captured Compose prefix, global flags only) opens, each by every spelling
   * a link gives it, and with `backupSlot` every file the stack's backup slot
   * holds (a backup restore copies each one back). The caller holds the lease until its writes have settled
   * and its Compose `up` has exited, so a fence recorded meanwhile waits for it
   * (`waitForFsWorkOn`) instead of landing between a write and its revert.
   */
  async admitStackFileWork(
    stackName: string,
    relativePaths: readonly string[] = [],
    invocationPrefixes: ReadonlyArray<readonly string[]> = [],
    options: { backupSlot?: boolean } = {},
  ): Promise<import('../helpers/composeArgvFence').FsWorkLeaseLike> {
    const stackDir = this.resolveStackDir(stackName);
    const names = new Set<string>([...PROTECTED_STACK_FILES, ...relativePaths]);
    if (options.backupSlot) {
      for (const item of await this.backupSlotFiles(stackName)) names.add(item);
    }
    try {
      for (const f of DatabaseService.getInstance().getStackProjectEnvFiles(this.nodeId, stackName)) names.add(f);
    } catch {
      // A settings read failure: the live selection below still names the env files Compose reads.
    }
    const paths: string[] = [];
    for (const name of names) {
      if (typeof name !== 'string' || name === '' || !isValidRelativeStackPath(name)) continue;
      const abs = path.resolve(stackDir, name);
      if (abs.startsWith(stackDir + path.sep)) paths.push(abs);
    }
    const { composeSelectedInputPaths } = await import('../helpers/composeExpansionGuard');
    const { authoredComposeFileArgs, authoredComposeEnvFileArgs } = await import('../utils/authoredComposeArgs');
    const prefixes: Array<readonly string[]> = [...invocationPrefixes];
    try {
      prefixes.push([
        ...authoredComposeFileArgs(stackName, this.nodeId),
        ...await authoredComposeEnvFileArgs(stackName, this.nodeId),
      ]);
    } catch {
      // No live selection to add (an invalid applied spec, say): the managed files above still are.
    }
    for (const prefix of prefixes) {
      try {
        paths.push(...await composeSelectedInputPaths({ cwd: stackDir, invocation: ['compose', ...prefix] }));
      } catch {
        // The selection could not be worked out; its managed files are still asked.
      }
    }
    const { prepareFileWorkAdmission } = await import('../helpers/composeArgvFence');
    return (await prepareFileWorkAdmission([...new Set(paths)], stackDir)).admit();
  }

  /**
   * Verify the backup's integrity before the stack is changed, so a corrupt or
   * truncated backup is rejected rather than copied back silently. Each backed-up
   * file is re-hashed and compared to the .checksums manifest written at backup
   * time. A restore runs this before its orphan removal and copy, so a failed
   * check leaves the live stack exactly as it was. A backup with no manifest
   * (taken before this guard existed) or a file with no recorded checksum is left
   * unverified: the check is never stricter than what the backup recorded, so it
   * cannot block a rollback the backup can still serve.
   */
  async assertBackupIntact(stackName: string): Promise<void> {
    this.resolveStackDir(stackName);
    // Canonical js/path-injection barrier at the read sinks, as in restoreStackFiles.
    const backupRoot = path.resolve(getBackupBaseDir());
    const backupDir = path.resolve(backupRoot, String(this.nodeId), stackName);
    if (!backupDir.startsWith(backupRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes backup directory'), { code: 'INVALID_PATH' });
    }
    const backedUp = new Set(await fsPromises.readdir(backupDir));
    let checksums: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(await fsPromises.readFile(path.join(backupDir, '.checksums'), 'utf-8'));
      if (parsed !== null && typeof parsed === 'object') {
        checksums = parsed as Record<string, unknown>;
      }
    } catch (e: unknown) {
      // ENOENT is a pre-feature backup with no manifest: restore unverified. A
      // present but unreadable or malformed manifest does not prove the data files
      // are bad, and blocking would deny a needed rollback, so warn and proceed
      // unverified rather than fail.
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn('[FileSystemService] Backup checksum manifest unreadable, restoring without integrity check:', (e as Error).message);
      }
    }
    if (checksums) {
      // Iterate the recorded manifest, not the directory listing. A file the
      // manifest records but the slot no longer holds (lost or deleted after the
      // manifest was written) passes an items-only scan unchecked; the orphan
      // removal of the restore would then delete the live file and the copy would restore
      // nothing, leaving the stack unrecoverable. Walking the manifest catches
      // both a corrupt copy and a missing one before anything is mutated.
      for (const [file, expected] of Object.entries(checksums)) {
        // Every key the manifest records names a file the backup captured. If the
        // slot no longer holds it, the backup is incomplete: the orphan removal
        // would delete the live file (for a managed name) and the copy would
        // restore nothing, so abort before anything is mutated. This precedes the
        // value-type skip so a missing file is caught even when its recorded
        // checksum is malformed.
        if (!backedUp.has(file)) {
          throw new Error(`Rollback aborted: the backup is missing ${file} recorded in its integrity manifest; the stack files were not changed.`);
        }
        // A non-string entry (a tampered or malformed-but-parseable manifest) is
        // treated as no recorded checksum: the file is present, so copy it back
        // unverified rather than fail, so a manifest problem never blocks a
        // rollback whose data files are intact.
        if (typeof expected !== 'string') continue;
        // Canonical js/path-injection barrier inline with the read sink: the file
        // name comes from the manifest, so resolve it against the backup dir and
        // confirm containment before re-hashing.
        const member = path.resolve(backupDir, file);
        if (!member.startsWith(backupDir + path.sep)) {
          throw Object.assign(new Error('Path escapes backup directory'), { code: 'INVALID_PATH' });
        }
        const actual = sha256HexBuffer(await fsPromises.readFile(member));
        if (actual !== expected) {
          throw new Error(`Rollback aborted: the backup of ${file} is corrupt (integrity check failed); the stack files were not changed.`);
        }
      }
    }
  }

  /**
   * `unchanged` is what `keepReplacedMounts` found to hold the restored content
   * already. `onWriteStart` is called once, when every check has passed and before
   * the first file is removed or written: an error without it changed nothing.
   */
  async restoreStackFiles(
    stackName: string,
    unchanged: ReadonlySet<string> = new Set(),
    onWriteStart?: () => void,
  ): Promise<void> {
    const debug = isDebugEnabled();
    const t0 = Date.now();
    const stackDir = this.resolveStackDir(stackName);
    await this.assertRealWithinBase(stackDir);
    // Canonical js/path-injection barrier at the backup read sink: resolve the
    // backup dir against its root and confirm containment inline, mirroring
    // backupStackFiles. stackName is already validated by resolveStackDir above;
    // re-establishing containment at the readdir sink itself lets static
    // analysis see the barrier, which it does not credit through the
    // getBackupDir helper.
    const backupRoot = path.resolve(getBackupBaseDir());
    const backupDir = path.resolve(backupRoot, String(this.nodeId), stackName);
    if (!backupDir.startsWith(backupRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes backup directory'), { code: 'INVALID_PATH' });
    }

    const items = await fsPromises.readdir(backupDir);
    const backedUp = new Set(items);

    await this.assertBackupIntact(stackName);

    // Before the first removal or copy, so a refusal leaves the stack as it was.
    await this.assertRestoreLinksAllowed(
      stackName,
      items.filter((item) => !BACKUP_MARKER_FILES.has(item)),
    );

    // Remove managed files the backup does not contain before copying, so a
    // rollback is a faithful revert rather than an additive overlay. If the
    // failed deploy switched compose variants (e.g. compose.yaml ->
    // docker-compose.yml) or added a .env the backup predates, leaving the new
    // file in place would re-deploy a hybrid of old and new configuration.
    // Scope is strictly PROTECTED_STACK_FILES (the same set Sencho backs up);
    // user data and bind-mounted content in the stack directory are untouched.
    // Canonical js/path-injection barrier: path.resolve(SAFE_ROOT, untrusted)
    // followed by a single startsWith check, both inline with the sink. stackDir
    // is already validated by resolveStackDir; this re-establishes containment at
    // the delete sink itself so static analysis sees the barrier.
    const baseResolved = path.resolve(this.baseDir);
    let removedOrphans = 0;
    onWriteStart?.();
    for (const file of PROTECTED_STACK_FILES) {
      if (backedUp.has(file)) continue;
      const target = path.resolve(baseResolved, path.join(stackDir, file));
      if (!target.startsWith(baseResolved + path.sep)) {
        throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
      }
      try {
        await fsPromises.unlink(target);
        removedOrphans++;
      } catch (e: unknown) {
        const code = (e as NodeJS.ErrnoException)?.code;
        // ENOENT means the file is already absent, which is the desired end
        // state. Any other code (EACCES on a chowned bind mount, EBUSY on a
        // held file) means a managed file Sencho meant to remove is still on
        // disk: completing the copy below would leave a hybrid config while
        // reporting success. Abort so the caller surfaces a real failure and
        // preserves the backup for manual recovery.
        if (code !== 'ENOENT') {
          throw new Error(`Rollback aborted: could not remove stale ${file} (${code ?? 'unknown error'}); the restore would leave a mix of old and new configuration.`);
        }
      }
    }

    for (const item of items) {
      if (BACKUP_MARKER_FILES.has(item)) continue;
      const target = path.resolve(baseResolved, path.join(stackDir, item));
      if (!target.startsWith(baseResolved + path.sep)) {
        throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
      }
      const source = path.join(backupDir, item);
      // The backup does not say who could read an env file, and it can hold secrets.
      const isCompose = (COMPOSE_ROOT_FILENAMES as readonly string[]).includes(item);
      await restoreFile(source, target, unchanged.has(item), isCompose ? (await fsPromises.stat(source)).mode & 0o777 : 0o600);
    }
    if (debug) console.debug(`[FileSystemService:debug] Restore completed in ${Date.now() - t0}ms`, { stackName, restored: items.filter(i => !BACKUP_MARKER_FILES.has(i)).length, removedOrphans });
  }

  /**
   * Keep the files a backup restore is about to replace or remove, when a service
   * may have them mounted and their content differs (see `keptFiles.ts`). The
   * restore writes into the file it finds, so each one is first replaced by a
   * copy, which the restore may then overwrite. `payloadDir` holds what is
   * restored, when that is not the backup slot. Refuses with `RollbackCopyError`,
   * and every file as it was, when one cannot be kept, and where the restore
   * would refuse a link. `onKept` is told each file as soon as it is kept, also
   * those that a refusal then returns. An error marked `restoreRevertFailed`
   * leaves open whether they are back.
   */
  async keepReplacedMounts(
    stackName: string,
    mounted: Pick<import('./mountedFiles').MountedFiles, 'has'>,
    payloadDir?: string,
    onKept?: (entry: KeptEntry) => void,
  ): Promise<ReplacedMounts> {
    const root = await fsPromises.realpath(path.resolve(this.baseDir));
    // Canonical js/path-injection barrier, as in restoreStackFiles.
    const backupRoot = path.resolve(getBackupBaseDir());
    const slot = path.resolve(backupRoot, String(this.nodeId), stackName);
    if (!slot.startsWith(backupRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes backup directory'), { code: 'INVALID_PATH' });
    }
    const sourceDir = payloadDir ?? slot;
    const restored = payloadDir ? await listFiles(payloadDir) : await this.backupSlotFiles(stackName);
    // Every folder of a payload path is checked before the path itself, so the refusal names the link.
    await this.assertRestoreLinksAllowed(stackName, payloadDir
      ? restored.flatMap((rel) => rel.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/')))
      : restored);
    const removed = payloadDir ? [] : [...PROTECTED_STACK_FILES].filter((file) => !restored.includes(file));
    const places = new Map<string, string>();
    const unchanged = new Set<string>();
    for (const rel of [...restored, ...removed]) {
      if (!mounted.has(rel)) continue;
      const live = this.stackEntryPath(stackName, rel);
      // Removing a link leaves the file it leads to.
      if (removed.includes(rel) && await this.linkText(live) !== undefined) continue;
      const real = await this.realPlace(live);
      const isFile = await fsPromises.lstat(real).then((stat) => stat.isFile(), () => false);
      if (!isFile || !real.startsWith(root + path.sep)) continue;
      if (restored.includes(rel) && await this.fileHolds(real, await fsPromises.readFile(path.join(sourceDir, rel)))) unchanged.add(rel);
      else places.set(rel, path.relative(root, real));
    }
    const files = new Map<string, KeptFile>();
    if (places.size === 0) return { root, files, unchanged };
    const [first] = places.keys();
    let folder: string;
    try {
      folder = await reserveKeptFolder(root, stackName);
    } catch (e) {
      throw new RollbackCopyError(first, e);
    }
    for (const [rel, place] of places) files.set(rel, keptFileAt(folder, rel, place));
    try {
      const access = new Map<string, Awaited<ReturnType<typeof existingFileIdentity>>>();
      for (const [rel, { place }] of files) access.set(rel, await existingFileIdentity(path.join(root, place)));
      const stackFolder = await this.realStackFolder(root, stackName);
      const kept = await keepFiles(root, files, (place) => onKept?.(keptEntryAt(root, stackFolder, place)));
      for (const [i, [rel, { place }]] of [...files].entries()) {
        try {
          await this.standInFor(path.join(root, kept[i]), path.join(root, place), access.get(rel));
        } catch (e) {
          throw new RollbackCopyError(rel, e, await returnAfterFailedKeep(root, files.values(), kept));
        }
      }
    } catch (e) {
      await dropEmptyKeptFolder(root, folder);
      throw e;
    }
    return { root, files, unchanged, folder };
  }

  /** Put a copy of the kept file at its old place, with the same mode and owner. */
  private async standInFor(
    kept: string,
    place: string,
    access: { mode: number; uid: number; gid: number } | undefined,
  ): Promise<void> {
    const source = createReadStream(kept);
    // It can fail before the write reads from it, when the kept file is gone. The write then gets the same error.
    source.on('error', () => undefined);
    try {
      await this.writeStackFileAtomic(place, source, {
        createParent: false,
        ...(access ? { mode: access.mode, owner: { uid: access.uid, gid: access.gid } } : {}),
      });
    } finally {
      source.destroy();
    }
  }

  /**
   * The kept files that are still there: an undo puts some of them back. `path`
   * is relative to the real stack folder, or to `<compose>/<stack>` by name when
   * that folder is gone or leads out of the compose folder. It is for display
   * only. Nothing on the disk makes this throw: a file that cannot be checked is named.
   */
  async keptFilesNow(stackName: string, entries: readonly KeptEntry[]): Promise<Array<{ entry: KeptEntry; path: string }>> {
    const base = path.resolve(this.baseDir);
    if (!isValidStackName(stackName) || !path.resolve(base, stackName).startsWith(base + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    // A repeated undo tells the same file again.
    const places = entries.map((entry) => entry.place);
    const unique = entries.filter((entry, i) => places.indexOf(entry.place) === i);
    if (unique.length === 0) return [];
    const show = (root: string, folder: string, entry: KeptEntry, isInStack = false) => {
      if (isInStack && entry.inStack) return entry.inStack;
      return entry.place.startsWith(`${stackName}/`)
        ? entry.place.slice(stackName.length + 1)
        : path.relative(folder, path.join(root, entry.place));
    };
    let root: string;
    try {
      root = await fsPromises.realpath(base);
    } catch (e) {
      const { code } = e as NodeJS.ErrnoException;
      if (code === 'ENOENT') return [];
      console.warn('[FileSystemService] Could not check the files kept for %s: %s', sanitizeForLog(stackName), code ?? 'unknown error');
      return unique.map((entry) => ({ entry, path: show(base, path.join(base, stackName), entry) }));
    }
    const found = await findKept(root, stackName, unique);
    const folder = await this.realStackFolder(root, stackName);
    return found.map(({ entry, isInStack }) => ({ entry, path: show(root, folder, entry, isInStack) }));
  }

  /**
   * The stack folder in `root`, the real compose folder, with a link in its place
   * followed: a path with `..` opens from there and not from the link. The folder
   * by its name when it is gone or leads out of `root`.
   */
  private async realStackFolder(root: string, stackName: string): Promise<string> {
    // Canonical js/path-injection barrier inline with the realpath sink.
    const base = path.resolve(root);
    const named = path.resolve(base, stackName);
    if (!named.startsWith(base + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    const real = await fsPromises.realpath(named).catch(() => named);
    return real === base || real.startsWith(base + path.sep) ? real : named;
  }

  /**
   * Capture the current managed stack files (PROTECTED_STACK_FILES, configured
   * project env files and the files the backup slot would restore) in memory,
   * and return the way back to them.
   *
   * Call `recordRestored` as soon as the restore has settled, whether or not it
   * succeeded. `revert` then changes a file (writes, removes or links it) only
   * while it still holds exactly what the restore left there. Anything else was
   * saved, removed or linked by someone since, so it is kept as it is and
   * reported. Without a record nothing is known to be the restore's, so nothing
   * is changed.
   *
   * The undo decides file by file. A file that still holds what was captured is
   * left alone, wherever a link takes it, and a link the restore replaced comes
   * back as a link. A write that would change another stack or leave the compose
   * folder is refused, and one can fail, but every other file is put back.
   * It then throws RestoreUndoIncompleteError naming the files that are not back.
   *
   * A file that `keepReplacedMounts` found to hold the restored content already
   * is left alone: the restore never changed it, so what is in it now, and its
   * permissions, came from a service or an operator.
   *
   * The caller holds the stack's compose lock from the capture to the record,
   * and again around `revert`, so a save made in Sencho lands before or after
   * either one, never between a look at a file and the write that follows.
   *
   * Used by the rollback route when the rollback stops before Compose runs:
   * restoreStackFiles has already overwritten the on-disk files, so without this
   * disk would hold the rolled-back configuration while the deployed containers
   * are unchanged.
   */
  async snapshotStackFiles(stackName: string): Promise<StackFilesUndo> {
    // The stack folder itself first, so a link there is refused as a link.
    await this.assertRestoreLinksAllowed(stackName, []);
    const before = new Map<string, StackEntryBefore>();

    // Collect the unified set: PROTECTED_STACK_FILES + configured project env files.
    const files = new Set(PROTECTED_STACK_FILES);
    try {
      const projectEnvFiles = DatabaseService.getInstance().getStackProjectEnvFiles(this.nodeId, stackName);
      for (const f of projectEnvFiles) {
        if (f !== '.env') files.add(f); // .env already in PROTECTED_STACK_FILES
      }
    } catch {
      // DB read failure: snapshot without project env files (safe fallback).
    }
    for (const f of await this.backupSlotFiles(stackName)) files.add(f);

    for (const file of files) before.set(file, await this.stackEntryBefore(stackName, file));

    let keptFolder: string | undefined;
    return {
      adoptKept: ({ root, files: keptFiles, unchanged, folder }) => {
        keptFolder = folder;
        for (const [file, keptFile] of keptFiles) {
          const was = before.get(file);
          if (was) was.kept = { root, file: keptFile };
        }
        for (const file of unchanged) {
          const was = before.get(file);
          if (was) was.contentUntouched = true;
        }
      },
      recordRestored: async () => {
        for (const [file, was] of before) {
          const target = this.stackEntryPath(stackName, file);
          was.left = {
            entry: await this.linkText(target) === undefined ? await this.leftAt(target) : undefined,
            atPlace: await this.leftAt(was.place),
          };
        }
      },
      revert: async ({ mayHaveRun = false, onKept } = {}) => {
        const root = await fsPromises.realpath(path.resolve(this.baseDir));
        const stackFolder = await this.realStackFolder(root, stackName);
        // A restore that kept nothing has made no folder.
        const folder = async () => (keptFolder ??= await reserveUndoFolder(root, stackName));
        const setAside: SetAside = async (file, place) => {
          if (!mayHaveRun) return;
          const kept = await setAsideWritten(root, folder, file, path.relative(root, place), null, true);
          if (kept) onKept?.(keptEntryAt(root, stackFolder, kept));
        };
        try {
          await this.putStackFilesBack(stackName, before, setAside);
        } finally {
          if (keptFolder) await dropEmptyKeptFolder(root, keptFolder);
        }
      },
    };
  }

  /** The `revert` of snapshotStackFiles. */
  private async putStackFilesBack(stackName: string, before: ReadonlyMap<string, StackEntryBefore>, setAside: SetAside): Promise<void> {
    const failures = new Map<string, unknown>();
    const attempt = async (file: string, step: () => Promise<void>) => {
      if (failures.has(file)) return;
      try {
        await step();
      } catch (e: unknown) {
        failures.set(file, e);
      }
    };
    // Links first: another file may have been reached through one of them.
    for (const [file, was] of before) await attempt(file, () => this.putLinkBack(stackName, file, was));
    // What the restore added goes next: a compose file it created in a shared
    // folder makes that folder count as a stack until it is gone.
    const added = new Set<string>();
    for (const [file, was] of before) {
      if (was.content === undefined && await this.isAdded(stackName, file, was.place, was.left?.atPlace)) added.add(was.place);
    }
    for (const [file, was] of before) {
      if (was.content === undefined && !was.contentUntouched) await attempt(file, () => this.removeAddedFile(stackName, file, was, added, setAside));
      // Removed or not, what is there from now on is not the restore's.
      added.delete(was.place);
    }
    for (const [file, was] of before) {
      const { content } = was;
      if (content !== undefined) await attempt(file, () => this.putContentBack(stackName, file, was, content, setAside));
    }
    if (failures.size > 0) throw new RestoreUndoIncompleteError(failures);
  }

  /** The absolute path of a file named relative to the stack folder, kept inside the compose folder. */
  private stackEntryPath(stackName: string, file: string): string {
    const baseResolved = path.resolve(this.baseDir);
    const target = path.resolve(baseResolved, stackName, file);
    if (!target.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes compose directory'), { code: 'INVALID_PATH' });
    }
    return target;
  }

  /** Where `target` really is, every link on the way followed, whether or not it exists. */
  private async realPlace(target: string): Promise<string> {
    return (await linkSpellings(target)).at(-1) ?? target;
  }

  /** What is at `file` now, for the undo to compare with and go back to. */
  private async stackEntryBefore(stackName: string, file: string): Promise<StackEntryBefore> {
    const target = this.stackEntryPath(stackName, file);
    const was: StackEntryBefore = {
      folder: await this.realPlace(path.dirname(target)),
      place: await this.realPlace(target),
      link: await this.linkText(target),
      creatable: false,
    };
    try {
      was.content = await fsPromises.readFile(target);
      was.mode = await this.permissions(target);
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
      was.creatable = was.link !== undefined
        && ['own', 'shared'].includes(await this.restoreDestination(stackName, file));
    }
    return was;
  }

  /** What `target` holds now. Never throws: what cannot be read is unknown. */
  private async leftAt(target: string): Promise<LeftContent> {
    try {
      const bytes = await fsPromises.readFile(target);
      return { bytes, mode: await this.permissions(target) };
    } catch (e: unknown) {
      return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { bytes: null } : undefined;
    }
  }

  /** Whether `target` still holds what the restore left there, or is still missing if it left nothing. */
  private async stillAsLeft(target: string, left: LeftContent): Promise<boolean> {
    if (left === undefined) return false;
    return left.bytes === null ? !(await this.leafExists(target)) : this.fileHolds(target, left.bytes);
  }

  /**
   * Make `file` the link it was. The restore can have removed it, or put a plain
   * file in its place by copying through another link to it. Anything else there
   * was put there by someone else, so it is kept and reported.
   */
  private async putLinkBack(stackName: string, file: string, was: StackEntryBefore): Promise<void> {
    const target = this.stackEntryPath(stackName, file);
    const link = await this.linkText(target);
    if (was.link === undefined || link === was.link) return;
    await this.assertSameFolder(stackName, file, was);
    if (link !== undefined || !(await this.stillAsLeft(target, was.left?.entry))) throw new RestoreEntryChangedError();
    if (await this.leafExists(target)) await fsPromises.unlink(target);
    await fsPromises.symlink(was.link, target);
  }

  /**
   * Whether the file at `at` is one that the restore made for `file`: it is as the
   * restore left it, and holds what the backup holds, so one that appeared while
   * the restore ran is not taken for its work.
   */
  private async isAdded(stackName: string, file: string, at: string, left: LeftContent): Promise<boolean> {
    return !!left?.bytes && await this.stillAsLeft(at, left) && this.backupSlotHolds(stackName, file, left.bytes);
  }

  /**
   * Remove what the restore put where nothing was before. `added` holds the
   * places of all such files that are still to be removed.
   */
  private async removeAddedFile(
    stackName: string,
    file: string,
    was: StackEntryBefore,
    added: ReadonlySet<string>,
    setAside: SetAside,
  ): Promise<void> {
    const target = this.stackEntryPath(stackName, file);
    if (!(await this.leafExists(target))) return;
    if (was.link === undefined) {
      await this.assertSameFolder(stackName, file, was);
      if (await this.linkText(target) !== undefined || !(await this.isAdded(stackName, file, target, was.left?.entry))) {
        throw new RestoreEntryChangedError(CHANGED_DURING_ROLLBACK);
      }
      await setAside(file, was.place);
      await fsPromises.rm(target, { force: true });
      return;
    }
    // A link to nothing when captured. The link stays; a file it leads to now
    // goes only when it is the one the restore made through it, in the place the
    // link led to then.
    if (!(await fsPromises.stat(target).then(() => true, () => false))) return;
    const created = await fsPromises.realpath(target);
    const realBase = await fsPromises.realpath(this.baseDir);
    if (!was.creatable || created !== was.place || !created.startsWith(realBase + path.sep)
      || !(await this.isAdded(stackName, file, created, was.left?.atPlace))) {
      throw new RestoreEntryChangedError('linked to a missing file before, and that file exists now');
    }
    // A shared folder can have become a stack since the capture, by more than the compose files the restore made.
    await this.assertRestoreLinksAllowed(stackName, [file], added);
    await setAside(file, created);
    await fsPromises.rm(created, { force: true });
  }

  /** Give `file` its content and permissions back, unless it still has them. */
  private async putContentBack(stackName: string, file: string, was: StackEntryBefore, content: Buffer, setAside: SetAside): Promise<void> {
    const target = this.stackEntryPath(stackName, file);
    await this.assertSamePlace(stackName, file, was.place);
    const left = was.left?.atPlace;
    if (was.kept) {
      // A shared folder can have become a stack since the capture. The file then stays where it was kept.
      await this.assertRestoreLinksAllowed(stackName, [file]);
      // The file itself comes back: a container still has that one, and may have written to it since.
      if (!(await this.stillAsLeft(was.place, left))) throw new RestoreEntryChangedError(CHANGED_DURING_ROLLBACK);
      await setAside(file, was.place);
      await returnFile(was.kept.root, was.kept.file);
      return;
    }
    if (was.contentUntouched) {
      if (!(await this.leafExists(target))) throw new RestoreEntryChangedError(CHANGED_DURING_ROLLBACK);
      return;
    }
    const held = await this.fileHolds(target, content);
    if (held) {
      // Only the permissions can still be the restore's.
      const mode = await this.permissions(target);
      if (mode === was.mode || mode !== left?.mode) return;
    }
    // A shared folder can have become a stack since the capture.
    await this.assertRestoreLinksAllowed(stackName, [file]);
    if (!held && !(await this.stillAsLeft(was.place, left))) throw new RestoreEntryChangedError(CHANGED_DURING_ROLLBACK);
    // A plain file is opened without following a link put there since the check.
    const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = fsConstants;
    const flags = O_WRONLY | O_CREAT | O_TRUNC | (was.link === undefined ? O_NOFOLLOW ?? 0 : 0);
    const opened = await fsPromises.open(target, flags, was.mode);
    try {
      await opened.writeFile(content);
      if (was.mode !== undefined && await this.permissions(target) !== was.mode) await opened.chmod(was.mode);
    } finally {
      await opened.close();
    }
  }

  /**
   * Refuse when `relPath` no longer leads where it led at the capture, so the
   * undo never writes or removes through a link that was not there then. Names
   * where the link leads when that alone would stop a restore.
   */
  private async assertSamePlace(stackName: string, relPath: string, place: string): Promise<void> {
    if (await this.realPlace(this.stackEntryPath(stackName, relPath)) === place) return;
    await this.assertRestoreLinksAllowed(stackName, [relPath]);
    throw new RestoreEntryChangedError();
  }

  /**
   * The same for the folder `file` sits in, before the undo adds or removes the
   * entry itself. A folder that already led into another stack stays off limits.
   */
  private async assertSameFolder(stackName: string, file: string, was: StackEntryBefore): Promise<void> {
    await this.assertSamePlace(stackName, path.dirname(file), was.folder);
    await this.assertRestoreLinksAllowed(stackName, [path.dirname(file)]);
  }

  /** The target a link at `target` names, or undefined when there is no link there. */
  private async linkText(target: string): Promise<string | undefined> {
    try {
      return await fsPromises.readlink(target);
    } catch {
      // Not a link, or not there: the caller's next look at the path says which.
      return undefined;
    }
  }

  /** Whether there is anything at `target` itself, a link to nothing included. */
  private async leafExists(target: string): Promise<boolean> {
    try {
      await fsPromises.lstat(target);
      return true;
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
      throw e;
    }
  }

  /** The permission bits of the file at `target`. */
  private async permissions(target: string): Promise<number> {
    return (await fsPromises.stat(target)).mode & 0o7777;
  }

  /** Whether `target` can be read and holds exactly `content`. */
  private async fileHolds(target: string, content: Buffer): Promise<boolean> {
    try {
      return (await fsPromises.readFile(target)).equals(content);
    } catch {
      // Missing or unreadable: the write that follows puts it back or says why not.
      return false;
    }
  }

  /**
   * Names-only summary of the backup slot's env coverage for rollback
   * readiness: whether a backup exists, whether it contains a .env, and the
   * variable names defined in it. Values never leave this method.
   */
  async getBackupEnvSummary(stackName: string): Promise<{ exists: boolean; envPresent: boolean; keys: string[] }> {
    if (!isValidStackName(stackName)) {
      return { exists: false, envPresent: false, keys: [] };
    }
    // Canonical js/path-injection barrier inline with the read sink, mirroring
    // backupStackFiles/restoreStackFiles.
    const backupRoot = path.resolve(getBackupBaseDir());
    const backupDir = path.resolve(backupRoot, String(this.nodeId), stackName);
    if (!backupDir.startsWith(backupRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes backup directory'), { code: 'INVALID_PATH' });
    }
    try {
      await fsPromises.access(backupDir);
    } catch (e: unknown) {
      // Only a missing slot may report "no backup"; an unreadable one (EACCES
      // on a root-created dir) must propagate so callers degrade to unknown
      // instead of falsely promising the next update will create one.
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
      return { exists: false, envPresent: false, keys: [] };
    }
    try {
      const content = await fsPromises.readFile(path.join(backupDir, '.env'), 'utf-8');
      const keys: string[] = [];
      for (const line of content.split(/\r?\n/)) {
        const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
        if (match) keys.push(match[1]);
      }
      return { exists: true, envPresent: true, keys };
    } catch (e: unknown) {
      // ENOENT means the backup genuinely has no env file. Anything else
      // (EACCES, EISDIR) must propagate: reporting it as "no env in backup"
      // would falsely claim a rollback cannot restore env changes.
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
      return { exists: true, envPresent: false, keys: [] };
    }
  }

  async getBackupInfo(stackName: string): Promise<{ exists: boolean; timestamp: number | null }> {
    const backupDir = this.getBackupDir(stackName);
    // getBackupDir already validates the name and throws for separators. Resolve
    // and bound the result here as well, so every file read below is proven to
    // stay inside the backup root even if that validation changes later.
    const backupRoot = path.resolve(getBackupBaseDir());
    const resolvedBackupDir = path.resolve(backupDir);
    if (!resolvedBackupDir.startsWith(backupRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes backup directory'), { code: 'INVALID_PATH' });
    }
    try {
      await fsPromises.access(resolvedBackupDir);
    } catch {
      return { exists: false, timestamp: null };
    }
    // A marker that does not exist means the backup slot was never filled, or
    // only holds recovery generation content. That is the normal state for a
    // stack that has never been backed up, not an error worth logging.
    const tsFile = path.join(resolvedBackupDir, '.timestamp');
    try {
      const ts = await fsPromises.readFile(tsFile, 'utf-8');
      return { exists: true, timestamp: parseInt(ts, 10) || null };
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { exists: false, timestamp: null };
      }
      // The marker is present but cannot be read (permissions, I/O, replaced
      // by a directory). Keep the slot visible and report the missing
      // timestamp, once per read.
      console.warn('[FileSystemService] Backup timestamp file unreadable:', (e as Error).message);
      return { exists: true, timestamp: null };
    }
  }

  /**
   * Copy managed backup-slot files into destDir for registry-delivery preparation.
   * Skips integrity markers; only regular compose and env files are copied.
   */
  async copyBackupSlotToDir(stackName: string, destDir: string): Promise<void> {
    const backupRoot = path.resolve(getBackupBaseDir());
    const backupDir = path.resolve(backupRoot, String(this.nodeId), stackName);
    if (!backupDir.startsWith(backupRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes backup directory'), { code: 'INVALID_PATH' });
    }
    await fsPromises.mkdir(destDir, { recursive: true, mode: 0o700 });
    const items = await fsPromises.readdir(backupDir);
    for (const item of items) {
      if (item === '.checksums' || item === '.timestamp') continue;
      const src = path.resolve(backupDir, item);
      if (!src.startsWith(backupDir + path.sep)) continue;
      const stat = await fsPromises.lstat(src);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const dest = path.join(destDir, item);
      await fsPromises.copyFile(src, dest, fsPromises.constants.COPYFILE_EXCL).catch(async (err: NodeJS.ErrnoException) => {
        if (err.code === 'EEXIST') {
          await fsPromises.unlink(dest);
          await fsPromises.copyFile(src, dest);
          return;
        }
        throw err;
      });
      await fsPromises.chmod(dest, 0o600);
    }
  }

  // ---------------------------------------------------------------------------
  // Stack-scoped file explorer methods
  // ---------------------------------------------------------------------------

  private guessMime(filePath: string): string {
    if (path.basename(filePath) === '.env') return 'text/plain';
    const ext = path.extname(filePath).toLowerCase();
    return MIME_MAP[ext] ?? 'text/plain';
  }

  /**
   * Resolve `relPath` within an arbitrary absolute root directory, applying the
   * same containment + symlink-escape protection used for stack-source paths.
   * Serves both the stack source dir (via resolveSafeStackPath) and volume-aware
   * bind-mount roots, which may legitimately resolve outside the compose base dir
   * (the caller pre-authorizes the root and passes its canonical realpath).
   *
   * KNOWN LIMITATION (TOCTOU): this realpath-validates the path, then the caller
   * opens/streams/writes it by name, so a process that can write inside the root
   * (e.g. a container writing its own bind-mounted config volume) could swap a
   * validated regular file for a symlink between this check and the open and
   * escape the root. Closing it fully requires per-component openat/O_RESOLVE
   * traversal; plain O_NOFOLLOW is not viable because config volumes
   * legitimately contain symlinks (e.g. nginx sites-enabled). This is a
   * pre-existing property of every FileSystemService file op (not specific to
   * volume roots); the bind root is contained to the compose dir and the op
   * requires stack:edit, which already grants equivalent host access via
   * compose. Tracked as a follow-up hardening, not a per-root regression.
   */
  private async resolveSafePathWithin(rootAbsDir: string, relPath: string, realRootDir?: string): Promise<string> {
    // `realRootDir` is the physical form of `rootAbsDir`, for callers whose root
    // is a lexical path that a symlinked parent can make differ from the paths
    // realpath resolves. Omit it when the root already is the canonical one (a
    // bind-mount root, which its caller pre-authorizes by realpath).
    const containmentRoot = realRootDir ?? rootAbsDir;
    // Canonical js/path-injection barrier inline with the realpath sinks below:
    // isPathWithinBase performs the same containment check, but static analysis
    // only credits the path.resolve + startsWith form when it sits at the sink.
    // relPath === '' resolves to the (server-controlled) root itself and carries
    // no user input, so it needs no containment check.
    const baseResolved = path.resolve(rootAbsDir);
    const target = path.resolve(baseResolved, relPath);
    if (relPath !== '' && !target.startsWith(baseResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes root directory'), { code: 'INVALID_PATH' });
    }

    let realTarget: string;
    try {
      realTarget = await fsPromises.realpath(target);
    } catch (err: unknown) {
      const fsErr = err as NodeJS.ErrnoException;
      if (fsErr.code !== 'ENOENT') throw err;

      // Walk up to the deepest existing ancestor, then reattach the suffix.
      let existing = target;
      const suffix: string[] = [];
      while (true) {
        const parent = path.dirname(existing);
        if (parent === existing) {
          // Reached filesystem root without finding an existing path.
          throw Object.assign(new Error('Path escapes root directory'), { code: 'INVALID_PATH' });
        }
        suffix.unshift(path.basename(existing));
        existing = parent;
        if (existing === baseResolved) {
          // Reached the root: realpath the untainted base (never a tainted input)
          // and reattach the not-yet-existing suffix.
          const realBase = await fsPromises.realpath(baseResolved);
          if (!isPathWithinBase(realBase, containmentRoot)) {
            throw Object.assign(new Error('Symlink escapes root directory'), { code: 'SYMLINK_ESCAPE' });
          }
          realTarget = path.join(realBase, ...suffix);
          break;
        }
        // Inline js/path-injection barrier: existing is now strictly below the
        // root, so the canonical path.resolve + startsWith form credits the sink.
        if (!existing.startsWith(baseResolved + path.sep)) {
          throw Object.assign(new Error('Path escapes root directory'), { code: 'INVALID_PATH' });
        }
        try {
          const realExisting = await fsPromises.realpath(existing);
          if (!isPathWithinBase(realExisting, containmentRoot)) {
            throw Object.assign(new Error('Symlink escapes root directory'), { code: 'SYMLINK_ESCAPE' });
          }
          realTarget = path.join(realExisting, ...suffix);
          break;
        } catch (innerErr: unknown) {
          const innerFsErr = innerErr as NodeJS.ErrnoException;
          if (innerFsErr.code !== 'ENOENT') throw innerErr;
          // Continue walking up.
        }
      }
    }

    if (!isPathWithinBase(realTarget, containmentRoot)) {
      throw Object.assign(new Error('Symlink escapes root directory'), { code: 'SYMLINK_ESCAPE' });
    }

    // A dangling symlink leaf realpath()s to ENOENT (its target is missing), so
    // the reattach branch above rebuilds the path with the link name intact and
    // it passes the lexical containment check. lstat does not follow the final
    // component, so it tells a not-yet-created file (ENOENT, allowed) apart from
    // a dangling link (a symlink, rejected) that a follow-on writeFile/readFile
    // would traverse out of the root. Mirrors assertRealWithinBase's guard.
    let leafIsSymlink = false;
    try {
      leafIsSymlink = (await fsPromises.lstat(realTarget)).isSymbolicLink();
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (leafIsSymlink) {
      throw Object.assign(new Error('Symlink escapes root directory'), { code: 'SYMLINK_ESCAPE' });
    }

    return realTarget;
  }

  private async resolveSafeStackPath(stackName: string, relPath: string): Promise<string> {
    const stackDir = path.join(this.baseDir, stackName);
    if (!isPathWithinBase(stackDir, this.baseDir)) {
      throw Object.assign(new Error('Stack name escapes compose directory'), { code: 'INVALID_PATH' });
    }
    return this.resolveSafePathWithin(stackDir, relPath, await this.realStackRoot(stackName));
  }

  /**
   * The physical stack directory, `<real compose root>/<stackName>`, the same
   * rule assertRealWithinStack applies.
   *
   * Stack path resolution compares realpath'd targets against the root it is
   * given, so a lexical root is wrong the moment COMPOSE_DIR is itself a
   * symlink: every file resolves through the link to a physical prefix the
   * lexical root never matches, and a legitimate stack would read as an escape.
   * A stack directory that links somewhere else is still refused, because its
   * real root is the compose root plus the stack name, not the link target.
   */
  private async realStackRoot(stackName: string): Promise<string> {
    const baseResolved = path.resolve(this.baseDir);
    try {
      return path.join(await fsPromises.realpath(baseResolved), stackName);
    } catch (e) {
      // A compose root that does not exist yet holds nothing to resolve through.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      return path.resolve(baseResolved, stackName);
    }
  }

  /**
   * Resolve the effective path for an operation that may target the stack source
   * dir (default) or a pre-authorized bind-mount root (`scope.rootAbsDir`).
   */
  private async resolveScopedPath(stackName: string, relPath: string, scope?: FileRootScope): Promise<string> {
    return scope?.rootAbsDir !== undefined
      ? this.resolveSafePathWithin(scope.rootAbsDir, relPath)
      : this.resolveSafeStackPath(stackName, relPath);
  }

  /** Leaf-path variant of resolveScopedPath (does not follow a symlink leaf). */
  private async resolveScopedLeafPath(stackName: string, relPath: string, scope?: FileRootScope): Promise<string> {
    return scope?.rootAbsDir !== undefined
      ? this.resolveSafeLeafPathWithin(scope.rootAbsDir, relPath)
      : this.resolveSafeStackLeafPath(stackName, relPath);
  }

  async listStackDirectory(stackName: string, relPath: string, scope?: FileRootScope): Promise<FileEntry[]> {
    const page = await this.listStackDirectoryPage(stackName, relPath, { scope });
    return page.entries;
  }

  /**
   * Pagination-aware variant. Returns the sorted entries (optionally truncated
   * to `limit`) along with the unfiltered `total` so the route can advertise
   * how much was elided. Callers that just want the unbounded array should
   * keep using listStackDirectory; the route uses this variant to cap the
   * payload for unusually large directories without losing the count.
   */
  async listStackDirectoryPage(
    stackName: string,
    relPath: string,
    opts: { limit?: number; scope?: FileRootScope },
  ): Promise<{ entries: FileEntry[]; total: number; truncated: boolean }> {
    const safePath = await this.resolveScopedPath(stackName, relPath, opts.scope);
    const protectedEnabled = opts.scope?.protectedEnabled ?? true;
    const dirents = await fsPromises.readdir(safePath, { withFileTypes: true });
    const total = dirents.length;

    const entries = await Promise.all(
      dirents.map(async (dirent): Promise<FileEntry> => {
        const entryPath = path.join(safePath, dirent.name);
        let size = 0;
        let mtime = 0;
        try {
          const st = await fsPromises.stat(entryPath);
          size = dirent.isDirectory() ? 0 : st.size;
          mtime = st.mtimeMs;
        } catch {
          // stat can fail for broken symlinks; use defaults.
        }
        const type: FileEntry['type'] = dirent.isDirectory()
          ? 'directory'
          : dirent.isSymbolicLink()
          ? 'symlink'
          : 'file';
        return {
          name: dirent.name,
          type,
          size,
          mtime,
          isProtected: protectedEnabled && EXPLORER_PROTECTED_STACK_FILES.has(dirent.name),
        };
      })
    );

    const sorted = entries.sort((a, b) => {
      if (a.type === 'directory' && b.type !== 'directory') return -1;
      if (a.type !== 'directory' && b.type === 'directory') return 1;
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });

    if (opts.limit !== undefined && sorted.length > opts.limit) {
      return { entries: sorted.slice(0, opts.limit), total, truncated: true };
    }
    return { entries: sorted, total, truncated: false };
  }

  async readStackFile(
    stackName: string,
    relPath: string,
    maxBytes: number = 2 * 1024 * 1024,
    opts: { forceText?: boolean; scope?: FileRootScope } = {},
  ): Promise<{ content?: string; binary: boolean; oversized: boolean; size: number; mime: string; mtimeMs: number }> {
    const safePath = await this.resolveScopedPath(stackName, relPath, opts.scope);
    const mime = this.guessMime(safePath);

    // Open once and stat+read through the same handle so the mtime returned to
    // the client matches the bytes it received, even if the file is replaced
    // (atomic rename) between the two operations.
    const fh = await fsPromises.open(safePath, 'r');
    try {
      const stat = await fh.stat();
      const mtimeMs = stat.mtimeMs;

      if (stat.isDirectory()) {
        throw Object.assign(new Error('Target is a directory'), { code: 'IS_DIRECTORY' });
      }

      if (stat.size > maxBytes) {
        const probe = Buffer.allocUnsafe(8192);
        const { bytesRead } = await fh.read(probe, 0, 8192, 0);
        const binary = isBinaryBuffer(probe.subarray(0, bytesRead));
        return { binary, oversized: true, size: stat.size, mime, mtimeMs };
      }

      const buf = await fh.readFile();

      // forceText bypasses the binary-detection heuristic so callers can
      // recover from false positives (a UTF-8 file that happens to carry a
      // NUL or a high non-printable ratio in its first 8 KB). The oversized
      // branch above still applies because returning a multi-megabyte file
      // as JSON-encoded text is wasteful regardless of the heuristic.
      if (!opts.forceText && isBinaryBuffer(buf)) {
        return { binary: true, oversized: false, size: stat.size, mime, mtimeMs };
      }

      return { binary: false, oversized: false, size: stat.size, mime, mtimeMs, content: buf.toString('utf-8') };
    } finally {
      await fh.close();
    }
  }

  async streamStackFile(
    stackName: string,
    relPath: string,
    scope?: FileRootScope,
  ): Promise<{ stream: Readable; size: number; filename: string; mime: string }> {
    const safePath = await this.resolveScopedPath(stackName, relPath, scope);
    const stat = await fsPromises.stat(safePath);

    if (stat.isDirectory()) {
      throw Object.assign(new Error('Target is a directory'), { code: 'IS_DIRECTORY' });
    }

    return {
      stream: createReadStream(safePath),
      size: stat.size,
      filename: path.basename(safePath),
      mime: this.guessMime(safePath),
    };
  }

  /**
   * Atomic write: stages the content in a sibling .tmp file in the same
   * directory, fsyncs, then promotes it to the final path. A crash between
   * the open and the rename leaves either the original target intact or a
   * leftover .tmp file (cleaned up on next failure path), never a truncated
   * target.
   *
   * `exclusive: true` uses link+unlink instead of rename so the create is
   * race-free atomic: link fails with EEXIST if the target already exists,
   * giving the caller a definitive "did not exist when we wrote it" signal.
   * The non-exclusive default uses rename, which is atomic against partial
   * reads but clobbers any existing target.
   *
   * `mode` is applied to the staging file's descriptor before it is promoted. A
   * plain chmod after the rename would briefly expose the new content with the
   * process umask's creation mode, and a chmod failure would leave the write
   * committed but the mode wrong. Staging the mode keeps the promotion
   * all-or-nothing: the target either keeps its previous content and mode, or
   * gets the new content with the requested mode.
   *
   * `owner` names the owner and group the published file should have. Without
   * it the replaced file's own are carried over. A caller that rewrites a file
   * another write has since changed passes the owner it recorded, so the group
   * bits are judged against that group.
   *
   * `readers` is for a file whose owner or group may be one that the process
   * cannot set (`ReaderRule`). A failure publishes nothing, and is the one for a
   * mode that the system refuses. Only such a write can set the special bits.
   */
  private async writeStackFileAtomic(
    safePath: string,
    data: string | Buffer | Readable,
    opts: { exclusive?: boolean; mode?: number; createParent?: boolean; owner?: { uid: number; gid: number }; readers?: ReaderRule } = {},
  ): Promise<void> {
    if (
      opts.mode !== undefined
      && (!Number.isInteger(opts.mode) || opts.mode < 0 || opts.mode > (opts.readers ? 0o7777 : 0o777))
    ) {
      throw Object.assign(new Error('Invalid permission bits'), { code: 'INVALID_PATH' });
    }
    if (opts.createParent !== false) {
      await fsPromises.mkdir(path.dirname(safePath), { recursive: true });
    }
    // crypto.randomBytes gives a guaranteed-length high-entropy suffix; Math.random
    // can drop leading zeros which narrows entropy unpredictably.
    const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const tmpPath = `${safePath}.sencho-tmp-${suffix}`;
    // A replaced regular file's owner carries over unless the caller names
    // one, and so does its mode unless the caller gives a mode, so a file kept
    // private to another user does not become unreadable to them. A new file
    // takes the process default, as a direct create would.
    const existing = opts.mode === undefined || !opts.owner ? await existingFileIdentity(safePath) : undefined;
    const publishedMode = opts.mode ?? existing?.mode;
    const owner = opts.owner ?? (existing ? { uid: existing.uid, gid: existing.gid } : undefined);
    // A file that is handed to another owner is staged owner-only. Permission
    // bits that are restricted for the intended group are readable by whichever
    // group the staging file starts with, so a group-readable mode cannot be
    // applied until the intended group holds the file. The published mode is
    // set on the descriptor after the hand-off. Without a hand-off the creation
    // mode is the published mode (the umask can only narrow it), which keeps
    // restricted content from ever being readable through the sibling.
    const handoverMode = owner !== undefined ? publishedMode : undefined;
    const creationMode = handoverMode !== undefined ? 0o600 : (publishedMode ?? 0o666);
    let stagedTmp = false;
    let staged: { ino: number; size: number; mtimeMs: number } | undefined;
    try {
      // One exclusively created descriptor serves the whole write: content,
      // mode, owner, sync, and the identity recorded at publication. Reopening
      // the staging name by path would follow a link swapped in for it by a
      // process that shares the directory, and the mode and owner would land
      // on the link's target.
      const fh = await fsPromises.open(tmpPath, 'wx', creationMode);
      stagedTmp = true;
      try {
        if (data instanceof Readable) {
          // Stream a temp-file source (an upload spooled to disk) into the
          // staging file chunk by chunk, without buffering it in memory.
          for await (const chunk of data) {
            await fh.writeFile(chunk as Buffer | string);
          }
        } else {
          await fh.writeFile(data);
        }
        await chownStaged(fh, owner);
        if (handoverMode !== undefined) {
          // The published mode, applied only once the staging file is in the
          // intended group: a process that could not hand the file over would
          // otherwise publish group-readable bits for a group that is not the
          // file's. When the group differs the group bits are dropped and the
          // other bits stay, so a file that was world-readable still is and no
          // group gains access it did not have.
          const held = await fh.stat();
          // Group bits are about the group alone: a process that cannot take
          // the file over still holds it in the right group when the directory
          // or its own membership put it there.
          const handedOver = owner !== undefined && held.gid === owner.gid;
          const finalMode = owner ? modeFor(handoverMode, owner, held, opts.readers) : handoverMode;
          if (!handedOver && !opts.readers) {
            console.warn(
              `[FileSystemService] Could not keep ${sanitizeForLog(path.basename(safePath))} in its owner's group; its group permissions are dropped`,
            );
          }
          try {
            await fh.chmod(finalMode);
          } catch (err: unknown) {
            if (!isChangeRefused(err)) throw err;
            // An explicit mode that the filesystem refuses is an error. A mode
            // carried over from the replaced file may be refused by a
            // filesystem that cannot set modes, which leaves the staging file
            // owner-only, the narrower outcome.
            if (opts.mode !== undefined) throw modeApplicationError(err);
            console.warn(
              `[FileSystemService] Could not restore mode ${finalMode.toString(8)} on ${sanitizeForLog(path.basename(safePath))} (${(err as NodeJS.ErrnoException).code}); the file stays owner-only`,
            );
          }
        } else if (opts.mode !== undefined) {
          try {
            await fh.chmod(opts.mode);
          } catch (err: unknown) {
            throw isChangeRefused(err) ? modeApplicationError(err) : err;
          }
        }
        await fh.sync();
        staged = await fh.stat();
        if (opts.readers === 'require' && opts.mode !== undefined) assertAccess(await fh.stat(), opts.mode, owner);
      } finally {
        await fh.close();
      }
      if (opts.exclusive) {
        // link() is atomic against EEXIST. Tmp and target are guaranteed to live
        // in the same directory (same filesystem); link works on NTFS and any
        // POSIX FS without elevated privileges.
        try {
          await fsPromises.link(tmpPath, safePath);
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
            throw Object.assign(new Error('File already exists'), { code: 'FILE_EXISTS' as const });
          }
          throw err;
        }
      } else {
        await fsPromises.rename(tmpPath, safePath);
        stagedTmp = false;
        if (staged) await recordAtomicPublication(safePath, staged);
      }
    } finally {
      // A source stream holds its own descriptor from the moment it is
      // created, so a failure before it is consumed (the staging open
      // refused) would otherwise leave it open. Destroying a finished stream
      // is a no-op.
      if (data instanceof Readable) data.destroy();
      if (stagedTmp) {
        await fsPromises.unlink(tmpPath).catch(() => {});
      }
    }
  }

  /**
   * Write `content` to a stack-relative path. `mode`, when given, is set on the
   * staging file before promotion, so the target lands with that mode
   * instead of the process umask's creation mode. `owner` names the owner and
   * group the file should have when they are not the replaced file's. When the
   * published file cannot be kept in that group the group bits are dropped;
   * `writeStackFileAtomic` describes the rule.
   */
  async writeStackFile(
    stackName: string,
    relPath: string,
    content: string | Buffer,
    opts?: { exclusive?: boolean; mode?: number; owner?: { uid: number; gid: number }; readers?: ReaderRule },
  ): Promise<void> {
    const safePath = await this.resolveSafeStackPath(stackName, relPath);
    await this.writeStackFileAtomic(safePath, content, opts);
  }

  /**
   * Give a file that keeps its content this mode and owner, without replacing it:
   * a container that has it mounted goes on using the same file. The rules are
   * those of `writeStackFileAtomic`: a mode that the system refuses is an error
   * (`isModeApplicationError`), and an owner that it refuses is skipped, unless
   * `readers` says otherwise.
   */
  async setStackFileAccess(
    stackName: string,
    relPath: string,
    mode: number,
    owner?: { uid: number; gid: number },
    readers?: ReaderRule,
  ): Promise<void> {
    if (process.platform === 'win32') return;
    const safePath = await this.resolveSafeStackPath(stackName, relPath);
    const found = await fsPromises.stat(safePath);
    if (!found.isFile()) return;
    const was = { mode: found.mode & 0o7777, uid: found.uid, gid: found.gid };
    if ((was.mode === mode && (!owner || (was.uid === owner.uid && was.gid === owner.gid)))) return;
    try {
      const { fh } = await openRegularFile(safePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW, nonRegularEnvFileError);
      try {
        // First only what both modes allow: the content is in place already, so
        // the new owner and group must not find the old permissions on it.
        const shared = was.mode & mode;
        if (shared !== was.mode) await fh.chmod(shared);
        await chownStaged(fh, owner);
        const held = await fh.stat();
        const finalMode = owner ? modeFor(mode, owner, held, readers) : mode;
        // A change of owner also clears the special bits.
        if (finalMode !== (held.mode & 0o7777)) await fh.chmod(finalMode);
        if (readers === 'require') assertAccess(await fh.stat(), mode, owner);
      } finally {
        await fh.close();
      }
    } catch (err: unknown) {
      if (isModeApplicationError(err)) throw err;
      if (!isChangeRefused(err) && (err as NodeJS.ErrnoException).code !== 'EACCES') throw err;
      if (readers === 'require' || was.mode !== mode) throw modeApplicationError(err);
      console.warn('[FileSystemService] Could not restore the permissions of %s:', sanitizeForLog(relPath), sanitizeForLog((err as Error).message));
    }
  }

  /**
   * Fail, as for a mode that the system refuses, when a file at this path could
   * not get this owner and group. An empty file beside it is the test: a process
   * that is not root can give a file to some groups and never take it back.
   */
  async assertCanGiveTo(stackName: string, relPath: string, owner: { uid: number; gid: number }): Promise<void> {
    if (process.platform === 'win32') return;
    const safePath = await this.resolveSafeStackPath(stackName, relPath);
    const probe = `${safePath}.sencho-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const fh = await fsPromises.open(probe, 'wx', 0o600);
    try {
      await chownStaged(fh, owner);
      const held = await fh.stat();
      assertAccess(held, held.mode & 0o7777, owner);
    } finally {
      await fh.close();
      await fsPromises.unlink(probe).catch(() => undefined);
    }
  }

  /**
   * Atomic, scoped write whose source is a temp file on disk (an upload spooled
   * by multer's diskStorage). Streams the temp file into a staging sibling in the
   * target's own directory, fsyncs, then links/renames into place, so a large
   * upload is never buffered in memory and the temp file's filesystem can differ
   * from the stack/volume filesystem (no cross-device rename). The caller owns
   * deleting tempPath.
   */
  async writeScopedFileFromTemp(
    stackName: string,
    relPath: string,
    tempPath: string,
    opts?: { exclusive?: boolean; scope?: FileRootScope },
  ): Promise<void> {
    const safePath = await this.resolveScopedPath(stackName, relPath, opts?.scope);
    await this.writeStackFileAtomic(safePath, createReadStream(tempPath), { exclusive: opts?.exclusive });
  }

  /**
   * Returns 'file' or 'directory' if the resolved path exists, null if it
   * does not. Path-resolution errors (INVALID_PATH, SYMLINK_ESCAPE) propagate
   * so callers do not silently treat a malformed path as 'available for write'.
   * Callers should validate inputs upstream before invoking this helper.
   */
  async pathKind(stackName: string, relPath: string, scope?: FileRootScope): Promise<'file' | 'directory' | null> {
    const safePath = await this.resolveScopedPath(stackName, relPath, scope);
    try {
      const stat = await fsPromises.lstat(safePath);
      if (stat.isDirectory()) return 'directory';
      return 'file';
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === 'ENOENT') return null;
      throw err;
    }
  }

  /**
   * Like pathKind, but distinguishes a symlink leaf from a regular file.
   * Used by the Git change planner so a swapped symlink is type-changed,
   * not hashed as if it were the target's content.
   */
  async observeStackPath(
    stackName: string,
    relPath: string,
    scope?: FileRootScope,
  ): Promise<'file' | 'directory' | 'symlink' | 'special' | null> {
    try {
      if (scope?.rootAbsDir === undefined) {
        // Canonical js/path-injection barrier inline with the lstat sink. A missing
        // stack dir must return null (leaf resolve would throw path-escape). CodeQL
        // only credits containment when it sits at the sink.
        const baseResolved = path.resolve(this.baseDir);
        const stackDir = path.resolve(baseResolved, stackName);
        if (stackDir.startsWith(baseResolved + path.sep)) {
          await fsPromises.lstat(stackDir);
        }
      }
      const safePath = await this.resolveScopedLeafPath(stackName, relPath, scope);
      const stat = await fsPromises.lstat(safePath);
      if (stat.isSymbolicLink()) return 'symlink';
      if (stat.isDirectory()) return 'directory';
      if (stat.isFile()) return 'file';
      return 'special';
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === 'ENOENT') return null;
      throw err;
    }
  }

  /**
   * Optimistic-concurrency write for arbitrary stack files (file-explorer
   * editor save path). If `expectedMtimeMs` is provided, opens the target,
   * stats it, and refuses the write (returning current content + mtime) when
   * the stat does not match the caller's expectation. Mirrors the
   * compose-file pattern in saveStackContentIfUnchanged.
   *
   * Mtime comparison uses Math.floor so sub-millisecond jitter between
   * different filesystems and Node versions does not produce false 412s.
   *
   * If the file does not exist yet, the write proceeds (no mtime to compare).
   * Returns the new mtimeMs so the route can emit a fresh ETag.
   */
  async writeStackFileIfUnchanged(
    stackName: string,
    relPath: string,
    content: string,
    expectedMtimeMs: number | null,
    scope?: FileRootScope,
  ): Promise<
    | { ok: true; mtimeMs: number }
    | { ok: false; currentMtimeMs: number; currentContent: string }
  > {
    const safePath = await this.resolveScopedPath(stackName, relPath, scope);
    await fsPromises.mkdir(path.dirname(safePath), { recursive: true });

    if (expectedMtimeMs !== null) {
      let fh: import('fs/promises').FileHandle | null = null;
      try {
        fh = await fsPromises.open(safePath, 'r');
        const stat = await fh.stat();
        if (Math.floor(stat.mtimeMs) !== Math.floor(expectedMtimeMs)) {
          const currentContent = await fh.readFile('utf-8');
          return { ok: false, currentMtimeMs: stat.mtimeMs, currentContent };
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        // The caller expected an existing file but it has been deleted under
        // the editor. That is itself a conflict (the file is gone, the user
        // is editing into a void) so surface it the same way as a stale-mtime
        // mismatch. An empty current snapshot tells the client "the live
        // version is gone, you are starting from scratch".
        return { ok: false, currentMtimeMs: 0, currentContent: '' };
      } finally {
        if (fh) await fh.close();
      }
    }

    // Promote through the atomic stage-and-rename helper so a crash or write
    // failure leaves the previous target intact rather than a truncated file.
    // rename also replaces a (rejected upstream) symlink leaf in place instead
    // of following it, so the write can never land outside the root.
    await this.writeStackFileAtomic(safePath, content);
    const newStat = await fsPromises.stat(safePath);
    return { ok: true, mtimeMs: newStat.mtimeMs };
  }

  /**
   * Like resolveSafeStackPath but does NOT follow a symlink at the leaf.
   * Path-component symlinks are still resolved and validated (so a symlinked
   * parent that escapes the stack dir still throws SYMLINK_ESCAPE), but the
   * final entry stays as the link path the user sees in the tree. Callers
   * use this to act on the link entry itself (unlink the link, not the
   * target) for operations where following would mutate a file other than
   * the one the user clicked on.
   */
  private async resolveSafeLeafPathWithin(rootAbsDir: string, relPath: string, realRootDir?: string): Promise<string> {
    if (relPath === '' || relPath === '.') {
      return this.resolveSafePathWithin(rootAbsDir, '', realRootDir);
    }
    const parentRel = path.dirname(relPath);
    const baseName = path.basename(relPath);
    if (!baseName || baseName === '.' || baseName === '..') {
      throw Object.assign(new Error('Invalid path'), { code: 'INVALID_PATH' });
    }
    const safeParent = await this.resolveSafePathWithin(
      rootAbsDir,
      parentRel === '.' ? '' : parentRel,
      realRootDir,
    );
    return path.join(safeParent, baseName);
  }

  private async resolveSafeStackLeafPath(stackName: string, relPath: string): Promise<string> {
    const stackDir = path.join(this.baseDir, stackName);
    if (!isPathWithinBase(stackDir, this.baseDir)) {
      throw Object.assign(new Error('Stack name escapes compose directory'), { code: 'INVALID_PATH' });
    }
    return this.resolveSafeLeafPathWithin(stackDir, relPath, await this.realStackRoot(stackName));
  }

  async deleteStackPath(stackName: string, relPath: string, recursive: boolean = false, scope?: FileRootScope): Promise<void> {
    return withStackComposeLock(
      this.nodeId,
      stackName,
      () => this.deleteStackPathUnlocked(stackName, relPath, recursive, scope),
    );
  }

  private async deleteStackPathUnlocked(stackName: string, relPath: string, recursive: boolean = false, scope?: FileRootScope): Promise<void> {
    if ((scope?.protectedEnabled ?? true) && isProtectedRelPath(relPath)) throw protectedFileError(relPath);
    const leafPath = await this.resolveScopedLeafPath(stackName, relPath, scope);

    // Branch on whether the leaf is a symlink BEFORE following it. Deleting
    // a symlink should remove the link entry the user clicked on; following
    // through to the target would silently delete a file with a different
    // name and leave the link entry dangling.
    const leafStat = await fsPromises.lstat(leafPath);
    if (leafStat.isSymbolicLink()) {
      await fsPromises.unlink(leafPath);
      return;
    }

    if (recursive) {
      await fsPromises.rm(leafPath, { recursive: true, force: true });
      return;
    }
    if (leafStat.isDirectory()) {
      try {
        await fsPromises.rmdir(leafPath);
      } catch (inner: unknown) {
        const ie = inner as NodeJS.ErrnoException;
        if (ie.code === 'ENOTEMPTY' || ie.code === 'EEXIST') {
          throw Object.assign(new Error('Directory is not empty'), { code: 'NOT_EMPTY' });
        }
        throw inner;
      }
      return;
    }
    await fsPromises.unlink(leafPath);
  }

  async mkdirStackPath(stackName: string, relPath: string, scope?: FileRootScope): Promise<void> {
    const safePath = await this.resolveScopedPath(stackName, relPath, scope);
    await fsPromises.mkdir(safePath, { recursive: true });
  }

  /**
   * Renames or moves an entry within a stack. The source and destination may sit
   * in different directories (a cross-directory move), since fs.rename relocates
   * natively. Both paths resolve through the leaf helper so a symlink source is
   * moved as the link entry itself rather than followed to its target, matching
   * the delete/chmod policy. fs.rename fails with EXDEV across a filesystem
   * boundary (e.g. a bind-mounted subdirectory); the route surfaces that as a 409.
   */
  async renameStackPath(stackName: string, fromRel: string, toRel: string, scope?: FileRootScope): Promise<void> {
    if (scope?.protectedEnabled ?? true) {
      if (isProtectedRelPath(fromRel)) throw protectedFileError(fromRel);
      if (isProtectedRelPath(toRel)) throw protectedFileError(toRel);
    }
    const fromPath = await this.resolveScopedLeafPath(stackName, fromRel, scope);
    const toPath = await this.resolveScopedLeafPath(stackName, toRel, scope);
    const toName = path.basename(toPath);
    if (!toName || toName === '.' || toName === '..') {
      throw Object.assign(new Error('Invalid destination name'), { code: 'INVALID_PATH' });
    }
    // Block moving a directory into itself or one of its own descendants; fs.rename
    // would otherwise fail with an opaque EINVAL/EPERM.
    const fromStat = await fsPromises.lstat(fromPath);
    if (fromStat.isDirectory() && isSameOrDescendantFsPath(fromPath, toPath)) {
      throw Object.assign(new Error('Cannot move a folder into itself'), { code: 'INVALID_PATH' });
    }
    // Prevent overwriting an existing path. lstat (not access) so a dangling
    // symlink already at the destination still counts as occupied.
    try {
      await fsPromises.lstat(toPath);
      throw Object.assign(new Error('A file or folder with that name already exists'), { code: 'EEXIST' });
    } catch (e: unknown) {
      const fe = e as NodeJS.ErrnoException;
      if (fe.code !== 'ENOENT') throw e;
    }
    await fsPromises.rename(fromPath, toPath);
  }

  /**
   * Copies a file or directory within a single root. The source resolves through
   * the leaf helper and the copy does not dereference symlinks, so a symlink
   * entry is copied as a link (matching the delete/rename leaf policy) rather
   * than followed to its target. Only the destination is protection-checked:
   * duplicating a protected file (e.g. compose.yaml) elsewhere is allowed, but a
   * copy cannot create a reserved name at a protected root. An existing
   * destination is rejected (surfaced as EEXIST, which the route maps to 409).
   */
  async copyScopedPath(stackName: string, fromRel: string, toRel: string, scope?: FileRootScope): Promise<void> {
    if ((scope?.protectedEnabled ?? true) && isProtectedRelPath(toRel)) throw protectedFileError(toRel);
    const fromPath = await this.resolveScopedLeafPath(stackName, fromRel, scope);
    const toPath = await this.resolveScopedLeafPath(stackName, toRel, scope);
    const toName = path.basename(toPath);
    if (!toName || toName === '.' || toName === '..') {
      throw Object.assign(new Error('Invalid destination name'), { code: 'INVALID_PATH' });
    }
    // Block copying a directory into itself or one of its own descendants;
    // fs.cp would otherwise recurse into the copy it is creating.
    const fromStat = await fsPromises.lstat(fromPath);
    if (fromStat.isDirectory() && isSameOrDescendantFsPath(fromPath, toPath)) {
      throw Object.assign(new Error('Cannot copy a folder into itself'), { code: 'INVALID_PATH' });
    }
    try {
      await fsPromises.cp(fromPath, toPath, {
        recursive: fromStat.isDirectory(),
        dereference: false,
        errorOnExist: true,
        force: false,
      });
    } catch (err: unknown) {
      // fs.cp raises ERR_FS_CP_EEXIST when the destination already exists; remap
      // to EEXIST so the route returns 409, matching rename's conflict handling.
      if ((err as NodeJS.ErrnoException).code === 'ERR_FS_CP_EEXIST') {
        throw Object.assign(new Error('A file or folder with that name already exists'), { code: 'EEXIST' });
      }
      throw err;
    }
  }

  async getStackEntryMode(stackName: string, relPath: string, scope?: FileRootScope): Promise<{ mode: number; octal: string }> {
    const safePath = await this.resolveScopedPath(stackName, relPath, scope);
    const stat = await fsPromises.stat(safePath);
    const mode = stat.mode & 0o777;
    return { mode, octal: mode.toString(8).padStart(3, '0') };
  }

  async chmodStackPath(stackName: string, relPath: string, mode: number, scope?: FileRootScope): Promise<void> {
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) {
      throw Object.assign(new Error('Invalid permission bits'), { code: 'INVALID_PATH' });
    }
    const leafPath = await this.resolveScopedLeafPath(stackName, relPath, scope);

    // chmod on a symlink is rejected. Following the link would silently
    // mutate permissions on a file with a different name than the entry the
    // user clicked on. Node's fsPromises.lchmod is macOS-only, so for the
    // common Linux/Windows case there is no safe in-place alternative; we
    // surface a clear error so the user edits the target file directly.
    const leafStat = await fsPromises.lstat(leafPath);
    if (leafStat.isSymbolicLink()) {
      throw Object.assign(
        new Error('Cannot change permissions of a symlink. Edit the target file directly.'),
        { code: 'LINK_CHMOD_UNSUPPORTED' as const },
      );
    }
    await fsPromises.chmod(leafPath, mode);
  }

  async statStackEntry(stackName: string, relPath: string, scope?: FileRootScope): Promise<FileEntry> {
    const safePath = await this.resolveScopedPath(stackName, relPath, scope);
    // Use lstat so symlinks are reported as 'symlink' rather than resolved to target type.
    const stat = await fsPromises.lstat(safePath);
    const name = path.basename(safePath);

    const type: FileEntry['type'] = stat.isDirectory()
      ? 'directory'
      : stat.isSymbolicLink()
      ? 'symlink'
      : 'file';

    return {
      name,
      type,
      size: stat.isDirectory() ? 0 : stat.size,
      mtime: stat.mtimeMs,
      isProtected: (scope?.protectedEnabled ?? true) && EXPLORER_PROTECTED_STACK_FILES.has(name),
    };
  }
}
