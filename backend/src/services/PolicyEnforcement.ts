/**
 * Pre-deploy policy gate.
 *
 * Extracted from `index.ts` so route handlers and the scheduler can call a
 * single, unit-testable function rather than copy-paste the gate logic.
 *
 * The gate fails open when Trivy is missing (users are never locked out by
 * tooling state) and fails closed when the compose file cannot be parsed
 * (a broken stack must not silently bypass a block policy).
 */
import { ComposeService } from './ComposeService';
import { DatabaseService } from './DatabaseService';
import type { ScanPolicy, VulnSeverity, VulnerabilityScan, VulnerabilityDetail } from './DatabaseService';
import type { CapturedImageTarget } from './capturedImageTarget';
import { classifyReferenceKind } from './imageReferenceKind';
import { FleetSyncService } from './FleetSyncService';
import { NotificationService } from './NotificationService';
import { runWithDecryptedComposeOutput, WITHHELD_DECRYPTED_RENDER_OUTPUT } from '../helpers/decryptedComposeOutput';
import { isGitProject } from '../helpers/gitComposeOutput';
import { redactSensitiveText, sanitizeForLog } from '../utils/safeLog';
import TrivyService from './TrivyService';
import { isSeverityAtLeast } from '../utils/severity';
import { applySuppressions, mayDismissOnImage } from '../utils/suppression-filter';
import { deployPulls } from '../utils/deployPulls';
import { validateImageRef } from '../utils/image-ref';
import { getErrorMessage } from '../utils/errors';
import { isDebugEnabled } from '../utils/debug';
import type { RollbackInvocationRecord } from '../types/rollbackGeneration';
import {
    evaluatePolicyRisk,
    describePolicyInputs,
    describeReason,
    policyInputs,
    type PolicyBlockReason,
    type PolicyRiskInputs,
} from '../utils/policy-risk';
import { allowedPolicyEvidence, type AllowedPolicyEvidence } from './allowedPolicyEvidence';
import {
    classifyScanEvidence,
    classifyScannerEvidence,
    decideEvidenceGate,
    IMAGE_ID_MISMATCH,
    isCleanEvidenceDecision,
    NODE_WIDE_EVIDENCE_TARGET,
    summarizeEvidenceApplications,
    UNREADABLE_IMAGE_REFERENCE,
    UNREADABLE_PROJECT,
    type EvidenceAvailabilityOutcome,
    type EvidenceGateDecision,
    type EvidenceRuleApplication,
    type SecurityEvidenceRecord,
    type SecurityEvidenceSource,
    type SecurityEvidenceState,
} from './securityEvidence';
import {
    effectiveServicePlatform,
    isLatestImageTag,
    localImageExists,
    localImageLastTagTime,
    heldImage,
    holdsVariant,
    localImagePlatform,
    nodePlatformFor,
    normalizedPullPolicy,
    pullPolicyRefreshAfterMs,
    pullPolicyRefreshDue,
    resolveCandidateImage,
    startedVariant,
    type CandidateResolution,
    type HeldImage,
    type ImageSource,
    type ProjectJob,
    type ProjectPlatforms,
} from './candidateImage';
import { platformCacheKey } from './gitops/platformNames';
import { isIdOfImage, isImageId } from './imageReferenceKind';
import { buildEffectiveServiceModel, type EffectiveServiceSpec } from './effectiveServiceModel';
import {
    resolveSecurityEvidencePolicy,
    type SecurityEvidencePolicy,
} from './securityEvidencePolicy';

export interface PolicyViolation {
    imageRef: string;
    severity: VulnSeverity;
    criticalCount: number;
    highCount: number;
    /** Non-suppressed CVEs in the CISA known-exploited (KEV) set on this image. */
    kevCount: number;
    /** Non-suppressed Critical/High findings with a fix available on this image. */
    fixableCount: number;
    /** Which policy inputs matched (empty when the image could not be scanned). */
    reasons: PolicyBlockReason[];
    scanId: number;
    /**
     * The platform variant this row is about, when the gate resolved or tried
     * to resolve a registry candidate, or any installed plan entry named a
     * platform (a non-pulling service group, or a digest pin of an index). A
     * ref shared by services with different `platform:` overrides produces one
     * row per variant, so the dialog pairs each row with its own evidence
     * rather than the first record for the ref.
     */
    platform?: string | null;
    /**
     * Why the block is unactionable by policy: set when the gate blocked because
     * the image could not be scanned or evaluated (compose parse error, scan
     * failure, evaluation error), not because a policy input matched. Absent for
     * a normal policy match. Lets the UI explain the failure instead of showing a
     * zero-count block with no reason.
     */
    error?: string;
}

export interface PolicyEnforcementOptions {
    bypass: boolean;
    actor: string;
    ip?: string;
    /**
     * Which image the operation will run. Defaults to `installed`, which is what
     * the node holds now and what every path evaluated before candidate
     * resolution existed. A path that pulls sets `registry` or `compose`, and
     * the gate decides per service whether the operation fetches the registry
     * image or runs the installed one.
     */
    imageSource?: ImageSource;
    /**
     * True when no person is in the loop (auto-update, scheduled run, webhook,
     * Git source, mesh). Read when `imageSource` is not `installed` or when
     * `pulledCandidate` is set: an unattended path cannot ask anyone, so unproven
     * candidate evidence is held by the Candidate not evaluated rule rather than
     * the attended Scan failed rule.
     */
    unattended?: boolean;
    /**
     * The installed image being scanned is the candidate this operation just
     * pulled, after the pull showed a different digest than the gate evaluated.
     * It is evaluated as an installed image (that is where it lives now) but the
     * evidence keeps candidate semantics, so an unattended update still holds it
     * under Candidate not evaluated rather than the attended rule.
     */
    pulledCandidate?: boolean;
    /** HTTP method of the originating request; used for audit attribution. */
    auditMethod?: string;
    /** Request path of the originating route; used for audit attribution. */
    auditPath?: string;
    /**
     * Rollback compensation: list images via this captured Compose invocation
     * instead of the live database-derived args.
     */
    composeInvocation?: RollbackInvocationRecord | null;
    /**
     * The decrypted copy this operation runs, when it runs one instead of the
     * stack folder. The gate then reads the images, the service model and the
     * platforms from it, and names an image that is not in plain text in the
     * repository by its service.
     */
    overlayDir?: string;
    /**
     * Reads the platform each service will run as. Defaults to the project the
     * operation runs: `overlayDir`, or else the stack folder. An operation on
     * files that are not in the stack folder yet reads it from those, so the
     * gate and the command that follows see the same setting.
     */
    projectPlatforms?: () => Promise<ProjectPlatforms>;
    /**
     * The name to show, store and log in place of a reference that can hold a
     * decrypted value, by reference. Set, even when empty, for every project
     * that is not read from the stack folder.
     */
    imageNames?: ReadonlyMap<string, string>;
    /**
     * Whether this call stands for an operation that goes ahead. Defaults to on.
     * A read-only probe that asks "would this be allowed" and runs repeatedly
     * (rollback readiness, a dry-run, a pre-check whose apply evaluates again)
     * sets it to false: it allowed nothing, so it leaves no evidence audit row, no
     * suppression-pass row, and no "proceeded on incomplete evidence" alert. A
     * row or an alert per probe would bury the ones for real operations.
     */
    recordAllowedEvidence?: boolean;
    /**
     * Called once with the decision when the gate allows on evidence that was not
     * a clean pass, or when an authorized bypass was used. Lets a handler that
     * reaches the gate through a service several calls deep (rollback compensate,
     * the update orchestrator, automatic update) put the decision in its response
     * without threading a return value through every layer in between.
     */
    onAllowed?: (allowed: AllowedPolicyEvidence) => void;
}

export interface PolicyEnforcementResult {
    ok: boolean;
    bypassed: boolean;
    policy?: ScanPolicy;
    violations: PolicyViolation[];
    /**
     * True when the deploy was allowed because no scanner could run, which is
     * distinct from "no policy matched" and from "every image was scanned and
     * clean". Set only on an allow; when the policy blocks on an unavailable
     * scanner this stays absent and `violations` carries the refusal.
     */
    trivyMissing?: boolean;
    /**
     * The evidence half of the decision: what each required source actually
     * reported, and which configured rule turned that into the outcome. Absent
     * when the gate short-circuited before any evidence was required.
     */
    evidence?: EvidenceGateDecision;
    /**
     * The registry candidates this decision evaluated, when the operation will
     * pull. The pull executor compares the digests it actually fetched against
     * these before recreating anything: a tag can move between the gate and the
     * pull, and the image that lands must be the image that was proven.
     */
    evaluatedCandidates?: EvaluatedCandidate[];
    /**
     * Compose services the operation will fetch, including a service whose
     * digest-pinned image Compose fetches by digest. A plain-up deploy pulls
     * these before running `up` with pulls disabled.
     */
    pullServices?: string[];
    /**
     * A plain `up` must not fetch on its own. Set when an interval policy is not
     * due yet: the gate evaluated the installed image, and Compose must not pull
     * a different one if the interval expires before `up` starts. Also set when
     * the effective model did not render in compose mode, where no reference can
     * be attributed to a service for a targeted pull.
     */
    noPullOnUp?: boolean;
}

/** What a gate decision covered of the images a pull can change, for the check after that pull. */
export type EvaluatedCandidate = RegistryCandidate | HookImage | ReferencePull | JudgedImageId;

/**
 * An image a `pre_start` hook runs. The hook, and each service that runs the same
 * image, can start something else than what was evaluated: the tag can move, a
 * pull or a build of another service can replace the image, and Docker picks the
 * variant of a hook from what the node holds.
 */
export interface HookImage {
    ref: string;
    /** The name to show in place of `ref`, when that can hold a decrypted value. */
    shownAs?: string;
    /** The variants that start from this image. Null, always there for a hook, is the one Docker picks. */
    variants: Array<string | null>;
    /** The images the decision covers: a digest that names the image, and the variant of it. */
    decided: Array<{ digests: string[]; platform: string | null }>;
    /** The jobs that run it. `up` pulls for them after everything else, see `jobImage`. */
    jobs: ProjectJob[];
    /** `compose pull` of the service that owns the hook fails for it: a local ID names it, or a service builds it. */
    unpullable?: true;
}

/**
 * An image the deploy pulls by its reference, because `compose pull` of the
 * service that needs it fails or does not cover it.
 */
export interface ReferencePull {
    ref: string;
    pullByReference: true;
    /** The variant the service or its project asks for. */
    platform?: string;
    shownAs?: string;
}

/**
 * An image the project gives by its ID, as the node held it for the decision.
 * Compose asks a registry for the ID as if it were a tag, and a mirror can
 * answer. Docker reads the tag that pull leaves before a shortened ID.
 */
export interface JudgedImageId {
    ref: string;
    /** The name to show in place of `ref`, when that can hold a decrypted value. */
    shownAs?: string;
    /** The image Docker found for the ID, and the variant it starts. Null for none. */
    heldAs: { id: string | null; platform: string | null };
    /**
     * Services a deploy pulls nothing for, because the ID is all they need. Not
     * one that is built or owns hooks: its pull policy also decides about those.
     */
    keptBy?: string[];
}

/** One registry candidate a gate decision covered. */
export interface RegistryCandidate {
    ref: string;
    /** The name to show in place of `ref`, when that can hold a decrypted value. */
    shownAs?: string;
    /** The digest the tag resolved to when the gate ran. */
    indexDigest: string;
    /** The platform child digest that was scanned. */
    platformDigest: string;
    /**
     * The variant the service or its project asks for. Absent when neither names
     * one and the node decides.
     */
    platform?: string;
    /**
     * Compose services this operation will fetch the ref through. A plain-up
     * deploy pulls exactly these services before it runs `up` with pulls
     * disabled; empty when the caller supplied references without a model
     * (Blueprint preflight, GitOps acceptance).
     */
    services?: string[];
}

/**
 * Candidate (pre-acceptance) policy outcome. Unlike the deploy-time gate,
 * which deliberately fails open when the scanner is unavailable so an
 * operator is never blocked from deploying, an unresolvable scanner state
 * here is its own outcome: automatic source acceptance must not read
 * `unavailable` as `allowed`, or a GitOps source could accept a candidate
 * nothing actually proved safe.
 */
export type CandidatePolicyEvaluation = { policy?: ScanPolicy; evidence?: EvidenceGateDecision } & (
    | { status: 'allowed' }
    | { status: 'blocked'; violations: PolicyViolation[] }
    | { status: 'unavailable'; reason: string }
);

const TRIVY_MISSING_NOTIFY_COOLDOWN_MS = 60 * 60 * 1000;
// Growth bounded by configured-policy fanout (only stacks with an enabled
// block_on_deploy policy can land here), not by total stack churn. Cleared
// on process restart, which is the right scope for an informational warning.
const trivyMissingNotifiedAt = new Map<string, number>();

// Growth bounded the same way as trivyMissingNotifiedAt: by configured-policy
// fanout over distinct (node, stack, reason) triples, not by total stack churn.
const evidenceWarnedAt = new Map<string, number>();

function notifyTrivyMissingOnce(nodeId: number, stackName: string): void {
    const key = `${nodeId}:${stackName}`;
    const now = Date.now();
    const last = trivyMissingNotifiedAt.get(key);
    if (last !== undefined && now - last < TRIVY_MISSING_NOTIFY_COOLDOWN_MS) return;
    trivyMissingNotifiedAt.set(key, now);
    NotificationService.getInstance().dispatchAlert(
        'warning',
        'scan_finding',
        `Pre-deploy scan for "${stackName}" skipped: Trivy not installed on this node`,
        { stackName, actor: 'system:policy' },
    );
}

export function _resetTrivyMissingNotificationStateForTests(): void {
    trivyMissingNotifiedAt.clear();
    evidenceWarnedAt.clear();
}

/**
 * One warning alert per node/stack/reason per hour. Shares the trivy-missing
 * cooldown because it answers the same operator question ("this deploy went
 * through on evidence you may not trust") and the same flood risk: the gate runs
 * on every mutation path, and an unbounded notifier here would turn one
 * misconfigured threshold into an alert storm.
 */
function notifyEvidenceWarningOnce(nodeId: number, stackName: string, rule: string, detail: string): void {
    // Keyed by the rule that fired, never by the interpolated detail: a key
    // carrying an image reference or a summary sentence would grow one entry per
    // distinct string the process ever produced.
    const key = `${nodeId}:${stackName}:${rule}`;
    const now = Date.now();
    const last = evidenceWarnedAt.get(key);
    if (last !== undefined && now - last < TRIVY_MISSING_NOTIFY_COOLDOWN_MS) return;
    evidenceWarnedAt.set(key, now);
    NotificationService.getInstance().dispatchAlert(
        'warning',
        'scan_finding',
        `Pre-deploy scan for "${stackName}" proceeded on incomplete evidence: ${detail}`,
        { stackName, actor: 'system:policy' },
    );
}

/**
 * Read the instance's evidence-availability policy.
 *
 * A settings read that throws resolves to the shipped defaults rather than
 * propagating. The deploy path cannot afford an unrelated database error to
 * become a deploy failure, and the defaults are the documented operator-visible
 * behaviour, so the decision stays attributable either way.
 */
/**
 * Everything this gate reads from `global_settings`, resolved in one guarded
 * pass. Reading it twice would leave the second read outside the guard, and an
 * unrelated database error there would surface as a failed deploy rather than a
 * documented default.
 */
interface GateSettings {
    evidencePolicy: SecurityEvidencePolicy;
    honorSuppressions: boolean;
}

function loadGateSettings(): GateSettings {
    try {
        const settings = DatabaseService.getInstance().getGlobalSettings();
        return {
            evidencePolicy: resolveSecurityEvidencePolicy(settings),
            // Read in the same guarded pass. Honoring suppressions weakens a
            // deploy block, so its default is the strict one: an unreadable
            // setting must not quietly start suppressing.
            honorSuppressions: settings['deploy_block_honor_suppressions'] === '1',
        };
    } catch (err) {
        console.error(
            '[Policy] Gate settings read failed; falling back to the documented defaults:',
            getErrorMessage(err, 'settings read failed'),
        );
        return {
            evidencePolicy: resolveSecurityEvidencePolicy(null),
            honorSuppressions: false,
        };
    }
}

/** Audit-readable name for the rule that produced an outcome. */
function ruleClause(key: string, outcome: EvidenceAvailabilityOutcome): string {
    return `${key}=${outcome}`;
}

/** One synthetic violation standing in for "the evidence could not be obtained". */
function unavailableViolation(
    imageRef: string,
    message: string,
    platform?: string | null,
): PolicyViolation {
    return {
        imageRef,
        severity: 'UNKNOWN',
        criticalCount: 0,
        highCount: 0,
        kevCount: 0,
        fixableCount: 0,
        reasons: [],
        scanId: 0,
        ...(platform ? { platform } : {}),
        error: message,
    };
}

/**
 * Decide what an unavailable scanner means for this deploy.
 *
 * This is the branch that used to be a bare `if` returning `ok: true`. The
 * operator-facing behaviour is unchanged at every setting value it shipped with
 * (`allow` plus an hourly warning alert); what changed is that the reason is now
 * a recorded fact rather than an accident of which `if` executed. The deploy
 * path answers `trivyMissing`, the candidate path answers `unavailable`, and
 * neither is reachable from the other.
 */
