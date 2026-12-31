/**
 * Canonical security-evidence contract.
 *
 * One vocabulary for "what did the scanner actually manage to find out, and how
 * old is that answer", shared by the deploy gate, the Security posture, the
 * pre-deploy advisory and (later) Update Readiness. Before this module each
 * surface carried its own approximation of the same idea, and a source that
 * could not evaluate its target was indistinguishable from a source that
 * evaluated it and found nothing. That conflation is the defect this file exists
 * to make impossible: a positive safety claim requires `current`, and only
 * `current`.
 *
 * Two rules are encoded as named predicates rather than left to call sites,
 * because both are safety-relevant and easy to get backwards:
 *
 * - `carriesFindings` - findings in this state are real and may still block. A
 *   stale scan still reports what it found. Discarding stale findings would
 *   lower reported risk, which is the opposite of the point.
 * - `supportsCleanClaim` - the evidence is fresh enough to support "this target
 *   is clean". Stale-clean is not clean; it is unproven.
 *
 * The module is pure: no service imports, no clock, no I/O. Every classifier
 * takes `now` so the freshness boundary is testable rather than sampled.
 */

/**
 * The eight evidence states. `current` is the only one that authorizes a clean
 * claim; every other value means the answer is absent, incomplete, old, or was
 * never obtainable.
 */
export const SECURITY_EVIDENCE_STATES = [
    'current',
    'stale',
    'unavailable',
    'failed',
    'partial',
    'unsupported',
    'not_evaluated',
    'unknown',
] as const;

export type SecurityEvidenceState = (typeof SECURITY_EVIDENCE_STATES)[number];

/**
 * The sources a policy may name as required evidence.
 *
 * The full set is declared up front even though only `scanner_availability` and
 * `vulnerability_scan` are populated today, for two reasons. A decision record
 * names the sources its policy required, so the enum is part of a persisted
 * shape and widening it once here is cheaper than reshaping stored records
 * three times. And a consumer on a node too old to report a field needs to be
 * able to say `unsupported` about it, which requires the name to exist.
 *
 * `image_trust` is the one member with no producer at all: signatures,
 * provenance and admission land with the trust-admission work, and this contract
 * reserves the slot rather than shipping a setting nothing fills.
 */
export const SECURITY_EVIDENCE_SOURCES = [
    'scanner_availability',
    'vulnerability_scan',
    'vulnerability_database',
    'exploit_intelligence',
    'image_exposure_map',
    'image_trust',
] as const;

export type SecurityEvidenceSource = (typeof SECURITY_EVIDENCE_SOURCES)[number];

/**
 * The `target` a record carries when its source describes the whole node rather
 * than one image, as scanner availability does.
 *
 * A sentinel rather than a word, because `node` on its own is a valid bare image
 * name. Consumers filter this value out of the per-image lists they build, so a
 * bare `node` would silently drop a real image called `node` from a block message
 * that exists to name it. It lives here, beside the record shape that uses it,
 * rather than in the evaluator so that a test replacing the evaluator does not
 * have to restate it to keep the module's other consumers working.
 */
export const NODE_WIDE_EVIDENCE_TARGET = '(node)';

/**
 * Starts the reason of an image whose reference is not one Sencho can scan. The
 * operator's next step follows it. A block message repeats the reason, because
 * on an unattended path that message is all the operator gets.
 */
export const UNREADABLE_IMAGE_REFERENCE = 'Sencho could not read the image reference, so the image was not scanned.';

/** The same for a version from Git whose project does not render, so no image of it is known. */
export const UNREADABLE_PROJECT = 'Sencho could not read the Compose project of this version, so its images were not scanned. Try again, or apply another version from Git Source.';

/** The same for an image given by its ID, when Docker finds an image with another ID for that text. */
export const IMAGE_ID_MISMATCH = 'An image is given by its ID, and Docker finds another image for it. '
    + 'A pull or a build can leave a tag with the text of the ID, and Docker reads that tag before a shortened ID. '
    + 'Give the whole ID, a tag or a digest instead, or remove that tag with "docker rmi docker.io/library/sha256:<hex>", '
    + 'where <hex> is written as in the Compose file. Until then, every attempt is refused.';

