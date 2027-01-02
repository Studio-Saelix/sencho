/**
 * Rollout-scoped recovery execution for Blueprint targets.
 *
 * The GitOps model owns the decision state (which generation, which targets),
 * and the node owns the restore evidence: its captured recovery point is what
 * proves the node was running the generation a rollback selects. This module
 * therefore never decides what to restore. It selects the recovery point that
 * names the requested application generation and asks the owning node to
 * compensate from it, then reports what actually happened per target.
 *
 * A local target is restored in-process under the same stack operation lock
 * the stacks rollback route holds. A remote target is restored through that
 * node's own `POST /api/stacks/:stackName/rollback` with the same
 * generation-selection contract, so both paths enforce identical evidence
 * rules.
 */
import { DOCKER_ENDPOINT_PROTECTED_CODE, type DockerEndpointRefusal } from '../../helpers/dockerEndpointError';
import axios from 'axios';
import type { PermissionAction } from '../../middleware/permissions';
import { DatabaseService } from '../DatabaseService';
import { NodeRegistry } from '../NodeRegistry';
import { LicenseService } from '../LicenseService';
import { StackUpdateRecoveryService } from '../StackUpdateRecoveryService';
import { StackOpLockService } from '../StackOpLockService';
import { ComposeService } from '../ComposeService';
import { FileSystemService } from '../FileSystemService';
import { ROLLBACK_COPY_FAILED_CODE, keptFilesOf } from '../../helpers/keptFilesNote';
import { DATA_RESTORE_FENCE_CODE, isDataRestoreFenceError } from '../../helpers/dataRestoreFenceError';
import { runAsGitProject } from '../../helpers/gitComposeOutput';
import { sanitizeForLog } from '../../utils/safeLog';
import { safeAxiosTransport } from '../../utils/outboundTarget';
import { formatScopedStackActionsHeader } from '../../helpers/stackRouteAuth';
import { probeTargetCapability, relayNeedsTokenNarrowing } from '../../helpers/remoteCapabilities';
import { isUserSessionNodeCredential } from '../../helpers/nodeCredential';
import { API_TOKEN_ACTOR_ROLE_CAPABILITY } from '../CapabilityRegistry';
import {
  PROXY_DEPLOY_ACTOR_HEADER,
  PROXY_DEPLOY_SOURCE_HEADER,
  PROXY_ROLE_HEADER,
  PROXY_SCOPED_STACK_ACTIONS_HEADER,
  PROXY_SCOPED_STACK_NAME_HEADER,
  PROXY_TIER_HEADER,
} from '../license-headers';
import type { PolicyEnforcementOptions } from '../PolicyEnforcement';
import { parseRemotePolicyEvidence, type AllowedPolicyEvidence } from '../allowedPolicyEvidence';
import { stoppedServicesOf } from '../recoveryServicesJson';
import { namedRollbackRefusal } from './recoveryCapture';
import type { GitOpsApplicationRow, GitOpsTargetCurrentRow } from './types';
import { GitOpsStore } from './store';
import { decodeGitOpsRequiredTargetsJson } from './json';

const REMOTE_ROLLBACK_TIMEOUT_MS = 10 * 60_000;

export type RolloutRollbackScope =
  | { kind: 'target'; nodeId: number }
  | { kind: 'failed' }
  | { kind: 'all_changed' };

export type RolloutRollbackTargetResult = {
  nodeId: number;
  status: 'restored' | 'failed';
  error?: string;
  /** Services the restore left stopped, because they were not running when the point was captured. */
  stoppedServices?: string[];
  /** Set on a restore whose policy gate allowed on evidence that was not a clean pass. */
  policyEvidence?: AllowedPolicyEvidence;
  /** Set on a restore that left out services which ran before: a sentence on them. */
  notRestored?: string;
  /** Copies of what the restore replaced in files a service mounts, relative to the stack folder. */
  keptFiles?: string[];
};

/** A target of the requested scope the rollback leaves alone, and why. */
export type RolloutRollbackSkippedTarget = {
  nodeId: number;
  code: 'TARGET_ALREADY_CURRENT' | 'TARGET_NOT_ACTIVE';
  reason: string;
};