function decideScannerUnavailable(
    policy: ScanPolicy,
    evidencePolicy: SecurityEvidencePolicy,
    nodeId: number,
    stackName: string,
    opts: PolicyEnforcementOptions,
): PolicyEnforcementResult {
    // An unattended pulling path has its own rule for "no evidence at all", and
    // for the same reason the GitOps candidate path does: a setting an operator
    // relaxes to get past a scanner outage at the keyboard must not become
    // standing authority for an automation to install an image nothing proved.
    const unattendedCandidate = isUnattendedCandidatePath(opts);
    const outcome = unattendedCandidate ? evidencePolicy.candidateUnproven : evidencePolicy.scannerUnavailable;
    const rule = unattendedCandidate
        ? ruleClause('security_candidate_unproven', outcome)
        : ruleClause('security_scanner_unavailable', outcome);
    const classification = classifyScannerEvidence({ available: false, collectedAt: null });
    const records: SecurityEvidenceRecord[] = [
        {
            source: 'scanner_availability',
            state: classification.state,
            target: NODE_WIDE_EVIDENCE_TARGET,
            collectedAt: null,
            reason: classification.reason,
        },
    ];
    const decision = decideEvidenceGate(records, [
        {
            source: 'scanner_availability',
            state: classification.state,
            outcome,
            rule,
        },
    ]);

    notifyTrivyMissingOnce(nodeId, stackName);

    if (decision.outcome === 'block') {
        // Every other refusal in this evaluator honors an authorized bypass
        // before it returns, and this one has to as well: an operator who has
        // configured `block` is expressing a default, not revoking the escape
        // hatch that every other branch keeps. Without this the setting would
        // silently strand a node whose scanner is missing.
        if (opts.bypass) {
            // Audited like every other bypass. An admin proceeding past a gate
            // is the same event here as anywhere else, and the reason it was
            // needed (no scanner on this node) is exactly what an incident
            // review will want to see.
            recordBypassAudit(stackName, nodeId, policy, [], opts, decision);
            return { ok: true, bypassed: true, policy, violations: [], trivyMissing: true, evidence: decision };
        }
        console.warn(
            '[Policy] Blocked deploy for "%s": the vulnerability scanner is unavailable and the configured policy blocks (policy "%s")',
            sanitizeForLog(stackName), sanitizeForLog(policy.name),
        );
        return {
            ok: false,
            bypassed: false,
            policy,
            // The row names the cause; the rule that decided is in `evidence` and
            // is shown in its own section, so it is not repeated in this text.
            violations: [unavailableViolation('(scanner unavailable)', classification.reason ?? 'The vulnerability scanner is not available on this node')],
            evidence: decision,
        };
    }

    return { ok: true, bypassed: false, policy, violations: [], trivyMissing: true, evidence: decision };
}

type PreflightScan = Pick<VulnerabilityScan, 'id' | 'highest_severity' | 'critical_count' | 'high_count' | 'total_vulnerabilities'>;

/** True when this decision covers an image an unattended operation will pull. */
function isUnattendedCandidatePath(opts: PolicyEnforcementOptions): boolean {
    if (opts.unattended !== true) return false;
    return (opts.imageSource ?? 'installed') !== 'installed' || opts.pulledCandidate === true;
}

/**
 * The configured rule and its key for "evidence about the image could not be
 * obtained". Attended operations ask the Scan failed setting (a person can retry
 * or accept the risk); unattended pulling operations ask Candidate not evaluated,
 * because nobody is there to answer and the image was never on the node before.
 */
function failureRule(
    evidencePolicy: SecurityEvidencePolicy,
    opts: PolicyEnforcementOptions,
): { key: string; outcome: EvidenceAvailabilityOutcome } {
    return isUnattendedCandidatePath(opts)
        ? { key: 'security_candidate_unproven', outcome: evidencePolicy.candidateUnproven }
        : { key: 'security_scan_failure', outcome: evidencePolicy.scanFailure };
}

/** One reference's role for this gate call. */
type CandidatePlanEntry =
    | {
        kind: 'installed';
        why: 'digest_pinned' | 'not_pulled' | 'build';
        /** Set when the variant that will run is not known: the reason it is not. */
        unproven?: string;
        /**
         * The platform of the installed child this entry must evaluate, when
         * the group named one. On a multi-platform image store the tag can hold
         * more than one child, so a single ref-level scan would read the
         * daemon's default child and miss the one this group runs.
         */
        platform?: string | null;
    }
    | {
        kind: 'candidate';
        resolution: CandidateResolution & { kind: 'candidate' };
        /** Compose services this operation will fetch this ref through. */
        services: string[];
        /** The variant the pull asks for, when it names one. */
        platform?: string;
        /** `up` pulls it for a job, so the deploy does not. */
        forJob?: true;
    }
    | {
        kind: 'unresolved';
        resolution: CandidateResolution & { kind: 'unresolved' };
        /** The platform variant the gate could not resolve, when it asked for one. */
        platform?: string | null;
    };

/**
 * The build service whose image Compose generates for `ref`, if any.
 *
 * A build-only service declares no image; Compose names the image it builds
 * `<project>-<service>` and `config --images` reports it. That name is not a
 * registry reference the operation may fetch: pulling it would either fail or
 * install an unrelated public image from the default registry. The rendered
 * model normally states the project name. When it does not, the generated name
 * is still a bare repository ending in `-<service>`, and no service declares it,
 * so the suffix identifies the build service that produced it.
 */
function generatedBuildServiceFor(
    ref: string,
    services: readonly EffectiveServiceSpec[],
    projectName: string | null,
): EffectiveServiceSpec | undefined {
    // A generated name is always a bare repository (`<project>-<service>`,
    // optionally tagged). A registry-qualified reference or a digest pin cannot
    // be one.
    if (ref.includes('/') || ref.includes('@')) return undefined;
    const repository = ref.split(':')[0];
    return services.find((spec) => spec.hasBuild && (
        projectName !== null
            ? repository === `${projectName}-${spec.name}`
            : repository.endsWith(`-${spec.name}`)
    ));
}

const platformKey = (platform: { os: string; architecture: string; variant?: string } | null): string =>
    platform
        ? `${platform.os}/${platform.architecture}${platform.variant ? `/${platform.variant}` : ''}`
        : '';

/** The plan entry of an image whose requested platform is not one Sencho can read. */
function invalidPlatformEntry(ref: string, reason: string): CandidatePlanEntry {
    return {
        kind: 'unresolved',
        resolution: {
            kind: 'unresolved',
            ref,
            state: 'unknown',
            failureClass: 'platform_ambiguity',
            reason: `The image could not be resolved because ${reason}`,
        },
    };
}

/** Why an image given by its ID cannot be judged, with what to do. None repeats the ID. */
const IMAGE_ID_NOT_HELD = 'The image is given by its ID, and this node holds no image with that ID. '
    + 'Load the image on the node, or name it by tag or digest.';
const IMAGE_ID_OTHER_PLATFORM = 'The image is given by its ID, which does not say which platform variant would run, '
    + 'and the project names another one than this node starts. Name the image by tag or digest.';
const IMAGE_ID_JOB_PULLS = 'The image is given by its ID, and a job that runs it asks a registry for it. '
    + 'Set "pull_policy: never" on the job, or name the image by tag or digest.';

/**
 * The platforms this operation will run its images as, or why they could not be
 * established. A service of `model` that the reading does not hold means the
 * project changed in between, which proves nothing about either.
 */
async function readProjectPlatforms(
    stackName: string,
    nodeId: number,
    opts: PolicyEnforcementOptions,
    model: Awaited<ReturnType<typeof buildEffectiveServiceModel>> | null,
): Promise<ProjectPlatforms | { failure: string }> {
    const failure = (reason: string) => {
        console.error('[Policy] platforms of %s not established: %s', sanitizeForLog(stackName), sanitizeForLog(reason));
        return { failure: `The platform variant this image would run as could not be established: ${reason}` };
    };
    try {
        const platforms = await (opts.projectPlatforms?.()
            ?? ComposeService.getInstance(nodeId).projectPlatforms(stackName));
        const known = new Set(platforms.services.map((service) => service.name));
        if (model?.renderable && model.services.some((spec) => !known.has(spec.name))) {
            return failure('the Compose files changed while they were read');
        }
        return platforms;
    } catch (error) {
        return failure(getErrorMessage(error, 'unknown'));
    }
}

/** An image ID without its algorithm. Docker takes no name that is written like this. */
const BARE_IMAGE_ID = /^[a-f0-9]{64}$/;

export interface JobImage {
    /** The image the node holds then. */
    held: boolean;
    /** The image `up` pulls for the job: the platform it asks for, and the digests that name it when a registry told them. */
    pulled: { platform: string | null; digests: string[] } | null;
    /** `up` pulls this platform for the job, and the registry did not tell what: the held image alone is no evidence for that pull. */
    unanswered?: { platform: string | null };
}

/**
 * What `up` starts for a job, given what the node holds once the services have
 * their images. Both when it cannot be told. The platform of a job only counts
 * for its pull. Its container runs what Docker picks: the pulled variant, or the
 * one of the node when the store keeps that beside it.
 */
async function jobImage(nodeId: number, job: ProjectJob, held: HeldImage | null): Promise<JobImage> {
    const policy = normalizedPullPolicy(job.pullPolicy);
    if (policy === 'never' || policy === 'build') return { held: held !== null, pulled: null };
    const nodePlatform = await nodePlatformFor(nodeId);
    const own = effectiveServicePlatform(null, nodePlatform);
    const asked = effectiveServicePlatform(job.platform, nodePlatform);
    const keyFor = (effective: typeof own): string | null =>
        (effective.ok && effective.platform ? platformCacheKey(platformKey(effective.platform)) : null);
    const askedKey = keyFor(asked);
    const ownKey = keyFor(own);
    const present = held !== null && (job.ownPlatform ? await holdsVariant(nodeId, held, askedKey) : true);
    const refreshes = !['', 'missing', 'if_not_present'].includes(policy)
        && pullPolicyRefreshDue(policy, await localImageLastTagTime(nodeId, job.image));
    if (present === true && !refreshes) return { held: true, pulled: null };
    // A platform Sencho cannot read counts as pulled, which the evaluation then refuses.
    if (!asked.ok) return { held: false, pulled: { platform: null, digests: [] } };
    const next = await resolveCandidateImage(nodeId, job.image, asked.platform);
    // Without an answer from the registry, the held image is the only one there is to evaluate.
    if (held && next.kind === 'unresolved') {
        return { held: held.platform === askedKey || (held.severalVariants && held.platform === ownKey), pulled: null, unanswered: { platform: askedKey } };
    }
    const digests = next.kind === 'candidate' ? [next.indexDigest, next.platformDigest] : job.image.split('@').slice(1);
    const pulled = { platform: askedKey, digests };
    if (!held?.severalVariants || askedKey === ownKey) return { held: false, pulled };
    const replaces = next.kind === 'candidate' && ![held.id, ...held.digests].some((digest) => digest !== null && digests.includes(digest));
    if (replaces) return { held: present === null && !refreshes, pulled };
    return { held: true, pulled: await holdsVariant(nodeId, held, ownKey) === true ? null : pulled };
}

/**
 * `jobImage` for all jobs of one image. They run the same one, the image the tag
 * names after every pull, so a pull that replaces the held image does so for all.
 */
export async function jobImages(nodeId: number, jobs: readonly ProjectJob[], held: HeldImage | null): Promise<JobImage[]> {
    const alone = await Promise.all(jobs.map((job) => jobImage(nodeId, job, held)));
    const own = effectiveServicePlatform(null, await nodePlatformFor(nodeId));
    const ownKey = own.ok && own.platform ? platformCacheKey(platformKey(own.platform)) : null;
    if (!alone.some((starts) => starts.pulled && !starts.held)) {
        // The variant of the node is the one Docker picks once a job adds it.
        return alone.some((starts) => starts.pulled?.platform === ownKey)
            ? alone.map((starts) => (starts.pulled?.platform === ownKey ? starts : { ...starts, held: false, pulled: null }))
            : alone;
    }
    // After such a pull a job pulls too when its own platform is missing, or when
    // its interval policy finds no tag time, which the older store never keeps.
    const pullsToo = (job: ProjectJob) => job.ownPlatform
        || (held?.severalVariants === false && !['', 'missing', 'if_not_present'].includes(normalizedPullPolicy(job.pullPolicy)));
    const after = await Promise.all(jobs.map((job, index) => (!alone[index].pulled && pullsToo(job) ? jobImage(nodeId, job, null) : alone[index])));
    const picksOwn = held?.severalVariants === true && after.some(({ pulled }) => pulled?.platform === ownKey);
    return after.map(({ pulled }, index) => (
        { held: false, pulled: picksOwn && pulled?.platform !== ownKey ? null : pulled, unanswered: alone[index].unanswered }));
}

/**
 * Decide, for each reference, whether this operation will run the registry image
 * or the one already on the node, and resolve the registry image.
 *
 * The plan is per service, from the fully rendered model, because a Compose
 * `pull_policy` decides whether an update's `pull` or a plain `up` fetches, and
 * a service-level `platform`, or the project's default platform, decides which
 * child of a multi-arch index Compose resolves (`platforms`). Only the services
 * of the model start, so an update of one service passes that one. When the
 * caller supplied references without a model, as the Blueprint preflight and
 * GitOps acceptance do, every reference is treated as a candidate: the stricter
 * reading, because nothing then proves the operation will not pull it. When the
 * model was requested but could not be rendered, no reference can be attributed
 * to a service: a plain `up` keeps `up --pull never` and evaluates the installed image, so a build-generated name is never fetched
 * by bare reference, while a registry update still resolves every reference
 * because its own pull is what could fetch one. An operation that pulls nothing
 * (`installed`) evaluates the installed child each service runs.
 *
 * Compose names no platform for the container of a `pre_start` hook, so Docker
 * starts the variant it picks from those the node holds. Compose also pulls a
 * hook's image with the pull policy of the service that owns the hook, whatever
 * the services that run the same image declare. The plan does not work out what
 * that leaves on the node. It evaluates such an image as it does any other, and
 * returns each one in `hookImages`, for `verifyPulledCandidates` to evaluate what
 * the node holds once everything is pulled and built.
 *
 * An image given by its ID is evaluated as the one the node holds, in every mode.
 * One Docker finds another image for is refused. A pull for it could only bring
 * another image under the text of the ID, so each one is returned in `imageIds`,
 * with the services a deploy pulls nothing for, and for `verifyPulledCandidates`
 * to confirm once everything is pulled and built.
 *
 * A service that declares both `image:` and `build:` is not build-only: Compose
 * still tries its image under `always`, a due interval, or a missing local copy,
 * and a successful pull runs the registry image instead of building. A registry
 * update builds every build-backed service first and then pulls only the
 * non-build ones, so there the build wins and the installed image is what runs.
 */
