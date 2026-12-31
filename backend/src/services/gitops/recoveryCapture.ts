import type { GitOpsApplicationRow, GitOpsTargetCurrentRow } from './types';
import type { StackUpdateRecoveryGenerationRow } from '../DatabaseService';
import { DatabaseService } from '../DatabaseService';
import { isGitGeneration } from './generationSource';
import { GitOpsStore } from './store';
import { stopFirstAdvice, unsettledPointReason } from '../recoveryServicesJson';

export type GitOpsRecoveryCapture = {
  gitops_generation_id: string | null;
  gitops_artifact_set_id: string | null;
  gitops_source_acceptance_ref: string | null;
};

export const EMPTY_GITOPS_RECOVERY_CAPTURE: GitOpsRecoveryCapture = {
  gitops_generation_id: null,
  gitops_artifact_set_id: null,
  gitops_source_acceptance_ref: null,
};

/**
 * Whether the project a recovery point holds is one from Git, which decides what
 * is shown of Compose's output when it is restored. Not the same as naming a
 * version: a point of an uncertain state names none, and one of an Inline
 * Blueprint can. What was recorded counts, a no included; a point of an earlier
 * release recorded nothing and is judged by its version.
 */
export function isPointFromGit(row: StackUpdateRecoveryGenerationRow): boolean {
  if (typeof row.from_git === 'number') return row.from_git === 1;
  return isGitGeneration(DatabaseService.getInstance().getDb(), row.gitops_generation_id);
}

const ownRollback = (point: StackUpdateRecoveryGenerationRow): string => 'The stack\'s own Rollback can still restore it. '
  + stopFirstAdvice(point.services_json)
  + 'To be able to go back by version again, roll the Blueprint out: the next recovery point then names what ran.';

/**
 * Why this recovery point does not answer a rollback to a generation by name,
 * and what to do instead, or null when it does. A point of an earlier release
 * never does: what it names was not proven.
 */
export function namedRollbackRefusal(point: StackUpdateRecoveryGenerationRow, generationId: string): string | null {
  if (typeof point.from_git !== 'number') {
    return 'The recovery point on this node was taken by an earlier version of Sencho, which did not check which version of the stack ran. '
      + ownRollback(point);
  }
  if (point.gitops_generation_id === generationId) return null;
  if (point.gitops_generation_id) {
    return 'The recovery point on this node holds another version than the one selected. '
      + 'The stack\'s own Rollback restores the one it holds. To get the selected version back, roll it out again.';
  }
  return unsettledPointReason(point.services_json)
    ?? 'The recovery point on this node names no version, because it was not proven which one ran when it was taken. '
      + 'The Compose file was edited on the node, an operation did not finish, containers were created outside Sencho, '
      + `or no rollout had gone through since Sencho was updated. ${ownRollback(point)}`;
}

/**
 * The generation a target is running, in the sense each mode can prove.
 *
 * Direct mode reads `deployed_generation_id`, because a generation that was
 * applied but never deployed is not runtime identity there. Blueprint mode has
 * no deploy-bound writer (nothing resolves a Direct application for a
 * Blueprint-managed stack), so the ack's `applied_generation_id` is the pointer
 * that names what the node acknowledged running.
 *
 * Health attribution, the drift projection, and the recovery capture all read
 * the running generation through this one function, because they are asking the
 * same question and a verdict that attributed against one pointer while the
 * projection read another would report a pass the projection then hid.
 */
export function runningGenerationForTarget(
  application: GitOpsApplicationRow,
  target: GitOpsTargetCurrentRow | undefined,
): string | null {
  if (!target) return null;
  return application.target_mode === 'direct'
    ? target.deployed_generation_id
    : target.applied_generation_id;
}

/**
 * Bind a recovery point to the generation the node is actually running.
 *
 * Direct mode reads `deployed_generation_id`, because a generation that was
 * applied but never deployed is not rollback identity there. Blueprint mode
 * has no deploy-bound writer (nothing resolves a Direct application for a
 * Blueprint-managed stack), so the ack's `applied_generation_id` is the
 * pointer that names what the node acknowledged running.
 *
 * The acceptance reference prefers the one recorded on the target and
 * otherwise falls back to the newest acceptance *of that same generation*, so
 * an acceptance belonging to a later generation can never be captured. Any
 * candidate that does not resolve against that generation is stored as null
 * rather than as a reference the restore path would have to trust.
 */
export function recoveryBindingForTarget(
  application: GitOpsApplicationRow,
  target: GitOpsTargetCurrentRow | undefined,
): GitOpsRecoveryCapture {
  const store = GitOpsStore.getInstance();
  const generationId = runningGenerationForTarget(application, target);
  if (!generationId) return { ...EMPTY_GITOPS_RECOVERY_CAPTURE };

  let artifactSetId: string | null = null;
  if (target?.expected_artifact_set_id) {
    const artifact = store.getArtifactSet(target.expected_artifact_set_id);
    if (artifact && artifact.generation_id === generationId) {
      artifactSetId = artifact.id;
    }
  }

  const expected = {
    kind: 'source_acceptance' as const,
    applicationId: application.id,
    generationId,
  };
  let sourceAcceptanceRef: string | null = null;
  if (target?.source_acceptance_ref && store.resolveApprovalRef(target.source_acceptance_ref, expected)) {
    sourceAcceptanceRef = target.source_acceptance_ref;
  } else {
    const newest = store.newestSourceAcceptanceId(application.id, generationId);
    if (newest && store.resolveApprovalRef(newest, expected)) {
      sourceAcceptanceRef = newest;
    }
  }

  return {
    gitops_generation_id: generationId,
    gitops_artifact_set_id: artifactSetId,
    gitops_source_acceptance_ref: sourceAcceptanceRef,
  };
}

/**
 * The binding for the stack a node reports, resolved from the application that
 * owns it.
 *
 * Both modes resolve: a Direct stack by its own name, and a Blueprint-managed
 * stack through the live application whose current intent deploys it. A
 * Blueprint target's rollback point has to name the generation the node was
 * running before the deploy, or a rollout rollback cannot select it.
 */
export function captureGitOpsRecoveryBinding(stackName: string, nodeId: number): GitOpsRecoveryCapture {
  const store = GitOpsStore.getInstance();
  const application = store.getLiveDirectApplication(stackName)
    ?? store.getLiveBlueprintApplicationByDeployStack(stackName);
  if (!application) return { ...EMPTY_GITOPS_RECOVERY_CAPTURE };
  return recoveryBindingForTarget(application, store.getTarget(application.id, nodeId));
}