/** The same when the ID is right, but not what was checked: another variant starts, or Docker gives no answer. */
export const IMAGE_ID_CHANGED = 'An image is given by its ID, and what Docker finds for it changed after Sencho checked it, '
    + 'or Docker gave no answer. Try again, or give the image by a tag or a digest instead.';

/** What an operator-configured rule decided to do about one evidence state. */
export type EvidenceAvailabilityOutcome = 'allow' | 'warn' | 'block';

/**
 * One source's verdict about one target.
 *
 * `collectedAt` and `freshnessThresholdMs` are stored separately rather than
 * pre-summed into an expiry instant so the record stays legible to a reader and
 * so a consumer can recompute the boundary under a different `now`.
 */
export interface SecurityEvidenceRecord {
    source: SecurityEvidenceSource;
    state: SecurityEvidenceState;
    /** What the evidence describes: an image reference, `stack:<name>`, or `node`. */
    target: string;
    /** Epoch ms the evidence was produced, or null when nothing was produced. */
    collectedAt: number | null;
    /**
     * Which image the evidence describes. An update evaluates the image it will
     * pull (`candidate`); every installed-image path evaluates what the node
     * already holds (`installed`). Absent on records persisted before this field
     * existed, which are read as installed: that is what they described.
     */
    subject?: 'installed' | 'candidate';
    /**
     * The exact manifest the findings came from. A multi-arch index resolves to
     * one platform child, and that child, not the index, is what was scanned.
     */
    platformDigest?: string | null;
    /**
     * Trivy vulnerability database build time the findings came from. A cached
     * row older than the current database is not reused by the deploy gate, and
     * recording the revision is what makes that check possible after the fact.
     */
    databaseUpdatedAt?: number | null;
    /** The image digest this evidence is bound to, when it is digest-scoped. */
    digest?: string | null;
    /** The platform this evidence was produced for, when platform-scoped. */
    platform?: string | null;
    /** Age beyond which this evidence is `stale`, or null when no bound applies. */
    freshnessThresholdMs?: number | null;
    /** Always present when `state !== 'current'`; names the cause in one clause. */
    reason?: string;
}

/** What one rule decided about one record, for the decision record. */
export interface EvidenceRuleApplication {
    source: SecurityEvidenceSource;
    state: SecurityEvidenceState;
    outcome: EvidenceAvailabilityOutcome;
    /**
     * The configured rule that produced `outcome`, as the raw `key=outcome` clause.
     * Kept verbatim for audit rows; operator wording is derived from it in
     * `describeEvidenceRule` and never stored back here.
     */
    rule: string;
    /**
     * The target this application is about, when it is about one. Present so a
     * multi-image stack does not produce several indistinguishable rows in the
     * block dialog, and so a reader can tell which image the rule acted on.
     * Absent for a node-wide source such as scanner availability.
     */
    target?: string;
    /**
     * The platform variant of `target` this application is about, when the gate
     * resolved or tried to resolve a registry candidate. One ref can be
     * evaluated at several platforms; without it two variants of one ref read as
     * the same row.
     */
    platform?: string | null;
}

/**
 * The evidence half of a gate decision: every source the policy required, what
 * each one actually said, and which rule turned that into an outcome.
 */
export interface EvidenceGateDecision {
    /** The most restrictive outcome any required source produced. */
    outcome: EvidenceAvailabilityOutcome;
    records: SecurityEvidenceRecord[];
    applications: EvidenceRuleApplication[];
    /**
     * Operator wording for why, joined by '; ', one clause per distinct source,
     * state and rule (images are named separately). Safe to show verbatim: it
     * carries no source or rule identifiers, which stay on `applications`.
     */
    summary: string;
}

const AUTHORITATIVE_STATES: ReadonlySet<SecurityEvidenceState> = new Set<SecurityEvidenceState>(['current']);
const FINDING_BEARING_STATES: ReadonlySet<SecurityEvidenceState> = new Set<SecurityEvidenceState>(['current', 'stale']);

/**
 * Whether evidence in this state may support a positive safety claim. True only
 * for `current`: `stale`, `partial`, and everything else are unproven, not safe.
 */
export function supportsCleanClaim(state: SecurityEvidenceState): boolean {
    return AUTHORITATIVE_STATES.has(state);
}

/**
 * Whether findings in this state are real enough to keep blocking. True for
 * `stale` as well as `current`, because a stale scan's findings do not expire.
 */
