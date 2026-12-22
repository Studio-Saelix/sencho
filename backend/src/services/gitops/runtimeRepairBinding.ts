/**
 * The executable identity a runtime drift repair is allowed to restore.
 *
 * Enforce restores state; it does not authorize state. The only thing it may
 * restore is the generation and artifact set the target was already
 * acknowledged against, so the authority for a repair is the target's own
 * binding: its acknowledged generation and the artifact set that generation was
 * qualified under. For a Git-managed Blueprint that binding is corroborated by
 * the immutable rollout generation it was frozen into.
 *
 * Nothing here reads the application's current accepted generation or artifact
 * set. Those pointers answer "what is newest", and a repair that consults them
 * silently upgrades a target that was acknowledged against an older generation
 * the moment a newer one is accepted for any reason.
 */
import { decodeGitOpsRequiredTargetsJson } from './json';
import type { GitOpsStore } from './store';
import type {
  GitOpsApplicationRow,
  GitOpsTargetCurrentRow,
} from './types';
import { targetRecoveryFailureMoved } from './recoveryClaim';

/** Why a repair was not attempted. Each arm is a state, not an error. */
export type RuntimeRepairHoldReason =
  /** The target has no acknowledged generation to restore. */
  | 'evidence_incomplete'
  /** The target's rollout generation was superseded; the rollout that replaced it owns the target. */
  | 'rollout_superseded'
  /** The node is not in the frozen required set of the rollout it is bound to. */
  | 'not_a_required_target'
  /** A named rollout generation or artifact set could not be read. */
  | 'authority_unreadable'
  /** The rollout generation and the target's acknowledged pointers disagree. */
  | 'binding_incoherent'
  /** The target is unreachable, or its connectivity evidence has gone stale. */
  | 'target_evidence_stale'
  /** A previous mutation on this target was interrupted, so its state is not known. */
  | 'target_interrupted'
  /** A recovery or rollback owns this target, and a repair would race it. */
  | 'recovery_bound'
  /**
   * The Blueprint's classification forbids an automatic repair, so the drift
   * policy declines it whatever the runtime evidence says.
   */
  | 'classification_forbids_repair'
  /**
   * The generation the target acknowledged delivers environment files, and one
   * of them is not on the node (or the stack directory itself is gone). A
   * repair carries no environment files, so it would start the services on
   * Compose defaults and still read as converged.
   */
  | 'env_inputs_absent'
  /**
   * The target received environment files and its node cannot check them for
   * a repair (or recheck them under its stack lease), so a repair could start
   * the services without them.
   */
  | 'env_inputs_unverifiable';

/**
 * Whether something about this target's recovery still owns its next mutation.
 *
 * Everything except a recovery that finished successfully, or a rollback the
 * node refused before it could move anything. `complete` and `failed` are both
 * terminal and both persist for the life of the target, so testing the column
 * for non-null would hold every target that has ever been recovered, which is
 * most of them after a rollback. `complete` is the one terminal phase that
 * releases the target.
 *
 * `failed` does not release it, unless the record says the restore never moved
 * anything (`pre_mutation`): that class deliberately sets no application-level
 * hold (`appDeployWithheld` in `derive.ts` reads the application column, not
 * the target's), and this binding reads the target's own row, so it repairs a
 * refused target even while the application holds for a different target's
 * failure.
 *
 * The recovery claim comes from `targetRecoveryFailureMoved` (`recoveryClaim.ts`),
 * which reads the claim's own class rather than the shared failure slot: a later
 * deploy or withdraw failure can no longer make a moved claim read as a refusal,
 * and a restore still in flight owns the target before any recorded claim is
 * considered. The same predicate decides the application hold and the
 * acknowledgement clearing, so the three surfaces cannot drift.
 */
function recoveryOwnsTarget(target: GitOpsTargetCurrentRow): boolean {
  return targetRecoveryFailureMoved(target);
}

export type RuntimeRepairBinding =
  | {
      kind: 'binding';
      /** The generation this target acknowledged, and the only one a repair may restore. */
      acceptedGenerationId: string;
      /** The artifact set that generation was qualified under, for digest comparison and pins. */
      artifactSetId: string;
      /** The live rollout generation that froze the pair, or null for Inline content. */
      rolloutGenerationId: string | null;
    }
  | { kind: 'hold'; reason: RuntimeRepairHoldReason };

/**
 * Resolve the identity a runtime repair may restore for one target.
 *
 * Mirrors the shape of the frozen health policy read: a named authority that
 * cannot be read is a damaged pointer, never a permission. Every arm is
 * fail-closed, because the alternative is a repair against an identity nobody
 * authorized for this target.
 */