async function planCandidates(
    nodeId: number,
    imageRefs: readonly string[],
    mode: ImageSource,
    modelServices: Awaited<ReturnType<typeof buildEffectiveServiceModel>> | null,
    platforms: ProjectPlatforms | { failure: string },
    preview: boolean,
): Promise<{
    plan: Map<string, CandidatePlanEntry[]>;
    pullServices: Set<string>;
    noPullOnUp: boolean;
    hookImages: HookImage[];
    referencePulls: ReferencePull[];
    imageIds: JudgedImageId[];
}> {
    const hookImages: HookImage[] = [];
    const referencePulls: ReferencePull[] = [];
    /** One `compose pull` fetches an image name once, so each platform of a shared image also needs a pull of its own. */
    const pullsPerPlatform: ReferencePull[] = [];
    const plan = new Map<string, CandidatePlanEntry[]>();
    // Every service the operation will fetch, including a digest pin Compose
    // fetches by its pinned digest. The deploy executor pulls exactly these
    // before it runs `up` with pulls disabled.
    const pullServices = new Set<string>();
    const heldById = new Map(await Promise.all(
        imageRefs.filter(isImageId).map(async (ref) => [ref, await heldImage(nodeId, ref)] as const),
    ));
    const imageIds: JudgedImageId[] = mode === 'installed' ? [] : [...heldById].map(([ref, held]) => (
        { ref, heldAs: { id: held?.id ?? null, platform: held?.platform ?? null } }));
    /** Whether Docker finds, by a tag with the text of the ID, an image with another ID. */
    const isMismatch = (ref: string): boolean => {
        const id = heldById.get(ref)?.id;
        return !!id && !isIdOfImage(ref, id);
    };
    let noPullOnUp = false;
    if (imageRefs.length === 0) return { plan, pullServices, noPullOnUp, hookImages, referencePulls, imageIds };
    if ('failure' in platforms) {
        // Nothing says which variant would run, so there is no image to resolve
        // or scan. `up` must not fetch one on its own either.
        for (const ref of imageRefs) {
            plan.set(ref, [{ kind: 'installed', why: 'not_pulled', unproven: isMismatch(ref) ? IMAGE_ID_MISMATCH : platforms.failure }]);
        }
        return { plan, pullServices, noPullOnUp: mode === 'compose', hookImages, referencePulls, imageIds };
    }
    const platformByService = new Map(platforms.services.map((service) => [service.name, service.platform]));
    const services = modelServices && modelServices.renderable
        ? modelServices.services.map((spec) => ({ ...spec, platform: platformByService.get(spec.name) ?? null }))
        : null;
    /** Whether only the default platform of the project names the variant of these services. */
    const byDefault = (specs: readonly EffectiveServiceSpec[]): boolean => platforms.fallback !== null
        && !specs.some(({ name }) => modelServices?.renderable && modelServices.services.find((spec) => spec.name === name)?.platform);
    const starting = services
        ? platforms.services.filter(({ name }) => services.some((spec) => spec.name === name))
        : platforms.services;
    const projectName = modelServices && modelServices.renderable ? modelServices.projectName ?? null : null;
    const nodePlatform = await nodePlatformFor(nodeId);
    const registryMode = mode === 'registry';

    // `compose pull` of a service also pulls the images of its hooks, which
    // fails for one named by a local image ID or built by a service. A deploy
    // pulls the own image of such a service by reference instead, and leaves its
    // hooks to `up`.
    const unpullable = (image: string): boolean => isImageId(image) || BARE_IMAGE_ID.test(image) || (services !== null
        && (services.some((spec) => spec.hasBuild && spec.declaredImage === image)
            || generatedBuildServiceFor(image, services, projectName) !== undefined));
    const hookRefs = new Set(starting.flatMap((service) => service.hooks));
    const heldHookImages = new Map(await Promise.all(
        [...hookRefs].map(async (ref) => [ref, await heldImage(nodeId, ref)] as const),
    ));
    // A pull policy that fetches a missing image leaves one alone that the node holds, but not a `latest` one.
    const pullFails = (spec: EffectiveServiceSpec): boolean => spec.hookImages?.some((image) => unpullable(image)
        && !(!isLatestImageTag(image) && ['missing', 'if_not_present'].includes(normalizedPullPolicy(spec.pullPolicy)) && heldHookImages.get(image))) === true;
    if (mode === 'compose' && imageIds.length > 0) {
        // Without a pull, the ID keeps naming the image that is evaluated. With no
        // service to keep from pulling, nothing pulls.
        if (!services) noPullOnUp = true;
        for (const image of imageIds) {
            const keptBy = services?.filter((spec) => spec.declaredImage === image.ref && !spec.hasBuild && !spec.hookImages?.length)
                .map((spec) => spec.name) ?? [];
            if (keptBy.length > 0) image.keptBy = keptBy;
        }
    }
    const pulledByReference = new Set(registryMode ? [] : services?.filter(pullFails).map((spec) => spec.name));
    const resolveEntry = async (
        ref: string,
        users: string[] = [],
        platform: { os: string; architecture: string } | null = nodePlatform,
    ): Promise<CandidatePlanEntry> => {
        const serviceNames = users.filter((name) => !pulledByReference.has(name));
        const resolution = await resolveCandidateImage(nodeId, ref, platform);
        if (resolution.kind === 'candidate') {
            for (const name of serviceNames) pullServices.add(name);
            return { kind: 'candidate', resolution, services: serviceNames };
        }
        if (resolution.kind === 'unresolved') return { kind: 'unresolved', resolution };
        // A digest pin is exact, so it is already the image the gate will run.
        // Compose may still fetch it when the local copy is missing; that fetch
        // belongs in the same pull boundary.
        if (resolution.why === 'digest_pinned') {
            for (const name of serviceNames) pullServices.add(name);
        }
        return { kind: 'installed', why: resolution.why };
    };

    const keyOf = (named: string | null): string | null => {
        const effective = effectiveServicePlatform(named, nodePlatform);
        return effective.ok && effective.platform ? platformCacheKey(platformKey(effective.platform)) : null;
    };
    const holds = async (ref: string, platform: string | null): Promise<boolean> =>
        await holdsVariant(nodeId, heldHookImages.get(ref) ?? await heldImage(nodeId, ref), platform) === true;
    /** The variant Docker starts from the held image when nothing pulls it. */
    const heldVariantFor = async (ref: string, platform: string): Promise<string> =>
        startedVariant(heldHookImages.get(ref) ?? await heldImage(nodeId, ref), platform);
    const jobs = platforms.jobs ?? [];
    // An update of one service pulls and starts nothing of the others, but it
    // does register the jobs.
    const partial = services !== null && starting.length < platforms.services.length;

    /** The platforms a reference runs as, for one the plan reads without its service. Null, for a hook, is last. */
    const platformsFor = (ref: string, spec?: EffectiveServiceSpec): Array<string | null> => {
        if (spec) return [spec.platform ?? null];
        const running = starting.filter((service) => service.image === ref);
        const hook = hookRefs.has(ref);
        // A job runs the variant Docker picks when nothing is pulled for it.
        if (mode === 'installed' && running.length === 0 && jobs.some((job) => job.image === ref)) return [null];
        const named = [...new Set(running.map((service) => service.platform))];
        if (hook) return [...named.filter((platform) => platform !== null), ...(partial && registryMode && !named.includes(null) ? [] : [null])];
        if (named.length > 0) return named;
        // Jobs that all name the platform of the node pull that one, whatever the project's default is.
        const ofRef = jobs.filter((job) => job.image === ref);
        const ownNode = ofRef.length > 0 && ofRef.every((job) => job.ownPlatform && keyOf(job.platform) === keyOf(null));
        return [ownNode ? ofRef[0].platform : platforms.fallback];
    };
    const installedEntries = async (
        ref: string,
        why: 'not_pulled' | 'build',
        spec?: EffectiveServiceSpec,
    ): Promise<CandidatePlanEntry[]> => {
        const entries: CandidatePlanEntry[] = [];
        const platformsOfRef = platformsFor(ref, spec);
        for (const named of platformsOfRef) {
            const effective = effectiveServicePlatform(named, nodePlatform);
            if (!effective.ok) {
                entries.push({ kind: 'installed', why, unproven: effective.reason });
                continue;
            }
            // The variant Docker picks for a hook is evaluated once when a service runs it too.
            const picked = heldHookImages.get(ref)?.platform;
            if (!named && picked && platformsOfRef.some((other) => other && keyOf(other) === picked)) continue;
            // A build replaces the held image, so a variant the node lacks is not evaluated.
            const shown = named && (why !== 'build' || await holds(ref, keyOf(named)));
            const variant = shown && effective.platform ? platformKey(effective.platform) : null;
            entries.push({ kind: 'installed', why, ...(variant ? { platform: await heldVariantFor(ref, variant) } : {}) });
        }
        return entries;
    };
    /**
     * An image only hooks run is resolved for the node, whose variant Docker
     * picks first. One that has none is resolved for the default platform of the
     * project. When no registry has it either, the one the node holds stays.
     */
    const hookOnlyEntry = async (ref: string, unresolved: CandidatePlanEntry): Promise<CandidatePlanEntry> => {
        const fallback = effectiveServicePlatform(platforms.fallback, nodePlatform);
        if (platforms.fallback && fallback.ok && fallback.platform) {
            const entry = await resolveEntry(ref, [], fallback.platform);
            if (entry.kind !== 'unresolved') return { ...entry, platform: platformKey(fallback.platform) };
        }
        return services && heldHookImages.get(ref)?.id ? { kind: 'installed', why: 'not_pulled' } : unresolved;
    };
    const resolvedEntries = (ref: string): Promise<CandidatePlanEntry[]> => Promise.all(
        platformsFor(ref)
            .filter((named, _index, all) => named || !all.some((other) => other && keyOf(other) === keyOf(null)))
            .map(async (named): Promise<CandidatePlanEntry> => {
                const effective = effectiveServicePlatform(named, nodePlatform);
                if (!effective.ok) return invalidPlatformEntry(ref, effective.reason);
                const entry = await resolveEntry(ref, [], effective.platform);
                const hookOnly = hookRefs.has(ref) && !starting.some((service) => service.image === ref);
                if (entry.kind === 'unresolved' && hookOnly) return hookOnlyEntry(ref, entry);
                return named && effective.platform ? { ...entry, platform: platformKey(effective.platform) } : entry;
            }),
    );

    /** Whether `up` asks a registry for the image of a job the node holds. An interval counts: it can become due. */
    const pullsForJob = async (job: ProjectJob, held: HeldImage): Promise<boolean> => {
        const policy = normalizedPullPolicy(job.pullPolicy);
        if (policy === 'never' || policy === 'build') return false;
        if (!['', 'missing', 'if_not_present'].includes(policy)) return true;
        return job.ownPlatform && await holdsVariant(nodeId, held, keyOf(job.platform)) !== true;
    };
    /**
     * The whole plan of an image given by its ID. Docker starts one variant for
     * it, so everything that can run it runs the same image, evaluated once.
     */
    const imageIdEntries = async (ref: string): Promise<CandidatePlanEntry[]> => {
        const held = heldById.get(ref);
        if (!held) return [{ kind: 'installed', why: 'not_pulled', unproven: IMAGE_ID_NOT_HELD }];
        if (isMismatch(ref)) return [{ kind: 'installed', why: 'not_pulled', unproven: IMAGE_ID_MISMATCH }];
        const evaluated: CandidatePlanEntry = { kind: 'installed', why: 'not_pulled' };
        // Without an answer from Docker the scan fails, and says so.
        if (!held.id) return [evaluated];
        const users = starting.filter((service) => service.image === ref);
        const ofJobs = jobs.filter((job) => job.image === ref);
        let runs = hookRefs.has(ref) || ofJobs.length > 0;
        const named = users.length > 0 ? users.map(({ platform }) => platform) : runs ? [] : [platforms.fallback];
        const refused = new Map<string, CandidatePlanEntry>();
        for (const platform of new Set(named)) {
            const effective = effectiveServicePlatform(platform, nodePlatform);
            if (!effective.ok) {
                refused.set(effective.reason, { ...evaluated, unproven: effective.reason });
                continue;
            }
            const label = platform && effective.platform ? platformKey(effective.platform) : null;
            const starts = !label || (held.platform
                ? platformCacheKey(startedVariant(held, label)) === held.platform
                : !held.severalVariants);
            if (starts) runs = true;
            else refused.set(label, { ...evaluated, platform: label, unproven: IMAGE_ID_OTHER_PLATFORM });
        }
        if ((await Promise.all(ofJobs.map((job) => pullsForJob(job, held)))).includes(true)) {
            refused.set(IMAGE_ID_JOB_PULLS, { ...evaluated, unproven: IMAGE_ID_JOB_PULLS });
        }
        return [...(runs ? [evaluated] : []), ...refused.values()];
    };

    const onlyJobs = new Set<string>();
    for (const ref of imageRefs) {
        if (isImageId(ref)) {
            plan.set(ref, await imageIdEntries(ref));
            continue;
        }
        if (mode === 'installed') {
            plan.set(ref, await installedEntries(ref, 'not_pulled'));
            continue;
        }
        if (!services) {
            if (modelServices === null) {
                // The caller supplied references without a model (Blueprint
                // preflight, GitOps acceptance): there is no plain `up` boundary
                // to fetch them, so each is resolved as the caller asked.
                plan.set(ref, await resolvedEntries(ref));
                continue;
            }
            if (mode === 'compose') {
                // The effective model did not render, so no reference can be
                // attributed to a service for a targeted pull, and one of them
                // may be the image Compose generates for a build-only service
                // (`<project>-<service>`). Pulling that name would either fail or
                // install an unrelated public image from the default registry.
                // Keep `up --pull never` instead and evaluate the installed image;
                // a build may still fetch its own base images, but Compose cannot
                // fetch a service image behind the gate.
                noPullOnUp = true;
                plan.set(ref, await installedEntries(ref, 'not_pulled'));
                continue;
            }
            // Registry mode: the update's own `compose pull` fetches these, and
            // the model cannot say which one it skips. Resolve each as a
            // candidate so nothing the pull fetches runs unevaluated.
            plan.set(ref, await resolvedEntries(ref));
            continue;
        }
        const declared = services.filter((spec) => spec.declaredImage === ref);
        if (declared.length === 0) {
            // A build-only service declares no image; Compose names the image it
            // builds `<project>-<service>` and `config --images` reports it. That
            // image does not exist until the build, so it is not a registry
            // candidate even though no service declares the reference.
            const generatedBuild = generatedBuildServiceFor(ref, services, projectName);
            if (generatedBuild) {
                plan.set(ref, await installedEntries(ref, 'build', generatedBuild));
                continue;
            }
            // Any other reference came from Compose's own image list, so it is an
            // image this operation can install. Resolve it rather than assume
            // otherwise.
            // The job step below decides for an image only jobs run, unless the pull
            // of the deploy replaces it. An update has no such pull, an image named
            // by digest stays the same, and a store that keeps every variant can
            // get another one beside the variant Docker picks.
            const onlyJob = !hookRefs.has(ref) && jobs.some((job) => job.image === ref);
            const left = onlyJob && (registryMode || classifyReferenceKind(ref) === 'digest_pinned');
            const resolved = left ? [] : await resolvedEntries(ref);
            const held = onlyJob && !left ? await heldImage(nodeId, ref) : null;
            const adds = held?.severalVariants === true && keyOf(platformsFor(ref)[0]) !== keyOf(null) && resolved.every((entry) => entry.kind === 'candidate'
                && [held.id, ...held.digests].some((digest) => digest === entry.resolution.indexDigest || digest === entry.resolution.platformDigest));
            if (left || adds) onlyJobs.add(ref);
            if (adds) referencePulls.push({ ref, pullByReference: true, ...(platforms.fallback ? { platform: platforms.fallback } : {}) });
            plan.set(ref, adds ? [] : resolved);
            // Only the pull of its own service brings an image a hook names by
            // digest, and that service can be on the node already.
            if (!registryMode && hookRefs.has(ref) && !heldHookImages.get(ref)?.id && classifyReferenceKind(ref) === 'digest_pinned') {
                referencePulls.push({ ref, pullByReference: true, ...(platforms.fallback ? { platform: platforms.fallback } : {}) });
            }
            continue;
        }
        if (registryMode && declared.every((spec) => spec.hasBuild)) {
            // A registry update builds every build-backed service before its
            // pull, and `pull --ignore-buildable` skips them, so this image does
            // not come from the registry on that path. Recorded as installed.
            plan.set(ref, await installedEntries(ref, 'build'));
            continue;
        }
        // Both an update's `docker compose pull` and a plain `up` skip
        // `pull_policy: never`, even when the image is absent, so that service
        // never runs a registry image this gate could block on. `build` builds
        // instead of fetching. `missing` skips a present non-latest image in
        // both modes, while an explicit `pull` still refreshes a present
        // `latest` and treats interval policies as due. `up` uses the `missing`
        // default for a service with no policy and only refreshes an interval
        // policy once its window has elapsed. A service that also declares
        // `build:` is still fetched when its policy pulls or its image is
        // missing, because a successful pull runs the registry image instead of
        // the build; only `never` and `build` keep it on the build. An unknown
        // policy is treated as pulling (fail-closed).
        const runnable = registryMode ? declared.filter((spec) => !spec.hasBuild) : declared;
        if (runnable.length === 0) {
            plan.set(ref, [{ kind: 'installed', why: 'not_pulled' }]);
            continue;
        }
        const policies = runnable.map((spec) => normalizedPullPolicy(spec.pullPolicy));
        const isInterval = (policy: string): boolean =>
            pullPolicyRefreshAfterMs(policy) !== null || policy.startsWith('every_');
        // An interval policy that is not due now can become due while the scan
        // and deploy preparation run. The deploy must then keep `up` from
        // fetching the image the gate did not evaluate as a candidate.
        if (!registryMode && policies.some(isInterval)) noPullOnUp = true;
        // Only ask the daemon when the answer changes the decision. `always`
        // and `refresh` always fetch, and `never` and `build` never do, so none
        // of them needs the local copy.
        const needsPresence = (policy: string): boolean => {
            if (policy === 'always' || policy === 'refresh' || policy === 'never' || policy === 'build') return false;
            if (registryMode) return policy === 'missing' || policy === 'if_not_present';
            return true;
        };
        // Compose resolves the index for each service's own platform, so a ref
        // shared by services with different overrides has more than one image to
        // prove. Presence is a per-platform fact too: a local copy of another
        // platform's child does not stop Compose from fetching this one, so a
        // present ref is not the same as a present image for the service.
        // Grouping uses the scanner's cache-key form: `linux/arm64/v8` and
        // `linux/arm64` are one child, so naming the default variant and naming
        // only the architecture must not plan or resolve it twice.
        const platformGroupKey = (platform: { os: string; architecture: string; variant?: string }): string => {
            const label = platformKey(platform);
            return platformCacheKey(label) ?? label;
        };
        const byPlatform = new Map<string, {
            platform: { os: string; architecture: string; variant?: string } | null;
            /**
             * The most specific spelling in the group: an explicit default
             * variant (`linux/arm64/v8`) asks for exactly that child, while the
             * bare form accepts the default. Presence must satisfy every
             * service in the group, so the explicit spelling decides.
             */
            presencePlatform: { os: string; architecture: string; variant?: string } | null;
            invalid?: string;
            services: EffectiveServiceSpec[];
        }>();
        for (const spec of runnable) {
            const effective = effectiveServicePlatform(spec.platform, nodePlatform);
            const key = effective.ok
                ? (effective.platform ? platformGroupKey(effective.platform) : 'platform-unknown')
                : `invalid:${effective.reason}`;
            const group = byPlatform.get(key) ?? {
                platform: effective.ok ? effective.platform : null,
                presencePlatform: effective.ok ? effective.platform : null,
                ...(effective.ok ? {} : { invalid: effective.reason }),
                services: [],
            };
            if (effective.ok && effective.platform?.variant) {
                group.presencePlatform = effective.platform;
            }
            group.services.push(spec);
            byPlatform.set(key, group);
        }
        const presentByPlatform = new Map<string, boolean>();
        const presenceFor = async (
            key: string,
            group: {
                platform: { os: string; architecture: string; variant?: string } | null;
                presencePlatform?: { os: string; architecture: string; variant?: string } | null;
                invalid?: string;
                services: readonly EffectiveServiceSpec[];
            },
        ): Promise<boolean> => {
            const known = presentByPlatform.get(key);
            if (known !== undefined) return known;
            const platform = group.presencePlatform ?? group.platform;
            // An override this build cannot read is resolved as unresolved when
            // it pulls; presence is moot there and must not read as installed.
            const present = group.invalid || !platform
                ? false
                : await localImageExists(nodeId, ref, platform)
                    || (byDefault(group.services) && await holds(ref, keyOf(platforms.fallback)));
            presentByPlatform.set(key, present);
            return present;
        };
        let lastTagTime: number | null = null;
        let lastTagTimeRead = false;
        const lastTagTimeFor = async (): Promise<number | null> => {
            if (!lastTagTimeRead) {
                lastTagTime = await localImageLastTagTime(nodeId, ref);
                lastTagTimeRead = true;
            }
            return lastTagTime;
        };
        const entries: CandidatePlanEntry[] = [];
        // A ref can be shared by groups that pull at one platform and run the
        // installed image at another. Every service in a group that does not
        // pull is evaluated as the installed child it runs; dropping those
        // entries let a policy-blocked child run because another platform's
        // child was clean. The group's platform is kept when a service
        // declared it, because a multi-platform image store can hold more than
        // one child under one tag. The local-child entry is the service that
        // declared no override (or whose override cannot be read): no platform
        // is named, and the scanner reads the child the daemon holds.
        //
        // Entries are keyed by the child they read, not by the service that
        // reads it. A named platform and an implicit service can resolve to the
        // same child (the daemon holds the platform the sibling declared); two
        // entries there scanned the same image twice and the block dialog
        // reported "2 images" for one. The local child is read once per ref,
        // and an unreadable platform is kept as its own entry because it cannot
        // be proven the same as any named one.
        const installedChildren = new Map<string, string | null>();
        let localChildKey: string | null | undefined;
        const localChild = async (): Promise<string | null> => {
            if (localChildKey === undefined) {
                const label = await localImagePlatform(nodeId, ref);
                localChildKey = label ? platformCacheKey(label) : null;
            }
            return localChildKey;
        };
        const addInstalledChild = (childKey: string, label: string | null): void => {
            const existing = installedChildren.get(childKey);
            if (existing === undefined) {
                installedChildren.set(childKey, label);
                return;
            }
            // The same child: a named platform says more about it than the
            // implicit entry, so keep that label for the evidence and dialog.
            if (existing === null && label !== null) installedChildren.set(childKey, label);
        };
        const declaresPlatform = (spec: EffectiveServiceSpec): boolean =>
            typeof spec.platform === 'string' && spec.platform.trim() !== '';
        /**
         * Add the installed entries for services in `group` that will not be
         * replaced by a pull. A service with a platform, its own or the
         * project's, runs that child; a service with none runs whatever child
         * the daemon holds. One whose platform cannot be read proves nothing.
         */
        const addInstalledEntries = async (
            group: { platform: { os: string; architecture: string; variant?: string } | null; invalid?: string },
            services: readonly EffectiveServiceSpec[],
        ): Promise<void> => {
            if (services.length === 0) return;
            if (group.invalid) {
                entries.push({ kind: 'installed', why: 'not_pulled', unproven: group.invalid });
                return;
            }
            // A build replaces the held image, so a default variant the node lacks is not evaluated.
            const rebuilt = byDefault(services) && services.every((spec) => spec.hasBuild && normalizedPullPolicy(spec.pullPolicy) === 'build')
                && !(group.platform && await holds(ref, platformCacheKey(platformKey(group.platform))));
            if (group.platform && !rebuilt && services.some(declaresPlatform)) {
                // The pull of a hook or another service can still replace the held variant.
                const stays = !hookRefs.has(ref) && declared.every((spec) => ['never', 'build'].includes(normalizedPullPolicy(spec.pullPolicy)));
                const platform = stays ? await heldVariantFor(ref, platformKey(group.platform)) : platformKey(group.platform);
                addInstalledChild(platformCacheKey(platform) ?? platform, platform);
            }
            if (!group.platform || rebuilt || services.some((spec) => !declaresPlatform(spec))) {
                addInstalledChild((await localChild()) ?? '', null);
            }
        };
        // `up` counts an image as absent when it lacks the platform any service
        // names, and then fetches it for each service that pulls a missing image.
        // A pull for a service that names none also moves the tag for the others.
        const heldForEachPlatform = async (): Promise<boolean> => (await Promise.all([...byPlatform]
            .filter(([, group]) => !group.invalid && group.services.some((spec) =>
                declaresPlatform(spec) || !['never', 'build'].includes(normalizedPullPolicy(spec.pullPolicy))))
            .map(([key, group]) => presenceFor(key, group)))).every(Boolean);
        // An image store that holds one variant per tag keeps the last pull. A
        // service that names no platform starts whichever that is, so the
        // variant of the node comes first and the ones services name after it.
        const nodeKey = nodePlatform ? platformGroupKey(nodePlatform) : 'platform-unknown';
        const pulls: ReferencePull[] = [];
        let composePulls = false;
        // `compose pull` for a missing image looks for the tag alone when only the
        // default platform names the variant, so a held one of another platform stops it.
        let composeSkips = false;
        for (const [key, group] of byPlatform) {
            const addPull = (pull: ReferencePull) => (key === nodeKey ? pulls.unshift(pull) : pulls.push(pull));
            const needsLocalCopy = group.services.some(
                (spec) => needsPresence(normalizedPullPolicy(spec.pullPolicy)),
            );
            const present = needsLocalCopy && await presenceFor(key, group) && (registryMode || await heldForEachPlatform());
            // The tag time is per reference, not per platform, so one read
            // serves every group that has a present image and an interval.
            const intervalTagTime = !registryMode && present
                && group.services.some((spec) => isInterval(normalizedPullPolicy(spec.pullPolicy)))
                ? await lastTagTimeFor()
                : null;
            const pullsFor = (spec: EffectiveServiceSpec): boolean => {
                const policy = normalizedPullPolicy(spec.pullPolicy);
                if (policy === 'never' || policy === 'build') return false;
                if (registryMode) {
                    if (spec.hasBuild) return false;
                    if (policy === '') return true;
                    if (policy === 'always') return true;
                    if (policy === 'missing' || policy === 'if_not_present') {
                        return !present || isLatestImageTag(ref);
                    }
                    return true;
                }
                if (policy === '') return !present;
                if (policy === 'always') return true;
                if (policy === 'missing' || policy === 'if_not_present') return !present;
                if (isInterval(policy)) return !present || pullPolicyRefreshDue(policy, intervalTagTime);
                return true;
            };
            const pulling = group.services.filter(pullsFor);
            if (pulling.length === 0) {
                await addInstalledEntries(group, group.services);
                continue;
            }
            const pullingSet = new Set(pulling);
            const notPulling = group.services.filter((spec) => !pullingSet.has(spec));
            if (group.invalid) {
                // Nothing can be pulled through an unreadable platform, and
                // the entry stands for the non-pulling siblings too.
                entries.push(invalidPlatformEntry(ref, group.invalid));
                continue;
            }
            const entry = await resolveEntry(ref, pulling.map((spec) => spec.name), group.platform);
            if (entry.kind !== 'unresolved' && pulling.every((spec) => pulledByReference.has(spec.name))) {
                addPull({
                    ref, pullByReference: true,
                    ...(group.platform && pulling.some(declaresPlatform) ? { platform: platformKey(group.platform) } : {}),
                });
            } else if (entry.kind !== 'unresolved' && !registryMode) {
                composePulls = true;
                composeSkips ||= byDefault(group.services)
                    && pulling.every((spec) => ['missing', 'if_not_present'].includes(normalizedPullPolicy(spec.pullPolicy)));
                addPull({ ref, pullByReference: true, ...(group.platform ? { platform: platformKey(group.platform) } : {}) });
            }
            // A resolution failure still belongs to the platform it was asked
            // for, so the record can name the variant the gate could not prove.
            // An installed result (a digest pin) keeps the group platform too:
            // a pin can name a multi-arch index, and each group runs its own
            // child.
            // A candidate keeps it only when it was named, for the pull that follows.
            const withPlatform: CandidatePlanEntry = group.platform
                && (entry.kind === 'installed' || (entry.kind === 'candidate' && pulling.some(declaresPlatform)))
                ? { ...entry, platform: platformKey(group.platform) }
                : entry;
            if (withPlatform.kind === 'unresolved') {
                // The pull will not happen, so nothing replaces the tag: the
                // non-pulling siblings still run their old local child, and so does
                // a service that only pulls because another one lacks its variant.
                const ownHeld = !registryMode && needsLocalCopy && !present && await presenceFor(key, group);
                const tagTime = ownHeld && pulling.some((spec) => isInterval(normalizedPullPolicy(spec.pullPolicy))) ? await lastTagTimeFor() : null;
                await addInstalledEntries(group, [...notPulling, ...(ownHeld ? pulling : []).filter((spec) => {
                    const policy = normalizedPullPolicy(spec.pullPolicy);
                    return ['', 'missing', 'if_not_present'].includes(policy) || (isInterval(policy) && !pullPolicyRefreshDue(policy, tagTime));
                })]);
            }
            entries.push(withPlatform.kind === 'unresolved'
                ? {
                    ...withPlatform,
                    platform: group.platform ? platformKey(group.platform) : null,
                }
                : withPlatform);
        }
        if (!composePulls) referencePulls.push(...pulls);
        else if (pulls.length > 1 || composeSkips) pullsPerPlatform.push(...pulls);
        // A service in a group that does not pull is evaluated as the
        // installed child it runs: the named platform for a service that
        // declared one, and the local image's own child for a service that
        // declared none (or whose override cannot be read). When a group pulls
        // and the pull succeeds, its remaining services run the pulled child;
        // when the resolution fails and nothing is pulled, their installed
        // child is added here too.
        if (entries.length === 0 && installedChildren.size === 0) {
            plan.set(ref, [{ kind: 'installed', why: 'not_pulled' }]);
        } else {
            for (const label of installedChildren.values()) {
                entries.push({
                    kind: 'installed',
                    why: 'not_pulled',
                    ...(label ? { platform: label } : {}),
                });
            }
            plan.set(ref, entries);
        }
    }
    if (mode === 'installed') return { plan, pullServices, noPullOnUp, hookImages, referencePulls, imageIds };
    // A hook can pull the image it shares with a service, with the pull policy
    // of its own service. The held image is evaluated here when nothing replaces
    // it, so a refusal comes before any pull. One that is replaced is evaluated
    // once the new image is there.
    const { plainUp, upPulls } = deployPulls(
        [...plan.values()].flat().filter((entry) => entry.kind === 'candidate').length,
        noPullOnUp,
        services?.some(pullFails) === true,
    );
    if (!plainUp) referencePulls.push(...pullsPerPlatform);
    // When `up` pulls nothing either, an image whose lookup failed stays the held one.
    if (!upPulls && !registryMode) for (const [ref, entries] of plan) {
        if (hookRefs.has(ref) || !entries.some((entry) => entry.kind === 'unresolved') || entries.some((entry) => entry.kind === 'candidate')) continue;
        for (const entry of entries) {
            if (entry.kind === 'installed' && entry.platform) entry.platform = await heldVariantFor(ref, entry.platform);
        }
    }
    for (const ref of hookRefs) {
        if (isImageId(ref)) continue;
        const entries = plan.get(ref);
        const declared = services?.filter((spec) => spec.declaredImage === ref) ?? [];
        const owners = services?.filter((spec) => spec.hookImages?.includes(ref)) ?? [];
        if (!entries || declared.length === 0 || owners.length === 0) continue;
        const held = heldHookImages.get(ref) ?? null;
        // Compose also counts an image as absent when it lacks the variant of a service.
        const variants = await Promise.all(declared.filter((spec) => spec.platform)
            .map((spec) => holdsVariant(nodeId, held, keyOf(spec.platform ?? null))));
        const absent = !held?.id || variants.some((holds) => holds !== true);
        const pulls = (spec: EffectiveServiceSpec): boolean => {
            // The deploy pulls the own image of a service by reference when `compose pull` cannot pull its hook.
            if (!plainUp && spec.declaredImage === ref && referencePulls.some((pull) =>
                pull.ref === ref && keyOf(pull.platform ?? null) === keyOf(spec.platform ?? null))) return true;
            const policy = normalizedPullPolicy(spec.pullPolicy);
            const explicit = registryMode || (!plainUp && pullServices.has(spec.name));
            if (policy === 'never' || (!explicit && !upPulls)) return false;
            if (policy === '') return explicit || absent;
            if (policy === 'missing' || policy === 'if_not_present') return absent || (explicit && isLatestImageTag(ref));
            return policy !== 'build' || absent;
        };
        const builds = declared.some((spec) =>
            spec.hasBuild && (registryMode || normalizedPullPolicy(spec.pullPolicy) === 'build'));
        const replacedByService = builds || declared.some(pulls);
        if (!replacedByService && !owners.some(pulls)) {
            // The hook starts the variant Docker picks, which can be another one than its services run.
            const covers = (platform: string | null | undefined) => entries.some((entry) => entry.kind === 'installed'
                && (entry.platform ? platformCacheKey(entry.platform) : held?.platform) === platform);
            if (held?.id && !covers(held.platform)) entries.push({ kind: 'installed', why: 'not_pulled' });
            for (const { platform } of held?.id ? declared : []) {
                const named = platform ? keyOf(platform) : null;
                if (named && !covers(named)) entries.push({ kind: 'installed', why: 'not_pulled', platform: named });
            }
            continue;
        }
        const fallback = effectiveServicePlatform(platforms.fallback, nodePlatform);
        // A dry run has no pull after which the new image is evaluated, so it
        // evaluates what the hook would pull, unless a build provides the image.
        const previewsPull = preview && !builds && !entries.some((entry) => entry.kind === 'candidate');
        const next = ((!replacedByService && held?.id) || previewsPull) && fallback.ok
            ? await resolveCandidateImage(nodeId, ref, fallback.platform)
            : null;
        const pulled = fallback.ok && fallback.platform ? platformKey(fallback.platform) : null;
        // A pull of the image the node holds changes at most the variant Docker
        // picks, and so does every pull of an image named by digest. A service
        // of another platform changes it when its pull brings the variant of the
        // node, or replaces the only one the store can hold.
        const pinned = classifyReferenceKind(ref) === 'digest_pinned';
        const pickChanges = declared.some((spec) => spec.platform && pulls(spec) && keyOf(spec.platform) !== held?.platform
            && (!held?.severalVariants || keyOf(spec.platform) === keyOf(null)));
        const fetched = [next, ...entries.map((entry) => (entry.kind === 'candidate' ? entry.resolution : null))]
            .flatMap((resolution) => (resolution?.kind === 'candidate' ? [resolution] : []));
        const sameImage = pinned || ((held?.severalVariants || !pickChanges) && fetched.length > 0 && fetched.every(({ indexDigest, platformDigest }) =>
            [held?.id, ...held?.digests ?? []].some((digest) => digest === indexDigest || digest === platformDigest)));
        const samePick = sameImage && (!held?.id || (pulled !== null && held.platform === platformCacheKey(pulled))
            || (held.severalVariants === true && held.platform === keyOf(null)));
        const ownersPull = owners.some((spec) => normalizedPullPolicy(spec.pullPolicy) !== 'never');
        // Without an answer from the registry, a job can pull again what the node holds now.
        const restoring = jobs.find((job) => job.image === ref && normalizedPullPolicy(job.pullPolicy) !== 'never' && keyOf(job.platform) === held?.platform);
        const asked = effectiveServicePlatform(restoring?.platform ?? null, nodePlatform);
        const jobCanRestore = held !== null && restoring !== undefined && (entries.some((entry) => entry.kind === 'unresolved')
            || (asked.ok && (await resolveCandidateImage(nodeId, ref, asked.platform)).kind === 'unresolved'));
        const kept = entries.filter((entry) => !ownersPull || entry.kind !== 'installed' || entry.unproven
            || samePick || (sameImage && entry.platform) || (jobCanRestore && (!entry.platform || platformCacheKey(entry.platform) === held?.platform)));
        // The held image is no evidence for what a pull of another one brings.
        const judges = (key: string) => kept.some((entry) => (entry.kind === 'candidate'
            ? platformCacheKey(entry.resolution.platform) === platformCacheKey(key)
            : entry.kind === 'installed' && sameImage && platformCacheKey(entry.platform ?? held?.platform ?? key) === platformCacheKey(key)));
        // The variant the hook starts stays the held one, also when only services of another platform run the image.
        if (samePick && !pickChanges && held?.id && held.platform && !judges(held.platform)) kept.push({ kind: 'installed', why: 'not_pulled' });
        if (preview && !samePick && next?.kind === 'candidate') {
            kept.push({ kind: 'candidate', resolution: next, services: [] });
        }
        // A dry run has no check after the pull, so it also evaluates each variant a service names.
        if (preview && !builds) for (const spec of declared) {
            const named = effectiveServicePlatform(spec.platform ?? null, nodePlatform);
            if (!spec.platform || !named.ok || !named.platform || judges(platformKey(named.platform))) continue;
            const variant = await resolveCandidateImage(nodeId, ref, named.platform);
            if (variant.kind === 'candidate') kept.push({ kind: 'candidate', resolution: variant, services: [] });
        }
        if (preview && pinned && !replacedByService && pulled && !judges(pulled)) {
            kept.push({ kind: 'installed', why: 'digest_pinned', platform: pulled });
        }
        // With no registry image to evaluate, a dry run answers for the one the
        // node holds, and has no evidence when there is none.
        if (preview && !kept.some((entry) => entry.kind === 'candidate' || entry.kind === 'installed')) {
            kept.push({ kind: 'installed', why: 'not_pulled' });
        }
        plan.set(ref, kept);
    }
    // `up` pulls for a job after everything else, so what a job starts depends on
    // what the node holds by then: the check before `up` asks. It is evaluated
    // here already when nothing can change it, and for a dry run as things are.
    const ofJobs = new Set(jobs.map((job) => job.image).filter((ref) => plan.has(ref) && !isImageId(ref)));
    for (const ref of ofJobs) {
        const entries = plan.get(ref) ?? [];
        if (entries.some((entry) => entry.kind === 'unresolved')) continue;
        const undecided = onlyJobs.has(ref);
        const held = await heldImage(nodeId, ref);
        const builds = services?.some((spec) =>
            spec.declaredImage === ref && spec.hasBuild && normalizedPullPolicy(spec.pullPolicy) === 'build') === true;
        const judged = (kind: 'candidate' | 'installed', key: string | null): boolean => entries.some((entry) => {
            if (entry.kind !== kind) return false;
            const platform = entry.kind === 'candidate' ? entry.resolution.platform : entry.platform;
            return (platform ? platformCacheKey(platform) : held?.platform) === key;
        });
        const ofRef = jobs.filter(({ image }) => image === ref);
        const certain = (job: ProjectJob): boolean => ['always', 'refresh'].includes(normalizedPullPolicy(job.pullPolicy))
            && (keyOf(job.platform) === keyOf(null) || held?.severalVariants === false);
        const decidesNow = (job: ProjectJob): boolean => preview || undecided || certain(job);
        const images = ofRef.some(decidesNow) ? await jobImages(nodeId, ofRef, held) : [];
        for (const [index, starts] of images.entries()) {
            const job = ofRef[index];
            if (!decidesNow(job)) continue;
            const key = keyOf(job.platform);
            // The job can pull again what a service runs from the node.
            const again = starts.pulled !== null && judged('installed', key)
                && [held?.id, ...held?.digests ?? []].some((digest) => digest && starts.pulled?.digests.includes(digest));
            // An update pulls an image only jobs run for them alone, and a dry run has no
            // later check, so an answer the registry does not give counts here already.
            const unanswered = starts.unanswered !== undefined && (preview || (undecided && registryMode));
            if ((starts.pulled || unanswered) && !again && !judged('candidate', key)) {
                const effective = effectiveServicePlatform(job.platform, nodePlatform);
                const entry = effective.ok ? await resolveEntry(ref, [], effective.platform) : invalidPlatformEntry(ref, effective.reason);
                const platform = effective.ok && effective.platform ? { platform: platformKey(effective.platform) } : {};
                if (entry.kind === 'candidate') entries.push({ ...entry, ...platform, forJob: true });
                else if (entry.kind === 'installed' || undecided || unanswered || !effective.ok) entries.push({ ...entry, ...platform });
            }
            const replaced = preview && (builds || entries.some((entry) => entry.kind === 'candidate'));
            if (starts.held && !replaced && !judged('installed', held?.platform ?? null)) entries.push({ kind: 'installed', why: 'not_pulled' });
        }
        plan.set(ref, entries);
    }
    for (const ref of new Set([...hookRefs, ...ofJobs])) {
        // An ID the plan holds is confirmed through `imageIds`.
        if (isImageId(ref) && plan.has(ref)) continue;
        const hook = hookRefs.has(ref);
        const held = hook ? heldHookImages.get(ref) ?? null : await heldImage(nodeId, ref);
        const variants = starting.filter((service) => service.image === ref).flatMap(({ platform }): Array<string | null> => {
            const effective = effectiveServicePlatform(platform, nodePlatform);
            if (!effective.ok) return [];
            return [platform && effective.platform ? platformKey(effective.platform) : null];
        });
        hookImages.push({
            ref,
            variants: hook ? [...new Set([...variants, null])] : [],
            jobs: jobs.filter((job) => job.image === ref),
            decided: (plan.get(ref) ?? []).flatMap((entry) => {
                if (entry.kind === 'unresolved' || (entry.kind === 'installed' && entry.unproven)) return [];
                const digests = entry.kind === 'candidate'
                    ? [entry.resolution.indexDigest, entry.resolution.platformDigest]
                    : [held?.id, ref.split('@')[1]].filter((digest) => typeof digest === 'string');
                const label = entry.kind === 'candidate' ? entry.resolution.platform : entry.platform;
                return [{ digests, platform: label ? platformCacheKey(label) : held?.platform ?? null }];
            }),
            ...(unpullable(ref) && services?.some((spec) => spec.hookImages?.includes(ref) && pullFails(spec)) ? { unpullable: true } : {}),
        });
    }
    return { plan, pullServices, noPullOnUp, hookImages, referencePulls, imageIds };
}

