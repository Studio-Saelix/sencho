/**
 * Shared deployed-stack deletion lifecycle (manual DELETE + Blueprint withdrawLocal).
 *
 * prepared -> (down, optional volume prune, FS delete) -> ready transaction that
 * retires full-stack recovery generations and service_update_recovery rows, then
 * sweeper removes ready tombstone tags/overrides.
 */
import { randomUUID } from 'crypto';
import Docker from 'dockerode';
import fs from 'fs/promises';
import path from 'path';
import {
  DatabaseService,
  type StackUpdateCleanupPendingRow,
} from './DatabaseService';
import { ComposeDownFailedError, ComposeProjectClaimError, ComposeService } from './ComposeService';
import DockerController from './DockerController';
import { FileSystemService } from './FileSystemService';
import { GitProjectManifestService } from './GitProjectManifestService';
import { NodeRegistry } from './NodeRegistry';
import { MeshService } from './MeshService';
import { NotificationService } from './NotificationService';
import { StackOpLockService, stackOpSkipMessage } from './StackOpLockService';
import { getErrorMessage } from '../utils/errors';
import { removeStackMuteRules } from '../helpers/notificationSuppressionSync';
import { errorMessageForLog, sanitizeForLog } from '../utils/safeLog';
import { isDockerEndpointProtectedError } from '../helpers/dockerEndpointError';
import { isSecretVolumeProtectedError } from '../helpers/secretVolume';
import { isRecoveryVolumeProtectedError } from '../helpers/recoveryVolumeGuard';
import { isDataRestoreFenceError } from '../helpers/dataRestoreFenceError';
import { ComposeExpansionRefusal } from '../helpers/composeExpansionGuard';
import { forgetOutsideInputs } from '../helpers/gitComposeOutput';
import { isPathWithinBase, isValidStackName } from '../utils/validation';
import {
  BLUEPRINT_MARKER_FILENAME,
  parseBlueprintMarker,
} from '../helpers/blueprintMarker';
import { GitOpsStore } from './gitops/store';
import { GitOpsTransitions } from './gitops/transitions';
import { GitOpsDecryptOverlay } from './gitops/sops/overlay';
import { scrapeRollbackTagsLenient } from './recoveryServicesJson';
import { StorageIdentityStore } from './recovery/storageIdentity';

/**
 * Directory that may contain recovery override files for a tombstone sweep.
 * Stack-scoped intents are limited to `<composeDir>/<stackName>/`;
 * node-wide intents (null stack) use the whole compose root.
 */
type BoundContainer = Awaited<ReturnType<DockerController['listContainersBoundToStackDir']>>[number];

/** What to check before removing a container found through the decrypt folder. */
function decryptFolderCaution(bound: BoundContainer[], stackName: string): string {
  if (!bound.some((c) => c.decrypt)) return '';
  const unverified = bound.some((c) => c.decrypt === 'unverified')
    ? ' Sencho could not inspect the decrypt folder they were started from.'
    : '';
  return `${unverified} Containers listed by id were started from encrypted Git inputs: before removing any, `
    + `check that they do not belong to a second Sencho installation on this Docker host with a stack named "${stackName}".`;
}

export function overrideDeletionContainmentBase(
  composeDir: string,
  stackName: string | null,
): string | null {
  const resolvedCompose = path.resolve(composeDir);
  if (!stackName) return resolvedCompose;
  if (!isValidStackName(stackName)) return null;
  const stackDir = path.resolve(resolvedCompose, stackName);
  if (!isPathWithinBase(stackDir, resolvedCompose)) return null;
  return stackDir;
}

export interface DeleteDeployedStackInput {
  nodeId: number;
  stackName: string;
  pruneVolumes: boolean;
  actor: string;
  /** When set, deletion requires an on-disk .blueprint.json matching this blueprint ID. */
  requireBlueprintId?: number;
  /** When true, skip acquiring a new lock (caller already holds delete via continuation). */
  continuationIntentId?: string;
}

export type DeleteDeployedStackResult =
  | {
      ok: true;
      status: 'deleted' | 'already_absent';
      /** Volumes with the project's label left in place: nothing shows they are this stack's. */
      keptVolumes?: string[];
    }
  | {
      ok: false;
      code: 'lock_conflict' | 'fs_failed' | 'tombstone_failed' | 'db_failed' | 'name_conflict' | 'source_claimed_by_blueprint' | 'docker_endpoint_protected' | 'recovery_volume_protected' | 'secret_volume_protected' | 'compose_inputs_refused' | 'compose_down_failed' | 'volume_cleanup_failed' | 'project_claim_conflict' | 'data_restore' | 'failed';
      error: string;
      existingAction?: string;
      /** Volume names kept on the node when the cleanup could not remove them. */
      keptVolumes?: string[];
    };

type DirProbe = { kind: 'absent' } | { kind: 'present' } | { kind: 'error'; error: string };
type MarkerProbe =
  | { kind: 'match' }
  | { kind: 'name_conflict'; error: string }
  | { kind: 'failed'; error: string };

function blueprintMarkerMismatchError(stackName: string): string {
  return `Stack "${stackName}" exists without a matching blueprint marker; refusing to withdraw.`;
}

