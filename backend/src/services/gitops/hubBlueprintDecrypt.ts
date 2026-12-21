/**
 * Decrypt overlay for a Git-managed Blueprint apply on the hub's own node.
 *
 * The hub holds the source stack's age identities, so its own target decrypts
 * where the key already lives and neither the key nor a value crosses a node
 * boundary. Everything that decides the decrypt comes from the dispatcher,
 * which resolved it from hub records: the application, its generation, and
 * the application's source stack whose identities open the files. The bytes
 * decrypted are only the ones this apply delivered, checked on disk by sha256
 * under the same stack lock that wrote them. A marker on disk decides nothing.
 */
import path from 'path';
import { promises as fsPromises } from 'fs';
import { createHash } from 'crypto';
import type { ComposeInputEntry } from '../../types/gitProjectManifest';
import { buildGitOpsDecryptOverlay } from './sops/prepareOverlay';
import { SopsDecryptError } from './sops/decode';
import { SopsIdentityStore } from './sops/identityStore';
import { classifyInputEncryption, missingRecipientsForInputs } from './sops/capability';
import type { OverlayBinding } from './sops/types';
import type { GitOpsApplicationRow, GitOpsGenerationRow } from './types';
import type { ParsedEnvInputFile } from './blueprintEnvInputs';
import { DatabaseService } from '../DatabaseService';

/** What the dispatcher resolved from hub records for a hub-local decrypt. */
export interface HubDecryptBinding {
  application: GitOpsApplicationRow;
  generation: GitOpsGenerationRow;
}

export async function openHubBlueprintOverlay(args: {
  stackName: string;
  nodeId: number;
  stackDir: string;
  files: readonly ParsedEnvInputFile[];
  binding: HubDecryptBinding;
}): Promise<OpenedOverlay | null> {
  const { application, generation } = args.binding;
  const identityStackName = application.configured_source_stack_name;
  if (application.target_mode !== 'blueprint' || !identityStackName || generation.application_id !== application.id) {
    throw new Error('The decrypt binding does not name a Git-managed Blueprint generation.');
  }
  const identities = SopsIdentityStore.getInstance().getIdentityMap(application.id, identityStackName);
  return openDeliveredOverlay({
    stackName: args.stackName,
    nodeId: args.nodeId,
    stackDir: args.stackDir,
    files: args.files,
    identities,
    applicationId: application.id,
    generationId: generation.id,
    commitSha: generation.commit_sha,
    missingKeyRemedy: "Add the key in the source's Repository secrets, then retry.",
  });
}

/** The hub and Blueprint a node's own keys must be pinned to, as the hub hop named them. */
export interface TargetDecryptBinding {
  hubInstanceId: string;
  blueprintId: number;
  /** From the hub's marker for this apply; overlay metadata only, never a key choice. */
  applicationId: string;
  generationId: string;
}

/**
 * Decrypt overlay for a Blueprint apply on a node, with the node's own keys.
 * Only keys pinned to this hub and Blueprint, or not pinned yet, are used; the
 * caller pins the latter once the deploy succeeds. A key a Direct Git stack of
 * the same name holds is outside that scope and never considered.
 */
export async function openTargetBlueprintOverlay(args: {
  stackName: string;
  nodeId: number;
  stackDir: string;
  files: readonly ParsedEnvInputFile[];
  binding: TargetDecryptBinding;
}): Promise<OpenedOverlay | null> {
  const store = SopsIdentityStore.getInstance();
  const { identities, unpinnedIds } = store.blueprintTargetIdentityMap(args.stackName, {
    hubInstanceId: args.binding.hubInstanceId,
    blueprintId: args.binding.blueprintId,
  });
  // Read before the overlay exists: nothing after it may throw and leave
  // decrypted files behind.
  const keys = store.listBlueprintTarget(args.stackName);
  const opened = await openDeliveredOverlay({
    stackName: args.stackName,
    nodeId: args.nodeId,
    stackDir: args.stackDir,
    files: args.files,
    identities,
    applicationId: args.binding.applicationId,
    generationId: args.binding.generationId,
    commitSha: 'n/a',
    missingKeyRemedy: 'Create a key for this Blueprint on this node, add its recipient to .sops.yaml, re-encrypt, then retry.',
  });
  if (!opened) return null;
  const used = new Set(opened.recipients);
  const unpinnedUsed = unpinnedIds.filter((id) => {
    const key = keys.find((entry) => entry.id === id);
    return key !== undefined && used.has(key.recipient);
  });
  return { ...opened, unpinnedIds: unpinnedUsed };
}

export interface OpenedOverlay {
  overlayDir: string;
  binding: OverlayBinding;
  /** The decrypted paths and the recipient ids that open them, for the audit row. */
  paths: string[];
  recipients: string[];
  /** Node keys that opened these files and were not pinned yet; pinned after a successful deploy. */
  unpinnedIds: string[];
}