interface ImageRiskEvaluation {
    /** Policy inputs that matched for this image. Those also listed in `unverified` were assumed or matched only provisionally. */
    reasons: PolicyBlockReason[];
    /** Highest non-suppressed severity; UNKNOWN means no severity remains. */
    severity: VulnSeverity;
    criticalCount: number;
    highCount: number;
    kevCount: number;
    fixableCount: number;
    /** CVE IDs suppressed for this image; only populated when honoring suppressions. */
    suppressedCves: string[];
    /** True when the same inputs would have matched if suppressions were ignored. */
    rawWouldBlock: boolean;
    /**
     * Set when the per-finding detail rows could not be trusted, which is the
     * `partial` evidence state. Severity still gates from the aggregate counts;
     * KEV and fixability cannot be read from aggregates, so the reason is
     * recorded rather than left invisible.
     */
    partialEvidenceReason?: string;
    /**
     * Log-only: the reasons in `reasons` that were not established on verified
     * evidence, and why. KEV/fixable are assumed because the detail rows could
     * not be trusted. `severity` is listed only when suppressions are honored and
     * some stored suppression may dismiss a finding on this image (assumed when the
     * suppressions could not be read): it matched on the raw aggregate, and that
     * suppression, which might lift it, could not be applied without the rows.
     * Never reaches the API: the violation keeps the plain `reasons`.
     */
    unverified?: { reasons: PolicyBlockReason[]; cause: string };
}

