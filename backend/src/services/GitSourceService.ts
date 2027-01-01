import { promises as fsPromises, existsSync, readFileSync } from 'fs';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import YAML from 'yaml';
import { CryptoService } from './CryptoService';
import { DatabaseService, type StackGitSource, type GitSourceAuthType, type GitSourceAppliedSpec } from './DatabaseService';
import { FileSystemService } from './FileSystemService';
import { StackFileRootsService } from './StackFileRootsService';
import { ComposeService } from './ComposeService';
import { StackOpLockService } from './StackOpLockService';
import { HealthGateService } from './HealthGateService';
import { NodeRegistry } from './NodeRegistry';
import { assertPolicyGateAllows, buildSystemPolicyGateOptions, evaluatedDeployCandidateVerification, triggerPostDeployScan } from '../helpers/policyGate';
import type { DeployInvocationContext } from './network/missingExternalNetworksError';
import { invalidateNodeCaches } from '../helpers/cacheInvalidation';
import { isDebugEnabled } from '../utils/debug';
import { redactSensitiveText, sanitizeForLog } from '../utils/safeLog';
import { isPathWithinBase, isValidRelativeStackPath } from '../utils/validation';
import { gitSourceLocalComposeFiles, PRIMARY_COMPOSE_FILENAME } from '../utils/gitComposeFiles';
import { ComposeInputDiscoveryService, type ContextCopyPlan, type ServiceFileKey } from './ComposeInputDiscoveryService';
import { GitProjectManifestService, PromoteGenerationError } from './GitProjectManifestService';
import { GitChangePlanService } from './GitChangePlanService';
import { DriftLedgerService } from './DriftLedgerService';
import { StackUpdateRecoveryService } from './StackUpdateRecoveryService';
import { authoredComposeFileArgs, authoredComposeEnvFileArgs, candidateValidationEnvFileArgs } from '../utils/authoredComposeArgs';
import { buildCandidateComposeInvocation } from '../utils/candidateComposeInvocation';
import type { ComposeInputEntry, GitProjectManifest, GitSourceManifestState, InventoryResult, ManifestSummary, RefusalInfo } from '../types/gitProjectManifest';
import type { GitChangePlan, PublicGitChangePlan, GitChangePlanCounts, PublicGitChangePlanOperation } from '../types/gitChangePlan';
import { GIT_CHANGE_PLAN_SCHEMA_VERSION } from '../types/gitChangePlan';
import type { GitSourceErrorCode } from '../types/gitSourceErrorCode';
import type { NotificationCategory } from './NotificationService';
import { classifyGitFailure, isTransportFailure, type TransportFailureReason } from './git/errors';
import type { RefKind, SshDeployKeyAuth } from './git/types';
import { nativeGitTransport, verifyFastForward } from './git/nativeGitTransport';
import { fingerprintFromKnownHostsLine } from './git/sshTrust';
import { validateCaBundlePem } from './git/caBundle';
import { GitOpsStore } from './gitops/store';
import { GitProviderWebhookStore } from './gitops/providerWebhooks/store';
import { isDeployDispatchedPayload, type GitOpsHistoryCursor } from './gitops/history';
import { projectApplication } from './gitops/derive';
import { outcomeFromSourceFacet, parseReconcileResultPayload, type ReconcileOutcome, type ReconcileResult } from './gitops/outcomes';
import {
    acceptanceAuthorityForWebhook,
    coalesceKey,
    deliveryKey,
    isAutomatedReconcileTrigger,
    type ReconcileRequest,
    type ReconcileTrigger,
} from './gitops/triggers';
import { classifyFailure, effectivePollIntervalSecs } from './gitops/backoff';
import { checkStatefulWithdrawal, holdForStatefulReview } from './gitops/statefulGuard';
import { gitOpsAttemptNotificationKey, gitOpsCandidateState, type GitOpsCandidateIdentity } from './gitops/notifications';
import { BlueprintTargetAdapter, buildAcceptedGeneration, type AcceptedGeneration, type DispatchContext, type DispatchResult } from './gitops/handoff';
import {
    GitOpsTransitions,
    GitOpsTransitionError,
    type EventEnvelope,
    type ReconcileDeliveryIntent,
} from './gitops/transitions';
import { decodeGitOpsJson, encodeGitOpsJson, isRecord, GitOpsJsonError } from './gitops/json';
import { candidateContentFingerprint } from './gitops/fingerprint';
import type { CandidatePolicyEvaluation } from './PolicyEnforcement';
import type { AllowedPolicyEvidence } from './allowedPolicyEvidence';
import {
    buildCreateCheckpointRow,
    buildDirectApplicationRow,
    buildGenerationRow,
    directSourceIdentity,
    newGitOpsId,
    stackManagedRoot,
} from './gitops/directApplication';
import type { GitOpsApplicationRow, GitOpsGenerationRow, GitOpsHistoryRow, SourcePolicy } from './gitops/types';
import type { ProjectPlatforms } from './candidateImage';
// Re-exported here because the route layer and legacy-boolean compatibility
// matrix consume it through this module; the definition lives with the row
// type in gitops/types.ts so the storage and service layers cannot drift.
export type { SourcePolicy } from './gitops/types';
import { appliedRelPathFor, candidateRelPathForSha, deleteStagingMarker, readStagingMarker, validateCandidateRelPath, writeStagingMarker } from './gitops/createStagingMarker';
import {
    probeStaleArtifactEvidence,
    recordObservedRuntimeArtifactForDeploy,
    resolveAndRecordArtifactSet,
} from './gitops/artifactResolve';
import { recordObservedInvocationForDeploy } from './gitops/invocationObserve';
import {
    encodePreflightEvidenceJson,
    isPreflightBlocked,
    isRegistryPreflightTransient,
    registryPreflightBlockReason,
} from './gitops/preflight';
import { evaluateRegistryReadiness } from './gitops/registryReadiness';
import { cleanupUnclaimedManagedRoot, removeOperationOwnedPaths } from './gitops/createCleanup';
import { managedAreaBase } from './gitops/managedPaths';
import { getRegistryDeliveryContext, getRegistryDeliveryLockContext } from '../helpers/registryDeliveryContext';
import { copyPreparedPayloadDirectory } from '../helpers/registryDeliveryMaterialize';
import { ownEnvFiles } from '../helpers/ownEnvFiles';
import { RepoTree } from '../helpers/repoTree';
import { runDockerCompose as spawnDockerCompose } from '../helpers/dockerComposeRunner';
import { gitProjectReads, hostFileFailure, UNREAD_PROJECT, type ProjectReads } from '../helpers/gitComposeOutput';
import { prepareComposeAdmission, type FsWorkLeaseLike } from '../helpers/composeArgvFence';
import { getErrorMessage } from '../utils/errors';
import {
    assertComposeInputsWithinExpansionLimits,
    assertComposeSourceWithinExpansionLimits,
    ComposeExpansionRefusal,
} from '../helpers/composeExpansionGuard';
import {
    capabilityUnderstatesEncryption,
    classifyInventoryEncryption,
    buildSecretCapability,
    parseSecretCapabilityFromJson,
    syncEnvInputEntry,
} from './gitops/sops/capability';
import { getEncryptedSourcePolicy } from './gitops/sops/identityStore';
import {
    buildGitOpsDecryptOverlay,
    destroyGitOpsOverlay,
    manifestInputsNeedOverlay,
    sopsInputsFromCapability,
} from './gitops/sops/prepareOverlay';
import { newOverlayOperationId } from './gitops/sops/overlay';
import { SopsDecryptError } from './gitops/sops/decode';
import type { SecretCapability } from './gitops/sops/types';

/**
 * GitSourceService - fetch compose files from a Git repository and apply
 * them to local stacks. Tokens are encrypted via CryptoService. Shallow
 * single-branch clones land in a per-fetch temp dir and are cleaned up
 * in a `finally` block. A startup sweep removes any leftover temp dirs
 * older than 1 hour in case a previous process crashed.
 */

// ─── Types ───────────────────────────────────────────────────────────────────

// The runtime list and the type share one source in a leaf module, so a new
// code cannot be added without reaching every runtime consumer (the status
// map and the closed-set guard in utils/gitSourceHttp.ts), and the list is
// never read through a module cycle.
export { GIT_SOURCE_ERROR_CODE_VALUES, type GitSourceErrorCode } from '../types/gitSourceErrorCode';

export type SourceRevalidationResult =
    | { status: 'reuse'; generation: GitOpsGenerationRow }
    | { status: 'replaced'; generation: GitOpsGenerationRow }
    | { status: 'refuse'; reason: string };

/** Content digest recorded at insertGeneration. Missing means auto-accept must refuse. */
function storedCandidateContentSha256(raw: string | null): string | null {
    if (!raw) return null;
    let decoded: unknown;
    try {
        decoded = decodeGitOpsJson(raw);
    } catch {
        return null;
    }
    if (!isRecord(decoded) || typeof decoded.candidateContentSha256 !== 'string') return null;
    return decoded.candidateContentSha256;
}

/**
 * The decision half of a stored security-policy evidence column, for the reuse
 * comparison.
 *
 * Compared as a projection rather than as raw text, so the comparison is about
 * the decision rather than its encoding. The applications are part of it, which
 * is the point: an acceptance on unproven evidence and a clean one share a
 * status and a policy id, so a verdict-only comparison would reuse the
 * generation recorded for one of them when the other is re-polled, leaving the
 * attribution column describing a decision this poll did not reach.
 *
 * The records are part of it too, because the applications alone cannot tell a
 * clean acceptance from one made on partial evidence: partial evidence has no
 * application (no setting governs it), so a partial-only allow and a clean allow
 * would otherwise compare equal and the older clean record would be reused for
 * a candidate it no longer describes. Only the records that are not `current`
 * are compared, and only by source, state and target. Collection time, digest
 * and reason text are left out on purpose: a re-run that rescans an unchanged
 * candidate changes them, and treating that as a different decision would mint
 * a generation per poll.
 *
 * The application and record lists are sorted before they are compared, because
 * the order the evaluator happens to produce is not part of the decision. Two
 * polls that reach the same set of rules in a different order describe the same
 * outcome, and treating them as different would mint a replacement generation
 * for it.
 *
 * The evidence fields are normalized for a column written before they existed,
 * so the first poll after an upgrade reuses its generation rather than minting a
 * replacement for every existing source on an unchanged verdict. An absent list
 * normalizes to empty and an absent outcome to `allow`, which is what
 * `mostRestrictiveOutcome` returns for no applications at all, so a legacy clean
 * acceptance and a freshly recorded one compare equal. That cannot hide a change:
 * any outcome other than `allow`, any rule that acted, or any record that is not
 * `current` differs from the defaults and replaces the row. An unparseable or absent column yields null,
 * which never matches, so auto-accept re-evaluates and writes a fresh row instead
 * of reusing an unreadable one.
 */
function securityPolicyDecision(raw: string | null): string | null {
    if (!raw) return null;
    let decoded: unknown;
    try {
        decoded = decodeGitOpsJson(raw);
    } catch {
        return null;
    }
    if (!isRecord(decoded)) return null;
    const applications = Array.isArray(decoded.evidenceApplications) ? decoded.evidenceApplications : [];
    const byContent = (a: unknown, b: unknown): number => JSON.stringify(a).localeCompare(JSON.stringify(b));
    const ordered = [...applications].sort(byContent);
    // A present-but-malformed list is unreadable, not empty: it must never compare
    // equal to a clean decision, so it takes the same null path as bad JSON.
    if (decoded.evidenceRecords !== undefined && decoded.evidenceRecords !== null && !Array.isArray(decoded.evidenceRecords)) return null;
    const records: unknown[] = Array.isArray(decoded.evidenceRecords) ? decoded.evidenceRecords : [];
    if (!records.every(isRecord)) return null;
    const unproven = records
        .filter((r) => r.state !== 'current')
        .map((r) => ({ source: r.source ?? null, state: r.state ?? null, target: r.target ?? null }))
        .sort(byContent);
    return JSON.stringify({
        status: decoded.status ?? null,
        policyId: decoded.policyId ?? null,
        evidenceOutcome: decoded.evidenceOutcome ?? 'allow',
        evidenceApplications: ordered,
        evidenceRecords: unproven,
    });
}

function candidateContentSha256FromDisk(
    stackName: string,
    candidateRelPath: string,
    composePaths: readonly string[],
): string | null {
    const localFiles = gitSourceLocalComposeFiles([...composePaths]);
    const candidateAbs = path.resolve(stackManagedRoot(stackName), candidateRelPath);
    const parts: Array<{ path: string; content: Buffer }> = [];
    for (const local of localFiles) {
        // Inline containment at the read sink. CodeQL does not credit the
        // wrapped isPathWithinBase helper, so resolve against the candidate
        // dir and check startsWith right here.
        const abs = path.resolve(candidateAbs, local.replace(/\\/g, '/'));
        if (!abs.startsWith(candidateAbs + path.sep)) return null;
        try {
            parts.push({ path: local, content: readFileSync(abs) });
        } catch {
            return null;
        }
    }
    return candidateContentFingerprint(parts);
}

function composeInputsForCandidate(
    stackName: string,
    candidateRelPath: string,
    composePaths: readonly string[],
): { composeFileOrder: string[]; candidateContentSha256?: string } {
    const composeFileOrder = [...composePaths];
    const candidateContentSha256 = candidateContentSha256FromDisk(stackName, candidateRelPath, composePaths);
    return candidateContentSha256
        ? { composeFileOrder, candidateContentSha256 }
        : { composeFileOrder };
}

/**
 * A Blueprint fetch that still resolves to the generation this application
 * already accepted. A Direct pull with no live candidate always stages a new
 * generation, because an already-accepted generation cannot be accepted again.
 *
 * The candidate pointer must be null. A lookup that fails is not absence, and
 * a generation owned by another application is not this acceptance. The stored
 * compose-file digest has to equal the digest of the compose files this fetch
 * just wrote. A missing digest does not match.
 */
function acceptedBlueprintGenerationMatches(args: {
    app: GitOpsApplicationRow;
    accepted: GitOpsGenerationRow | undefined;
    commitSha: string;
    fingerprint: string;
    planBlocked: boolean;
    freshDigest: string | null;
}): boolean {
    const accepted = args.accepted;
    if (args.app.target_mode !== 'blueprint' || args.app.candidate_generation_id !== null) return false;
    if (!accepted || accepted.application_id !== args.app.id) return false;
    if (accepted.commit_sha !== args.commitSha) return false;
    if (accepted.materialization_fingerprint !== args.fingerprint) return false;
    if (accepted.materialization_fingerprint !== args.app.materialization_fingerprint) return false;
    if (accepted.plan_blocked !== (args.planBlocked ? 1 : 0)) return false;
    const stored = storedCandidateContentSha256(accepted.compose_inputs_json);
    return stored !== null && stored === args.freshDigest;
}

/**
 * Map a SOPS decrypt failure to its Git-source error code. Used by the fetch,
 * apply, and reconcile failure paths so all three record and classify the same
 * way: a decrypt failure is operator action, never a transient git fault.
 */
export function asGitSourceFailure(failure: unknown): unknown {
    return failure instanceof SopsDecryptError
        ? new GitSourceError('SOPS_DECRYPT_FAILED', failure.message)
        : failure;
}

export class GitSourceError extends Error {
    constructor(
        public code: GitSourceErrorCode,
        message: string,
        public extras?: {
            plan?: PublicGitChangePlan;
            planFingerprint?: string;
            /**
             * The raw structured reason from the native transport failure,
             * kept alongside the sanitized `code`/`message` operators see.
             * Consumed by GitOps retry/backoff classification, which needs
             * more than the public error code to tell a transient network
             * condition from a permanent configuration one.
             */
            transportReason?: TransportFailureReason;
        },
    ) {
        super(message);
        this.name = 'GitSourceError';
    }
}

/**
 * Merge the synthesized sync-env entry into the discovery inventory with a
 * one-entry-per-path invariant: the synced stack-root .env owns the path, so
 * any discovery entry for it is dropped. The discovery guard already marks the
 * repo's interpolation .env unmanaged when syncEnv is on; this dedupe enforces
 * the invariant regardless of which branch produced the entries.
 */
function mergeSyncEnvEntry(inputs: ComposeInputEntry[], syncEntry: ComposeInputEntry | null): ComposeInputEntry[] {
    if (!syncEntry) return inputs;
    return [...inputs.filter((i) => i.materializedPath !== syncEntry.materializedPath), syncEntry];
}

const STALE_SECRET_CAPABILITY_MESSAGE =
    'The staged candidate does not record the age recipients for its encrypted files. Pull the source again before applying.';

/** A single compose file fetched from a repo, keyed by its repo-relative path. */
export interface ComposeFile {
    path: string;
    content: string;
}

export interface FetchParams {
    repoUrl: string;
    branch: string;
    composePaths: string[];
    envPath?: string | null;
    token?: string | null;
    sshAuth?: SshDeployKeyAuth | null;
    caBundlePem?: string | null;
    timeoutMs?: number;
    /**
     * Runs inside the clone lifecycle (before the temp dir is removed) so the
     * caller can discover and stage the complete project from the checkout.
     * Used by the pull/create paths for complete-project materialization.
     */
    onClone?: (cloneDir: string, commitSha: string, envContent: string | null) => Promise<unknown>;
    /**
     * True when this source has fetched successfully before. Turns a ref that
     * now fails to resolve into REF_DELETED (removed or force-pushed) instead
     * of a plain REF_NOT_FOUND, which would read as a mis-typed ref.
     */
    hasPriorHistory?: boolean;
    /**
     * The commit and resolved namespace from the last successful fetch. Used to
     * detect force-pushes and ref-kind changes when the symbolic ref still exists.
     */
    priorIdentity?: { commitSha: string; kind: RefKind };
}

export interface FetchResult {
    composeFiles: ComposeFile[];
    envContent: string | null;
    commitSha: string;
    /**
     * The namespace the configured ref resolved through. Recorded wherever the
     * commit is persisted so "tag v1 -> <sha>" and "branch v1 -> <sha>" stay
     * distinguishable in revision state.
     */
    resolvedRefKind: RefKind;
    /**
     * Non-fatal issues detected during the fetch (e.g. the repo uses
     * submodules that are not cloned). The stack is still usable but the
     * UI should surface these so the user is not surprised later.
     */
    warnings: string[];
    /** Set when an onClone hook ran (complete-project materialization). */
    materialization?: MaterializationResult | null;
}

/** Result of discovery + candidate staging inside the clone lifecycle. */
export interface MaterializationResult {
    inventory: InventoryResult;
    contextCopyPlans: ContextCopyPlan[];
    candidateRelPath: string;
    validation: { ok: boolean; error?: string };
    secretCapability: SecretCapability;
}

export interface UpsertInput {
    stackName: string;
    repoUrl: string;
    branch: string;
    composePaths: string[];
    contextDir: string | null;
    syncEnv: boolean;
    envPath: string | null;
    authType: GitSourceAuthType;
    token?: string | null;  // undefined = keep existing, '' = clear, non-empty = replace
    deployKey?: string | null;
    sshKnownHostsEntry?: string | null;
    sshHostKeyFingerprint?: string | null;
    caBundle?: string | null;  // undefined = keep existing, '' = clear, non-empty = replace
    removeCaBundle?: boolean;  // explicit user-initiated revocation; overrides caBundle omission
    autoApplyOnWebhook: boolean;
    autoDeployOnApply: boolean;
    sourcePolicy?: SourcePolicy;  // explicit tri-state policy; wins over the boolean
    auditContext?: {
        username: string;
        method: string;
        path: string;
        ipAddress: string;
    };
}

export interface CreateStackFromGitInput {
    stackName: string;
    repoUrl: string;
    branch: string;
    composePaths: string[];
    contextDir: string | null;
    syncEnv: boolean;
    envPath: string | null;
    authType: GitSourceAuthType;
    token: string | null;
    deployKey?: string | null;
    sshKnownHostsEntry?: string | null;
    sshHostKeyFingerprint?: string | null;
    caBundle?: string | null;
    autoApplyOnWebhook: boolean;
    autoDeployOnApply: boolean;
    /** Explicit tri-state policy; wins over the boolean (create defaults to review without one). */
    sourcePolicy?: SourcePolicy;
    auditContext?: {
        username: string;
        method: string;
        path: string;
        ipAddress: string;
    };
}

export interface CreateStackFromGitResult {
    source: PublicGitSource;
    commitSha: string;
    envWritten: boolean;
    warnings: string[];
}

export interface PullResult {
    commitSha: string;
    validation: { ok: boolean; error?: string };
    /** Tolerated (non-actionable) refusals from complete-project discovery. */
    refusals: RefusalInfo[];
    /** Projection of the current managed-project manifest, when one exists. */
    manifestSummary: ManifestSummary | null;
    /** True when a validated candidate is staged and ready to apply. */
    candidateReady: boolean;
    /** Clone-time warnings (submodules present, for example). */
    warnings: string[];
    plan: PublicGitChangePlan | null;
    planFingerprint: string | null;
}

/**
 * The manual pull response: the legacy pull payload plus the normalized
 * reconciliation result the attempt settled (or an explicit `unknown`
 * fallback when the settlement write itself failed, so an unpersisted
 * outcome is never mistaken for a durable one).
 */
export type ManualPullResult = PullResult & { reconcile: ReconcileResult };

export interface PublicPendingPlanView {
    fingerprint: string;
    blocked: boolean;
    counts: GitChangePlanCounts;
    operations: PublicGitChangePlanOperation[];
}

export interface PublicGitSource {
    id: number;
    stack_name: string;
    repo_url: string;
    branch: string;
    compose_path: string;
    compose_paths: string[];
    context_dir: string | null;
    sync_env: boolean;
    env_path: string | null;
    auth_type: GitSourceAuthType;
    has_token: boolean;
    has_deploy_key: boolean;
    has_ca_bundle: boolean;
    ssh_host_key_fingerprint: string | null;
    /** The tri-state automation policy a source runs under. */
    source_policy: SourcePolicy;
    auto_apply_on_webhook: boolean;
    auto_deploy_on_apply: boolean;
    last_applied_commit_sha: string | null;
    pending_commit_sha: string | null;
    pending_fetched_at: number | null;
    created_at: number;
    updated_at: number;
    /** Managed-project manifest cache state (DB-only enum, see gitProjectManifest.ts). */
    manifest_state: GitSourceManifestState | null;
    pending_plan: PublicPendingPlanView | null;
    last_plan_fingerprint: string | null;
    last_plan_outcome: string | null;
}

export interface GitApplyOpts {
    deploy?: boolean;
    actor?: string;
    bypassPolicy?: boolean;
    planFingerprint?: string;
    /** Public apply requires a fingerprint. Webhook and internal callers pass false. */
    requirePlanFingerprint?: boolean;
    /** Drives configured_policy acceptance for automated webhook deliveries. */
    reconcileTrigger?: ReconcileTrigger;
    /**
     * Receives the policy decision when the deploy gate allows on evidence that
     * was not a clean pass, so the manual-apply response can carry it. A call that
     * joins another in-flight apply is not called; the audit row still records it.
     */
    onAllowed?: (allowed: AllowedPolicyEvidence) => void;
}

export type WebhookPullOptions = {
    trigger?: ReconcileTrigger;
    actor?: string;
};

type GitApplyResult = {
    /**
     * Always true on a non-throwing pipeline path (every failure throws);
     * kept for the public apply response shape, so dispatch's guard reads
     * as defense, not decay.
     */
    applied: boolean;
    deployed: boolean;
    deployError?: string;
    recoveryId?: string;
    /**
     * Set when the caller's post-promotion hook rejected and stopped the
     * pipeline before the deploy branch opened. Exclusive with the
     * deploy-arm fields (`deployError`, `gitopsOperationId`,
     * `deployGitopsOperationId`): nothing past the hook ran. `recoveryId`
     * still rides along; the promotion's rollback capture is independent of
     * the bind rejection.
     */
    bindRejected?: true;
    /**
     * Set when the dispatch's deploy-intent hook returned null: the intent
     * could not be durably recorded and read back, so the pipeline refused
     * to hand the stack to Compose rather than start a deploy no recovery
     * row could later link to the attempt. Exclusive with `deployError` and
     * the deploy id fields (Compose never ran); the promotion and the bind
     * both completed. Manual apply passes no intent hook and never sees
     * this arm.
     */
    deployIntentUnavailable?: true;
    /**
     * Set when registry preflight blocked the deploy branch after acceptance
     * and artifact resolution. Compose never ran; acceptance stays intact.
     */
    registryPreflightBlocked?: { reason: string; transient: boolean };
    /**
     * Canonical GitOps deploy operation id (ComposeService's beginGitOpsDeploy
     * identity), not this method's own apply/dispatch operation id. A string
     * means a tracked deploy succeeded; null means the deploy succeeded but
     * was untracked (no GitOps identity, or the tracking write failed); absent
     * means this result did not come from a completed deploy. On the
     * deploy-failed path the id is carried on `deployGitopsOperationId`
     * instead, since a thrown deploy never builds a success result.
     */
    gitopsOperationId?: string | null;
    /**
     * The failed deploy's canonical GitOps operation id when the deploy
     * branch ran and Compose threw after opening its GitOps operation.
     * Absent on every other arm, and on a failed deploy whose operation
     * was never opened (an untracked deploy).
     */
    deployGitopsOperationId?: string;
};

type WorkOutcome<T> =
    | { status: 'fulfilled'; value: T }
    | { status: 'rejected'; reason: unknown };

type SharedExecution<T> = WorkOutcome<T> & { result: ReconcileResult };

type LeaderCompletion<T> = {
    execution: SharedExecution<T>;
    settled: boolean;
};

/**
 * In-process executions keyed by a request-derived execution key: the
 * operation id each reservation minted, and the promise a later joiner awaits
 * instead of repeating the work.
 */
type InFlightMap<T> = Map<string, { operationId: string; promise: Promise<LeaderCompletion<T>> }>;

type ExecutionSubmission<T> =
    | { kind: 'executed'; execution: SharedExecution<T>; settled: boolean }
    | { kind: 'replayed'; result: ReconcileResult };

type WebhookPullResult = { status: 'success' | 'skipped' | 'error'; message: string };

// ─── Constants ───────────────────────────────────────────────────────────────

const TEMP_DIR_PREFIX = 'sencho-git-';
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const TEMP_DIR_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
const WEBHOOK_DEBOUNCE_MS = 10_000;

// Ceiling on the on-disk size of a single clone workspace before the fetch
// is killed. Enforced by a watchdog that stats the workspace during the
// clone (the native git transport streams the pack straight to disk, so
// unlike the previous HTTP client there is no byte counter to hook). Paired
// with MAX_REPO_FILE_BYTES and the timeout. Generous default; operators
// with a legitimately large monorepo can raise it via GITSOURCE_MAX_CLONE_BYTES.
const DEFAULT_MAX_CLONE_BYTES = 100 * 1024 * 1024; // 100 MB

// Per-file ceiling for the compose/env file read into memory after the clone.
// These files are KB-scale in practice; the clone byte cap bounds the total
// on-disk workspace, not any single file within it, so this guards the
// in-memory read against one outsized file inside an otherwise in-budget
// checkout.
const MAX_REPO_FILE_BYTES = 10 * 1024 * 1024; // 10 MB

function maxCloneBytes(): number {
    const raw = process.env.GITSOURCE_MAX_CLONE_BYTES;
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_CLONE_BYTES;
}

function formatBytes(bytes: number): string {
    if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${bytes} B`;
}

// ─── Credential scrubbing ────────────────────────────────────────────────────

/**
 * Remove any inline credentials and Authorization headers from an error
 * message before it lands in a log or an API response. Covers URL userinfo
 * (we never send a PAT in a URL, but be defensive), `Bearer`/`Basic` header
 * values, and JWT-shaped triples, because provider transport failures embed
 * all three. The `***` marker is what the dispatch tests assert on.
 */
function scrubCredentials(message: string): string {
    return message
        .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, 'https://***:***@')
        .replace(/bearer\s+[a-z0-9\-._~+/=]+/gi, 'Bearer ***')
        .replace(/basic\s+[a-z0-9+/=]+/gi, 'Basic ***')
        .replace(/[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}/gi, '***')
        .replace(/(authorization[:=]\s*)[^\s,;]+/gi, '$1***')
        .replace(/(token[:=]\s*)[^\s,;]+/gi, '$1***')
        .replace(/(password[:=]\s*)[^\s,;]+/gi, '$1***');
}

/**
 * The log-safe form of a thrown value: stack kept for debugging, inline
 * credentials removed. Git errors embed the fetch URL and provider
 * headers can appear in transport failure text, and a stack is written to
 * the server log before any settlement-time scrub reaches it. The main
 * dispatch-path throw sites log through here; sites that log a bare
 * message instead scrub it with scrubCredentials directly.
 */
function errorForLog(e: unknown): string {
    return scrubCredentials(e instanceof Error ? e.stack ?? e.message : String(e));
}

/**
 * Strip absolute DATA_DIR / candidate paths from compose validation stderr
 * before it reaches the API, so operators never see host layout details.
 * Only remove directory prefixes (root + separator), never a bare substring
 * that could corrupt a longer path (for example `data` inside `database`).
 */
function scrubInternalPaths(message: string, ...roots: Array<string | null | undefined>): string {
    let out = message;
    for (const root of roots) {
        if (!root) continue;
        for (const variant of new Set([root, root.replace(/\\/g, '/'), root.replace(/\//g, '\\')])) {
            if (!variant) continue;
            const prefixes =
                variant.endsWith('/') || variant.endsWith('\\')
                    ? [variant]
                    : [`${variant}/`, `${variant}\\`];
            for (const prefix of prefixes) {
                out = out.split(prefix).join('');
            }
        }
    }
    // Catch any remaining absolute .../git-managed/... path (temp dirs, other nodes).
    out = out.replace(/(?:[A-Za-z]:)?(?:\/|\\)[^\s"']*?(?:\/|\\)git-managed(?:\/|\\)[^\s"']*/gi, '[managed-path]');
    return out.replace(/\/{2,}/g, '/').replace(/\\{2,}/g, '\\').trim();
}

function publicComposeValidationError(
    stderr: string,
    exitCode: number,
    ...roots: Array<string | null | undefined>
): string {
    const text = stderr.trim() || `docker compose exited with code ${exitCode}`;
    return scrubCredentials(scrubInternalPaths(text, ...roots));
}

/**
 * Returned instead of Compose stderr whenever validation ran against an
 * overlay that holds decrypted inputs. The decrypted content is never
 * interpreted: Compose reads several of those files itself (env and label
 * files are parsed, not just passed through) and accepts representations a
 * second parser here would only reimplement badly (dotenv assignments,
 * quoted values, YAML-style colon assignments), while a value embedded in
 * free-form stderr cannot be stripped safely. Withholding the whole
 * diagnostic fails closed for every accepted format and every malformed one.
 */
export const WITHHELD_DECRYPTED_DIAGNOSTIC = 'Compose validation failed. The diagnostic was withheld because this candidate includes decrypted secret files.';

/**
 * `WITHHELD_DECRYPTED_DIAGNOSTIC` for a staged project that does not follow the
 * rules for compose files. A pull checks them before it decrypts anything, so
 * its message has the reason.
 */
export const WITHHELD_STAGED_REFUSAL = `${WITHHELD_DECRYPTED_DIAGNOSTIC} Pull the source again to see the reason.`;

/**
 * Extract just the hostname for log lines so we never echo a full
 * repo URL that could contain an inline credential. Falls back to
 * `unknown` for malformed URLs.
 */
export function repoHost(url: string): string {
    try {
        return new URL(url).host || 'unknown';
    } catch {
        return 'unknown';
    }
}

/**
 * Git LFS stores large files as small pointer stubs in the working tree.
 * The pointer is a short text file that always begins with this line.
 * The fetch does not resolve LFS, so if the compose or env file is
 * tracked through LFS we would silently write the pointer as content.
 * Detect this and refuse, with a clear error, before it ever lands on
 * disk.
 */
const LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/v';

export function isLfsPointer(content: string): boolean {
    // Pointer files are a few lines of ASCII, always starting with the
    // version header on the first line. Check just the leading bytes so
    // a very large plain file does not trigger a full scan.
    return content.slice(0, LFS_POINTER_PREFIX.length) === LFS_POINTER_PREFIX;
}

/**
 * Check whether the cloned tree references Git submodules. We do not
 * fetch submodule contents (clones run with --no-recurse-submodules), so
 * warn the caller that any paths inside submodule directories will be
 * empty at deploy time.
 */
function hasSubmodules(dir: string): boolean {
    const found = new RepoTree(dir).lookup('.gitmodules', { followLast: true });
    // One that is there but cannot be looked up still says the repository has them.
    if (found.kind !== 'found') return found.kind !== 'missing';
    return found.stat.isFile() && found.stat.size > 0;
}

async function readRepoFile(rootDir: string, relPath: string, label: string): Promise<string> {
    const safeRel = relPath.split('/').map(s => path.basename(s)).join('/');
    const tree = new RepoTree(rootDir);
    if (!tree.contains(safeRel)) {
        throw new GitSourceError('FILE_NOT_FOUND', `${label} ${relPath} resolves outside the repository.`);
    }
    const found = tree.lookup(safeRel, { followLast: false });
    switch (found.kind) {
        case 'missing':
            throw new GitSourceError('FILE_NOT_FOUND', `File not found in repository: ${relPath}`);
        case 'link':
            throw new GitSourceError('FILE_NOT_FOUND', `${label} cannot be a symbolic link.`);
        case 'outside':
            throw new GitSourceError('FILE_NOT_FOUND', `${label} ${relPath} goes through a symbolic link that leaves the repository.`);
        case 'git-meta':
            throw new GitSourceError('FILE_NOT_FOUND', `${label} ${relPath} cannot target the .git metadata directory.`);
        case 'unreadable':
            throw new GitSourceError('GIT_ERROR', `${label} ${relPath} could not be read.`);
    }
    if (!found.stat.isFile()) {
        throw new GitSourceError('GIT_ERROR', `${label} ${relPath} is not a regular file.`);
    }
    // Bound the in-memory read. The clone byte cap only limits the total
    // on-disk workspace, not any single file within it, so reject an
    // oversized compose/env file before reading it into a string.
    if (found.stat.size > MAX_REPO_FILE_BYTES) {
        throw new GitSourceError('GIT_ERROR', `${label} is too large (${formatBytes(found.stat.size)}); the maximum is ${formatBytes(MAX_REPO_FILE_BYTES)}.`);
    }
    try {
        return (await tree.read(found)).toString('utf-8');
    } catch (e) {
        console.error('[GitSource] Could not read %s from the clone: %s', sanitizeForLog(relPath), sanitizeForLog((e as Error).message));
        throw new GitSourceError('GIT_ERROR', `${label} ${relPath} could not be read.`);
    }
}

const SUBMODULE_WARNING =
    'Repository contains Git submodules. Their contents are not cloned; any paths referenced from them will be missing at deploy time.';

const REF_DELETED_MESSAGE =
    'The configured branch, tag, or commit no longer points at the same revision as before. It may have been deleted, force-pushed, or moved to a different commit (for example a retagged release).';

/**
 * The staged candidate this application's live row names, or null when it has
 * none. Shared with the settled outbox so a live write and the settle that
 * confirms it cannot disagree about which candidate they are announcing.
 */
function candidateIdentityFromApplication(app: GitOpsApplicationRow): GitOpsCandidateIdentity | null {
    const state = gitOpsCandidateState(app);
    return app.candidate_generation_id && state
        ? { applicationId: app.id, generationId: app.candidate_generation_id, state }
        : null;
}

function priorFetchIdentity(app: GitOpsApplicationRow | null | undefined): FetchParams['priorIdentity'] {
    if (!app?.fetched_commit_sha) return undefined;
    let kind = app.fetched_resolved_ref_kind;
    if (!kind) {
        const genId = app.candidate_generation_id ?? app.accepted_generation_id;
        if (genId) {
            kind = GitOpsStore.getInstance().getGeneration(genId)?.resolved_ref_kind ?? null;
        }
    }
    return {
        commitSha: app.fetched_commit_sha,
        kind: kind ?? 'branch',
    };
}

/**
 * Reject any relative path that resolves into the `.git` metadata
 * directory. The path-traversal check in `fetchFromGit` already bounds
 * paths to the clone dir, but without this guard a caller could still
 * target `.git/config` (remote URL, potentially mis-configured inline
 * credentials) via a path that stays inside the clone. Matches on any
 * `.git` segment, case-insensitive, so `.GIT/config` is also rejected.
 */
function assertNotGitMeta(relPath: string, fieldName: string): void {
    const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    const segments = normalized.split('/').filter(Boolean);
    if (segments.some(seg => seg === '.git')) {
        throw new GitSourceError('FILE_NOT_FOUND', `${fieldName} cannot target the .git metadata directory.`);
    }
}

// ─── Temp dir helpers ────────────────────────────────────────────────────────

async function createTempDir(): Promise<string> {
    const prefix = path.join(os.tmpdir(), TEMP_DIR_PREFIX);
    return fsPromises.mkdtemp(prefix);
}

async function removeTempDir(dir: string): Promise<void> {
    try {
        await fsPromises.rm(dir, { recursive: true, force: true });
    } catch (e) {
        console.warn('[GitSourceService] Failed to remove temp dir:', (e as Error).message);
    }
}

/** Module-level boot hook for the managed-area sweep (see sweepOrphans). */
export async function sweepGitManifestOrphans(): Promise<void> {
    await GitSourceService.getInstance().sweepOrphans();
}

/**
 * Sweep any leftover sencho-git-* temp dirs older than 1 hour. Runs once at
 * service boot to clean up after a crashed process.
 */
export async function sweepStaleTempDirs(): Promise<void> {
    const tmp = os.tmpdir();
    let entries: string[];
    try {
        entries = await fsPromises.readdir(tmp);
    } catch {
        return;
    }
    const cutoff = Date.now() - TEMP_DIR_MAX_AGE_MS;
    for (const entry of entries) {
        if (!entry.startsWith(TEMP_DIR_PREFIX)) continue;
        const full = path.join(tmp, entry);
        try {
            const stat = await fsPromises.stat(full);
            if (stat.mtimeMs < cutoff) {
                await fsPromises.rm(full, { recursive: true, force: true });
            }
        } catch {
            // best effort
        }
    }
}

// ─── Service ─────────────────────────────────────────────────────────────────

/**
 * The resume route's answer. `suspensionCleared` is the evidence that the
 * resume took effect: the live row carries no suspension after the attempted
 * write. It is required for every outcome that is not settled, because the
 * derived result cannot prove the resume on its own when it reports "no
 * settled result yet" or "no application" as `unknown`, and a caller cannot
 * tell those apart from a row that is still suspended. A settled outcome
 * proves the resume without the field. Only the node that performed the write
 * can report it, so a caller talking to a node that predates this field
 * treats an unsettled outcome as unconfirmed rather than assuming a resume it
 * cannot verify. A true value means the suspension cleared, not that the
 * reconcile was harmless: the outcome still decides whether the caller
 * announces a success or an attention warning.
 */
export type SourceResumeResult = ReconcileResult & { suspensionCleared: boolean };

export class GitSourceService {
    private static instance: GitSourceService;
    private crypto: CryptoService;
    /** Per-stack serialization for the apply path. */
    private stackLocks = new Map<string, Promise<unknown>>();

    private constructor() {
        this.crypto = CryptoService.getInstance();
    }

    public static getInstance(): GitSourceService {
        if (!GitSourceService.instance) {
            GitSourceService.instance = new GitSourceService();
        }
        return GitSourceService.instance;
    }

    // ─── Public projections ──────────────────────────────────────────────────

    private toPublic(src: StackGitSource): PublicGitSource {
        return {
            id: src.id!,
            stack_name: src.stack_name,
            repo_url: src.repo_url,
            branch: src.branch,
            compose_path: src.compose_path,
            compose_paths: src.compose_paths,
            context_dir: src.context_dir,
            sync_env: src.sync_env,
            env_path: src.env_path,
            auth_type: src.auth_type,
            has_token: !!src.encrypted_token,
            has_deploy_key: !!src.encrypted_deploy_key,
            has_ca_bundle: !!src.encrypted_ca_bundle,
            ssh_host_key_fingerprint: src.ssh_host_key_fingerprint ?? null,
            // The tri-state policy and the legacy boolean are both projected:
            // the policy is authoritative when an application row models the
            // source; with no row yet, the stored boolean maps the old
            // two-state world onto the new one (true is automatic, false is
            // review, the historical webhook behavior).
            source_policy: this.effectiveSourcePolicy(src.stack_name, !!src.auto_apply_on_webhook),
            auto_apply_on_webhook: this.effectiveSourcePolicy(src.stack_name, !!src.auto_apply_on_webhook) === 'automatic',
            auto_deploy_on_apply: src.auto_deploy_on_apply,
            last_applied_commit_sha: src.last_applied_commit_sha,
            pending_commit_sha: src.pending_commit_sha,
            pending_fetched_at: src.pending_fetched_at,
            created_at: src.created_at,
            updated_at: src.updated_at,
            manifest_state: src.manifest_state ?? 'absent',
            pending_plan: this.parsePendingPlanSummary(src.pending_plan_summary),
            last_plan_fingerprint: src.last_plan_fingerprint,
            last_plan_outcome: src.last_plan_outcome,
        };
    }

    public get(stackName: string): PublicGitSource | undefined {
        const row = DatabaseService.getInstance().getGitSource(stackName);
        return row ? this.toPublic(row) : undefined;
    }

    public list(): PublicGitSource[] {
        return DatabaseService.getInstance().getGitSources().map(s => this.toPublic(s));
    }

    // ─── CRUD ────────────────────────────────────────────────────────────────

    private resolveSshTrustFromKnownHostsEntry(
        knownHostsEntry: string,
        clientFingerprint?: string | null,
    ): { sshKnownHostsEntry: string; sshHostKeyFingerprint: string } {
        const sshKnownHostsEntry = knownHostsEntry.trim();
        const derived = fingerprintFromKnownHostsLine(sshKnownHostsEntry);
        if (!derived) {
            throw new GitSourceError('GIT_ERROR', 'SSH known_hosts entry is invalid or incomplete.');
        }
        const trimmedClient = clientFingerprint?.trim();
        if (trimmedClient && trimmedClient !== derived) {
            throw new GitSourceError('GIT_ERROR', 'SSH host key fingerprint does not match the trusted key entry.');
        }
        return { sshKnownHostsEntry, sshHostKeyFingerprint: derived };
    }

    private recordSshTrustAudit(args: {
        stackName: string;
        username: string;
        method: string;
        path: string;
        ipAddress: string;
        fingerprint: string;
        action: 'created' | 'rotated';
    }): void {
        try {
            DatabaseService.getInstance().insertAuditLog({
                timestamp: Date.now(),
                username: args.username,
                method: args.method,
                path: args.path,
                status_code: 200,
                node_id: null,
                ip_address: args.ipAddress,
                summary: `git_source.ssh_trust_${args.action}: stack=${args.stackName} fingerprint=${args.fingerprint}`,
            });
        } catch (err) {
            console.warn('[GitSource] SSH trust audit write failed:', sanitizeForLog(String(err)));
        }
    }

    private maybeRecordSshTrustAudit(
        auditContext: UpsertInput['auditContext'],
        stackName: string,
        fingerprint: string,
        action: 'created' | 'rotated',
    ): void {
        if (!auditContext) return;
        this.recordSshTrustAudit({ ...auditContext, stackName, fingerprint, action });
    }

    private resolveTransportAuth(src: Pick<StackGitSource, 'auth_type' | 'encrypted_token' | 'encrypted_deploy_key' | 'ssh_known_hosts_entry' | 'encrypted_ca_bundle'>): {
        token?: string | null;
        sshAuth?: SshDeployKeyAuth | null;
        caBundlePem?: string | null;
    } {
        const caBundlePem = src.encrypted_ca_bundle ? this.crypto.decrypt(src.encrypted_ca_bundle) : null;
        if (src.auth_type === 'token') {
            return {
                token: src.encrypted_token ? this.crypto.decrypt(src.encrypted_token) : null,
                caBundlePem,
            };
        }
        if (src.auth_type === 'deploy_key') {
            if (!src.encrypted_deploy_key || !src.ssh_known_hosts_entry) {
                return { sshAuth: null, caBundlePem };
            }
            return {
                sshAuth: {
                    privateKey: this.crypto.decrypt(src.encrypted_deploy_key),
                    knownHostsEntry: src.ssh_known_hosts_entry,
                },
                caBundlePem,
            };
        }
        return { token: null, caBundlePem };
    }

    private resolveEncryptedCaBundle(
        caBundle: string | null | undefined,
        removeCaBundle: boolean | undefined,
        existing?: StackGitSource,
    ): string | null {
        // Explicit revocation always wins, even when the field is omitted:
        // the operator clicked "Remove stored CA" and the value field is
        // left empty (matching the write-only input), so we must not silently
        // preserve the stored bundle.
        if (removeCaBundle === true) return null;
        if (caBundle === undefined) return existing?.encrypted_ca_bundle ?? null;
        if (caBundle === null || caBundle === '') return null;
        const validated = validateCaBundlePem(caBundle);
        if (!validated) {
            throw new GitSourceError(
                'GIT_ERROR',
                'Custom CA bundle must contain one or more PEM certificates.',
            );
        }
        return this.crypto.encrypt(validated);
    }

    private decryptCaBundlePem(encrypted: string | null | undefined): string | null {
        if (!encrypted) return null;
        return this.crypto.decrypt(encrypted);
    }

    public async upsert(input: UpsertInput): Promise<PublicGitSource> {
        this.refuseIfClaimedByBlueprint(input.stackName);
        const db = DatabaseService.getInstance();
        const existing = db.getGitSource(input.stackName);

        // Determine stored credentials per auth type.
        let encryptedToken: string | null = null;
        let encryptedDeployKey: string | null = null;
        let sshKnownHostsEntry: string | null = null;
        let sshHostKeyFingerprint: string | null = null;
        const encryptedCaBundle = this.resolveEncryptedCaBundle(input.caBundle, input.removeCaBundle, existing);
        const caBundlePem = this.decryptCaBundlePem(encryptedCaBundle);

        if (input.authType === 'none') {
            // all null
        } else if (input.authType === 'token') {
            if (input.token === undefined) {
                encryptedToken = existing?.encrypted_token ?? null;
            } else if (input.token === null || input.token === '') {
                encryptedToken = null;
            } else {
                encryptedToken = this.crypto.encrypt(input.token);
            }
        } else if (input.authType === 'deploy_key') {
            if (input.deployKey === undefined) {
                encryptedDeployKey = existing?.encrypted_deploy_key ?? null;
            } else if (input.deployKey === null || input.deployKey === '') {
                encryptedDeployKey = null;
            } else {
                encryptedDeployKey = this.crypto.encrypt(input.deployKey);
            }
            if (input.sshKnownHostsEntry === undefined) {
                sshKnownHostsEntry = existing?.ssh_known_hosts_entry ?? null;
                sshHostKeyFingerprint = existing?.ssh_host_key_fingerprint ?? null;
            } else if (input.sshKnownHostsEntry === null || input.sshKnownHostsEntry.trim() === '') {
                sshKnownHostsEntry = null;
                sshHostKeyFingerprint = null;
            } else {
                const trust = this.resolveSshTrustFromKnownHostsEntry(
                    input.sshKnownHostsEntry,
                    input.sshHostKeyFingerprint,
                );
                sshKnownHostsEntry = trust.sshKnownHostsEntry;
                sshHostKeyFingerprint = trust.sshHostKeyFingerprint;
            }
            if (!encryptedDeployKey || !sshKnownHostsEntry) {
                throw new GitSourceError(
                    'GIT_ERROR',
                    'Deploy key authentication requires a private key and a trusted SSH host key.',
                );
            }
        }

        // Apply-matrix sanity: auto-deploy requires the effective policy to be
        // automatic. Legacy clients express that through the boolean; existing
        // manual rows are protected by the no-silent-conversion derivation.
        const existingApp = this.gitopsApplicationFor(input.stackName);
        const effectivePolicy = GitSourceService.resolveSourcePolicy(
            existingApp?.source_policy ?? null,
            input,
        );
        if (input.autoDeployOnApply && effectivePolicy !== 'automatic') {
            throw new GitSourceError('GIT_ERROR', 'Auto-deploy requires the automatic source policy.');
        }

        // Repository identity changes on a managed stack deadlock: the manifest
        // file is stamped with the old repo/branch, and every subsequent apply
        // refuses it as untrusted forever (a pull stages a new pending blob but
        // never replaces the manifest file). Require a detach (the export
        // contract flattens the effective model into compose.yaml) before
        // re-pointing the source.
        const identityChanged = !!existing && (existing.repo_url !== input.repoUrl || existing.branch !== input.branch);
        if (identityChanged) {
            const manifestSvc = GitProjectManifestService.getInstance();
            const manifest = await manifestSvc.readManifest(input.stackName, existing.repo_url, existing.branch);
            if (manifest !== null) {
                throw new GitSourceError(
                    'GIT_ERROR',
                    'Changing the repository or branch of a stack with a managed project is not supported. Detach the Git source first (the effective compose model is exported to compose.yaml), then re-link the source to the new repository or branch.',
                );
            }
        }

        // Dry-run reachability check before persisting. Fetches every configured
        // file so a bad path in the ordered list is caught at save time.
        //
        // Skipped for an explicit CA removal: removing the one CA a server
        // needs to be reached makes this exact fetch fail, which would refuse
        // the removal itself with a TLS error and leave the operator unable to
        // retire a CA they no longer trust. The intent behind
        // `remove_ca_bundle: true` is unambiguous, so the save proceeds and the
        // next pull reports the real reachability state.
        if (!input.removeCaBundle) {
            const fetchAuth = input.authType === 'token'
                ? { token: encryptedToken ? this.crypto.decrypt(encryptedToken) : null }
                : input.authType === 'deploy_key'
                    ? {
                        sshAuth: {
                            privateKey: this.crypto.decrypt(encryptedDeployKey!),
                            knownHostsEntry: sshKnownHostsEntry!,
                        },
                    }
                    : { token: null };
            await this.fetchFromGit({
                repoUrl: input.repoUrl,
                branch: input.branch,
                composePaths: input.composePaths,
                envPath: input.syncEnv ? input.envPath : null,
                ...fetchAuth,
                caBundlePem,
            });
        }

        const resolvedEnvPath = input.syncEnv ? input.envPath : null;
        // A pending pull captured the files/contextDir for the previous config. If
        // any of those change, that pending blob would apply the wrong files, so
        // clear it; the user re-pulls against the new config.
        const configChanged = !!existing && (
            existing.repo_url !== input.repoUrl ||
            existing.branch !== input.branch ||
            JSON.stringify(existing.compose_paths) !== JSON.stringify(input.composePaths) ||
            existing.sync_env !== input.syncEnv ||
            (existing.env_path ?? null) !== resolvedEnvPath ||
            (existing.context_dir ?? null) !== input.contextDir
        );

        const gitopsConfig = {
            repoUrl: input.repoUrl,
            branch: input.branch,
            composePaths: input.composePaths,
            contextDir: input.contextDir,
            syncEnv: input.syncEnv,
            envPath: resolvedEnvPath,
        };
        const gitopsIdentity = directSourceIdentity(gitopsConfig);

        // The source row, the pending clear, and the GitOps transition commit
        // together. Clearing pending without invalidating the candidate would
        // leave the model offering an apply for files the operator can no
        // longer produce. A refused transition (an operation went in flight)
        // aborts the whole save; it is mapped below so the operator sees the
        // specific refusal, not a generic 500.
        try {
            db.getDb().transaction(() => {
                db.upsertGitSource({
                    stack_name: input.stackName,
                    repo_url: input.repoUrl,
                    branch: input.branch,
                    compose_path: input.composePaths[0],
                    compose_paths: input.composePaths,
                    context_dir: input.contextDir,
                    sync_env: input.syncEnv,
                    env_path: resolvedEnvPath,
                    auth_type: input.authType,
                    encrypted_token: encryptedToken,
                    encrypted_deploy_key: encryptedDeployKey,
                    ssh_known_hosts_entry: sshKnownHostsEntry,
                    ssh_host_key_fingerprint: sshHostKeyFingerprint,
                    encrypted_ca_bundle: encryptedCaBundle,
                    auto_apply_on_webhook: effectivePolicy === 'automatic',
                    auto_deploy_on_apply: input.autoDeployOnApply,
                    last_applied_commit_sha: existing?.last_applied_commit_sha ?? null,
                    last_applied_content_hash: existing?.last_applied_content_hash ?? null,
                    pending_commit_sha: existing?.pending_commit_sha ?? null,
                    pending_compose_content: existing?.pending_compose_content ?? null,
                    pending_env_content: existing?.pending_env_content ?? null,
                    pending_fetched_at: existing?.pending_fetched_at ?? null,
                    last_debounce_at: existing?.last_debounce_at ?? null,
                });

                const app = this.gitopsApplicationFor(input.stackName);
                if (configChanged || !app) {
                    db.clearGitSourcePending(input.stackName);
                }

                const envelope = this.gitopsEnvelope(crypto.randomUUID(), 'system:git-source', 'configure');
                if (!app && !this.gitopsNameHeld(input.stackName)) {
                    this.refuseIfClaimedByBlueprint(input.stackName);
                    // Linking a stack that already exists. Nothing is fetched or
                    // accepted yet, so the application starts live with no desired
                    // commit and the projection asks for a fetch.
                    const applicationId = newGitOpsId();
                    GitOpsTransitions.getInstance().activateDirect({
                        application: buildDirectApplicationRow({
                            id: applicationId,
                            stackName: input.stackName,
                            config: gitopsConfig,
                            identity: gitopsIdentity,
                            lifecycleStatus: 'active',
                            at: envelope.at,
                        }, effectivePolicy),
                        nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
                        envelope,
                    });
                    // An eligible source joins the unattended cadence the moment
                    // it is configured, not after the next global settings
                    // PATCH happens to re-scan it. The interval rule is the one
                    // the controller re-arms with, so both sides of a config
                    // change compute the same wake.
                    const secs = effectivePollIntervalSecs(
                        null,
                        DatabaseService.getInstance().getGitOpsPollIntervalMins(),
                    );
                    if (effectivePolicy !== 'manual' && secs > 0) {
                        GitOpsTransitions.getInstance().sourcePollScheduled(
                            applicationId,
                            Date.now() + secs * 1000,
                            // The schedule is its own auditable event, distinct
                            // from the activation that made the source eligible.
                            this.gitopsEnvelope(crypto.randomUUID(), 'system:git-source', 'configure'),
                        );
                    }
                    return;
                }
                // Credential-only and policy-only edits change nothing material, so
                // they leave the candidate and every accepted pointer alone.
                if (app && configChanged) {
                    GitOpsTransitions.getInstance().configChangedPendingCleared({
                        applicationId: app.id,
                        identity: {
                            repoUrl: gitopsIdentity.repoUrl,
                            repoIdentityJson: JSON.stringify(gitopsIdentity.identity),
                            configuredRef: input.branch,
                        },
                        material: {
                            composePathsJson: JSON.stringify([...input.composePaths]),
                            contextDir: input.contextDir,
                            syncEnv: input.syncEnv ? 1 : 0,
                            envPath: resolvedEnvPath,
                            fingerprint: gitopsIdentity.fingerprint,
                        },
                        envelope,
                    });
                }
                // A boolean 0 or absent resolves to the existing policy and never
                // silently converts it; only an actual change writes the
                // transition.
                if (app && app.source_policy !== effectivePolicy) {
                    GitOpsTransitions.getInstance().sourcePolicyChanged(app.id, effectivePolicy, envelope);
                    // A manual source holds no cursor (the transition consumed
                    // it), so a flip into an unattended mode must arm the
                    // initial one; review keeps its cursor on the way to
                    // automatic, so only a missing cursor is armed here. The
                    // arming pre-check mirrors every refusal sourcePollScheduled
                    // itself makes, so the nested transition cannot fire on the
                    // same row state: sourcePolicyChanged just refused the
                    // in-flight condition.
                    this.armInitialPollCursor(input.stackName, 'configure');
                }
        })();
        } catch (error) {
            if (error instanceof GitOpsTransitionError) {
                throw new GitSourceError('OPERATION_IN_FLIGHT', `Cannot save the Git source for ${input.stackName}: ${error.message}`);
            }
            throw error;
        }

        if (
            input.authType === 'deploy_key'
            && input.sshKnownHostsEntry !== undefined
            && sshKnownHostsEntry
            && sshHostKeyFingerprint
        ) {
            const priorKnownHosts = existing?.ssh_known_hosts_entry ?? null;
            if (priorKnownHosts !== sshKnownHostsEntry) {
                this.maybeRecordSshTrustAudit(
                    input.auditContext,
                    input.stackName,
                    sshHostKeyFingerprint,
                    priorKnownHosts ? 'rotated' : 'created',
                );
            }
        }

        return this.get(input.stackName)!;
    }

    /**
     * Detach a Git source under the export contract: render the effective
     * compose model into a single compose.yaml, keep the materialized files,
     * remove the managed area, then drop the row. Ordering guarantees every
     * failure leaves the stack and the row intact; the render is deterministic
     * per disk state, so a late failure leaves detach safely re-runnable.
     */
    public async detach(stackName: string): Promise<void> {
        this.refuseIfClaimedByBlueprint(stackName);
        return this.withStackLock(stackName, async () => {
            const src = DatabaseService.getInstance().getGitSource(stackName);
            if (!src) throw new GitSourceError('GIT_ERROR', 'No Git source configured for this stack.');
            const manifestSvc = GitProjectManifestService.getInstance();
            await manifestSvc.recoverInterruptedDetach(stackName, src.repo_url, src.branch);

            // Phase 1: render the effective model. A render failure aborts
            // before anything on disk changes.
            const rendered = await manifestSvc.exportForDetach(stackName, () =>
                ComposeService.getInstance().renderComposeYaml(stackName),
            );

            // Phase 2: snapshot compose.yaml and every managed override so a
            // mid-detach failure can restore the exact pre-detach state.
            const manifest = await manifestSvc.readManifest(stackName, src.repo_url, src.branch);
            // A corrupt manifest means the stack's ownership status is unknown:
            // detach cannot know which files are auto-discovered overrides and
            // must not proceed. A missing manifest means the stack was never
            // materialized, so there are no managed overrides to clean up.
            if (manifest !== null && 'corrupt' in manifest) {
                throw new GitSourceError('GIT_ERROR', 'Managed-project manifest cannot be trusted; detach aborted. Pull to rebuild before detaching.');
            }
            await StackUpdateRecoveryService.getInstance().recordDetachedProject(NodeRegistry.getInstance().getDefaultNodeId(), stackName);
            const snapshotFileLimit = manifest?.bounds.maxFileBytes ?? manifestSvc.boundsConfig().maxFileBytes;
            let priorCompose: Buffer | null = null;
            try {
                const content = await FileSystemService.getInstance().readStackFile(stackName, 'compose.yaml', snapshotFileLimit, { forceText: true });
                if (content.oversized || content.content === undefined) {
                    throw new GitSourceError('GIT_ERROR', 'compose.yaml cannot be snapshotted within the managed file-size limit; detach aborted.');
                }
                priorCompose = Buffer.from(content.content, 'utf8');
            } catch (e) {
                if (e instanceof GitSourceError) throw e;
                if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
                    const cause = e instanceof Error ? e.message : String(e);
                    console.error(`[GitSource] compose snapshot read failed for ${sanitizeForLog(stackName)}:`, sanitizeForLog(cause));
                    throw new GitSourceError('GIT_ERROR', 'Cannot read compose.yaml for snapshot; detach aborted.');
                }
            }
            const overrideSnapshots: Array<{ path: string; content: Buffer }> = [];
            // Only AUTO-DISCOVERED implicit overrides are removed: an explicit
            // compose file, config, secret, or include that happens to share the
            // basename is part of the rendered model and must survive detach.
            const managedOverridePaths = manifest?.inputs
                .flatMap((entry) => entry.ownership === 'managed' && entry.dependencyKind === 'implicit-override' && entry.materializedPath !== null ? [entry.materializedPath] : []) ?? [];
            for (const overridePath of managedOverridePaths) {
                try {
                    const content = await FileSystemService.getInstance().readStackFile(stackName, overridePath, snapshotFileLimit, { forceText: true });
                    if (content.oversized || content.content === undefined) {
                        throw new GitSourceError('GIT_ERROR', `Override ${overridePath} cannot be snapshotted within the managed file-size limit; detach aborted.`);
                    }
                    overrideSnapshots.push({ path: overridePath, content: Buffer.from(content.content, 'utf8') });
                } catch (e) {
                    if (e instanceof GitSourceError) throw e;
                    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
                        const cause = e instanceof Error ? e.message : String(e);
                        console.error(`[GitSource] override snapshot read failed for ${sanitizeForLog(stackName)}:`, sanitizeForLog(cause));
                        throw new GitSourceError('GIT_ERROR', `Cannot read override ${overridePath} for snapshot; detach aborted.`);
                    }
                    // ENOENT: file not present on disk; nothing to snapshot.
                }
            }

            // The snapshot lives in the managed area and is restored by the
            // boot sweep if the process exits before the database commit point.
            const detachSnapshots = [
                priorCompose !== null
                    ? { path: 'compose.yaml', existed: true as const, content: priorCompose }
                    : { path: 'compose.yaml', existed: false as const, content: null },
                ...overrideSnapshots.map((snapshot) => ({ path: snapshot.path, existed: true as const, content: snapshot.content })),
            ];
            await manifestSvc.prepareDetachRecovery(stackName, src.repo_url, src.branch, detachSnapshots);

            // Phase 3: write the flattened compose.yaml, then delete
            // overrides. If anything fails, restore compose.yaml and every
            // deleted override so the stack is byte-identical to pre-detach.
            let areaStaged = false;
            const rollback = async (): Promise<'complete' | 'missing' | 'failed'> => {
                try {
                    let restored: boolean;
                    if (areaStaged) {
                        restored = await manifestSvc.rollbackStagedDetach(stackName, src.repo_url, src.branch);
                        areaStaged = false;
                    } else {
                        restored = await manifestSvc.recoverInterruptedDetach(stackName, src.repo_url, src.branch);
                    }
                    if (!restored) {
                        console.error(`[GitSource] detach rollback for ${sanitizeForLog(stackName)} found no recovery snapshot`);
                        return 'missing';
                    }
                } catch (e) {
                    const cause = e instanceof Error ? e.message : String(e);
                    console.error(`[GitSource] detach rollback failed for ${sanitizeForLog(stackName)}:`, sanitizeForLog(cause));
                    return 'failed';
                }
                return 'complete';
            };
            const rollbackAndThrow = async (message: string, cause?: unknown): Promise<never> => {
                if (cause !== undefined) {
                    const causeMessage = cause instanceof Error ? cause.message : String(cause);
                    console.error(`[GitSource] detach failed for ${sanitizeForLog(stackName)}:`, sanitizeForLog(causeMessage));
                }
                const rollbackResult = await rollback();
                let outcome = 'detach rolled back.';
                if (rollbackResult === 'failed') {
                    outcome = 'detach rollback is incomplete; restart Sencho to retry recovery.';
                } else if (rollbackResult === 'missing') {
                    outcome = 'detach rollback could not find its recovery snapshot; inspect the stack files before retrying.';
                }
                throw new GitSourceError('GIT_ERROR', `${message}; ${outcome} Retry to complete it.`);
            };
            try {
                await FileSystemService.getInstance().saveStackContent(stackName, rendered);
            } catch (e) {
                await rollbackAndThrow('Could not write the detached compose model', e);
            }

            for (const snapshot of overrideSnapshots) {
                try {
                    await FileSystemService.getInstance().deleteStackPath(stackName, snapshot.path, false);
                } catch (e) {
                    await rollbackAndThrow(`Could not remove auto-discovered override ${snapshot.path}`, e);
                }
            }

            // Phase 4: stage the managed area, then delete the row as the
            // commit point. A database failure puts the area back and restores
            // the durable file snapshot. A crash before the commit is handled
            // by the boot sweep; a crash after it leaves an orphan stage that
            // the normal orphan sweep removes.
            try {
                areaStaged = await manifestSvc.stageManagedAreaForDetach(stackName);
            } catch (e) {
                await rollbackAndThrow('Could not stage the managed project data', e);
            }
            if (!areaStaged) {
                await rollbackAndThrow('Managed project data disappeared during detach');
            }
            try {
                this.refuseIfClaimedByBlueprint(stackName);
                // The source row and the GitOps tombstones commit together, so
                // a detached stack can never leave a live application pointing
                // at a source that no longer exists. Configured identity and
                // SHA pointers survive on the tombstone as frozen facts, and a
                // later reattach mints a new application rather than reviving
                // this one.
                const gitopsApp = this.gitopsApplicationFor(stackName);
                DatabaseService.getInstance().getDb().transaction(() => {
                    DatabaseService.getInstance().deleteGitSource(stackName);
                    // Provider webhook endpoints carry encrypted secrets; prune
                    // them (and their deliveries) atomically with the source.
                    GitProviderWebhookStore.getInstance().deleteEndpointsForStack(stackName);
                    if (!gitopsApp) return;
                    const tx = GitOpsTransitions.getInstance();
                    const envelope = this.gitopsEnvelope(crypto.randomUUID(), 'system:git-source', 'detach');
                    for (const target of GitOpsStore.getInstance().listTargets(gitopsApp.id)) {
                        if (target.target_status !== 'active') continue;
                        tx.targetTombstoned(gitopsApp.id, target.node_id, envelope);
                    }
                    tx.applicationTombstoned(gitopsApp.id, 'detached', envelope);
                })();
            } catch (e) {
                await rollbackAndThrow('Could not commit the Git source removal', e);
            }
            if (!(await manifestSvc.finalizeStagedDetach(stackName))) {
                console.warn(`[GitManifest] detach for ${sanitizeForLog(stackName)} committed with managed cleanup pending`);
            }
        });
    }

    /** The managed-project manifest for a stack, when it exists and is trusted. */
    public async getManifest(stackName: string): Promise<GitProjectManifest | null> {
        const src = DatabaseService.getInstance().getGitSource(stackName);
        if (!src) return null;
        const manifest = await GitProjectManifestService.getInstance().readManifest(stackName, src.repo_url, src.branch);
        return manifest !== null && !('corrupt' in manifest) ? manifest : null;
    }

    /**
     * Summary projection of the managed-project manifest. When the manifest
     * FILE is absent or cannot be trusted, the summary is synthesized from the
     * DB cache so the UI can render the actual state ('absent' /
     * 'migration_required') instead of treating corruption as "nothing".
     */
    public async getManifestSummary(stackName: string): Promise<ManifestSummary | null> {
        const src = DatabaseService.getInstance().getGitSource(stackName);
        if (!src) return null;
        const manifestSvc = GitProjectManifestService.getInstance();
        const manifest = await manifestSvc.readManifest(stackName, src.repo_url, src.branch);
        if (manifest !== null && !('corrupt' in manifest)) {
            return manifestSvc.summaryFrom(manifest);
        }
        // No manifest file (or an untrusted one). When the DB cache claims an
        // applied state but the file is gone, report migration_required
        // instead of manufacturing a healthy state: the manifest may have
        // been lost and the stack's ownership is unknown.
        let state: GitSourceManifestState;
        if (manifest !== null && 'corrupt' in manifest) {
            state = 'migration_required';
        } else {
            const cached = src.manifest_state ?? 'absent';
            state = cached === 'absent' || cached === 'none' ? 'absent' : 'migration_required';
        }
        // Heal the flat cache so the same GET payload cannot report
        // manifest_state:"active" beside manifest.state:"migration_required".
        // Synthesized absent/migration_required never carries a trusted version.
        if ((src.manifest_state ?? 'absent') !== state) {
            DatabaseService.getInstance().setGitSourceManifestState(stackName, null, state, null);
        }
        return {
            state,
            manifestVersion: 0,
            resolvedCommitSha: null,
            managedCount: 0,
            unmanagedCount: 0,
            refusedCount: 0,
            refused: [],
            hasBuildContexts: false,
            generatedAt: null,
        };
    }

    // ─── Fetch ───────────────────────────────────────────────────────────────

    /**
     * Resolve the configured branch to an immutable commit, clone exactly that
     * snapshot into a throwaway workspace, run `fn` against the checkout, and
     * always clean up. Centralizes resolution, the fetch timeout, the size
     * watchdog, commit verification, and the submodule warning so both
     * fetchFromGit (reads compose/env files) and listRepoTree (lists the
     * working tree) share one hardened path. Transport mechanics live in
     * `./git/nativeGitTransport`; failures arrive pre-classified or as
     * structured transport failures mapped below.
     */
    private async withClonedRepo<T>(
        params: {
            repoUrl: string;
            branch: string;
            token?: string | null;
            sshAuth?: SshDeployKeyAuth | null;
            caBundlePem?: string | null;
            timeoutMs?: number;
            hasPriorHistory?: boolean;
            priorIdentity?: { commitSha: string; kind: RefKind };
        },
        fn: (dir: string, commitSha: string, warnings: string[], resolvedRefKind: RefKind) => Promise<T>,
    ): Promise<T> {
        const { repoUrl, branch, token, sshAuth, caBundlePem } = params;
        const timeoutMs = params.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
        const root = await createTempDir();
        const hasPriorHistory = params.hasPriorHistory === true || params.priorIdentity != null;

        try {
            const resolved = await nativeGitTransport.resolveRef({
                repoUrl,
                ref: branch,
                token,
                sshAuth,
                caBundlePem,
                timeoutMs,
                workspaceRoot: root,
            });
            if (params.priorIdentity) {
                const prior = params.priorIdentity;
                if (prior.kind !== resolved.kind) {
                    throw new GitSourceError('REF_DELETED', REF_DELETED_MESSAGE);
                }
                if (prior.kind !== 'sha' && prior.commitSha !== resolved.commitSha) {
                    const fastForward = await verifyFastForward({
                        repoUrl,
                        ancestorSha: prior.commitSha,
                        descendantSha: resolved.commitSha,
                        token,
                        sshAuth,
                        caBundlePem,
                        timeoutMs,
                        workspaceRoot: root,
                        maxBytes: maxCloneBytes(),
                    });
                    if (!fastForward) {
                        throw new GitSourceError('REF_DELETED', REF_DELETED_MESSAGE);
                    }
                }
            }
            const fetched = await nativeGitTransport.fetchAtCommit({
                repoUrl,
                ref: branch,
                refKind: resolved.kind,
                token,
                sshAuth,
                caBundlePem,
                timeoutMs,
                commitSha: resolved.commitSha,
                workspaceRoot: root,
                maxBytes: maxCloneBytes(),
            });

            // Submodule detection: non-fatal, surfaced as a warning. Clones run
            // with --no-recurse-submodules, so any path that lives inside a
            // submodule directory will be empty after apply. Users need to know.
            const warnings: string[] = [];
            if (hasSubmodules(fetched.dir)) {
                console.warn(`[GitSource] Submodules detected in ${repoHost(repoUrl)}; contents not cloned.`);
                warnings.push(SUBMODULE_WARNING);
            }

            return await fn(fetched.dir, fetched.commitSha, warnings, resolved.kind);
        } catch (e) {
            if (isTransportFailure(e)) {
                // The classified message operators see is deliberately
                // sanitized and may be generic (unrecognized stderr); always
                // keep the raw reason and scrubbed stderr tail in the server
                // log so new git wording is diagnosable.
                const detail = scrubCredentials(
                    `reason=${e.reason} exit=${'exitCode' in e ? e.exitCode : '-'} stderr=${('stderr' in e && e.stderr ? e.stderr : '').slice(-600)}`,
                );
                console.error(`[GitSource:transport] host=${sanitizeForLog(e.host)} ${detail}`);
                if (isDebugEnabled() && 'argv' in e && e.argv?.length) {
                    console.error(`[GitSource:transport] argv=[${e.argv.map((a) => sanitizeForLog(a)).join(' ')}]`);
                }
                const classified = classifyGitFailure(e);
                // A ref that resolved before but no longer does is a deletion
                // or force-push, distinct from a mis-typed ref on first link.
                if (classified.code === 'REF_NOT_FOUND' && hasPriorHistory) {
                    throw new GitSourceError('REF_DELETED', REF_DELETED_MESSAGE, { transportReason: e.reason });
                }
                throw new GitSourceError(classified.code, classified.message, { transportReason: e.reason });
            }
            throw e;
        } finally {
            await removeTempDir(root);
        }
    }

    public async fetchFromGit(params: FetchParams): Promise<FetchResult> {
        const { repoUrl, branch, composePaths, envPath, token, sshAuth } = params;

        // Reject any compose/env target that resolves inside the `.git`
        // metadata directory BEFORE we spin up a clone. This blocks a
        // caller from reading `.git/config` (which leaks the remote URL
        // and any mis-configured inline credentials) via the fetch path.
        for (const composePath of composePaths) assertNotGitMeta(composePath, 'compose_path');
        if (envPath) assertNotGitMeta(envPath, 'env_path');

        const startedAt = Date.now();
        const diag = isDebugEnabled();
        if (diag) {
            console.log(sanitizeForLog(
                `[GitSource:diag] fetch start host=${repoHost(repoUrl)} branch=${branch} files=${composePaths.length} envSync=${envPath ? 'true' : 'false'}`,
            ));
        }

        try {
            return await this.withClonedRepo({
                repoUrl,
                branch,
                token,
                sshAuth,
                caBundlePem: params.caBundlePem,
                timeoutMs: params.timeoutMs,
                hasPriorHistory: params.hasPriorHistory,
                priorIdentity: params.priorIdentity,
            }, async (dir, commitSha, warnings, resolvedRefKind) => {
                const composeFiles: ComposeFile[] = [];
                for (const composePath of composePaths) {
                    const content = await readRepoFile(dir, composePath, 'Compose path');
                    if (isLfsPointer(content)) {
                        console.error(`[GitSource] LFS pointer detected in ${sanitizeForLog(composePath)}`);
                        throw new GitSourceError(
                            'GIT_ERROR',
                            `Compose file at ${composePath} is stored in Git LFS, which is not supported. Commit the plain file or replace the LFS pointer before linking this repository.`,
                        );
                    }
                    composeFiles.push({ path: composePath, content });
                }

                let envContent: string | null = null;
                if (envPath) {
                    try {
                        envContent = await readRepoFile(dir, envPath, 'Env path');
                    } catch (e) {
                        if (e instanceof GitSourceError && e.code === 'FILE_NOT_FOUND' && e.message.startsWith('File not found')) {
                            // A missing sibling .env is legitimate (repo may not carry one
                            // in the requested directory). Return null so the caller can
                            // decide whether to warn.
                            envContent = null;
                        } else {
                            throw e;
                        }
                    }
                    if (envContent !== null && isLfsPointer(envContent)) {
                        console.error(`[GitSource] LFS pointer detected in ${sanitizeForLog(envPath)}`);
                        throw new GitSourceError(
                            'GIT_ERROR',
                            `Env file at ${envPath} is stored in Git LFS, which is not supported. Commit the plain file or replace the LFS pointer before linking this repository.`,
                        );
                    }
                }

                let materialization: MaterializationResult | null = null;
                if (params.onClone) {
                    materialization = (await params.onClone(dir, commitSha, envContent)) as MaterializationResult | null;
                }

                if (diag) {
                    console.log(
                        `[GitSource:diag] fetch ok host=${sanitizeForLog(repoHost(repoUrl))} branch=${sanitizeForLog(branch)} sha=${commitSha.slice(0, 7)} files=${composeFiles.length} env=${envContent !== null ? 'present' : 'absent'} warnings=${warnings.length} materialized=${materialization !== null} elapsedMs=${Date.now() - startedAt}`
                    );
                }
                return { composeFiles, envContent, commitSha, resolvedRefKind, warnings, materialization };
            });
        } catch (err) {
            if (diag) {
                const msg = err instanceof GitSourceError ? `${err.code}: ${err.message}` : (err as Error).message;
                console.log(
                    `[GitSource:diag] fetch fail host=${sanitizeForLog(repoHost(repoUrl))} branch=${sanitizeForLog(branch)} elapsedMs=${Date.now() - startedAt} err=${sanitizeForLog(scrubCredentials(msg))}`
                );
            }
            throw err;
        }
    }

    /**
     * Clone a repo and list its working-tree files (POSIX-relative, `.git`
     * skipped) for the "browse repository" compose-file picker. Bounded by the
     * same clone size/timeout guards as fetch, plus a file-count cap.
     */
    public async listRepoTree(
        params: {
            repoUrl: string;
            branch: string;
            token?: string | null;
            sshAuth?: SshDeployKeyAuth | null;
            caBundlePem?: string | null;
            timeoutMs?: number;
        },
    ): Promise<{ files: string[]; truncated: boolean; commitSha: string; warnings: string[] }> {
        return this.withClonedRepo(params, async (dir, commitSha, warnings) => {
            const { files, truncated } = await this.walkRepoFiles(dir);
            return { files, truncated, commitSha, warnings };
        });
    }

    private async walkRepoFiles(rootDir: string): Promise<{ files: string[]; truncated: boolean }> {
        const MAX_FILES = 2000;
        const files: string[] = [];
        let truncated = false;
        const walk = async (relDir: string): Promise<void> => {
            if (truncated) return;
            let entries: import('fs').Dirent[];
            try {
                entries = await fsPromises.readdir(path.join(rootDir, relDir), { withFileTypes: true });
            } catch (e) {
                // A readdir failure on a just-cloned subtree silently drops it from the
                // picker; log so a partial listing is traceable (the user can still
                // add paths manually).
                console.warn(`[GitSource] repo walk skipped ${sanitizeForLog(relDir || '.')}:`, (e as Error).message);
                return;
            }
            for (const entry of entries) {
                if (truncated) return;
                if (entry.name === '.git') continue;
                const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
                if (entry.isDirectory()) {
                    await walk(rel);
                } else if (entry.isFile()) {
                    if (files.length >= MAX_FILES) { truncated = true; return; }
                    files.push(rel);
                }
            }
        };
        await walk('');
        files.sort();
        return { files, truncated };
    }

    // ─── Validation ──────────────────────────────────────────────────────────

    /**
     * Validate a compose file by (a) parsing YAML and (b) handing the content
     * to `docker compose config --quiet` in a throwaway temp dir. This is the
     * same validator Compose runs at deploy time, so it catches interpolation
     * errors, invalid `include:` references, etc., which a shallow schema
     * check would miss.
     */
    public async validateCompose(composeFiles: ComposeFile[], envContent: string | null, contextDir: string | null): Promise<{ ok: boolean; error?: string }> {
        if (composeFiles.length === 0) return { ok: false, error: 'No compose files provided.' };

        // Cheap syntax pre-check per file
        for (const file of composeFiles) {
            try {
                assertComposeSourceWithinExpansionLimits(file.content, file.path);
            } catch (err) {
                if (err instanceof ComposeExpansionRefusal) {
                    return { ok: false, error: err.message };
                }
                throw err;
            }
            try {
                const parsed = YAML.parse(file.content);
                if (parsed === null || parsed === undefined) {
                    return { ok: false, error: `Compose file ${file.path} is empty.` };
                }
                if (typeof parsed !== 'object' || Array.isArray(parsed)) {
                    return { ok: false, error: `Compose file ${file.path} must be a YAML mapping.` };
                }
            } catch (e) {
                return { ok: false, error: `YAML parse error in ${file.path}: ${(e as Error).message}` };
            }
        }

        // Semantic check via `docker compose config` over the ordered set, written
        // in the same local layout the deploy materializes (primary -> compose.yaml,
        // additional files under their repo-relative paths), with each path segment
        // re-sanitized for this throwaway dir. So the merge order, project directory,
        // and relative cross-references resolve from the same base the real deploy uses.
        const dir = await createTempDir();
        try {
            const localFiles = gitSourceLocalComposeFiles(composeFiles.map(f => f.path));
            const args = ['compose'];
            for (let i = 0; i < composeFiles.length; i++) {
                const safeRel = localFiles[i].replace(/\\/g, '/').split('/').map(s => path.basename(s)).join('/');
                const abs = path.resolve(dir, safeRel);
                if (!isPathWithinBase(abs, dir)) {
                    return { ok: false, error: `Compose path escapes the validation dir: ${composeFiles[i].path}` };
                }
                await fsPromises.mkdir(path.dirname(abs), { recursive: true });
                await fsPromises.writeFile(abs, composeFiles[i].content, 'utf-8');
                args.push('-f', safeRel);
            }
            if (contextDir) {
                // Inline path-injection barrier at the mkdir sink. CodeQL does not
                // credit the wrapped isPathWithinBase helper, so resolve against a
                // known-safe base and check containment with startsWith right here.
                const baseResolved = path.resolve(dir);
                const ctxAbs = path.resolve(baseResolved, contextDir);
                if (!ctxAbs.startsWith(baseResolved + path.sep)) {
                    return { ok: false, error: 'Context directory escapes the validation dir.' };
                }
                await fsPromises.mkdir(ctxAbs, { recursive: true });
                args.push('--project-directory', ctxAbs);
            }
            if (envContent !== null) {
                const envFile = path.join(dir, '.env');
                await fsPromises.writeFile(envFile, envContent, 'utf-8');
                args.push('--env-file', envFile);
            }
            // The pre-check above measures the selected sources. This second
            // check runs over the written layout with the real guard, so an
            // include/extends dependency the validation dir can reach is
            // measured too, and a remote dependency the guard cannot read is
            // refused before Compose starts.
            try {
                await assertComposeInputsWithinExpansionLimits({ cwd: dir, invocation: args });
            } catch (err) {
                if (err instanceof ComposeExpansionRefusal) {
                    return { ok: false, error: err.message };
                }
                throw err;
            }
            args.push('config', '--quiet');
            const result = await this.runDockerCompose(args, dir, 10_000);
            if (result.code === 0) return { ok: true };
            return { ok: false, error: publicComposeValidationError(result.stderr, result.code, dir) };
        } finally {
            await removeTempDir(dir);
        }
    }

    /**
     * Complete-project materialization inside the clone lifecycle: discover +
     * classify every declared input, abort on actionable refusals, build the
     * staged candidate (managed files + filtered build contexts), and validate
     * it with candidateValidationEnvFileArgs (not a mix of staged and live
     * --env-file inputs). Includes -p. Runs only when the complete-project
     * contract applies.
     */
    private async buildMaterialization(
        stackName: string,
        cloneDir: string,
        commitSha: string,
        src: { compose_paths: string[]; context_dir: string | null; sync_env: boolean },
        envContent: string | null,
    ): Promise<MaterializationResult> {
        const manifestSvc = GitProjectManifestService.getInstance();
        const bounds = manifestSvc.boundsConfig();

        const inventory = await ComposeInputDiscoveryService.getInstance().discoverFromClone({
            cloneDir,
            composePaths: src.compose_paths,
            contextDir: src.context_dir,
            // The synced stack-root .env owns that path when sync_env is on; the
            // discovery guard makes the repo's interpolation .env unmanaged so it
            // is never hash-guarded against the staged sync content.
            syncEnv: src.sync_env,
            bounds,
        });

        const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
        const applicationId = GitOpsStore.getInstance().getLiveDirectApplication(stackName)?.id ?? stackName;
        const policy = getEncryptedSourcePolicy(stackName);
        const classified = await classifyInventoryEncryption(cloneDir, inventory.inputs);
        if (classified.refusals.length > 0) {
            throw new GitSourceError(
                'GIT_ERROR',
                classified.refusals.map((r) => r.reason).join('; '),
            );
        }
        inventory.inputs = classified.inputs;

        // Discovery leaves the repo interpolation .env unmanaged, so policy and
        // the validation overlay must judge the synced stack-root .env. Otherwise
        // a plaintext .env is accepted and a SOPS .env is deployed as ciphertext.
        const capabilityInputs = mergeSyncEnvEntry(
            inventory.inputs,
            src.sync_env ? this.syncEnvEntryFor(envContent) : null,
        );
        const capabilityResult = buildSecretCapability({
            policy,
            inputs: capabilityInputs,
            applicationId,
            stackName,
        });
        if (capabilityResult.refusal) {
            throw new GitSourceError('GIT_ERROR', capabilityResult.refusal.reason);
        }

        const actionable = inventory.refusals.filter((r) => r.actionable);
        if (actionable.length > 0) {
            // The abort message is a public surface: high-sensitivity refusal
            // paths are redacted before they reach the API.
            const publicRefusals = manifestSvc.toPublicRefusals(actionable);
            const detail = publicRefusals.slice(0, 5).map((r) => r.reason).join('; ');
            throw new GitSourceError('GIT_ERROR', `Cannot materialize the complete project: ${detail}${publicRefusals.length > 5 ? ` (and ${publicRefusals.length - 5} more)` : ''}`);
        }

        // Build-context entries are directories; their content is copied via
        // the context copy plans (dockerignore-filtered), never as files.
        const managed = inventory.inputs.filter(
            (i) =>
                i.ownership === 'managed' &&
                i.materializedPath !== null &&
                i.state === 'present' &&
                i.dependencyKind !== 'build-context' &&
                i.dependencyKind !== 'build-additional-context',
        );
        const candidateRel = await manifestSvc.buildCandidate(
            stackName,
            commitSha,
            cloneDir,
            managed.map((i) => ({ srcRel: i.sourcePath!, destRel: i.materializedPath! })),
            inventory.contextCopyPlans,
            bounds,
        );

        // Stage the synced env into the candidate so validation exercises the
        // exact deploy layout (stack-root .env).
        if (src.sync_env && envContent !== null) {
            const candidateAbs = path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'git-managed', String(nodeId), stackName, candidateRel);
            await fsPromises.mkdir(candidateAbs, { recursive: true });
            await fsPromises.writeFile(path.join(candidateAbs, '.env'), envContent, 'utf8');
        }

        const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
        const candidateAbs = path.join(dataDir, 'git-managed', String(nodeId), stackName, candidateRel);
        const validation = await this.validateStagedCandidate({
            stackName,
            candidateRelPath: candidateRel,
            composePaths: src.compose_paths,
            contextDir: src.context_dir,
            syncEnv: src.sync_env,
            inputs: capabilityInputs,
            applicationId,
            commitSha,
            generationId: `validate-${commitSha.slice(0, 12)}`,
            sourceRoot: candidateAbs,
        });
        return {
            inventory,
            contextCopyPlans: inventory.contextCopyPlans,
            candidateRelPath: candidateRel,
            validation,
            secretCapability: capabilityResult.capability,
        };
    }

    /**
     * The Compose invocation of a staged candidate: the same -f order, -p
     * project name, and --project-directory deploy will use, to run inside the
     * candidate dir. --env-file comes from candidateValidationEnvFileArgs. The
     * staged files are checked before anything opens a file they name.
     * `whenDecrypted` is the error to show when the candidate holds decrypted
     * inputs, if there is one.
     */
    private async candidateInvocation(
        stackName: string,
        candidateAbs: string,
        composePaths: string[],
        contextDir: string | null,
        syncEnv: boolean,
    ): Promise<
        | { ok: true; args: string[]; hostFileKeys: ServiceFileKey[] }
        | { ok: false; error: string; whenDecrypted?: string }
    > {
        const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
        const localFiles = gitSourceLocalComposeFiles(composePaths);

        const args = ['compose'];
        for (const local of localFiles) {
            // The candidate mirrors the stack layout 1:1 (primary -> compose.yaml,
            // additional files at their repo-relative path), so the -f path is
            // used AS-IS; basename-collapsing would break nested additional files.
            const safeRel = local.replace(/\\/g, '/');
            const abs = path.resolve(candidateAbs, safeRel);
            if (!isPathWithinBase(abs, candidateAbs)) {
                return { ok: false, error: `Compose path escapes the candidate dir: ${local}` };
            }
            args.push('-f', safeRel);
        }
        args.push('-p', stackName);
        if (contextDir) {
            const baseResolved = path.resolve(candidateAbs);
            const ctxAbs = path.resolve(baseResolved, contextDir);
            if (!ctxAbs.startsWith(baseResolved + path.sep)) {
                return { ok: false, error: 'Context directory escapes the candidate dir.' };
            }
            args.push('--project-directory', ctxAbs);
        }
        try {
            args.push(...(await candidateValidationEnvFileArgs({
                stackName,
                nodeId,
                candidateAbs,
                contextDir,
                syncEnv,
            })));
        } catch (err) {
            return { ok: false, error: (err as Error).message || 'Invalid project env file configuration.' };
        }
        const envFiles = args.filter((_arg, i) => args[i - 1] === '--env-file');
        const discovery = ComposeInputDiscoveryService.getInstance();
        const settingRefusal = await discovery.composeFileVariableRefusal(candidateAbs, localFiles, contextDir, envFiles);
        if (settingRefusal !== null) return { ok: false, error: settingRefusal, whenDecrypted: settingRefusal };
        const { refusal, hostFileKeys } = await discovery.checkStagedProject(candidateAbs, localFiles, contextDir, ownEnvFiles(nodeId, stackName));
        if (refusal !== null) return { ok: false, error: refusal, whenDecrypted: WITHHELD_STAGED_REFUSAL };
        return { ok: true, args, hostFileKeys };
    }

    /** Validate the staged candidate with the invocation deploy will use. Candidate validation gets a 30s budget. */
    private async validateCandidate(
        stackName: string,
        candidateRelPath: string,
        composePaths: string[],
        contextDir: string | null,
        syncEnv: boolean,
        validationRoot?: string,
    ): Promise<{ ok: boolean; error?: string; whenDecrypted?: string }> {
        const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
        const managedRoot = path.resolve(stackManagedRoot(stackName));
        const stagedAbs = path.resolve(managedRoot, candidateRelPath);
        // Inline barrier ahead of the reads below (CodeQL path-injection).
        if (!stagedAbs.startsWith(managedRoot + path.sep)) return { ok: false, error: 'Invalid candidate path' };
        const candidateAbs = validationRoot ?? stagedAbs;
        const invocation = await this.candidateInvocation(stackName, candidateAbs, composePaths, contextDir, syncEnv);
        if (!invocation.ok) return invocation;
        const { hostFileKeys } = invocation;
        const args = [...invocation.args, 'config', '--quiet'];
        try {
            await assertComposeInputsWithinExpansionLimits({
                cwd: candidateAbs,
                invocation: args,
            });
        } catch (err) {
            if (err instanceof ComposeExpansionRefusal) {
                return { ok: false, error: err.message };
            }
            throw err;
        }
        const result = await this.runDockerCompose(args, candidateAbs, 30_000);
        if (result.code === 0) return { ok: true };
        const timedOut = result.stderr.includes('Validation timed out');
        const timeoutHint = timedOut ? ' (docker compose config timed out after 30s)' : '';
        const messageOf = (run: typeof result) => publicComposeValidationError(run.stderr, run.code, candidateAbs, dataDir);
        // A run that was not admitted never started Compose.
        const error = hostFileKeys.length === 0 || result.notAdmitted
            ? messageOf(result)
            : timedOut ? 'Docker Compose did not finish its check of this project' : await hostFileFailure(hostFileKeys, async () => {
                const rerun = await this.runDockerCompose([...args, '--no-env-resolution'], candidateAbs, 30_000);
                return rerun.code === 0 ? null : messageOf(rerun);
            });
        return { ok: false, error: `${error}${timeoutHint}` };
    }

    /**
     * Validate a staged candidate, decrypting SOPS inputs into an overlay
     * first. The overlay is removed before this returns, including when
     * compose config fails. Live and staged files stay ciphertext. A failure
     * is reported as WITHHELD_DECRYPTED_DIAGNOSTIC rather than Compose's own
     * message, because the overlay held decrypted content for this attempt. Only
     * an error with a `whenDecrypted` text says more.
     */
    private async validateStagedCandidate(args: {
        stackName: string;
        candidateRelPath: string;
        composePaths: string[];
        contextDir: string | null;
        syncEnv: boolean;
        inputs: ComposeInputEntry[];
        applicationId: string;
        commitSha: string;
        generationId: string;
        sourceRoot: string;
    }): Promise<{ ok: boolean; error?: string }> {
        const validate = (root?: string) => this.validateCandidate(
            args.stackName,
            args.candidateRelPath,
            args.composePaths,
            args.contextDir,
            args.syncEnv,
            root,
        );
        const validateAsStaged = async () => {
            const { ok, error } = await validate();
            return error === undefined ? { ok } : { ok, error };
        };
        if (!manifestInputsNeedOverlay({ inputs: args.inputs })) return validateAsStaged();
        const overlay = await buildGitOpsDecryptOverlay({
            stackName: args.stackName,
            nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
            applicationId: args.applicationId,
            generationId: args.generationId,
            commitSha: args.commitSha,
            sourceRoot: args.sourceRoot,
            manifest: { inputs: args.inputs },
        });
        if (!overlay) return validateAsStaged();
        // Reaching this point means the overlay decrypted at least one managed
        // input (buildGitOpsDecryptOverlay returns null when none qualifies and
        // throws when one cannot be decrypted), so a failing validation is
        // withheld wholesale rather than returned.
        try {
            const { ok, error, whenDecrypted } = await validate(overlay.overlayDir);
            if (ok || !error) return { ok };
            return { ok: false, error: whenDecrypted ?? WITHHELD_DECRYPTED_DIAGNOSTIC };
        } catch {
            // A thrown validation error is withheld for the same reason: the
            // overlay held decrypted content for this attempt, and an error
            // wrapped around a Compose diagnostic would leak it.
            throw new Error(WITHHELD_DECRYPTED_DIAGNOSTIC);
        } finally {
            await destroyGitOpsOverlay(overlay.binding);
        }
    }

    /**
     * The services a staged candidate would run, with their images, hooks and
     * platforms, read the way its deploy will read them. Encrypted inputs are
     * decrypted in an overlay for this read only. A Blueprint candidate is read
     * with every profile, because each node it goes to activates its own.
     */
    async stagedCandidatePlatforms(
        stackName: string,
        app: GitOpsApplicationRow,
        generation: GitOpsGenerationRow,
    ): Promise<ProjectPlatforms> {
        const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
        const managedRoot = path.resolve(stackManagedRoot(stackName));
        const candidateAbs = path.resolve(managedRoot, generation.candidate_dir);
        if (!candidateAbs.startsWith(managedRoot + path.sep)) throw new Error('the staged candidate is not in its folder');
        const read = async (root: string) => {
            const composePaths: string[] = app.compose_paths_json ? JSON.parse(app.compose_paths_json) : [];
            const invocation = await this.candidateInvocation(stackName, root, composePaths, app.context_dir, app.sync_env === 1);
            if (!invocation.ok) throw new Error('Sencho could not render the staged Compose files');
            const args = invocation.args.slice(1);
            if (app.target_mode === 'blueprint') args.unshift('--profile', '*');
            else if (app.sync_env !== 1 && !args.includes('--env-file')) args.push(...await this.keptEnvFileArgs(stackName, nodeId, root));
            return ComposeService.getInstance(nodeId).projectPlatforms(stackName, { cwd: root, args });
        };
        const capability = parseSecretCapabilityFromJson(generation.secret_capability_json);
        const inputs = capability ? sopsInputsFromCapability(capability) : [];
        if ('error' in inputs) throw new Error('the encrypted files of the staged candidate could not be read');
        const overlay = manifestInputsNeedOverlay({ inputs })
            ? await buildGitOpsDecryptOverlay({
                stackName,
                nodeId,
                applicationId: app.id,
                generationId: generation.id,
                commitSha: generation.commit_sha,
                sourceRoot: candidateAbs,
                manifest: { inputs },
            })
            : null;
        if (!overlay) return read(candidateAbs);
        try {
            return await read(overlay.overlayDir);
        } finally {
            await destroyGitOpsOverlay(overlay.binding);
        }
    }

    /**
     * The `.env` of the stack folder, for a candidate that holds none. The
     * deploy that follows keeps that file, and Compose reads it there.
     */
    private async keptEnvFileArgs(stackName: string, nodeId: number, candidateRoot: string): Promise<string[]> {
        const composeDir = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId));
        const kept = path.resolve(composeDir, stackName, '.env');
        // Inline barrier at the access sink (CodeQL path-injection).
        if (!kept.startsWith(composeDir + path.sep)) throw new Error('Invalid stack path');
        const exists = async (file: string) => {
            try {
                await fsPromises.access(file);
                return true;
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
                throw err;
            }
        };
        return !await exists(path.join(candidateRoot, '.env')) && await exists(kept) ? ['--env-file', kept] : [];
    }

    /**
     * Reason to refuse promotion when the generation's stored capability
     * does not cover the encrypted inputs about to be published. Null when
     * the stored evidence is sufficient.
     */
    private capabilityPromotionBlock(
        stackName: string,
        applicationId: string,
        inputs: ComposeInputEntry[],
        storedJson: string | null,
    ): string | null {
        const result = buildSecretCapability({
            policy: getEncryptedSourcePolicy(stackName),
            inputs,
            applicationId,
            stackName,
        });
        if (result.refusal) return result.refusal.reason;
        if (capabilityUnderstatesEncryption(parseSecretCapabilityFromJson(storedJson), result.capability)) {
            return STALE_SECRET_CAPABILITY_MESSAGE;
        }
        return null;
    }

    /**
     * A validation render opens the candidate's files, so it is admitted
     * against a data restore's directory fences (see prepareComposeAdmission)
     * and the runner is called in the same synchronous step, which spawns at
     * once. The lease is held until the run has answered. A refused
     * validation is a failed one, worded by the fence: the runner answers
     * with an exit result, never a rejection. `notAdmitted` marks it.
     */
    private async runDockerCompose(
        args: string[],
        cwd: string,
        timeoutMs: number,
    ): Promise<Awaited<ReturnType<typeof spawnDockerCompose>> & { notAdmitted?: boolean }> {
        let lease: FsWorkLeaseLike;
        try {
            lease = (await prepareComposeAdmission({ cwd, args })).admit();
        } catch (err) {
            return { code: -1, stdout: '', stderr: (err as Error)?.message ?? String(err), notAdmitted: true };
        }
        let run: ReturnType<typeof spawnDockerCompose>;
        try {
            run = spawnDockerCompose(args, cwd, timeoutMs);
        } catch (err) {
            lease.release();
            throw err;
        }
        try {
            return await run;
        } finally {
            lease.release();
        }
    }

    /**
     * The files that the project in the stack folder names and Compose can quote.
     * An env or label file inside the folder counts too: the repository need not
     * hold it, an optional one for example. Everything is returned for a folder
     * that cannot be read the way Compose reads it.
     */
    async liveProjectReads(stackName: string, nodeId: number): Promise<ProjectReads> {
        const everything = UNREAD_PROJECT;
        try {
            const composeDir = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId));
            // The name as the compose folder lists it, not as the caller spells it.
            const folder = (await fsPromises.readdir(composeDir)).find((name) => name === stackName);
            if (folder === undefined) return everything;
            const stackDir = path.resolve(composeDir, folder);
            const spec = DatabaseService.getInstance().getGitSource(stackName)?.applied_deploy_spec;
            const files = spec?.files.length ? spec.files : [PRIMARY_COMPOSE_FILENAME];
            const contextDir = spec?.contextDir ?? null;
            const envFiles = (await authoredComposeEnvFileArgs(stackName, nodeId)).filter((arg) => arg !== '--env-file');
            const discovery = ComposeInputDiscoveryService.getInstance();
            const primary = path.resolve(stackDir, files[0]);
            // Inline barriers at the access sink (CodeQL path-injection).
            if (!stackDir.startsWith(composeDir + path.sep) || !primary.startsWith(composeDir + path.sep)) return everything;
            await fsPromises.access(primary);
            if (await discovery.composeFileVariableRefusal(stackDir, files, contextDir, envFiles) !== null) return everything;
            const { refusal, ...reads } = await discovery.checkStagedProject(stackDir, files, contextDir, ownEnvFiles(nodeId, stackName));
            return refusal === null ? reads : everything;
        } catch (err) {
            console.warn(
                '[GitSource] Could not list the files that the project of %s names: %s',
                sanitizeForLog(stackName),
                sanitizeForLog(getErrorMessage(err, 'unknown')),
            );
            return everything;
        }
    }

    /**
     * Check the stack folder with the invocation a rollback capture and a
     * deploy use, when it names env or label files, so a project that Compose
     * does not accept stops before them.
     */
    private async assertServiceFilesReadable(stackName: string, nodeId: number): Promise<void> {
        if ((await this.liveProjectReads(stackName, nodeId)).fileKeys.length === 0) return;
        await ComposeService.getInstance(nodeId).validateExactComposeInvocation(stackName);
    }

    /**
     * `assertServiceFilesReadable` for the deploy of an applied project. A
     * project with encrypted files deploys from a decrypt overlay, which shows
     * no Compose output, so there is nothing to check for it.
     */
    async assertDeployFilesReadable(stackName: string, nodeId: number): Promise<void> {
        // Notes what the containers will hold; no Compose command does for an overlay.
        await gitProjectReads(stackName, nodeId);
        const src = DatabaseService.getInstance().getGitSource(stackName);
        const manifest = src
            ? await GitProjectManifestService.getInstance().readManifest(stackName, src.repo_url, src.branch)
            : null;
        if (manifest !== null && !('corrupt' in manifest) && manifestInputsNeedOverlay(manifest)) return;
        await this.assertServiceFilesReadable(stackName, nodeId);
    }

    private async deployContextWithOptionalOverlay(args: {
        stackName: string;
        nodeId: number;
        applicationId: string | null;
        generationId: string | null;
        commitSha: string;
        manifest: GitProjectManifest;
        source: DeployInvocationContext['source'];
        actor: string | null | undefined;
        gitopsDeployOperationId?: string;
    }): Promise<{ ctx: DeployInvocationContext; destroyOverlay: () => Promise<void> }> {
        const base: DeployInvocationContext = {
            source: args.source,
            actor: args.actor ?? null,
            gitopsDeployOperationId: args.gitopsDeployOperationId,
        };
        if (!args.applicationId || !args.generationId || !manifestInputsNeedOverlay(args.manifest)) {
            return { ctx: base, destroyOverlay: async () => {} };
        }
        const sourceRoot = path.join(NodeRegistry.getInstance().getComposeDir(args.nodeId), args.stackName);
        const overlay = await buildGitOpsDecryptOverlay({
            stackName: args.stackName,
            nodeId: args.nodeId,
            applicationId: args.applicationId,
            generationId: args.generationId,
            commitSha: args.commitSha,
            operationId: args.gitopsDeployOperationId ?? newOverlayOperationId(),
            sourceRoot,
            manifest: args.manifest,
        });
        if (!overlay) {
            return { ctx: base, destroyOverlay: async () => {} };
        }
        return {
            ctx: {
                ...base,
                overlayDir: overlay.overlayDir,
                overlayBinding: overlay.binding,
                gitopsDeployOperationId: args.gitopsDeployOperationId ?? overlay.operationId,
            },
            destroyOverlay: () => destroyGitOpsOverlay(overlay.binding),
        };
    }

    // ─── Hashing + diff ──────────────────────────────────────────────────────

    public hashContent(files: ComposeFile[], env: string | null): string {
        // Hash the ordered file CONTENTS (NUL-separated) plus env. Paths are
        // deliberately excluded: create/apply hash the fetched files (repo paths)
        // while pull hashes the on-disk files (materialized paths, primary ->
        // compose.yaml), so including paths would make the two disagree and flag a
        // clean multi-file stack as locally edited. Content order already changes
        // the hash on reorder, and a reorder is a config change that re-applies.
        // Single-file keeps the legacy (content + env) shape, byte-stable on upgrade.
        const h = crypto.createHash('sha256');
        if (files.length === 1) {
            h.update(files[0].content);
        } else {
            for (const f of files) {
                h.update(f.content);
                h.update('\x00');
            }
        }
        h.update('\x00');
        h.update(env ?? '');
        return h.digest('hex');
    }

    /**
     * The deploy-time spec for an ordered file set. Single-file stacks with no
     * context dir get `null`, so runtime stays plain `docker compose` auto-discovery.
     */
    private deriveAppliedSpec(composePaths: string[], contextDir: string | null): GitSourceAppliedSpec | null {
        if (composePaths.length <= 1 && !contextDir) return null;
        return { files: gitSourceLocalComposeFiles(composePaths), contextDir: contextDir ?? null };
    }

    /** Encrypt the candidate as a v4 pending blob (files + inventory + plan identity). */
    private encodePendingCompose(
        files: ComposeFile[],
        contextDir: string | null,
        candidateRelPath: string | null,
        inventory: InventoryResult | null,
        plan: {
            fingerprint: string;
            schemaVersion: number;
            operationId: string;
            reviewedLive?: Array<{ pathKey: string; liveHash: string | null }>;
        },
    ): string {
        return this.crypto.encrypt(JSON.stringify({
            v: 4,
            files,
            contextDir,
            candidateRelPath,
            inventory,
            planFingerprint: plan.fingerprint,
            planSchemaVersion: plan.schemaVersion,
            operationId: plan.operationId,
            reviewedLive: plan.reviewedLive ?? [],
        }));
    }

    /**
     * Decrypt a stored pending compose blob. v4 is the classified-plan format.
     * v3 / v2 / plaintext are recognized so apply can refuse them as LEGACY_PENDING
     * instead of treating them as a reviewable plan.
     */
    private decodePendingCompose(stored: string): {
        version: 2 | 3 | 4 | 'plaintext';
        files: ComposeFile[];
        contextDir: string | null;
        candidateRelPath: string | null;
        inventory: InventoryResult | null;
        planFingerprint: string | null;
        planSchemaVersion: number | null;
        operationId: string | null;
        reviewedLive: Array<{ pathKey: string; liveHash: string | null }>;
    } {
        const raw = this.crypto.decrypt(stored);
        if (raw.startsWith('{"v":4')) {
            try {
                const parsed = JSON.parse(raw) as {
                    v: number;
                    files?: ComposeFile[];
                    contextDir?: string | null;
                    candidateRelPath?: string | null;
                    inventory?: InventoryResult | null;
                    planFingerprint?: string;
                    planSchemaVersion?: number;
                    operationId?: string;
                    reviewedLive?: Array<{ pathKey: string; liveHash: string | null }>;
                };
                const inventoryValid =
                    parsed.inventory === null ||
                    (parsed.inventory !== undefined &&
                        Array.isArray(parsed.inventory.inputs) &&
                        Array.isArray(parsed.inventory.refusals) &&
                        Array.isArray(parsed.inventory.buildContexts));
                const reviewedLive = this.parseReviewedLive(parsed.reviewedLive);
                if (Array.isArray(parsed.files) && parsed.files.length > 0 && inventoryValid && reviewedLive !== null) {
                    return {
                        version: 4,
                        files: parsed.files,
                        contextDir: parsed.contextDir ?? null,
                        candidateRelPath: typeof parsed.candidateRelPath === 'string' ? parsed.candidateRelPath : null,
                        inventory: parsed.inventory ?? null,
                        planFingerprint: typeof parsed.planFingerprint === 'string' ? parsed.planFingerprint : null,
                        planSchemaVersion: typeof parsed.planSchemaVersion === 'number' ? parsed.planSchemaVersion : null,
                        operationId: typeof parsed.operationId === 'string' ? parsed.operationId : null,
                        reviewedLive,
                    };
                }
            } catch (e) {
                console.error('[GitSource] pending compose blob carried the v4 marker but failed to parse:', (e as Error).message);
            }
            throw new GitSourceError('PLAN_UNAVAILABLE', 'Pending update cannot be reviewed; pull again.');
        }
        if (raw.startsWith('{"v":3')) {
            try {
                const parsed = JSON.parse(raw) as { v: number; files?: ComposeFile[]; contextDir?: string | null; candidateRelPath?: string | null; inventory?: InventoryResult | null };
                const inventoryValid =
                    parsed.inventory === null ||
                    (parsed.inventory !== undefined &&
                        Array.isArray(parsed.inventory.inputs) &&
                        Array.isArray(parsed.inventory.refusals) &&
                        Array.isArray(parsed.inventory.buildContexts));
                if (Array.isArray(parsed.files) && parsed.files.length > 0 && inventoryValid) {
                    return {
                        version: 3,
                        files: parsed.files,
                        contextDir: parsed.contextDir ?? null,
                        candidateRelPath: typeof parsed.candidateRelPath === 'string' ? parsed.candidateRelPath : null,
                        inventory: parsed.inventory ?? null,
                        planFingerprint: null,
                        planSchemaVersion: null,
                        operationId: null,
                        reviewedLive: [],
                    };
                }
            } catch (e) {
                console.error('[GitSource] pending compose blob carried the v3 marker but failed to parse:', (e as Error).message);
            }
            throw new GitSourceError('PLAN_UNAVAILABLE', 'Pending update cannot be reviewed; pull again.');
        }
        if (raw.startsWith('{"v":2')) {
            try {
                const parsed = JSON.parse(raw) as { v: number; files?: ComposeFile[]; contextDir?: string | null };
                if (Array.isArray(parsed.files) && parsed.files.length > 0) {
                    return {
                        version: 2,
                        files: parsed.files,
                        contextDir: parsed.contextDir ?? null,
                        candidateRelPath: null,
                        inventory: null,
                        planFingerprint: null,
                        planSchemaVersion: null,
                        operationId: null,
                        reviewedLive: [],
                    };
                }
            } catch (e) {
                console.error('[GitSource] pending compose blob carried the v2 marker but failed to parse; treating as legacy:', (e as Error).message);
            }
        }
        return {
            version: 'plaintext',
            files: [{ path: PRIMARY_COMPOSE_FILENAME, content: raw }],
            contextDir: null,
            candidateRelPath: null,
            inventory: null,
            planFingerprint: null,
            planSchemaVersion: null,
            operationId: null,
            reviewedLive: [],
        };
    }

    private parseReviewedLive(
        raw: Array<{ pathKey: string; liveHash: string | null }> | undefined,
    ): Array<{ pathKey: string; liveHash: string | null }> | null {
        if (!Array.isArray(raw)) return null;
        const parsed: Array<{ pathKey: string; liveHash: string | null }> = [];
        for (const row of raw) {
            if (!row || typeof row.pathKey !== 'string') return null;
            if (row.liveHash !== null && typeof row.liveHash !== 'string') return null;
            parsed.push({ pathKey: row.pathKey, liveHash: row.liveHash });
        }
        return parsed;
    }

    private reviewedLiveFromPlan(plan: GitChangePlan): Array<{ pathKey: string; liveHash: string | null }> {
        return plan.operations
            .filter((op) => op.op !== 'invocation')
            .map((op) => ({ pathKey: op.pathKey, liveHash: op.liveHash }));
    }

    private reviewedLiveMap(
        rows: Array<{ pathKey: string; liveHash: string | null }> | null | undefined,
    ): Map<string, string | null> {
        const map = new Map<string, string | null>();
        for (const row of rows ?? []) {
            map.set(row.pathKey.toLowerCase(), row.liveHash);
        }
        return map;
    }

    /**
     * Write an ordered compose file set to a stack on disk: the primary to the
     * root compose.yaml, each additional file to its repo-relative path. Creates
     * the context dir when set, writes the env file when syncing, removes files
     * that the previous applied spec materialized but the new set drops, and
     * returns the deploy spec to persist.
     */
    private async materialize(
        stackName: string,
        composeFiles: ComposeFile[],
        contextDir: string | null,
        syncEnv: boolean,
        envContent: string | null,
        prevSpec: GitSourceAppliedSpec | null,
    ): Promise<GitSourceAppliedSpec | null> {
        // The compose layers land one at a time. The bracket tells the mesh
        // declaration reader that the set is mid-rewrite, so a service moving
        // between layers does not read as removed.
        return FileSystemService.getInstance().publishDeclarationSet(stackName, () => this.writeMaterializedFiles(
            stackName, composeFiles, contextDir, syncEnv, envContent, prevSpec,
        ));
    }

    private async writeMaterializedFiles(
        stackName: string,
        composeFiles: ComposeFile[],
        contextDir: string | null,
        syncEnv: boolean,
        envContent: string | null,
        prevSpec: GitSourceAppliedSpec | null,
    ): Promise<GitSourceAppliedSpec | null> {
        const fsSvc = FileSystemService.getInstance();
        const localFiles = gitSourceLocalComposeFiles(composeFiles.map(f => f.path));

        await fsSvc.saveStackContent(stackName, composeFiles[0].content);
        for (let i = 1; i < composeFiles.length; i++) {
            await fsSvc.writeStackFile(stackName, localFiles[i], composeFiles[i].content);
        }

        if (contextDir) {
            await fsSvc.mkdirStackPath(stackName, contextDir);
        }

        if (syncEnv && envContent !== null) {
            await fsSvc.saveEnvContent(stackName, envContent);
        }

        // Stale cleanup: remove additional files the previous apply wrote that are
        // no longer in the set. Re-validate each as a safe relative path and never
        // touch the primary compose.yaml.
        if (prevSpec) {
            const keep = new Set(localFiles);
            for (const old of prevSpec.files) {
                if (old === PRIMARY_COMPOSE_FILENAME || keep.has(old)) continue;
                if (!isValidRelativeStackPath(old) || old === '') continue;
                await fsSvc.deleteStackPath(stackName, old);
            }
        }

        // Materializing changes the compose/env files on disk, which can add or
        // remove declared mounts, so the file-root allowlist must be recomputed.
        // GitSourceService is default-node scoped (it uses the default
        // FileSystemService instance), so invalidate the default node's cache.
        StackFileRootsService.getInstance().invalidate(stackName);

        return this.deriveAppliedSpec(composeFiles.map(f => f.path), contextDir);
    }

    // ─── Pull / apply ────────────────────────────────────────────────────────

    /**
     * A short, log-friendly token for an operation id. A reserved id
     * (`<applicationId>:attempt:<seq>` or `<trigger>:<intent>:<deliveryId>`)
     * repeats the same prefix across every attempt on one stack, so only the
     * suffix after the last colon tells two attempts apart. A plain UUID has
     * no such suffix, so its leading characters are used instead.
     */
    private static shortOperationId(operationId: string): string {
        const lastColon = operationId.lastIndexOf(':');
        return lastColon === -1 ? operationId.slice(0, 8) : operationId.slice(lastColon + 1);
    }

    public async pull(stackName: string, opts: { actor?: string } = {}): Promise<ManualPullResult> {
        // Guarded by the per-stack mutex (see withStackLock). Without this, a
        // concurrent delete-source + pull can land a pending row on a stack
        // whose config row has just been removed.
        const actor = opts.actor ?? 'unknown';
        this.refuseIfClaimedByBlueprint(stackName);

        // Reservation and coalescing need a real gitops application to attach a
        // durable attempt to, the same definition pullLocked itself uses to
        // decide whether it has any gitops bookkeeping to do at all.
        const gitopsApp = this.gitopsApplicationFor(stackName);
        const doPull = this.doPullWork(stackName, actor, gitopsApp?.id);
        if (!gitopsApp) {
            this.refuseUntrackedSource(stackName, actor, 'fetch', true);
            return { ...await doPull(), reconcile: GitSourceService.noApplicationResult() };
        }

        const request: ReconcileRequest = { intent: 'fetch', applicationId: gitopsApp.id, stackName, trigger: 'manual', actor };
        const submission = await this.submitExecution(
            this.inFlightFetches,
            request,
            doPull,
            (outcome) => this.fetchExecutionResult(stackName, outcome),
        );
        const value = GitSourceService.valueFromSubmission(submission);
        return {
            ...value,
            reconcile: GitSourceService.settlementResultFromSubmission(submission),
        };
    }

    /** Report an explicit unknown result when this submission's settlement failed. */
    private static settlementResultFromSubmission<T>(submission: ExecutionSubmission<T>): ReconcileResult {
        if (submission.kind === 'replayed') return submission.result;
        if (submission.settled) return submission.execution.result;
        return GitSourceService.unsettledResult();
    }

    private static unsettledResult(): ReconcileResult {
        return {
            outcome: 'unknown',
            reason: 'The pull succeeded, but its result could not be durably recorded; the attempt will be settled by recovery.',
            nextAction: 'retry',
        };
    }

    /**
     * The shared fetch work closure: the per-stack lock plus pullLocked
     * itself, reporting a real failure to the server console and to the
     * stack's activity feed here rather than in each producer, so it is
     * recorded exactly once no matter which fetch-intent producer (pull(),
     * reconcile()) owns the reservation that ends up leading. Kept as one
     * factory so pull() and reconcile()'s fetch path run the literal same
     * closure shape, which is what lets them join the same coalescing map
     * (inFlightFetches) in the first place: two producers can only coalesce
     * onto one execution if that execution really is the same work.
     */
    private doPullWork(stackName: string, actor: string, applicationId?: string): (operationId?: string) => Promise<PullResult> {
        return (operationId?: string) => this.withStackLock(stackName, async () => {
            try {
                if (applicationId) this.assertLiveApplication(stackName, applicationId);
                return await this.pullLocked(stackName, actor, operationId);
            } catch (e) {
                console.error(`[GitSource] fetch failed for ${sanitizeForLog(stackName)}:`, e instanceof Error ? e.message : String(e));
                this.recordGitActivity(
                    stackName,
                    'git_pull_failed',
                    `Git pull failed for ${stackName}`,
                    actor,
                    'error',
                    operationId ? { operationId } : undefined,
                );
                throw e;
            }
        });
    }

    /**
     * The GitOps Direct application tracking this stack, or null when there is none.
     *
     * Converted Blueprint sources are resolved through liveSourceApplication
     * instead. Stacks that predate the revision-state model have no
     * application until migration runs, so every producer is a no-op for
     * them rather than inventing an application from configuration alone.
     */
    private gitopsApplicationFor(stackName: string): GitOpsApplicationRow | null {
        const app = GitOpsStore.getInstance().getLiveDirectApplication(stackName);
        return app && app.lifecycle_status === 'active' ? app : null;
    }

    private sourceStackName(app: GitOpsApplicationRow): string | null {
        return app.stack_name ?? app.configured_source_stack_name;
    }

    private isLiveSourceFor(stackName: string, applicationId: string): boolean {
        return this.liveSourceApplication(stackName)?.id === applicationId;
    }

    /** Active Direct or converted Blueprint source used for fetch bookkeeping. */
    private activeSourceApplication(stackName: string): GitOpsApplicationRow | null {
        const app = this.liveSourceApplication(stackName);
        return app && app.lifecycle_status === 'active' ? app : null;
    }

    /**
     * Whether a live Direct application still holds this stack name.
     *
     * Converted Blueprint claims are refused separately via
     * refuseIfClaimedByBlueprint. Wider than `gitopsApplicationFor`, which
     * only reports usable Direct applications. A `creating` row left by a
     * crash the boot sweep could not settle still occupies the unique
     * live-application index, so activating over it would fail the whole
     * save with an internal constraint message.
     */
    private gitopsNameHeld(stackName: string): boolean {
        return !!GitOpsStore.getInstance().getLiveDirectApplication(stackName);
    }

    private liveSourceApplication(stackName: string): GitOpsApplicationRow | undefined {
        return GitOpsStore.getInstance().getLiveSourceApplication(stackName);
    }

    private refuseIfClaimedByBlueprint(stackName: string): void {
        if (!GitOpsStore.getInstance().getLiveBlueprintApplicationBySourceStack(stackName)) return;
        throw new GitSourceError(
            'SOURCE_CLAIMED_BY_BLUEPRINT',
            'This Git source is bound to a Blueprint. Retire or detach the binding before changing it here.',
        );
    }

    private gitopsEnvelope(operationId: string, actor: string, trigger: string) {
        return { operationId, actor, trigger, at: Date.now() };
    }

    /**
     * Record a GitOps transition without letting it break the operation it
     * describes.
     *
     * The store is the record of what happened, not the mechanism that makes it
     * happen, so a rejected transition must not fail a fetch or an apply that
     * has already touched the filesystem. The rejection is logged loudly
     * because it means the recorded state has drifted from reality.
     */
    private recordGitOps(stackName: string, what: string, write: () => void): boolean {
        try {
            write();
            return true;
        } catch (error) {
            console.error(
                `[GitOps] Could not record ${what} for ${sanitizeForLog(stackName)}:`,
                errorForLog(error),
            );
            return false;
        }
    }

    /**
     * Close an operation whose terminal transition was rejected.
     *
     * A start that never terminates leaves the source reporting work in
     * progress and offering no actions, permanently. When the real terminal
     * event cannot be recorded, the next best truth is that we lost track:
     * clear the operation and stamp a failure the projection can render, so the
     * operator sees an error they can retry instead of a spinner.
     */
    private abandonGitOpsOperation(
        stackName: string,
        applicationId: string,
        envelope: ReturnType<GitSourceService['gitopsEnvelope']>,
    ): void {
        this.recordGitOps(stackName, 'lost-track fallback', () => {
            GitOpsTransitions.getInstance().applyFailed(applicationId, 'bookkeeping_rejected', envelope);
        });
    }

    private async pullLocked(stackName: string, actor: string, operationId?: string): Promise<PullResult> {
        const db = DatabaseService.getInstance();
        const src = db.getGitSource(stackName);
        if (!src) throw new GitSourceError('GIT_ERROR', 'No Git source configured for this stack.');
        const gitopsApp = this.activeSourceApplication(stackName);
        // fetchStarted has its own suspension guard, but recordGitOps swallows
        // its rejection (so a fetch that already touched the filesystem is never
        // failed out from under itself), which would let a suspended source keep
        // cloning and staging pending updates. Stop before any of that starts.
        if (gitopsApp?.suspended_at) {
            throw new GitSourceError('OPERATION_IN_FLIGHT', `Reconciliation is suspended for ${stackName}.`);
        }
        // A caller that reserved a durable attempt for this fetch passes its own
        // operation id in, so the attempt and every stage of gitops evidence it
        // produces share one identity. A direct low-level call that reserved
        // nothing still gets an id of its own.
        const gitopsOperationId = operationId ?? crypto.randomUUID();
        const gitopsEnv = this.gitopsEnvelope(gitopsOperationId, actor, 'pull');
        // A fetch that starts and never terminates is worse than one that is
        // never recorded: fetchStarted refuses to open a second operation, so
        // every later pull silently stops being tracked until a restart.
        let fetchOpen = false;
        if (gitopsApp) {
            fetchOpen = this.recordGitOps(stackName, 'fetch start', () => {
                GitOpsTransitions.getInstance().fetchStarted(gitopsApp.id, gitopsEnv);
            });
        }
        // The classified error code travels with the failure transition so the
        // controller can later tell a transient network condition from a
        // permanent one when it decides whether to schedule a retry.
        let fetchFailureCode: GitSourceErrorCode | undefined;
        const closeFetch = (): void => {
            if (!gitopsApp || !fetchOpen) return;
            fetchOpen = false;
            this.recordGitOps(stackName, 'fetch failure', () => {
                GitOpsTransitions.getInstance().fetchFailed(gitopsApp.id, gitopsEnv, fetchFailureCode);
            });
        };

        try {
            return await this.pullLockedBody(stackName, actor, src, {
                app: gitopsApp,
                operationId: gitopsOperationId,
                envelope: gitopsEnv,
                markSettled: () => { fetchOpen = false; },
                abandon: closeFetch,
            });
        } catch (e) {
            // A decrypt failure is a repository-content failure with its own
            // class, not an unclassified fetch error: the operator must see it
            // and the controller must not treat it as a transient git fault.
            const failure = asGitSourceFailure(e);
            if (failure instanceof GitSourceError) fetchFailureCode = failure.code;
            closeFetch();
            throw failure;
        }
    }

    private async pullLockedBody(
        stackName: string,
        actor: string,
        src: StackGitSource,
        gitops: {
            app: GitOpsApplicationRow | null;
            operationId: string;
            envelope: ReturnType<GitSourceService['gitopsEnvelope']>;
            markSettled: () => void;
            abandon: () => void;
        },
    ): Promise<PullResult> {
        const db = DatabaseService.getInstance();
        const diag = isDebugEnabled();
        const gitopsApp = gitops.app;
        const gitopsOperationId = gitops.operationId;
        const gitopsEnv = gitops.envelope;

        if (diag) {
            console.log(`[GitSource:diag] pull start stack=${stackName} branch=${src.branch} host=${repoHost(src.repo_url)}`);
        }

        const transportAuth = this.resolveTransportAuth(src);
        const manifestSvc = GitProjectManifestService.getInstance();
        // Object holder: property access is not narrowed by control-flow
        // analysis, so the closure assignment below stays visible.
        const materialization: { value: MaterializationResult | null } = { value: null };
        // Every throw from here on, including this fetch, is closed by the
        // caller's handler, so nothing is recorded locally.
        const priorIdentity = priorFetchIdentity(gitopsApp);
        const fetched: FetchResult = await this.fetchFromGit({
            repoUrl: src.repo_url,
            branch: src.branch,
            composePaths: src.compose_paths,
            envPath: src.sync_env ? src.env_path : null,
            token: transportAuth.token,
            sshAuth: transportAuth.sshAuth,
            caBundlePem: transportAuth.caBundlePem,
            hasPriorHistory: priorIdentity != null,
            priorIdentity,
            onClone: async (cloneDir, commitSha, envContent) => {
                materialization.value = await this.buildMaterialization(stackName, cloneDir, commitSha, src, envContent);
            },
        });

        const validation = materialization.value
            ? materialization.value.validation
            : await this.validateCompose(fetched.composeFiles, fetched.envContent, src.context_dir);

        let manifestSummary: ManifestSummary | null = null;
        const priorRead = await manifestSvc.readManifest(stackName, src.repo_url, src.branch);
        if (priorRead !== null && 'corrupt' in priorRead) {
            const identityMismatch = priorRead.corrupt.includes('identity');
            throw new GitSourceError(
                'GIT_ERROR',
                identityMismatch
                    ? `The managed-project manifest for ${stackName} is stamped for a different repository or branch. Detach the Git source, then re-link it to the current repository and branch.`
                    : `The managed-project manifest for ${stackName} cannot be trusted (${priorRead.corrupt}). Detach the Git source and re-link it to rebuild the managed project.`,
            );
        }
        const prior = priorRead;
        if (prior) manifestSummary = manifestSvc.summaryFrom(prior);

        let plan: GitChangePlan | null = null;
        if (materialization.value?.inventory) {
            plan = await this.computeChangePlan({
                stackName,
                commitSha: fetched.commitSha,
                mode: 'update',
                src,
                inventory: materialization.value.inventory,
                envContent: fetched.envContent,
                prior,
            });
        }

        // Record what this fetch resolved before the pending blob is written,
        // so the durable pointers and the operational pending store agree.
        let stagingRecorded = true;
        if (gitopsApp) {
            const outcomeRecorded = this.recordGitOps(stackName, 'fetch outcome', () => {
                const tx = GitOpsTransitions.getInstance();
                // One transaction: a candidate that exists without the fetch
                // that produced it would let a later apply accept the wrong
                // generation while the projection reports the older commit.
                DatabaseService.getInstance().getDb().transaction(() => {
                if (!validation.ok) {
                    tx.fetchedInvalid(gitopsApp.id, fetched.commitSha, gitopsEnv, fetched.resolvedRefKind);
                    return;
                }
                tx.fetched(gitopsApp.id, fetched.commitSha, gitopsEnv, fetched.resolvedRefKind);
                if (!materialization.value) return;
                const identity = directSourceIdentity({
                    repoUrl: src.repo_url,
                    branch: src.branch,
                    composePaths: src.compose_paths,
                    contextDir: src.context_dir,
                    syncEnv: src.sync_env,
                    envPath: src.env_path,
                });
                // A pull that resolves to exactly what the live candidate
                // already proposes (same commit, source fingerprint, plan
                // verdict, review requirement) must not mint a lookalike
                // generation and rewrite the candidate pointers. The staged
                // generation stands; only the fetch above is new. A candidate
                // for a different commit, or no candidate at all, mints anew
                // for a Direct source: staging after an apply is a new dispatch
                // cycle and needs its own generation to accept. A Blueprint
                // source keeps the accepted generation when this fetch still
                // matches it.
                //
                // A safety-held candidate counts as the expected state for an
                // automatic source even though its review flag reads 1: the
                // hold is durable and must survive repeat pulls of the same
                // commit. Minting a lookalike would clear the hold and re-run
                // the guard on every poll, churning generations and history.
                // A plan-blocked candidate carries no review meaning at all,
                // so its flag never takes part in the no-op identity.
                const reviewRequired = gitopsApp.source_policy !== 'automatic';
                const staged = gitopsApp.candidate_generation_id
                    ? GitOpsStore.getInstance().getGeneration(gitopsApp.candidate_generation_id)
                    : undefined;
                const reviewStateMatches = staged?.plan_blocked === 1
                    ? true
                    : reviewRequired
                        ? gitopsApp.review_required === 1
                        : gitopsApp.review_required === 0 || gitopsApp.review_block_reason !== null;
                // Same commit is not enough when the stored capability still
                // calls an encrypted input plaintext. Reuse would let apply
                // publish ciphertext while the direct-mutation guard sees no
                // recipients. The previous row stays; the new one carries the
                // recipients. A safety hold on the stale row is not reused.
                const capabilityCoversInputs = !capabilityUnderstatesEncryption(
                    parseSecretCapabilityFromJson(staged?.secret_capability_json ?? null),
                    materialization.value.secretCapability,
                );
                if (
                    staged &&
                    staged.commit_sha === fetched.commitSha &&
                    staged.materialization_fingerprint === identity.fingerprint &&
                    staged.plan_blocked === (plan?.blocked === true ? 1 : 0) &&
                    reviewStateMatches &&
                    capabilityCoversInputs &&
                    storedCandidateContentSha256(staged.compose_inputs_json) !== null
                ) {
                    return;
                }
                const accepted = gitopsApp.target_mode === 'blueprint'
                    && gitopsApp.candidate_generation_id === null
                    && gitopsApp.accepted_generation_id
                    ? GitOpsStore.getInstance().getGeneration(gitopsApp.accepted_generation_id)
                    : undefined;
                if (acceptedBlueprintGenerationMatches({
                    app: gitopsApp,
                    accepted,
                    commitSha: fetched.commitSha,
                    fingerprint: identity.fingerprint,
                    planBlocked: plan?.blocked === true,
                    freshDigest: candidateContentSha256FromDisk(
                        stackName,
                        materialization.value.candidateRelPath,
                        src.compose_paths,
                    ),
                })) {
                    return;
                }
                const generationId = newGitOpsId();
                const nextManifestVersion = (prior?.manifestVersion ?? 0) + 1;
                GitOpsStore.getInstance().insertGeneration(buildGenerationRow({
                    id: generationId,
                    applicationId: gitopsApp.id,
                    commitSha: fetched.commitSha,
                    identity,
                    configuredRef: src.branch,
                    resolvedRefKind: fetched.resolvedRefKind,
                    candidateRelPath: materialization.value.candidateRelPath,
                    appliedRelPath: appliedRelPathFor(fetched.commitSha, nextManifestVersion),
                    manifestVersion: nextManifestVersion,
                    // The candidate's own invocation. Recording the prior
                    // generation's would attribute one generation's facts to
                    // another, which is the whole failure this model prevents.
                    expectedInvocation: plan?.candidateInvocation ?? prior?.project.invocation ?? null,
                    changePlanFingerprint: plan?.fingerprint ?? null,
                    operationId: gitopsOperationId,
                    trigger: gitopsEnv.trigger,
                    actor,
                    at: gitopsEnv.at,
                    planBlocked: plan?.blocked === true,
                    composeInputs: composeInputsForCandidate(
                        stackName,
                        materialization.value.candidateRelPath,
                        src.compose_paths,
                    ),
                    sourcePolicyEvidence: { sourcePolicy: gitopsApp.source_policy },
                    secretCapabilityJson: encodeGitOpsJson(materialization.value.secretCapability),
                }));
                if (plan?.blocked) tx.sourceConflictBlocker(gitopsApp.id, generationId, gitopsEnv);
                else tx.candidateReady(gitopsApp.id, generationId, reviewRequired, gitopsEnv);
                })();
                gitops.markSettled();
            });
            // The pull itself succeeded; the files and the pending blob are
            // real. Closing the operation is what stops the source reporting a
            // fetch in flight for ever and locking out every later pull.
            stagingRecorded = outcomeRecorded;
            if (!outcomeRecorded) gitops.abandon();
        }

        const publicPlan = plan ? GitChangePlanService.getInstance().toPublic(plan) : null;
        const summary = plan ? GitChangePlanService.getInstance().toPendingSummary(plan) : null;
        db.setGitSourcePending(
            stackName,
            fetched.commitSha,
            this.encodePendingCompose(
                fetched.composeFiles,
                src.context_dir,
                materialization.value?.candidateRelPath ?? null,
                materialization.value?.inventory ?? null,
                {
                    fingerprint: plan?.fingerprint ?? '',
                    schemaVersion: GIT_CHANGE_PLAN_SCHEMA_VERSION,
                    // This fetch attempt's own id, not an independent one:
                    // applyLockedBody falls back to pending.operationId for
                    // its gitops transitions when its caller reserved no
                    // attempt, so that fallback has to inherit the real fetch
                    // attempt's lineage rather than an identity nothing else
                    // knows about.
                    operationId: gitopsOperationId,
                    reviewedLive: plan ? this.reviewedLiveFromPlan(plan) : [],
                },
            ),
            fetched.envContent !== null ? this.crypto.encrypt(fetched.envContent) : null,
            summary ? { fingerprint: summary.fingerprint, blocked: summary.blocked, summary: JSON.stringify(summary) } : undefined,
        );

        if (plan) {
            this.upsertGitPlanDrift(stackName, plan);
            const shortSha = fetched.commitSha.slice(0, 7);
            const fpPrefix = plan.fingerprint.slice(0, 12);
            // Nothing is announced here when the attempt has no staged result to
            // announce, because the settle that records it is the single entry
            // and this write would take its key. That is the case when the
            // staged project does not validate (no candidate was staged), and
            // when the staging transition was rejected: the abandon above
            // stamped the attempt failed, so announcing "ready" here would both
            // misreport the attempt and suppress the failure the settle is
            // about to write.
            if (!validation.ok || !stagingRecorded) {
                console.log(`[GitSource] Pull of ${sanitizeForLog(stackName)} at ${shortSha} announced no candidate: ${!stagingRecorded ? 'the staging transition was rejected' : validation.error ?? 'the project does not validate'}`);
            } else {
                // Read after the staging transition committed, so this is the
                // generation this fetch actually staged and the state it was
                // staged in: that pair is what identifies the candidate to the
                // bell. Looked up by application id, not by stack name:
                // gitopsApp may be a converted Blueprint source rather than a
                // Direct row, and reading it back the way it was found keeps the
                // live write on the same candidate key the settle derives.
                //
                // A blocked candidate is keyed the same way a reviewable one is.
                // It settles `blocked` on every poll for as long as the local
                // conflict stands, so on the attempt key it announced once per
                // poll, which is the repeat this key exists to stop.
                const staged = gitopsApp
                    ? GitOpsStore.getInstance().getApplication(gitopsApp.id) ?? null
                    : null;
                const candidate = staged
                    ? candidateIdentityFromApplication(staged)
                    : null;
                // No staged candidate means this fetch did not open a review.
                // The attempt key is new on every poll, so an accepted Blueprint
                // generation left in place would announce again for the same commit.
                if (candidate) {
                    this.recordGitActivity(
                        stackName,
                        plan.blocked ? 'git_plan_blocked' : 'git_pull_ready',
                        `Git ${plan.blocked ? 'plan blocked' : 'pull ready'} for ${stackName} (${shortSha}, op ${GitSourceService.shortOperationId(gitopsOperationId)}, plan ${fpPrefix})`,
                        actor,
                        plan.blocked ? 'warning' : undefined,
                        { operationId: gitopsOperationId, candidate },
                    );
                }
            }
        }

        console.log(`[GitSource] Pending update ready for ${stackName} at ${fetched.commitSha.slice(0, 7)} (validation=${validation.ok ? 'ok' : 'fail'}, blocked=${plan?.blocked ?? 'n/a'}, candidate=${materialization.value?.candidateRelPath ?? "none"})`);
        if (diag) {
            console.log(`[GitSource:diag] pull done stack=${stackName} sha=${fetched.commitSha.slice(0, 7)} validation=${validation.ok} blocked=${plan?.blocked ?? 'n/a'} candidate=${materialization.value !== null}`);
        }

        return {
            commitSha: fetched.commitSha,
            validation,
            refusals: manifestSvc.toPublicRefusals(materialization.value?.inventory.refusals ?? []),
            manifestSummary,
            candidateReady: materialization.value !== null && materialization.value.validation.ok,
            warnings: fetched.warnings,
            plan: publicPlan,
            planFingerprint: plan?.fingerprint ?? null,
        };
    }

    /**
     * Apply a pending pull. Idempotent under the per-stack mutex: if two
     * clients hit /apply concurrently, the second one sees cleared pending
     * columns and gets a clean error rather than double-writing.
     *
     * Deploy failure policy: once the compose file has been written to
     * disk, we never throw. Instead we return `deployed: false,
     * deployError: <message>` so the UI can clearly show "applied, but
     * deploy failed" and the caller can retry the deploy without having
     * to re-pull. Throwing here would leave the user with a changed disk
     * file and a confusing "apply failed" error message.
     */
    public async apply(
        stackName: string,
        commitSha: string,
        opts: GitApplyOpts = {},
    ): Promise<GitApplyResult> {
        // Resolved once, with applyLockedBody's own formula (its shouldDeploy),
        // so the coalesce key below and the deploy behavior actually executed
        // can never disagree: two calls that resolve to different deploy
        // behavior must never share a coalesce key, or one could silently
        // receive the other's deployed/not-deployed result.
        this.refuseIfClaimedByBlueprint(stackName);
        const resolvedDeploy = opts.deploy ?? DatabaseService.getInstance().getGitSource(stackName)?.auto_deploy_on_apply ?? false;
        const finalOpts: GitApplyOpts = { ...opts, deploy: resolvedDeploy, requirePlanFingerprint: opts.requirePlanFingerprint !== false };
        const doApply = (applicationId?: string, operationId?: string) => this.withStackLock(
            stackName,
            async () => {
                if (applicationId) this.assertLiveApplication(stackName, applicationId);
                return this.applyWithSharedLock(stackName, commitSha, finalOpts, operationId);
            },
        );

        // Same reasoning as pull(): reservation needs a real gitops
        // application to attach a durable attempt to.
        const gitopsApp = this.gitopsApplicationFor(stackName);
        if (!gitopsApp) {
            this.refuseUntrackedSource(stackName, opts.actor ?? 'unknown', 'apply', true);
            return doApply();
        }

        const request: ReconcileRequest = {
            intent: 'apply',
            applicationId: gitopsApp.id,
            stackName,
            trigger: 'manual',
            actor: opts.actor ?? 'unknown',
            commitSha,
            planFingerprint: opts.planFingerprint ?? '',
            deploy: resolvedDeploy,
        };
        // A policy-bypassing apply must never coalesce with anything else:
        // bypassPolicy changes behavior but is not part of the coalesce key (a
        // plain policy-gate bypass has no natural identity to key on), so
        // joining could hand a non-bypassing caller someone else's bypassed
        // result, or silently drop an admin's explicit bypass onto a request
        // that never asked for one. A call-local key suffix guarantees this
        // call can neither join an existing leader nor be joined by a later one.
        const baseKey = GitSourceService.applyExecutionKey(request, finalOpts.requirePlanFingerprint === true);
        const key = opts.bypassPolicy
            ? `${baseKey}:policy-bypass:${crypto.randomUUID()}`
            : baseKey;
        const submission = await this.submitExecution(
            this.inFlightApplies,
            request,
            (operationId) => doApply(gitopsApp.id, operationId),
            (outcome) => this.applyExecutionResult(stackName, outcome),
            key,
        );
        return GitSourceService.valueFromSubmission(submission);
    }

    /**
     * Outcomes the application row already reflects truthfully, so reconcile
     * trusts the derived result over a classified fallback. Most throw sites
     * in pullLocked/applyLockedBody fire before any transition opens (missing
     * config, stale commitSha, lock contention) and leave the row saying
     * nothing about the failure, which is what the fallback covers;
     * 'suspended' belongs here because its guards throw only when the row
     * already, correctly, says so.
     */
    private static readonly FAILURE_REFLECTED_OUTCOMES: ReadonlySet<ReconcileOutcome> = new Set<ReconcileOutcome>([
        'failed_previous_intact',
        'retry_scheduled',
        'recovery_required',
        'blocked',
        'suspended',
    ]);

    /** The settled result for a stack that carries no GitOps application at all. */
    private static noApplicationResult(): ReconcileResult {
        return { outcome: 'unknown', reason: 'No GitOps application exists for this stack.', nextAction: 'none' };
    }

    /**
     * The settled result for a request naming an application id that is no
     * longer the live one for its stack. Failing closed here (rather than
     * proceeding against whatever application now holds the stack name)
     * keeps a request from settling against an application it never named.
     */
    private static staleApplicationResult(): ReconcileResult {
        return {
            outcome: 'unknown',
            reason: 'The live application for this stack no longer matches the requested application id.',
            nextAction: 'none',
        };
    }

    /** Refuse work when the application resolved before locking is no longer live. */
    private assertLiveApplication(stackName: string, applicationId: string): void {
        if (this.isLiveSourceFor(stackName, applicationId)) return;
        throw new GitSourceError('OPERATION_IN_FLIGHT', GitSourceService.staleApplicationResult().reason);
    }

    /**
     * Shared fetch and apply executions. Manual routes, controller requests,
     * and webhooks all use these maps so producer choice cannot create a
     * duplicate side effect or a different normalized result.
     */
    private readonly inFlightFetches: InFlightMap<PullResult> = new Map();
    private readonly inFlightApplies: InFlightMap<GitApplyResult> = new Map();
    private readonly inFlightWebhookDeliveries = new Map<string, { promise: Promise<WebhookPullResult> }>();

    /**
     * The controller-facing entry point: one normalized submission in,
     * one normalized result out, for any trigger (manual, poll, retry,
     * API, config change, startup, resume).
     *
     * Every submission against a real application row gets a durable
     * attempt, reserved before any side effect and settled with the
     * normalized result once execution finishes -- reserved but never
     * settled is exactly what startup recovery looks for after a crash.
     * A submission naming an application id that does not exist at all
     * (a fabricated id, or a stack with no GitOps application) reserves
     * nothing: there is no row to attach a durable attempt to, and the
     * identity/no-application guards below already produce a truthful
     * result for it without doing any work worth protecting.
     */
    public async reconcile(request: ReconcileRequest): Promise<ReconcileResult> {
        if (!GitOpsStore.getInstance().getApplication(request.applicationId)) {
            // request.applicationId does not exist as any row, so it can
            // never equal a real live application's id: the identity guard
            // alone already produces the truthful result, without a stack
            // lock or any work worth protecting.
            const liveApp = this.liveSourceApplication(request.stackName);
            return liveApp ? GitSourceService.staleApplicationResult() : GitSourceService.noApplicationResult();
        }

        if (request.intent === 'fetch') {
            return this.reconcileFetch(request);
        }

        const submission = await this.submitExecution(
            this.inFlightApplies,
            request,
            (operationId) => this.withStackLock(request.stackName, async () => {
                this.assertLiveApplication(request.stackName, request.applicationId);
                return this.applyWithSharedLock(request.stackName, request.commitSha, {
                    actor: request.actor,
                    deploy: request.deploy,
                    planFingerprint: request.planFingerprint,
                    requirePlanFingerprint: false,
                    reconcileTrigger: request.trigger,
                }, operationId);
            }),
            (outcome) => this.applyExecutionResult(request.stackName, outcome),
            GitSourceService.applyExecutionKey(request, false),
        );
        return GitSourceService.resultFromSubmission(submission);
    }

    private static applyExecutionKey(
        request: ReconcileRequest & { intent: 'apply' },
        requirePlanFingerprint: boolean,
    ): string {
        return `${coalesceKey(request)}:fingerprint-${requirePlanFingerprint ? 'required' : 'optional'}`;
    }

    /**
     * The in-flight execution in `map` whose reservation minted exactly this
     * operation id, regardless of which coalesce key it is running under.
     * Coalesce keys and operation ids are not co-extensive (an apply's key
     * includes its commitSha/planFingerprint/deploy, which a shared external
     * delivery id does not carry), so two submissions can collide on operation
     * id while running under different keys.
     */
    private static findByOperationId<T>(map: InFlightMap<T>, operationId: string): Promise<LeaderCompletion<T>> | undefined {
        for (const entry of map.values()) {
            if (entry.operationId === operationId) return entry.promise;
        }
        return undefined;
    }

    private static resultFromSubmission<T>(submission: ExecutionSubmission<T>): ReconcileResult {
        return submission.kind === 'replayed' ? submission.result : submission.execution.result;
    }

    /** Preserve manual route return and throw behavior after settlement is attempted. */
    private static valueFromSubmission<T>(submission: ExecutionSubmission<T>): T {
        if (submission.kind === 'replayed') {
            throw new GitSourceError('GIT_ERROR', 'This operation was already recorded and cannot be replayed as a new manual request.');
        }
        if (submission.execution.status === 'rejected') throw submission.execution.reason;
        return submission.execution.value;
    }

    /**
     * Reserve one submission, join equivalent work when possible, and attempt
     * to settle each reservation from the leader's single normalized result.
     * A failed leader settlement leaves its followers unsettled for recovery.
     */
    private async submitExecution<T>(
        map: InFlightMap<T>,
        request: ReconcileRequest,
        work: (operationId: string) => Promise<T>,
        normalize: (outcome: WorkOutcome<T>) => ReconcileResult,
        key = coalesceKey(request),
        deliveryIntent?: ReconcileDeliveryIntent,
    ): Promise<ExecutionSubmission<T>> {
        const leader = map.get(key);
        const { envelope, reserved } = this.reserveOwnAttemptOrFailClosed(request, leader?.operationId, deliveryIntent);

        if (leader && (reserved || leader.operationId === envelope.operationId)) {
            const completion = await leader.promise;
            const settled = reserved && completion.settled
                ? this.settleAttempt(request.applicationId, envelope, completion.execution.result)
                : completion.settled;
            return { kind: 'executed', execution: completion.execution, settled };
        }

        if (!reserved) {
            const byOperationId = GitSourceService.findByOperationId(map, envelope.operationId);
            if (byOperationId) {
                const completion = await byOperationId;
                return { kind: 'executed', execution: completion.execution, settled: completion.settled };
            }
            return {
                kind: 'replayed',
                result: this.resolveAlreadyReservedAttempt(
                    request.applicationId,
                    envelope.operationId,
                    request.actor,
                    request.trigger,
                ),
            };
        }

        const promise = this.captureExecution(request, envelope, work, normalize)
            .then((execution): LeaderCompletion<T> => ({
                execution,
                settled: this.settleAttempt(request.applicationId, envelope, execution.result),
            }));
        const entry = { operationId: envelope.operationId, promise };
        map.set(key, entry);
        try {
            const completion = await promise;
            return { kind: 'executed', execution: completion.execution, settled: completion.settled };
        } finally {
            if (map.get(key) === entry) map.delete(key);
        }
    }

    /** Capture raw producer behavior and compute one normalized result for all followers. */
    private async captureExecution<T>(
        request: ReconcileRequest,
        envelope: EventEnvelope,
        work: (operationId: string) => Promise<T>,
        normalize: (outcome: WorkOutcome<T>) => ReconcileResult,
    ): Promise<SharedExecution<T>> {
        let outcome: WorkOutcome<T>;
        try {
            outcome = { status: 'fulfilled', value: await work(envelope.operationId) };
        } catch (reason) {
            outcome = { status: 'rejected', reason: reason ?? new Error('Rejected with no reason.') };
        }
        try {
            return { ...outcome, result: normalize(outcome) };
        } catch (e) {
            console.error(
                '[GitSource] Failed to derive a settlement result for attempt %s on application %s:',
                sanitizeForLog(envelope.operationId),
                sanitizeForLog(request.applicationId),
                e instanceof Error ? e.message : String(e),
            );
            return {
                ...outcome,
                result: { outcome: 'unknown', reason: 'This attempt could not be resolved.', nextAction: 'none' },
            };
        }
    }

    /**
     * Reserve this request's durable attempt, failing closed when the
     * reservation bookkeeping itself fails: no fetch, apply, promotion, or
     * deploy may run without a durable record of it, so a failure here stops
     * the operation rather than letting it proceed as an untracked side
     * effect. Two failure shapes, reported differently: an application torn
     * down in the window between resolving it and reserving against it (a
     * GitOpsTransitionError from requireApp) can never succeed on retry, so
     * it gets its own message; anything else (a transient DB error) is worth
     * retrying. The refusal is recorded to the stack's own activity history
     * as well as the server console, since it is itself an event an operator
     * needs to see later. Callers (an HTTP route, or handleWebhookPull's own
     * try/catch) already handle a thrown GitSourceError the same way they
     * handle any other failure from the work itself.
     */
    private reserveOwnAttemptOrFailClosed(
        request: ReconcileRequest,
        followerOf: string | undefined,
        deliveryIntent?: ReconcileDeliveryIntent,
    ): { envelope: EventEnvelope; reserved: boolean } {
        try {
            return this.reserveOwnAttempt(request, followerOf, deliveryIntent);
        } catch (e) {
            console.error(
                `[GitSource] Failed to reserve a durable attempt for application ${sanitizeForLog(request.applicationId)}; refusing to proceed without one:`,
                e instanceof Error ? e.stack ?? e.message : String(e),
            );
            const isFetch = request.intent === 'fetch';
            this.recordGitActivity(
                request.stackName,
                isFetch ? 'git_pull_failed' : 'git_apply_failed',
                `Git ${request.intent} for ${request.stackName} was refused: could not durably record the attempt.`,
                request.actor,
                'error',
            );
            if (e instanceof GitOpsTransitionError) {
                throw new GitSourceError(
                    'GIT_ERROR',
                    `This stack's GitOps tracking is unavailable; reconfigure the source before ${isFetch ? 'pulling' : 'applying'} again.`,
                );
            }
            throw new GitSourceError('GIT_ERROR', 'Could not durably record this operation. Please try again.');
        }
    }

    /** Refuse any configured source whose work cannot receive a durable attempt. */
    private refuseUntrackedSource(stackName: string, actor: string, intent: 'fetch' | 'apply', recordActivity: boolean): void {
        if (!DatabaseService.getInstance().getGitSource(stackName)) return;
        const wasDetached = GitOpsStore.getInstance().hasDetachedDirectApplication(stackName);
        const message = wasDetached
            ? `This stack's GitOps tracking was removed but its Git source configuration still exists; delete the Git source configuration to finish detaching before ${intent === 'fetch' ? 'pulling' : 'applying'} again.`
            : `This stack's GitOps tracking is unavailable; reconfigure the source before ${intent === 'fetch' ? 'pulling' : 'applying'} again.`;
        if (recordActivity) {
            this.recordGitActivity(stackName, intent === 'fetch' ? 'git_pull_failed' : 'git_apply_failed', message, actor, 'error');
        }
        throw new GitSourceError('GIT_ERROR', message);
    }

    /**
     * Reserve this submission's own durable attempt. A request carrying a
     * stable external delivery id (webhook redelivery) reserves under a
     * producer-namespaced key derived from it, so a redelivery of the same
     * event reuses the same operation id and reports `reserved: false`
     * rather than minting a second attempt. Any other submission has no
     * such stable identity, so its operation id is freshly allocated from
     * the row's own attemptSeq, which is always a first-time reservation.
     */
    private reserveOwnAttempt(
        request: ReconcileRequest,
        followerOf: string | undefined,
        deliveryIntent?: ReconcileDeliveryIntent,
    ): { envelope: EventEnvelope; reserved: boolean } {
        const tx = GitOpsTransitions.getInstance();
        if (request.deliveryId) {
            const operationId = deliveryKey(request.trigger, request.intent, request.deliveryId);
            const envelope = this.gitopsEnvelope(operationId, request.actor, request.trigger);
            const { reserved } = tx.reserveReconcileAttempt(request.applicationId, envelope, followerOf, deliveryIntent);
            return { envelope, reserved };
        }
        const allocated = tx.allocateReconcileAttempt(request.applicationId, request.actor, request.trigger, Date.now(), followerOf);
        return {
            envelope: this.gitopsEnvelope(allocated.operationId, request.actor, request.trigger),
            reserved: allocated.reserved,
        };
    }

    /**
     * Settle a durable attempt with its already-computed result, tolerating
     * a settlement failure rather than letting it turn a correctly-computed
     * result (up to and including a real fetch or apply that already
     * touched the filesystem) into a thrown error for the caller. The
     * attempt is left unsettled on this path, which is exactly the signal
     * startup recovery looks for. Recovery reconstructs dispatch attempts
     * from the reservation's deploy-request fact plus their own witness,
     * deploy-intent, and refusal-witness rows, so the outcome and next
     * action survive a lost settle; the reason wording is more general than
     * the live refusal's. For a dispatch reservation that recorded the
     * deploy-request fact, even a store outage spanning the whole deploy
     * branch (intent, witness, and settle all lost together) cannot make
     * recovery claim convergence for a requested deploy: the reservation
     * recorded the request before promotion ran (reservations from before
     * the fact existed, and unmarked manual-apply reservations, keep the
     * pre-existing projection reading). The activity-feed mirror
     * still matters: it is the operator-visible trace until the next
     * startup's recovery pass lands.
     */
    private settleAttempt(applicationId: string, envelope: EventEnvelope, result: ReconcileResult): boolean {
        try {
            const { settled } = GitOpsTransitions.getInstance().settleReconcileAttempt(applicationId, envelope, result);
            return settled || !!GitOpsStore.getInstance().getSettledAttempt(applicationId, envelope.operationId);
        } catch (e) {
            console.error(
                '[GitSource] Failed to settle reconcile attempt %s for application %s:',
                sanitizeForLog(envelope.operationId),
                sanitizeForLog(applicationId),
                e instanceof Error ? e.message : String(e),
            );
            return false;
        }
    }

    /**
     * Settle a post-commit dispatch result (bind rejection, deploy-intent
     * refusal, failed deploy, or a throw past the promotion boundary). When
     * the durable write fails, startup recovery reconstructs the same
     * outcome class from the attempt's promotion witness, deploy intent,
     * refusal witness, or the reservation's deploy-request fact, whichever
     * was recorded (the reason wording differs by design: the live
     * settlement carries the error detail, recovery states the evidence),
     * but the
     * result must not rest on the attempt row alone: mirror it into the
     * activity feed too, which the operator timeline already renders.
     */
    private settlePostCommitAttempt(
        stackName: string,
        actor: string,
        applicationId: string,
        envelope: EventEnvelope,
        result: ReconcileResult,
    ): void {
        if (this.settleAttempt(applicationId, envelope, result)) {
            return;
        }
        this.recordGitActivity(
            stackName,
            'git_apply_failed',
            `Dispatch settlement failed for ${stackName}: ${result.reason}`,
            actor,
            'error',
            { operationId: envelope.operationId },
        );
    }

    /**
     * A submission whose operation id was already reserved elsewhere, with
     * no leader for it running in this process: a settled row means a
     * duplicate delivery arrived after its original attempt finished, so
     * its stored result is returned rather than repeating the work. No
     * settled row means the original attempt was orphaned by a crash (in
     * this process or another); either way this call must not re-execute a
     * fetch or apply someone else may already have run, so it resolves
     * from whatever is already durably recorded, settling when that
     * yields a real answer and otherwise reporting truthfully that the
     * outcome is not yet known rather than guessing one.
     */
    private resolveAlreadyReservedAttempt(applicationId: string, operationId: string, actor: string | null, trigger: string): ReconcileResult {
        try {
            const store = GitOpsStore.getInstance();
            const settled = store.getSettledAttempt(applicationId, operationId);
            if (settled) return GitSourceService.resultFromSettledAttempt(settled);
            return this.settleFromDurableState(applicationId, operationId, actor, trigger);
        } catch (e) {
            console.error(
                '[GitSource] Failed to resolve already-reserved attempt %s for application %s:',
                sanitizeForLog(operationId),
                sanitizeForLog(applicationId),
                e instanceof Error ? e.message : String(e),
            );
            return { outcome: 'unknown', reason: 'This attempt could not be resolved from durable state.', nextAction: 'none' };
        }
    }

    /**
     * Resolve one reconcile attempt purely from what is already recorded,
     * never by re-executing a fetch or apply, settling it durably when that
     * yields a real answer. A follower is settled from its leader; anything
     * else is derived from the application's current row state. A follower
     * whose leader is still unresolved is left unsettled for a later call
     * (a future recovery pass, or the leader itself finally settling) to
     * resolve, for the reason resolveFollowerOutcome states.
     */
    private settleFromDurableState(
        applicationId: string,
        operationId: string,
        actor: string | null,
        trigger: string,
    ): ReconcileResult {
        const started = GitOpsStore.getInstance().getStartedAttempt(applicationId, operationId);
        // Prefer the reservation's own recorded actor/trigger over this
        // call's, so the settled row's audit trail reflects who and what
        // actually reserved the attempt rather than whoever happened to
        // resolve it later.
        const envelope: EventEnvelope = {
            operationId,
            actor: started?.actor ?? actor,
            trigger: started?.trigger ?? trigger,
            at: Date.now(),
        };
        const followerOf = started ? GitSourceService.followerOfFromRow(started) : undefined;
        if (followerOf) {
            const outcome = this.resolveFollowerOutcome(applicationId, followerOf);
            if (!outcome.known) {
                return { outcome: 'unknown', reason: 'This attempt is waiting on its leader to settle.', nextAction: 'none' };
            }
            if (!this.settleAttempt(applicationId, envelope, outcome.result)) {
                return GitSourceService.durableResolutionFailureResult();
            }
            return outcome.result;
        }
        const result = this.deriveResultForApplication(applicationId);
        if (!this.settleAttempt(applicationId, envelope, result)) {
            return GitSourceService.durableResolutionFailureResult();
        }
        return result;
    }

    private static durableResolutionFailureResult(): ReconcileResult {
        return { outcome: 'unknown', reason: 'This attempt could not be durably resolved.', nextAction: 'none' };
    }

    /**
     * A follower's outcome from its leader alone: the leader's settled
     * result when it has one. When the leader has no settled row but its
     * own reservation genuinely exists, its fate is still unresolved
     * (`known: false`) and must not be guessed at independently, since it
     * could settle to something else later and the follower would then
     * durably disagree with it. Only when the leader's own reservation
     * cannot be found at all (nothing durable to ever wait for) does
     * independent derivation apply, logged distinctly since it means the
     * leader/follower agreement invariant could not be honored here.
     */
    private resolveFollowerOutcome(
        applicationId: string,
        leaderOperationId: string,
    ): { known: true; result: ReconcileResult } | { known: false } {
        const store = GitOpsStore.getInstance();
        const leaderSettled = store.getSettledAttempt(applicationId, leaderOperationId);
        if (leaderSettled) return { known: true, result: GitSourceService.resultFromSettledAttempt(leaderSettled) };
        if (store.getStartedAttempt(applicationId, leaderOperationId)) return { known: false };
        console.error(
            `[GitSource] follower's leader ${sanitizeForLog(leaderOperationId)} has no recorded reservation for application ${sanitizeForLog(applicationId)}; deriving independently`,
        );
        return { known: true, result: this.deriveResultForApplication(applicationId) };
    }

    /**
     * The current truthful result for an application, independent of any
     * specific attempt. Fails closed on a superseded application id for the
     * same reason every live execution revalidates identity under its lock.
     */
    private deriveResultForApplication(applicationId: string): ReconcileResult {
        const store = GitOpsStore.getInstance();
        const app = store.getApplication(applicationId);
        if (!app) return GitSourceService.noApplicationResult();
        const stackName = this.sourceStackName(app);
        if (!stackName) return GitSourceService.noApplicationResult();
        if (!this.isLiveSourceFor(stackName, applicationId)) {
            return GitSourceService.staleApplicationResult();
        }
        return this.deriveReconcileResult(stackName);
    }

    /**
     * Startup settlement for a dispatch attempt that reserved but never
     * settled: which pipeline stages left durable, operation-scoped
     * evidence decides what is truthful. The plain source projection cannot
     * tell "accepted but never promoted" from "promoted, files on disk, bind
     * never ran"; both project as no_source_change, and the second one is a
     * lie about the target. Source-level rows (the applied mark, the last
     * plan record) are deliberately not consulted: a later generation that
     * shares an earlier one's commit SHA or plan fingerprint would inherit
     * the earlier promotion's evidence, and a crash between the file rewrite
     * and the source-row update would leave the promotion unproven.
     *
     * Three witness rows, written by this attempt at the pipeline boundaries
     * they prove, decide the arms:
     *  - `promotion_committed`, written immediately after the filesystem
     *    commit returns, before any source bookkeeping: the files hold the
     *    accepted generation from here on, whatever later crash follows. A
     *    crash or write failure in the short interval around this write
     *    leaves the promotion unwitnessed, and recovery then reports the
     *    attempt unproven rather than guessing.
     *  - `deploy_dispatched`, written after the bind, at the top of the
     *    deploy branch (before the policy gate and the recovery handoff can
     *    stop it), naming the exact deploy operation id the dispatch minted
     *    for that Compose run.
     *  - `deploy_intent_refused`, written when the intent could not be
     *    recorded and read back and the pipeline refused to start the
     *    deploy: it tells the refusal apart from an apply-only completion,
     *    which share the absence of an intent row.
     *  - the reservation's own `dispatchDeployRequested` fact, written
     *    before promotion ran: when both deploy-evidence rows are absent it
     *    still distinguishes a requested deploy whose persistence all failed
     *    from an apply-only completion, so the source projection is only
     *    trusted for attempts that never asked for a deploy.
     *
     * In order of how far the attempt got:
     *  - this operation's own `target_applied` row (or a target row already
     *    naming this generation from an earlier operation): the bind
     *    happened, only the settle is missing. A refusal witness settles
     *    recovery_required naming no deploy id; otherwise the deploy intent
     *    reconstructs what Compose did: no intent row means the pipeline
     *    stopped before Compose was ever handed the stack; the reservation's
     *    deploy-request fact then tells whether that stop was an apply-only
     *    completion (source projection is truthful) or a deploy that was
     *    requested with no deploy record behind it (recovery_required with
     *    view-target-results, since the record is only an absence).
     *    An intent row names the deploy's own
     *    operation id: no `deploy_started` row under that id means Compose
     *    never recorded opening the deploy, which settles as blocked with a
     *    retry; a bound deploy settles from the source projection plus the
     *    exact deploy id; a failed or unbound deploy settles
     *    recovery_required; a started deploy with no terminal settles as
     *    unproven. Recovery never redeploys: it only reads what was
     *    recorded.
     *  - no bind but a promotion witness: recovery_required with
     *    view-target-results, the same classification the live
     *    bind-rejection path applies. The files hold the accepted generation
     *    while the target pointer still names the previous one; the bind is
     *    the missing step, not the write.
     *  - neither: promotion is unproven, so nothing is claimed about the
     *    files. While this generation is still the accepted one the honest
     *    settlement is that the dispatch did not complete and can be
     *    retried; if acceptance has moved on since, the source projection
     *    describes the new state truthfully.
     */
    private dispatchStageResult(
        applicationId: string,
        operationId: string,
        generationId: string,
        deployRequested: boolean,
    ): ReconcileResult {
        const store = GitOpsStore.getInstance();
        const app = store.getApplication(applicationId);
        if (!app) return GitSourceService.noApplicationResult();
        const stackName = this.sourceStackName(app);
        if (!stackName) return GitSourceService.noApplicationResult();
        if (!this.isLiveSourceFor(stackName, applicationId)) {
            return GitSourceService.staleApplicationResult();
        }
        const genRow = store.getGeneration(generationId);
        if (!genRow) {
            return {
                outcome: 'unknown',
                reason: 'The generation this dispatch was interrupted on can no longer be read.',
                nextAction: 'none',
            };
        }
        const target = store.getTarget(applicationId, NodeRegistry.getInstance().getDefaultNodeId());
        const bindRecorded = store.hasStageRowForAttempt(applicationId, operationId, 'target_applied')
            || target?.applied_generation_id === generationId;
        if (bindRecorded) {
            return this.reconstructBoundDispatchResult(store, stackName, applicationId, operationId, genRow.commit_sha, deployRequested);
        }
        const promotionCommitted = store.hasStageRowForAttempt(applicationId, operationId, 'promotion_committed');
        if (promotionCommitted) {
            return {
                outcome: 'recovery_required',
                reason: 'The promotion committed, but the Direct target could not be bound to the accepted generation.',
                nextAction: 'view_target_results',
                commitSha: genRow.commit_sha,
            };
        }
        if (app.accepted_generation_id === generationId) {
            return {
                outcome: 'unknown',
                reason: 'The dispatch was interrupted before its promotion was recorded; nothing was proven applied. Dispatch it again.',
                nextAction: 'retry',
                commitSha: genRow.commit_sha,
            };
        }
        return this.deriveReconcileResult(stackName);
    }

    /**
     * Reconstruct what a bound dispatch's deploy did, from the attempt's own
     * `deploy_dispatched` intent row plus the deploy's own history rows
     * (written by ComposeService under the exact operation id the intent
     * names). The arms exist because settling a bound-but-unsettled attempt
     * from the source projection alone lost the distinction between "Compose
     * was never reached", "the deploy ran and only the settle was lost", and
     * "the deploy failed and only the settle was lost", and left the settled
     * row without the canonical deploy id on any of those paths. Recovery
     * only reads recorded history; it never redeploys.
     */
    private reconstructBoundDispatchResult(
        store: GitOpsStore,
        stackName: string,
        applicationId: string,
        operationId: string,
        commitSha: string,
        deployRequested: boolean,
    ): ReconcileResult {
        if (store.hasStageRowForAttempt(applicationId, operationId, 'deploy_intent_refused')) {
            // The live pipeline journaled its refusal to start the deploy:
            // the intent could not be recorded and read back, so Compose
            // was never handed the stack. Mirror the live refusal arm's
            // classification; the source projection cannot tell the
            // refusal from an apply-only completion and would claim the
            // quiet converged result. The check runs before the intent
            // lookup so a journaled-but-unreadable intent row (the
            // read-back variant of the refusal) reconstructs the same way
            // instead of throwing as a storage bug.
            return {
                outcome: 'recovery_required',
                reason: 'The promotion and binding completed, but the deploy intent could not be recorded and read back, so no deploy was started.',
                nextAction: 'view_target_results',
                commitSha,
            };
        }
        const intentRow = store.getStageRowForAttempt(applicationId, operationId, 'deploy_dispatched');
        if (!intentRow) {
            if (deployRequested) {
                // The reservation recorded that this dispatch asked the
                // pipeline to deploy, and no intent or refusal witness row
                // survived: either a store outage spanning the whole deploy
                // branch (intent write, witness write, and live settle all
                // failed together), or the process died between the bind and
                // the intent journaling. Either way no deploy can have run:
                // dispatch never hands the stack to Compose without a
                // journaled-and-read-back intent it can name. The honest
                // settlement is the requested deploy with no deploy record
                // behind it; the source projection would claim the applied
                // and bound generation converged while a deploy the operator
                // asked for never happened. The reason states the evidence,
                // not the cause: the record cannot tell an outage from a
                // crash in this window.
                return {
                    outcome: 'recovery_required',
                    reason: 'The promotion and binding completed, but the dispatch requested a deploy that left no durable deploy record, so no deploy was started.',
                    nextAction: 'view_target_results',
                    commitSha,
                };
            }
            // An apply-only completion: the reservation says no deploy was
            // ever asked for, so the pipeline legitimately closed after the
            // bind without opening a deploy branch, and the source
            // projection (files applied, generation bound) is the truthful
            // settlement. This is also the arm a dispatch reservation from
            // before the deploy-request fact existed reads through, the
            // same conservative fallback the marker's absence always had.
            return this.deriveReconcileResult(stackName);
        }
        const deployOperationId = GitSourceService.deployOperationIdFromIntentRow(intentRow);
        if (!store.hasStageRowForAttempt(applicationId, deployOperationId, 'deploy_started')) {
            // The dispatch journaled a deploy Compose never recorded opening:
            // the crash landed between the journal and Compose starting, a
            // fallible deploy preparation (the policy gate, the recovery
            // handoff) stopped the branch right after the journal, or
            // Compose reached its own early guards (or their recording
            // failed) without a deploy operation. Either way no
            // deploy evidence exists, so nothing is claimed to have run: the
            // honest settlement is that no deploy record backs this dispatch,
            // and the deploy can be retried, with the rewritten files as the
            // evidence. The reason says the record is missing, not that the
            // deploy never happened: an untracked deploy is indistinguishable
            // from an interrupted one from here. No deploy id is named on the
            // row: there is no deploy record to point at.
            return {
                outcome: 'blocked',
                reason: 'The promotion and binding completed, but no Compose deploy record was found for this dispatch.',
                nextAction: 'retry',
                commitSha,
            };
        }
        const linked = { deployGitopsOperationId: deployOperationId, commitSha };
        if (store.hasStageRowForAttempt(applicationId, deployOperationId, 'deploy_bound')) {
            // The deploy completed and bound the generation; only this
            // attempt's settle was lost. The source projection now reads
            // truthfully, plus the exact deploy id the live settle would
            // have named.
            return { ...this.deriveReconcileResult(stackName), ...linked };
        }
        if (store.hasStageRowForAttempt(applicationId, deployOperationId, 'deploy_failed')
            || store.hasStageRowForAttempt(applicationId, deployOperationId, 'deploy_unbound')) {
            return {
                outcome: 'recovery_required',
                reason: 'The promotion and binding completed, but the deploy this dispatch started failed.',
                nextAction: 'view_target_results',
                ...linked,
            };
        }
        // Compose opened the deploy and no terminal row landed: the deploy
        // itself was interrupted mid-flight. Its own startup recovery settles
        // the target-level story; this attempt's row reports the outcome as
        // unproven and names the deploy record to inspect.
        return {
            outcome: 'unknown',
            reason: 'The deploy this dispatch started has no recorded outcome; it may not have finished. Check the target results before dispatching again.',
            nextAction: 'view_target_results',
            ...linked,
        };
    }

    /** The follower-link operation id recorded on a reservation, if any. */
    private static followerOfFromRow(row: GitOpsHistoryRow): string | undefined {
        const decoded = decodeGitOpsJson(row.after_json);
        if (!isRecord(decoded)) throw new GitOpsJsonError('reserved attempt metadata must be an object');
        if (!('followerOf' in decoded)) return undefined;
        if (typeof decoded.followerOf !== 'string') {
            throw new GitOpsJsonError('reserved attempt followerOf must be a string');
        }
        return decoded.followerOf;
    }

    /**
     * The generation id recorded on a dispatch reservation, if this
     * reservation is one. Dispatch is currently the only producer that
     * writes this field, so its presence marks the attempt as an
     * accepted-generation dispatch whose interrupted settlement needs
     * pipeline-stage evidence (see dispatchStageResult) rather than the
     * plain source projection.
     */
    private static dispatchGenerationIdFromStartedAttempt(row: GitOpsHistoryRow): string | undefined {
        const decoded = decodeGitOpsJson(row.after_json);
        if (!isRecord(decoded)) throw new GitOpsJsonError('reserved attempt metadata must be an object');
        if (!('dispatchGenerationId' in decoded)) return undefined;
        if (typeof decoded.dispatchGenerationId !== 'string') {
            throw new GitOpsJsonError('reserved attempt dispatchGenerationId must be a string');
        }
        return decoded.dispatchGenerationId;
    }

    /**
     * Whether a dispatch reservation recorded that its pipeline was asked
     * to deploy. Absent (an apply-only dispatch, or a reservation written
     * before this fact existed) reads as false: the reservation only ever
     * carried the marker, so those attempts fall back to the evidence rows
     * exactly as before. Anything other than `true` when present is a
     * producer bug the same way a malformed generation marker is.
     */
    private static dispatchDeployRequestedFromStartedAttempt(row: GitOpsHistoryRow): boolean {
        const decoded = decodeGitOpsJson(row.after_json);
        if (!isRecord(decoded)) throw new GitOpsJsonError('reserved attempt metadata must be an object');
        if (!('dispatchDeployRequested' in decoded)) return false;
        if (decoded.dispatchDeployRequested !== true) {
            throw new GitOpsJsonError('reserved attempt dispatchDeployRequested must be true when present');
        }
        return true;
    }

    /**
     * The deploy operation id recorded on a dispatch attempt's
     * `deploy_dispatched` intent row. A row whose payload is not a
     * `DeployDispatchedPayload` with a UUID-shaped id (a pre-writer row, or
     * one written by a broken producer) is a storage bug, not a response
     * variation, so it throws: the recovery pass logs the row as
     * unrecoverable rather than guessing a deploy correlation. Without the
     * shape check a non-id value would silently route every lookup to rows
     * that can never exist, settling a real deploy as "no record found".
     */
    private static deployOperationIdFromIntentRow(row: GitOpsHistoryRow): string {
        const decoded = decodeGitOpsJson(row.after_json);
        if (!isDeployDispatchedPayload(decoded)) {
            throw new GitOpsJsonError('deploy_dispatched intent row has no valid deploy operation id');
        }
        return decoded.deployOperationId;
    }

    private static deliveryIntentFromStartedAttempt(row: GitOpsHistoryRow): ReconcileDeliveryIntent {
        const decoded = decodeGitOpsJson(row.after_json);
        if (!isRecord(decoded) || !isRecord(decoded.deliveryIntent)) {
            throw new GitOpsJsonError('reserved webhook attempt has no delivery intent');
        }
        const { autoApply, deploy } = decoded.deliveryIntent;
        if (typeof autoApply !== 'boolean' || typeof deploy !== 'boolean') {
            throw new GitOpsJsonError('reserved webhook attempt has an invalid delivery intent');
        }
        return GitSourceService.deliveryIntent(autoApply, deploy);
    }

    private static deliveryIntent(autoApply: boolean, deploy: boolean): ReconcileDeliveryIntent {
        return autoApply ? { autoApply: true, deploy } : { autoApply: false, deploy: false };
    }

    /**
     * Legacy-boolean to tri-state derivation. An explicit sourcePolicy wins;
     * boolean true means automatic; boolean false leaves an existing policy
     * alone and only defaults to review when the row has none (webhooks always
     * fetched before consulting the boolean, so 0 was review, not manual).
     */
    public static resolveSourcePolicy(
        existing: SourcePolicy | null,
        input: { sourcePolicy?: SourcePolicy; autoApplyOnWebhook: boolean },
    ): SourcePolicy {
        if (input.sourcePolicy) return input.sourcePolicy;
        if (input.autoApplyOnWebhook) return 'automatic';
        return existing ?? 'review';
    }

    /**
     * The projection half of the policy resolution: the application row's
     * policy when one models the source, otherwise the stored legacy boolean
     * mapped onto the tri-state (false defaults to review here, where no
     * stored policy exists to preserve). A source the projection reports
     * round-trips: PUTting the reported policy back is a no-op, not a silent
     * conversion.
     */
    private effectiveSourcePolicy(stackName: string, legacyAutoApply: boolean): SourcePolicy {
        const policy = this.gitopsApplicationFor(stackName)?.source_policy;
        if (policy !== undefined) return policy;
        return legacyAutoApply ? 'automatic' : 'review';
    }

    /**
     * Decode a settled attempt's recorded result back into a
     * ReconcileResult. Unreadable JSON and a well-formed-but-wrong-shaped
     * payload are both logged: a corrupt or unexpected settled row is a
     * storage or encoding bug an operator needs to see, not a routine
     * response variation, matching decodeHistoryDelta's own rule for this
     * exact column.
     */
    private static resultFromSettledAttempt(row: GitOpsHistoryRow): ReconcileResult {
        const unreadable: ReconcileResult = {
            outcome: 'unknown',
            reason: 'The settled attempt result could not be read.',
            nextAction: 'none',
        };

        let decoded: unknown;
        try {
            decoded = decodeGitOpsJson(row.after_json);
        } catch (e) {
            if (!(e instanceof GitOpsJsonError)) throw e;
            console.error(`[GitSource] settled attempt ${sanitizeForLog(row.operation_id)} is not decodable JSON: ${e.message}`);
            return unreadable;
        }
        const result = parseReconcileResultPayload(decoded);
        if (!result) {
            console.error(`[GitSource] settled attempt ${sanitizeForLog(row.operation_id)} decoded to an unexpected shape`);
            return unreadable;
        }
        return result;
    }

    /**
     * Startup recovery: settle every reconcile attempt that reserved but
     * never settled, most likely because the process crashed between the
     * two. Never re-executes a fetch or apply. Must run before
     * SourceController starts, so no live poll or retry tick can race a
     * recovery pass over the same attempts.
     *
     * Pages by cursor rather than by "still unsettled" status, so a row
     * this run cannot recover never blocks the rest of the backlog; see
     * listUnsettledReconcileAttempts for why that matters.
     *
     * Two passes. Pass 1 settles every independent (non-follower) attempt:
     * dispatch reservations by their pipeline-stage evidence (see
     * dispatchStageResult), every other attempt by deriving the
     * application's current truthful state. Followers are deferred rather
     * than settled yet, so their leader (which can only be earlier in this
     * same backlog, since a follower's own reservation records that its
     * leader was already in flight) gets a chance to settle first. Pass 2
     * then settles each deferred follower from its leader's now-settled
     * result, so a leader and its followers always agree; a follower whose
     * leader is still unresolved is left for a later recovery run, per
     * resolveFollowerOutcome.
     *
     * One row failing to recover (a transient DB error, an application
     * deleted between listing and processing) is isolated: logged and
     * counted, never allowed to block any other row.
     */
    public async recoverUnsettledReconcileAttempts(pageSize = 200): Promise<void> {
        const store = GitOpsStore.getInstance();
        const tx = GitOpsTransitions.getInstance();
        let recovered = 0;
        let failed = 0;
        let stillWaiting = 0;
        const deferredFollowers: { row: GitOpsHistoryRow; followerOf: string }[] = [];

        const settle = (row: GitOpsHistoryRow, result: ReconcileResult): void => {
            tx.settleReconcileAttempt(
                row.application_id,
                { operationId: row.operation_id, actor: row.actor, trigger: row.trigger, at: Date.now() },
                result,
            );
            recovered++;
        };
        const noteFailure = (row: GitOpsHistoryRow, e: unknown): void => {
            failed++;
            console.error(
                `[GitSource] Failed to recover reconcile attempt ${sanitizeForLog(row.operation_id)} for application ${sanitizeForLog(row.application_id)}:`,
                e instanceof Error ? e.message : String(e),
            );
        };

        // Last-resort guard: the cursor advances strictly past every page, so
        // the loop is already bounded by the size of the backlog itself.
        const MAX_PAGES = 10_000;
        let cursor: GitOpsHistoryCursor | undefined;
        let pagesRead = 0;
        for (; pagesRead < MAX_PAGES; pagesRead++) {
            const page = store.listUnsettledReconcileAttempts(pageSize, cursor);
            if (page.length === 0) break;
            const last = page[page.length - 1];
            cursor = { createdAt: last.created_at, id: last.id };
            for (const row of page) {
                try {
                    const followerOf = GitSourceService.followerOfFromRow(row);
                    if (followerOf) {
                        deferredFollowers.push({ row, followerOf });
                        continue;
                    }
                    const dispatchGenerationId = GitSourceService.dispatchGenerationIdFromStartedAttempt(row);
                    settle(row, dispatchGenerationId
                        ? this.dispatchStageResult(
                            row.application_id,
                            row.operation_id,
                            dispatchGenerationId,
                            GitSourceService.dispatchDeployRequestedFromStartedAttempt(row),
                        )
                        : this.deriveResultForApplication(row.application_id));
                } catch (e) {
                    noteFailure(row, e);
                }
            }
            if (page.length < pageSize) break;
        }
        if (pagesRead === MAX_PAGES) {
            console.warn(`[GitSource] Reconcile-attempt recovery stopped at its per-run page cap (${MAX_PAGES} pages); remaining rows will be retried on the next startup.`);
        }

        for (const { row, followerOf } of deferredFollowers) {
            try {
                const outcome = this.resolveFollowerOutcome(row.application_id, followerOf);
                if (!outcome.known) {
                    stillWaiting++;
                    continue;
                }
                settle(row, outcome.result);
            } catch (e) {
                noteFailure(row, e);
            }
        }

        if (recovered > 0 || failed > 0 || stillWaiting > 0) {
            console.log(`[GitSource] Reconcile-attempt recovery: ${recovered} settled, ${failed} could not be recovered, ${stillWaiting} still waiting on their leader.`);
        }
    }

    /** Run fetch-intent reconcile through the same durable execution as pull(). */
    private async reconcileFetch(request: ReconcileRequest & { intent: 'fetch' }): Promise<ReconcileResult> {
        const liveApp = this.liveSourceApplication(request.stackName);
        if (!liveApp) return GitSourceService.noApplicationResult();
        if (liveApp.id !== request.applicationId) return GitSourceService.staleApplicationResult();

        const submission = await this.submitExecution(
            this.inFlightFetches,
            request,
            this.doPullWork(request.stackName, request.actor, request.applicationId),
            (outcome) => this.fetchExecutionResult(request.stackName, outcome),
        );
        return GitSourceService.resultFromSubmission(submission);
    }

    /** Normalize one shared fetch execution for its leader and all followers. */
    private fetchExecutionResult(stackName: string, outcome: WorkOutcome<PullResult>): ReconcileResult {
        return this.finalizeReconcileOutcome(stackName, outcome.status === 'rejected' ? outcome.reason : undefined);
    }

    /** Normalize one shared apply execution for its leader and all followers. */
    private applyExecutionResult(stackName: string, outcome: WorkOutcome<GitApplyResult>): ReconcileResult {
        if (outcome.status === 'fulfilled' && outcome.value.deployError) {
            return {
                outcome: 'recovery_required',
                reason: `The source applied, but the deploy failed: ${outcome.value.deployError}`,
                nextAction: 'view_target_results',
            };
        }
        if (outcome.status === 'fulfilled' && outcome.value.registryPreflightBlocked) {
            const { reason, transient } = outcome.value.registryPreflightBlocked;
            return {
                outcome: 'blocked',
                reason,
                nextAction: transient ? 'retry' : 'resolve_conflict',
            };
        }
        return this.finalizeReconcileOutcome(stackName, outcome.status === 'rejected' ? outcome.reason : undefined);
    }

    /**
     * The result derived from the application's own row state, unless a
     * failure occurred that the derived state does not already reflect, in
     * which case the failure itself is classified instead.
     */
    private finalizeReconcileOutcome(stackName: string, failure: unknown): ReconcileResult {
        const derived = this.deriveReconcileResult(stackName);
        if (failure === undefined || GitSourceService.FAILURE_REFLECTED_OUTCOMES.has(derived.outcome)) {
            return derived;
        }
        return this.reconcileFailureResult(failure);
    }

    /**
     * A truthful fallback for a reconcile failure the application row does
     * not yet reflect. Routes through the same classifyFailure disposition
     * table the controller's own retry/backoff logic uses, so an unretryable
     * failure is never reported with nextAction: 'retry'.
     */
    private reconcileFailureResult(failure: unknown): ReconcileResult {
        const normalized = asGitSourceFailure(failure);
        if (!(normalized instanceof GitSourceError)) {
            return {
                outcome: 'failed_previous_intact',
                reason: 'The reconcile attempt failed unexpectedly.',
                nextAction: 'retry',
            };
        }
        const disposition = classifyFailure({
            kind: 'git_source_error',
            code: normalized.code,
            transportReason: normalized.extras?.transportReason,
        });
        switch (disposition.class) {
            case 'supersession':
                return { outcome: 'superseded', reason: normalized.message, nextAction: 'none' };
            case 'permanent':
                return { outcome: 'failed_previous_intact', reason: normalized.message, nextAction: 'configure_credentials' };
            case 'operator_action_required':
                return { outcome: 'blocked', reason: normalized.message, nextAction: 'resolve_conflict' };
            case 'reconcile':
                return { outcome: 'unknown', reason: normalized.message, nextAction: 'none' };
            // 'degraded'/'target_*'/'blocked' are not reachable from a
            // git_source_error classification today, but are grouped with
            // 'transient' so this switch stays exhaustive if that changes.
            case 'transient':
            case 'degraded':
            case 'target_permanent':
            case 'target_transient':
            case 'target_mutation_failed':
            case 'blocked':
                return { outcome: 'failed_previous_intact', reason: normalized.message, nextAction: 'retry' };
        }
    }

    private deriveReconcileResult(stackName: string): ReconcileResult {
        const app = this.liveSourceApplication(stackName);
        if (!app) {
            return GitSourceService.noApplicationResult();
        }
        const projection = projectApplication(app.id, false);
        if (projection.targetMode === 'not_applicable') {
            if (projection.limitations.some((l) => l.code === 'application_row_missing')) {
                return {
                    outcome: 'recovery_required',
                    reason: 'The application this reconcile was resolved from is no longer present.',
                    nextAction: 'view_target_results',
                };
            }
            return GitSourceService.noApplicationResult();
        }
        return outcomeFromSourceFacet(projection.facets.source);
    }

    /**
     * Stop acting on a source without forgetting anything about it: no new
     * fetch, acceptance, or dispatch until resumed (enforced by the
     * suspended_at checks at the top of pullLocked/applyLockedBody, not by
     * this method itself). Takes the per-stack mutex not to reject a
     * concurrent fetch or apply, but because sourceSuspended interrupts and
     * clears any in-flight operation's active state, which would corrupt a
     * genuinely running apply's own terminal transition; a suspend queued
     * behind one instead takes effect once that work settles.
     *
     * A refused suspend is surfaced as a real error rather than swallowed:
     * silently no-op'ing here would leave an operator believing a source is
     * suspended when it is not, which is the same false-safety failure this
     * method exists to prevent.
     */
    public async suspend(stackName: string, opts: { actor: string; reason?: string }): Promise<ReconcileResult> {
        return this.withStackLock(stackName, async () => {
            const app = this.liveSourceApplication(stackName);
            if (!app) return GitSourceService.noApplicationResult();
            const envelope = this.gitopsEnvelope(crypto.randomUUID(), opts.actor, 'suspend');
            const reason = opts.reason?.trim() || 'Suspended by operator.';
            try {
                GitOpsTransitions.getInstance().sourceSuspended(app.id, reason, envelope);
            } catch (error) {
                if (error instanceof GitOpsTransitionError) {
                    throw new GitSourceError('OPERATION_IN_FLIGHT', `Cannot suspend ${stackName}: ${error.message}`);
                }
                throw error;
            }
            return this.deriveReconcileResult(stackName);
        });
    }

    /**
     * Resume acting on a source. Clears suspension and re-arms the steady-
     * state poll cursor; it does not itself fetch. The immediate wake is the
     * resume route's job: after this method returns, the route fires
     * SourceController.evaluateNow() so the source is re-evaluated right
     * away (re-resolving source state and, for an automatic source, target
     * binding through the shared acceptance/dispatch arm) instead of idling
     * until the next scheduled poll or retry.
     *
     * Unlike suspend(), a refused resume is tolerated rather than surfaced:
     * the result is read back from the row after the attempted write, so a
     * resume whose write did not take reports the row as it stands (a
     * suspension, when nothing outranks it) rather than a false "resumed",
     * and a stack with no live application reports no application. The caller
     * cannot be told the source is unsuspended when it is not, so there is no
     * false-safety risk to mirror suspend()'s rethrow.
     * `suspensionCleared` carries that read-back as evidence: it is true only
     * when a live row remains and no longer holds a suspension after the
     * write. A settled outcome establishes the resume on its own; a result
     * with no settled outcome (an in-flight or never-reconciled projection,
     * or a stack with no application) cannot, so this flag is the only
     * evidence a caller has for that case.
     */
    public async resume(stackName: string, opts: { actor: string }): Promise<SourceResumeResult> {
        return this.withStackLock(stackName, async () => {
            const app = this.liveSourceApplication(stackName);
            if (!app) return { ...GitSourceService.noApplicationResult(), suspensionCleared: false };
            const envelope = this.gitopsEnvelope(crypto.randomUUID(), opts.actor, 'resume');
            this.recordGitOps(stackName, 'source resume', () => {
                GitOpsTransitions.getInstance().sourceUnsuspended(app.id, envelope);
            });
            this.armInitialPollCursor(stackName, 'resume');
            const derived = this.deriveReconcileResult(stackName);
            // Read the flag after the derivation so it describes the same row
            // the answer was derived from; the stack lock keeps a concurrent
            // suspend from interleaving.
            const cleared = this.liveSourceApplication(stackName)?.suspended_at === null;
            return { ...derived, suspensionCleared: cleared };
        });
    }

    /**
     * Arm the initial poll cursor for an eligible source that holds no wake.
     * The flip path needs this because a manual source holds no cursor (the
     * policy transition consumed it), and resume needs it because suspension
     * preserves whatever cursors the row carried. The guards mirror the
     * refusals sourcePollScheduled itself makes (suspended, in-flight) plus
     * the eligibility rules the due scans apply (policy, interval, and never
     * a poll cursor under a live retry cursor, which would stay inert until
     * the retry discards it).
     */
    private armInitialPollCursor(stackName: string, trigger: 'resume' | 'configure'): void {
        const app = this.liveSourceApplication(stackName);
        if (!app
            || app.source_policy === 'manual'
            || app.suspended_at !== null
            || app.next_poll_at !== null
            || app.retry_at !== null) return;
        const secs = effectivePollIntervalSecs(
            app.poll_interval_secs,
            DatabaseService.getInstance().getGitOpsPollIntervalMins(),
        );
        if (secs <= 0) return;
        GitOpsTransitions.getInstance().sourcePollScheduled(
            app.id,
            Date.now() + secs * 1000,
            // The schedule is its own auditable event, distinct from the
            // transition that made the source eligible again.
            this.gitopsEnvelope(crypto.randomUUID(), 'system:git-source', trigger),
        );
    }

    /**
     * The dispatch evidence stage-aware retry reads: which dispatch stage
     * an operator retry should resume, or null when no dispatch is
     * pending. Two arms share this one decision because the arms are
     * mutually exclusive by evidence, and the helper is the single place
     * that exclusivity is stated:
     * - `'promote'`: the cheap pre-filter over the same columns
     *   `dispatchDirectLocked` revalidates (the generation row still readable,
     *   a live application, an active Direct
     *   target whose candidate still names the accepted generation, and an
     *   applied pointer that has not caught up). It lags the dispatch's own
     *   checks (commit sha, artifact-set evidence, recomputed change plan),
     *   and the in-lock revalidation remains the authority. Generation files
     *   were never promoted, so retry hands the generation to the shared
     *   dispatch boundary.
     * - `'deploy'`: the promotion already committed (the applied pointer
     *   names the accepted generation) and the durable evidence says the
     *   stage after it failed: either the deploy failed (`failure_stage =
     *   'deploy'`, set by the deploy-failed/deploy-unbound transitions and
     *   cleared by deploy-bound), or the health gate watching that exact
     *   applied generation finalized as failed (the stack's most recent
     *   stack-scoped `health_gate_runs` row, bound to the generation id,
     *   with status `'failed'`). Nothing may be fetched, accepted,
     *   promoted, or re-bound; only the unfinished deploy stage is retried,
     *   and every resume re-opens the health gate on the deploy it runs. A
     *   deploy or health failure with no accepted-generation evidence is
     *   not deploy-resume material: the fetch arm re-decides from the
     *   source instead.
     * Retry routes an operator's request to the stage the evidence actually
     * stopped at, and each arm's in-lock revalidation remains the authority
     * when the state moves in between.
     */
    private acceptedGenerationDispatchStage(app: GitOpsApplicationRow): { stage: 'promote' | 'deploy'; generationId: string } | null {
        const generationId = app.accepted_generation_id;
        if (!generationId) return null;
        if (!GitOpsStore.getInstance().getGeneration(generationId)) {
            // A live application naming a generation that no longer exists is
            // a pointer-integrity violation. The fetch arm is a defensible
            // recovery, but it must announce itself: an operator who asked to
            // retry a stuck dispatch deserves to see why a fetch ran instead.
            console.warn(
                `[GitSource] ${sanitizeForLog(app.stack_name ?? app.id)} names accepted generation ${sanitizeForLog(generationId)} but the row is missing; retry falls back to a fresh fetch.`,
            );
            return null;
        }
        const target = GitOpsStore.getInstance().getTarget(app.id, NodeRegistry.getInstance().getDefaultNodeId());
        if (!target || target.target_status !== 'active') return null;
        // The deploy arm's two evidence kinds both route to re-running the
        // deploy stage only: a failed deploy (`failure_stage = 'deploy'`,
        // set by the deploy-failed/deploy-unbound transitions and cleared
        // by deploy-bound) left the generation undelivered, and a failed
        // health gate (below) delivered it but the verdict says the run
        // is sick. Neither may be fetched, accepted, promoted, or
        // re-bound. healthFinalized() itself records health outcomes as
        // promotions of the healthy/LKG pointers and never writes the
        // target's failure columns, so the health evidence lives in the
        // gate's own durable run rows and in the target's last-verdict
        // columns, not in its failure columns.
        if (target.candidate_generation_id === generationId && target.applied_generation_id !== generationId) {
            return { stage: 'promote', generationId };
        }
        if (target.applied_generation_id !== generationId) return null;
        if (target.failure_stage === 'deploy') {
            return { stage: 'deploy', generationId };
        }
        // A failed health verdict only owns the arm when the deploy it
        // watched actually bound (deploy-bound clears the failure columns,
        // so the honest state is NULL): any other target failure belongs
        // to its own path, not to a deploy resume.
        if (target.failure_stage === null
            && app.stack_name
            && this.appliedGenerationHealthFailed(NodeRegistry.getInstance().getDefaultNodeId(), app.stack_name, generationId)) {
            return { stage: 'deploy', generationId };
        }
        return null;
    }

    /**
     * Whether the stack's most recent stack-scoped health gate run is a
     * `failed` verdict bound to exactly the given generation. Service-scoped
     * gates are excluded: they watch one service, not the applied
     * generation's stack-wide health. An `observing` or `unknown` row is
     * not a health-failure claim, and a row bound to a different (or no)
     * generation cannot vouch for this one, so neither selects an arm;
     * those fall to the fetch arm, which re-decides from the source.
     */
    private appliedGenerationHealthFailed(nodeId: number, stackName: string, generationId: string): boolean {
        const run = DatabaseService.getInstance().getLatestStackHealthGateRun(nodeId, stackName);
        return !!run
            && run.status === 'failed'
            && run.deployed_generation_id === generationId;
    }

    /** Routing context from the live application's target mode. Non-direct modes dispatch as Blueprint. */
    public static dispatchContextFor(app: GitOpsApplicationRow): DispatchContext {
        return {
            targetMode: app.target_mode === 'direct' ? 'direct' : 'blueprint',
            nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
            bindingRevision: null,
        };
    }

    /**
     * An explicit, operator-initiated re-evaluation, resuming at the stage
     * the durable evidence says failed. A fetch or validation failure
     * recorded on the application, or no dispatch evidence at all, drives
     * a fresh fetch-intent reconcile. When the accepted
     * generation is still awaiting delivery (candidate pointer set, applied
     * pointer behind), retry calls dispatchAcceptedGeneration() against
     * exactly that generation: the source is never refetched, and
     * acceptance is never re-run, because both already succeeded and the
     * failure lives past the acceptance boundary. When the generation is
     * already applied but its deploy failed or its health gate's latest
     * stack-scoped verdict is a failure for exactly that generation, retry
     * resumes at the deploy alone (retryDeploy): fetching, accepting,
     * promoting, and re-binding are all refused by the evidence (the
     * applied pointer names this generation; re-binding it would throw),
     * and the resume re-opens the health gate on the deploy it runs. The
     * dispatch's and the deploy-resume's own revalidation under the stack
     * lock stays the authority on whether it may proceed; a refusal comes
     * back as a blocked outcome naming why. A refusal that reserved an
     * attempt settles it carrying the same advice; a refusal before any
     * reservation (no stack bound, no source configured, the stack lock
     * held, or the in-lock source recheck) reserves nothing, so the
     * response itself is the only record, which is deliberate: nothing
     * started, so there is nothing to reconcile later.
     *
     * The 'retry' trigger is recorded on the durable attempt for audit and
     * recovery on all three arms.
     */
    public async retry(
        stackName: string,
        opts: {
            actor: string;
            /** Receives the policy decision when the deploy retry's gate allows on evidence that was not a clean pass. */
            onAllowed?: (allowed: AllowedPolicyEvidence) => void;
        },
    ): Promise<ReconcileResult> {
        const app = this.liveSourceApplication(stackName);
        if (!app) return GitSourceService.noApplicationResult();
        // A source that is suspended, has an operation in flight, has an
        // unfinished recovery, or has an unrecovered interruption marker
        // reports its real state instead of starting work beside it: the
        // suspended projection is the resume advice, the in-flight
        // projection says no settled result exists yet, and the recovery
        // projection is what the recovery path owns. An unrecovered crash
        // can leave an active_operation_stage set with no live work, and
        // retrying over it would race the pass that holds that evidence.
        // Unfinished recovery is inverted, not enumerated: every phase
        // except the settled 'complete' receipt (including 'capturing' and
        // any phase added later) defers, so a new intermediate phase can
        // never silently start retry work beside it. 'complete' is a
        // settled receipt written by recoverySucceeded or
        // rollbackCompleted that no code path clears; deferring on it
        // would strand every future retry on a source that just
        // recovered.
        const unfinishedRecovery = app.recovery_phase !== null && app.recovery_phase !== 'complete';
        if (app.suspended_at || app.active_operation_stage || unfinishedRecovery || app.interruption_stage) {
            return this.deriveReconcileResult(stackName);
        }
        const dispatch = this.acceptedGenerationDispatchStage(app);
        const sourceStageFailure = app.failure_stage === 'fetch' || app.failure_stage === 'validation';
        // The fetch arm owns the precedence: a newer source-stage failure
        // outranks stale dispatch evidence on either arm.
        if (!dispatch || sourceStageFailure) {
            return this.reconcile({
                intent: 'fetch',
                applicationId: app.id,
                stackName,
                trigger: 'retry',
                actor: opts.actor,
            });
        }
        return dispatch.stage === 'promote'
            ? this.retryDispatch(stackName, app.id, dispatch.generationId, opts.actor, opts.onAllowed)
            : this.retryDeploy(stackName, app.id, dispatch.generationId, opts.actor, opts.onAllowed);
    }

    /**
     * The promote arm of retry(): rebuild the accepted-generation contract
     * from the persisted generation row and hand it to the shared dispatch
     * boundary. Only reached when acceptedGenerationDispatchStage proved
     * the pointers, so a missing or corrupt row here means the evidence
     * moved or decayed between the check and the read; that is reported,
     * never papered over with a refetch.
     */
    private async retryDispatch(
        stackName: string,
        applicationId: string,
        generationId: string,
        actor: string,
        onAllowed?: (allowed: AllowedPolicyEvidence) => void,
    ): Promise<ReconcileResult> {
        let dispatch: DispatchResult;
        try {
            const generationRow = GitOpsStore.getInstance().getGeneration(generationId);
            const application = GitOpsStore.getInstance().getApplication(applicationId);
            if (!generationRow || !application) {
                return {
                    outcome: 'blocked',
                    reason: 'The accepted generation could not be read; its dispatch evidence is unavailable.',
                    nextAction: 'view_target_results',
                };
            }
            dispatch = await this.dispatchAcceptedGeneration(
                buildAcceptedGeneration(generationRow),
                GitSourceService.dispatchContextFor(application),
                { trigger: 'retry', actor, onAllowed },
            );
        } catch (e) {
            // Nothing past this point throws once a reservation exists, so
            // a throw here means the contract could not be built or the
            // entry reads failed; the generation stands accepted, and the
            // operator can retry once the cause is fixed. errorForLog keeps
            // the stack for debugging while scrubbing credential-shaped
            // text, which a transport-level failure can carry.
            console.error(
                `[GitSource] Explicit retry could not dispatch the accepted generation for ${sanitizeForLog(stackName)}:`,
                errorForLog(e),
            );
            return {
                outcome: 'blocked',
                reason: 'The accepted generation could not be dispatched; its evidence was unreadable.',
                nextAction: 'view_target_results',
            };
        }
        if (dispatch.status === 'dispatched') {
            // The projection re-read after the dispatch is the truthful
            // post-state answer; every dispatch path that reserved an
            // attempt has settled it before returning.
            return this.deriveReconcileResult(stackName);
        }
        return {
            outcome: 'blocked',
            reason: dispatch.reason,
            nextAction: GitSourceService.dispatchRefusalNextAction(dispatch.reason),
        };
    }

    /**
     * The deploy arm of retry(): resume only the unfinished deploy of a
     * generation the target has already applied. Entry shape mirrors the
     * promote arm's shared boundary: refuse cheaply before taking the
     * stack lock, reserve the durable attempt inside the lock, and settle
     * every reserved path before returning. A lock-held refusal reserves
     * nothing, matching the dispatch boundary's rule that a retry refused
     * before any work started leaves only its response as the record.
     */
    private async retryDeploy(
        stackName: string,
        applicationId: string,
        generationId: string,
        actor: string,
        onAllowed?: (allowed: AllowedPolicyEvidence) => void,
    ): Promise<ReconcileResult> {
        const app = GitOpsStore.getInstance().getApplication(applicationId);
        if (!app?.stack_name) {
            return {
                outcome: 'blocked',
                reason: 'No Direct stack is bound to this application.',
                nextAction: 'resolve_conflict',
            };
        }
        if (!DatabaseService.getInstance().getGitSource(stackName)) {
            return {
                outcome: 'blocked',
                reason: `No Git source is configured for ${stackName}.`,
                nextAction: 'configure_credentials',
            };
        }
        const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
        // Nothing is reserved until the stack lock is held: a deploy
        // resume refused at the lock never started any work, so it must
        // not leave a reservation for startup recovery to chase.
        const lock = await StackOpLockService.getInstance().runExclusive(
            nodeId,
            stackName,
            'git_apply',
            actor,
            () => this.retryDeployLocked(stackName, applicationId, generationId, nodeId, actor, onAllowed),
            getRegistryDeliveryLockContext(),
        );
        if (!lock.ran) {
            const reason = `Another operation (${lock.existing.action}) is already in progress for ${stackName}.`;
            return { outcome: 'blocked', reason, nextAction: 'retry' };
        }
        return lock.result;
    }

    /**
     * The deploy-stage retry, running while the shared stack lock is
     * held. The evidence the entry predicate proved (accepted generation
     * applied to the active Direct target with a recorded deploy failure
     * or a failed stack-scoped health verdict bound to that generation)
     * is re-read fresh here, because it could have moved between the
     * predicate and the lock. Only the deploy branch's steps run, replayed
     * by hand: the intent journal, the policy gate, the tracked Compose
     * deploy, the health gate, and the post-deploy scan. Fetching,
     * accepting, promoting, and re-binding are unreachable here by
     * construction, and the applied pointer itself would refuse a re-bind
     * (targetApplied() throws on a candidate-less re-bind).
     * Every path that reserved its attempt settles it before returning.
     */
    private async retryDeployLocked(
        stackName: string,
        applicationId: string,
        generationId: string,
        nodeId: number,
        actor: string,
        onAllowed?: (allowed: AllowedPolicyEvidence) => void,
    ): Promise<ReconcileResult> {
        const store = GitOpsStore.getInstance();
        const src = DatabaseService.getInstance().getGitSource(stackName);
        if (!src) {
            return {
                outcome: 'blocked',
                reason: `No Git source is configured for ${stackName}.`,
                nextAction: 'configure_credentials',
            };
        }

        let envelope: ReturnType<GitSourceService['gitopsEnvelope']>;
        try {
            const allocated = GitOpsTransitions.getInstance().allocateReconcileAttempt(
                applicationId,
                actor,
                'retry',
                Date.now(),
                undefined,
                // The same markers the promote arm writes, so startup
                // recovery settles an interrupted deploy-resume against
                // this attempt's own deploy evidence: the reservation names
                // the exact generation and records that a deploy was
                // requested under it (always true here: the deploy retry is
                // itself the deploy request, where the promote arm writes
                // the source's auto-deploy flag).
                generationId,
                true,
            );
            if (!allocated.reserved) {
                console.error(
                    `[GitSource] Deploy retry of ${sanitizeForLog(stackName)} allocated an already-reserved operation id ${sanitizeForLog(allocated.operationId)}.`,
                );
                return {
                    outcome: 'blocked',
                    reason: 'A dispatch attempt for this stack is already recorded; check its outcome before dispatching again.',
                    nextAction: 'view_target_results',
                };
            }
            envelope = this.gitopsEnvelope(allocated.operationId, actor, 'retry');
        } catch (e) {
            console.error(
                `[GitSource] Failed to reserve a durable attempt for deploy retry of ${sanitizeForLog(stackName)}:`,
                errorForLog(e),
            );
            return {
                outcome: 'blocked',
                reason: "This stack's GitOps tracking is unavailable; reconfigure the source before dispatching again.",
                nextAction: 'configure_credentials',
            };
        }
        // Every refusal past the reservation settles the attempt: the
        // retry was real work that started durably, and recovery must be
        // able to see how it ended even when it ended in a refusal.
        const settleRefusal = (
            nextAction: ReconcileResult['nextAction'],
            raw: string,
        ): ReconcileResult => {
            const reason = scrubCredentials(raw);
            this.settleAttempt(applicationId, envelope, { outcome: 'blocked', reason, nextAction });
            return { outcome: 'blocked', reason, nextAction };
        };
        try {
            // Re-read the evidence the entry predicate proved. The
            // promotion-era acceptance pointers moving in between means
            // this resume is no longer the truthful response, and the
            // state that replaced it owns what happens next.
            const app = store.getApplication(applicationId);
            if (!app || app.stack_name !== stackName) {
                return settleRefusal('resolve_conflict', 'No Direct stack is bound to this application.');
            }
            if (app.suspended_at) {
                return settleRefusal('resolve_conflict', `Reconciliation is suspended for ${stackName}.`);
            }
            if (app.target_mode !== 'direct') {
                return settleRefusal('resolve_conflict', 'The application is no longer in Direct mode.');
            }
            if (app.accepted_generation_id !== generationId) {
                return settleRefusal('resolve_conflict', 'The accepted generation changed before the deploy retry could run.');
            }
            const genRow = store.getGeneration(generationId);
            if (!genRow) {
                return settleRefusal('view_target_results', 'The accepted generation could not be read; its deploy evidence is unavailable.');
            }
            const target = store.getTarget(applicationId, nodeId);
            // Mirrors the arm selector exactly: deploy-failure evidence, or
            // (clear target evidence plus a failed stack health verdict for
            // this generation). Any other target failure belongs to its own
            // path, not to a deploy resume.
            const deployEvidence = !!target
                && target.target_status === 'active'
                && target.applied_generation_id === generationId
                && (target.failure_stage === 'deploy'
                    || (target.failure_stage === null
                        && this.appliedGenerationHealthFailed(nodeId, stackName, generationId)));
            if (!deployEvidence) {
                // The evidence that selected this arm is gone or has
                // changed (a successful deploy cleared it, a newer
                // operation replaced the pointer, or the failed health
                // verdict is no longer the stack's latest claim for this
                // generation). Nothing here should have run; say so and
                // stop without touching the stack.
                return settleRefusal('view_target_results', 'The target no longer shows this generation as applied with a failed deploy or failed health verdict; nothing was re-deployed.');
            }

            // The deploy intent, identical to the promote arm's: journal
            // it, read it back, and refuse rather than start an untracked
            // deploy (see recordDeployDispatchIntent). A resume whose
            // intent cannot be recorded and read back settles
            // recovery_required because the applied files are real
            // evidence the operator must see.
            const intent = this.recordDeployDispatchIntent({
                stackName,
                applicationId,
                envelope,
                generationId,
                commitSha: genRow.commit_sha,
            });
            if (intent.deployOperationId === null) {
                const cause = intent.refusalCause ? ` (${intent.refusalCause})` : '';
                const reason = `The deploy retry could not record and read back its deploy intent${cause}, so the deploy was not started.`;
                this.settlePostCommitAttempt(stackName, actor, applicationId, envelope, {
                    outcome: 'recovery_required',
                    reason,
                    nextAction: 'view_target_results',
                });
                return { outcome: 'blocked', reason, nextAction: 'view_target_results' };
            }
            const deployOpIntent = intent.deployOperationId;

            try {
                // The policy gate runs inside the deploy's own failure
                // classification, exactly as the completion pipeline runs
                // it there: a gate block after a committed promotion is
                // evidence the operator must see against the applied
                // files, not a pre-work refusal, so it settles
                // recovery_required under the same deploy-failure wording.
                await this.assertDeployFilesReadable(stackName, nodeId);
                const autoDeploy = await (async () => {
                    const manifestRead = await (async () => {
                        const onDisk = await GitProjectManifestService.getInstance().readManifest(
                            stackName,
                            src.repo_url,
                            src.branch,
                        );
                        if (onDisk !== null && 'corrupt' in onDisk) {
                            throw new GitSourceError(
                                'GIT_ERROR',
                                `The managed-project manifest for ${stackName} cannot be trusted (${onDisk.corrupt}).`,
                            );
                        }
                        if (onDisk) return onDisk;
                        const generation = buildAcceptedGeneration(genRow);
                        const revalidation = await this.revalidateAcceptedTarget(generation, genRow, src, stackName);
                        if (!revalidation.ok) {
                            throw new GitSourceError('GIT_ERROR', revalidation.reason);
                        }
                        return revalidation.manifest;
                    })();
                    const { ctx, destroyOverlay } = await this.deployContextWithOptionalOverlay({
                        stackName,
                        nodeId,
                        applicationId,
                        generationId,
                        commitSha: genRow.commit_sha,
                        manifest: manifestRead,
                        source: 'git_apply',
                        actor,
                        gitopsDeployOperationId: deployOpIntent,
                    });
                    try {
                        const deployPolicyOptions = buildSystemPolicyGateOptions(actor, {
                            bypass: false,
                            auditPath: `/api/stacks/${stackName}/git-source/apply`,
                            onAllowed,
                            imageSource: 'compose',
                            // A resume or retry is a person's own action; an
                            // automated trigger has nobody to answer, so unproven
                            // candidate evidence is held there.
                            unattended: isAutomatedReconcileTrigger(envelope.trigger as ReconcileTrigger),
                            overlayDir: ctx.overlayDir,
                        });
                        const deployGate = await assertPolicyGateAllows(stackName, nodeId, deployPolicyOptions);
                        return await ComposeService.getInstance(nodeId).deployStack(
                            stackName,
                            undefined,
                            undefined,
                            ctx,
                            evaluatedDeployCandidateVerification(
                                stackName,
                                nodeId,
                                deployGate.evaluatedCandidates,
                                deployPolicyOptions,
                                deployGate.pullServices,
                                deployGate.noPullOnUp,
                            ),
                        );
                    } finally {
                        await destroyOverlay();
                    }
                })();
                HealthGateService.getInstance().beginStack(
                    nodeId,
                    stackName,
                    'deploy',
                    'system:git-source',
                    { deployedGenerationId: autoDeploy.deployedGenerationId },
                );
                console.log(
                    `[GitSource] Deploy retried for ${stackName} at ${genRow.commit_sha.slice(0, 7)}${autoDeploy.gitopsOperationId ? ` (deploy op ${GitSourceService.shortOperationId(autoDeploy.gitopsOperationId)})` : ''}`,
                );
                // Fire-and-forget, matching the completion pipeline's
                // placement: the scan runs only after a successful deploy
                // and must never delay or fail the retry response.
                triggerPostDeployScan(stackName, nodeId).catch((err) =>
                    console.error(`[Security] Post-deploy scan failed for ${sanitizeForLog(stackName)}:`, err),
                );
                const settledResult = this.finalizeReconcileOutcome(stackName, undefined);
                const settledPayload: ReconcileResult = {
                    ...settledResult,
                    ...(autoDeploy.gitopsOperationId
                        ? { deployGitopsOperationId: autoDeploy.gitopsOperationId }
                        : {}),
                };
                this.settlePostCommitAttempt(stackName, actor, applicationId, envelope, settledPayload);
                return settledPayload;
            } catch (e) {
                // Parity with the completion pipeline: never
                // auto-compensate a deploy failure; the applied files
                // stand, the previous workload keeps running, and the
                // settled row names the failed deploy for recovery and for
                // the operator.
                const scrubbed = scrubCredentials((e as Error).message || String(e));
                console.error(`[GitSource] Deploy retry failed for ${stackName}: ${scrubbed}`);
                // ComposeService stamps the GitOps deploy operation id on
                // the error it rethrows when the deploy was tracked; read
                // it type-guarded so an untracked failure simply yields no
                // correlation instead of trusting an untyped field.
                const stamped: unknown = (e as { gitopsDeployOperationId?: unknown }).gitopsDeployOperationId;
                const deployOpId = typeof stamped === 'string' ? stamped : undefined;
                const reason = `The source applied, but the deploy failed: ${scrubbed}`;
                this.settlePostCommitAttempt(stackName, actor, applicationId, envelope, {
                    outcome: 'recovery_required',
                    reason,
                    nextAction: 'view_target_results',
                    ...(deployOpId ? { deployGitopsOperationId: deployOpId } : {}),
                });
                return { outcome: 'blocked', reason, nextAction: 'view_target_results' };
            }
        } catch (e) {
            // The evidence re-read, the intent journaling, the gate, and
            // the deploy all run inside this try: a store access or an
            // unexpected throw must settle the reserved attempt and return
            // an outcome, never escape runExclusive with it open. Log
            // first; the settled row keeps only the scrubbed message.
            console.error(
                `[GitSource] Deploy retry of ${sanitizeForLog(stackName)} threw:`,
                errorForLog(e),
            );
            return settleRefusal('view_target_results', e instanceof Error ? (e.message || e.name) : String(e));
        }
    }

    /**
     * The deploy intent, shared by the dispatch's deploy branch and the
     * deploy-stage retry: mint the deploy operation id, journal it, and
     * return the id read back from the stored row (not the locally minted
     * one), so what Compose receives is always the exact id recovery will
     * look up. The journal write is dedupe-replayed: a replayed write
     * keeps the previously stored row (and reports it not newly
     * recorded), so the read-back, not the write's return value, is the
     * authority on what is actually stored. The caller hands the returned
     * id to Compose so its deploy transitions land under it.
     *
     * An attempt that cannot durably record and read back its intent
     * returns `deployOperationId: null`, and the caller refuses to start
     * the deploy: an untracked Compose run would leave no evidence row
     * recovery could link the deploy to, and recovery would have to judge
     * the attempt from source state alone. Refusing keeps every settled
     * row's claims backed by recorded rows. Each refusal also journals a
     * `deploy_intent_refused` witness (best-effort like the promotion
     * witness), so an attempt whose settle write failed in the same window
     * still reconstructs as the refusal at recovery instead of an
     * apply-only completion. `refusalCause` carries the scrubbed why for
     * the operator-visible settled reason: a cause-less refusal is
     * undebuggable.
     */
    private recordDeployDispatchIntent(args: {
        stackName: string;
        applicationId: string;
        envelope: EventEnvelope;
        generationId: string;
        commitSha: string;
    }): { deployOperationId: string | null; refusalCause?: string } {
        const deployOperationId = crypto.randomUUID();
        const refuse = (cause: string): { deployOperationId: null; refusalCause: string } => {
            // The cause rides into the operator-visible settled reason, so
            // it is scrubbed like every other error string the dispatch
            // persists.
            const refusalCause = scrubCredentials(cause);
            if (!this.recordGitOps(args.stackName, 'deploy intent refusal witness', () => {
                GitOpsTransitions.getInstance().deployIntentRefused({
                    applicationId: args.applicationId,
                    envelope: args.envelope,
                    generationId: args.generationId,
                    commitSha: args.commitSha,
                });
            })) {
                // recordGitOps already logged the rejection; the operation
                // id ties that line to the intent failure being journaled
                // here. The reservation's deploy-request fact still
                // distinguishes this attempt from an apply-only completion
                // if the settle is lost too, so the witness is
                // belt-and-suspenders, not the last line.
                console.error(
                    `[GitOps] Deploy intent refusal witness unavailable for ${sanitizeForLog(args.stackName)} (operation ${sanitizeForLog(args.envelope.operationId)}); recovery falls back to the reservation's recorded deploy request`,
                );
            }
            return { deployOperationId: null, refusalCause };
        };
        try {
            GitOpsTransitions.getInstance().deployDispatched({
                applicationId: args.applicationId,
                envelope: args.envelope,
                generationId: args.generationId,
                commitSha: args.commitSha,
                deployOperationId,
            });
        } catch (error) {
            console.error(
                `[GitOps] Could not record deploy intent for ${sanitizeForLog(args.stackName)} (operation ${sanitizeForLog(args.envelope.operationId)}):`,
                errorForLog(error),
            );
            return refuse(error instanceof Error ? error.message : String(error));
        }
        let intentRow: GitOpsHistoryRow | undefined;
        try {
            intentRow = GitOpsStore.getInstance()
                .getStageRowForAttempt(args.applicationId, args.envelope.operationId, 'deploy_dispatched');
        } catch (error) {
            // The write landed but the read-back throws (a store still
            // unhealthy in the write's wake): this is the same refusal,
            // not a deploy failure, and it must not be reported as one.
            return refuse(error instanceof Error ? error.message : String(error));
        }
        let journaled: unknown;
        if (intentRow) {
            try {
                journaled = decodeGitOpsJson(intentRow.after_json);
            } catch (error) {
                // A corrupt row is the same refusal as a payload that
                // fails the guard: the stored intent cannot be trusted, so
                // the deploy cannot be started against it. The decode
                // error rides into the cause so the corruption is
                // debuggable from the settled row.
                return refuse(`the stored intent payload failed validation: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        if (!isDeployDispatchedPayload(journaled)) {
            return refuse(intentRow
                ? 'the stored intent payload failed validation'
                : 'the journaled intent row could not be read back');
        }
        return { deployOperationId: journaled.deployOperationId };
    }

    /**
     * The next-action vocabulary for a blocked dispatch. For refusals that
     * reserved an attempt this mirrors what the dispatch's own settled row
     * advises; the lock-held refusal reserves nothing (no settled row
     * exists), and 'retry' is chosen there because nothing started.
     * Transient refusals (the stack lock held by another action, the
     * candidate read that failed on an IO blip) advise retrying the
     * dispatch; the duplicate-reservation and tracking-unavailable refusals
     * name their own remedy in the reason and map to the matching check;
     * post-commit refusals (bind rejection, deploy-intent refusal, dirty
     * promotion, failed deploy) advise viewing the target results; every
     * other pre-promotion refusal is a state conflict to resolve. The
     * reason strings are matched exactly, and the default is the
     * conservative conflict advice: a dispatch message reworded away from
     * these constants still returns a truthful blocked outcome, just with
     * the generic nextAction.
     */
    private static dispatchRefusalNextAction(reason: string): ReconcileResult['nextAction'] {
        if (
            reason === 'Cannot read the accepted candidate; try again.'
            || /^Another operation \(.+\) is already in progress for .+\.$/.test(reason)
        ) {
            return 'retry';
        }
        if (
            reason === 'A dispatch attempt for this stack is already recorded; check its outcome before dispatching again.'
        ) {
            return 'view_target_results';
        }
        if (reason === "This stack's GitOps tracking is unavailable; reconfigure the source before dispatching again.") {
            return 'configure_credentials';
        }
        if (
            reason.startsWith('The promotion committed, but')
            || reason.startsWith('The promotion did not complete cleanly')
            || reason.startsWith('The source applied, but the deploy failed')
        ) {
            return 'view_target_results';
        }
        return 'resolve_conflict';
    }

    /**
     * Source revalidation under the Git mutex, immediately before
     * sourceAccepted. Generation rows are append-only: a stale candidate is
     * left byte-identical and, when policy or fingerprints changed, a new
     * generation carrying current evidence is inserted and becomes the
     * candidate. A modified, missing, or unreadable candidate is refused.
     */
    public async revalidateSourceCandidateBeforeAccept(opts: {
        stackName: string;
        generation: GitOpsGenerationRow;
        evaluation: CandidatePolicyEvaluation;
        trigger: ReconcileTrigger;
        actor: string;
    }): Promise<SourceRevalidationResult> {
        return this.withStackLock(opts.stackName, () => this.revalidateSourceCandidateLocked(opts));
    }

    private async revalidateSourceCandidateLocked(opts: {
        stackName: string;
        generation: GitOpsGenerationRow;
        evaluation: CandidatePolicyEvaluation;
        trigger: ReconcileTrigger;
        actor: string;
    }): Promise<SourceRevalidationResult> {
        const { stackName, generation, evaluation, trigger, actor } = opts;
        const app = GitOpsStore.getInstance().getApplication(generation.application_id);
        if (!app) return { status: 'refuse', reason: 'application disappeared during revalidation' };
        if (!app.materialization_fingerprint) {
            return { status: 'refuse', reason: 'The application has no materialization fingerprint.' };
        }

        const composePaths: string[] = app.compose_paths_json ? JSON.parse(app.compose_paths_json) : [];
        const localFiles = gitSourceLocalComposeFiles(composePaths);
        const candidateAbs = path.resolve(stackManagedRoot(stackName), generation.candidate_dir);
        const parts: Array<{ path: string; content: Buffer }> = [];
        for (const local of localFiles) {
            // Inline containment at the read sink. CodeQL does not credit the
            // wrapped isPathWithinBase helper, so resolve against the candidate
            // dir and check startsWith right here.
            const abs = path.resolve(candidateAbs, local.replace(/\\/g, '/'));
            if (!abs.startsWith(candidateAbs + path.sep)) {
                return { status: 'refuse', reason: 'The staged candidate path is not inside the generation directory.' };
            }
            try {
                parts.push({ path: local, content: readFileSync(abs) });
            } catch (err: unknown) {
                const missing = typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
                return {
                    status: 'refuse',
                    reason: missing
                        ? 'The staged candidate is no longer present.'
                        : 'The staged candidate is unreadable.',
                };
            }
        }
        const storedContent = storedCandidateContentSha256(generation.compose_inputs_json);
        if (storedContent === null) {
            return { status: 'refuse', reason: 'The staged candidate has no recorded content digest.' };
        }
        if (candidateContentFingerprint(parts) !== storedContent) {
            return { status: 'refuse', reason: 'The staged candidate changed after it was recorded.' };
        }
        if (generation.materialization_fingerprint !== app.materialization_fingerprint) {
            return { status: 'refuse', reason: 'The source fingerprint changed after this candidate was recorded.' };
        }

        const sourceEvidenceJson = encodeGitOpsJson({ sourcePolicy: app.source_policy });
        const securityEvidenceJson = encodeGitOpsJson({
            status: evaluation.status,
            policyId: evaluation.policy?.id ?? null,
            // The rules that decided it, not just the verdict. A candidate held
            // under the shipped defaults is recorded as `unavailable` either way,
            // but an operator who sets the candidate rule to allow would
            // otherwise leave a persisted row that reads exactly like a clean
            // acceptance. Nothing downstream reads these applications, so this
            // column is the only place an unattended acceptance on unproven
            // evidence stays attributable.
            //
            // The records are stored too, since a partial-only acceptance has no
            // application and would otherwise read as clean. They carry scan
            // timestamps, so the reuse comparison below looks at a projection of
            // them (see securityPolicyDecision), not at this text: a re-run that
            // rescans the same candidate must not append a generation for an
            // unchanged decision.
            evidenceOutcome: evaluation.evidence?.outcome ?? null,
            evidenceApplications: evaluation.evidence?.applications ?? null,
            // Reason text is scanner output and can echo a registry credential, so
            // it is redacted before it is stored; the comparison ignores it.
            evidenceRecords: evaluation.evidence?.records.map((r) => (
                r.reason === undefined ? r : { ...r, reason: redactSensitiveText(r.reason) }
            )) ?? null,
        });
        if (
            generation.source_policy_evidence_json === sourceEvidenceJson
            && securityPolicyDecision(generation.security_policy_evidence_json) === securityPolicyDecision(securityEvidenceJson)
        ) {
            return { status: 'reuse', generation };
        }

        const next: GitOpsGenerationRow = {
            ...generation,
            id: newGitOpsId(),
            source_policy_evidence_json: sourceEvidenceJson,
            security_policy_evidence_json: securityEvidenceJson,
            previous_generation_id: generation.id,
            operation_id: newGitOpsId(),
            trigger,
            actor,
            created_at: Date.now(),
        };
        DatabaseService.getInstance().getDb().transaction(() => {
            GitOpsStore.getInstance().insertGeneration(next);
            GitOpsTransitions.getInstance().candidateReady(
                app.id,
                next.id,
                app.source_policy !== 'automatic',
                { operationId: next.operation_id, actor, trigger, at: next.created_at },
            );
        })();
        const inserted = GitOpsStore.getInstance().getGeneration(next.id);
        if (!inserted) return { status: 'refuse', reason: 'Replacement generation was not persisted.' };
        return { status: 'replaced', generation: inserted };
    }

    /**
     * Route an accepted generation to its target. Blueprint mode places from
     * an authorized accepted generation's materialization via
     * BlueprintTargetAdapter (never from blueprints.compose_content). Direct
     * mode promotes the generation's own staged candidate through the shared
     * completion pipeline: it never re-enters reconcile()/apply(), because the
     * pending-pull validation those paths perform is about a pull, not about
     * an already-accepted generation.
     * Instead the target is revalidated under the shared stack lock
     * immediately before promotion: the acceptance, the live application
     * row, the target candidate pointer, and a change plan recomputed from
     * the candidate's staged content must all still agree. A disagreement
     * leaves source acceptance intact and refuses the dispatch with no
     * promotion and no Compose execution. Refusals return a blocked outcome
     * rather than throwing: dispatch reports an outcome, it does not raise
     * one at its callers. Once the attempt is reserved, the refusal also
     * settles the durable row: blocked pre-promotion, recovery_required past
     * the commit boundary. Entry-guard refusals return before any
     * reservation exists.
     */
    public async dispatchAcceptedGeneration(
        generation: AcceptedGeneration,
        context: DispatchContext,
        opts: { trigger: ReconcileTrigger; actor: string; onAllowed?: (allowed: AllowedPolicyEvidence) => void },
    ): Promise<DispatchResult> {
        const app = GitOpsStore.getInstance().getApplication(generation.applicationId);
        if (!app) {
            return { status: 'blocked', reason: 'The application could not be read; dispatch is unavailable.', holdable: false };
        }
        if (app.target_mode !== 'direct') {
            return new BlueprintTargetAdapter().dispatch(generation, { ...context, targetMode: 'blueprint' });
        }
        if (!app.stack_name) {
            return { status: 'blocked', reason: 'No Direct stack is bound to this application.', holdable: false };
        }
        const stackName = app.stack_name;
        if (!DatabaseService.getInstance().getGitSource(stackName)) {
            return { status: 'blocked', reason: `No Git source is configured for ${stackName}.`, holdable: false };
        }
        const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
        // Nothing is reserved until the stack lock is held: a dispatch
        // refused at the lock never started any work, so it must not leave a
        // reservation for startup recovery to chase.
        const lock = await StackOpLockService.getInstance().runExclusive(
            nodeId,
            stackName,
            'git_apply',
            opts.actor,
            () => this.dispatchDirectLocked(generation, stackName, nodeId, opts),
            getRegistryDeliveryLockContext(),
        );
        if (!lock.ran) {
            return {
                status: 'blocked',
                holdable: false,
                reason: `Another operation (${lock.existing.action}) is already in progress for ${stackName}.`,
            };
        }
        return lock.result;
    }

    /**
     * Direct dispatch, running while the shared stack lock is held. Reserves
     * its durable attempt, revalidates the live target against the accepted
     * generation, runs the shared completion pipeline over the candidate's
     * own staged content, and binds the target with targetApplied() only
     * after promotion commits. Every path that reserved settles its attempt
     * before returning.
     */
    private async dispatchDirectLocked(
        generation: AcceptedGeneration,
        stackName: string,
        nodeId: number,
        opts: { trigger: ReconcileTrigger; actor: string; onAllowed?: (allowed: AllowedPolicyEvidence) => void },
    ): Promise<DispatchResult> {
        const store = GitOpsStore.getInstance();
        const src = DatabaseService.getInstance().getGitSource(stackName);
        if (!src) {
            return { status: 'blocked', reason: `No Git source is configured for ${stackName}.`, holdable: false };
        }
        // One local feeds both the reservation's deploy-request fact and
        // the pipeline's deploy argument, so the durable fact the recovery
        // reads can never diverge from what this dispatch actually does.
        const deployRequested = src.auto_deploy_on_apply;

        let envelope: ReturnType<GitSourceService['gitopsEnvelope']>;
        try {
            const allocated = GitOpsTransitions.getInstance().allocateReconcileAttempt(
                generation.applicationId,
                opts.actor,
                opts.trigger,
                Date.now(),
                undefined,
                // The marker names this reservation as a dispatch of this
                // exact generation, so startup recovery can settle an
                // interrupted attempt against pipeline-stage evidence.
                generation.generationId,
                // The same row records whether the dispatch will ask the
                // pipeline to deploy. This is the only durable deploy-request
                // fact written before any fallible deploy step, so a store
                // outage that loses the intent, the refusal witness, and the
                // settle together still leaves recovery able to tell a
                // requested deploy from an apply-only completion.
                deployRequested,
            );
            if (!allocated.reserved) {
                // A freshly allocated id collided with an existing reservation
                // row. Re-running the promotion would double-apply work someone
                // else already recorded, so report truthfully and leave that
                // attempt to its own owner (or to startup recovery).
                console.error(
                    `[GitSource] Dispatch of ${sanitizeForLog(stackName)} allocated an already-reserved operation id ${sanitizeForLog(allocated.operationId)}.`,
                );
                return {
                    status: 'blocked',
                    holdable: false,
                    reason: 'A dispatch attempt for this stack is already recorded; check its outcome before dispatching again.',
                };
            }
            envelope = this.gitopsEnvelope(allocated.operationId, opts.actor, opts.trigger);
        } catch (e) {
            console.error(
                `[GitSource] Failed to reserve a durable attempt for dispatch of ${sanitizeForLog(stackName)}:`,
                errorForLog(e),
            );
            return {
                status: 'blocked',
                holdable: false,
                reason: "This stack's GitOps tracking is unavailable; reconfigure the source before dispatching again.",
            };
        }
        const settleRefusal = (
            outcome: 'blocked' | 'recovery_required',
            nextAction: ReconcileResult['nextAction'],
            raw: string,
        ): DispatchResult => {
            // Scrub at the choke point for guard, revalidation, and
            // generic-catch refusals: reasons assembled from validation
            // errors can carry credential-shaped text, and every settled row
            // is operator-visible durable state. The post-commit arms
            // (bindRejected, deployError, filesUntrusted catch) settle
            // directly with literal or already-scrubbed reasons; keep it
            // that way.
            const reason = scrubCredentials(raw);
            this.settleAttempt(generation.applicationId, envelope, { outcome, reason, nextAction });
            return { status: 'blocked', reason, holdable: false };
        };
        // A refusal before the promotion boundary settles blocked with
        // resolve_conflict; the call sites past that boundary settle
        // recovery_required with view_target_results instead, so the next
        // action matches the settled outcome instead of contradicting it.
        const settleBlocked = (raw: string): DispatchResult => settleRefusal('blocked', 'resolve_conflict', raw);
        // An explicitly transient refusal (the candidate read that says "try
        // again") must not prescribe conflict resolution: the settled row is
        // the operator's advice, and the advice here is to dispatch again.
        const settleTransient = (raw: string): DispatchResult => settleRefusal('blocked', 'retry', raw);
        // The pipeline flags when the live files stop being trustworthy; a
        // throw past that boundary settles recovery_required via the catch
        // below. Same by-reference pattern as the started.settled wrapper.
        const progress = { filesUntrusted: false };
        try {
            // Re-read everything the acceptance was decided under. A newer pull,
            // a pause, or a mode change between acceptance and dispatch must
            // refuse promotion here, not race it.
            const app = store.getApplication(generation.applicationId);
            if (!app || app.stack_name !== stackName) {
                return settleBlocked('No Direct stack is bound to this application.');
            }
            if (app.suspended_at) {
                return settleBlocked(`Reconciliation is suspended for ${stackName}.`);
            }
            if (app.target_mode !== 'direct') {
                return settleBlocked('The application is no longer in Direct mode.');
            }
            if (app.accepted_generation_id !== generation.generationId) {
                return settleBlocked('The accepted generation changed before dispatch could promote it.');
            }
            const genRow = store.getGeneration(generation.generationId);
            if (!genRow || genRow.commit_sha !== generation.commitSha) {
                return settleBlocked('The dispatch contract disagrees with the accepted generation.');
            }
            const target = store.getTarget(app.id, nodeId);
            if (!target) {
                return settleBlocked('No Direct target is bound to this application.');
            }
            if (target.target_status !== 'active') {
                return settleBlocked('The Direct target is tombstoned.');
            }
            if (target.candidate_generation_id !== generation.generationId) {
                return settleBlocked('The target candidate no longer matches the accepted generation.');
            }
            // targetApplied() only accepts the exact artifact set and acceptance
            // reference the source layer recorded; capture them while narrowed.
            if (!app.artifact_set_id || !app.source_acceptance_ref) {
                return settleBlocked('The accepted generation has no recorded acceptance evidence to bind.');
            }
            const artifactSetId = app.artifact_set_id;
            const sourceAcceptanceId = app.source_acceptance_ref;

            const revalidation = await this.revalidateAcceptedTarget(generation, genRow, src, stackName);
            if (!revalidation.ok) {
                return revalidation.transient
                    ? settleTransient(revalidation.reason)
                    : settleBlocked(revalidation.reason);
            }
            await probeStaleArtifactEvidence({
                stackName,
                nodeId,
                applicationId: app.id,
                generationId: generation.generationId,
                buildContexts: revalidation.manifest.buildContexts,
                envelope,
            });
            // The Direct target binds inside the pipeline via postPromote,
            // once the promotion has committed, at manual apply's applied()
            // position: the deploy branch opens its GitOps operation against
            // the target's applied generation, so the pointer must already
            // name this generation when Compose runs. A false return from the
            // hook stops the pipeline there: the bindRejected arm (below)
            // classifies the rejection with the recovery_required vocabulary
            // the rewritten files warrant, and no deploy ever ran.
            // Captured from the deploy-intent hook on the refusal path so
            // the settled reason can name why the intent failed: a
            // cause-less refusal is undebuggable for the operator.
            let intentRefusalCause: string | undefined;
            const result = await this.completeGitApply({
                stackName,
                commitSha: generation.commitSha,
                src,
                nodeId,
                // Raw opts.actor: the pipeline keeps its two distinct
                // fallbacks, same as manual apply passes raw opts.actor.
                actor: opts.actor,
                applyOperationId: envelope.operationId,
                gitopsEnv: envelope,
                // Acceptance already happened at the source layer, so the
                // pipeline records no new acceptance and there is no apply
                // operation for an applyFailed wrapper to close.
                gitopsApp: app,
                gitopsGenerationId: null,
                manifest: revalidation.manifest,
                prior: revalidation.prior,
                plan: revalidation.plan,
                pending: revalidation.pending,
                legacyOwnedPaths: revalidation.legacyOwnedPaths,
                deploy: deployRequested,
                bypassPolicy: false,
                onAllowed: opts.onAllowed,
                started: { app: null, env: null, settled: true },
                progress,
                postPromote: () => this.recordGitOps(stackName, 'target binding', () => {
                    GitOpsTransitions.getInstance().targetApplied(nodeId, {
                        applicationId: app.id,
                        generationId: generation.generationId,
                        artifactSetId,
                        sourceAcceptanceId,
                        authority: 'operator',
                        envelope,
                    });
                }),
                // The promotion witness rides the post-commit boundary:
                // written under this dispatch's own operation id
                // immediately after promoteGeneration() has committed the
                // files and before any source bookkeeping, so recovery can
                // prove the promotion from this attempt's evidence alone in
                // every crash window past that point. The commit itself
                // happens inside promoteGeneration(): a process exit between
                // that internal commit and this write, or a failed witness
                // write with no later evidence row landing, leaves the
                // promotion unwitnessed, and recovery then falls back to
                // "unproven", which errs toward retry, never toward claiming
                // files changed.
                promotionWitness: () => this.recordGitOps(stackName, 'promotion witness', () => {
                    GitOpsTransitions.getInstance().promotionCommitted({
                        applicationId: app.id,
                        envelope,
                        generationId: generation.generationId,
                        commitSha: generation.commitSha,
                        planFingerprint: revalidation.plan.fingerprint,
                    });
                }),
                // The deploy intent, shared with the deploy-stage retry:
                // journal it, read it back, and refuse rather than start
                // an untracked deploy (see recordDeployDispatchIntent).
                // The returned null keeps the hook's refusal contract: the
                // pipeline reports deployIntentUnavailable and never hands
                // the stack to Compose. The cause feeds the settled reason
                // below, exactly as the retry arm consumes it.
                deployDispatchIntent: (): string | null => {
                    const intent = this.recordDeployDispatchIntent({
                        stackName,
                        applicationId: app.id,
                        envelope,
                        generationId: generation.generationId,
                        commitSha: generation.commitSha,
                    });
                    intentRefusalCause = intent.refusalCause;
                    return intent.deployOperationId;
                },
            });
            if (result.registryPreflightBlocked) {
                const { reason, transient } = result.registryPreflightBlocked;
                return transient ? settleTransient(reason) : settleBlocked(reason);
            }
            if (result.bindRejected) {
                // The bind ran after promotion committed, inside the
                // pipeline, and its false return stopped the pipeline before
                // the deploy branch opened. Its rejection is the post-commit
                // boundary, so it classifies recovery_required like the throw
                // paths there; nothing past the bind ran. commitSha rides
                // along so this row has the same evidence shape recovery
                // writes for the identical classification.
                const reason = 'The promotion committed, but the Direct target could not be bound to the accepted generation.';
                this.settlePostCommitAttempt(stackName, opts.actor, app.id, envelope, {
                    outcome: 'recovery_required',
                    reason,
                    nextAction: 'view_target_results',
                    commitSha: generation.commitSha,
                });
                return { status: 'blocked', reason, holdable: false };
            }
            if (result.deployIntentUnavailable) {
                // The promotion and the bind completed, but the deploy
                // intent could not be recorded and read back, so the
                // pipeline refused to hand the stack to Compose: the files
                // and the target pointer are real, the deploy simply never
                // started. Classify like the other post-commit arms; the
                // operator inspects the target (its running services are
                // still the previous generation's) and can deploy the stack
                // themselves. Compose never ran, so no deploy id is claimed
                // on the row. The refusal witness row the hook journaled
                // lets recovery reconstruct this exact classification if the
                // settle write fails in the same window.
                const cause = intentRefusalCause ? ` (${intentRefusalCause})` : '';
                const reason = `The promotion committed, but the deploy intent could not be recorded and read back${cause}, so the deploy was not started.`;
                this.settlePostCommitAttempt(stackName, opts.actor, app.id, envelope, {
                    outcome: 'recovery_required',
                    reason,
                    nextAction: 'view_target_results',
                    commitSha: generation.commitSha,
                });
                return { status: 'blocked', reason, holdable: false };
            }
            if (!result.applied) {
                // Defensive parity with the promotion boundary: a pipeline
                // that reports not-applied over files the flag says are
                // rewritten must not settle as a plain resolve-conflict
                // refusal. Both arms are unreachable today (the pipeline
                // only ever returns applied: true); the flag classifies the
                // impossible state by the file evidence, not by hope.
                return progress.filesUntrusted
                    ? settleRefusal('recovery_required', 'view_target_results',
                        'The promotion did not complete cleanly. The stack\'s Compose files may already be updated.')
                    : settleBlocked('The completion pipeline did not apply the accepted generation.');
            }
            if (result.deployError) {
                const reason = `The source applied, but the deploy failed: ${result.deployError}`;
                this.settlePostCommitAttempt(stackName, opts.actor, app.id, envelope, {
                    outcome: 'recovery_required',
                    reason,
                    nextAction: 'view_target_results',
                    // Name the failed deploy's GitOps record when Compose
                    // opened one, so the settled row correlates to it. An
                    // untracked deploy carries no id and the field stays absent.
                    ...(result.deployGitopsOperationId
                        ? { deployGitopsOperationId: result.deployGitopsOperationId }
                        : {}),
                });
                return { status: 'blocked', reason, holdable: false };
            }
            const settledResult = this.finalizeReconcileOutcome(stackName, undefined);
            // The successful tracked deploy's GitOps operation id rides on
            // the settled row so the attempt's evidence names the exact
            // deploy that ran under it; an untracked deploy (null id)
            // leaves the field absent. settlePostCommitAttempt keeps the
            // live write authoritative and mirrors only on failure, matching
            // the deploy-failure arm: recovery reconstructs this
            // classification from the deploy's terminal history when the
            // write fails.
            const settledPayload: ReconcileResult = {
                ...settledResult,
                ...(result.gitopsOperationId
                    ? { deployGitopsOperationId: result.gitopsOperationId }
                    : {}),
            };
            this.settlePostCommitAttempt(stackName, opts.actor, app.id, envelope, settledPayload);
            return { status: 'dispatched' };
        } catch (e) {
            // Guards, revalidation, the pipeline, and the binding all run inside
            // this try: a live read (computeChangePlan's authored-invocation read
            // deliberately throws on transient IO failures), a candidate file
            // read, or a store access must settle the reserved attempt and
            // return an outcome, never escape runExclusive with it open.
            // Log first: this is the only handler for these throws, and the
            // settled row keeps only the scrubbed message, not the stack.
            console.error(
                `[GitSource] Dispatch of ${sanitizeForLog(stackName)} threw (filesUntrusted=${progress.filesUntrusted}):`,
                errorForLog(e),
            );
            const reason = scrubCredentials(e instanceof Error ? (e.message || e.name) : String(e));
            if (progress.filesUntrusted) {
                // Two producers reach this with the flag set: a throw from
                // post-promotion bookkeeping (promotion committed), and a
                // promote failure whose automatic restore also failed (live
                // files half-mutated). The wording must not claim the first
                // case happened when the second did, so it names only what
                // both share: completion failed and the files may be updated.
                const promotedReason = `The promotion did not complete cleanly: ${reason}. The stack's Compose files may already be updated.`;
                this.settlePostCommitAttempt(stackName, opts.actor, generation.applicationId, envelope, {
                    outcome: 'recovery_required',
                    reason: promotedReason,
                    nextAction: 'view_target_results',
                });
                return { status: 'blocked', reason: promotedReason, holdable: false };
            }
            return settleBlocked(reason);
        }
    }

    /**
     * §3B target revalidation for dispatch: prove the accepted generation's
     * staged candidate still describes the only change it was accepted for.
     * The candidate directory, the compose validation, and a change plan
     * recomputed from the candidate's own staged content must all agree with
     * the evidence recorded at pull. Reviewed-live hashes are deliberately
     * not passed (a generation row records none; the pull computed its plan
     * without them), so a live file that moved since acceptance changes a
     * per-operation live hash and breaks fingerprint equality. On success
     * this also assembles everything the shared completion pipeline needs,
     * read from the candidate rather than from any pending pull.
     */
    private async revalidateAcceptedTarget(
        generation: AcceptedGeneration,
        genRow: GitOpsGenerationRow,
        src: StackGitSource,
        stackName: string,
    ): Promise<
        | {
              ok: true;
              prior: GitProjectManifest | null;
              plan: GitChangePlan;
              manifest: GitProjectManifest;
              legacyOwnedPaths: string[] | undefined;
              pending: { candidateRelPath: string; files: ComposeFile[]; envContent: string | null };
          }
        | {
              ok: false;
              reason: string;
              /**
               * The refusal is transient (an IO blip reading the candidate or
               * its staged sync env), not a state the operator has to resolve:
               * the settled attempt should advise a retry, not conflict
               * resolution.
               */
              transient?: boolean;
          }
    > {
        const manifestSvc = GitProjectManifestService.getInstance();
        const priorRead = await manifestSvc.readManifest(stackName, src.repo_url, src.branch);
        if (priorRead !== null && 'corrupt' in priorRead) {
            const identityMismatch = priorRead.corrupt.includes('identity');
            return {
                ok: false,
                reason: identityMismatch
                    ? `The managed-project manifest for ${stackName} is stamped for a different repository or branch. Detach the Git source, then re-link it to the current repository and branch.`
                    : `The managed-project manifest for ${stackName} cannot be trusted (${priorRead.corrupt}). Detach the Git source and re-link it to rebuild the managed project.`,
            };
        }
        const prior = priorRead;

        const managedRoot = path.resolve(stackManagedRoot(stackName));
        const candidateRelPath = genRow.candidate_dir;
        const pathReason = validateCandidateRelPath(candidateRelPath, managedRoot);
        if (pathReason) return { ok: false, reason: pathReason };
        // Inline barrier at the access sink (CodeQL path-injection).
        const candidateAbs = path.resolve(managedRoot, candidateRelPath);
        if (!candidateAbs.startsWith(managedRoot + path.sep)) {
            return { ok: false, reason: 'candidateRelPath escapes the managed root' };
        }
        try {
            await fsPromises.access(candidateAbs);
        } catch (accessErr: unknown) {
            const code = (accessErr as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT') {
                console.error(
                    `[GitSource] dispatch candidate access failed for ${sanitizeForLog(stackName)}:`,
                    accessErr instanceof Error ? accessErr.message : String(accessErr),
                );
                return { ok: false, reason: 'Cannot read the accepted candidate; try again.', transient: true };
            }
            return { ok: false, reason: 'The accepted candidate is no longer staged; pull the source again.' };
        }

        // The synced env was staged into the candidate at pull; read it back
        // from there rather than from any pending row the pull wrote.
        let envContent: string | null = null;
        if (src.sync_env) {
            try {
                envContent = await fsPromises.readFile(path.join(candidateAbs, '.env'), 'utf8');
            } catch (envErr: unknown) {
                if ((envErr as NodeJS.ErrnoException).code !== 'ENOENT') {
                    console.error(
                        `[GitSource] dispatch could not read the staged sync env for ${sanitizeForLog(stackName)}:`,
                        envErr instanceof Error ? envErr.message : String(envErr),
                    );
                    return { ok: false, reason: 'Cannot read the accepted candidate; try again.', transient: true };
                }
            }
        }

        const bounds = manifestSvc.boundsConfig();
        const inventory = await ComposeInputDiscoveryService.getInstance().discoverFromClone({
            cloneDir: candidateAbs,
            composePaths: src.compose_paths,
            contextDir: src.context_dir,
            syncEnv: src.sync_env,
            bounds,
        });
        const classified = await classifyInventoryEncryption(candidateAbs, inventory.inputs);
        if (classified.refusals.length > 0) {
            return {
                ok: false,
                reason: classified.refusals.map((r) => r.reason).join('; '),
            };
        }
        inventory.inputs = classified.inputs;
        const syncEnvEntry = src.sync_env ? this.syncEnvEntryFor(envContent) : null;
        const capabilityInputs = mergeSyncEnvEntry(inventory.inputs, syncEnvEntry);
        const capabilityBlock = this.capabilityPromotionBlock(
            stackName,
            generation.applicationId,
            capabilityInputs,
            genRow.secret_capability_json,
        );
        if (capabilityBlock) return { ok: false, reason: capabilityBlock };

        const candValidation = await this.validateStagedCandidate({
            stackName,
            candidateRelPath,
            composePaths: src.compose_paths,
            contextDir: src.context_dir,
            syncEnv: src.sync_env,
            inputs: capabilityInputs,
            applicationId: generation.applicationId,
            commitSha: generation.commitSha,
            generationId: generation.generationId,
            sourceRoot: candidateAbs,
        });
        if (!candValidation.ok) {
            return { ok: false, reason: `Candidate validation failed: ${candValidation.error}` };
        }
        const plan = await this.computeChangePlan({
            stackName,
            commitSha: generation.commitSha,
            mode: 'update',
            src,
            inventory,
            envContent,
            prior: prior ?? null,
        });
        if (plan.blocked) {
            return {
                ok: false,
                reason: 'The change plan for the accepted generation is blocked by local conflicts. Resolve them before applying.',
            };
        }
        if (plan.invocationBlocked) {
            return {
                ok: false,
                reason: 'The live Compose invocation no longer matches the last applied generation. Review the change plan before dispatching again.',
            };
        }
        // The fingerprint comparison is the only proof here that the accepted
        // generation still describes the only change it was accepted for, so
        // it fails closed: a generation row with no recorded fingerprint has
        // no evidence to compare against, which is a refusal, not a pass.
        // (Candidate staging records the plan's fingerprint whenever pull
        // computed one; a null stored value means pull could not, or the row
        // predates the evidence, and neither case is proof of no drift.) A
        // mismatch of recorded evidence refuses the same way.
        if (genRow.change_plan_fingerprint === null) {
            return {
                ok: false,
                reason: 'The accepted generation records no change-plan evidence to compare against the live target. Fetch and accept again before dispatching.',
            };
        }
        if (plan.fingerprint !== genRow.change_plan_fingerprint) {
            return {
                ok: false,
                reason: 'The live target no longer matches the accepted generation; review the change plan before dispatching again.',
            };
        }

        const manifest = manifestSvc.buildManifest({
            stackName,
            repoUrl: src.repo_url,
            branch: src.branch,
            commitSha: generation.commitSha,
            projectRoot: src.context_dir,
            composeFiles: src.compose_paths,
            projectName: stackName,
            invocation: plan.candidateInvocation,
            inputs: mergeSyncEnvEntry(inventory.inputs, syncEnvEntry),
            refusals: inventory.refusals,
            buildContexts: inventory.buildContexts,
            bounds,
            priorManifest: prior ?? null,
            state: inventory.refusals.length > 0 ? 'partial' : 'active',
        });
        // An existing pre-manifest stack adopts ONLY the paths the legacy
        // format owned, identical to the manual apply pipeline.
        const legacyOwnedPaths = prior
            ? undefined
            : [
                ...(src.applied_deploy_spec?.files ?? [PRIMARY_COMPOSE_FILENAME]),
                ...(src.sync_env ? ['.env'] : []),
            ];
        const files: ComposeFile[] = [];
        for (const local of gitSourceLocalComposeFiles(src.compose_paths)) {
            files.push({ path: local, content: await fsPromises.readFile(path.resolve(candidateAbs, local), 'utf8') });
        }
        return {
            ok: true,
            prior: prior ?? null,
            plan,
            manifest,
            legacyOwnedPaths,
            pending: { candidateRelPath, files, envContent },
        };
    }

    /** The sync-env manifest entry for staged env content, or null when there is none. */
    private syncEnvEntryFor(envContent: string | null): ComposeInputEntry | null {
        if (envContent === null) return null;
        return syncEnvInputEntry(envContent);
    }

    /**
     * Acquire the shared stack-operation lock then run applyLocked.
     * Callers that already hold the Git per-stack mutex (public apply, webhook
     * auto-apply) use this so capture/promote/handoff/deploy cannot race other
     * lifecycle ops. Do not nest withStackLock here.
     */
    private async applyWithSharedLock(
        stackName: string,
        commitSha: string,
        opts: GitApplyOpts,
        operationId?: string,
    ): Promise<GitApplyResult> {
        const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
        const lock = await StackOpLockService.getInstance().runExclusive(
            nodeId,
            stackName,
            'git_apply',
            opts.actor ?? 'system:git-source',
            () => this.applyLocked(stackName, commitSha, opts, operationId),
            getRegistryDeliveryLockContext(),
        );
        if (!lock.ran) {
            throw new GitSourceError(
                'GIT_ERROR',
                `Another operation (${lock.existing.action}) is already in progress for ${stackName}.`,
            );
        }
        return lock.result;
    }

    /**
     * Body of apply(); assumes the caller already holds Git mutex + shared stack lock.
     *
     * The wrapper exists so a throw anywhere in the body still closes the
     * operation. An apply that started and never terminated would leave the
     * source projecting `applying` until the next restart reclassified it as an
     * interruption, which reads as "still working" when nothing is.
     */
    private async applyLocked(
        stackName: string,
        commitSha: string,
        opts: GitApplyOpts,
        operationId?: string,
    ): Promise<GitApplyResult> {
        const started: { app: GitOpsApplicationRow | null; env: ReturnType<GitSourceService['gitopsEnvelope']> | null; settled: boolean } = {
            app: null,
            env: null,
            settled: false,
        };
        try {
            return await this.applyLockedBody(stackName, commitSha, opts, started, operationId);
        } catch (e) {
            const failure = asGitSourceFailure(e);
            if (started.app && started.env && !started.settled) {
                const app = started.app;
                const env = started.env;
                this.recordGitOps(stackName, 'apply failure', () => {
                    GitOpsTransitions.getInstance().applyFailed(
                        app.id,
                        failure instanceof GitSourceError ? failure.code : 'apply',
                        env,
                    );
                });
            }
            throw failure;
        }
    }

    /**
     * The shared completion pipeline, run by manual apply and (after the
     * dispatch rewrite) accepted-generation dispatch alike: recovery
     * capture, promotion, the applied last-plan outcome (blocked is set by
     * applyLockedBody during plan validation; rolled_back/failed here on a
     * promote failure), the applied mark, the acceptance transition,
     * managed-path conflict resolution, cache invalidation, the Compose
     * deploy, recovery handoff, and the health gate, in one deliberate
     * order: last-plan 'applied', conflict resolution, apply activity, and
     * cache invalidation precede the applied mark; the acceptance follows
     * it; the deploy branch hands recovery off before Compose and links the
     * health gate after. The dispatch caller's postPromote bind runs
     * between the acceptance transition and the deploy branch, so both
     * callers hold the target pointer when the deploy opens its own GitOps
     * operation. Two evidence slots sit inside that order on the dispatch
     * path: the promotion witness writes immediately after the filesystem
     * commit returns, before the last-plan write, and the deploy intent
     * writes at the top of the deploy branch, before the policy gate and
     * the recovery handoff, whose null return stops the pipeline there
     * rather than starting an untracked deploy. Callers
     * arrive with the change plan already
     * validated against live state; everything here is what must
     * happen identically no matter who drove the plan. Cache
     * invalidation and the post-deploy scan live here, not in any
     * route, so every trigger gets them exactly once.
     */
    private async completeGitApply(args: {
        stackName: string;
        commitSha: string;
        src: StackGitSource;
        nodeId: number;
        /** Raw opts.actor. The pipeline keeps main's two distinct fallbacks below. */
        actor: string | undefined;
        reconcileTrigger?: ReconcileTrigger;
        applyOperationId: string;
        gitopsEnv: ReturnType<GitSourceService['gitopsEnvelope']>;
        gitopsApp: GitOpsApplicationRow | null;
        gitopsGenerationId: string | null;
        manifest: GitProjectManifest;
        prior: GitProjectManifest | null;
        plan: GitChangePlan;
        pending: {
            candidateRelPath: string;
            files: ComposeFile[];
            envContent: string | null;
        };
        legacyOwnedPaths: string[] | undefined;
        deploy: boolean;
        bypassPolicy: boolean;
        onAllowed?: (allowed: AllowedPolicyEvidence) => void;
        started: { app: GitOpsApplicationRow | null; env: ReturnType<GitSourceService['gitopsEnvelope']> | null; settled: boolean };
        /**
         * By-reference out-param, required so no caller can silently opt out of
         * the classification below: set to true the moment the live Compose
         * files are no longer trustworthy as the previous generation's: either
         * promoteGeneration committed, or its failure left them mutated with
         * the automatic restore also failing (recovery_required). A throw after
         * that point is classified by the dispatch caller as recovery_required
         * rather than a plain refusal. applyLockedBody passes an unused one;
         * its own error handling (the applyFailed wrapper) does not consult it.
         */
        progress: { filesUntrusted: boolean };
        /**
         * Optional hook at the post-commit boundary, running after the
         * acceptance transition and before the deploy branch. Direct
         * dispatch passes the target bind here: beginGitOpsDeploy reads the
         * target's applied generation when it opens the deploy's own GitOps
         * operation, so the pointer must already name this generation by the
         * time Compose runs, the same position manual apply's applied()
         * transition occupies. The hook's return gates the deploy branch:
         * false stops the pipeline before the branch opens, so before the
         * deploy intent, the policy gate, the recovery handoff, and Compose,
         * and the result reports bindRejected. The shipped hook
         * does not throw: recordGitOps converts a throwing transition into a
         * false return. The progress flag is already set when this hook runs,
         * so a throwing hook added later would still be classified
         * recovery_required by the caller.
         */
        postPromote?: () => boolean;
        /**
         * Optional hook running immediately after the promotion has
         * committed (the file rewrite completes inside promoteGeneration();
         * this fires on its return) and before any source bookkeeping.
         * Dispatch passes a writer for the operation-scoped promotion
         * witness here, so the durable evidence that the files were
         * rewritten exists in every crash window after the promotion, apart
         * from the short interval between the internal commit and this hook.
         * The shipped hook does not throw (recordGitOps converts a failure
         * into a logged no-op), and a recording failure must not abort a
         * promotion that already happened: with no later evidence row
         * landed, recovery reports the promotion unproven and recommends a
         * retry (if the bind still lands afterward, recovery reconstructs
         * from the bind and deploy-intent arms instead).
         */
        promotionWitness?: () => void;
        /**
         * Optional hook at the deploy-intent boundary, running at the top of
         * the deploy branch, before the policy gate and the recovery
         * finalize. Dispatch passes a writer for the durable deploy intent
         * here and returns the deploy operation id it recorded; the id is
         * threaded into the deploy's invocation context, so Compose opens
         * its own deploy transitions under the exact id the dispatch
         * journaled. Returning null (a failed intent write or read-back)
         * makes the pipeline refuse to start the deploy and report
         * `deployIntentUnavailable`, because a deploy with no journaled
         * intent leaves recovery unable to tell what Compose did under the
         * attempt; the shipped hook also journals a refusal witness, so
         * recovery of an attempt whose settle write failed in the same
         * window reconstructs the refusal instead of an apply-only
         * completion. Returning undefined (manual apply passes no hook)
         * keeps the pre-existing behavior of letting Compose mint its own id.
         */
        deployDispatchIntent?: () => string | null | undefined;
    }): Promise<GitApplyResult> {
        const { stackName, commitSha, src, nodeId, applyOperationId, gitopsEnv, gitopsApp, gitopsGenerationId } = args;
        // Byte-parity with main: recovery capture and the policy gate fall
        // back to 'git-source'; the Compose deploy and the health gate fall
        // back to 'system:git-source'. Activity rows use the resolved
        // `actor` either way.
        const actor = args.actor ?? 'system:git-source';
        const captureActor = args.actor ?? 'git-source';
        const { manifest, prior, plan } = args;
        const db = DatabaseService.getInstance();
        const manifestSvc = GitProjectManifestService.getInstance();
        const recoverySvc = StackUpdateRecoveryService.getInstance();
        let recoveryId: string | undefined;

        try {
            await this.assertServiceFilesReadable(stackName, nodeId);
            const candidate = await recoverySvc.captureCandidate({
                nodeId,
                stackName,
                createdBy: captureActor,
                operationKind: 'git_apply',
            });
            recoveryId = candidate.id;
        } catch (captureError) {
            const detail = captureError instanceof Error ? captureError.message : String(captureError);
            console.error(
                `[GitSource] Recovery capture failed before apply of ${sanitizeForLog(stackName)}:`,
                detail,
            );
            throw new GitSourceError(
                'GIT_ERROR',
                `Rollback capture failed before apply; refusing to promote without recovery coverage: ${scrubCredentials(detail)}`,
            );
        }
        try {
            await manifestSvc.promoteGeneration(stackName, {
                sha: commitSha,
                candidateRelPath: args.pending.candidateRelPath,
                manifest,
                priorManifest: prior ?? null,
                adoptExistingMaterializedPaths: args.legacyOwnedPaths,
            });
        } catch (e) {
            // Pre-mutation refusals and promotion failures surface as
            // GitSourceErrors. Typed PromoteGenerationError records whether
            // restore confirmed so last_plan_outcome never claims a rollback
            // that did not happen.
            if (recoveryId) {
                try {
                    await recoverySvc.abandon(recoveryId);
                } catch (abandonError) {
                    console.warn(
                        `[GitSource] Failed to abandon recovery after promote failure for ${sanitizeForLog(stackName)}:`,
                        abandonError instanceof Error ? abandonError.message : String(abandonError),
                    );
                }
            }
            if (e instanceof GitSourceError) {
                // Fail dangerous before the rethrow: promoteGeneration throws
                // no GitSourceError today, so one reaching here has unknown
                // provenance relative to the file mutation, and its message
                // cannot be trusted to mean "pre-mutation". The dispatch
                // caller must treat the live files as untrusted.
                args.progress.filesUntrusted = true;
                throw e;
            }
            const raw = e instanceof Error ? e.message : String(e);
            console.error(`[GitSource] promotion failed for ${sanitizeForLog(stackName)}:`, errorForLog(e));
            const sensitivePaths = manifest.inputs
                .filter((i) => i.sensitivity === 'high' && i.materializedPath !== null)
                .map((i) => i.materializedPath!);
            let redacted = raw;
            for (const rel of sensitivePaths) {
                redacted = redacted.split(rel).join('[redacted]');
            }
            const phase = e instanceof PromoteGenerationError ? e.phase : 'pre_mutation';
            if (phase === 'recovery_required') {
                // The automatic restore failed, so the live Compose files may
                // already be the incoming generation's or a mix of both. Past
                // that boundary a throw must settle recovery_required for the
                // dispatch caller, not a plain refusal. 'restored' keeps the
                // flag false: the files were rolled back, blocked is truthful.
                args.progress.filesUntrusted = true;
            }
            if (phase === 'restored') {
                db.setGitSourceLastPlan(stackName, plan.fingerprint, 'rolled_back');
                this.recordGitActivity(
                    stackName,
                    'git_apply_rolled_back',
                    `Git apply rolled back for ${stackName} (${commitSha.slice(0, 7)}, op ${GitSourceService.shortOperationId(applyOperationId)}, plan ${plan.fingerprint.slice(0, 12)})`,
                    actor,
                    'warning',
                    { operationId: applyOperationId },
                );
            } else {
                db.setGitSourceLastPlan(stackName, plan.fingerprint, 'failed');
                this.recordGitActivity(
                    stackName,
                    'git_apply_failed',
                    `Git apply failed for ${stackName} (${commitSha.slice(0, 7)}, op ${GitSourceService.shortOperationId(applyOperationId)}, plan ${plan.fingerprint.slice(0, 12)})`,
                    actor,
                    'error',
                    { operationId: applyOperationId },
                );
            }
            throw new GitSourceError('GIT_ERROR', scrubCredentials(redacted));
        }
        // The promotion has committed: the live Compose files now hold the
        // incoming generation, and every step from here is bookkeeping.
        args.progress.filesUntrusted = true;
        // Witness the commit before any bookkeeping runs. If the process dies
        // between this line and the source-row updates below, the files are
        // rewritten while the source rows still describe the previous
        // generation; the witness is the only durable evidence that survives
        // that window, and recovery reads it in preference to source state.
        args.promotionWitness?.();
        const appliedSpec = this.deriveAppliedSpec(src.compose_paths, src.context_dir);
        db.setGitSourceLastPlan(stackName, plan.fingerprint, 'applied');
        DriftLedgerService.getInstance().resolveManagedPathConflicts(nodeId, stackName);
        this.recordGitActivity(
            stackName,
            'git_apply',
            `Git apply succeeded for ${stackName} (${commitSha.slice(0, 7)}, op ${GitSourceService.shortOperationId(applyOperationId)}, plan ${plan.fingerprint.slice(0, 12)})`,
            actor,
        );
        // Promotion has committed and rewritten the authoritative Compose
        // files, so cached stats/statuses/project-name state is stale here
        // whether or not a deploy follows. This must fire exactly once per
        // successful promotion, from every trigger, not only the manual
        // apply route (which used to invalidate here itself).
        invalidateNodeCaches(nodeId);

        const hash = this.hashContent(args.pending.files, args.pending.envContent);
        db.markGitSourceApplied(stackName, commitSha, hash);
        db.setGitSourceAppliedSpec(stackName, appliedSpec);

        // The files are on disk and the source row now points at this commit,
        // so this is where the generation becomes the accepted one.
        if (gitopsApp && gitopsGenerationId) {
            const recorded = this.recordGitOps(stackName, 'acceptance', () => {
                GitOpsTransitions.getInstance().applied({
                    applicationId: gitopsApp.id,
                    generationId: gitopsGenerationId,
                    artifactSetId: newGitOpsId(),
                    sourceAcceptanceId: newGitOpsId(),
                    authority: acceptanceAuthorityForWebhook(
                        actor ?? 'unknown',
                        args.reconcileTrigger ?? 'manual',
                    ),
                    envelope: gitopsEnv,
                });
            });
            args.started.settled = true;
            // The files are on disk either way. What we can still control is
            // not leaving the operation open when the acceptance was rejected.
            if (!recorded) this.abandonGitOpsOperation(stackName, gitopsApp.id, gitopsEnv);
            else {
                await resolveAndRecordArtifactSet({
                    stackName,
                    nodeId,
                    applicationId: gitopsApp.id,
                    generationId: gitopsGenerationId,
                    buildContexts: args.manifest.buildContexts,
                    envelope: gitopsEnv,
                });
            }
        }

        if (args.deploy && gitopsApp) {
            const store = GitOpsStore.getInstance();
            const appRow = store.getApplication(gitopsApp.id) ?? gitopsApp;
            const artifactSetId = appRow.artifact_set_id;
            const composeFile = args.pending.files.find((f) => f.path === PRIMARY_COMPOSE_FILENAME)
                ?? args.pending.files[0];
            const composeContent = composeFile?.content ?? null;
            const preflight = await evaluateRegistryReadiness(
                {
                    artifactSetId,
                    requiredNodeIds: [nodeId],
                    stackName,
                    composeContent,
                },
                { abortSignal: AbortSignal.timeout(30_000) },
            );
            const transitions = GitOpsTransitions.getInstance();
            transitions.recordPreflightEvaluation({
                applicationId: gitopsApp.id,
                evidenceJson: encodePreflightEvidenceJson(preflight),
            });
            if (isPreflightBlocked(preflight)) {
                const reason = registryPreflightBlockReason(preflight);
                transitions.setRegistryPreflightBlockedLimitation({
                    applicationId: gitopsApp.id,
                    detail: reason,
                });
                return {
                    applied: true,
                    deployed: false,
                    recoveryId,
                    registryPreflightBlocked: {
                        reason,
                        transient: isRegistryPreflightTransient(preflight),
                    },
                };
            }
            transitions.setRegistryPreflightBlockedLimitation({
                applicationId: gitopsApp.id,
                detail: null,
            });
        }

        // The caller's post-commit bind (Direct dispatch's targetApplied)
        // runs at the same position manual apply's acceptance transition
        // occupies, so the deploy branch below reads a target pointer that
        // already names this generation. The hook gates the deploy branch:
        // an explicit false (the bind was rejected) stops the pipeline here,
        // before the deploy intent is journaled, before the policy gate is
        // evaluated, and before Compose runs. The
        // recovery capture stays for the operator: the promotion did commit,
        // so the pre-promote generation remains the rollback cover, and the
        // recovery capture row is its own durable record.
        if (args.postPromote?.() === false) {
            return { applied: true, deployed: false, bindRejected: true, recoveryId };
        }

        const shouldDeploy = args.deploy;
        const diag = isDebugEnabled();
        if (diag) console.log('[GitSource:diag] apply wrote stack=%s sha=%s deploy=%s', sanitizeForLog(stackName), sanitizeForLog(commitSha.slice(0, 7)), sanitizeForLog(shouldDeploy));

        const finalizeRecoveryCurrent = async (id: string, immediateVerified: boolean): Promise<void> => {
            if (!recoverySvc.markAcquired(id)) {
                await recoverySvc.abandon(id);
                throw new Error('Failed to mark recovery generation as acquired');
            }
            if (!recoverySvc.handoff(id, nodeId, stackName)) {
                await recoverySvc.abandon(id);
                throw new Error('Failed to hand off recovery generation');
            }
            if (!recoverySvc.markReconciling(id)) {
                throw new Error('Failed to mark recovery generation as reconciling');
            }
            if (immediateVerified && !recoverySvc.markImmediateVerified(id)) {
                console.warn(`[GitSource] Could not CAS immediate_verified for recovery ${sanitizeForLog(id)}`);
            }
        };

        if (shouldDeploy) {
            try {
                // Journal the deploy intent (and the exact deploy operation
                // id it names) before any fallible deploy preparation: the
                // policy gate below can block and the recovery handoff can
                // throw, so durable intent must already exist when they do.
                // An attempt that reached the deploy branch and vanished
                // without an intent row would read as an apply-only
                // completion, which is the false convergence the intent
                // exists to prevent.
                // A null from the hook means the intent could not be
                // durably recorded and read back: refuse to start the
                // deploy, because an untracked Compose run would leave
                // recovery with nothing to link it to this attempt. Manual
                // apply passes no hook (undefined) and keeps the pre-existing
                // untracked behavior, which its own settle path does not
                // depend on. The journaled id is threaded into the deploy
                // invocation below, so the tracked deploy's rows land under
                // the intent row's exact id.
                const deployOpIntent = args.deployDispatchIntent?.();
                if (deployOpIntent === null) {
                    return { applied: true, deployed: false, deployIntentUnavailable: true, recoveryId };
                }
                await this.assertDeployFilesReadable(stackName, nodeId);
                // Shared stack lock already held as git_apply for capture→deploy.
                const autoDeploy = await (async () => {
                    const { ctx, destroyOverlay } = await this.deployContextWithOptionalOverlay({
                        stackName,
                        nodeId,
                        applicationId: gitopsApp?.id ?? null,
                        generationId: gitopsGenerationId,
                        commitSha,
                        manifest,
                        source: 'git_apply',
                        actor,
                        gitopsDeployOperationId: deployOpIntent ?? undefined,
                    });
                    try {
                        const applyPolicyOptions = buildSystemPolicyGateOptions(captureActor, {
                            bypass: args.bypassPolicy === true,
                            auditPath: `/api/stacks/${stackName}/git-source/apply`,
                            onAllowed: args.onAllowed,
                            // A GitOps deploy is a plain `up`: it pulls only what
                            // Compose's own pull policy makes it pull.
                            imageSource: 'compose',
                            // An operator's own apply is attended; every automated
                            // trigger has nobody to ask, so unproven candidate
                            // evidence is held by Candidate not evaluated.
                            unattended: isAutomatedReconcileTrigger(args.reconcileTrigger),
                            overlayDir: ctx.overlayDir,
                        });
                        const applyGate = await assertPolicyGateAllows(stackName, nodeId, applyPolicyOptions);
                        if (recoveryId) {
                            await finalizeRecoveryCurrent(recoveryId, false);
                        }
                        return await ComposeService.getInstance(nodeId).deployStack(
                            stackName,
                            undefined,
                            undefined,
                            ctx,
                            evaluatedDeployCandidateVerification(
                                stackName,
                                nodeId,
                                applyGate.evaluatedCandidates,
                                applyPolicyOptions,
                                applyGate.pullServices,
                                applyGate.noPullOnUp,
                            ),
                        );
                    } finally {
                        await destroyOverlay();
                    }
                })();
                if (recoveryId) {
                    if (!recoverySvc.markImmediateVerified(recoveryId)) {
                        console.warn(`[GitSource] Could not CAS immediate_verified for recovery ${sanitizeForLog(recoveryId)}`);
                    }
                }
                const healthGateId = HealthGateService.getInstance().beginStack(
                    nodeId,
                    stackName,
                    'deploy',
                    'system:git-source',
                    { deployedGenerationId: autoDeploy.deployedGenerationId },
                );
                if (recoveryId) {
                    recoverySvc.linkGateOrRetain(recoveryId, healthGateId);
                }
                // The deploy's canonical GitOps operation id, logged here so
                // an operator can match the apply against the deploy's own
                // transitions by the same id (dispatch's journaled intent
                // names it; a non-dispatch caller's Compose run mints its
                // own).
                console.log(
                    `[GitSource] Applied and deployed ${stackName} at ${commitSha.slice(0, 7)}${autoDeploy.gitopsOperationId ? ` (deploy op ${GitSourceService.shortOperationId(autoDeploy.gitopsOperationId)})` : ''}`,
                );
                // Fire-and-forget, matching the manual apply route's prior
                // placement: the scan runs only after a successful deploy and
                // must never delay or fail the apply response.
                triggerPostDeployScan(stackName, nodeId).catch((err) =>
                    console.error(`[Security] Post-deploy scan failed for ${sanitizeForLog(stackName)}:`, err),
                );
                // Fire-and-forget so observation cannot delay or fail a successful apply.
                const artifactApp = gitopsApp ?? GitOpsStore.getInstance().getLiveDirectApplication(stackName);
                if (artifactApp) {
                    recordObservedRuntimeArtifactForDeploy({
                        stackName,
                        nodeId,
                        applicationId: artifactApp.id,
                        envelope: gitopsEnv,
                    }).catch((err) =>
                        console.error(`[GitSource] Runtime artifact observation failed for ${sanitizeForLog(stackName)}:`, err),
                    );
                    // The invocation half of the same observation, recorded here
                    // rather than in the deploy because this is the last point
                    // where the freshly applied generation and the running
                    // project are known to be the same thing. Reading it on a
                    // later tick would compare a project that could since have
                    // been recreated against a generation that has since been
                    // superseded.
                    recordObservedInvocationForDeploy({
                        stackName,
                        nodeId,
                        applicationId: artifactApp.id,
                        envelope: gitopsEnv,
                    }).catch((err) =>
                        console.error(`[GitSource] Invocation observation failed for ${sanitizeForLog(stackName)}:`, err),
                    );
                }
                return { applied: true, deployed: true, recoveryId, gitopsOperationId: autoDeploy.gitopsOperationId };
            } catch (e) {
                // R1: do not auto-compensate. Keep applied files and leave the
                // pre-promote generation is_current for manual rollback.
                if (recoveryId) {
                    const row = recoverySvc.get(recoveryId);
                    if (row && row.is_current !== 1) {
                        try {
                            await finalizeRecoveryCurrent(recoveryId, false);
                        } catch (handoffError) {
                            console.warn(
                                `[GitSource] Failed to hand off recovery after deploy failure for ${sanitizeForLog(stackName)}:`,
                                handoffError instanceof Error ? handoffError.message : String(handoffError),
                            );
                        }
                    }
                }
                const scrubbed = scrubCredentials((e as Error).message || String(e));
                console.error(`[GitSource] Auto-deploy failed for ${stackName}: ${scrubbed}`);
                // ComposeService stamps the GitOps deploy operation id on the
                // error it rethrows when the deploy was tracked; read it
                // type-guarded so an untracked deploy (no stamp) simply yields
                // no correlation instead of trusting an untyped field.
                const stamped: unknown = (e as { gitopsDeployOperationId?: unknown }).gitopsDeployOperationId;
                const deployOpId = typeof stamped === 'string' ? stamped : undefined;
                return {
                    applied: true,
                    deployed: false,
                    deployError: scrubbed,
                    recoveryId,
                    ...(deployOpId ? { deployGitopsOperationId: deployOpId } : {}),
                };
            }
        }

        if (recoveryId) {
            try {
                await finalizeRecoveryCurrent(recoveryId, true);
            } catch (finalizeError) {
                const detail = finalizeError instanceof Error ? finalizeError.message : String(finalizeError);
                console.error(
                    `[GitSource] Failed to finalize recovery for apply-only ${sanitizeForLog(stackName)}:`,
                    detail,
                );
                return {
                    applied: true,
                    deployed: false,
                    deployError: `Recovery finalization failed after apply: ${scrubCredentials(detail)}`,
                    recoveryId,
                };
            }
        }
        console.log(`[GitSource] Applied ${stackName} at ${commitSha.slice(0, 7)}`);
        return { applied: true, deployed: false, recoveryId };
    }

    private async applyLockedBody(
        stackName: string,
        commitSha: string,
        opts: GitApplyOpts,
        started: { app: GitOpsApplicationRow | null; env: ReturnType<GitSourceService['gitopsEnvelope']> | null; settled: boolean },
        operationId?: string,
    ): Promise<GitApplyResult> {
        const diag = isDebugEnabled();
        const db = DatabaseService.getInstance();
        const src = db.getGitSource(stackName);
        if (!src) throw new GitSourceError('GIT_ERROR', 'No Git source configured for this stack.');
        // Same reasoning as pullLocked's guard: applyStarted's own suspension
        // check is swallowed by recordGitOps once promotion is already
        // underway, so stop the promotion before it starts, not after.
        if (this.gitopsApplicationFor(stackName)?.suspended_at) {
            throw new GitSourceError('OPERATION_IN_FLIGHT', `Reconciliation is suspended for ${stackName}.`);
        }

        if (!src.pending_commit_sha || !src.pending_compose_content) {
            throw new GitSourceError('GIT_ERROR', 'No pending pull to apply. Fetch the source again.');
        }
        if (src.pending_commit_sha !== commitSha) {
            if (diag) console.log('[GitSource:diag] apply sha mismatch stack=%s expected=%s pending=%s', sanitizeForLog(stackName), sanitizeForLog(commitSha.slice(0, 7)), sanitizeForLog(src.pending_commit_sha.slice(0, 7)));
            throw new GitSourceError('GIT_ERROR', 'Pending commit has changed since this pull was fetched. Please review the latest diff.');
        }

        // Materialize from the pending blob (its files + contextDir), never the
        // live config: a config edit between pull and apply must not change what
        // gets written.
        const pending = this.decodePendingCompose(src.pending_compose_content);
        if (pending.version === 2 || pending.version === 3 || pending.version === 'plaintext') {
            throw new GitSourceError('LEGACY_PENDING', 'Pending update was stored before classified review. Pull again to rebuild it.');
        }
        if (
            pending.version !== 4
            || pending.inventory === null
            || !pending.planFingerprint
            || pending.planSchemaVersion !== GIT_CHANGE_PLAN_SCHEMA_VERSION
            || !pending.operationId
        ) {
            throw new GitSourceError('PLAN_UNAVAILABLE', 'Pending update cannot be reviewed; pull again.');
        }
        const requireFingerprint = opts.requirePlanFingerprint !== false;
        if (requireFingerprint && (!opts.planFingerprint || !opts.planFingerprint.trim())) {
            throw new GitSourceError('PLAN_FINGERPRINT_REQUIRED', 'planFingerprint is required to apply this pull.');
        }
        const envContent = src.pending_env_content !== null
            ? this.crypto.decrypt(src.pending_env_content)
            : null;
        const manifestSvc = GitProjectManifestService.getInstance();
        const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
        const actor = opts.actor ?? 'system:git-source';

        // The apply is bound to the candidate the pull recorded. Without one
        // there is nothing to accept, so the acceptance below is skipped rather
        // than inventing a generation from the pending blob.
        const gitopsApp = this.gitopsApplicationFor(stackName);
        // The candidate must be the generation built from the commit being
        // applied. Without this check a candidate left behind by a swallowed
        // fetch outcome would be accepted for files from a different commit,
        // and the projection would confidently report the wrong one.
        const candidateId = gitopsApp?.candidate_generation_id ?? null;
        const candidateGeneration = candidateId
            ? GitOpsStore.getInstance().getGeneration(candidateId)
            : undefined;
        const gitopsGenerationId = candidateGeneration?.commit_sha === commitSha ? candidateId : null;
        if (candidateId && !gitopsGenerationId) {
            console.warn(
                '[GitOps] Skipping acceptance for %s: the recorded candidate is not built from %s',
                sanitizeForLog(stackName), sanitizeForLog(commitSha.slice(0, 7)),
            );
        }
        // A caller that reserved a durable attempt for this apply passes its own
        // operation id in, so the attempt and its gitops transitions
        // (applyStarted/applied/applyFailed) share one identity. A caller that
        // reserved none falls back to the fetch-time pending.operationId, as
        // every caller did before reservation existed. The activity messages
        // below reuse this same value, not pending.operationId directly, so
        // they report the id the durable evidence for this apply actually
        // carries rather than the earlier fetch attempt's.
        const applyOperationId = operationId ?? pending.operationId;
        const gitopsEnv = this.gitopsEnvelope(applyOperationId, actor, 'apply');
        if (gitopsApp && gitopsGenerationId) {
            this.recordGitOps(stackName, 'apply start', () => {
                GitOpsTransitions.getInstance().applyStarted(gitopsApp.id, gitopsGenerationId, gitopsEnv);
                started.app = gitopsApp;
                started.env = gitopsEnv;
            });
        }

        if (pending.candidateRelPath !== null && pending.inventory !== null) {
            // ── Complete-project path (v4 pending) ───────────────────────────
            const prior = await manifestSvc.readManifest(stackName, src.repo_url, src.branch);
            if (prior !== null && 'corrupt' in prior) {
                // Any identity-stamp corruption (missing identity, node/stack/
                // repo/branch mismatch) is unrecoverable by pulling (a pull
                // never replaces the manifest file); the actionable escape is
                // detach + re-link.
                const identityMismatch = prior.corrupt.includes('identity');
                throw new GitSourceError(
                    'GIT_ERROR',
                    identityMismatch
                        ? `The managed-project manifest for ${stackName} is stamped for a different repository or branch. Detach the Git source, then re-link it to the current repository and branch.`
                        : `The managed-project manifest for ${stackName} cannot be trusted (${prior.corrupt}). Detach the Git source and re-link it to rebuild the managed project.`,
                );
            }

            // The staged candidate must still exist and be complete; a deleted
            // candidate (or a node restart that swept it) invalidates the pull.
            const deliveryPrepId = getRegistryDeliveryContext()?.envelope.prepId;
            if (deliveryPrepId) {
                await this.restoreApplyFromPreparedGitCandidate(
                    deliveryPrepId,
                    stackName,
                    commitSha,
                    pending.candidateRelPath,
                );
            }
            const managedRoot = path.resolve(stackManagedRoot(stackName));
            const pathReason = validateCandidateRelPath(pending.candidateRelPath, managedRoot);
            if (pathReason) throw new GitSourceError('GIT_ERROR', pathReason);
            // Inline barrier at the access sink (CodeQL path-injection).
            const candidateAbs = path.resolve(managedRoot, pending.candidateRelPath);
            if (!candidateAbs.startsWith(managedRoot + path.sep)) {
                throw new GitSourceError('GIT_ERROR', 'candidateRelPath escapes the managed root');
            }
            try {
                await fsPromises.access(candidateAbs);
            } catch (accessErr: unknown) {
                const code = (accessErr as NodeJS.ErrnoException).code;
                if (code !== 'ENOENT') {
                    console.error(
                        `[GitSource] candidate access failed for ${sanitizeForLog(stackName)}:`,
                        accessErr instanceof Error ? accessErr.message : String(accessErr),
                    );
                    throw new GitSourceError('GIT_ERROR', 'Cannot read the pending candidate; try again.');
                }
                throw new GitSourceError('GIT_ERROR', 'Pending update was invalidated; pull again.');
            }

            // Re-validate the exact candidate before touching the live project.
            // Encrypted inputs are decrypted in an overlay for this check only.
            const syncEnvEntry = src.sync_env ? this.syncEnvEntryFor(envContent) : null;
            const capabilityInputs = mergeSyncEnvEntry(pending.inventory.inputs, syncEnvEntry);
            const candValidation = await this.validateStagedCandidate({
                stackName,
                candidateRelPath: pending.candidateRelPath,
                composePaths: src.compose_paths,
                contextDir: src.context_dir,
                syncEnv: src.sync_env,
                inputs: capabilityInputs,
                applicationId: gitopsApp?.id ?? stackName,
                commitSha,
                generationId: gitopsGenerationId ?? `validate-${commitSha.slice(0, 12)}`,
                sourceRoot: candidateAbs,
            });
            if (!candValidation.ok) {
                if (diag) console.log(`[GitSource:diag] apply candidate validation fail stack=${stackName}`);
                throw new GitSourceError('GIT_ERROR', `Candidate validation failed: ${candValidation.error}`);
            }

            const plan = await this.computeChangePlan({
                stackName,
                commitSha,
                mode: 'update',
                src,
                inventory: pending.inventory,
                envContent,
                prior: prior ?? null,
                reviewedLiveHashes: this.reviewedLiveMap(pending.reviewedLive),
            });
            const publicPlan = GitChangePlanService.getInstance().toPublic(plan);
            if (plan.fingerprint !== pending.planFingerprint || plan.blocked !== (src.pending_plan_blocked === true)) {
                db.updateGitSourcePendingPlan(
                    stackName,
                    this.encodePendingCompose(
                        pending.files,
                        pending.contextDir,
                        pending.candidateRelPath,
                        pending.inventory,
                        {
                            fingerprint: plan.fingerprint,
                            schemaVersion: GIT_CHANGE_PLAN_SCHEMA_VERSION,
                            operationId: pending.operationId,
                            reviewedLive: pending.reviewedLive,
                        },
                    ),
                    {
                        fingerprint: plan.fingerprint,
                        blocked: plan.blocked,
                        summary: JSON.stringify(GitChangePlanService.getInstance().toPendingSummary(plan)),
                    },
                );
            }
            if (requireFingerprint && opts.planFingerprint !== plan.fingerprint) {
                throw new GitSourceError(
                    'STALE_PLAN',
                    'The change plan is stale. Review the updated plan before applying.',
                    { plan: publicPlan, planFingerprint: plan.fingerprint },
                );
            }
            const blockedPlanActivity = `Git plan blocked for ${stackName} (${commitSha.slice(0, 7)}, op ${GitSourceService.shortOperationId(applyOperationId)}, plan ${plan.fingerprint.slice(0, 12)})`;
            if (plan.blocked) {
                this.upsertGitPlanDrift(stackName, plan);
                db.setGitSourceLastPlan(stackName, plan.fingerprint, 'blocked');
                if (src.pending_plan_blocked !== true) {
                    this.recordGitActivity(
                        stackName,
                        'git_plan_blocked',
                        blockedPlanActivity,
                        actor,
                        'warning',
                        { operationId: applyOperationId },
                    );
                }
                throw new GitSourceError(
                    'PLAN_BLOCKED',
                    'The change plan is blocked by local conflicts. Resolve them before applying.',
                    { plan: publicPlan, planFingerprint: plan.fingerprint },
                );
            }
            // Unattended apply (webhook auto-write) still refuses invocation drift.
            if (!requireFingerprint && plan.invocationBlocked) {
                db.setGitSourceLastPlan(stackName, plan.fingerprint, 'blocked');
                this.recordGitActivity(
                    stackName,
                    'git_plan_blocked',
                    blockedPlanActivity,
                    actor,
                    'warning',
                    { operationId: applyOperationId },
                );
                throw new GitSourceError(
                    'PLAN_BLOCKED',
                    'The live Compose invocation no longer matches the last applied generation. Review the change plan and apply it to record the incoming invocation.',
                    { plan: publicPlan, planFingerprint: plan.fingerprint },
                );
            }

            // Assemble the new manifest from the pull-time inventory.
            // Refuse before promotion when this generation's stored capability
            // would still tell the direct-mutation guard the files are plaintext.
            const capabilityBlock = this.capabilityPromotionBlock(
                stackName,
                gitopsApp?.id ?? stackName,
                capabilityInputs,
                gitopsGenerationId ? (candidateGeneration?.secret_capability_json ?? null) : null,
            );
            if (capabilityBlock) throw new GitSourceError('GIT_ERROR', capabilityBlock);
            const invocation = plan.candidateInvocation;
            const manifest = manifestSvc.buildManifest({
                stackName,
                repoUrl: src.repo_url,
                branch: src.branch,
                commitSha,
                projectRoot: src.context_dir,
                composeFiles: src.compose_paths,
                projectName: stackName,
                invocation,
                inputs: mergeSyncEnvEntry(pending.inventory.inputs, syncEnvEntry),
                refusals: pending.inventory.refusals,
                buildContexts: pending.inventory.buildContexts,
                bounds: manifestSvc.boundsConfig(),
                priorManifest: prior ?? null,
                state: pending.inventory.refusals.length > 0 ? 'partial' : 'active',
            });
            // An existing pre-manifest stack (legacy Git source) adopts ONLY
            // the paths the legacy format owned: the applied compose files and
            // the synced .env. Every other existing file at an introduced path
            // is a local file the incoming generation must not overwrite.
            const legacyOwnedPaths = prior
                ? undefined
                : [
                      ...(src.applied_deploy_spec?.files ?? [PRIMARY_COMPOSE_FILENAME]),
                      ...(src.sync_env ? ['.env'] : []),
                  ];

            // Everything from recovery capture through the deploy (or the
            // apply-only recovery finalize) is the shared completion pipeline,
            // run identically by manual apply and accepted-generation dispatch.
            return this.completeGitApply({
                stackName,
                commitSha,
                src,
                nodeId,
                // Raw opts.actor: completeGitApply keeps main's two distinct
                // fallbacks ('git-source' for capture, 'system:git-source'
                // for gate/Compose). Passing the resolved value here would
                // make the capture fallback unreachable.
                actor: opts.actor,
                reconcileTrigger: opts.reconcileTrigger,
                applyOperationId,
                gitopsEnv,
                gitopsApp,
                gitopsGenerationId,
                manifest,
                prior: prior ?? null,
                plan,
                pending: { candidateRelPath: pending.candidateRelPath, files: pending.files, envContent },
                legacyOwnedPaths,
                deploy: opts.deploy ?? src.auto_deploy_on_apply,
                bypassPolicy: opts.bypassPolicy === true,
                onAllowed: opts.onAllowed,
                started,
                // applyLockedBody's wrapper tracks the operation via `started`;
                // this flag exists only to keep the pipeline signature honest.
                progress: { filesUntrusted: false },
            });
        } else {
            throw new GitSourceError('PLAN_UNAVAILABLE', 'Pending update cannot be reviewed; pull again.');
        }
    }

    public dismissPending(stackName: string, actor?: string): void {
        this.refuseIfClaimedByBlueprint(stackName);
        const app = GitOpsStore.getInstance().getLiveDirectApplication(stackName);
        if (app?.candidate_generation_id) {
            try {
                GitOpsTransitions.getInstance().dismissed(
                    app.id,
                    this.gitopsEnvelope(crypto.randomUUID(), actor ?? 'system:git-source', 'dismiss'),
                );
            } catch (error) {
                // The refusal is the outcome the operator must see. Swallowing it
                // here would leave the projection offering a candidate they just
                // declined, which is exactly the stale state dismissal exists to
                // prevent.
                if (error instanceof GitOpsTransitionError) {
                    throw new GitSourceError(
                        'OPERATION_IN_FLIGHT',
                        `Cannot dismiss the pending update for ${stackName}: ${error.message}`,
                    );
                }
                throw error;
            }
        }
        DatabaseService.getInstance().clearGitSourcePending(stackName);
    }

    // ─── Create stack from Git ───────────────────────────────────────────────

    /**
     * Fetch a compose file from a Git repository and use it to create a
     * brand-new stack on disk + the matching git-source row. The caller is
     * responsible for rolling back (deleteStack + deleteGitSource) if a
     * later step such as an optional deploy fails; this method itself will
     * undo its own partial state if anything *before* the DB insert fails.
     *
     * Serialized under the same per-stack mutex as pull/apply so a racing
     * webhook cannot collide with a fresh create.
     */
    public async createStackFromGit(input: CreateStackFromGitInput): Promise<CreateStackFromGitResult> {
        return this.withStackLock(input.stackName, async () => {
            const fsSvc = FileSystemService.getInstance();
            const db = DatabaseService.getInstance();
            const diag = isDebugEnabled();

            // Apply-matrix sanity for create: auto-deploy requires the effective
            // policy to be automatic. Create defaults to review when no explicit
            // policy arrives, so a legacy boolean of false stays review.
            const effectivePolicy = GitSourceService.resolveSourcePolicy(null, input);
            if (input.autoDeployOnApply && effectivePolicy !== 'automatic') {
                throw new GitSourceError('GIT_ERROR', 'Auto-deploy requires the automatic source policy.');
            }

            const gitopsOperationId = crypto.randomUUID();
            // Inline containment barrier at the stat sink. CodeQL does not
            // credit the wrapped isPathWithinBase helper, so resolve against the
            // managed-area base and check containment right here.
            const areaBase = managedAreaBase();
            const managedRoot = path.resolve(stackManagedRoot(input.stackName));
            if (!managedRoot.startsWith(areaBase + path.sep)) {
                throw new GitSourceError('GIT_ERROR', 'Invalid stack path');
            }
            // Whether the managed root is ours to delete is decided once, here,
            // before anything can create it. Cleanup later reads this answer
            // rather than re-probing a directory it may itself have made.
            const rootPreexisted = existsSync(managedRoot);
            const gitopsIdentity = directSourceIdentity({
                repoUrl: input.repoUrl,
                branch: input.branch,
                composePaths: input.composePaths,
                contextDir: input.contextDir,
                syncEnv: input.syncEnv,
                envPath: input.envPath,
            });
            const staged: { candidateRelPath: string | null } = { candidateRelPath: null };

            const createDeployKeyTrust = input.authType === 'deploy_key'
                ? (() => {
                    if (!input.deployKey?.trim() || !input.sshKnownHostsEntry?.trim()) {
                        throw new GitSourceError(
                            'GIT_ERROR',
                            'Deploy key authentication requires a private key and a trusted SSH host key.',
                        );
                    }
                    return {
                        encryptedDeployKey: this.crypto.encrypt(input.deployKey.trim()),
                        ...this.resolveSshTrustFromKnownHostsEntry(
                            input.sshKnownHostsEntry,
                            input.sshHostKeyFingerprint,
                        ),
                    };
                })()
                : null;

            const encryptedCaBundle = this.resolveEncryptedCaBundle(input.caBundle, undefined);
            const caBundlePem = this.decryptCaBundlePem(encryptedCaBundle);

            // 1. Fetch from git BEFORE touching disk or DB. If the fetch
            //    fails there is nothing to clean up. The onClone hook stages
            //    the complete-project candidate inside the clone lifecycle.
            const manifestSvc = GitProjectManifestService.getInstance();
            const materialization: { value: MaterializationResult | null } = { value: null };
            const deliveryPrepId = getRegistryDeliveryContext()?.envelope.prepId;
            let fetched: FetchResult;
            const createFetchAuth = input.authType === 'token'
                ? { token: input.token, caBundlePem }
                : createDeployKeyTrust
                    ? {
                        sshAuth: {
                            privateKey: input.deployKey!.trim(),
                            knownHostsEntry: createDeployKeyTrust.sshKnownHostsEntry,
                        },
                        caBundlePem,
                    }
                    : { token: null, caBundlePem };
            try {
                if (deliveryPrepId) {
                    const restored = await this.restoreCreateFromPreparedGitCandidate(
                        deliveryPrepId,
                        managedRoot,
                        rootPreexisted,
                        gitopsOperationId,
                        staged,
                    );
                    fetched = restored.fetched;
                    materialization.value = restored.materialization;
                } else {
                    fetched = await this.fetchFromGit({
                        repoUrl: input.repoUrl,
                        branch: input.branch,
                        composePaths: input.composePaths,
                        envPath: input.syncEnv ? input.envPath : null,
                        ...createFetchAuth,
                        onClone: async (cloneDir, commitSha, envContent) => {
                            // The candidate path is recorded before the build that
                            // creates it, so a crash mid-build still names exactly one
                            // directory this operation owns.
                            staged.candidateRelPath = candidateRelPathForSha(commitSha);
                            await writeStagingMarker(managedRoot, {
                                schemaVersion: 1,
                                operationId: gitopsOperationId,
                                rootPreexisted,
                                candidateRelPath: staged.candidateRelPath,
                                createdAt: Date.now(),
                            });
                            materialization.value = await this.buildMaterialization(input.stackName, cloneDir, commitSha, {
                                compose_paths: input.composePaths,
                                context_dir: input.contextDir,
                                sync_env: input.syncEnv,
                            }, envContent);
                        },
                    });
                }
            } catch (e) {
                // Materialization refuses routinely, not just on crashes. The
                // marker has to come off with the staged files, or it would
                // claim this managed area against every later attempt and make
                // the stack name uncreatable until the next restart.
                await this.cleanupStagedCreate(managedRoot, staged.candidateRelPath, rootPreexisted);
                throw e;
            }

            // 2. Validate against the same `docker compose config` check the
            //    apply path uses. Reject before creating anything on disk.
            const validation = materialization.value
                ? materialization.value.validation
                : await this.validateCompose(fetched.composeFiles, fetched.envContent, input.contextDir);
            if (!validation.ok) {
                await this.cleanupStagedCreate(managedRoot, staged.candidateRelPath, rootPreexisted);
                throw new GitSourceError('GIT_ERROR', `Compose validation failed: ${validation.error}`);
            }

            // 3. Classify the candidate against live disk (the stack directory
            //    does not exist yet), then create the stack and promote.
            //    createStack() throws if the directory already exists.
            let stackCreated = false;
            // Promotion persists the manifest cache columns BEFORE the row
            // exists (zero rows updated); the cache is written again after the
            // insert below so list and immediate projections report the real
            // state instead of 'absent'.
            let completeProjectManifest: GitProjectManifest | null = null;
            let recordedCreatePlan: GitChangePlan | null = null;
            // Set once the activation transaction commits. Before that there is
            // nothing in the database to tear down; after it, cleanup has to go
            // through create_failed so the checkpoint and tombstone stay
            // consistent with what was removed from disk.
            let gitopsApplicationId: string | null = null;
            let gitopsCommitted = false;
            try {
                let appliedSpec: GitSourceAppliedSpec | null;
                if (materialization.value) {
                    const inputs = materialization.value.inventory.inputs.filter(
                        (i) => i.ownership === 'managed' && i.state === 'present' && i.materializedPath !== null,
                    );
                    const syncEnvEntry = input.syncEnv ? this.syncEnvEntryFor(fetched.envContent) : null;
                    const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
                    const stackDir = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId), input.stackName);
                    const invocation = buildCandidateComposeInvocation({
                        stackName: input.stackName,
                        composePaths: input.composePaths,
                        contextDir: input.contextDir,
                        stackDir,
                        syncEnv: input.syncEnv,
                        envContentPresent: fetched.envContent !== null,
                        projectEnvFiles: db.getStackProjectEnvFiles(nodeId, input.stackName),
                        rootEnvFilePresent: fetched.envContent !== null,
                    });
                    const manifest = manifestSvc.buildManifest({
                        stackName: input.stackName,
                        repoUrl: input.repoUrl,
                        branch: input.branch,
                        commitSha: fetched.commitSha,
                        projectRoot: input.contextDir,
                        composeFiles: input.composePaths,
                        projectName: input.stackName,
                        invocation,
                        inputs: mergeSyncEnvEntry(inputs, syncEnvEntry),
                        refusals: materialization.value.inventory.refusals,
                        buildContexts: materialization.value.inventory.buildContexts,
                        bounds: manifestSvc.boundsConfig(),
                        priorManifest: null,
                        state: materialization.value.inventory.refusals.length > 0 ? 'partial' : 'active',
                    });
                    const createPlan = await this.computeChangePlan({
                        stackName: input.stackName,
                        commitSha: fetched.commitSha,
                        mode: 'create',
                        src: {
                            stack_name: input.stackName,
                            repo_url: input.repoUrl,
                            branch: input.branch,
                            compose_path: input.composePaths[0],
                            compose_paths: input.composePaths,
                            context_dir: input.contextDir,
                            sync_env: input.syncEnv,
                            env_path: input.syncEnv ? input.envPath : null,
                            auth_type: input.authType,
                            encrypted_token: null,
                            auto_apply_on_webhook: false,
                            auto_deploy_on_apply: false,
                            last_applied_commit_sha: null,
                            last_applied_content_hash: null,
                            pending_commit_sha: null,
                            pending_compose_content: null,
                            pending_env_content: null,
                            pending_fetched_at: null,
                            last_debounce_at: null,
                            applied_deploy_spec: this.deriveAppliedSpec(input.composePaths, input.contextDir),
                        } as StackGitSource,
                        inventory: materialization.value.inventory,
                        envContent: fetched.envContent,
                        prior: null,
                    });
                    if (createPlan.blocked) {
                        throw new GitSourceError(
                            'GIT_ERROR',
                            `Git create blocked for ${input.stackName}: the managed-file change plan reported blocking operations.`,
                        );
                    }
                    recordedCreatePlan = createPlan;
                    completeProjectManifest = manifest;
                }

                // 3b. Persist the GitOps identity of this create. Everything
                //     above is still reversible by deleting files; from here on
                //     recovery is driven by the checkpoint instead of guesswork.
                if (completeProjectManifest && materialization.value && staged.candidateRelPath) {
                    const applicationId = newGitOpsId();
                    const envelope = {
                        operationId: gitopsOperationId,
                        actor: 'system:git-source',
                        trigger: 'create',
                        at: Date.now(),
                    };
                    const sourceConfig = {
                        repoUrl: input.repoUrl,
                        branch: input.branch,
                        composePaths: input.composePaths,
                        contextDir: input.contextDir,
                        syncEnv: input.syncEnv,
                        envPath: input.envPath,
                    };
                    GitOpsTransitions.getInstance().activateCreateFromGit({
                        application: buildDirectApplicationRow({
                            id: applicationId,
                            stackName: input.stackName,
                            config: sourceConfig,
                            identity: gitopsIdentity,
                            lifecycleStatus: 'creating',
                            at: envelope.at,
                        }, effectivePolicy),
                        nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
                        commitSha: fetched.commitSha,
                        generation: buildGenerationRow({
                            id: newGitOpsId(),
                            applicationId,
                            commitSha: fetched.commitSha,
                            identity: gitopsIdentity,
                            configuredRef: input.branch,
                            resolvedRefKind: fetched.resolvedRefKind,
                            candidateRelPath: staged.candidateRelPath,
                            appliedRelPath: appliedRelPathFor(fetched.commitSha, completeProjectManifest.manifestVersion),
                            manifestVersion: completeProjectManifest.manifestVersion,
                            expectedInvocation: completeProjectManifest.project.invocation,
                            changePlanFingerprint: recordedCreatePlan?.fingerprint ?? null,
                            operationId: gitopsOperationId,
                            trigger: envelope.trigger,
                            actor: envelope.actor,
                            at: envelope.at,
                            composeInputs: composeInputsForCandidate(
                                input.stackName,
                                staged.candidateRelPath,
                                input.composePaths,
                            ),
                            sourcePolicyEvidence: { sourcePolicy: effectivePolicy },
                            secretCapabilityJson: materialization.value
                                ? encodeGitOpsJson(materialization.value.secretCapability)
                                : null,
                        }),
                        checkpoint: buildCreateCheckpointRow({
                            applicationId,
                            stackName: input.stackName,
                            operationId: gitopsOperationId,
                            config: sourceConfig,
                            identity: gitopsIdentity,
                            authType: input.authType,
                            encryptedToken: input.authType === 'token' && input.token
                                ? this.crypto.encrypt(input.token)
                                : null,
                            encryptedDeployKey: createDeployKeyTrust?.encryptedDeployKey ?? null,
                            sshKnownHostsEntry: createDeployKeyTrust?.sshKnownHostsEntry ?? null,
                            sshHostKeyFingerprint: createDeployKeyTrust?.sshHostKeyFingerprint ?? null,
                            encryptedCaBundle,
                            autoApplyOnWebhook: input.autoApplyOnWebhook,
                            autoDeployOnApply: input.autoDeployOnApply,
                            commitSha: fetched.commitSha,
                            createdManagedRoot: !rootPreexisted,
                            at: envelope.at,
                        }),
                        envelope,
                    });
                    gitopsApplicationId = applicationId;
                    await deleteStagingMarker(managedRoot);
                }

                await fsSvc.createStack(input.stackName);
                stackCreated = true;
                if (gitopsApplicationId) {
                    GitOpsStore.getInstance().updateCreateCheckpoint(
                        gitopsApplicationId, { phase: 'stack_created' }, Date.now(),
                    );
                }

                if (completeProjectManifest && materialization.value) {
                    if (gitopsApplicationId) {
                        GitOpsStore.getInstance().updateCreateCheckpoint(
                            gitopsApplicationId, { phase: 'promoting' }, Date.now(),
                        );
                    }
                    await manifestSvc.promoteGeneration(input.stackName, {
                        sha: fetched.commitSha,
                        candidateRelPath: materialization.value.candidateRelPath,
                        manifest: completeProjectManifest,
                        priorManifest: null,
                        adoptExistingMaterializedPaths: 'all',
                    });
                    appliedSpec = this.deriveAppliedSpec(input.composePaths, input.contextDir);
                    if (gitopsApplicationId) {
                        GitOpsStore.getInstance().updateCreateCheckpoint(
                            gitopsApplicationId,
                            { phase: 'manifest_committed', appliedSpecJson: JSON.stringify(appliedSpec) },
                            Date.now(),
                        );
                    }
                } else {
                    appliedSpec = await this.materialize(
                        input.stackName, fetched.composeFiles, input.contextDir, input.syncEnv, fetched.envContent, null,
                    );
                }
                const envWritten = input.syncEnv && fetched.envContent !== null;

                // 4. Insert the git-source row, then mark it applied so future
                //    pulls diff against the fetched commit rather than treating
                //    it as "local edits detected".
                const encryptedToken = input.authType === 'token' && input.token
                    ? this.crypto.encrypt(input.token)
                    : null;
                const hash = this.hashContent(fetched.composeFiles, fetched.envContent);
                // The source row, the applied pointers, and the checkpoint
                // advance together. This commit is the success boundary: once
                // it lands the stack is live, and any later error is reported
                // without deleting anything.
                const commitCreate = db.getDb().transaction(() => {
                db.upsertGitSource({
                    stack_name: input.stackName,
                    repo_url: input.repoUrl,
                    branch: input.branch,
                    compose_path: input.composePaths[0],
                    compose_paths: input.composePaths,
                    context_dir: input.contextDir,
                    sync_env: input.syncEnv,
                    env_path: input.syncEnv ? input.envPath : null,
                    auth_type: input.authType,
                    encrypted_token: encryptedToken,
                    encrypted_deploy_key: createDeployKeyTrust?.encryptedDeployKey ?? null,
                    ssh_known_hosts_entry: createDeployKeyTrust?.sshKnownHostsEntry ?? null,
                    ssh_host_key_fingerprint: createDeployKeyTrust?.sshHostKeyFingerprint ?? null,
                    encrypted_ca_bundle: encryptedCaBundle,
                    auto_apply_on_webhook: effectivePolicy === 'automatic',
                    auto_deploy_on_apply: input.autoDeployOnApply,
                    last_applied_commit_sha: fetched.commitSha,
                    last_applied_content_hash: hash,
                    pending_commit_sha: null,
                    pending_compose_content: null,
                    pending_env_content: null,
                    pending_fetched_at: null,
                    last_debounce_at: null,
                });
                db.markGitSourceApplied(input.stackName, fetched.commitSha, hash);
                db.setGitSourceAppliedSpec(input.stackName, appliedSpec);
                if (completeProjectManifest) {
                    // The promotion's cache write predated the row; persist the
                    // cache now so list and response projections are truthful.
                    db.setGitSourceManifestState(
                        input.stackName,
                        completeProjectManifest.manifestVersion,
                        completeProjectManifest.state,
                        completeProjectManifest.generation.appliedDir,
                    );
                }
                if (gitopsApplicationId) {
                    const checkpoint = GitOpsStore.getInstance().getCreateCheckpoint(gitopsApplicationId);
                    if (!checkpoint?.generation_id) {
                        throw new GitSourceError('GIT_ERROR', 'Create checkpoint lost its generation before acceptance.');
                    }
                    GitOpsTransitions.getInstance().applied({
                        applicationId: gitopsApplicationId,
                        generationId: checkpoint.generation_id,
                        artifactSetId: newGitOpsId(),
                        sourceAcceptanceId: newGitOpsId(),
                        authority: 'operator',
                        envelope: {
                            operationId: gitopsOperationId,
                            actor: 'system:git-source',
                            trigger: 'create',
                            at: Date.now(),
                        },
                        activateCreating: true,
                    });
                    GitOpsStore.getInstance().updateCreateCheckpoint(
                        gitopsApplicationId, { phase: 'pointers_committed' }, Date.now(),
                    );
                    // An eligible source joins the unattended cadence the moment
                    // it is created, not after the next global settings PATCH
                    // happens to re-scan it. The interval rule is the one the
                    // controller re-arms with, so both sides of a config change
                    // compute the same wake.
                    const secs = effectivePollIntervalSecs(
                        null,
                        DatabaseService.getInstance().getGitOpsPollIntervalMins(),
                    );
                    if (effectivePolicy !== 'manual' && secs > 0) {
                        GitOpsTransitions.getInstance().sourcePollScheduled(
                            gitopsApplicationId,
                            Date.now() + secs * 1000,
                            this.gitopsEnvelope(crypto.randomUUID(), 'system:git-source', 'create'),
                        );
                    }
                }
                });
                commitCreate();
                gitopsCommitted = true;
                // The checkpoint has done its job. Dropping it here keeps the
                // boot sweep reporting only genuine interruptions, and stops a
                // copy of the encrypted token living past the create.
                let acceptedGenerationId: string | null = null;
                if (gitopsApplicationId) {
                    acceptedGenerationId = GitOpsStore.getInstance().getCreateCheckpoint(gitopsApplicationId)?.generation_id ?? null;
                    GitOpsStore.getInstance().deleteCreateCheckpoint(gitopsApplicationId);
                }

                if (gitopsApplicationId && acceptedGenerationId && completeProjectManifest) {
                    await resolveAndRecordArtifactSet({
                        stackName: input.stackName,
                        nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
                        applicationId: gitopsApplicationId,
                        generationId: acceptedGenerationId,
                        buildContexts: completeProjectManifest.buildContexts,
                        envelope: {
                            operationId: gitopsOperationId,
                            actor: 'system:git-source',
                            trigger: 'create',
                            at: Date.now(),
                        },
                    });
                }
                if (completeProjectManifest && materialization.value && recordedCreatePlan) {
                    db.setGitSourceLastPlan(input.stackName, recordedCreatePlan.fingerprint, 'applied');
                    this.recordGitActivity(
                        input.stackName,
                        'git_create',
                        `Git create succeeded for ${input.stackName} (${fetched.commitSha.slice(0, 7)}, op ${GitSourceService.shortOperationId(gitopsOperationId)}, plan ${recordedCreatePlan.fingerprint.slice(0, 12)})`,
                        'system:git-source',
                    );
                } else {
                    this.recordGitActivity(
                        input.stackName,
                        'git_create',
                        `Git create succeeded for ${input.stackName} (${fetched.commitSha.slice(0, 7)}, op ${GitSourceService.shortOperationId(gitopsOperationId)})`,
                        'system:git-source',
                    );
                }

                const source = this.get(input.stackName);
                if (!source) {
                    throw new GitSourceError('GIT_ERROR', 'Failed to read back created git source.');
                }

                console.log(`[GitSource] Created stack ${input.stackName} from ${repoHost(input.repoUrl)} at ${fetched.commitSha.slice(0, 7)}`);
                if (diag) {
                    console.log(`[GitSource:diag] createStackFromGit ok stack=${input.stackName} sha=${fetched.commitSha.slice(0, 7)} envWritten=${envWritten} warnings=${fetched.warnings.length}`);
                }
                if (createDeployKeyTrust?.sshHostKeyFingerprint) {
                    this.maybeRecordSshTrustAudit(
                        input.auditContext,
                        input.stackName,
                        createDeployKeyTrust.sshHostKeyFingerprint,
                        'created',
                    );
                }
                return { source, commitSha: fetched.commitSha, envWritten, warnings: fetched.warnings };
            } catch (e) {
                // Past the success boundary the stack is live and owned by the
                // operator. A later error is reported, never compensated: the
                // leftover marker or checkpoint is finished by the boot sweep.
                if (gitopsCommitted) {
                    const detail = e instanceof Error ? e.message : String(e);
                    console.error(
                        `[GitSource] Create for ${sanitizeForLog(input.stackName)} succeeded but a later step failed:`,
                        detail,
                    );
                    this.recordGitActivity(
                        input.stackName,
                        'git_create',
                        `Git create for ${input.stackName} completed, but a follow-up step failed: ${detail}`,
                        'system:git-source',
                        'warning',
                    );
                    // Say plainly that the stack exists. The raw downstream
                    // error reads as a failed create, and an operator acting on
                    // it retries and hits "stack already exists", which looks
                    // like corruption rather than success.
                    throw new GitSourceError(
                        'GIT_ERROR',
                        `The stack was created from Git, but a follow-up step failed: ${detail}`,
                    );
                }
                // Roll back any partial on-disk state so the caller can retry
                // cleanly. The DB row is only inserted at step 4, so an error
                // earlier leaves nothing to clean in the DB.
                if (stackCreated) {
                    try {
                        await fsSvc.deleteStack(input.stackName);
                    } catch (cleanupErr) {
                        console.error(`[GitSource] Rollback: failed to remove partial stack dir ${input.stackName}:`, cleanupErr);
                    }
                }
                // R6: the managed area must not outlive a create THIS invocation
                // staged. A pre-existing stack (TOCTOU race or a create failure
                // for a non-existence reason) must never lose its previous
                // applied generations to someone else's rollback: when the stack
                // dir was NOT created by us, remove only the candidate we staged.
                if (stackCreated && !rootPreexisted) {
                    // Only legal because this operation created the managed
                    // root. A root that predated the create holds retained
                    // generations of its own and is cleaned path by path below.
                    await GitProjectManifestService.getInstance().deleteManagedArea(input.stackName);
                } else if (materialization.value) {
                    const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
                    const stagedCandidate = path.join(
                        dataDir,
                        'git-managed',
                        String(NodeRegistry.getInstance().getDefaultNodeId()),
                        input.stackName,
                        materialization.value.candidateRelPath,
                    );
                    await fsPromises.rm(stagedCandidate, { recursive: true, force: true });
                }
                // No git-source row delete here. commitCreate() is the success
                // boundary, and the post-commit branch above owns every failure
                // after it.

                // Filesystem cleanup has to succeed before the tombstone, so a
                // create whose files could not be removed keeps its checkpoint
                // and is retried by the next boot rather than being recorded as
                // cleanly failed.
                if (gitopsApplicationId) {
                    try {
                        await removeOperationOwnedPaths({
                            stackManagedRoot: managedRoot,
                            candidateRelPath: staged.candidateRelPath,
                            appliedRelPath: completeProjectManifest?.generation.appliedDir ?? null,
                            ownsManagedRoot: !rootPreexisted,
                        });
                        GitOpsTransitions.getInstance().createFailed(
                            gitopsApplicationId,
                            e instanceof GitSourceError ? e.code : 'create',
                            { operationId: gitopsOperationId, actor: 'system:git-source', trigger: 'create', at: Date.now() },
                        );
                    } catch (cleanupErr) {
                        console.error(
                            `[GitSource] Could not finish tearing down the failed create for ${sanitizeForLog(input.stackName)}; leaving it for the next boot sweep:`,
                            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
                        );
                    }
                }
                throw e;
            }
        });
    }

    /**
     * Remove what a create staged before any GitOps row existed.
     *
     * Best-effort by design: the caller is already throwing the real error, and
     * a leftover directory here is picked up by the boot sweep, which has the
     * marker to tell it what this operation owned.
     */
    private async cleanupStagedCreate(
        managedRoot: string,
        candidateRelPath: string | null,
        rootPreexisted: boolean,
    ): Promise<void> {
        try {
            await removeOperationOwnedPaths({
                stackManagedRoot: managedRoot,
                candidateRelPath,
                ownsManagedRoot: !rootPreexisted,
            });
        } catch (error) {
            console.warn(
                '[GitSource] Could not remove the staged create area:',
                error instanceof Error ? error.message : String(error),
            );
        }
    }

    /**
     * Boot sweep for every managed-project area, under the per-stack lock:
     * crash-recovery restore, orphan candidates, and areas whose stack no
     * longer exists (the row is gone, or the directory is gone). A stack
     * whose directory exists but has no discoverable compose file is left in
     * place (the managed area lingers until the row is removed), a deliberate
     * fail-safe trade: never delete on uncertainty.
     *
     * The stack listing is read STRICTLY: a listing failure (EIO, EACCES,
     * ENOMEM on the compose base dir) must never look like every stack
     * disappeared, or the sweep would delete the manifest and every retained
     * recovery generation of live Git-managed stacks. A failed listing aborts
     * the whole sweep (orphan cleanup is deferred to the next boot), and each
     * candidate is verified to be genuinely gone before its area is deleted
     * (this also covers the per-stack read errors the listing's compose-file
     * probe swallows).
     */
    /**
     * Whether the stack directory still exists. Read errors other than
     * ENOENT are logged and treated as "exists": the sweep must never delete
     * a managed area it could not verify was gone.
     */
    private async stackDirExists(stackRoot: string, stackName: string): Promise<boolean> {
        try {
            await fsPromises.lstat(stackRoot);
            return true;
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
                console.warn(`[GitSource] cannot verify stack ${stackName} is gone; skipping managed cleanup:`, (e as Error).message);
                return true;
            }
            return false;
        }
    }

    /**
     * The candidate directory basenames (e.g. "candidate-<sha>") the boot
     * sweep must not reap for this stack: a row still points at each one, so
     * it is still needed no matter how old or how incomplete it looks on
     * disk. Direct applications and converted Blueprint sources both stage
     * candidates under the original stack directory.
     */
    private claimedCandidateDirsFor(stackName: string): { dirs: Set<string>; complete: boolean } {
        const store = GitOpsStore.getInstance();
        const claimed = new Set<string>();
        let complete = true;
        const app = this.liveSourceApplication(stackName);
        if (app) {
            // candidate_generation_id names the currently staged candidate.
            // accepted_generation_id is set by applySourceAcceptanceMutation
            // and never cleared, so after an ordinary apply it names an
            // already-promoted generation whose candidate directory has been
            // moved away (harmless to check, just not load-bearing). It earns
            // its place for the sourceAccepted-committed-but-targetApplied-
            // not-yet-committed window, where the generation is accepted and
            // genuinely still unpromoted on disk. Nothing calls sourceAccepted
            // or targetApplied yet, so that is forward-looking coverage rather
            // than dead code.
            for (const generationId of [app.candidate_generation_id, app.accepted_generation_id]) {
                if (!generationId) continue;
                const generation = store.getGeneration(generationId);
                if (generation) {
                    claimed.add(path.basename(generation.candidate_dir));
                } else {
                    complete = false;
                    console.warn(
                        `[GitSource] Generation claimant ${sanitizeForLog(generationId)} for ${sanitizeForLog(stackName)} could not be resolved during the sweep.`,
                    );
                }
            }
            try {
                for (const generation of store.listGenerationsClaimedByUnsettledAttempts(app.id)) {
                    claimed.add(path.basename(generation.candidate_dir));
                }
            } catch (e) {
                complete = false;
                console.warn(
                    `[GitSource] Could not read unsettled-attempt candidate claims for ${sanitizeForLog(stackName)} during the sweep:`,
                    e instanceof Error ? e.message : String(e),
                );
            }
        }
        // The pending blob's own candidateRelPath is a third, independent
        // claimant: it is written outside the transaction that mints a
        // generation, so a candidate can be staged and recorded as pending
        // with no generation row at all (fetchedInvalid) or with no live
        // application to read a pointer from (a stack whose boot migration
        // failed). A decode failure must not abort the sweep; it only means
        // this extra claim is unavailable.
        try {
            const src = DatabaseService.getInstance().getGitSource(stackName);
            if (src?.pending_compose_content) {
                const pending = this.decodePendingCompose(src.pending_compose_content);
                if (pending.candidateRelPath) claimed.add(path.basename(pending.candidateRelPath));
            }
        } catch (e) {
            complete = false;
            console.warn(
                `[GitSource] Could not read the pending candidate reference for ${sanitizeForLog(stackName)} while computing sweep claimants:`,
                e instanceof Error ? e.message : String(e),
            );
        }
        return { dirs: claimed, complete };
    }

    public async sweepOrphans(): Promise<void> {
        const fsSvc = FileSystemService.getInstance();
        const manifestSvc = GitProjectManifestService.getInstance();
        const rows = DatabaseService.getInstance().getGitSources();
        const composeDir = NodeRegistry.getInstance().getComposeDir(NodeRegistry.getInstance().getDefaultNodeId());
        const stackRootBase = path.resolve(composeDir);
        let stacks: Set<string>;
        try {
            stacks = new Set(await fsSvc.getStacksStrict());
        } catch (e) {
            console.error('[GitSource] stack listing failed; aborting the orphan sweep to protect managed areas:', e instanceof Error ? e.stack ?? e.message : String(e));
            return;
        }
        for (const row of rows) {
            // One failing stack must never abort recovery for the rest.
            try {
                if (!stacks.has(row.stack_name)) {
                    const stackRoot = path.resolve(composeDir, row.stack_name);
                    if (!isPathWithinBase(stackRoot, stackRootBase)) {
                        console.warn(`[GitSource] stack ${row.stack_name} escapes the compose directory; skipping managed cleanup`);
                        continue;
                    }
                    // The probe and the delete run under the per-stack lock so
                    // a concurrent create for the same row cannot stage a
                    // candidate into the area this branch is about to reap.
                    await this.withStackLock(row.stack_name, async () => {
                        if (await this.stackDirExists(stackRoot, row.stack_name)) {
                            console.warn(`[GitSource] stack ${row.stack_name} is missing from the listing but its directory exists; skipping managed cleanup`);
                            return;
                        }
                        console.log(`[GitSource] removing managed area for vanished stack ${row.stack_name}: not listed and the stack directory is gone`);
                        const liveRemoved = await manifestSvc.deleteManagedArea(row.stack_name);
                        const stagedRemoved = await manifestSvc.finalizeStagedDetach(row.stack_name);
                        if (!liveRemoved || !stagedRemoved) throw new Error('Could not remove orphaned managed project data');
                    });
                    continue;
                }
                await this.withStackLock(row.stack_name, () => {
                    const claims = this.claimedCandidateDirsFor(row.stack_name);
                    return manifestSvc.sweepManagedArea(row.stack_name, {
                        repoUrl: row.repo_url,
                        branch: row.branch,
                        stackExists: true,
                        candidateClaims: claims.complete
                            ? { complete: true, dirs: claims.dirs }
                            : { complete: false },
                    });
                });
            } catch (e) {
                console.error(`[GitManifest] sweep failed for ${row.stack_name}:`, (e as Error).message);
            }
        }
        // Areas whose stack row is gone entirely (source deleted, stack kept)
        // must not linger either.
        const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
        const managedRoot = path.join(dataDir, 'git-managed', String(NodeRegistry.getInstance().getDefaultNodeId()));
        const known = new Set(rows.map((r) => r.stack_name));
        let entries;
        try {
            entries = await fsPromises.readdir(managedRoot, { withFileTypes: true });
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
                console.error('[GitManifest] could not read the managed project root:', (e as Error).message);
            }
            return;
        }
        // A managed area with no git-source row is not automatically an orphan.
        // An in-flight or crashed create owns its area through a checkpoint or
        // a creating application before the source row exists, so both count as
        // known and must survive the sweep.
        for (const checkpoint of GitOpsStore.getInstance().listCreateCheckpoints()) {
            known.add(checkpoint.stack_name);
        }
        for (const app of GitOpsStore.getInstance().listCreatingDirectApplications()) {
            if (app.stack_name) known.add(app.stack_name);
        }

        for (const entry of entries) {
            if (!entry.isDirectory() || known.has(entry.name)) continue;
            // Detach staging areas carry their own ownership proof in the
            // detach journal, not a create marker. They are reaped exactly as
            // before once their stack is gone.
            if (entry.name.startsWith('.detach-')) {
                if (known.has(entry.name.slice('.detach-'.length))) continue;
                try {
                    await fsPromises.rm(path.join(managedRoot, entry.name), { recursive: true, force: true });
                } catch (e) {
                    console.error(`[GitManifest] could not remove staged detach area ${sanitizeForLog(entry.name)}:`, (e as Error).message);
                }
                continue;
            }
            // Nothing in the database claims this directory: no git-source row,
            // no create checkpoint, no creating application. What happens next
            // turns on the staging marker, and the distinction between its two
            // failure states is the whole rule.
            //
            //   valid   an in-flight create owns this area. Remove only what
            //           that operation staged.
            //   missing nothing ever claimed it. This is the ordinary orphan a
            //           crashed stack deletion leaves behind, and reaping it is
            //           the long-standing behavior that keeps managed data from
            //           outliving its stack.
            //   corrupt something claimed it and we cannot read the claim.
            //           Preserve: an unexplained directory is far cheaper than a
            //           wrongly deleted generation.
            const area = path.join(managedRoot, entry.name);
            try {
                const marker = await readStagingMarker(area);
                if (marker.state === 'corrupt') {
                    console.warn(
                        `[GitManifest] preserving unclaimed managed area ${sanitizeForLog(entry.name)}: its staging marker is unreadable (${marker.reason}), so ownership cannot be established`,
                    );
                    continue;
                }
                if (marker.state === 'missing') {
                    await fsPromises.rm(area, { recursive: true, force: true });
                    console.log(`[GitManifest] removed orphaned managed area ${sanitizeForLog(entry.name)}: no stack, no create, no marker claims it`);
                    continue;
                }
                const outcome = await cleanupUnclaimedManagedRoot(area, marker.marker);
                console.log(`[GitManifest] unclaimed managed area ${sanitizeForLog(entry.name)}: ${outcome}`);
            } catch (e) {
                console.error(`[GitManifest] could not clean unclaimed area ${sanitizeForLog(entry.name)}:`, (e as Error).message);
            }
        }
    }

    // ─── Webhook-triggered pull ──────────────────────────────────────────────

    /** Whether this delivery's effective intent requires deploy permission. */
    public webhookDeliveryRequiresDeploy(
        stackName: string,
        deliveryId?: string,
        trigger: ReconcileTrigger = 'webhook',
    ): boolean {
        const source = DatabaseService.getInstance().getGitSource(stackName);
        if (!source) return false;
        const app = this.gitopsApplicationFor(stackName);
        const started = app && deliveryId
            ? GitOpsStore.getInstance().getStartedAttempt(
                app.id,
                deliveryKey(trigger, 'fetch', deliveryId),
            )
            : undefined;
        if (started) return GitSourceService.deliveryIntentFromStartedAttempt(started).deploy;
        return this.effectiveSourcePolicy(stackName, source.auto_apply_on_webhook) === 'automatic' && source.auto_deploy_on_apply;
    }

    /**
     * Invoked by the webhook dispatcher. A provider-scoped delivery id resolves
     * redeliveries durably. Debounce still rate-limits new deliveries and is
     * the only deduplication mechanism when no stable id is available. The
     * caller must explicitly pass whether the principal is authorized to
     * execute a requested deploy.
     */
    public async handleWebhookPull(
        stackName: string,
        deployAuthorized: boolean,
        deliveryId?: string,
        options: WebhookPullOptions = {},
    ): Promise<WebhookPullResult> {
        const trigger = options.trigger ?? 'webhook';
        const actor = options.actor ?? 'system:webhook';
        if (!deliveryId) {
            return this.handleWebhookPullOnce(stackName, undefined, deployAuthorized, trigger, actor);
        }
        const key = `${stackName}:${trigger}:${deliveryId}`;
        const leader = this.inFlightWebhookDeliveries.get(key);
        if (leader) return leader.promise;

        const promise = this.handleWebhookPullOnce(stackName, deliveryId, deployAuthorized, trigger, actor);
        const entry = { promise };
        this.inFlightWebhookDeliveries.set(key, entry);
        try {
            return await promise;
        } finally {
            if (this.inFlightWebhookDeliveries.get(key) === entry) {
                this.inFlightWebhookDeliveries.delete(key);
            }
        }
    }

    private async handleWebhookPullOnce(
        stackName: string,
        deliveryId: string | undefined,
        deployAuthorized: boolean,
        trigger: ReconcileTrigger,
        actor: string,
    ): Promise<WebhookPullResult> {
        const diag = isDebugEnabled();
        const deliverySuffix = deliveryId ? ` (delivery ${sanitizeForLog(deliveryId)})` : '';
        const db = DatabaseService.getInstance();
        const src = db.getGitSource(stackName);
        if (!src) return { status: 'error', message: 'No Git source configured for this stack.' };

        const gitopsApp = this.gitopsApplicationFor(stackName);
        const startedDelivery = gitopsApp && deliveryId
            ? GitOpsStore.getInstance().getStartedAttempt(
                gitopsApp.id,
                deliveryKey(trigger, 'fetch', deliveryId),
            )
            : undefined;
        const existingDelivery = !!startedDelivery;
        const now = Date.now();
        if (!existingDelivery && src.last_debounce_at !== null && (now - src.last_debounce_at) < WEBHOOK_DEBOUNCE_MS) {
            if (diag) console.log(`[GitSource:diag] webhook debounced stack=${stackName} age=${now - src.last_debounce_at}ms`);
            return { status: 'skipped', message: 'Rate limited (debounced).' };
        }
        if (!existingDelivery && gitopsApp?.suspended_at) {
            return { status: 'skipped', message: 'Reconciliation is suspended for this source.' };
        }
        try {
            this.refuseIfClaimedByBlueprint(stackName);
        } catch (e) {
            const msg = e instanceof GitSourceError ? e.message : (e as Error).message;
            console.warn(`[GitSource] Webhook delivery skipped for ${sanitizeForLog(stackName)}: ${sanitizeForLog(msg)}`);
            return { status: 'skipped', message: msg };
        }
        if (!gitopsApp) {
            try {
                this.refuseUntrackedSource(stackName, actor, 'fetch', false);
            } catch (e) {
                const msg = e instanceof GitSourceError ? e.message : (e as Error).message;
                console.warn(`[GitSource] Webhook delivery skipped for ${sanitizeForLog(stackName)}: ${sanitizeForLog(msg)}`);
                return { status: 'skipped', message: msg };
            }
            return { status: 'error', message: 'GitOps tracking is unavailable for this source.' };
        }

        let deliveryIntent = GitSourceService.deliveryIntent(
            // The live application's tri-state policy is authoritative; the
            // stored boolean only matters when no application models the source.
            this.effectiveSourcePolicy(stackName, src.auto_apply_on_webhook) === 'automatic',
            src.auto_deploy_on_apply,
        );
        if (startedDelivery) {
            try {
                deliveryIntent = GitSourceService.deliveryIntentFromStartedAttempt(startedDelivery);
            } catch (e) {
                console.error(
                    '[GitSource] Could not recover webhook delivery intent for %s%s:',
                    sanitizeForLog(stackName),
                    deliverySuffix,
                    e instanceof Error ? e.message : String(e),
                );
                return { status: 'error', message: 'Could not recover the original webhook delivery intent.' };
            }
        }
        if (deliveryIntent.deploy && !deployAuthorized) {
            return { status: 'error', message: 'Deploy permission is required for this webhook delivery.' };
        }

        let pullResult: PullResult | undefined;
        let fetchResult: ReconcileResult | undefined;
        let replayedFetch: boolean;
        try {
            const request: ReconcileRequest = {
                intent: 'fetch',
                applicationId: gitopsApp.id,
                stackName,
                trigger,
                actor,
                deliveryId,
            };
            const submission = await this.submitExecution(
                this.inFlightFetches,
                request,
                this.doPullWork(stackName, actor, gitopsApp.id),
                (outcome) => this.fetchExecutionResult(stackName, outcome),
                coalesceKey(request),
                deliveryId ? deliveryIntent : undefined,
            );
            fetchResult = GitSourceService.resultFromSubmission(submission);
            replayedFetch = submission.kind === 'replayed';
            if (submission.kind === 'executed') {
                if (submission.execution.status === 'rejected') throw submission.execution.reason;
                pullResult = submission.execution.value;
            }
        } catch (e) {
            return this.webhookFailure(stackName, deliverySuffix, 'pull', e);
        }

        if (fetchResult && !pullResult) {
            const replayResult = GitSourceService.webhookResultFromReconcile(fetchResult);
            if (replayResult.status !== 'success') return replayResult;
        }
        if (!replayedFetch) db.touchGitSourceDebounce(stackName);
        if (pullResult && !pullResult.validation.ok) {
            console.warn(`[GitSource] Webhook pull validation failed for ${sanitizeForLog(stackName)}: ${sanitizeForLog(pullResult.validation.error ?? 'unknown')}`);
            return { status: 'error', message: `Validation failed: ${pullResult.validation.error}` };
        }

        const commitSha = pullResult?.commitSha ?? fetchResult?.commitSha;
        if (!commitSha) {
            return { status: 'error', message: fetchResult?.reason ?? 'The fetch completed without a candidate commit.' };
        }
        const currentSource = db.getGitSource(stackName);
        if (!currentSource) return { status: 'error', message: 'The Git source configuration was removed during reconciliation.' };
        if (!deliveryIntent.autoApply) {
            if (diag) console.log(`[GitSource:diag] webhook pending-only stack=${stackName} sha=${commitSha.slice(0, 7)}`);
            return { status: 'success', message: `Pending update ready at ${commitSha.slice(0, 7)}.` };
        }
        // Automatic modes have no human in the loop, so the same stateful
        // guard the poll path applies must hold a withdrawing delivery instead
        // of applying it. The delivery still reads as received; the operator
        // sees the block in the attention queue and accepts explicitly.
        const statefulHold = this.statefulWebhookHold(stackName, gitopsApp.id, trigger, actor);
        if (statefulHold !== null) {
            if (diag) console.log(`[GitSource:diag] webhook auto-apply held stack=${stackName} sha=${commitSha.slice(0, 7)}`);
            return { status: 'success', message: statefulHold };
        }

        try {
            const request: ReconcileRequest = {
                intent: 'apply',
                applicationId: gitopsApp.id,
                stackName,
                trigger,
                actor,
                deliveryId,
                commitSha,
                planFingerprint: '',
                deploy: deliveryIntent.deploy,
            };
            const submission = await this.submitExecution(
                this.inFlightApplies,
                request,
                (operationId) => this.withStackLock(stackName, async () => {
                    this.assertLiveApplication(stackName, gitopsApp.id);
                    return this.applyWithSharedLock(stackName, commitSha, {
                        deploy: deliveryIntent.deploy,
                        actor,
                        requirePlanFingerprint: false,
                        reconcileTrigger: trigger,
                    }, operationId);
                }),
                (outcome) => this.applyExecutionResult(stackName, outcome),
                GitSourceService.applyExecutionKey(request, false),
            );
            if (submission.kind === 'replayed') {
                return GitSourceService.webhookResultFromReconcile(submission.result);
            }
            if (submission.execution.status === 'rejected') throw submission.execution.reason;
            const applied = submission.execution.value;
            if (applied.deployError) {
                return { status: 'error', message: `Applied commit ${commitSha.slice(0, 7)} but deploy failed: ${applied.deployError}` };
            }
            const suffix = applied.deployed ? ' and deployed' : '';
            return { status: 'success', message: `Applied commit ${commitSha.slice(0, 7)}${suffix}.` };
        } catch (e) {
            return this.webhookFailure(stackName, deliverySuffix, 'apply', e);
        }
    }

    /**
     * Hold an automatic webhook delivery when the staged candidate withdraws
     * or renames a stateful service, or when that cannot be proven. Returns
     * the operator-facing message when held, null when the delivery may apply.
     */
    private statefulWebhookHold(
        stackName: string,
        applicationId: string,
        trigger: ReconcileTrigger,
        actor: string,
    ): string | null {
        const app = GitOpsStore.getInstance().getApplication(applicationId);
        // The call site only reaches here for an automated delivery intent, so
        // the current policy value is not the gate: a stored redelivery keeps
        // its original automated authority even if the policy has moved since.
        if (!app) return null;
        if (app.review_block_reason !== null) {
            return 'Held for review: the pending update removes or renames a stateful service.';
        }
        if (!app.candidate_generation_id) return null;
        const generation = GitOpsStore.getInstance().getGeneration(app.candidate_generation_id);
        if (!generation) {
            console.warn(
                `[GitSource] webhook auto-apply held for ${sanitizeForLog(app.id)}: the candidate generation row is missing, so a stateful withdrawal cannot be ruled out`,
            );
            return 'Held for review: the pending update could not be checked for stateful services.';
        }
        const withdrawal = checkStatefulWithdrawal(stackName, app, generation);
        if (withdrawal.status === 'clear') return null;
        const recorded = holdForStatefulReview(app, generation, {
            operationId: crypto.randomUUID(),
            actor,
            trigger,
            at: Date.now(),
        });
        const detail = withdrawal.status === 'withdrawn'
            ? `withdraws or renames stateful services (${withdrawal.services.map((name) => sanitizeForLog(name)).join(', ')})`
            : `cannot be proven safe for stateful services (${withdrawal.reason})`;
        console.warn(
            `[GitSource] webhook auto-apply held for ${sanitizeForLog(app.id)}: the candidate ${detail}; an operator must accept explicitly`,
        );
        const unrecorded = recorded ? '' : ' The block could not be recorded; check the server logs.';
        return `Held for review: the pending update ${detail}.${unrecorded}`;
    }

    private webhookFailure(stackName: string, deliverySuffix: string, phase: 'pull' | 'apply', error: unknown): WebhookPullResult {
        const msg = error instanceof GitSourceError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
        const scrubbed = scrubCredentials(msg);
        console.error(`[GitSource] Webhook ${phase} failed for ${sanitizeForLog(stackName)}${deliverySuffix}: ${sanitizeForLog(scrubbed)}`);
        return { status: 'error', message: scrubbed };
    }

    private static webhookResultFromReconcile(result: ReconcileResult): WebhookPullResult {
        switch (result.outcome) {
            case 'converged':
            case 'no_source_change':
            case 'candidate_already_fetched':
            case 'pending_review':
                return { status: 'success', message: result.reason };
            case 'suspended':
                return { status: 'skipped', message: result.reason };
            default:
                return { status: 'error', message: result.reason };
        }
    }

    // ─── Change plan helpers ─────────────────────────────────────────────────

    private parsePendingPlanSummary(raw: string | null): PublicPendingPlanView | null {
        if (!raw) return null;
        try {
            const parsed = JSON.parse(raw) as PublicPendingPlanView;
            if (typeof parsed.fingerprint !== 'string' || typeof parsed.blocked !== 'boolean') return null;
            return parsed;
        } catch {
            return null;
        }
    }

    private async liveInvocationArgs(stackName: string, nodeId: number): Promise<string[]> {
        try {
            return [
                ...authoredComposeFileArgs(stackName, nodeId),
                ...(await authoredComposeEnvFileArgs(stackName, nodeId, undefined, undefined, { missingMode: 'skip' })),
            ];
        } catch (e) {
            const detail = e instanceof Error ? e.message : String(e);
            console.warn(`[GitSource] live invocation read failed for ${stackName}:`, detail);
            throw new GitSourceError('GIT_ERROR', `Cannot read the live compose invocation for ${stackName}.`);
        }
    }

    private candidateInvocationArgs(stackName: string, src: StackGitSource, envContentPresent: boolean): string[] {
        const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
        // Canonical js/path-injection barrier inline with the existsSync sink.
        // CodeQL does not credit a wrapped helper or a check separated from the sink.
        const baseResolved = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId));
        const stackDir = path.resolve(baseResolved, stackName);
        let rootEnvFilePresent = false;
        if (!src.sync_env) {
            const envPath = path.resolve(stackDir, '.env');
            if (envPath.startsWith(baseResolved + path.sep) && existsSync(envPath)) {
                rootEnvFilePresent = true;
            }
        }
        return buildCandidateComposeInvocation({
            stackName,
            composePaths: src.compose_paths,
            contextDir: src.context_dir,
            stackDir,
            syncEnv: src.sync_env,
            envContentPresent,
            projectEnvFiles: DatabaseService.getInstance().getStackProjectEnvFiles(nodeId, stackName),
            rootEnvFilePresent,
        });
    }

    private async computeChangePlan(opts: {
        stackName: string;
        commitSha: string;
        mode: 'update' | 'create';
        src: StackGitSource;
        inventory: InventoryResult;
        envContent: string | null;
        prior: GitProjectManifest | null;
        reviewedLiveHashes?: ReadonlyMap<string, string | null>;
    }): Promise<GitChangePlan> {
        const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
        const syncEnvEntry = opts.src.sync_env ? this.syncEnvEntryFor(opts.envContent) : null;
        const inputs = mergeSyncEnvEntry(opts.inventory.inputs, syncEnvEntry);
        const liveInvocation = await this.liveInvocationArgs(opts.stackName, nodeId);
        const candidateInvocation = this.candidateInvocationArgs(opts.stackName, opts.src, opts.envContent !== null);
        const legacyOwnedPaths = opts.prior
            ? undefined
            : [
                ...(opts.src.applied_deploy_spec?.files ?? [PRIMARY_COMPOSE_FILENAME]),
                ...(opts.src.sync_env ? ['.env'] : []),
            ];
        return GitChangePlanService.getInstance().build({
            stackName: opts.stackName,
            commitSha: opts.commitSha,
            mode: opts.mode,
            priorManifest: opts.prior,
            candidateInputs: inputs,
            candidateBuildContexts: opts.inventory.buildContexts,
            candidateInvocation,
            liveInvocation,
            legacyOwnedPaths,
            reviewedLiveHashes: opts.reviewedLiveHashes,
            projectEnvFiles: DatabaseService.getInstance().getStackProjectEnvFiles(nodeId, opts.stackName),
        });
    }

    private upsertGitPlanDrift(stackName: string, plan: GitChangePlan): void {
        const blocking = plan.operations.filter((op) =>
            op.op === 'local-modified' || op.op === 'local-missing' || op.op === 'type-changed' || op.op === 'unmanaged-collision',
        );
        if (blocking.length === 0) return;
        const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
        DriftLedgerService.getInstance().upsertManagedPathConflicts(
            nodeId,
            stackName,
            blocking.map((op) => ({
                path: op.pathKey,
                op: op.op,
                role: String(op.role),
                sensitivity: op.sensitivity,
            })),
        );
    }

    private recordGitActivity(
        stackName: string,
        category: NotificationCategory,
        message: string,
        actor: string,
        level: 'info' | 'warning' | 'error' = 'info',
        attempt?: {
            operationId: string;
            /** A staged candidate this event announces, when it announces one. */
            candidate?: GitOpsCandidateIdentity | null;
        },
    ): void {
        try {
            DatabaseService.getInstance().addNotificationHistory(
                NodeRegistry.getInstance().getOwnRecordsNodeId(),
                {
                    level,
                    category,
                    message,
                    timestamp: Date.now(),
                    stack_name: stackName,
                    actor_username: actor,
                    // An event that belongs to a tracked attempt carries the
                    // attempt's dedupe key and operation id, so the settled
                    // notification for the same attempt collides with it
                    // instead of repeating it in the bell.
                    ...(attempt
                        ? {
                            gitops_operation_id: attempt.operationId,
                            dedupe_key: gitOpsAttemptNotificationKey(
                                attempt.operationId,
                                attempt.candidate ?? undefined,
                            ),
                        }
                        : {}),
                },
            );
        } catch (error) {
            console.error('[GitSource] Failed to record activity for %s:', sanitizeForLog(stackName), error);
        }
    }

    // ─── Registry delivery preparation ─────────────────────────────────────

    private async loadPreparedGitCandidate(
        prepId: string,
        managedRoot: string,
        expectations?: { commitSha?: string; candidateRelPath?: string },
    ): Promise<import('../helpers/registryDeliveryGitCandidate').GitCandidatePreparedMeta> {
        const { PreparedSourceStore } = await import('./preparedSourceStore');
        const {
            installGitCandidatePayloadToManagedRoot,
            readGitCandidatePreparedMeta,
        } = await import('../helpers/registryDeliveryGitCandidate');
        const payloadPath = PreparedSourceStore.getInstance().peekPayloadPath(prepId);
        const meta = await readGitCandidatePreparedMeta(payloadPath);
        if (!meta.materialization.validation.ok) {
            throw new GitSourceError(
                'GIT_ERROR',
                `Compose validation failed: ${meta.materialization.validation.error ?? 'unknown'}`,
            );
        }
        if (expectations?.commitSha && meta.commitSha !== expectations.commitSha) {
            throw new GitSourceError('GIT_ERROR', 'Prepared git candidate commit mismatch');
        }
        if (expectations?.candidateRelPath && meta.candidateRelPath !== expectations.candidateRelPath) {
            throw new GitSourceError('GIT_ERROR', 'Prepared git candidate path mismatch');
        }
        await installGitCandidatePayloadToManagedRoot(payloadPath, managedRoot, meta.candidateRelPath);
        return meta;
    }

    private async restoreCreateFromPreparedGitCandidate(
        prepId: string,
        managedRoot: string,
        rootPreexisted: boolean,
        gitopsOperationId: string,
        staged: { candidateRelPath: string | null },
    ): Promise<{ fetched: FetchResult; materialization: MaterializationResult }> {
        const { fetchResultFromPreparedMeta } = await import('../helpers/registryDeliveryGitCandidate');
        const meta = await this.loadPreparedGitCandidate(prepId, managedRoot);
        staged.candidateRelPath = meta.candidateRelPath;
        await writeStagingMarker(managedRoot, {
            schemaVersion: 1,
            operationId: gitopsOperationId,
            rootPreexisted,
            candidateRelPath: staged.candidateRelPath,
            createdAt: Date.now(),
        });
        return {
            fetched: fetchResultFromPreparedMeta(meta),
            materialization: meta.materialization,
        };
    }

    private async restoreApplyFromPreparedGitCandidate(
        prepId: string,
        stackName: string,
        commitSha: string,
        candidateRelPath: string,
    ): Promise<void> {
        const managedRoot = path.resolve(stackManagedRoot(stackName));
        await this.loadPreparedGitCandidate(prepId, managedRoot, { commitSha, candidateRelPath });
    }

    public async prepareRegistryDeliveryFromGit(
        input: CreateStackFromGitInput,
    ): Promise<{ prepId: string; sourceHash: string }> {
        const materialization: { value: MaterializationResult | null } = { value: null };
        const encryptedCaBundle = this.resolveEncryptedCaBundle(input.caBundle, undefined);
        const caBundlePem = this.decryptCaBundlePem(encryptedCaBundle);
        // Mirror createStackFromGit's fetch auth: discovery is a full fetch, so
        // it needs the same transport credentials the create will later run
        // with. Without this, SSH and private-CA repos fail as unauthenticated
        // before the create can consume the prepared candidate.
        const deployKeyTrust = input.authType === 'deploy_key'
            ? (() => {
                if (!input.deployKey?.trim() || !input.sshKnownHostsEntry?.trim()) {
                    throw new GitSourceError(
                        'GIT_ERROR',
                        'Deploy key authentication requires a private key and a trusted SSH host key.',
                    );
                }
                return this.resolveSshTrustFromKnownHostsEntry(
                    input.sshKnownHostsEntry,
                    input.sshHostKeyFingerprint,
                );
            })()
            : null;
        const fetchAuth = input.authType === 'token'
            ? { token: input.token, caBundlePem }
            : deployKeyTrust
                ? {
                    sshAuth: {
                        privateKey: input.deployKey!.trim(),
                        knownHostsEntry: deployKeyTrust.sshKnownHostsEntry,
                    },
                    caBundlePem,
                }
                : { token: null, caBundlePem };
        const fetched = await this.fetchFromGit({
            repoUrl: input.repoUrl,
            branch: input.branch,
            composePaths: input.composePaths,
            envPath: input.syncEnv ? input.envPath : null,
            ...fetchAuth,
            onClone: async (cloneDir, commitSha, envContent) => {
                materialization.value = await this.buildMaterialization(
                    input.stackName,
                    cloneDir,
                    commitSha,
                    {
                        compose_paths: input.composePaths,
                        context_dir: input.contextDir,
                        sync_env: input.syncEnv,
                    },
                    envContent,
                );
            },
        });
        if (!materialization.value?.validation.ok) {
            throw new GitSourceError(
                'GIT_ERROR',
                `Compose validation failed: ${materialization.value?.validation.error ?? 'unknown'}`,
            );
        }
        const managedRoot = path.resolve(stackManagedRoot(input.stackName));
        const candidateRel = materialization.value.candidateRelPath;
        const pathReason = validateCandidateRelPath(candidateRel, managedRoot);
        if (pathReason) {
            throw new GitSourceError('GIT_ERROR', pathReason);
        }
        const candidateAbs = path.resolve(managedRoot, candidateRel);
        if (!candidateAbs.startsWith(managedRoot + path.sep)) {
            throw new GitSourceError('GIT_ERROR', 'Invalid candidate path');
        }
        const stagingDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sencho-regprep-'));
        try {
            await copyPreparedPayloadDirectory(candidateAbs, stagingDir);
            const { writeGitCandidatePreparedMeta } = await import('../helpers/registryDeliveryGitCandidate');
            await writeGitCandidatePreparedMeta(stagingDir, {
                version: 1,
                commitSha: fetched.commitSha,
                resolvedRefKind: fetched.resolvedRefKind,
                candidateRelPath: materialization.value.candidateRelPath,
                composeFiles: fetched.composeFiles,
                envContent: fetched.envContent,
                contextDir: input.contextDir,
                syncEnv: input.syncEnv,
                materialization: materialization.value,
                warnings: fetched.warnings,
            });
            const { hashDeliverySourceDir } = await import('../helpers/registryDeliveryHashes');
            const { PreparedSourceStore } = await import('./preparedSourceStore');
            const sourceHash = hashDeliverySourceDir(stagingDir);
            const entry = await PreparedSourceStore.getInstance().prepareFromDirectory(
                'git-candidate',
                sourceHash,
                stagingDir,
            );
            return { prepId: entry.prepId, sourceHash };
        } catch (error) {
            await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
            throw error;
        } finally {
            const rmTarget = path.resolve(candidateAbs);
            if (rmTarget.startsWith(managedRoot + path.sep)) {
                // Canonical js/path-injection barrier inline with the rm sink.
                await fsPromises.rm(rmTarget, { recursive: true, force: true }).catch(() => undefined);
            }
        }
    }

    public async prepareRegistryDeliveryFromPending(
        stackName: string,
    ): Promise<{ prepId: string; sourceHash: string }> {
        const src = DatabaseService.getInstance().getGitSource(stackName);
        if (!src?.pending_commit_sha || !src.pending_compose_content) {
            throw new GitSourceError('GIT_ERROR', 'No pending pull to prepare');
        }
        const pending = this.decodePendingCompose(src.pending_compose_content);
        if (!pending.candidateRelPath || pending.inventory === null) {
            throw new GitSourceError('GIT_ERROR', 'No staged candidate for pending apply');
        }
        const envContent = src.pending_env_content !== null
            ? this.crypto.decrypt(src.pending_env_content)
            : null;
        const managedRoot = path.resolve(stackManagedRoot(stackName));
        const pathReason = validateCandidateRelPath(pending.candidateRelPath, managedRoot);
        if (pathReason) {
            throw new GitSourceError('GIT_ERROR', pathReason);
        }
        const candidateAbs = path.resolve(managedRoot, pending.candidateRelPath);
        if (!candidateAbs.startsWith(managedRoot + path.sep)) {
            throw new GitSourceError('GIT_ERROR', 'Invalid candidate path');
        }
        const { refusal } = await ComposeInputDiscoveryService.getInstance().checkStagedProject(
            candidateAbs,
            gitSourceLocalComposeFiles(src.compose_paths),
            src.context_dir,
            ownEnvFiles(NodeRegistry.getInstance().getDefaultNodeId(), stackName),
        );
        if (refusal !== null) {
            throw new GitSourceError('GIT_ERROR', `Candidate validation failed: ${refusal}`);
        }
        const stagingDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sencho-regprep-'));
        try {
            await copyPreparedPayloadDirectory(candidateAbs, stagingDir);
            const { writeGitCandidatePreparedMeta } = await import('../helpers/registryDeliveryGitCandidate');
            await writeGitCandidatePreparedMeta(stagingDir, {
                version: 1,
                commitSha: src.pending_commit_sha,
                resolvedRefKind: priorFetchIdentity(this.gitopsApplicationFor(stackName))?.kind ?? 'branch',
                candidateRelPath: pending.candidateRelPath,
                composeFiles: pending.files,
                envContent,
                contextDir: src.context_dir,
                syncEnv: src.sync_env,
                materialization: {
                    inventory: pending.inventory,
                    contextCopyPlans: [],
                    candidateRelPath: pending.candidateRelPath,
                    validation: { ok: true },
                    secretCapability: {
                        policy: getEncryptedSourcePolicy(stackName),
                        inputs: [],
                        ready: true,
                        requiredRecipients: [],
                    },
                },
                warnings: [],
            });
            const { hashDeliverySourceDir } = await import('../helpers/registryDeliveryHashes');
            const { PreparedSourceStore } = await import('./preparedSourceStore');
            const sourceHash = hashDeliverySourceDir(stagingDir);
            const entry = await PreparedSourceStore.getInstance().prepareFromDirectory(
                'git-candidate',
                sourceHash,
                stagingDir,
            );
            return { prepId: entry.prepId, sourceHash };
        } catch (error) {
            await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
            throw error;
        }
    }

    // ─── Concurrency ─────────────────────────────────────────────────────────

    private async withStackLock<T>(stackName: string, fn: () => Promise<T>): Promise<T> {
        const prev = this.stackLocks.get(stackName) ?? Promise.resolve();
        const next = prev.catch(() => { /* swallow previous errors */ }).then(fn);
        this.stackLocks.set(stackName, next);
        try {
            return await next;
        } finally {
            // Only clear if the current chain tip is still our promise; otherwise a
            // later caller has already queued behind us.
            if (this.stackLocks.get(stackName) === next) {
                this.stackLocks.delete(stackName);
            }
        }
    }
}