function collectArtifactsFromGenerations(
  generations: Array<{ override_path: string | null; services_json: string }>,
): { tags: string[]; overridePaths: string[] } {
  const tags = new Set<string>();
  const overridePaths = new Set<string>();

  for (const gen of generations) {
    if (gen.override_path) overridePaths.add(gen.override_path);
    for (const tag of scrapeRollbackTagsLenient(gen.services_json)) tags.add(tag);
  }

  return { tags: [...tags], overridePaths: [...overridePaths] };
}

function collectArtifacts(nodeId: number, stackName: string): { tags: string[]; overridePaths: string[] } {
  return collectArtifactsFromGenerations(
    DatabaseService.getInstance().listStackUpdateRecoveryForStack(nodeId, stackName),
  );
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}


async function probeStackDirectory(nodeId: number, stackName: string): Promise<DirProbe> {
  // Canonical js/path-injection barrier inline with the stat sink.
  const baseResolved = path.resolve(FileSystemService.getInstance(nodeId).getBaseDir());
  const safePath = path.resolve(baseResolved, stackName);
  if (!safePath.startsWith(baseResolved + path.sep)) {
    return { kind: 'error', error: 'Invalid stack path' };
  }
  try {
    const stat = await fs.stat(safePath);
    return stat.isDirectory() ? { kind: 'present' } : { kind: 'absent' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'error', error: getErrorMessage(error, 'Failed to access stack directory') };
  }
}

async function probeBlueprintMarkerOwnership(
  nodeId: number,
  stackName: string,
  requireBlueprintId: number,
): Promise<MarkerProbe> {
  // Canonical js/path-injection barrier inline with the read sink.
  const baseResolved = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId));
  const safePath = path.resolve(baseResolved, stackName, BLUEPRINT_MARKER_FILENAME);
  if (!safePath.startsWith(baseResolved + path.sep)) {
    return { kind: 'failed', error: 'Invalid stack path for blueprint marker' };
  }
  try {
    const content = await fs.readFile(safePath, 'utf-8');
    const marker = parseBlueprintMarker(content);
    if (!marker || marker.blueprintId !== requireBlueprintId) {
      return { kind: 'name_conflict', error: blueprintMarkerMismatchError(stackName) };
    }
    return { kind: 'match' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { kind: 'name_conflict', error: blueprintMarkerMismatchError(stackName) };
    }
    return { kind: 'failed', error: getErrorMessage(error, 'Failed to read blueprint marker') };
  }
}

export class DeployedStackDeletionService {
  private static instance: DeployedStackDeletionService;

  public static getInstance(): DeployedStackDeletionService {
    if (!DeployedStackDeletionService.instance) {
      DeployedStackDeletionService.instance = new DeployedStackDeletionService();
    }
    return DeployedStackDeletionService.instance;
  }

  public assertNoBlockingDeletionIntent(nodeId: number, stackName: string): void {
    if (DatabaseService.getInstance().hasBlockingDeletionIntent(nodeId, stackName)) {
      throw new Error(
        `Stack "${stackName}" has a deletion in progress and cannot be created or mutated until cleanup finishes.`,
      );
    }
  }

  public async deleteDeployedStack(input: DeleteDeployedStackInput): Promise<DeleteDeployedStackResult> {
    const { nodeId, stackName, actor } = input;
    const locks = StackOpLockService.getInstance();

    if (input.continuationIntentId) {
      const cont = locks.tryAcquireDeletionContinuation({
        intentId: input.continuationIntentId,
        nodeId,
        stackName,
      });
      if (!cont.acquired) {
        return {
          ok: false,
          code: 'lock_conflict',
          error: stackOpSkipMessage(stackName, cont.existing.action),
          existingAction: cont.existing.action,
        };
      }
      try {
        return await this.runDeletionBody(input, input.continuationIntentId);
      } finally {
        locks.release(nodeId, stackName);
      }
    }

    const exclusive = await locks.runExclusive(nodeId, stackName, 'delete', actor, async () => {
      return this.runDeletionBody(input);
    });
    if (!exclusive.ran) {
      return {
        ok: false,
        code: 'lock_conflict',
        error: stackOpSkipMessage(stackName, exclusive.existing.action),
        existingAction: exclusive.existing.action,
      };
    }
    return exclusive.result;
  }