/**
 * The `partial` record's reason for an image whose finding rows could not be
 * trusted. Says what the gate actually did for this policy: it treats the
 * known-exploited and fixability inputs the policy enables as risky, and when it
 * enables neither, only the suppressions it could not apply are affected.
 */
function partialFindingsReason(what: string, inputs: PolicyRiskInputs): string {
    const enabled = [
        inputs.blockOnKev ? 'known-exploited' : null,
        inputs.blockOnFixable ? 'fixability' : null,
    ].filter((x): x is string => x !== null);
    if (enabled.length === 0) return `${what}, so suppressions could not be applied to every finding`;
    const verb = enabled.length > 1 ? 'were' : 'was';
    return `${what}, so ${enabled.join(' and ')} ${verb} treated as risky`;
}

/** Why `aggregateFallback` could not rely on the stored evidence: KEV/fixability, and suppressions when honored. */
const EVIDENCE_READ_FAILED = 'stored scan evidence could not be read';
const detailRowsTruncated = (stored: number, total: number): string =>
    `stored detail rows (${stored}) do not match the scan total (${total})`;

/**
 * Free text on a block line (an image reference, a scan or policy-evaluation
 * error) made safe for a single log line. Runs of line breaks and tabs become one
 * space and the ends are trimmed, so multi-line scanner output keeps its fields
 * apart (deleting them would fuse the image tag with the timestamp that follows
 * it). Credentials are redacted with any other control character still in place,
 * so one inside a credential cannot split it past the redaction. Those characters
 * then become spaces and the text is redacted again, for a credential that only
 * matches once a control character no longer separates its keyword from its value.
 */
function logEntry(text: string): string {
    const redacted = redactSensitiveText(text.replace(/[\t\n\v\f\r]+/g, ' ').trim());
    return sanitizeForLog(redactSensitiveText(redacted.replace(/[\x00-\x1F\x7F]+/g, ' ')));
}

/**
 * What one image's unverified-evidence entry says. KEV/fixable read "not
 * verified, <cause>"; a severity match made while honored suppressions could not
 * be applied reads "matched before suppressions could be applied"; a severity
 * match on verified evidence reads "matched". Parts are joined with "; ", and
 * the cause follows the first part that names an unverified input:
 * `<kev/fixable> not verified, <cause>[; <severity part>]` or
 * `<severity> matched before suppressions could be applied, <cause>`.
 */
function describeUnverified(
    violation: PolicyViolation,
    { reasons: unverified, cause }: NonNullable<ImageRiskEvaluation['unverified']>,
): string {
    const assumed = unverified.filter((r) => r !== 'severity');
    const parts: string[] = [];
    if (assumed.length > 0) parts.push(`${assumed.map(describeReason).join(', ')} not verified, ${cause}`);
    if (unverified.includes('severity')) {
        parts.push(`${describeReason('severity')} matched before suppressions could be applied${assumed.length > 0 ? '' : `, ${cause}`}`);
    } else if (violation.reasons.includes('severity')) {
        parts.push(`${describeReason('severity')} matched`);
    }
    return parts.join('; ');
}

interface SuppressionPass {
    imageRef: string;
    cves: string[];
}

/**
 * Aggregate-only evaluation. Two roles: the cheap fast path for a severity-only
 * policy that does not need detail rows (`failClosedCause=null`), and the fallback
 * when the detail rows cannot be trusted. The raw severity always gates, because
 * the stored aggregate counts still give it. KEV/fixability cannot be read from
 * aggregates: when `failClosedCause` is set the active KEV/fixable inputs block
 * anyway, because their absence cannot be proven without the details. When
 * suppressions are honored and may apply (`suppressionsMayApply`) they cannot be
 * applied without the rows either, so the post-suppression severity is unknown
 * and a raw severity match is recorded as unverified. The caller decides
 * `suppressionsMayApply`: per image from the stored suppressions on the truncated
 * path, and plain `honorSuppressions` when the read itself failed. The cause is carried in
 * `unverified` so the block log can name it.
 */
function aggregateFallback(
    inputs: PolicyRiskInputs,
    rawSeverity: VulnSeverity,
    scan: PreflightScan,
    failClosedCause: string | null,
    suppressionsMayApply: boolean,
): ImageRiskEvaluation {
    const reasons: PolicyBlockReason[] = [];
    const unverified: PolicyBlockReason[] = [];
    if (inputs.blockOnSeverity && isSeverityAtLeast(rawSeverity, inputs.maxSeverity)) {
        reasons.push('severity');
        if (failClosedCause && suppressionsMayApply) unverified.push('severity');
    }
    if (failClosedCause && inputs.blockOnKev) unverified.push('kev');
    if (failClosedCause && inputs.blockOnFixable) unverified.push('fixable');
    reasons.push(...unverified.filter((r) => r !== 'severity'));
    return {
        reasons,
        severity: rawSeverity,
        criticalCount: scan.critical_count,
        highCount: scan.high_count,
        kevCount: 0,
        fixableCount: 0,
        suppressedCves: [],
        rawWouldBlock: reasons.length > 0,
        ...(failClosedCause && unverified.length > 0 ? { unverified: { reasons: unverified, cause: failClosedCause } } : {}),
    };
}

/**
 * Resolve which of a policy's risk inputs (severity, KEV, fixability) an image
 * matches. A severity-only policy that is not honoring suppressions keeps the
 * cheap aggregate path (historical behavior). Any KEV/fixable input, or honoring
 * suppressions, requires the per-finding detail rows: KEV/fixability cannot be
 * read from the aggregate counts, so the details are loaded regardless of the
 * honor flag. KEV/fixable are evaluated over the non-suppressed set only.
 */
function evaluateImageRisk(
    scan: PreflightScan,
    /** The name of the image in the log. */
    shownName: string,
    /** Every reference the image is known by. */
    imageRefs: readonly string[],
    policy: ScanPolicy,
    honorSuppressions: boolean,
): ImageRiskEvaluation {
    const inputs = policyInputs(policy);
    const rawSeverity = scan.highest_severity ?? 'UNKNOWN';
    const needsDetails = inputs.blockOnKev || inputs.blockOnFixable || honorSuppressions;
    if (!needsDetails) {
        return aggregateFallback(inputs, rawSeverity, scan, null, false);
    }

    const db = DatabaseService.getInstance();
    let findings: VulnerabilityDetail[];
    let suppressions;
    try {
        findings = db.getAllVulnerabilityDetails(scan.id);
        suppressions = db.getCveSuppressions();
    } catch (err) {
        // Detail read failed: severity still gates from the aggregate (without
        // applying suppressions), but KEV/fixability are unknowable. Fail closed
        // on them, consistent with the truncated-details path below: a policy
        // that explicitly opted into a KEV/fixable gate must not silently degrade
        // to "allow" on a transient read error. The admin bypass path stays
        // available.
        console.error('[Policy] Detail read failed for %s; gating severity on aggregate, failing closed on KEV/fixable:', sanitizeForLog(shownName), sanitizeForLog(getErrorMessage(err, 'db read failed')));
        return {
            ...aggregateFallback(inputs, rawSeverity, scan, EVIDENCE_READ_FAILED, honorSuppressions),
            partialEvidenceReason: partialFindingsReason('The scan findings could not be read', inputs),
        };
    }

    // The stored detail rows must reproduce the scan's full finding set before
    // KEV/fixability can be trusted. A cache-hit preflight scan keeps the
    // complete aggregate counts but copies only the first N detail rows. When the
    // counts disagree, gate severity on the raw aggregate (suppressions cannot be
    // applied to a partial set) and fail closed on any KEV/fixable input: absence
    // of a known-exploited or fixable finding cannot be proven from a truncated
    // set, so the unverifiable finding is treated as risky.
    if (findings.length !== scan.total_vulnerabilities) {
        if (scan.total_vulnerabilities > 0) {
            console.warn(
                '[Policy] Scan %d detail rows (%d) do not match its total (%d); gating severity on raw scan, failing closed on KEV/fixable',
                scan.id, findings.length, scan.total_vulnerabilities,
            );
        }
        // A match on the raw severity stands verified unless suppressions are
        // honored and some stored row could dismiss a finding on this image (a row
        // for another image, an expired one, or one with a non-dismissing status
        // never can). The missing detail rows might hold the findings that row
        // covers; with no such row the raw severity equals the post-suppression one.
        return {
            ...aggregateFallback(
                inputs, rawSeverity, scan,
                detailRowsTruncated(findings.length, scan.total_vulnerabilities),
                honorSuppressions && suppressions.some((s) => mayDismissOnImage(s, imageRefs)),
            ),
            partialEvidenceReason: partialFindingsReason('The stored findings do not cover every vulnerability in this scan', inputs),
        };
    }

    // KEV membership is the same for the full set and the non-suppressed subset,
    // so resolve intel once over every CVE and reuse it for both the effective
    // decision and the suppression-pass check below.
    const intel = inputs.blockOnKev ? db.getCveIntel(findings.map((f) => f.vulnerability_id)) : null;
    const isKev = (cveId: string): boolean => intel?.get(cveId)?.kev === true;

    const suppressedCves = new Set<string>();
    let evalSet: VulnerabilityDetail[];
    if (honorSuppressions) {
        evalSet = [];
        for (const f of applySuppressions(findings, imageRefs, suppressions)) {
            if (f.suppressed) { suppressedCves.add(f.vulnerability_id); continue; }
            evalSet.push(f);
        }
    } else {
        evalSet = findings;
    }

    const outcome = evaluatePolicyRisk(evalSet, isKev, inputs);
    // When honoring suppressions, "would have blocked on the raw set" detects a
    // pass that only succeeded because an accepted CVE was filtered out.
    const rawWouldBlock = honorSuppressions
        ? evaluatePolicyRisk(findings, isKev, inputs).reasons.length > 0
        : outcome.reasons.length > 0;
    return {
        reasons: outcome.reasons,
        severity: outcome.highestSeverity,
        criticalCount: outcome.criticalCount,
        highCount: outcome.highCount,
        kevCount: outcome.kevCount,
        fixableCount: outcome.fixableCount,
        suppressedCves: [...suppressedCves],
        rawWouldBlock,
    };
}

/**
 * The evidence half of an audit summary: the outcome, each record that was not
 * `current`, and the configured rules that acted. Empty for a clean pass,
 * so a row that has nothing to say about evidence reads exactly as it did before.
 *
 * Targets are image references taken from a compose file, so they are stripped of
 * control characters and credentials before they reach a row an operator reads.
 */