export type RestoreTargetOutcome =
  /**
   * `policyEvidence` is present when the restore's policy gate allowed on
   * evidence that was not a clean pass, so the rollback response can say so.
   *
   * `notRestored` says what the restored version lacks or what was left beside
   * it. The restore is complete without them: a repeat brings back no more.
   * `stoppedServices` names what the restore left stopped, and `keptFiles` the
   * copies of what it replaced in files a service mounts.
   */
  | { ok: true; policyEvidence?: AllowedPolicyEvidence; notRestored?: string; stoppedServices?: string[]; keptFiles?: string[] }
  | {
      ok: false;
      code: string;
      error: string;
      /**
       * The restoring node's own classification, when it could prove one. A
       * thrown compensation error carries it from the restore's catch, which
       * is the only place that knows whether the files had already moved.
       */
      failureClass?: 'pre_mutation' | 'post_mutation';
    };

/**
 * Restore refusal codes that prove this restore moved nothing: each is
 * answered before it touches the project, so no half-restored state of its
 * making can exist.
 *
 * The stack-busy codes are deliberately absent: a busy answer means another
 * operation is moving that stack right now, so it cannot prove the target is
 * unchanged. Every other failure, including a transport error that may have
 * landed after the restore, stays mutable too.
 */
const PRE_MUTATION_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'NO_RECOVERY_POINT',
  'RECOVERY_POINT_MISMATCH',
  'STACK_NOT_FOUND',
  'self_stack_protected',
  DOCKER_ENDPOINT_PROTECTED_CODE,
  ROLLBACK_COPY_FAILED_CODE,
  'PERMISSION_DENIED',
]);

/**
 * Whether a failed restore can have mutated the target it was refused on.
 *
 * The node's own `failureClass` wins when it is present: a code alone does not
 * say how far a restore got (`RECOVERY_PROBE_FAILED` arrives after the files
 * moved), so only the restore's catch knows. The code set below is the fallback
 * for a node that sends no class, and it is not exhaustive.
 */
export function restoreFailureMutated(outcome: {
  code: string;
  failureClass?: 'pre_mutation' | 'post_mutation';
}): boolean {
  if (outcome.failureClass === 'pre_mutation') return false;
  if (outcome.failureClass === 'post_mutation') return true;
  return !PRE_MUTATION_REFUSAL_CODES.has(outcome.code);
}

/**
 * Whether a failure without a code came from a gateway or tunnel in front of the
 * node, so that the restore may have run behind it. 520 to 530 are Cloudflare's,
 * 524 its timeout. A node words every failure of its own in `error`, so any other
 * server error without one is not the node's either.
 */
function answeredInFrontOfNode(status: number, body: { error?: unknown; failureClass?: unknown } | null): boolean {
  if (parseRestoreFailureClass(body?.failureClass)) return false;
  return status === 408 || (status >= 502 && status <= 504) || (status >= 520 && status <= 530)
    || (status >= 500 && typeof body?.error !== 'string');
}

/** Validate a failure classification that crossed a process boundary. */
export function parseRestoreFailureClass(
  value: unknown,
): 'pre_mutation' | 'post_mutation' | undefined {
  return value === 'pre_mutation' || value === 'post_mutation' ? value : undefined;
}

/**
 * The frozen target set the current rollout was authorized against.
 *
 * The live authorization binding is authoritative while it resolves. A
 * superseded generation whose pointer is still on the application keeps
 * naming the set the operator reviewed, so a rollback can act on the targets
 * that actually moved. An invalidation clears the pointer; an active rollback
 * fence still names the generation on its target row, so the set stays
 * recoverable until the rollback finishes.
 */
export function rolloutTargetSet(app: GitOpsApplicationRow): {
  nodeIds: number[];
  acceptedGenerationId: string | null;
} | null {
  const store = GitOpsStore.getInstance();
  const binding = store.currentAuthorizationBinding(app);
  if (binding) {
    return { nodeIds: [...binding.requiredNodeIds], acceptedGenerationId: binding.acceptedGenerationId };
  }
  // The pointer is the normal fallback. Without one, an unfinished rollback is
  // the exception: the target row still names the generation whose targets
  // moved, and the rollback route needs a target set to finish rather than a
  // permanent ROLLBACK_UNAVAILABLE.
  const fenced = app.rollout_generation_id === null
    ? store.listTargets(app.id).find(
        (target) => target.target_status === 'active'
          && target.health_stop_reason === 'rollback_pending'
          && target.rollout_generation_id !== null,
      )
    : undefined;
  const generationId = app.rollout_generation_id ?? fenced?.rollout_generation_id ?? null;
  if (!generationId) return null;
  const generation = store.getRolloutGeneration(generationId);
  if (!generation) return null;
  try {
    return {
      nodeIds: decodeGitOpsRequiredTargetsJson(generation.required_targets_json).nodeIds,
      acceptedGenerationId: generation.accepted_generation_id,
    };
  } catch (error) {
    console.error(
      '[GitOps recovery] Rollout generation required set is unreadable:',
      sanitizeForLog(app.id),
      sanitizeForLog(error instanceof Error ? error.message : String(error)),
    );
    return null;
  }
}

