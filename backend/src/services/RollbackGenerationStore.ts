/**
 * On-disk content store for authored-project rollback generations.
 *
 * Layout under <DATA_DIR>/backups/<nodeId>/<stackName>/generations/<id>/:
 *   generation.json  - RollbackGenerationManifest (checksums + metadata)
 *   files/           - tree mirroring stack-relative paths (ciphertext when encrypted)
 *
 * The DB row remains the listing / CURRENT pointer authority. This module only
 * owns generation content directories.
 */
import { createHash, randomUUID } from 'crypto';
import { constants as fsConstants, promises as fsPromises } from 'fs';
import path from 'path';
import { CryptoService } from './CryptoService';
import { FileSystemService, isModeApplicationError, type DeclarationSetPublication } from './FileSystemService';
import { isValidStackName } from '../utils/validation';
import { PRIMARY_COMPOSE_FILENAME } from '../utils/gitComposeFiles';
import { sanitizeForLog } from '../utils/safeLog';
import {
  ROLLBACK_GENERATION_SCHEMA_VERSION,
  type ResolvedRollbackInventory,
  type RollbackGenerationEntry,
  type RollbackGenerationManifest,
  type RollbackImageIdentity,
  type RollbackOperationKind,
  type RollbackRestoreIntent,
  type RollbackRestoreTransactionMeta,
} from '../types/rollbackGeneration';
import { GitProjectManifestService } from './GitProjectManifestService';
import {
  dropEmptyFolder, dropEmptyKeptFolder, holds, isKeptFilePath, isKeptInPlace, keepFiles, keptEntryInStack, keptFileAt, keptPathOf, reserveKeptFolder, reserveUndoFolder,
  returnFile, setAsideBefore, setAsideWritten,
  type KeptEntry, type KeptFile,
} from './keptFiles';
import { MountedFiles } from './mountedFiles';
import { RollbackCopyError, keptFilesOf } from '../helpers/keptFilesNote';
import { everyoneReads, restoredFileAccess, type FileAccess } from '../helpers/restoredFileAccess';
import { RestoredFolders, dropMadeFolders, isFolderAccessList, lookAtFolders, type FolderAccess } from '../helpers/restoredFolders';
import type { GitProjectManifest, InputSensitivity } from '../types/gitProjectManifest';

const GENERATION_JSON = 'generation.json';
const FILES_DIR = 'files';
const PRE_RESTORE_DIR = 'pre-restore';
const RESTORE_INTENT_FILE = 'restore-intent.json';
const UNDO_NOTES_FILE = 'undo-notes.json';
const FILES_REPLACED_FILE = 'files-replaced';

/**
 * Declaration-set brackets of restore transactions that have rewritten the
 * live files and not yet been committed or reverted, by node, stack, and
 * generation. A restore is a transaction: the layers are rewritten first, and
 * the Git side (the applied file list the mesh declaration reader follows)
 * is restored only after compose and the health probe. Between the two, the
 * files and the list disagree, so the declaration stays unknown until the
 * transaction ends. In memory like the brackets themselves: after a restart
 * nothing counts as published.
 */
const pendingRestoreBrackets = new Map<string, DeclarationSetPublication>();

function restoreBracketKey(nodeId: number, stackName: string, generationId: string): string {
  return `${nodeId}\0${stackName}\0${generationId}`;
}
const GIT_MANIFEST_SNAPSHOT = 'git-manifest.v1.json';
const PRE_RESTORE_INDEX = 'index.json';
const PRE_RESTORE_BLOBS = 'blobs';

interface PreRestoreIndexEntry {
  relativePath: string;
  /**
   * `kept`: the restore replaces or deletes a file a service may have mounted, so
   * the file itself is kept and an undo puts that back. `in_place`: such a file
   * already held the captured content, so the restore writes no content to it.
   */
  state: 'present' | 'absent' | 'link' | 'kept' | 'in_place';
  /** For `kept`: where the file was and where it is kept. */
  keptFile?: KeptFile;
  /** What the restore writes to a mounted path, so an undo can tell what was written after it. Null when it deletes the file. */
  restoredSha256?: string | null;
  blobId?: string;
  mode?: number | null;
  /**
   * Owner and group of the preimage. A revert hands the file back to them, so
   * the group bits it publishes are judged against the preimage's group and
   * not against whatever the restore left on the live file.
   */
  uid?: number;
  gid?: number;
  encrypted?: boolean;
  /**
   * Raw readlink value, for state 'link' (a managed path only unlinked, so the
   * link is all there is to put back) and for a 'present' entry whose path was
   * a link the write followed, so a revert can put that link back too.
   */
  linkTarget?: string;
}

interface PreRestoreIndex {
  version: 1;
  entries: PreRestoreIndexEntry[];
  /** The folder in the stack for the files this restore keeps, when it needs one. */
  keptFolder?: string;
  /** The folders above the entries: their permissions, and the paths where none was. Omitted by earlier releases. */
  folders?: FolderAccess[];
  missingFolders?: string[];
}

/** What the next try of an undo has to know, perhaps after a restart. It is beside the intent, and without one it says nothing. */
interface UndoNotes {
  /** Where the undo keeps files, for a restore that made no folder. */
  folder?: string;
  /** The kept files that an alert has named. */
  told?: string[];
}

/** What a restore does with the files a service may have mounted, by stack-relative path. */
interface MountedFilePlan {
  /** Kept before the restore replaces or deletes them. */
  keep: Map<string, KeptFile>;
  /** Not written: the content is right already, so only the mode and owner are set. */
  inPlace: Set<string>;
  /** Not touched at all, see `replaceMountedOnly`. */
  leftAlone: Set<string>;
  /** Checksum the restore writes at each mounted path; null for one it deletes. */
  restored: Map<string, string | null>;
  folder?: string;
}

function isSensitive(sensitivity: InputSensitivity | undefined): boolean {
  return sensitivity === 'high' || sensitivity === 'medium';
}

/** Access that the system refused fails the restore for a sensitive file, and is only logged for another one. */
function reportRefusedMode(relativePath: string, sensitive: boolean, e: unknown): void {
  if (!isModeApplicationError(e)) throw e;
  if (sensitive) {
    throw Object.assign(
      new Error(`Could not restore the permissions, owner and group of "${relativePath}": ${(e as Error).message}`),
      { code: 'RESTORE_CHMOD_FAILED', cause: e },
    );
  }
  console.warn(
    `[RollbackGenerationStore] Could not restore mode on "${sanitizeForLog(relativePath)}":`,
    sanitizeForLog((e as Error).message),
  );
}