export function carriesFindings(state: SecurityEvidenceState): boolean {
    return FINDING_BEARING_STATES.has(state);
}

/** Order for combining several outcomes into one, most restrictive last. */
const OUTCOME_SEVERITY: Readonly<Record<EvidenceAvailabilityOutcome, number>> = {
    allow: 0,
    warn: 1,
    block: 2,
};

export function mostRestrictiveOutcome(
    outcomes: readonly EvidenceAvailabilityOutcome[],
): EvidenceAvailabilityOutcome {
    let worst: EvidenceAvailabilityOutcome = 'allow';
    for (const outcome of outcomes) {
        if (OUTCOME_SEVERITY[outcome] > OUTCOME_SEVERITY[worst]) worst = outcome;
    }
    return worst;
}

/** Human-facing name for one state, used in alerts, summaries and the UI. */
export function describeEvidenceState(state: SecurityEvidenceState): string {
    switch (state) {
        case 'current':
            return 'Current';
        case 'stale':
            return 'Stale';
        case 'unavailable':
            return 'Unavailable';
        case 'failed':
            return 'Failed';
        case 'partial':
            return 'Partial';
        case 'unsupported':
            return 'Unsupported';
        case 'not_evaluated':
            return 'Not evaluated';
        case 'unknown':
            return 'Unknown';
    }
}

export interface ScanEvidenceInput {
    now: number;
    /** Epoch ms the scan ran, or null when the scan was never evaluated. */
    collectedAt: number | null;
    /** Age beyond which the scan is stale, or null when no bound is configured. */
    freshnessThresholdMs: number | null;
    /** True when the scanner ran and failed. */
    failed?: boolean;
    /** Cause to report when `failed`. */
    failureReason?: string;
}

/**
 * Classify one vulnerability scan's evidence.
 *
 * Order matters and is the point of the function: a failed scan is `failed`
 * whatever its timestamp, an unrun scan is `not_evaluated`, and only a scan that
 * actually completed can be `current` or `stale`. A caller that cannot produce a
 * timestamp must never be able to reach `current` by omission.
 */
export function classifyScanEvidence(input: ScanEvidenceInput): Pick<SecurityEvidenceRecord, 'state' | 'reason'> {
    if (input.failed) {
        return { state: 'failed', reason: input.failureReason ?? 'The scan did not complete' };
    }
    if (input.collectedAt === null) {
        return { state: 'not_evaluated', reason: 'The scan has not been evaluated' };
    }
    const ageMs = input.now - input.collectedAt;
    if (ageMs < 0) {
        // A collection time in the future means the two clocks disagree, so the
        // age is unknown rather than zero. Reading it as `current` would let
        // skew manufacture a clean claim, which is the exact failure this
        // contract exists to prevent.
        return {
            state: 'unknown',
            reason: 'The scan is timestamped in the future, so its age cannot be determined',
        };
    }
    const threshold = input.freshnessThresholdMs;
    if (threshold === null) {
        return { state: 'current' };
    }
    if (ageMs > threshold) {
        const ageDays = Math.floor(ageMs / 86_400_000);
        return {
            state: 'stale',
            reason: ageDays >= 1
                ? `The scan is ${ageDays} day(s) old, past the configured ${Math.floor(threshold / 86_400_000)} day limit`
                : 'The scan is past the configured freshness limit',
        };
    }
    return { state: 'current' };
}

/**
 * Classify scanner availability. A scanner that is not installed or not
 * responding produced no answer at all, which is `unavailable` rather than
 * `failed`: nothing ran, so there is no run to have failed.
 */
export function classifyScannerEvidence(input: {
    available: boolean;
    collectedAt: number | null;
    reason?: string;
}): Pick<SecurityEvidenceRecord, 'state' | 'reason'> {
    if (input.available) {
        return { state: 'current' };
    }
    return { state: 'unavailable', reason: input.reason ?? 'The vulnerability scanner is not available on this node' };
}

/** One legacy vocabulary and how its values land on the eight states. */
export interface LegacyVocabularyMapping {
    /** Owning module, so a reader can find the type. */
    readonly vocabulary: string;
    /** Literal values in that vocabulary. */
    readonly values: Readonly<Record<string, SecurityEvidenceState>>;
}