/** Targets whose last recorded state names a failure rather than a result. */
function isFailedTarget(target: GitOpsTargetCurrentRow): boolean {
  return target.failure_stage === 'blueprint_deploy'
    || target.recovery_phase === 'failed'
    || target.connectivity === 'unreachable'
    || target.connectivity === 'stale';
}

/**
 * Whether the target is known to run this generation: the control instance
 * recorded it as applied, and the last thing it asked the node to do is known
 * to have finished. The applied pointer alone is not enough. It keeps the
 * version before a deploy that failed, was interrupted, or was answered after
 * the request had been replaced, and the node may have finished that deploy.
 * The row's failure and interruption outlive the restore that put the target
 * back, so they count only when no history is left to say what came last.
 */
function isKnownToRun(target: GitOpsTargetCurrentRow, generationId: string): boolean {
  return target.applied_generation_id === generationId
    && target.active_operation_stage === null
    && (target.recovery_phase === null || target.recovery_phase === 'complete')
    && (GitOpsStore.getInstance().lastTargetOperationFinished(target.application_id, target.node_id)
      ?? (target.failure_stage === null && target.interruption_stage === null));
}

/**
 * Prior application generations a rollback can select, from the hub's own
 * rollout-generation history.
 *
 * The newest first, excluding the generation the application currently asks
 * for: there is nothing to restore when a target already runs it. A lifecycle
 * that only ever authorized one generation has no candidates, which is the
 * truthful answer for a first rollout.
 */
export function rollbackCandidatesForApplication(applicationId: string): Array<{
  generationId: string;
  rolloutGenerationId: string;
  createdAt: number;
}> {
  const store = GitOpsStore.getInstance();
  const app = store.getApplication(applicationId);
  if (!app || app.target_mode !== 'blueprint') return [];
  // No frozen set means the backend would refuse every rollback, so offering
  // the generations would only produce a 409.
  if (!rolloutTargetSet(app)) return [];
  const seen = new Set<string>();
  if (app.accepted_generation_id) seen.add(app.accepted_generation_id);
  const candidates: Array<{ generationId: string; rolloutGenerationId: string; createdAt: number }> = [];
  for (const generation of store.listRolloutGenerationsForApplication(applicationId)) {
    const generationId = generation.accepted_generation_id;
    if (!generationId || seen.has(generationId)) continue;
    seen.add(generationId);
    candidates.push({
      generationId,
      rolloutGenerationId: generation.id,
      createdAt: generation.created_at,
    });
    if (candidates.length >= 10) break;
  }
  return candidates;
}

/**
 * Resolve the requested scope against the frozen set.
 *
 * Returns the node ids in the order the frozen set lists them, so a sequential
 * restore follows the same order the rollout did. A target known to run the
 * generation the rollback selects is not a recovery, so it is skipped and
 * listed. One that only may run it is in scope, and its node answers.
 */
