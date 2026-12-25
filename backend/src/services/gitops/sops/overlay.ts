import crypto from 'crypto';
import fs from 'fs';
import { promises as fsPromises } from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import type { ComposeInputEntry } from '../../../types/gitProjectManifest';
import type { OverlayBinding } from './types';
import { decryptSopsAgeDocument, SopsDecryptError } from './decode';
import { isValidRelativeStackPath, isValidStackName } from '../../../utils/validation';
import { NodeRegistry } from '../../NodeRegistry';
import { DatabaseService } from '../../DatabaseService';
import { GIT_SECRETS_ROOT_NAME, gitSecretsAreaBase } from '../managedPaths';
import { sanitizeForLog } from '../../../utils/safeLog';

const OVERLAY_OPERATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertSafeNodeId(nodeId: number): void {
  if (!Number.isInteger(nodeId) || nodeId <= 0) {
    throw new Error('Invalid overlay node id');
  }
}

function validatedStackSegment(stackName: string): string {
  const safe = path.basename(stackName);
  if (safe !== stackName || !isValidStackName(safe)) {
    throw new Error('Invalid overlay stack name');
  }
  return safe;
}

function validatedOperationSegment(operationId: string): string {
  const safe = path.basename(operationId);
  if (safe !== operationId || !OVERLAY_OPERATION_ID_RE.test(safe)) {
    throw new Error('Invalid overlay operation id');
  }
  return safe;
}

/** Held while an overlay is in use; see `GitOpsDecryptOverlay.claim`. */
const USE_LOCK_FILE = '.sencho-overlay.lock';
const USE_LOCK_WAIT_MS = 5000;

type RemovalCount = { removed: number; failed: number };

export type OverlaySweepResult =
  | ({ status: 'swept' } & RemovalCount)
  /** An operation, in this process or another one on the data folder, is using an overlay. */
  | { status: 'in_use' };

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

function isDamagedDatabase(err: unknown): boolean {
  const code = errorCode(err);
  return code === 'SQLITE_NOTADB' || code?.startsWith('SQLITE_CORRUPT') === true;
}

function assertBindingFields(binding: OverlayBinding): void {
  assertSafeNodeId(binding.nodeId);
  validatedStackSegment(binding.stackName);
  validatedOperationSegment(binding.operationId);
}

export class GitOpsDecryptOverlay {
  private static instance: GitOpsDecryptOverlay | null = null;

  /** Overlay directories an operation of this process is using. */
  private readonly inUse = new Set<string>();
  /** Deleted stacks whose leftovers wait until this process uses no overlay. */
  private readonly deferred = new Map<string, { nodeId: number; stackName: string }>();
  private useLock: Database.Database | null = null;

  static getInstance(): GitOpsDecryptOverlay {
    if (!this.instance) this.instance = new GitOpsDecryptOverlay();
    return this.instance;
  }

  static resetForTests(): void {
    this.instance?.useLock?.close();
    GitOpsDecryptOverlay.instance = null;
  }

  private rootDir(): string {
    return gitSecretsAreaBase();
  }

  private resolveOverlayDir(nodeId: number, stackName: string, operationId: string): string {
    assertSafeNodeId(nodeId);
    const safeStack = validatedStackSegment(stackName);
    const safeOperationId = validatedOperationSegment(operationId);
    const secretsRoot = path.resolve(this.rootDir());
    const overlayDir = path.resolve(secretsRoot, String(nodeId), safeStack, safeOperationId);
    // Inline js/path-injection barrier at every caller before a filesystem sink.
    if (!overlayDir.startsWith(secretsRoot + path.sep)) {
      throw new Error('Overlay path escapes the git-secrets root');
    }
    return overlayDir;
  }

