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

export type OverlaySweepResult =
  | { status: 'swept'; removed: number; failed: number }
  /** An operation, in this process or another one on the data folder, is using an overlay. */
  | { status: 'in_use' };

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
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
   * ends, so the lock tells a running operation in any process on this data
   * folder apart from files a stopped one left, which no age can. SQLite
   * provides the lock because Node has no file lock of its own; the file never
   * holds data.
   */
  private claim(overlayDir: string): void {
    if (!this.useLock) {
      const lock = this.openLock(USE_LOCK_WAIT_MS);
      try {
        // A read inside an open transaction keeps the shared lock.
        lock.exec('BEGIN');
        lock.prepare('SELECT count(*) FROM sqlite_master').get();
      } catch (err) {
        lock.close();
        if (errorCode(err) === 'SQLITE_BUSY') {
          throw new Error(
            'Another Sencho process on this data folder is removing leftover decrypted files. Try again in a moment.',
            { cause: err },
          );
        }
        throw err;
      }
      this.useLock = lock;
    }
    this.inUse.add(overlayDir);
  }

  private release(overlayDir: string): void {
    this.inUse.delete(overlayDir);
    if (this.inUse.size > 0) return;
    this.useLock?.close();
    this.useLock = null;
  }

  private openLock(timeout: number): Database.Database {
    const secretsRoot = path.resolve(this.rootDir());
    fs.mkdirSync(secretsRoot, { recursive: true, mode: 0o700 });
    return new Database(path.join(secretsRoot, USE_LOCK_FILE), { timeout });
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
      return await this.populate(args, overlayDir, sourceRoot);
    } catch (err) {
      await this.destroy(args.binding.nodeId, args.binding.stackName, args.binding.operationId);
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
    const lock = this.openLock(0);
    try {
      try {
        lock.exec('BEGIN EXCLUSIVE');
      } catch (err) {
        if (errorCode(err) === 'SQLITE_BUSY') return { status: 'in_use' };
        throw err;
      }
      const total = { removed: 0, failed: 0 };
      for (const node of await fsPromises.readdir(secretsRoot, { withFileTypes: true })) {
        // Links are not directories here, so one is never entered.
        if (!node.isDirectory() || !/^[1-9]\d*$/.test(node.name)) continue;
        for (const stack of await fsPromises.readdir(path.join(secretsRoot, node.name), { withFileTypes: true })) {
          if (!stack.isDirectory()) continue;
          const result = await this.removeStackLeftovers(node.name, stack.name);
          total.removed += result.removed;
          total.failed += result.failed;
        }
      }
      return { status: 'swept', ...total };
    } finally {
      lock.close();
    }
  }

  /**
   * Remove the overlays a deleted stack left. One that an operation of this
   * process is still using (a validation does not hold the stack's lock) stays
   * and is removed by that operation when it ends.
   */
  async destroyStackLeftovers(nodeId: number, stackName: string): Promise<{ removed: number; failed: number }> {
    assertSafeNodeId(nodeId);
    return this.removeStackLeftovers(String(nodeId), validatedStackSegment(stackName));
  }

  private async removeStackLeftovers(
    nodeSegment: string,
    stackSegment: string,
  ): Promise<{ removed: number; failed: number }> {
    const result = { removed: 0, failed: 0 };
    const secretsRoot = path.resolve(this.rootDir());
    const stackDir = path.resolve(secretsRoot, nodeSegment, stackSegment);
    // Inline js/path-injection barrier before the filesystem sinks.
    if (!stackDir.startsWith(secretsRoot + path.sep)) {
      throw new Error('Overlay path escapes the git-secrets root');
    }
    try {
      await this.assertNotLinked(path.join(stackDir, 'overlay'));
      for (const name of await fsPromises.readdir(stackDir)) {
        const leftover = path.resolve(stackDir, name);
        if (!leftover.startsWith(stackDir + path.sep) || this.inUse.has(leftover)) continue;
        try {
          // Removes a link itself, never what it points to.
          await fsPromises.rm(leftover, { recursive: true, force: true });
          result.removed += 1;
        } catch (err) {
          result.failed += 1;
          this.warnNotRemoved(stackSegment, err);
        }
      }
      await fsPromises.rmdir(stackDir);
    } catch (err) {
      // Nothing was left, or an overlay in use or not removable is still inside.
      if (errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTEMPTY') return result;
      result.failed += 1;
      this.warnNotRemoved(stackSegment, err);
    }
    return result;
  }

  private warnNotRemoved(stackName: string, err: unknown): void {
    console.warn(
      '[GitOpsSops] Could not remove a leftover decrypt folder of "%s": %s',
      sanitizeForLog(stackName),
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

export function scrubOverlayPaths(message: string, dataDir: string): string {
  const overlayRoot = path.join(dataDir, GIT_SECRETS_ROOT_NAME);
  return message.split(overlayRoot).join('[git-secrets-overlay]');
}

export function newOverlayOperationId(): string {
  return crypto.randomUUID();
}