export function resolveRollbackTargets(
  app: GitOpsApplicationRow,
  scope: RolloutRollbackScope,
  restoreGenerationId: string,
):
  | { ok: true; nodeIds: number[]; skipped: RolloutRollbackSkippedTarget[] }
  | { ok: false; code: string; error: string; skipped?: RolloutRollbackSkippedTarget[] } {
  const store = GitOpsStore.getInstance();
  const frozen = rolloutTargetSet(app);
  if (!frozen || frozen.nodeIds.length === 0) {
    return {
      ok: false,
      code: 'ROLLBACK_UNAVAILABLE',
      error: 'There is no current rollout target set to recover.',
    };
  }
  const active = frozen.nodeIds
    .map((nodeId) => store.getTarget(app.id, nodeId))
    .filter((target): target is GitOpsTargetCurrentRow => target?.target_status === 'active');
  const current = active.filter((target) => isKnownToRun(target, restoreGenerationId));
  const live = active.filter((target) => !current.includes(target));
  const alreadyCurrent = (target: GitOpsTargetCurrentRow): RolloutRollbackSkippedTarget => ({
    nodeId: target.node_id,
    code: 'TARGET_ALREADY_CURRENT',
    reason: 'It already runs the selected generation.',
  });

  if (scope.kind === 'target') {
    const match = live.find((target) => target.node_id === scope.nodeId);
    if (!match) {
      if (current.some((target) => target.node_id === scope.nodeId)) {
        return {
          ok: false,
          code: 'TARGET_ALREADY_CURRENT',
          error: `Node ${scope.nodeId} already runs the selected generation.`,
        };
      }
      return {
        ok: false,
        code: 'TARGET_NOT_IN_ROLLOUT',
        error: `Node ${scope.nodeId} is not an active target of the current rollout.`,
      };
    }
    return { ok: true, nodeIds: [scope.nodeId], skipped: [] };
  }

  if (scope.kind === 'failed') {
    const failed = live.filter(isFailedTarget).map((target) => target.node_id);
    const skipped = current.filter(isFailedTarget).map(alreadyCurrent);
    if (failed.length === 0) {
      return {
        ok: false,
        code: 'NO_FAILED_TARGETS',
        error: skipped.length > 0
          ? 'Every target recorded as unreachable or stale already runs the selected generation.'
          : 'No target in the current rollout is recorded as failed, unreachable, or stale.',
        skipped,
      };
    }
    return { ok: true, nodeIds: failed, skipped };
  }

  const changed = live.map((target) => target.node_id);
  const skipped = frozen.nodeIds
    .filter((nodeId) => !changed.includes(nodeId))
    .map((nodeId): RolloutRollbackSkippedTarget => {
      const target = current.find((row) => row.node_id === nodeId);
      return target ? alreadyCurrent(target) : {
        nodeId,
        code: 'TARGET_NOT_ACTIVE',
        reason: 'It is not an active target of the rollout.',
      };
    });
  if (changed.length === 0) {
    return {
      ok: false,
      code: 'ROLLBACK_UNAVAILABLE',
      error: 'No live target in the current rollout needs the selected generation.',
      skipped,
    };
  }
  return { ok: true, nodeIds: changed, skipped };
}

function policyOptions(
  actor: string | null,
  applicationId: string,
  onAllowed: (allowed: AllowedPolicyEvidence) => void,
): PolicyEnforcementOptions {
  return {
    bypass: false,
    actor: actor ?? 'system:gitops-rollback',
    auditMethod: 'POST',
    auditPath: `/api/gitops/applications/${applicationId}/rollout/rollback`,
    onAllowed,
  };
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.length > 0 ? code : 'ROLLBACK_FAILED';
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : 'The restore did not complete.';
}

/** The classification a thrown restore error carries, when it carries one. */
function restoreFailureClassOf(error: unknown): { failureClass?: 'pre_mutation' | 'post_mutation' } {
  const failureClass = parseRestoreFailureClass(
    (error as { failureClass?: unknown } | null)?.failureClass,
  );
  return failureClass ? { failureClass } : {};
}