export function resolveRuntimeRepairBinding(
  store: GitOpsStore,
  app: GitOpsApplicationRow,
  target: GitOpsTargetCurrentRow | undefined,
): RuntimeRepairBinding {
  if (!target) return { kind: 'hold', reason: 'evidence_incomplete' };

  // These arms come first because they say the target's own state is not
  // trustworthy yet, which outranks any question about which generation to
  // restore. A repair writes to the node, so it must not run against a target
  // that is unreachable, mid-interruption, or owned by an unfinished recovery.
  if (target.connectivity === 'unreachable' || target.connectivity === 'stale') {
    return { kind: 'hold', reason: 'target_evidence_stale' };
  }
  if (target.interruption_stage !== null) {
    return { kind: 'hold', reason: 'target_interrupted' };
  }
  // Every state below means another writer owns this target's next mutation: a
  // recovery in progress, a partial rollout, an LKG that cannot be reached, or a
  // rollout waiting on a health verdict. A repair that raced any of them would
  // fight the writer that already holds the target.
  if (
    target.health_stop_reason === 'rollback_pending'
    || target.partial_json !== null
    || target.lkg_unavailable_at !== null
    || recoveryOwnsTarget(target)
    || target.pending_health_run_id !== null
  ) {
    return { kind: 'hold', reason: 'recovery_bound' };
  }

  const acceptedGenerationId = target.desired_generation_id;
  const artifactSetId = target.expected_artifact_set_id;
  // The acknowledged pair is the whole authority. One without the other cannot
  // name a restorable identity, and reading either from the application instead
  // is exactly the substitution this refuses to perform.
  if (!acceptedGenerationId || !artifactSetId) {
    return { kind: 'hold', reason: 'evidence_incomplete' };
  }

  const generation = store.getGeneration(acceptedGenerationId);
  if (!generation || generation.application_id !== app.id) {
    return { kind: 'hold', reason: 'authority_unreadable' };
  }
  if (!store.getArtifactSet(artifactSetId)) {
    return { kind: 'hold', reason: 'authority_unreadable' };
  }

  // Rollout corroboration applies to Git-managed content only. Inline and Direct
  // targets can carry a `rollout_generation_id` that is not the authority for
  // their acknowledged pair, because Inline freezes its own generation per
  // acceptance and never had a rollout to agree with. Keying this on the
  // pointer's presence rather than on the content mode held Inline targets whose
  // pair was perfectly sound, which stopped them reporting drift at all.
  if (app.target_mode !== 'blueprint' || !target.rollout_generation_id) {
    return { kind: 'binding', acceptedGenerationId, artifactSetId, rolloutGenerationId: null };
  }

  const rollout = store.getRolloutGeneration(target.rollout_generation_id);
  if (!rollout || rollout.application_id !== app.id) {
    return { kind: 'hold', reason: 'authority_unreadable' };
  }
  // A superseded rollout is not repaired behind the rollout that replaced it.
  // The target is mid-advancement, and the newer rollout owns its next mutation.
  if (rollout.superseded_at !== null) {
    return { kind: 'hold', reason: 'rollout_superseded' };
  }

  let requiredNodeIds: number[];
  try {
    requiredNodeIds = decodeGitOpsRequiredTargetsJson(rollout.required_targets_json).nodeIds;
  } catch {
    return { kind: 'hold', reason: 'authority_unreadable' };
  }
  if (!requiredNodeIds.includes(target.node_id)) {
    return { kind: 'hold', reason: 'not_a_required_target' };
  }

  // The rollout freezes the pair the target acknowledged. A disagreement means
  // one of the two is mid-write or damaged, and guessing which one is current
  // is the failure mode this whole module exists to remove.
  if (
    rollout.accepted_generation_id !== acceptedGenerationId
    || rollout.artifact_set_id !== artifactSetId
  ) {
    return { kind: 'hold', reason: 'binding_incoherent' };
  }

  return {
    kind: 'binding',
    acceptedGenerationId,
    artifactSetId,
    rolloutGenerationId: rollout.id,
  };
}

/** Operator-facing explanation of a hold, for the drift summary and notifications. */
export function describeRuntimeRepairHold(reason: RuntimeRepairHoldReason): string {
  switch (reason) {
    case 'evidence_incomplete':
      return 'no acknowledged generation to restore';
    case 'rollout_superseded':
      return 'the rollout for this target was superseded, so the rollout replacing it owns it';
    case 'not_a_required_target':
      return 'this node is not in the frozen target set of the rollout it is bound to';
    case 'authority_unreadable':
      return 'the generation or artifact set this target acknowledged could not be read';
    case 'binding_incoherent':
      return 'the rollout and the target acknowledgements disagree, so neither can be trusted as current';
    case 'target_evidence_stale':
      return 'this node is unreachable or its connectivity evidence is stale, so Sencho cannot write to it safely';
    case 'target_interrupted':
      return 'an earlier change to this target was interrupted, so what is running is not known';
    case 'recovery_bound':
      return 'a recovery or rollback owns this target, so an auto-fix would race it';
    case 'classification_forbids_repair':
      return 'this Blueprint is stateful or cannot be classified, so auto-fix is declined to avoid touching data Sencho cannot prove is safe';
    case 'env_inputs_absent':
      return 'an environment file the rollout delivered is missing on this node or no longer a regular file in the stack, or the stack itself is gone, and auto-fix does not carry environment files, so it would start the services without them. Restore the files on the node; or remove the stack folder there, with anything else in it, and push a new commit to the source, whose rollout writes the folder and its files again';
    case 'env_inputs_unverifiable':
      return 'this node runs a Sencho version that cannot check the environment files the rollout delivered, and auto-fix does not carry them, so it could start the services without them. Upgrade the node';
  }
}
