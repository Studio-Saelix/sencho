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
 * first deploy creates the target.
 */
import type { Blueprint, BlueprintDeployment, BlueprintDeploymentStatus } from '../DatabaseService';
import type { DriftCause, RepairBlock } from '../BlueprintService';
import { recordableApplication } from './blueprintProducers';
import { GitOpsStore } from './store';

/** The states a drift check reads. The others are in flight, failed, or an operator's to settle. */
const CHECKED_STATUSES: ReadonlySet<BlueprintDeploymentStatus> = new Set(['active', 'drifted', 'repair_held']);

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
  const withTarget = new Set(store.listTargets(app.id).map((target) => target.node_id));
  return new Set(
    deployments
      .filter((dep) => CHECKED_STATUSES.has(dep.status)
        && dep.applied_revision === blueprint.revision
        && !withTarget.has(dep.node_id))
      .map((dep) => dep.node_id),
  );
}

/**
 * Why Enforce leaves a drifted kept deployment alone, and what ends that.
 *
 * Worded by cause rather than by the check's own reason: the text is the key
 * that keeps one hold to one alert, and a container state changes between ticks.
 */
export function keptDeploymentRepairBlock(cause: DriftCause): RepairBlock {
  const found = cause === 'container'
    ? 'containers are missing or stopped'
    : 'the files on the node do not match this Blueprint';
  return {
    reason: 'evidence_incomplete',
    detail: `${found}; no confirmed deployment is on record here. Apply now redeploys the approved revision and resumes repair`,
  };
}

/** The check that passed as far as it could go. It is not a match: nothing records which image was approved. */
export const KEPT_DEPLOYMENT_UNCOMPARED =
  'files and containers are as deployed, but the image cannot be compared until this Blueprint is applied once';

/** What the rollout preview says an Apply does to a kept deployment. */
export const KEPT_DEPLOYMENT_APPLY_DETAIL =
  'No confirmed deployment on record. Apply redeploys the approved revision and starts full drift checks. A moving image tag may pull a newer image';
