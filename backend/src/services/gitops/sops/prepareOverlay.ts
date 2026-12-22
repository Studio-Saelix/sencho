import path from 'path';
import { promises as fsPromises } from 'fs';
import type { ComposeInputEntry, GitProjectManifest } from '../../../types/gitProjectManifest';
import type { GitOpsApplicationRow } from '../types';
import { GitOpsDecryptOverlay, newOverlayOperationId, scrubOverlayPaths } from './overlay';
import { SopsIdentityStore, type BlueprintTargetPin } from './identityStore';
import { BLUEPRINT_MARKER_FILENAME, parseBlueprintMarker } from '../../../helpers/blueprintMarker';
import type { OverlayBinding, SecretCapability, SopsFailureClass } from './types';
import { SopsDecryptError } from './decode';
import { classifyInputEncryption, missingRecipientsForCapability, missingRecipientsForInputs, parseSecretCapabilityFromJson } from './capability';
import { isComposePrimaryPath } from './detect';
import { GitOpsStore } from '../store';
import { NodeRegistry } from '../../NodeRegistry';
import { DatabaseService } from '../../DatabaseService';
import { isValidRelativeStackPath } from '../../../utils/validation';
import { readRegularFile } from '../../../utils/regularFileRead';
import { ENV_INPUT_FILE_CAP_BYTES, capabilityOnNodes, deliveredCapabilityEnvPaths } from '../blueprintEnvInputs';

const GIT_OVERLAY_SOURCES = new Set([
  'from_git',
  'git_apply',
  'rollback',
]);

export const SOPS_DIRECT_MUTATION_MESSAGE =
  'This stack has SOPS-encrypted repository secrets. Deploy or update it through Git apply so Sencho can decrypt them in a controlled overlay.';

/** The refusal for an action that would pass a stack's SOPS ciphertext to its containers. */
export function encryptedEnvFileRefusal(file: string, stackName: string): string {
  return `"${file}" in stack "${stackName}" is SOPS-encrypted, and this action would pass its ciphertext to the containers. Deploy it through its Git source or Blueprint rollout, which decrypts it, or replace "${file}" with a plaintext file.`;
}

export function assertGitOverlaySource(source: string): void {
  if (!GIT_OVERLAY_SOURCES.has(source)) {
    throw new Error('Decrypt overlay is only allowed for Git-sourced Compose operations');
  }
}

/**
 * The deploy arms allowed to run against a decrypt overlay. A Git-managed
 * Blueprint apply is one, but only with the binding its dispatcher resolved
 * from hub records; no other caller can name the `blueprint` source into one.
 */
export function assertOverlaySource(ctx: { source: string; overlayBinding?: OverlayBinding }): void {
  if (ctx.source === 'blueprint' && ctx.overlayBinding) return;
  assertGitOverlaySource(ctx.source);
}

export function manifestInputsNeedOverlay(manifest: Pick<GitProjectManifest, 'inputs'>): boolean {
  return manifest.inputs.some((input) => input.encryption === 'sops-age');
}

export function sopsInputsFromManifest(manifest: Pick<GitProjectManifest, 'inputs'>): ComposeInputEntry[] {
  return manifest.inputs.filter((input) => input.encryption === 'sops-age' && input.materializedPath);
}

function capabilityMismatch(error: string): { error: string; failureClass: SopsFailureClass } {
  return { error, failureClass: 'capability_mismatch' };
}

