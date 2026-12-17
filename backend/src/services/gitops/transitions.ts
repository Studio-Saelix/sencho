import type { RefKind } from '../git/types';
import type { KeptEnvFile } from './envInputEvidence';
import type { GitSourceErrorCode } from '../GitSourceService';
import type { ReconcileResult } from './outcomes';
import { DatabaseService } from '../DatabaseService';
import {
  canonicalizeNodeIds,
  decodeArtifactEvidenceJson,
  decodeGitOpsApprovedTargetEffectJson,
  decodeGitOpsEvidenceLimitations,
  decodeGitOpsJson,
  encodeArtifactEvidenceJson,
  encodeGitOpsApprovedTargetEffectJson,
  encodeGitOpsEvidenceLimitations,
  encodeGitOpsRequiredTargetsJson,
  encodeObservedArtifactIdentity,
  encodeObservedInvocation,
  type ObservedInvocationIdentity,
} from './json';
import { insertHistory, type DeployDispatchedPayload, type DeployIntentRefusedPayload, type GitOpsHistoryStage, type HistoryOutcome, type PromotionCommittedPayload } from './history';
import { emptyTargetRow, GitOpsStore } from './store';
import { CONFIRMATION_STALE, driftSentence, encodeSourceConfirmation, sourceConfirmationDrift, type SourceConfirmation } from './sourceConfirmation';
import { canonicalRepoKeyFromUrl } from './repoIdentity';
import { SopsIdentityStore } from './sops/identityStore';
import type {
  ArtifactQualification,
  GitOpsApplicationRow,
  GitOpsApprovalAuthority,
  GitOpsArtifactSetRow,
  GitOpsCreateCheckpointRow,
  GitOpsGenerationRow,
  GitOpsIntentRevisionRow,
  GitOpsRolloutCandidateRow,
  GitOpsRolloutGenerationRow,
  GitOpsTargetCurrentRow,
  SourcePolicy,
  SourceReviewBlockReason,
} from './types';
import {
  decodeIntentHealthPolicy,
  decideHealthRolloutAction,
  encodeIntentHealthPolicy,
  healthHoldReason,
} from './healthPolicy';
import type { HealthPolicyDecision, HealthRolloutAction, HealthRolloutPolicy } from './healthPolicy';
import {
  configuredSnapshotFor,
  decodePolicySnapshot,
  encodePolicySnapshot,
  policyValuesEqual,
} from './policyComposition';
import type { PlacementPolicy, RolloutAuthorizationPolicy } from './policyComposition';
import {
  recoveryClaimMoved,
  recoveryClaimRetirable,
  recoveryFailureClaimAt,
  recoveryFailureClaimClass,
  targetRecoveryFailureMoved,
  targetRestoreInFlight,
} from './recoveryClaim';
import type { PlacementPolicyReason } from './placementPolicy';
import { runningGenerationForTarget } from './recoveryCapture';
import { sanitizeForLog } from '../../utils/safeLog';

/**
 * The decisions that end advancement, and so hold the whole rollout.
 *
 * The same set the executor holds for after the commit, named once because both
 * writers have to agree on which decisions hold. `advance` hands the queue on and
 * `none` is `observe`, which gates nothing. Today an unacked attempt reaches only
 * `pause` or `none`: `unknown` is the only verdict it attributes, and `unknown`
 * pauses under a gating policy while `observe` decides nothing. `stop` and
 * `rollback` are here so that widening the verdicts this branch attributes cannot
 * quietly start writing holds the executor would also write.
 */
const HOLDS_ROLLOUT: ReadonlySet<HealthRolloutAction> = new Set<HealthRolloutAction>([
  'pause',
  'stop',
  'rollback',
]);

/**
 * Whether a target has not yet acked the rollout generation it is being worked
 * under, whatever it last recorded.
 *
 * A mismatch, not a null. The pointer is written only by an acknowledgement, so
 * a target on its first rollout has none while a target mid-re-rollout still
 * carries the previous rollout's, and both are unacked as far as the live rollout
 * is concerned. Testing for null would cover the first case and silently miss
 * the second, which is the one where the stale value is also what the queue
 * scopes fences by.
 *
 * The queue applies the same test in `handoff.ts`, as the positive form: a fence
 * is honoured only where the two match, so a mismatch is exactly the case where
 * it is not.
 */
function hasNotAckedRollout(
  target: GitOpsTargetCurrentRow,
  app: GitOpsApplicationRow,
): boolean {
  return target.rollout_generation_id !== app.rollout_generation_id;
}

export type EventEnvelope = {
  operationId: string;
  actor: string | null;
  trigger: string;
  at: number;
};

export type ReconcileDeliveryIntent =
  | { autoApply: false; deploy: false }
  | { autoApply: true; deploy: boolean };

export type AppliedArgs = {
  applicationId: string;
  generationId: string;
  artifactSetId: string;
  sourceAcceptanceId: string;
  authority: Exclude<GitOpsApprovalAuthority, 'legacy_combined'>;
  envelope: EventEnvelope;
  activateCreating?: boolean;
  /**
   * The confirmation an operator made for this acceptance. Omitted when nobody
   * confirmed one, which is a poll: a cadence is configured rather than confirmed.
   *
   * Recorded whole. The placement may be null, and the rollout promise may say
   * the rollout would wait. A confirmation that lives only in a request body is
   * gone by the time preparation resolves or a restart brings the reconciler
   * back, and those are exactly the paths that would otherwise deploy somewhere
   * the operator did not name, or start a rollout they were told would wait.
   */
  confirmation?: SourceConfirmation;
};

/**
 * Fences a resume answers, as opposed to ones it leaves standing.
 *
 * A hold is a question ("this did not pass, look at it"), and resuming is an
 * answer. `stop` and `rollback_completed` are statements: the policy has finished
 * with that target, and resuming does not put it back.
 */
const ACKNOWLEDGED_HEALTH_FENCES: ReadonlySet<string> = new Set<string>([
  'rollout_stopped',
  'rollback_completed',
]);

const RESUMABLE_HEALTH_FENCES: ReadonlySet<string> = new Set<string>([
  // Every fence the `pause` action writes, plus the retry budget. `pause` is the
  // action behind all three health outcomes and behind `rollback_unavailable`,
  // which is the same question asked when there was nothing to restore: the target
  // needs the operator to look at it, so resuming is the answer.
  'health_failed',
  'health_unknown',
  'health_retry_exhausted',
  'rollback_unavailable',
]);

export type TransitionResult = {
  historyIds: string[];
  replayed: boolean;
  /**
   * What a health-gated verdict decided to do with the rollout queue, present
   * only when the verdict belonged to a run the rollout executor reserved. The
   * caller acts on it after the commit; the transition itself only records it.
   */
  healthDecision?: HealthPolicyDecision;
  /**
   * A health run finished without a decision, and released the pointer the
   * rollout queue was waiting on. The queue is then free, so the caller has to
   * drive the live rollout again: a verdict with no decision produces no
   * follow-up of its own.
   */
  healthUnattributable?: boolean;
};

/**
 * The stages the reconciler may record against a target as an observation.
 *
 * Exported because the deriver has to project every one of them, and a stage
 * added here that nothing projects is exactly the defect that made these
 * observations unreadable. `BLUEPRINT_OBSERVATION_STATUS` in `derive.ts` is
 * declared total over this union, so widening it fails that build rather than
 * silently dropping the new stage back into the pointer-derived states.
 */
export type BlueprintObservationStage =
  | 'blueprint_state_review'
  | 'blueprint_evict_blocked'
  | 'blueprint_drifted'
  | 'blueprint_correcting'
  | 'blueprint_repair_held'
  | 'blueprint_drift_cleared';

/**
 * Stages that record a decision someone still has to act on.
 *
 * These survive the evidence that is gathered after them, because evidence
 * cannot answer for a decision: a target awaiting state review, or one whose
 * drift is still there or still declined, must not be talked out of it by the
 * next runtime observation.
 *
 * `blueprint_drift_cleared` is deliberately absent. It records that a drift is
 * *gone*, which is the absence of a standing decision rather than one, and it
 * projects to "deployed, health pending" so that nothing claims a health verdict
 * the check did not make. Preserving it pinned every recovered target there
 * forever, because nothing later moves it on: the portfolio then reported a
 * healthy application as in progress until the next rollout.
 */
const STANDING_BLUEPRINT_DECISIONS: ReadonlySet<string> = new Set<BlueprintObservationStage>([
  'blueprint_state_review',
  'blueprint_evict_blocked',
  'blueprint_drifted',
  'blueprint_correcting',
  'blueprint_repair_held',
]);

/** Whether a stored stage is a decision still waiting on someone. */
function isStandingBlueprintDecision(stage: string | null): boolean {
  return stage !== null && STANDING_BLUEPRINT_DECISIONS.has(stage);
}

/**
 * What a health run claimed inside a recovery transaction reported back.
 *
 * `replayed` means the recovery already owned a run, so the caller arms that
 * one rather than opening a second observation of the same restore.
 */
export type HealthRunReservation = {
  outcome: 'reserved' | 'replayed' | 'disabled';
  runId: string | null;
};

/**
 * A refused state change.
 *
 * `code` names which guard refused, for callers that have to branch on the
 * reason. The message is for the operator and stays prose, because branching
 * on prose is what forced `GitOpsBindingService` to test a message for the
 * word "repo" to tell two refusals apart.
 */
export class GitOpsTransitionError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = 'GitOpsTransitionError';
  }
}

export class GitOpsTransitions {
  private static instance: GitOpsTransitions | undefined;

  static getInstance(): GitOpsTransitions {
    if (!GitOpsTransitions.instance) GitOpsTransitions.instance = new GitOpsTransitions();
    return GitOpsTransitions.instance;
  }

  static resetForTests(): void {
    GitOpsTransitions.instance = undefined;
  }

  private store(): GitOpsStore {
    return GitOpsStore.getInstance();
  }

  private raw() {
    return DatabaseService.getInstance().getDb();
  }

