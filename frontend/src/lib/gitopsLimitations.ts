// Operator wording for the caveats a live projection can carry.
//
// A limitation on the live arm is not a failure. It says the state being shown
// is real but one piece of evidence behind it could not be proven, so a reader
// knows which part to distrust. The absent arm is different: there, a
// limitation means an application we expected could not be reached at all, and
// `absentFault` in gitopsState.ts handles that as a fault.
//
// The backend messages are written for whoever is reading a log ("repo identity
// json is invalid"), so they are deliberately not surfaced. These sentences say
// what is uncertain and what follows from it.
//
// Each entry was checked against the site that emits it rather than against the
// code's name. Several names suggest something narrower or wider than the
// condition actually tested.
//
// A backend code with no entry here degrades to the fallback below rather than
// vanishing, so drift is safe rather than silent. The accompanying test lists
// every code the live arm can carry, which is narrower than every code the
// backend emits: the absent-arm faults and the history-row defect are handled
// elsewhere and deliberately have no copy here.

import type { GitOpsLimitation } from '@/types/gitops';

/**
 * Keyed on an open string, not a union.
 *
 * The wire type is `code: string` and a limitation can be minted at write time
 * and merged into the projection later, so a node running a newer build can
 * legitimately send a code this build has never heard of. Closing the type here
 * would only move that surprise to a type assertion.
 *
 * The value is optional so a lookup miss is a fact the compiler produces
 * rather than one a comment asserts. This project does not set
 * `noUncheckedIndexedAccess`, so a plain `Record<string, string>` would type
 * every miss as a `string` and make the fallback below look like dead code to
 * anything that trusts the types.
 */
export const GITOPS_LIMITATION_COPY: Readonly<Record<string, string | undefined>> = {
  // --- derived while projecting -------------------------------------------
  repo_identity_invalid:
    'The stored repository identity could not be read, so this state cannot be tied back to a specific repository.',
  candidate_generation_invalid:
    'The pending change points at a generation that is missing or belongs to another application, so it must be fetched again before it can be applied.',
  accepted_generation_invalid:
    'The recorded accepted generation is missing or belongs to another application, so this state cannot be trusted until the source has been fetched and applied again.',
  artifact_pointer_missing:
    'An artifact record this state refers to is no longer present, so what was built for this generation cannot be described.',
  artifact_evidence_json_invalid:
    'An artifact record could not be read, so what is running cannot be compared against what was expected.',
  connectivity_invalid:
    'The stored reachability of this node is not a value Sencho recognises, so it is being treated as unknown.',
  lkg_generation_missing:
    'The generation recorded as last known good is gone, so there is nothing to fall back to.',
  lkg_artifact_invalid:
    'The artifact captured with the last known good is missing or does not belong to it, so that fallback is no longer fully qualified.',
  evidence_limitations_invalid:
    'The record of what could not be proven is itself unreadable, so there may be further caveats that cannot be shown.',
  artifact_observation_invalid:
    'What is running on this node could not be read, so it is reported as unidentified rather than as matching.',
  artifact_observation_decode_failed:
    'What is running on this node could not be read, so it is reported as unidentified rather than as matching.',
  placement_required_targets_invalid:
    'The nodes this rollout should cover could not be read, so Sencho cannot say whether the placement still matches what this Blueprint asks for.',
  invocation_observation_missing:
    'The compose invocation on this node has not been recorded, so Sencho cannot say whether the stack is still being brought up the way this generation was applied.',
  invocation_observed_invalid:
    'The recorded compose invocation could not be read, so it is not being compared against what this generation was applied with.',
  invocation_expected_invalid:
    'The compose invocation this generation was applied with could not be compared with what is on the node, so the two are not being checked against each other.',
  withdrawal_residue:
    'A node was withdrawn while a recovery on it had failed, so Sencho can no longer say what is still running there. Look at the host directly.',
  env_file_kept:
    'An environment file a rollout delivered was edited on a node, or is no longer a regular file in the stack there, so the rollout left it in place. Compose still reads it, so that node runs on values that are not in Git. Delete the file on the node, or, when it was edited, put the change in Git; the rollout of the next commit you push to the source then clears this.',

  // --- recorded at write time, merged in later ------------------------------
  recovery_unproven:
    'A recovery ran but could not be tied to a specific generation, so the pointers were left where they were rather than moved on an unproven claim.',
  artifact_expectation_unresolved:
    'The image identity this target is meant to be running could not be resolved, so Sencho is not comparing what is running against what was intended on this node. It clears once the identity can be resolved.',
  lkg_artifact_unprovable:
    'The artifact captured with the last known good could not be proven during recovery, so the fallback is available but no longer qualified.',
  source_acceptance_unprovable:
    'The approval that authorized the generation now in place could not be restored, so this node is running an accepted generation with no approval attached to it.',
  artifact_expectation_unprovable:
    'The expected artifact could not be restored during recovery, so drift between what is running and what was intended is not being checked on this node.',
  manifest_absent:
    'No managed manifest was found for this stack, so the commit recorded before Sencho tracked it is kept only as evidence and not treated as current.',
  manifest_corrupt:
    'The managed manifest could not be read, so the commit recorded before Sencho tracked it is kept only as evidence and not treated as current.',
  manifest_identity_invalid:
    'The managed manifest does not identify this stack on this node from the repository configured now, so its commit is kept only as evidence.',
  manifest_commit_unresolved:
    'The managed manifest records no commit, so the commit recorded before Sencho tracked this stack cannot be confirmed against what is on disk. Fetch to resolve one.',
  manifest_commit_mismatch:
    'The managed manifest names a different commit than the one recorded as applied, so neither is treated as current. Fetch again to settle which one is on disk.',
  legacy_pending:
    'A pending commit was recorded before Sencho tracked this stack and carries no proof of which repository or branch it came from. Fetch again to rebuild it.',
  blueprint_reapproval_required:
    'The stored approval does not cover what this Blueprint currently asks for, so it needs approving again before it can roll out.',
  git_managed_rollout_not_enabled:
    'This Blueprint\'s content is Git-managed, so it cannot deploy from the stored snapshot.',
  git_managed_artifact_unmodellable:
    'The accepted compose cannot be resolved to an image identity, so this generation cannot be authorized. The cause names the construct to change; push a new commit whose compose the resolver can read.',
};

