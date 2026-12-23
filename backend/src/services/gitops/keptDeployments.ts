/**
 * Deployments an upgrade kept, that no deploy has confirmed since.
 *
 * Before 0.98.0 a deployment left nothing behind but its row and the marker on
 * the node. The upgrade describes the Blueprint but creates no target for its
 * nodes, because nothing ever acknowledged what they run, and that
 * acknowledgement is what an automatic repair is authorized by. Such a
 * deployment can be checked but not repaired, and its image cannot be compared,
 * until an operator applies the Blueprint and the deploy records one.
 *
 * Derived on read, never stored: a database an earlier build already upgraded
 * reads the same as one upgraded now, and the state ends by itself when the
 * first deploy is acknowledged.
 */
import type { Blueprint, BlueprintDeployment, BlueprintDeploymentStatus } from '../DatabaseService';
import type { DriftCause, RepairBlock } from '../BlueprintService';
import { recordableApplication } from './blueprintProducers';
import { GitOpsStore } from './store';
import type { GitOpsTargetCurrentRow } from './types';

/** The states a drift check reads. The others are in flight, failed, or an operator's to settle. */
const CHECKED_STATUSES: ReadonlySet<BlueprintDeploymentStatus> = new Set(['active', 'drifted', 'repair_held']);

/**
 * Whether a check that began on `before` may still be recorded on `now`.
 *
 * A check waits on the node, and an Apply can deploy meanwhile. What the check
 * found then describes a workload that is gone: written over a deploy that
 * failed it would take the row out of the retry, and written over one that
 * succeeded it would report a drift that is already repaired.
 */
export function isSameCheckedDeployment(
  before: BlueprintDeployment | undefined,
  now: BlueprintDeployment | undefined,
): boolean {
  return !!before && !!now
    && CHECKED_STATUSES.has(now.status)
    && now.last_deployed_at === before.last_deployed_at;
}

/**
 * Whether this target rules out a kept deployment.
 *
 * A deploy creates the target when it starts, and only an acknowledgement
 * records the intent, so a target whose one deploy failed confirms nothing. A
 * completed restore settles it too, and records the applied generation without
 * an intent. The desired generation says nothing here: accepting a revision
 * writes it to every active target, including one whose deploy failed. A
 * severed target settles it, because its placement was ended on purpose.
 */
export function settlesKeptDeployment(target: GitOpsTargetCurrentRow): boolean {
  return target.target_status !== 'active'
    || target.intent_revision_id !== null
    || target.applied_generation_id !== null;
}

/**
 * Nodes whose deployment of the current revision was kept by an upgrade.
 *
 * Inline Blueprints only. A Git-managed one gets its targets from an authorized
 * rollout, so a missing target there means something else, and Apply is not
 * its way out.
 */
export function keptDeploymentNodeIds(
  blueprint: Blueprint,
  deployments: readonly BlueprintDeployment[],
): ReadonlySet<number> {
  const store = GitOpsStore.getInstance();
  const app = store.getLiveBlueprintApplication(blueprint.id);
  if (!recordableApplication(app) || app.target_mode !== 'inline_blueprint') return new Set();
  const settled = new Set(store.listTargets(app.id).filter(settlesKeptDeployment).map((target) => target.node_id));
  return new Set(
    deployments
      .filter((dep) => CHECKED_STATUSES.has(dep.status)
        && dep.applied_revision === blueprint.revision
        && !settled.has(dep.node_id))
      .map((dep) => dep.node_id),
  );
}

/**
 * The stack folder does not carry this Blueprint's marker, so a deploy would
 * refuse it as a name conflict and Apply alone is not the way out.
 */
export const KEPT_DEPLOYMENT_FOREIGN_STACK =
  'the stack folder on this node has no valid marker for this Blueprint, so Sencho will not deploy over it. Rename or remove that stack on the node, then use Apply now to deploy the approved revision';

/**
 * Why Enforce leaves a drifted kept deployment alone, and what ends that.
 *
 * Worded by cause rather than by the check's own reason: the text is the key
 * that keeps one hold to one alert, and a container state changes between ticks.
 */
export function keptDeploymentRepairBlock(cause: DriftCause, foreignStack: boolean): RepairBlock {
  if (foreignStack) return { reason: 'evidence_incomplete', detail: KEPT_DEPLOYMENT_FOREIGN_STACK };
  const found = cause === 'container'
    ? 'containers are missing or stopped'
    : 'the marker on the node is missing or names another revision';
  return {
    reason: 'evidence_incomplete',
    detail: `${found}; no confirmed deployment is on record here. Apply now redeploys the approved revision and starts full drift checks`,
  };
}

/** The check that passed as far as it could go. It is not a match: nothing records which image was approved. */
export const KEPT_DEPLOYMENT_UNCOMPARED =
  'no confirmed deployment is on record until this Blueprint is applied once';

/** What the rollout preview says an Apply does to a kept deployment. */
export const KEPT_DEPLOYMENT_APPLY_DETAIL =
  'No confirmed deployment on record. Apply redeploys the approved revision and starts full drift checks. A moving image tag may pull a newer image';

/** What the rollout preview says when an Apply will check a kept deployment but not redeploy it. */
export function keptDeploymentNotAppliedDetail(obstacle: string): string {
  return `No confirmed deployment on record. Apply does not redeploy this node and changes nothing on it: ${obstacle}`;
}