  private resolveAllowedSourceRoot(nodeId: number, stackName: string, sourceRootArg: string): string {
    assertSafeNodeId(nodeId);
    const safeStack = validatedStackSegment(stackName);
    const requested = path.resolve(sourceRootArg);
    const composeStackRoot = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId), safeStack);
    const dataDir = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
    const managedStackRoot = path.resolve(dataDir, 'git-managed', String(nodeId), safeStack);
    for (const base of [composeStackRoot, managedStackRoot]) {
      if (requested === base || requested.startsWith(base + path.sep)) {
        return requested;
      }
    }
    throw new Error('Overlay source root is not an allowed stack tree');
  }

  /**
   * Mark an overlay as in use until `release`.
   *
   * While any overlay of this process is in use, the process holds a shared
   * lock on a file in the decrypt area, and the startup sweep needs that lock
   * exclusively. The kernel drops the lock when a process ends, however it
   * ends, so a held lock means an operation is running in some process on this
   * data folder, and a free one means every overlay belongs to a stopped one.
   * SQLite provides the lock because Node has no file lock of its own; the file
   * never holds data.
   */
  private claim(overlayDir: string): void {
    if (!this.useLock) {
      try {
        this.useLock = this.takeLock('shared', USE_LOCK_WAIT_MS);
      } catch (err) {
        if (errorCode(err) !== 'SQLITE_BUSY') throw err;
        throw new Error(
          'Another Sencho process on this data folder is removing leftover decrypted files. Try again in a moment.',
          { cause: err },
        );
      }
    }
    this.inUse.add(overlayDir);
  }

  private release(overlayDir: string): void {
    this.inUse.delete(overlayDir);
    if (this.inUse.size > 0) return;
    this.useLock?.close();
    this.useLock = null;
  }

  /**
   * Lock the decrypt area; closing the returned handle releases it. Throws
   * SQLITE_BUSY when another process holds it.
   *
   * Only call this while the process holds no lock on the file: closing the
   * descriptor `emptyLockFile` opens would drop it.
   */
  private takeLock(mode: 'shared' | 'exclusive', timeout: number): Database.Database {
    const secretsRoot = path.resolve(this.rootDir());
    const lockPath = path.join(secretsRoot, USE_LOCK_FILE);
    const attempt = (): Database.Database => {
      const lock = new Database(lockPath, { timeout });
      try {
        lock.exec(mode === 'exclusive' ? 'BEGIN EXCLUSIVE' : 'BEGIN');
        // A read inside an open transaction keeps the shared lock.
        lock.prepare('SELECT count(*) FROM sqlite_master').get();
        return lock;
      } catch (err) {
        lock.close();
        throw err;
      }
    };
    fs.mkdirSync(secretsRoot, { recursive: true, mode: 0o700 });
    try {
      try {
        return attempt();
      } catch (err) {
        if (!isDamagedDatabase(err)) throw err;
        this.emptyLockFile(lockPath);
        return attempt();
      }
    } catch (err) {
      if (errorCode(err) === 'SQLITE_BUSY') throw err;
      throw new Error(
        `Could not lock the decrypt folders (${GIT_SECRETS_ROOT_NAME}/${USE_LOCK_FILE}): ${(err as Error).message}`,
        { cause: err },
      );
    }
  }

  /** The exclusive lock, or null while an operation in any process uses an overlay. */
  private takeExclusiveLock(): Database.Database | null {
    if (this.inUse.size > 0) return null;
    try {
      return this.takeLock('exclusive', 0);
    } catch (err) {
      if (errorCode(err) === 'SQLITE_BUSY') return null;
      throw err;
    }
  }

  /**
   * Reset a lock file whose content is not a database. An empty file is a valid
   * one. It is emptied in place because locks belong to the file itself: a
   * replacement would leave a running process holding a lock nobody checks.
   */
  private emptyLockFile(lockPath: string): void {
    const fd = fs.openSync(lockPath, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
    try {
      fs.ftruncateSync(fd, 0);
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Refuse an overlay whose node or stack folder is a link: its files would be
   * written, and later removed, outside the decrypt area.
   */
  private async assertNotLinked(overlayDir: string): Promise<void> {
    const stackDir = path.dirname(overlayDir);
    for (const dir of [path.dirname(stackDir), stackDir]) {
      const stat = await fsPromises.lstat(dir).catch((err: unknown) => {
        if (errorCode(err) === 'ENOENT') return null;
        throw err;
      });
      if (stat && !stat.isDirectory()) {
        throw new Error('Overlay folder is a link or not a directory');
      }
    }
  }

  overlayPath(nodeId: number, stackName: string, operationId: string): string {
    return this.resolveOverlayDir(nodeId, stackName, operationId);
  }

  assertBinding(overlayDir: string, binding: OverlayBinding): void {
    assertBindingFields(binding);
    const expected = this.resolveOverlayDir(binding.nodeId, binding.stackName, binding.operationId);
    const resolved = path.resolve(overlayDir);
    const secretsRoot = path.resolve(this.rootDir());
    if (!resolved.startsWith(secretsRoot + path.sep)) {
      throw new Error('Overlay directory escapes the git-secrets root');
    }
    if (resolved !== expected) {
      throw new Error('Overlay directory does not match the bound operation');
    }
    const metaPath = path.join(resolved, '.sencho-overlay.json');
    const metaResolved = path.resolve(metaPath);
    if (!metaResolved.startsWith(resolved + path.sep)) {
      throw new Error('Overlay metadata path escapes the overlay directory');
    }
    if (!fs.existsSync(metaResolved)) {
      throw new Error('Overlay metadata is missing');
    }
    const meta = JSON.parse(fs.readFileSync(metaResolved, 'utf8')) as OverlayBinding;
    if (
      meta.applicationId !== binding.applicationId
      || meta.commitSha !== binding.commitSha
      || meta.generationId !== binding.generationId
      || meta.operationId !== binding.operationId
      || meta.stackName !== binding.stackName
      || meta.nodeId !== binding.nodeId
    ) {
      throw new Error('Overlay binding mismatch');
    }
  }

  async buildFromTree(args: {
    sourceRoot: string;
    binding: OverlayBinding;
    inputs: ComposeInputEntry[];
    identityByRecipient: Map<string, string>;
  }): Promise<string> {
    assertBindingFields(args.binding);
    const overlayDir = this.resolveOverlayDir(
      args.binding.nodeId,
      args.binding.stackName,
      args.binding.operationId,
    );
    const sourceRoot = this.resolveAllowedSourceRoot(
      args.binding.nodeId,
      args.binding.stackName,
      args.sourceRoot,
    );
    if (!fs.existsSync(sourceRoot) || !fs.statSync(sourceRoot).isDirectory()) {
      throw new Error('Overlay source root is missing');
    }

    await this.destroy(args.binding.nodeId, args.binding.stackName, args.binding.operationId);
    this.claim(overlayDir);
    try {
      // Recorded before the overlay exists, so Compose never runs from a folder
      // the project-claim guard would not recognize later. Every overlay is
      // recorded: a deploy, a rollback, a restore, and the validation of a
      // candidate, which starts no container.
      DatabaseService.getInstance().recordStackDecryptOverlay(
        args.binding.nodeId,
        args.binding.stackName,
        args.binding.operationId,
      );
      return await this.populate(args, overlayDir, sourceRoot);
    } catch (err) {
      try {
        await this.destroy(args.binding.nodeId, args.binding.stackName, args.binding.operationId);
      } catch (destroyErr) {
        // The build error is the one to report; the next start removes the files.
        this.warnNotRemoved(args.binding.stackName, destroyErr);
      }
      throw err;
    }
  }

  private async populate(
    args: {
      binding: OverlayBinding;
      inputs: ComposeInputEntry[];
      identityByRecipient: Map<string, string>;
    },
    overlayDir: string,
    sourceRoot: string,
  ): Promise<string> {
    const secretsRoot = path.resolve(this.rootDir());
    const overlayResolved = path.resolve(overlayDir);
    if (!overlayResolved.startsWith(secretsRoot + path.sep)) {
      throw new Error('Overlay path escapes the git-secrets root');
    }
    await fsPromises.mkdir(overlayResolved, { recursive: true, mode: 0o700 });
    await fsPromises.chmod(overlayResolved, 0o700);

    await this.copyTree(sourceRoot, overlayResolved);

    const metaPath = path.join(overlayResolved, '.sencho-overlay.json');
    const metaResolved = path.resolve(metaPath);
    if (!metaResolved.startsWith(overlayResolved + path.sep)) {
      throw new Error('Overlay metadata path escapes the overlay directory');
    }
    const decryptedRelPaths: string[] = [];
    for (const input of args.inputs) {
      if (input.encryption !== 'sops-age' || !input.materializedPath) continue;
      decryptedRelPaths.push(input.materializedPath.replace(/\\/g, '/'));
    }
    const meta: OverlayBinding & { decryptedRelPaths: string[] } = {
      applicationId: args.binding.applicationId,
      commitSha: args.binding.commitSha,
      generationId: args.binding.generationId,
      operationId: validatedOperationSegment(args.binding.operationId),
      stackName: validatedStackSegment(args.binding.stackName),
      nodeId: args.binding.nodeId,
      decryptedRelPaths,
    };
    await fsPromises.writeFile(metaResolved, JSON.stringify(meta), { mode: 0o600 });

    for (const input of args.inputs) {
      if (input.encryption !== 'sops-age' || !input.materializedPath) continue;
      const rel = input.materializedPath.replace(/\\/g, '/');
      if (!isValidRelativeStackPath(rel)) {
        throw new Error('Invalid overlay materialized path');
      }
      const target = path.resolve(overlayResolved, rel);
      if (!target.startsWith(overlayResolved + path.sep)) {
        throw new Error('Invalid overlay materialized path');
      }
      const ciphertext = await fsPromises.readFile(target, 'utf8');
      const recipients = input.sopsRecipients ?? [];
      let decrypted: string | null = null;
      let lastErr: unknown = null;
      for (const recipient of recipients) {
        const identity = args.identityByRecipient.get(recipient);
        if (!identity) continue;
        try {
          decrypted = await decryptSopsAgeDocument(
            ciphertext,
            identity,
            input.role === 'env' ? 'compose-env' : 'sops',
          );
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (decrypted === null) {
        if (lastErr instanceof SopsDecryptError) throw lastErr;
        throw new SopsDecryptError('wrong_identity', 'No age identity matches the encrypted input');
      }
      await fsPromises.writeFile(target, decrypted, { mode: 0o600 });
    }

    return overlayResolved;
  }

  async destroy(nodeId: number, stackName: string, operationId: string): Promise<void> {
    const overlayDir = this.resolveOverlayDir(nodeId, stackName, operationId);
    const secretsRoot = path.resolve(this.rootDir());
    const overlayResolved = path.resolve(overlayDir);
    if (!overlayResolved.startsWith(secretsRoot + path.sep)) {
      throw new Error('Overlay path escapes the git-secrets root');
    }
    try {
      await this.assertNotLinked(overlayResolved);
      await fsPromises.rm(overlayResolved, { recursive: true, force: true });
    } finally {
      this.release(overlayResolved);
      await this.removeDeferred();
    }
  }

  /**
   * Remove every overlay a stopped process left, whatever its age.
   *
   * Runs at startup, before anything can build one. The exclusive lock is held
   * for the whole removal, so an overlay in use by another process on this data
   * folder is never removed, and that process cannot start one meanwhile.
   */
  async sweepLeftovers(): Promise<OverlaySweepResult> {
    const secretsRoot = path.resolve(this.rootDir());
    if (!fs.existsSync(secretsRoot)) return { status: 'swept', removed: 0, failed: 0 };
    const lock = this.takeExclusiveLock();
    if (!lock) return { status: 'in_use' };
    try {
      const total = { removed: 0, failed: 0 };
      for (const node of await fsPromises.readdir(secretsRoot, { withFileTypes: true })) {
        // Links are not directories here, so one is never entered.
        if (!node.isDirectory() || !/^[1-9]\d*$/.test(node.name)) continue;
        const result = await this.removeNodeLeftovers(node.name);
        total.removed += result.removed;
        total.failed += result.failed;
      }
      return { status: 'swept', ...total };
    } finally {
      lock.close();
    }
  }

  private async removeNodeLeftovers(nodeSegment: string): Promise<RemovalCount> {
    const total = { removed: 0, failed: 0 };
    let stacks: fs.Dirent[];
    try {
      stacks = await fsPromises.readdir(path.join(path.resolve(this.rootDir()), nodeSegment), { withFileTypes: true });
    } catch (err) {
      this.warnNotRemoved(`node ${nodeSegment}`, err);
      return { removed: 0, failed: 1 };
    }
    for (const stack of stacks) {
      if (!stack.isDirectory()) continue;
      try {
        const names = await this.listLeftovers(nodeSegment, stack.name);
        const result = await this.removeLeftovers(nodeSegment, stack.name, names);
        total.removed += result.removed;
        total.failed += result.failed;
      } catch (err) {
        total.failed += 1;
        this.warnNotRemoved(stack.name, err);
      }
    }
    return total;
  }

  /**
   * Remove the overlays a deleted stack left.
   *
   * With `in_use` nothing was removed, because the lock cannot tell which
   * overlay a running operation reads. If the operation is in this process the
   * removal follows when it ends; otherwise the next start does it.
   */
  async destroyStackLeftovers(nodeId: number, stackName: string): Promise<OverlaySweepResult> {
    assertSafeNodeId(nodeId);
    const nodeSegment = String(nodeId);
    const stackSegment = validatedStackSegment(stackName);
    const names = await this.listLeftovers(nodeSegment, stackSegment);
    if (names.length > 0) {
      const lock = this.takeExclusiveLock();
      if (!lock) {
        if (this.inUse.size > 0) this.deferred.set(`${nodeSegment}/${stackSegment}`, { nodeId, stackName });
        return { status: 'in_use' };
      }
      // Every operation claims the lock before it creates its own new folder, so
      // the folders listed above have none, and never will. Holding the lock
      // during the removal would only make other stacks' deploys wait.
      lock.close();
    }
    return { status: 'swept', ...await this.removeLeftovers(nodeSegment, stackSegment, names) };
  }

  private async removeDeferred(): Promise<void> {
    if (this.inUse.size > 0) return;
    const stacks = [...this.deferred.values()];
    this.deferred.clear();
    for (const { nodeId, stackName } of stacks) {
      try {
        await this.destroyStackLeftovers(nodeId, stackName);
      } catch (err) {
        this.warnNotRemoved(stackName, err);
      }
    }
  }

  private resolveStackDir(nodeSegment: string, stackSegment: string): string {
    const secretsRoot = path.resolve(this.rootDir());
    const stackDir = path.resolve(secretsRoot, nodeSegment, stackSegment);
    // Inline js/path-injection barrier before the filesystem sinks.
    if (!stackDir.startsWith(secretsRoot + path.sep)) {
      throw new Error('Overlay path escapes the git-secrets root');
    }
    return stackDir;
  }

  /** What is in a stack's decrypt folder, except overlays this process is using. */
  private async listLeftovers(nodeSegment: string, stackSegment: string): Promise<string[]> {
    const stackDir = this.resolveStackDir(nodeSegment, stackSegment);
    await this.assertNotLinked(path.join(stackDir, 'overlay'));
    try {
      const names = await fsPromises.readdir(stackDir);
      return names.filter((name) => !this.inUse.has(path.resolve(stackDir, name)));
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return [];
      throw err;
    }
  }

  private async removeLeftovers(nodeSegment: string, stackSegment: string, names: string[]): Promise<RemovalCount> {
    const result = { removed: 0, failed: 0 };
    const stackDir = this.resolveStackDir(nodeSegment, stackSegment);
    for (const name of names) {
      const leftover = path.resolve(stackDir, name);
      if (!leftover.startsWith(stackDir + path.sep)) continue;
      try {
        // Removes a link itself, never what it points to.
        await fsPromises.rm(leftover, { recursive: true, force: true });
        result.removed += 1;
      } catch (err) {
        result.failed += 1;
        this.warnNotRemoved(stackSegment, err);
      }
    }
    try {
      await fsPromises.rmdir(stackDir);
    } catch (err) {
      // Nothing was there, or an overlay in use or not removable is still inside.
      if (errorCode(err) !== 'ENOENT' && errorCode(err) !== 'ENOTEMPTY') {
        result.failed += 1;
        this.warnNotRemoved(stackSegment, err);
      }
    }
    return result;
  }

  private warnNotRemoved(owner: string, err: unknown): void {
    console.warn(
      '[GitOpsSops] Could not remove a leftover decrypt folder of "%s": %s',
      sanitizeForLog(owner),
      sanitizeForLog(errorCode(err) ?? (err as Error).message),
    );
  }

  private async copyTree(srcRoot: string, destRoot: string): Promise<void> {
    const srcBase = path.resolve(srcRoot);
    const destBase = path.resolve(destRoot);
    const secretsRoot = path.resolve(this.rootDir());
    if (!destBase.startsWith(secretsRoot + path.sep)) {
      throw new Error('Overlay destination escapes the git-secrets root');
    }

    const copyRecursive = async (src: string, dest: string): Promise<void> => {
      const resolvedSrc = path.resolve(src);
      const resolvedDest = path.resolve(dest);
      if (!resolvedSrc.startsWith(srcBase + path.sep) && resolvedSrc !== srcBase) {
        throw new Error('Overlay source path escapes the source root');
      }
      if (!resolvedDest.startsWith(destBase + path.sep) && resolvedDest !== destBase) {
        throw new Error('Overlay destination path escapes the overlay directory');
      }
      const entries = await fsPromises.readdir(resolvedSrc, { withFileTypes: true });
      await fsPromises.mkdir(resolvedDest, { recursive: true });
      for (const entry of entries) {
        const safeName = path.basename(entry.name);
        if (safeName !== entry.name) continue;
        const srcPath = path.join(resolvedSrc, safeName);
        const destPath = path.join(resolvedDest, safeName);
        const srcResolved = path.resolve(srcPath);
        const destResolved = path.resolve(destPath);
        if (!srcResolved.startsWith(srcBase + path.sep) && srcResolved !== srcBase) continue;
        if (!destResolved.startsWith(destBase + path.sep)) continue;
        if (entry.isDirectory()) {
          await copyRecursive(srcResolved, destResolved);
        } else if (entry.isFile()) {
          await fsPromises.copyFile(srcResolved, destResolved);
          await fsPromises.chmod(destResolved, 0o600);
        }
      }
    };

    await copyRecursive(srcBase, destBase);
  }
}

/**
 * Whether `candidate` names a decrypt overlay this installation created for this
 * node's stack, or a folder inside one: `<git-secrets>/<nodeId>/<stackName>/<operation uuid>[/...]`.
 *
 * A Git deploy with encrypted inputs runs Compose inside the overlay, so its
 * containers record the overlay as their Compose working folder, or the context
 * directory below it when the Git source has one (`--project-directory`), and
 * the overlay is destroyed once the deploy ends. The project-claim guard reads that
 * recorded folder on the next deploy or delete, so it has to tell the stack's
 * own earlier overlay apart from a folder that belongs to someone else.
 *
 * The path alone proves nothing: another installation on the same Docker host
 * can have the same data path, node id and stack name. So the operation id in it
 * must also be one this installation recorded when it built the overlay. An
 * overlay built before the ids were recorded is refused like any other folder.
 *
 * The match is strict: an absolute, already normalised path (no dot segments,
 * repeated or trailing separators) that starts with the git-secrets base, in
 * its configured or its resolved form (Compose records the resolved working
 * folder), then exactly this node id, this stack name and an operation uuid.
 * Every part of it below the base that still exists must be a real directory
 * rather than a link; a part that cannot be inspected fails closed.
 */
export function isStackDecryptOverlayPath(candidate: string, nodeId: number, stackName: string): boolean {
  return claimStackDecryptOverlayPath(candidate, nodeId, stackName) === 'own';
}

/** `unrecorded`: the path fits, but this installation has no record of creating that overlay. */
export type DecryptOverlayClaim = DecryptOverlayMatch | 'unrecorded';

/** What the project-claim guard may conclude from a recorded working folder. */
export function claimStackDecryptOverlayPath(candidate: string, nodeId: number, stackName: string): DecryptOverlayClaim {
  const { match, operationId } = inspectDecryptOverlayPath(candidate, nodeId, stackName);
  if (match !== 'own') return match;
  return DatabaseService.getInstance().hasStackDecryptOverlay(nodeId, stackName, operationId) ? 'own' : 'unrecorded';
}

/**
 * `unverified`: the path names this stack's overlay, or may, but the folders
 * could not be checked (unreadable, or a link or a file in the path).
 */
export type DecryptOverlayMatch = 'own' | 'unverified' | 'other';

/**
 * The path and folder match alone, without the creation record. Only for checks
 * that add a refusal: a delete asking what it would leave behind counts every
 * matching folder, recorded or not, and keeps "could not check" apart from "not
 * this stack's", or it reports success past containers it could not place.
 */
export function matchStackDecryptOverlayPath(candidate: string, nodeId: number, stackName: string): DecryptOverlayMatch {
  return inspectDecryptOverlayPath(candidate, nodeId, stackName).match;
}

/**
 * Whether a path reads as a decrypt overlay of any installation, node or stack:
 * `.../<node>/<stack>/<operation uuid>[/...]`. The folder above is not checked:
 * `git-secrets` can be a link, and Compose may record the target, whose name
 * another installation chose. It proves nothing about the owner. The claim
 * guard uses it to tell when the record decides.
 */
export function hasDecryptOverlayForm(candidate: string): boolean {
  const parts = path.normalize(candidate).split(path.sep);
  return parts.some((part, at) => /^\d+$/.test(part)
    && isValidStackName(parts[at + 1] ?? '')
    && OVERLAY_OPERATION_ID_RE.test(parts[at + 2] ?? ''));
}

/**
 * The operation id in a matching path, or '' for any other path. A working
 * folder can sit below the overlay (a context directory), so its last segment
 * is not the id.
 */
export function decryptOverlayOperationId(candidate: string, nodeId: number, stackName: string): string {
  return inspectDecryptOverlayPath(candidate, nodeId, stackName).operationId;
}

function inspectDecryptOverlayPath(
  candidate: string,
  nodeId: number,
  stackName: string,
): { match: DecryptOverlayMatch; operationId: string } {
  const answer = (match: DecryptOverlayMatch, operationId = '') => ({ match, operationId });
  if (!Number.isInteger(nodeId) || nodeId <= 0 || !isValidStackName(stackName)) return answer('other');
  if (!path.isAbsolute(candidate) || path.normalize(candidate) !== candidate || candidate.endsWith(path.sep)) return answer('other');
  const configured = path.resolve(gitSecretsAreaBase());
  const bases = [configured];
  let resolvedFormUnknown = false;
  try {
    const real = fs.realpathSync(configured);
    if (real !== configured) bases.push(real);
  } catch (err) {
    // An absent git-secrets area has no resolved form; the configured one
    // stands. Any other failure leaves only the configured form to match, so
    // an own overlay recorded under the resolved form is refused; say why.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      resolvedFormUnknown = true;
      console.warn('[GitOpsDecryptOverlay] Could not resolve the git-secrets area: %s', sanitizeForLog((err as Error).message));
    }
  }
  const nodeSegment = String(nodeId);
  const base = bases.find((root) => {
    const [node, stack, operation] = path.relative(root, candidate).split(path.sep);
    return node === nodeSegment
      && stack === stackName
      && operation !== undefined
      && OVERLAY_OPERATION_ID_RE.test(operation);
  });
  if (base === undefined) {
    // Compose may have recorded the resolved form of an area that cannot be
    // resolved now, so the same tail under a git-secrets folder is not ruled out.
    const tail = candidate.split(path.sep);
    const at = tail.lastIndexOf('git-secrets');
    const sameTail = at >= 0 && tail[at + 1] === nodeSegment && tail[at + 2] === stackName
      && OVERLAY_OPERATION_ID_RE.test(tail[at + 3] ?? '');
    return resolvedFormUnknown && sameTail ? answer('unverified', tail[at + 3]) : answer('other');
  }
  const operationId = path.relative(base, candidate).split(path.sep)[2];
  let part = base;
  for (const segment of path.relative(base, candidate).split(path.sep)) {
    part = path.join(part, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(part);
    } catch (err) {
      // The overlay is gone after its deploy; that is the case this answers.
      // A missing part means nothing below it exists, so the walk stops here.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return answer('own', operationId);
      // Anything else fails closed, so the guard refuses the claim; the log
      // names the real cause the refusal message cannot.
      console.warn(
        '[GitOpsDecryptOverlay] Could not inspect a decrypt folder for "%s", so it is not treated as this stack\'s own: %s',
        sanitizeForLog(stackName),
        sanitizeForLog((err as Error).message),
      );
      return answer('unverified', operationId);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return answer('unverified', operationId);
  }
  // The overlay still exists (its deploy is running, or a crash left it) and
  // every part of it below the base is a real directory.
  return answer('own', operationId);
}

export function scrubOverlayPaths(message: string, dataDir: string): string {
  const overlayRoot = path.join(dataDir, GIT_SECRETS_ROOT_NAME);
  return message.split(overlayRoot).join('[git-secrets-overlay]');
}

export function newOverlayOperationId(): string {
  return crypto.randomUUID();
}