/**
 * How the six pre-existing status vocabularies map onto the eight states.
 *
 * This table is the reason the contract is a single enum rather than one per
 * surface. Each row replaces a local union that answered the same question
 * slightly differently; keeping the mapping here (rather than leaving each
 * reader to guess) is what stops a seventh approximation appearing.
 *
 * `not_evaluated` and `unsupported` had no counterpart anywhere before this
 * module: no existing union could express "we never tried" separately from "we
 * tried and it broke", which is precisely how an absent answer came to read as
 * a clean one.
 */
export const LEGACY_VOCABULARY_MAPPINGS: readonly LegacyVocabularyMapping[] = [
    {
        vocabulary: 'VulnScanStatus (vulnerability_scans.status)',
        values: {
            in_progress: 'not_evaluated',
            // `completed` is `current` only while it is inside the freshness
            // bound; an old completed scan is `stale`. Age is a classifier input,
            // not a property of the status, which is why it is not a state here.
            completed: 'current',
            failed: 'failed',
        },
    },
    {
        vocabulary: 'stack_scan_attempts.status',
        values: {
            ok: 'current',
            partial: 'partial',
            failed: 'failed',
            skipped: 'unavailable',
        },
    },
    {
        vocabulary: 'DomainState (readiness)',
        values: {
            attention: 'current',
            degraded: 'stale',
            unavailable: 'unavailable',
            unknown: 'unknown',
            healthy: 'current',
        },
    },
    {
        vocabulary: 'ObservedArtifactIdentity (GitOps artifact identity)',
        values: {
            exact: 'current',
            qualified: 'partial',
            stale: 'stale',
            unavailable: 'unavailable',
            missing: 'not_evaluated',
            unknown: 'unknown',
            local_build_unverified: 'not_evaluated',
        },
    },
    {
        vocabulary: 'ArtifactServiceFailureClass (GitOps artifact resolution)',
        values: {
            unresolved: 'not_evaluated',
            registry_unavailable: 'unavailable',
            credential_failure: 'unavailable',
            unsupported_registry: 'unsupported',
            platform_ambiguity: 'unknown',
            digest_unavailable: 'unavailable',
            stale_resolution: 'stale',
        },
    },
    {
        vocabulary: 'HealthGateStatus (health gate runs)',
        values: {
            observing: 'not_evaluated',
            passed: 'current',
            failed: 'failed',
            unknown: 'unknown',
        },
    },
];

/**
 * The evidence state an artifact-resolution failure class means.
 *
 * Derived from the table above rather than restated, so a class added there
 * cannot mean one thing to GitOps and another to the deploy gate. A class the
 * table does not name is `unknown`: an unrecognised reason to distrust the
 * resolution must never resolve to `current`.
 */
export function evidenceStateForFailureClass(failureClass: string): SecurityEvidenceState {
    const row = LEGACY_VOCABULARY_MAPPINGS.find(
        (mapping) => mapping.vocabulary === 'ArtifactServiceFailureClass (GitOps artifact resolution)',
    );
    return (row && Object.hasOwn(row.values, failureClass) ? row.values[failureClass] : 'unknown');
}

/** Operator-facing name of each evidence source; the identifier stays in the record. */
const EVIDENCE_SOURCE_LABEL: Readonly<Record<SecurityEvidenceSource, string>> = {    scanner_availability: 'Scanner availability',
    vulnerability_scan: 'Vulnerability scan',
    vulnerability_database: 'Vulnerability database',
    exploit_intelligence: 'Exploit intelligence',
    image_exposure_map: 'Image exposure map',
    image_trust: 'Image trust',
};

/**
 * What an evidence state reads as after a colon, so "failed" never has to follow
 * "was" ("the scan was failed"). Distinct from `describeEvidenceState`, which is
 * a capitalised title for alerts and the UI.
 */
const EVIDENCE_STATE_PHRASE: Readonly<Record<SecurityEvidenceState, string>> = {
    current: 'current',
    stale: 'too old',
    unavailable: 'unavailable',
    failed: 'failed',
    partial: 'incomplete',
    unsupported: 'not supported on this node',
    not_evaluated: 'never evaluated',
    unknown: 'indeterminate',
};

const OUTCOME_PAST_TENSE: Readonly<Record<EvidenceAvailabilityOutcome, string>> = {
    allow: 'allowed',
    warn: 'warned about',
    block: 'blocked',
};