function restoreLocal(args: {
  nodeId: number;
  stackName: string;
  generationId: string;
  app: GitOpsApplicationRow;
  actor: string | null;
}): Promise<RestoreTargetOutcome> {
  return StackOpLockService.getInstance()
    .runExclusive(args.nodeId, args.stackName, 'rollback', args.actor ?? 'system', async () => {
      const recovery = StackUpdateRecoveryService.getInstance();
      const current = recovery.getCurrent(args.nodeId, args.stackName);
      if (!current) {
        return {
          ok: false as const,
          code: 'NO_RECOVERY_POINT',
          error: `The node holds no recovery point for "${args.stackName}".`,
        };
      }
      const refusal = namedRollbackRefusal(current, args.generationId);
      if (refusal) return { ok: false as const, code: 'RECOVERY_POINT_MISMATCH', error: refusal };
      let policyEvidence: AllowedPolicyEvidence | undefined;
      try {
        // A restore pins every service to its recovery tag, which recreates the
        // container carrying this node's Docker API when the stack holds it.
        let endpointRefusal: DockerEndpointRefusal | null;
        try {
          // The restore's up names its files itself (the recovery layer is
          // appended last), so the root file and its override are asked
          // whether or not the connection check below can render; a captured
          // file set is asked at the up's own argv, once it is restored.
          await FileSystemService.getInstance(args.nodeId)
            .refuseIfComposeFenced(args.stackName, { pinsComposeFiles: true });
          endpointRefusal = await runAsGitProject(true, args.stackName, () => (
            ComposeService.getInstance(args.nodeId).evaluateDockerEndpoint(args.stackName, { kind: 'update' })
          ));
          // A compose file a data restore is swapping does not render: the
          // fence answers, as it does on the node rollback route a hub reaches.
          if (endpointRefusal?.renderFailed) {
            await FileSystemService.getInstance(args.nodeId)
              .refuseIfComposeFenced(args.stackName, { pinsComposeFiles: true });
          }
        } catch (error) {
          // The fence's refusal at this pre-check: nothing has moved yet.
          if (isDataRestoreFenceError(error)) {
            return {
              ok: false as const,
              code: DATA_RESTORE_FENCE_CODE,
              error: error.message,
              failureClass: 'pre_mutation' as const,
            };
          }
          throw error;
        }
        if (endpointRefusal) {
          return {
            ok: false as const,
            code: DOCKER_ENDPOINT_PROTECTED_CODE,
            error: endpointRefusal.message,
            failureClass: 'pre_mutation' as const,
          };
        }
        const compensation = await recovery.compensateWithCandidateOutcome(
          current.id,
          (overridePath, invocation, overlay, beforeUp) => ComposeService.getInstance(args.nodeId)
            .composeUpWithRecoveryOverride(
              args.stackName, overridePath, undefined, invocation, overlay, beforeUp,
            ),
          policyOptions(args.actor, args.app.id, (allowed) => { policyEvidence = allowed; }),
          'rollout',
        );
        if (!compensation.rolledBack) {
          return {
            ok: false as const,
            code: compensation.stoppedBy?.code ?? 'ROLLBACK_FAILED',
            error: compensation.reason
              ? `The restore did not complete: ${compensation.reason}`
              : 'The restore did not complete.',
            failureClass: compensation.failureClass,
          };
        }
        const stoppedServices = stoppedServicesOf(current.services_json);
        return {
          ok: true as const,
          ...(stoppedServices.length > 0 ? { stoppedServices } : {}),
          ...(policyEvidence ? { policyEvidence } : {}),
          ...(compensation.notRestored ? { notRestored: compensation.notRestored } : {}),
          ...(compensation.keptFiles ? { keptFiles: compensation.keptFiles } : {}),
        };
      } catch (error) {
        // A data restore's fence refusing the restore's up is a refusal with
        // its own code and class, not a failure to log.
        if (!isDataRestoreFenceError(error)) {
          console.error(
            '[GitOps recovery] Local restore failed for %s:',
            sanitizeForLog(args.stackName),
            sanitizeForLog(error instanceof Error ? error.message : String(error)),
          );
        }
        return { ok: false as const, code: errorCode(error), error: errorText(error), ...restoreFailureClassOf(error) };
      }
    })
    .then((result) => {
      if (!result.ran) {
        return {
          ok: false as const,
          code: 'STACK_BUSY',
          error: `Another operation is already running on "${args.stackName}".`,
        };
      }
      return result.result;
    });
}