export function sopsInputsFromCapability(
  cap: SecretCapability,
): ComposeInputEntry[] | { error: string; failureClass: SopsFailureClass } {
  const encrypted = cap.inputs.filter((input) => input.encryption === 'sops-age');
  if (cap.requiredRecipients.length > 0 && encrypted.length === 0) {
    return capabilityMismatch(
      'Rollback cannot decrypt this generation because its secret capability does not record encrypted inputs.',
    );
  }
  const inputs: ComposeInputEntry[] = [];
  for (const input of encrypted) {
    if (!input.materializedPath) {
      return capabilityMismatch(
        'Rollback cannot decrypt this generation because its secret capability does not record encrypted file paths.',
      );
    }
    inputs.push({
      sourcePath: input.sourcePath ?? input.materializedPath,
      materializedPath: input.materializedPath,
      role: input.role as ComposeInputEntry['role'],
      dependencyKind: 'env_file',
      ownership: 'managed',
      provenance: 'fetch',
      sensitivity: 'high',
      contentSha256: null,
      sizeBytes: null,
      state: 'present',
      deletionAuthority: 'sencho',
      note: null,
      encryption: 'sops-age',
      sopsRecipients: input.recipientIds,
    });
  }
  return inputs;
}

export async function buildGitOpsDecryptOverlay(args: {
  stackName: string;
  nodeId: number;
  applicationId: string;
  generationId: string;
  commitSha: string;
  operationId?: string;
  sourceRoot: string;
  manifest: Pick<GitProjectManifest, 'inputs'>;
  /**
   * The stack whose identities open these files, when it is not `stackName`:
   * a Blueprint stack on the hub decrypts with its source stack's identities.
   */
  identityStackName?: string;
  /**
   * The identities to decrypt with, when the caller already resolved them from
   * a scope other than the stack's own (a node's Blueprint keys).
   */
  identityByRecipient?: Map<string, string>;
}): Promise<{ overlayDir: string; binding: OverlayBinding; operationId: string } | null> {
  const inputs = sopsInputsFromManifest(args.manifest);
  if (inputs.length === 0) return null;

  const operationId = args.operationId ?? newOverlayOperationId();
  const binding: OverlayBinding = {
    applicationId: args.applicationId,
    commitSha: args.commitSha,
    generationId: args.generationId,
    operationId,
    stackName: args.stackName,
    nodeId: args.nodeId,
  };

  const identityByRecipient = args.identityByRecipient ?? SopsIdentityStore.getInstance().getIdentityMap(
    args.applicationId,
    args.identityStackName ?? args.stackName,
  );

  try {
    const overlayDir = await GitOpsDecryptOverlay.getInstance().buildFromTree({
      sourceRoot: args.sourceRoot,
      binding,
      inputs,
      identityByRecipient,
    });
    return { overlayDir, binding, operationId };
  } catch (err) {
    const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
    if (err instanceof SopsDecryptError) {
      throw new SopsDecryptError(err.code, scrubOverlayPaths(err.message, dataDir));
    }
    throw err;
  }
}

export async function destroyGitOpsOverlay(binding: OverlayBinding): Promise<void> {
  await GitOpsDecryptOverlay.getInstance().destroy(binding.nodeId, binding.stackName, binding.operationId);
}

/** The capability view of one restored input, for the per-file readiness rule. */
function capabilityInputOf(input: ComposeInputEntry): SecretCapability['inputs'][number] {
  return {
    role: input.role,
    encryption: input.encryption ?? 'none',
    recipientIds: input.sopsRecipients ?? [],
    sourcePath: input.sourcePath,
    materializedPath: input.materializedPath,
  };
}