  activateDirect(args: {
    application: GitOpsApplicationRow;
    nodeId: number;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.raw().transaction(() => {
      const live = this.store().getLiveDirectApplication(args.application.stack_name ?? '');
      if (live) throw new GitOpsTransitionError('live direct application already exists');
      this.store().insertApplication(args.application);
      if (args.application.stack_name) {
        SopsIdentityStore.getInstance().adoptStackScopedIdentities(args.application.id, args.application.stack_name);
      }
      this.store().upsertTarget(emptyTargetRow(args.application.id, args.nodeId, args.envelope.at));
      const historyId = this.history(args.application, args.envelope, {
        stage: 'application_activated',
        outcome: 'committed',
        before: { lifecycleStatus: null },
        after: { lifecycleStatus: args.application.lifecycle_status, targetMode: 'direct' },
      });
      return { historyIds: historyId ? [historyId] : [], replayed: !historyId };
    })();
  }

  /**
   * Bring an Inline Blueprint into the model.
   *
   * No target is created. A Blueprint application has no targets until
   * something is deployed somewhere, unlike a Direct one which always has the
   * node its stack lives on.
   */
  activateInlineBlueprint(args: {
    application: GitOpsApplicationRow;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.raw().transaction(() => {
      const blueprintId = args.application.blueprint_id;
      if (blueprintId === null) {
        throw new GitOpsTransitionError('an inline blueprint application needs a blueprint id');
      }
      if (this.store().getLiveBlueprintApplication(blueprintId)) {
        throw new GitOpsTransitionError('live blueprint application already exists');
      }
      this.store().insertApplication(args.application);
      const historyId = this.history(args.application, args.envelope, {
        stage: 'application_activated',
        outcome: 'committed',
        before: { lifecycleStatus: null },
        after: { lifecycleStatus: args.application.lifecycle_status, targetMode: 'inline_blueprint' },
      });
      return { historyIds: historyId ? [historyId] : [], replayed: !historyId };
    })();
  }

  convertDirectToBlueprint(args: {
    applicationId: string;
    blueprintId: number;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.commitTargetBinding({
      applicationId: args.applicationId,
      envelope: args.envelope,
      expectedMode: 'direct',
      next: (app) => {
        if (!app.stack_name) {
          throw new GitOpsTransitionError('direct application is missing a stack name');
        }
        if (!app.configured_repo_url) {
          throw new GitOpsTransitionError('blueprint mode requires a configured repo url');
        }
        return {
          targetMode: 'blueprint',
          stackName: null,
          blueprintId: args.blueprintId,
          configuredSourceStackName: app.stack_name,
          configuredRepoUrl: app.configured_repo_url,
        };
      },
      matchesDestination: (app) => (
        app.target_mode === 'blueprint' && app.blueprint_id === args.blueprintId
      ),
      assertReady: (app) => {
        const live = this.store().getLiveBlueprintApplication(args.blueprintId);
        if (live && live.id !== app.id) {
          throw new GitOpsTransitionError('live blueprint application already exists', 'live_blueprint_application');
        }
        this.assertRepoClaimFree(app);
      },
    });
  }

  /**
   * One live Blueprint-mode application may claim a given repository.
   *
   * Compared on the canonical repository identity, not the configured URL:
   * a repository has an unbounded number of valid spellings (`https://` and
   * scp-style SSH for the same clone, with or without `.git`, with or without
   * a trailing slash, host case either way), and byte equality proves nothing
   * about any of them.
   *
   * Fail-closed, which is why an unidentifiable URL refuses rather than
   * passing. An application whose repository cannot be named may well be
   * claiming this one, and a guard that assumed otherwise would hand out a
   * second claim on the same repository. The cost is that one unidentifiable
   * live claimant refuses every later conversion until it is retired,
   * detached, or tombstoned, which is the intended trade: the refusal is
   * loud, names the condition, and never silently allows a duplicate.
   *
   * Only `configured_repo_url` is read, because a Blueprint-mode row cannot
   * go back to Direct and reconfigure: material configuration applies to
   * Direct applications only, and the claim is fixed when the row enters this
   * mode. The stored identity would answer the same question, from the same
   * `RepoIdentity` shape, without a second column that can disagree.
   */
  private assertRepoClaimFree(app: GitOpsApplicationRow): void {
    const key = canonicalRepoKeyFromUrl(app.configured_repo_url ?? '');
    if (key === null) {
      // The stored URL is the only thing to fix, and it is editable while the
      // application is still Direct, so the message says so rather than
      // describing the condition and stopping there.
      throw new GitOpsTransitionError(
        'this git source has no repository path to identify; set a repository URL on the git source first',
        'live_blueprint_repo',
      );
    }
    for (const other of this.store().listLiveBlueprintModeApplications()) {
      if (other.id === app.id) continue;
      const otherKey = canonicalRepoKeyFromUrl(other.configured_repo_url ?? '');
      if (otherKey === null) {
        // Naming the holding Blueprint is what makes this actionable: the
        // operator retires or detaches that one to clear the refusal, and
        // "a live blueprint application" alone sends them looking through every
        // Git-managed Blueprint instead.
        throw new GitOpsTransitionError(
          `blueprint ${other.blueprint_id} claims a repository that cannot be identified; `
          + 'retire or detach it to continue',
          'live_blueprint_repo',
        );
      }
      if (otherKey === key) {
        throw new GitOpsTransitionError('live blueprint application already claims this repo', 'live_blueprint_repo');
      }
    }
  }

  convertBlueprintToDirect(args: {
    applicationId: string;
    stackName: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.commitTargetBinding({
      applicationId: args.applicationId,
      envelope: args.envelope,
      expectedMode: 'blueprint',
      next: (app) => ({
        targetMode: 'direct',
        stackName: args.stackName,
        blueprintId: null,
        configuredSourceStackName: null,
        configuredRepoUrl: app.configured_repo_url,
      }),
      matchesDestination: (app) => (
        app.target_mode === 'direct' && app.stack_name === args.stackName
      ),
      assertReady: (app) => {
        const live = this.store().getLiveDirectApplication(args.stackName);
        if (live && live.id !== app.id) {
          throw new GitOpsTransitionError('live direct application already exists');
        }
      },
      // A Direct application has no rollout to pause, and every resume route
      // resolves a Git-managed Blueprint, so a pause carried into this mode is
      // one nothing can clear. Whatever held it was about the Blueprint
      // rollout that Retire ends.
      onRetarget: (app) => {
        if (app.pause_at === null) return {};
        app.pause_at = null;
        app.pause_reason = null;
        app.pause_origin = 'operator';
        return { pauseAt: null };
      },
    });
  }

  blueprintModeDemoted(args: {
    applicationId: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.commitTargetBinding({
      applicationId: args.applicationId,
      envelope: args.envelope,
      expectedMode: 'blueprint',
      next: (app) => {
        if (app.blueprint_id === null) {
          throw new GitOpsTransitionError('an inline blueprint application needs a blueprint id');
        }
        return {
          targetMode: 'inline_blueprint',
          stackName: null,
          blueprintId: app.blueprint_id,
          configuredSourceStackName: null,
          configuredRepoUrl: null,
        };
      },
      matchesDestination: (app) => app.target_mode === 'inline_blueprint',
      assertReady: () => undefined,
      // Demotion changes who decides, so it takes the Git-era authority with it.
      // The placement approval was written about Git-managed placement and its
      // frozen required set describes Git content, and the rollout
      // authorization policy it could run under was very often not an operator's
      // choice for Inline at all: the startup migration backfilled automatic on
      // every active Git-managed row. Carrying either across would hand the next
      // Inline tick an unattended authority nobody granted for Inline
      // placement, on nodes whose deployments are stamped with the revision
      // they had while Git content was running. Both go back to the operator
      // with the mode; an operator who wants unattended placement sets the
      // rollout authorization policy again from the Inline authority row.
      //
      // The preflight evidence goes with them, for its own reason: this row
      // never runs Git-managed content again. `inline_blueprint` is a terminal
      // mode. The only transition into it is this demotion, nothing accepts it
      // as an entry mode, and `loadConvertBinding` refuses anything that is not
      // `direct`, so the row a Detach produced is never converted back; binding
      // a fresh Git source to the same Blueprint tombstones it first.
      // `recordPreflightEvaluation` is the evidence column's only writer, and
      // neither of its callers can reach this row again: the Direct apply path
      // resolves its application through `getLiveDirectApplication`, and the
      // Git-managed authorization path is refused for a mode that is not
      // `blueprint` before it evaluates. The transition also skips an
      // `inline_blueprint` row outright, so nothing will ever refresh or
      // contradict what is stored. Left in place it is a permanent stale claim:
      // the row answers "the last registry preflight for this application
      // evaluated this" with a fingerprint naming an authorization it no longer
      // has, and no mode change, apply, or invalidation cleared it, which is why
      // it outlived everything it was evaluated for until now.
      // Every column the clear writes is in the early-return condition, so the
      // no-op is exact: a row carrying only a dangling `rollout_authorization_ref`
      // would otherwise be reported as having nothing to clear and left with a
      // ref nothing resolves, with no history row admitting it.
      //
      // The rollout pause goes with them. A hold is the one column with a verb
      // that only exists in the mode being left: every resume route resolves a
      // Git-managed Blueprint and answers `NOT_GIT_MANAGED` for this row
      // afterwards, so a pause carried across reads as a paused rollout nobody
      // can clear. Whatever held it was about the rollout this demotion ends.
      onRetarget: (app) => {
        if (app.placement_approval_ref === null
          && app.rollout_authorization_ref === null
          && app.rollout_authorization_policy === 'manual'
          && app.latest_preflight_evidence_json === null
          && app.preflight_fingerprint === null
          && app.pause_at === null) {
          return {};
        }
        app.placement_approval_ref = null;
        app.rollout_authorization_ref = null;
        app.rollout_authorization_policy = 'manual';
        app.latest_preflight_evidence_json = null;
        app.preflight_fingerprint = null;
        app.pause_at = null;
        app.pause_reason = null;
        app.pause_origin = 'operator';
        return {
          placementApprovalRef: null,
          rolloutAuthorizationRef: null,
          rolloutAuthorizationPolicy: 'manual',
          latestPreflightEvidenceJson: null,
          preflightFingerprint: null,
          pauseAt: null,
        };
      },
    });
  }

  private commitTargetBinding(args: {
    applicationId: string;
    envelope: EventEnvelope;
    expectedMode: GitOpsApplicationRow['target_mode'];
    next: (app: GitOpsApplicationRow) => {
      targetMode: GitOpsApplicationRow['target_mode'];
      stackName: string | null;
      blueprintId: number | null;
      configuredSourceStackName: string | null;
      configuredRepoUrl: string | null;
    };
    matchesDestination: (app: GitOpsApplicationRow) => boolean;
    assertReady: (app: GitOpsApplicationRow) => void;
    /**
     * Extra row edits applied in the same transaction once the retarget has
     * landed, on the reloaded row. The returned delta is recorded in the
     * retarget's history row beside the mode change, so an edit this makes is
     * as auditable as the retarget it rides on.
     */
    onRetarget?: (app: GitOpsApplicationRow) => Record<string, unknown>;
  }): TransitionResult {
    return this.raw().transaction(() => {
      const app = this.store().getApplication(args.applicationId);
      if (!app) throw new GitOpsTransitionError('application not found');
      if (args.matchesDestination(app)) {
        const historyId = this.history(app, args.envelope, {
          stage: 'application_retargeted',
          outcome: 'committed',
          before: { targetMode: args.expectedMode },
          after: { targetMode: app.target_mode },
        });
        return { historyIds: historyId ? [historyId] : [], replayed: !historyId };
      }
      if (app.target_mode !== args.expectedMode) {
        throw new GitOpsTransitionError(`current mode must be ${args.expectedMode}`);
      }
      args.assertReady(app);
      const next = args.next(app);
      const changes = this.store().updateApplicationTargetBinding({
        id: app.id,
        expectedMode: args.expectedMode,
        targetMode: next.targetMode,
        stackName: next.stackName,
        blueprintId: next.blueprintId,
        configuredSourceStackName: next.configuredSourceStackName,
        configuredRepoUrl: next.configuredRepoUrl,
        updatedAt: args.envelope.at,
      });
      if (changes !== 1) {
        throw new GitOpsTransitionError('application target binding changed concurrently');
      }
      const updated = this.store().getApplication(app.id);
      if (!updated) throw new GitOpsTransitionError('application not found');
      const extra = args.onRetarget ? args.onRetarget(updated) : {};
      if (args.onRetarget) this.writeApplication(updated);
      const historyId = this.history(updated, args.envelope, {
        stage: 'application_retargeted',
        outcome: 'committed',
        before: { targetMode: args.expectedMode },
        after: { targetMode: next.targetMode, ...extra },
      });
      return { historyIds: historyId ? [historyId] : [], replayed: !historyId };
    })();
  }

  fetched(applicationId: string, commitSha: string, envelope: EventEnvelope, resolvedRefKind: RefKind | null = null): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'fetched', 'committed', (app) => {
      this.requireMatchingFetch(app, envelope);
      this.clearActive(app);
      app.desired_commit_sha = commitSha;
      app.fetched_commit_sha = commitSha;
      app.fetched_resolved_ref_kind = resolvedRefKind;
      app.retry_count = 0;
      this.clearAppFailure(app, ['fetch', 'validation']);
      this.clearInterruption(app, 'fetch_started');
    });
  }

  fetchStarted(applicationId: string, envelope: EventEnvelope): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'fetch_started', 'committed', (app) => {
      if (app.suspended_at) throw new GitOpsTransitionError('source is suspended');
      if (app.active_operation_stage === 'apply_started') {
        throw new GitOpsTransitionError('apply is already active');
      }
      if (app.active_operation_stage && app.active_operation_id !== envelope.operationId) {
        throw new GitOpsTransitionError('conflicting active operation');
      }
      app.active_operation_id = envelope.operationId;
      app.active_operation_stage = 'fetch_started';
      app.active_operation_at = envelope.at;
      app.active_generation_id = null;
      app.retry_at = null;
      // The poll cursor is a schedule for one fetch, not a standing cadence:
      // consuming it here (rather than only re-arming on success) is what
      // keeps a stale cursor from re-firing every tick after the fetch
      // fails, is declined for manual/off policies, or crashes the
      // evaluation. A success re-arms through sourcePollScheduled.
      app.next_poll_at = null;
      this.clearInterruption(app, 'fetch_started');
    });
  }

  /**
   * Record a fetch failure, with the classified error code when the caller has
   * one. The code is what lets the controller classify the failure as
   * transient or permanent; the legacy `'fetch'` class stays the fallback so
   * callers without a classification still produce a readable failure.
   */
  fetchFailed(applicationId: string, envelope: EventEnvelope, code?: GitSourceErrorCode): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'fetch_failed', 'failed', (app) => {
      this.requireMatchingFetch(app, envelope);
      this.clearActive(app);
      app.failure_stage = 'fetch';
      app.failure_class = code ?? 'fetch';
      app.failure_at = envelope.at;
      this.clearInterruption(app, 'fetch_started');
    });
  }

  /**
   * A fetch that resolved a commit whose project does not validate.
   *
   * The SHA still advances: we know what the remote has, we just cannot build
   * from it. Retry count is deliberately not reset, because nothing about this
   * outcome suggests the next attempt will differ.
   */
  fetchedInvalid(applicationId: string, commitSha: string, envelope: EventEnvelope, resolvedRefKind: RefKind | null = null): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'fetched_invalid', 'failed', (app) => {
      this.requireMatchingFetch(app, envelope);
      this.clearActive(app);
      app.desired_commit_sha = commitSha;
      app.fetched_commit_sha = commitSha;
      app.fetched_resolved_ref_kind = resolvedRefKind;
      app.failure_stage = 'validation';
      app.failure_class = 'validation';
      app.failure_at = envelope.at;
      this.clearInterruption(app, 'fetch_started');
    });
  }

  /**
   * A candidate whose change plan is blocked.
   *
   * It becomes the current candidate so the operator can see what is waiting,
   * but it is marked blocked and can never be applied.
   */
  sourceConflictBlocker(applicationId: string, generationId: string, envelope: EventEnvelope): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'source_conflict_blocker', 'committed', (app, extras) => {
      const generation = this.requireOwnedGeneration(app.id, generationId);
      if (generation.plan_blocked !== 1) {
        throw new GitOpsTransitionError('generation is not blocked');
      }
      if (app.active_operation_stage === 'apply_started' && app.candidate_generation_id !== generationId) {
        throw new GitOpsTransitionError('cannot replace the candidate while an apply is in flight');
      }
      this.supersedeCandidate(app, generationId, envelope, extras);
      app.candidate_generation_id = generationId;
      app.candidate_plan_blocked = 1;
      app.review_block_reason = null;
      this.forEachLiveDirectTarget(app, (target) => {
        target.candidate_generation_id = generationId;
        this.store().upsertTarget(target);
      });
    }, { generationId });
  }

  /**
   * The operator declined the pending candidate.
   *
   * Only the candidate is cleared. Whatever is accepted, applied, or deployed
   * stays exactly where it is, and an operation in flight blocks the dismissal
   * rather than pulling the candidate out from under it.
   */
  dismissed(applicationId: string, envelope: EventEnvelope): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'dismissed', 'skipped', (app) => {
      if (!app.candidate_generation_id) throw new GitOpsTransitionError('no candidate to dismiss');
      if (app.active_operation_stage) {
        throw new GitOpsTransitionError('cannot dismiss while an operation is in flight');
      }
      app.candidate_generation_id = null;
      app.candidate_plan_blocked = 0;
      app.review_required = 0;
      app.review_block_reason = null;
      this.forEachLiveDirectTarget(app, (target) => {
        target.candidate_generation_id = null;
        this.store().upsertTarget(target);
      });
    });
  }

  /**
   * The material source configuration changed under a staged candidate.
   *
   * Everything derived from the old configuration is cleared, including the
   * candidate, because a candidate built from a different repository, ref, or
   * file set can no longer be applied. Accepted, applied, deployed, and healthy
   * pointers survive: the workload that is running did not change just because
   * the configuration pointing at it did.
   */
  configChangedPendingCleared(args: {
    applicationId: string;
    identity: { repoUrl: string; repoIdentityJson: string; configuredRef: string };
    material: {
      composePathsJson: string;
      contextDir: string | null;
      syncEnv: number;
      envPath: string | null;
      fingerprint: string;
    };
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateApp(args.applicationId, args.envelope, 'config_changed_pending_cleared', 'committed', (app) => {
      if (app.target_mode !== 'direct') {
        throw new GitOpsTransitionError('material configuration applies to Direct applications only');
      }
      // The same guard dismissal and candidate replacement carry, and for the
      // same reason: pulling the candidate out from under a live operation
      // makes that operation's completion event unmatchable.
      if (app.active_operation_stage) {
        throw new GitOpsTransitionError('cannot change material configuration while an operation is in flight');
      }
      app.configured_repo_url = args.identity.repoUrl;
      app.repo_identity_json = args.identity.repoIdentityJson;
      app.configured_ref = args.identity.configuredRef;
      app.compose_paths_json = args.material.composePathsJson;
      app.context_dir = args.material.contextDir;
      app.sync_env = args.material.syncEnv;
      app.env_path = args.material.envPath;
      app.materialization_fingerprint = args.material.fingerprint;
      app.desired_commit_sha = null;
      app.fetched_commit_sha = null;
      app.fetched_resolved_ref_kind = null;
      app.candidate_generation_id = null;
      app.candidate_plan_blocked = 0;
      app.review_required = 0;
      app.review_block_reason = null;
      this.clearAppFailure(app, ['fetch', 'validation']);
      this.forEachLiveDirectTarget(app, (target) => {
        target.candidate_generation_id = null;
        this.store().upsertTarget(target);
      });
    });
  }

  candidateReady(applicationId: string, generationId: string, reviewRequired: boolean, envelope: EventEnvelope): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'candidate_ready', 'committed', (app, extras) => {
      const generation = this.requireOwnedGeneration(app.id, generationId);
      if (generation.validation_ok !== 1 || generation.plan_blocked !== 0) {
        throw new GitOpsTransitionError('generation is not a valid candidate');
      }
      if (generation.materialization_fingerprint !== app.materialization_fingerprint) {
        throw new GitOpsTransitionError('generation fingerprint does not match current configuration');
      }
      if (app.active_operation_stage === 'apply_started' && app.candidate_generation_id !== generationId) {
        throw new GitOpsTransitionError('cannot replace the candidate while an apply is in flight');
      }
      this.supersedeCandidate(app, generationId, envelope, extras);
      app.candidate_generation_id = generationId;
      app.candidate_plan_blocked = 0;
      app.review_required = reviewRequired ? 1 : 0;
      app.review_block_reason = null;
      this.clearAppFailure(app, ['validation']);
      this.forEachLiveDirectTarget(app, (target) => {
        target.candidate_generation_id = generationId;
        this.store().upsertTarget(target);
      });
    }, { generationId });
  }

  /**
   * An automatic acceptance refused for safety and fell back to review.
   *
   * The candidate stays staged exactly as `candidateReady` left it; this
   * records that the source policy's automatic path declined it, and why, so
   * the projection names the block instead of reporting an unexplained review
   * (or, worse, no state at all). Operator acceptance, dismissal, or a newer
   * candidate clears it.
   */
  sourceReviewBlocked(args: {
    applicationId: string;
    generationId: string;
    reason: SourceReviewBlockReason;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateApp(args.applicationId, args.envelope, 'source_review_blocked', 'committed', (app) => {
      if (app.candidate_generation_id !== args.generationId) {
        throw new GitOpsTransitionError('blocked generation is not the current candidate');
      }
      if (app.candidate_plan_blocked === 1) {
        throw new GitOpsTransitionError('candidate is blocked by its plan, not by acceptance');
      }
      if (app.active_operation_stage === 'apply_started') {
        throw new GitOpsTransitionError('cannot hold acceptance while an apply is in flight');
      }
      app.review_required = 1;
      app.review_block_reason = args.reason;
    }, { generationId: args.generationId });
  }

  applyStarted(applicationId: string, generationId: string, envelope: EventEnvelope): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'apply_started', 'committed', (app) => {
      if (app.suspended_at) throw new GitOpsTransitionError('source is suspended');
      if (app.candidate_generation_id !== generationId) {
        throw new GitOpsTransitionError('apply generation is not the current candidate');
      }
      if (app.candidate_plan_blocked === 1) throw new GitOpsTransitionError('candidate is blocked');
      const generation = this.requireOwnedGeneration(app.id, generationId);
      if (generation.materialization_fingerprint !== app.materialization_fingerprint) {
        throw new GitOpsTransitionError('generation fingerprint does not match current configuration');
      }
      if (app.active_operation_stage && app.active_operation_id !== envelope.operationId) {
        throw new GitOpsTransitionError('conflicting active operation');
      }
      app.active_operation_id = envelope.operationId;
      app.active_operation_stage = 'apply_started';
      app.active_operation_at = envelope.at;
      app.active_generation_id = generationId;
      this.clearInterruption(app, 'apply_started');
    }, { generationId });
  }

  applyFailed(applicationId: string, failureClass: string, envelope: EventEnvelope): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'apply_failed', 'failed', (app) => {
      if (app.active_operation_stage !== 'apply_started' && app.interruption_stage !== 'apply_started') {
        throw new GitOpsTransitionError('no matching apply operation');
      }
      this.clearActive(app);
      app.failure_stage = 'apply';
      app.failure_class = failureClass;
      app.failure_at = envelope.at;
      this.clearInterruption(app, 'apply_started');
    });
  }

  applied(args: AppliedArgs): TransitionResult {
    return this.mutateApp(args.applicationId, args.envelope, 'applied', 'committed', (app, extras) => {
      const targets = this.acceptanceTargets(app, args);
      this.invalidateAuthorizationOnSourceChange(app, args.envelope, extras);
      this.applySourceAcceptanceMutation(app, args);
      // Shared with `sourceAccepted` so both acceptance entry points leave the
      // candidate naming the generation they just accepted. In production
      // `applied` is Direct-only, where this is a no-op; keeping the call here
      // means a future blueprint caller cannot reintroduce the stranded-binding
      // state this pair exists to prevent.
      this.rebindRolloutCandidateOnAcceptance(app, args.generationId);
      for (const target of targets) {
        if (app.target_mode === 'direct') {
          this.applyTargetAcceptanceMutation(target, args);
        }
        this.store().upsertTarget(target);
      }
    }, {
      generationId: args.generationId,
      artifactSetId: args.artifactSetId,
      sourceAcceptanceRef: args.sourceAcceptanceId,
    });
  }

  /**
   * Mode-neutral half of `applied`: accept the candidate at the application
   * level without binding any target. A Direct dispatch calls this before
   * promotion; `targetApplied` binds the target only after promotion commits.
   */
  sourceAccepted(args: AppliedArgs): TransitionResult {
    // Application-row pointer move only. Generation content is written
    // exclusively by insertGeneration; this transition must never UPDATE a
    // generation row.
    return this.mutateApp(args.applicationId, args.envelope, 'source_accepted', 'committed', (app, extras) => {
      // Unlike applied() (preserved byte-identical, predates suspension),
      // this new entry point is the one a suspended source must refuse: no
      // new acceptance while suspended, so the check lives here rather than
      // in the shared requireAcceptableCandidate guard.
      if (app.suspended_at) throw new GitOpsTransitionError('source is suspended');
      this.requireAcceptableCandidate(app, args);
      // After every await that led here. The row was re-read inside this
      // transaction, so a placement or a rollout policy that moved during
      // policy evaluation or candidate revalidation refuses the commit instead
      // of accepting a claim that no longer describes the application.
      if (args.confirmation) {
        const drift = sourceConfirmationDrift(app, args.confirmation);
        if (drift) throw new GitOpsTransitionError(driftSentence(drift), CONFIRMATION_STALE);
      }
      this.invalidateAuthorizationOnSourceChange(app, args.envelope, extras);
      this.applySourceAcceptanceMutation(app, args);
      // Blueprint-only in effect: a Direct application has no rollout
      // candidate, so the helper returns without touching anything.
      this.rebindRolloutCandidateOnAcceptance(app, args.generationId);
    }, {
      generationId: args.generationId,
      artifactSetId: args.artifactSetId,
      sourceAcceptanceRef: args.sourceAcceptanceId,
    });
  }

  /**
   * Direct-only half of `applied`: bind one target to an already-accepted
   * generation. Refuses a generation the application has not accepted, so a
   * dispatch cannot bind a target to source content nothing authorized.
   */
  targetApplied(nodeId: number, args: AppliedArgs): TransitionResult {
    const app = this.requireApp(args.applicationId);
    if (app.target_mode !== 'direct') {
      throw new GitOpsTransitionError('target application is not direct');
    }
    if (app.accepted_generation_id !== args.generationId) {
      throw new GitOpsTransitionError('generation is not accepted');
    }
    // The application's accepted_generation_id does not move again until a
    // later sourceAccepted call, so a delayed dispatch for a superseded-but-
    // still-accepted generation would otherwise pass the check above even
    // after a newer candidate has already been staged for this target. Only
    // an acceptance reference this application actually recorded may bind a
    // target; a caller passing any other id would otherwise write
    // unverifiable authorization evidence straight onto the target row.
    if (app.source_acceptance_ref !== args.sourceAcceptanceId) {
      throw new GitOpsTransitionError('source acceptance reference does not match the accepted generation');
    }
    return this.mutateTarget(args.applicationId, nodeId, args.envelope, 'target_applied', args.generationId, (target) => {
      if (target.target_status !== 'active') {
        throw new GitOpsTransitionError('cannot apply to a tombstoned target');
      }
      if (target.candidate_generation_id !== args.generationId) {
        throw new GitOpsTransitionError('target candidate does not match applied generation');
      }
      const before = { appliedGenerationId: target.applied_generation_id };
      this.applyTargetAcceptanceMutation(target, args);
      return { before, after: { appliedGenerationId: args.generationId } };
    });
  }

  /**
   * The single transaction that makes a create-from-Git durable.
   *
   * Nothing here runs until the fetch, the candidate build, and the change-plan
   * classification have all succeeded, so a create that fails early leaves no
   * GitOps rows at all. Once this commits, the crash matrix can finish the
   * create from the checkpoint instead of guessing what the process intended.
   *
   * History order is fixed: activation, then the fetch that resolved the SHA,
   * then the candidate that fetch produced. Source acceptance is deliberately
   * not written here; it belongs to `applied`, which is the success boundary.
   */
  activateCreateFromGit(args: {
    application: GitOpsApplicationRow;
    nodeId: number;
    commitSha: string;
    generation: GitOpsGenerationRow;
    checkpoint: GitOpsCreateCheckpointRow;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.raw().transaction(() => {
      const stackName = args.application.stack_name ?? '';
      if (this.store().getLiveDirectApplication(stackName)) {
        throw new GitOpsTransitionError('live direct application already exists');
      }
      if (args.application.lifecycle_status !== 'creating') {
        throw new GitOpsTransitionError('create activation requires a creating application');
      }
      if (args.generation.application_id !== args.application.id) {
        throw new GitOpsTransitionError('generation does not belong to the application');
      }
      if (args.generation.materialization_fingerprint !== args.application.materialization_fingerprint) {
        throw new GitOpsTransitionError('generation fingerprint does not match the application');
      }
      if (args.generation.validation_ok !== 1 || args.generation.plan_blocked !== 0) {
        throw new GitOpsTransitionError('create cannot persist an invalid or blocked candidate');
      }

      const app = { ...args.application };
      this.store().insertApplication(app);
      if (app.stack_name) {
        SopsIdentityStore.getInstance().adoptStackScopedIdentities(app.id, app.stack_name);
      }
      const target = emptyTargetRow(app.id, args.nodeId, args.envelope.at);
      this.store().upsertTarget(target);
      const historyIds: string[] = [];
      const pushHistory = (id: string | null): void => {
        if (id) historyIds.push(id);
      };

      pushHistory(this.history(app, args.envelope, {
        stage: 'application_activated',
        outcome: 'committed',
        before: { lifecycleStatus: null },
        after: { lifecycleStatus: 'creating', targetMode: app.target_mode },
      }));

      app.desired_commit_sha = args.commitSha;
      app.fetched_commit_sha = args.commitSha;
      app.fetched_resolved_ref_kind = args.generation.resolved_ref_kind;
      app.retry_count = 0;
      pushHistory(this.history(app, args.envelope, {
        stage: 'fetched',
        outcome: 'committed',
        before: { desiredCommitSha: null },
        after: { desiredCommitSha: args.commitSha },
      }));

      this.store().insertGeneration(args.generation);
      this.store().insertCreateCheckpoint({ ...args.checkpoint, generation_id: args.generation.id });

      app.candidate_generation_id = args.generation.id;
      app.candidate_plan_blocked = 0;
      app.review_required = 0;
      app.review_block_reason = null;
      app.latest_operation_id = args.envelope.operationId;
      app.updated_at = args.envelope.at;
      this.writeApplication(app);
      target.candidate_generation_id = args.generation.id;
      target.updated_at = args.envelope.at;
      this.store().upsertTarget(target);
      pushHistory(this.history(app, args.envelope, {
        stage: 'candidate_ready',
        outcome: 'committed',
        generationId: args.generation.id,
        before: { candidateGenerationId: null },
        after: { candidateGenerationId: args.generation.id, reviewRequired: false },
      }));

      return { historyIds, replayed: historyIds.length === 0 };
    })();
  }

  /**
   * Tear down a create that never reached `applied`.
   *
   * Callers must have already removed this operation's files. Filesystem work
   * cannot join a SQLite transaction, so ordering it first is what keeps the
   * two consistent: if cleanup fails, the caller leaves the checkpoint in place
   * and never calls this, and the next boot retries from the crash matrix.
   */
  createFailed(applicationId: string, failureClass: string, envelope: EventEnvelope): TransitionResult {
    return this.raw().transaction(() => {
      const app = this.requireApp(applicationId);
      if (app.lifecycle_status !== 'creating') {
        throw new GitOpsTransitionError('create_failed requires a creating application');
      }
      app.failure_stage = 'create';
      app.failure_class = failureClass;
      app.failure_at = envelope.at;
      app.lifecycle_status = 'deleted';
      this.clearActive(app);
      app.latest_operation_id = envelope.operationId;
      app.updated_at = envelope.at;
      this.writeApplication(app);

      for (const target of this.store().listTargets(app.id)) {
        target.target_status = 'tombstoned';
        this.clearTargetActive(target);
        target.failure_stage = null;
        target.failure_class = null;
        target.failure_at = null;
        target.lkg_generation_id = null;
        target.lkg_artifact_set_id = null;
        target.lkg_unavailable_at = null;
        target.lkg_unavailable_reason = null;
        target.updated_at = envelope.at;
        this.store().upsertTarget(target);
      }

      this.store().deleteCreateCheckpoint(app.id);
      const id = this.history(app, envelope, {
        stage: 'create_failed',
        outcome: 'failed',
        before: { lifecycleStatus: 'creating' },
        after: { lifecycleStatus: 'deleted', failureClass },
      });
      return { historyIds: id ? [id] : [], replayed: !id };
    })();
  }

  recordObservedRuntimeArtifact(args: {
    applicationId: string;
    nodeId: number;
    observed: import('./json').ObservedArtifactIdentity;
    envelope: EventEnvelope;
  }): TransitionResult {
    const observedJson = encodeObservedArtifactIdentity(args.observed);
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'runtime_artifact_observed',
      null,
      (target) => {
        const before = { observedArtifactIdentityJson: target.observed_artifact_identity_json };
        target.observed_artifact_identity_json = observedJson;
        return { before, after: { observedArtifactIdentityJson: observedJson } };
      },
      'committed',
      // Evidence does not supersede a decision that is still waiting on someone.
      // This runs on every drift check, and the projection reads `latest_stage`,
      // so letting it overwrite a hold made the hold vanish from the projection
      // on the tick after it was recorded: the deployment row still said held
      // while every GitOps surface said otherwise.
      { keepStandingDecision: true },
    );
  }

  /**
   * Record what Compose was actually invoked with on this node.
   *
   * The observation is the only evidence the `invocation` drift class has, and
   * it is deliberately not written when the node could not be reached: the
   * column stays null, which the projection reads as "Sencho has not looked".
   * Writing a placeholder instead would turn an unknown into a value a drift
   * comparison could be made against, and every such value would disagree with
   * the authored invocation.
   */
  recordObservedInvocation(args: {
    applicationId: string;
    nodeId: number;
    observed: ObservedInvocationIdentity;
    envelope: EventEnvelope;
  }): TransitionResult {
    const observedJson = encodeObservedInvocation(args.observed);
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'invocation_observed',
      null,
      (target) => {
        const before = { observedInvocationJson: target.observed_invocation_json };
        target.observed_invocation_json = observedJson;
        return { before, after: { observedInvocationJson: observedJson } };
      },
      'committed',
      // Same reasoning as the artifact observation: this runs on every drift
      // check and every apply, and a standing decision outranks new evidence.
      { keepStandingDecision: true, invocationObservedJson: observedJson },
    );
  }

  recordArtifactEvidence(args: {
    applicationId: string;
    generationId: string;
    artifactSetId: string;
    evidenceVersion: number;
    qualification: ArtifactQualification;
    evidenceJson: string;
    authoritative: number;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateApp(args.applicationId, args.envelope, 'artifact_evidence_recorded', 'committed', (app) => {
      if (args.authoritative !== 0) {
        throw new GitOpsTransitionError('artifact rows must be non-authoritative until qualification is accepted');
      }
      const generation = this.requireOwnedGeneration(app.id, args.generationId);
      const evidence = decodeArtifactEvidenceJson(args.evidenceJson);
      if (evidence.kind !== args.qualification) {
        throw new GitOpsTransitionError('qualification must match evidence_json.kind');
      }
      const maxRow = this.raw().prepare(
        'SELECT MAX(evidence_version) AS max FROM gitops_artifact_sets WHERE generation_id = ?',
      ).get(args.generationId) as { max: number | null };
      const expectedVersion = (maxRow.max ?? 0) + 1;
      if (args.evidenceVersion !== expectedVersion) {
        throw new GitOpsTransitionError('evidenceVersion must be max+1');
      }
      const loadedAppExpected = app.artifact_set_id;
      this.store().insertArtifactSet({
        id: args.artifactSetId,
        generation_id: generation.id,
        evidence_version: args.evidenceVersion,
        authoritative: 0,
        qualification: args.qualification,
        evidence_json: args.evidenceJson,
        created_at: args.envelope.at,
      });
      // Pointer advancement is decided from the values loaded at the top of
      // this transaction, never from evidenceVersion-1: intervening unaccepted
      // rows must not block the first real resolution. Write serialization
      // comes from the enclosing synchronous SQLite transaction.
      if (app.accepted_generation_id === args.generationId) {
        app.latest_artifact_set_id = args.artifactSetId;
        if (this.allowedExpectedAdvance(loadedAppExpected, args.qualification)) {
          app.artifact_set_id = args.artifactSetId;
        }
      }
      // Advance live targets in every mode. Direct already needed this for
      // apply; Inline freeze binds desired_generation_id the same way, and
      // without this the resolve that follows freeze would leave Blueprint
      // targets stuck on the unresolved placeholder.
      for (const target of this.store().listTargets(app.id)) {
        if (target.target_status !== 'active') continue;
        if (target.desired_generation_id !== args.generationId) continue;
        const loadedExpected = target.expected_artifact_set_id;
        target.latest_artifact_set_id = args.artifactSetId;
        if (this.allowedExpectedAdvance(loadedExpected, args.qualification)) {
          target.expected_artifact_set_id = args.artifactSetId;
        }
        this.store().upsertTarget(target);
      }
    }, { generationId: args.generationId, artifactSetId: args.artifactSetId });
  }

  deployStarted(applicationId: string, nodeId: number, generationId: string, envelope: EventEnvelope): TransitionResult {
    return this.mutateTarget(applicationId, nodeId, envelope, 'deploy_started', generationId, (target) => {
      if (target.target_status !== 'active') throw new GitOpsTransitionError('target not found');
      if (target.applied_generation_id !== generationId) {
        throw new GitOpsTransitionError('deploy generation is not applied');
      }
      if (target.active_operation_stage && target.active_operation_id !== envelope.operationId) {
        throw new GitOpsTransitionError('conflicting target operation');
      }
      const before = { deployedGenerationId: target.deployed_generation_id };
      target.active_operation_id = envelope.operationId;
      target.active_operation_stage = 'deploy_started';
      target.active_operation_at = envelope.at;
      target.active_generation_id = generationId;
      this.clearTargetInterruption(target, 'deploy_started');
      return { before, after: { activeGenerationId: generationId } };
    });
  }

  deployBound(applicationId: string, nodeId: number, generationId: string, envelope: EventEnvelope): TransitionResult {
    return this.mutateTarget(applicationId, nodeId, envelope, 'deploy_bound', generationId, (target) => {
      if (target.target_status !== 'active') {
        throw new GitOpsTransitionError('cannot bind a deploy on a tombstoned target');
      }
      this.requireMatchingDeploy(target, generationId, envelope);
      target.deployed_generation_id = generationId;
      this.clearTargetActive(target);
      if (target.failure_stage === 'deploy') {
        target.failure_stage = null;
        target.failure_class = null;
        target.failure_at = null;
      }
      this.clearTargetInterruption(target, 'deploy_started');
      // Compose bound a generation, which is success evidence, so a stale
      // recovery claim is retired the same way a Blueprint acknowledgement
      // retires one. A restore still in flight is left alone: this bind may
      // have landed beside it rather than after it.
      this.clearTargetInterruption(target, 'recovery_started');
      this.retireRecoveryClaimOnSuccess(target, applicationId, envelope);
      this.markInFlightRestore(target, envelope.at);
      return { before: {}, after: { deployedGenerationId: generationId } };
    });
  }

  /**
   * The deploy ran but Compose did not bind the generation to the workload.
   *
   * Deployed does not move: the previous workload is what is still running, and
   * claiming otherwise would make health and rollback reason about a generation
   * that was never live.
   */
  deployUnbound(applicationId: string, nodeId: number, generationId: string, envelope: EventEnvelope): TransitionResult {
    return this.mutateTarget(applicationId, nodeId, envelope, 'deploy_unbound', generationId, (target) => {
      this.requireMatchingDeploy(target, generationId, envelope);
      this.clearTargetActive(target);
      this.retireNonMovingRecoveryClaim(target, applicationId, envelope);
      this.markInFlightRestore(target, envelope.at);
      target.failure_stage = 'deploy';
      target.failure_class = 'unbound';
      target.failure_at = envelope.at;
      this.clearTargetInterruption(target, 'deploy_started');
      return {
        before: { deployedGenerationId: target.deployed_generation_id },
        after: { failureClass: 'unbound' },
      };
    }, 'failed');
  }

  /**
   * The deploy failed outright.
   *
   * `pre_mutation` means the workload was never touched, `post_mutation` means
   * it was. The deriver reports those differently because only one of them
   * leaves the previous workload intact, so the caller must classify honestly
   * from whether the mutation was handed off.
   */
  deployFailed(
    applicationId: string,
    nodeId: number,
    failureClass: 'pre_mutation' | 'post_mutation',
    envelope: EventEnvelope,
  ): TransitionResult {
    return this.mutateTarget(applicationId, nodeId, envelope, 'deploy_failed', null, (target) => {
      this.clearTargetActive(target);
      this.retireNonMovingRecoveryClaim(target, applicationId, envelope);
      this.markInFlightRestore(target, envelope.at);
      target.failure_stage = 'deploy';
      target.failure_class = failureClass;
      target.failure_at = envelope.at;
      this.clearTargetInterruption(target, 'deploy_started');
      return {
        before: { deployedGenerationId: target.deployed_generation_id },
        after: { failureClass },
      };
    }, 'failed');
  }

  /**
   * A health gate reached a verdict on a deployed generation.
   *
   * Promotion is deliberately narrow. Healthy and last-known-good move only
   * when the run passed, it observed the whole stack, and the generation it
   * watched is still the one deployed. A run that observed generation A cannot
   * vouch for B, so a stale verdict records history and moves nothing.
   *
   * Last-known-good keeps the artifact expectation only when that expectation
   * belongs to the generation being promoted. Otherwise the generation is still
   * good, its executable identity just is not proven, so the artifact pointer is
   * left null rather than borrowed from a different generation.
   */
  healthFinalized(args: {
    applicationId: string;
    nodeId: number;
    healthRunId: string;
    healthStatus: 'passed' | 'failed' | 'unknown';
    deployedGenerationId: string | null;
    targetScope: 'stack' | 'service';
    /**
     * The rollout binding of a health run reserved by the rollout executor.
     * Absent for every other run, which is what keeps the health-gated queue
     * logic out of the direct-mode path it was never written for.
     */
    rollout?: { rolloutGenerationId: string; healthPolicy: HealthRolloutPolicy } | null;
    envelope: EventEnvelope;
  }): TransitionResult {
    let decision: HealthPolicyDecision | null = null;
    let unattributable = false;
    const result = this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'health_finalized',
      args.deployedGenerationId,
      (target, app) => {
        const before = {
          healthyGenerationId: target.healthy_generation_id,
          lkgGenerationId: target.lkg_generation_id,
        };

        // A report for a run this target is not currently awaiting is evidence
        // and nothing more. It may not touch last_health_*, the healthy
        // pointer, or the LKG: the retry case is a late failure from the
        // superseded attempt arriving after the replacement attempt passed, and
        // letting it through would demote a generation that is currently
        // healthy. Recording it as history is the honest outcome, because the
        // observation did happen.
        if (args.rollout && target.pending_health_run_id !== args.healthRunId) {
          return {
            before: {},
            after: { healthRunId: args.healthRunId, healthStale: true },
          };
        }
        // A target names its rollout generation only once it is acked, so
        // "this target has not acked the run's rollout" and "this target belongs
        // to a later rollout" are the same mismatch in the guard below. Only the
        // second is superseded evidence, and the application is what tells them
        // apart: while it is still on the run's rollout generation, the run is
        // this rollout's own attempt at a target whose ack never came back.
        const unackedAttempt = args.rollout != null
          && hasNotAckedRollout(target, app)
          && app.rollout_generation_id === args.rollout.rolloutGenerationId;
        if (
          args.rollout
          && target.rollout_generation_id !== args.rollout.rolloutGenerationId
          && !unackedAttempt
        ) {
          this.releaseSupersededVerdict(args, target);
          // The application has genuinely left this rollout, so this verdict is
          // the only thing that was holding its queue: nothing else would
          // dispatch the target it still names, and the release has to be
          // reported for that re-drive to happen at all.
          unattributable = true;
          return { before: {}, after: { healthSupersededRollout: true } };
        }
        if (args.rollout && app.rollout_generation_id !== args.rollout.rolloutGenerationId) {
          // The target still names the old generation because it has not been
          // re-acked yet, but the application has moved on. Deciding here would
          // run the old policy's pause or rollback against the new rollout, and
          // the executor acts on the application's current state. The run is
          // finished either way, so its pointer is still released.
          if (this.releaseSupersededVerdict(args, target)) {
            unattributable = true;
          }
          return { before: {}, after: { healthSupersededApplication: true } };
        }
        // The verdict is recorded for stack-scope runs that name the generation
        // under test, whichever way it went. This is what lets the projection
        // keep saying `failed` after the promotion is withdrawn, instead of
        // collapsing a known-bad workload back into "never checked".
        //
        // An `unknown` verdict never overwrites what is already recorded. It is
        // what the gate records for benign conditions (a healthcheck still
        // starting, a newer operation superseding the run, a restart mid-run),
        // so letting it clear a `failed` would resurrect the exact
        // "in progress for ever" state this column exists to end, with nothing
        // left to re-verify it. A first verdict is always recorded, including
        // an `unknown` one, because "never checked" is a real answer.
        //
        // The running generation is read per target mode. A Blueprint target
        // has no deploy-bound writer, so its deployed_generation_id is null and
        // an attribution test read against it would fail for every Blueprint
        // target: the verdict would be recorded as history and never promote,
        // never gate, and never reach the projection.
        //
        // An unacked attempt is attributable on `unknown` alone. The ack is the
        // only proof the apply landed, so the observation may describe the
        // generation the dispatch tried to put on this target or the one it
        // still runs, and the hub cannot tell which. `unknown` describes both,
        // and it is the verdict that never retries, stops, or rolls back, so
        // deciding from it cannot act on evidence about the wrong generation.
        // A `passed` stays unattributed because promoting a generation the
        // target may not be running would claim convergence nothing proved, and
        // a `failed` stays unattributed because the policy's answer to it
        // (retry, stop, roll back) spends itself on whichever generation the
        // observation turned out to be about.
        //
        // The unacked case is decided on its own, ahead of the running-generation
        // test, and that ordering is load-bearing rather than stylistic. A
        // re-rollout of the same accepted generation leaves the target running
        // exactly what the run is observing, so the generation test would answer
        // true for an unacked target and attribute a `passed` or a `failed` the
        // comment above rules out.
        //
        // The fence such a verdict would write lands under the target's stale
        // pointer, which is not the pointer the queue scopes fences by, so a
        // `rollback_pending` written that way would not stop the targets that came
        // after it. A `pause` is safe regardless, because the hold below is the
        // application pause rather than the target fence.
        const attributable = target.target_status === 'active'
          && args.targetScope === 'stack'
          && !!args.deployedGenerationId
          && (unackedAttempt
            ? args.healthStatus === 'unknown'
            : runningGenerationForTarget(app, target) === args.deployedGenerationId);
        if (attributable && args.rollout) {
          decision = this.applyHealthGatedDecision(target, args.rollout.healthPolicy, args.healthStatus);
          // An unacked target's fence cannot be scoped to the rollout that wrote
          // it, because its pointer names an older rollout or none at all, and the
          // queue honours a fence only when the two match: `fencedOutOfTheQueue`
          // and the reconstruction scan both compare the target's pointer with the
          // application's. For an acked target the fence is
          // the durable hold and the executor's application pause is a
          // belt-and-braces second write. Here the roles are reversed, so the
          // pause is written in the same transaction as the fence. Atomicity is
          // the point, not the order: leaving the pause to the executor's
          // fire-and-forget sink would recreate the gap this function works to
          // avoid, a released pointer beside a fence nothing acts on under a
          // rollout that is still authorized to re-apply the generation.
          //
          // A verdict can race a teardown, and this is the one write here that
          // can refuse: `rolloutPaused` rejects an application that is no longer
          // live, which would abort the fence as well and lose the verdict. A
          // dead application needs no hold, so the refusal is dropped and the
          // fence and the evidence still commit.
          if (
            unackedAttempt
            && HOLDS_ROLLOUT.has(decision.action)
            && app.pause_at === null
          ) {
            try {
              this.rolloutPaused(
                args.applicationId,
                null,
                healthHoldReason(decision.reason),
                args.envelope,
                'health',
              );
            } catch (error) {
              if (!(error instanceof GitOpsTransitionError)) throw error;
              console.warn(
                '[GitOps] Could not hold rollout %s on health verdict: %s',
                sanitizeForLog(args.applicationId),
                sanitizeForLog(error.message),
              );
            }
          }
        }
        if (!attributable && args.rollout && target.pending_health_run_id === args.healthRunId) {
          // The run this target was awaiting has finished, but its verdict
          // cannot be attributed to what the target is running (a different
          // generation, a retired target). The queue must still be released:
          // otherwise the target reads as still observing a run that is already
          // terminal, and neither dispatch nor reconstruction will ever move it.
          target.pending_health_run_id = null;
          unattributable = true;
          return {
            before: { pendingHealthRunId: args.healthRunId },
            after: { pendingHealthRunId: null, healthUnattributable: true },
          };
        }
        if (
          attributable
          && (args.healthStatus !== 'unknown' || target.last_health_status === null)
        ) {
          target.last_health_status = args.healthStatus;
          target.last_health_generation_id = args.deployedGenerationId;
          target.last_health_run_id = args.healthRunId;
        }
        const promotable = args.healthStatus === 'passed'
          && attributable;
        if (!promotable) {
          // A failed verdict about the generation this target is currently
          // running withdraws the promotion it previously earned. Without this
          // the pointer survived a later failure, so the projection kept
          // reporting the target healthy and the portfolio kept claiming
          // convergence after a check had failed.
          //
          // Only `failed` withdraws. An `unknown` verdict is what the gate
          // records for benign infrastructural conditions (a healthcheck still
          // starting when the window ended, no containers to observe, a newer
          // operation superseding the run), and the gate is re-armed against
          // the already-applied generation on every update. Revoking on those
          // would move a healthy application out of its settled state with
          // nothing re-verifying it until the next deploy.
          //
          // Attribution is shared with promotion, so a verdict that cannot be
          // tied to the running stack neither promotes nor demotes.
          const demotes = args.healthStatus === 'failed'
            && attributable
            && target.healthy_generation_id === args.deployedGenerationId;
          if (demotes) {
            // `lkg_generation_id` is deliberately left alone. It is a
            // high-water mark of the newest generation that ever passed, and
            // the rollback paths read it as a restore candidate rather than a
            // live health claim. Revoking it here would discard a recovery
            // target on one failed check, which is a separate decision from
            // withdrawing the claim that this workload is currently healthy.
            target.healthy_generation_id = null;
          }
          return {
            before,
            after: {
              ...before,
              healthyGenerationId: target.healthy_generation_id,
              promoted: false,
              demoted: demotes,
              healthStatus: args.healthStatus,
            },
          };
        }

        const generationId = args.deployedGenerationId as string;
        target.healthy_generation_id = generationId;
        target.lkg_generation_id = generationId;

        const expected = target.expected_artifact_set_id
          ? this.store().getArtifactSet(target.expected_artifact_set_id)
          : undefined;
        target.lkg_artifact_set_id = expected && expected.generation_id === generationId
          ? expected.id
          : null;
        // A generation that just passed is available again, whatever made the
        // previous one unavailable.
        target.lkg_unavailable_at = null;
        target.lkg_unavailable_reason = null;

        return {
          before,
          after: {
            healthyGenerationId: generationId,
            lkgGenerationId: generationId,
            lkgArtifactSetId: target.lkg_artifact_set_id,
            promoted: true,
          },
        };
      },
      args.healthStatus === 'unknown' ? 'unknown' : 'committed',
    );
    if (decision) return { ...result, healthDecision: decision };
    return unattributable ? { ...result, healthUnattributable: true } : result;
  }

  /**
   * Consume one health-gated attempt and record what the verdict does to the
   * queue.
   *
   * The returned action is deliberately not executed here. This runs inside a
   * synchronous single-writer transaction, and advancing the queue is async
   * transport under deploy locks. The caller reads the action off the returned
   * transition and does that work after the commit, so a decision can never be
   * visible without the state that justified it.
   *
   * `pending_health_run_id` is cleared for every action, including the ones that
   * stop the rollout: the run was consumed, and leaving it set would make the
   * target permanently unadvanceable and read as still-observing forever.
   */
  private applyHealthGatedDecision(
    target: GitOpsTargetCurrentRow,
    policy: HealthRolloutPolicy,
    verdict: 'passed' | 'failed' | 'unknown',
  ): HealthPolicyDecision {
    const decision = decideHealthRolloutAction({
      policy,
      verdict,
      attemptsUsed: target.health_attempts,
      // The generation is what the restore consumes, and it is the one half the
      // hub can know for a Blueprint target: the node's recovery row never
      // leaves the node, so a reference is not something this decision can test.
      recoveryAvailable: target.recovery_generation_id !== null,
    });
    target.pending_health_run_id = null;
    if (decision.action === 'none') {
      // Observe, or a verdict the frozen policy does not act on. The run is
      // consumed and the outcome is recorded, but nothing about the rollout
      // changes, so no fence is written and no retry budget is spent.
      return decision;
    }
    // The retry budget is spent by the retry itself, not by the failure that
    // asked for it, so a verdict that is never acted on (because the rollout
    // stopped first) does not burn the attempt.
    if (decision.action === 'retry') {
      target.health_attempts = target.health_attempts + 1;
    }
    // A pass hands the queue on and clears any earlier stop, so a resumed
    // rollout is not held by a fence from a previous attempt. Every action that
    // reaches here writes a fence, and `none` returned above, so the reason
    // narrowed here is always a value the column accepts.
    if (decision.action === 'advance') target.health_stop_reason = null;
    // A rollback decision is a distinct fence from a pause, because it has to
    // survive a crash between deciding and doing: a fence that read as `pause`
    // would be answered by a resume, and the rollback would be lost with the
    // rollout carrying on past a target that is still on the failed generation.
    else target.health_stop_reason = decision.action === 'rollback' ? 'rollback_pending' : decision.reason;
    return decision;
  }

  /**
   * Retire an application. Tombstones never reactivate.
   *
   * Configured identity and SHA pointers are kept as frozen facts so the
   * projection can still say what this application was, and a reattach must
   * mint a new application id rather than reviving this row.
   */
  applicationTombstoned(
    applicationId: string,
    lifecycleStatus: 'deleted' | 'detached',
    envelope: EventEnvelope,
  ): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'application_tombstoned', 'committed', (app) => {
      if (app.lifecycle_status === 'deleted' || app.lifecycle_status === 'detached') {
        throw new GitOpsTransitionError('application is already tombstoned');
      }
      app.lifecycle_status = lifecycleStatus;
      this.clearActive(app);
      app.failure_stage = null;
      app.failure_class = null;
      app.failure_at = null;
    });
  }

  /** Retire one target, clearing its last-known-good along with its operation state. */
  targetTombstoned(applicationId: string, nodeId: number, envelope: EventEnvelope): TransitionResult {
    return this.mutateTarget(applicationId, nodeId, envelope, 'target_tombstoned', null, (target) => {
      const before = { targetStatus: target.target_status };
      target.target_status = 'tombstoned';
      this.clearTargetActive(target);
      target.failure_stage = null;
      target.failure_class = null;
      target.failure_at = null;
      target.lkg_generation_id = null;
      target.lkg_artifact_set_id = null;
      target.lkg_unavailable_at = null;
      target.lkg_unavailable_reason = null;
      // A restore that is still moving keeps its marker through the retirement,
      // so boot can still select and reclassify it after a crash.
      this.markInFlightRestore(target, envelope.at);
      // A retired target stops answering for the hold it may have claimed; if it
      // was the last claimant, the hold goes with it rather than stranding.
      this.clearApplicationRecoveryWhenNoTargetFails(applicationId, nodeId, envelope);
      return { before, after: { targetStatus: 'tombstoned' } };
    });
  }

  /**
   * Schedule a retry after a failed fetch.
   *
   * The failure stays visible: a scheduled retry is a plan, not a resolution,
   * and hiding the failure behind it would make a stack that keeps failing look
   * merely busy. `fetch_started` clears the schedule when the retry runs.
   */
  sourceRetryScheduled(
    applicationId: string,
    retryAt: number,
    retryCount: number,
    envelope: EventEnvelope,
  ): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'source_retry_scheduled', 'committed', (app) => {
      if (app.suspended_at) throw new GitOpsTransitionError('source is suspended');
      if (app.active_operation_stage) {
        throw new GitOpsTransitionError('cannot schedule a retry while an operation is in flight');
      }
      app.retry_at = retryAt;
      app.retry_count = retryCount;
    });
  }

  /**
   * Schedule the next poll for a source that settled without needing a retry.
   *
   * Like the retry cursor, the poll cursor is a plan, not a resolution: it
   * never hides a failure (the failure branches win in the derivation) and
   * never overwrites a staged candidate or an accepted generation, which the
   * derivation reports ahead of the waiting state.
   */
  sourcePollScheduled(applicationId: string, nextPollAt: number, envelope: EventEnvelope): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'source_poll_scheduled', 'committed', (app) => {
      if (app.suspended_at) throw new GitOpsTransitionError('source is suspended');
      if (app.active_operation_stage) {
        throw new GitOpsTransitionError('cannot schedule a poll while an operation is in flight');
      }
      app.next_poll_at = nextPollAt;
    });
  }

  /**
   * Persist a resolved source policy onto an application. Callers resolve
   * the live row (the upsert path reads it through gitopsApplicationFor, so
   * detached rows never reach this transition); suspension and detachment
   * are not checked here. Configuration, not work: a suspended source keeps
   * taking policy edits (suspension gates fetching and applying, not
   * configuration), but the policy cannot flip under an operation that is
   * mid-flight, since the settle path reads the policy when deciding
   * acceptance.
   *
   * Moving to manual consumes any armed cursor, poll or retry: manual
   * sources never join the unattended cadence, so a cursor left armed would
   * be picked up every tick, declined by the controller's manual guard, and
   * left in place, projecting a scheduled wake that can never run. The
   * failure evidence stays untouched, so the last failure remains visible.
   */
  sourcePolicyChanged(applicationId: string, sourcePolicy: SourcePolicy, envelope: EventEnvelope): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'source_policy_changed', 'committed', (app) => {
      if (app.active_operation_stage) {
        throw new GitOpsTransitionError('cannot change the source policy while an operation is in flight');
      }
      app.source_policy = sourcePolicy;
      // The block reason explains why the automatic path refused; once the
      // policy is no longer automatic, the generic review state is the
      // truthful one. Review_required stays for the derivation to interpret.
      if (sourcePolicy !== 'automatic') {
        app.review_block_reason = null;
      }
      if (sourcePolicy === 'manual') {
        app.next_poll_at = null;
        app.retry_at = null;
      }
    });
  }

  /**
   * Change the placement policy. Configuration, not work.
   *
   * Mints no intent revision and no rollout candidate, and clears no source
   * acceptance and no operator approval. The edit decides what a *future*
   * placement decision may do; an operator's approval stands, because an
   * operator is not the policy. That is the same rule the health policy write
   * follows, and it is why a policy change never appears as drift.
   *
   * Arming the policy again is the one exception, and it withdraws what the
   * policy itself decided while it was last armed, with the rollout
   * authorization that stood on it. Execution stops the moment the policy goes,
   * but the approvals stayed on the row, so setting the policy back handed the
   * next tick a decision made days earlier, on evidence nobody has read since.
   * Re-arming says what a *future* change may do unattended; the change that
   * was already decided waits for the operator, and the generation it opened
   * waits with it, so the rollout pauses rather than being cancelled under them.
   *
   * Refuses while an operation is in flight, because the operation is reading
   * the policy this edit would change underneath it.
   */
  placementPolicyChanged(args: {
    applicationId: string;
    placementPolicy: PlacementPolicy;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateApp(
      args.applicationId,
      args.envelope,
      'placement_policy_changed',
      'committed',
      (app) => {
        if (app.lifecycle_status !== 'active') throw new GitOpsTransitionError('application is not live');
        if (app.active_operation_stage) {
          throw new GitOpsTransitionError('cannot change the placement policy while an operation is in flight');
        }
        if (app.placement_policy === args.placementPolicy) {
          throw new GitOpsTransitionError('the placement policy is already set to that value');
        }
        app.placement_policy = args.placementPolicy;
        // A reason recorded under the old policy explains a decision that policy
        // made, and this one is no longer configured. Left in place it would be
        // read as the current reason for whatever review is open next.
        app.placement_policy_refusal_reason = null;
        app.placement_policy_refused_at = null;
        // The snapshot the single writer takes records both the policy value and
        // the pointers it moved, so the withdrawal needs no payload of its own.
        if (args.placementPolicy === 'bounded_auto') this.withdrawPolicyAuthority(app);
      },
    );
  }

  /**
   * Withdraw the authority a policy wrote, leaving an operator's alone.
   *
   * The pointers are what name the authority, so clearing them is what makes it
   * unusable: the reconciler's policy path and the preview's authority label
   * both resolve through the placement pointer, and a rollout authorization is
   * only live while the placement it names is. The authority recorded on the row
   * decides this rather than the pointer being non-null, because an operator's
   * approval is the operator's own decision and survives every policy edit.
   *
   * An unreadable approval row is left in place on purpose. A missing row is
   * damage, and the gate that resolves it refuses the whole plan rather than
   * falling back to the operator's own approval, which is the direction damage
   * should fail.
   */
  private withdrawPolicyAuthority(app: GitOpsApplicationRow): void {
    if (app.placement_approval_ref === null) return;
    if (this.store().getApproval(app.placement_approval_ref)?.authority !== 'configured_policy') return;
    app.placement_approval_ref = null;
    app.rollout_authorization_ref = null;
  }

  /**
   * Change the rollout authorization policy. Configuration, not work, on the
   * same terms as `placementPolicyChanged`: nothing already authorized is
   * withdrawn, and no intent, candidate, or generation is minted or cleared.
   *
   * Arming it again is the exception, and it withdraws what stood on the
   * automatic authority rather than only pausing it. Executing a placement is a
   * rollout, so both settings gate one unattended authority; an operator's
   * approval is untouched, and the generation stays so a fresh approval and
   * authorization re-drive it.
   */
  rolloutAuthorizationPolicyChanged(args: {
    applicationId: string;
    policy: RolloutAuthorizationPolicy;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateApp(
      args.applicationId,
      args.envelope,
      'rollout_authorization_policy_changed',
      'committed',
      (app) => {
        if (app.lifecycle_status !== 'active') throw new GitOpsTransitionError('application is not live');
        if (app.active_operation_stage) {
          throw new GitOpsTransitionError(
            'cannot change the rollout authorization policy while an operation is in flight',
          );
        }
        if (app.rollout_authorization_policy === args.policy) {
          throw new GitOpsTransitionError('the rollout authorization policy is already set to that value');
        }
        app.rollout_authorization_policy = args.policy;
        // Same terms as `placementPolicyChanged`, and recorded the same way.
        if (args.policy === 'automatic') this.withdrawPolicyAuthority(app);
      },
    );
  }

  /**
   * Stop acting on a source without forgetting anything about it.
   *
   * Suspension is a decision about future work, so every success pointer stays
   * exactly where it is. An operation in flight is interrupted rather than
   * abandoned, so it does not report as running for ever.
   */
  sourceSuspended(applicationId: string, reason: string, envelope: EventEnvelope): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'source_suspended', 'committed', (app, extras) => {
      if (app.lifecycle_status !== 'active') throw new GitOpsTransitionError('source is not live');
      if (app.active_operation_stage) {
        const interrupted = this.interruptActiveOperations(applicationId, envelope);
        extras.historyIds.push(...interrupted.historyIds);
        const reloaded = this.requireApp(applicationId);
        app.interruption_stage = reloaded.interruption_stage;
        app.interruption_at = reloaded.interruption_at;
        app.interruption_operation_id = reloaded.interruption_operation_id;
        app.interruption_generation_id = reloaded.interruption_generation_id;
        this.clearActive(app);
      }
      app.suspended_at = envelope.at;
      app.source_suspended_reason = reason;
    });
  }

  /** Resume acting on a source. Does not fetch: the operator decides when. */
  sourceUnsuspended(applicationId: string, envelope: EventEnvelope): TransitionResult {
    return this.mutateApp(applicationId, envelope, 'source_unsuspended', 'committed', (app) => {
      if (!app.suspended_at) throw new GitOpsTransitionError('source is not suspended');
      app.suspended_at = null;
      app.source_suspended_reason = null;
    });
  }

  /**
   * Reserve a durable attempt before any side effect: a bare history
   * insert in its own transaction, deliberately not through mutateApp, so
   * nothing about the application row changes. A `reserved: false` return
   * means this exact (application, operation) already reserved -- the
   * caller reconstructs from durable state rather than repeating work.
   *
   * `followerOf` records that this reservation joined another running
   * attempt. Recovery uses the link to settle the follower from its leader's
   * result. `deliveryIntent` preserves the original webhook apply and deploy
   * decision so redelivery cannot change behavior with later settings.
   */
  reserveReconcileAttempt(
    applicationId: string,
    envelope: EventEnvelope,
    followerOf?: string,
    deliveryIntent?: ReconcileDeliveryIntent,
  ): { reserved: boolean } {
    return this.raw().transaction(() => ({
      reserved: this.insertReconcileReservation(this.requireApp(applicationId), envelope, followerOf, deliveryIntent),
    }))();
  }

  /**
   * Allocate the next attemptSeq for a submission with no stable external
   * delivery identity, and reserve its durable attempt in the same
   * transaction, so two concurrent submissions can never mint the same
   * operation id. Unlike reserveReconcileAttempt, this does write one
   * column of application state (attempt_seq) -- allocation is the one
   * thing here that is not a bare history insert, since a fresh id has to
   * come from somewhere durable. Only the allocated id's uniqueness is
   * load-bearing; its embedded sequence number is for traceability.
   *
   * `dispatchGenerationId` marks the reservation as an accepted-generation
   * dispatch and names the generation it promotes. Recovery reads the
   * marker to settle an interrupted dispatch against pipeline-stage
   * evidence instead of the plain source-facet projection, which cannot
   * tell "never promoted" from "promoted but never settled".
   *
   * `dispatchDeployRequested` records, on that same reservation row, that
   * the dispatch asked the pipeline to deploy. It is the one durable fact
   * about deploy intent written before any step that can fail for
   * persistence reasons, so on rows that carry it an outage that spans the
   * whole deploy branch (where the intent row, the refusal witness, and the
   * settle all fail together) cannot be misread: recovery consults it when
   * the later deploy-evidence rows are absent, and a deploy-requested
   * attempt never settles through the apply-only source projection, which
   * would report a requested-and-never-started deploy as quiet
   * convergence. Reservations written before this fact existed carry no
   * key and keep the conservative projection reading.
   */
  allocateReconcileAttempt(
    applicationId: string,
    actor: string | null,
    trigger: string,
    at: number,
    followerOf?: string,
    dispatchGenerationId?: string,
    dispatchDeployRequested?: boolean,
  ): { operationId: string; reserved: boolean } {
    return this.raw().transaction(() => {
      const app = this.requireApp(applicationId);
      const seq = app.attempt_seq + 1;
      this.raw().prepare('UPDATE gitops_applications SET attempt_seq = ? WHERE id = ?').run(seq, applicationId);
      const operationId = `${applicationId}:attempt:${seq}`;
      const envelope: EventEnvelope = { operationId, actor, trigger, at };
      return {
        operationId,
        reserved: this.insertReconcileReservation(app, envelope, followerOf, undefined, dispatchGenerationId, dispatchDeployRequested),
      };
    })();
  }

  /**
   * The reservation row itself, shared by reserveReconcileAttempt and
   * allocateReconcileAttempt: a bare history insert whose dedupe index is
   * what makes a repeat reservation report false rather than recording a
   * second attempt.
   */
  private insertReconcileReservation(
    app: GitOpsApplicationRow,
    envelope: EventEnvelope,
    followerOf: string | undefined,
    deliveryIntent?: ReconcileDeliveryIntent,
    dispatchGenerationId?: string,
    dispatchDeployRequested?: boolean,
  ): boolean {
    return this.history(app, envelope, {
      stage: 'source_reconcile_started',
      outcome: 'committed',
      before: {},
      after: {
        ...(followerOf ? { followerOf } : {}),
        ...(deliveryIntent ? { deliveryIntent } : {}),
        ...(dispatchGenerationId ? { dispatchGenerationId } : {}),
        // Written only when true, so apply-only dispatches and legacy
        // reservations keep the exact payload shape readers already handle.
        ...(dispatchDeployRequested ? { dispatchDeployRequested: true } : {}),
      },
    }) !== null;
  }

  /**
   * Settle a reserved attempt with its normalized outcome, the same way:
   * a bare history insert, not a state mutation. Safe to call more than
   * once for the same operation; a repeat is a no-op via the history
   * dedupe index, so the first settled result is never overwritten.
   */
  settleReconcileAttempt(
    applicationId: string,
    envelope: EventEnvelope,
    result: ReconcileResult,
  ): { settled: boolean } {
    return this.raw().transaction(() => {
      const app = this.requireApp(applicationId);
      const historyId = this.history(app, envelope, {
        stage: 'source_reconcile_settled',
        outcome: 'committed',
        before: {},
        after: { ...result },
      });
      return { settled: historyId !== null };
    })();
  }

  /**
   * Witness that an accepted-generation promotion committed to the
   * filesystem.
   *
   * Dispatch calls this at the promotion commit boundary, before any source
   * bookkeeping runs, so the evidence exists in exactly the crash window
   * where the rewritten files do but the source rows do not. Recovery reads
   * it scoped to the dispatch's own
   * operation id: a later generation that happens to share an earlier one's
   * commit SHA or plan fingerprint cannot inherit its promotion evidence, and
   * a crash between the file rewrite and the source-row update still reports
   * that the promotion ran. A bare history insert, replay-safe like the
   * reservation.
   */
  promotionCommitted(args: {
    applicationId: string;
    envelope: EventEnvelope;
    generationId: string;
    commitSha: string;
    planFingerprint: string;
  }): { recorded: boolean } {
    const payload: PromotionCommittedPayload = {
      generationId: args.generationId,
      commitSha: args.commitSha,
      planFingerprint: args.planFingerprint,
    };
    return this.raw().transaction(() => {
      const app = this.requireApp(args.applicationId);
      const historyId = this.history(app, args.envelope, {
        stage: 'promotion_committed',
        outcome: 'committed',
        before: {},
        after: { ...payload },
        generationId: args.generationId,
        commitSha: args.commitSha,
      });
      return { recorded: historyId !== null };
    })();
  }

  /**
   * Record that a bound dispatch entered its deploy branch, naming the
   * deploy operation id the dispatch minted for the Compose run it intends
   * to start.
   *
   * The intent is journaled before the branch's fallible preparation (the
   * policy gate, the recovery handoff) so an attempt that reached the
   * deploy branch can never be mistaken for an apply-only completion.
   * Dispatch threads the id into the deploy invocation, so Compose's own
   * deploy transitions land under it (see `beginGitOpsDeploy`). This row is
   * the durable deploy intent: recovery of a dispatch that bound but never
   * settled reads it to tell "Compose was never reached" from "the deploy ran
   * and its settlement was lost", and to name the exact deploy operation
   * either way. Bare history insert scoped to the dispatch's operation,
   * replay-safe.
   */
  deployDispatched(args: {
    applicationId: string;
    envelope: EventEnvelope;
    generationId: string;
    commitSha: string;
    deployOperationId: string;
  }): { recorded: boolean } {
    const payload: DeployDispatchedPayload = {
      generationId: args.generationId,
      commitSha: args.commitSha,
      deployOperationId: args.deployOperationId,
    };
    return this.raw().transaction(() => {
      const app = this.requireApp(args.applicationId);
      const historyId = this.history(app, args.envelope, {
        stage: 'deploy_dispatched',
        outcome: 'committed',
        before: {},
        after: { ...payload },
        generationId: args.generationId,
        commitSha: args.commitSha,
      });
      return { recorded: historyId !== null };
    })();
  }

  /**
   * Record that a bound dispatch refused to start its deploy because the
   * deploy intent could not be durably recorded and read back.
   *
   * The refusal witness exists so recovery's reconstruction of an
   * unsettled attempt matches what the live pipeline would have settled:
   * without it, a failed intent write leaves no `deploy_dispatched` row,
   * and recovery falls back to the reservation's deploy-request fact
   * (absent on reservations written before that fact existed, where the
   * attempt then reads as the apply-only completion the projection
   * describes). The witness names the refusal specifically, so the
   * reconstruction states the refusal rather than the generic no-record
   * outcome. The row names no deploy operation (there is none), so
   * recovery acts on its presence alone. Bare history insert scoped to the
   * dispatch's operation, replay-safe like the intent row.
   */
  deployIntentRefused(args: {
    applicationId: string;
    envelope: EventEnvelope;
    generationId: string;
    commitSha: string;
  }): { recorded: boolean } {
    const payload: DeployIntentRefusedPayload = {
      generationId: args.generationId,
      commitSha: args.commitSha,
    };
    return this.raw().transaction(() => {
      const app = this.requireApp(args.applicationId);
      const historyId = this.history(app, args.envelope, {
        stage: 'deploy_intent_refused',
        outcome: 'committed',
        before: {},
        after: { ...payload },
        generationId: args.generationId,
        commitSha: args.commitSha,
      });
      return { recorded: historyId !== null };
    })();
  }

  /**
   * Pause a rollout, application-wide or on one target.
   *
   * A pause says nothing about health: whatever was deployed is still deployed,
   * and treating a paused rollout as converged is the misreading this guards.
   */
  rolloutPaused(
    applicationId: string,
    nodeId: number | null,
    reason: string,
    envelope: EventEnvelope,
    origin: 'operator' | 'system' | 'health' = 'operator',
  ): TransitionResult {
    if (nodeId === null) {
      return this.mutateApp(applicationId, envelope, 'rollout_paused', 'committed', (app) => {
        if (app.lifecycle_status !== 'active') throw new GitOpsTransitionError('application is not live');
        app.pause_at = envelope.at;
        app.pause_reason = reason;
        app.pause_origin = origin;
      }, {
        // The reason is operator-authored evidence for the hold. The compact
        // app snapshot omits it, so it is merged into the delta explicitly and
        // the notification carries it. The origin travels with it so a reader
        // can tell a hold a source change may clear from one only a person can.
        historyAfter: { pauseReason: reason, pauseOrigin: origin },
      });
    }
    return this.mutateTarget(applicationId, nodeId, envelope, 'rollout_paused', null, (target) => {
      if (target.target_status !== 'active') throw new GitOpsTransitionError('target is tombstoned');
      const before = { pauseAt: target.pause_at };
      target.pause_at = envelope.at;
      target.pause_reason = reason;
      return { before, after: { pauseAt: envelope.at, pauseReason: reason } };
    });
  }

  rolloutUnpaused(applicationId: string, nodeId: number | null, envelope: EventEnvelope): TransitionResult {
    if (nodeId === null) {
      return this.mutateApp(applicationId, envelope, 'rollout_unpaused', 'committed', (app) => {
        if (!app.pause_at) throw new GitOpsTransitionError('application is not paused');
        app.pause_at = null;
        app.pause_reason = null;
        app.pause_origin = 'operator';
        // An application-wide resume is the operator's answer to whatever the
        // hold said, so an acceptance bound to a placement they have now seen
        // stops binding it. Only the fleet-wide verb does this: a target-scoped
        // resume answers one target's fence and says nothing about where the
        // application as a whole may deploy.
        this.store().releaseConfirmedPlacement(applicationId);
        // A resume answers a *hold*: the operator has seen it and wants the
        // rollout to carry on, so the target the hold was about is deployed again
        // and the policy decides afresh. `health_attempts` is deliberately kept, so
        // `retry_once` still only ever gets one automatic attempt.
        //
        // It does not answer a *finished* target. `stop` and a completed
        // `rollback` are not holds: their targets are where the policy put them,
        // and re-deploying them on a resume would re-apply the generation that
        // just failed, which for a rollback means failing and rolling back again
        // for ever with the rest of the fleet never reached. Those fences also
        // survive, which is what keeps a restart from re-holding a rollout the
        // operator has already answered for.
        for (const target of this.store().listTargets(applicationId)) {
          if (target.health_stop_reason === null) continue;
          if (RESUMABLE_HEALTH_FENCES.has(target.health_stop_reason)) {
            // Any resumable fence goes, whether the target acked this rollout or
            // not. The unacked case is the reason: a target whose pointer does not
            // match can never satisfy the equality the queue scopes fences by, so
            // its fence is inert and the card would report a stopped target while
            // the rollout re-drove it. That is true of a null pointer on a first
            // rollout and of the previous rollout's value on a re-rollout, so the
            // test is the mismatch and not the null.
            //
            // Clearing it cannot lose a decision the operator still has to make.
            // Only a resumable fence is cleared. A stop and a completed rollback
            // are answers rather than questions, and a rollback still in flight is
            // neither, so all three fall through to the branch below or past it.
            this.store().upsertTarget({ ...target, health_stop_reason: null });
            continue;
          }
          // A finished target keeps its outcome, and the resume is recorded
          // beside it rather than by erasing it. Erasing it cannot work: the
          // fence is also what reconstruction holds the rollout on, so a restart
          // would re-pause a rollout the operator had already answered, and
          // repeating resume and restart would repeat the hold for ever.
          //
          // Scoped to the rollout that wrote it, unlike the clearing above. A
          // finished outcome under a stale pointer belongs to a rollout this
          // resume is not answering, and the outcome is a record of what that
          // rollout did to the node: this one will re-drive the target, so
          // marking it acknowledged here would tell the operator the policy was
          // finished with a target it is about to deploy to.
          if (
            ACKNOWLEDGED_HEALTH_FENCES.has(target.health_stop_reason)
            && target.rollout_generation_id === app.rollout_generation_id
          ) {
            this.store().upsertTarget({ ...target, health_stop_reason: 'stop_acknowledged' });
          }
        }
      });
    }
    return this.mutateTarget(applicationId, nodeId, envelope, 'rollout_unpaused', null, (target) => {
      if (!target.pause_at) throw new GitOpsTransitionError('target is not paused');
      const before = { pauseAt: target.pause_at };
      target.pause_at = null;
      target.pause_reason = null;
      return { before, after: { pauseAt: null } };
    });
  }

  /**
   * Record that a rollout reached some targets and not others.
   *
   * The partial record is descriptive only. It never stands in for a deployed
   * pointer: those move per target, from the deploy events, or not at all.
   */
  partiallyRolledOut(
    applicationId: string,
    nodeId: number | null,
    partialJson: string,
    envelope: EventEnvelope,
  ): TransitionResult {
    decodeGitOpsJson(partialJson);
    if (nodeId === null) {
      return this.mutateApp(applicationId, envelope, 'partially_rolled_out', 'committed', (app) => {
        app.partial_json = partialJson;
      });
    }
    return this.mutateTarget(applicationId, nodeId, envelope, 'partially_rolled_out', null, (target) => {
      const before = { partial: target.partial_json !== null };
      target.partial_json = partialJson;
      return { before, after: { partial: true } };
    });
  }

  /**
   * A Blueprint's effective source state changed, so a new intent describes it.
   *
   * Minting is the caller's decision, not this transition's: a no-op edit must
   * mint nothing, because every later comparison is against the intent that is
   * current, and a fresh id for an unchanged Blueprint would invalidate
   * acknowledgements that are still accurate.
   */
  intentRevised(args: {
    applicationId: string;
    intent: GitOpsIntentRevisionRow;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateApp(args.applicationId, args.envelope, 'intent_revised', 'committed', (app, extras) => {
      if (app.lifecycle_status !== 'active') throw new GitOpsTransitionError('application is not live');
      if (args.intent.application_id !== args.applicationId) {
        throw new GitOpsTransitionError('intent belongs to another application');
      }
      // Read before the pointer moves: the freeze is keyed on the compose, and
      // only the intent this one replaces can say what that compose was.
      const previousIntentId = app.intent_revision_id;
      const previousIntent = previousIntentId === null
        ? null
        : this.store().getIntentRevision(previousIntentId) ?? null;
      this.store().insertIntentRevision(args.intent);
      app.intent_revision_id = args.intent.id;
      // Inline freeze is per compose content. A compose edit must drop the prior
      // freeze so the next successful deploy binds this compose's digests.
      //
      // A roster change mints an intent without touching the compose, and the
      // freeze was cleared for it anyway. That dropped the desired generation on
      // every placed target and left the applied one where it was, so the next
      // freeze pointed every retained target at a generation id for content it
      // was already running: the reconciler repairs a retained node only when the
      // compose changed, so nothing ever re-acknowledged it and the projection
      // reported a permanent "running a different generation" divergence that no
      // Apply could clear. Content is the identity the freeze exists for, so a
      // change that leaves the content alone keeps it.
      //
      // An unreadable prior intent falls to clearing: the freeze is an
      // executable identity, and re-resolving it is the safe direction.
      const composeChanged = previousIntent === null
        || previousIntent.compose_content_sha256 !== args.intent.compose_content_sha256;
      if (app.target_mode === 'inline_blueprint' && composeChanged) {
        this.clearInlineFreezePointers(app);
      }
      this.invalidatePlacementOnMaterialChange(app, args.envelope, extras);
    });
  }

  /**
   * Release a target that is awaiting a health run that no longer exists.
   *
   * Scoped by compare-and-clear: the pointer has to still be the run in
   * question, so a verdict that landed in the meantime is not overwritten. This
   * is separate from `healthFinalized` because that transition reads a verdict,
   * and there is no verdict to read here: the row is gone, so there is nothing to
   * attribute and nothing to decide from. Run history is pruned, so this is
   * reachable rather than theoretical, and without it the target reads as still
   * observing a run that will never report, which the queue then skips for ever.
   */
  healthRunReleased(args: {
    applicationId: string;
    nodeId: number;
    healthRunId: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'health_run_released',
      null,
      (target) => {
        if (target.pending_health_run_id !== args.healthRunId) {
          throw new GitOpsTransitionError('the target is no longer awaiting that health run');
        }
        const before = { pendingHealthRunId: target.pending_health_run_id };
        target.pending_health_run_id = null;
        return { before, after: { pendingHealthRunId: null } };
      },
    );
  }

  /**
   * Record the operator's health-and-rollout policy selection.
   *
   * Written onto the current intent revision in place rather than as a new one,
   * because this is a health-domain decision and minting an intent revision
   * would invalidate placement approval, source acceptance, and the rollout
   * authorization along with it. Those are separate authority domains, and a
   * health change is only allowed to move its own.
   *
   * A rollout already running keeps the policy frozen into its generation. This
   * write therefore takes effect at the next authorization, not immediately.
   */
  healthRolloutPolicySet(args: {
    applicationId: string;
    policy: HealthRolloutPolicy;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateApp(
      args.applicationId,
      args.envelope,
      'health_rollout_policy_set',
      'committed',
      (app) => {
        if (app.lifecycle_status !== 'active') throw new GitOpsTransitionError('application is not live');
        if (!app.intent_revision_id) {
          throw new GitOpsTransitionError('the application has no intent revision to carry the policy');
        }
        const intent = this.store().getIntentRevision(app.intent_revision_id);
        if (!intent) {
          throw new GitOpsTransitionError('the current intent revision could not be read');
        }
        const before = {
          healthPolicy: decodeIntentHealthPolicy(intent.health_failure_rollback_policy_json),
        };
        this.store().updateIntentHealthPolicy(intent.id, encodeIntentHealthPolicy(args.policy));
        return { before, after: { healthPolicy: args.policy } };
      },
    );
  }

  /**
   * Open a rollout candidate for an intent and the nodes it must reach.
   *
   * Carries candidate-time facts only. Approval and preflight identities are
   * composed later from their own rows, so a candidate can be opened before
   * anything has authorized it without implying that anything has.
   */
  rolloutCandidateOpened(args: {
    applicationId: string;
    candidate: GitOpsRolloutCandidateRow;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateApp(args.applicationId, args.envelope, 'rollout_candidate_opened', 'committed', (app, extras) => {
      if (app.lifecycle_status !== 'active') throw new GitOpsTransitionError('application is not live');
      if (args.candidate.application_id !== args.applicationId) {
        throw new GitOpsTransitionError('candidate belongs to another application');
      }
      if (args.candidate.intent_revision_id !== app.intent_revision_id) {
        throw new GitOpsTransitionError('candidate does not name the current intent');
      }
      this.store().insertRolloutCandidate(args.candidate);
      app.rollout_candidate_id = args.candidate.id;
      this.invalidatePlacementOnMaterialChange(app, args.envelope, extras);
    });
  }

  /**
   * Record that a Blueprint was approved before placement was a separate fact.
   *
   * The row is never authoritative for placement or source acceptance. It only
   * marks that a combined approval existed so the dual-write period can tell
   * "never approved" from "approved before Apply wrote a placement row".
   */
  legacyCombinedAppended(args: {
    applicationId: string;
    approvalId: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateApp(args.applicationId, args.envelope, 'legacy_combined_appended', 'committed', (app) => {
      if (app.lifecycle_status !== 'active') throw new GitOpsTransitionError('application is not live');
      this.store().insertApproval({
        id: args.approvalId,
        kind: 'legacy_combined',
        authority: 'legacy_combined',
        authoritative: 0,
        application_id: args.applicationId,
        generation_id: null,
        intent_revision_id: null,
        artifact_set_id: null,
        rollout_candidate_id: null,
        rollout_generation_id: null,
        source_acceptance_ref: null,
        placement_approval_ref: null,
        required_targets_json: null,
        preflight_fingerprint: null,
        fingerprint: null,
        blast_json: null,
        policy_provenance_json: null,
        actor: args.envelope.actor,
        created_at: args.envelope.at,
      });
      // Live pointer only. Never copy this id into placement, source, or
      // authorization slots: resolveApprovalRef refuses that for this kind.
      app.legacy_combined_approval_ref = args.approvalId;
    });
  }

  /**
   * Placement approval opens a rollout generation for the current intent and
   * candidate.
   *
   * History order is placement_approved, then rollout_generation_opened, so a
   * reader can tell the approval happened before the generation pointer
   * moved. The generation's provenance names the path that opened it:
   * `legacy_inline` for the combined Inline Apply (which passes nothing and
   * gets the default), `placement_approval` for the decomposed Git-managed
   * action, where the generation is a placement-only placeholder until a
   * rollout authorization supersedes it.
   *
   * `authority` is required rather than defaulted, because a default here would
   * silently mislabel an automatic approval as an operator's. The only two
   * values are an operator and a configured policy, and `policyProvenanceJson`
   * must be supplied whenever the authority is the policy: a decision with no
   * record of the snapshot that made it is not reviewable, so the pair is
   * checked together rather than trusted individually.
   *
   * Refuses when an approval already exists for this intent and candidate. The
   * currency checks below only catch a *stale* approval, so replaying the same
   * current one would otherwise mint a second approval row, supersede the
   * generation it had just opened, and write a second pair of history rows
   * under a fresh operation id.
   */
  placementApproved(args: {
    applicationId: string;
    approvalId: string;
    intentRevisionId: string;
    blastJson: string;
    requiredNodeIds: readonly number[];
    fingerprint: string | null;
    actor: string | null;
    envelope: EventEnvelope;
    rolloutGenerationId: string;
    candidateId: string;
    authority: 'operator' | 'configured_policy';
    policyProvenanceJson: string | null;
    strategyJson?: string;
    provenance?: 'legacy_inline' | 'placement_approval';
  }): TransitionResult {
    return this.mutateApp(
      args.applicationId,
      args.envelope,
      'rollout_generation_opened',
      'committed',
      (app, extras) => {
        if (app.lifecycle_status !== 'active') throw new GitOpsTransitionError('application is not live');
        if (args.authority === 'configured_policy' && args.policyProvenanceJson === null) {
          throw new GitOpsTransitionError('a policy-authorized approval must record its policy snapshot');
        }
        if (args.authority === 'operator' && args.policyProvenanceJson !== null) {
          throw new GitOpsTransitionError('an operator approval records no policy snapshot');
        }
        if (args.authority === 'configured_policy' && args.policyProvenanceJson !== null) {
          // The snapshot that authorized the decision was read by the caller,
          // before this transaction. The generation below freezes the policy
          // configured right now. A policy edit landing in between would make
          // those two records disagree about one decision, and would mean the
          // approval was granted under a policy the operator had already
          // revoked. Comparing them here is what makes the two records agree by
          // construction rather than by luck.
          const authorizing = decodePolicySnapshot(args.policyProvenanceJson);
          if (!policyValuesEqual(authorizing, configuredSnapshotFor(app))) {
            throw new GitOpsTransitionError('the placement policy changed while the decision was being applied');
          }
        }
        // The single writer checks its own domain, exactly as `rolloutAuthorized`
        // checks the rollout authorization policy. A caller reaching this
        // transition with a policy-authorized approval while the placement policy
        // is `operator` has not been authorized by anything: the snapshot happens
        // to agree because both were read at the same moment, which is agreement
        // by accident rather than by authority. Refusing here means the domain
        // rule cannot be satisfied by a caller that simply passes a matching
        // snapshot.
        if (args.authority === 'configured_policy' && app.placement_policy !== 'bounded_auto') {
          throw new GitOpsTransitionError('the placement policy requires an operator to approve');
        }
        if (app.intent_revision_id !== args.intentRevisionId) {
          throw new GitOpsTransitionError('intent revision is not current');
        }
        if (app.rollout_candidate_id !== args.candidateId) {
          throw new GitOpsTransitionError('rollout candidate is not current');
        }
        const candidate = this.store().getRolloutCandidate(args.candidateId);
        if (!candidate || candidate.application_id !== args.applicationId) {
          throw new GitOpsTransitionError('rollout candidate not found');
        }
        if (candidate.intent_revision_id !== args.intentRevisionId) {
          throw new GitOpsTransitionError('rollout candidate does not match intent');
        }
        // The replay guard, for the automatic path only.
        //
        // A policy-authorized approval already recorded against this exact intent
        // and candidate means the decision is durable, and the currency checks
        // above cannot see that because the pointers have not moved. An operator
        // pressing Apply twice is not that: it is a deliberate second decision on
        // the same intent, which the Inline Apply path relies on, since it reuses
        // the current intent rather than minting a new one. Refusing it as a
        // replay regressed a flow that had worked for ever.
        if (
          args.authority === 'configured_policy' &&
          this.store().hasPlacementApprovalFor(args.applicationId, args.intentRevisionId, args.candidateId)
        ) {
          throw new GitOpsTransitionError('placement approval already recorded for this intent and candidate');
        }
        const requiredNodeIds = canonicalizeNodeIds(args.requiredNodeIds);
        const requiredTargetsJson = encodeGitOpsRequiredTargetsJson(requiredNodeIds);
        // Decode before write so a malformed blast never reaches SQLite. The
        // encode round-trip also enforces canonical nodeId order.
        const effect = decodeGitOpsApprovedTargetEffectJson(args.blastJson);
        const blastJson = encodeGitOpsApprovedTargetEffectJson(effect);

        this.store().insertApproval({
          id: args.approvalId,
          kind: 'placement_approval',
          authority: args.authority,
          authoritative: 1,
          application_id: args.applicationId,
          generation_id: null,
          intent_revision_id: args.intentRevisionId,
          artifact_set_id: null,
          // The candidate this approval was made against. Recorded so the replay
          // guard can key on the pair, since nothing enforced that an intent
          // revision opens only one candidate, and a second candidate under the
          // same intent would otherwise be refused as a replay of the first.
          rollout_candidate_id: args.candidateId,
          rollout_generation_id: null,
          source_acceptance_ref: null,
          placement_approval_ref: null,
          required_targets_json: requiredTargetsJson,
          preflight_fingerprint: null,
          fingerprint: args.fingerprint,
          blast_json: blastJson,
          policy_provenance_json: args.policyProvenanceJson,
          actor: args.actor,
          created_at: args.envelope.at,
        });

        const previousGenerationId = app.rollout_generation_id;
        if (previousGenerationId) {
          this.recordRolloutGenerationSuperseded(
            app,
            previousGenerationId,
            args.rolloutGenerationId,
            args.envelope,
            extras,
          );
        }

        const generation: GitOpsRolloutGenerationRow = {
          id: args.rolloutGenerationId,
          application_id: args.applicationId,
          intent_revision_id: args.intentRevisionId,
          rollout_candidate_id: args.candidateId,
          accepted_generation_id: null,
          artifact_set_id: null,
          placement_approval_ref: args.approvalId,
          source_acceptance_ref: null,
          rollout_authorization_ref: null,
          required_targets_json: requiredTargetsJson,
          preflight_fingerprint: null,
          preflight_evidence_json: null,
          // Frozen here, at the moment the generation opens. A policy edit later
          // changes what the NEXT generation may do and leaves this one running
          // under the snapshot that authorized it.
          policy_snapshot_json: encodePolicySnapshot(configuredSnapshotFor(app)),
          rollout_strategy_json: args.strategyJson ?? '{}',
          provenance: args.provenance ?? 'legacy_inline',
          supersedes_generation_id: previousGenerationId,
          superseded_at: null,
          withdrawn_at: null,
          operation_id: args.envelope.operationId,
          actor: args.actor,
          trigger: args.envelope.trigger,
          created_at: args.envelope.at,
        };
        this.store().insertRolloutGeneration(generation);

        // A new placement cannot reuse a prior rollout authorization that named
        // a different placement or frozen set.
        app.rollout_authorization_ref = null;
        app.placement_approval_ref = args.approvalId;
        // Clear the live legacy pointer only. The legacy_combined row stays in
        // gitops_approvals as history of the pre-decomposition approval.
        app.legacy_combined_approval_ref = null;
        app.rollout_generation_id = args.rolloutGenerationId;
        // The review this refusal left behind is resolved by this approval, and
        // on the policy path the approval is recorded in the same pass that
        // recorded the refusal, so leaving it would name the decision that
        // produced the approval still sitting on the row.
        app.placement_policy_refusal_reason = null;
        app.placement_policy_refused_at = null;

        const approved = this.history(app, args.envelope, {
          stage: 'placement_approved',
          outcome: 'committed',
          placementApprovalRef: args.approvalId,
          rolloutGenerationId: args.rolloutGenerationId,
          before: { placementApprovalRef: null },
          after: { placementApprovalRef: args.approvalId, rolloutGenerationId: args.rolloutGenerationId },
        });
        if (approved) extras.historyIds.push(approved);
      },
    );
  }

  /**
   * Mint rollout authorization for a Git-managed Blueprint and open the
   * generation that may execute.
   *
   * Requires live intent, candidate, placement, accepted generation, artifact
   * set, and source acceptance. Exact artifact qualification is not required
   * to authorize (config deploy may proceed under a qualified claim); exact
   * convergence is derived later only when qualification is exact.
   *
   * `authority` is required rather than defaulted, for the reason it is
   * required on `placementApproved`: the only two values are an operator and a
   * configured policy, and a default here would mislabel an operator's approval
   * as a policy's. `policyProvenanceJson` is checked against it as a pair rather
   * than trusted individually, because a decision with no record of the policy
   * that made it is not reviewable, and an approval that claims a policy must
   * be able to name it.
   *
   * The approval carries the snapshot the decision was made under, so the
   * approval is self-sufficient: the generation it opens freezes the same
   * snapshot, and once that generation is superseded or unreadable the approval
   * row is the only record left of which policy authorized the rollout.
   */
  rolloutAuthorized(args: {
    applicationId: string;
    approvalId: string;
    rolloutGenerationId: string;
    preflightFingerprint: string;
    preflightEvidenceJson: string;
    actor: string | null;
    envelope: EventEnvelope;
    strategyJson?: string;
    authority: 'operator' | 'configured_policy';
    policyProvenanceJson: string | null;
  }): TransitionResult {
    return this.mutateApp(
      args.applicationId,
      args.envelope,
      'rollout_generation_opened',
      'committed',
      (app, extras) => {
        if (app.lifecycle_status !== 'active') throw new GitOpsTransitionError('application is not live');
        if (app.target_mode !== 'blueprint') {
          throw new GitOpsTransitionError('rollout authorization is only for Blueprint target mode');
        }
        if (args.authority === 'configured_policy' && args.policyProvenanceJson === null) {
          throw new GitOpsTransitionError('a policy-authorized rollout must record its policy snapshot');
        }
        if (args.authority === 'operator' && args.policyProvenanceJson !== null) {
          throw new GitOpsTransitionError('an operator rollout authorization records no policy snapshot');
        }
        if (args.authority === 'configured_policy' && args.policyProvenanceJson !== null) {
          // The snapshot that authorized the decision was read by the caller,
          // before this transaction. The generation below freezes the policy
          // configured right now. A policy edit landing in between would make
          // those two records disagree about one decision, and would mean the
          // authorization was granted under a policy the operator had already
          // changed. Comparing them here is what makes the two records agree by
          // construction rather than by luck, and it is the same check
          // `placementApproved` makes for its own decision.
          //
          // The comparison is over the whole snapshot, not just this domain,
          // because the snapshot is the unit of provenance: the approval record
          // and the frozen generation are two records of one decision, so
          // letting them disagree about any domain is what this exists to
          // prevent. A refused mint is not a stranded rollout: the caller
          // returns the refusal and the next dispatch mints under the policy
          // configured then.
          const authorizing = decodePolicySnapshot(args.policyProvenanceJson);
          if (!policyValuesEqual(authorizing, configuredSnapshotFor(app))) {
            throw new GitOpsTransitionError('the configured policy changed while the decision was being applied');
          }
        }
        // The mint-time gates, enforced here rather than at the caller.
        //
        // These belong to the act of creating authority, so tying them to the
        // single writer is what makes them unbypassable. A caller-side check
        // cannot: this transition is reached from the acceptance handoff, the
        // Blueprint dispatch, the startup reconstruction, the preflight backfill,
        // and the operator route, and it is also reached to *remint* when the
        // preflight fingerprint drifts. Gating on whether a binding happened to
        // exist skipped the drift remint, so a tag move could discard an
        // operator's authorization and replace it with a fresh policy-authorized
        // one, with no operator and no policy that permitted it.
        if (args.authority === 'configured_policy') {
          if (app.rollout_authorization_policy !== 'automatic') {
            throw new GitOpsTransitionError(
              'the rollout authorization policy requires an operator to authorize',
            );
          }
        }
        if (app.active_operation_stage) {
          throw new GitOpsTransitionError('an operation is already in flight for this application');
        }
        if (app.rollout_authorization_ref) {
          const live = this.store().currentAuthorizationBinding(app);
          if (
            live
            && this.store().resolveApprovalRef(app.rollout_authorization_ref, {
              kind: 'rollout_authorization',
              applicationId: app.id,
              binding: live,
            })
          ) {
            throw new GitOpsTransitionError('rollout authorization already live');
          }
        }
        const ingredients = this.store().authorizationIngredients(app);
        if (!ingredients) {
          throw new GitOpsTransitionError('authorization binding is incomplete');
        }
        if (!this.store().getArtifactSet(ingredients.artifactSetId)) {
          throw new GitOpsTransitionError('artifact set not found');
        }
        // Any persisted artifact row may authorize. Exact convergence remains a
        // derived claim that requires qualification === 'exact'.
        this.store().bindRolloutCandidateSource(
          ingredients.rolloutCandidateId,
          ingredients.acceptedGenerationId,
          ingredients.artifactSetId,
        );
        const requiredTargetsJson = encodeGitOpsRequiredTargetsJson(ingredients.requiredNodeIds);

        // An operator mint is the decision a source confirmation deferred, so
        // the acceptance it authorizes stops being bound to the placement the
        // confirmation named. Re-pointed rather than cleared, so a later
        // replacement is still caught. Written here, inside the mint's own
        // transaction, so a recorded authorization and a stale precondition
        // cannot both be left standing.
        if (args.authority === 'operator') {
          this.store().recordConfirmedPlacement(args.applicationId, ingredients.placementApprovalRef);
        }

        this.store().insertApproval({
          id: args.approvalId,
          kind: 'rollout_authorization',
          authority: args.authority,
          authoritative: 1,
          application_id: args.applicationId,
          generation_id: ingredients.acceptedGenerationId,
          intent_revision_id: ingredients.intentRevisionId,
          artifact_set_id: ingredients.artifactSetId,
          rollout_candidate_id: ingredients.rolloutCandidateId,
          rollout_generation_id: args.rolloutGenerationId,
          source_acceptance_ref: ingredients.sourceAcceptanceRef,
          placement_approval_ref: ingredients.placementApprovalRef,
          required_targets_json: requiredTargetsJson,
          preflight_fingerprint: args.preflightFingerprint,
          fingerprint: null,
          blast_json: null,
          // The policy this decision was made under, for a policy-authorized
          // mint. An operator mint records none, because no policy decided it.
          policy_provenance_json: args.policyProvenanceJson,
          actor: args.actor,
          created_at: args.envelope.at,
        });

        const previousGenerationId = app.rollout_generation_id;
        if (previousGenerationId) {
          this.recordRolloutGenerationSuperseded(
            app,
            previousGenerationId,
            args.rolloutGenerationId,
            args.envelope,
            extras,
          );
        }

        const generation: GitOpsRolloutGenerationRow = {
          id: args.rolloutGenerationId,
          application_id: args.applicationId,
          intent_revision_id: ingredients.intentRevisionId,
          rollout_candidate_id: ingredients.rolloutCandidateId,
          accepted_generation_id: ingredients.acceptedGenerationId,
          artifact_set_id: ingredients.artifactSetId,
          placement_approval_ref: ingredients.placementApprovalRef,
          source_acceptance_ref: ingredients.sourceAcceptanceRef,
          rollout_authorization_ref: args.approvalId,
          required_targets_json: requiredTargetsJson,
          preflight_fingerprint: args.preflightFingerprint,
          preflight_evidence_json: args.preflightEvidenceJson,
          rollout_strategy_json: args.strategyJson ?? '{}',
          // The snapshot this generation executes. Read from the live
          // application row rather than from the binding, so what is frozen is
          // what the operator has configured, not a value a caller supplied.
          // The check above is what makes this the same snapshot the approval
          // records, rather than one that merely happened to match.
          policy_snapshot_json: encodePolicySnapshot(configuredSnapshotFor(app)),
          provenance: 'rollout_authorization',
          supersedes_generation_id: previousGenerationId,
          superseded_at: null,
          withdrawn_at: null,
          operation_id: args.envelope.operationId,
          actor: args.actor,
          trigger: args.envelope.trigger,
          created_at: args.envelope.at,
        };
        this.store().insertRolloutGeneration(generation);

        const previousAuthorizationRef = app.rollout_authorization_ref;
        app.rollout_authorization_ref = args.approvalId;
        app.preflight_fingerprint = args.preflightFingerprint;
        app.rollout_generation_id = args.rolloutGenerationId;
        this.clearGitManagedRolloutLimitation(app);

        const authorized = this.history(app, args.envelope, {
          stage: 'rollout_authorized',
          outcome: 'committed',
          rolloutAuthorizationRef: args.approvalId,
          rolloutGenerationId: args.rolloutGenerationId,
          generationId: ingredients.acceptedGenerationId,
          artifactSetId: ingredients.artifactSetId,
          sourceAcceptanceRef: ingredients.sourceAcceptanceRef,
          placementApprovalRef: ingredients.placementApprovalRef,
          before: { rolloutAuthorizationRef: previousAuthorizationRef },
          after: {
            rolloutAuthorizationRef: args.approvalId,
            rolloutGenerationId: args.rolloutGenerationId,
            preflightFingerprint: args.preflightFingerprint,
          },
        });
        if (authorized) extras.historyIds.push(authorized);
      },
    );
  }

  /**
   * Withdraw a live rollout authorization on the operator's decision.
   *
   * The row withdrawn is the pointer's generation when it is an authorization,
   * otherwise the latest authorization recorded for the current accepted
   * source. The second case is real: a system supersede (a preflight drift or a
   * placement invalidation) can leave the pointer on a placement generation
   * while an earlier authorization is still the newest one the automatic
   * policy would re-mint. Marking only the pointer's row would miss it and let
   * the policy redeploy what the operator rolled back from.
   *
   * The generation pointer stays as it is: when it names the abandoned
   * authorization the projection reports the abandoned rollout, and when it
   * names a placement generation that is still the current placement state. A
   * later authorization mints a new generation over the same placement and
   * accepted source, which is the only way forward from here.
   */
  rolloutSuperseded(args: {
    applicationId: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    // Read before the transaction only to annotate the history row; the guards
    // below re-read and remain authoritative if the row moved.
    const before = this.store().getApplication(args.applicationId);
    const namedBefore = before?.rollout_generation_id ?? null;
    const namedRowBefore = namedBefore ? this.store().getRolloutGeneration(namedBefore) : undefined;
    const latestBefore = before?.accepted_generation_id
      ? this.store().latestRolloutAuthorizationForAcceptedGeneration(before.id, before.accepted_generation_id)
      : undefined;
    const annotation = namedRowBefore?.provenance === 'rollout_authorization'
      ? namedBefore
      : latestBefore?.id ?? null;
    return this.mutateApp(
      args.applicationId,
      args.envelope,
      'rollout_generation_superseded',
      'superseded',
      (app) => {
        if (app.lifecycle_status !== 'active') throw new GitOpsTransitionError('application is not live');
        const named = app.rollout_generation_id;
        const namedRow = named ? this.store().getRolloutGeneration(named) : undefined;
        const latest = app.accepted_generation_id
          ? this.store().latestRolloutAuthorizationForAcceptedGeneration(app.id, app.accepted_generation_id)
          : undefined;
        const target = namedRow?.provenance === 'rollout_authorization' ? namedRow : latest;
        if (!target || target.application_id !== app.id) {
          throw new GitOpsTransitionError('there is no live rollout generation to supersede');
        }
        app.rollout_authorization_ref = null;
        app.preflight_fingerprint = null;
        // The withdrawal marker is what tells the automatic policy this was an
        // operator decision, not a system supersede it may re-mint.
        this.store().markRolloutGenerationSuperseded(target.id, args.envelope.at);
        this.store().markRolloutGenerationWithdrawn(target.id, args.envelope.at);
      },
      annotation ? { rolloutGenerationId: annotation } : {},
    );
  }

  /**
   * A Blueprint deploy was handed to one node.
   *
   * The intent and candidate it was launched for are recorded on the target, so
   * the acknowledgement can be matched against what was actually requested. A
   * later intent supersedes this one, and an ack that arrives for the older
   * request is then ignored rather than accepted as current.
   */
  blueprintDeployStarted(args: {
    applicationId: string;
    nodeId: number;
    intentRevisionId: string;
    rolloutCandidateId: string | null;
    /**
     * The health run reserved for this attempt, when the rollout is health
     * gated. Written in the same transaction as the deploy start so the queue
     * cannot pick this target up again between the reservation and the ack, and
     * so a crash in that window leaves a target that visibly owns a pending run
     * rather than one that looks merely unacked.
     */
    pendingHealthRunId?: string | null;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'blueprint_deploy_started',
      null,
      (target) => {
        // An explicit deploy re-opens a placement the model had severed. The
        // reconciler never starts one of these (it skips severed nodes), so a
        // start arriving here for a tombstoned target is a deliberate request
        // for this node, and the revival rides the same recorded event rather
        // than surfacing as a refusal the physical deploy would ignore.
        const before = {
          activeStage: target.active_operation_stage,
          targetStatus: target.target_status,
        };
        if (before.targetStatus !== 'active') {
          this.reviveTarget(target, args.applicationId, args.envelope);
        }
        // A newer deploy supersedes an older one, which is how a redeploy of a
        // stuck request takes over. Anything else in flight is a different
        // operation, and displacing it would abandon it with no terminal event.
        if (
          target.active_operation_stage
          && target.active_operation_stage !== 'blueprint_deploy_started'
          && target.active_operation_id !== args.envelope.operationId
        ) {
          throw new GitOpsTransitionError('conflicting target operation');
        }
        target.active_operation_id = args.envelope.operationId;
        target.active_operation_stage = 'blueprint_deploy_started';
        target.active_operation_at = args.envelope.at;
        target.active_intent_revision_id = args.intentRevisionId;
        target.active_rollout_candidate_id = args.rolloutCandidateId;
        // This start supersedes an interrupted one, which would otherwise keep
        // matching terminals and report completion_unknown for ever.
        this.clearTargetInterruption(target, 'blueprint_deploy_started');
        // `undefined` means "this writer did not reserve a run", and leaves the
        // pointer alone. The rollout adapter reserves a run and writes the
        // pointer, then the deployment-status producer opens the same stage
        // again with no run of its own; treating that as "no run" would erase
        // the pointer the queue's only idempotency key depends on, and the
        // rollout would never observe a verdict for the attempt it just made.
        // `null` is the deliberate clear, for a rollout that reserves nothing.
        if (args.pendingHealthRunId !== undefined) {
          target.pending_health_run_id = args.pendingHealthRunId;
        }
        return {
          before,
          after: {
            activeStage: 'blueprint_deploy_started',
            intentRevisionId: args.intentRevisionId,
            targetStatus: 'active',
            pendingHealthRunId: target.pending_health_run_id,
          },
        };
      },
    );
  }

  /**
   * Record a verdict that belongs to a rollout the application has left, and
   * release the run the target was awaiting.
   *
   * Compare-and-clear, so a pointer that has already moved on is left alone. The
   * release is the point: the run is terminal, and a target still pointing at it
   * is skipped by the queue for ever.
   */
  private releaseSupersededVerdict(
    args: { healthRunId: string },
    target: GitOpsTargetCurrentRow,
  ): boolean {
    if (target.pending_health_run_id !== args.healthRunId) return false;
    target.pending_health_run_id = null;
    return true;
  }

  /**
   * Whether this target is already acked to the rollout the application is
   * currently on.
   *
   * The applied pointers, the authorization ref, and the rollout generation all
   * agreeing is what "converged under this rollout" means, and it is a stronger
   * statement than the absence of a request: a target with no active request
   * could equally be one that was never asked, or one whose request a newer
   * deploy superseded.
   */
  private alreadyAckedForThisRollout(
    target: GitOpsTargetCurrentRow,
    intentRevisionId: string,
    rolloutCandidateId: string | null,
  ): boolean {
    const app = this.requireApp(target.application_id);
    // The incoming request has to still be the one the application is on. An
    // ack whose intent or candidate has been superseded describes an apply this
    // rollout did not authorize, and taking the shortcut for it would record the
    // target as converged on the newer generation while the older
    // materialization is what is actually running.
    if (app.intent_revision_id !== intentRevisionId) return false;
    if ((app.rollout_candidate_id ?? null) !== (rolloutCandidateId ?? null)) return false;
    // The deploy's own marker is gone by the time a duplicate ack arrives, but a
    // restore opened beside the deploy leaves a `recovery_started` marker in its
    // place. That marker is another operation's, not evidence this apply is
    // still pending, so the shortcut still applies; matching the deploy request
    // instead would throw and make the adapter abandon its health run.
    const deployStillMarked = target.active_operation_stage !== null
      && target.active_operation_stage !== 'recovery_started';
    return app.accepted_generation_id !== null
      && target.applied_generation_id === app.accepted_generation_id
      && target.rollout_authorization_ref === app.rollout_authorization_ref
      && target.rollout_generation_id === app.rollout_generation_id
      && !deployStillMarked;
  }

  /**
   * A node acknowledged the Blueprint deploy it was given.
   *
   * Accepted only for the identity the deploy was launched with, live or
   * interrupted. An ack naming a superseded intent is a statement about work
   * that no longer describes what is wanted, and recording it would report the
   * node as converged on something it is not running.
   */
  blueprintAckRecorded(args: {
    applicationId: string;
    nodeId: number;
    intentRevisionId: string;
    rolloutCandidateId: string | null;
    legacyAppliedRevision: number | null;
    /**
     * The generation this target ran before the apply, when this is the first
     * attempt. That is what a policy-driven rollback restores, and it is what
     * makes one possible at all: the node's recovery row is the hub's only other
     * handle on it, and that row never leaves the node. Absent on a retry, so
     * the pre-rollout point is not moved to the generation that just failed.
     */
    recoveryGenerationId?: string | null;
    /**
     * What the node confirmed it received with this apply, for a Git-managed
     * rollout that carries the environment-file contract. Absent for an apply
     * that does not, which leaves the recorded evidence untouched.
     */
    envDelivery?: { digest: string | null; kept: KeptEnvFile[] };
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'blueprint_ack_recorded',
      null,
      (target) => {
        const app = this.requireApp(args.applicationId);
        // Recorded on both paths below: the transport ack can land first, and
        // the evidence is only known to the adapter.
        if (args.envDelivery) {
          target.applied_env_inputs_digest = args.envDelivery.digest;
          target.kept_env_files_json = args.envDelivery.kept.length > 0
            ? JSON.stringify(args.envDelivery.kept)
            : null;
        }
        if (this.alreadyAckedForThisRollout(target, args.intentRevisionId, args.rolloutCandidateId)) {
          // The transport ack is recorded by the deployment-status producer the
          // moment the apply returns, which is before the rollout adapter records
          // its own. The request is already consumed by the time this runs, so
          // matching against it would reject a second ack of the same apply,
          // failing the dispatch, abandoning the run it had just reserved, and
          // leaving a healthy target looking unverified. Checked before the match
          // for that reason: only what the adapter alone knows is applied here.
          if (args.recoveryGenerationId) {
            target.recovery_generation_id = args.recoveryGenerationId;
          }
          return { before: {}, after: { alreadyAcked: true } };
        }
        const request = this.matchBlueprintRequest(
          target, 'blueprint_deploy_started', args.intentRevisionId, 'acknowledge',
        );
        if (args.rolloutCandidateId !== request.rolloutCandidateId) {
          throw new GitOpsTransitionError('acknowledged candidate is not the one deployed');
        }
        const before = { intentRevisionId: target.intent_revision_id };
        this.clearTargetActive(target);
        if (args.recoveryGenerationId) {
          target.recovery_generation_id = args.recoveryGenerationId;
        }
        this.clearTargetInterruption(target, 'blueprint_deploy_started');
        // The request was authorized against an intent the application has since
        // left. The ack is real evidence that the apply landed, so it is recorded
        // as history, but the convergence pointers below are the application's
        // current ones: copying them here would record the target as running the
        // newer generation when the older materialization is what is deployed.
        // The newer rollout is left unsettled, so it dispatches its own
        // generation and the attribution is corrected by that apply.
        // The intent is the signal, not the candidate: a candidate is a
        // rollout-only field, and a target can legitimately be deploying a
        // candidate while the application carries none.
        if (app.intent_revision_id !== args.intentRevisionId) {
          target.legacy_applied_revision = args.legacyAppliedRevision;
          // The deploy's marker is released with the deploy, and a restore that
          // is still moving takes it back so a crash remains boot-recoverable.
          this.markInFlightRestore(target, args.envelope.at);
          return { before, after: { supersededAck: true } };
        }
        target.intent_revision_id = args.intentRevisionId;
        // From the matched request, never from the payload: the two can name
        // different sides, and pairing one request's intent with another's
        // candidate is the exact misattribution this guards.
        target.rollout_candidate_id = request.rolloutCandidateId;
        // Display only. The acknowledged identity is the intent, never this.
        target.legacy_applied_revision = args.legacyAppliedRevision;
        // Bind the live authorized generation onto the target. Transport ack
        // does not claim healthy, exact-artifact, or converged; those stay
        // derived from later evidence.
        target.desired_generation_id = app.accepted_generation_id;
        target.applied_generation_id = app.accepted_generation_id;
        // The recorded identity described the previous artifact set, which is
        // no longer the one this target is expected to satisfy. Keeping it would
        // make the projection compare a stale identity against the new expected
        // set and report confirmed artifact drift for a stack that has simply
        // not been re-checked yet, so the observation is dropped and the target
        // reads as awaiting verification until the reconciler looks again.
        // Dropped rather than kept: an identity recorded against an expectation
        // that no longer exists is not evidence about the current one.
        if (target.expected_artifact_set_id !== null
          && target.expected_artifact_set_id !== app.artifact_set_id) {
          target.observed_artifact_identity_json = null;
        }
        target.expected_artifact_set_id = app.artifact_set_id;
        target.latest_artifact_set_id = app.artifact_set_id;
        target.source_acceptance_ref = app.source_acceptance_ref;
        target.placement_approval_ref = app.placement_approval_ref;
        target.rollout_authorization_ref = app.rollout_authorization_ref;
        if (target.rollout_generation_id !== app.rollout_generation_id) {
          // The retry budget and any stop fence belong to one rollout
          // generation. Carrying them into the next one would let a target that
          // already burned its single retry under an old rollout arrive at the
          // new one unable to retry at all, and would hold a rollout the
          // operator never stopped.
          target.health_attempts = 0;
          target.health_stop_reason = null;
        }
        target.rollout_generation_id = app.rollout_generation_id;
        // A Blueprint failure of either kind is retired by this acknowledgement,
        // which is what a Direct `deployBound` already does. The reconciler
        // retries a node it could not withdraw by deploying it again, so
        // clearing only a deploy failure would leave a target that has since
        // converged reporting its old withdrawal as a standing failure.
        if (target.failure_stage === 'blueprint_deploy' || target.failure_stage === 'blueprint_withdraw') {
          target.failure_stage = null;
          target.failure_class = null;
          target.failure_at = null;
        }
        // A recovery failure describes the state this apply replaced. Once the
        // acknowledgement lands, the workload is the applied generation, so the
        // stale fault is retired exactly as a deploy or withdrawal fault is.
        // This is not a health claim: the health gate still observes the apply.
        this.clearTargetInterruption(target, 'recovery_started');
        this.retireRecoveryClaimOnSuccess(target, args.applicationId, args.envelope);
        this.markInFlightRestore(target, args.envelope.at);
        this.clearApplicationRecoveryWhenNoTargetFails(args.applicationId, args.nodeId, args.envelope);
        return { before, after: { intentRevisionId: args.intentRevisionId } };
      },
    );
  }

  /**
   * Drop the application-level recovery failure once its last claimant is gone.
   *
   * A target that is not the acknowledged one still blocks the release when it
   * may have moved itself, and when a restore is still running on it. The
   * second case matters because the hold and the `restoring` stamp are both
   * application-wide facts about work that has not reported an outcome: a
   * sibling acknowledgement arriving mid-rollback must not release either. A
   * `pre_mutation` claim is not such a claimant: it never held the application
   * by itself, so it must not pin it once the last real hold is gone.
   */
  private clearApplicationRecoveryWhenNoTargetFails(
    applicationId: string,
    acknowledgedNodeId: number,
    envelope: EventEnvelope,
  ): void {
    const remaining = this.store().listTargets(applicationId).some((row) =>
      (row.node_id !== acknowledgedNodeId || targetRestoreInFlight(row))
      && row.target_status !== 'tombstoned'
      && targetRecoveryFailureMoved(row));
    if (remaining) return;
    this.withApplication(applicationId, envelope, (app) => {
      if (app.recovery_phase !== 'failed' && app.failure_stage !== 'recovery') return;
      app.recovery_phase = null;
      app.recovery_ref = null;
      this.clearAppFailure(app, ['recovery']);
    });
  }

  /**
   * Freeze the exact artifact identity for an Inline Blueprint after its first
   * successful deploy of a revision.
   *
   * This is not source acceptance: it mints an inline-owned generation and an
   * unresolved expected artifact set, then binds those pointers onto the
   * application and any placed targets that still lack them. Callers resolve
   * the set afterward via `resolveAndRecordArtifactSet`; that advance never
   * replaces an already exact/qualified expectation.
   *
   * No-op when accepted_generation_id and artifact_set_id are already set, so
   * same-revision re-ticks and tag movement cannot overwrite the freeze.
   * A new intent clears those pointers in `intentRevised` before the next deploy.
   */
  inlineRevisionFrozen(args: {
    applicationId: string;
    generation: GitOpsGenerationRow;
    artifactSetId: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    const existingApp = this.store().getApplication(args.applicationId);
    if (!existingApp) throw new GitOpsTransitionError('application not found');
    if (existingApp.target_mode !== 'inline_blueprint') {
      throw new GitOpsTransitionError('inline freeze requires an inline_blueprint application');
    }
    // Same-revision re-tick / tag movement: never replace an already-bound freeze set.
    if (existingApp.accepted_generation_id && existingApp.artifact_set_id) {
      return { historyIds: [], replayed: true };
    }
    return this.mutateApp(args.applicationId, args.envelope, 'inline_revision_frozen', 'committed', (app) => {
      // Re-check under the write lock: a concurrent freeze must stay a no-op.
      if (app.accepted_generation_id && app.artifact_set_id) {
        return;
      }
      if (args.generation.application_id !== app.id) {
        throw new GitOpsTransitionError('generation does not belong to the application');
      }
      if (this.store().getGeneration(args.generation.id)) {
        throw new GitOpsTransitionError('generation already exists');
      }
      if (this.store().getArtifactSet(args.artifactSetId)) {
        throw new GitOpsTransitionError('artifact set already exists');
      }

      this.store().insertGeneration(args.generation);
      this.store().insertArtifactSet({
        id: args.artifactSetId,
        generation_id: args.generation.id,
        evidence_version: 1,
        authoritative: 0,
        qualification: 'unresolved',
        evidence_json: encodeArtifactEvidenceJson({ kind: 'unresolved' }),
        created_at: args.envelope.at,
      });

      app.accepted_generation_id = args.generation.id;
      app.artifact_set_id = args.artifactSetId;
      app.latest_artifact_set_id = args.artifactSetId;

      for (const target of this.store().listTargets(app.id)) {
        if (target.target_status !== 'active') continue;
        // Only fill nulls: an ack that already copied app pointers, or a prior
        // freeze, must not be overwritten here.
        if (target.desired_generation_id !== null && target.expected_artifact_set_id !== null) {
          continue;
        }
        if (target.desired_generation_id === null) {
          target.desired_generation_id = args.generation.id;
        }
        if (target.desired_generation_id !== args.generation.id) {
          throw new GitOpsTransitionError('target desired generation does not match the frozen generation');
        }
        if (target.expected_artifact_set_id === null) {
          target.expected_artifact_set_id = args.artifactSetId;
        }
        if (target.latest_artifact_set_id === null) {
          target.latest_artifact_set_id = args.artifactSetId;
        }
        this.store().upsertTarget(target);
      }
    }, { generationId: args.generation.id, artifactSetId: args.artifactSetId });
  }

  /** A Blueprint deploy failed. Acknowledgement pointers stay where they were. */
  blueprintDeployFailed(args: {
    applicationId: string;
    nodeId: number;
    failureClass: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'blueprint_deploy_failed',
      null,
      (target) => {
        const before = { failureStage: target.failure_stage, pendingHealthRunId: target.pending_health_run_id };
        this.clearTargetActive(target);
        this.clearTargetInterruption(target, 'blueprint_deploy_started');
        this.retireNonMovingRecoveryClaim(target, args.applicationId, args.envelope);
        this.markInFlightRestore(target, args.envelope.at);
        target.failure_stage = 'blueprint_deploy';
        target.failure_class = args.failureClass;
        target.failure_at = args.envelope.at;
        // The apply never landed, so no verdict will ever arrive for the run
        // reserved ahead of it. Releasing the pointer here is what keeps the
        // queue from treating this target as still observing a run whose apply
        // is already recorded as failed.
        target.pending_health_run_id = null;
        return {
          before,
          after: {
            failureStage: 'blueprint_deploy',
            failureClass: args.failureClass,
            pendingHealthRunId: null,
          },
        };
      },
      'failed',
    );
  }

  /**
   * A Blueprint deployment is being removed from one node.
   *
   * The intent recorded here is the one currently acknowledged, the thing being
   * taken away, not a later replacement. Withdrawing is finished only against
   * that same id.
   */
  blueprintWithdrawStarted(args: {
    applicationId: string;
    nodeId: number;
    intentRevisionId: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'blueprint_withdraw_started',
      null,
      (target) => {
        if (target.target_status !== 'active') {
          throw new GitOpsTransitionError('cannot withdraw from a tombstoned target');
        }
        if (target.active_operation_stage && target.active_operation_id !== args.envelope.operationId) {
          throw new GitOpsTransitionError('conflicting target operation');
        }
        const before = { activeStage: target.active_operation_stage };
        target.active_operation_id = args.envelope.operationId;
        target.active_operation_stage = 'blueprint_withdraw_started';
        target.active_operation_at = args.envelope.at;
        target.active_intent_revision_id = args.intentRevisionId;
        this.clearTargetInterruption(target, 'blueprint_withdraw_started');
        return { before, after: { activeStage: 'blueprint_withdraw_started' } };
      },
    );
  }

  /** The deployment is gone from this node, so the target stops claiming it. */
  blueprintWithdrawn(args: {
    applicationId: string;
    nodeId: number;
    intentRevisionId: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'blueprint_withdrawn',
      null,
      (target) => {
        this.matchBlueprintRequest(
          target, 'blueprint_withdraw_started', args.intentRevisionId, 'withdraw',
        );
        const before = { targetStatus: target.target_status };
        this.clearTargetActive(target);
        this.clearTargetInterruption(target, 'blueprint_withdraw_started');
        target.target_status = 'tombstoned';
        target.failure_stage = null;
        target.failure_class = null;
        target.failure_at = null;
        // A restore that is still moving keeps its marker through the tombstone,
        // so boot can still select and reclassify it after a crash.
        this.markInFlightRestore(target, args.envelope.at);
        // The recovery claim stays as residue, so a later revival still knows a
        // restore on this target was never resolved; the tombstoned row stops
        // counting as a claimant, and if it was the last one the hold goes with
        // it rather than stranding.
        this.clearApplicationRecoveryWhenNoTargetFails(args.applicationId, args.nodeId, args.envelope);
        return { before, after: { targetStatus: 'tombstoned' } };
      },
    );
  }

  /** A withdraw failed, which is a different state from a deploy that failed. */
  blueprintWithdrawFailed(args: {
    applicationId: string;
    nodeId: number;
    failureClass: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'blueprint_withdraw_failed',
      null,
      (target) => {
        const before = { failureStage: target.failure_stage };
        this.clearTargetActive(target);
        this.clearTargetInterruption(target, 'blueprint_withdraw_started');
        this.retireNonMovingRecoveryClaim(target, args.applicationId, args.envelope);
        this.markInFlightRestore(target, args.envelope.at);
        target.failure_stage = 'blueprint_withdraw';
        target.failure_class = args.failureClass;
        target.failure_at = args.envelope.at;
        return { before, after: { failureStage: 'blueprint_withdraw', failureClass: args.failureClass } };
      },
      'failed',
    );
  }

  /**
   * The reconciler observed something worth recording against a target.
   *
   * History, plus the runtime status derived from the recorded stage. None of
   * these mints an intent or a candidate, and none acknowledges anything: they
   * say what was seen, not what was decided.
   */
  blueprintObservation(args: {
    applicationId: string;
    nodeId: number;
    stage: BlueprintObservationStage;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      args.stage,
      null,
      (target) => {
        const before = { latestStage: target.latest_stage, targetStatus: target.target_status };
        if (target.target_status !== 'active') {
          // One observation re-opens a severed placement, and only one. A
          // state-review hold is a decision that this node needs confirming
          // before it may be placed, which is an explicit request for the node
          // rather than a report about it, so a node the model had severed and
          // that is still wanted comes back the way an explicit deploy brings it
          // back. Every other stage is a report about what was seen, and
          // reviving a retired target to record one would resurrect a placement
          // nothing has asked for.
          //
          // This heals the projection whenever a hold is recorded against a
          // severed node; it does not by itself restore automatic placement. The
          // reconciler's decision pass skips severed nodes, so a node that was
          // cleared has to be asked for again explicitly, which is the same
          // deliberate act that brings a severed target back for a deploy.
          //
          // The two cannot chase each other on their own: a stale guard is
          // cleared only for a node that is no longer desired, and this is
          // recorded only for a node that is, so a clear cannot re-hold while
          // the node stays undesired. A re-hold needs the node to become desired
          // again, by an operator edit or a selector change, and that is a new
          // placement decision rather than an oscillation.
          if (args.stage !== 'blueprint_state_review') {
            throw new GitOpsTransitionError('cannot observe a tombstoned target');
          }
          this.reviveTarget(target, args.applicationId, args.envelope);
          // The severance abandoned whatever this target had in flight, and an
          // interruption outranks the observation below, so a surviving one
          // would report the abandoned operation instead of the hold that
          // re-opened the placement. Cleared for the same reason tombstoning
          // clears the active operation: nothing is going to finish it.
          this.clearTargetInterruption(target, target.interruption_stage);
        }
        // The runtime facet projects these stages, which is the only route
        // an observation has into the derived status: the reconciler records
        // what it saw rather than moving any pointer. The history row written
        // alongside is the separate, unprojected record. `mutateTarget` stamps
        // the stage.
        return { before, after: { observed: args.stage } };
      },
    );
  }

  /**
   * The intent a Blueprint request was launched against, live or interrupted.
   *
   * A terminal event has to match what was actually requested. Accepting one
   * that names a superseded intent would report a node as converged on an
   * intent nobody asked it for.
   */
  private matchBlueprintRequest(
    target: GitOpsTargetCurrentRow,
    expectedStage: 'blueprint_deploy_started' | 'blueprint_withdraw_started',
    intentRevisionId: string,
    what: string,
  ): { rolloutCandidateId: string | null } {
    // Stage and identity have to come from the same side. Matching an id
    // against one request while a different one is in flight is what would let
    // a deploy be acknowledged out of a withdraw, or one request's intent be
    // paired with another's candidate.
    if (
      target.active_operation_stage === expectedStage
      && target.active_intent_revision_id === intentRevisionId
    ) {
      return { rolloutCandidateId: target.active_rollout_candidate_id };
    }
    if (
      target.interruption_stage === expectedStage
      && target.interruption_intent_revision_id === intentRevisionId
    ) {
      return { rolloutCandidateId: target.interruption_rollout_candidate_id };
    }
    throw new GitOpsTransitionError(
      `cannot ${what} an intent this target was not asked to run`,
    );
  }

  /**
   * A rollout-scoped rollback started.
   *
   * The same columns and the same rules as `recovery_started`; only the trigger
   * differs. Direct Git recovery emits the `recovery_*` names; the rollout
   * rollback route emits these, because a rollout recovery is not a stack
   * update recovery even when it restores the same kind of state.
   *
   * The active-operation marker is what makes a crashed open recoverable: boot
   * selects applications by an active stage or by an in-flight recovery phase,
   * then `interruptActiveOperations` reclassifies any target still claiming
   * `restoring`. Without either a crashed open would leave the target and the
   * application in `restoring` for ever. It is only written when the target has
   * no operation of its own, so a rollback that overlaps an in-flight deploy
   * does not steal that deploy's acknowledgement identity.
   */
  rollbackInProgress(args: {
    applicationId: string;
    nodeId: number | null;
    recoveryRef: string;
    recoveryGenerationId: string | null;
    envelope: EventEnvelope;
  }): TransitionResult {
    if (args.nodeId === null) {
      return this.mutateApp(args.applicationId, args.envelope, 'rollback_in_progress', 'committed', (app) => {
        if (app.lifecycle_status !== 'active') throw new GitOpsTransitionError('application is not live');
        app.recovery_phase = 'restoring';
        app.recovery_ref = args.recoveryRef;
      });
    }
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'rollback_in_progress',
      args.recoveryGenerationId,
      (target) => {
        if (target.target_status !== 'active') {
          throw new GitOpsTransitionError('cannot roll back a tombstoned target');
        }
        // One rollback per target, enforced here rather than only in the
        // callers: a second restore opened over a moving one would take its
        // recovery slot while the first is still writing files, which is how a
        // hold gets released and a successful restore gets dropped. This
        // transaction is the serialization point; the route and the health
        // executor check first so the operator gets a clean answer.
        if (targetRestoreInFlight(target)) {
          throw new GitOpsTransitionError('a rollback is already in progress on this target');
        }
        const before = { recoveryPhase: target.recovery_phase };
        target.recovery_phase = 'restoring';
        target.recovery_ref = args.recoveryRef;
        target.recovery_generation_id = args.recoveryGenerationId;
        // A rollback can open beside a deploy that is already in flight (that
        // deploy may be what is being recovered from), but never over another
        // restore, so the marker is only written when nothing owns it.
        if (target.active_operation_stage === null) {
          target.active_operation_id = args.envelope.operationId;
          target.active_operation_stage = 'recovery_started';
          target.active_operation_at = args.envelope.at;
          target.active_generation_id = args.recoveryGenerationId;
        }
        this.withApplication(args.applicationId, args.envelope, (app) => {
          app.recovery_phase = 'restoring';
          app.recovery_ref = args.recoveryRef;
        });
        return { before, after: { recoveryPhase: 'restoring', recoveryRef: args.recoveryRef } };
      },
    );
  }

  /**
   * A rollout-scoped rollback failed, wholly or on some targets.
   *
   * Persists the failure class it was given rather than deriving one, because
   * the projection reports these columns verbatim. `partial` is the class this
   * alias adds over `recovery_failed`: some targets came back and some did not,
   * which is neither of the recovery classes. `pre_mutation` records a restore
   * the node refused before it could move anything: the failure stays visible
   * on the target, but it does not hold the application by itself. A target
   * that already carries a class that may have moved it keeps that class; a
   * later refusal cannot downgrade a failure the target already proved.
   *
   * The no-target alias accepts only the classes that assert an application
   * hold, so a refusal with nothing to record is not representable.
   */
  rollbackPartialFailed(args: {
    applicationId: string;
    nodeId: number;
    recoveryRef: string;
    failureClass: 'pre_mutation' | 'post_mutation' | 'partial';
    envelope: EventEnvelope;
  } | {
    applicationId: string;
    nodeId: null;
    recoveryRef: string;
    failureClass: 'post_mutation' | 'partial';
    envelope: EventEnvelope;
  }): TransitionResult {
    const applyFailure = (row: {
      recovery_phase: GitOpsTargetCurrentRow['recovery_phase'];
      recovery_ref: string | null;
      failure_stage: string | null;
      failure_class: string | null;
      failure_at: number | null;
      recovery_failure_class: string | null;
      recovery_failure_at: number | null;
    }): void => {
      row.recovery_phase = 'failed';
      row.recovery_ref = args.recoveryRef;
      row.failure_stage = 'recovery';
      row.failure_class = args.failureClass;
      row.failure_at = args.envelope.at;
      row.recovery_failure_class = args.failureClass;
      row.recovery_failure_at = args.envelope.at;
    };

    if (args.nodeId === null) {
      // The application-only alias is a derivation too, not a direct stamp: it
      // runs after the per-target terminals, so the live rows already carry the
      // failure this alias is about, and a restore still moving on a target
      // outside the operation's scope keeps the stamp it owns.
      return this.mutateApp(args.applicationId, args.envelope, 'rollback_partial_failed', 'failed', (app) => {
        this.deriveApplicationRecovery(app, args.envelope.at, []);
      });
    }
    const refusedBeforeMutation = args.failureClass === 'pre_mutation';
    let failedTarget: GitOpsTargetCurrentRow | undefined;
    const result = this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'rollback_partial_failed',
      null,
      (target) => {
        failedTarget = target;
        const before = {
          recoveryPhase: target.recovery_phase,
          failureStage: target.failure_stage,
          recoveryFailureClass: target.recovery_failure_class,
        };
        // A refusal that defers to an earlier moved claim leaves the shared
        // failure slot alone: that slot may now describe a later deploy or
        // withdraw failure, and overwriting it would erase a record this
        // refusal says nothing about. The claim keeps its own class and time in
        // its own columns, and only the phase moves. The in-flight phase is not
        // such a claim; it is this attempt's own open.
        const priorMoved = refusedBeforeMutation && recoveryClaimMoved(target);
        if (priorMoved) {
          target.recovery_phase = 'failed';
        } else {
          applyFailure(target);
        }
        // The rollback is over on this target; release the marker its own open
        // wrote. Serialization means no other restore can own it.
        if (target.active_operation_stage === 'recovery_started') {
          this.clearTargetActive(target);
        }
        // A terminal rollback also retires the interruption a crashed open left.
        this.clearTargetInterruption(target, 'recovery_started');
        if (refusedBeforeMutation) {
          // Settled in the same transaction as the target write: a crash
          // between the two would otherwise leave the application restoring.
          // The target row is not flushed yet, so its in-memory state is what
          // the settle reasons about.
          this.settleRefusedRollback(args.applicationId, target, args.envelope);
        }
        return { before, after: { recoveryPhase: 'failed', failureClass: target.failure_class } };
      },
      'failed',
    );
    if (refusedBeforeMutation) {
      return result;
    }
    // Application-wide too, not only on the target. Derived from the live
    // targets rather than stamped directly: a restore still moving on a sibling
    // target owns the application stamp, and a scope that did not include that
    // target must not flip it to this failure's ref. When no sibling is moving,
    // the derivation lands exactly the hold this failure claims.
    const failedRow = failedTarget;
    if (failedRow) {
      this.withApplication(args.applicationId, args.envelope, (app) => {
        this.deriveApplicationRecovery(app, args.envelope.at, [failedRow]);
      });
    }
    return result;
  }

  /**
   * Settle a rollback whose per-target failure records could not be written.
   *
   * The route records each failure through `rollbackPartialFailed`; if those
   * writes throw, the `restoring` stamp `rollbackInProgress` opened would
   * otherwise stay. Retrying the records here is what gives the named targets
   * a terminal state rather than leaving them restoring (and their
   * active-operation marker blocking the next deploy); the application settles
   * from the intended states whether or not the retries land, and the marker
   * makes any target the retries miss recoverable at boot.
   */
  rollbackRefusalSettled(args: {
    applicationId: string;
    targets: Array<{ nodeId: number; failureClass: 'pre_mutation' | 'partial' }>;
    recoveryRef: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    for (const { nodeId, failureClass } of args.targets) {
      try {
        this.rollbackPartialFailed({
          applicationId: args.applicationId,
          nodeId,
          recoveryRef: args.recoveryRef,
          failureClass,
          envelope: args.envelope,
        });
      } catch (error) {
        console.error(
          '[GitOps] Could not record a failed rollback target on retry for %s: %s',
          sanitizeForLog(args.applicationId),
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    // Settle from what the retries actually landed. Read after the retries so
    // the rows carry their terminal state; a row the retry could not record is
    // settled from its intended state instead, so one failed write does not
    // strand the stamp. A refusal that deferred to an earlier moved claim leaves
    // the shared slot alone, exactly as the write itself does.
    const intended: GitOpsTargetCurrentRow[] = [];
    for (const { nodeId, failureClass } of args.targets) {
      const row = this.store().getTarget(args.applicationId, nodeId);
      if (!row) continue;
      const keepPrior = failureClass === 'pre_mutation' && recoveryClaimMoved(row);
      intended.push(keepPrior ? { ...row, recovery_phase: 'failed' } : {
        ...row,
        recovery_phase: 'failed',
        recovery_ref: args.recoveryRef,
        failure_stage: 'recovery',
        failure_class: failureClass,
        recovery_failure_class: failureClass,
        recovery_failure_at: args.envelope.at,
        failure_at: args.envelope.at,
      });
    }
    return this.mutateApp(args.applicationId, args.envelope, 'rollback_refusal_settled', 'committed', (app) => {
      this.deriveApplicationRecovery(app, args.envelope.at, intended);
    });
  }

  /**
   * Derive the application-level recovery stamp from the live targets.
   *
   * One derivation for every writer that can settle, open or release the stamp:
   * a refusal settling, a completion succeeding, and a revived placement. A
   * restore still moving on any target owns the application, a target whose
   * recovery failure may have moved it still owns the hold, and a target that
   * already completed a recovery keeps the settled receipt. Deriving from the
   * targets rather than from one operation's ref is what stops a sibling's
   * success from releasing a hold another target still answers for.
   *
   * The hold check reads the claim's own class and time, not the shared failure
   * slot: those columns are shared with deploy and withdraw failures, and a
   * moved claim keeps its own record beside them.
   *
   * `overrides` carries the rows a caller has mutated in memory and not yet
   * flushed. When a write happens in the same transaction, the database still
   * holds the pre-write rows, so the caller's own target has to be passed in.
   */
  private settleRefusedRollback(
    applicationId: string,
    current: GitOpsTargetCurrentRow,
    envelope: EventEnvelope,
  ): void {
    this.withApplication(applicationId, envelope, (app) => {
      this.deriveApplicationRecovery(app, envelope.at, [current]);
    });
  }

  private deriveApplicationRecovery(
    app: GitOpsApplicationRow,
    at: number,
    overrides: GitOpsTargetCurrentRow[],
  ): void {
    const overrideIds = new Set(overrides.map((row) => row.node_id));
    const others = this.store().listTargets(app.id).filter((row) =>
      row.target_status !== 'tombstoned' && !overrideIds.has(row.node_id));
    const live = [...others, ...overrides.filter((row) => row.target_status !== 'tombstoned')];
    if (live.some((row) => targetRestoreInFlight(row))) {
      // A restore is still moving on some target; whichever operation opened
      // it settles the application. Leave the stamp it carries.
      return;
    }
    const surviving = live.find((row) => recoveryClaimMoved(row));
    if (surviving) {
      app.recovery_phase = 'failed';
      app.recovery_ref = surviving.recovery_ref ?? app.recovery_ref;
      app.failure_stage = 'recovery';
      // The claim's own record, not the shared slot: a later deploy or withdraw
      // failure may be sitting there, and it is not what this hold is about. The
      // time follows the same rule, so a hold is not reported as having started
      // when the unrelated failure arrived.
      app.failure_class = recoveryFailureClaimClass(surviving) ?? 'partial';
      app.failure_at = recoveryFailureClaimAt(surviving) ?? at;
      return;
    }
    if (live.some((row) => row.recovery_phase === 'complete')) {
      app.recovery_phase = 'complete';
    } else {
      app.recovery_phase = null;
      app.recovery_ref = null;
    }
    this.clearAppFailure(app, ['recovery']);
  }

  /**
   * A rollout-scoped rollback finished and the target is back on its generation.
   *
   * Refuses without a generation it can prove, on the same rule as
   * `recovery_succeeded`: the target's own `recovery_generation_id` must name a
   * generation that still exists and belongs to this application. There is no
   * unproven variant, because a rollback nobody can bind to a generation has
   * nothing to complete against.
   */
  rollbackCompleted(args: {
    applicationId: string;
    nodeId: number;
    recoveryRef: string;
    recoveryGenerationId: string;
    capturedArtifactSetId: string | null;
    capturedSourceAcceptanceRef: string | null;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'rollback_completed',
      args.recoveryGenerationId,
      (target) => {
        const restored = target.recovery_generation_id;
        if (!restored) {
          throw new GitOpsTransitionError('rollback_completed requires a bound recovery generation');
        }
        const generation = this.store().getGeneration(restored);
        if (!generation || generation.application_id !== args.applicationId) {
          throw new GitOpsTransitionError('rollback_completed names a generation this application does not own');
        }

        const before = {
          desiredGenerationId: target.desired_generation_id,
          deployedGenerationId: target.deployed_generation_id,
          healthyGenerationId: target.healthy_generation_id,
        };
        this.clearTargetActive(target);
        this.clearTargetInterruption(target, 'recovery_started');
        target.recovery_phase = 'complete';
        target.recovery_ref = args.recoveryRef;
        target.recovery_failure_class = null;
        target.recovery_failure_at = null;
        if (target.failure_stage === 'recovery') {
          target.failure_stage = null;
          target.failure_class = null;
          target.failure_at = null;
        }
        // The application stamp is derived from every live target, not set to
        // complete outright: a sibling whose recovery may have moved still owns
        // the hold, and this target's success must not release it.
        this.withApplication(args.applicationId, args.envelope, (app) => {
          this.deriveApplicationRecovery(app, args.envelope.at, [target]);
        });

        target.desired_generation_id = restored;
        target.applied_generation_id = restored;
        // A restored workload has not been observed healthy yet, whatever the
        // previous generation proved.
        target.healthy_generation_id = null;
        // Terminal for this rollout, and distinct from a hold. The target is back
        // on the generation it ran before, which is where the policy wanted it,
        // so a resume must not put the failed generation back on it.
        target.health_stop_reason = 'rollback_completed';

        this.restoreArtifactPointers(target, restored, args.capturedArtifactSetId);
        this.restoreLastKnownGood(target, args.applicationId, args.envelope.at);
        this.restoreSourceAcceptance(target, args.applicationId, restored, args.capturedSourceAcceptanceRef);

        return {
          before,
          after: { desiredGenerationId: restored, deployedGenerationId: target.deployed_generation_id, healthyGenerationId: null },
        };
      },
      'recovered',
    );
  }

  partialCleared(applicationId: string, nodeId: number | null, envelope: EventEnvelope): TransitionResult {
    if (nodeId === null) {
      return this.mutateApp(applicationId, envelope, 'partial_cleared', 'committed', (app) => {
        if (!app.partial_json) throw new GitOpsTransitionError('application has no partial state');
        app.partial_json = null;
      });
    }
    return this.mutateTarget(applicationId, nodeId, envelope, 'partial_cleared', null, (target) => {
      if (!target.partial_json) throw new GitOpsTransitionError('target has no partial state');
      const before = { partial: true };
      target.partial_json = null;
      return { before, after: { partial: false } };
    });
  }

  /**
   * A restore is about to touch the filesystem.
   *
   * The recovery reference and the generation it intends to restore are made
   * durable before anything moves, so a crash mid-restore leaves a target that
   * says what it was doing rather than one that looks merely broken. Success
   * pointers are untouched here: nothing has been restored yet.
   */
  recoveryStarted(args: {
    applicationId: string;
    nodeId: number;
    recoveryRef: string;
    recoveryGenerationId: string | null;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'recovery_started',
      args.recoveryGenerationId,
      (target) => {
        if (target.target_status !== 'active') {
          throw new GitOpsTransitionError('cannot recover a tombstoned target');
        }
        // One restore per target, the same rule `rollbackInProgress` enforces:
        // the rollout and Direct recovery paths write the same recovery slot,
        // and a second restore opening over a moving one would take the slot
        // while the first is still writing files.
        if (targetRestoreInFlight(target)) {
          throw new GitOpsTransitionError('a recovery is already in progress on this target');
        }
        const before = { recoveryPhase: target.recovery_phase };
        target.recovery_phase = 'restoring';
        target.recovery_ref = args.recoveryRef;
        target.recovery_generation_id = args.recoveryGenerationId;
        // The application carries the same phase so the source facet reports a
        // recovery in flight instead of whatever the source last did.
        this.withApplication(args.applicationId, args.envelope, (app) => {
          app.recovery_phase = 'restoring';
          app.recovery_ref = args.recoveryRef;
        });
        target.active_operation_id = args.envelope.operationId;
        target.active_operation_stage = 'recovery_started';
        target.active_operation_at = args.envelope.at;
        target.active_generation_id = args.recoveryGenerationId;
        return { before, after: { recoveryPhase: 'restoring', recoveryRef: args.recoveryRef } };
      },
    );
  }

  /**
   * A restore finished and the workload is back.
   *
   * `proven` is the whole question. It means the recovery row named a
   * generation, that generation still exists and belongs to this application,
   * and the restored files match it. Only then do pointers move, and they move
   * to the restored generation rather than to whatever the application has
   * since accepted: the target is running the old thing again, and saying
   * otherwise would make every later comparison wrong.
   *
   * An unproven restore is still a real operational recovery. It is recorded as
   * one and moves nothing, because there is no evidence to move pointers to.
   */
  recoverySucceeded(args: {
    applicationId: string;
    nodeId: number;
    recoveryRef: string;
    recoveryGenerationId: string | null;
    proven: boolean;
    gitopsBinding: 'bound' | 'unbound' | 'not_applicable' | 'service_only';
    capturedArtifactSetId: string | null;
    capturedSourceAcceptanceRef: string | null;
    envelope: EventEnvelope;
    /**
     * Claim a health run for this recovery, inside this transaction.
     *
     * Injected rather than reached for directly: the health gate reports its
     * verdicts back through this store, so importing it here would close a
     * module cycle. Called only for a recovery that both proved its generation
     * and bound the deployed pointer, because a run against an unproven restore
     * would be observing a generation nobody can name.
     */
    reserveHealthRun?: (deployedGenerationId: string) => HealthRunReservation;
  }): TransitionResult & { healthReservation: HealthRunReservation | null } {
    let healthReservation: HealthRunReservation | null = null;
    const result = this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'recovery_succeeded',
      args.recoveryGenerationId,
      (target) => {
        const before = {
          desiredGenerationId: target.desired_generation_id,
          deployedGenerationId: target.deployed_generation_id,
          healthyGenerationId: target.healthy_generation_id,
        };
        this.clearTargetActive(target);
        this.clearTargetInterruption(target, 'recovery_started');
        target.recovery_phase = 'complete';
        target.recovery_failure_class = null;
        target.recovery_failure_at = null;
        if (target.failure_stage === 'recovery') {
          target.failure_stage = null;
          target.failure_class = null;
          target.failure_at = null;
        }
        // Derived from every live target: a sibling that may have moved still
        // owns the hold, and this success must not release it.
        this.withApplication(args.applicationId, args.envelope, (app) => {
          this.deriveApplicationRecovery(app, args.envelope.at, [target]);
        });

        const generationId = args.recoveryGenerationId;
        const generation = generationId ? this.store().getGeneration(generationId) : undefined;
        const provable = args.proven
          && !!generationId
          && !!generation
          && generation.application_id === args.applicationId;
        if (!provable) {
          // Nothing moved, so every pointer still agrees with itself and the
          // target would otherwise read as healthy after a restore we could not
          // prove restored anything.
          this.noteTargetLimitation(
            target,
            'recovery_unproven',
            args.recoveryGenerationId ?? args.recoveryRef,
          );
          return { before, after: { ...before, proven: false } };
        }
        this.noteTargetLimitation(target, 'recovery_unproven', null);

        const restored = generationId as string;
        target.desired_generation_id = restored;
        target.applied_generation_id = restored;
        if (args.gitopsBinding === 'bound') target.deployed_generation_id = restored;
        // A restored workload has not been observed healthy yet, whatever the
        // previous generation proved.
        target.healthy_generation_id = null;

        this.restoreArtifactPointers(target, restored, args.capturedArtifactSetId);
        this.restoreLastKnownGood(target, args.applicationId, args.envelope.at);
        this.restoreSourceAcceptance(target, args.applicationId, restored, args.capturedSourceAcceptanceRef);

        if (args.gitopsBinding === 'bound' && args.reserveHealthRun) {
          healthReservation = args.reserveHealthRun(restored);
        }

        return {
          before,
          after: {
            desiredGenerationId: restored,
            deployedGenerationId: target.deployed_generation_id,
            healthyGenerationId: null,
            proven: true,
          },
        };
      },
      'recovered',
    );
    return { ...result, healthReservation };
  }

  /** A restore failed. Success pointers stay exactly where they were. */
  recoveryFailed(args: {
    applicationId: string;
    nodeId: number;
    recoveryRef: string;
    failureClass: 'pre_mutation' | 'post_mutation';
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateTarget(
      args.applicationId,
      args.nodeId,
      args.envelope,
      'recovery_failed',
      null,
      (target) => {
        const before = { recoveryPhase: target.recovery_phase };
        this.clearTargetActive(target);
        this.clearTargetInterruption(target, 'recovery_started');
        target.recovery_phase = 'failed';
        target.recovery_ref = args.recoveryRef;
        target.failure_stage = 'recovery';
        target.failure_class = args.failureClass;
        target.failure_at = args.envelope.at;
        target.recovery_failure_class = args.failureClass;
        target.recovery_failure_at = args.envelope.at;
        this.withApplication(args.applicationId, args.envelope, (app) => {
          app.recovery_phase = 'failed';
          app.recovery_ref = args.recoveryRef;
          app.failure_stage = 'recovery';
          app.failure_class = args.failureClass;
          app.failure_at = args.envelope.at;
        });
        return { before, after: { recoveryPhase: 'failed', failureClass: args.failureClass } };
      },
      'failed',
    );
  }

  /**
   * Apply a change to the owning application inside the current transaction.
   *
   * Recovery state lives on both rows: the target says which node is being
   * restored, the application says the stack is in recovery at all. Writing
   * only one leaves the projection contradicting itself.
   */
  private withApplication(
    applicationId: string,
    envelope: EventEnvelope,
    mutate: (app: GitOpsApplicationRow) => void,
  ): void {
    const app = this.requireApp(applicationId);
    mutate(app);
    app.updated_at = envelope.at;
    this.writeApplication(app);
  }


  /**
   * Record, on the row itself, that a pointer was dropped because it could not
   * be proven.
   *
   * The deriver computes limitations it can re-derive from current rows. This
   * is for the ones only the writer knows: after the pointer is gone, "could
   * not prove it" and "there was never one" look identical. Passing null clears
   * the code, so a row that recovers its evidence stops reporting the old
   * limitation.
   */
  private noteTargetLimitation(
    target: GitOpsTargetCurrentRow,
    code: string,
    detail: string | null,
  ): void {
    const existing = decodeGitOpsEvidenceLimitations(target.evidence_limitations_json);
    target.evidence_limitations_json = encodeGitOpsEvidenceLimitations(
      existing,
      code,
      detail === null ? null : { code, detail },
    );
  }

  /**
   * Rebind the artifact expectation to the restored generation.
   *
   * The expectation is the captured set when the caller has it (a node
   * recovery point), otherwise the strongest set recorded for the restored
   * generation. Either way it is never what the application expects now: those
   * describe different generations after a restore. A set the generation does
   * not own is dropped with a limitation. Latest becomes the newest evidence
   * for the restored generation, which is a statement about what has been
   * seen, not an acceptance of it.
   */
  private restoreArtifactPointers(
    target: GitOpsTargetCurrentRow,
    generationId: string,
    capturedArtifactSetId: string | null,
  ): void {
    const captured = capturedArtifactSetId ? this.store().getArtifactSet(capturedArtifactSetId) : undefined;
    const usable = captured && captured.generation_id === generationId;
    target.expected_artifact_set_id = usable ? captured.id : null;
    // Dropping this silently would also disable the runtime artifact-drift
    // check for this target, so the projection would read healthier, not less
    // certain, than before the restore.
    this.noteTargetLimitation(
      target,
      'artifact_expectation_unprovable',
      capturedArtifactSetId && !usable ? capturedArtifactSetId : null,
    );

    target.latest_artifact_set_id = this.store().newestArtifactSetIdForGeneration(generationId)
      ?? target.expected_artifact_set_id;
  }

  /**
   * Decide what survives of the last-known-good after a restore.
   *
   * A last-known-good that still exists and still belongs to this application
   * is kept: restoring an older generation does not invalidate the knowledge
   * that some generation once passed. Only when that generation is gone, or
   * turns out to belong elsewhere, is the pointer cleared, and then the reason
   * is recorded so the projection can say "unavailable" rather than "none".
   */
  private restoreLastKnownGood(
    target: GitOpsTargetCurrentRow,
    applicationId: string,
    at: number,
  ): void {
    if (!target.lkg_generation_id) return;
    const lkg = this.store().getGeneration(target.lkg_generation_id);
    const reason = !lkg
      ? 'generation_missing'
      : lkg.application_id !== applicationId ? 'recovery_unretainable' : null;
    if (reason) {
      target.lkg_generation_id = null;
      target.lkg_artifact_set_id = null;
      target.lkg_unavailable_at = at;
      target.lkg_unavailable_reason = reason;
      return;
    }
    // The generation stands. Its captured artifact only stands with it.
    if (!target.lkg_artifact_set_id) return;
    const artifact = this.store().getArtifactSet(target.lkg_artifact_set_id);
    if (!artifact || artifact.generation_id !== target.lkg_generation_id) {
      // Without this the last-known-good silently drops from qualified to
      // merely available, which reads as "it never had qualifying evidence".
      this.noteTargetLimitation(target, 'lkg_artifact_unprovable', target.lkg_artifact_set_id);
      target.lkg_artifact_set_id = null;
    }
  }

  /**
   * Restore the acceptance that authorized the generation now running.
   *
   * Only a captured reference that still proves this exact generation is kept.
   * The application's current reference is never borrowed: it authorizes a
   * newer generation, and pointing it at this one would fabricate approval.
   */
  private restoreSourceAcceptance(
    target: GitOpsTargetCurrentRow,
    applicationId: string,
    generationId: string,
    capturedRef: string | null,
  ): void {
    if (!capturedRef) {
      target.source_acceptance_ref = null;
      this.noteTargetLimitation(target, 'source_acceptance_unprovable', null);
      return;
    }
    const resolved = this.store().resolveApprovalRef(capturedRef, {
      kind: 'source_acceptance',
      applicationId,
      generationId,
    });
    target.source_acceptance_ref = resolved ? capturedRef : null;
    // A workload running under an approval we can no longer prove is not the
    // same as one that was never approved, and the second reads better.
    this.noteTargetLimitation(
      target,
      'source_acceptance_unprovable',
      resolved ? null : capturedRef,
    );
  }

  /**
   * Retire every live target on a node that is going away.
   *
   * Must run before the node's rows are deleted, so the tombstones and their
   * history are written while the target rows still exist. Applications are
   * left alone: a Direct application whose only target was on this node still
   * describes a real stack, and a Blueprint application may have targets
   * elsewhere.
   */
  tombstoneNodeTargets(nodeId: number, envelope: EventEnvelope): TransitionResult {
    return this.raw().transaction(() => {
      const historyIds: string[] = [];
      for (const target of this.store().listActiveTargetsForNode(nodeId)) {
        const result = this.targetTombstoned(target.application_id, nodeId, envelope);
        historyIds.push(...result.historyIds);
      }
      return { historyIds, replayed: historyIds.length === 0 };
    })();
  }

  interruptActiveOperations(applicationId: string, envelope: EventEnvelope): TransitionResult {
    return this.raw().transaction(() => {
      const app = this.requireApp(applicationId);
      const historyIds: string[] = [];
      // A restore that never finished is not still running. Left alone, the
      // phase reports a live recovery for ever, because only the terminal
      // recovery events clear it and neither one is coming.
      const interruptedRecovery = app.recovery_phase === 'capturing'
        || app.recovery_phase === 'restoring'
        || app.recovery_phase === 'compensating';
      if (interruptedRecovery) {
        app.recovery_phase = 'failed';
        app.failure_stage = 'recovery';
        app.failure_class = 'interrupted';
        app.failure_at = envelope.at;
      }
      if (app.active_operation_stage || interruptedRecovery) {
        // The application row never carries the restore's marker (rollback and
        // recovery opens write only the target's), so an in-flight recovery
        // leaves no application operation stage here. The phase above is what
        // reports the interruption; inventing a stage would set a value no
        // recovery terminal clears, and the drift collectors read a set
        // application stage as a standing suppression.
        app.interruption_stage = app.active_operation_stage;
        app.interruption_at = envelope.at;
        app.interruption_operation_id = app.active_operation_id;
        app.interruption_generation_id = app.active_generation_id;
        this.clearActive(app);
        app.updated_at = envelope.at;
        this.writeApplication(app);
        const id = this.history(app, envelope, {
          stage: 'operation_interrupted',
          outcome: 'unknown',
          before: { interruptedStage: app.interruption_stage },
          after: { activeOperationStage: null },
        });
        if (id) historyIds.push(id);
      }
      for (const target of this.store().listTargets(applicationId)) {
        const targetRecoveryInterrupted = targetRestoreInFlight(target);
        if (!target.active_operation_stage && !targetRecoveryInterrupted) continue;
        if (targetRecoveryInterrupted) {
          // Read the claim's own class and time before this branch rewrites
          // them: a restore that was superseded by a newer attempt may already
          // carry a class that proves movement, and that proof outranks this
          // attempt's unknown outcome.
          const priorClaim = recoveryFailureClaimClass(target);
          target.recovery_phase = 'failed';
          target.failure_stage = 'recovery';
          target.failure_class = 'interrupted';
          target.failure_at = envelope.at;
          // A restore that was superseded by a newer attempt may already carry
          // a class that proves movement. That proof outranks this attempt's
          // unknown outcome, so it and its time are kept rather than
          // overwritten.
          const priorClaimAt = recoveryFailureClaimAt(target);
          if (priorClaim !== null && priorClaim !== 'pre_mutation') {
            target.recovery_failure_class = priorClaim;
            target.recovery_failure_at = priorClaimAt ?? envelope.at;
          } else {
            target.recovery_failure_class = 'interrupted';
            target.recovery_failure_at = envelope.at;
          }
        }
        // A marker-less in-flight restore still names what was interrupted.
        target.interruption_stage = target.active_operation_stage
          ?? (targetRecoveryInterrupted ? 'recovery_started' : null);
        target.interruption_at = envelope.at;
        target.interruption_operation_id = target.active_operation_id;
        target.interruption_generation_id = target.active_generation_id;
        target.interruption_intent_revision_id = target.active_intent_revision_id;
        target.interruption_rollout_candidate_id = target.active_rollout_candidate_id;
        this.clearTargetActive(target);
        target.updated_at = envelope.at;
        this.store().upsertTarget(target);
        const id = this.history(app, envelope, {
          nodeId: target.node_id,
          stage: 'operation_interrupted',
          outcome: 'unknown',
          before: { interruptedStage: target.interruption_stage },
          after: { activeOperationStage: null },
        });
        if (id) historyIds.push(id);
      }
      return { historyIds, replayed: historyIds.length === 0 };
    })();
  }

  acceptArtifactExpectation(args: {
    applicationId: string;
    generationId: string;
    artifactSetId: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateApp(args.applicationId, args.envelope, 'artifact_expectation_accepted', 'committed', (app, extras) => {
      const artifact = this.store().getArtifactSet(args.artifactSetId);
      if (!artifact || artifact.generation_id !== args.generationId) {
        throw new GitOpsTransitionError('artifact set is not owned by the generation');
      }
      if (artifact.qualification !== 'exact' && artifact.qualification !== 'qualified') {
        throw new GitOpsTransitionError('only exact or qualified evidence can be accepted');
      }
      if (app.accepted_generation_id !== args.generationId) {
        throw new GitOpsTransitionError('application accepted generation does not match');
      }
      if (app.artifact_set_id !== args.artifactSetId) {
        this.invalidateAuthorizationOnSourceChange(app, args.envelope, extras);
      }
      app.artifact_set_id = args.artifactSetId;
      this.forEachLiveDirectTarget(app, (target) => {
        if (target.desired_generation_id !== args.generationId) return;
        target.expected_artifact_set_id = args.artifactSetId;
        this.store().upsertTarget(target);
      });
    }, { generationId: args.generationId, artifactSetId: args.artifactSetId });
  }

  /**
   * Guard every precondition of `applied` and return the active targets the
   * acceptance has to bind.
   */
  /** Guard every application-level precondition of accepting a candidate. */
  private requireAcceptableCandidate(app: GitOpsApplicationRow, args: AppliedArgs): void {
    if (app.candidate_generation_id !== args.generationId) {
      throw new GitOpsTransitionError('applied generation is not the current candidate');
    }
    // A conflict-blocked candidate can never be accepted, whatever the
    // caller claims. This runs on the row re-read inside the mutation
    // transaction, so it acts on durable state, not on the caller's
    // snapshot, and it backs applyStarted's own blocked refusal.
    if (app.candidate_plan_blocked === 1) {
      throw new GitOpsTransitionError('candidate is blocked');
    }
    // Configured-policy acceptance acts on the source policy's behalf, so it
    // is only valid while the durable policy still says automatic. The
    // caller's snapshot can predate a policy change that completed while the
    // acceptance (or the evaluation feeding it) was in flight; the
    // transaction-fresh row above is what decides. Operator authority is not
    // constrained here: an operator accepts whatever is on the row.
    if (args.authority === 'configured_policy' && app.source_policy !== 'automatic') {
      throw new GitOpsTransitionError('source policy is no longer automatic');
    }
    // The seed artifact row is always evidence_version 1, so re-accepting a
    // generation that is already accepted would collide on the version
    // uniqueness constraint. Reject it here as a domain error instead of
    // letting a raw driver error escape.
    if (app.accepted_generation_id === args.generationId) {
      throw new GitOpsTransitionError('generation is already accepted');
    }
    this.requireOwnedGeneration(app.id, args.generationId);
    if (app.active_operation_stage === 'apply_started') {
      if (app.active_generation_id !== args.generationId) {
        throw new GitOpsTransitionError('live apply is bound to a different generation');
      }
      if (app.active_operation_id && app.active_operation_id !== args.envelope.operationId) {
        throw new GitOpsTransitionError('live apply belongs to a different operation');
      }
    }
  }

  private acceptanceTargets(app: GitOpsApplicationRow, args: AppliedArgs): GitOpsTargetCurrentRow[] {
    this.requireAcceptableCandidate(app, args);
    const targets = this.store().listTargets(app.id).filter((row) => row.target_status === 'active');
    if (app.target_mode === 'direct') {
      for (const target of targets) {
        if (target.candidate_generation_id !== args.generationId) {
          throw new GitOpsTransitionError('direct target candidate does not match applied generation');
        }
      }
    }
    return targets;
  }

  /** The mode-neutral application-row mutation `applied` and `sourceAccepted` share. */
  private applySourceAcceptanceMutation(app: GitOpsApplicationRow, args: AppliedArgs): void {
    this.insertAcceptanceRecords(app, args);
    // A new acceptance replaces the content the previous refusal described, so
    // that reason goes with it. The freeze that follows records its own refusal
    // if this generation has one.
    app.evidence_limitations_json = encodeGitOpsEvidenceLimitations(
      decodeGitOpsEvidenceLimitations(app.evidence_limitations_json),
      'git_managed_artifact_unmodellable',
      null,
    );
    app.accepted_generation_id = args.generationId;
    app.artifact_set_id = args.artifactSetId;
    app.latest_artifact_set_id = args.artifactSetId;
    app.source_acceptance_ref = args.sourceAcceptanceId;
    app.candidate_generation_id = null;
    app.candidate_plan_blocked = 0;
    app.review_required = 0;
    app.review_block_reason = null;
    if (args.activateCreating && app.lifecycle_status === 'creating') {
      app.lifecycle_status = 'active';
    }
    this.clearActive(app);
    this.clearAppFailure(app, ['apply', 'fetch', 'validation']);
    this.clearInterruption(app, 'apply_started');
  }

  /**
   * Move the current rollout candidate onto the generation an acceptance just
   * bound.
   *
   * The first authorization stamps the candidate with the generation and
   * artifact it authorized (`bindRolloutCandidateSource`). A later source
   * acceptance clears that authorization but keeps placement, so the candidate
   * must name the new generation or `authorizationIngredients` refuses. The
   * artifact binding is cleared rather than pointed at the acceptance's seed
   * set: the freeze that follows advances the application's set to the resolved
   * one, and a candidate pinned to the seed would then disagree with the
   * application for ever. Authorization re-stamps both from the resolved set,
   * the same way it does for a candidate opened before its first acceptance.
   * Only a candidate that describes the current intent is moved; a candidate
   * minted for an older intent belongs to a placement that was already
   * invalidated and will be replaced by the next intent revision.
   */
  private rebindRolloutCandidateOnAcceptance(
    app: GitOpsApplicationRow,
    acceptedGenerationId: string,
  ): void {
    if (app.target_mode !== 'blueprint' || !app.rollout_candidate_id) return;
    const candidate = this.store().getRolloutCandidate(app.rollout_candidate_id);
    if (!candidate || candidate.application_id !== app.id) return;
    if (candidate.intent_revision_id !== app.intent_revision_id) return;
    this.store().rebindRolloutCandidateSource(app.id, candidate.id, acceptedGenerationId);
  }

  /** The Direct-only target-row mutation `applied` and `targetApplied` share. */
  private applyTargetAcceptanceMutation(target: GitOpsTargetCurrentRow, args: AppliedArgs): void {
    target.desired_generation_id = args.generationId;
    target.applied_generation_id = args.generationId;
    target.expected_artifact_set_id = args.artifactSetId;
    target.latest_artifact_set_id = args.artifactSetId;
    target.source_acceptance_ref = args.sourceAcceptanceId;
    target.candidate_generation_id = null;
  }

  /** Seed the unresolved artifact row and the source acceptance this apply proves. */
  private insertAcceptanceRecords(app: GitOpsApplicationRow, args: AppliedArgs): void {
    const artifact: GitOpsArtifactSetRow = {
      id: args.artifactSetId,
      generation_id: args.generationId,
      evidence_version: 1,
      authoritative: 0,
      qualification: 'unresolved',
      evidence_json: encodeArtifactEvidenceJson({ kind: 'unresolved' }),
      created_at: args.envelope.at,
    };
    this.store().insertArtifactSet(artifact);
    this.store().insertApproval({
      id: args.sourceAcceptanceId,
      kind: 'source_acceptance',
      authority: args.authority,
      authoritative: 1,
      application_id: app.id,
      generation_id: args.generationId,
      intent_revision_id: null,
      artifact_set_id: null,
      rollout_candidate_id: null,
      rollout_generation_id: null,
      source_acceptance_ref: null,
      // This column copies the confirmation's placement, which is null both when
      // nobody confirmed and when they confirmed that none was approved. The
      // object below is what distinguishes those two.
      placement_approval_ref: args.confirmation?.placementApprovalRef ?? null,
      source_confirmation_json: args.confirmation ? encodeSourceConfirmation(args.confirmation) : null,
      required_targets_json: null,
      preflight_fingerprint: null,
      fingerprint: null,
      blast_json: null,
      policy_provenance_json: null,
      actor: args.envelope.actor,
      created_at: args.envelope.at,
    });
  }

  /**
   * A terminal deploy event must name the operation it is settling.
   *
   * It matches either the live operation or, after a restart, the interruption
   * that operation left behind. A late result for a superseded operation is
   * rejected rather than allowed to move pointers a newer deploy now owns.
   */
  private requireMatchingDeploy(
    target: GitOpsTargetCurrentRow,
    generationId: string,
    envelope: EventEnvelope,
  ): void {
    const live = target.active_operation_stage === 'deploy_started'
      && target.active_generation_id === generationId
      && (!target.active_operation_id || target.active_operation_id === envelope.operationId);
    const interrupted = target.interruption_stage === 'deploy_started'
      && target.interruption_generation_id === generationId
      && (!target.interruption_operation_id || target.interruption_operation_id === envelope.operationId);
    if (!live && !interrupted) throw new GitOpsTransitionError('no matching deploy operation');
  }

  /** Record that a new candidate displaced the one already pending. */
  private supersedeCandidate(
    app: GitOpsApplicationRow,
    nextGenerationId: string,
    envelope: EventEnvelope,
    extras: { historyIds: string[] },
  ): void {
    if (!app.candidate_generation_id || app.candidate_generation_id === nextGenerationId) return;
    const superseded = this.history(app, envelope, {
      stage: 'candidate_superseded',
      outcome: 'superseded',
      generationId: app.candidate_generation_id,
      before: { candidateGenerationId: app.candidate_generation_id },
      after: { candidateGenerationId: nextGenerationId },
    });
    if (superseded) extras.historyIds.push(superseded);
  }

  /**
   * Intent or candidate churn invalidates placement and authorization.
   *
   * legacy_combined stays: it is a migration marker for a prior combined
   * approval, not proof of the new intent, and Apply will clear it when a real
   * placement row lands. A live rollout generation for the old placement is
   * superseded so nothing executes against a stale frozen target set.
   */
  private invalidatePlacementOnMaterialChange(
    app: GitOpsApplicationRow,
    envelope: EventEnvelope,
    extras: { historyIds: string[] },
  ): void {
    app.placement_approval_ref = null;
    app.rollout_authorization_ref = null;
    app.preflight_fingerprint = null;
    if (!app.rollout_generation_id) return;
    this.recordRolloutGenerationSuperseded(app, app.rollout_generation_id, null, envelope, extras);
    app.rollout_generation_id = null;
  }

  /**
   * Drop Inline freeze pointers so the next successful deploy can mint a new
   * generation and expected set for the current compose. Does not delete the
   * prior generation/artifact rows (history stays).
   *
   * Only for a compose change. `intentRevised` decides, and the reason is that
   * the generation names executable content: dropping it for a roster change
   * would re-point placed targets at a fresh id for the content they are
   * already running.
   */
  private clearInlineFreezePointers(app: GitOpsApplicationRow): void {
    app.accepted_generation_id = null;
    app.artifact_set_id = null;
    app.latest_artifact_set_id = null;
    for (const target of this.store().listTargets(app.id)) {
      if (target.target_status !== 'active') continue;
      target.desired_generation_id = null;
      target.expected_artifact_set_id = null;
      target.latest_artifact_set_id = null;
      this.store().upsertTarget(target);
    }
  }

  /**
   * Source acceptance for a Blueprint keeps placement, but a new generation
   * or artifact identity cannot reuse the prior rollout authorization.
   */
  private invalidateAuthorizationOnSourceChange(
    app: GitOpsApplicationRow,
    envelope: EventEnvelope,
    extras: { historyIds: string[] },
  ): void {
    // A system hold belongs to the rollout this acceptance supersedes, and its
    // reason describes that rollout. The clear runs for every target mode even
    // though only Blueprint applications reach the hold helper today: the hold
    // is about the superseded rollout rather than the content model, and a
    // target-mode check here would be a second place to keep in step. An
    // operator pause and a health-policy hold are deliberate stops and survive;
    // only the operator's own resume clears those.
    //
    // An unfinished roll back is the exception: lifting the hold here would let
    // the next dispatch deploy over a target whose rollback never finished. The
    // dispatch queue does not skip a fence written by an older rollout
    // generation, so the clear stays conservative and blocks while any live
    // target still carries the fence. A retired row does not count: its
    // rollback can never be finished, and blocking on it would wedge the
    // application for ever. Finishing or undoing the rollback, then resuming
    // and authorizing, is what moves the rollout on.
    const rollbackPending = app.target_mode === 'blueprint'
      && this.store().listTargets(app.id).some(
        (target) => target.target_status === 'active' && target.health_stop_reason === 'rollback_pending',
      );
    if (app.pause_at !== null && app.pause_origin === 'system' && !rollbackPending) {
      const before = { pauseAt: app.pause_at, pauseReason: app.pause_reason, pauseOrigin: app.pause_origin };
      app.pause_at = null;
      app.pause_reason = null;
      app.pause_origin = 'operator';
      const cleared = this.history(app, envelope, {
        stage: 'rollout_unpaused',
        outcome: 'committed',
        before,
        after: { pauseAt: null, pauseReason: null, pauseOrigin: 'operator' },
      });
      if (cleared) extras.historyIds.push(cleared);
    }
    if (app.target_mode !== 'blueprint') return;
    app.rollout_authorization_ref = null;
    app.preflight_fingerprint = null;
    if (!app.rollout_generation_id) return;
    const live = this.store().getRolloutGeneration(app.rollout_generation_id);
    if (!live || live.provenance !== 'rollout_authorization') return;
    // A generation the operator already superseded keeps its pointer until this
    // acceptance detaches it. Leaving it would make the next dispatch read the
    // frozen strategy as moved on and refuse, which is how an earlier rollback
    // or supersede disabled the automatic handoff for every later commit. The
    // helper records the event only once, so an acceptance does not append a
    // duplicate.
    this.recordRolloutGenerationSuperseded(app, app.rollout_generation_id, null, envelope, extras);
    app.rollout_generation_id = null;
  }

  /**
   * Persist the latest redacted preflight evaluation on the application row.
   * Writes no history (reconcile-time evaluations must not spam the operator
   * list). Call before any mint or invalidate decision.
   *
   * An Inline Blueprint is skipped rather than written, because no caller can
   * reach it there legitimately. The Direct apply path resolves its application
   * through `getLiveDirectApplication` and the Git-managed authorization path
   * is refused for a non-`blueprint` mode before it evaluates, so the one way
   * an inline row arrives is a Detach landing inside that path's preflight
   * await. The write would then describe an application this mode can never
   * authorize, and nothing reads it: derive answers from the mode. The mint
   * that follows is refused by `rolloutAuthorized`, so skipping the write
   * leaves correct state behind.
   *
   * Skipped rather than refused: an exception here would turn a benign race
   * into a failed authorize request, and the refusal is already reported by
   * the mint that the caller reaches next.
   */
  recordPreflightEvaluation(args: {
    applicationId: string;
    evidenceJson: string;
    at?: number;
  }): void {
    this.raw().transaction(() => {
      const app = this.store().getApplication(args.applicationId);
      if (!app) throw new GitOpsTransitionError('application not found');
      if (app.target_mode === 'inline_blueprint') return;
      app.latest_preflight_evidence_json = args.evidenceJson;
      app.updated_at = args.at ?? Date.now();
      this.writeApplication(app);
    })();
  }

  /**
   * Record why bounded automatic placement declined, so the question it left
   * behind can be answered.
   *
   * The decision itself is computed and returned to the producer, which discards
   * it. Without this row a placement waiting for review under an automatic policy
   * is indistinguishable from a policy that never fires, and that is exactly how
   * an automatic path reads when it is broken: the surface shows a review, the
   * policy says automatic, and nothing explains the gap.
   *
   * Cleared rather than left to go stale, in two places and for the same reason.
   * An approval resolves the review, and a policy change makes the old reason
   * describe a policy that is no longer configured. A stale reason would be read
   * as the current one, which is the failure this row exists to remove. Both
   * clears write the two columns inside the transition that causes them, rather
   * than calling here afterwards, so the reason and the change that invalidated
   * it commit together.
   *
   * Writes no history: a refusal is a routine evaluation that re-runs on the
   * next producer pass, and history is the operator's audit trail of decisions
   * that stood. The reason on the application row is the read model for the
   * review currently open, not a record of every evaluation that ever ran.
   */
  placementPolicyRefused(args: {
    applicationId: string;
    reason: PlacementPolicyReason;
    at?: number;
  }): void {
    this.raw().transaction(() => {
      const app = this.store().getApplication(args.applicationId);
      if (!app) throw new GitOpsTransitionError('application not found');
      app.placement_policy_refusal_reason = args.reason;
      app.placement_policy_refused_at = args.at ?? Date.now();
      this.writeApplication(app);
    })();
  }

  /**
   * Record or clear the deploy-time registry preflight limitation on the
   * application row. Acceptance and artifact pointers stay intact when set.
   */
  setRegistryPreflightBlockedLimitation(args: {
    applicationId: string;
    detail: string | null;
    at?: number;
  }): void {
    this.raw().transaction(() => {
      const app = this.store().getApplication(args.applicationId);
      if (!app) throw new GitOpsTransitionError('application not found');
      app.evidence_limitations_json = encodeGitOpsEvidenceLimitations(
        decodeGitOpsEvidenceLimitations(app.evidence_limitations_json),
        'registry_preflight_blocked',
        args.detail === null ? null : { code: 'registry_preflight_blocked', detail: args.detail },
      );
      app.updated_at = args.at ?? Date.now();
      this.writeApplication(app);
    })();
  }

  /**
   * Record or clear why a Git-managed generation's artifact identity cannot be
   * modelled from its authored content.
   *
   * The freeze refuses compose shapes whose authored text can diverge from the
   * rendered model, and a refusal is permanent for that generation. Persisting
   * it is what keeps the cause visible: without it the refusal reaches only the
   * accept response and the server log, and the surface shows the generic
   * unresolved-artifact refusal instead.
   */
  setGitManagedArtifactLimitation(args: {
    applicationId: string;
    detail: string | null;
    at?: number;
  }): void {
    this.raw().transaction(() => {
      const app = this.store().getApplication(args.applicationId);
      if (!app) throw new GitOpsTransitionError('application not found');
      app.evidence_limitations_json = encodeGitOpsEvidenceLimitations(
        decodeGitOpsEvidenceLimitations(app.evidence_limitations_json),
        'git_managed_artifact_unmodellable',
        args.detail === null ? null : { code: 'git_managed_artifact_unmodellable', detail: args.detail },
      );
      app.updated_at = args.at ?? Date.now();
      this.writeApplication(app);
    })();
  }

  /**
   * Clear a live rollout authorization when preflight evidence drifted or
   * blocked. Leaves placement approval intact. Appends history only when a
   * live rollout_authorization generation is superseded.
   */
  invalidateAuthorizationOnPreflightDrift(args: {
    applicationId: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.raw().transaction(() => {
      const app = this.store().getApplication(args.applicationId);
      if (!app) throw new GitOpsTransitionError('application not found');
      if (app.target_mode !== 'blueprint') {
        throw new GitOpsTransitionError('preflight drift invalidation is only for Blueprint target mode');
      }
      if (!app.rollout_authorization_ref && !app.preflight_fingerprint) {
        return { historyIds: [], replayed: true };
      }
      const extras = { historyIds: [] as string[] };
      app.rollout_authorization_ref = null;
      app.preflight_fingerprint = null;
      if (app.rollout_generation_id) {
        const live = this.store().getRolloutGeneration(app.rollout_generation_id);
        if (live && live.provenance === 'rollout_authorization') {
          this.recordRolloutGenerationSuperseded(
            app,
            app.rollout_generation_id,
            null,
            args.envelope,
            extras,
          );
        }
        app.rollout_generation_id = null;
      }
      app.latest_operation_id = args.envelope.operationId;
      app.updated_at = args.envelope.at;
      this.writeApplication(app);
      return { historyIds: extras.historyIds, replayed: extras.historyIds.length === 0 };
    })();
  }

  /** Drop the fail-closed limitation that blocked Git-managed rollout before authorization. */
  private clearGitManagedRolloutLimitation(app: GitOpsApplicationRow): void {
    app.evidence_limitations_json = encodeGitOpsEvidenceLimitations(
      decodeGitOpsEvidenceLimitations(app.evidence_limitations_json),
      'git_managed_rollout_not_enabled',
      null,
    );
  }

  /** Mark the prior live generation superseded and append history. */
  private recordRolloutGenerationSuperseded(
    app: GitOpsApplicationRow,
    previousGenerationId: string,
    nextGenerationId: string | null,
    envelope: EventEnvelope,
    extras: { historyIds: string[] },
  ): void {
    // Idempotent per generation: a row that is already marked must not append a
    // second history row and notification, whichever caller reaches it again
    // (a repeat drift invalidation, a re-approval, a re-authorization).
    const existing = this.store().getRolloutGeneration(previousGenerationId);
    if (!existing || existing.superseded_at !== null) return;
    this.store().markRolloutGenerationSuperseded(previousGenerationId, envelope.at);
    const superseded = this.history(app, envelope, {
      stage: 'rollout_generation_superseded',
      outcome: 'superseded',
      rolloutGenerationId: previousGenerationId,
      before: { rolloutGenerationId: previousGenerationId },
      after: { rolloutGenerationId: nextGenerationId },
    });
    if (superseded) extras.historyIds.push(superseded);
  }

  /**
   * Clear live placement (and authorization) when Apply refuses after a
   * dual-write. Leaves legacy_combined provenance alone.
   */
  placementInvalidated(args: {
    applicationId: string;
    envelope: EventEnvelope;
  }): TransitionResult {
    return this.mutateApp(args.applicationId, args.envelope, 'placement_invalidated', 'committed', (app, extras) => {
      if (app.lifecycle_status !== 'active') throw new GitOpsTransitionError('application is not live');
      this.invalidatePlacementOnMaterialChange(app, args.envelope, extras);
    });
  }

  private allowedExpectedAdvance(
    loadedExpectedId: string | null,
    qualification: ArtifactQualification,
  ): boolean {
    if (qualification !== 'exact' && qualification !== 'qualified') return false;
    if (!loadedExpectedId) return true;
    const loaded = this.store().getArtifactSet(loadedExpectedId);
    if (!loaded) return true;
    // An already-resolved expectation never advances here. A changed
    // executable identity is an explicit acceptance, not an implicit one, and
    // an identical identity is already the expectation.
    return loaded.qualification !== 'exact' && loaded.qualification !== 'qualified';
  }

  private mutateApp(
    applicationId: string,
    envelope: EventEnvelope,
    stage: GitOpsHistoryStage,
    outcome: HistoryOutcome,
    mutate: (app: GitOpsApplicationRow, extras: { historyIds: string[] }) => void,
    extraHistory: {
      generationId?: string;
      artifactSetId?: string;
      sourceAcceptanceRef?: string;
      rolloutGenerationId?: string;
      /**
       * Fields added to the recorded `after` delta. The compact application
       * snapshot wins every key it carries, so this can only contribute an
       * operator-authored value the snapshot omits (a pause reason) and never
       * rewrite the audit fields the snapshot exists to record.
       */
      historyAfter?: Record<string, unknown>;
    } = {},
  ): TransitionResult {
    return this.raw().transaction(() => {
      const app = this.store().getApplication(applicationId);
      if (!app) throw new GitOpsTransitionError('application not found');
      const before = snapshotApp(app);
      const extras = { historyIds: [] as string[] };
      mutate(app, extras);
      app.latest_operation_id = envelope.operationId;
      app.updated_at = envelope.at;
      this.writeApplication(app);
      const historyId = this.history(app, envelope, {
        stage,
        outcome,
        generationId: extraHistory.generationId,
        artifactSetId: extraHistory.artifactSetId,
        sourceAcceptanceRef: extraHistory.sourceAcceptanceRef,
        rolloutGenerationId: extraHistory.rolloutGenerationId,
        before,
        after: { ...extraHistory.historyAfter, ...snapshotApp(app) },
      });
      if (historyId) extras.historyIds.push(historyId);
      return { historyIds: extras.historyIds, replayed: extras.historyIds.length === 0 };
    })();
  }

  /**
   * The per-target counterpart of `mutateApp`. The mutator returns its own
   * history snapshots because each target stage records a different slice of
   * the row.
   */
  private mutateTarget(
    applicationId: string,
    nodeId: number,
    envelope: EventEnvelope,
    stage: GitOpsHistoryStage,
    generationId: string | null,
    // The application is passed so a mutation that has to reason about target
    // mode can: the running generation differs by mode, and a verdict that
    // attributed against one pointer while the projection read another would
    // report a pass the projection then hid.
    mutate: (
      target: GitOpsTargetCurrentRow,
      app: GitOpsApplicationRow,
    ) => { before: Record<string, unknown>; after: Record<string, unknown> },
    outcome: HistoryOutcome = 'committed',
    // A transition that only records evidence can ask to leave a standing
    // decision alone. The projection reads `latest_stage` and maps observation
    // stages onto the runtime status, so a stage that maps to nothing (an
    // artifact observation) would otherwise silently drop a hold.
    // `invocationObservedJson` copies the observation into the audit row
    // itself, so the row records the evidence and not only the fact that
    // something changed.
    options: { keepStandingDecision?: boolean; invocationObservedJson?: string | null } = {},
  ): TransitionResult {
    return this.raw().transaction(() => {
      const app = this.requireApp(applicationId);
      const target = this.store().getTarget(applicationId, nodeId);
      if (!target) throw new GitOpsTransitionError('target not found');
      const snapshots = mutate(target, app);
      // Stamped for every target mutation, not just the observations that are
      // projected from it. That is what makes an observation stop being the
      // latest thing that happened: a deploy, withdraw or tombstone after it
      // overwrites the stage, and the projection falls back to the pointers.
      // Set after `mutate` so a transition can still snapshot the prior value.
      //
      // Safe to stamp unconditionally only because a Blueprint target receives
      // Blueprint transitions and nothing else, so every write that lands here
      // genuinely answers the observation it replaces. The deploy, health and
      // recovery producers all resolve their application through
      // `getLiveDirectApplication`, which filters `target_mode = 'direct'` and
      // can never return a Blueprint one. A producer that reached a Blueprint
      // target by some other route would silently erase a drift the reconciler
      // will not re-record, because it only records an observation when the
      // deployment status moves.
      if (!(options.keepStandingDecision && isStandingBlueprintDecision(target.latest_stage))) {
        target.latest_stage = stage;
      }
      target.updated_at = envelope.at;
      this.store().upsertTarget(target);
      const historyId = this.history(app, envelope, {
        nodeId,
        stage,
        outcome,
        generationId,
        before: snapshots.before,
        after: snapshots.after,
        invocationObservedJson: options.invocationObservedJson ?? null,
      });
      return { historyIds: historyId ? [historyId] : [], replayed: !historyId };
    })();
  }

  /**
   * Append one history row for this application, scoped to a node when
   * `nodeId` is given. The dedupe target follows that scope, so an
   * application-wide row and a per-node row of the same stage and operation do
   * not collide on the dedupe index.
   */
  private history(
    app: GitOpsApplicationRow,
    envelope: EventEnvelope,
    fields: {
      stage: GitOpsHistoryStage;
      outcome: HistoryOutcome;
      before: Record<string, unknown>;
      after: Record<string, unknown>;
      nodeId?: number;
      generationId?: string | null;
      artifactSetId?: string | null;
      sourceAcceptanceRef?: string | null;
      placementApprovalRef?: string | null;
      rolloutAuthorizationRef?: string | null;
      rolloutGenerationId?: string | null;
      commitSha?: string | null;
      invocationObservedJson?: string | null;
    },
  ): string | null {
    const nodeId = fields.nodeId ?? null;
    return insertHistory(this.raw(), {
      application: app,
      nodeId,
      dedupeTarget: nodeId === null ? 'app' : `node:${nodeId}`,
      operationId: envelope.operationId,
      stage: fields.stage,
      outcome: fields.outcome,
      trigger: envelope.trigger,
      actor: envelope.actor,
      before: fields.before,
      after: fields.after,
      generationId: fields.generationId,
      artifactSetId: fields.artifactSetId,
      sourceAcceptanceRef: fields.sourceAcceptanceRef,
      placementApprovalRef: fields.placementApprovalRef,
      rolloutAuthorizationRef: fields.rolloutAuthorizationRef,
      rolloutGenerationId: fields.rolloutGenerationId,
      commitSha: fields.commitSha,
      invocationObservedJson: fields.invocationObservedJson,
      at: envelope.at,
    });
  }

  private requireMatchingFetch(app: GitOpsApplicationRow, envelope: EventEnvelope): void {
    const live = app.active_operation_stage === 'fetch_started'
      && (!app.active_operation_id || app.active_operation_id === envelope.operationId);
    const interrupted = app.interruption_stage === 'fetch_started'
      && (!app.interruption_operation_id || app.interruption_operation_id === envelope.operationId);
    if (!live && !interrupted) throw new GitOpsTransitionError('no matching fetch operation');
  }

  private requireApp(applicationId: string): GitOpsApplicationRow {
    const app = this.store().getApplication(applicationId);
    if (!app) throw new GitOpsTransitionError('application not found');
    return app;
  }

  private requireOwnedGeneration(applicationId: string, generationId: string): GitOpsGenerationRow {
    const generation = this.store().getGeneration(generationId);
    if (!generation || generation.application_id !== applicationId) {
      throw new GitOpsTransitionError('generation is not owned by this application');
    }
    return generation;
  }

  private clearActive(app: GitOpsApplicationRow): void {
    app.active_operation_id = null;
    app.active_operation_stage = null;
    app.active_operation_at = null;
    app.active_generation_id = null;
  }

  private clearInterruption(app: GitOpsApplicationRow, stage: GitOpsApplicationRow['interruption_stage']): void {
    if (app.interruption_stage !== stage) return;
    app.interruption_stage = null;
    app.interruption_at = null;
    app.interruption_operation_id = null;
    app.interruption_generation_id = null;
  }

  /**
   * Bring a tombstoned placement back into the fleet.
   *
   * A revival is a placement, not evidence the abandoned restore resolved, so a
   * claim that may have moved the target survives it and the application hold is
   * re-derived from that claim: without this the target would report a failed
   * recovery the application does not, and the repair gate would be the only
   * thing still answering for it. A claim that moved nothing is retired here,
   * because it holds nothing and would otherwise mask the placement's own status
   * through the redeploy. Both revival paths share this, so they cannot drift.
   */
  private reviveTarget(
    target: GitOpsTargetCurrentRow,
    applicationId: string,
    envelope: EventEnvelope,
  ): void {
    target.target_status = 'active';
    this.retireNonMovingRecoveryClaim(target, applicationId, envelope);
    if (recoveryClaimMoved(target)) {
      this.withApplication(applicationId, envelope, (app) => {
        this.deriveApplicationRecovery(app, envelope.at, [target]);
      });
    }
  }

  /**
   * Hand the active-operation marker back to a restore that is still moving.
   *
   * A deploy, withdrawal or acknowledgement clears the marker of the operation
   * it terminates. When a restore was opened beside that operation, it has no
   * marker of its own (its open leaves another stage's marker alone), so the
   * terminal would leave the target `restoring` with nothing for boot to select
   * and reclassify after a crash. The marker written here is the same shape the
   * restore's own open writes; the operation id is deliberately absent, because
   * the restore's original operation is not the one reporting, and every
   * identity check treats a missing id as unclaimed rather than as a match.
   */
  private markInFlightRestore(target: GitOpsTargetCurrentRow, at: number): void {
    if (!targetRestoreInFlight(target)) return;
    if (target.active_operation_stage !== null) return;
    target.active_operation_stage = 'recovery_started';
    target.active_operation_at = at;
    target.active_generation_id = target.recovery_generation_id;
    target.active_operation_id = null;
    target.active_intent_revision_id = null;
    target.active_rollout_candidate_id = null;
  }

  /**
   * Release the in-flight operation, identity included.
   *
   * The identity columns go with the stage. Leaving them behind lets a later
   * start that sets only the stage resurrect a superseded intent as though it
   * were live, which is how an acknowledgement for work nobody asked for gets
   * accepted.
   */
  private clearTargetActive(target: GitOpsTargetCurrentRow): void {
    target.active_operation_id = null;
    target.active_operation_stage = null;
    target.active_operation_at = null;
    target.active_generation_id = null;
    target.active_intent_revision_id = null;
    target.active_rollout_candidate_id = null;
  }

  /**
   * Retire a target's recovery claim on evidence that the target is consistent.
   *
   * For success evidence only: an acknowledgement or a bind means the workload is
   * a generation that was applied after the failed restore, so the fault it
   * described is stale and can go. The rollback binding
   * (`recovery_generation_id`) stays: it still names the generation a later
   * rollback would restore.
   *
   * The application hold this target may have been the only claimant for is
   * re-derived here: without it, clearing the claim would strand a hold that no
   * target answers for.
   *
   * A restore still in flight is left completely alone. Its phase, ref and
   * active-operation marker belong to the operation that is running, and
   * clearing them would erase work that has not reported an outcome yet.
   */
  private retireRecoveryClaimOnSuccess(
    target: GitOpsTargetCurrentRow,
    applicationId: string,
    envelope: EventEnvelope,
  ): void {
    if (targetRestoreInFlight(target)) return;
    if (recoveryFailureClaimClass(target) === null && target.recovery_phase !== 'failed') return;
    this.clearRecoveryClaim(target, applicationId, envelope);
  }

  /**
   * Retire a recovery claim a later failure makes irrelevant.
   *
   * Only a claim that moved nothing: a `pre_mutation` refusal never touched the
   * target, so a deploy or withdraw failure arriving after it is the standing
   * fault on this row and the refusal adds nothing. A claim that may have moved
   * the target is never retired by a failure. The failure proves that a deploy
   * or withdrawal went wrong, which says nothing about whether the half-restored
   * files are consistent, and the single shared failure slot cannot hold both
   * facts. The claim keeps its own class in `recovery_failure_class` and stays
   * the target's runtime failure (the recovery slot outranks the shared slot in
   * the projection), so the newer failure is recorded as history and the moved
   * claim still holds the application and blocks automated work.
   *
   * Retiring the claim re-derives the application hold, so a refusal that was
   * the last claimant cannot strand a hold nothing answers for.
   */
  private retireNonMovingRecoveryClaim(
    target: GitOpsTargetCurrentRow,
    applicationId: string,
    envelope: EventEnvelope,
  ): void {
    if (!recoveryClaimRetirable(target)) return;
    this.clearRecoveryClaim(target, applicationId, envelope);
  }

  /**
   * Drop the recovery slot and whatever the shared failure slot was describing
   * on its behalf.
   */
  private clearRecoveryClaim(
    target: GitOpsTargetCurrentRow,
    applicationId: string,
    envelope: EventEnvelope,
  ): void {
    target.recovery_phase = null;
    target.recovery_ref = null;
    target.recovery_failure_class = null;
    target.recovery_failure_at = null;
    if (target.failure_stage === 'recovery') {
      target.failure_stage = null;
      target.failure_class = null;
      target.failure_at = null;
    }
    this.clearApplicationRecoveryWhenNoTargetFails(applicationId, target.node_id, envelope);
  }

  /**
   * Retire an interruption once its stage has reached a real outcome.
   *
   * Identity goes with it, for the same reason as above: an interruption that
   * outlives its resolution keeps matching, so a late terminal for the
   * interrupted request is still accepted after two later ones have succeeded.
   */
  private clearTargetInterruption(
    target: GitOpsTargetCurrentRow,
    stage: GitOpsTargetCurrentRow['interruption_stage'],
  ): void {
    if (target.interruption_stage !== stage) return;
    target.interruption_stage = null;
    target.interruption_at = null;
    target.interruption_operation_id = null;
    target.interruption_generation_id = null;
    target.interruption_intent_revision_id = null;
    target.interruption_rollout_candidate_id = null;
  }

  private clearAppFailure(app: GitOpsApplicationRow, stages: Array<NonNullable<GitOpsApplicationRow['failure_stage']>>): void {
    if (!app.failure_stage || !stages.includes(app.failure_stage)) return;
    app.failure_stage = null;
    app.failure_class = null;
    app.failure_at = null;
  }

  private forEachLiveDirectTarget(app: GitOpsApplicationRow, fn: (target: GitOpsTargetCurrentRow) => void): void {
    if (app.target_mode !== 'direct') return;
    for (const target of this.store().listTargets(app.id)) {
      if (target.target_status !== 'active') continue;
      fn(target);
    }
  }

  /**
   * Persist the mutable half of an application row.
   *
   * Every column a transition is allowed to change is written here. The mutator
   * callback receives the whole row, so a column missing from this UPDATE would
   * compile, appear in the history snapshot, and then be silently dropped at
   * commit. Only identity and provenance are excluded, because they are fixed
   * at insert: id, lifecycle_key, target_mode, stack_name, blueprint_id,
   * created_at. Binding transitions change target_mode, stack_name,
   * blueprint_id, and configured_source_stack_name only through the guarded
   * store UPDATE. Ordinary pointer writes must not become a second
   * target-mode mutation path.
   */
  private writeApplication(app: GitOpsApplicationRow): void {
    this.raw().prepare(
      `UPDATE gitops_applications SET
        lifecycle_status=?, configured_repo_url=?, repo_identity_json=?, configured_ref=?,
        compose_paths_json=?, context_dir=?, sync_env=?, env_path=?,
        materialization_fingerprint=?, desired_commit_sha=?, fetched_commit_sha=?,
        fetched_resolved_ref_kind=?, candidate_generation_id=?, accepted_generation_id=?, candidate_plan_blocked=?,
        review_required=?, review_block_reason=?, artifact_set_id=?, latest_artifact_set_id=?,
        intent_revision_id=?, rollout_candidate_id=?, rollout_generation_id=?,
        source_acceptance_ref=?, placement_approval_ref=?, rollout_authorization_ref=?,
        legacy_combined_approval_ref=?, preflight_fingerprint=?, latest_preflight_evidence_json=?,
        latest_operation_id=?, active_operation_id=?,
        active_operation_stage=?, active_operation_at=?, active_generation_id=?,
        pause_at=?, pause_reason=?, pause_origin=?, source_suspended_reason=?,
        source_policy=?, placement_policy=?, rollout_authorization_policy=?,
        placement_policy_refusal_reason=?, placement_policy_refused_at=?,
        poll_interval_secs=?, next_poll_at=?, attempt_seq=?, partial_json=?,
        failure_stage=?, failure_class=?, failure_at=?, retry_at=?, retry_count=?,
        suspended_at=?, recovery_ref=?, recovery_phase=?,
        interruption_stage=?, interruption_at=?, interruption_operation_id=?,
        interruption_generation_id=?, evidence_fresh_at=?, evidence_limitations_json=?, updated_at=?
       WHERE id=?`,
    ).run(
      app.lifecycle_status, app.configured_repo_url, app.repo_identity_json, app.configured_ref,
      app.compose_paths_json, app.context_dir, app.sync_env, app.env_path,
      app.materialization_fingerprint, app.desired_commit_sha, app.fetched_commit_sha,
      app.fetched_resolved_ref_kind, app.candidate_generation_id, app.accepted_generation_id, app.candidate_plan_blocked,
      app.review_required, app.review_block_reason, app.artifact_set_id, app.latest_artifact_set_id,
      app.intent_revision_id, app.rollout_candidate_id, app.rollout_generation_id,
      app.source_acceptance_ref, app.placement_approval_ref, app.rollout_authorization_ref,
      app.legacy_combined_approval_ref, app.preflight_fingerprint, app.latest_preflight_evidence_json,
      app.latest_operation_id, app.active_operation_id,
      app.active_operation_stage, app.active_operation_at, app.active_generation_id,
      app.pause_at, app.pause_reason, app.pause_origin, app.source_suspended_reason,
      app.source_policy, app.placement_policy, app.rollout_authorization_policy,
      app.placement_policy_refusal_reason, app.placement_policy_refused_at,
      app.poll_interval_secs, app.next_poll_at, app.attempt_seq, app.partial_json,
      app.failure_stage, app.failure_class, app.failure_at, app.retry_at, app.retry_count,
      app.suspended_at, app.recovery_ref, app.recovery_phase,
      app.interruption_stage, app.interruption_at, app.interruption_operation_id,
      app.interruption_generation_id, app.evidence_fresh_at, app.evidence_limitations_json,
      app.updated_at, app.id,
    );
  }
}

function snapshotApp(app: GitOpsApplicationRow): Record<string, unknown> {
  return {
    lifecycleStatus: app.lifecycle_status,
    desiredCommitSha: app.desired_commit_sha,
    fetchedCommitSha: app.fetched_commit_sha,
    candidateGenerationId: app.candidate_generation_id,
    acceptedGenerationId: app.accepted_generation_id,
    artifactSetId: app.artifact_set_id,
    latestArtifactSetId: app.latest_artifact_set_id,
    sourceAcceptanceRef: app.source_acceptance_ref,
    // The two pointers an authority change moves. Arming a policy again
    // withdraws what that policy decided, and a row that recorded the policy
    // changing without recording the authority it took with it could not tell
    // that apart from a policy edit that left the approval alone.
    placementApprovalRef: app.placement_approval_ref,
    rolloutAuthorizationRef: app.rollout_authorization_ref,
    activeOperationStage: app.active_operation_stage,
    failureStage: app.failure_stage,
    // The three authority policies, and the recorded bounded-auto refusal.
    //
    // Without these a policy change wrote a history row with no before and no
    // after for the one thing it changed, so the audit trail said a policy
    // changed without recording which way. The refusal belongs with them because
    // it is cleared by two of the same transitions, and a reader asking why a
    // reason went away needs the policy that produced it on the same row.
    sourcePolicy: app.source_policy,
    placementPolicy: app.placement_policy,
    rolloutAuthorizationPolicy: app.rollout_authorization_policy,
    placementPolicyRefusalReason: app.placement_policy_refusal_reason,
  };
}