function describeEvidenceForAudit(evidence: EvidenceGateDecision | undefined): string {
    if (!evidence || isCleanEvidenceDecision(evidence)) return '';
    // Targets are compose-file text. Beyond control characters and credentials,
    // the characters this summary uses as delimiters are replaced so a hostile
    // `image:` value cannot forge a field, and the length is capped so one cannot
    // bloat the row.
    const clean = (value: string): string =>
        redactSensitiveText(sanitizeForLog(value)).replace(/[\s,=[\]]/g, '_').slice(0, 200);
    const unproven = evidence.records
        .filter((r) => r.state !== 'current')
        .map((r) => `${r.source}:${r.state}:${clean(r.target)}`);
    const rules = evidence.applications.map((a) => `${a.rule}${a.target ? `@${clean(a.target)}` : ''}`);
    return ` evidence_outcome=${evidence.outcome} unproven=[${unproven.join(',')}] rules=[${rules.join(',')}]`;
}

/**
 * Record an allowed decision whose evidence was not a clean pass.
 *
 * The gate's result is returned to its caller, but a caller that proceeds has no
 * reason to keep it, and the unattended ones (scheduler, auto-update, webhooks,
 * Git sources, rollback) have nowhere to put it. Without this row an operation
 * allowed on a failed scan or a missing scanner is indistinguishable afterwards
 * from one allowed on current, clean evidence. It names the actor and trigger
 * (the audit entry's username, method and path), the policy, and what the
 * evidence was and which configured rules acted, if any. It records the gate's
 * decision, written when the gate allows, not that the operation then completed.
 * Written here, once, so no caller has to remember to.
 *
 * A bypassed decision is not written again: its `policy.bypass` row already
 * names the exception and carries the same evidence clause.
 */
function recordAllowedEvidenceAudit(
    result: PolicyEnforcementResult,
    stackName: string,
    nodeId: number,
    opts: PolicyEnforcementOptions,
): void {
    if (opts.recordAllowedEvidence === false || result.bypassed) return;
    const { evidence, policy } = result;
    if (!result.ok || !policy) return;
    let summary = `policy.evidence_allowed stack="${stackName}" policy="${policy.name}"`;
    try {
        const clause = describeEvidenceForAudit(evidence);
        if (clause === '') return;
        summary += clause;
        DatabaseService.getInstance().insertAuditLog({
            timestamp: Date.now(),
            username: opts.actor,
            method: opts.auditMethod ?? 'POST',
            path: opts.auditPath ?? `/api/stacks/${stackName}/deploy`,
            status_code: 200,
            node_id: nodeId,
            ip_address: opts.ip ?? '',
            summary,
        });
    } catch (err) {
        // The summary is logged whole: if the row is lost, this line is the only
        // account of which unattended operation proceeded on what.
        console.error('[Policy] Failed to record evidence decision audit entry (%s):', sanitizeForLog(summary), err);
    }
}

/**
 * The single exit every public entry point funnels an allowed decision through:
 * the durable audit row, then the caller's in-request callback.
 */
function retainAllowedDecision(
    result: PolicyEnforcementResult,
    stackName: string,
    nodeId: number,
    opts: PolicyEnforcementOptions,
): PolicyEnforcementResult {
    recordAllowedEvidenceAudit(result, stackName, nodeId, opts);
    const { policyEvidence } = allowedPolicyEvidence(result);
    if (policyEvidence) {
        // The decision is already durable and the gate allowed: a callback that
        // throws must not turn that into a refused operation.
        try {
            opts.onAllowed?.(policyEvidence);
        } catch (err) {
            console.error('[Policy] onAllowed callback failed:', err);
        }
    }
    return result;
}

/**
 * Record an authorized bypass.
 *
 * Shared by every refusal this evaluator can return, because a bypass is the
 * same security-relevant event whichever branch refused: an admin chose to
 * proceed past a gate. Writing this inline at one branch and not another is how
 * the scanner-unavailable bypass came to leave no trace at all.
 */
function recordBypassAudit(
    stackName: string,
    nodeId: number,
    policy: ScanPolicy,
    images: string[],
    opts: PolicyEnforcementOptions,
    evidence?: EvidenceGateDecision,
): void {
    try {
        DatabaseService.getInstance().insertAuditLog({
            timestamp: Date.now(),
            username: opts.actor,
            method: opts.auditMethod ?? 'POST',
            path: opts.auditPath ?? `/api/stacks/${stackName}/deploy`,
            status_code: 200,
            node_id: nodeId,
            ip_address: opts.ip ?? '',
            summary: `policy.bypass stack="${stackName}" policy="${policy.name}" violations=${images.length} images=[${images.join(',')}]${describeEvidenceForAudit(evidence)}`,
        });
    } catch (err) {
        console.error('[Policy] Failed to record bypass audit entry:', err);
    }
}

/**
 * A deploy that would have been blocked on raw severity but proceeded because
 * suppressions dropped every image below the threshold is a security-relevant
 * event: record it so the suppression-driven pass is traceable in the audit log.
 */
function recordSuppressionPassAudit(
    stackName: string,
    nodeId: number,
    policy: ScanPolicy,
    passes: SuppressionPass[],
    opts: PolicyEnforcementOptions,
): void {
    const cves = [...new Set(passes.flatMap((p) => p.cves))];
    try {
        DatabaseService.getInstance().insertAuditLog({
            timestamp: Date.now(),
            username: opts.actor,
            method: opts.auditMethod ?? 'POST',
            path: opts.auditPath ?? `/api/stacks/${stackName}/deploy`,
            status_code: 200,
            node_id: nodeId,
            ip_address: opts.ip ?? '',
            summary: `policy.suppression_pass stack="${stackName}" policy="${policy.name}" images=[${passes.map((p) => p.imageRef).join(',')}] cves=[${cves.join(',')}]`,
        });
    } catch (err) {
        console.error('[Policy] Failed to record suppression-pass audit entry:', err);
    }
    console.warn(
        '[Policy] Deploy for "%s" allowed by suppressions: %d image(s) would have matched %s (policy "%s")',
        sanitizeForLog(stackName), passes.length, describePolicyInputs(policyInputs(policy)), sanitizeForLog(policy.name),
    );
}

export async function enforcePolicyPreDeploy(
    stackName: string,
    nodeId: number,
    opts: PolicyEnforcementOptions,
): Promise<PolicyEnforcementResult> {
    return retainAllowedDecision(await evaluatePreDeploy(stackName, nodeId, opts), stackName, nodeId, opts);
}

async function evaluatePreDeploy(
    stackName: string,
    nodeId: number,
    opts: PolicyEnforcementOptions,
): Promise<PolicyEnforcementResult> {
    const db = DatabaseService.getInstance();
    const policy = db.getMatchingPolicy(nodeId, stackName, FleetSyncService.getSelfIdentity());

    if (!policy || !policy.enabled || !policy.block_on_deploy) {
        return { ok: true, bypassed: false, policy: policy ?? undefined, violations: [] };
    }

    const svc = TrivyService.getInstance();
    if (!svc.isTrivyAvailable()) {
        return decideScannerUnavailable(policy, loadGateSettings().evidencePolicy, nodeId, stackName, opts);
    }

    const { overlayDir } = opts;
    const compose = ComposeService.getInstance(nodeId);
    let imageRefs: string[] = [];
    try {
        imageRefs = await compose.listStackImages(stackName, overlayDir ? null : opts.composeInvocation ?? null, overlayDir);
    } catch (err) {
        // An error about the decrypted copy can quote a value of it.
        const message = overlayDir ? WITHHELD_DECRYPTED_RENDER_OUTPUT : getErrorMessage(err, 'compose parse failed');
        console.error('[Policy] listStackImages failed for %s:', sanitizeForLog(stackName), sanitizeForLog(message));
        return {
            ok: false,
            bypassed: false,
            policy,
            violations: [{
                imageRef: '(compose parse error)',
                severity: 'UNKNOWN',
                criticalCount: 0,
                highCount: 0,
                kevCount: 0,
                fixableCount: 0,
                reasons: [],
                scanId: 0,
                error: `Compose file could not be parsed: ${message}`,
            }],
        };
    }

    const model = await candidateModelFor(nodeId, stackName, opts);
    if (!overlayDir) return evaluateImageRefs(stackName, nodeId, imageRefs, opts, policy, false, model);
    const platforms = compose.projectPlatforms(stackName, { overlayDir });
    return evaluateImageRefs(stackName, nodeId, imageRefs, {
        ...opts,
        projectPlatforms: () => platforms,
        imageNames: imageNamesByService(
            imageRefs, await platforms.catch(() => null), await plainTextImages(nodeId, stackName),
        ),
    }, policy, false, model);
}

/**
 * The images the stack folder names in plain text, whatever their profile. Its
 * encrypted files are still encrypted there, so a reference found here is one
 * the repository shows. Empty when the folder does not render: no image is then
 * known to be in plain text.
 */
async function plainTextImages(nodeId: number, stackName: string): Promise<Set<string>> {
    const model = await buildEffectiveServiceModel(nodeId, stackName, { allProfiles: true });
    if (!model.renderable) return new Set();
    return new Set([...model.jobImages ?? [], ...model.services.flatMap((spec) => [
        ...(spec.declaredImage ? [spec.declaredImage] : []),
        ...(spec.hookImages ?? []),
    ])]);
}

/**
 * The name of each reference that is not in `plain`: the services that run it,
 * in parentheses, which no image reference has. A name is used once, so two
 * images of the hooks of one service stay apart.
 */
function imageNamesByService(
    imageRefs: readonly string[],
    platforms: ProjectPlatforms | null,
    plain: ReadonlySet<string> = new Set(),
): Map<string, string> {
    const names = new Map<string, string>();
    const used = new Set<string>();
    for (const ref of imageRefs) {
        if (plain.has(ref) || names.has(ref)) continue;
        const own = (platforms?.services ?? []).filter((service) => service.image === ref);
        const users = own.length > 0 ? own : (platforms?.services ?? []).filter((service) => service.hooks.includes(ref));
        const base = users.length > 0
            ? `${own.length > 0 ? 'image' : 'hook image'} of service${users.length > 1 ? 's' : ''} ${users.map((service) => service.name).join(', ')}`
            : platforms?.jobs?.some((job) => job.image === ref) ? 'image of a job' : 'image of this project';
        let name = `(${base})`;
        for (let count = 2; used.has(name); count++) name = `(${base}, ${count})`;
        used.add(name);
        names.set(ref, name);
    }
    return names;
}

/**
 * The per-service model the candidate plan reads, or null when this gate call is
 * not in a pulling mode.
 *
 * A render failure is reported as an unrenderable model rather than thrown. A
 * registry update then resolves every reference as a candidate, the stricter
 * reading, because its own `compose pull` is what could fetch one. A plain `up`
 * cannot attribute any reference to a service, so it evaluates the installed
 * image and keeps `up --pull never` instead.
 */
async function candidateModelFor(
    nodeId: number,
    stackName: string,
    opts: PolicyEnforcementOptions,
): Promise<Awaited<ReturnType<typeof buildEffectiveServiceModel>> | null> {
    if ((opts.imageSource ?? 'installed') === 'installed') return null;
    return opts.overlayDir
        ? buildEffectiveServiceModel(nodeId, stackName, { stackDirOverride: opts.overlayDir })
        : buildEffectiveServiceModel(nodeId, stackName);
}

export async function enforcePolicyForImageRefs(
    stackName: string,
    nodeId: number,
    imageRefs: string[],
    opts: PolicyEnforcementOptions,
    matchedPolicy?: ScanPolicy,
    failClosedInvalidRefs = false,
    candidateModel: Awaited<ReturnType<typeof buildEffectiveServiceModel>> | null = null,
): Promise<PolicyEnforcementResult> {
    const result = await evaluateImageRefs(
        stackName, nodeId, imageRefs, opts, matchedPolicy, failClosedInvalidRefs, candidateModel,
    );
    return retainAllowedDecision(result, stackName, nodeId, opts);
}

/**
 * The gate for an operation that restores captured images: a rollback, or one
 * service put back on its previous image. Each image is judged as the platform
 * variant its service would run, accepted findings are matched against the
 * names it is proven to have run under, and one whose variant could not be
 * established is decided by the same setting as a scan that failed.
 */
export async function enforcePolicyForCapturedImages(
    stackName: string,
    nodeId: number,
    images: CapturedImageTarget[],
    opts: PolicyEnforcementOptions,
): Promise<PolicyEnforcementResult> {
    const result = await evaluateImageRefs(stackName, nodeId, [], opts, undefined, true, null, images);
    return retainAllowedDecision(result, stackName, nodeId, opts);
}

/** The name of a stored scan: with its stack, because the scans of a node are listed together. */
function storedImageName(shownAs: string, stackName: string): string {
    return `${shownAs.slice(0, -1)} in stack ${stackName})`;
}

/**
 * The gate for the services a rollback starts that its rollback point does not
 * hold: a profile an encrypted value activates is not in the files as they are
 * stored, so the point has no captured image for it. `readProject` reads the
 * decrypted copy the rollback runs. Such a service runs the image its files
 * name, as the node holds it. One with zero replicas does not start, so its image
 * decides nothing. A copy that cannot be read counts as a failed scan, because
 * the services it starts are then not known.
 */
export async function enforcePolicyForUncapturedServices(
    stackName: string,
    nodeId: number,
    captured: ReadonlySet<string>,
    readProject: () => Promise<ProjectPlatforms>,
    opts: PolicyEnforcementOptions,
): Promise<PolicyEnforcementResult> {
    const pass: PolicyEnforcementResult = { ok: true, bypassed: false, violations: [] };
    if (!judgesImages(nodeId, stackName)) return pass;
    const project = await runWithDecryptedComposeOutput({ stackName, nodeId }, readProject).catch(() => {
        // The error can quote a decrypted value.
        console.warn('[Policy] The services a rollback of %s starts could not be read', sanitizeForLog(stackName));
        return null;
    });
    const services = (project?.services ?? []).filter(({ name, zeroReplicas }) => !zeroReplicas && !captured.has(name))
        // This call covers the image of each service, also as the variant its own hook starts.
        .map((service) => ({ ...service, hooks: service.hooks.filter((ref) => ref === service.image) }));
    if (project && services.length === 0) return pass;
    const imageRefs = project ? [...new Set(services.map(({ image }) => image))] : [UNREAD_CANDIDATE];
    return enforcePolicyForImageRefs(stackName, nodeId, imageRefs, {
        ...opts,
        projectPlatforms: async () => ({ services, fallback: project?.fallback ?? null }),
        imageNames: project
            ? imageNamesByService(imageRefs, { services, fallback: null }, await plainTextImages(nodeId, stackName))
            : new Map([[UNREAD_CANDIDATE, '(images of this project)']]),
    });
}

/** Whether a blocking policy and a scanner judge the images of this stack. */
function judgesImages(nodeId: number, stackName: string): boolean {
    if (!TrivyService.getInstance().isTrivyAvailable()) return false;
    const policy = DatabaseService.getInstance().getMatchingPolicy(nodeId, stackName, FleetSyncService.getSelfIdentity());
    return Boolean(policy?.enabled && policy.block_on_deploy);
}

/** Why an evaluation that names an image by its service says no more about a failure. */
const LEFT_OUT_IMAGE_ERROR = 'the message is left out, because it can quote a decrypted value';

/**
 * Why a reference Sencho cannot read was not scanned, with what to do about it.
 * For a stack whose encrypted files run only from a decrypted copy, that is to
 * deploy it from Git, not to change the reference.
 */
async function unreadableReferenceReason(stackName: string, nodeId: number, fromGit: boolean, decrypted: boolean): Promise<string> {
    const refusal = fromGit && !decrypted
        ? await ComposeService.getInstance(nodeId).directRunRefusal(stackName)
        : null;
    return `${UNREADABLE_IMAGE_REFERENCE} ${refusal
        ?? 'Check the image and the variables it uses in the Compose files.'}`;
}

/**
 * The evaluator every public entry point and the candidate path share. It does
 * not write the allowed-evidence audit row: a candidate is not an operation, its
 * decision is persisted with the generation it describes, and a deploy-shaped
 * row for it would attribute an acceptance to a deploy that never happened.
 *
 * References that can hold a decrypted value are evaluated in the scope that
 * keeps them out of the logs of the services this calls.
 */
async function evaluateImageRefs(
    ...args: Parameters<typeof evaluateNamedImageRefs>
): Promise<PolicyEnforcementResult> {
    const [stackName, nodeId, , opts] = args;
    return opts.imageNames?.size
        ? runWithDecryptedComposeOutput({ stackName, nodeId }, () => evaluateNamedImageRefs(...args))
        : evaluateNamedImageRefs(...args);
}