/** The control an operator changes for each rule clause (`key=outcome`). */
const EVIDENCE_RULE_LABEL: Readonly<Record<string, string>> = {
    security_scanner_unavailable: 'the Scanner unavailable setting',
    security_scan_failure: 'the Scan failed setting',
    security_candidate_unproven: 'the Candidate not evaluated setting',
    security_partial_evidence: 'partial evidence handling',
};

/**
 * Turn an audit clause such as `security_scan_failure=block` into the setting an
 * operator can find on screen. An unrecognised clause passes through unchanged,
 * so a future rule is shown as it is rather than hidden.
 */
function describeEvidenceRule(rule: string): string {
    if (typeof rule !== 'string' || rule === '') return 'an unknown rule';
    const [key, outcome] = rule.split('=');
    if (!Object.hasOwn(EVIDENCE_RULE_LABEL, key)) return rule;
    const label = EVIDENCE_RULE_LABEL[key];
    return outcome ? `${label}, set to ${outcome}` : label;
}

/**
 * Clauses naming every rule that acted, safe to show an operator verbatim.
 *
 * Worded for the screen, not the audit trail: the identifiers (`vulnerability_scan`,
 * `security_scan_failure=block`) stay on each application's own fields, where the
 * audit rows read them, and this sentence names the source and the setting as the
 * operator sees them. Identical sentences collapse, because a multi-image stack
 * applies the same rule once per image and the images are named separately.
 *
 * Split out from `decideEvidenceGate` because a caller may add an application
 * of its own and set the outcome the caller actually reached. Folding the new
 * applications in without rebuilding the sentence would leave the summary
 * describing the pre-override decision, so the two fields of the same object
 * would disagree.
 */
export function summarizeEvidenceApplications(
  applications: readonly EvidenceRuleApplication[],
): string {
  if (applications.length === 0) return 'No security evidence was required for this decision';
  const sentences = applications.map(
    // The `??` fallbacks cover a decision persisted or forwarded by a build with
    // a wider vocabulary: an unknown value is shown as sent, never as "undefined".
    (a) =>
      `${EVIDENCE_SOURCE_LABEL[a.source] ?? a.source}: ${EVIDENCE_STATE_PHRASE[a.state] ?? a.state}, ` +
      `${OUTCOME_PAST_TENSE[a.outcome] ?? a.outcome} by ${describeEvidenceRule(a.rule)}`,
  );
  return [...new Set(sentences)].join('; ');
}

/**
 * What `summarizeEvidenceApplications` can write, as a pattern. A value it
 * passed through unknown is left out, so a caller that must not repeat foreign
 * text can tell.
 */
export function evidenceSummaryPattern(): string {
  const anyOf = (values: string[]) => `(?:${values.join('|')})`;
  const outcomes = Object.keys(OUTCOME_PAST_TENSE);
  const sentence = `${anyOf(Object.values(EVIDENCE_SOURCE_LABEL))}: ${anyOf(Object.values(EVIDENCE_STATE_PHRASE))}, `
    + `${anyOf(Object.values(OUTCOME_PAST_TENSE))} by ${anyOf(Object.values(EVIDENCE_RULE_LABEL))}(?:, set to ${anyOf(outcomes)})?`;
  return `${sentence}(?:; ${sentence})*`;
}

/**
 * Fold every application into one decision. Pure, so the worst-case-wins rule
 * and the summary sentence are unit-testable without a gate, a database, or a
 * clock.
 */
export function decideEvidenceGate(
    records: readonly SecurityEvidenceRecord[],
    applications: readonly EvidenceRuleApplication[],
): EvidenceGateDecision {
    const outcome = mostRestrictiveOutcome(applications.map((a) => a.outcome));
    return { outcome, records: [...records], applications: [...applications], summary: summarizeEvidenceApplications(applications) };
}

/**
 * Whether every record behind a decision is `current`, so the decision rested on
 * fresh, complete evidence. The inverse is the case an allowed operation must
 * leave a trace of: it went through, but something it relied on was unproven.
 */
export function isCleanEvidenceDecision(decision: EvidenceGateDecision): boolean {
    return decision.records.every((r) => supportsCleanClaim(r.state));
}