async function restoreRemote(args: {
  nodeId: number;
  stackName: string;
  generationId: string;
  actor: string | null;
  role: string;
  scopedActions: readonly PermissionAction[];
}): Promise<RestoreTargetOutcome> {
  const target = NodeRegistry.getInstance().getProxyTarget(args.nodeId);
  if (!target) {
    // No request left the hub, so this restore moved nothing. A transport
    // failure after a request goes out is different and keeps the hold.
    return {
      ok: false,
      code: 'RESTORE_NOT_SENT',
      error: 'The owning node is unreachable.',
      failureClass: 'pre_mutation',
    };
  }
  if (args.role !== 'admin' && isUserSessionNodeCredential(target.apiToken)) {
    return {
      ok: false,
      code: 'RESTORE_NOT_SENT',
      error: 'The owning node uses a user session token as its node credential. Replace it with a node token or an API token before restoring for a non-admin user.',
      failureClass: 'pre_mutation',
    };
  }
  if (relayNeedsTokenNarrowing(target.apiToken, args.role)) {
    const narrowing = await probeTargetCapability(target, API_TOKEN_ACTOR_ROLE_CAPABILITY);
    if (narrowing.kind !== 'supported') {
      return {
        ok: false,
        code: 'RESTORE_NOT_SENT',
        error: narrowing.kind === 'unsupported'
          ? 'The owning node cannot limit its API token credential to this role. Upgrade it, or add it with a node token.'
          : 'Support for limiting the API token credential of the owning node could not be verified. Try again when the node answers.',
        failureClass: 'pre_mutation',
      };
    }
  }
  const baseUrl = target.apiUrl.replace(/\/$/, '');
  const headers: Record<string, string> = {
    [PROXY_TIER_HEADER]: LicenseService.getInstance().getProxyHeaders().tier,
    [PROXY_ROLE_HEADER]: args.role,
    [PROXY_DEPLOY_SOURCE_HEADER]: 'manual',
    [PROXY_SCOPED_STACK_NAME_HEADER]: args.stackName,
    [PROXY_SCOPED_STACK_ACTIONS_HEADER]: formatScopedStackActionsHeader(args.scopedActions),
  };
  if (args.actor) headers[PROXY_DEPLOY_ACTOR_HEADER] = args.actor;
  if (target.apiToken) headers.Authorization = `Bearer ${target.apiToken}`;

  try {
    const res = await axios.post(
      `${baseUrl}/api/stacks/${encodeURIComponent(args.stackName)}/rollback`,
      { expectedGitopsGenerationId: args.generationId },
      {
        ...safeAxiosTransport(target.trustedLoopback),
        headers,
        timeout: REMOTE_ROLLBACK_TIMEOUT_MS,
        validateStatus: () => true,
      },
    );
    const body = res.data as {
      error?: unknown;
      code?: unknown;
      gitopsGenerationId?: unknown;
      failureClass?: unknown;
      notRestored?: unknown;
      stoppedServices?: unknown;
      keptFiles?: unknown;
    } | null;
    if (res.status >= 200 && res.status < 300) {
      // The node must confirm the restored generation. A node that does not
      // know the guard (an older build) would ignore it and answer 200 for
      // whatever its current recovery point is, so an absent or different
      // echo fails closed rather than claiming the requested restore. The
      // node answered 2xx, so it restored something; without the echo the hub
      // cannot prove what, which is not a pre-mutation refusal.
      if (body?.gitopsGenerationId !== args.generationId) {
        return {
          ok: false,
          code: 'RECOVERY_POINT_UNCONFIRMED',
          error: 'The node did not confirm restoring the requested application generation.',
        };
      }
      const policyEvidence = parseRemotePolicyEvidence(body);
      // Absent from an older node, and when nothing was left stopped.
      const stoppedServices = Array.isArray(body.stoppedServices)
        ? body.stoppedServices.filter((name): name is string => typeof name === 'string')
        : [];
      const keptFiles = keptFilesOf(body.keptFiles);
      return {
        ok: true,
        ...(stoppedServices.length > 0 ? { stoppedServices } : {}),
        ...(policyEvidence ? { policyEvidence } : {}),
        ...(typeof body.notRestored === 'string' && body.notRestored ? { notRestored: body.notRestored } : {}),
        ...(keptFiles.length > 0 ? { keptFiles } : {}),
      };
    }
    const code = typeof body?.code === 'string' && body.code.length > 0
      ? body.code
      : res.status === 403 ? 'PERMISSION_DENIED'
        : answeredInFrontOfNode(res.status, body) ? 'NODE_UNREACHABLE' : 'ROLLBACK_FAILED';
    const message = typeof body?.error === 'string' && body.error.length > 0
      ? body.error
      : `The node answered HTTP ${res.status} to the restore request.`;
    const failureClass = parseRestoreFailureClass(body?.failureClass);
    return {
      ok: false,
      code,
      error: message,
      ...(failureClass ? { failureClass } : {}),
    };
  } catch (error) {
    console.error(
      '[GitOps recovery] Remote restore request failed for node %s:',
      sanitizeForLog(args.nodeId),
      sanitizeForLog(error instanceof Error ? error.message : String(error)),
    );
    return { ok: false, code: 'NODE_UNREACHABLE', error: 'The restore request to the owning node failed.' };
  }
}

/**
 * Restore one target to the selected application generation.
 *
 * `role` and `scopedActions` are the acting user's credential for the remote
 * hop; the local path runs under the same stack operation lock a local
 * operator's rollback would hold.
 */
export async function restoreTargetToGeneration(args: {
  app: GitOpsApplicationRow;
  stackName: string;
  nodeId: number;
  generationId: string;
  actor: string | null;
  role: string;
  scopedActions: readonly PermissionAction[];
}): Promise<RestoreTargetOutcome> {
  const node = DatabaseService.getInstance().getNode(args.nodeId);
  if (node?.type === 'local') {
    return restoreLocal(args);
  }
  return restoreRemote(args);
}