async function evaluateNamedImageRefs(
    stackName: string,
    nodeId: number,
    requestedRefs: string[],
    opts: PolicyEnforcementOptions,
    matchedPolicy?: ScanPolicy,
    failClosedInvalidRefs = false,
    candidateModel: Awaited<ReturnType<typeof buildEffectiveServiceModel>> | null = null,
    capturedImages: CapturedImageTarget[] = [],
): Promise<PolicyEnforcementResult> {
    const db = DatabaseService.getInstance();
    const policy = matchedPolicy ?? db.getMatchingPolicy(nodeId, stackName, FleetSyncService.getSelfIdentity());

    if (!policy || !policy.enabled || !policy.block_on_deploy) {
        return { ok: true, bypassed: false, policy: policy ?? undefined, violations: [] };
    }

    const svc = TrivyService.getInstance();
    if (!svc.isTrivyAvailable()) {
        return decideScannerUnavailable(policy, loadGateSettings().evidencePolicy, nodeId, stackName, opts);
    }

    const { evidencePolicy, honorSuppressions } = loadGateSettings();

    const debug = isDebugEnabled();
    if (debug) {
        console.log(
            '[Policy:debug] Evaluating "%s" against policy "%s" (inputs=%s, images=%d, honorSuppressions=%s)',
            sanitizeForLog(stackName), sanitizeForLog(policy.name), describePolicyInputs(policyInputs(policy)), requestedRefs.length + capturedImages.length, honorSuppressions,
        );
    }

    const violations: PolicyViolation[] = [];
    // Log-only side table: violations with unverified evidence (KEV/fixable
    // reasons assumed, or a severity match that honored suppressions could not
    // be applied to), kept off PolicyViolation so the API and the user-facing
    // block messages are unchanged.
    const unverifiedByViolation = new Map<PolicyViolation, NonNullable<ImageRiskEvaluation['unverified']>>();
    const suppressionPasses: SuppressionPass[] = [];
    const evidenceRecords: SecurityEvidenceRecord[] = [];
    const evidenceApplications: EvidenceRuleApplication[] = [];
    const imageSource = opts.imageSource ?? 'installed';
    // Resolved once, before the loop: one registry probe per candidate and one
    // platform read per gate call, not one per image.
    const platforms = requestedRefs.length === 0
        ? null
        : await readProjectPlatforms(stackName, nodeId, opts, candidateModel);
    const planned = platforms && await planCandidates(
        nodeId, requestedRefs, imageSource, candidateModel, platforms, opts.recordAllowedEvidence === false,
    );
    const candidatePlan = planned?.plan ?? null;
    const plannedPullServices = planned && planned.pullServices.size > 0
        ? [...planned.pullServices]
        : undefined;
    const noPullOnUp = planned?.noPullOnUp === true;
    const evaluatedCandidates: EvaluatedCandidate[] = [...planned?.hookImages ?? [], ...planned?.imageIds ?? []].map((image) => {
        const shownAs = opts.imageNames?.get(image.ref);
        return shownAs ? { ...image, shownAs } : image;
    });
    // A ref shared by services with different platform overrides has one plan
    // entry per pulling platform, plus an installed entry for each child that
    // a successful pull will not replace: the named platform for a service
    // that declared one, and the local image's own child for a service that
    // declared none (a group can contribute both). An unreadable override, or
    // a pull whose resolution fails, leaves the group's non-pulling services
    // on their installed child, so those entries sit beside the unresolved
    // record. Invalid references are recorded before the scan loop, as before;
    // every other target pairs a ref with one image (a candidate or the
    // installed child) that service will run.
    // `ref` is the image that is scanned and `imageRef` the name it is shown
    // under: a captured image is shown as what it ran as and scanned by its own
    // ID or digest, and one that can hold a decrypted value by its service.
    const targets: Array<{ ref: string; imageRef: string; planned: CandidatePlanEntry | null; captured?: CapturedImageTarget }> = [];
    const requested: Array<{ ref: string; imageRef: string; captured?: CapturedImageTarget }> = [
        ...requestedRefs.map((ref) => ({ ref, imageRef: opts.imageNames?.get(ref) ?? ref })),
        ...capturedImages.map((captured) => ({ ref: captured.ref, imageRef: captured.names[0] ?? captured.ref, captured })),
    ];
    for (const { ref, imageRef, captured } of requested) {
        if (!validateImageRef(ref)) {
            // A reference that cannot be parsed is not an image, so the scanner
            // never gets a chance to produce an answer. Recorded as
            // `not_evaluated`, and decided by the setting for a failed scan. A
            // caller that proves every image refuses it whatever the setting.
            // The text can come from a file outside the repository, so a
            // project from Git shows its service instead.
            const fromGit = !captured && await isGitProject(stackName, nodeId);
            const target = fromGit && imageRef === ref
                ? imageNamesByService([ref], platforms && !('failure' in platforms) ? platforms : null).get(ref) ?? imageRef
                : imageRef;
            const unread = ref === UNREAD_CANDIDATE;
            const reason = captured
                ? 'Not a valid image reference, so no scan was attempted'
                : unread ? UNREADABLE_PROJECT : await unreadableReferenceReason(stackName, nodeId, fromGit, opts.imageNames !== undefined);
            evidenceRecords.push({
                source: 'vulnerability_scan',
                state: 'not_evaluated',
                target,
                collectedAt: null,
                reason,
            });
            if (failClosedInvalidRefs) {
                violations.push(unavailableViolation(target, captured ? 'Invalid image reference; the image could not be scanned' : reason));
                continue;
            }
            const rule = failureRule(evidencePolicy, opts);
            evidenceApplications.push({
                source: 'vulnerability_scan',
                state: 'not_evaluated',
                outcome: rule.outcome,
                rule: ruleClause(rule.key, rule.outcome),
                target,
            });
            if (rule.outcome === 'warn' && opts.recordAllowedEvidence !== false) {
                notifyEvidenceWarningOnce(nodeId, stackName, rule.key, unread
                    ? 'the Compose project of this version could not be read'
                    : `the reference of ${target} could not be read`);
            }
            if (rule.outcome === 'block') violations.push(unavailableViolation(target, reason));
            continue;
        }
        if (captured) {
            targets.push({ ref, imageRef, planned: { kind: 'installed', why: 'not_pulled', platform: captured.platform }, captured });
            continue;
        }
        const entries = candidatePlan?.get(ref);
        if (entries) {
            for (const plannedEntry of entries) targets.push({ ref, imageRef, planned: plannedEntry });
        } else {
            targets.push({ ref, imageRef, planned: null });
        }
    }
    for (const { ref, imageRef, planned, captured } of targets) {
        const shownAs = opts.imageNames?.get(ref);
        let scan: VulnerabilityScan;
        if (planned?.kind === 'unresolved') {
            // The image this operation would pull could not be resolved, so the
            // installed image is NOT scanned in its place: it is not what will
            // run, and a clean result about it would be a false assurance.
            const { state, failureClass } = planned.resolution;
            const reason = shownAs
                ? `The registry image could not be resolved (${failureClass.replace(/_/g, ' ')}); ${LEFT_OUT_IMAGE_ERROR}`
                : planned.resolution.reason;
            const unresolvedPlatform = planned.platform ?? null;
            evidenceRecords.push({
                source: 'vulnerability_scan',
                state,
                target: imageRef,
                collectedAt: null,
                subject: 'candidate',
                ...(unresolvedPlatform ? { platform: unresolvedPlatform } : {}),
                reason,
            });
            const rule = failureRule(evidencePolicy, opts);
            evidenceApplications.push({
                source: 'vulnerability_scan',
                state,
                outcome: rule.outcome,
                rule: ruleClause(rule.key, rule.outcome),
                target: imageRef,
                ...(unresolvedPlatform ? { platform: unresolvedPlatform } : {}),
            });
            if (rule.outcome === 'warn' && opts.recordAllowedEvidence !== false) {
                notifyEvidenceWarningOnce(
                    nodeId, stackName, rule.key,
                    `the image ${imageRef} would install could not be resolved (${failureClass})`,
                );
            }
            if (rule.outcome === 'block') {
                violations.push(unavailableViolation(
                    imageRef,
                    `The image this operation would pull could not be resolved: ${reason}`,
                    unresolvedPlatform,
                ));
            }
            continue;
        }
        const candidateEntry = planned?.kind === 'candidate' ? planned : null;
        const candidate = candidateEntry?.resolution ?? null;
        const evaluatedCandidate: RegistryCandidate | null = candidateEntry && candidate && !candidateEntry.forJob
            ? {
                ref,
                ...(shownAs ? { shownAs } : {}),
                indexDigest: candidate.indexDigest,
                platformDigest: candidate.platformDigest,
                ...(candidateEntry.platform ? { platform: candidateEntry.platform } : {}),
                ...(candidateEntry.services.length > 0 ? { services: candidateEntry.services } : {}),
            }
            : null;
        // A non-pulling platform group names the installed child it runs; the
        // scan must read that child, not the daemon's default one. The scanner
        // reads the local child when the daemon exposes the requested platform,
        // and otherwise reads it from the registry by the image's own digest and
        // fails rather than filing another child's findings under this one.
        // When neither the service nor the project names a platform, no child is
        // named and the scanner reads the local image's own platform.
        const installedPlatform = planned?.kind === 'installed' ? planned.platform ?? null : null;
        const unproven = captured?.unproven ?? (planned?.kind === 'installed' ? planned.unproven : undefined);
        // With an unknown variant an operation that pulls has no installed image to name.
        const subject: 'installed' | 'candidate' = candidate || opts.pulledCandidate === true
            || (unproven !== undefined && imageSource !== 'installed')
            ? 'candidate'
            : 'installed';
        const storedAs = shownAs ? storedImageName(shownAs, stackName) : undefined;
        const named = storedAs ? { shownAs: storedAs } : {};
        if (unproven === IMAGE_ID_MISMATCH) {
            // No setting applies: what would start is not the image the project names.
            evidenceRecords.push(imageIdRecord(imageRef, unproven, subject));
            violations.push(unavailableViolation(imageRef, unproven));
            continue;
        }
        try {
            if (unproven) throw new Error(unproven);
            scan = await svc.scanImagePreflight(
                ref,
                nodeId,
                stackName,
                candidate
                    ? {
                        scanRef: candidate.scanRef,
                        digest: candidate.indexDigest,
                        // The scan row is keyed by the persisted digest, which is
                        // the index for a multi-arch tag, with the platform this
                        // child was resolved for. A cached row may answer only
                        // for the image it scanned, so the platform is part of
                        // the key; a qualified child is also always scanned
                        // fresh. An exact manifest is its own digest and keeps
                        // cache reuse for the same platform.
                        platform: candidate.platform,
                        ...(candidate.qualification === 'qualified' ? { useCache: false } : {}),
                        ...named,
                    }
                    : installedPlatform
                        ? { platform: installedPlatform, ...named }
                        : storedAs
                            ? named
                            : undefined,
            );
        } catch (err) {
            const message = shownAs && !unproven ? LEFT_OUT_IMAGE_ERROR : getErrorMessage(err, 'pre-flight scan failed');
            console.error(`[Policy] scanImagePreflight failed for ${imageRef}:`, message);
            const classification = classifyScanEvidence({
                now: Date.now(),
                collectedAt: null,
                freshnessThresholdMs: null,
                failed: true,
                failureReason: `Pre-flight scan failed: ${message}`,
            });
            evidenceRecords.push({
                source: 'vulnerability_scan',
                state: classification.state,
                target: imageRef,
                collectedAt: null,
                // The resolver already named the exact image, so a failed scan
                // still says which one it could not prove.
                ...(candidate
                    ? {
                        subject: 'candidate' as const,
                        digest: candidate.indexDigest,
                        platformDigest: candidate.platformDigest,
                        platform: candidate.platform,
                    }
                    : {
                        subject,
                        ...(installedPlatform ? { platform: installedPlatform } : {}),
                    }),
                reason: classification.reason,
            });
            const rule = failureRule(evidencePolicy, opts);
            const failedPlatform = candidate?.platform ?? installedPlatform ?? null;
            evidenceApplications.push({
                source: 'vulnerability_scan',
                state: classification.state,
                outcome: rule.outcome,
                rule: ruleClause(rule.key, rule.outcome),
                target: imageRef,
                ...(failedPlatform ? { platform: failedPlatform } : {}),
            });
            // allow and warn both let the deploy through; warn additionally says
            // so out loud, which is the only thing distinguishing it from allow
            // at the call site. Neither is silent.
            if (rule.outcome === 'warn' && opts.recordAllowedEvidence !== false) {
                notifyEvidenceWarningOnce(
                    nodeId, stackName, rule.key,
                    `the scan of ${imageRef} did not complete`,
                );
            }
            if (rule.outcome !== 'block') {
                continue;
            }
            violations.push(unavailableViolation(
                imageRef,
                `Pre-flight scan failed: ${message}`,
                failedPlatform,
            ));
            continue;
        }

        // No freshness bound is passed. This path scans on demand (reusing a
        // cached row only inside the scanner's own cache window), so the
        // evidence it holds is fresh by construction and can never be `stale`.
        // The `stale` state and the classifier's bound exist for the paths that
        // read stored evidence without re-scanning; they arrive with the
        // cached-acceptance work.
        const scanEvidence = classifyScanEvidence({
            now: Date.now(),
            collectedAt: scan.scanned_at,
            freshnessThresholdMs: null,
        });
        const candidateFields: Pick<SecurityEvidenceRecord, 'subject' | 'platformDigest' | 'platform' | 'databaseUpdatedAt'> = candidate
            ? {
                subject: 'candidate',
                platformDigest: candidate.platformDigest,
                platform: candidate.platform,
                databaseUpdatedAt: scan.vuln_db_updated_at ?? null,
            }
            : {
                subject,
                ...(installedPlatform ? { platform: installedPlatform } : {}),
            };
        if (evaluatedCandidate) evaluatedCandidates.push(evaluatedCandidate);
        evidenceRecords.push({
            source: 'vulnerability_scan',
            state: scanEvidence.state,
            target: imageRef,
            collectedAt: scan.scanned_at,
            digest: scan.image_digest ?? null,
            ...candidateFields,
            ...(scanEvidence.reason ? { reason: scanEvidence.reason } : {}),
        });
        try {
            const evaluated = evaluateImageRisk(
                scan, imageRef,
                // A suppression made from the stored scan carries the name of its row.
                captured ? [...captured.names, captured.ref] : storedAs ? [ref, storedAs] : [ref],
                policy, honorSuppressions,
            );
            if (debug) {
                console.log(
                    '[Policy:debug] %s scanned: severity=%s kev=%d fixable=%d matched=[%s] unverified=[%s]',
                    sanitizeForLog(imageRef), evaluated.severity, evaluated.kevCount, evaluated.fixableCount,
                    evaluated.reasons.filter((r) => !evaluated.unverified?.reasons.includes(r)).join(','),
                    evaluated.unverified?.reasons.join(',') ?? '',
                );
            }
            // The same image carries two records: the scan's own freshness state
            // above, and whether its finding set was complete enough to read
            // KEV and fixability from. A clean result under partial evidence is
            // not a clean result.
            if (evaluated.partialEvidenceReason) {
                evidenceRecords.push({
                    source: 'vulnerability_scan',
                    state: 'partial',
                    target: imageRef,
                    collectedAt: scan.scanned_at,
                    digest: scan.image_digest ?? null,
                    ...candidateFields,
                    reason: evaluated.partialEvidenceReason,
                });
                // Deliberately a record and not an application. `outcome` reports
                // what the availability POLICY decided, and the policy has no
                // setting for partial evidence: the gate fails closed on the
                // known-exploited and fixability inputs the policy enables, which
                // is why this can block while the outcome reads `allow`. Recording it as an
                // `allow` application would be worse, by implying a policy
                // permitted something no policy governs. Consumers explain the
                // block from the records, which carry the reason.
            }
            if (evaluated.reasons.length > 0) {
                const violation: PolicyViolation = {
                    imageRef,
                    severity: evaluated.severity,
                    criticalCount: evaluated.criticalCount,
                    highCount: evaluated.highCount,
                    kevCount: evaluated.kevCount,
                    fixableCount: evaluated.fixableCount,
                    reasons: evaluated.reasons,
                    scanId: scan.id,
                    // A ref shared by services with different overrides has one
                    // row per platform; the row carries its own variant so the
                    // dialog can pair it with the evidence for that variant.
                    ...(candidate
                        ? { platform: candidate.platform }
                        : installedPlatform
                            ? { platform: installedPlatform }
                            : {}),
                };
                violations.push(violation);
                if (evaluated.unverified) unverifiedByViolation.set(violation, evaluated.unverified);
            } else if (
                honorSuppressions &&
                evaluated.suppressedCves.length > 0 &&
                evaluated.rawWouldBlock
            ) {
                suppressionPasses.push({ imageRef, cves: evaluated.suppressedCves });
            }
        } catch (err) {
            const message = getErrorMessage(err, 'policy evaluation failed');
            console.error(`[Policy] policy evaluation failed for ${imageRef}:`, message);
            // Recorded as evidence as well as a violation. The scan is current,
            // but the decision it was supposed to support is not, and a consumer
            // that reads only the evidence records (the candidate path does) must
            // still see this image as unproven. Without this record an evaluation
            // failure looked identical to a clean pass.
            evidenceRecords.push({
                source: 'vulnerability_scan',
                state: 'failed',
                target: imageRef,
                collectedAt: scan.scanned_at,
                digest: scan.image_digest ?? null,
                ...candidateFields,
                reason: `Policy evaluation failed: ${message}`,
            });
            violations.push({
                imageRef,
                severity: 'UNKNOWN',
                criticalCount: 0,
                highCount: 0,
                kevCount: 0,
                fixableCount: 0,
                reasons: [],
                // The scan completed; only evaluation failed, so the real scan
                // id is kept (the other failure sites have no scan and use 0).
                scanId: scan.id,
                ...(candidate
                    ? { platform: candidate.platform }
                    : installedPlatform
                        ? { platform: installedPlatform }
                        : {}),
                error: `Policy evaluation failed: ${message}`,
            });
        }
    }

    evaluatedCandidates.push(...planned?.referencePulls ?? []);
    // Built once, before any return below this point, so every exit carries the
    // same account of what the evidence said. A decision with no violation can
    // still have been made on `unavailable` evidence, and that is exactly the
    // case an operator cannot otherwise see.
    //
    // No notification here. Every rule that can produce `warn` already notified
    // at the point it fired, keyed by (node, stack, rule), and one event must
    // not alert twice under two different keys.
    //
    // Two earlier returns are deliberately not covered: the no-matching-policy
    // case required no evidence, and the compose-parse failure never reached the
    // point where an image could be examined (its violation carries its own
    // `(compose parse error)` explanation).
    const evidence = decideEvidenceGate(evidenceRecords, evidenceApplications);

    if (violations.length === 0) {
        if (suppressionPasses.length > 0 && opts.recordAllowedEvidence !== false) {
            recordSuppressionPassAudit(stackName, nodeId, policy, suppressionPasses, opts);
        }
        return {
            ok: true, bypassed: false, policy, violations: [], evidence,
            ...(evaluatedCandidates.length > 0 ? { evaluatedCandidates } : {}),
            ...(plannedPullServices ? { pullServices: plannedPullServices } : {}),
            ...(noPullOnUp ? { noPullOnUp: true } : {}),
        };
    }

    if (opts.bypass) {
        recordBypassAudit(stackName, nodeId, policy, violations.map((v) => v.imageRef), opts, evidence);
        if (debug) {
            console.log(
                '[Policy:debug] Bypass for "%s" (%d violation(s))',
                sanitizeForLog(stackName), violations.length,
            );
        }
        return {
            ok: true, bypassed: true, policy, violations, evidence,
            ...(evaluatedCandidates.length > 0 ? { evaluatedCandidates } : {}),
            ...(plannedPullServices ? { pullServices: plannedPullServices } : {}),
            ...(noPullOnUp ? { noPullOnUp: true } : {}),
        };
    }

    // Three causes, each logged as what it is. `error`: the image could not be
    // scanned or evaluated. `unverified`: KEV/fixable reasons were assumed, or a
    // severity match could not be checked against honored suppressions, because
    // the detail rows could not be trusted (a severity match on the same image is
    // named too, as unverified when it could not be checked against honored
    // suppressions). Everything else matched a policy input.
    const unevaluated = violations.filter((v) => v.error);
    const unverified = violations.filter((v) => !v.error && unverifiedByViolation.has(v));
    const matched = violations.filter((v) => !v.error && !unverifiedByViolation.has(v));
    if (matched.length > 0) {
        console.warn(
            '[Policy] Blocked deploy for "%s": %d image(s) matched %s (policy "%s")',
            sanitizeForLog(stackName), matched.length, describePolicyInputs(policyInputs(policy)), sanitizeForLog(policy.name),
        );
    }
    if (unverified.length > 0) {
        console.warn(
            '[Policy] Blocked deploy for "%s": %d image(s) had evidence that could not be verified (policy "%s"): %s',
            sanitizeForLog(stackName), unverified.length, sanitizeForLog(policy.name),
            unverified.map((v) => `${logEntry(v.imageRef)}: ${describeUnverified(v, unverifiedByViolation.get(v)!)}`).join('; '),
        );
    }
    if (unevaluated.length > 0) {
        console.warn(
            '[Policy] Blocked deploy for "%s": %d image(s) could not be evaluated (policy "%s"): %s',
            sanitizeForLog(stackName), unevaluated.length, sanitizeForLog(policy.name),
            unevaluated.map((v) => `${logEntry(v.imageRef)}: ${logEntry(v.error ?? '')}`).join('; '),
        );
    }
    return {
        ok: false, bypassed: false, policy, violations, evidence,
        ...(evaluatedCandidates.length > 0 ? { evaluatedCandidates } : {}),
        ...(plannedPullServices ? { pullServices: plannedPullServices } : {}),
        ...(noPullOnUp ? { noPullOnUp: true } : {}),
    };
}

