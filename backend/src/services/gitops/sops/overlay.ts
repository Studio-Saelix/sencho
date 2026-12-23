import crypto from 'crypto';
import fs from 'fs';
import { promises as fsPromises } from 'fs';
import path from 'path';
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

function assertBindingFields(binding: OverlayBinding): void {
  assertSafeNodeId(binding.nodeId);
  validatedStackSegment(binding.stackName);
  validatedOperationSegment(binding.operationId);
}

export class GitOpsDecryptOverlay {
  private static instance: GitOpsDecryptOverlay | null = null;

  static getInstance(): GitOpsDecryptOverlay {
    if (!this.instance) this.instance = new GitOpsDecryptOverlay();
    return this.instance;
  }

  static resetForTests(): void {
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

    // Recorded before the overlay exists, so Compose never runs from a folder
    // the project-claim guard would not recognize later. Every overlay is
    // recorded: a deploy, a rollback, a restore, and the validation of a
    // candidate, which starts no container.
    DatabaseService.getInstance().recordStackDecryptOverlay(
      args.binding.nodeId,
      args.binding.stackName,
      args.binding.operationId,
    );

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

    try {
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
    } catch (err) {
      await this.destroy(args.binding.nodeId, args.binding.stackName, args.binding.operationId);
      throw err;
    }
  }

  async destroy(nodeId: number, stackName: string, operationId: string): Promise<void> {
    const overlayDir = this.resolveOverlayDir(nodeId, stackName, operationId);
    const secretsRoot = path.resolve(this.rootDir());
    const overlayResolved = path.resolve(overlayDir);
    if (!overlayResolved.startsWith(secretsRoot + path.sep)) {
      throw new Error('Overlay path escapes the git-secrets root');
    }
    await fsPromises.rm(overlayResolved, { recursive: true, force: true });
  }

  async sweepStale(maxAgeMs = 24 * 60 * 60 * 1000): Promise<number> {
    const secretsRoot = path.resolve(this.rootDir());
    if (!fs.existsSync(secretsRoot)) return 0;
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    const walk = async (dir: string): Promise<void> => {
      const resolvedDir = path.resolve(dir);
      if (!resolvedDir.startsWith(secretsRoot + path.sep) && resolvedDir !== secretsRoot) return;
      const entries = await fsPromises.readdir(resolvedDir, { withFileTypes: true });
      for (const entry of entries) {
        const safeName = path.basename(entry.name);
        if (safeName !== entry.name) continue;
        const full = path.join(resolvedDir, safeName);
        const fullResolved = path.resolve(full);
        if (!fullResolved.startsWith(secretsRoot + path.sep)) continue;
        if (entry.isDirectory()) {
          const metaPath = path.join(fullResolved, '.sencho-overlay.json');
          const metaResolved = path.resolve(metaPath);
          if (metaResolved.startsWith(fullResolved + path.sep) && fs.existsSync(metaResolved)) {
            const stat = await fsPromises.stat(fullResolved);
            if (stat.mtimeMs < cutoff) {
              await fsPromises.rm(fullResolved, { recursive: true, force: true });
              removed += 1;
              continue;
            }
          }
          await walk(fullResolved);
        }
      }
    };
    await walk(secretsRoot);
    return removed;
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