export async function prepareRecoveryComposeOverlay(args: {
  stackName: string;
  nodeId: number;
  gitopsGenerationId: string;
  /**
   * From the hub-to-node rollback hop only: the hub and Blueprint this node's
   * own keys must be pinned to. A node has no GitOps rows of its own, so this
   * is the only way its Blueprint stack's restored ciphertext is decrypted.
   */
  blueprintKeyPin?: BlueprintTargetPin;
}): Promise<{ overlayDir: string; binding: OverlayBinding } | { error: string; failureClass: SopsFailureClass } | null> {
  const store = GitOpsStore.getInstance();
  const genRow = store.getGeneration(args.gitopsGenerationId);
  if (!genRow) {
    return args.blueprintKeyPin ? prepareNodeBlueprintRecoveryOverlay({ ...args, blueprintKeyPin: args.blueprintKeyPin }) : null;
  }
  const direct = store.getLiveDirectApplication(args.stackName);
  // A Direct stack decrypts with its own identities. A Blueprint stack on the
  // hub decrypts with its source stack's identities, and only when hub records
  // tie this stack to the generation: never on the strength of the stack's
  // marker, which any file on disk could claim.
  const owner = direct
    ? { app: direct, identityStackName: args.stackName }
    : hubBlueprintRecoveryOwner(args.stackName, args.nodeId, genRow.application_id);
  if (!owner) {
    return args.blueprintKeyPin ? prepareNodeBlueprintRecoveryOverlay({ ...args, blueprintKeyPin: args.blueprintKeyPin }) : null;
  }
  const { app } = owner;
  const stored = parseSecretCapabilityFromJson(genRow.secret_capability_json);
  const cap = direct ? stored : capabilityOnNodes(stored);
  const identityMap = SopsIdentityStore.getInstance().getIdentityMap(app.id, owner.identityStackName);
  const available = new Set(identityMap.keys());

  // The recorded inputs come first, and the key a generation names is the
  // refusal an operator can act on, so it is reported before the files the
  // generation never classified are read.
  let recorded: ComposeInputEntry[] = [];
  if (cap && cap.requiredRecipients.length > 0) {
    const missing = missingRecipientsForCapability(cap, available);
    if (missing.length > 0) {
      return {
        error: `Rollback requires age recipient(s) that are not available on this node: ${missing.join(', ')}`,
        failureClass: 'missing_key',
      };
    }
    const inputsOrError = sopsInputsFromCapability(cap);
    if ('error' in inputsOrError) return inputsOrError;
    recorded = inputsOrError;
  }

  // The restored bytes are the authority for a file the generation did not
  // classify as encrypted, whatever its capability recorded for other files. A
  // generation can hold recipients for a recognized encrypted `env_file` while
  // its synced sibling `.env` was classified as plaintext, and Compose would
  // interpolate that ciphertext. Each restored file that is an age document is
  // verified against the identities on this node: decryptable when any one of
  // its recipients is available, refused before Compose when none is. A file
  // both sets name keeps the role and path the generation recorded.
  const restored = await restoredEncryptedEnvInputs({
    stackName: args.stackName,
    nodeId: args.nodeId,
    capability: cap,
    blueprintDelivered: !direct,
  });
  // A recorded path may keep discovery's trailing slash; the restored read
  // names the same file without it.
  const fileKey = (input: ComposeInputEntry): string => (input.materializedPath ?? '').replace(/\/+$/, '');
  const recordedPaths = new Set(recorded.map(fileKey));
  const discovered = restored.filter((input) => !recordedPaths.has(fileKey(input)));
  const missingRestored = missingRecipientsForInputs(discovered.map(capabilityInputOf), available);
  if (missingRestored.length > 0) {
    return {
      error: `Rollback requires age recipient(s) that are not available on this node: ${missingRestored.join(', ')}`,
      failureClass: 'missing_key',
    };
  }
  const inputs = [...recorded, ...discovered];
  if (inputs.length === 0) return null;

  const sourceRoot = path.join(NodeRegistry.getInstance().getComposeDir(args.nodeId), args.stackName);
  const overlay = await buildGitOpsDecryptOverlay({
    stackName: args.stackName,
    nodeId: args.nodeId,
    applicationId: app.id,
    generationId: args.gitopsGenerationId,
    commitSha: genRow.commit_sha,
    operationId: newOverlayOperationId(),
    sourceRoot,
    manifest: { inputs },
    identityStackName: owner.identityStackName,
  });
  return overlay;
}

/**
 * Recovery of a Blueprint stack on a node, with the node's own keys.
 *
 * The stack's marker decides only whether the stack belongs to the Blueprint
 * the hub named; the key pin decides what decrypts. Only keys already pinned
 * to that hub and Blueprint are used: a key that never opened this Blueprint's
 * files has no claim on a restore of them. The restored env files are read for
 * ciphertext the same way as every recovery, including the files the marker
 * records as delivered.
 */