/**
 * Codes whose write-time evidence is operator-meaningful on its own.
 *
 * Most recorded details are log-shaped ("repo identity json is invalid") and the
 * copy above deliberately replaces them. The unmodellable-compose refusal is the
 * exception: its detail names the exact construct that has to change, so the
 * caveat carries it.
 */
const EVIDENCE_BEARING_CODES: ReadonlySet<string> = new Set(['git_managed_artifact_unmodellable']);

/**
 * Operator wording for one limitation, or a safe fallback.
 *
 * An unrecognised code names itself rather than being dropped. Saying nothing
 * would report full confidence in a state the backend flagged, which is the one
 * outcome this affordance exists to prevent.
 */
export function limitationCaveat(limitation: GitOpsLimitation): string {
  const known = Object.hasOwn(GITOPS_LIMITATION_COPY, limitation.code)
    ? GITOPS_LIMITATION_COPY[limitation.code]
    : undefined;
  const base = known ?? `Part of this state could not be proven (${limitation.code}).`;
  if (EVIDENCE_BEARING_CODES.has(limitation.code)
    && typeof limitation.evidence === 'string'
    && limitation.evidence.length > 0) {
    // The stored detail is unbounded and comes from a remote node's parser, so
    // it is capped before it reaches the sentence.
    const cause = limitation.evidence.length > 300
      ? `${limitation.evidence.slice(0, 300)}...`
      : limitation.evidence;
    return `${base} Cause: ${cause}.`;
  }
  return base;
}

/**
 * The caveats worth showing for a projection's limitations, de-duplicated.
 *
 * One condition can be recorded per target and again per application, so the
 * same sentence can arrive several times over. Repeating it would read as
 * several separate problems.
 */
export function limitationCaveats(limitations: readonly GitOpsLimitation[]): string[] {
  return [...new Set(limitations.map(limitationCaveat))];
}