  private async runDeletionBody(
    input: DeleteDeployedStackInput,
    existingIntentId?: string,
  ): Promise<DeleteDeployedStackResult> {
    const { nodeId, stackName, pruneVolumes } = input;
    const db = DatabaseService.getInstance();
    if (GitOpsStore.getInstance().getLiveBlueprintApplicationBySourceStack(stackName)) {
      return {
        ok: false,
        code: 'source_claimed_by_blueprint',
        error: 'This stack is bound to a Blueprint. Retire or detach the binding before deleting it.',
      };
    }

    // A stack directory that is, or holds, a directory a data restore is
    // overwriting is not taken down and removed under it: refused before anything
    // stops. The removal itself is fenced too, for a fence recorded after this.
    const fence = await import('./recovery/restoreFence');
    const fenced = await fence.matchFsWorkToFences(path.join(FileSystemService.getInstance(nodeId).getBaseDir(), stackName));
    if (fenced.refusal) return { ok: false, code: 'data_restore', error: fenced.refusal.message };

    // Continuation loads ownership from the persisted intent; first call uses input.
    let requiredBlueprintId: number | null =
      typeof input.requireBlueprintId === 'number' ? input.requireBlueprintId : null;

    if (existingIntentId) {
      const existing = db.getDeletionIntentById(existingIntentId);
      if (!existing || existing.status !== 'prepared') {
        return { ok: false, code: 'tombstone_failed', error: 'Deletion intent is not prepared' };
      }
      if (existing.required_blueprint_id != null) {
        requiredBlueprintId = existing.required_blueprint_id;
      }
    }

    const dirProbe = await probeStackDirectory(nodeId, stackName);
    if (dirProbe.kind === 'error') {
      return { ok: false, code: 'failed', error: dirProbe.error };
    }
    // A stack directory that is already gone has nothing for Compose to tear
    // down. Its file removal is a no-op and the record still has to settle, so
    // the physical phase runs but skips the Compose call. The directory being
    // gone is not evidence that its runtime is: a container can outlive the
    // files, and retiring the record under it would report a delete that did
    // not happen.
    const stackDirAbsent = dirProbe.kind === 'absent';
    if (stackDirAbsent) {
      const refusal = await this.absentDirectoryRuntimeRefusal(nodeId, stackName);
      if (refusal) return { ok: false, ...refusal };
    }
    let skipPhysical = false;
    if (requiredBlueprintId != null) {
      if (dirProbe.kind === 'absent') {
        skipPhysical = true;
      } else {
        const ownership = await probeBlueprintMarkerOwnership(nodeId, stackName, requiredBlueprintId);
        if (ownership.kind === 'failed') {
          return { ok: false, code: 'failed', error: ownership.error };
        }
        if (ownership.kind === 'name_conflict') {
          if (existingIntentId) {
            db.updateCleanupPendingStatus(existingIntentId, 'cancelled');
          }
          return { ok: false, code: 'name_conflict', error: ownership.error };
        }
      }
    }

    let intentId = existingIntentId;
    if (!intentId) {
      const { tags, overridePaths } = collectArtifacts(nodeId, stackName);
      const now = Date.now();
      const row: StackUpdateCleanupPendingRow = {
        id: randomUUID(),
        node_id: nodeId,
        stack_name: stackName,
        status: 'prepared',
        target_kind: 'local_socket',
        rollback_tags_json: JSON.stringify(tags),
        override_paths_json: JSON.stringify(overridePaths),
        prune_volumes_requested: pruneVolumes ? 1 : 0,
        required_blueprint_id: requiredBlueprintId,
        created_at: now,
        updated_at: now,
      };
      try {
        db.insertCleanupPending(row);
      } catch (error) {
        return {
          ok: false,
          code: 'tombstone_failed',
          error: getErrorMessage(error, 'Failed to prepare stack deletion'),
        };
      }
      intentId = row.id;
    }

    const intent = db.getDeletionIntentById(intentId);
    if (!intent || intent.status !== 'prepared') {
      return { ok: false, code: 'tombstone_failed', error: 'Deletion intent is not prepared' };
    }

    let keptVolumes: string[] = [];
    if (!skipPhysical) {
      const removeVolumes = intent.prune_volumes_requested === 1 && !stackDirAbsent;
      const ownVolumes = removeVolumes
        ? await ComposeService.getInstance(nodeId).stackVolumeNames(stackName)
        : new Set<string>();
      try {
        if (!stackDirAbsent) {
          await ComposeService.getInstance(nodeId).downStack(stackName, {
            removeVolumes,
          });
        }
      } catch (downErr) {
        // A refusal is not a failed teardown: the stack still runs, so its
        // files and records must stay.
        if (isDockerEndpointProtectedError(downErr)) {
          db.updateCleanupPendingStatus(intentId, 'cancelled');
          return { ok: false, code: 'docker_endpoint_protected', error: downErr.message };
        }
        // Same for a refused volume removal (the stack declares the recovery
        // repository, or its volumes could not be checked): nothing was torn down.
        if (isRecoveryVolumeProtectedError(downErr)) {
          db.updateCleanupPendingStatus(intentId, 'cancelled');
          return { ok: false, code: 'recovery_volume_protected', error: downErr.message };
        }
        // A stack that declares a secret volume Sencho keeps on this node was
        // refused, so nothing was torn down.
        if (isSecretVolumeProtectedError(downErr)) {
          db.updateCleanupPendingStatus(intentId, 'cancelled');
          return { ok: false, code: 'secret_volume_protected', error: downErr.message };
        }
        // A compose file the down names is under a data restore's fence: the
        // down was refused before Compose ran, so nothing was stopped and the
        // files stay.
        if (isDataRestoreFenceError(downErr)) {
          db.updateCleanupPendingStatus(intentId, 'cancelled');
          return { ok: false, code: 'data_restore', error: `${downErr.message} Nothing was stopped and the stack's files are untouched.` };
        }
        // Compose ran and did not finish. Containers or volumes may still be in
        // place, so volume pruning and file removal must not continue as if the
        // teardown succeeded. The prepared intent stays retryable.
        if (downErr instanceof ComposeProjectClaimError) {
          db.updateCleanupPendingStatus(intentId, 'cancelled');
          return { ok: false, code: 'project_claim_conflict', error: downErr.message };
        }
        if (downErr instanceof ComposeDownFailedError) {
          // This attempt is over and nothing was removed. A tombstone left
          // prepared would block every later create; the stack's files also
          // remain, so create still refuses an existing stack rather than
          // overwriting it.
          db.updateCleanupPendingStatus(intentId, 'cancelled');
          return { ok: false, code: 'compose_down_failed', error: downErr.message };
        }
        // Sencho refused to hand the stack's inputs to Compose, so nothing was
        // torn down. With containers still bound to the directory, deleting its
        // files would orphan them with a success response; with none, there is
        // nothing to tear down and the stack is still removable.
        if (downErr instanceof ComposeExpansionRefusal) {
          const left = await this.containersLeftBehindByRefusal(nodeId, stackName, downErr);
          if (left) {
            db.updateCleanupPendingStatus(intentId, 'cancelled');
            return { ok: false, code: 'compose_inputs_refused', error: left };
          }
          console.warn(
            '[DeployedStackDeletion] Compose refused %s and no container is bound to it; deleting its files:',
            sanitizeForLog(stackName),
            sanitizeForLog(downErr.message),
          );
        } else {
          // An unexpected teardown error is still an unproven teardown. Refuse
          // the remaining destructive steps instead of removing files under
          // containers that may still be running.
          console.warn(
            '[DeployedStackDeletion] Compose down failed or no-op for %s:',
            sanitizeForLog(stackName),
            errorMessageForLog(downErr),
          );
          db.updateCleanupPendingStatus(intentId, 'cancelled');
          // The original exception is for the log above, never the response:
          // Compose stderr can carry environment values and host detail.
          return {
            ok: false,
            code: 'compose_down_failed',
            error: `Docker Compose down failed for "${stackName}". Some containers or volumes may still be in place.`,
          };
        }
      }

      // The folder was already gone, so there is no stack identity to attribute
      // a volume to; the cleanup would guess the folder name and could remove a
      // differently started project's volume.
      if (removeVolumes) {
        const cleanupCause = (reason: string | undefined, unreadableStack: string | undefined, detail: string | undefined): string => {
          switch (reason) {
            case 'identity-unreadable': return 'its Compose identity could not be read';
            case 'ambiguous-project': return 'more than one stack claims its Compose project';
            case 'other-stack': return 'its Compose project belongs to another stack';
            case 'unreadable-stack':
              return unreadableStack
                ? `the stack folder "${unreadableStack}" cannot be read; fix or remove it and retry`
                : 'another unreadable stack may claim its Compose project';
            case 'roster-unreadable': return 'the stack roster could not be read';
            case 'container-outside-stack': return detail ?? 'a container of its Compose project was started from a folder that is not this stack\'s';
            case 'volume-before-stack': return 'a volume of its Compose project was created before this stack folder and may belong to another stack';
            case 'volume-list-unreadable': return 'the volumes on this node could not be listed';
            case 'daemon-refused': return 'the daemon refused a volume removal';
            default: return 'the volume list or its usage could not be read';
          }
        };
        let remaining: string[] = [];
        let reason: string | undefined;
        let unreadableStack: string | undefined;
        let detail: string | undefined;
        try {
          const cleanup = await DockerController.getInstance(nodeId).pruneVolumesForDeletedStack(stackName, ownVolumes);
          keptVolumes = cleanup.kept;
          remaining = cleanup.remaining;
          reason = cleanup.reason;
          unreadableStack = cleanup.unreadableStack;
          detail = cleanup.detail;
        } catch (pruneErr) {
          remaining = ['unknown'];
          reason = undefined;
          console.warn(
            '[DeployedStackDeletion] Volume cleanup could not complete for %s, keeping the stack files:',
            sanitizeForLog(stackName),
            errorMessageForLog(pruneErr),
          );
        }
        if (remaining.length > 0) {
          // Deleting the files now would make a later managed prune unable to
          // attribute the remaining volume, so keep the stack and say why.
          db.updateCleanupPendingStatus(intentId, 'cancelled');
          return {
            ok: false,
            code: 'volume_cleanup_failed',
            error: `The stack "${stackName}" has volumes that could not be removed because ${cleanupCause(reason, unreadableStack, detail)}. Its files were kept so the volumes stay attributable; delete it again after fixing the cause.`,
            keptVolumes: remaining,
          };
        }
      }

      try {
        await FileSystemService.getInstance(nodeId).deleteStack(stackName);
      } catch (fsErr) {
        db.updateCleanupPendingStatus(intentId, 'cancelled');
        if (isDataRestoreFenceError(fsErr)) {
          return {
            ok: false,
            code: 'data_restore',
            error: `${fsErr.message} The stack's containers may already have been stopped; its files are untouched.`,
          };
        }
        return {
          ok: false,
          code: 'fs_failed',
          error: getErrorMessage(fsErr, 'Failed to remove stack files'),
        };
      }
    }

    const finalized = await this.finalizeLogicalDeletion(input, intentId);
    if (!finalized.ok) return finalized;
    if (keptVolumes.length > 0) {
      console.log(
        '[DeployedStackDeletion] Kept %d volume(s) of the Compose project of %s that nothing shows are its own: %s',
        keptVolumes.length, sanitizeForLog(stackName), sanitizeForLog(keptVolumes.join(', ')),
      );
    }
    return {
      ok: true,
      status: skipPhysical ? 'already_absent' : 'deleted',
      ...(keptVolumes.length > 0 ? { keptVolumes } : {}),
    };
  }