async function prepareNodeBlueprintRecoveryOverlay(args: {
  stackName: string;
  nodeId: number;
  gitopsGenerationId: string;
  blueprintKeyPin: BlueprintTargetPin;
}): Promise<{ overlayDir: string; binding: OverlayBinding } | { error: string; failureClass: SopsFailureClass } | null> {
  const stackDir = path.resolve(NodeRegistry.getInstance().getComposeDir(args.nodeId), args.stackName);
  // Read like the env files below: a FIFO or other special file in the
  // marker's place is no marker, and never makes the rollback wait.
  const markerRead = await readRegularFile(path.join(stackDir, BLUEPRINT_MARKER_FILENAME));
  if (markerRead.status === 'not_regular' || markerRead.status === 'too_large') {
    console.warn('[GitOps] Rollback found the Blueprint marker of a stack is not a regular file; it is treated as no marker');
  }
  const marker = markerRead.status === 'ok' ? parseBlueprintMarker(markerRead.bytes.toString('utf8')) : null;
  if (!marker || marker.blueprintId !== args.blueprintKeyPin.blueprintId) return null;

  const scoped = SopsIdentityStore.getInstance().blueprintTargetIdentityMap(args.stackName, args.blueprintKeyPin);
  const unpinned = new Set(
    SopsIdentityStore.getInstance().listBlueprintTarget(args.stackName)
      .filter((key) => key.pin === null)
      .map((key) => key.recipient),
  );
  const identities = new Map([...scoped.identities].filter(([recipient]) => !unpinned.has(recipient)));

  const inputs = await restoredEncryptedEnvInputs({
    stackName: args.stackName,
    nodeId: args.nodeId,
    capability: null,
    extraPaths: (marker.envInputs ?? []).map((entry) => entry.path),
  });
  if (inputs.length === 0) return null;
  const missing = missingRecipientsForInputs(inputs.map(capabilityInputOf), new Set(identities.keys()));
  if (missing.length > 0) {
    return {
      error: `Rollback requires age recipient(s) that are not available on this node: ${missing.join(', ')}`,
      failureClass: 'missing_key',
    };
  }
  const overlay = await buildGitOpsDecryptOverlay({
    stackName: args.stackName,
    nodeId: args.nodeId,
    applicationId: marker.applicationId ?? 'unknown',
    generationId: args.gitopsGenerationId,
    commitSha: 'n/a',
    operationId: newOverlayOperationId(),
    sourceRoot: stackDir,
    manifest: { inputs },
    identityByRecipient: identities,
  });
  if (overlay) {
    const { recordBlueprintDecryptAudit } = await import('../hubBlueprintDecrypt');
    recordBlueprintDecryptAudit({
      nodeId: args.nodeId,
      stackName: args.stackName,
      blueprintId: args.blueprintKeyPin.blueprintId,
      generationId: args.gitopsGenerationId,
      paths: inputs.map((input) => input.materializedPath ?? input.sourcePath ?? ''),
      recipients: [...new Set(inputs.flatMap((input) => (input.sopsRecipients ?? []).filter((r) => identities.has(r))))],
      action: 'rollback',
    });
  }
  return overlay;
}

/**
 * The hub application a Blueprint stack's recovery may decrypt for, read from
 * hub records alone: the generation's application must be a live Git-managed
 * Blueprint application whose Blueprint is this stack, on the hub's own node.
 * Anything else answers null, and the recovery's own refusal then stops a
 * restore over ciphertext before Compose runs.
 */
function hubBlueprintRecoveryOwner(
  stackName: string,
  nodeId: number,
  applicationId: string,
): { app: GitOpsApplicationRow; identityStackName: string } | null {
  const app = GitOpsStore.getInstance().getApplication(applicationId);
  if (!app || app.target_mode !== 'blueprint' || app.lifecycle_status !== 'active') return null;
  if (!app.blueprint_id || !app.configured_source_stack_name) return null;
  if (DatabaseService.getInstance().getBlueprint(app.blueprint_id)?.name !== stackName) return null;
  if (nodeId !== NodeRegistry.getInstance().getDefaultNodeId()) return null;
  return { app, identityStackName: app.configured_source_stack_name };
}