/** An unchanged file stays as it is when the system does not let Sencho change its access, or test that beside it. */
function reportLeftAlone(relativePath: string, e: unknown): void {
  if (!isModeApplicationError(e) && !['EACCES', 'EPERM', 'EROFS'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
  console.warn(
    '[RollbackGenerationStore] Left the permissions and owner of "%s" as they are:',
    sanitizeForLog(relativePath),
    sanitizeForLog((e as Error).message),
  );
}

export interface RestoreGenerationOptions {
  /** What the stack mounts now. Without it every file but a Compose file counts as mounted. */
  mounted?: MountedFiles;
  /**
   * Leave a mounted file with other content alone, unless it is one of these.
   * For a restore after which no container is started again: the running ones
   * go on writing to the files they have.
   */
  replaceMountedOnly?: ReadonlySet<string>;
  /** Told each file as soon as it is kept. */
  onKept?: (entry: KeptEntry) => void;
}

export interface UndoRestoreOptions {
  /** Whether containers of the restored version can have run. A crash leaves that open. */
  mayHaveRun?: boolean;
  /**
   * Told each file kept because the restored version may have written to it, also
   * those that an earlier try of this undo kept.
   */
  onKept?: (entry: KeptEntry) => void;
}

/**
 * The lexical stack root, and the physical one a realpath'd file is compared
 * against. Every stage that reads or writes generation content resolves the
 * live file physically, so they all need the real root: a symlinked COMPOSE_DIR
 * keeps each file exactly where its name claims while the physical path differs
 * from the lexical root. A stack directory that links elsewhere stays refused,
 * because the real root is the compose root plus the stack name rather than the
 * link target.
 */
async function resolveStackRoots(nodeId: number, stackName: string): Promise<{ lexical: string; real: string }> {
  const composeBase = path.resolve(FileSystemService.getInstance(nodeId).getBaseDir());
  const lexical = path.resolve(composeBase, stackName);
  if (!lexical.startsWith(composeBase + path.sep)) {
    throw Object.assign(new Error('Stack name escapes compose directory'), { code: 'INVALID_PATH' });
  }
  try {
    return { lexical, real: path.join(await fsPromises.realpath(composeBase), stackName) };
  } catch (e) {
    // A compose root that is not there holds nothing to resolve through. Startup
    // reconciliation runs this against a directory an operator may have removed
    // since the restore was interrupted, and must answer "missing" rather than
    // throw before it can look.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return { lexical, real: lexical };
  }
}

function getDataDir(): string {
  return process.env.DATA_DIR || path.join(process.cwd(), 'data');
}

function getBackupBaseDir(): string {
  return path.join(getDataDir(), 'backups');
}

function posixRel(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

function shouldEncryptPreRestore(sensitivity: InputSensitivity | undefined): boolean {
  // Unknown sensitivity is encrypted fail-closed; only explicit low stays plaintext.
  return sensitivity !== 'low';
}

async function chmodPrivate(target: string, mode: number): Promise<void> {
  if (process.platform === 'win32') return;
  await fsPromises.chmod(target, mode);
}

async function mkdirPrivate(dir: string): Promise<void> {
  await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
  await chmodPrivate(dir, 0o700);
}

async function writePrivate(target: string, data: string | Buffer): Promise<void> {
  await fsPromises.writeFile(target, data);
  await chmodPrivate(target, 0o600);
}

/**
 * The bytes and permission bits of one snapshot source, read through the
 * descriptor the caller already opened after its containment check. Stat and
 * read share that descriptor, so a path swapped between the two calls cannot
 * give the metadata of one file and the bytes of another. A non-regular file is
 * refused before any read, so a device or a fifo can never be read as content.
 */
async function readSnapshotBytes(
  fh: import('fs/promises').FileHandle,
  rel: string,
): Promise<{ bytes: Buffer; mode: number; uid: number; gid: number }> {
  const st = await fh.stat();
  if (!st.isFile()) {
    throw Object.assign(
      new Error(`Managed path "${rel}" is not a regular file; refusing to snapshot it as absent`),
      { code: 'DIRECTORY_COLLISION' },
    );
  }
  return { bytes: await fh.readFile(), mode: st.mode & 0o7777, uid: st.uid, gid: st.gid };
}

function assertSafeGenerationId(generationId: string): void {
  if (
    !generationId
    || generationId.includes('..')
    || generationId.includes('/')
    || generationId.includes('\\')
    || path.isAbsolute(generationId)
  ) {
    throw Object.assign(new Error('Invalid generation id'), { code: 'INVALID_GENERATION_ID' });
  }
}

function assertSafeStackName(stackName: string): void {
  if (!isValidStackName(stackName)) {
    throw Object.assign(new Error('Invalid stack name'), { code: 'INVALID_STACK_NAME' });
  }
}

function sha256Of(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export interface CaptureGenerationOpts {
  nodeId: number;
  stackName: string;
  generationId: string;
  inventory: ResolvedRollbackInventory;
  operationKind?: RollbackOperationKind;
  images?: RollbackImageIdentity[];
  lkgHint?: string | null;
  capturedAt?: number;
}

export class RollbackGenerationStore {
  /** <DATA_DIR>/backups/<nodeId>/<stackName>/generations */
  static getGenerationsRoot(nodeId: number, stackName: string): string {
    assertSafeStackName(stackName);
    // Canonical js/path-injection barrier: resolve against a known-safe root
    // then check containment with startsWith. CodeQL does not credit helpers.
    const backupRoot = path.resolve(getBackupBaseDir());
    const root = path.resolve(backupRoot, String(nodeId), stackName, 'generations');
    if (!root.startsWith(backupRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes backup directory'), { code: 'INVALID_PATH' });
    }
    return root;
  }

  /** Final content directory for one generation id. */
  static getGenerationDir(nodeId: number, stackName: string, generationId: string): string {
    assertSafeGenerationId(generationId);
    const gensRoot = this.getGenerationsRoot(nodeId, stackName);
    // Inline barrier at the generation-id join (same form as FileSystemService).
    const gensResolved = path.resolve(gensRoot);
    const genDir = path.resolve(gensResolved, generationId);
    if (!genDir.startsWith(gensResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }
    return genDir;
  }

  /**
   * Stage a new generation under staging-<uuid>, verify checksums, then rename
   * into the final generationId directory. Failures delete only the staging
   * directory and leave prior generations intact.
   */
  static async captureGeneration(opts: CaptureGenerationOpts): Promise<RollbackGenerationManifest> {
    const {
      nodeId,
      stackName,
      generationId,
      inventory,
      operationKind = 'unknown',
      images = [],
      lkgHint = null,
      capturedAt = Date.now(),
    } = opts;

    assertSafeStackName(stackName);
    assertSafeGenerationId(generationId);

    const gensRoot = this.getGenerationsRoot(nodeId, stackName);
    // Inline barrier at the mkdir sink for the generations root.
    const gensResolved = path.resolve(gensRoot);
    const backupRoot = path.resolve(getBackupBaseDir());
    if (!gensResolved.startsWith(backupRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes backup directory'), { code: 'INVALID_PATH' });
    }
    await fsPromises.mkdir(gensResolved, { recursive: true });

    // Inline barrier at the access sink for the final generation directory.
    const finalResolved = path.resolve(gensResolved, generationId);
    if (!finalResolved.startsWith(gensResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }
    const alreadyExists = await fsPromises.access(finalResolved).then(
      () => true,
      (e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return false;
        throw e;
      },
    );
    if (alreadyExists) {
      throw Object.assign(new Error(`Generation directory already exists: ${generationId}`), {
        code: 'GENERATION_EXISTS',
      });
    }

    const { lexical: stackRoot, real: realStackRoot } = await resolveStackRoots(nodeId, stackName);

    const stagingName = `staging-${randomUUID()}`;
    const stagingDir = path.resolve(gensResolved, stagingName);
    if (!stagingDir.startsWith(gensResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }
    const stagingFiles = path.resolve(stagingDir, FILES_DIR);
    if (!stagingFiles.startsWith(stagingDir + path.sep)) {
      throw Object.assign(new Error('Path escapes staging directory'), { code: 'INVALID_PATH' });
    }

    try {
      await fsPromises.mkdir(stagingFiles, { recursive: true });

      const entries: RollbackGenerationEntry[] = [];
      const managedRelativePaths: string[] = [];
      const managedSeen = new Set<string>();
      const filesRoot = path.resolve(stagingFiles);

      for (const inv of inventory.entries) {
        const relativePath = posixRel(inv.relativePath);
        if (!managedSeen.has(relativePath)) {
          managedSeen.add(relativePath);
          managedRelativePaths.push(relativePath);
        }

        if (inv.absolutePath === null) {
          entries.push({
            relativePath,
            dependencyKind: inv.dependencyKind,
            provenance: inv.provenance,
            state: 'tombstoned',
            contentSha256: null,
            sizeBytes: null,
            sensitivity: inv.sensitivity,
            encrypted: false,
            mode: null,
          });
          continue;
        }

        // Inline barrier at the realpath / readFile sinks for live stack sources.
        const srcCandidate = path.resolve(stackRoot, relativePath);
        if (!srcCandidate.startsWith(stackRoot + path.sep)) {
          throw new Error(`Inventory path escapes stack root: ${relativePath}`);
        }

        let realPath: string;
        try {
          realPath = await fsPromises.realpath(srcCandidate);
        } catch (e) {
          throw new Error(
            `Could not resolve ${relativePath} for generation capture: ${(e as Error).message}`,
            { cause: e },
          );
        }
        if (!realPath.startsWith(realStackRoot + path.sep)) {
          throw Object.assign(
            new Error(`Inventory path escapes stack root via symlink: ${relativePath}`),
            { code: 'SYMLINK_ESCAPE' },
          );
        }

        let fileMode: number | null = null;
        let fileOwner: { uid: number; gid: number } | undefined;
        try {
          const st = await fsPromises.lstat(realPath);
          if (st.isFile()) {
            fileMode = st.mode & 0o777;
            if (process.platform !== 'win32') fileOwner = { uid: st.uid, gid: st.gid };
          }
        } catch (e) {
          console.warn(
            `[RollbackGenerationStore] Could not read mode for ${relativePath}:`,
            (e as Error).message,
          );
        }

        let plaintext: Buffer;
        try {
          plaintext = await fsPromises.readFile(realPath);
        } catch (e) {
          throw new Error(
            `Could not read ${relativePath} for generation capture: ${(e as Error).message}`,
            { cause: e },
          );
        }

        const contentSha256 = sha256Of(plaintext);
        const encrypt = isSensitive(inv.sensitivity);
        // Inline barrier at the write / mkdir sinks under the staging files tree.
        const dest = path.resolve(filesRoot, relativePath);
        if (!dest.startsWith(filesRoot + path.sep)) {
          throw Object.assign(new Error('Path escapes staging files directory'), { code: 'INVALID_PATH' });
        }
        const destParent = path.dirname(dest);
        if (!destParent.startsWith(filesRoot + path.sep) && destParent !== filesRoot) {
          throw Object.assign(new Error('Path escapes staging files directory'), { code: 'INVALID_PATH' });
        }
        await fsPromises.mkdir(destParent, { recursive: true });

        if (encrypt) {
          const cipher = CryptoService.getInstance().encrypt(plaintext.toString('base64'));
          await fsPromises.writeFile(dest, cipher, 'utf8');
          if (process.platform !== 'win32') {
            // Inline barrier at the chmod sink on the same dest just written.
            if (!dest.startsWith(filesRoot + path.sep)) {
              throw Object.assign(new Error('Path escapes staging files directory'), { code: 'INVALID_PATH' });
            }
            try {
              await fsPromises.chmod(dest, 0o600);
            } catch (e) {
              console.warn(
                `[RollbackGenerationStore] Could not set 0o600 on ${path.basename(relativePath)}:`,
                (e as Error).message,
              );
            }
          }
        } else {
          await fsPromises.writeFile(dest, plaintext);
        }

        entries.push({
          relativePath,
          dependencyKind: inv.dependencyKind,
          provenance: inv.provenance,
          state: 'present',
          contentSha256,
          sizeBytes: plaintext.length,
          sensitivity: inv.sensitivity,
          encrypted: encrypt,
          mode: fileMode,
          ...(fileOwner ?? {}),
          ...((await fsPromises.lstat(srcCandidate)).isSymbolicLink() ? { wasLink: true as const } : {}),
        });
      }

      managedRelativePaths.sort((a, b) => a.localeCompare(b));

      let gitManifestCaptured = false;
      if (inventory.git) {
        const read = await GitProjectManifestService.getInstance().readManifest(
          stackName,
          inventory.git.repoUrl,
          inventory.git.branch,
        );
        // Never snapshot a corrupt or missing manifesto; restore must not
        // reinstate unvalidated Git state as if it were authoritative.
        if (read !== null && !('corrupt' in read)) {
          // Inline barrier at the manifesto snapshot write sink.
          const snapPath = path.resolve(stagingDir, GIT_MANIFEST_SNAPSHOT);
          if (!snapPath.startsWith(stagingDir + path.sep)) {
            throw Object.assign(new Error('Path escapes staging directory'), { code: 'INVALID_PATH' });
          }
          await fsPromises.writeFile(snapPath, JSON.stringify(read, null, 2), 'utf8');
          gitManifestCaptured = true;
        }
      }

      const captured = entries.filter((entry) => entry.state === 'present').map((entry) => entry.relativePath);
      const { found: folders } = await lookAtFolders(realStackRoot, captured);
      const mountedAtCapture = await MountedFiles.atCapture(nodeId, stackName, realStackRoot, inventory);
      const manifest: RollbackGenerationManifest = {
        schemaVersion: ROLLBACK_GENERATION_SCHEMA_VERSION,
        capabilityVersion: 1,
        generationId,
        nodeId,
        stackName,
        capturedAt,
        operationKind,
        entries,
        managedRelativePaths,
        folders,
        uncapturedRelativePaths: [...inventory.uncapturedRelativePaths],
        uncapturedInputs: [...inventory.uncapturedInputs],
        ...(inventory.dynamicApplicationDataSources.length > 0
          ? { dynamicApplicationDataSources: [...inventory.dynamicApplicationDataSources] }
          : {}),
        ...(inventory.applicationDataPaths.length > 0 ? { applicationDataPaths: [...inventory.applicationDataPaths] } : {}),
        ...(inventory.applicationDataPathPrefixes.length > 0
          ? { applicationDataPathPrefixes: [...inventory.applicationDataPathPrefixes] }
          : {}),
        ...(mountedAtCapture ? { mountedAtCapture } : {}),
        invocation: inventory.invocation,
        git: inventory.git,
        priorRecords: {
          appliedDeploySpec: inventory.appliedDeploySpec,
          lkgHint,
          lastAppliedContentHash: inventory.lastAppliedContentHash,
          manifestState: inventory.manifestState,
          manifestGeneration: inventory.manifestGeneration,
          gitManifestCaptured,
        },
        images,
      };

      // Inline barrier at the manifest write sink.
      const stagingResolved = path.resolve(stagingDir);
      const manifestPath = path.resolve(stagingResolved, GENERATION_JSON);
      if (!manifestPath.startsWith(stagingResolved + path.sep)) {
        throw Object.assign(new Error('Path escapes staging directory'), { code: 'INVALID_PATH' });
      }
      await fsPromises.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

      await this.verifyManifestContent(stagingResolved, manifest);

      // Inline barriers at both sides of the rename sink.
      const renameFrom = path.resolve(gensResolved, stagingName);
      const renameTo = path.resolve(gensResolved, generationId);
      if (!renameFrom.startsWith(gensResolved + path.sep) || !renameTo.startsWith(gensResolved + path.sep)) {
        throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
      }
      await fsPromises.rename(renameFrom, renameTo);
      return manifest;
    } catch (e) {
      // Inline barrier at the cleanup rm sink.
      const cleanupRoot = path.resolve(gensResolved);
      const cleanupDir = path.resolve(cleanupRoot, stagingName);
      if (!cleanupDir.startsWith(cleanupRoot + path.sep)) {
        throw e;
      }
      await fsPromises.rm(cleanupDir, { recursive: true, force: true }).catch((cleanupErr) => {
        console.warn(
          '[RollbackGenerationStore] Failed to clean staging directory after capture error:',
          (cleanupErr as Error).message,
        );
      });
      throw e;
    }
  }

  /**
   * Persist finalized runtime image identity on an already-captured generation.
   * Capture writes files first; image inspect happens after, so the manifest
   * images array is patched in place once IDs, digests, and platform are known.
   */
  static async attachImages(
    nodeId: number,
    stackName: string,
    generationId: string,
    images: RollbackImageIdentity[],
  ): Promise<void> {
    assertSafeStackName(stackName);
    assertSafeGenerationId(generationId);
    const genDir = this.getGenerationDir(nodeId, stackName, generationId);
    const genResolved = path.resolve(genDir);
    const manifest = await this.readAndVerifyGeneration(genResolved);
    const seen = new Set<string>();
    for (const image of images) {
      const name = image.serviceName.trim();
      if (!name) {
        throw Object.assign(
          new Error('Recovery image identity is missing a service name'),
          { code: 'INVALID_IMAGE_IDENTITY' },
        );
      }
      if (seen.has(name)) {
        throw Object.assign(
          new Error(`Duplicate recovery image identity for service "${name}"`),
          { code: 'INVALID_IMAGE_IDENTITY' },
        );
      }
      seen.add(name);
      if (image.platform !== null && image.platform.trim() === '') {
        throw Object.assign(
          new Error(`Empty platform for service "${name}"`),
          { code: 'INVALID_IMAGE_IDENTITY' },
        );
      }
    }
    manifest.images = images;
    manifest.capturedSelectedProject = true;
    const manifestPath = path.resolve(genResolved, GENERATION_JSON);
    if (!manifestPath.startsWith(genResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }
    await fsPromises.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    await this.readAndVerifyGeneration(genResolved);
  }

  /**
   * If a prior restore left a durable intent + pre-restore snapshot, revert the
   * live managed set, Git DB projection, and managed manifesto to the
   * pre-restore state. Used by startup reconciliation and failed compensate.
   */
  static async reconcileInterruptedRestore(
    nodeId: number,
    stackName: string,
    generationId: string,
    undo: UndoRestoreOptions = {},
  ): Promise<boolean> {
    assertSafeStackName(stackName);
    assertSafeGenerationId(generationId);
    const genDir = this.getGenerationDir(nodeId, stackName, generationId);
    const genResolved = path.resolve(genDir);
    const intentPath = path.resolve(genResolved, RESTORE_INTENT_FILE);
    if (!intentPath.startsWith(genResolved + path.sep)) return false;
    const bracketKey = restoreBracketKey(nodeId, stackName, generationId);
    let intentRaw: string;
    try {
      intentRaw = await fsPromises.readFile(intentPath, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        // No intent means the transaction already ended: a commit that failed
        // after dropping it still leaves files and Git side in agreement.
        this.settleRestoreBracket(bracketKey, true);
        return false;
      }
      this.settleRestoreBracket(bracketKey, false);
      throw e;
    }

    let intent: RollbackRestoreIntent;
    try {
      intent = JSON.parse(intentRaw) as RollbackRestoreIntent;
    } catch (e) {
      this.settleRestoreBracket(bracketKey, false);
      throw new Error(
        `Corrupt restore-intent.json for generation ${generationId}: ${(e as Error).message}`,
        { cause: e },
      );
    }

    try {
      await this.revertFromPreRestoreSnapshot(nodeId, stackName, genResolved, undo);
      await this.restoreGitSideStateFromIntent(stackName, intent);
      await fsPromises.rm(intentPath, { force: true });
      await this.dropUndoNotes(genResolved);
    } catch (e) {
      this.settleRestoreBracket(bracketKey, false);
      throw e;
    }
    this.settleRestoreBracket(bracketKey, true);
    return true;
  }

  private static async undoNotes(genResolved: string): Promise<UndoNotes> {
    try {
      await fsPromises.access(path.join(genResolved, RESTORE_INTENT_FILE));
      const notes = JSON.parse(await fsPromises.readFile(path.join(genResolved, UNDO_NOTES_FILE), 'utf8')) as Record<string, unknown> | null;
      return { ...(typeof notes?.folder === 'string' ? { folder: notes.folder } : {}), told: keptFilesOf(notes?.told) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[RollbackGenerationStore] Could not read the notes of an unfinished undo: %s', sanitizeForLog((e as Error).message));
      }
      return {};
    }
  }

  /** The undo goes on without them: a later try then keeps files in another folder, or an alert is repeated. */
  private static async addUndoNotes(genResolved: string, notes: UndoNotes): Promise<void> {
    try {
      await writePrivate(path.join(genResolved, UNDO_NOTES_FILE), JSON.stringify({ ...await this.undoNotes(genResolved), ...notes }));
    } catch (e) {
      console.warn('[RollbackGenerationStore] Could not save the notes of an unfinished undo: %s', sanitizeForLog((e as Error).message));
    }
  }

  private static async dropUndoNotes(genResolved: string): Promise<void> {
    await fsPromises.rm(path.join(genResolved, UNDO_NOTES_FILE), { force: true }).catch((e: unknown) => {
      console.warn('[RollbackGenerationStore] Could not remove the notes of an undo: %s', sanitizeForLog((e as Error).message));
    });
  }

  /** The kept files that an alert has named while the undo of this generation's restore was not done. */
  static async toldKeptFiles(nodeId: number, stackName: string, generationId: string): Promise<KeptEntry[]> {
    assertSafeStackName(stackName);
    assertSafeGenerationId(generationId);
    const { told = [] } = await this.undoNotes(path.resolve(this.getGenerationDir(nodeId, stackName, generationId)));
    return told.flatMap((file) => {
      try {
        return [keptEntryInStack(stackName, file)];
      } catch (e) {
        // A damaged file of notes must not stop the undo.
        console.warn('[RollbackGenerationStore] Ignored a kept file in the notes of an unfinished undo: %s', sanitizeForLog((e as Error).message));
        return [];
      }
    });
  }

  /** The notes hold paths relative to the stack folder, as earlier releases read and write them. */
  static async recordToldKeptFiles(nodeId: number, stackName: string, generationId: string, told: readonly KeptEntry[]): Promise<void> {
    assertSafeStackName(stackName);
    assertSafeGenerationId(generationId);
    await this.addUndoNotes(path.resolve(this.getGenerationDir(nodeId, stackName, generationId)), {
      told: told.flatMap(({ inStack }) => (inStack === undefined ? [] : [inStack])),
    });
  }

  /** Whether a restore of this generation has rewritten the live files and not yet been committed or reverted by this process. */
  static isRestoreInFlight(nodeId: number, stackName: string, generationId: string): boolean {
    return pendingRestoreBrackets.has(restoreBracketKey(nodeId, stackName, generationId));
  }

  /** End a restore transaction's bracket: whole when its files and Git side agree, unknown otherwise. */
  private static settleRestoreBracket(key: string, whole: boolean): void {
    const publication = pendingRestoreBrackets.get(key);
    if (!publication) return;
    pendingRestoreBrackets.delete(key);
    if (whole) publication.complete();
    else publication.abandon();
  }

  /**
   * Drop the durable restore intent and pre-restore snapshot after a successful
   * compensation (files restored, policy passed, compose up + probe ok).
   */
  static async commitRestoreTransaction(
    nodeId: number,
    stackName: string,
    generationId: string,
  ): Promise<void> {
    assertSafeStackName(stackName);
    assertSafeGenerationId(generationId);
    const genDir = this.getGenerationDir(nodeId, stackName, generationId);
    const genResolved = path.resolve(genDir);
    const intentPath = path.resolve(genResolved, RESTORE_INTENT_FILE);
    const preRoot = path.resolve(genResolved, PRE_RESTORE_DIR);
    // While the intent exists the transaction can still be reverted, so a
    // failure to drop it leaves the bracket pending for that revert to settle.
    if (intentPath.startsWith(genResolved + path.sep)) {
      await fsPromises.rm(intentPath, { force: true });
    }
    try {
      if (preRoot.startsWith(genResolved + path.sep)) {
        await fsPromises.rm(preRoot, { recursive: true, force: true });
      }
    } finally {
      // With the intent gone the restored files and Git side agree whether or
      // not the snapshot could be removed, so a failed cleanup must not hold
      // the stack unknown.
      this.settleRestoreBracket(restoreBracketKey(nodeId, stackName, generationId), true);
    }
  }

  /**
   * Restore a generation into the live stack. Verifies generation.json and
   * content checksums before any live mutation. Writes present entries;
   * deletes live paths that are in managedRelativePaths or liveManagedPaths
   * but not present in the generation (tombstones and post-capture additions
   * inside the managed set). Paths outside both sets are left untouched, and
   * so are the manifest's uncapturedRelativePaths even when a caller lists them.
   *
   * A generation that recorded any uncaptured input deletes nothing from the
   * caller's live discovery. An uncaptured input can name a file the generation
   * never held, at any path, and its name is no proof of ownership: a shared
   * include can pull in a local override, and an interpolated include can name a
   * conventional compose file, so deleting a live file because its basename
   * looks like a Compose layer can remove a required dependency. Recovery stays
   * exact without that deletion because the generation pins the layers it
   * captured, and an explicit `-f` list suppresses both discovery and the
   * implicit override merge. A generation with no uncaptured input may still
   * delete the caller's live discovery set, because it holds every input its
   * project declared.
   *
   * The same rule applies, more broadly, to application data whose path holds a
   * Compose variable. The variable may resolve to a directory name or the whole
   * path, so neither the recorded managed paths nor the caller's live discovery
   * can establish ownership: a file there may be the operator's data. Such a
   * generation writes its held files and deletes nothing. `liveUnresolved` lets
   * a caller protect a generation captured before it recorded its dynamic
   * sources, when the live project still shows one.
   *
   * `liveOwnershipUnclear` is the live counterpart of the dynamic rule: the
   * live project selected a COMPOSE_FILE layer or an include/extends source
   * whose declarations the inventory never parsed. That source can name any
   * path, including one the generation recorded as managed or tombstoned, so no
   * deletion is safe. The generation still writes what it holds.
   *
   * `liveProtectedPaths` are paths the live inventory proved are application
   * data or build inputs. They are never cleanup candidates from any source,
   * including a manifest tombstone or a managed path that shares the name,
   * because the live project is using the path for data. A present entry at the
   * path is still written back.
   *
   * Durability: copies the affected live paths into pre-restore/ and writes
   * restore-intent.json (including Git DB + manifesto preimage) before mutation.
   * Failure or restart reverts from that snapshot so a hybrid managed project
   * cannot remain.
   *
   * A file that a service may have mounted is not copied but kept: see
   * `keptFiles.ts`. It stays in the stack folder after the restore, and an undo
   * puts the same file back. When one cannot be kept, the restore is refused with
   * `RollbackCopyError` and no file has changed.
   */
  static async restoreGeneration(
    nodeId: number,
    stackName: string,
    generationId: string,
    liveManagedPaths: string[],
    transactionMeta?: RollbackRestoreTransactionMeta,
    liveUnresolvedApplicationData = false,
    liveOwnershipUnclear = false,
    liveProtectedPaths: readonly string[] = [],
    liveProtectedPrefixes: readonly string[] = [],
    options: RestoreGenerationOptions = {},
  ): Promise<RollbackGenerationManifest> {
    assertSafeStackName(stackName);
    assertSafeGenerationId(generationId);

    const genDir = this.getGenerationDir(nodeId, stackName, generationId);
    const genResolved = path.resolve(genDir);
    const manifest = await this.readAndVerifyGeneration(genDir);

    const presentByKey = new Map<string, RollbackGenerationEntry>();
    for (const entry of manifest.entries) {
      if (entry.state === 'present') presentByKey.set(posixRel(entry.relativePath), entry);
    }

    // Paths left out at capture (links that escaped the stack, dangled, or
    // pointed at a non-file) were never part of the generation. A real file
    // there now is the operator's, so it is not stale managed content to remove,
    // even when the caller's live discovery lists it.
    const uncapturedKeys = new Set((manifest.uncapturedRelativePaths ?? []).map(posixRel));
    const protectedKeys = new Set(liveProtectedPaths.map(posixRel));
    const protectedPrefixes = [...new Set(liveProtectedPrefixes.map(posixRel))]
      .filter((prefix) => prefix.length > 0 && prefix !== '.' && prefix !== '..' && !prefix.startsWith('../'));
    const deleteRelByKey = new Map<string, string>();
    const considerDelete = (relRaw: string): void => {
      const rel = posixRel(relRaw);
      if (
        presentByKey.has(rel)
        || protectedKeys.has(rel)
        || protectedPrefixes.some((prefix) => rel.startsWith(prefix + '/'))
        || deleteRelByKey.has(rel)
        || uncapturedKeys.has(rel)
        || isKeptFilePath(rel)
      ) return;
      deleteRelByKey.set(rel, rel);
    };

    // An application-data source with a variable in its path cannot be tied to
    // a live path: a literal suffix is no proof when the variable can contain
    // directories or name the whole source, and the value can change between
    // capture and restore. Every recorded path may therefore be that data, so
    // this generation deletes nothing and only writes what it holds.
    const unresolvedApplicationData = (manifest.dynamicApplicationDataSources ?? []).length > 0
      || liveUnresolvedApplicationData
      || liveOwnershipUnclear;

    if (!unresolvedApplicationData) {
      for (const rel of manifest.managedRelativePaths) considerDelete(rel);
      for (const entry of manifest.entries) {
        if (entry.state === 'tombstoned') considerDelete(entry.relativePath);
      }
      // A partial generation cannot say what its uncaptured inputs resolved to,
      // so a file that appeared since capture may be one of them: an env file a
      // ${VAR} path now names, or a local override an external include extends
      // from. A Compose basename is no proof of ownership, so a generation that
      // recorded any uncaptured input keeps every unrecorded live file. Recovery
      // still runs the captured project: the generation pins the layers it
      // selected, and an explicit -f list suppresses Compose's own discovery and
      // the implicit override merge.
      if ((manifest.uncapturedInputs ?? []).length === 0) {
        for (const rel of liveManagedPaths) considerDelete(rel);
      }
    }

    const restores: Array<{
      relativePath: string;
      content: Buffer;
      sensitivity: RollbackGenerationEntry['sensitivity'];
      mode: number | null;
      owner: { uid: number; gid: number } | undefined;
      wasLink: boolean;
    }> = [];
    for (const entry of presentByKey.values()) {
      restores.push({
        relativePath: entry.relativePath,
        content: await this.readPresentEntryBytes(genDir, entry),
        sensitivity: entry.sensitivity,
        mode: entry.mode ?? null,
        // Validated before the first write, like the pre-restore snapshot's.
        owner: this.recordedWriteOwner(entry.relativePath, entry, 'Generation'),
        wasLink: entry.wasLink === true,
      });
    }

    const restorablePaths = restores.map((r) => r.relativePath);
    const affectedPaths = [...restorablePaths, ...deleteRelByKey.values()];

    const fsSvc = FileSystemService.getInstance(nodeId);
    const scope = { protectedEnabled: false as const };

    // Refuse directory-at-file-path collisions before any snapshot or mutation.
    // A path being written is followed, because the write itself follows it and
    // has to stay inside the stack. A path only being deleted is observed on the
    // leaf, so a managed path that has become a link is judged as a link: the
    // delete removes the link and never reaches a target outside the stack.
    // A link that takes either kind out of the stack is refused here, with the
    // place it leads to, while nothing has moved.
    const kindInsideStack = async <T>(rel: string, look: () => Promise<T>): Promise<T> => {
      try {
        return await look();
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'SYMLINK_ESCAPE') throw e;
        throw await fsSvc.restoreLinkRefusal(stackName, rel);
      }
    };
    for (const rel of restorablePaths) {
      const kind = await kindInsideStack(rel, () => fsSvc.pathKind(stackName, rel, scope));
      if (kind === 'directory') {
        throw Object.assign(
          new Error(
            `Managed path "${rel}" is a directory; refusing restore that would replace or delete it as a file`,
          ),
          { code: 'DIRECTORY_COLLISION' },
        );
      }
    }
    for (const rel of deleteRelByKey.values()) {
      const kind = await kindInsideStack(rel, () => fsSvc.observeStackPath(stackName, rel, scope));
      if (kind === 'directory') {
        throw Object.assign(
          new Error(
            `Managed path "${rel}" is a directory; refusing restore that would replace or delete it as a file`,
          ),
          { code: 'DIRECTORY_COLLISION' },
        );
      }
    }

    const sensitivityByPath = new Map(
      manifest.entries.map((entry) => [posixRel(entry.relativePath), entry.sensitivity]),
    );
    const intentPath = path.resolve(genResolved, RESTORE_INTENT_FILE);
    if (!intentPath.startsWith(genResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }
    const { real: realStackRoot } = await resolveStackRoots(nodeId, stackName);
    const plan = await this.planMountedFiles(realStackRoot, manifest, [...deleteRelByKey.values()], options);
    let liveAccess: Map<string, FileAccess>;
    try {
      liveAccess = await this.capturePreRestoreSnapshot(
        nodeId,
        stackName,
        genResolved,
        affectedPaths,
        new Set(restorablePaths.map(posixRel)),
        sensitivityByPath,
        plan,
      );
    } catch (e) {
      if (plan.folder) await dropEmptyKeptFolder(realStackRoot, plan.folder);
      throw e;
    }
    await this.dropUndoNotes(genResolved);
    const intent: RollbackRestoreIntent = {
      generationId,
      stackName,
      nodeId,
      paths: affectedPaths,
      at: Date.now(),
    };
    if (transactionMeta) {
      intent.gitSide = {
        gitDbBefore: transactionMeta.gitDbBefore,
        managedManifestBefore: transactionMeta.managedManifestBefore,
      };
    }
    // The restore rewrites several layers one at a time. The bracket keeps the
    // mesh declaration reader from trusting the mixture; it ends with the
    // restore transaction, whole when it is committed or reverted. It opens
    // before the intent exists, so no reader of the intent (the periodic
    // sweep) can see a restore that is not yet marked in flight.
    const bracketKey = restoreBracketKey(nodeId, stackName, generationId);
    const carried = pendingRestoreBrackets.get(bracketKey);
    const publication = carried ?? fsSvc.beginDeclarationSetPublication(stackName);
    pendingRestoreBrackets.set(bracketKey, publication);
    try {
      await fsPromises.writeFile(intentPath, JSON.stringify(intent), 'utf8');
    } catch (e) {
      // Nothing has been rewritten yet.
      if (!carried) {
        pendingRestoreBrackets.delete(bracketKey);
        publication.skip();
      }
      if (plan.folder) await dropEmptyKeptFolder(realStackRoot, plan.folder);
      throw e;
    }
    try {
      await keepFiles(realStackRoot, plan.keep, (file) => options.onKept?.(keptEntryInStack(stackName, file)));
    } catch (e) {
      // Otherwise a kept file is not proven to be back: the intent and its snapshot stay, for the undo to be tried again.
      if (e instanceof RollbackCopyError && !e.restoreRevertFailed) {
        await fsPromises.rm(intentPath, { force: true });
        await fsPromises.rm(path.join(genResolved, PRE_RESTORE_DIR), { recursive: true, force: true });
        if (!carried) {
          pendingRestoreBrackets.delete(bracketKey);
          publication.skip();
        }
        if (plan.folder) await dropEmptyKeptFolder(realStackRoot, plan.folder);
        throw e;
      }
      this.settleRestoreBracket(bracketKey, false);
      throw Object.assign(e instanceof Error ? e : new Error(String(e)), { restoreRevertFailed: true });
    }
    const folders = new RestoredFolders(
      realStackRoot,
      manifest.folders,
      // Without records the folders get the usual permissions, and limitMode closes the files instead:
      // a folder at 700 would stop a service that mounts it as a whole.
      manifest.folders ? restores.filter((item) => isSensitive(item.sensitivity)).map((item) => posixRel(item.relativePath)) : [],
    );
    try {
      for (const item of restores) {
        const sensitive = isSensitive(item.sensitivity);
        // From before the restore: a file that is kept has left its place by now.
        const live = liveAccess.get(posixRel(item.relativePath));
        const liveOwner = live && { uid: live.uid, gid: live.gid };
        const { mode, owner } = sensitive
          ? restoredFileAccess(item, live)
          : { mode: item.mode ?? live?.mode ?? null, owner: item.owner ?? liveOwner };
        if (plan.leftAlone.has(posixRel(item.relativePath))) continue;
        let targetMode = mode;
        if (sensitive && mode !== null) {
          // The link is gone, so a plain file takes its place, perhaps in a more open folder than the file was in.
          if (!live && item.wasLink) targetMode = mode & 0o700;
          else if (live && (mode !== live.mode || owner?.uid !== live.uid || owner.gid !== live.gid)) {
            targetMode = await folders.limitMode(posixRel(item.relativePath), mode, owner?.gid, false);
          }
        }
        const isKept = plan.keep.has(posixRel(item.relativePath));
        const isInPlace = plan.inPlace.has(posixRel(item.relativePath));
        // One that disappeared since the restore looked at it is written below:
        // without it the rollback would go through with a file missing.
        const isGone = (isInPlace || (sensitive && live && !isKept))
          && await this.realFilePlace(realStackRoot, posixRel(item.relativePath), false) === null;
        // A sensitive file that has the right content is not replaced: its owner can be one Sencho cannot set.
        const isUnchanged = !isGone && (isInPlace
          || (sensitive && live && !isKept && await this.liveFileSha256(nodeId, stackName, item.relativePath) === sha256Of(item.content)));
        // Leaving such a file as it is shows nobody anything new. When everyone
        // could read it at the capture, that is better than a failed rollback.
        const canStay = sensitive && isUnchanged && item.mode !== null && everyoneReads(item.mode);
        // The undo has to give the file back, which a process that is not root cannot always do.
        if (sensitive && live && !isGone && !everyoneReads(live.mode) && !isKept && (owner?.uid !== live.uid || owner.gid !== live.gid)) {
          try {
            await fsSvc.assertCanGiveTo(stackName, item.relativePath, live);
          } catch (e) {
            if (canStay) {
              reportLeftAlone(item.relativePath, e);
              continue;
            }
            reportRefusedMode(item.relativePath, sensitive, e);
          }
        }
        if (isUnchanged) {
          if (targetMode === null) continue;
          try {
            // Before the change, which narrows the file first and would leave it so.
            if (canStay && owner && (owner.uid !== live?.uid || owner.gid !== live.gid)) await fsSvc.assertCanGiveTo(stackName, item.relativePath, owner);
            await fsSvc.setStackFileAccess(stackName, item.relativePath, targetMode, owner, sensitive ? 'require' : undefined);
          } catch (e) {
            if (canStay) {
              reportLeftAlone(item.relativePath, e);
              continue;
            }
            reportRefusedMode(item.relativePath, sensitive, e);
          }
          continue;
        }
        await this.assertManagedParentContained(nodeId, stackName, item.relativePath);
        await folders.makeAbove(posixRel(item.relativePath));
        if (targetMode === null || process.platform === 'win32') {
          await fsSvc.writeStackFile(stackName, item.relativePath, item.content);
          continue;
        }
        // The mode goes through the writer with the bytes. Its group rule
        // judges the bits against the owner and group the file had at
        // capture, so a restore that cannot hand the file back to its group
        // does not publish group access the file never had there, whether the
        // live file was deleted, belongs to someone else, or was already
        // moved to this process's group by a save or an earlier restore. A
        // generation captured before the owner was kept falls back to the live
        // owner and group. A mode applied by path afterwards would put
        // the captured bits back whatever the group. A file that can hold
        // secrets has the readers that its mode, owner and group give it, or the
        // restore fails. One that everyone could read is not worth a failure when
        // it is closed here only to be safe.
        const writtenMode = sensitive && !live
          ? await folders.limitMode(posixRel(item.relativePath), targetMode, owner?.gid, true)
          : targetMode;
        const isClosedToBeSafe = mode !== null && everyoneReads(mode) && !everyoneReads(writtenMode);
        try {
          await fsSvc.writeStackFile(stackName, item.relativePath, item.content, {
            // Another file does not get special bits back, as they can run it as someone else.
            mode: sensitive ? writtenMode : writtenMode & 0o777,
            ...(owner ? { owner } : {}),
            ...(sensitive && !isClosedToBeSafe ? { readers: 'require' as const } : {}),
          });
        } catch (e) {
          reportRefusedMode(item.relativePath, sensitive, e);
          // Nothing was published. The bytes still come back, with the mode
          // the file already had.
          await fsSvc.writeStackFile(stackName, item.relativePath, item.content);
        }
      }

      for (const rel of deleteRelByKey.values()) {
        if (plan.leftAlone.has(rel)) continue;
        try {
          const kind = await fsSvc.observeStackPath(stackName, rel, scope);
          if (kind === null) continue;
          if (kind === 'directory') {
            throw Object.assign(
              new Error(`Managed path "${rel}" is a directory; refusing delete during restore`),
              { code: 'DIRECTORY_COLLISION' },
            );
          }
          await fsSvc.deleteStackPath(stackName, rel, false, scope);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw e;
        }
      }

      await folders.finish();
      // The bracket stays open: the Git side still has to be restored, and
      // commitRestoreTransaction or a revert ends the transaction.
      // Leave restore-intent.json + pre-restore/ until commitRestoreTransaction
      // so a later policy/compose failure can still revert the managed set.
      return manifest;
    } catch (e) {
      try {
        await this.revertFromPreRestoreSnapshot(nodeId, stackName, genResolved, { mayHaveRun: false, onKept: options.onKept });
        await this.restoreGitSideStateFromIntent(stackName, intent);
        await fsPromises.rm(intentPath, { force: true });
        await this.dropUndoNotes(genResolved);
        this.settleRestoreBracket(bracketKey, true);
      } catch (revertErr) {
        this.settleRestoreBracket(bracketKey, false);
        console.error(
          '[RollbackGenerationStore] Failed to revert interrupted restore:',
          (revertErr as Error).message,
        );
        // The live files may now be a mix of the generation and the
        // pre-restore snapshot. Carry that fact with the original failure so
        // the caller cannot classify it as a refusal that moved nothing.
        if (typeof e === 'object' && e !== null) {
          Object.assign(e, { restoreRevertFailed: true });
        }
      }
      throw e;
    }
  }

  /** True when restore-intent.json still exists for this generation. */
  static async hasPendingRestoreIntent(
    nodeId: number,
    stackName: string,
    generationId: string,
  ): Promise<boolean> {
    assertSafeStackName(stackName);
    assertSafeGenerationId(generationId);
    const genDir = this.getGenerationDir(nodeId, stackName, generationId);
    const genResolved = path.resolve(genDir);
    const intentPath = path.resolve(genResolved, RESTORE_INTENT_FILE);
    if (!intentPath.startsWith(genResolved + path.sep)) return false;
    try {
      await fsPromises.access(intentPath);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw e;
    }
  }

  /**
   * Record, before it writes the first one, that an operation replaces the
   * files this generation captured. If the process stops before the operation
   * settles, it says the generation may hold the only copy of them.
   */
  static async markFilesReplaced(nodeId: number, stackName: string, generationId: string): Promise<void> {
    assertSafeStackName(stackName);
    assertSafeGenerationId(generationId);
    const genResolved = path.resolve(this.getGenerationDir(nodeId, stackName, generationId));
    const markPath = path.resolve(genResolved, FILES_REPLACED_FILE);
    // Inline barrier at the mark write sink.
    if (!markPath.startsWith(genResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }
    await fsPromises.writeFile(markPath, '', { flush: true });
  }

  /** Whether `markFilesReplaced` was recorded for this generation. */
  static async hasFilesReplaced(nodeId: number, stackName: string, generationId: string): Promise<boolean> {
    assertSafeStackName(stackName);
    assertSafeGenerationId(generationId);
    const genResolved = path.resolve(this.getGenerationDir(nodeId, stackName, generationId));
    const markPath = path.resolve(genResolved, FILES_REPLACED_FILE);
    // Inline barrier at the mark read sink.
    if (!markPath.startsWith(genResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }
    try {
      await fsPromises.access(markPath);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw e;
    }
  }

  /** Restore captured managed manifesto from a generation content directory. */
  static async restoreCapturedGitManifest(
    stackName: string,
    generationDir: string,
    generation: RollbackGenerationManifest,
  ): Promise<void> {
    const genResolved = path.resolve(generationDir);
    const snapPath = path.resolve(genResolved, GIT_MANIFEST_SNAPSHOT);
    const capturedFlag = generation.priorRecords?.gitManifestCaptured;
    const svc = GitProjectManifestService.getInstance();

    // Inline barrier immediately before the read sink (no access-then-read TOCTOU).
    if (!snapPath.startsWith(genResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }

    if (capturedFlag === true) {
      const raw = await fsPromises.readFile(snapPath, 'utf8');
      const parsed = JSON.parse(raw) as GitProjectManifest;
      await svc.writeManifest(stackName, parsed);
      return;
    }

    if (capturedFlag === undefined) {
      // Legacy generations: restore only when a snapshot file is present.
      try {
        const raw = await fsPromises.readFile(snapPath, 'utf8');
        const parsed = JSON.parse(raw) as GitProjectManifest;
        await svc.writeManifest(stackName, parsed);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      return;
    }

    // Explicit first-apply preimage only. Legacy generations without the flag
    // and without a snapshot must not wipe a live manifesto that was never
    // part of the capture contract.
    if (capturedFlag === false && generation.git) {
      await svc.clearManifestFile(stackName);
    }
  }

  private static async restoreGitSideStateFromIntent(
    stackName: string,
    intent: RollbackRestoreIntent,
  ): Promise<void> {
    if (!intent.gitSide) return;

    const { DatabaseService } = await import('./DatabaseService');
    const db = DatabaseService.getInstance();
    const before = intent.gitSide.gitDbBefore;
    if (before) {
      db.setGitSourceAppliedSpec(stackName, before.appliedDeploySpec);
      if (before.lastAppliedCommitSha) {
        db.markGitSourceApplied(
          stackName,
          before.lastAppliedCommitSha,
          before.lastAppliedContentHash || '',
        );
      } else {
        db.clearGitSourceAppliedRevision(stackName);
      }
      db.setGitSourceManifestState(
        stackName,
        before.manifestVersion,
        before.manifestState,
        before.manifestGeneration,
      );
    }

    const svc = GitProjectManifestService.getInstance();
    if (intent.gitSide.managedManifestBefore === null) {
      await svc.clearManifestFile(stackName);
    } else {
      const parsed = JSON.parse(intent.gitSide.managedManifestBefore) as GitProjectManifest;
      await svc.writeManifest(stackName, parsed);
    }
  }

  private static async recreateManagedSymlink(
    nodeId: number,
    stackName: string,
    rel: string,
    linkTarget: string,
  ): Promise<void> {
    // The lexical check cannot see that a parent directory was replaced by a
    // link since the snapshot, which would put the new link outside the stack,
    // and a check that ran after mkdir would already have written through it.
    const { lexical: stackRoot } = await this.assertManagedParentContained(nodeId, stackName, rel);
    const linkPath = path.resolve(stackRoot, posixRel(rel));
    // Inline barrier at the symlink sink: the path being created is contained
    // against the stack root. linkTarget is the operator's own value and is
    // intentionally not resolved, because restoring a link means restoring the
    // link, and nothing is written through it.
    if (!linkPath.startsWith(stackRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes stack root'), { code: 'INVALID_PATH' });
    }
    await fsPromises.mkdir(path.dirname(linkPath), { recursive: true });
    await fsPromises.symlink(linkTarget, linkPath);
  }

  /**
   * Put a managed path back to the link the snapshot recorded, when it no longer
   * is that link. A missing leaf is created; a link that now points elsewhere is
   * unlinked (removing a link never touches its target) and recreated. A regular
   * file or directory is left in place: the caller still writes the preimage
   * over it, as it does for any managed path that is no longer a link, and
   * removing the operator's own entry is not a revert's job.
   */
  private static async restoreManagedLinkShape(
    nodeId: number,
    stackName: string,
    rel: string,
    linkTarget: string,
  ): Promise<void> {
    // Containment first: a parent directory replaced by a link out of the stack
    // would otherwise be unlinked or written through before the check below ran.
    const roots = await this.assertManagedParentContained(nodeId, stackName, rel);
    const liveKind = await this.lstatManagedPath(nodeId, stackName, rel);
    if (liveKind === 'symlink') {
      const linkPath = path.resolve(roots.lexical, posixRel(rel));
      if (await fsPromises.readlink(linkPath) === linkTarget) return;
      await fsPromises.unlink(linkPath);
    } else if (liveKind !== 'missing') {
      return;
    }
    await this.recreateManagedSymlink(nodeId, stackName, rel, linkTarget);
  }

  /**
   * Confirm that every existing directory above `rel` still resolves inside the
   * real stack root, before anything is created or unlinked under it. Resolving
   * the nearest existing ancestor is what catches a parent directory that was
   * replaced by a link out of the stack while the process was down; a check that
   * ran only after `mkdir` would already have written through it.
   */
  private static async assertManagedParentContained(
    nodeId: number,
    stackName: string,
    rel: string,
  ): Promise<{ lexical: string; real: string }> {
    const roots = await resolveStackRoots(nodeId, stackName);
    const target = path.resolve(roots.lexical, posixRel(rel));
    if (!target.startsWith(roots.lexical + path.sep)) {
      throw Object.assign(new Error('Path escapes stack root'), { code: 'INVALID_PATH' });
    }
    let existing = path.dirname(target);
    for (;;) {
      let real: string;
      try {
        real = await fsPromises.realpath(existing);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        const next = path.dirname(existing);
        if (next === existing) {
          throw Object.assign(new Error('Path escapes stack root'), { code: 'SYMLINK_ESCAPE' });
        }
        existing = next;
        continue;
      }
      if (real !== roots.real && !real.startsWith(roots.real + path.sep)) {
        throw Object.assign(new Error('Symlink escapes stack root'), { code: 'SYMLINK_ESCAPE' });
      }
      return roots;
    }
  }

  /** Checksum of the stack's compose file, or null when there is none or it cannot be read. */
  static async composeFileSha256(nodeId: number, stackName: string): Promise<string | null> {
    try {
      return await this.liveFileSha256(nodeId, stackName, PRIMARY_COMPOSE_FILENAME);
    } catch (error) {
      console.warn('[RollbackGeneration] Could not read the compose file of %s: %s', sanitizeForLog(stackName), sanitizeForLog((error as Error).message));
      return null;
    }
  }

  /** Checksum of the compose file a generation holds, or null when it holds none or cannot be read. */
  static async capturedComposeSha256(nodeId: number, stackName: string, generationId: string): Promise<string | null> {
    try {
      const { entries } = await this.readVerifiedGeneration(nodeId, stackName, generationId);
      const entry = entries.find(({ relativePath }) => relativePath === PRIMARY_COMPOSE_FILENAME);
      return entry?.state === 'present' ? entry.contentSha256 : null;
    } catch (error) {
      console.warn('[RollbackGeneration] Could not read the compose file captured for %s: %s', sanitizeForLog(stackName), sanitizeForLog((error as Error).message));
      return null;
    }
  }

  /** Checksum of a stack file as it is now, comparable with a captured entry's; null when it is absent. */
  static async liveFileSha256(nodeId: number, stackName: string, rel: string): Promise<string | null> {
    assertSafeStackName(stackName);
    const { lexical: stackRoot, real: realStackRoot } = await resolveStackRoots(nodeId, stackName);
    const candidate = path.resolve(stackRoot, posixRel(rel));
    if (!candidate.startsWith(stackRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes stack root'), { code: 'INVALID_PATH' });
    }
    try {
      const real = await fsPromises.realpath(candidate);
      if (!real.startsWith(realStackRoot + path.sep)) {
        throw Object.assign(new Error('Path escapes stack root'), { code: 'INVALID_PATH' });
      }
      const fh = await fsPromises.open(real, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
      try {
        return sha256Of((await readSnapshotBytes(fh, rel)).bytes);
      } finally {
        await fh.close();
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  private static async lstatManagedPath(
    nodeId: number,
    stackName: string,
    rel: string,
  ): Promise<'missing' | 'file' | 'directory' | 'symlink' | 'other'> {
    const { lexical: stackRoot } = await resolveStackRoots(nodeId, stackName);
    const candidate = path.resolve(stackRoot, posixRel(rel));
    if (!candidate.startsWith(stackRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes stack root'), { code: 'INVALID_PATH' });
    }
    try {
      const st = await fsPromises.lstat(candidate);
      if (st.isSymbolicLink()) return 'symlink';
      if (st.isDirectory()) return 'directory';
      if (st.isFile()) return 'file';
      return 'other';
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      throw e;
    }
  }

  /** Answers the permissions of every file it found, by stack-relative path. */
  private static async capturePreRestoreSnapshot(
    nodeId: number,
    stackName: string,
    genResolved: string,
    relativePaths: string[],
    writtenPaths: ReadonlySet<string>,
    sensitivityByPath: Map<string, InputSensitivity>,
    plan: MountedFilePlan,
  ): Promise<Map<string, FileAccess>> {
    const preRoot = path.resolve(genResolved, PRE_RESTORE_DIR);
    if (!preRoot.startsWith(genResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }
    await fsPromises.rm(preRoot, { recursive: true, force: true });
    await mkdirPrivate(preRoot);
    const blobsRoot = path.resolve(preRoot, PRE_RESTORE_BLOBS);
    if (!blobsRoot.startsWith(preRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }
    await mkdirPrivate(blobsRoot);

    const { lexical: stackRoot, real: realStackRoot } = await resolveStackRoots(nodeId, stackName);

    const seen = new Set<string>();
    const liveAccess = new Map<string, FileAccess>();
    const index: PreRestoreIndex = { version: 1, entries: [], ...(plan.folder ? { keptFolder: plan.folder } : {}) };

    for (const relRaw of relativePaths) {
      const rel = posixRel(relRaw);
      if (!rel || seen.has(rel) || plan.leftAlone.has(rel)) continue;
      seen.add(rel);
      const sensitivity = sensitivityByPath.get(rel);
      const srcCandidate = path.resolve(stackRoot, rel);
      if (!srcCandidate.startsWith(stackRoot + path.sep)) continue;
      try {
        const leafStat = await fsPromises.lstat(srcCandidate);
        const leafIsLink = leafStat.isSymbolicLink();
        // A path restore only deletes is unlinked as a leaf, so the link is the
        // whole preimage. A path restore writes is followed by that write, so
        // what the write mutates is the target's bytes and the target is the
        // preimage: snapshotting only the link would lose them, leaving a
        // failed restore with an untracked mutation and nothing to revert to.
        const linkTarget = leafIsLink ? await fsPromises.readlink(srcCandidate) : undefined;
        if (leafIsLink && !writtenPaths.has(rel)) {
          index.entries.push({ relativePath: rel, state: 'link', linkTarget });
          continue;
        }
        const realSrc = await fsPromises.realpath(srcCandidate);
        if (!realSrc.startsWith(realStackRoot + path.sep)) continue;
        const keptFile = plan.keep.get(rel);
        if (keptFile || plan.inPlace.has(rel)) {
          const { mode, uid, gid } = await fsPromises.stat(realSrc);
          liveAccess.set(rel, { mode: mode & 0o7777, uid, gid });
          index.entries.push({
            relativePath: rel,
            ...(keptFile
              ? { state: 'kept', keptFile, restoredSha256: plan.restored.get(rel) ?? null }
              : { state: 'in_place', mode: mode & 0o7777, uid, gid }),
            linkTarget,
          });
          continue;
        }
        // Open without blocking, then check the descriptor: a fifo, device, or
        // directory is refused there, and a blocking open of a fifo waits for a
        // writer and never reaches that check. O_NONBLOCK keeps the open from
        // waiting when a fifo is swapped in after the path was resolved, and
        // the descriptor the check reads is the one the bytes come from.
        const fh = await fsPromises.open(realSrc, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
        try {
          const { bytes, mode, uid, gid } = await readSnapshotBytes(fh, rel);
          liveAccess.set(rel, { mode, uid, gid });
          const blobId = randomUUID();
          const blobPath = path.resolve(blobsRoot, blobId);
          if (!blobPath.startsWith(blobsRoot + path.sep)) continue;
          const encrypted = shouldEncryptPreRestore(sensitivity) && bytes.length > 0;
          if (encrypted) {
            const crypto = CryptoService.getInstance();
            const cipher = crypto.encrypt(bytes.toString('base64'));
            if (!crypto.isEncrypted(cipher)) {
              throw new Error(`Could not encrypt pre-restore content for ${rel}`);
            }
            await writePrivate(blobPath, cipher);
          } else {
            await writePrivate(blobPath, bytes);
          }
          index.entries.push({
            relativePath: rel,
            state: 'present',
            blobId,
            mode,
            uid,
            gid,
            encrypted,
            linkTarget,
          });
        } finally {
          await fh.close();
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
          index.entries.push({
            relativePath: rel,
            state: 'absent',
            ...(plan.restored.has(rel) ? { restoredSha256: plan.restored.get(rel) } : {}),
          });
          continue;
        }
        throw e;
      }
    }

    const places = [...plan.keep.values()].map((file) => file.place);
    const { found, missing } = await lookAtFolders(realStackRoot, [...seen, ...places]);
    index.folders = found;
    index.missingFolders = missing;

    const indexPath = path.resolve(preRoot, PRE_RESTORE_INDEX);
    if (!indexPath.startsWith(preRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }
    await writePrivate(indexPath, JSON.stringify(index));
    return liveAccess;
  }

  private static async revertFromPreRestoreSnapshot(
    nodeId: number,
    stackName: string,
    genResolved: string,
    undo: UndoRestoreOptions,
  ): Promise<void> {
    // Putting the preimage back rewrites layers one at a time, like the
    // restore it undoes.
    await FileSystemService.getInstance(nodeId).publishDeclarationSet(
      stackName,
      () => this.putBackPreRestoreSnapshot(nodeId, stackName, genResolved, undo),
      // Without a snapshot nothing was written.
      (wrote) => (wrote ? 'whole' : 'untouched'),
    );
  }

  /** Resolves true when the snapshot was applied, false when there was none to apply. */
  private static async putBackPreRestoreSnapshot(
    nodeId: number,
    stackName: string,
    genResolved: string,
    { mayHaveRun = true, onKept }: UndoRestoreOptions,
  ): Promise<boolean> {
    const preRoot = path.resolve(genResolved, PRE_RESTORE_DIR);
    if (!preRoot.startsWith(genResolved + path.sep)) return false;
    try {
      await fsPromises.access(preRoot);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw e;
    }

    const indexPath = path.resolve(preRoot, PRE_RESTORE_INDEX);
    if (!indexPath.startsWith(preRoot + path.sep)) return false;

    let index: PreRestoreIndex;
    try {
      const raw = await fsPromises.readFile(indexPath, 'utf8');
      index = JSON.parse(raw) as PreRestoreIndex;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        // Legacy suffix-tombstone snapshots are unsupported after this change.
        throw Object.assign(
          new Error('Pre-restore index missing; cannot safely revert interrupted restore'),
          { code: 'PRE_RESTORE_INDEX_MISSING', cause: e },
        );
      }
      throw e;
    }
    if (!index || index.version !== 1 || !Array.isArray(index.entries)) {
      throw Object.assign(
        new Error('Pre-restore index is malformed'),
        { code: 'PRE_RESTORE_INDEX_INVALID' },
      );
    }

    const blobsRoot = path.resolve(preRoot, PRE_RESTORE_BLOBS);
    const fsSvc = FileSystemService.getInstance(nodeId);
    const scope = { protectedEnabled: false as const };

    // Refuse a malformed recorded mode or owner before the first file is put
    // back: a revert that stops at a bad entry halfway leaves the stack in a
    // mixture that every retry hits again.
    for (const entry of index.entries) {
      const rel = posixRel(entry.relativePath);
      if (!rel || (entry.state !== 'present' && entry.state !== 'in_place')) continue;
      this.preRestoreWriteMode(rel, entry.mode);
      this.recordedWriteOwner(rel, entry, 'Pre-restore');
    }

    const { folders, missingFolders = [] } = index;
    if (
      (folders !== undefined && !isFolderAccessList(folders))
      || !Array.isArray(missingFolders) || !missingFolders.every((rel) => typeof rel === 'string')
    ) {
      throw Object.assign(new Error('Pre-restore index has malformed folders'), { code: 'PRE_RESTORE_INDEX_INVALID' });
    }

    const { real: realStackRoot } = await resolveStackRoots(nodeId, stackName);
    // Every file counts as one that can hold secrets: the index does not say which can.
    const restoredFolders = new RestoredFolders(
      realStackRoot,
      folders,
      index.entries.flatMap((entry) => [posixRel(entry.relativePath), ...(entry.keptFile ? [entry.keptFile.place] : [])]),
    );
    const makeAbove = async (rel: string): Promise<void> => {
      await this.assertManagedParentContained(nodeId, stackName, rel);
      await restoredFolders.makeAbove(rel);
      // At once, as another try of this undo no longer knows which ones it made.
      // The files get the access from before the restore too.
      await restoredFolders.finish();
    };
    // A restore that kept nothing has made no folder, but an earlier try of this undo can have.
    let keptFolder = index.keptFolder ?? (await this.undoNotes(genResolved)).folder;
    const folder = async (): Promise<string> => {
      if (!keptFolder) {
        keptFolder = await reserveUndoFolder(realStackRoot);
        await this.addUndoNotes(genResolved, { folder: keptFolder });
      }
      return keptFolder;
    };
    const setAside = async (rel: string, place: string, restoredSha256: string | null): Promise<void> => {
      const file = await setAsideWritten(realStackRoot, folder, rel, place, restoredSha256, mayHaveRun);
      if (file) onKept?.(keptEntryInStack(stackName, file));
    };
    // An earlier try that stopped part way, perhaps before a restart of Sencho, has kept these.
    if (keptFolder) {
      for (const { relativePath, keptFile, restoredSha256 } of index.entries) {
        const rel = posixRel(relativePath);
        if (!rel || (!keptFile && restoredSha256 === undefined)) continue;
        for (const file of await setAsideBefore(realStackRoot, keptFolder, rel, keptFile?.place ?? rel)) onKept?.(keptEntryInStack(stackName, file));
      }
    }

    for (const entry of index.entries) {
      const rel = posixRel(entry.relativePath);
      if (!rel) continue;
      // A folder that was deleted since the restore looked at it.
      if (['kept', 'link', 'present'].includes(entry.state)) await makeAbove(rel);
      if (entry.state === 'kept') {
        if (!entry.keptFile) {
          throw Object.assign(new Error(`Pre-restore entry for "${rel}" is incomplete`), { code: 'PRE_RESTORE_INDEX_INVALID' });
        }
        if (entry.linkTarget) await this.restoreManagedLinkShape(nodeId, stackName, rel, entry.linkTarget);
        await makeAbove(entry.keptFile.place);
        await this.undoKeptFile(realStackRoot, rel, entry.keptFile, () => (
          setAside(rel, entry.keptFile!.place, entry.restoredSha256 ?? null)
        ));
        continue;
      }
      if (entry.state === 'in_place') {
        const mode = this.preRestoreWriteMode(rel, entry.mode);
        if (await this.realFilePlace(realStackRoot, rel, false) === null) {
          // The restore did not change its content, so there is nothing to put back. Failing would stop every later try too.
          console.warn('[RollbackGenerationStore] "%s" is gone since the rollback left it in place; the undo goes on without it', sanitizeForLog(rel));
        } else if (mode !== undefined) {
          await fsSvc.setStackFileAccess(stackName, rel, mode, this.recordedWriteOwner(rel, entry, 'Pre-restore'), 'keep');
        }
        continue;
      }
      if (entry.state === 'link') {
        // Recreate the link exactly as it was. The target is deliberately not
        // resolved or checked: it is the operator's own, may sit outside the
        // stack, and restore never wrote through it.
        if (typeof entry.linkTarget !== 'string' || entry.linkTarget === '') {
          throw Object.assign(
            new Error(`Pre-restore link entry for "${rel}" has no target`),
            { code: 'PRE_RESTORE_INDEX_INVALID' },
          );
        }
        const liveKind = await this.lstatManagedPath(nodeId, stackName, rel);
        if (liveKind === 'missing') {
          await this.recreateManagedSymlink(nodeId, stackName, rel, entry.linkTarget);
        }
        continue;
      }
      if (entry.state === 'absent') {
        const liveKind = await this.lstatManagedPath(nodeId, stackName, rel);
        if (liveKind === 'missing') continue;
        if (liveKind === 'directory' && entry.restoredSha256 !== undefined) {
          await this.assertManagedParentContained(nodeId, stackName, rel);
          if (await dropEmptyFolder(path.join(realStackRoot, rel))) continue;
        }
        if (liveKind !== 'file') {
          throw Object.assign(
            new Error(
              `Managed path "${rel}" is a ${liveKind}; refusing to delete it while reverting an absent-file preimage`,
            ),
            { code: 'DIRECTORY_COLLISION' },
          );
        }
        if (typeof entry.restoredSha256 === 'string') {
          await this.assertManagedParentContained(nodeId, stackName, rel);
          await setAside(rel, rel, entry.restoredSha256);
        }
        try {
          await fsSvc.deleteStackPath(stackName, rel, false, scope);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
        continue;
      }
      if (entry.state !== 'present' || !entry.blobId) {
        throw Object.assign(
          new Error(`Pre-restore entry for "${rel}" is incomplete`),
          { code: 'PRE_RESTORE_INDEX_INVALID' },
        );
      }
      const blobPath = this.resolvePreRestoreBlobPath(blobsRoot, entry.blobId);
      let buf = await fsPromises.readFile(blobPath);
      if (entry.encrypted === true) {
        const cipherText = buf.toString('utf8');
        const crypto = CryptoService.getInstance();
        if (!crypto.isEncrypted(cipherText)) {
          throw new Error(`Pre-restore content for ${rel} is marked encrypted but is not ciphertext`);
        }
        try {
          buf = Buffer.from(crypto.decrypt(cipherText), 'base64');
        } catch (e) {
          throw new Error(
            `Could not decrypt pre-restore content for ${rel}: ${(e as Error).message}`,
            { cause: e },
          );
        }
      }
      // The snapshot recorded this path as a link, so the write below has to go
      // through it to reach the target whose bytes it restores. Put that link
      // back first: if it is gone, or now points somewhere else, writing would
      // drop the bytes in a plain file or through the operator's replacement
      // link, and leave the target the restore actually changed untouched.
      if (typeof entry.linkTarget === 'string' && entry.linkTarget !== '') {
        await this.restoreManagedLinkShape(nodeId, stackName, rel, entry.linkTarget);
      }
      // The write follows an in-stack link, so `entry.mode` is the target's mode
      // and applying it to the staged file restores the target's bytes and
      // permissions in one atomic promotion. A permission failure therefore
      // leaves the preimage untouched and this revert throwing, which keeps the
      // snapshot and restore-intent.json for a retry instead of reporting a
      // compensation that only put the bytes back. The preimage's owner and
      // group go with the mode: the live file already belongs to this process
      // after a restore that could not hand it over, so its group would pass
      // for the preimage's and put group bits back for a group that never held
      // the file. Judged against the preimage, a process that cannot put the
      // file back in its group gives its own group only what everyone had.
      const mode = this.preRestoreWriteMode(rel, entry.mode);
      const owner = this.recordedWriteOwner(rel, entry, 'Pre-restore');
      // The restore left it alone, or stopped before it. Its owner can be one Sencho cannot set.
      if (await this.isAsRecorded(nodeId, stackName, rel, buf, mode, owner)) continue;
      await fsSvc.writeStackFile(
        stackName,
        rel,
        buf,
        mode === undefined && owner === undefined
          ? undefined
          : { ...(mode === undefined ? {} : { mode }), ...(owner ? { owner } : {}), readers: 'keep' },
      );
    }
    await dropMadeFolders(realStackRoot, missingFolders);
    await fsPromises.rm(preRoot, { recursive: true, force: true });
    if (keptFolder) await dropEmptyKeptFolder(realStackRoot, keptFolder);
    return true;
  }

  /** Whether the live file has this content, and this mode and owner. */
  private static async isAsRecorded(
    nodeId: number,
    stackName: string,
    rel: string,
    content: Buffer,
    mode: number | undefined,
    owner: { uid: number; gid: number } | undefined,
  ): Promise<boolean> {
    if (mode === undefined || !owner) return false;
    try {
      if (await this.liveFileSha256(nodeId, stackName, rel) !== sha256Of(content)) return false;
      const { lexical } = await resolveStackRoots(nodeId, stackName);
      const live = await fsPromises.stat(path.join(lexical, rel));
      return (live.mode & 0o7777) === mode && live.uid === owner.uid && live.gid === owner.gid;
    } catch {
      // It cannot be read, so it is replaced.
      return false;
    }
  }

  /** Put back a file the restore kept, after `setAside` has seen to what is in its place now. */
  private static async undoKeptFile(
    realStackRoot: string,
    rel: string,
    file: KeptFile,
    setAside: () => Promise<void>,
  ): Promise<void> {
    if (await keptPathOf(realStackRoot, file) === null) {
      // The restore stopped before it kept this one, or an earlier undo returned it.
      console.warn('[RollbackGenerationStore] No kept file to put back for "%s"; it stays as it is', sanitizeForLog(rel));
      return;
    }
    if (!await isKeptInPlace(realStackRoot, file)) await setAside();
    await returnFile(realStackRoot, file);
  }

  /** Decide what the restore does with each file a service may have mounted, and make the folder for the kept ones. */
  private static async planMountedFiles(
    realStackRoot: string,
    manifest: RollbackGenerationManifest,
    deletes: readonly string[],
    { mounted = MountedFiles.unknown(), replaceMountedOnly }: RestoreGenerationOptions,
  ): Promise<MountedFilePlan> {
    mounted.declareCaptured(manifest);
    const kinds = new Map(manifest.entries.map((entry) => [posixRel(entry.relativePath), entry]));
    const plan: MountedFilePlan = { keep: new Map(), inPlace: new Set(), leftAlone: new Set(), restored: new Map() };
    const places = new Map<string, string>();
    const targets: Array<[string, string | null]> = [
      ...[...kinds].filter(([, entry]) => entry.state === 'present').map(([rel, entry]): [string, string | null] => [rel, entry.contentSha256]),
      ...deletes.map((rel): [string, string | null] => [rel, null]),
    ];
    for (const [rel, sha256] of targets) {
      if (!mounted.has(rel, kinds.get(rel)?.dependencyKind)) continue;
      plan.restored.set(rel, sha256);
      const place = await this.realFilePlace(realStackRoot, rel, sha256 === null);
      if (place === null) continue;
      if (replaceMountedOnly && !replaceMountedOnly.has(rel)) plan.leftAlone.add(rel);
      else if (sha256 !== null && await holds(path.join(realStackRoot, place), sha256)) plan.inPlace.add(rel);
      else places.set(rel, place);
    }
    if (places.size === 0) return plan;
    try {
      plan.folder = await reserveKeptFolder(realStackRoot);
    } catch (e) {
      throw new RollbackCopyError([...places.keys()][0], e);
    }
    for (const [rel, place] of places) plan.keep.set(rel, keptFileAt(plan.folder, rel, place));
    return plan;
  }

  /**
   * Where the file at `rel` really is, relative to the real stack folder. Null
   * when there is none, and for a link that is only deleted, as its target stays.
   */
  private static async realFilePlace(realStackRoot: string, rel: string, isDeleted: boolean): Promise<string | null> {
    const leaf = path.resolve(realStackRoot, rel);
    if (!leaf.startsWith(realStackRoot + path.sep)) return null;
    try {
      if (isDeleted && (await fsPromises.lstat(leaf)).isSymbolicLink()) return null;
      const real = await fsPromises.realpath(leaf);
      if (!real.startsWith(realStackRoot + path.sep) || !(await fsPromises.lstat(real)).isFile()) return null;
      return posixRel(path.relative(realStackRoot, real));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  /**
   * The mode to reapply when reverting one present entry, or undefined when the
   * snapshot recorded none (or the platform has no POSIX modes). A malformed
   * value is refused rather than masked, so a corrupt index cannot quietly
   * widen the permissions of the file it restores.
   */
  private static preRestoreWriteMode(
    rel: string,
    recorded: number | null | undefined,
  ): number | undefined {
    if (recorded === undefined || recorded === null) return undefined;
    if (!Number.isInteger(recorded) || recorded < 0 || recorded > 0o7777) {
      throw Object.assign(
        new Error(`Pre-restore entry for "${rel}" has invalid permission bits`),
        { code: 'PRE_RESTORE_INDEX_INVALID' },
      );
    }
    return process.platform === 'win32' ? undefined : recorded;
  }

  /**
   * The owner and group to hand a restored or reverted file back to, or
   * undefined when the record kept none (an index or manifest written before
   * they were kept) or the platform has no POSIX owners, in which case the
   * live file's own are carried over. A half-recorded or malformed pair is
   * refused rather than guessed at, so a corrupt record cannot move a file to
   * a group it never had.
   */
  private static recordedWriteOwner(
    rel: string,
    recorded: { uid?: number; gid?: number },
    source: 'Pre-restore' | 'Generation',
  ): { uid: number; gid: number } | undefined {
    const { uid, gid } = recorded;
    if (uid === undefined && gid === undefined) return undefined;
    const valid = (id: unknown): id is number => Number.isInteger(id) && (id as number) >= 0 && (id as number) <= 0xffffffff;
    if (!valid(uid) || !valid(gid)) {
      throw Object.assign(
        new Error(`${source} entry for "${rel}" has an invalid owner`),
        { code: source === 'Pre-restore' ? 'PRE_RESTORE_INDEX_INVALID' : 'GENERATION_MANIFEST_INVALID' },
      );
    }
    return process.platform === 'win32' ? undefined : { uid, gid };
  }

  /** Resolve a pre-restore blob id under blobsRoot; rejects traversal. */
  private static resolvePreRestoreBlobPath(blobsRoot: string, blobId: string): string {
    if (blobId.includes('..') || blobId.includes('/') || blobId.includes('\\')) {
      throw Object.assign(new Error('Invalid pre-restore blob id'), { code: 'INVALID_PATH' });
    }
    const blobPath = path.resolve(blobsRoot, blobId);
    if (!blobPath.startsWith(blobsRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes pre-restore blobs'), { code: 'INVALID_PATH' });
    }
    return blobPath;
  }

  /** Remove one generation content directory. Missing dirs are a no-op. */
  static async retireGenerationContent(
    nodeId: number,
    stackName: string,
    generationId: string,
  ): Promise<void> {
    assertSafeStackName(stackName);
    assertSafeGenerationId(generationId);
    const gensRoot = this.getGenerationsRoot(nodeId, stackName);
    // Inline barrier at the retire rm sink.
    const gensResolved = path.resolve(gensRoot);
    const dir = path.resolve(gensResolved, generationId);
    if (!dir.startsWith(gensResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }
    await fsPromises.rm(dir, { recursive: true, force: true });
  }

  /**
   * Verify generation.json exists and every present entry matches its checksum.
   * Returns false on missing or corrupt content; does not throw for expected failures.
   */
  static async verifyGenerationContent(
    nodeId: number,
    stackName: string,
    generationId: string,
  ): Promise<boolean> {
    try {
      assertSafeStackName(stackName);
      assertSafeGenerationId(generationId);
      const genDir = this.getGenerationDir(nodeId, stackName, generationId);
      await this.readAndVerifyGeneration(genDir);
      return true;
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (
        code === 'ENOENT'
        || code === 'INVALID_GENERATION_ID'
        || code === 'INVALID_STACK_NAME'
        || code === 'INVALID_PATH'
      ) {
        return false;
      }
      console.warn(
        '[RollbackGenerationStore] verifyGenerationContent failed:',
        (e as Error).message,
      );
      return false;
    }
  }

  private static async readAndVerifyGeneration(genDir: string): Promise<RollbackGenerationManifest> {
    // Inline barrier at the manifest read sink.
    const genResolved = path.resolve(genDir);
    const manifestPath = path.resolve(genResolved, GENERATION_JSON);
    if (!manifestPath.startsWith(genResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }
    let raw: string;
    try {
      raw = await fsPromises.readFile(manifestPath, 'utf8');
    } catch (e) {
      throw new Error(
        `Could not read generation manifest: ${(e as Error).message}`,
        { cause: e },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error(`Generation manifest is not valid JSON: ${(e as Error).message}`, { cause: e });
    }
    const manifest = parsed as RollbackGenerationManifest;
    if (manifest.schemaVersion !== ROLLBACK_GENERATION_SCHEMA_VERSION) {
      throw new Error(`Unsupported generation schemaVersion ${String(manifest.schemaVersion)}`);
    }
    if (!Array.isArray(manifest.entries) || !Array.isArray(manifest.managedRelativePaths)) {
      throw new Error('Generation manifest is missing entries or managedRelativePaths');
    }
    for (const field of [
      manifest.uncapturedRelativePaths,
      manifest.uncapturedInputs,
      manifest.dynamicApplicationDataSources,
    ]) {
      if (field !== undefined && !(Array.isArray(field) && field.every((v) => typeof v === 'string'))) {
        throw new Error('Generation manifest has a malformed uncaptured list');
      }
    }
    if (manifest.folders !== undefined && !isFolderAccessList(manifest.folders)) {
      throw new Error('Generation manifest has malformed folders');
    }
    await this.verifyManifestContent(genResolved, manifest);
    return manifest;
  }

  private static async verifyManifestContent(
    genDir: string,
    manifest: RollbackGenerationManifest,
  ): Promise<void> {
    for (const entry of manifest.entries) {
      if (entry.state !== 'present') continue;
      if (!entry.contentSha256) {
        throw new Error(`Present entry ${entry.relativePath} is missing contentSha256`);
      }
      const buf = await this.readPresentEntryBytes(genDir, entry);
      const hash = sha256Of(buf);
      if (hash !== entry.contentSha256) {
        throw new Error(
          `Checksum mismatch for ${entry.relativePath}: expected ${entry.contentSha256}, got ${hash}`,
        );
      }
      if (entry.sizeBytes !== null && buf.length !== entry.sizeBytes) {
        throw new Error(
          `Size mismatch for ${entry.relativePath}: expected ${entry.sizeBytes}, got ${buf.length}`,
        );
      }
    }
  }

  private static async readPresentEntryBytes(
    genDir: string,
    entry: RollbackGenerationEntry,
  ): Promise<Buffer> {
    // Inline barrier at the content readFile sink.
    const genResolved = path.resolve(genDir);
    const filesRoot = path.resolve(genResolved, FILES_DIR);
    if (!filesRoot.startsWith(genResolved + path.sep)) {
      throw Object.assign(new Error('Path escapes generation directory'), { code: 'INVALID_PATH' });
    }
    const relativePath = posixRel(entry.relativePath);
    const storedPath = path.resolve(filesRoot, relativePath);
    if (!storedPath.startsWith(filesRoot + path.sep)) {
      throw Object.assign(new Error('Path escapes generation files directory'), { code: 'INVALID_PATH' });
    }
    let stored: Buffer;
    try {
      stored = await fsPromises.readFile(storedPath);
    } catch (e) {
      throw new Error(
        `Missing generation content for ${entry.relativePath}: ${(e as Error).message}`,
        { cause: e },
      );
    }
    if (!entry.encrypted) return stored;

    const cipherText = stored.toString('utf8');
    let b64: string;
    try {
      b64 = CryptoService.getInstance().decrypt(cipherText);
    } catch (e) {
      throw new Error(
        `Could not decrypt generation content for ${entry.relativePath}: ${(e as Error).message}`,
        { cause: e },
      );
    }
    return Buffer.from(b64, 'base64');
  }

  /** Read and verify a generation manifest by node/stack/id, the safe public reader. */
  static async readVerifiedGeneration(
    nodeId: number,
    stackName: string,
    generationId: string,
  ): Promise<RollbackGenerationManifest> {
    assertSafeStackName(stackName);
    assertSafeGenerationId(generationId);
    const genDir = this.getGenerationDir(nodeId, stackName, generationId);
    const genResolved = path.resolve(genDir);
    return this.readAndVerifyGeneration(genResolved);
  }

  /**
   * Copy present generation compose/project files into destDir for registry-delivery
   * preparation. Preserves stack-relative paths under destDir.
   */
  static async copyPresentFilesToDir(
    nodeId: number,
    stackName: string,
    generationId: string,
    destDir: string,
  ): Promise<void> {
    assertSafeStackName(stackName);
    assertSafeGenerationId(generationId);
    const genDir = this.getGenerationDir(nodeId, stackName, generationId);
    const manifest = await this.readAndVerifyGeneration(genDir);
    await mkdirPrivate(destDir);
    for (const entry of manifest.entries) {
      if (entry.state !== 'present') continue;
      const rel = posixRel(entry.relativePath);
      const dest = path.resolve(destDir, rel);
      const destRoot = path.resolve(destDir);
      if (!dest.startsWith(destRoot + path.sep) && dest !== destRoot) {
        throw Object.assign(new Error('Path escapes restore staging directory'), { code: 'INVALID_PATH' });
      }
      await mkdirPrivate(path.dirname(dest));
      const content = await this.readPresentEntryBytes(genDir, entry);
      await writePrivate(dest, content);
    }
  }
}

export { getBackupBaseDir, getDataDir };