  /**
   * A missing stack directory is not evidence that its runtime is gone. Refuse
   * when any container is still bound to the directory, or when Docker cannot
   * answer, so a foreground delete and a startup replay take the same check.
   */
  private async absentDirectoryRuntimeRefusal(
    nodeId: number,
    stackName: string,
  ): Promise<{ code: 'compose_down_failed' | 'project_claim_conflict'; error: string } | null> {
    let bound: BoundContainer[];
    try {
      bound = await DockerController.getInstance(nodeId).listContainersBoundToStackDir(stackName);
    } catch (lookupErr) {
      console.warn(
        '[DeployedStackDeletion] Could not list the containers of absent stack %s:',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(lookupErr, 'unknown')),
      );
      return {
        code: 'compose_down_failed',
        error: `The stack directory for "${stackName}" is gone, but Sencho could not check whether its containers are still running, so nothing was deleted.`,
      };
    }
    if (bound.length === 0) return null;
    const names = bound.slice(0, 5).map((c) => c.Name).join(', ');
    const more = bound.length > 5 ? ` and ${bound.length - 5} more` : '';
    return {
      // Containers found only through the decrypt folder are a claim on the
      // project like the others this delete refuses for.
      code: bound.every((c) => c.decrypt) ? 'project_claim_conflict' : 'compose_down_failed',
      error: `The stack directory for "${stackName}" is gone, but ${bound.length} container${bound.length === 1 ? '' : 's'} of this stack (${names}${more}) still exist. Remove them before deleting the stack record, or restore the directory and delete again.${decryptFolderCaution(bound, stackName)}`,
    };
  }

  /**
   * The message to refuse a delete with when Compose could not be run for the
   * stack and containers Compose started from its directory still exist, or null
   * when none do. Read from the Engine API, which needs no Compose. A lookup that
   * fails is not "none": the delete is refused, with a note that the check could
   * not run.
   */
  private async containersLeftBehindByRefusal(
    nodeId: number,
    stackName: string,
    refusal: ComposeExpansionRefusal,
  ): Promise<string | null> {
    let bound: BoundContainer[];
    try {
      bound = await DockerController.getInstance(nodeId).listContainersBoundToStackDir(stackName);
    } catch (lookupErr) {
      console.warn(
        '[DeployedStackDeletion] Could not list the containers of %s after a Compose refusal:',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(lookupErr, 'unknown')),
      );
      return `${refusal.message} Sencho could not check whether containers of this stack are still running, so nothing was deleted.`;
    }
    if (bound.length === 0) return null;
    const names = bound.slice(0, 5).map((c) => c.Name).join(', ');
    const more = bound.length > 5 ? ` and ${bound.length - 5} more` : '';
    return `${refusal.message} ${bound.length} container${bound.length === 1 ? '' : 's'} of this stack ` +
      `(${names}${more}) would be left behind without it, so nothing was deleted. ` +
      `Fix the refused input and delete again, or remove those containers first.${decryptFolderCaution(bound, stackName)}`;
  }

  /** Ready transaction, secondary DB/RBAC cleanup, mesh opt-out, sweep, invalidate. */
  /**
   * Commit the deletion and retire the stack's GitOps application together.
   *
   * One transaction, because a deleted stack with a live application would keep
   * claiming a stack name that no longer exists, and would block re-creating it
   * through the unique live-application index. The tombstone is driven from
   * here rather than from inside DatabaseService so the store keeps its
   * transitions, and its history, in one place.
   */
  private commitDeletionReady(intentId: string, nodeId: number, stackName: string): boolean {
    const db = DatabaseService.getInstance();
    try {
      return db.getDb().transaction(() => {
        if (!db.commitStackDeletionReadyTransaction(intentId, nodeId, stackName)) return false;
        // The stack is gone from disk and Compose is down by now, so its recorded
        // dependencies are stale. Forget only this stack's rows: a shared volume
        // keeps every other stack's dependents. A failure rolls the whole ready
        // transaction back, so the deletion is never half applied. A node whose
        // recovery schema is not current has no readable dependent rows to clear,
        // and every recovery store already refuses work there.
        if (db.getRecoverySchemaOutcome().kind === 'current') {
          StorageIdentityStore.getInstance().removeDependentsForStack(stackName);
        }
        const app = GitOpsStore.getInstance().getLiveDirectApplication(stackName);
        if (!app) return true;
        const tx = GitOpsTransitions.getInstance();
        const envelope = {
          operationId: intentId,
          actor: 'system:stack-deletion',
          trigger: 'delete',
          at: Date.now(),
        };
        // The files are already gone by the time this runs, and the startup
        // reconciler loops over every prepared intent. A rejected tombstone must
        // fail this one deletion, not throw an opaque driver error out of a
        // deletion that already succeeded on disk, and not abandon the intents
        // that follow it.
        try {
          for (const target of GitOpsStore.getInstance().listTargets(app.id)) {
            if (target.target_status !== 'active') continue;
            tx.targetTombstoned(app.id, target.node_id, envelope);
          }
          tx.applicationTombstoned(app.id, 'deleted', envelope);
        } catch (error) {
          console.error(
            '[GitOps] Could not retire the application for deleted stack %s (application %s):',
            sanitizeForLog(stackName), app.id,
            error instanceof Error ? error.stack ?? error.message : String(error),
          );
          return false;
        }
        // A create that never settled leaves a checkpoint whose application is
        // now gone; drop it so boot recovery does not retry it for ever.
        GitOpsStore.getInstance().deleteCreateCheckpoint(app.id);
        return true;
      })();
    } catch (error) {
      // A driver or store failure rolls the transaction back. Report the
      // structured deletion result rather than letting the rejection escape the
      // route, which awaits this call without a local catch.
      console.error(
        '[DeployedStackDeletion] Ready transaction failed for %s:',
        sanitizeForLog(stackName),
        errorMessageForLog(error),
      );
      return false;
    }
  }

  /**
   * Decrypted files must not outlive the stack. Never fatal to the deletion: the
   * next start removes what is left.
   */
  private async removeDecryptLeftovers(nodeId: number, stackName: string): Promise<void> {
    try {
      const result = await GitOpsDecryptOverlay.getInstance().destroyStackLeftovers(nodeId, stackName);
      if (result.status === 'in_use') {
        console.warn(
          '[DeployedStackDeletion] Decrypt folders of %s were kept because decrypted files are in use on this data folder. They are removed when that work ends or at the next start.',
          sanitizeForLog(stackName),
        );
      }
    } catch (error) {
      console.warn(
        '[DeployedStackDeletion] Could not remove the decrypt folders of %s: %s',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
    }
  }

  private async finalizeLogicalDeletion(
    input: DeleteDeployedStackInput,
    intentId: string,
  ): Promise<DeleteDeployedStackResult> {
    const { nodeId, stackName } = input;
    const db = DatabaseService.getInstance();

    if (!this.commitDeletionReady(intentId, nodeId, stackName)) {
      return {
        ok: false,
        code: 'db_failed',
        error: 'Failed to commit stack deletion ready transaction',
      };
    }

    await this.removeDecryptLeftovers(nodeId, stackName);

    try {
      db.clearStackUpdateStatus(nodeId, stackName);
      db.clearStackScanAttempts(nodeId, stackName);
      db.deleteRoleAssignmentsByStack(nodeId, stackName);
      db.deleteGitSource(stackName);
      forgetOutsideInputs(stackName, nodeId);
      db.deleteGitProviderEndpointsForStack(stackName);
      // R6: the managed-project area must not outlive the stack; failures are
      // logged inside, never fatal to the deletion.
      await GitProjectManifestService.getInstance().deleteManagedArea(stackName);
      db.deleteStackDossier(nodeId, stackName);
      db.deleteStackDriftFindings(nodeId, stackName);
      db.deleteStackExposureIntents(nodeId, stackName);
      db.deleteStackExposure(nodeId, stackName);
      db.deleteStackProjectEnvFiles(nodeId, stackName);
      db.deleteStackScans(nodeId, stackName);
      db.deleteNotificationsForStack(nodeId, stackName);
      removeStackMuteRules(nodeId, stackName);
    } catch (dbErr) {
      console.error(
        '[DeployedStackDeletion] Secondary DB cleanup failed for %s; recovery rows already retired:',
        sanitizeForLog(stackName),
        dbErr,
      );
      return {
        ok: false,
        code: 'db_failed',
        error: getErrorMessage(dbErr, 'Failed to clear stack database state'),
      };
    }

    try {
      await MeshService.getInstance().optOutStack(nodeId, stackName, input.actor);
    } catch (meshErr) {
      console.warn(
        '[DeployedStackDeletion] Mesh opt-out failed for %s:',
        sanitizeForLog(stackName),
        meshErr,
      );
    }

    await this.sweepReadyIntent(intentId);
    NotificationService.getInstance().broadcastEvent({
      type: 'state-invalidate',
      scope: 'notifications',
      action: 'stack-deleted',
      nodeId,
      stackName,
      ts: Date.now(),
    });
    return { ok: true, status: 'deleted' };
  }

  /**
   * Remove rollback tags + override paths for a ready tombstone, then drop the row.
   * When the node row is already gone (local-node delete), pass a preserved local
   * Docker handle and composeDir so we never fall back to a remote default node.
   */
  public async sweepReadyIntent(
    intentId: string,
    opts?: { docker?: Docker; composeDir?: string },
  ): Promise<void> {
    const db = DatabaseService.getInstance();
    const intent = db.getCleanupPending(intentId);
    if (!intent || intent.status !== 'ready') return;
    if (intent.node_id == null) {
      db.deleteCleanupPending(intentId);
      return;
    }

    const tags = parseJsonStringArray(intent.rollback_tags_json);
    const overridePaths = parseJsonStringArray(intent.override_paths_json);

    let docker: Docker;
    if (opts?.docker) {
      docker = opts.docker;
    } else if (db.getNode(intent.node_id)) {
      docker = DockerController.getInstance(intent.node_id).getDocker();
    } else if (intent.target_kind === 'local_socket') {
      // Deleted local node: local_socket tombstones always target the host Docker socket.
      docker = new Docker();
    } else {
      console.warn(
        '[DeployedStackDeletion] Cannot sweep tombstone %s: node gone and target is not local_socket',
        sanitizeForLog(intentId),
      );
      return;
    }

    let incomplete = false;

    for (const tag of tags) {
      try {
        await docker.getImage(tag).remove({ force: true });
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        const message = getErrorMessage(error, 'unknown').toLowerCase();
        if (status === 404 || message.includes('no such image') || message.includes('not found')) {
          continue;
        }
        incomplete = true;
        console.warn(
          '[DeployedStackDeletion] Failed to remove rollback tag %s: %s',
          sanitizeForLog(tag),
          sanitizeForLog(getErrorMessage(error, 'unknown')),
        );
      }
    }

    const baseDir = opts?.composeDir
      ?? (db.getNode(intent.node_id)
        ? FileSystemService.getInstance(intent.node_id).getBaseDir()
        : null);

    const containmentBase = baseDir
      ? overrideDeletionContainmentBase(baseDir, intent.stack_name)
      : null;
    if (baseDir && !containmentBase) {
      incomplete = true;
      console.warn(
        '[DeployedStackDeletion] Refusing override sweep: invalid stack containment for tombstone %s',
        sanitizeForLog(intentId),
      );
    }

    for (const overridePath of overridePaths) {
      try {
        const resolved = path.resolve(overridePath);
        const basename = path.basename(resolved);
        if (!/^\.sencho-recovery-[a-f0-9]+\.yml$/i.test(basename)) {
          incomplete = true;
          console.warn(
            '[DeployedStackDeletion] Refusing to delete non-recovery override: %s',
            sanitizeForLog(overridePath),
          );
          continue;
        }
        if (containmentBase && !isPathWithinBase(resolved, containmentBase)) {
          incomplete = true;
          console.warn(
            '[DeployedStackDeletion] Refusing to delete override outside stack containment: %s',
            sanitizeForLog(overridePath),
          );
          continue;
        }
        if (!baseDir && !path.isAbsolute(resolved)) {
          incomplete = true;
          console.warn(
            '[DeployedStackDeletion] Refusing relative override without compose dir: %s',
            sanitizeForLog(overridePath),
          );
          continue;
        }
        if (!containmentBase && baseDir) {
          incomplete = true;
          continue;
        }
        await fs.unlink(resolved);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          incomplete = true;
          console.warn(
            '[DeployedStackDeletion] Failed to delete override %s: %s',
            sanitizeForLog(overridePath),
            sanitizeForLog(getErrorMessage(error, 'unknown')),
          );
        }
      }
    }

    // Keep the ready tombstone when cleanup is incomplete so startup can retry.
    if (!incomplete) {
      db.deleteCleanupPending(intentId);
    }
  }

  /** Enumerate rollback tags and override paths for every stack recovery on a node. */
  public collectNodeArtifacts(nodeId: number): { tags: string[]; overridePaths: string[] } {
    return collectArtifactsFromGenerations(
      DatabaseService.getInstance().listStackUpdateRecoveryGenerationsForNode(nodeId),
    );
  }

  /**
   * Remove a node and retire the GitOps targets that lived on it, together.
   *
   * The tombstones have to be written while the target rows still exist, and in
   * the same transaction as the delete, or a failure part-way through would
   * leave targets pointing at a node that is gone. Applications are left live:
   * a Direct application still describes a real stack, and a Blueprint one may
   * have targets on other nodes.
   *
   * Returns the Blueprints that lost a target here, so the caller can report
   * what the deletion moved. Read inside the transaction and before the
   * tombstone, because afterwards no active target row remains to trace back to
   * an application. Direct applications contribute nothing: they carry no
   * `blueprint_id`.
   */
  public deleteNodeWithGitOps(
    nodeId: number,
    localCleanup?: { tombstoneId: string; tags: string[]; overridePaths: string[] },
  ): number[] {
    const db = DatabaseService.getInstance();
    return db.getDb().transaction(() => {
      const store = GitOpsStore.getInstance();
      const blueprintIds: number[] = [];
      for (const target of store.listActiveTargetsForNode(nodeId)) {
        const application = store.getApplication(target.application_id);
        if (!application) {
          // No foreign key backs this column, so an orphaned target is
          // possible, and this is the only path that would ever look at one.
          // Collapsing it into the Direct case below would make a referential
          // fault read as the normal outcome. The tombstone still retires the
          // row either way.
          console.error(
            '[DeployedStackDeletion] Orphaned GitOps target on node %s: application %s is missing.',
            sanitizeForLog(nodeId),
            sanitizeForLog(target.application_id),
          );
          continue;
        }
        if (application.blueprint_id !== null) blueprintIds.push(application.blueprint_id);
      }
      GitOpsTransitions.getInstance().tombstoneNodeTargets(nodeId, {
        operationId: localCleanup?.tombstoneId ?? randomUUID(),
        actor: 'system:node-deletion',
        trigger: 'node_delete',
        at: Date.now(),
      });
      db.deleteNode(nodeId, localCleanup);
      return blueprintIds;
    })();
  }

  /**
   * Delete a local-socket node with an atomic ready tombstone, then sweep.
   * Remote node records call DatabaseService.deleteNode without cleanup.
   */
  public async deleteLocalNode(nodeId: number): Promise<number[]> {
    const db = DatabaseService.getInstance();
    const node = db.getNode(nodeId);
    if (!node) throw new Error('Node not found');
    if (node.type !== 'local') {
      return this.deleteNodeWithGitOps(nodeId);
    }
    // Preserve Docker + compose dir before the row disappears so sweep never
    // targets a remote default node.
    const docker = DockerController.getInstance(nodeId).getDocker();
    const composeDir = FileSystemService.getInstance(nodeId).getBaseDir();
    const { tags, overridePaths } = this.collectNodeArtifacts(nodeId);
    const tombstoneId = randomUUID();
    const blueprintIds = this.deleteNodeWithGitOps(nodeId, { tombstoneId, tags, overridePaths });
    NodeRegistry.getInstance().evictConnection(nodeId);
    try {
      await this.sweepReadyIntent(tombstoneId, { docker, composeDir });
    } catch (error) {
      // Node row is already gone; leave the ready tombstone for startup resume.
      console.error(
        '[DeployedStackDeletion] Sweep after local-node delete deferred for tombstone %s: %s',
        sanitizeForLog(tombstoneId),
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
    }
    return blueprintIds;
  }

  /**
   * Startup reconciliation: resume prepared intents, complete ready transitions
   * when the directory is already gone, and sweep ready tombstones.
   */
  public async reconcileAtStartup(): Promise<void> {
    const db = DatabaseService.getInstance();
    for (const intent of db.listPreparedCleanupPending()) {
      if (intent.node_id == null || !intent.stack_name) continue;
      const nodeId = intent.node_id;
      const stackName = intent.stack_name;
      const stackDir = path.join(FileSystemService.getInstance(nodeId).getBaseDir(), stackName);
      let dirExists = true;
      try {
        await fs.access(stackDir);
      } catch (accessError) {
        const code = (accessError as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          dirExists = false;
        } else {
          console.warn(
            '[DeployedStackDeletion] Startup access error for %s (not treating as absent): %s',
            sanitizeForLog(stackName),
            sanitizeForLog(getErrorMessage(accessError, 'unknown')),
          );
          continue;
        }
      }

      if (!dirExists) {
        // A prepared intent is written before Compose down, so a crash can leave
        // one behind while the runtime is still live. Do not retire it on the
        // directory's absence alone; use the same runtime check as the
        // foreground delete and keep the intent prepared when it refuses.
        const runtimeRefusal = await this.absentDirectoryRuntimeRefusal(nodeId, stackName);
        if (runtimeRefusal) {
          console.warn(
            '[DeployedStackDeletion] Startup kept prepared deletion for %s: %s',
            sanitizeForLog(stackName),
            sanitizeForLog(runtimeRefusal.error),
          );
          continue;
        }
        if (!this.commitDeletionReady(intent.id, nodeId, stackName)) {
          console.warn(
            '[DeployedStackDeletion] Startup ready commit failed for %s/%s',
            nodeId,
            sanitizeForLog(stackName),
          );
          continue;
        }
        await this.removeDecryptLeftovers(nodeId, stackName);
        try {
          await MeshService.getInstance().optOutStack(nodeId, stackName, 'system:startup');
        } catch (meshErr) {
          console.warn(
            '[DeployedStackDeletion] Startup mesh opt-out failed for %s: %s',
            sanitizeForLog(stackName),
            sanitizeForLog(getErrorMessage(meshErr, 'unknown')),
          );
        }
        await this.sweepReadyIntent(intent.id);
        continue;
      }

      if (intent.required_blueprint_id != null) {
        const ownership = await probeBlueprintMarkerOwnership(
          nodeId,
          stackName,
          intent.required_blueprint_id,
        );
        if (ownership.kind === 'name_conflict') {
          db.updateCleanupPendingStatus(intent.id, 'cancelled');
          console.warn(
            '[DeployedStackDeletion] Startup cancelled blueprint deletion for %s: %s',
            sanitizeForLog(stackName),
            sanitizeForLog(ownership.error),
          );
          continue;
        }
        if (ownership.kind === 'failed') {
          console.warn(
            '[DeployedStackDeletion] Startup ownership probe failed for %s (leaving prepared): %s',
            sanitizeForLog(stackName),
            sanitizeForLog(ownership.error),
          );
          continue;
        }
      }

      const result = await this.deleteDeployedStack({
        nodeId,
        stackName,
        pruneVolumes: intent.prune_volumes_requested === 1,
        actor: 'system:startup',
        continuationIntentId: intent.id,
      });
      if (!result.ok) {
        console.warn(
          '[DeployedStackDeletion] Startup resume failed for %s: %s',
          sanitizeForLog(stackName),
          result.error,
        );
      }
    }

    for (const intent of db.listReadyCleanupPending()) {
      if (intent.node_id != null && intent.stack_name) {
        await this.removeDecryptLeftovers(intent.node_id, intent.stack_name);
        try {
          await MeshService.getInstance().optOutStack(intent.node_id, intent.stack_name, 'system:startup');
        } catch (meshErr) {
          console.warn(
            '[DeployedStackDeletion] Ready-resume mesh opt-out failed for %s: %s',
            sanitizeForLog(intent.stack_name),
            sanitizeForLog(getErrorMessage(meshErr, 'unknown')),
          );
        }
      }
      await this.sweepReadyIntent(intent.id);
    }
  }
}