/** Why a delivered env file cannot be classified, in the words a rollback refusal uses. */
const NOT_A_DIRECTORY = 'a directory on its path is no longer a directory';

function deliveredEnvRefusal(rel: string, stackName: string, why: string): Error {
  return new Error(
    `Rollback could not verify whether "${rel}" in stack "${stackName}" is encrypted: ${why}. Restore the file as the rollout delivered it, or remove it, then roll back again.`,
  );
}

/**
 * Read an env file a Blueprint rollout delivered, or null when it is absent.
 * Read as the rollout wrote it: refuses, naming the file, one that is not a
 * regular file, sits behind a linked directory, or is larger than a rollout
 * delivers, because its encryption cannot be known without reading what the
 * rollout never wrote.
 */
async function readDeliveredEnvFile(realStack: string, rel: string, stackName: string): Promise<Buffer | null> {
  const expectedParent = path.resolve(realStack, path.dirname(rel));
  let parent: string;
  try {
    parent = await fsPromises.realpath(expectedParent);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    // A directory further up the path replaced by a file.
    if (code === 'ENOTDIR') throw deliveredEnvRefusal(rel, stackName, NOT_A_DIRECTORY);
    throw new Error(`Rollback could not read "${rel}" for stack "${stackName}" to verify whether it is encrypted`, { cause: err });
  }
  if (parent !== expectedParent) throw deliveredEnvRefusal(rel, stackName, 'a directory on its path is a link');
  let read: Awaited<ReturnType<typeof readRegularFile>>;
  try {
    read = await readRegularFile(path.join(parent, path.basename(rel)), { noFollow: true, maxBytes: ENV_INPUT_FILE_CAP_BYTES });
  } catch (err) {
    // The file's own directory replaced by a file: its path resolves, but
    // nothing can be opened beneath it.
    if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') throw deliveredEnvRefusal(rel, stackName, NOT_A_DIRECTORY);
    throw new Error(`Rollback could not read "${rel}" for stack "${stackName}" to verify whether it is encrypted`, { cause: err });
  }
  if (read.status === 'absent') return null;
  if (read.status === 'too_large') {
    throw deliveredEnvRefusal(rel, stackName, `it is larger than the ${ENV_INPUT_FILE_CAP_BYTES / 1024} KiB a rollout delivers`);
  }
  if (read.status === 'not_regular') throw deliveredEnvRefusal(rel, stackName, 'it is no longer a regular file in the stack');
  return read.bytes;
}

/**
 * Read any other env candidate the way recovery always has: a link is
 * followed, there is no size cap, and an absent file is skipped. A file that is
 * not a regular file (a link to `/dev/null`, a FIFO, a directory) holds no age
 * document a rollback could decrypt, so it is skipped as well, and the read
 * never blocks on one while the rollback holds the stack lease.
 */
async function readCandidateEnvFile(target: string, rel: string, stackName: string): Promise<Buffer | null> {
  let read: Awaited<ReturnType<typeof readRegularFile>>;
  try {
    read = await readRegularFile(target);
  } catch (err) {
    throw new Error(`Rollback could not read "${rel}" for stack "${stackName}" to verify whether it is encrypted`, { cause: err });
  }
  return read.status === 'ok' ? read.bytes : null;
}

/**
 * Env inputs at the stack root whose restored bytes are still age ciphertext.
 *
 * Read for every recovery, not only a generation whose capability names no
 * recipient: the stored capability says what the generation recorded, while the
 * restored bytes say what is on disk now, and only the second covers a synced
 * sibling `.env` an older generation classified as plaintext. `.env` and the
 * configured project env files are the same set the direct-mutation guard
 * reads, and the generation's own recorded paths are added so a secret stored
 * below the stack root is covered too, under the role the generation gave it,
 * so a dotenv secret keeps the output form that role selects. A file that is
 * not an age document is skipped, which is what keeps a genuinely plaintext
 * generation on the plain path. The recipients come from the file itself.
 */