/**
 * Decide what a hub-driven unattended update means for a remote node whose build
 * evaluates the installed image instead of the image the update would pull.
 *
 * Only a matching enabled blocking policy makes this a decision at all: with no
 * policy there is nothing to enforce, and the update proceeds exactly as before.
 * The record says `unsupported`, which is the truth about that node (it cannot
 * evaluate a candidate), and the Candidate not evaluated rule says what to do
 * about it. Nothing is probed here; the caller has already established that the
 * node does not advertise the capability.
 */
export function evaluateRemoteCandidateSupport(
    stackName: string,
    nodeId: number,
    opts: PolicyEnforcementOptions,
): PolicyEnforcementResult {
    const db = DatabaseService.getInstance();
    const policy = db.getMatchingPolicy(nodeId, stackName, FleetSyncService.getSelfIdentity());
    if (!policy || !policy.enabled || !policy.block_on_deploy) {
        return { ok: true, bypassed: false, policy: policy ?? undefined, violations: [] };
    }
    const { evidencePolicy } = loadGateSettings();
    const outcome = evidencePolicy.candidateUnproven;
    const reason = 'This node\'s version checks the image already installed, not the image this update would pull';
    const decision = decideEvidenceGate(
        [{
            source: 'vulnerability_scan',
            state: 'unsupported',
            target: NODE_WIDE_EVIDENCE_TARGET,
            collectedAt: null,
            subject: 'candidate',
            reason,
        }],
        [{
            source: 'vulnerability_scan',
            state: 'unsupported',
            outcome,
            rule: ruleClause('security_candidate_unproven', outcome),
        }],
    );
    if (outcome === 'warn' && opts.recordAllowedEvidence !== false) {
        notifyEvidenceWarningOnce(
            nodeId, stackName, 'security_candidate_unproven',
            'this node checks the image already installed, not the image an update would pull',
        );
    }
    const result: PolicyEnforcementResult = outcome === 'block'
        ? { ok: false, bypassed: false, policy, violations: [unavailableViolation('(node)', reason)], evidence: decision }
        : { ok: true, bypassed: false, policy, violations: [], evidence: decision };
    return retainAllowedDecision(result, stackName, nodeId, opts);
}

/** The record of an image given by its ID that is refused for `reason`, without a scan. */
function imageIdRecord(target: string, reason: string, subject: 'installed' | 'candidate'): SecurityEvidenceRecord {
    return { source: 'vulnerability_scan', state: 'failed', target, collectedAt: null, subject, reason };
}

/**
 * Refuse an operation after whose pulls Docker does not find the image that was
 * evaluated for an ID (`images`, as they are shown, with the reason of each). No
 * setting applies: the image that would start was not checked. An authorized
 * bypass does.
 */
export function refuseChangedImageIds(
    stackName: string,
    nodeId: number,
    images: ReadonlyMap<string, string>,
    opts: PolicyEnforcementOptions,
): PolicyEnforcementResult {
    const policy = DatabaseService.getInstance().getMatchingPolicy(nodeId, stackName, FleetSyncService.getSelfIdentity());
    if (!policy?.enabled || !policy.block_on_deploy) {
        return { ok: true, bypassed: false, policy: policy ?? undefined, violations: [] };
    }
    const names = [...images.keys()];
    const violations = [...images].map(([image, reason]) => unavailableViolation(image, reason));
    const evidence = decideEvidenceGate([...images].map(([image, reason]) => imageIdRecord(image, reason, 'candidate')), []);
    if (opts.bypass) {
        recordBypassAudit(stackName, nodeId, policy, names, opts, evidence);
        return { ok: true, bypassed: true, policy, violations, evidence };
    }
    console.warn(
        '[Policy] Blocked "%s": after the pulls, Docker does not find the image that was checked for an ID: %s (policy "%s")',
        sanitizeForLog(stackName), names.map(logEntry).join(', '), sanitizeForLog(policy.name),
    );
    return { ok: false, bypassed: false, policy, violations, evidence };
}

/**
 * Tri-state candidate evaluation for GitOps source acceptance, built on the
 * same evaluator the deploy-time gate uses, with the candidate's own image
 * refs supplied directly rather than read from disk. Has side effects:
 * writes a policy.bypass/policy.suppression_pass audit row when applicable,
 * and may dispatch the once-per-hour Trivy-missing operator notification.
 */
export async function evaluateCandidatePolicy(
    stackName: string,
    nodeId: number,
    imageRefs: string[],
    opts: PolicyEnforcementOptions,
): Promise<CandidatePolicyEvaluation> {
    const candidate = await candidateImages(stackName, nodeId, imageRefs, opts);
    const result = await evaluateImageRefs(stackName, nodeId, candidate.imageRefs, {
        ...opts,
        ...candidate.opts,
        // The candidate is a registry image the source will pull, and nobody is
        // at the keyboard to answer for it, so it is resolved and scanned by
        // digest and held under the Candidate not evaluated rule when unproven.
        imageSource: 'registry',
        unattended: true,
        // Undefaulted, these attribute the audit row to a deploy path
        // (the evaluator's own default), which never happened
        // for a pre-acceptance candidate.
        auditMethod: opts.auditMethod ?? 'POST',
        auditPath: opts.auditPath ?? `/api/stacks/${stackName}/git-source/candidate`,
        // The deploy gate silently skips an unscannable ref (fail-open,
        // since it must never block an operator's deploy on its own
        // inability to evaluate). Candidate evaluation is the opposite: an
        // unscannable ref must surface as evidence, not vanish, so it can be
        // told apart from a genuinely clean scan below.
    }, undefined, true);

    // A violation with no `error` is a genuine scanned policy match; one with
    // `error` set is an invalid ref, a scan failure, or an evaluation failure,
    // which is evidence Sencho could not prove either way rather than a proven
    // violation. Only a genuine match is reported as `blocked`; everything else
    // is `unavailable` so it cannot read as a refusal on the merits.
    const hasGenuineViolation = result.violations.some((v) => !v.error);

    if (opts.bypass && (result.bypassed || result.trivyMissing || hasGenuineViolation)) {
        return { status: 'allowed', policy: result.policy, evidence: result.evidence };
    }
    if (hasGenuineViolation) {
        return { status: 'blocked', policy: result.policy, evidence: result.evidence, violations: result.violations };
    }

    // Not a matter of evidence, so the rule below does not apply either.
    if (result.violations.some((v) => v.error === IMAGE_ID_MISMATCH)) {
        return { status: 'unavailable', policy: result.policy, evidence: result.evidence, reason: IMAGE_ID_MISMATCH };
    }

    // Anything the gate could not establish as `current` is unproven, and this
    // path applies its OWN rule to it rather than inheriting the deploy gate's.
    // That separation is the point: a setting an operator relaxes to get past a
    // scanner outage at the keyboard must not become standing authority for an
    // unattended automation to accept a candidate nothing proved safe. The
    // default holds, which is also what this path did before it was
    // configurable.
    // Unproven is read from BOTH the evidence records and the violations, not
    // from the records alone. A violation carrying `error` is by construction a
    // case the gate could not evaluate, and deriving this only from records made
    // an evaluation failure look clean: the scan itself is `current`, so nothing
    // in the records said otherwise. Two independent signals, so a future record
    // that is missed cannot silently become authority to accept.
    const unprovenTargets = new Set<string>();
    for (const r of result.evidence?.records ?? []) {
        // `partial` is deliberately not counted here. It says the per-finding
        // detail rows were truncated, which only reaches a verdict that reads
        // known-exploited or fixability out of them. When the policy has either
        // input, the evaluator has already turned the truncation into a genuine
        // violation, so the candidate is refused above on the merits and this
        // record adds nothing. When it has neither, the only input is severity,
        // which comes from the scan's complete aggregate: a truncated read can
        // only withhold the suppressions that would have *removed* a finding, so
        // it cannot turn an allowed image into a blocked one. Holding on it there
        // would refuse a candidate the policy had already decided about.
        if (r.state !== 'current' && r.state !== 'partial') unprovenTargets.add(r.target);
    }
    for (const v of result.violations) {
        if (v.error) unprovenTargets.add(v.imageRef);
    }
    const unproven = [...unprovenTargets];
    if (unproven.length > 0) {
        const { candidateUnproven } = loadGateSettings().evidencePolicy;
        // The rule is recorded on the decision itself. An acceptance on unproven
        // evidence that left no trace of which setting permitted it would
        // contradict the whole point of resolving the rule into the record, and
        // this is the one path where "allowed" and "proven clean" look alike
        // downstream.
        const evidence = withCandidateRuleApplied(result.evidence, candidateUnproven, unproven);
        if (candidateUnproven === 'allow') {
            return { status: 'allowed', policy: result.policy, evidence };
        }
        if (candidateUnproven === 'warn') {
            notifyEvidenceWarningOnce(
                nodeId, stackName, 'security_candidate_unproven',
                `a candidate image could not be fully evaluated (${unproven.join(", ")})`,
            );
            return { status: 'allowed', policy: result.policy, evidence };
        }
        return {
            status: 'unavailable',
            policy: result.policy,
            evidence,
            reason: 'Candidate could not be fully evaluated',
        };
    }

    return { status: 'allowed', policy: result.policy, evidence: result.evidence };
}

/** Stands for the images of a project that does not render. No image is written like this. */
const UNREAD_CANDIDATE = '(candidate)';

/**
 * The images a candidate runs, as its own render says: with its profiles,
 * merged files and hooks, and with its encrypted values decrypted. `imageRefs`
 * are those of its files as they are stored, so any other is named by its
 * service. They stand in for the render only when it fails, and nothing about
 * them is then proven. Read only when a policy and a scanner will judge them.
 */
async function candidateImages(
    stackName: string,
    nodeId: number,
    imageRefs: string[],
    opts: PolicyEnforcementOptions,
): Promise<{ imageRefs: string[]; opts: Pick<PolicyEnforcementOptions, 'projectPlatforms' | 'imageNames'> }> {
    const unread = { imageRefs, opts: {} };
    if (!opts.projectPlatforms || !judgesImages(nodeId, stackName)) return unread;
    const read = opts.projectPlatforms();
    const project = await read.catch(() => null);
    if (!project) {
        return {
            imageRefs: imageRefs.length > 0 ? imageRefs : [UNREAD_CANDIDATE],
            opts: { projectPlatforms: () => read, imageNames: new Map() },
        };
    }
    // What a service builds comes from no registry, so there is nothing to resolve.
    const built = new Set(project.services.filter((service) => service.generated).map((service) => service.image));
    const refs = [...new Set(project.services.flatMap((service) => [service.image, ...service.hooks]))]
        .filter((ref) => !built.has(ref));
    return {
        imageRefs: refs,
        opts: { projectPlatforms: () => read, imageNames: imageNamesByService(refs, project, new Set(imageRefs)) },
    };
}

/**
 * Attach the candidate rule to a decision.
 *
 * The shared evaluator does not know about `candidateUnproven`, so it never
 * records an application for it, whether or not the decision already carries the
 * deploy gate's. This adds one per unproven target either way: without it, an
 * acceptance on unproven evidence is recorded with no rule that permitted it,
 * and is indistinguishable from a clean one.
 */
function withCandidateRuleApplied(
    decision: EvidenceGateDecision | undefined,
    outcome: EvidenceAvailabilityOutcome,
    targets: string[],
): EvidenceGateDecision | undefined {
    if (!decision) return decision;
    // One application per unproven target, even when the evaluator already
    // recorded an application for it. Those name the deploy-gate rule that fired
    // (a scan failure, say); this one names the candidate rule that decided what
    // to do about it, and the two are different facts. The source and state are
    // reused from whatever already described this target, so the entry does not
    // restate it differently: a missing scanner stays a scanner gap and does not
    // become a scan that never ran.
    const basisFor = (target: string): { source: SecurityEvidenceSource; state: SecurityEvidenceState } => {
        const basis =
            decision.applications.find((a) => a.target === target && a.state !== 'current') ??
            decision.records.find((r) => r.target === target && r.state !== 'current' && r.state !== 'partial');
        return basis
            ? { source: basis.source, state: basis.state }
            : { source: 'vulnerability_scan', state: 'not_evaluated' };
    };
    const added: EvidenceRuleApplication[] = targets
        // The evaluator now records the candidate rule itself for an unattended
        // pulling path, so a target it already covers is not recorded twice: one
        // image, one application. A node-wide application (the scanner gap)
        // covers every target in this decision, because the cause is the node,
        // not the image; a per-image one covers only its own target.
        .filter((target) => !decision.applications.some(
            (a) => a.rule.startsWith('security_candidate_unproven=')
                && (a.target === undefined || a.target === target),
        ))
        .map((target) => ({
            ...basisFor(target),
            outcome,
            rule: ruleClause('security_candidate_unproven', outcome),
            target,
        }));
    return {
        ...decision,
        applications: [...decision.applications, ...added],
        // The candidate's own decision, not the most restrictive of the two.
        // This object describes what happened to the candidate, and the two
        // statuses must agree: reporting `block` beside a `status: 'allowed'`
        // would say the candidate was both held and accepted. The deploy-gate
        // rules remain visible per application, which is where they belong.
        outcome,
        // Rebuilt rather than carried over. Carrying the pre-override summary
        // would leave this object claiming the outcome the deploy gate reached
        // while its `outcome` field says the candidate rule's. The outcome and the
        // applications are persisted with an accepted generation, so a reader of
        // that record sees one decision rather than two descriptions of it.
        summary: summarizeEvidenceApplications([...decision.applications, ...added]),
    };
}