async function openDeliveredOverlay(args: {
  stackName: string;
  nodeId: number;
  stackDir: string;
  files: readonly ParsedEnvInputFile[];
  identities: Map<string, string>;
  applicationId: string;
  generationId: string;
  commitSha: string;
  missingKeyRemedy: string;
}): Promise<OpenedOverlay | null> {
  const encrypted = args.files.filter((file) => file.encryption === 'sops-age');
  if (encrypted.length === 0) return null;

  const inputs: ComposeInputEntry[] = [];
  for (const file of encrypted) {
    const abs = path.resolve(args.stackDir, file.path);
    if (!abs.startsWith(args.stackDir + path.sep)) throw new Error(`"${file.path}" is outside the stack directory.`);
    const bytes = await fsPromises.readFile(abs);
    if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
      throw new Error(`"${file.path}" changed on disk before it could be decrypted, so the deploy was stopped.`);
    }
    const classified = classifyInputEncryption(bytes.toString('utf8'), 'env');
    if (classified.encryption !== 'sops-age') {
      throw new Error(`"${file.path}" is not an age-encrypted SOPS document.`);
    }
    inputs.push({
      sourcePath: file.path,
      materializedPath: file.path,
      role: 'env',
      dependencyKind: 'env_file',
      ownership: 'managed',
      provenance: 'fetch',
      sensitivity: 'high',
      contentSha256: file.sha256,
      sizeBytes: bytes.length,
      state: 'present',
      deletionAuthority: 'sencho',
      note: null,
      encryption: 'sops-age',
      sopsRecipients: classified.sopsRecipients,
    });
  }

  const held = new Set(args.identities.keys());
  const missing = missingRecipientsForInputs(
    inputs.map((input) => ({
      role: 'env',
      encryption: 'sops-age',
      recipientIds: input.sopsRecipients ?? [],
      sourcePath: input.sourcePath,
      materializedPath: input.materializedPath,
    })),
    held,
  );
  if (missing.length > 0) {
    throw Object.assign(
      new Error(`No age key on this node opens the encrypted environment files (recipients ${missing.join(', ')}). ${args.missingKeyRemedy}`),
      { code: 'missing_key' },
    );
  }

  let overlay: Awaited<ReturnType<typeof buildGitOpsDecryptOverlay>>;
  try {
    overlay = await buildGitOpsDecryptOverlay({
      stackName: args.stackName,
      nodeId: args.nodeId,
      applicationId: args.applicationId,
      generationId: args.generationId,
      commitSha: args.commitSha,
      sourceRoot: args.stackDir,
      manifest: { inputs },
      identityByRecipient: args.identities,
    });
  } catch (err) {
    // The recipient check above compares recipient names only: it cannot tell
    // whether what a file holds for this node's recipient opens that file.
    // When it does not, say that, not the cipher's own wording.
    if (err instanceof SopsDecryptError && (err.code === 'decrypt_failed' || err.code === 'wrong_identity')) {
      throw new Error(keyDoesNotDecryptMessage(encrypted.map((file) => file.path)), { cause: err });
    }
    throw err;
  }
  if (!overlay) return null;
  return {
    overlayDir: overlay.overlayDir,
    binding: overlay.binding,
    paths: encrypted.map((file) => file.path),
    recipients: [...new Set(inputs.flatMap((input) => (input.sopsRecipients ?? []).filter((r) => held.has(r))))],
    unpinnedIds: [],
  };
}

/** A node holds a key for a file's recipient, and that key does not decrypt the file. */
export function keyDoesNotDecryptMessage(paths: readonly string[]): string {
  const which = paths.length === 1 ? `"${paths[0]}"` : `One of ${paths.map((p) => `"${p}"`).join(', ')}`;
  return `${which} names a recipient this node holds a key for, but that key does not decrypt it. When what the file holds for this node was made for another file, run sops rotate -i on the file with a key that still opens it, which encrypts it again for every recipient it lists (sops updatekeys does not, because the recipients already match). When no key opens it, for example because it was changed after it was encrypted, encrypt it again from its plaintext values. Push the commit, then roll it out.`;
}

/**
 * One audit row per decrypting apply or rollback: which Blueprint and
 * generation, which files, which recipient ids opened them. Never a value.
 */
export function recordBlueprintDecryptAudit(args: {
  nodeId: number;
  stackName: string;
  blueprintId: number;
  generationId: string | null;
  paths: readonly string[];
  recipients: readonly string[];
  action: 'apply' | 'rollback';
}): void {
  DatabaseService.getInstance().insertAuditLog({
    timestamp: Date.now(),
    username: 'system',
    method: 'POST',
    path: args.action === 'apply' ? '/api/blueprints/apply-local' : `/api/stacks/${args.stackName}/rollback`,
    status_code: 200,
    node_id: args.nodeId,
    ip_address: 'hub',
    summary: `Decrypted environment files for Blueprint ${args.blueprintId} (generation ${args.generationId ?? 'unknown'}, ${args.action}) on stack "${args.stackName}": ${args.paths.join(', ')} with recipients ${args.recipients.join(', ')}`,
  });
}