async function restoredEncryptedEnvInputs(args: {
  stackName: string;
  nodeId: number;
  capability: SecretCapability | null;
  /**
   * True for a Blueprint stack on the hub, whose generation's env inputs are
   * the files the rollout delivered to it.
   */
  blueprintDelivered?: boolean;
  /** More stack-relative env files to read: those a Blueprint marker records as delivered. */
  extraPaths?: readonly string[];
}): Promise<ComposeInputEntry[]> {
  const stackDir = path.resolve(
    NodeRegistry.getInstance().getComposeDir(args.nodeId),
    args.stackName,
  );
  const candidates = new Map<string, string>([['.env', 'env']]);
  // The env files a Blueprint rollout delivered are read as the rollout wrote
  // them: a regular file in the stack, reached through no linked directory, and
  // no larger than a rollout delivers. That is the marker's paths on a node,
  // and the env inputs of a Blueprint generation on the hub. Every other input
  // (a Direct stack's files, a Blueprint's non-env inputs, the configured
  // project env files, an unlisted stack-root `.env`) is read as recovery
  // always read it.
  const delivered = new Set<string>();
  for (const input of args.capability?.inputs ?? []) {
    // A compose file is refused as an encrypted input everywhere else, and it
    // is not read here either.
    if (isComposePrimaryPath(input.role)) continue;
    // Discovery may record a trailing slash (`app.env/`); the file is the same
    // one, and the delivered set below names it without the slash.
    const rel = (input.materializedPath ?? input.sourcePath)?.replace(/\/+$/, '');
    if (rel && isValidRelativeStackPath(rel) && rel !== '') candidates.set(rel, input.role);
  }
  if (args.blueprintDelivered) {
    for (const rel of deliveredCapabilityEnvPaths(args.capability)) {
      if (isValidRelativeStackPath(rel)) delivered.add(rel);
    }
  }
  for (const name of DatabaseService.getInstance().getStackProjectEnvFiles(args.nodeId, args.stackName)) {
    if (name && isValidRelativeStackPath(name) && name !== '') candidates.set(name, 'env');
  }
  for (const name of args.extraPaths ?? []) {
    if (name && isValidRelativeStackPath(name) && name !== '') {
      if (!candidates.has(name)) candidates.set(name, 'env');
      delivered.add(name);
    }
  }

  let realStack: string;
  try {
    realStack = await fsPromises.realpath(stackDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`Rollback could not open stack "${args.stackName}" to verify its env files`, { cause: err });
  }

  const inputs: ComposeInputEntry[] = [];
  for (const [rel, role] of candidates) {
    const target = path.resolve(stackDir, rel);
    if (!target.startsWith(stackDir + path.sep)) continue;
    // Every read is non-blocking and proves the file regular through the
    // descriptor it reads, so a FIFO cannot hold the rollback, and its stack
    // lease, for ever.
    const read = delivered.has(rel)
      ? await readDeliveredEnvFile(realStack, rel, args.stackName)
      : await readCandidateEnvFile(target, rel, args.stackName);
    if (read === null) continue;
    const content = read.toString('utf8');
    const classified = classifyInputEncryption(content, role);
    if (classified.encryption !== 'sops-age') continue;
    inputs.push({
      sourcePath: rel,
      materializedPath: rel,
      role: role as ComposeInputEntry['role'],
      dependencyKind: 'env_file',
      ownership: 'managed',
      provenance: 'fetch',
      sensitivity: 'high',
      contentSha256: null,
      sizeBytes: null,
      state: 'present',
      deletionAuthority: 'sencho',
      note: null,
      encryption: 'sops-age',
      sopsRecipients: classified.sopsRecipients,
    });
  }
  return inputs;
}
