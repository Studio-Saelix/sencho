import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { CryptoService } from './CryptoService';
import { canonicalNodeCredential } from '../helpers/nodeCredential';
import { isSeverityAtLeast } from '../utils/severity';
import { evaluatePolicyRisk, policyInputs, type PolicyBlockReason } from '../utils/policy-risk';
import { applySuppressions } from '../utils/suppression-filter';
import { SENCHO_ROLLBACK_HOLD_SQL_LIKE } from '../utils/senchoRollbackHold';
import { SERVICE_NAMED_SCAN_SQL_LIKE } from '../utils/serviceNamedScan';
import type { AuditStatsInput } from './AuditAnomalyService';
import { EXPOSURE_INTENTS, type ExposureIntent } from './network/types';
import { invalidateNodeNetworkingAggregate } from './network/networkingAggregateCache';
import { HIGH_EPSS_THRESHOLD } from './securityPosture';
import type { BackendScheduledAction } from './scheduledActionRegistry';
import { stackPatternMatches } from '../helpers/stackPattern';
import {
    parseStoredNotificationSchedule,
    type NotificationSchedule,
} from '../helpers/notificationSchedule';
import { readSnapshotFileRow, type SnapshotFileReadResult, type SnapshotFileRow } from '../helpers/snapshotFileDecrypt';
import { sanitizeForLog } from '../utils/safeLog';
import { sanitizeReasonText } from '../helpers/remoteReply';
import type { GitSourceManifestState } from '../types/gitProjectManifest';
import type { RollbackOperationKind } from '../types/rollbackGeneration';
import { collectImageIds, parseServicesJsonStrict } from './recoveryServicesJson';
import { GITOPS_DUE_INDEX_SQL, GITOPS_SCHEMA_SQL, TARGET_OPERATION_STAGE_SQL } from './gitops/schema';
import { applyRecoverySchema, type RecoverySchemaOutcome } from './recovery/schema';
import { PLACEMENT_POLICY_REASONS } from './gitops/placementPolicy';
import type { DismissalMode } from './findingDismissals/types';
import { pilotSecretFingerprint, SIGNING_SECRET_CHANGED_AT_KEY } from '../helpers/pilotSecretFingerprint';
import { applyApiTokenNodeAdministrationColumn } from './apiTokenNodeAdministration';
import { removeStoredGitStackMessages } from './gitStackMessages';

export type { SnapshotFileReadResult } from '../helpers/snapshotFileDecrypt';
export type { RollbackOperationKind } from '../types/rollbackGeneration';

function isPilotMode(): boolean {
    return process.env.SENCHO_MODE === 'pilot';
}

export interface MeshStackRow {
    id: number;
    node_id: number;
    stack_name: string;
    created_at: number;
    created_by: string | null;
    /** JSON array of `{ service, ports }` last seen while the node was reachable. */
    last_known_services?: string | null;
}

export interface Agent {
    id?: number;
    type: 'discord' | 'slack' | 'webhook' | 'apprise' | 'ntfy';
    url: string;
    enabled: boolean;
    config?: string | null;
    /** Optional user-authored JSON payload template; null = built-in payload. */
    payload_template?: string | null;
}

export interface GlobalSetting {
    key: string;
    value: string;
}

/**
 * Per-stack image-update check outcome. 'ok' = every checkable image was
 * reached; 'partial' = some checkable images errored; 'failed' = no checkable
 * image could be reached (status undeterminable). Distinguishes a failed check
 * from a confirmed "up to date".
 */
export type StackCheckStatus = 'ok' | 'partial' | 'failed';

/**
 * Per-service check outcome persisted in stack_update_status.services_json.
 * Distinct from StackCheckStatus: a service with no checkable image ref is
 * `not_checkable`, which never counts as a check failure at the aggregate
 * (stack-level) status.
 */
export type ServiceCheckStatus = 'ok' | 'partial' | 'failed' | 'not_checkable';

export interface StackServiceStatus {
    service: string;
    image: string | null;
    runtimeImages?: string[];
    hasUpdate: boolean;
    checkStatus: ServiceCheckStatus;
    lastError: string | null;
    /**
     * What the service's update detection labels did on this check: `off` when
     * `io.sencho.update.check` is false (`hasUpdate: false`, `not_checkable`),
     * `ignored` when every pending update was skipped by
     * `io.sencho.update.ignore`. Absent when no label changed the result.
     */
    detection?: 'off' | 'ignored';
    /**
     * The service image refs whose every pending candidate this check skipped
     * with `io.sencho.update.ignore`. Reporting reads `detection`; Security
     * reads this list so a skipped declared ref is not attributed to a
     * different runtime ref the service also runs.
     */
    ignoredRefs?: string[];
}

/**
 * Whether an unattended image refresh may touch a stack, recorded with the
 * update check that observed it so the Updates view can tell the truth about a
 * stack an unattended update will skip.
 */
export interface StackUpdateUnattendedPolicy {
    decision: 'allow' | 'skip';
    ineligible: { service: string; policy: string }[];
}

export interface StackUpdateDetail {
    hasUpdate: boolean;
    checkStatus: StackCheckStatus;
    lastError: string | null;
    checkedAt: number;
    /** Per-service breakdown; omitted when the stack has no persisted per-service data (no effective model available yet, or corrupt JSON). */
    services?: StackServiceStatus[];
    /** Omitted when the check did not evaluate the policy (an older node, or a check that never observed the model). */
    unattendedPolicy?: StackUpdateUnattendedPolicy;
}

const SERVICES_JSON_VERSION = 1;
const DEFAULT_RECOVERY_RETENTION_DAYS = 7;
const DEFAULT_RECOVERY_MAX_GENERATIONS = 0;
// Bounds of gitops_artifact_retry_interval_mins. The floor matches the Blueprint
// reconciler tick, below which no retry is reachable; the ceiling keeps a stored
// value from parking a target unverified for longer than a day.
const DEFAULT_ARTIFACT_RETRY_INTERVAL_MINS = 5;
const MAX_ARTIFACT_RETRY_INTERVAL_MINS = 1440;
// Bounds of gitops_history_retention_days. The window is what keeps the
// insert-only history and outbox tables from growing for the life of an
// installation; the ceiling keeps a stored value from retaining rows longer
// than a year.
const DEFAULT_GITOPS_HISTORY_RETENTION_DAYS = 30;
const MAX_GITOPS_HISTORY_RETENTION_DAYS = 365;
// How long past the history window an undrained outbox row is kept. The repair
// that drains these rows from their payload runs at startup, so a restart
// inside this grace can still announce them. A process that stays up does not
// retry them. A row still undrained after the grace is dropped so it cannot
// accumulate for ever.
const UNDRAINED_OUTBOX_GRACE_DAYS = 7;
// History and outbox rows deleted per prune pass. A first prune on a long-lived
// install has months of backlog to clear and SQLite has one writer, so an
// unbounded transaction would block every other write on the instance for its
// duration. The pass runs at the end of each monitor evaluation (every 30
// seconds), not on the 15-minute janitor, and clears the rest on later passes.
export const GITOPS_PRUNE_CHUNK_ROWS = 5000;
// What a prune may delete, in one place so the delete statement and the
// remaining-count, when developer mode runs it, can never disagree.
//
// A row older than the window is pruned unless it is the newest row of a live
// application: only a live application has a "last activity" fact to preserve.
//
// The portfolio's "last activity" fact reads `MAX(created_at)` over history
// (`latestTransitionByApplication`), and its readers select only active
// applications. Deleting an idle application's last row would silently empty its
// activity column with no change on the application itself, since polling off, a
// suspended source, a detached node and an idle Blueprint are indistinguishable
// from "no activity" once the rows are gone.
//
// Ties on created_at are broken by rowid, SQLite's insertion-order key. The id
// column is a random UUID and does not sort by recency (`latestSettledAttempt`
// already orders by rowid for that reason). One attempt's started and settled
// rows share the same envelope timestamp, so a UUID tie-break can keep the
// started row and delete the settled one. Startup recovery then treats that
// attempt as open and re-settles it. rowid keeps the later insert, which is
// the settlement. The chunk delete orders the same way, so a pass that stops
// between the two rows leaves the settlement in place.
//
// Scoped to live applications rather than to every application_id, because the
// tombstone is the only thing that outlives a stack: `gitops_applications` keeps a
// deleted or detached row as a frozen record forever, so an unscoped exemption
// would retain one history row per stack ever retired and leave exactly the
// growth this setting exists to stop. 'creating' counts as live because its rows
// are written before the application is activated, and dropping them would leave
// an application that goes live with no recorded activity at all. The application
// lookup is a primary-key seek. The newer-row probe uses
// idx_gitops_history_app_created: one seek for a later timestamp and one for
// the same timestamp, with the rowid tie applied on that second seek. A
// retired application stops after the primary-key seek.
//
// An unsettled reservation older than the window is pruned once a newer row
// exists for that application. Startup recovery then does not see it. The
// reservation survives past the window only when it is still that application's
// newest row, which is the quiet-application case. Keeping every unsettled row
// would retain attempts the store documents as staying unsettled forever.
//
// The newest row that says how the last operation of a target ended is kept as
// well, one per target of a live application. A rollback reads it to tell a
// node that still runs the selected version from one that may not. Without it,
// a node that has been quiet for longer than the window would be restored for
// no reason. A withdrawn target keeps its row too: it can come back without a
// deploy, and its own record then still names the version it had.
// idx_gitops_history_target_operation serves the newer-row probe.
const GITOPS_HISTORY_PRUNEABLE = `created_at < ?
  AND (
    -- The application is retired, so no projection reads its history.
    NOT EXISTS (
      SELECT 1 FROM gitops_applications application
      WHERE application.id = gitops_history.application_id
        AND application.lifecycle_status IN ('active','creating')
    )
    -- Or this row is neither the newest one of its application, nor the last
    -- operation of a target.
    OR (
      EXISTS (
        SELECT 1 FROM gitops_history newer
        WHERE newer.application_id = gitops_history.application_id
          AND (newer.created_at > gitops_history.created_at
               OR (newer.created_at = gitops_history.created_at AND newer.rowid > gitops_history.rowid))
      )
      AND NOT (
        ${TARGET_OPERATION_STAGE_SQL}
        AND EXISTS (
          SELECT 1 FROM gitops_target_current target
          WHERE target.application_id = gitops_history.application_id
            AND target.node_id = gitops_history.node_id
        )
        AND NOT EXISTS (
          -- The stage named below is the one of the later row: the innermost table wins.
          SELECT 1 FROM gitops_history later
          WHERE ${TARGET_OPERATION_STAGE_SQL}
            AND later.application_id = gitops_history.application_id
            AND later.node_id = gitops_history.node_id
            AND (later.created_at > gitops_history.created_at
                 OR (later.created_at = gitops_history.created_at AND later.rowid > gitops_history.rowid))
        )
      )
    )
  )`;

function isStackServiceStatus(value: unknown): value is StackServiceStatus {
    if (!value || typeof value !== 'object') return false;
    const v = value as Record<string, unknown>;
    return typeof v.service === 'string'
        && (v.image === null || typeof v.image === 'string')
        && typeof v.hasUpdate === 'boolean'
        && (v.checkStatus === 'ok' || v.checkStatus === 'partial' || v.checkStatus === 'failed' || v.checkStatus === 'not_checkable')
        && (v.lastError === null || typeof v.lastError === 'string');
}

/**
 * Parses stack_update_status.unattended_policy_json safely. A missing or corrupt
 * value means the policy was not evaluated, which the Updates view shows as no
 * policy note rather than as an allowed update.
 */
export function parseUnattendedPolicyJson(raw: string | null | undefined): StackUpdateUnattendedPolicy | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as { decision?: unknown; ineligible?: unknown };
        if (parsed?.decision !== 'allow' && parsed?.decision !== 'skip') return null;
        const ineligible = Array.isArray(parsed.ineligible)
            ? parsed.ineligible
                .filter((entry): entry is { service: string; policy: string } =>
                    !!entry && typeof entry === 'object'
                    && typeof (entry as { service?: unknown }).service === 'string'
                    && typeof (entry as { policy?: unknown }).policy === 'string')
                .map(entry => ({ service: entry.service, policy: entry.policy }))
            : [];
        return { decision: parsed.decision, ineligible };
    } catch {
        return null;
    }
}

/**
 * A stored reason written by an earlier build can still quote a resolved host
 * path or a credential from a Compose input refusal. Readers of the detail
 * projection must not serve that text to a viewer, so strip only those tokens
 * and keep the rest of the actionable sentence. New writes already sanitize at
 * the remote boundary; this is the backstop for rows written before it.
 */
function clientSafeLastError(value: string | null | undefined): string | null {
    if (value == null) return null;
    const safe = sanitizeReasonText(value);
    return safe || null;
}

/** Parses stack_update_status.services_json safely; a missing, corrupt, or version-mismatched value yields an empty list rather than throwing. */
function parseServicesJson(raw: string | null | undefined): StackServiceStatus[] {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw) as { version?: unknown; services?: unknown };
        if (parsed?.version !== SERVICES_JSON_VERSION || !Array.isArray(parsed.services)) return [];
        return parsed.services.filter(isStackServiceStatus).map(service => {
            // A detection value or ref list this version does not know drops
            // only that field, never the whole row.
            const { detection, ...rest } = service;
            const clean: StackServiceStatus = detection === undefined || detection === 'off' || detection === 'ignored'
                ? service : rest;
            if (!Array.isArray(clean.ignoredRefs)) {
                if (clean.ignoredRefs === undefined) return clean;
                const { ignoredRefs: _ignored, ...withoutRefs } = clean;
                return withoutRefs;
            }
            const ignoredRefs = clean.ignoredRefs.filter((ref): ref is string => typeof ref === 'string' && ref.length > 0);
            if (ignoredRefs.length > 0) return { ...clean, ignoredRefs };
            const { ignoredRefs: _ignored, ...withoutRefs } = clean;
            return withoutRefs;
        });
    } catch {
        return [];
    }
}

/** Write generation embedded in services_json; 0 when missing or unreadable. */
function parseServicesJsonGeneration(raw: string | null | undefined): number {
    if (!raw) return 0;
    try {
        const parsed = JSON.parse(raw) as { version?: unknown; generation?: unknown };
        if (parsed?.version !== SERVICES_JSON_VERSION) return 0;
        return typeof parsed.generation === 'number' && Number.isFinite(parsed.generation)
            ? parsed.generation
            : 0;
    } catch {
        return 0;
    }
}

function stringifyServicesJson(services: StackServiceStatus[], generation: number): string {
    return JSON.stringify({ version: SERVICES_JSON_VERSION, generation, services });
}

export interface StackAlert {
    id?: number;
    stack_name: string;
    service_name: string | null;
    metric: string;
    operator: string;
    threshold: number;
    duration_mins: number;
    cooldown_mins: number;
    last_fired_at?: number;
}

export type NodeMode = 'proxy' | 'pilot_agent';

export interface AutoHealPolicy {
    id?: number;
    node_id: number;
    proxy_entitled_until: number;
    stack_name: string;
    service_name: string | null;
    unhealthy_duration_mins: number;
    cooldown_mins: number;
    max_restarts_per_hour: number;
    auto_disable_after_failures: number;
    enabled: number;
    consecutive_failures: number;
    last_fired_at: number;
    created_at: number;
    updated_at: number;
}

export interface AutoHealHistoryEntry {
    id?: number;
    policy_id: number;
    stack_name: string;
    service_name: string | null;
    container_name: string;
    container_id: string;
    action: 'restarted' | 'skipped_user_action' | 'skipped_cooldown' | 'skipped_rate_limit' | 'failed' | 'policy_auto_disabled' | 'docker_unavailable';
    reason: string;
    success: number;
    error: string | null;
    timestamp: number;
}

/** Operator-authored fields of a stack dossier (everything the user types). */
export interface StackDossierFields {
    purpose: string;
    owner: string;
    access_urls: string;
    static_ip: string;
    vlan: string;
    firewall_notes: string;
    reverse_proxy_notes: string;
    backup_notes: string;
    upgrade_notes: string;
    recovery_notes: string;
    custom_notes: string;
}

/** A persisted stack dossier row: operator fields plus identity and timestamps. */
export interface StackDossier extends StackDossierFields {
    id?: number;
    node_id: number;
    stack_name: string;
    /** SHA-256 of the compose file's UTF-8 text at the last deploy through Sencho (baseline for temporal drift). */
    source_hash?: string | null;
    /** SHA-256 of the parsed compose model at the last deploy (ignores comments/whitespace). */
    rendered_hash?: string | null;
    /** When the drift ledger was last reconciled for this stack (re-check, deploy, or background scan); null if never. */
    last_drift_check_at?: number | null;
    created_at: number;
    updated_at: number;
}

/** A stored Compose Doctor run. Replace-on-run keeps one row per (node, stack). */
export interface PreflightRunRow {
    id: string;
    node_id: number;
    stack_name: string;
    source_hash: string | null;
    rendered_hash: string | null;
    /** JSON map of service name to image ref at run time (for until_image_change acks). */
    service_images: string | null;
    status: string;
    highest_severity: string | null;
    created_at: number;
    created_by: string | null;
    /** JSON AssuranceCoverage. Null on rows stored before coverage existed. */
    coverage?: string | null;
}

/** Per-stack per-service Compose exposure descriptor (one row per node+stack). */
export interface StackExposureRow {
    node_id: number;
    stack_name: string;
    /** JSON StackExposure from preflight/exposure.ts. */
    descriptor: string;
    computed_at: number;
}

/** One health-gate observation run, keyed by `trigger_action`. */
export interface HealthGateRunRow {
    id: string;
    node_id: number;
    stack_name: string;
    /** Named trigger_action because TRIGGER is reserved in SQLite. */
    trigger_action: 'update' | 'deploy' | 'service_update' | 'service_restore' | 'recovery' | 'rollout';
    status: 'observing' | 'passed' | 'failed' | 'unknown';
    reason: string | null;
    window_seconds: number;
    /** JSON array of per-container end states for display. */
    containers_json: string;
    started_at: number;
    ended_at: number | null;
    created_by: string | null;
    /** Additive; legacy rows default to stack. */
    target_scope: 'stack' | 'service';
    service_name: string | null;
    failure_source: 'primary' | 'collateral' | null;
    /**
     * Reserved for the GitOps deploy path: the generation live when this run
     * started. Populated from beginStack's binding argument and the deploy
     * callers pass it when their mutation was GitOps-tracked, plus recovery
     * reservations (reserveRecoveryRun); null otherwise and for legacy rows.
     * The stage-aware retry reads it to decide whether a failed stack
     * verdict belongs to the currently applied generation.
     */
    deployed_generation_id?: string | null;
    /**
     * Rollout binding for a run reserved before its apply was dispatched
     * (reserveRolloutRun). Written up front so a lost response leaves a row
     * that still names the application, intent, rollout generation, artifact
     * set, and frozen policy it was allocated for; a late verdict is only
     * consumed if those still match the target's live rollout. All null for
     * every run that was not part of a health-gated rollout.
     */
    application_id?: string | null;
    intent_revision_id?: string | null;
    rollout_generation_id?: string | null;
    artifact_set_id?: string | null;
    health_policy?: string | null;
}

/** Pre-update image snapshot enabling a manual per-service restore after a service-scoped update. */

/** How many names of a renamed stack are remembered. */
const MAX_DEPLOYED_PROJECTS = 20;

/** Full-stack update recovery generation. Separate from service_update_recovery. */
export interface StackUpdateRecoveryGenerationRow {
    id: string;
    node_id: number;
    stack_name: string;
    status: 'candidate' | 'active' | 'restored_current' | 'superseded' | 'abandoned' | 'recovery_required';
    phase: 'captured' | 'acquired' | 'handoff_committed' | 'reconciling' | 'immediate_verified';
    is_current: number;
    backup_slot_id: string | null;
    /** Generation content key (often equal to backup_slot_id / generation id). */
    content_path: string | null;
    /** Capture trigger: update | deployment | git_apply | manual_backup | unknown. */
    operation_kind: RollbackOperationKind | null;
    override_path: string | null;
    services_json: string;
    health_gate_id: string | null;
    gate_retain_until: number | null;
    artifact_expires_at: number | null;
    operation_lease_expires_at: number | null;
    created_at: number;
    updated_at: number;
    created_by: string | null;
    artifacts_retired: number;
    /** Set when an operator manually released rollback protection early (see releaseStackUpdateRecoveryGeneration). */
    released_at: number | null;
    released_by: string | null;
    gitops_generation_id?: string | null;
    gitops_artifact_set_id?: string | null;
    gitops_source_acceptance_ref?: string | null;
    /** JSON on the earlier project name the captured containers ran under; null when the files selected it. */
    earlier_project?: string | null;
    /** JSON list of keyed fingerprints of the projects that had containers of the stack; null when not recorded. */
    projects_at_capture?: string | null;
    /**
     * 1 when the captured project is one from Git, also when the point names no
     * version. Null on points of earlier releases. Read it with `isPointFromGit`.
     */
    from_git?: number | null;
}

/** Durable cleanup tombstone for stack/node deletion artifact sweep. */
export interface StackUpdateCleanupPendingRow {
    id: string;
    node_id: number | null;
    stack_name: string | null;
    status: 'prepared' | 'ready' | 'cancelled';
    target_kind: 'local_socket';
    rollback_tags_json: string;
    override_paths_json: string;
    prune_volumes_requested: number;
    /** Blueprint ID that authorized this deletion; null for manual deletes. */
    required_blueprint_id: number | null;
    created_at: number;
    updated_at: number;
}

export interface ServiceUpdateRecoveryRow {
    id: string;
    node_id: number;
    stack_name: string;
    service_name: string;
    /** JSON array of pre-update replica image snapshots (imageId + repoDigest when known). */
    replicas_json: string;
    majority_image_id: string;
    /** Audit/UI only: the tag the majority image is retagged onto during restore, never a policy scan target. */
    declared_image_ref: string;
    weak_floating_tag: number;
    health_gate_id: string | null;
    status: 'active' | 'restoring' | 'consumed' | 'expired' | 'invalidated';
    expires_at: number;
    claim_expires_at: number | null;
    created_at: number;
    created_by: string | null;
}

/** One finding within a stored preflight run. Never carries an environment value. */
export interface PreflightFindingRow {
    id: string;
    run_id: string;
    rule_id: string;
    severity: string;
    title: string;
    message: string;
    source_path: string | null;
    /** JSON {file,line,column,endLine,endColumn} of the authored source, when known. */
    source_location?: string | null;
    remediation: string | null;
    service: string | null;
    created_at: number;
    /** Assurance rule version that produced the row. Null on legacy rows. */
    rule_version?: number | null;
    subject_kind?: string | null;
    subject_key?: string | null;
}

export type PreflightAckExpiryMode = 'forever' | 'until_compose_change' | 'days' | 'until_image_change';

/** Operator acknowledgement of a specific Compose Doctor finding on a stack. */
export interface PreflightAcknowledgement {
    id: number;
    node_id: number;
    stack_name: string;
    rule_id: string;
    service: string | null;
    reason: string;
    expiry_mode: PreflightAckExpiryMode;
    expires_at: number | null;
    anchor_rendered_hash: string | null;
    anchor_image_ref: string | null;
    created_by: string;
    created_at: number;
}

/** A persisted drift finding: one service-scoped divergence, open until resolved. */
export interface StackDriftFindingRow {
    id: number;
    node_id: number;
    stack_name: string;
    service: string;
    finding_type: string;
    severity: string;
    message: string;
    expected_json: string | null;
    actual_json: string | null;
    detected_at: number;
    resolved_at: number | null;
    /** A team dismissal on this finding, kept after the row closes. All six columns are written and cleared together. */
    dismissed_by: string | null;
    dismissed_at: number | null;
    dismissed_fingerprint: string | null;
    dismissed_mode: string | null;
    dismissed_expires_at: number | null;
    dismissed_count: number | null;
}

export interface StackExposureIntentRow {
    id: number;
    node_id: number;
    stack_name: string;
    /** '' = the stack-level classification; otherwise a service name. */
    service: string;
    intent: ExposureIntent;
    updated_at: number;
    updated_by: string | null;
}

export interface Node {
    id: number;
    name: string;
    type: 'local' | 'remote';
    mode: NodeMode;
    compose_dir: string;
    is_default: boolean;
    status: 'online' | 'offline' | 'unknown';
    created_at: number;
    api_url?: string;
    api_token?: string;
    pilot_last_seen?: number | null;
    pilot_agent_version?: string | null;
    /**
     * When the hub last accepted a tunnel credential that carried both the
     * pilot-tunnel audience and the node's current enrollment generation.
     * Null means no current credential has been verified since this column
     * existed, so the node is still on a legacy credential or waiting for one.
     */
    pilot_credential_verified_at?: number | null;
    /** The enrollment generation (token hash) behind that accepted credential. */
    pilot_credential_generation?: string | null;
    /** When an operator last minted an enrollment for this node, until a reconnect proves it. */
    pilot_reenrollment_requested_at?: number | null;
    last_successful_contact?: number | null;
    /**
     * The node's per-installation identity, as reported by the node itself.
     * Null until the hub has bound one; minting refuses without it.
     */
    operator_installation_id?: string | null;
    /** When this hub bound the installation identity. */
    operator_identity_bound_at?: number | null;
    /**
     * A different identity a node presented after it was bound. Minting is
     * stopped while this is set; an operator confirms it through the refresh
     * route, which never auto-binds a changed value.
     */
    operator_pending_installation_id?: string | null;
    operator_pending_identity_at?: number | null;
    /**
     * The hub key ids the node last reported on an authenticated tunnel
     * connect, comma separated, and when it reported them. Advisory display
     * only: never an input to minting, and kept after disconnect like
     * `pilot_last_seen`.
     */
    operator_reported_key_ids?: string | null;
    operator_reported_at?: number | null;
    /**
     * The retired hub key ids the node reported on that same connect. Null
     * while the trusted list is set means the agent sent no retired header:
     * it predates retirement and cannot enforce it. An empty string means the
     * agent can enforce retirement and holds no retired pin.
     */
    operator_reported_retired_key_ids?: string | null;
    cordoned: boolean;
    cordoned_at: number | null;
    cordoned_reason: string | null;
}

export interface OperatorKeyRetirementAckRow {
    node_id: number;
    kid: string;
    /** The node's last answer, or `failed` when it could not be reached or refused. */
    result: string;
    attempted_at: number;
    /** Set only when the node answered with a result that proves the key is not accepted. */
    acked_at: number | null;
    /** The installation identity bound when the ack was taken; a changed identity voids it. */
    installation_id: string | null;
    /** Fingerprint of the node's URL when the answer was taken; a node pointed elsewhere voids it. */
    target: string;
}

export interface PilotEnrollment {
    node_id: number;
    token_hash: string;
    expires_at: number;
    used_at: number | null;
    /** Fingerprint of the signing secret that created this row; never the secret. */
    secret_fingerprint?: string | null;
}

/**
 * Per-node state of the assisted legacy-credential migration (workflow A).
 *
 * `armed` is a bounded window an operator opened; `accepted` means the hub
 * took exactly one legacy handshake and handed back a new-shape credential;
 * `verified` is terminal and means the agent reconnected with that new
 * credential; `failed` is terminal and never re-arms. There is no row for a
 * node that was never armed.
 */
export type PilotMigrationState = 'armed' | 'accepted' | 'verified' | 'failed';

export type PilotMigrationAction = 'arm' | 'send' | 'accept' | 'verify' | 'fail' | 'replaced' | 'refused';

export interface PilotMigrationRow {
    node_id: number;
    state: PilotMigrationState;
    armed_at: number;
    expires_at: number;
    authorized_by: string;
    attestation: string;
    window_seconds: number;
    source_generation: string;
    secret_fingerprint: string | null;
    legacy_fingerprint: string | null;
    legacy_iat: number | null;
    accepted_at: number | null;
    accepted_peer: string | null;
    accepted_agent_version: string | null;
    new_generation: string | null;
    new_generation_prefix: string | null;
    verified_at: number | null;
    verified_peer: string | null;
    verified_agent_version: string | null;
    failed_at: number | null;
    failure_reason: string | null;
    race_signal: string | null;
    /** A reconnect with the minted credential after the window had already failed. */
    late_verified_at: number | null;
    late_verified_peer: string | null;
    late_verified_agent_version: string | null;
    updated_at: number;
}

export interface PilotMigrationEvent {
    id: number;
    node_id: number;
    at: number;
    actor: string;
    action: PilotMigrationAction;
    legacy_fingerprint: string | null;
    generation_prefix: string | null;
    peer_address: string | null;
    agent_version: string | null;
    detail: string | null;
}

/** Lifecycle of one approved bootstrap execution. See NodeBootstrapOperationService. */
export type NodeBootstrapOperationState =
    | 'rechecking'
    | 'running'
    | 'enrolling'
    | 'enrolled'
    | 'blocked'
    | 'failed'
    | 'partial'
    | 'cancelled'
    | 'outcome_unknown'
    | 'recovery_required';

export interface NodeBootstrapOperation {
    id: string;
    target_key: string;
    host: string;
    port: number;
    username: string;
    address: string;
    target_name: string;
    host_key_fingerprint: string;
    compose_dir: string;
    agent_dir: string;
    plan_json: string;
    plan_digest: string;
    approved_by: string;
    approved_at: number;
    attempt: number;
    state: NodeBootstrapOperationState;
    stage: string | null;
    step: string | null;
    node_id: number | null;
    /** 1 once a step may have changed the host; never reset. */
    changes_made: 0 | 1;
    /** 1 once the start step began, so the Pilot container may exist. */
    agent_started: 0 | 1;
    /** 1 while the operation holds its target (the per-target lock). */
    active: 0 | 1;
    cancel_requested: 0 | 1;
    error_code: string | null;
    error_message: string | null;
    enrollment_expires_at: number | null;
    created_at: number;
    updated_at: number;
    finished_at: number | null;
}

export type NodeBootstrapEventStatus = 'started' | 'done' | 'skipped' | 'failed' | 'unknown' | 'info';

/**
 * Readiness of a bootstrapped node, judged by the hub from the Pilot's own
 * report (see NodeReadinessService). `provisional` until the first check
 * runs; `ready` only when no gate failed or was unknown on a fresh report
 * (a warning does not block).
 */
export type NodeReadinessState = 'provisional' | 'verifying' | 'ready' | 'not_ready';

export interface NodeReadinessRow {
    node_id: number;
    operation_id: string | null;
    /** The hub URL the bootstrap plan configured the Pilot with; kept here because finished operations are pruned. */
    hub_url: string | null;
    state: NodeReadinessState;
    /** JSON array of the gates of the last finished check, or null before the first one. */
    gates_json: string | null;
    /** The last check's verdict for this enrollment; kept when a dropped tunnel demotes the state, so a reconnect that confirms it is not news. */
    verdict: 'ready' | 'not_ready' | null;
    agent_version: string | null;
    checked_at: number | null;
    updated_at: number;
}

export interface NodeBootstrapEvent {
    id: number;
    operation_id: string;
    attempt: number;
    at: number;
    stage: string | null;
    step: string | null;
    status: NodeBootstrapEventStatus;
    message: string;
    detail: string | null;
}

/**
 * Progress a running operation records about itself. Lifecycle, lock and
 * approval columns are not here: they change only through
 * `transitionNodeBootstrapOperation`, a compare-and-set on the state.
 */
export type NodeBootstrapOperationProgress = Partial<Pick<NodeBootstrapOperation,
    'stage' | 'step' | 'node_id' | 'changes_made' | 'agent_started' | 'cancel_requested' | 'enrollment_expires_at'>>;

/** What a state transition may also write. The identity columns (target, host, key, directories) never change after insert. */
export type NodeBootstrapOperationTransition = NodeBootstrapOperationProgress & Partial<Pick<NodeBootstrapOperation,
    'state' | 'active' | 'error_code' | 'error_message' | 'finished_at' | 'attempt' | 'plan_json'
    | 'plan_digest' | 'approved_by' | 'approved_at'>>;

const BOOTSTRAP_OPERATION_COLUMNS: ReadonlyArray<keyof NodeBootstrapOperation> = [
    'id', 'target_key', 'host', 'port', 'username', 'address', 'target_name', 'host_key_fingerprint',
    'compose_dir', 'agent_dir', 'plan_json', 'plan_digest', 'approved_by', 'approved_at', 'attempt', 'state',
    'stage', 'step', 'node_id', 'changes_made', 'agent_started', 'active', 'cancel_requested', 'error_code',
    'error_message', 'enrollment_expires_at', 'created_at', 'updated_at', 'finished_at',
];
const BOOTSTRAP_OPERATION_COLUMN_SET: ReadonlySet<string> = new Set(BOOTSTRAP_OPERATION_COLUMNS);

/** `column = ?` assignments for the keys of `updates`, each checked against the fixed column list. */
function bootstrapAssignments(updates: NodeBootstrapOperationTransition): { assignments: string[]; values: Array<string | number | null> } {
    const assignments: string[] = [];
    const values: Array<string | number | null> = [];
    for (const [key, value] of Object.entries(updates)) {
        if (value === undefined) continue;
        if (!BOOTSTRAP_OPERATION_COLUMN_SET.has(key) || key === 'id') {
            throw new Error(`Unknown bootstrap operation column: ${key}`);
        }
        assignments.push(`${key} = ?`);
        values.push(value as string | number | null);
    }
    return { assignments, values };
}

/** Trust-on-first-use pin for a bootstrap SSH host key, keyed by host and port. */
export interface NodeBootstrapTrust {
    host: string;
    port: number;
    fingerprint: string;
    algorithm: string;
    approved_by: string | null;
    approved_at: number;
    last_seen_at: number;
}

export interface Label {
    id: number;
    node_id: number;
    name: string;
    color: string;
}

export type WebhookAction = 'deploy' | 'restart' | 'stop' | 'start' | 'pull' | 'git-pull';

export interface Webhook {
    id?: number;
    node_id: number;
    name: string;
    stack_name: string;
    action: WebhookAction;
    secret: string;
    enabled: boolean;
    created_at: number;
    updated_at: number;
}

export type GitSourceAuthType = 'none' | 'token' | 'deploy_key';

/**
 * The ordered set of local compose files actually materialized on disk for a
 * stack, plus the optional project directory. This is the deploy-time source of
 * truth: the deploy/lifecycle path, the mesh service, and the image-update path all
 * read it (never the configured `compose_paths`), so a saved-but-not-yet-applied config change does
 * not alter runtime until apply writes the files. `null` (the default) means a
 * plain single-file stack that uses docker compose auto-discovery, byte-identical
 * to pre-multi-file behavior.
 */
export interface GitSourceAppliedSpec {
    files: string[];            // ordered local relative compose filenames (files[0] is always compose.yaml)
    contextDir: string | null;  // optional project dir within the stack, passed as --project-directory
}

export interface StackGitSource {
    id?: number;
    stack_name: string;
    repo_url: string;
    branch: string;
    compose_path: string;           // primary repo path; kept in sync with compose_paths[0] for back-compat readers
    compose_paths: string[];        // ordered repo-relative compose paths; normalized to [compose_path] for legacy rows
    context_dir: string | null;     // configured project dir within the repo
    sync_env: boolean;
    env_path: string | null;
    auth_type: GitSourceAuthType;
    encrypted_token: string | null;
    encrypted_deploy_key: string | null;
    ssh_known_hosts_entry: string | null;
    ssh_host_key_fingerprint: string | null;
    encrypted_ca_bundle: string | null;
    auto_apply_on_webhook: boolean;
    auto_deploy_on_apply: boolean;
    last_applied_commit_sha: string | null;
    last_applied_content_hash: string | null;
    pending_commit_sha: string | null;
    pending_compose_content: string | null;
    pending_env_content: string | null;
    pending_fetched_at: number | null;
    last_debounce_at: number | null;
    applied_deploy_spec: GitSourceAppliedSpec | null;  // deploy-time materialized file set; null = single-file auto-discovery
    manifest_version: number | null;                   // cache of the managed-project manifest's manifestVersion (file is the source of truth)
    manifest_state: GitSourceManifestState | null;     // DB-only enum, wider than the file state; see types/gitProjectManifest.ts
    manifest_generation: string | null;                // stack-relative path of the applied generation dir
    pending_plan_fingerprint: string | null;
    pending_plan_blocked: boolean | null;
    pending_plan_summary: string | null;
    last_plan_fingerprint: string | null;
    last_plan_outcome: string | null;
    encrypted_source_policy?: 'allow_plaintext' | 'require_encrypted' | null;
    created_at: number;
    updated_at: number;
}

export interface WebhookExecution {
    id?: number;
    webhook_id: number;
    action: string;
    status: 'success' | 'failure';
    trigger_source: string | null;
    duration_ms: number | null;
    error: string | null;
    executed_at: number;
}

export type AuthProvider = 'local' | 'ldap' | 'oidc_google' | 'oidc_github' | 'oidc_okta' | 'oidc_custom';

// Source of truth for the role set. UserRole derives from it so the union and
// the runtime list cannot drift (adding a role here updates both).
export const USER_ROLES = ['admin', 'viewer', 'deployer', 'node-admin', 'auditor'] as const;
export type UserRole = typeof USER_ROLES[number];
/** Narrow an untrusted string (e.g. a proxied role header) to a known UserRole. */
export function isUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (USER_ROLES as readonly string[]).includes(value);
}
export type ResourceType = 'stack' | 'node';

export interface User {
    id: number;
    username: string;
    password_hash: string;
    role: UserRole;
    auth_provider: AuthProvider;
    provider_id: string | null;
    email: string | null;
    token_version: number;
    created_at: number;
    updated_at: number;
}

export type UserSessionKind = 'session' | 'mfa_pending';

/** A row of `user_sessions`. Timestamps are epoch milliseconds. */
export interface UserSession {
    id: string;
    user_id: number;
    kind: UserSessionKind;
    remember: number;
    created_at: number;
    last_refreshed_at: number;
    expires_at: number;
    revoked_at: number | null;
}

export interface UserMfa {
    user_id: number;
    enabled: number;
    totp_secret_encrypted: string | null;
    backup_codes_json: string | null;
    sso_enforce_mfa: number;
    failed_attempts: number;
    locked_until: number | null;
    created_at: number;
    updated_at: number;
}

export type UserMfaUpdate = Partial<{
    enabled: boolean;
    totp_secret_encrypted: string | null;
    backup_codes_json: string | null;
    sso_enforce_mfa: boolean;
    failed_attempts: number;
    locked_until: number | null;
}>;

export interface RoleAssignment {
    id: number;
    user_id: number;
    role: UserRole;
    resource_type: ResourceType;
    resource_id: string;
    /** Required for stack scopes; null for node scopes. */
    node_id: number | null;
    created_at: number;
}

export interface SSOConfig {
    id: number;
    provider: string;
    enabled: number;
    config_json: string;
    created_at: number;
    updated_at: number;
}

export interface NotificationHistory {
    id?: number;
    level: 'info' | 'warning' | 'error';
    category?: string;
    message: string;
    timestamp: number;
    is_read: boolean;
    dispatch_error?: string;
    stack_name?: string;
    container_name?: string;
    actor_username?: string | null;
    suppression_match?: string | null;
    /**
     * The routing keys this alert was routed with, recorded after dispatch.
     * JSON in the column; parsed here.
     */
    route_keys?: string[] | null;
    /** The GitOps operation this notification reports on, if any. */
    gitops_operation_id?: string | null;
    /**
     * Unique across all notifications when set. Lets fanout repair re-run
     * safely: inserting the same key again is a no-op that returns the
     * existing row instead of creating a duplicate.
     */
    dedupe_key?: string | null;
}

export interface FleetSnapshot {
    id: number;
    description: string;
    created_by: string;
    node_count: number;
    stack_count: number;
    skipped_nodes: string; // JSON: Array<{ nodeId; nodeName; reason }>
    skipped_stacks: string; // JSON: Array<{ nodeId; nodeName; stackName; reason }>
    created_at: number;
    /** 1 when the snapshot captured Stack Dossier metadata, 0 otherwise. The
     *  encrypted blob itself is never projected into list/detail rows; read it
     *  with getSnapshotDocumentation(). */
    has_documentation: number;
    /** Instance that captured this snapshot. NULL for a locally captured
     *  snapshot; set on import so restore never confuses archived node ids
     *  with this installation's nodes. */
    source_instance_id: string | null;
    /** 'local' for a snapshot this installation captured, 'imported' for one
     *  read from an archive. A NULL source_instance_id on an imported row
     *  means the archive could not name its source, which still requires a
     *  mapping. */
    origin: 'local' | 'imported';
    /** 0 when the source archive predates partial-capture warnings, so an
     *  empty skipped_stacks list means "not recorded", not "none skipped". */
    warnings_known: number;
}

export interface FleetSnapshotFile {
    id: number;
    snapshot_id: number;
    node_id: number;
    node_name: string;
    stack_name: string;
    filename: string;
    content: string;
}

export type DriftMode = 'observe' | 'suggest' | 'enforce';
export type BlueprintClassification = 'stateless' | 'stateful' | 'unknown';
export type BlueprintDeploymentStatus =
    | 'pending'
    | 'pending_state_review'
    | 'deploying'
    | 'active'
    | 'drifted'
    | 'correcting'
    | 'repair_held'
    | 'failed'
    | 'withdrawing'
    | 'withdrawn'
    | 'evict_blocked'
    | 'name_conflict';

export type BlueprintSelector =
    | { type: 'labels'; any: string[]; all: string[] }
    | { type: 'nodes'; ids: number[] };

export interface NodeLabelRow {
    id: number;
    node_id: number;
    label: string;
    created_at: number;
}

export interface Blueprint {
    id: number;
    name: string;
    description: string | null;
    compose_content: string;
    selector: BlueprintSelector;
    drift_mode: DriftMode;
    classification: BlueprintClassification;
    classification_reasons: string[];
    enabled: boolean;
    revision: number;
    created_at: number;
    updated_at: number;
    created_by: string | null;
    pinned_node_id: number | null;
    approval_status: 'pending' | 'approved';
    approved_intent_fingerprint: string | null;
    approved_blast_json: string | null;
    approved_at: number | null;
    approved_by: string | null;
    content_origin: 'inline' | 'git';
    application_id: string | null;
}

export interface BlueprintDeployment {
    id: number;
    blueprint_id: number;
    node_id: number;
    status: BlueprintDeploymentStatus;
    applied_revision: number | null;
    last_deployed_at: number | null;
    last_checked_at: number | null;
    last_drift_at: number | null;
    drift_summary: string | null;
    last_error: string | null;
}

export interface BlueprintDeploymentStatusCount {
    blueprint_id: number;
    status: BlueprintDeploymentStatus;
    count: number;
}

export interface AuditLogEntry {
    id: number;
    timestamp: number;
    username: string;
    method: string;
    path: string;
    status_code: number;
    node_id: number | null;
    ip_address: string;
    summary: string;
    /** Hub operator for remote console_session bridges; null/absent for direct sessions. */
    acting_as?: string | null;
    /** The hub user's username, in its own field. Never the local username column. */
    operator_username?: string | null;
    /** The hub user's id, as text, in its own field. Never the local user_id column. */
    operator_id?: string | null;
    /** The hub instance that signed the operator assertion. */
    operator_hub_instance?: string | null;
    /** The signed correlation id, pairing this row with the hub's. */
    correlation_id?: string | null;
    /** How a v2 operator assertion was authorized: a session or an enabled token. */
    operator_credential?: string | null;
    /** The API token row id that authorized a v2 token assertion. Stable across renames. */
    operator_token_id?: string | null;
    /** The token name at the time of the action, recorded on the hub row. */
    operator_token_name?: string | null;
}

export interface SecretRow {
    id: number;
    name: string;
    description: string;
    current_version: number;
    created_at: number;
    created_by: string;
    updated_at: number;
}

export interface SecretVersionRow {
    id: number;
    secret_id: number;
    version: number;
    encrypted_payload: string;
    key_count: number;
    created_at: number;
    created_by: string;
    note: string;
}

export type SecretPushStatus = 'ok' | 'failed' | 'skipped';

/** A write was refused because the bundle moved on since the caller read it. */
export class SecretVersionConflictError extends Error {
    constructor(public readonly currentVersion: number) {
        super(`Secret is at version ${currentVersion}`);
        this.name = 'SecretVersionConflictError';
    }
}

export interface SecretPushRow {
    id: number;
    secret_id: number;
    version: number;
    push_id: string;
    node_id: number;
    stack_name: string;
    env_file_basename: string;
    status: SecretPushStatus;
    error: string;
    added_count: number;
    changed_count: number;
    unchanged_count: number;
    pushed_by: string;
    pushed_at: number;
}

/**
 * Every scope a token can hold. One list shared by the create route, the
 * enforcement gate and the tests so a new scope cannot be accepted at creation
 * and denied everywhere else by omission.
 */
export const API_TOKEN_SCOPES = [
    'read-only',
    'deploy-only',
    'full-admin',
    'observe-only',
] as const;

export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];

/**
 * Map an API token's scope to the synthesized user role used during request
 * authorization. `observe-only` resolves to `viewer` like `read-only`; the
 * narrower reach comes from the scope gate, not from a different role.
 */
export const API_TOKEN_SCOPE_TO_ROLE: Record<ApiTokenScope, UserRole> = {
    'read-only': 'viewer',
    'deploy-only': 'deployer',
    'full-admin': 'admin',
    'observe-only': 'viewer',
};

export interface ApiToken {
    id: number;
    token_hash: string;
    name: string;
    scope: ApiTokenScope;
    user_id: number;
    created_at: number;
    last_used_at: number | null;
    expires_at: number | null;
    revoked_at: number | null;
    /**
     * Explicit administrator grant of node-wide administrative authority within
     * the session-gated route set. Additive and default off. A NULL value lent by
     * an older row or a partial migration reads as off; only `1` is on.
     */
    node_administration?: number | null;
}

export interface ScheduledTask {
    id: number;
    name: string;
    target_type: 'stack' | 'fleet' | 'system' | 'container';
    target_id: string | null;
    node_id: number | null;
    action: BackendScheduledAction;
    cron_expression: string;
    enabled: number;
    created_by: string;
    /** The user ID who created this schedule. Null for legacy rows (pre-RBAC) where username resolution failed at migration time. */
    creator_user_id: number | null;
    created_at: number;
    updated_at: number;
    last_run_at: number | null;
    next_run_at: number | null;
    last_status: string | null;
    last_error: string | null;
    prune_targets: string | null;
    target_services: string | null;
    prune_label_filter: string | null;
    /** Optional dynamic target selector; currently only 'stack-label'. */
    selector_type: string | null;
    /** Selector payload (e.g. Stack Label name when selector_type is stack-label). */
    selector_value: string | null;
    delete_after_run?: number;
    // Absolute epoch-ms fire time for a one-time ('once') schedule. A 5-field
    // cron has no year field, so the chosen instant (including year) is persisted
    // here and survives disable/enable and edit, where the cron alone would
    // collapse to the next annual occurrence. Null for recurring schedules.
    run_at?: number | null;
}

export interface ScheduledTaskRun {
    id: number;
    task_id: number;
    started_at: number;
    completed_at: number | null;
    status: 'running' | 'success' | 'failure';
    output: string | null;
    error: string | null;
    triggered_by: 'scheduler' | 'manual';
}

export type RegistryType = 'dockerhub' | 'ghcr' | 'ecr' | 'custom';

export interface Registry {
    id: number;
    name: string;
    url: string;
    type: RegistryType;
    username: string;
    secret: string;
    aws_region: string | null;
    created_at: number;
    updated_at: number;
}

/** Parse a JSON array column of routing keys, tolerating a malformed row. */
function parseRouteKeysColumn(value: unknown): string[] | null {
    if (typeof value !== 'string' || value.length === 0) return null;
    try {
        const parsed: unknown = JSON.parse(value);
        if (!Array.isArray(parsed)) return null;
        const keys = parsed.filter((key): key is string => typeof key === 'string' && key.length > 0);
        return keys.length > 0 ? keys : null;
    } catch {
        // A corrupt column is treated as "no keys", which matches every alert
        // exactly as an unfiltered rule does, never as a rule that matches none.
        return null;
    }
}

export interface NotificationRoute {
    id: number;
    name: string;
    node_id: number | null;
    stack_patterns: string[];
    label_ids: number[] | null;
    categories: string[] | null;
    levels: ('info' | 'warning' | 'error')[] | null;
    /**
     * Routing rules match an alert only when one of these keys intersects the
     * alert's keys. Null or empty matches every alert, as before.
     */
    route_keys?: string[] | null;
    channel_type: 'discord' | 'slack' | 'webhook' | 'apprise' | 'ntfy';
    channel_url: string;
    config?: string | null;
    priority: number;
    enabled: boolean;
    created_at: number;
    updated_at: number;
}

export type NotificationSuppressionAppliesTo = 'bell' | 'external' | 'both';

/** Hub-authored replica retraction: permanent never clears; recoverable is LWW-ordered. */
export type NotificationSuppressionRetractionKind = 'permanent' | 'recoverable';

export interface NotificationSuppressionRetraction {
    kind: NotificationSuppressionRetractionKind;
    /** Hub rule.updated_at at retraction time; compared only to hub versions, never receiver clocks. */
    source_updated_at: number;
}

export interface NotificationSuppressionRuleTombstone {
    id: number;
    deleted_at: number;
    kind: NotificationSuppressionRetractionKind;
    source_updated_at: number;
}

export type SuppressionReplicaWriteOutcome =
    | 'applied'
    | 'ignored_stale'
    | 'ignored_permanent_tombstone'
    | 'ignored_recoverable_watermark';

export type SuppressionReplicaDeleteOutcome = 'applied' | 'ignored_stale';

export interface NotificationSuppressionPendingRetraction {
    rule_id: number;
    node_id: number;
    kind: NotificationSuppressionRetractionKind;
    source_updated_at: number;
    created_at: number;
    updated_at: number;
    attempts: number;
    last_error: string | null;
}

/** Fail closed: anything other than recoverable is permanent. */
function normalizeSuppressionRetractionKind(kind: unknown): NotificationSuppressionRetractionKind {
    return kind === 'recoverable' ? 'recoverable' : 'permanent';
}

/** Coerce tombstone watermarks for merge/read; invalid values become 0. */
function safeTombstoneSourceUpdatedAt(value: unknown): number {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : 0;
}

export interface NotificationSuppressionRule {
    id: number;
    name: string;
    node_id: number | null;
    stack_patterns: string[];
    label_ids: number[] | null;
    categories: string[] | null;
    levels: ('info' | 'warning' | 'error')[] | null;
    applies_to: NotificationSuppressionAppliesTo;
    enabled: boolean;
    expires_at: number | null;
    /** Null = always in window (legacy). Ignored when scheduleInvalid. */
    schedule: NotificationSchedule | null;
    /** True when stored JSON is non-null but corrupt; must not suppress. */
    scheduleInvalid: boolean;
    created_at: number;
    updated_at: number;
}

export type VulnSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';
export type VulnScanStatus = 'in_progress' | 'completed' | 'failed';
export type VulnScanTrigger = 'manual' | 'scheduled' | 'deploy' | 'deploy-preflight';

/**
 * Decision recorded when a scan is evaluated against the matching policy.
 * Persisted as JSON on `vulnerability_scans.policy_evaluation` so the UI
 * can surface a banner on the scan details sheet without re-running the
 * match. `violated=false` rows exist too (informational), which is why
 * presence of the field does not mean "blocked".
 */
export interface PolicyEvaluation {
    policyId: number;
    policyName: string;
    maxSeverity: VulnSeverity;
    // Inputs that actually matched (severity / kev / fixable). Empty when not
    // violated. Lets the scan banner name the reason instead of always citing a
    // severity threshold the policy may not have gated on.
    reasons: PolicyBlockReason[];
    violated: boolean;
    evaluatedAt: number;
}

export interface VulnerabilityScan {
    id: number;
    node_id: number;
    image_ref: string;
    image_digest: string | null;
    /**
     * The platform of the image this scan read (`linux/amd64`,
     * `linux/arm/v7`, ...), or null when the path did not record one.
     *
     * A multi-arch reference stores its children under one index digest, so
     * the deploy gate's cache lookup keys on this too: a cached row may only
     * answer for the image it scanned.
     */
    platform?: string | null;
    scanned_at: number;
    total_vulnerabilities: number;
    critical_count: number;
    high_count: number;
    medium_count: number;
    low_count: number;
    unknown_count: number;
    fixable_count: number;
    secret_count: number;
    misconfig_count: number;
    scanners_used: string;
    highest_severity: VulnSeverity | null;
    os_info: string | null;
    /** 1 when the scan read OS or language packages, 0 when it read none, null when unknown (older rows, scans that did not run the vulnerability scanner). */
    packages_read?: number | null;
    trivy_version: string | null;
    scan_duration_ms: number | null;
    triggered_by: VulnScanTrigger;
    status: VulnScanStatus;
    error: string | null;
    stack_context: string | null;
    // JSON-encoded PolicyEvaluation; null if never evaluated.
    policy_evaluation: string | null;
    /**
     * Epoch ms of the Trivy vulnerability-database build these findings came
     * from, or null for a row written before revisions were recorded. The deploy
     * gate reuses a cached scan only when this matches the database Trivy holds.
     * Optional on the type because rows read back from SQLite always carry it
     * (null when unset), while a fixture may describe a scan without one.
     */
    vuln_db_updated_at?: number | null;
    /**
     * The ID of the image the scanner read, as its report gives it. Null for an
     * older row, a report that names none, and a row of a project with decrypted
     * values.
     */
    scanned_image_id?: string | null;
}

// Fail-closed allowlist of the scanners_used values that ran the vulnerability
// scanner. Image scans store vuln/secret joins from normalizeScanners (TrivyService),
// while compose scans store 'config' directly; listing only the vuln-bearing sets
// means any other value (secret-only, config, or a future literal) is excluded, so
// a clean vuln read can never be a secret-only or config scan in disguise.
export const VULN_BEARING_SCANNER_SETS = ['vuln', 'vuln,secret'] as const;

const VALID_BLOCK_REASONS: ReadonlySet<PolicyBlockReason> = new Set(['severity', 'kev', 'fixable']);

export function parsePolicyEvaluation(raw: string | null | undefined): PolicyEvaluation | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as PolicyEvaluation;
        if (typeof parsed.policyId !== 'number' || typeof parsed.policyName !== 'string') {
            return null;
        }
        // Rows persisted before reason tracking lack `reasons`; default to empty
        // and keep only the known inputs so a stray stored value cannot reach the
        // banner or alert text.
        parsed.reasons = Array.isArray(parsed.reasons)
            ? parsed.reasons.filter((r) => VALID_BLOCK_REASONS.has(r))
            : [];
        return parsed;
    } catch {
        return null;
    }
}

export interface VulnerabilityDetail {
    id: number;
    scan_id: number;
    vulnerability_id: string;
    pkg_name: string;
    installed_version: string;
    fixed_version: string | null;
    severity: VulnSeverity;
    title: string | null;
    description: string | null;
    primary_url: string | null;
    // Scan-intrinsic enrichment captured from Trivy. Optional because older rows
    // (pre-enrichment) and callers that don't enrich omit them; the insert binds
    // null. `status` is the posture-relevant one (fixed / will_not_fix / ...).
    status?: string | null;
    cvss_score?: number | null;
    cvss_vector?: string | null;
    cvss_source?: string | null;
    vendor_severity?: VulnSeverity | null;
    purl?: string | null;
    pkg_path?: string | null;
    layer_digest?: string | null;
}

export interface SecretFinding {
    id: number;
    scan_id: number;
    rule_id: string;
    category: string | null;
    severity: VulnSeverity;
    title: string | null;
    target: string;
    start_line: number | null;
    end_line: number | null;
    match_excerpt: string | null;
}

export interface MisconfigFinding {
    id: number;
    scan_id: number;
    rule_id: string;
    check_id: string | null;
    severity: VulnSeverity;
    title: string | null;
    message: string | null;
    resolution: string | null;
    target: string;
    primary_url: string | null;
}

export interface ScanPolicy {
    id: number;
    name: string;
    node_id: number | null;
    node_identity: string;
    stack_pattern: string | null;
    max_severity: VulnSeverity;
    block_on_deploy: number;
    enabled: number;
    replicated_from_control: number;
    /** Block when an image's highest non-suppressed severity meets max_severity. */
    block_on_severity: number;
    /** Block when any non-suppressed CVE is in the CISA known-exploited (KEV) set. */
    block_on_kev: number;
    /** Block when any non-suppressed Critical/High finding has a fix available. */
    block_on_fixable: number;
    created_at: number;
    updated_at: number;
}

export interface FleetSyncStatus {
    node_id: number;
    resource: string;
    last_success_at: number | null;
    last_failure_at: number | null;
    last_error: string | null;
    sticky_error_code: string | null;
    sticky_error_expected: string | null;
    sticky_error_got: string | null;
}

export interface CveSuppression {
    id: number;
    cve_id: string;
    pkg_name: string | null;
    image_pattern: string | null;
    reason: string;
    created_by: string;
    created_at: number;
    expires_at: number | null;
    replicated_from_control: number;
    // Triage decision layered on the suppression. Optional on inputs (callers may
    // omit them; the insert defaults `status` to 'accepted', the back-compat value
    // for pre-triage rows). `justification` is an optional OpenVEX reason code.
    status?: string;
    justification?: string | null;
}

/**
 * Operator-acknowledged misconfiguration finding. Acknowledgements match by
 * rule_id and an optional stack_pattern glob, are applied at read time, and
 * never modify the persisted finding row. Mirrors `cve_suppressions` shape.
 */
export interface MisconfigAcknowledgement {
    id: number;
    rule_id: string;
    stack_pattern: string | null;
    reason: string;
    created_by: string;
    created_at: number;
    expires_at: number | null;
    replicated_from_control: number;
}

/** Read-time exploit intelligence joined to a CVE id (CveIntelService cache). */
export interface CveIntel {
    kev: boolean;
    kevDate: string | null;
    epssScore: number | null;
    epssPercentile: number | null;
}

export interface ScanSummary {
    image_ref: string;
    highest_severity: VulnSeverity | null;
    total: number;
    critical: number;
    high: number;
    medium: number;
    low: number;
    unknown: number;
    fixable: number;
    secret_count: number;
    misconfig_count: number;
    scanned_at: number;
    scan_id: number;
    /**
     * Operating system the vulnerability scanner recognised in the image, or
     * null when it found none.
     */
    os_info: string | null;
    /**
     * Whether the scan read OS or language packages: true when it did, false
     * when it read none (a binary copied onto an empty base), null when that is
     * not known. False and null both mean an empty result is not evidence.
     */
    packages_read: boolean | null;
}

// Audit log buffering: writes are batched into a transaction either after
// AUDIT_LOG_FLUSH_INTERVAL_MS or once the buffer hits AUDIT_LOG_FLUSH_THRESHOLD,
// whichever comes first. Without this, every mutating /api/* request runs an
// individual INSERT and serializes against other writers under burst load
// (SQLite's single-writer model). All read paths (getAuditLogs,
// getAuditLogsInRange, cleanupOldAuditLogs) drain the buffer first so callers
// always observe a consistent view.
const AUDIT_LOG_FLUSH_INTERVAL_MS = 1_000;
const AUDIT_LOG_FLUSH_THRESHOLD = 100;

// Upper bound on the rows the anomaly baseline / stats computations pull into
// memory for a single request. The audit table grows unbounded within the
// retention window, and the analysis paths run on every list page and every
// stats refresh, so without a cap a busy fleet would scan the whole window into
// a JS array each time. When the window holds more than this, the most-recent
// rows are used and baselines become an approximation over recent activity.
export const AUDIT_ANOMALY_HISTORY_CAP = 20_000;

export const PILOT_METRICS_COUNTERS_KEY = 'pilot_metrics_counters';

/** A hub's pin of a remote node's sealing key, with its sealed-delivery trust. */
export interface NodeSealingPin {
    pubkey: string;
    fingerprint: string;
    registeredAt: number;
    /** Pinned or re-confirmed over a confidential transport, or confirmed by an Admin. */
    confidential: boolean;
    confirmedBy: string | null;
    confirmedAt: number | null;
}

export type SealedSecretRecordState = 'present' | 'deleted';

/** A node's record of the one secret file a purpose holds. */
export interface SealedSecretRecord {
    purpose: string;
    slot: string;
    generation: number;
    state: SealedSecretRecordState;
    /** Node-keyed HMAC of the secret; null once deleted. Never computable off the node. */
    fingerprint: string | null;
    acceptedAt: number;
}

interface SealedSecretRecordRow {
    purpose: string;
    slot: string;
    generation: number;
    state: SealedSecretRecordState;
    fingerprint: string | null;
    accepted_at: number;
}

function toSealedSecretRecord(row: SealedSecretRecordRow): SealedSecretRecord {
    return {
        purpose: row.purpose,
        slot: row.slot,
        generation: row.generation,
        state: row.state,
        fingerprint: row.fingerprint,
        acceptedAt: row.accepted_at,
    };
}

export type SealedSecretDeliveryState = 'sending' | 'delivered' | 'removing' | 'removed';

/** A hub's record of the last delivery or removal it started for a node and purpose. */
export interface SealedSecretDeliveryRow {
    nodeId: number;
    purpose: string;
    slot: string;
    generation: number;
    state: SealedSecretDeliveryState;
    operationId: string;
    requestedBy: string;
    updatedAt: number;
}

interface SealedSecretDeliveryDbRow {
    node_id: number;
    purpose: string;
    slot: string;
    generation: number;
    state: SealedSecretDeliveryState;
    operation_id: string;
    requested_by: string;
    updated_at: number;
}

function toSealedSecretDeliveryRow(row: SealedSecretDeliveryDbRow): SealedSecretDeliveryRow {
    return {
        nodeId: row.node_id,
        purpose: row.purpose,
        slot: row.slot,
        generation: row.generation,
        state: row.state,
        operationId: row.operation_id,
        requestedBy: row.requested_by,
        updatedAt: row.updated_at,
    };
}

export type CommunitySupportStatus = 'eligible' | 'active' | 'suppressed' | 'opted_out';

export type CommunitySupportMilestoneKind = 'deploy' | 'update' | 'recovery' | 'gitops' | 'fleet';

export interface CommunitySupportStateRow {
    user_id: number;
    campaign_id: string;
    eligible_at: number | null;
    prompt_count: number;
    prompt_active: number;
    prompt_id: string | null;
    last_prompt_at: number | null;
    next_prompt_at: number | null;
    status: CommunitySupportStatus;
    suppression_until: number | null;
    opted_out_at: number | null;
    self_reported_at: number | null;
    revision: number;
    updated_at: number;
}

export interface CommunitySupportActionRow {
    id: number;
    user_id: number;
    kind: string;
    source_method: string;
    source_path: string;
    dedup_key: string;
    created_at: number;
}

export interface CommunitySupportActionSummary {
    total: number;
    kinds: number;
    deploys: number;
    days: number;
}

/** Mutable state columns a transition may set. Never includes user_id/revision/updated_at. */
export type CommunitySupportStatePatch = Partial<Pick<
    CommunitySupportStateRow,
    | 'campaign_id'
    | 'eligible_at'
    | 'prompt_count'
    | 'prompt_active'
    | 'prompt_id'
    | 'last_prompt_at'
    | 'next_prompt_at'
    | 'status'
    | 'suppression_until'
    | 'opted_out_at'
    | 'self_reported_at'
>>;

/** `system_state` key of the record that a Compose run on a stack has begun. */
function composeRunKey(nodeId: number, stackName: string): string {
    return `compose_run_open:${nodeId}:${stackName}`;
}

/** `system_state` key of the version a stack is proven to have. */
function stackVersionKey(nodeId: number, stackName: string): string {
    return `stack_version:${nodeId}:${stackName}`;
}

export class DatabaseService {
    private static instance: DatabaseService;
    private db: Database.Database;
    // Cache of the global_settings table, populated on first read and
    // invalidated by updateGlobalSetting(). Hot paths (auth middleware,
    // WS upgrade, the audit-log debug gate) read this on every request,
    // so the round-trip to SQLite is worth eliminating. Assumes this
    // process is the sole writer to global_settings; sidecar tools that
    // edit the row directly will not invalidate the cache.
    // Sidecar CLI writes still leave this cache stale. authentication_mode
    // recovery works because getAuthenticationMode uses getGlobalSettingFresh,
    // not because this key is omitted from the cache.
    private cachedGlobalSettings: Readonly<Record<string, string>> | null = null;
    private auditLogBuffer: Array<Omit<AuditLogEntry, 'id'>> = [];
    private auditLogFlushTimer: ReturnType<typeof setTimeout> | null = null;
    private auditLogInsertStmt: Database.Statement | null = null;
    private recoverySchemaOutcome: RecoverySchemaOutcome = { kind: 'failed' };

    private constructor() {
        const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');

        if (!fs.existsSync(dataDir)) {
            fs.mkdirSync(dataDir, { recursive: true });
        }

        const dbPath = path.join(dataDir, 'sencho.db');
        this.db = new Database(dbPath);

        this.initSchema();
        this.migrateJsonConfig(dataDir);
        this.migrateAdminToUsersTable();
        this.migrateEncryptNodeTokens();
        this.migrateEncryptWebhookSecrets();
        this.migrateEncryptCloudBackupAccessKeys();
        this.migrateEncryptSigningSecret();
        this.migrateEncryptLicenseKey();
        this.migrateSSOColumns();
        this.migrateRegistries();
        this.migrateRegistryDelivery();
        this.migrateRoleAssignments();
        this.migrateNotificationRoutes();
        this.migrateNotificationRoutesNodeId();
        this.migrateNotificationRoutesMatchers();
        this.migrateNotificationChannelConfig();
        this.migrateNotificationRouteLevels();
        this.migrateNotificationRouteKeys();
        this.migrateNotificationSuppressionRules();
        this.migrateNotificationHistoryContext();
        this.migrateScanPolicyFleetColumns();
        this.migrateScanPolicyRiskColumns();
        this.migrateSecretMisconfigColumns();
        this.migrateAgentsAndNotificationsNodeId();
        this.migratePolicyEvaluationColumn();
        this.migrateVulnDbUpdatedAtColumn();
        this.migrateScanPlatformColumn();
        this.migrateNotificationCategory();
        this.migrateNotificationActor();
        this.migrateNotificationGitOpsDedupe();
        this.migrateMeshTables();
        this.migrateNodeLabels();
        this.migrateBlueprints();
        this.migrateAddNodeLastContact();
        this.migrateAddNodeCordonFields();
        this.migrateAddBlueprintPinnedNode();
        this.migrateAddBlueprintApproval();
        this.migrateBlueprintContentBinding();
        this.migrateAutoHealNodeId();
        this.migrateFleetSyncStickyError();
        this.migrateStackDossierHashes();
        this.migrateDriftFindingDismissals();
        this.migrateGitSourceMultiFile();
        this.migrateGitSourceSshDeployKey();
        this.migrateGitSourcePrivateCa();
        this.migrateGitSourceManifest();
        this.migrateGitSourceChangePlan();
        this.migrateRecoveryColumns();
        this.migrateGitOpsCreateCheckpointSshDeployKey();
        this.migrateGitOpsPauseOrigin();
        this.migrateGitOpsRolloutWithdrawal();
        this.migrateGitOpsSourceConfirmation();
        this.migrateNodeUpdateSkips();
        this.migrateNodeSealingKeys();
        this.migrateStackAlertServiceScope();
        this.migrateGitOpsSourcePolicy();
        this.migrateRecoverySchema();
        this.migrateNodeBootstrapTrustHostCase();
        this.migratePublicExposure();
        this.migrateSealedSecrets();
        this.migrateStackDecryptOverlays();
        this.migrateStackComposeFiles();
        this.migrateCommunitySupportPromptIdentity();
        this.migrateEncryptNotificationChannelUrls();
        applyApiTokenNodeAdministrationColumn(this.db);
        removeStoredGitStackMessages(this.db, dataDir);

        // Reset the cache once at end of constructor in case any migration
        // populated it via getGlobalSettings() and a subsequent migration
        // changed the underlying rows.
        this.cachedGlobalSettings = null;
    }

    public static getInstance(): DatabaseService {
        if (!DatabaseService.instance) {
            DatabaseService.instance = new DatabaseService();
        }
        return DatabaseService.instance;
    }

    public getDb(): Database.Database {
        return this.db;
    }

    /** Whether this build applied the recovery schema; recovery stores refuse work otherwise. */
    public getRecoverySchemaOutcome(): RecoverySchemaOutcome {
        return this.recoverySchemaOutcome;
    }

    /**
     * Hub tables for public exposure: the connected provider account (one per
     * adapter, its token encrypted), the account's zones and which of them may
     * carry public hostnames, and the per-node endpoint table. The endpoint
     * table is created here so an account disconnect can refuse while any
     * endpoint exists; a later slice owns every write to it, and any later
     * change to its shape goes through tryAddColumn, never an edit of this
     * CREATE statement. Idempotent.
     */
    private migratePublicExposure(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS exposure_accounts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                adapter_id TEXT NOT NULL UNIQUE,
                credential_enc TEXT NOT NULL,
                config_json TEXT NOT NULL,
                scopes_json TEXT NOT NULL,
                last_check_json TEXT NOT NULL,
                verified_at INTEGER,
                created_by TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS exposure_zones (
                account_id INTEGER NOT NULL,
                zone_ref TEXT NOT NULL,
                name TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 0,
                allowed_suffixes_json TEXT NOT NULL DEFAULT '[]',
                dns_scope TEXT NOT NULL DEFAULT 'unconfirmed',
                dns_checked_at INTEGER,
                scope_check_pending_json TEXT,
                last_seen_at INTEGER NOT NULL,
                PRIMARY KEY (account_id, zone_ref)
            );
            CREATE TABLE IF NOT EXISTS exposure_node_endpoints (
                node_id INTEGER PRIMARY KEY,
                account_id INTEGER NOT NULL,
                provider_ref TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL,
                state TEXT NOT NULL,
                credential_generation INTEGER NOT NULL DEFAULT 0,
                credential_delivered_at INTEGER,
                created_by TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
        `);
    }

    private migrateStackDecryptOverlays(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS stack_decrypt_overlays (
                node_id INTEGER NOT NULL,
                stack_name TEXT NOT NULL,
                operation_id TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (node_id, stack_name, operation_id)
            );
        `);
    }

    private migrateStackComposeFiles(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS stack_compose_files (
                node_id INTEGER NOT NULL,
                stack_name TEXT NOT NULL,
                compose_file TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (node_id, stack_name, compose_file)
            );
        `);
    }

    /**
     * Compose files outside a stack's own folder level that the stack was
     * deployed from, through `COMPOSE_FILE`. When that setting changes, the
     * running containers still name the earlier file, and this record is what
     * tells them from another project's. Kept until the stack is deleted.
     */
    public recordStackComposeFile(nodeId: number, stackName: string, composeFile: string): void {
        this.db.prepare(
            'INSERT OR IGNORE INTO stack_compose_files (node_id, stack_name, compose_file, created_at) VALUES (?, ?, ?, ?)'
        ).run(nodeId, stackName, composeFile, Date.now());
    }

    public getStackComposeFiles(nodeId: number, stackName: string): string[] {
        const rows = this.db.prepare(
            'SELECT compose_file FROM stack_compose_files WHERE node_id = ? AND stack_name = ?'
        ).all(nodeId, stackName) as Array<{ compose_file: string }>;
        return rows.map((row) => row.compose_file);
    }

    /**
     * The decrypt overlays this installation created. A container keeps its
     * overlay as its Compose working folder for as long as it lives, and the
     * folder is gone after the deploy, so this record is what tells the stack's
     * own containers from another installation's. One row per encrypted deploy
     * or rollback, kept until the stack is deleted.
     */
    public recordStackDecryptOverlay(nodeId: number, stackName: string, operationId: string): void {
        this.db.prepare(
            'INSERT OR IGNORE INTO stack_decrypt_overlays (node_id, stack_name, operation_id, created_at) VALUES (?, ?, ?, ?)'
        ).run(nodeId, stackName, operationId, Date.now());
    }

    public hasStackDecryptOverlay(nodeId: number, stackName: string, operationId: string): boolean {
        return this.db.prepare(
            'SELECT 1 FROM stack_decrypt_overlays WHERE node_id = ? AND stack_name = ? AND operation_id = ?'
        ).get(nodeId, stackName, operationId) !== undefined;
    }

    public deleteStackDecryptOverlays(nodeId: number, stackName: string): void {
        this.db.prepare('DELETE FROM stack_decrypt_overlays WHERE node_id = ? AND stack_name = ?').run(nodeId, stackName);
    }

    /**
     * Sealed secret delivery. `sealed_secret_generations` is node state: one
     * row per purpose, the node's record of what its single secret file holds.
     * `sealed_secret_deliveries` is hub state: one row per (node, purpose),
     * never a secret or a secret fingerprint. `managed_stacks` records the
     * stacks Sencho manages itself; this code only reads it (the secret volume
     * deploy exemption). The pin table gains the confidential flag and Admin
     * confirmation.
     */
    private migrateSealedSecrets(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS sealed_secret_generations (
                purpose TEXT PRIMARY KEY,
                slot TEXT NOT NULL,
                generation INTEGER NOT NULL CHECK (generation >= 1),
                state TEXT NOT NULL CHECK (state IN ('present', 'deleted')),
                fingerprint TEXT,
                accepted_at INTEGER NOT NULL,
                -- A present secret has a fingerprint; a deleted one has none.
                CHECK ((state = 'present') = (fingerprint IS NOT NULL))
            );
            CREATE TABLE IF NOT EXISTS sealed_secret_deliveries (
                node_id INTEGER NOT NULL,
                purpose TEXT NOT NULL,
                slot TEXT NOT NULL,
                generation INTEGER NOT NULL CHECK (generation >= 1),
                state TEXT NOT NULL CHECK (state IN ('sending', 'delivered', 'removing', 'removed')),
                operation_id TEXT NOT NULL,
                requested_by TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (node_id, purpose)
            );
            CREATE TABLE IF NOT EXISTS managed_stacks (
                stack_name TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                template_version TEXT,
                created_at INTEGER NOT NULL
            );
        `);
        this.tryAddColumn('node_sealing_keys', 'pinned_confidential', 'INTEGER NOT NULL DEFAULT 0');
        this.tryAddColumn('node_sealing_keys', 'confirmed_by', 'TEXT');
        this.tryAddColumn('node_sealing_keys', 'confirmed_at', 'INTEGER');
    }

    /**
     * Prompt display identity. The campaign's budget is spent on a display, not
     * on a deferral, so the state needs an active flag and the stable id of the
     * prompt currently on screen. Additive: rows created before this migration
     * are not active and can become due again from their next_prompt_at.
     */
    private migrateCommunitySupportPromptIdentity(): void {
        this.tryAddColumn('community_support_state', 'prompt_active', 'INTEGER NOT NULL DEFAULT 0');
        this.tryAddColumn('community_support_state', 'prompt_id', 'TEXT');
    }

    /**
     * Recovery has no live feature depending on it at boot, so a failed or
     * newer recovery schema leaves recovery unavailable rather than stopping
     * Sencho. The stores read the outcome and fail closed.
     */
    private migrateRecoverySchema(): void {
        try {
            this.recoverySchemaOutcome = applyRecoverySchema(this.db);
            if (this.recoverySchemaOutcome.kind === 'newer') {
                console.warn(
                    '[DatabaseService] Recovery records were written by a newer build (schema %d); recovery is unavailable on this build',
                    this.recoverySchemaOutcome.storedVersion,
                );
            }
        } catch (e) {
            this.recoverySchemaOutcome = { kind: 'failed' };
            console.error('[DatabaseService] Recovery schema migration failed; recovery is unavailable:', e);
        }
    }

    /**
     * Restore the automatic rollout authorization existing installations had.
     *
     * Blueprint applications authorized their own rollouts on the acceptance
     * handoff before this policy existed, so leaving them on the fresh-install
     * default would strip that behavior from installs that never asked for a
     * change.
     *
     * Runs only on the boot that created the column, plus a recovery pass for a
     * process that died between the ALTER and the first run. The recovery pass
     * is gated on a completion marker rather than on the rows themselves: a row
     * an operator deliberately set back to manual is indistinguishable from a
     * row that was never backfilled, so re-running the UPDATE on its own
     * predicate would silently re-grant authority on every restart. A crash
     * between the two statements is the only gap, and closing it with a marker
     * is what makes the second pass safe to run at all.
     */
    private backfillLegacyRolloutAuthorizationPolicy(): void {
        const MARKER = 'gitops_rollout_auth_policy_backfilled';
        // system_state, not global_settings. This is internal migration progress,
        // not a setting: global_settings is the allowlisted table the settings
        // route projects, and putting a key there that is not on the allowlist
        // leaves it in the table whose purpose is user-facing configuration.
        if (this.getSystemState(MARKER) !== null) return;

        // The lifecycle predicate is deliberate and is not a general safety
        // filter. A `blueprint` mode row is never `creating`: a Blueprint
        // application is inserted as `inline_blueprint` and is `active` from the
        // start, and the transitions that write `creating` are the Direct create
        // and activate paths. So this excludes nothing today.
        //
        // It is also the right line to draw if that ever changes. A Blueprint
        // application still being created never reached the acceptance handoff, so
        // it never auto-authorized, and granting it `automatic` here would be a
        // privilege grant rather than a behavior preservation. If a future mode
        // can hold a `blueprint` row in `creating`, that row wants `manual` and
        // this predicate should stay as it is.
        this.db.prepare(`
          UPDATE gitops_applications
          SET rollout_authorization_policy = 'automatic'
          WHERE rollout_authorization_policy = 'manual'
            AND target_mode = 'blueprint'
            AND lifecycle_status = 'active'
        `).run();
        this.setSystemState(MARKER, new Date().toISOString());
    }

    private initSchema() {
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL DEFAULT 0,
        type TEXT NOT NULL,
        url TEXT NOT NULL,
        enabled INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS global_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stack_alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        stack_name TEXT NOT NULL,
        service_name TEXT,
        metric TEXT NOT NULL,
        operator TEXT NOT NULL,
        threshold REAL NOT NULL,
        duration_mins INTEGER NOT NULL,
        cooldown_mins INTEGER NOT NULL,
        last_fired_at INTEGER DEFAULT 0
      );

      -- The driver enforces foreign keys on this connection, so dropping or
      -- deleting from stack_alerts cascades here. deleteStackAlert also removes
      -- the children explicitly.
      CREATE TABLE IF NOT EXISTS stack_alert_service_cooldowns (
        alert_id INTEGER NOT NULL,
        service_name TEXT NOT NULL,
        last_fired_at INTEGER NOT NULL,
        PRIMARY KEY (alert_id, service_name),
        FOREIGN KEY (alert_id) REFERENCES stack_alerts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS notification_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL DEFAULT 0,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        is_read INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS container_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        container_id TEXT NOT NULL,
        stack_name TEXT NOT NULL,
        cpu_percent REAL NOT NULL,
        memory_mb REAL NOT NULL,
        net_rx_mb REAL NOT NULL,
        net_tx_mb REAL NOT NULL,
        timestamp INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_metrics_timestamp ON container_metrics(timestamp);
      CREATE INDEX IF NOT EXISTS idx_metrics_container ON container_metrics(container_id);

      CREATE TABLE IF NOT EXISTS stack_update_status (
        node_id INTEGER NOT NULL DEFAULT 0,
        stack_name TEXT NOT NULL,
        has_update INTEGER DEFAULT 0,
        check_status TEXT NOT NULL DEFAULT 'ok',
        last_error TEXT,
        services_json TEXT,
        checked_at INTEGER NOT NULL,
        PRIMARY KEY (node_id, stack_name)
      );

      CREATE TABLE IF NOT EXISTS stack_scan_attempts (
        node_id INTEGER NOT NULL DEFAULT 0,
        stack_name TEXT NOT NULL,
        status TEXT NOT NULL,
        attempted_at INTEGER NOT NULL,
        error_message TEXT,
        PRIMARY KEY (node_id, stack_name)
      );

      CREATE TABLE IF NOT EXISTS nodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL DEFAULT 'local',
        compose_dir TEXT NOT NULL DEFAULT '/app/compose',
        is_default INTEGER DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'unknown',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pilot_enrollments (
        node_id INTEGER PRIMARY KEY,
        token_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        secret_fingerprint TEXT,
        FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS pilot_migrations (
        node_id INTEGER PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('armed', 'accepted', 'verified', 'failed')),
        armed_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        authorized_by TEXT NOT NULL,
        attestation TEXT NOT NULL,
        window_seconds INTEGER NOT NULL,
        source_generation TEXT NOT NULL,
        secret_fingerprint TEXT,
        legacy_fingerprint TEXT,
        legacy_iat INTEGER,
        accepted_at INTEGER,
        accepted_peer TEXT,
        accepted_agent_version TEXT,
        new_generation TEXT,
        new_generation_prefix TEXT,
        verified_at INTEGER,
        verified_peer TEXT,
        verified_agent_version TEXT,
        failed_at INTEGER,
        failure_reason TEXT,
        race_signal TEXT,
        late_verified_at INTEGER,
        late_verified_peer TEXT,
        late_verified_agent_version TEXT,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS pilot_migration_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL,
        at INTEGER NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('arm', 'send', 'accept', 'verify', 'fail', 'replaced', 'refused')),
        legacy_fingerprint TEXT,
        generation_prefix TEXT,
        peer_address TEXT,
        agent_version TEXT,
        detail TEXT,
        FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_pilot_migration_events_node ON pilot_migration_events(node_id, at);

      CREATE TABLE IF NOT EXISTS node_bootstrap_trust (
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        algorithm TEXT NOT NULL,
        approved_by TEXT,
        approved_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (host, port)
      );

      CREATE TABLE IF NOT EXISTS node_bootstrap_operations (
        id TEXT PRIMARY KEY,
        target_key TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        username TEXT NOT NULL,
        address TEXT NOT NULL,
        target_name TEXT NOT NULL,
        host_key_fingerprint TEXT NOT NULL,
        compose_dir TEXT NOT NULL,
        agent_dir TEXT NOT NULL,
        plan_json TEXT NOT NULL,
        plan_digest TEXT NOT NULL,
        approved_by TEXT NOT NULL,
        approved_at INTEGER NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL,
        stage TEXT,
        step TEXT,
        node_id INTEGER,
        changes_made INTEGER NOT NULL DEFAULT 0,
        agent_started INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_message TEXT,
        enrollment_expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_node_bootstrap_ops_active_target
        ON node_bootstrap_operations(target_key) WHERE active = 1;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_node_bootstrap_ops_active_key
        ON node_bootstrap_operations(host_key_fingerprint) WHERE active = 1;
      -- A page of held runs seeks to its cursor in this index and reads on in the order it is returned,
      -- and the finished history reads the newest rows of the second one, so neither reads rows it does not return.
      CREATE INDEX IF NOT EXISTS idx_node_bootstrap_ops_active_page
        ON node_bootstrap_operations(created_at DESC, id DESC) WHERE active = 1;
      CREATE INDEX IF NOT EXISTS idx_node_bootstrap_ops_finished_page
        ON node_bootstrap_operations(created_at DESC, id DESC) WHERE active = 0;

      CREATE TABLE IF NOT EXISTS node_bootstrap_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        operation_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        at INTEGER NOT NULL,
        stage TEXT,
        step TEXT,
        status TEXT NOT NULL,
        message TEXT NOT NULL,
        detail TEXT,
        FOREIGN KEY (operation_id) REFERENCES node_bootstrap_operations(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_node_bootstrap_events_op ON node_bootstrap_events(operation_id, id);

      -- Whether a bootstrapped node passed the hub's readiness check. Only bootstrapped
      -- nodes have a row; a node enrolled by hand keeps its plain connection status.
      CREATE TABLE IF NOT EXISTS node_readiness (
        node_id INTEGER PRIMARY KEY,
        operation_id TEXT,
        hub_url TEXT,
        state TEXT NOT NULL,
        gates_json TEXT,
        verdict TEXT,
        agent_version TEXT,
        checked_at INTEGER,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS system_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhooks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER,
        name TEXT NOT NULL,
        stack_name TEXT NOT NULL,
        action TEXT NOT NULL DEFAULT 'deploy',
        secret TEXT NOT NULL,
        enabled INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_executions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        webhook_id INTEGER NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        trigger_source TEXT,
        duration_ms INTEGER,
        error TEXT,
        executed_at INTEGER NOT NULL,
        FOREIGN KEY(webhook_id) REFERENCES webhooks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_webhook_executions_webhook ON webhook_executions(webhook_id);

      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'admin',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fleet_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        description TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        node_count INTEGER NOT NULL,
        stack_count INTEGER NOT NULL,
        skipped_nodes TEXT NOT NULL DEFAULT '[]',
        skipped_stacks TEXT NOT NULL DEFAULT '[]',
        documentation TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        source_instance_id TEXT,
        origin TEXT NOT NULL DEFAULT 'local',
        warnings_known INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS fleet_snapshot_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        snapshot_id INTEGER NOT NULL,
        node_id INTEGER NOT NULL,
        node_name TEXT NOT NULL,
        stack_name TEXT NOT NULL,
        filename TEXT NOT NULL,
        content TEXT NOT NULL,
        FOREIGN KEY(snapshot_id) REFERENCES fleet_snapshots(id) ON DELETE CASCADE
      );

      -- Archived node id -> destination node id for a snapshot imported from
      -- another instance. A foreign snapshot has no actionable target until
      -- the operator records a mapping here.
      CREATE TABLE IF NOT EXISTS fleet_snapshot_node_map (
        snapshot_id INTEGER NOT NULL,
        source_node_id INTEGER NOT NULL,
        target_node_id INTEGER NOT NULL,
        PRIMARY KEY (snapshot_id, source_node_id),
        UNIQUE (snapshot_id, target_node_id)
      );

      CREATE INDEX IF NOT EXISTS idx_snapshot_files_snapshot ON fleet_snapshot_files(snapshot_id);
      CREATE INDEX IF NOT EXISTS idx_snapshot_files_node_stack ON fleet_snapshot_files(node_id, stack_name);

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        username TEXT NOT NULL,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        status_code INTEGER NOT NULL DEFAULT 0,
        node_id INTEGER,
        ip_address TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        acting_as TEXT,
        operator_username TEXT,
        operator_id TEXT,
        operator_hub_instance TEXT,
        correlation_id TEXT,
        operator_credential TEXT,
        operator_token_id TEXT,
        operator_token_name TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_audit_log_timestamp ON audit_log(timestamp);
      CREATE INDEX IF NOT EXISTS idx_audit_log_username ON audit_log(username);

      CREATE TABLE IF NOT EXISTS console_session_jtis (
        jti TEXT PRIMARY KEY,
        used_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_console_session_jtis_expires ON console_session_jtis(expires_at);

      -- One row per signed-in browser session (kind 'session') or pending
      -- two-factor challenge (kind 'mfa_pending'). The session token carries
      -- the row id as its sid claim; a token whose row is missing, revoked or
      -- expired is refused. Rows are pruned once expired, at sign-in.
      CREATE TABLE IF NOT EXISTS user_sessions (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'session' CHECK (kind IN ('session','mfa_pending')),
        remember INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_refreshed_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions(expires_at);

      CREATE TABLE IF NOT EXISTS api_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_hash TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'read-only',
        user_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        expires_at INTEGER,
        revoked_at INTEGER,
        node_administration INTEGER DEFAULT 0,
        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash);
      CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);

      CREATE TABLE IF NOT EXISTS scheduled_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        node_id INTEGER,
        action TEXT NOT NULL,
        cron_expression TEXT NOT NULL,
        enabled INTEGER DEFAULT 1,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_run_at INTEGER,
        next_run_at INTEGER,
        last_status TEXT,
        last_error TEXT
      );

      CREATE TABLE IF NOT EXISTS scheduled_task_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        completed_at INTEGER,
        status TEXT NOT NULL DEFAULT 'running',
        output TEXT,
        error TEXT,
        FOREIGN KEY(task_id) REFERENCES scheduled_tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task ON scheduled_task_runs(task_id);
      CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_status ON scheduled_task_runs(status);
      CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_next_run ON scheduled_tasks(next_run_at);

      CREATE TABLE IF NOT EXISTS vulnerability_scans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL,
        image_ref TEXT NOT NULL,
        image_digest TEXT,
        platform TEXT,
        scanned_at INTEGER NOT NULL,
        total_vulnerabilities INTEGER NOT NULL DEFAULT 0,
        critical_count INTEGER NOT NULL DEFAULT 0,
        high_count INTEGER NOT NULL DEFAULT 0,
        medium_count INTEGER NOT NULL DEFAULT 0,
        low_count INTEGER NOT NULL DEFAULT 0,
        unknown_count INTEGER NOT NULL DEFAULT 0,
        fixable_count INTEGER NOT NULL DEFAULT 0,
        secret_count INTEGER NOT NULL DEFAULT 0,
        misconfig_count INTEGER NOT NULL DEFAULT 0,
        scanners_used TEXT NOT NULL DEFAULT 'vuln',
        highest_severity TEXT,
        os_info TEXT,
        packages_read INTEGER,
        trivy_version TEXT,
        scan_duration_ms INTEGER,
        triggered_by TEXT NOT NULL DEFAULT 'manual',
        status TEXT NOT NULL DEFAULT 'completed',
        error TEXT,
        stack_context TEXT,
        vuln_db_updated_at INTEGER,
        scanned_image_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_vuln_scans_node_image ON vulnerability_scans(node_id, image_ref);
      CREATE INDEX IF NOT EXISTS idx_vuln_scans_digest ON vulnerability_scans(image_digest);
      CREATE INDEX IF NOT EXISTS idx_vuln_scans_scanned_at ON vulnerability_scans(scanned_at);
      CREATE INDEX IF NOT EXISTS idx_vuln_scans_status ON vulnerability_scans(status);

      CREATE TABLE IF NOT EXISTS vulnerability_details (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scan_id INTEGER NOT NULL,
        vulnerability_id TEXT NOT NULL,
        pkg_name TEXT NOT NULL,
        installed_version TEXT NOT NULL,
        fixed_version TEXT,
        severity TEXT NOT NULL,
        title TEXT,
        description TEXT,
        primary_url TEXT,
        FOREIGN KEY(scan_id) REFERENCES vulnerability_scans(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_vuln_details_scan ON vulnerability_details(scan_id);
      CREATE INDEX IF NOT EXISTS idx_vuln_details_severity ON vulnerability_details(severity);

      CREATE TABLE IF NOT EXISTS secret_findings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scan_id INTEGER NOT NULL,
        rule_id TEXT NOT NULL,
        category TEXT,
        severity TEXT NOT NULL,
        title TEXT,
        target TEXT NOT NULL,
        start_line INTEGER,
        end_line INTEGER,
        match_excerpt TEXT,
        FOREIGN KEY(scan_id) REFERENCES vulnerability_scans(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_secret_findings_scan ON secret_findings(scan_id);

      CREATE TABLE IF NOT EXISTS misconfig_findings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scan_id INTEGER NOT NULL,
        rule_id TEXT NOT NULL,
        check_id TEXT,
        severity TEXT NOT NULL,
        title TEXT,
        message TEXT,
        resolution TEXT,
        target TEXT NOT NULL,
        primary_url TEXT,
        FOREIGN KEY(scan_id) REFERENCES vulnerability_scans(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_misconfig_findings_scan ON misconfig_findings(scan_id);

      CREATE TABLE IF NOT EXISTS scan_policies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        node_id INTEGER,
        stack_pattern TEXT,
        max_severity TEXT NOT NULL DEFAULT 'CRITICAL',
        block_on_deploy INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        block_on_severity INTEGER NOT NULL DEFAULT 1,
        block_on_kev INTEGER NOT NULL DEFAULT 0,
        block_on_fixable INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fleet_sync_status (
        node_id INTEGER NOT NULL,
        resource TEXT NOT NULL,
        last_success_at INTEGER,
        last_failure_at INTEGER,
        last_error TEXT,
        PRIMARY KEY (node_id, resource)
      );

      CREATE TABLE IF NOT EXISTS cve_suppressions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cve_id TEXT NOT NULL,
        pkg_name TEXT,
        image_pattern TEXT,
        reason TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        replicated_from_control INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_cve_suppressions_cve ON cve_suppressions(cve_id);
      CREATE INDEX IF NOT EXISTS idx_cve_suppressions_expires ON cve_suppressions(expires_at);
      -- COALESCE makes NULL scope slots collide the way users expect (NULL == NULL here).
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cve_suppressions_unique
        ON cve_suppressions(cve_id, COALESCE(pkg_name, ''), COALESCE(image_pattern, ''));

      CREATE TABLE IF NOT EXISTS misconfig_acknowledgements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rule_id TEXT NOT NULL,
        stack_pattern TEXT,
        reason TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        replicated_from_control INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_misconfig_ack_rule ON misconfig_acknowledgements(rule_id);
      CREATE INDEX IF NOT EXISTS idx_misconfig_ack_expires ON misconfig_acknowledgements(expires_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_misconfig_ack_unique
        ON misconfig_acknowledgements(rule_id, COALESCE(stack_pattern, ''));

      -- Time-varying exploit intelligence (CISA KEV + FIRST EPSS), refreshed by
      -- CveIntelService and joined to findings at read time by CVE id. Never
      -- frozen onto vulnerability_details, so a CVE entering KEV later lights up
      -- on scans already stored.
      CREATE TABLE IF NOT EXISTS cve_intel (
        cve_id TEXT PRIMARY KEY,
        kev INTEGER NOT NULL DEFAULT 0,
        kev_date TEXT,
        epss_score REAL,
        epss_percentile REAL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cve_intel_kev ON cve_intel(kev);

      CREATE TABLE IF NOT EXISTS stack_labels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL DEFAULT 0,
        name TEXT NOT NULL,
        color TEXT NOT NULL,
        UNIQUE(node_id, name)
      );

      CREATE TABLE IF NOT EXISTS stack_label_assignments (
        label_id INTEGER NOT NULL REFERENCES stack_labels(id) ON DELETE CASCADE,
        stack_name TEXT NOT NULL,
        node_id INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (label_id, stack_name, node_id)
      );

      CREATE INDEX IF NOT EXISTS idx_label_assignments_stack
        ON stack_label_assignments(stack_name, node_id);

      CREATE TABLE IF NOT EXISTS user_mfa (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 0,
        totp_secret_encrypted TEXT,
        backup_codes_json TEXT,
        sso_enforce_mfa INTEGER NOT NULL DEFAULT 0,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mfa_used_tokens (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code TEXT NOT NULL,
        window INTEGER NOT NULL,
        used_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, code, window)
      );

      CREATE INDEX IF NOT EXISTS idx_mfa_used_tokens_used_at ON mfa_used_tokens(used_at);

      CREATE TABLE IF NOT EXISTS user_preferences (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        domain TEXT NOT NULL,
        schema_version INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, domain)
      );

      CREATE TABLE IF NOT EXISTS community_support_state (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        campaign_id TEXT NOT NULL,
        eligible_at INTEGER,
        prompt_count INTEGER NOT NULL DEFAULT 0,
        prompt_active INTEGER NOT NULL DEFAULT 0,
        prompt_id TEXT,
        last_prompt_at INTEGER,
        next_prompt_at INTEGER,
        status TEXT NOT NULL DEFAULT 'eligible'
          CHECK (status IN ('eligible', 'active', 'suppressed', 'opted_out')),
        suppression_until INTEGER,
        opted_out_at INTEGER,
        self_reported_at INTEGER,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS community_support_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        source_method TEXT NOT NULL,
        source_path TEXT NOT NULL,
        dedup_key TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_community_support_actions_user
        ON community_support_actions(user_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_community_support_actions_kind
        ON community_support_actions(user_id, kind);

      CREATE TABLE IF NOT EXISTS stack_git_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        stack_name TEXT NOT NULL UNIQUE,
        repo_url TEXT NOT NULL,
        branch TEXT NOT NULL,
        compose_path TEXT NOT NULL,
        compose_paths TEXT,
        context_dir TEXT,
        sync_env INTEGER NOT NULL DEFAULT 0,
        env_path TEXT,
        auth_type TEXT NOT NULL DEFAULT 'none',
        encrypted_token TEXT,
        auto_apply_on_webhook INTEGER NOT NULL DEFAULT 0,
        auto_deploy_on_apply INTEGER NOT NULL DEFAULT 0,
        last_applied_commit_sha TEXT,
        last_applied_content_hash TEXT,
        pending_commit_sha TEXT,
        pending_compose_content TEXT,
        pending_env_content TEXT,
        pending_fetched_at INTEGER,
        last_debounce_at INTEGER,
        applied_deploy_spec TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auto_heal_policies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL DEFAULT 1,
        proxy_entitled_until INTEGER NOT NULL DEFAULT 0,
        stack_name TEXT NOT NULL,
        service_name TEXT,
        unhealthy_duration_mins INTEGER NOT NULL,
        cooldown_mins INTEGER NOT NULL DEFAULT 5,
        max_restarts_per_hour INTEGER NOT NULL DEFAULT 3,
        auto_disable_after_failures INTEGER NOT NULL DEFAULT 5,
        enabled INTEGER NOT NULL DEFAULT 1,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_fired_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auto_heal_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        policy_id INTEGER NOT NULL,
        stack_name TEXT NOT NULL,
        service_name TEXT,
        container_name TEXT NOT NULL,
        container_id TEXT NOT NULL,
        action TEXT NOT NULL,
        reason TEXT NOT NULL,
        success INTEGER NOT NULL,
        error TEXT,
        timestamp INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_auto_heal_history_policy_ts
        ON auto_heal_history(policy_id, timestamp DESC);

      CREATE TABLE IF NOT EXISTS stack_dossiers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL,
        stack_name TEXT NOT NULL,
        purpose TEXT NOT NULL DEFAULT '',
        owner TEXT NOT NULL DEFAULT '',
        access_urls TEXT NOT NULL DEFAULT '',
        static_ip TEXT NOT NULL DEFAULT '',
        vlan TEXT NOT NULL DEFAULT '',
        firewall_notes TEXT NOT NULL DEFAULT '',
        reverse_proxy_notes TEXT NOT NULL DEFAULT '',
        backup_notes TEXT NOT NULL DEFAULT '',
        upgrade_notes TEXT NOT NULL DEFAULT '',
        recovery_notes TEXT NOT NULL DEFAULT '',
        custom_notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_drift_check_at INTEGER,
        UNIQUE(node_id, stack_name)
      );

      CREATE TABLE IF NOT EXISTS stack_drift_findings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL,
        stack_name TEXT NOT NULL,
        service TEXT NOT NULL,
        finding_type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'warning',
        message TEXT NOT NULL,
        expected_json TEXT,
        actual_json TEXT,
        detected_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_stack_drift_findings_open
        ON stack_drift_findings(node_id, stack_name, resolved_at);

      CREATE TABLE IF NOT EXISTS stack_exposure_intent (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL,
        stack_name TEXT NOT NULL,
        service TEXT NOT NULL DEFAULT '',
        intent TEXT NOT NULL CHECK(intent IN (${EXPOSURE_INTENTS.map(i => `'${i}'`).join(', ')})),
        updated_at INTEGER NOT NULL,
        updated_by TEXT,
        UNIQUE(node_id, stack_name, service)
      );
      CREATE INDEX IF NOT EXISTS idx_stack_exposure_intent_stack
        ON stack_exposure_intent(node_id, stack_name);

      CREATE TABLE IF NOT EXISTS preflight_runs (
        id TEXT PRIMARY KEY,
        node_id INTEGER NOT NULL,
        stack_name TEXT NOT NULL,
        source_hash TEXT,
        rendered_hash TEXT,
        status TEXT NOT NULL CHECK (status IN ('pass','unrenderable','blocker','high','warning','info')),
        highest_severity TEXT CHECK (highest_severity IN ('blocker','high','warning','info')),
        created_at INTEGER NOT NULL,
        created_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_preflight_runs_node_stack
        ON preflight_runs(node_id, stack_name);

      CREATE TABLE IF NOT EXISTS preflight_findings (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        severity TEXT NOT NULL CHECK (severity IN ('blocker','high','warning','info')),
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        source_path TEXT,
        source_location TEXT,
        remediation TEXT,
        service TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_preflight_findings_run
        ON preflight_findings(run_id);

      CREATE TABLE IF NOT EXISTS preflight_acknowledgements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL,
        stack_name TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        service TEXT,
        reason TEXT NOT NULL DEFAULT '',
        expiry_mode TEXT NOT NULL DEFAULT 'forever'
          CHECK (expiry_mode IN ('forever','until_compose_change','days','until_image_change')),
        expires_at INTEGER,
        anchor_rendered_hash TEXT,
        anchor_image_ref TEXT,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_preflight_ack_unique
        ON preflight_acknowledgements(node_id, stack_name, rule_id, COALESCE(service,''));
      CREATE INDEX IF NOT EXISTS idx_preflight_ack_stack
        ON preflight_acknowledgements(node_id, stack_name);

      -- Hub-held team dismissals of attention findings (FindingDismissalStore).
      -- surface and mode are validated in code so a new surface needs no rebuild.
      CREATE TABLE IF NOT EXISTS finding_dismissals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL,
        surface TEXT NOT NULL,
        finding_key TEXT NOT NULL,
        stack_name TEXT,
        fingerprint TEXT NOT NULL,
        severity TEXT NOT NULL,
        count_at INTEGER NOT NULL,
        mode TEXT NOT NULL,
        expires_at INTEGER,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_finding_dismissals_key
        ON finding_dismissals(node_id, surface, finding_key);
      CREATE INDEX IF NOT EXISTS idx_finding_dismissals_surface
        ON finding_dismissals(surface, node_id);

      CREATE TABLE IF NOT EXISTS stack_exposure (
        node_id INTEGER NOT NULL DEFAULT 0,
        stack_name TEXT NOT NULL,
        descriptor TEXT NOT NULL,
        computed_at INTEGER NOT NULL,
        PRIMARY KEY (node_id, stack_name)
      );

      CREATE TABLE IF NOT EXISTS health_gate_runs (
        id TEXT PRIMARY KEY,
        node_id INTEGER NOT NULL,
        stack_name TEXT NOT NULL,
        trigger_action TEXT NOT NULL CHECK (trigger_action IN ('update','deploy','service_update','service_restore','recovery','rollout')),
        status TEXT NOT NULL CHECK (status IN ('observing','passed','failed','unknown')),
        reason TEXT,
        window_seconds INTEGER NOT NULL,
        containers_json TEXT NOT NULL DEFAULT '[]',
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        created_by TEXT,
        target_scope TEXT NOT NULL DEFAULT 'stack' CHECK (target_scope IN ('stack','service')),
        service_name TEXT,
        failure_source TEXT CHECK (failure_source IS NULL OR failure_source IN ('primary','collateral'))
      );
      CREATE INDEX IF NOT EXISTS idx_health_gate_runs_node_stack
        ON health_gate_runs(node_id, stack_name, started_at);

      CREATE TABLE IF NOT EXISTS service_update_recovery (
        id TEXT PRIMARY KEY,
        node_id INTEGER NOT NULL,
        stack_name TEXT NOT NULL,
        service_name TEXT NOT NULL,
        replicas_json TEXT NOT NULL,
        majority_image_id TEXT NOT NULL,
        declared_image_ref TEXT NOT NULL,
        weak_floating_tag INTEGER NOT NULL DEFAULT 0,
        health_gate_id TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','restoring','consumed','expired','invalidated')),
        expires_at INTEGER NOT NULL,
        claim_expires_at INTEGER,
        created_at INTEGER NOT NULL,
        created_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_service_update_recovery_node_stack_service
        ON service_update_recovery(node_id, stack_name, service_name, status);
      CREATE INDEX IF NOT EXISTS idx_service_update_recovery_status_expires
        ON service_update_recovery(status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_service_update_recovery_status_claim_expires
        ON service_update_recovery(status, claim_expires_at);


      CREATE TABLE IF NOT EXISTS stack_update_recovery_generations (
        id TEXT PRIMARY KEY,
        node_id INTEGER NOT NULL,
        stack_name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('candidate','active','restored_current','superseded','abandoned','recovery_required')),
        phase TEXT NOT NULL CHECK (phase IN ('captured','acquired','handoff_committed','reconciling','immediate_verified')),
        is_current INTEGER NOT NULL DEFAULT 0,
        backup_slot_id TEXT,
        override_path TEXT,
        services_json TEXT NOT NULL,
        health_gate_id TEXT,
        gate_retain_until INTEGER,
        artifact_expires_at INTEGER,
        operation_lease_expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        created_by TEXT,
        artifacts_retired INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_stack_update_recovery_node_stack_current
        ON stack_update_recovery_generations(node_id, stack_name, is_current);
      CREATE INDEX IF NOT EXISTS idx_stack_update_recovery_status_expires
        ON stack_update_recovery_generations(status, artifact_expires_at);
      CREATE INDEX IF NOT EXISTS idx_stack_update_recovery_phase_lease
        ON stack_update_recovery_generations(phase, operation_lease_expires_at);

      CREATE TABLE IF NOT EXISTS stack_deployed_projects (
        node_id INTEGER NOT NULL,
        stack_name TEXT NOT NULL,
        projects_json TEXT NOT NULL,
        PRIMARY KEY (node_id, stack_name)
      );

      CREATE TABLE IF NOT EXISTS stack_update_cleanup_pending (
        id TEXT PRIMARY KEY,
        node_id INTEGER,
        stack_name TEXT,
        status TEXT NOT NULL CHECK (status IN ('prepared','ready','cancelled')),
        target_kind TEXT NOT NULL CHECK (target_kind IN ('local_socket')),
        rollback_tags_json TEXT NOT NULL,
        override_paths_json TEXT NOT NULL,
        prune_volumes_requested INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_stack_update_cleanup_status
        ON stack_update_cleanup_pending(status);
      CREATE INDEX IF NOT EXISTS idx_stack_update_cleanup_node_stack
        ON stack_update_cleanup_pending(node_id, stack_name);

      CREATE TABLE IF NOT EXISTS secrets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        current_version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        created_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_secrets_name ON secrets(name);

      CREATE TABLE IF NOT EXISTS secret_versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        secret_id INTEGER NOT NULL,
        version INTEGER NOT NULL,
        encrypted_payload TEXT NOT NULL,
        key_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        created_by TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        UNIQUE(secret_id, version),
        FOREIGN KEY(secret_id) REFERENCES secrets(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_secret_versions_secret ON secret_versions(secret_id);

      CREATE TABLE IF NOT EXISTS secret_pushes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        secret_id INTEGER NOT NULL,
        version INTEGER NOT NULL,
        push_id TEXT NOT NULL,
        node_id INTEGER NOT NULL,
        stack_name TEXT NOT NULL,
        env_file_basename TEXT NOT NULL DEFAULT '.env',
        status TEXT NOT NULL,
        error TEXT NOT NULL DEFAULT '',
        added_count INTEGER NOT NULL DEFAULT 0,
        changed_count INTEGER NOT NULL DEFAULT 0,
        unchanged_count INTEGER NOT NULL DEFAULT 0,
        pushed_by TEXT NOT NULL,
        pushed_at INTEGER NOT NULL,
        FOREIGN KEY(secret_id) REFERENCES secrets(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_secret_pushes_push ON secret_pushes(push_id);
      CREATE INDEX IF NOT EXISTS idx_secret_pushes_secret_version ON secret_pushes(secret_id, version);
      CREATE INDEX IF NOT EXISTS idx_secret_pushes_node ON secret_pushes(node_id, stack_name);
    `);

        this.db.exec(GITOPS_SCHEMA_SQL);

        // Apply migrations safely (ignore if columns already exist, log anything else)
        const addColIfMissing = (table: string, col: string, def: string): boolean => {
            try {
                this.db.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`).run();
                return true;
            } catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                if (!message.includes('duplicate column')) {
                    console.error(`[DatabaseService] Failed to add column "${col}" to "${table}":`, message);
                }
                return false;
            }
        };
        // Every additive column below runs on every boot, so a caller that needs
        // to run something exactly once must ask addColIfMissing whether it was
        // the boot that added the column, rather than assuming it.
        const maybeAddCol = (table: string, col: string, def: string): void => {
            addColIfMissing(table, col, def);
        };

        // Remote Host Console bridges record the hub operator separately from
        // the console_session principal (username stays console_session).
        maybeAddCol('audit_log', 'acting_as', 'TEXT');
        // Hub-delegated operator authorization. The hub user is recorded in its
        // own fields and never reuses the local `user_id` column: a hub id and a
        // node-local id are different namespaces. `acting_as` names the hub
        // instance, and `correlation_id` is the signed id that pairs this row
        // with the hub's row.
        maybeAddCol('audit_log', 'operator_username', 'TEXT');
        maybeAddCol('audit_log', 'operator_id', 'TEXT');
        maybeAddCol('audit_log', 'operator_hub_instance', 'TEXT');
        maybeAddCol('audit_log', 'correlation_id', 'TEXT');
        // v2 operator assertions name the credential kind and the token row id.
        // The token name is hub-side attribution at the time of the action.
        maybeAddCol('audit_log', 'operator_credential', 'TEXT');
        maybeAddCol('audit_log', 'operator_token_id', 'TEXT');
        maybeAddCol('audit_log', 'operator_token_name', 'TEXT');
        // The last stack-scope health verdict, bound to the generation it
        // judged, so a failed check is reported as failed rather than as
        // "never checked". The CHECK is carried on the ALTER as well as the
        // fresh-install schema: SQLite accepts a CHECK when adding a column,
        // so a migrated install is held to the same vocabulary as a new one.
        maybeAddCol('gitops_target_current', 'last_health_status',
            "TEXT CHECK (last_health_status IS NULL OR last_health_status IN ('passed','failed','unknown'))");
        maybeAddCol('gitops_target_current', 'last_health_generation_id', 'TEXT');
        maybeAddCol('gitops_target_current', 'last_health_run_id', 'TEXT');
        // What Compose was actually invoked with on this node. The column is
        // nullable and stays null on a target Sencho has not observed, so a
        // migrated install needs no backfill: there is no value to invent for
        // an apply that already happened.
        maybeAddCol('gitops_target_current', 'observed_invocation_json', 'TEXT');
        // Health-gated rollout state. pending_health_run_id is the queue's only
        // idempotency key: only the run it names may consume the target or move
        // its health state, which is what makes a duplicate or out-of-order
        // verdict evidence instead of a second opinion. health_attempts is the
        // retry budget, scoped to the current rollout generation. The stop
        // reason is a fence written before any external restore, so a restart
        // mid-rollback reconciles the rollback instead of resuming the queue.
        maybeAddCol('gitops_target_current', 'pending_health_run_id', 'TEXT');
        maybeAddCol('gitops_target_current', 'health_attempts', 'INTEGER NOT NULL DEFAULT 0');
        maybeAddCol('gitops_target_current', 'health_stop_reason',
          "TEXT CHECK (health_stop_reason IS NULL OR health_stop_reason IN ('health_passed','health_failed','health_unknown','health_retried','health_retry_exhausted','rollout_stopped','rollback_completed','rollback_pending','stop_acknowledged','rollback_unavailable'))");
        // Cached INSERT may predate the column; rebuild on next flush.
        this.auditLogInsertStmt = null;

        this.db.exec(`
          CREATE TABLE IF NOT EXISTS console_session_jtis (
            jti TEXT PRIMARY KEY,
            used_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_console_session_jtis_expires ON console_session_jtis(expires_at);
        `);

        maybeAddCol('stack_update_recovery_generations', 'artifacts_retired', 'INTEGER NOT NULL DEFAULT 0');
        // Manual release (operator gave up rollback protection early). Additive
        // columns rather than a new `status` enum value, since `status` carries a
        // CHECK constraint that would need the heavier table-rebuild migration
        // pattern used for health_gate_runs below.
        maybeAddCol('stack_update_recovery_generations', 'released_at', 'INTEGER');
        maybeAddCol('stack_update_recovery_generations', 'released_by', 'TEXT');
        // Authored-project generation content key + capture trigger kind.
        maybeAddCol('stack_update_recovery_generations', 'content_path', 'TEXT');
        maybeAddCol('stack_update_recovery_generations', 'operation_kind', 'TEXT');
        maybeAddCol('stack_update_cleanup_pending', 'required_blueprint_id', 'INTEGER');
        // Resolved ref kind for existing GitOps generations. New installs get it
        // from the CREATE TABLE; older DBs need the additive column here.
        maybeAddCol('gitops_generations', 'resolved_ref_kind', 'TEXT NULL');
        maybeAddCol('gitops_applications', 'fetched_resolved_ref_kind', 'TEXT NULL');
        // Source suspension reason, distinct from the rollout pause_reason
        // existing installs already have. New installs get it from the
        // CREATE TABLE; older DBs need the additive column here.
        maybeAddCol('gitops_applications', 'source_suspended_reason', 'TEXT NULL');
        // Why an automatic acceptance fell back to review (for example a
        // candidate that withdraws a stateful service). New installs get it
        // from the CREATE TABLE; older DBs need the additive column here.
        maybeAddCol('gitops_applications', 'review_block_reason', 'TEXT NULL');
        // Portable accepted-generation contract fields. Additive and
        // nullable: existing generation rows decode these as an explicit
        // limitation rather than invented evidence.
        maybeAddCol('gitops_generations', 'portable_manifest_json', 'TEXT NULL');
        maybeAddCol('gitops_generations', 'compose_inputs_json', 'TEXT NULL');
        maybeAddCol('gitops_generations', 'source_policy_evidence_json', 'TEXT NULL');
        maybeAddCol('gitops_generations', 'security_policy_evidence_json', 'TEXT NULL');
        maybeAddCol('gitops_generations', 'support_requirements_json', 'TEXT NULL');
        maybeAddCol('gitops_generations', 'compatibility_requirements_json', 'TEXT NULL');
        maybeAddCol('gitops_generations', 'secret_capability_json', 'TEXT NULL');
        maybeAddCol('stack_git_sources', 'encrypted_source_policy', 'TEXT NULL');
        // Controller-owned bookkeeping (source policy, poll cadence, attempt
        // sequence). New installs get these from the CREATE TABLE; older DBs
        // need the additive columns here. Existing installations must not
        // start unattended polling, so poll_interval_secs and next_poll_at
        // stay NULL until an operator (or the migration below) sets one.
        maybeAddCol('gitops_applications', 'source_policy', "TEXT NOT NULL DEFAULT 'manual' CHECK (source_policy IN ('manual','review','automatic'))");
        maybeAddCol('gitops_applications', 'poll_interval_secs', 'INTEGER NULL');
        maybeAddCol('gitops_applications', 'next_poll_at', 'INTEGER NULL');
        maybeAddCol('gitops_applications', 'attempt_seq', 'INTEGER NOT NULL DEFAULT 0');
        maybeAddCol('gitops_applications', 'configured_source_stack_name', 'TEXT NULL');
        maybeAddCol('gitops_applications', 'latest_preflight_evidence_json', 'TEXT NULL');
        // The policy snapshot a rollout generation executes. Added without a
        // default so a generation that predates it stays SQL NULL, which the
        // decoder reconstructs as the behavior that generation actually had
        // rather than as a decode failure.
        maybeAddCol('gitops_rollout_generations', 'policy_snapshot_json', 'TEXT NULL');
        // Placement and rollout authorization policy, configured independently of
        // source policy. placement_policy needs no backfill: automatic placement
        // never existed, so there is no prior behavior to preserve.
        //
        // rollout_authorization_policy does need one, and this is the delicate
        // part. Blueprint applications already authorized their own rollouts on
        // the acceptance handoff, so leaving the column at its `manual` default
        // would silently strip automatic authorization from every existing
        // install. The backfill therefore restores `automatic` for exactly those
        // applications, and it runs ONLY on the boot that created the column:
        // these additions run on every start, so an ungated UPDATE would
        // re-apply on every restart and reset any row an operator had
        // deliberately set back to manual. That would be a silent privilege
        // escalation on each process start.
        //
        // Scoped to live Blueprint applications, the only shape that has an
        // automatic path. Direct, Inline, detached, and closed applications
        // never auto-authorized, so they keep the safe default.
        //
        // The predicate also carries its own completion test, so a crash between
        // the ALTER and this UPDATE cannot strand the backfill. A process that
        // dies after the column is created leaves live Blueprint rows still on
        // the manual default, and gating only on column creation would skip
        // them for ever because every later boot sees a duplicate column. A
        // completion marker, not the column's existence, is what decides.
        addColIfMissing('gitops_applications', 'rollout_authorization_policy',
            "TEXT NOT NULL DEFAULT 'manual' CHECK (rollout_authorization_policy IN ('manual','automatic'))");

        // Why bounded automatic placement last declined. No backfill: automatic
        // placement did not exist before this branch, so there is no prior
        // decision any row could be carrying. Null is the honest starting state
        // and it is also what every application on the operator policy keeps, so
        // absence never has to be read as "reviewed and found nothing".
        addColIfMissing('gitops_applications', 'placement_policy_refusal_reason',
            `TEXT NULL CHECK (placement_policy_refusal_reason IS NULL OR placement_policy_refusal_reason IN (${PLACEMENT_POLICY_REASONS.map((r) => `'${r}'`).join(',')}))`);
        addColIfMissing('gitops_applications', 'placement_policy_refused_at', 'INTEGER NULL');
        addColIfMissing('gitops_applications', 'placement_policy',
            "TEXT NOT NULL DEFAULT 'operator' CHECK (placement_policy IN ('operator','bounded_auto'))");
        // The recovery failure a target row still claims, kept beside the shared
        // failure columns. No backfill: a row whose shared slot a later failure
        // had already taken over carries no proof of what the claim was, and
        // inventing one would be worse than the absence.
        maybeAddCol('gitops_target_current', 'recovery_failure_class', 'TEXT NULL');
        maybeAddCol('gitops_target_current', 'recovery_failure_at', 'INTEGER NULL');
        // Called on every boot, not only the one that created the column: a
        // process that died between the ALTER and the backfill would otherwise
        // skip it for ever, because every later boot sees a duplicate column.
        // The completion marker inside is what makes running it again safe.
        this.backfillLegacyRolloutAuthorizationPolicy();
        this.db.exec(GITOPS_DUE_INDEX_SQL);

        // Distributed API model columns
        maybeAddCol('nodes', 'api_url', "TEXT DEFAULT ''");
        maybeAddCol('nodes', 'api_token', "TEXT DEFAULT ''");
        maybeAddCol('webhooks', 'node_id', 'INTEGER');
        this.db.prepare(`
          UPDATE webhooks
          SET node_id = COALESCE((SELECT id FROM nodes WHERE is_default = 1 LIMIT 1), 1)
          WHERE node_id IS NULL
        `).run();

        // Pilot Agent outbound-mode columns
        maybeAddCol('nodes', 'mode', "TEXT NOT NULL DEFAULT 'proxy'");
        maybeAddCol('nodes', 'pilot_last_seen', 'INTEGER');
        maybeAddCol('nodes', 'pilot_agent_version', 'TEXT');
        // 0.98.6 credential migration: what the hub last verified, so the fleet
        // view can tell a legacy credential from a current one without storing
        // or re-reading the credential itself.
        maybeAddCol('nodes', 'pilot_credential_verified_at', 'INTEGER');
        maybeAddCol('nodes', 'pilot_credential_generation', 'TEXT');
        maybeAddCol('nodes', 'pilot_reenrollment_requested_at', 'INTEGER');
        // A one-way fingerprint of the signing secret that minted this row.
        // It lets a migration refuse an arm when the secret has since rotated
        // and the legacy credential can no longer verify. Null on rows that
        // predate the column: the handshake remains the authority there.
        maybeAddCol('pilot_enrollments', 'secret_fingerprint', 'TEXT');
        // A credential exercised after its window failed stays visible without
        // reviving the terminal failed row.
        maybeAddCol('pilot_migrations', 'late_verified_at', 'INTEGER');
        maybeAddCol('pilot_migrations', 'late_verified_peer', 'TEXT');
        maybeAddCol('pilot_migrations', 'late_verified_agent_version', 'TEXT');

        // Hub-delegated operator authorization: the node's per-installation
        // identity, bound by this hub after the node presents it, and when that
        // happened. Null means "not bound", and minting refuses without it.
        maybeAddCol('nodes', 'operator_installation_id', 'TEXT');
        maybeAddCol('nodes', 'operator_identity_bound_at', 'INTEGER');
        // A changed identity is recorded as pending, never auto-bound. Minting
        // is stopped while it is set; an operator confirms it explicitly.
        maybeAddCol('nodes', 'operator_pending_installation_id', 'TEXT');
        maybeAddCol('nodes', 'operator_pending_identity_at', 'INTEGER');
        // The key ids a node last reported on an authenticated tunnel connect.
        // Advisory display only; minting still follows the capability probe.
        maybeAddCol('nodes', 'operator_reported_key_ids', 'TEXT');
        maybeAddCol('nodes', 'operator_reported_at', 'INTEGER');
        // The retired ids reported with them. Null beside a reported trusted
        // list marks an agent that cannot enforce retirement.
        maybeAddCol('nodes', 'operator_reported_retired_key_ids', 'TEXT');
        // One installation identity can belong to one node row. A restored or
        // cloned node presenting an identity already bound elsewhere is refused
        // by this constraint as well as by the bind method.
        this.db.exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_operator_installation
          ON nodes(operator_installation_id)
          WHERE operator_installation_id IS NOT NULL AND operator_installation_id != ''
        `);
        this.db.exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_operator_pending_installation
          ON nodes(operator_pending_installation_id)
          WHERE operator_pending_installation_id IS NOT NULL AND operator_pending_installation_id != ''
        `);

        // Fleet snapshot per-stack capture warnings (partial-capture surfacing)
        maybeAddCol('fleet_snapshots', 'skipped_stacks', "TEXT NOT NULL DEFAULT '[]'");
        // Captured Stack Dossier metadata (opt-in documentation snapshots)
        maybeAddCol('fleet_snapshots', 'documentation', "TEXT NOT NULL DEFAULT ''");
        // Import provenance and capture evidence. Locally captured rows keep
        // NULL / 'local' / 1; an imported archive records the instance that
        // made it, that it was imported, and whether that archive recorded
        // partial-capture warnings.
        maybeAddCol('fleet_snapshots', 'source_instance_id', 'TEXT');
        if (addColIfMissing('fleet_snapshots', 'origin', "TEXT NOT NULL DEFAULT 'local'")) {
            // A row that already carries a source instance id was imported by an
            // earlier build of this change; mark it so restore never treats its
            // archived node ids as local ones. Every row that predates the import
            // feature was captured locally and stays 'local'. An import that
            // could not name its source is only reachable from an unreleased
            // build of this change, so no released database has one.
            this.db.prepare("UPDATE fleet_snapshots SET origin = 'imported' WHERE source_instance_id IS NOT NULL").run();
        }
        maybeAddCol('fleet_snapshots', 'warnings_known', 'INTEGER NOT NULL DEFAULT 1');

        // Scan finding enrichment: scan-intrinsic fields Trivy returns that the
        // triage/action posture surfaces (status, CVSS, vendor severity, purl,
        // package path, layer). Nullable; older rows simply have no enrichment.
        maybeAddCol('vulnerability_details', 'status', 'TEXT');
        maybeAddCol('vulnerability_details', 'cvss_score', 'REAL');
        maybeAddCol('vulnerability_details', 'cvss_vector', 'TEXT');
        maybeAddCol('vulnerability_details', 'cvss_source', 'TEXT');
        maybeAddCol('vulnerability_details', 'vendor_severity', 'TEXT');
        maybeAddCol('vulnerability_details', 'purl', 'TEXT');
        maybeAddCol('vulnerability_details', 'pkg_path', 'TEXT');
        maybeAddCol('vulnerability_details', 'layer_digest', 'TEXT');

        // Triage decisions layered on CVE suppressions (status + optional OpenVEX
        // justification). Existing rows default to 'accepted' (the prior behavior).
        maybeAddCol('cve_suppressions', 'status', "TEXT NOT NULL DEFAULT 'accepted'");
        maybeAddCol('cve_suppressions', 'justification', 'TEXT');

        maybeAddCol('preflight_runs', 'service_images', 'TEXT');
        // Compose Assurance: additive columns. Legacy rows keep NULL, which the
        // read path treats as an unrecorded coverage / legacy finding identity.
        maybeAddCol('preflight_runs', 'coverage', 'TEXT');
        maybeAddCol('preflight_findings', 'rule_version', 'INTEGER');
        maybeAddCol('preflight_findings', 'subject_kind', 'TEXT');
        maybeAddCol('preflight_findings', 'subject_key', 'TEXT');
        maybeAddCol('preflight_findings', 'source_location', 'TEXT');

        // Scheduled operations migrations
        maybeAddCol('scheduled_task_runs', 'triggered_by', "TEXT NOT NULL DEFAULT 'scheduler'");
        maybeAddCol('scheduled_tasks', 'prune_targets', 'TEXT DEFAULT NULL');
        maybeAddCol('scheduled_tasks', 'target_services', 'TEXT DEFAULT NULL');
        maybeAddCol('scheduled_tasks', 'prune_label_filter', 'TEXT DEFAULT NULL');
        maybeAddCol('scheduled_tasks', 'selector_type', 'TEXT DEFAULT NULL');
        maybeAddCol('scheduled_tasks', 'selector_value', 'TEXT DEFAULT NULL');
        maybeAddCol('scheduled_tasks', 'delete_after_run', 'INTEGER DEFAULT 0');
        maybeAddCol('scheduled_tasks', 'run_at', 'INTEGER DEFAULT NULL');
        maybeAddCol('scheduled_tasks', 'creator_user_id', 'INTEGER DEFAULT NULL');

        // Backfill creator_user_id from the created_by username column.
        // Rows whose username no longer matches a user stay NULL (legacy,
        // unrevalidated path — they were created under the old requireAdmin gate).
        this.db.exec(`
          UPDATE scheduled_tasks
          SET creator_user_id = (
            SELECT id FROM users WHERE username = scheduled_tasks.created_by
          )
          WHERE creator_user_id IS NULL
        `);

        // Recreate stack_update_status with composite PK (node_id, stack_name).
        // Original table had stack_name as sole PK which breaks when multiple nodes share stack names.
        const susInfo = this.db.pragma('table_info(stack_update_status)') as Array<{ name: string; pk: number }>;
        const needsRecreate = susInfo.some(c => c.name === 'stack_name' && c.pk === 1) && !susInfo.some(c => c.name === 'node_id' && c.pk > 0);
        if (needsRecreate) {
          this.db.exec(`
            CREATE TABLE stack_update_status_new (
              node_id INTEGER NOT NULL DEFAULT 0,
              stack_name TEXT NOT NULL,
              has_update INTEGER DEFAULT 0,
              checked_at INTEGER NOT NULL,
              PRIMARY KEY (node_id, stack_name)
            );
            INSERT OR IGNORE INTO stack_update_status_new (node_id, stack_name, has_update, checked_at)
              SELECT COALESCE(node_id, 0), stack_name, has_update, checked_at FROM stack_update_status;
            DROP TABLE stack_update_status;
            ALTER TABLE stack_update_status_new RENAME TO stack_update_status;
          `);
        }

        // Tri-state image-update check outcome. Must run AFTER the composite-PK
        // recreate above (that block recreates the table from the original four
        // columns, so columns added earlier would be dropped). 'ok' = every
        // checkable image was reached; the detector records 'failed'/'partial'
        // plus a reason when registry checks could not determine status, so a
        // failed check is no longer indistinguishable from "up to date".
        maybeAddCol('stack_update_status', 'check_status', "TEXT NOT NULL DEFAULT 'ok'");
        maybeAddCol('stack_update_status', 'last_error', 'TEXT');
        // Per-service image-update snapshot. Must run AFTER the composite-PK
        // recreate above so it is never silently dropped on old installs.
        maybeAddCol('stack_update_status', 'services_json', 'TEXT');
        // Whether an unattended image refresh may touch the stack, recorded by
        // the check that observed it.
        maybeAddCol('stack_update_status', 'unattended_policy_json', 'TEXT');

        this.migrateHealthGateTargetSchema();

        // Drop legacy SSH/TLS columns from pre-0.7 databases (no longer read or written)
        const legacyCols = ['host', 'port', 'ssh_port', 'ssh_user', 'ssh_password', 'ssh_key', 'tls_ca', 'tls_cert', 'tls_key'];
        for (const col of legacyCols) {
            try { this.db.prepare(`ALTER TABLE nodes DROP COLUMN ${col}`).run(); } catch (e: unknown) {
                // Expected: column already dropped or never existed
                if (!String((e as Error)?.message).includes('no such column')) {
                    console.warn(`[DatabaseService] Unexpected error dropping legacy column "${col}":`, (e as Error).message);
                }
            }
        }

        // Initialize default global settings if they don't exist
        const stmt = this.db.prepare('INSERT OR IGNORE INTO global_settings (key, value) VALUES (?, ?)');
        stmt.run('host_cpu_limit', '90');
        stmt.run('host_ram_limit', '90');
        stmt.run('host_disk_limit', '90');
        stmt.run('host_alert_suppression_mins', '60');
        stmt.run('host_alerts_enabled', '0');
        stmt.run('global_crash', '1');
        stmt.run('docker_janitor_gb', '5');
        stmt.run('developer_mode', '0');
        stmt.run('metrics_retention_hours', '24');
        stmt.run('log_retention_days', '30');
        stmt.run('scan_history_per_image_limit', '50');
        // Remove scan results when their image is gone from Docker or their
        // stack folder is deleted, so the Security Overview reflects what still
        // exists. On by default; operators who keep scan history for deleted
        // artifacts can turn it off.
        stmt.run('prune_orphaned_scans', '1');
        stmt.run('trivy_auto_update', '0');
        stmt.run('trivy_last_notified_version', '');
        stmt.run('deploy_block_honor_suppressions', '0');
        stmt.run('pre_deploy_scan_advisory', '0');
        // Outbound CVE exploit-intel (KEV + EPSS) fetch. On by default (a safe
        // convenience that degrades gracefully offline); operators on air-gapped
        // or firewalled hosts can turn it off.
        stmt.run('cve_intel_enabled', '1');
        // Evidence-availability policy: what the deploy gate may do when it
        // cannot prove a target is safe. These defaults reproduce the gate's
        // pre-policy behavior exactly, so seeding them changes no outcome on an
        // existing install. A missing scanner still allows the deploy (a tool
        // outage must not lock an operator out); a failed scan still blocks; a
        // candidate that cannot be evaluated is still held, which is what the
        // Git-managed source path did before it was configurable.
        stmt.run('security_scanner_unavailable', 'allow');
        stmt.run('security_scan_failure', 'block');
        stmt.run('security_candidate_unproven', 'block');
        stmt.run('mesh_auto_recreate', '0');
        stmt.run('prune_on_update', '1');
        // Managed by /api/sso/auth-mode, not the generic /api/settings route
        // (activation needs safety validation).
        stmt.run('authentication_mode', 'local_and_sso');
        stmt.run('health_gate_enabled', '1');
        stmt.run('health_gate_window_seconds', '90');
        // Superseded-generation retention (days) and a per-stack cap on total
        // retained generations (0 = unlimited, default 1). Never applies to the current
        // generation, which stays protected until superseded or released.
        stmt.run('recovery_retention_days', '7');
        stmt.run('recovery_max_generations', '1');
        stmt.run('image_update_check_interval_minutes', '120');
        stmt.run('image_update_check_mode', 'interval');
        stmt.run('image_update_check_cron', '');
        stmt.run('image_update_sidebar_indicators', '1');
        // Opt-out for background registry polling. Default on so upgrades keep
        // current behavior; missing key is also treated as enabled at read time.
        stmt.run('image_update_checks_enabled', '1');
        stmt.run('notification_dispatch_retries', '0');
        stmt.run('env_block_deploy_on_missing_required', '1');
        stmt.run('auto_create_missing_external_networks', '0');
        // Silently extend an actively-used session's cookie instead of hard
        // expiring it. On by default (matches how most session-based web apps
        // behave); admins who want a strict absolute session ceiling can turn
        // it off in Settings > Users.
        stmt.run('session_sliding_refresh', '1');
stmt.run('gitops_schema_version', '1');
        // Global GitOps polling starts off after an upgrade; operators opt in.
        stmt.run('gitops_poll_interval_mins', '0');
        // Minutes between retries of an artifact freeze whose registry resolve
        // could not complete. The reconciler ticks every 60s, so 1 minute is the
        // reachable floor. Kept off the generic read path on purpose: it is only
        // consulted for a target whose approved identity is still unresolved.
        stmt.run('gitops_artifact_retry_interval_mins', '5');
        // Days of GitOps history and settled-outbox rows kept before the
        // monitor's cleanup pass prunes them. Both tables are insert-only and
        // the reconcile tick appends to them continuously, so the window is the
        // only bound on their size; it defaults on rather than off.
        stmt.run('gitops_history_retention_days', '30');
        // SSO role sync defaults off: admin-set roles persist across SSO sign-ins;
        // operators who want IdP group membership to drive roles opt in via Settings > SSO.
        stmt.run('sso_role_sync', '0');
        // Off-site snapshot archives stay plaintext unless an operator opts in.
        // A missing key reads as off. The passphrase is a separate secret and is
        // not seeded.
        stmt.run('cloud_backup_encrypt_archives', '0');

        // Seed the default local node if none exists
        const nodeCount = (this.db.prepare('SELECT COUNT(*) as count FROM nodes').get() as any)?.count || 0;
        if (nodeCount === 0) {
            this.db.prepare(
                'INSERT INTO nodes (name, type, compose_dir, is_default, status, created_at) VALUES (?, ?, ?, ?, ?, ?)'
            ).run('Local', 'local', process.env.COMPOSE_DIR || '/app/compose', 1, 'online', Date.now());
        }

        this.logLocalNodeWarnings();
    }

    /** Count nodes with type='local'. */
    public getLocalNodeCount(): number {
        const row = this.db.prepare("SELECT COUNT(*) as count FROM nodes WHERE type = 'local'").get() as { count: number };
        return row.count;
    }

    /**
     * Log warnings when the local-node count is not exactly one. Extracted as a
     * public method so tests can drive it against known database states without
     * re-running the full schema migration.
     */
    public logLocalNodeWarnings(): void {
        const count = this.getLocalNodeCount();
        if (count > 1) {
            console.warn(
                `[Startup] Found ${count} local nodes (expected 1). ` +
                'Extra local nodes can be removed in Settings → Nodes. ' +
                'Deleting a local node removes its schedules, labels, dossiers, ' +
                'and other node-scoped data; containers on the host are not affected.'
            );
        } else if (count === 0) {
            console.warn(
                '[Startup] No local node found. ' +
                'Create one in Settings → Nodes to manage this instance\'s Docker engine.'
            );
        }
    }

    private migrateAdminToUsersTable(): void {
        const userCount = (this.db.prepare('SELECT COUNT(*) as count FROM users').get() as { count: number })?.count || 0;
        if (userCount > 0) return;

        const settings = this.getGlobalSettings();
        const username = settings.auth_username;
        const passwordHash = settings.auth_password_hash;
        if (!username || !passwordHash) return;

        const now = Date.now();
        this.db.prepare(
            'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
        ).run(username, passwordHash, 'admin', now, now);
        console.log('Migrated legacy admin user to users table.');
    }

    private migrateJsonConfig(dataDir: string) {
        const configPath = path.join(dataDir, 'sencho.json');
        if (fs.existsSync(configPath)) {
            try {
                const data = fs.readFileSync(configPath, 'utf-8');
                const config = JSON.parse(data);

                if (config.username && config.passwordHash && config.jwtSecret) {
                    const stmt = this.db.prepare('INSERT OR IGNORE INTO global_settings (key, value) VALUES (?, ?)');
                    stmt.run('auth_username', config.username);
                    stmt.run('auth_password_hash', config.passwordHash);
                    stmt.run('auth_jwt_secret', config.jwtSecret);

                    console.log('Successfully migrated sencho.json credentials to SQLite global_settings.');
                    fs.unlinkSync(configPath);
                }
            } catch (err) {
                console.error('Failed to migrate sencho.json:', err);
            }
        }
    }

    /**
     * Rebuild health_gate_runs when the CHECK lacks service_update,
     * service_restore, recovery, or rollout, or when target/failure columns are
     * missing. After the CHECK is current, ensure the deployment and rollout
     * binding columns exist.
     * Idempotent and restart-safe: drops a stale temporary table, then rebuilds
     * in one better-sqlite3 transaction so an interrupted startup cannot leave
     * CREATE TABLE health_gate_runs_new blocking the next boot.
     *
     * The rollout binding columns are added after the rebuild rather than
     * declared in it, exactly as deployed_generation_id is: a rebuild copies a
     * fixed column list, so a column the list does not know is dropped on the
     * exact upgrade path that needs it.
     */
    private migrateHealthGateTargetSchema(): void {
        const tableSql = (this.db.prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'health_gate_runs'"
        ).get() as { sql: string } | undefined)?.sql ?? '';
        const cols = this.db.pragma('table_info(health_gate_runs)') as Array<{ name: string }>;
        const colNames = new Set(cols.map(c => c.name));
        const hasTarget = colNames.has('target_scope');
        const hasFailure = colNames.has('failure_source');
        const hasWideTrigger = tableSql.includes('service_update') && tableSql.includes('service_restore');
        const hasRecoveryTrigger = tableSql.includes("'recovery'");
        const hasRolloutTrigger = tableSql.includes("'rollout'");
        if (hasTarget && hasFailure && hasWideTrigger && hasRecoveryTrigger && hasRolloutTrigger) {
            this.ensureHealthGateDeployedGenerationColumn();
            this.ensureHealthGateRolloutBindingColumns();
            return;
        }


        // A previous crash between CREATE and RENAME leaves this temp table behind.
        this.db.exec('DROP TABLE IF EXISTS health_gate_runs_new');

        const targetExpr = hasTarget ? 'target_scope' : "'stack'";
        const serviceExpr = colNames.has('service_name') ? 'service_name' : 'NULL';
        const failureExpr = hasFailure ? 'failure_source' : 'NULL';
        const deployedExpr = colNames.has('deployed_generation_id') ? 'deployed_generation_id' : 'NULL';

        this.db.transaction(() => {
            this.db.exec(`
                CREATE TABLE health_gate_runs_new (
                  id TEXT PRIMARY KEY,
                  node_id INTEGER NOT NULL,
                  stack_name TEXT NOT NULL,
                  trigger_action TEXT NOT NULL CHECK (trigger_action IN ('update','deploy','service_update','service_restore','recovery','rollout')),
                  status TEXT NOT NULL CHECK (status IN ('observing','passed','failed','unknown')),
                  reason TEXT,
                  window_seconds INTEGER NOT NULL,
                  containers_json TEXT NOT NULL DEFAULT '[]',
                  started_at INTEGER NOT NULL,
                  ended_at INTEGER,
                  created_by TEXT,
                  target_scope TEXT NOT NULL DEFAULT 'stack' CHECK (target_scope IN ('stack','service')),
                  service_name TEXT,
                  failure_source TEXT CHECK (failure_source IS NULL OR failure_source IN ('primary','collateral')),
                  deployed_generation_id TEXT NULL
                );
                INSERT INTO health_gate_runs_new (
                  id, node_id, stack_name, trigger_action, status, reason, window_seconds,
                  containers_json, started_at, ended_at, created_by, target_scope, service_name,
                  failure_source, deployed_generation_id
                )
                SELECT
                  id, node_id, stack_name, trigger_action, status, reason, window_seconds,
                  containers_json, started_at, ended_at, created_by,
                  ${targetExpr}, ${serviceExpr}, ${failureExpr}, ${deployedExpr}
                FROM health_gate_runs;
                DROP TABLE health_gate_runs;
                ALTER TABLE health_gate_runs_new RENAME TO health_gate_runs;
                CREATE INDEX IF NOT EXISTS idx_health_gate_runs_node_stack
                  ON health_gate_runs(node_id, stack_name, started_at);
                CREATE INDEX IF NOT EXISTS idx_health_gate_runs_deployed_gen
                  ON health_gate_runs(node_id, stack_name, deployed_generation_id);
            `);
        })();
        this.ensureHealthGateDeployedGenerationColumn();
        this.ensureHealthGateRolloutBindingColumns();
    }

    private ensureHealthGateDeployedGenerationColumn(): void {
        this.tryAddColumn('health_gate_runs', 'deployed_generation_id', 'TEXT');
        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_health_gate_runs_deployed_gen
              ON health_gate_runs(node_id, stack_name, deployed_generation_id);
        `);
    }

    /**
     * Bind a reserved health run to the rollout that asked for it.
     *
     * The reservation is written before the apply is dispatched, so a lost
     * response leaves a row naming the application, intent, rollout generation,
     * artifact set, and frozen policy it was allocated for. Without those
     * bindings a surviving row says only that some stack on some node was being
     * observed, which is not enough to decide whether a late verdict still
     * belongs to a rollout that is running now.
     */
    private ensureHealthGateRolloutBindingColumns(): void {
        this.tryAddColumn('health_gate_runs', 'application_id', 'TEXT');
        this.tryAddColumn('health_gate_runs', 'intent_revision_id', 'TEXT');
        this.tryAddColumn('health_gate_runs', 'rollout_generation_id', 'TEXT');
        this.tryAddColumn('health_gate_runs', 'artifact_set_id', 'TEXT');
        this.tryAddColumn('health_gate_runs', 'health_policy', 'TEXT');
    }

    private migrateEncryptNodeTokens(): void {
        const crypto = CryptoService.getInstance();
        const rows = this.db.prepare("SELECT id, api_token FROM nodes WHERE api_token != '' AND api_token IS NOT NULL").all() as Array<{ id: number; api_token: string }>;
        for (const row of rows) {
            if (!crypto.isEncrypted(row.api_token)) {
                const encrypted = crypto.encrypt(row.api_token);
                this.db.prepare('UPDATE nodes SET api_token = ? WHERE id = ?').run(encrypted, row.id);
            }
        }
    }

    /** Encrypt deploy webhook HMAC secrets at rest; legacy plaintext rows stay readable via decrypt. */
    private migrateEncryptWebhookSecrets(): void {
        const crypto = CryptoService.getInstance();
        const rows = this.db.prepare("SELECT id, secret FROM webhooks WHERE secret != '' AND secret IS NOT NULL").all() as Array<{ id: number; secret: string }>;
        for (const row of rows) {
            if (!crypto.isEncrypted(row.secret)) {
                this.db.prepare('UPDATE webhooks SET secret = ? WHERE id = ?').run(crypto.encrypt(row.secret), row.id);
            }
        }
    }

    /** Align S3 access keys with secret-key handling: ciphertext in settings and system_state. */
    private migrateEncryptCloudBackupAccessKeys(): void {
        const crypto = CryptoService.getInstance();
        const setting = this.db.prepare("SELECT value FROM global_settings WHERE key = 'cloud_backup_access_key'").get() as { value: string } | undefined;
        if (setting?.value && !crypto.isEncrypted(setting.value)) {
            this.db.prepare("UPDATE global_settings SET value = ? WHERE key = 'cloud_backup_access_key'").run(crypto.encrypt(setting.value));
            this.cachedGlobalSettings = null;
        }
        const state = this.db.prepare("SELECT value FROM system_state WHERE key = 'sencho_cloud_backup_access_key'").get() as { value: string } | undefined;
        if (state?.value && !crypto.isEncrypted(state.value)) {
            this.db.prepare("UPDATE system_state SET value = ? WHERE key = 'sencho_cloud_backup_access_key'").run(crypto.encrypt(state.value));
        }
    }

    /**
     * Seal every notification channel URL at rest. Discord, Slack, ntfy and
     * generic webhook URLs carry the bearer token in the path or query, so they
     * get the same `enc:` form Apprise endpoints already use. Per-row and
     * idempotent: rows already sealed are skipped, so an interrupted pass or a
     * second boot converges. Legacy plaintext stays readable until sealed.
     */
    public migrateEncryptNotificationChannelUrls(): void {
        const crypto = CryptoService.getInstance();
        this.db.transaction(() => {
            const agents = this.db.prepare("SELECT id, type, url, config FROM agents").all() as Array<{ id: number; type: string; url: string | null; config: string | null }>;
            for (const row of agents) {
                const url = row.url && !crypto.isEncrypted(row.url) ? crypto.encrypt(row.url) : row.url;
                const config = row.type === 'apprise' && row.config && !crypto.isEncrypted(row.config) ? crypto.encrypt(row.config) : row.config;
                if (url !== row.url || config !== row.config) {
                    this.db.prepare('UPDATE agents SET url = ?, config = ? WHERE id = ?').run(url, config, row.id);
                }
            }
            const routes = this.db.prepare("SELECT id, channel_type, channel_url, config FROM notification_routes").all() as Array<{ id: number; channel_type: string; channel_url: string | null; config: string | null }>;
            for (const row of routes) {
                const url = row.channel_url && !crypto.isEncrypted(row.channel_url) ? crypto.encrypt(row.channel_url) : row.channel_url;
                const config = row.channel_type === 'apprise' && row.config && !crypto.isEncrypted(row.config) ? crypto.encrypt(row.config) : row.config;
                if (url !== row.channel_url || config !== row.config) {
                    this.db.prepare('UPDATE notification_routes SET channel_url = ?, config = ? WHERE id = ?').run(url, config, row.id);
                }
            }
        })();
    }

    /**
     * Seal the instance signing secret at rest.
     *
     * The value is not changed, only wrapped, so every session cookie, API
     * credential, Pilot enrollment fingerprint and attestation signed before
     * this boot keeps verifying. A row that already holds ciphertext must open
     * with the current data key; if it does not (a restored database without
     * its `encryption.key`), startup stops. Carrying on would either leave the
     * instance with no usable secret, which the setup flow reads as "not yet
     * configured", or sign with the ciphertext itself.
     */
    private migrateEncryptSigningSecret(): void {
        const crypto = CryptoService.getInstance();
        const row = this.db.prepare("SELECT value FROM global_settings WHERE key = 'auth_jwt_secret'").get() as { value: string } | undefined;
        if (!row?.value) return;
        if (crypto.isEncrypted(row.value)) {
            this.openSigningSecret(row.value);
            return;
        }
        // Write only the sealed form; the plaintext is not logged or kept.
        this.db.prepare("UPDATE global_settings SET value = ? WHERE key = 'auth_jwt_secret'").run(crypto.encrypt(row.value));
        this.cachedGlobalSettings = null;
    }

    /** Seal the stored license key; the entitlement path reads it through getLicenseKey(). */
    private migrateEncryptLicenseKey(): void {
        const crypto = CryptoService.getInstance();
        const row = this.db.prepare("SELECT value FROM system_state WHERE key = 'license_key'").get() as { value: string } | undefined;
        if (row?.value && !crypto.isEncrypted(row.value)) {
            this.db.prepare("UPDATE system_state SET value = ? WHERE key = 'license_key'").run(crypto.encrypt(row.value));
        }
    }

    private openSigningSecret(stored: string): string {
        try {
            return CryptoService.getInstance().decrypt(stored);
        } catch {
            throw new Error(
                'The instance signing secret cannot be opened with the current encryption.key. ' +
                'Restore the encryption.key that belongs to this database, then start again.'
            );
        }
    }

    /** The license key in the clear, or null when none is stored or it cannot be opened. */
    public getLicenseKey(): string | null {
        const stored = this.getSystemState('license_key');
        if (!stored) return null;
        try {
            return CryptoService.getInstance().decrypt(stored);
        } catch {
            console.warn('[License] The stored license key cannot be opened with the current encryption.key; treating it as absent.');
            return null;
        }
    }

    public setLicenseKey(licenseKey: string): void {
        this.setSystemState('license_key', this.sealStoredSecret(licenseKey));
    }

    private migrateSSOColumns(): void {
        const maybeAddCol = (table: string, col: string, def: string) => {
            try { this.db.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`).run(); } catch (e: unknown) {
                // Expected: column already exists
                if (!String((e as Error)?.message).includes('duplicate column')) {
                    console.warn(`[DatabaseService] Unexpected error adding column "${col}" to "${table}":`, (e as Error).message);
                }
            }
        };
        maybeAddCol('users', 'auth_provider', "TEXT NOT NULL DEFAULT 'local'");
        maybeAddCol('users', 'provider_id', 'TEXT DEFAULT NULL');
        maybeAddCol('users', 'email', 'TEXT DEFAULT NULL');
        maybeAddCol('users', 'token_version', 'INTEGER NOT NULL DEFAULT 1');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS sso_config (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                provider TEXT NOT NULL UNIQUE,
                enabled INTEGER DEFAULT 0,
                config_json TEXT NOT NULL DEFAULT '{}',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_users_provider ON users(auth_provider, provider_id) WHERE provider_id IS NOT NULL;
        `);
    }

    private migrateRegistries(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS registries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                url TEXT NOT NULL,
                type TEXT NOT NULL DEFAULT 'custom',
                username TEXT NOT NULL DEFAULT '',
                secret TEXT NOT NULL DEFAULT '',
                aws_region TEXT DEFAULT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
        `);
    }

    private migrateRegistryDelivery(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS registry_delivery_events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                event_id TEXT UNIQUE NOT NULL,
                delivery_source_id TEXT NOT NULL,
                stack TEXT,
                op TEXT,
                attestation_jti TEXT,
                prep_id_sha256 TEXT,
                temp_dir_id TEXT,
                event_type TEXT NOT NULL,
                source_hash TEXT,
                pruned_through_seq INTEGER,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_registry_delivery_events_source_seq
                ON registry_delivery_events(delivery_source_id, seq);

            CREATE TABLE IF NOT EXISTS registry_delivery_imported_events (
                event_id TEXT NOT NULL,
                delivery_source_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                hub_node_id_snapshot INTEGER NOT NULL,
                stack TEXT,
                op TEXT,
                attestation_jti TEXT,
                prep_id_sha256 TEXT,
                temp_dir_id TEXT,
                event_type TEXT NOT NULL,
                source_hash TEXT,
                pruned_through_seq INTEGER,
                created_at INTEGER NOT NULL,
                imported_at INTEGER NOT NULL,
                PRIMARY KEY (delivery_source_id, event_id)
            );

            CREATE TABLE IF NOT EXISTS registry_delivery_import_cursor (
                delivery_source_id TEXT PRIMARY KEY,
                last_seq INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
        `);

        const existing = this.db.prepare(
            'SELECT value FROM global_settings WHERE key = ?',
        ).get('delivery_source_id') as { value: string } | undefined;
        if (!existing) {
            const id = crypto.randomUUID();
            this.db.prepare(
                'INSERT INTO global_settings (key, value) VALUES (?, ?)',
            ).run('delivery_source_id', id);
            this.cachedGlobalSettings = null;
        }
    }

    private migrateRoleAssignments(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS role_assignments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                role TEXT NOT NULL,
                resource_type TEXT NOT NULL,
                resource_id TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_role_assignments_user ON role_assignments(user_id);
            CREATE INDEX IF NOT EXISTS idx_role_assignments_resource ON role_assignments(resource_type, resource_id);
        `);
        this.migrateRoleAssignmentsNodeQualified();
    }

    /**
     * Rebuild role_assignments with Mesh-style stack identity (node_id, resource_id).
     * Idempotent: probes sqlite_master for the final CHECK and both partial unique indexes.
     */
    private migrateRoleAssignmentsNodeQualified(): void {
        const tableSql = (this.db.prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'role_assignments'"
        ).get() as { sql: string } | undefined)?.sql ?? '';
        const indexRows = this.db.prepare(
            "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'role_assignments'"
        ).all() as Array<{ name: string; sql: string | null }>;
        const hasNodeIdColumn = (this.db.prepare(
            'PRAGMA table_info(role_assignments)'
        ).all() as Array<{ name: string }>).some((column) => column.name === 'node_id');
        const indexSqlByName = new Map(indexRows.map((r) => [r.name, r.sql ?? '']));
        const checkOk =
            tableSql.includes("resource_type = 'stack' AND node_id IS NOT NULL") &&
            tableSql.includes("resource_type = 'node' AND node_id IS NULL");
        const stackUniqueSql = indexSqlByName.get('idx_role_assignments_stack_unique') ?? '';
        const nodeUniqueSql = indexSqlByName.get('idx_role_assignments_node_unique') ?? '';
        const stackUniqueOk =
            stackUniqueSql.includes('user_id') &&
            stackUniqueSql.includes('role') &&
            stackUniqueSql.includes('resource_type') &&
            stackUniqueSql.includes('resource_id') &&
            stackUniqueSql.includes('node_id') &&
            /WHERE\s+resource_type\s*=\s*'stack'/i.test(stackUniqueSql);
        const nodeUniqueOk =
            nodeUniqueSql.includes('user_id') &&
            nodeUniqueSql.includes('role') &&
            nodeUniqueSql.includes('resource_type') &&
            nodeUniqueSql.includes('resource_id') &&
            /WHERE\s+resource_type\s*=\s*'node'/i.test(nodeUniqueSql) &&
            !/node_id/.test(nodeUniqueSql.replace(/WHERE[\s\S]*/i, ''));
        if (checkOk && stackUniqueOk && nodeUniqueOk) return;

        this.db.exec('DROP TABLE IF EXISTS role_assignments_new');

        // Do not call getDefaultNode(): NODE_COLUMNS may include columns not
        // yet added when this migration runs early in the constructor chain.
        const defaultNodeId = (
            this.db.prepare('SELECT id FROM nodes WHERE is_default = 1 LIMIT 1').get() as { id: number } | undefined
        )?.id ?? null;

        this.db.transaction(() => {
            this.db.exec(`
                CREATE TABLE role_assignments_new (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    role TEXT NOT NULL,
                    resource_type TEXT NOT NULL,
                    resource_id TEXT NOT NULL,
                    node_id INTEGER,
                    created_at INTEGER NOT NULL,
                    CHECK (
                        (resource_type = 'stack' AND node_id IS NOT NULL)
                        OR (resource_type = 'node' AND node_id IS NULL)
                    ),
                    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
                    FOREIGN KEY(node_id) REFERENCES nodes(id) ON DELETE CASCADE
                );
            `);

            this.db.exec(`
                INSERT INTO role_assignments_new (id, user_id, role, resource_type, resource_id, node_id, created_at)
                SELECT id, user_id, role, resource_type, resource_id, NULL, created_at
                FROM role_assignments
                WHERE resource_type = 'node';
            `);

            if (hasNodeIdColumn) {
                this.db.exec(`
                    INSERT INTO role_assignments_new (id, user_id, role, resource_type, resource_id, node_id, created_at)
                    SELECT id, user_id, role, resource_type, resource_id, node_id, created_at
                    FROM role_assignments
                    WHERE resource_type = 'stack' AND node_id IS NOT NULL
                `);
            } else if (defaultNodeId !== null) {
                this.db.prepare(`
                    INSERT INTO role_assignments_new (id, user_id, role, resource_type, resource_id, node_id, created_at)
                    SELECT id, user_id, role, resource_type, resource_id, ?, created_at
                    FROM role_assignments
                    WHERE resource_type = 'stack'
                `).run(defaultNodeId);
            }
            // No default node: legacy stack rows are intentionally omitted (fail closed).

            this.db.exec(`
                DROP TABLE role_assignments;
                ALTER TABLE role_assignments_new RENAME TO role_assignments;
                CREATE INDEX IF NOT EXISTS idx_role_assignments_user ON role_assignments(user_id);
                CREATE INDEX IF NOT EXISTS idx_role_assignments_resource ON role_assignments(resource_type, resource_id);
                CREATE UNIQUE INDEX IF NOT EXISTS idx_role_assignments_stack_unique
                    ON role_assignments(user_id, role, resource_type, resource_id, node_id)
                    WHERE resource_type = 'stack';
                CREATE UNIQUE INDEX IF NOT EXISTS idx_role_assignments_node_unique
                    ON role_assignments(user_id, role, resource_type, resource_id)
                    WHERE resource_type = 'node';
            `);
        })();
    }

    private migrateNotificationRoutes(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS notification_routes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                stack_patterns TEXT NOT NULL,
                channel_type TEXT NOT NULL,
                channel_url TEXT NOT NULL,
                priority INTEGER NOT NULL DEFAULT 0,
                enabled INTEGER DEFAULT 1,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_notification_routes_priority ON notification_routes(priority);
        `);
        // Track external dispatch errors on notification records
        try { this.db.prepare('ALTER TABLE notification_history ADD COLUMN dispatch_error TEXT').run(); } catch { /* already exists */ }
    }

    private migrateNotificationRoutesNodeId(): void {
        try {
            this.db.prepare('ALTER TABLE notification_routes ADD COLUMN node_id INTEGER NULL').run();
        } catch {
            // column already present
        }
        this.db.prepare('CREATE INDEX IF NOT EXISTS idx_notification_routes_node_priority ON notification_routes(node_id, enabled, priority)').run();
    }

    private tryAddColumn(table: string, col: string, def: string): boolean {
        try {
            this.db.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`).run();
            return true;
        } catch (err) {
            const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
            if (!message.includes('duplicate column name')) throw err;
            return false;
        }
    }

    private migrateNotificationRoutesMatchers(): void {
        this.tryAddColumn('notification_routes', 'label_ids', 'TEXT NULL');
        this.tryAddColumn('notification_routes', 'categories', 'TEXT NULL');
    }

    private migrateNotificationChannelConfig(): void {
        this.tryAddColumn('agents', 'config', 'TEXT NULL');
        this.tryAddColumn('agents', 'payload_template', 'TEXT NULL');
        this.tryAddColumn('notification_routes', 'config', 'TEXT NULL');
    }

    private migrateNotificationRouteLevels(): void {
        this.tryAddColumn('notification_routes', 'levels', 'TEXT NULL');
    }

    /**
     * Routing keys from `io.sencho.notify.route`: the keys a rule matches on,
     * and the keys a dispatched alert was routed with (recorded after dispatch,
     * so the bell is never held waiting for the key lookup).
     */
    private migrateNotificationRouteKeys(): void {
        this.tryAddColumn('notification_routes', 'route_keys', 'TEXT NULL');
        this.tryAddColumn('notification_history', 'route_keys', 'TEXT NULL');
    }

    private migrateNotificationSuppressionRules(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS notification_suppression_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                node_id INTEGER NULL,
                stack_patterns TEXT NOT NULL,
                label_ids TEXT NULL,
                categories TEXT NULL,
                levels TEXT NULL,
                applies_to TEXT NOT NULL,
                enabled INTEGER DEFAULT 1,
                expires_at INTEGER NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_notification_suppression_enabled
                ON notification_suppression_rules(enabled, expires_at);
            CREATE TABLE IF NOT EXISTS notification_suppression_rule_tombstones (
                id INTEGER PRIMARY KEY,
                deleted_at INTEGER NOT NULL
            );
        `);
        this.tryAddColumn('notification_suppression_rules', 'schedule', 'TEXT NULL');
        // kind + source_updated_at: hub-authored retract ordering. Legacy rows stay
        // permanent (fail closed); source_updated_at backfills from deleted_at for
        // audit continuity but is never compared to receiver wall clocks on write paths.
        this.tryAddColumn(
            'notification_suppression_rule_tombstones',
            'kind',
            "TEXT NOT NULL DEFAULT 'permanent'",
        );
        this.tryAddColumn(
            'notification_suppression_rule_tombstones',
            'source_updated_at',
            'INTEGER',
        );
        this.db.prepare(
            `UPDATE notification_suppression_rule_tombstones
             SET source_updated_at = deleted_at
             WHERE source_updated_at IS NULL`,
        ).run();
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS notification_suppression_pending_retractions (
                rule_id INTEGER NOT NULL,
                node_id INTEGER NOT NULL,
                kind TEXT NOT NULL,
                source_updated_at INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                last_error TEXT,
                PRIMARY KEY (rule_id, node_id)
            );
            CREATE INDEX IF NOT EXISTS idx_supp_pending_retract_node
                ON notification_suppression_pending_retractions(node_id);
        `);
    }

    private migrateNotificationHistoryContext(): void {
        this.tryAddColumn('notification_history', 'stack_name', 'TEXT');
        this.tryAddColumn('notification_history', 'container_name', 'TEXT');
        this.tryAddColumn('notification_history', 'suppression_match', 'TEXT');
    }

    private migrateStackDossierHashes(): void {
        this.tryAddColumn('stack_dossiers', 'source_hash', 'TEXT');
        this.tryAddColumn('stack_dossiers', 'rendered_hash', 'TEXT');
        this.tryAddColumn('stack_dossiers', 'last_drift_check_at', 'INTEGER');
    }

    private migrateDriftFindingDismissals(): void {
        this.tryAddColumn('stack_drift_findings', 'dismissed_by', 'TEXT');
        this.tryAddColumn('stack_drift_findings', 'dismissed_at', 'INTEGER');
        this.tryAddColumn('stack_drift_findings', 'dismissed_fingerprint', 'TEXT');
        this.tryAddColumn('stack_drift_findings', 'dismissed_mode', 'TEXT');
        this.tryAddColumn('stack_drift_findings', 'dismissed_expires_at', 'INTEGER');
        this.tryAddColumn('stack_drift_findings', 'dismissed_count', 'INTEGER');
    }

    private migrateGitSourceSshDeployKey(): void {
        this.tryAddColumn('stack_git_sources', 'encrypted_deploy_key', 'TEXT');
        this.tryAddColumn('stack_git_sources', 'ssh_known_hosts_entry', 'TEXT');
        this.tryAddColumn('stack_git_sources', 'ssh_host_key_fingerprint', 'TEXT');
    }

    private migrateGitSourcePrivateCa(): void {
        this.tryAddColumn('stack_git_sources', 'encrypted_ca_bundle', 'TEXT');
        this.tryAddColumn('gitops_create_checkpoints', 'encrypted_ca_bundle', 'TEXT');
    }

    private migrateGitSourceManifest(): void {
        // Cache columns for the managed-project manifest (the manifest FILE in
        // <DATA_DIR>/git-managed/<nodeId>/<stackName>/ is the source of truth).
        this.tryAddColumn('stack_git_sources', 'manifest_version', 'INTEGER');
        this.tryAddColumn('stack_git_sources', 'manifest_state', 'TEXT');
        this.tryAddColumn('stack_git_sources', 'manifest_generation', 'TEXT');
    }

    private migrateGitSourceChangePlan(): void {
        this.tryAddColumn('stack_git_sources', 'pending_plan_fingerprint', 'TEXT');
        this.tryAddColumn('stack_git_sources', 'pending_plan_blocked', 'INTEGER');
        this.tryAddColumn('stack_git_sources', 'pending_plan_summary', 'TEXT');
        this.tryAddColumn('stack_git_sources', 'last_plan_fingerprint', 'TEXT');
        this.tryAddColumn('stack_git_sources', 'last_plan_outcome', 'TEXT');
    }

    private migrateRecoveryColumns(): void {
        this.tryAddColumn('stack_update_recovery_generations', 'gitops_generation_id', 'TEXT');
        this.tryAddColumn('stack_update_recovery_generations', 'gitops_artifact_set_id', 'TEXT');
        this.tryAddColumn('stack_update_recovery_generations', 'gitops_source_acceptance_ref', 'TEXT');
        this.tryAddColumn('stack_update_recovery_generations', 'earlier_project', 'TEXT');
        this.tryAddColumn('stack_update_recovery_generations', 'projects_at_capture', 'TEXT');
        this.tryAddColumn('stack_update_recovery_generations', 'from_git', 'INTEGER');
    }

    private migrateGitOpsPauseOrigin(): void {
        // SQLite cannot add a CHECK through ALTER TABLE, so an upgraded database
        // enforces the enum in application code only; the fresh-install DDL
        // carries it. Rows that already held a system or health pause backfill
        // as 'operator', the safe direction: they survive an acceptance until an
        // operator resumes once, rather than being lifted unannounced.
        this.tryAddColumn('gitops_applications', 'pause_origin', "TEXT NOT NULL DEFAULT 'operator'");
    }

    private migrateGitOpsRolloutWithdrawal(): void {
        const added = this.tryAddColumn('gitops_rollout_generations', 'withdrawn_at', 'INTEGER NULL');
        const backfilled = this.getGlobalSettings()['gitops_rollout_withdrawal_backfilled'] === '1';
        if (!added && backfilled) return;
        // The ALTER commits on its own, so the backfill is tracked by a settings
        // flag rather than by the column's presence: a crash between the two
        // statements, or a downgrade and re-upgrade, resumes the backfill
        // instead of skipping it. The flag and the backfill commit together, so
        // a partial state cannot persist.
        //
        // A generation superseded before this column existed cannot say whether
        // the operator or a system path superseded it. Backfill every
        // superseded authorization as withdrawn, the safe direction: the
        // automatic policy waits for a person once after the upgrade rather
        // than re-minting a rollout the operator may have withdrawn.
        this.db.transaction(() => {
            if (!backfilled) {
                this.db.prepare(
                    `UPDATE gitops_rollout_generations SET withdrawn_at = superseded_at
                     WHERE superseded_at IS NOT NULL AND provenance = 'rollout_authorization'`,
                ).run();
                this.db.prepare(
                    "INSERT OR REPLACE INTO global_settings (key, value) VALUES ('gitops_rollout_withdrawal_backfilled', '1')",
                ).run();
            }
        })();
        this.cachedGlobalSettings = null;
    }

    private migrateGitOpsSourceConfirmation(): void {
        // A confirmed absence of placement has to stay distinct from an
        // acceptance nobody confirmed, and the promise that a rollout would
        // wait has to survive the request. Both live in this object. A null
        // column means no object was stored. When the placement pointer is
        // also set, the reader treats that pointer as a confirmation that
        // must wait for a person.
        this.tryAddColumn('gitops_approvals', 'source_confirmation_json', 'TEXT NULL');
    }

    private migrateGitOpsCreateCheckpointSshDeployKey(): void {
        this.tryAddColumn('gitops_create_checkpoints', 'encrypted_deploy_key', 'TEXT');
        this.tryAddColumn('gitops_create_checkpoints', 'ssh_known_hosts_entry', 'TEXT');
        this.tryAddColumn('gitops_create_checkpoints', 'ssh_host_key_fingerprint', 'TEXT');
    }

    private migrateGitSourceMultiFile(): void {
        this.tryAddColumn('stack_git_sources', 'compose_paths', 'TEXT');
        this.tryAddColumn('stack_git_sources', 'context_dir', 'TEXT');
        this.tryAddColumn('stack_git_sources', 'applied_deploy_spec', 'TEXT');
        // Backfill legacy rows so compose_paths is always a JSON array. parseGitSource
        // also normalizes on read, so this is belt-and-suspenders for any direct readers.
        try {
            this.db.prepare(
                `UPDATE stack_git_sources SET compose_paths = json_array(compose_path) WHERE compose_paths IS NULL`
            ).run();
        } catch (e) {
            console.warn('[DatabaseService] git-source compose_paths backfill skipped:', (e as Error).message);
        }
    }

    private migrateNodeUpdateSkips(): void {
        // Hub operator key retirement delivery to proxy nodes. Two small tables,
        // both additive: a rollback to an older build ignores them. The ack row is
        // evidence that a node answered; nothing here ever decides whether the
        // hub mints or whether a node trusts a key.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS operator_key_retirement_nodes (
                node_id INTEGER PRIMARY KEY,
                capable INTEGER NOT NULL,
                probed_at INTEGER NOT NULL,
                target TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS operator_key_retirement_acks (
                node_id INTEGER NOT NULL,
                kid TEXT NOT NULL,
                result TEXT NOT NULL,
                attempted_at INTEGER NOT NULL,
                acked_at INTEGER,
                installation_id TEXT,
                target TEXT NOT NULL DEFAULT '',
                PRIMARY KEY (node_id, kid)
            );
        `);
        try {
            this.db.prepare(`
                CREATE TABLE IF NOT EXISTS node_update_skips (
                    node_id INTEGER PRIMARY KEY,
                    skipped_version TEXT NOT NULL,
                    skipped_at INTEGER NOT NULL,
                    skipped_by TEXT NOT NULL,
                    FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
                )
            `).run();
        } catch (e) {
            console.warn('[DatabaseService] node_update_skips migration:', (e as Error).message);
        }
    }

    private migrateNodeSealingKeys(): void {
        try {
            // FK is enforced, so removing a node cascades here; deleteNode also removes children.
            this.db.prepare(`
                CREATE TABLE IF NOT EXISTS node_sealing_keys (
                    node_id INTEGER PRIMARY KEY,
                    pubkey TEXT NOT NULL,
                    fingerprint TEXT NOT NULL,
                    registered_at INTEGER NOT NULL,
                    FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
                )
            `).run();
        } catch (e) {
            console.warn('[DatabaseService] node_sealing_keys migration:', (e as Error).message);
        }
    }

    private migrateStackAlertServiceScope(): void {
        this.tryAddColumn('stack_alerts', 'service_name', 'TEXT');
        try {
            // FK is enforced, so removing an alert cascades here; deleteStackAlert also removes children.
            this.db.prepare(`
                CREATE TABLE IF NOT EXISTS stack_alert_service_cooldowns (
                    alert_id INTEGER NOT NULL,
                    service_name TEXT NOT NULL,
                    last_fired_at INTEGER NOT NULL,
                    PRIMARY KEY (alert_id, service_name),
                    FOREIGN KEY (alert_id) REFERENCES stack_alerts(id) ON DELETE CASCADE
                )
            `).run();
        } catch (e) {
            console.error('[DatabaseService] stack_alert_service_cooldowns migration failed:', (e as Error).message);
            throw e;
        }
    }

    private migrateScanPolicyFleetColumns(): void {
        this.tryAddColumn('scan_policies', 'node_identity', "TEXT NOT NULL DEFAULT ''");
        this.tryAddColumn('scan_policies', 'replicated_from_control', 'INTEGER NOT NULL DEFAULT 0');
    }

    /**
     * Legacy auto-apply boolean to source policy. Webhooks always fetched before
     * consulting the boolean, so a `0` row was review-only, not manual: every
     * row with a git source converts (0 to review, 1 to automatic). Interval
     * columns stay NULL so an upgrade starts no unattended polling; global
     * polling seeds off separately. Gated on gitops_schema_version and idempotent.
     */
    private migrateGitOpsSourcePolicy(): void {
        if (this.getGlobalSettingFresh('gitops_schema_version') === '2') return;
        try {
            this.db.transaction(() => {
                this.db.prepare(`
                    UPDATE gitops_applications
                    SET source_policy = (
                        SELECT CASE WHEN s.auto_apply_on_webhook = 1 THEN 'automatic' ELSE 'review' END
                        FROM stack_git_sources s
                        WHERE s.stack_name = gitops_applications.stack_name
                    )
                    WHERE EXISTS (
                        SELECT 1 FROM stack_git_sources s
                        WHERE s.stack_name = gitops_applications.stack_name
                    )
                `).run();
                this.updateGlobalSetting('gitops_schema_version', '2');
            })();
        } catch (e) {
            console.error('[DatabaseService] gitops source policy migration failed:', (e as Error).message);
            throw e;
        }
    }

    /**
     * Risk-based deploy-gate inputs. The defaults preserve existing rows as
     * severity-only (block_on_severity=1, KEV/fixable off); new policies set
     * these explicitly to the risk-first posture at their create path.
     */
    private migrateScanPolicyRiskColumns(): void {
        this.tryAddColumn('scan_policies', 'block_on_severity', 'INTEGER NOT NULL DEFAULT 1');
        this.tryAddColumn('scan_policies', 'block_on_kev', 'INTEGER NOT NULL DEFAULT 0');
        this.tryAddColumn('scan_policies', 'block_on_fixable', 'INTEGER NOT NULL DEFAULT 0');
    }

    private migrateSecretMisconfigColumns(): void {
        this.tryAddColumn('vulnerability_scans', 'secret_count', 'INTEGER NOT NULL DEFAULT 0');
        this.tryAddColumn('vulnerability_scans', 'misconfig_count', 'INTEGER NOT NULL DEFAULT 0');
        this.tryAddColumn('vulnerability_scans', 'scanners_used', "TEXT NOT NULL DEFAULT 'vuln'");
    }

    private migrateAgentsAndNotificationsNodeId(): void {
        this.tryAddColumn('agents', 'node_id', 'INTEGER NOT NULL DEFAULT 0');
        this.tryAddColumn('notification_history', 'node_id', 'INTEGER NOT NULL DEFAULT 0');
        const tryIndex = (sql: string, label: string) => {
            try {
                this.db.prepare(sql).run();
            } catch (e) {
                console.warn(`[DatabaseService] Could not create ${label}:`, (e as Error).message);
            }
        };
        tryIndex(
            'CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_node_type ON agents(node_id, type)',
            'agents(node_id, type) unique index',
        );
        tryIndex(
            'CREATE INDEX IF NOT EXISTS idx_notif_history_node_timestamp ON notification_history(node_id, timestamp DESC)',
            'notification_history(node_id, timestamp) index',
        );
    }

    private migratePolicyEvaluationColumn(): void {
        try {
            this.db
                .prepare('ALTER TABLE vulnerability_scans ADD COLUMN policy_evaluation TEXT')
                .run();
        } catch {
            /* column already present */
        }
    }

    /**
     * The Trivy vulnerability-database build a scan's findings came from.
     *
     * Nullable on purpose: rows written before this column existed have no
     * revision, and the deploy gate's cache rule reads null as "cannot prove this
     * row is current", so each such row misses once and a fresh scan records one.
     */
    private migrateVulnDbUpdatedAtColumn(): void {
        this.tryAddColumn('vulnerability_scans', 'vuln_db_updated_at', 'INTEGER');
    }

    /**
     * The platform of the image a scan read. Rows written before this column
     * existed have no platform, so a platform-keyed lookup misses them; a
     * successful fresh scan records one, while a caller that cannot name the
     * child still matches the old row.
     */
    private migrateScanPlatformColumn(): void {
        this.tryAddColumn('vulnerability_scans', 'platform', 'TEXT');
        this.tryAddColumn('vulnerability_scans', 'packages_read', 'INTEGER');
        // The image the scanner read, so a stored scan answers for an image ID
        // only when it read that image. Null for older rows.
        this.tryAddColumn('vulnerability_scans', 'scanned_image_id', 'TEXT');
    }

    private migrateNotificationCategory(): void {
        try {
            this.db.prepare('ALTER TABLE notification_history ADD COLUMN category TEXT').run();
        } catch {
            // column already present
        }
    }

    private migrateNotificationActor(): void {
        this.tryAddColumn('notification_history', 'actor_username', 'TEXT');
        try {
            this.db.prepare(
                'CREATE INDEX IF NOT EXISTS idx_notif_history_node_stack_ts ON notification_history(node_id, stack_name, timestamp DESC) WHERE stack_name IS NOT NULL'
            ).run();
        } catch {
            // index already present or partial-index syntax unsupported
        }
    }

    /**
     * A GitOps history/operation reference and a dedupe key, so notification
     * fanout for a settled GitOps attempt can be repaired from durable state
     * (retried at startup after a crash between commit and fanout) without
     * ever inserting a duplicate notification for the same attempt.
     */
    private migrateNotificationGitOpsDedupe(): void {
        this.tryAddColumn('notification_history', 'gitops_operation_id', 'TEXT');
        this.tryAddColumn('notification_history', 'dedupe_key', 'TEXT');
        try {
            this.db.prepare(
                'CREATE UNIQUE INDEX IF NOT EXISTS idx_notif_history_dedupe_key ON notification_history(dedupe_key) WHERE dedupe_key IS NOT NULL'
            ).run();
        } catch (err) {
            // Unlike a pure performance index, this one is the ON CONFLICT
            // target every addNotificationHistory() insert names. If it is
            // missing, every notification write in the product fails, not
            // just GitOps ones, so a silent catch here would turn into an
            // unexplained total outage instead of a diagnosable startup log.
            console.error('[DatabaseService] Failed to create notification dedupe index:', err);
        }
    }

    private migrateMeshTables(): void {
        try {
            if (isPilotMode()) {
                // Per C-3 design, mesh state lives on central. Pilots never write
                // to mesh_stacks; alias data arrives via the D-1 override push
                // and lives in MeshService.pilotAliasOverlay. Drop any leftover
                // rows from a prior central-mode boot and skip the CREATE.
                this.db.prepare('DROP TABLE IF EXISTS mesh_stacks').run();
            } else {
                this.db.prepare(`
                    CREATE TABLE IF NOT EXISTS mesh_stacks (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        node_id INTEGER NOT NULL,
                        stack_name TEXT NOT NULL,
                        created_at INTEGER NOT NULL,
                        created_by TEXT,
                        last_known_services TEXT,
                        UNIQUE(node_id, stack_name),
                        FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
                    )
                `).run();
                this.db.prepare('CREATE INDEX IF NOT EXISTS idx_mesh_stacks_node ON mesh_stacks(node_id)').run();
                // Last services (JSON) seen for the stack while its node was
                // reachable. Keeps aliases and port reservations stable while
                // the node is offline. Declared in the CREATE above so a fresh
                // install never depends on the ALTER; this covers a database
                // created before the column existed. `listMeshStacks` selects
                // the column unconditionally, so a failure here is not
                // survivable by the callers, hence the loud error above.
                this.tryAddColumn('mesh_stacks', 'last_known_services', 'TEXT');
            }
        } catch (e) {
            console.warn('[DatabaseService] mesh_stacks migration:', (e as Error).message);
        }
        try {
            this.db.prepare(`
                CREATE TABLE IF NOT EXISTS stack_project_env_files (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    node_id INTEGER NOT NULL,
                    stack_name TEXT NOT NULL,
                    env_file TEXT NOT NULL,
                    position INTEGER NOT NULL,
                    UNIQUE(node_id, stack_name, env_file),
                    FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
                )
            `).run();
            this.db.prepare('CREATE INDEX IF NOT EXISTS idx_stack_project_env_files_lookup ON stack_project_env_files(node_id, stack_name)').run();
        } catch (e) {
            console.warn('[DatabaseService] stack_project_env_files migration:', (e as Error).message);
        }
        // mesh_centrals was the peer-side cache of the reverse-callback JWT
        // (central → peer bootstrap material). Peer→central traffic now
        // multiplexes over the existing forward WS via `tcp_open_reverse`,
        // so the table is no longer written or read. Drop it on every boot;
        // idempotent.
        try { this.db.prepare('DROP TABLE IF EXISTS mesh_centrals').run(); }
        catch (e) { console.warn('[DatabaseService] Could not drop mesh_centrals:', (e as Error).message); }
        this.tryAddColumn('nodes', 'mesh_enabled', 'INTEGER NOT NULL DEFAULT 0');
    }

    private migrateNodeLabels(): void {
        try {
            this.db.prepare(`
                CREATE TABLE IF NOT EXISTS node_labels (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    node_id INTEGER NOT NULL,
                    label TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    UNIQUE(node_id, label),
                    FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
                )
            `).run();
            this.db.prepare('CREATE INDEX IF NOT EXISTS idx_node_labels_node ON node_labels(node_id)').run();
            this.db.prepare('CREATE INDEX IF NOT EXISTS idx_node_labels_label ON node_labels(label)').run();
        } catch (e) {
            console.warn('[DatabaseService] Could not create node_labels:', (e as Error).message);
        }
    }

    private blueprintsTableBodySql(): string {
        return `
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL UNIQUE,
                    description TEXT,
                    compose_content TEXT NOT NULL,
                    selector_json TEXT NOT NULL,
                    drift_mode TEXT NOT NULL DEFAULT 'suggest',
                    classification TEXT NOT NULL DEFAULT 'unknown',
                    classification_reasons TEXT,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    revision INTEGER NOT NULL DEFAULT 1,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    created_by TEXT,
                    pinned_node_id INTEGER,
                    approval_status TEXT NOT NULL DEFAULT 'pending',
                    approved_intent_fingerprint TEXT,
                    approved_blast_json TEXT,
                    approved_at INTEGER,
                    approved_by TEXT,
                    content_origin TEXT NOT NULL DEFAULT 'inline' CHECK (content_origin IN ('inline','git')),
                    application_id TEXT NULL,
                    CHECK (
                        (content_origin = 'inline' AND application_id IS NULL)
                        OR (content_origin = 'git' AND application_id IS NOT NULL)
                    )
        `;
    }

    private ensureBlueprintsApplicationIndex(): void {
        this.db.exec(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_blueprints_active_application
              ON blueprints(application_id) WHERE application_id IS NOT NULL
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_blueprints_enabled ON blueprints(enabled)');
    }

    private migrateBlueprints(): void {
        try {
            this.db.exec(`CREATE TABLE IF NOT EXISTS blueprints (${this.blueprintsTableBodySql()})`);
            this.ensureBlueprintsApplicationIndex();
        } catch (e) {
            console.warn('[DatabaseService] Could not create blueprints:', (e as Error).message);
        }
        try {
            this.db.prepare(`
                CREATE TABLE IF NOT EXISTS blueprint_deployments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    blueprint_id INTEGER NOT NULL,
                    node_id INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    applied_revision INTEGER,
                    last_deployed_at INTEGER,
                    last_checked_at INTEGER,
                    last_drift_at INTEGER,
                    drift_summary TEXT,
                    last_error TEXT,
                    UNIQUE(blueprint_id, node_id),
                    FOREIGN KEY (blueprint_id) REFERENCES blueprints(id) ON DELETE CASCADE,
                    FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
                )
            `).run();
            this.db.prepare('CREATE INDEX IF NOT EXISTS idx_blueprint_deployments_blueprint ON blueprint_deployments(blueprint_id)').run();
            this.db.prepare('CREATE INDEX IF NOT EXISTS idx_blueprint_deployments_node ON blueprint_deployments(node_id)').run();
            this.db.prepare('CREATE INDEX IF NOT EXISTS idx_blueprint_deployments_status ON blueprint_deployments(status)').run();
        } catch (e) {
            console.warn('[DatabaseService] Could not create blueprint_deployments:', (e as Error).message);
        }
    }

    private migrateAddNodeLastContact(): void {
        this.tryAddColumn('nodes', 'last_successful_contact', 'INTEGER');
    }

    private migrateAddNodeCordonFields(): void {
        this.tryAddColumn('nodes', 'cordoned', 'INTEGER NOT NULL DEFAULT 0');
        this.tryAddColumn('nodes', 'cordoned_at', 'INTEGER');
        this.tryAddColumn('nodes', 'cordoned_reason', 'TEXT');
    }

    private migrateAddBlueprintPinnedNode(): void {
        this.tryAddColumn('blueprints', 'pinned_node_id', 'INTEGER');
    }

    private migrateAddBlueprintApproval(): void {
        this.tryAddColumn('blueprints', 'approval_status', "TEXT NOT NULL DEFAULT 'pending'");
        this.tryAddColumn('blueprints', 'approved_intent_fingerprint', 'TEXT');
        this.tryAddColumn('blueprints', 'approved_blast_json', 'TEXT');
        this.tryAddColumn('blueprints', 'approved_at', 'INTEGER');
        this.tryAddColumn('blueprints', 'approved_by', 'TEXT');
        // Fail-closed backfill: any pre-existing approved-looking default stays pending.
        try {
            this.db.prepare(
                `UPDATE blueprints SET approval_status = 'pending',
                    approved_intent_fingerprint = NULL,
                    approved_blast_json = NULL,
                    approved_at = NULL,
                    approved_by = NULL
                 WHERE approval_status IS NULL OR approval_status NOT IN ('pending', 'approved')`,
            ).run();
        } catch (e) {
            console.warn('[DatabaseService] blueprint approval backfill:', (e as Error).message);
        }
    }

    /**
     * Rebuild blueprints when the content-origin pairing CHECK is missing.
     * Additive ALTER TABLE cannot install a two-column CHECK, so older DBs
     * copy the rows into a new table and swap it in. blueprint_deployments
     * references this table with ON DELETE CASCADE, so the swap must run with
     * foreign keys off or the DROP deletes every deployment. Existing Inline
     * rows stay inline with a null application_id; compose_content stays NOT NULL.
     */
    private migrateBlueprintContentBinding(): void {
        const tableSql = (this.db.prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'blueprints'"
        ).get() as { sql: string } | undefined)?.sql ?? '';
        if (tableSql.includes("content_origin = 'git' AND application_id IS NOT NULL")) {
            this.ensureBlueprintsApplicationIndex();
            return;
        }

        const cols = this.db.pragma('table_info(blueprints)') as Array<{ name: string }>;
        const colNames = new Set(cols.map(c => c.name));
        const pinnedExpr = colNames.has('pinned_node_id') ? 'pinned_node_id' : 'NULL';
        const approvalStatusExpr = colNames.has('approval_status')
            ? "CASE WHEN approval_status IN ('pending','approved') THEN approval_status ELSE 'pending' END"
            : "'pending'";
        const approvalFingerprintExpr = colNames.has('approved_intent_fingerprint') ? 'approved_intent_fingerprint' : 'NULL';
        const approvalBlastExpr = colNames.has('approved_blast_json') ? 'approved_blast_json' : 'NULL';
        const approvedAtExpr = colNames.has('approved_at') ? 'approved_at' : 'NULL';
        const approvedByExpr = colNames.has('approved_by') ? 'approved_by' : 'NULL';
        const originExpr = colNames.has('content_origin') ? 'content_origin' : "'inline'";
        const applicationExpr = colNames.has('application_id') ? 'application_id' : 'NULL';

        this.rebuildReferencedTable('blueprints', () => {
            this.db.exec(`
                DROP TABLE IF EXISTS blueprints_new;
                CREATE TABLE blueprints_new (${this.blueprintsTableBodySql()});
                INSERT INTO blueprints_new (
                    id, name, description, compose_content, selector_json, drift_mode,
                    classification, classification_reasons, enabled, revision,
                    created_at, updated_at, created_by, pinned_node_id,
                    approval_status, approved_intent_fingerprint, approved_blast_json,
                    approved_at, approved_by, content_origin, application_id
                )
                SELECT
                    id, name, description, compose_content, selector_json, drift_mode,
                    classification, classification_reasons, enabled, revision,
                    created_at, updated_at, created_by, ${pinnedExpr},
                    ${approvalStatusExpr}, ${approvalFingerprintExpr}, ${approvalBlastExpr},
                    ${approvedAtExpr}, ${approvedByExpr}, ${originExpr}, ${applicationExpr}
                FROM blueprints;
                DROP TABLE blueprints;
                ALTER TABLE blueprints_new RENAME TO blueprints;
            `);
            this.ensureBlueprintsApplicationIndex();
        });
    }

    /**
     * Rebuild a table that other tables reference. The callback must create the
     * new table, drop the old one, then rename the new one into its place, so
     * the children's REFERENCES clauses keep naming `table`.
     *
     * The connection enforces foreign keys (the driver turns them on), and with
     * them on, DROP TABLE deletes the parent rows first and cascades into the
     * children. SQLite silently ignores the pragma inside a transaction, so it
     * is switched before one opens and read back: if a caller already holds a
     * transaction, this throws before the DROP can cascade.
     *
     * Before the commit, every table with a foreign key to `table` is checked
     * for orphans. Only those tables and the ones they reference are read, so
     * damage elsewhere in the database does not stop the upgrade. The check compares counts, not rows:
     * orphans that were already there are left alone, and more of them than
     * before is a failure. It cannot see child rows that a cascade removed.
     *
     * Any failure rolls the rebuild back, is logged here (it stops startup
     * before the startup error handler is in place) and is rethrown. The next
     * start runs the rebuild again.
     */
    private rebuildReferencedTable(table: string, rebuild: () => void): void {
        try {
            this.db.pragma('foreign_keys = OFF');
            if (this.db.pragma('foreign_keys', { simple: true }) !== 0) {
                throw new Error('Foreign keys could not be switched off; a transaction is already open');
            }
            // Immediate: wait for another writer up front. A transaction that
            // has already read fails at once when it then needs the write lock.
            this.db.transaction(() => {
                const orphansBefore = this.countOrphansByChildTable(table);
                rebuild();
                const orphansAfter = this.countOrphansByChildTable(table);
                const orphaned = [...orphansAfter.keys()]
                    .filter(child => (orphansAfter.get(child) ?? 0) > (orphansBefore.get(child) ?? 0));
                if (orphaned.length > 0) {
                    throw new Error(`Rebuilding ${table} would leave rows without their parent in: ${orphaned.join(', ')}`);
                }
            }).immediate();
        } catch (error) {
            console.error(
                '[DatabaseService] Upgrading the %s table failed. No change was kept, and the next start will try again:',
                table,
                error,
            );
            throw error;
        } finally {
            this.db.pragma('foreign_keys = ON');
        }
    }

    /** Orphaned rows in each table that has a foreign key to `parent`, read from the schema. */
    private countOrphansByChildTable(parent: string): Map<string, number> {
        const children = this.db.prepare(`
            SELECT DISTINCT m.name
            FROM sqlite_master m, pragma_foreign_key_list(m.name) fk
            WHERE m.type = 'table' AND fk."table" = ? COLLATE NOCASE
        `).all(parent) as Array<{ name: string }>;
        const count = this.db.prepare('SELECT COUNT(*) AS n FROM pragma_foreign_key_check(?)');
        return new Map(children.map(({ name }) => [name, (count.get(name) as { n: number }).n]));
    }

    private migrateFleetSyncStickyError(): void {
        this.tryAddColumn('fleet_sync_status', 'sticky_error_code', 'TEXT');
        this.tryAddColumn('fleet_sync_status', 'sticky_error_expected', 'TEXT');
        this.tryAddColumn('fleet_sync_status', 'sticky_error_got', 'TEXT');
    }

    private migrateAutoHealNodeId(): void {
        const markerKey = 'migration_auto_heal_node_scope_v1';
        const markerDone = this.getGlobalSettings()[markerKey] === '1';
        this.tryAddColumn('auto_heal_policies', 'node_id', 'INTEGER NOT NULL DEFAULT 1');
        this.tryAddColumn('auto_heal_policies', 'proxy_entitled_until', 'INTEGER NOT NULL DEFAULT 0');
        if (!markerDone) {
            const defaultNode = this.getDefaultNode();
            if (defaultNode?.id) {
                this.db.transaction(() => {
                    this.db.prepare('UPDATE auto_heal_policies SET node_id = ? WHERE node_id IS NULL OR node_id = 1').run(defaultNode.id);
                    this.updateGlobalSetting(markerKey, '1');
                })();
            } else {
                this.updateGlobalSetting(markerKey, '1');
            }
        }
    }

    // --- Sencho Mesh ---

    /**
     * Rows come back in opt-in order (oldest first), so the earliest opt-in
     * deterministically owns a port if two rows ever claim the same one.
     */
    public listMeshStacks(nodeId?: number): MeshStackRow[] {
        if (isPilotMode()) return [];
        const cols = 'id, node_id, stack_name, created_at, created_by, last_known_services';
        const sql = nodeId !== undefined
            ? `SELECT ${cols} FROM mesh_stacks WHERE node_id = ? ORDER BY id`
            : `SELECT ${cols} FROM mesh_stacks ORDER BY id`;
        const rows = nodeId !== undefined
            ? this.db.prepare(sql).all(nodeId)
            : this.db.prepare(sql).all();
        return rows as MeshStackRow[];
    }

    /**
     * Rewrite a membership's saved services by row id. The id is the identity
     * here: a refresh that started before an opt-out/opt-in cycle still holds
     * the old row, and its delayed answer must not land in the replacement.
     */
    public setMeshStackLastKnownServices(id: number, servicesJson: string): void {
        if (isPilotMode()) return;
        this.db.prepare('UPDATE mesh_stacks SET last_known_services = ? WHERE id = ?')
            .run(servicesJson, id);
    }

    public isMeshStackEnabled(nodeId: number, stackName: string): boolean {
        if (isPilotMode()) return false;
        const row = this.db.prepare('SELECT 1 FROM mesh_stacks WHERE node_id = ? AND stack_name = ?').get(nodeId, stackName);
        return !!row;
    }

    /**
     * Insert a membership and return the new row id. The id is the membership's
     * identity for saved-service updates, so an opt-in can seed the observation
     * it already made before another refresh runs. Returns null on a pilot,
     * where memberships live on central.
     */
    public insertMeshStack(nodeId: number, stackName: string, createdBy: string | null): number | null {
        if (isPilotMode()) {
            console.warn(`[DatabaseService] insertMeshStack ignored on pilot (node=${nodeId}, stack=${stackName})`);
            return null;
        }
        const info = this.db.prepare(
            'INSERT INTO mesh_stacks (node_id, stack_name, created_at, created_by) VALUES (?, ?, ?, ?)'
        ).run(nodeId, stackName, Date.now(), createdBy);
        return Number(info.lastInsertRowid);
    }

    public deleteMeshStack(nodeId: number, stackName: string): void {
        if (isPilotMode()) return;
        this.db.prepare('DELETE FROM mesh_stacks WHERE node_id = ? AND stack_name = ?').run(nodeId, stackName);
    }

    // --- Project env files ---

    public getStackProjectEnvFiles(nodeId: number, stackName: string): string[] {
        const rows = this.db.prepare(
            'SELECT env_file FROM stack_project_env_files WHERE node_id = ? AND stack_name = ? ORDER BY position ASC'
        ).all(nodeId, stackName) as Array<{ env_file: string }>;
        return rows.map(r => r.env_file);
    }

    public setStackProjectEnvFiles(nodeId: number, stackName: string, files: string[]): void {
        const deleteStmt = this.db.prepare('DELETE FROM stack_project_env_files WHERE node_id = ? AND stack_name = ?');
        const insertStmt = this.db.prepare(
            'INSERT INTO stack_project_env_files (node_id, stack_name, env_file, position) VALUES (?, ?, ?, ?)'
        );
        const tx = this.db.transaction((ordered: string[]) => {
            deleteStmt.run(nodeId, stackName);
            ordered.forEach((file, idx) => {
                insertStmt.run(nodeId, stackName, file, idx);
            });
        });
        tx(files);
    }

    public deleteStackProjectEnvFiles(nodeId: number, stackName: string): void {
        this.db.prepare('DELETE FROM stack_project_env_files WHERE node_id = ? AND stack_name = ?').run(nodeId, stackName);
    }

    public setNodeMeshEnabled(nodeId: number, enabled: boolean): void {
        this.db.prepare('UPDATE nodes SET mesh_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, nodeId);
    }

    public getNodeMeshEnabled(nodeId: number): boolean {
        const row = this.db.prepare('SELECT mesh_enabled FROM nodes WHERE id = ?').get(nodeId) as { mesh_enabled?: number } | undefined;
        return !!row?.mesh_enabled;
    }

    // --- Node update skips ---

    public getNodeUpdateSkip(nodeId: number): { skippedVersion: string; skippedAt: number; skippedBy: string } | null {
        const row = this.db.prepare(
            'SELECT skipped_version, skipped_at, skipped_by FROM node_update_skips WHERE node_id = ?'
        ).get(nodeId) as { skipped_version: string; skipped_at: number; skipped_by: string } | undefined;
        if (!row) return null;
        return {
            skippedVersion: row.skipped_version,
            skippedAt: row.skipped_at,
            skippedBy: row.skipped_by,
        };
    }

    public setNodeUpdateSkip(nodeId: number, version: string, username: string): void {
        this.db.prepare(
            'INSERT OR REPLACE INTO node_update_skips (node_id, skipped_version, skipped_at, skipped_by) VALUES (?, ?, ?, ?)'
        ).run(nodeId, version, Date.now(), username);
    }

    public deleteNodeUpdateSkip(nodeId: number): void {
        this.db.prepare('DELETE FROM node_update_skips WHERE node_id = ?').run(nodeId);
    }

    // --- Node sealing keys (TOFU pins for registry sealed envelopes) ---

    public getNodeSealingKey(nodeId: number): {
        pubkey: string;
        fingerprint: string;
        registeredAt: number;
    } | null {
        const pin = this.getNodeSealingPin(nodeId);
        if (!pin) return null;
        return { pubkey: pin.pubkey, fingerprint: pin.fingerprint, registeredAt: pin.registeredAt };
    }

    /** The full pin, including whether it is trusted for sealed secret delivery. */
    public getNodeSealingPin(nodeId: number): NodeSealingPin | null {
        const row = this.db.prepare(
            'SELECT pubkey, fingerprint, registered_at, pinned_confidential, confirmed_by, confirmed_at FROM node_sealing_keys WHERE node_id = ?',
        ).get(nodeId) as {
            pubkey: string;
            fingerprint: string;
            registered_at: number;
            pinned_confidential: number;
            confirmed_by: string | null;
            confirmed_at: number | null;
        } | undefined;
        if (!row) return null;
        return {
            pubkey: row.pubkey,
            fingerprint: row.fingerprint,
            registeredAt: row.registered_at,
            confidential: row.pinned_confidential === 1,
            confirmedBy: row.confirmed_by,
            confirmedAt: row.confirmed_at,
        };
    }

    /**
     * TOFU pin: insert only when no row exists, then return the stored pin for
     * the caller to compare against the presented key. Concurrent first pins
     * both insert-or-nothing and read back the winner.
     */
    public pinNodeSealingKey(
        nodeId: number,
        pubkey: string,
        fingerprint: string,
        confidential = false,
    ): { pubkey: string; fingerprint: string; registeredAt: number } {
        // `confidential` applies only when this call inserts the pin; an
        // existing pin is never upgraded here (see markSealingPinConfidential).
        this.db.prepare(`
            INSERT INTO node_sealing_keys (node_id, pubkey, fingerprint, registered_at, pinned_confidential)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(node_id) DO NOTHING
        `).run(nodeId, pubkey, fingerprint, Date.now(), confidential ? 1 : 0);
        const pinned = this.getNodeSealingKey(nodeId);
        if (!pinned) {
            throw new Error('Failed to pin node sealing key');
        }
        return pinned;
    }

    public clearNodeSealingKey(nodeId: number): void {
        this.db.prepare('DELETE FROM node_sealing_keys WHERE node_id = ?').run(nodeId);
    }

    /**
     * Trust an existing pin for sealed secret delivery: it was re-fetched over
     * a confidential transport, or an Admin confirmed its fingerprint. Keyed on
     * the fingerprint, so the flag can never attach to a key other than the one
     * that was checked. Returns whether a row changed.
     */
    public markSealingPinConfidential(nodeId: number, fingerprint: string, confirmedBy?: string): boolean {
        const result = confirmedBy
            ? this.db.prepare(`
                UPDATE node_sealing_keys SET pinned_confidential = 1, confirmed_by = ?, confirmed_at = ?
                WHERE node_id = ? AND fingerprint = ?
            `).run(confirmedBy, Date.now(), nodeId, fingerprint)
            : this.db.prepare(`
                UPDATE node_sealing_keys SET pinned_confidential = 1
                WHERE node_id = ? AND fingerprint = ?
            `).run(nodeId, fingerprint);
        return result.changes > 0;
    }

    // --- Sealed secrets: node records (one row per purpose) ---

    public getSealedSecretRecord(purpose: string): SealedSecretRecord | null {
        const row = this.db.prepare(
            'SELECT purpose, slot, generation, state, fingerprint, accepted_at FROM sealed_secret_generations WHERE purpose = ?',
        ).get(purpose) as SealedSecretRecordRow | undefined;
        return row ? toSealedSecretRecord(row) : null;
    }

    public listSealedSecretRecords(): SealedSecretRecord[] {
        const rows = this.db.prepare(
            'SELECT purpose, slot, generation, state, fingerprint, accepted_at FROM sealed_secret_generations ORDER BY purpose',
        ).all() as SealedSecretRecordRow[];
        return rows.map(toSealedSecretRecord);
    }

    public upsertSealedSecretRecord(record: SealedSecretRecord): void {
        this.db.prepare(`
            INSERT INTO sealed_secret_generations (purpose, slot, generation, state, fingerprint, accepted_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(purpose) DO UPDATE SET
                slot = excluded.slot,
                generation = excluded.generation,
                state = excluded.state,
                fingerprint = excluded.fingerprint,
                accepted_at = excluded.accepted_at
        `).run(record.purpose, record.slot, record.generation, record.state, record.fingerprint, record.acceptedAt);
    }

    // --- Sealed secrets: hub delivery rows (one row per node and purpose) ---

    public getSealedSecretDelivery(nodeId: number, purpose: string): SealedSecretDeliveryRow | null {
        const row = this.db.prepare(`
            SELECT node_id, purpose, slot, generation, state, operation_id, requested_by, updated_at
            FROM sealed_secret_deliveries WHERE node_id = ? AND purpose = ?
        `).get(nodeId, purpose) as SealedSecretDeliveryDbRow | undefined;
        return row ? toSealedSecretDeliveryRow(row) : null;
    }

    public upsertSealedSecretDelivery(row: SealedSecretDeliveryRow): void {
        this.db.prepare(`
            INSERT INTO sealed_secret_deliveries (node_id, purpose, slot, generation, state, operation_id, requested_by, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(node_id, purpose) DO UPDATE SET
                slot = excluded.slot,
                generation = excluded.generation,
                state = excluded.state,
                operation_id = excluded.operation_id,
                requested_by = excluded.requested_by,
                updated_at = excluded.updated_at
        `).run(row.nodeId, row.purpose, row.slot, row.generation, row.state, row.operationId, row.requestedBy, row.updatedAt);
    }

    /** Move a delivery row to a new state only if it still describes the same operation. */
    public setSealedSecretDeliveryState(
        nodeId: number,
        purpose: string,
        operationId: string,
        state: SealedSecretDeliveryState,
    ): boolean {
        const result = this.db.prepare(`
            UPDATE sealed_secret_deliveries SET state = ?, updated_at = ?
            WHERE node_id = ? AND purpose = ? AND operation_id = ?
        `).run(state, Date.now(), nodeId, purpose, operationId);
        return result.changes > 0;
    }

    /**
     * Put back the row an operation replaced, when the node refused that
     * operation outright and so changed nothing. Only while the row still
     * describes that operation; with no earlier row, the row goes.
     */
    public restoreSealedSecretDelivery(
        nodeId: number,
        purpose: string,
        operationId: string,
        previous: SealedSecretDeliveryRow | null,
    ): void {
        this.db.transaction(() => {
            const current = this.getSealedSecretDelivery(nodeId, purpose);
            if (!current || current.operationId !== operationId) return;
            if (previous) {
                this.upsertSealedSecretDelivery(previous);
            } else {
                this.db.prepare('DELETE FROM sealed_secret_deliveries WHERE node_id = ? AND purpose = ? AND operation_id = ?')
                    .run(nodeId, purpose, operationId);
            }
        })();
    }

    // --- Managed stacks (read only here) ---

    /** The kind Sencho recorded for a stack it manages, or null for an ordinary stack. */
    public getManagedStackKind(stackName: string): string | null {
        const row = this.db.prepare('SELECT kind FROM managed_stacks WHERE stack_name = ?').get(stackName) as { kind: string } | undefined;
        return row?.kind ?? null;
    }

    // --- Agents ---

    private sealStoredSecret(value: string): string {
        if (!value) return value;
        const crypto = CryptoService.getInstance();
        return crypto.isEncrypted(value) ? value : crypto.encrypt(value);
    }

    private openStoredSecret(value: string): string {
        if (!value) return value;
        return CryptoService.getInstance().decrypt(value);
    }

    /** Encrypt Apprise secrets at rest so a downgraded binary's SELECT * cannot return raw keys/URLs. */
    private sealAppriseSecret(value: string | null | undefined): string | null {
        if (value == null) return null;
        if (value === '') return value;
        const crypto = CryptoService.getInstance();
        return crypto.isEncrypted(value) ? value : crypto.encrypt(value);
    }

    private openAppriseSecret(value: string | null | undefined): string | null {
        if (value == null) return null;
        return CryptoService.getInstance().decrypt(value);
    }

    /**
     * Seal the endpoint URL for every channel type (the token lives in it) and
     * the config blob for Apprise only.
     */
    private storeChannelFields(
        isApprise: boolean,
        url: string,
        config: string | null | undefined,
    ): { url: string; config: string | null } {
        return {
            url: this.sealAppriseSecret(url) ?? '',
            config: isApprise ? this.sealAppriseSecret(config ?? null) : (config ?? null),
        };
    }

    /**
     * Decrypt Apprise fields for one row. Corrupt ciphertext or a key mismatch
     * must not throw out of list/dispatch paths: one bad Apprise row would
     * otherwise 500 GET /agents and silently drop every notification channel.
     * Empty url/config forces the operator to re-enter credentials to repair.
     */
    private loadChannelFields(
        isApprise: boolean,
        url: string,
        config: string | null | undefined,
    ): { url: string; config: string | null } {
        try {
            return {
                url: this.openAppriseSecret(url) ?? '',
                config: isApprise ? this.openAppriseSecret(config ?? null) : (config ?? null),
            };
        } catch (e) {
            // Fail closed: never hand the ciphertext (or a half-decrypted value) to a sender.
            console.error(
                '[DatabaseService] Failed to decrypt notification channel credentials; isolating row:',
                (e as Error).message,
            );
            return { url: '', config: isApprise ? null : (config ?? null) };
        }
    }

    private mapAgentRow(row: any): Agent {
        const type = row.type as Agent['type'];
        const fields = this.loadChannelFields(type === 'apprise', row.url as string, row.config as string | null);
        return {
            ...row,
            type,
            enabled: row.enabled === 1,
            url: fields.url,
            config: fields.config,
        };
    }

    public getAgents(nodeId: number): Agent[] {
        const stmt = this.db.prepare('SELECT * FROM agents WHERE node_id = ?');
        return stmt.all(nodeId).map((row: any) => this.mapAgentRow(row));
    }

    public getEnabledAgents(nodeId: number): Agent[] {
        const stmt = this.db.prepare('SELECT * FROM agents WHERE node_id = ? AND enabled = 1');
        return stmt.all(nodeId).map((row: any) => this.mapAgentRow(row));
    }

    public upsertAgent(nodeId: number, agent: Agent): void {
        const stored = this.storeChannelFields(agent.type === 'apprise', agent.url, agent.config);
        const existing = this.db.prepare('SELECT id FROM agents WHERE node_id = ? AND type = ?').get(nodeId, agent.type) as any;
        if (existing) {
            const stmt = this.db.prepare('UPDATE agents SET url = ?, enabled = ?, config = ?, payload_template = ? WHERE node_id = ? AND type = ?');
            stmt.run(stored.url, agent.enabled ? 1 : 0, stored.config, agent.payload_template ?? null, nodeId, agent.type);
        } else {
            const stmt = this.db.prepare('INSERT INTO agents (node_id, type, url, enabled, config, payload_template) VALUES (?, ?, ?, ?, ?, ?)');
            stmt.run(nodeId, agent.type, stored.url, agent.enabled ? 1 : 0, stored.config, agent.payload_template ?? null);
        }
    }

    // --- Notification Routes ---

    private parseNotificationRoute(row: Record<string, unknown>): NotificationRoute {
        const channel_type = row.channel_type as 'discord' | 'slack' | 'webhook' | 'apprise' | 'ntfy';
        const fields = this.loadChannelFields(
            channel_type === 'apprise',
            row.channel_url as string,
            row.config as string | null,
        );
        return {
            id: row.id as number,
            name: row.name as string,
            node_id: row.node_id != null ? (row.node_id as number) : null,
            stack_patterns: JSON.parse(row.stack_patterns as string) as string[],
            label_ids: row.label_ids ? JSON.parse(row.label_ids as string) as number[] : null,
            categories: row.categories ? JSON.parse(row.categories as string) as string[] : null,
            levels: row.levels ? JSON.parse(row.levels as string) as ('info' | 'warning' | 'error')[] : null,
            route_keys: parseRouteKeysColumn(row.route_keys),
            channel_type,
            channel_url: fields.url,
            config: fields.config,
            priority: row.priority as number,
            enabled: row.enabled === 1,
            created_at: row.created_at as number,
            updated_at: row.updated_at as number,
        };
    }

    public getStackLabelIds(nodeId: number, stackName: string): number[] {
        const rows = this.db.prepare(
            'SELECT label_id FROM stack_label_assignments WHERE stack_name = ? AND node_id = ?'
        ).all(stackName, nodeId) as { label_id: number }[];
        return rows.map(r => r.label_id);
    }

    public getNotificationRoutes(): NotificationRoute[] {
        return this.db.prepare('SELECT * FROM notification_routes ORDER BY priority ASC')
            .all()
            .map((row) => this.parseNotificationRoute(row as Record<string, unknown>));
    }

    public getEnabledNotificationRoutes(): NotificationRoute[] {
        return this.db.prepare('SELECT * FROM notification_routes WHERE enabled = 1 ORDER BY priority ASC')
            .all()
            .map((row) => this.parseNotificationRoute(row as Record<string, unknown>));
    }

    public getNotificationRoute(id: number): NotificationRoute | undefined {
        const row = this.db.prepare('SELECT * FROM notification_routes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
        return row ? this.parseNotificationRoute(row) : undefined;
    }

    public createNotificationRoute(route: Omit<NotificationRoute, 'id'>): NotificationRoute {
        const stored = this.storeChannelFields(route.channel_type === 'apprise', route.channel_url, route.config);
        const result = this.db.prepare(
            'INSERT INTO notification_routes (name, node_id, stack_patterns, label_ids, categories, levels, route_keys, channel_type, channel_url, config, priority, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(
            route.name,
            route.node_id ?? null,
            JSON.stringify(route.stack_patterns),
            route.label_ids ? JSON.stringify(route.label_ids) : null,
            route.categories ? JSON.stringify(route.categories) : null,
            route.levels && route.levels.length > 0 ? JSON.stringify(route.levels) : null,
            route.route_keys && route.route_keys.length > 0 ? JSON.stringify(route.route_keys) : null,
            route.channel_type,
            stored.url,
            stored.config,
            route.priority,
            route.enabled ? 1 : 0,
            route.created_at,
            route.updated_at
        );
        return this.getNotificationRoute(result.lastInsertRowid as number)!;
    }

    public updateNotificationRoute(id: number, updates: Partial<Omit<NotificationRoute, 'id' | 'created_at'>>): void {
        const fields: string[] = [];
        const values: unknown[] = [];
        const existing = this.getNotificationRoute(id);
        const effectiveType = updates.channel_type ?? existing?.channel_type;
        const sealApprise = effectiveType === 'apprise';

        if (updates.name !== undefined) { fields.push('name = ?'); values.push(updates.name); }
        if ('node_id' in updates) { fields.push('node_id = ?'); values.push(updates.node_id ?? null); }
        if (updates.stack_patterns !== undefined) { fields.push('stack_patterns = ?'); values.push(JSON.stringify(updates.stack_patterns)); }
        if ('label_ids' in updates) { fields.push('label_ids = ?'); values.push(updates.label_ids ? JSON.stringify(updates.label_ids) : null); }
        if ('categories' in updates) { fields.push('categories = ?'); values.push(updates.categories ? JSON.stringify(updates.categories) : null); }
        if ('levels' in updates) {
            fields.push('levels = ?');
            values.push(updates.levels && updates.levels.length > 0 ? JSON.stringify(updates.levels) : null);
        }
        if ('route_keys' in updates) {
            fields.push('route_keys = ?');
            values.push(updates.route_keys && updates.route_keys.length > 0 ? JSON.stringify(updates.route_keys) : null);
        }
        if (updates.channel_type !== undefined) { fields.push('channel_type = ?'); values.push(updates.channel_type); }
        if (updates.channel_url !== undefined) {
            fields.push('channel_url = ?');
            values.push(this.sealAppriseSecret(updates.channel_url) ?? '');
        }
        if ('config' in updates) {
            fields.push('config = ?');
            values.push(sealApprise ? this.sealAppriseSecret(updates.config ?? null) : (updates.config ?? null));
        }
        if (updates.priority !== undefined) { fields.push('priority = ?'); values.push(updates.priority); }
        if (updates.enabled !== undefined) { fields.push('enabled = ?'); values.push(updates.enabled ? 1 : 0); }
        if (updates.updated_at !== undefined) { fields.push('updated_at = ?'); values.push(updates.updated_at); }

        if (fields.length === 0) return;
        values.push(id);
        this.db.prepare(`UPDATE notification_routes SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    }

    public deleteNotificationRoute(id: number): number {
        return this.db.prepare('DELETE FROM notification_routes WHERE id = ?').run(id).changes;
    }

    // --- Notification Suppression Rules ---

    private parseNotificationSuppressionRule(row: Record<string, unknown>): NotificationSuppressionRule {
        const stored = parseStoredNotificationSchedule(row.schedule);
        if (stored.kind === 'invalid') {
            console.warn(
                `[DatabaseService] Ignoring corrupt notification suppression schedule on rule id=${row.id as number}`,
            );
        }
        return {
            id: row.id as number,
            name: row.name as string,
            node_id: row.node_id != null ? (row.node_id as number) : null,
            stack_patterns: JSON.parse(row.stack_patterns as string) as string[],
            label_ids: row.label_ids ? JSON.parse(row.label_ids as string) as number[] : null,
            categories: row.categories ? JSON.parse(row.categories as string) as string[] : null,
            levels: row.levels ? JSON.parse(row.levels as string) as ('info' | 'warning' | 'error')[] : null,
            applies_to: row.applies_to as NotificationSuppressionAppliesTo,
            enabled: row.enabled === 1,
            expires_at: row.expires_at != null ? (row.expires_at as number) : null,
            schedule: stored.kind === 'ok' ? stored.schedule : null,
            scheduleInvalid: stored.kind === 'invalid',
            created_at: row.created_at as number,
            updated_at: row.updated_at as number,
        };
    }

    public getNotificationSuppressionRules(): NotificationSuppressionRule[] {
        return this.db.prepare('SELECT * FROM notification_suppression_rules ORDER BY created_at ASC')
            .all()
            .map((row) => this.parseNotificationSuppressionRule(row as Record<string, unknown>));
    }

    public getEnabledNotificationSuppressionRules(now = Date.now()): NotificationSuppressionRule[] {
        return this.db.prepare(
            'SELECT * FROM notification_suppression_rules WHERE enabled = 1 AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at ASC',
        )
            .all(now)
            .map((row) => this.parseNotificationSuppressionRule(row as Record<string, unknown>));
    }

    public getNotificationSuppressionRule(id: number): NotificationSuppressionRule | undefined {
        const row = this.db.prepare('SELECT * FROM notification_suppression_rules WHERE id = ?').get(id) as Record<string, unknown> | undefined;
        return row ? this.parseNotificationSuppressionRule(row) : undefined;
    }

    public createNotificationSuppressionRule(
        rule: Omit<NotificationSuppressionRule, 'id' | 'scheduleInvalid'>,
    ): NotificationSuppressionRule {
        const result = this.db.prepare(
            'INSERT INTO notification_suppression_rules (name, node_id, stack_patterns, label_ids, categories, levels, applies_to, enabled, expires_at, schedule, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
            rule.name,
            rule.node_id ?? null,
            JSON.stringify(rule.stack_patterns),
            rule.label_ids ? JSON.stringify(rule.label_ids) : null,
            rule.categories ? JSON.stringify(rule.categories) : null,
            rule.levels ? JSON.stringify(rule.levels) : null,
            rule.applies_to,
            rule.enabled ? 1 : 0,
            rule.expires_at ?? null,
            rule.schedule ? JSON.stringify(rule.schedule) : null,
            rule.created_at,
            rule.updated_at,
        );
        return this.getNotificationSuppressionRule(result.lastInsertRowid as number)!;
    }

    private insertNotificationSuppressionRuleReplicaRow(
        rule: NotificationSuppressionRule,
        scheduleJson: string | null,
    ): void {
        this.db.prepare(
            `INSERT INTO notification_suppression_rules
                (id, name, node_id, stack_patterns, label_ids, categories, levels, applies_to, enabled, expires_at, schedule, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
            rule.id,
            rule.name,
            rule.node_id ?? null,
            JSON.stringify(rule.stack_patterns),
            rule.label_ids ? JSON.stringify(rule.label_ids) : null,
            rule.categories ? JSON.stringify(rule.categories) : null,
            rule.levels ? JSON.stringify(rule.levels) : null,
            rule.applies_to,
            rule.enabled ? 1 : 0,
            rule.expires_at ?? null,
            scheduleJson,
            rule.created_at,
            rule.updated_at,
        );
    }

    public upsertNotificationSuppressionRuleReplica(rule: NotificationSuppressionRule): SuppressionReplicaWriteOutcome {
        const scheduleJson = rule.schedule ? JSON.stringify(rule.schedule) : null;
        const existing = this.getNotificationSuppressionRule(rule.id);
        if (existing) {
            // Fleet sync is fire-and-forget with no delivery ordering guarantee: a
            // push that isn't strictly newer than what's stored must never overwrite it.
            if (existing.updated_at >= rule.updated_at) {
                console.warn(
                    `[DatabaseService] Ignoring stale suppression replica write for rule id=${sanitizeForLog(rule.id)} ` +
                        `(incoming updated_at=${sanitizeForLog(rule.updated_at)} <= stored updated_at=${sanitizeForLog(existing.updated_at)})`,
                );
                return 'ignored_stale';
            }
            this.db.prepare(
                `UPDATE notification_suppression_rules SET
                    name = ?, node_id = ?, stack_patterns = ?, label_ids = ?, categories = ?, levels = ?,
                    applies_to = ?, enabled = ?, expires_at = ?, schedule = ?, updated_at = ?
                 WHERE id = ?`,
            ).run(
                rule.name,
                rule.node_id ?? null,
                JSON.stringify(rule.stack_patterns),
                rule.label_ids ? JSON.stringify(rule.label_ids) : null,
                rule.categories ? JSON.stringify(rule.categories) : null,
                rule.levels ? JSON.stringify(rule.levels) : null,
                rule.applies_to,
                rule.enabled ? 1 : 0,
                rule.expires_at ?? null,
                scheduleJson,
                rule.updated_at,
                rule.id,
            );
            return 'applied';
        }
        // Re-read tombstone inside the transaction so a concurrent permanent
        // retract cannot be cleared after an outer eligibility check.
        let outcome: SuppressionReplicaWriteOutcome = 'applied';
        this.transaction(() => {
            const tombstone = this.db.prepare(
                `SELECT id, deleted_at, kind, source_updated_at
                 FROM notification_suppression_rule_tombstones WHERE id = ?`,
            ).get(rule.id) as NotificationSuppressionRuleTombstone | undefined;
            if (tombstone) {
                const kind = normalizeSuppressionRetractionKind(tombstone.kind);
                // Keep raw Number here: invalid watermarks must fail closed (block recreate),
                // not coerce to 0 the way safeTombstoneSourceUpdatedAt does for merges/reads.
                const sourceUpdatedAt = Number(tombstone.source_updated_at);
                if (kind === 'permanent') {
                    console.warn(
                        `[DatabaseService] Ignoring suppression replica write for rule id=${sanitizeForLog(rule.id)}: ` +
                            `permanent tombstone (source_updated_at=${sanitizeForLog(sourceUpdatedAt)})`,
                    );
                    outcome = 'ignored_permanent_tombstone';
                    return;
                }
                if (!Number.isSafeInteger(sourceUpdatedAt) || rule.updated_at <= sourceUpdatedAt) {
                    console.warn(
                        `[DatabaseService] Ignoring suppression replica write for rule id=${sanitizeForLog(rule.id)}: ` +
                            `recoverable tombstone source_updated_at=${sanitizeForLog(sourceUpdatedAt)}; ` +
                            `incoming updated_at=${sanitizeForLog(rule.updated_at)} is not newer`,
                    );
                    outcome = 'ignored_recoverable_watermark';
                    return;
                }
                this.db.prepare(
                    'DELETE FROM notification_suppression_rule_tombstones WHERE id = ?',
                ).run(rule.id);
            }
            this.insertNotificationSuppressionRuleReplicaRow(rule, scheduleJson);
            outcome = 'applied';
        });
        return outcome;
    }

    public updateNotificationSuppressionRule(
        id: number,
        updates: Partial<Omit<NotificationSuppressionRule, 'id' | 'created_at' | 'scheduleInvalid'>>,
    ): void {
        const fields: string[] = [];
        const values: unknown[] = [];

        if (updates.name !== undefined) { fields.push('name = ?'); values.push(updates.name); }
        if ('node_id' in updates) { fields.push('node_id = ?'); values.push(updates.node_id ?? null); }
        if (updates.stack_patterns !== undefined) { fields.push('stack_patterns = ?'); values.push(JSON.stringify(updates.stack_patterns)); }
        if ('label_ids' in updates) { fields.push('label_ids = ?'); values.push(updates.label_ids ? JSON.stringify(updates.label_ids) : null); }
        if ('categories' in updates) { fields.push('categories = ?'); values.push(updates.categories ? JSON.stringify(updates.categories) : null); }
        if ('levels' in updates) { fields.push('levels = ?'); values.push(updates.levels ? JSON.stringify(updates.levels) : null); }
        if (updates.applies_to !== undefined) { fields.push('applies_to = ?'); values.push(updates.applies_to); }
        if (updates.enabled !== undefined) { fields.push('enabled = ?'); values.push(updates.enabled ? 1 : 0); }
        if ('expires_at' in updates) { fields.push('expires_at = ?'); values.push(updates.expires_at ?? null); }
        if ('schedule' in updates) {
            fields.push('schedule = ?');
            values.push(updates.schedule ? JSON.stringify(updates.schedule) : null);
        }
        if (updates.updated_at !== undefined) { fields.push('updated_at = ?'); values.push(updates.updated_at); }

        if (fields.length === 0) return;
        values.push(id);
        this.db.prepare(`UPDATE notification_suppression_rules SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    }

    /**
     * Delete a suppression rule and record a hub-authored retraction tombstone.
     * Optional retraction defaults to permanent/0 (fail closed) for one-arg callers.
     * Recoverable DELETEs that are strictly older than a stored row are ignored
     * (no durable mutation). Permanent always applies. Row delete + tombstone
     * upsert are one transaction.
     */
    public deleteNotificationSuppressionRule(
        id: number,
        retraction: NotificationSuppressionRetraction = { kind: 'permanent', source_updated_at: 0 },
    ): { changes: number; outcome: SuppressionReplicaDeleteOutcome } {
        const kind = normalizeSuppressionRetractionKind(retraction.kind);
        const sourceUpdatedAt = retraction.source_updated_at;

        return this.transaction(() => {
            const existing = this.getNotificationSuppressionRule(id);
            if (
                kind === 'recoverable' &&
                existing &&
                existing.updated_at > sourceUpdatedAt
            ) {
                console.warn(
                    `[DatabaseService] Ignoring stale recoverable suppression DELETE for rule id=${sanitizeForLog(id)}: ` +
                        `source_updated_at=${sanitizeForLog(sourceUpdatedAt)} < stored updated_at=${sanitizeForLog(existing.updated_at)}`,
                );
                return { changes: 0, outcome: 'ignored_stale' };
            }

            const changes = this.db.prepare(
                'DELETE FROM notification_suppression_rules WHERE id = ?',
            ).run(id).changes;

            const prior = this.db.prepare(
                `SELECT kind, source_updated_at FROM notification_suppression_rule_tombstones WHERE id = ?`,
            ).get(id) as { kind: string; source_updated_at: number } | undefined;

            let mergedKind = kind;
            let mergedSource = sourceUpdatedAt;
            if (prior) {
                const priorKind = normalizeSuppressionRetractionKind(prior.kind);
                // Permanent wins over recoverable; watermark always takes the max.
                mergedKind =
                    priorKind === 'permanent' || kind === 'permanent' ? 'permanent' : 'recoverable';
                mergedSource = Math.max(
                    safeTombstoneSourceUpdatedAt(prior.source_updated_at),
                    sourceUpdatedAt,
                );
            }

            this.db.prepare(
                `INSERT INTO notification_suppression_rule_tombstones (id, deleted_at, kind, source_updated_at)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    deleted_at = excluded.deleted_at,
                    kind = excluded.kind,
                    source_updated_at = excluded.source_updated_at`,
            ).run(id, Date.now(), mergedKind, mergedSource);

            return { changes, outcome: 'applied' };
        });
    }

    public getNotificationSuppressionRuleTombstone(
        id: number,
    ): NotificationSuppressionRuleTombstone | undefined {
        const row = this.db.prepare(
            `SELECT id, deleted_at, kind, source_updated_at
             FROM notification_suppression_rule_tombstones WHERE id = ?`,
        ).get(id) as NotificationSuppressionRuleTombstone | undefined;
        if (!row) return undefined;
        return {
            id: row.id,
            deleted_at: row.deleted_at,
            kind: normalizeSuppressionRetractionKind(row.kind),
            // Keep || 0 (not safeTombstoneSourceUpdatedAt): public reads historically
            // surface any truthy Number() result; merge/write paths coerce separately.
            source_updated_at: Number(row.source_updated_at) || 0,
        };
    }


    public upsertNotificationSuppressionPendingRetraction(row: {
        rule_id: number;
        node_id: number;
        kind: NotificationSuppressionRetractionKind;
        source_updated_at: number;
        last_error?: string;
    }): void {
        const now = Date.now();
        const kind = normalizeSuppressionRetractionKind(row.kind);
        const prior = this.db.prepare(
            `SELECT kind, source_updated_at, attempts FROM notification_suppression_pending_retractions
             WHERE rule_id = ? AND node_id = ?`,
        ).get(row.rule_id, row.node_id) as { kind: string; source_updated_at: number; attempts: number } | undefined;
        let mergedKind = kind;
        let mergedSource = row.source_updated_at;
        let attempts = 1;
        if (prior) {
            const priorKind = normalizeSuppressionRetractionKind(prior.kind);
            mergedKind =
                priorKind === 'permanent' || kind === 'permanent' ? 'permanent' : 'recoverable';
            mergedSource = Math.max(
                safeTombstoneSourceUpdatedAt(prior.source_updated_at),
                row.source_updated_at,
            );
            attempts = (prior.attempts || 0) + 1;
        }
        this.db.prepare(
            `INSERT INTO notification_suppression_pending_retractions
                (rule_id, node_id, kind, source_updated_at, created_at, updated_at, attempts, last_error)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(rule_id, node_id) DO UPDATE SET
                kind = excluded.kind,
                source_updated_at = excluded.source_updated_at,
                updated_at = excluded.updated_at,
                attempts = excluded.attempts,
                last_error = excluded.last_error`,
        ).run(
            row.rule_id,
            row.node_id,
            mergedKind,
            mergedSource,
            now,
            now,
            attempts,
            row.last_error ?? null,
        );
    }

    public deleteNotificationSuppressionPendingRetraction(ruleId: number, nodeId: number): void {
        this.db.prepare(
            'DELETE FROM notification_suppression_pending_retractions WHERE rule_id = ? AND node_id = ?',
        ).run(ruleId, nodeId);
    }

    public listNotificationSuppressionPendingRetractions(
        nodeId?: number,
    ): NotificationSuppressionPendingRetraction[] {
        const rows = (
            nodeId == null
                ? this.db.prepare(
                    `SELECT * FROM notification_suppression_pending_retractions ORDER BY updated_at ASC`,
                ).all()
                : this.db.prepare(
                    `SELECT * FROM notification_suppression_pending_retractions
                     WHERE node_id = ? ORDER BY updated_at ASC`,
                ).all(nodeId)
        ) as Array<Record<string, unknown>>;
        return rows.map((r) => ({
            rule_id: r.rule_id as number,
            node_id: r.node_id as number,
            kind: normalizeSuppressionRetractionKind(r.kind),
            source_updated_at: Number(r.source_updated_at) || 0,
            created_at: r.created_at as number,
            updated_at: r.updated_at as number,
            attempts: (r.attempts as number) || 0,
            last_error: (r.last_error as string | null) ?? null,
        }));
    }

    // --- Global Settings ---

    public getGlobalSettings(): Readonly<Record<string, string>> {
        if (this.cachedGlobalSettings) return this.cachedGlobalSettings;
        const stmt = this.db.prepare('SELECT * FROM global_settings');
        const rows = stmt.all() as Array<{ key: string; value: string }>;
        const settings: Record<string, string> = {};
        for (const row of rows) settings[row.key] = row.value;
        // The signing secret is sealed in SQLite and opened once here. The cache
        // is what every request reads, so no request touches the ciphertext.
        if (settings.auth_jwt_secret) settings.auth_jwt_secret = this.openSigningSecret(settings.auth_jwt_secret);
        this.cachedGlobalSettings = Object.freeze(settings);
        return this.cachedGlobalSettings;
    }

    public updateGlobalSetting(key: string, value: string): void {
        this.updateGlobalSettings({ [key]: value });
    }

    /**
     * Write several settings as one unit. A caller saving a group of related
     * keys would otherwise leave half of them applied if the third statement
     * failed, which is worse than applying none: the operator's saved intent
     * becomes unrecoverable without knowing which half landed. Invalidates the
     * settings cache once rather than per key.
     */
    public updateGlobalSettings(values: Readonly<Record<string, string>>): void {
        const entries = Object.entries(values);
        if (entries.length === 0) return;
        const stmt = this.db.prepare('INSERT OR REPLACE INTO global_settings (key, value) VALUES (?, ?)');
        // Record when the signing secret itself changes. A migration can then
        // tell that a pre-column enrollment row (no fingerprint) was issued
        // under a secret the instance no longer has, and refuse to arm a window
        // that could only fail. The value is a time, never the secret.
        const secretChange = entries.find(([key]) => key === 'auth_jwt_secret');
        const previousSecret = secretChange
            ? this.db.prepare('SELECT value FROM global_settings WHERE key = ?').get('auth_jwt_secret') as { value: string } | undefined
            : undefined;
        let previousPlain: string | undefined;
        if (previousSecret?.value) {
            try { previousPlain = CryptoService.getInstance().decrypt(previousSecret.value); } catch { previousPlain = undefined; }
        }
        const secretChanged = Boolean(secretChange && previousPlain !== secretChange[1]);
        this.db.transaction(() => {
            for (const [key, value] of entries) {
                stmt.run(key, key === 'auth_jwt_secret' ? this.sealStoredSecret(value) : value);
            }
            if (secretChanged) {
                this.db.prepare('INSERT OR REPLACE INTO system_state (key, value) VALUES (?, ?)')
                    .run(SIGNING_SECRET_CHANGED_AT_KEY, String(Date.now()));
            }
        })();
        this.cachedGlobalSettings = null;
    }

    /**
     * Read one global_settings value straight from SQLite, ignoring the
     * in-process cache. Emergency CLIs (enableLocalLogin, disableSso) write
     * from a sidecar Node process; the running server's getGlobalSettings()
     * cache cannot see those writes. Use this for settings that must honor
     * out-of-process recovery without a restart.
     */
    public getGlobalSettingFresh(key: string): string | undefined {
        const row = this.db.prepare('SELECT value FROM global_settings WHERE key = ?').get(key) as
            | { value: string }
            | undefined;
        if (key === 'auth_jwt_secret' && row?.value) return this.openSigningSecret(row.value);
        return row?.value;
    }

    // --- System State (operational/runtime values - not user-defined config) ---

    public getSystemState(key: string): string | null {
        const row = this.db.prepare('SELECT value FROM system_state WHERE key = ?').get(key) as { value: string } | undefined;
        return row?.value ?? null;
    }

    /** The values of every key that starts with `prefix`. */
    public listSystemState(prefix: string): string[] {
        const rows = this.db.prepare('SELECT value FROM system_state WHERE substr(key, 1, length(?)) = ?').all(prefix, prefix) as Array<{ value: string }>;
        return rows.map(({ value }) => value);
    }

    public setSystemState(key: string, value: string): void {
        this.db.prepare('INSERT OR REPLACE INTO system_state (key, value) VALUES (?, ?)').run(key, value);
    }

    public deleteSystemState(key: string): void {
        this.db.prepare('DELETE FROM system_state WHERE key = ?').run(key);
    }

    /**
     * The active hub operator key id the last boot ran with. Startup compares
     * it with the store's active id to detect a key store that was restored or
     * replaced. It lives in `system_state` because it is operational state, not
     * user configuration, and it is recorded forward-only: a database from an
     * older build has no row, and the first boot records the current id without
     * warning.
     */
    public getRecordedHubOperatorKeyId(): string | null {
        return this.getSystemState('hub_operator_key_id');
    }

    public setRecordedHubOperatorKeyId(kid: string): void {
        this.setSystemState('hub_operator_key_id', kid);
    }

    /**
     * The trusted key set the last boot (or the last rollover or retirement)
     * recorded. The value is a JSON object with the order-independent identity
     * (`hash` of the sorted non-retired key ids) and the ids themselves so a
     * restore warning can name both sets. A row this build did not write, or a
     * malformed one, reads as absent and is recorded silently on the next boot.
     */
    public getRecordedHubOperatorKeySet(): { hash: string; kids: string[] } | null {
        const raw = this.getSystemState('hub_operator_key_set');
        if (!raw) return null;
        try {
            const parsed = JSON.parse(raw) as { hash?: unknown; kids?: unknown };
            if (
                typeof parsed.hash !== 'string'
                || parsed.hash.length === 0
                || !Array.isArray(parsed.kids)
                || parsed.kids.some((kid) => typeof kid !== 'string')
            ) {
                return null;
            }
            return { hash: parsed.hash, kids: parsed.kids as string[] };
        } catch {
            return null;
        }
    }

    public setRecordedHubOperatorKeySet(set: { hash: string; kids: string[] }): void {
        this.setSystemState(
            'hub_operator_key_set',
            JSON.stringify({ v: 1, hash: set.hash, kids: [...set.kids].sort() }),
        );
    }

    /**
     * Record the active key id and trusted set together. A rollover or a
     * retirement calls this so the next boot does not mistake an intentional
     * lifecycle change for a restored store. Both rows move in one transaction,
     * so a crash cannot leave the pair inconsistent in a way that warns.
     */
    public recordHubOperatorKeyIdentity(
        kid: string,
        set: { hash: string; kids: string[] },
    ): void {
        this.transaction(() => {
            this.setRecordedHubOperatorKeyId(kid);
            this.setRecordedHubOperatorKeySet(set);
        });
    }

    /** Whether a proxy node last answered that it implements retirement delivery. Absent: never probed. */
    public getOperatorKeyRetirementCapabilities(): Array<{ node_id: number; capable: boolean; probed_at: number; target: string }> {
        return (this.db.prepare('SELECT node_id, capable, probed_at, target FROM operator_key_retirement_nodes').all() as Array<{
            node_id: number; capable: number; probed_at: number; target: string;
        }>).map((row) => ({ node_id: row.node_id, capable: row.capable === 1, probed_at: row.probed_at, target: row.target }));
    }

    public setOperatorKeyRetirementCapability(nodeId: number, capable: boolean, probedAt: number, target: string): void {
        this.db.prepare(`
            INSERT INTO operator_key_retirement_nodes (node_id, capable, probed_at, target) VALUES (?, ?, ?, ?)
            ON CONFLICT(node_id) DO UPDATE SET capable = excluded.capable, probed_at = excluded.probed_at, target = excluded.target
        `).run(nodeId, capable ? 1 : 0, probedAt, target);
    }

    public getOperatorKeyRetirementAcks(): OperatorKeyRetirementAckRow[] {
        return this.db.prepare(
            'SELECT node_id, kid, result, attempted_at, acked_at, installation_id, target FROM operator_key_retirement_acks',
        ).all() as OperatorKeyRetirementAckRow[];
    }

    /**
     * Record one delivery attempt. A row that already holds an ack is never
     * downgraded by a later failed attempt: the earlier answer stays evidence.
     */
    public recordOperatorKeyRetirementAttempt(row: OperatorKeyRetirementAckRow): void {
        this.db.prepare(`
            INSERT INTO operator_key_retirement_acks (node_id, kid, result, attempted_at, acked_at, installation_id, target)
            VALUES (@node_id, @kid, @result, @attempted_at, @acked_at, @installation_id, @target)
            ON CONFLICT(node_id, kid) DO UPDATE SET
                result = CASE WHEN @acked_at IS NULL AND operator_key_retirement_acks.acked_at IS NOT NULL
                              THEN operator_key_retirement_acks.result ELSE @result END,
                attempted_at = @attempted_at,
                acked_at = COALESCE(@acked_at, operator_key_retirement_acks.acked_at),
                installation_id = CASE WHEN @acked_at IS NULL THEN operator_key_retirement_acks.installation_id ELSE @installation_id END,
                target = CASE WHEN @acked_at IS NULL THEN operator_key_retirement_acks.target ELSE @target END
        `).run(row);
    }

    /**
     * This installation's identity, generated once on first boot. Snapshot
     * provenance and the off-site object prefix both key off it, so a missing
     * value reads as 'unknown' rather than as "no identity".
     */
    public getInstanceId(): string {
        return this.getSystemState('instance_id') || 'unknown';
    }

    /**
     * Persisted PilotMetrics counters. Returns the parsed JSON object (a
     * numeric record keyed by counter name) or null when the row is missing
     * or unparseable. Callers (PilotMetrics.load) handle per-field defaulting
     * so a missing counter in the persisted blob does not break a new release
     * that added the counter.
     *
     * This is the first JSON blob stored in `system_state`; mirror this
     * parse/validate shape (object check + numeric filter) for any future
     * JSON-shaped system_state row so an operator-edited row cannot crash
     * boot.
     */
    public getPilotMetricsCounters(): Record<string, number> | null {
        const raw = this.getSystemState(PILOT_METRICS_COUNTERS_KEY);
        if (raw === null) return null;
        try {
            const parsed = JSON.parse(raw) as unknown;
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
            const out: Record<string, number> = {};
            for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
                if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
            }
            return out;
        } catch (err) {
            console.warn('[DatabaseService] pilot_metrics_counters JSON parse failed:', (err as Error).message);
            return null;
        }
    }

    public setPilotMetricsCounters(counters: Record<string, number>): void {
        this.setSystemState(PILOT_METRICS_COUNTERS_KEY, JSON.stringify(counters));
    }

    /**
     * Run `fn` inside a single SQLite transaction. better-sqlite3 promotes a
     * nested call to a SAVEPOINT, so callers can compose this with methods
     * that already wrap their own writes in `this.db.transaction(...)`.
     *
     * Used by FleetSync receive to keep the row replacement and the
     * received_pushed_at watermark write atomic. If either step fails, both
     * roll back. A rollback also drops the settings cache, which may have been
     * filled from rows that no longer exist.
     *
     * `immediate` takes the write lock at the start. A deferred transaction that
     * reads before it writes fails at once when another process holds that lock;
     * an immediate one waits for it, as a single write does.
     */
    public transaction<T>(fn: () => T, mode: 'deferred' | 'immediate' = 'deferred'): T {
        try {
            return this.db.transaction(fn)[mode]();
        } catch (error) {
            this.cachedGlobalSettings = null;
            throw error;
        }
    }

    // --- Stack Alerts ---

    public getStackAlerts(stackName?: string): StackAlert[] {
        if (stackName) {
            return this.db.prepare('SELECT * FROM stack_alerts WHERE stack_name = ?').all(stackName) as StackAlert[];
        }
        return this.db.prepare('SELECT * FROM stack_alerts').all() as StackAlert[];
    }

    public getStackAlert(id: number): StackAlert | undefined {
        return this.db.prepare('SELECT * FROM stack_alerts WHERE id = ?').get(id) as StackAlert | undefined;
    }

    public addStackAlert(alert: StackAlert): StackAlert {
        const stmt = this.db.prepare(
            'INSERT INTO stack_alerts (stack_name, service_name, metric, operator, threshold, duration_mins, cooldown_mins, last_fired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        );
        const result = stmt.run(
            alert.stack_name,
            alert.service_name ?? null,
            alert.metric,
            alert.operator,
            alert.threshold,
            alert.duration_mins,
            alert.cooldown_mins,
            alert.last_fired_at || 0
        );
        return this.db.prepare('SELECT * FROM stack_alerts WHERE id = ?').get(result.lastInsertRowid) as StackAlert;
    }

    /**
     * Delete an alert and its per-service cooldown rows.
     * The cooldown rows also cascade from stack_alerts; they are removed
     * explicitly as well, so the cleanup does not depend on that.
     */
    public deleteStackAlert(id: number): void {
        this.transaction(() => {
            this.deleteStackAlertServiceCooldowns(id);
            this.db.prepare('DELETE FROM stack_alerts WHERE id = ?').run(id);
        });
    }

    public updateStackAlertLastFired(id: number, timestamp: number): void {
        const stmt = this.db.prepare('UPDATE stack_alerts SET last_fired_at = ? WHERE id = ?');
        stmt.run(timestamp, id);
    }

    public getStackAlertServiceCooldown(alertId: number, serviceName: string): number | null {
        const row = this.db.prepare(
            'SELECT last_fired_at FROM stack_alert_service_cooldowns WHERE alert_id = ? AND service_name = ?'
        ).get(alertId, serviceName) as { last_fired_at: number } | undefined;
        return row?.last_fired_at ?? null;
    }

    public hasAnyStackAlertServiceCooldown(alertId: number): boolean {
        const row = this.db.prepare(
            'SELECT 1 AS present FROM stack_alert_service_cooldowns WHERE alert_id = ? LIMIT 1'
        ).get(alertId) as { present: number } | undefined;
        return !!row;
    }

    public upsertStackAlertServiceCooldown(alertId: number, serviceName: string, timestamp: number): void {
        this.db.prepare(`
            INSERT INTO stack_alert_service_cooldowns (alert_id, service_name, last_fired_at)
            VALUES (?, ?, ?)
            ON CONFLICT(alert_id, service_name) DO UPDATE SET last_fired_at = excluded.last_fired_at
        `).run(alertId, serviceName, timestamp);
    }

    public deleteStackAlertServiceCooldowns(alertId: number): void {
        this.db.prepare('DELETE FROM stack_alert_service_cooldowns WHERE alert_id = ?').run(alertId);
    }

    // --- Auto-Heal Policies ---

    public getAutoHealPolicies(stackName?: string, nodeId?: number): AutoHealPolicy[] {
        if (stackName && nodeId !== undefined) {
            return this.db.prepare('SELECT * FROM auto_heal_policies WHERE stack_name = ? AND node_id = ?').all(stackName, nodeId) as AutoHealPolicy[];
        }
        if (stackName) {
            return this.db.prepare('SELECT * FROM auto_heal_policies WHERE stack_name = ?').all(stackName) as AutoHealPolicy[];
        }
        if (nodeId !== undefined) {
            return this.db.prepare('SELECT * FROM auto_heal_policies WHERE node_id = ?').all(nodeId) as AutoHealPolicy[];
        }
        return this.db.prepare('SELECT * FROM auto_heal_policies').all() as AutoHealPolicy[];
    }

    public getAutoHealPolicy(id: number): AutoHealPolicy | undefined {
        return this.db.prepare('SELECT * FROM auto_heal_policies WHERE id = ?').get(id) as AutoHealPolicy | undefined;
    }

    public addAutoHealPolicy(policy: Omit<AutoHealPolicy, 'id'>): AutoHealPolicy {
        const stmt = this.db.prepare(
            'INSERT INTO auto_heal_policies (node_id, proxy_entitled_until, stack_name, service_name, unhealthy_duration_mins, cooldown_mins, max_restarts_per_hour, auto_disable_after_failures, enabled, consecutive_failures, last_fired_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        const result = stmt.run(
            policy.node_id,
            policy.proxy_entitled_until,
            policy.stack_name,
            policy.service_name ?? null,
            policy.unhealthy_duration_mins,
            policy.cooldown_mins,
            policy.max_restarts_per_hour,
            policy.auto_disable_after_failures,
            policy.enabled,
            policy.consecutive_failures,
            policy.last_fired_at,
            policy.created_at,
            policy.updated_at
        );
        return this.db.prepare('SELECT * FROM auto_heal_policies WHERE id = ?').get(result.lastInsertRowid) as AutoHealPolicy;
    }

    public updateAutoHealPolicy(id: number, patch: Partial<Omit<AutoHealPolicy, 'id' | 'stack_name' | 'created_at'>>): void {
        const ALLOWED_KEYS = new Set([
            'service_name', 'unhealthy_duration_mins', 'cooldown_mins',
            'max_restarts_per_hour', 'auto_disable_after_failures',
            'enabled', 'consecutive_failures', 'last_fired_at', 'proxy_entitled_until',
        ]);
        const entries = Object.entries(patch).filter(([k, v]) => ALLOWED_KEYS.has(k) && v !== undefined);
        if (entries.length === 0) return;
        const fields = entries.map(([k]) => `${k} = ?`).join(', ');
        const values = entries.map(([, v]) => v);
        this.db.prepare(`UPDATE auto_heal_policies SET ${fields}, updated_at = ? WHERE id = ?`).run(...values, Date.now(), id);
    }

    public deleteAutoHealPolicy(id: number): void {
        this.db.transaction(() => {
            this.db.prepare('DELETE FROM auto_heal_history WHERE policy_id = ?').run(id);
            this.db.prepare('DELETE FROM auto_heal_policies WHERE id = ?').run(id);
        })();
    }

    public recordAutoHealHistory(entry: Omit<AutoHealHistoryEntry, 'id'>): void {
        this.db.prepare(
            'INSERT INTO auto_heal_history (policy_id, stack_name, service_name, container_name, container_id, action, reason, success, error, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(
            entry.policy_id,
            entry.stack_name,
            entry.service_name ?? null,
            entry.container_name,
            entry.container_id,
            entry.action,
            entry.reason,
            entry.success,
            entry.error ?? null,
            entry.timestamp
        );
        this.pruneAutoHealHistory(entry.policy_id);
    }

    public getAutoHealHistory(policyId: number, limit = 50): AutoHealHistoryEntry[] {
        return this.db.prepare(
            'SELECT * FROM auto_heal_history WHERE policy_id = ? ORDER BY timestamp DESC LIMIT ?'
        ).all(policyId, limit) as AutoHealHistoryEntry[];
    }

    public pruneAutoHealHistory(policyId: number, maxRows = 500, maxAgeMs = 30 * 24 * 60 * 60_000): void {
        const cutoff = Date.now() - maxAgeMs;
        this.db.prepare('DELETE FROM auto_heal_history WHERE policy_id = ? AND timestamp < ?').run(policyId, cutoff);
        this.db.prepare(`
            DELETE FROM auto_heal_history
            WHERE policy_id = ?
              AND id NOT IN (
                SELECT id FROM auto_heal_history
                WHERE policy_id = ?
                ORDER BY timestamp DESC, id DESC
                LIMIT ?
              )
        `).run(policyId, policyId, maxRows);
    }

    public incrementConsecutiveFailures(policyId: number): void {
        this.db.prepare('UPDATE auto_heal_policies SET consecutive_failures = consecutive_failures + 1, updated_at = ? WHERE id = ?').run(Date.now(), policyId);
    }

    public resetConsecutiveFailures(policyId: number): void {
        this.db.prepare('UPDATE auto_heal_policies SET consecutive_failures = 0, updated_at = ? WHERE id = ?').run(Date.now(), policyId);
    }

    public setPolicyEnabled(policyId: number, enabled: boolean): void {
        this.db.prepare('UPDATE auto_heal_policies SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, Date.now(), policyId);
    }

    // --- Stack Dossiers ---

    public getStackDossier(nodeId: number, stackName: string): StackDossier | undefined {
        return this.db.prepare('SELECT * FROM stack_dossiers WHERE node_id = ? AND stack_name = ?').get(nodeId, stackName) as StackDossier | undefined;
    }

    public upsertStackDossier(nodeId: number, stackName: string, fields: StackDossierFields): StackDossier {
        const now = Date.now();
        this.db.prepare(
            `INSERT INTO stack_dossiers (
                node_id, stack_name, purpose, owner, access_urls, static_ip, vlan,
                firewall_notes, reverse_proxy_notes, backup_notes, upgrade_notes,
                recovery_notes, custom_notes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(node_id, stack_name) DO UPDATE SET
                purpose = excluded.purpose,
                owner = excluded.owner,
                access_urls = excluded.access_urls,
                static_ip = excluded.static_ip,
                vlan = excluded.vlan,
                firewall_notes = excluded.firewall_notes,
                reverse_proxy_notes = excluded.reverse_proxy_notes,
                backup_notes = excluded.backup_notes,
                upgrade_notes = excluded.upgrade_notes,
                recovery_notes = excluded.recovery_notes,
                custom_notes = excluded.custom_notes,
                updated_at = excluded.updated_at`
        ).run(
            nodeId,
            stackName,
            fields.purpose,
            fields.owner,
            fields.access_urls,
            fields.static_ip,
            fields.vlan,
            fields.firewall_notes,
            fields.reverse_proxy_notes,
            fields.backup_notes,
            fields.upgrade_notes,
            fields.recovery_notes,
            fields.custom_notes,
            now,
            now
        );
        invalidateNodeNetworkingAggregate(nodeId);
        return this.getStackDossier(nodeId, stackName) as StackDossier;
    }

    public deleteStackDossier(nodeId: number, stackName: string): void {
        this.db.prepare('DELETE FROM stack_dossiers WHERE node_id = ? AND stack_name = ?').run(nodeId, stackName);
        invalidateNodeNetworkingAggregate(nodeId);
    }

    /**
     * Record the deploy-time baseline hashes for a stack. Creates a dossier row
     * with empty operator notes if none exists; on conflict updates only the hash
     * columns so operator-authored notes and their updated_at are left untouched.
     */
    public setStackDossierHashes(nodeId: number, stackName: string, sourceHash: string, renderedHash: string | null): void {
        const now = Date.now();
        this.db.prepare(
            `INSERT INTO stack_dossiers (node_id, stack_name, source_hash, rendered_hash, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(node_id, stack_name) DO UPDATE SET
                source_hash = excluded.source_hash,
                rendered_hash = excluded.rendered_hash`
        ).run(nodeId, stackName, sourceHash, renderedHash, now, now);
    }

    /**
     * Stamp when the drift ledger was last reconciled for a stack (re-check, deploy,
     * or background scan). Mirrors setStackDossierHashes: creates a notes-empty row
     * if none exists, otherwise updates only this column so operator notes and their
     * updated_at are left untouched.
     */
    public setStackDossierDriftCheck(nodeId: number, stackName: string, checkedAt: number): void {
        const now = Date.now();
        this.db.prepare(
            `INSERT INTO stack_dossiers (node_id, stack_name, last_drift_check_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(node_id, stack_name) DO UPDATE SET
                last_drift_check_at = excluded.last_drift_check_at`
        ).run(nodeId, stackName, checkedAt, now, now);
    }

    // --- Stack Drift Findings (the persisted drift ledger) ---

    public insertDriftFinding(f: Omit<StackDriftFindingRow, 'id' | 'resolved_at' | `dismissed_${string}`>): number {
        const res = this.db.prepare(
            `INSERT INTO stack_drift_findings
                (node_id, stack_name, service, finding_type, severity, message, expected_json, actual_json, detected_at, resolved_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
        ).run(f.node_id, f.stack_name, f.service, f.finding_type, f.severity, f.message, f.expected_json, f.actual_json, f.detected_at);
        return res.lastInsertRowid as number;
    }

    public resolveDriftFinding(id: number, resolvedAt: number): void {
        this.db.prepare('UPDATE stack_drift_findings SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL').run(resolvedAt, id);
    }

    public updateDriftFindingMessage(id: number, message: string): void {
        this.db.prepare('UPDATE stack_drift_findings SET message = ? WHERE id = ? AND resolved_at IS NULL').run(message, id);
    }

    /** Open (unresolved) findings for a stack, oldest first. */
    public getOpenDriftFindings(nodeId: number, stackName: string): StackDriftFindingRow[] {
        return this.db.prepare(
            'SELECT * FROM stack_drift_findings WHERE node_id = ? AND stack_name = ? AND resolved_at IS NULL ORDER BY detected_at ASC, id ASC'
        ).all(nodeId, stackName) as StackDriftFindingRow[];
    }

    /** One ledger row by id, open or resolved. */
    public getDriftFinding(id: number): StackDriftFindingRow | undefined {
        return this.db.prepare('SELECT * FROM stack_drift_findings WHERE id = ?').get(id) as StackDriftFindingRow | undefined;
    }

    /** The open finding for one service and kind on a stack, if the ledger holds it. */
    public getOpenDriftFindingByKey(nodeId: number, stackName: string, service: string, findingType: string): StackDriftFindingRow | undefined {
        return this.db.prepare(
            'SELECT * FROM stack_drift_findings WHERE node_id = ? AND stack_name = ? AND service = ? AND finding_type = ? AND resolved_at IS NULL ORDER BY id DESC LIMIT 1'
        ).get(nodeId, stackName, service, findingType) as StackDriftFindingRow | undefined;
    }

    /** Record a dismissal on an open finding. Closed rows are never dismissed. */
    public setDriftFindingDismissal(id: number, d: {
        by: string; at: number; fingerprint: string; mode: DismissalMode; expiresAt: number | null; count: number;
    }): boolean {
        return this.db.prepare(
            `UPDATE stack_drift_findings
                SET dismissed_by = ?, dismissed_at = ?, dismissed_fingerprint = ?,
                    dismissed_mode = ?, dismissed_expires_at = ?, dismissed_count = ?
              WHERE id = ? AND resolved_at IS NULL`
        ).run(d.by, d.at, d.fingerprint, d.mode, d.expiresAt, d.count, id).changes > 0;
    }

    public clearDriftFindingDismissal(id: number): boolean {
        return this.db.prepare(
            `UPDATE stack_drift_findings
                SET dismissed_by = NULL, dismissed_at = NULL, dismissed_fingerprint = NULL,
                    dismissed_mode = NULL, dismissed_expires_at = NULL, dismissed_count = NULL
              WHERE id = ? AND dismissed_by IS NOT NULL`
        ).run(id).changes > 0;
    }

    /** Recent findings for a stack: open ones first, then resolved, each newest first. */
    public getRecentDriftFindings(nodeId: number, stackName: string, limit: number): StackDriftFindingRow[] {
        return this.db.prepare(
            'SELECT * FROM stack_drift_findings WHERE node_id = ? AND stack_name = ? ORDER BY (resolved_at IS NOT NULL) ASC, detected_at DESC, id DESC LIMIT ?'
        ).all(nodeId, stackName, limit) as StackDriftFindingRow[];
    }

    public deleteStackDriftFindings(nodeId: number, stackName: string): void {
        this.db.prepare('DELETE FROM stack_drift_findings WHERE node_id = ? AND stack_name = ?').run(nodeId, stackName);
    }

    // --- Stack Exposure Intent (per-stack and per-service exposure classification) ---

    /** All intent rows for a stack: the stack-level row (service '') and any per-service rows. */
    public getStackExposureIntents(nodeId: number, stackName: string): StackExposureIntentRow[] {
        return this.db.prepare(
            'SELECT * FROM stack_exposure_intent WHERE node_id = ? AND stack_name = ? ORDER BY service ASC'
        ).all(nodeId, stackName) as StackExposureIntentRow[];
    }

    /** Upsert one intent row. `service` is '' for the stack-level classification. */
    public setStackExposureIntent(nodeId: number, stackName: string, service: string, intent: ExposureIntent, updatedBy: string | null): void {
        this.db.prepare(
            `INSERT INTO stack_exposure_intent (node_id, stack_name, service, intent, updated_at, updated_by)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(node_id, stack_name, service) DO UPDATE SET
                intent = excluded.intent,
                updated_at = excluded.updated_at,
                updated_by = excluded.updated_by`
        ).run(nodeId, stackName, service, intent, Date.now(), updatedBy);
        invalidateNodeNetworkingAggregate(nodeId);
    }

    /** Clear one intent row, leaving that scope unset; consumers treat a service with no row as inheriting the stack intent. */
    public deleteStackExposureIntent(nodeId: number, stackName: string, service: string): void {
        this.db.prepare('DELETE FROM stack_exposure_intent WHERE node_id = ? AND stack_name = ? AND service = ?').run(nodeId, stackName, service);
        invalidateNodeNetworkingAggregate(nodeId);
    }

    /** Clear every intent row for a stack (used when the stack is deleted). */
    public deleteStackExposureIntents(nodeId: number, stackName: string): void {
        this.db.prepare('DELETE FROM stack_exposure_intent WHERE node_id = ? AND stack_name = ?').run(nodeId, stackName);
        invalidateNodeNetworkingAggregate(nodeId);
    }

    // --- Stack Exposure (Compose reachability descriptor) ---

    /** Store a per-stack exposure descriptor, replacing any prior row. */
    public upsertStackExposure(nodeId: number, stackName: string, descriptor: string, computedAt: number): void {
        this.db.prepare(
            `INSERT INTO stack_exposure (node_id, stack_name, descriptor, computed_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (node_id, stack_name) DO UPDATE SET
               descriptor = excluded.descriptor,
               computed_at = excluded.computed_at`
        ).run(nodeId, stackName, descriptor, computedAt);
    }

    /** Return every cached exposure descriptor for a node. Malformed rows are
     *  skipped (logged) so a single corrupt row cannot fail the overview. */
    public getStackExposures(nodeId: number): StackExposureRow[] {
        const rows = this.db.prepare(
            'SELECT node_id, stack_name, descriptor, computed_at FROM stack_exposure WHERE node_id = ?'
        ).all(nodeId) as StackExposureRow[];
        return rows.filter((r) => {
            try {
                JSON.parse(r.descriptor);
                return true;
            } catch {
                console.warn('[DatabaseService] Dropping malformed stack_exposure row for node=%d stack=%s',
                    r.node_id, r.stack_name);
                return false;
            }
        });
    }

    /** Remove the exposure row for a single stack. */
    public deleteStackExposure(nodeId: number, stackName: string): void {
        this.db.prepare('DELETE FROM stack_exposure WHERE node_id = ? AND stack_name = ?').run(nodeId, stackName);
    }

    // --- Compose Doctor / Preflight ---

    /** Store a run and its findings, replacing any prior run for this (node, stack). */
    public replacePreflightRun(run: PreflightRunRow, findings: PreflightFindingRow[]): void {
        this.transaction(() => {
            this.db.prepare(
                'DELETE FROM preflight_findings WHERE run_id IN (SELECT id FROM preflight_runs WHERE node_id = ? AND stack_name = ?)'
            ).run(run.node_id, run.stack_name);
            this.db.prepare('DELETE FROM preflight_runs WHERE node_id = ? AND stack_name = ?').run(run.node_id, run.stack_name);
            this.db.prepare(
                `INSERT INTO preflight_runs
                    (id, node_id, stack_name, source_hash, rendered_hash, service_images, status, highest_severity, created_at, created_by, coverage)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
                run.id, run.node_id, run.stack_name, run.source_hash, run.rendered_hash,
                run.service_images ?? null, run.status, run.highest_severity, run.created_at, run.created_by,
                run.coverage ?? null,
            );
            const insert = this.db.prepare(
                `INSERT INTO preflight_findings
                    (id, run_id, rule_id, severity, title, message, source_path, source_location, remediation, service, created_at, rule_version, subject_kind, subject_key)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            );
            for (const f of findings) {
                insert.run(
                    f.id, f.run_id, f.rule_id, f.severity, f.title, f.message, f.source_path, f.source_location ?? null,
                    f.remediation, f.service, f.created_at,
                    f.rule_version ?? null, f.subject_kind ?? null, f.subject_key ?? null,
                );
            }
        });
    }

    /** The most recent stored run for a stack, or undefined when none exists. */
    public getLatestPreflightRun(nodeId: number, stackName: string): PreflightRunRow | undefined {
        return this.db.prepare(
            'SELECT * FROM preflight_runs WHERE node_id = ? AND stack_name = ? ORDER BY created_at DESC, id DESC LIMIT 1'
        ).get(nodeId, stackName) as PreflightRunRow | undefined;
    }

    /** Findings for a run, in insertion order (the caller re-sorts by severity). */
    public getPreflightFindings(runId: string): PreflightFindingRow[] {
        return this.db.prepare(
            'SELECT * FROM preflight_findings WHERE run_id = ? ORDER BY rowid ASC'
        ).all(runId) as PreflightFindingRow[];
    }

    public getPreflightAcknowledgements(nodeId: number, stackName: string): PreflightAcknowledgement[] {
        return this.db.prepare(
            'SELECT * FROM preflight_acknowledgements WHERE node_id = ? AND stack_name = ? ORDER BY created_at DESC, id DESC',
        ).all(nodeId, stackName) as PreflightAcknowledgement[];
    }

    public getPreflightAcknowledgement(id: number): PreflightAcknowledgement | null {
        return (
            (this.db.prepare('SELECT * FROM preflight_acknowledgements WHERE id = ?')
                .get(id) as PreflightAcknowledgement | undefined) ?? null
        );
    }

    public upsertPreflightAcknowledgement(
        ack: Omit<PreflightAcknowledgement, 'id'>,
    ): PreflightAcknowledgement {
        const existing = this.db.prepare(
            `SELECT id FROM preflight_acknowledgements
             WHERE node_id = ? AND stack_name = ? AND rule_id = ? AND COALESCE(service, '') = COALESCE(?, '')`,
        ).get(ack.node_id, ack.stack_name, ack.rule_id, ack.service) as { id: number } | undefined;
        if (existing) {
            this.db.prepare(
                `UPDATE preflight_acknowledgements
                 SET reason = ?, expiry_mode = ?, expires_at = ?, anchor_rendered_hash = ?,
                     anchor_image_ref = ?, created_by = ?, created_at = ?
                 WHERE id = ?`,
            ).run(
                ack.reason, ack.expiry_mode, ack.expires_at, ack.anchor_rendered_hash,
                ack.anchor_image_ref, ack.created_by, ack.created_at, existing.id,
            );
            return this.getPreflightAcknowledgement(existing.id)!;
        }
        const result = this.db.prepare(
            `INSERT INTO preflight_acknowledgements
                (node_id, stack_name, rule_id, service, reason, expiry_mode, expires_at,
                 anchor_rendered_hash, anchor_image_ref, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
            ack.node_id, ack.stack_name, ack.rule_id, ack.service, ack.reason, ack.expiry_mode,
            ack.expires_at, ack.anchor_rendered_hash, ack.anchor_image_ref, ack.created_by, ack.created_at,
        );
        return { ...ack, id: result.lastInsertRowid as number };
    }

    public deletePreflightAcknowledgement(id: number): boolean {
        const result = this.db.prepare('DELETE FROM preflight_acknowledgements WHERE id = ?').run(id);
        return result.changes > 0;
    }

    // --- Health Gate Runs ---

    public insertHealthGateRun(run: HealthGateRunRow): void {
        this.db.prepare(
            `INSERT INTO health_gate_runs
               (id, node_id, stack_name, trigger_action, status, reason, window_seconds, containers_json,
                started_at, ended_at, created_by, target_scope, service_name, failure_source,
                deployed_generation_id, application_id, intent_revision_id, rollout_generation_id,
                artifact_set_id, health_policy)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            run.id, run.node_id, run.stack_name, run.trigger_action, run.status, run.reason,
            run.window_seconds, run.containers_json, run.started_at, run.ended_at, run.created_by,
            run.target_scope, run.service_name, run.failure_source,
            run.deployed_generation_id ?? null,
            run.application_id ?? null, run.intent_revision_id ?? null,
            run.rollout_generation_id ?? null, run.artifact_set_id ?? null, run.health_policy ?? null,
        );
        // Bounded history: keep only the 10 most recent runs per stack.
        this.db.prepare(
            `DELETE FROM health_gate_runs
             WHERE node_id = ? AND stack_name = ?
               AND id NOT IN (
                 SELECT id FROM health_gate_runs
                 WHERE node_id = ? AND stack_name = ?
                 ORDER BY started_at DESC, id DESC LIMIT 10
               )`
        ).run(run.node_id, run.stack_name, run.node_id, run.stack_name);
    }

    public finalizeHealthGateRun(
        id: string,
        status: 'passed' | 'failed' | 'unknown',
        reason: string | null,
        endedAt: number,
        containersJson: string,
        failureSource: 'primary' | 'collateral' | null = null,
    ): void {
        this.db.prepare(
            'UPDATE health_gate_runs SET status = ?, reason = ?, ended_at = ?, containers_json = ?, failure_source = ? WHERE id = ?'
        ).run(status, reason, endedAt, containersJson, failureSource, id);
    }

    public getHealthGateRun(nodeId: number, stackName: string, id: string): HealthGateRunRow | undefined {
        return this.db.prepare(
            'SELECT * FROM health_gate_runs WHERE node_id = ? AND stack_name = ? AND id = ?'
        ).get(nodeId, stackName, id) as HealthGateRunRow | undefined;
    }

    public getLatestHealthGateRun(nodeId: number, stackName: string): HealthGateRunRow | undefined {
        return this.db.prepare(
            'SELECT * FROM health_gate_runs WHERE node_id = ? AND stack_name = ? ORDER BY started_at DESC, id DESC LIMIT 1'
        ).get(nodeId, stackName) as HealthGateRunRow | undefined;
    }

    /** The most recent stack-scoped run for the stack (service gates excluded). */
    public getLatestStackHealthGateRun(nodeId: number, stackName: string): HealthGateRunRow | undefined {
        return this.db.prepare(
            "SELECT * FROM health_gate_runs WHERE node_id = ? AND stack_name = ? AND target_scope = 'stack' ORDER BY started_at DESC, id DESC LIMIT 1"
        ).get(nodeId, stackName) as HealthGateRunRow | undefined;
    }

    /**
     * The most recent stack-scoped run for each (node, stack) pair, in one statement.
     * A pair with no run is simply absent from the result. Callers pass distinct
     * pairs: a repeated pair returns its run once per repetition.
     *
     * Each pair resolves through a correlated `ORDER BY started_at DESC, id DESC LIMIT 1`
     * on the (node_id, stack_name, started_at) index, the same tie order as
     * `getLatestStackHealthGateRun`, so the cost follows the pair count and not how
     * many runs each pair has accumulated.
     */
    public getLatestStackHealthGateRuns(pairs: Array<{ nodeId: number; stackName: string }>): HealthGateRunRow[] {
        const found: HealthGateRunRow[] = [];
        for (let i = 0; i < pairs.length; i += 400) {
            const chunk = pairs.slice(i, i + 400);
            const values = chunk.map(() => '(?, ?)').join(', ');
            const rows = this.db.prepare(
                `WITH pairs(node_id, stack_name) AS (VALUES ${values})
                 SELECT run.* FROM pairs
                 JOIN health_gate_runs run ON run.id = (
                   SELECT latest.id FROM health_gate_runs latest
                   WHERE latest.node_id = pairs.node_id AND latest.stack_name = pairs.stack_name
                     AND latest.target_scope = 'stack'
                   ORDER BY latest.started_at DESC, latest.id DESC LIMIT 1
                 )`
            ).all(...chunk.flatMap((pair) => [pair.nodeId, pair.stackName])) as HealthGateRunRow[];
            found.push(...rows);
        }
        return found;
    }

    /** Finalize runs left observing by a previous process (startup sweep). */
    /**
     * Runs a previous process left observing.
     *
     * Returned as rows rather than swept with one UPDATE because each has to be
     * finalized individually: the verdict is what the revision state listens
     * for, and a bulk update moves the rows while telling the model nothing.
     */
    public listObservingHealthGateRuns(): HealthGateRunRow[] {
        return this.db.prepare(
            "SELECT * FROM health_gate_runs WHERE status = 'observing'"
        ).all() as HealthGateRunRow[];
    }

    public getHealthGateRunById(id: string): HealthGateRunRow | undefined {
        return this.db.prepare(
            "SELECT * FROM health_gate_runs WHERE id = ?"
        ).get(id) as HealthGateRunRow | undefined;
    }

    // --- Service Update Recovery ---

    public insertServiceUpdateRecovery(row: ServiceUpdateRecoveryRow): void {
        this.db.prepare(
            `INSERT INTO service_update_recovery
               (id, node_id, stack_name, service_name, replicas_json, majority_image_id,
                declared_image_ref, weak_floating_tag, health_gate_id, status,
                expires_at, claim_expires_at, created_at, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            row.id, row.node_id, row.stack_name, row.service_name, row.replicas_json, row.majority_image_id,
            row.declared_image_ref, row.weak_floating_tag, row.health_gate_id, row.status,
            row.expires_at, row.claim_expires_at, row.created_at, row.created_by,
        );
    }

    public getServiceUpdateRecovery(id: string): ServiceUpdateRecoveryRow | undefined {
        return this.db.prepare(
            'SELECT * FROM service_update_recovery WHERE id = ?'
        ).get(id) as ServiceUpdateRecoveryRow | undefined;
    }

    /** Active, unexpired rows for one service, most recent first. */
    public listActiveServiceUpdateRecoveries(nodeId: number, stackName: string, serviceName: string): ServiceUpdateRecoveryRow[] {
        return this.db.prepare(
            `SELECT * FROM service_update_recovery
             WHERE node_id = ? AND stack_name = ? AND service_name = ? AND status = 'active'
             ORDER BY created_at DESC`
        ).all(nodeId, stackName, serviceName) as ServiceUpdateRecoveryRow[];
    }

    /**
     * Active, unexpired rows for all services in a stack, most recent first.
     * Only the newest usable row per service is returned: a superseded row (e.g.
     * an older failed gate followed by a passing re-update) must never surface a
     * Restore offer that would roll a healthy service back to a stale snapshot.
     * "Usable" excludes an in-flight newer row too, since a restore already
     * holding a live claim is mid-replacement: falling back to the older row
     * while it runs would offer a second, stale rollback for the same service.
     */
    public listActiveServiceUpdateRecoveriesForStack(nodeId: number, stackName: string, now: number): ServiceUpdateRecoveryRow[] {
        return this.db.prepare(
            `SELECT r.* FROM service_update_recovery r
             WHERE r.node_id = ? AND r.stack_name = ? AND r.status = 'active' AND r.expires_at > ?
               AND NOT EXISTS (
                   SELECT 1 FROM service_update_recovery n
                   WHERE n.node_id = r.node_id AND n.stack_name = r.stack_name AND n.service_name = r.service_name
                     AND ((n.status = 'active' AND n.expires_at > ?)
                          OR (n.status = 'restoring' AND n.claim_expires_at > ?))
                     AND (n.created_at > r.created_at OR (n.created_at = r.created_at AND n.rowid > r.rowid))
               )
             ORDER BY r.created_at DESC`
        ).all(nodeId, stackName, now, now, now) as ServiceUpdateRecoveryRow[];
    }

    /**
     * Retire every active service recovery for a stack: a stack-scoped deploy or
     * update replaced the runtime all of them point at, so none of them is a
     * rollback target any more. Returns the number of rows retired.
     *
     * This is the whole point of a snapshot, so retiring is terminal and honest
     * ('invalidated', the same state a mid-flight restore with a missing image
     * lands in) rather than a hidden expiry. The rows stay for the audit trail;
     * only their offer disappears.
     */
    public invalidateActiveServiceUpdateRecoveriesForStack(nodeId: number, stackName: string): number {
        const result = this.db.prepare(
            `UPDATE service_update_recovery SET status = 'invalidated'
             WHERE node_id = ? AND stack_name = ? AND status = 'active'`
        ).run(nodeId, stackName);
        return result.changes;
    }

    /** Attach the update flow's own health gate run id while the row is still active. */
    public linkServiceUpdateRecoveryHealthGate(id: string, healthGateId: string): void {
        this.db.prepare(
            `UPDATE service_update_recovery SET health_gate_id = ? WHERE id = ? AND status = 'active'`
        ).run(healthGateId, id);
    }

    /**
     * Atomic claim CAS for restore: active -> restoring, only when the row has
     * not already expired. Returns the updated row, or undefined when another
     * claim, a sweep, or a terminal status won the race.
     */
    public claimServiceUpdateRecovery(id: string, claimExpiresAt: number, now: number): ServiceUpdateRecoveryRow | undefined {
        const result = this.db.prepare(
            `UPDATE service_update_recovery
             SET status = 'restoring', claim_expires_at = ?
             WHERE id = ? AND status = 'active' AND expires_at > ?`
        ).run(claimExpiresAt, id, now);
        if (result.changes === 0) return undefined;
        return this.getServiceUpdateRecovery(id);
    }

    /** Renewal CAS: only while still restoring. Cannot revive a consumed/expired/invalidated/active row. */
    public renewServiceUpdateRecoveryClaim(id: string, claimExpiresAt: number): boolean {
        const result = this.db.prepare(
            `UPDATE service_update_recovery SET claim_expires_at = ? WHERE id = ? AND status = 'restoring'`
        ).run(claimExpiresAt, id);
        return result.changes > 0;
    }

    /** Restore succeeded: restoring -> consumed, optionally linking the restore's own health gate run. */
    public markServiceUpdateRecoveryConsumed(id: string, healthGateId: string | null = null): boolean {
        const result = this.db.prepare(
            `UPDATE service_update_recovery
             SET status = 'consumed', claim_expires_at = NULL, health_gate_id = COALESCE(?, health_gate_id)
             WHERE id = ? AND status = 'restoring'`
        ).run(healthGateId, id);
        return result.changes > 0;
    }

    /** Mid-flight restore failure with the image still local: restoring -> active, claim cleared. */
    public reactivateServiceUpdateRecovery(id: string): boolean {
        const result = this.db.prepare(
            `UPDATE service_update_recovery SET status = 'active', claim_expires_at = NULL WHERE id = ? AND status = 'restoring'`
        ).run(id);
        return result.changes > 0;
    }

    /** Mid-flight restore failure with the image gone: restoring -> invalidated. */
    public invalidateServiceUpdateRecovery(id: string): boolean {
        const result = this.db.prepare(
            `UPDATE service_update_recovery SET status = 'invalidated', claim_expires_at = NULL WHERE id = ? AND status = 'restoring'`
        ).run(id);
        return result.changes > 0;
    }

    /** Startup/interval sweep: active rows whose TTL has lapsed. */
    public sweepExpiredActiveServiceUpdateRecoveries(now: number): number {
        const result = this.db.prepare(
            `UPDATE service_update_recovery SET status = 'expired' WHERE status = 'active' AND expires_at <= ?`
        ).run(now);
        return result.changes;
    }

    /**
     * Startup/interval sweep: restoring rows abandoned by a dead claim (process
     * died mid-restore). A restoring row with a live claim is never expired here,
     * even if its original expires_at has long passed.
     */
    public sweepAbandonedRestoringServiceUpdateRecoveries(now: number): number {
        const result = this.db.prepare(
            `UPDATE service_update_recovery
             SET status = 'expired'
             WHERE status = 'restoring' AND claim_expires_at IS NOT NULL AND claim_expires_at <= ?`
        ).run(now);
        return result.changes;
    }

    /**
     * Image IDs currently protected from prune: active rows, restoring rows with
     * a live claim, and retired rows until their own TTL expires.
     *
     * Retired (`invalidated`) rows still hold: a stack deploy or update retires
     * the stack's snapshots without touching the images, and the prune that runs
     * right behind an update would otherwise delete the only known-good image the
     * stack was on. The hold is bounded by `expires_at`, the same TTL that bounds
     * the offer, so it needs no sweeper of its own.
     */
    public listHeldServiceUpdateRecoveryImageIds(nodeId: number, now: number): string[] {
        const rows = this.db.prepare(
            `SELECT DISTINCT majority_image_id FROM service_update_recovery
             WHERE node_id = ?
               AND (status = 'active'
                    OR (status = 'restoring' AND claim_expires_at > ?)
                    OR (status = 'invalidated' AND expires_at > ?))`
        ).all(nodeId, now, now) as Array<{ majority_image_id: string }>;
        return rows.map(r => r.majority_image_id);
    }

    public deleteServiceUpdateRecoveries(nodeId: number, stackName: string): void {
        this.db.prepare('DELETE FROM service_update_recovery WHERE node_id = ? AND stack_name = ?').run(nodeId, stackName);
    }

    public insertStackUpdateRecoveryGeneration(row: StackUpdateRecoveryGenerationRow): void {
        this.db.prepare(
            `INSERT INTO stack_update_recovery_generations (
                id, node_id, stack_name, status, phase, is_current, backup_slot_id, content_path,
                operation_kind, override_path, services_json, health_gate_id, gate_retain_until,
                artifact_expires_at, operation_lease_expires_at, created_at, updated_at,
                created_by, artifacts_retired, gitops_generation_id, gitops_artifact_set_id,
                gitops_source_acceptance_ref, from_git, earlier_project, projects_at_capture
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            row.id, row.node_id, row.stack_name, row.status, row.phase, row.is_current,
            row.backup_slot_id, row.content_path ?? null, row.operation_kind ?? null,
            row.override_path, row.services_json, row.health_gate_id,
            row.gate_retain_until, row.artifact_expires_at, row.operation_lease_expires_at,
            row.created_at, row.updated_at, row.created_by, row.artifacts_retired ?? 0,
            row.gitops_generation_id ?? null, row.gitops_artifact_set_id ?? null,
            row.gitops_source_acceptance_ref ?? null, row.from_git ?? null,
            row.earlier_project ?? null,
            row.projects_at_capture ?? null,
        );
    }

    /** Keyed fingerprints of the Compose projects Sencho deployed this stack under, the last one last. */
    public getDeployedProjects(nodeId: number, stackName: string): string[] {
        const row = this.db.prepare(
            'SELECT projects_json FROM stack_deployed_projects WHERE node_id = ? AND stack_name = ?'
        ).get(nodeId, stackName) as { projects_json: string } | undefined;
        return row ? JSON.parse(row.projects_json) as string[] : [];
    }

    public addDeployedProject(nodeId: number, stackName: string, fingerprint: string): void {
        const others = this.getDeployedProjects(nodeId, stackName).filter((known) => known !== fingerprint);
        this.db.prepare(
            'INSERT OR REPLACE INTO stack_deployed_projects (node_id, stack_name, projects_json) VALUES (?, ?, ?)'
        ).run(nodeId, stackName, JSON.stringify([...others, fingerprint].slice(-MAX_DEPLOYED_PROJECTS)));
    }

    public getStackUpdateRecoveryGeneration(id: string): StackUpdateRecoveryGenerationRow | undefined {
        return this.db.prepare('SELECT * FROM stack_update_recovery_generations WHERE id = ?').get(id) as StackUpdateRecoveryGenerationRow | undefined;
    }

    public getCurrentStackUpdateRecovery(nodeId: number, stackName: string): StackUpdateRecoveryGenerationRow | undefined {
        return this.db.prepare(
            'SELECT * FROM stack_update_recovery_generations WHERE node_id = ? AND stack_name = ? AND is_current = 1 LIMIT 1'
        ).get(nodeId, stackName) as StackUpdateRecoveryGenerationRow | undefined;
    }

    /** Whether `shortId` (the leading hex digits of an id, no dashes) names a recovery generation of this stack. */
    public hasStackUpdateRecoveryGeneration(nodeId: number, stackName: string, shortId: string): boolean {
        return this.db.prepare(
            "SELECT 1 FROM stack_update_recovery_generations WHERE node_id = ? AND stack_name = ? AND replace(id, '-', '') LIKE ? || '%' LIMIT 1"
        ).get(nodeId, stackName, shortId) !== undefined;
    }

    public listStackUpdateRecoveryForStack(nodeId: number, stackName: string): StackUpdateRecoveryGenerationRow[] {
        return this.db.prepare(
            'SELECT * FROM stack_update_recovery_generations WHERE node_id = ? AND stack_name = ? ORDER BY created_at DESC'
        ).all(nodeId, stackName) as StackUpdateRecoveryGenerationRow[];
    }

    public listStackUpdateRecoveryGenerationsForNode(nodeId: number): StackUpdateRecoveryGenerationRow[] {
        return this.db.prepare(
            'SELECT * FROM stack_update_recovery_generations WHERE node_id = ? ORDER BY created_at DESC'
        ).all(nodeId) as StackUpdateRecoveryGenerationRow[];
    }

    public updateStackUpdateRecoveryGeneration(
        id: string,
        patch: Partial<Pick<StackUpdateRecoveryGenerationRow,
            'status' | 'phase' | 'is_current' | 'override_path' | 'health_gate_id' |
            'gate_retain_until' | 'artifact_expires_at' | 'operation_lease_expires_at' | 'services_json' |
            'content_path' | 'operation_kind'>>,
    ): void {
        const keys = Object.keys(patch) as Array<keyof typeof patch>;
        if (keys.length === 0) return;
        const sets = keys.map((k) => `${String(k)} = ?`).join(', ');
        const values = keys.map((k) => patch[k]);
        this.db.prepare(
            `UPDATE stack_update_recovery_generations SET ${sets}, updated_at = ? WHERE id = ?`
        ).run(...values, Date.now(), id);
    }

    public casStackUpdateRecoveryPhase(
        id: string,
        expectedPhase: StackUpdateRecoveryGenerationRow['phase'],
        nextPhase: StackUpdateRecoveryGenerationRow['phase'],
    ): boolean {
        const result = this.db.prepare(
            'UPDATE stack_update_recovery_generations SET phase = ?, updated_at = ? WHERE id = ? AND phase = ?'
        ).run(nextPhase, Date.now(), id, expectedPhase);
        return result.changes === 1;
    }

    /** Days a superseded generation's Docker/FS artifacts are retained before automatic cleanup. Never applies to the current generation. */
    public getRecoveryRetentionDays(): number {
        try {
            const raw = parseInt(this.getGlobalSettings()['recovery_retention_days'] ?? '', 10);
            return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 90) : DEFAULT_RECOVERY_RETENTION_DAYS;
        } catch (e) {
            console.warn('[DatabaseService] recovery_retention_days read failed; using default:', (e as Error).message);
            return DEFAULT_RECOVERY_RETENTION_DAYS;
        }
    }

    /**
     * Global unattended poll interval in minutes; 0 disables polling entirely
     * (the safe default, since 0 also means off when set). Per-source
     * poll_interval_secs overrides this when non-null. Invalid or missing
     * values fall back to 0: automation defaults off on a read failure.
     */
    public getGitOpsPollIntervalMins(): number {
        try {
            const raw = this.getGlobalSettings()['gitops_poll_interval_mins'];
            const parsed = parseInt(String(raw ?? '0'), 10);
            if (!Number.isFinite(parsed) || parsed < 0) {
                console.warn(`[DatabaseService] invalid gitops_poll_interval_mins "${String(raw)}"; treating as 0 (off)`);
                return 0;
            }
            return parsed;
        } catch (e) {
            console.warn('[DatabaseService] gitops_poll_interval_mins read failed; treating as 0 (off):', (e as Error).message);
            return 0;
        }
    }

    /**
     * Minutes a target's unresolved artifact expectation is left alone before a
     * drift check retries resolving it.
     *
     * Unlike the poll interval there is no off value: turning the retry off would
     * leave a target unverified until an unrelated redeploy, which is the failure
     * the retry exists to remove. So a failed read falls back to the default
     * rather than to 0, and the floor is one minute because the Blueprint
     * reconciler that drives the retry ticks on that cadence.
     */
    public getGitOpsArtifactRetryIntervalMins(): number {
        try {
            const raw = this.getGlobalSettings()['gitops_artifact_retry_interval_mins'];
            const parsed = parseInt(String(raw ?? ''), 10);
            if (!Number.isFinite(parsed) || parsed < 1) {
                console.warn(`[DatabaseService] invalid gitops_artifact_retry_interval_mins "${String(raw)}"; treating as ${DEFAULT_ARTIFACT_RETRY_INTERVAL_MINS}`);
                return DEFAULT_ARTIFACT_RETRY_INTERVAL_MINS;
            }
            return Math.min(parsed, MAX_ARTIFACT_RETRY_INTERVAL_MINS);
        } catch (e) {
            console.warn(
                '[DatabaseService] gitops_artifact_retry_interval_mins read failed; treating as %d:',
                DEFAULT_ARTIFACT_RETRY_INTERVAL_MINS,
                (e as Error).message,
            );
            return DEFAULT_ARTIFACT_RETRY_INTERVAL_MINS;
        }
    }

    /**
     * Days of GitOps history to keep.
     *
     * History is insert-only and the reconcile tick appends to it continuously,
     * so this is the only bound on the table's size. There is no off value:
     * turning retention off would leave the history and its outbox growing for
     * the life of the installation, which is the accumulation this setting
     * exists to stop. A missing or unusable stored value uses the default. A
     * failed read throws, so the caller can skip the delete instead of pruning
     * with a window the operator did not choose.
     */
    public getGitOpsHistoryRetentionDays(): number {
        const stored = this.getGlobalSettings()['gitops_history_retention_days'];
        const raw = parseInt(stored ?? '', 10);
        if (!Number.isFinite(raw) || raw < 1) {
            console.warn(`[DatabaseService] invalid gitops_history_retention_days "${String(stored)}"; treating as ${DEFAULT_GITOPS_HISTORY_RETENTION_DAYS}`);
            return DEFAULT_GITOPS_HISTORY_RETENTION_DAYS;
        }
        return Math.min(raw, MAX_GITOPS_HISTORY_RETENTION_DAYS);
    }

    /** Total generations retained per stack, current included (0 = unlimited). */
    public getRecoveryMaxGenerations(): number {
        try {
            const raw = parseInt(this.getGlobalSettings()['recovery_max_generations'] ?? '', 10);
            return Number.isFinite(raw) && raw >= 0 ? Math.min(raw, 50) : DEFAULT_RECOVERY_MAX_GENERATIONS;
        } catch (e) {
            console.warn('[DatabaseService] recovery_max_generations read failed; using default:', (e as Error).message);
            return DEFAULT_RECOVERY_MAX_GENERATIONS;
        }
    }

    public casHandoffGeneration(candidateId: string, nodeId: number, stackName: string): boolean {
        const handoff = this.db.transaction(() => {
            const candidate = this.getStackUpdateRecoveryGeneration(candidateId);
            if (!candidate || candidate.node_id !== nodeId || candidate.stack_name !== stackName) return false;
            if (candidate.status !== 'candidate' || candidate.phase !== 'acquired') return false;
            const retentionMs = this.getRecoveryRetentionDays() * 24 * 60 * 60 * 1000;
            this.db.prepare(
                `UPDATE stack_update_recovery_generations
                 SET status = 'superseded', is_current = 0, artifact_expires_at = ?, updated_at = ?
                 WHERE node_id = ? AND stack_name = ? AND is_current = 1 AND id != ?`
            ).run(Date.now() + retentionMs, Date.now(), nodeId, stackName, candidateId);
            const result = this.db.prepare(
                `UPDATE stack_update_recovery_generations
                 SET status = 'active', is_current = 1, phase = 'handoff_committed', updated_at = ?
                 WHERE id = ? AND status = 'candidate' AND phase = 'acquired'`
            ).run(Date.now(), candidateId);
            return result.changes === 1;
        });
        return handoff();
    }


    /**
     * Generations whose Docker/FS artifacts can be retired (not actively held).
     * A manually released row (released_at set) is swept immediately regardless
     * of its expiry timers; a naturally abandoned/superseded row still waits out
     * artifact_expires_at / gate_retain_until.
     */
    public listStackUpdateRecoveryGenerationsForArtifactRetirement(now: number): StackUpdateRecoveryGenerationRow[] {
        return this.db.prepare(
            `SELECT * FROM stack_update_recovery_generations
             WHERE artifacts_retired = 0
               AND is_current = 0
               AND (
                 released_at IS NOT NULL
                 OR (
                   status IN ('abandoned', 'superseded')
                   AND (artifact_expires_at IS NULL OR artifact_expires_at <= ?)
                   AND (gate_retain_until IS NULL OR gate_retain_until <= ?)
                 )
               )`
        ).all(now, now) as StackUpdateRecoveryGenerationRow[];
    }

    /**
     * Superseded, not-yet-retired, not-released generations across every node
     * for cap enforcement (mirrors the other reconcile-sweep list methods,
     * which are also unscoped by node), newest first per (node_id, stack_name).
     */
    public listActiveSupersededGenerations(): StackUpdateRecoveryGenerationRow[] {
        return this.db.prepare(
            `SELECT * FROM stack_update_recovery_generations
             WHERE status = 'superseded' AND artifacts_retired = 0 AND released_at IS NULL
             ORDER BY node_id, stack_name, created_at DESC, id DESC`
        ).all() as StackUpdateRecoveryGenerationRow[];
    }

    public markStackUpdateRecoveryArtifactsRetired(id: string): boolean {
        const result = this.db.prepare(
            `UPDATE stack_update_recovery_generations
             SET artifacts_retired = 1, override_path = NULL, updated_at = ?
             WHERE id = ? AND artifacts_retired = 0`
        ).run(Date.now(), id);
        return result.changes === 1;
    }

    public abandonStackUpdateRecoveryGeneration(id: string): boolean {
        const now = Date.now();
        const result = this.db.prepare(
            `UPDATE stack_update_recovery_generations
             SET status = 'abandoned', is_current = 0, artifact_expires_at = ?,
                 operation_lease_expires_at = NULL, updated_at = ?
             WHERE id = ? AND status = 'candidate'`
        ).run(now, now, id);
        return result.changes === 1;
    }

    /**
     * Operator-initiated release of rollback protection. A single conditional
     * UPDATE both revalidates eligibility and performs the transition
     * atomically, so a stale caller can never release a row that has since
     * become ineligible (e.g. it started a health gate observation, or moved
     * to recovery_required). Only clears is_current/timestamps; Docker tag and
     * override-file cleanup is the caller's job via retireGenerationArtifacts,
     * matching how abandon() already separates the DB transition from cleanup.
     */
    public releaseStackUpdateRecoveryGeneration(id: string, releasedBy: string | null): boolean {
        const now = Date.now();
        const result = this.db.prepare(
            `UPDATE stack_update_recovery_generations
             SET released_at = ?, released_by = ?, is_current = 0, updated_at = ?
             WHERE id = ?
               AND released_at IS NULL
               AND artifacts_retired = 0
               AND phase = 'immediate_verified'
               AND status IN ('active', 'restored_current', 'superseded')
               AND (health_gate_id IS NULL OR NOT EXISTS (
                 SELECT 1 FROM health_gate_runs g
                 WHERE g.id = stack_update_recovery_generations.health_gate_id AND g.status = 'observing'
               ))`
        ).run(now, releasedBy, now, id);
        return result.changes === 1;
    }

    /** Pre-handoff candidates whose operation lease has expired. */
    public listStaleStackUpdateRecoveryCandidates(now: number): StackUpdateRecoveryGenerationRow[] {
        return this.db.prepare(
            `SELECT * FROM stack_update_recovery_generations
             WHERE status = 'candidate'
               AND operation_lease_expires_at IS NOT NULL
               AND operation_lease_expires_at <= ?`
        ).all(now) as StackUpdateRecoveryGenerationRow[];
    }

    /** Post-handoff generations stuck before immediate_verified with an expired lease. */
    public listStuckStackUpdateRecoveryGenerations(now: number): StackUpdateRecoveryGenerationRow[] {
        return this.db.prepare(
            `SELECT * FROM stack_update_recovery_generations
             WHERE status IN ('active', 'restored_current')
               AND phase IN ('handoff_committed', 'reconciling')
               AND operation_lease_expires_at IS NOT NULL
               AND operation_lease_expires_at <= ?`
        ).all(now) as StackUpdateRecoveryGenerationRow[];
    }

    public linkStackUpdateRecoveryHealthGate(id: string, healthGateId: string): void {
        this.db.prepare(
            'UPDATE stack_update_recovery_generations SET health_gate_id = ?, updated_at = ? WHERE id = ?'
        ).run(healthGateId, Date.now(), id);
    }

    public setStackUpdateRecoveryGateRetainUntil(id: string, until: number): void {
        this.db.prepare(
            'UPDATE stack_update_recovery_generations SET gate_retain_until = ?, updated_at = ? WHERE id = ?'
        ).run(until, Date.now(), id);
    }

    public listHeldStackUpdateRecoveryImageIds(nodeId: number, now: number): string[] {
        const rows = this.db.prepare(
            `SELECT services_json FROM stack_update_recovery_generations
             WHERE node_id = ?
               AND released_at IS NULL
               AND status IN ('candidate','active','restored_current','recovery_required')
               AND (artifact_expires_at IS NULL OR artifact_expires_at > ? OR gate_retain_until > ? OR is_current = 1)`
        ).all(nodeId, now, now) as Array<{ services_json: string }>;
        const ids = new Set<string>();
        for (const row of rows) {
            const parsed = parseServicesJsonStrict(row.services_json);
            if (!parsed.ok) {
                // Fail closed: corrupt hold metadata must not look like "nothing held".
                throw new Error('Malformed stack recovery services_json while listing held images');
            }
            for (const id of collectImageIds(parsed.services)) {
                ids.add(id);
            }
        }
        return [...ids];
    }

    public deleteStackUpdateRecoveryGenerations(nodeId: number, stackName: string): void {
        this.db.prepare(
            'DELETE FROM stack_update_recovery_generations WHERE node_id = ? AND stack_name = ?'
        ).run(nodeId, stackName);
        this.db.prepare('DELETE FROM stack_deployed_projects WHERE node_id = ? AND stack_name = ?').run(nodeId, stackName);
    }

    /**
     * Record that a Compose run which touches this stack's containers begins.
     * The record outlives the process, so one that is still open says that a run
     * was cut short or failed. By itself that says nothing about how the stack
     * is now: it only means that a service that is down may be down because of
     * that run. Returns whether an earlier run had left it open.
     */
    public openComposeRun(nodeId: number, stackName: string): boolean {
        const wasOpen = this.isComposeRunOpen(nodeId, stackName);
        if (!wasOpen) this.setSystemState(composeRunKey(nodeId, stackName), String(Date.now()));
        return wasOpen;
    }

    public isComposeRunOpen(nodeId: number, stackName: string): boolean {
        return this.getSystemState(composeRunKey(nodeId, stackName)) !== null;
    }

    public closeComposeRun(nodeId: number, stackName: string): void {
        this.db.prepare('DELETE FROM system_state WHERE key = ?').run(composeRunKey(nodeId, stackName));
    }

    /** What the node has proven about the version of a stack, as JSON. Use `gitops/stackVersion.ts`. */
    public getStackVersion(nodeId: number, stackName: string): string | null {
        return this.getSystemState(stackVersionKey(nodeId, stackName));
    }

    public setStackVersion(nodeId: number, stackName: string, record: string | null): void {
        const key = stackVersionKey(nodeId, stackName);
        if (record === null) this.db.prepare('DELETE FROM system_state WHERE key = ?').run(key);
        else this.setSystemState(key, record);
    }

    public insertCleanupPending(row: StackUpdateCleanupPendingRow): void {
        this.db.prepare(
            `INSERT INTO stack_update_cleanup_pending (
                id, node_id, stack_name, status, target_kind, rollback_tags_json,
                override_paths_json, prune_volumes_requested, required_blueprint_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            row.id, row.node_id, row.stack_name, row.status, row.target_kind,
            row.rollback_tags_json, row.override_paths_json, row.prune_volumes_requested,
            row.required_blueprint_id, row.created_at, row.updated_at,
        );
    }

    public getCleanupPending(id: string): StackUpdateCleanupPendingRow | undefined {
        return this.db.prepare('SELECT * FROM stack_update_cleanup_pending WHERE id = ?').get(id) as StackUpdateCleanupPendingRow | undefined;
    }

    public listReadyCleanupPending(): StackUpdateCleanupPendingRow[] {
        return this.db.prepare(
            "SELECT * FROM stack_update_cleanup_pending WHERE status = 'ready' ORDER BY created_at ASC"
        ).all() as StackUpdateCleanupPendingRow[];
    }

    public listPreparedCleanupPending(): StackUpdateCleanupPendingRow[] {
        return this.db.prepare(
            "SELECT * FROM stack_update_cleanup_pending WHERE status = 'prepared' ORDER BY created_at ASC"
        ).all() as StackUpdateCleanupPendingRow[];
    }

    public updateCleanupPendingStatus(id: string, status: StackUpdateCleanupPendingRow['status']): void {
        this.db.prepare(
            'UPDATE stack_update_cleanup_pending SET status = ?, updated_at = ? WHERE id = ?'
        ).run(status, Date.now(), id);
    }

    public deleteCleanupPending(id: string): void {
        this.db.prepare('DELETE FROM stack_update_cleanup_pending WHERE id = ?').run(id);
    }

    public hasBlockingDeletionIntent(nodeId: number, stackName: string): boolean {
        const row = this.db.prepare(
            `SELECT id FROM stack_update_cleanup_pending
             WHERE node_id = ? AND stack_name = ? AND status IN ('prepared','ready') LIMIT 1`
        ).get(nodeId, stackName);
        return !!row;
    }

    public getPreparedDeletionIntent(nodeId: number, stackName: string): StackUpdateCleanupPendingRow | undefined {
        return this.db.prepare(
            `SELECT * FROM stack_update_cleanup_pending
             WHERE node_id = ? AND stack_name = ? AND status = 'prepared' LIMIT 1`
        ).get(nodeId, stackName) as StackUpdateCleanupPendingRow | undefined;
    }

    public getDeletionIntentById(id: string): StackUpdateCleanupPendingRow | undefined {
        return this.getCleanupPending(id);
    }

    public commitStackDeletionReadyTransaction(intentId: string, nodeId: number, stackName: string): boolean {
        const run = this.db.transaction(() => {
            const intent = this.getCleanupPending(intentId);
            if (!intent || intent.status !== 'prepared') return false;
            if (intent.node_id !== nodeId || intent.stack_name !== stackName) return false;
            this.db.prepare(
                "UPDATE stack_update_cleanup_pending SET status = 'ready', updated_at = ? WHERE id = ? AND status = 'prepared'"
            ).run(Date.now(), intentId);
            this.deleteStackUpdateRecoveryGenerations(nodeId, stackName);
            this.closeComposeRun(nodeId, stackName);
            this.setStackVersion(nodeId, stackName, null);
            this.deleteServiceUpdateRecoveries(nodeId, stackName);
            this.deleteStackDecryptOverlays(nodeId, stackName);
            this.db.prepare('DELETE FROM stack_compose_files WHERE node_id = ? AND stack_name = ?').run(nodeId, stackName);
            return true;
        });
        return run();
    }

    // --- Notification History ---

    private mapNotificationRow(row: any): NotificationHistory {
        return {
            ...row,
            is_read: row.is_read === 1,
            stack_name: row.stack_name ?? undefined,
            container_name: row.container_name ?? undefined,
            category: row.category ?? undefined,
            actor_username: row.actor_username ?? null,
            suppression_match: row.suppression_match ?? null,
            route_keys: parseRouteKeysColumn(row.route_keys),
        };
    }

    public getNotificationHistory(nodeId: number, limit = 50, category?: string): NotificationHistory[] {
        const sql = category
            ? 'SELECT * FROM notification_history WHERE node_id = ? AND category = ? ORDER BY timestamp DESC LIMIT ?'
            : 'SELECT * FROM notification_history WHERE node_id = ? ORDER BY timestamp DESC LIMIT ?';
        const args: (number | string)[] = category ? [nodeId, category, limit] : [nodeId, limit];
        return (this.db.prepare(sql).all(...args) as unknown[]).map(row => this.mapNotificationRow(row as any));
    }

    public getNodeStackActivity(nodeId: number, opts: { limit: number }): NotificationHistory[] {
        const categories = [
            'deploy_success', 'deploy_failure', 'stack_started', 'stack_stopped', 'stack_restarted',
            'image_update_applied', 'update_started', 'health_gate_passed', 'health_gate_failed',
            'network_auto_created', 'rollback_generation_released', 'update_policy',
        ];
        const placeholders = categories.map(() => '?').join(', ');
        const sql = `
            SELECT * FROM notification_history
            WHERE node_id = ? AND category IN (${placeholders})
            ORDER BY timestamp DESC, id DESC
            LIMIT ?
        `;
        return (this.db.prepare(sql).all(nodeId, ...categories, opts.limit) as unknown[])
            .map(row => this.mapNotificationRow(row as any));
    }

    public addNotificationHistory(
        nodeId: number,
        notification: Omit<NotificationHistory, 'id' | 'is_read'> & { read?: boolean },
    ): NotificationHistory {
        const dedupeKey = notification.dedupe_key ?? null;
        const stmt = this.db.prepare(
            `INSERT INTO notification_history (
                node_id, level, message, timestamp, is_read, stack_name, container_name,
                category, actor_username, gitops_operation_id, dedupe_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`
        );
        const result = stmt.run(
            nodeId,
            notification.level,
            notification.message,
            notification.timestamp,
            // History-only rows (update-policy decisions) land already read so
            // they never inflate the bell's unread count.
            notification.read === true ? 1 : 0,
            notification.stack_name ?? null,
            notification.container_name ?? null,
            notification.category ?? null,
            notification.actor_username ?? null,
            notification.gitops_operation_id ?? null,
            dedupeKey,
        );

        // A repair replaying a settled GitOps attempt must not create a
        // duplicate notification; the conflict is not an error, it is proof
        // this exact attempt was already reported.
        if (result.changes === 0 && dedupeKey !== null) {
            const existing = this.db.prepare(
                'SELECT * FROM notification_history WHERE dedupe_key = ?',
            ).get(dedupeKey);
            return this.mapNotificationRow(existing);
        }

        return {
            id: result.lastInsertRowid as number,
            level: notification.level,
            category: notification.category,
            message: notification.message,
            timestamp: notification.timestamp,
            is_read: false,
            stack_name: notification.stack_name,
            container_name: notification.container_name,
            actor_username: notification.actor_username,
            gitops_operation_id: notification.gitops_operation_id,
            dedupe_key: dedupeKey,
        };
    }

    public clearSelfContainerNotificationRouting(
        nodeId: number,
        self: { containerName?: string | null; composeProjectName?: string | null },
    ): number {
        const containerName = self.containerName?.trim() || null;
        const composeProjectName = self.composeProjectName?.trim() || null;
        if (!containerName && !composeProjectName) return 0;

        const predicates: string[] = [];
        const args: (number | string)[] = [nodeId];
        if (containerName) {
            predicates.push('container_name = ?');
            args.push(containerName);
        }
        if (composeProjectName) {
            predicates.push('(container_name IS NULL AND stack_name = ?)');
            args.push(composeProjectName);
        }

        const result = this.db.prepare(`
            UPDATE notification_history
               SET stack_name = NULL,
                   container_name = NULL
             WHERE node_id = ?
               AND actor_username = 'system:docker-events'
               AND category = 'monitor_alert'
               AND (stack_name IS NOT NULL OR container_name IS NOT NULL)
               AND (${predicates.join(' OR ')})
        `).run(...args);
        return result.changes;
    }

    public getStackActivity(nodeId: number, stackName: string, opts: { limit: number; before?: number; beforeId?: number }): NotificationHistory[] {
        // Composite (timestamp, id) cursor: pure timestamp pagination drops rows
        // on same-millisecond bursts (Docker events from one compose up).
        let sql: string;
        let args: (number | string)[];
        if (opts.before !== undefined && opts.beforeId !== undefined) {
            sql = 'SELECT * FROM notification_history WHERE node_id = ? AND stack_name = ? AND (timestamp < ? OR (timestamp = ? AND id < ?)) ORDER BY timestamp DESC, id DESC LIMIT ?';
            args = [nodeId, stackName, opts.before, opts.before, opts.beforeId, opts.limit];
        } else if (opts.before !== undefined) {
            sql = 'SELECT * FROM notification_history WHERE node_id = ? AND stack_name = ? AND timestamp < ? ORDER BY timestamp DESC, id DESC LIMIT ?';
            args = [nodeId, stackName, opts.before, opts.limit];
        } else {
            sql = 'SELECT * FROM notification_history WHERE node_id = ? AND stack_name = ? ORDER BY timestamp DESC, id DESC LIMIT ?';
            args = [nodeId, stackName, opts.limit];
        }
        return (this.db.prepare(sql).all(...args) as unknown[]).map(row => this.mapNotificationRow(row as any));
    }

    public markAllNotificationsRead(nodeId: number): void {
        const stmt = this.db.prepare('UPDATE notification_history SET is_read = 1 WHERE node_id = ?');
        stmt.run(nodeId);
    }

    /** Marks one row read. Returns false when no row with that id exists on that node. */
    public markNotificationRead(nodeId: number, id: number): boolean {
        const result = this.db.prepare('UPDATE notification_history SET is_read = 1 WHERE node_id = ? AND id = ?').run(nodeId, id);
        return result.changes > 0;
    }

    public deleteNotification(nodeId: number, id: number): void {
        const stmt = this.db.prepare('DELETE FROM notification_history WHERE node_id = ? AND id = ?');
        stmt.run(nodeId, id);
    }

    public deleteAllNotifications(nodeId: number): void {
        const stmt = this.db.prepare('DELETE FROM notification_history WHERE node_id = ?');
        stmt.run(nodeId);
    }

    /** Purge stack-scoped notification history when a stack is deleted. */
    public deleteNotificationsForStack(nodeId: number, stackName: string): number {
        const stmt = this.db.prepare('DELETE FROM notification_history WHERE node_id = ? AND stack_name = ?');
        return stmt.run(nodeId, stackName).changes;
    }

    public updateNotificationDispatchError(id: number, error: string): void {
        this.db.prepare('UPDATE notification_history SET dispatch_error = ? WHERE id = ?').run(error, id);
    }

    public updateNotificationSuppressionMatch(
        id: number,
        snapshot: { rules: { id: number; name: string }[]; bellSuppressed: boolean; externalSuppressed: boolean },
    ): void {
        this.db.prepare('UPDATE notification_history SET suppression_match = ? WHERE id = ?').run(JSON.stringify(snapshot), id);
    }

    /**
     * Record the routing keys an already-dispatched alert was routed with. Runs
     * after the bell broadcast so key resolution can never delay the bell.
     */
    public updateNotificationRouteKeys(id: number, keys: string[]): void {
        if (keys.length === 0) return;
        this.db.prepare('UPDATE notification_history SET route_keys = ? WHERE id = ?').run(JSON.stringify(keys), id);
    }

    // --- Container Metrics ---

    public addContainerMetric(metric: Omit<any, 'id'>): void {
        const stmt = this.db.prepare(
            'INSERT INTO container_metrics (container_id, stack_name, cpu_percent, memory_mb, net_rx_mb, net_tx_mb, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)'
        );
        stmt.run(metric.container_id, metric.stack_name, metric.cpu_percent, metric.memory_mb, metric.net_rx_mb, metric.net_tx_mb, metric.timestamp);
    }

    public bulkAddContainerMetrics(metrics: Omit<any, 'id'>[]): void {
        const stmt = this.db.prepare(
            'INSERT INTO container_metrics (container_id, stack_name, cpu_percent, memory_mb, net_rx_mb, net_tx_mb, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)'
        );
        const insertAll = this.db.transaction((items: Omit<any, 'id'>[]) => {
            for (const m of items) {
                stmt.run(m.container_id, m.stack_name, m.cpu_percent, m.memory_mb, m.net_rx_mb, m.net_tx_mb, m.timestamp);
            }
        });
        insertAll(metrics);
    }

    public getContainerMetrics(hoursLookback = 24): any[] {
        const cutoff = Date.now() - (hoursLookback * 60 * 60 * 1000);
        // Aggregate into 5-minute buckets (300000ms) to keep response size bounded.
        // With 24h lookback that's ~288 buckets per container instead of ~1440.
        const bucketMs = 300000;
        const stmt = this.db.prepare(`
            SELECT
              container_id,
              stack_name,
              AVG(cpu_percent) as cpu_percent,
              AVG(memory_mb) as memory_mb,
              MAX(net_rx_mb) as net_rx_mb,
              MAX(net_tx_mb) as net_tx_mb,
              (timestamp / ${bucketMs}) * ${bucketMs} as timestamp
            FROM container_metrics
            WHERE timestamp >= ?
            GROUP BY container_id, stack_name, (timestamp / ${bucketMs})
            ORDER BY timestamp ASC
        `);
        return stmt.all(cutoff);
    }

    public cleanupOldMetrics(hoursToKeep = 24): void {
        const cutoff = Date.now() - (hoursToKeep * 60 * 60 * 1000);
        const stmt = this.db.prepare('DELETE FROM container_metrics WHERE timestamp < ?');
        stmt.run(cutoff);
    }

    public cleanupOldNotifications(daysToKeep = 30, opts: { perStackCap?: number; perNodeUnattachedCap?: number } = {}): { ttl: number; perStack: number; perNode: number } {
        const perStackCap = opts.perStackCap ?? 500;
        const perNodeUnattachedCap = opts.perNodeUnattachedCap ?? 1000;
        const cutoff = Date.now() - (daysToKeep * 24 * 60 * 60 * 1000);
        const ttlInfo = this.db.prepare('DELETE FROM notification_history WHERE timestamp < ?').run(cutoff);

        const deleteById = this.db.prepare('DELETE FROM notification_history WHERE id = ?');
        const deleteMany = this.db.transaction((ids: number[]) => {
            for (const id of ids) deleteById.run(id);
        });

        // Per (node_id, stack_name) cap so a chatty stack cannot evict a quieter stack's history.
        const stackOverflow = this.db.prepare(`
            SELECT id FROM (
                SELECT id, ROW_NUMBER() OVER (
                    PARTITION BY node_id, stack_name
                    ORDER BY timestamp DESC, id DESC
                ) AS rn
                FROM notification_history
                WHERE stack_name IS NOT NULL
            )
            WHERE rn > ?
        `).all(perStackCap) as { id: number }[];
        if (stackOverflow.length > 0) deleteMany(stackOverflow.map(r => r.id));

        // Unattached system events have no stack to scope by, so they cannot share the per-stack quota; cap them per-node separately.
        const unattachedOverflow = this.db.prepare(`
            SELECT id FROM (
                SELECT id, ROW_NUMBER() OVER (
                    PARTITION BY node_id
                    ORDER BY timestamp DESC, id DESC
                ) AS rn
                FROM notification_history
                WHERE stack_name IS NULL
            )
            WHERE rn > ?
        `).all(perNodeUnattachedCap) as { id: number }[];
        if (unattachedOverflow.length > 0) deleteMany(unattachedOverflow.map(r => r.id));

        return {
            ttl: Number(ttlInfo.changes ?? 0),
            perStack: stackOverflow.length,
            perNode: unattachedOverflow.length,
        };
    }

    /**
     * Drop one bounded chunk of GitOps history and its consumed outbox rows
     * older than the window.
     *
     * What a prune may delete, and why each live application's newest row is exempt
     * from it, is documented on `GITOPS_HISTORY_PRUNEABLE`.
     * `historyRemaining` and `outboxRemaining` are exact only while developer mode
     * is on. The diagnostic log is the only reader, and the counts walk the
     * backlog, so they are skipped otherwise and reported as `null`: an
     * unmeasured remainder is unknown, not zero.
     *
     * A drained outbox row is pruned with the history it announced. An undrained
     * row is a notification the fanout has not written yet, or a payload a later
     * decoder is meant to repair, so it gets a grace period past the window. The
     * repair runs at startup, so the grace only helps an instance that restarts
     * in time. A row still undrained after the grace is dropped, and the warning
     * reports how many this pass deleted, because one pass is capped and keeping
     * the row for ever is the unbounded growth the window exists to stop.
     */
    public cleanupOldGitOpsHistory(
        daysToKeep = DEFAULT_GITOPS_HISTORY_RETENTION_DAYS,
    ): { history: number; outbox: number; historyRemaining: number | null; outboxRemaining: number | null } {
        const days = Number.isFinite(daysToKeep) && daysToKeep > 0
            // Floor before the guard, not after it: a fraction between 0 and 1
            // floors to 0, which is not an off value and would delete everything
            // non-exempt.
            ? Math.min(Math.max(Math.floor(daysToKeep), 1), MAX_GITOPS_HISTORY_RETENTION_DAYS)
            : DEFAULT_GITOPS_HISTORY_RETENTION_DAYS;
        const cutoff = Date.now() - (days * 24 * 60 * 60 * 1000);
        const undrainedCutoff = cutoff - (UNDRAINED_OUTBOX_GRACE_DAYS * 24 * 60 * 60 * 1000);

        const deleteHistoryChunk = this.db.prepare(
            `DELETE FROM gitops_history
             WHERE id IN (
                 SELECT id FROM gitops_history WHERE ${GITOPS_HISTORY_PRUNEABLE}
                 ORDER BY created_at ASC, rowid ASC
                 LIMIT ?
             )`,
        );
        // Two statements rather than one OR, so each branch keeps its own row
        // cap. One statement with both predicates and one LIMIT would still use
        // the two partial indexes, and it would cap the combined delete. Both
        // branches are bounded by the same row cap, so a first prune with
        // months of outbox backlog clears it over later passes rather than
        // holding the writer for all of it.
        const deleteDrained = this.db.prepare(
            `DELETE FROM gitops_settled_outbox
             WHERE settled_history_id IN (
                 SELECT settled_history_id FROM gitops_settled_outbox
                 WHERE drained_at IS NOT NULL AND created_at < ?
                 LIMIT ?
             )`,
        );
        const deleteUndrained = this.db.prepare(
            `DELETE FROM gitops_settled_outbox
             WHERE settled_history_id IN (
                 SELECT settled_history_id FROM gitops_settled_outbox
                 WHERE drained_at IS NULL AND created_at < ?
                 LIMIT ?
             )`,
        );
        // One transaction per pass, so a long backlog is cleared over several
        // passes rather than holding SQLite's single writer for all of it.
        const pruned = this.db.transaction(() => {
            const deletedHistory = deleteHistoryChunk.run(cutoff, GITOPS_PRUNE_CHUNK_ROWS);
            const deletedDrained = deleteDrained.run(cutoff, GITOPS_PRUNE_CHUNK_ROWS);
            const deletedUndrained = deleteUndrained.run(undrainedCutoff, GITOPS_PRUNE_CHUNK_ROWS);
            return {
                history: Number(deletedHistory.changes ?? 0),
                outbox: Number(deletedDrained.changes ?? 0) + Number(deletedUndrained.changes ?? 0),
                undrained: Number(deletedUndrained.changes ?? 0),
            };
        })();
        // Counted after the delete, and only for the diagnostic log. The history
        // count walks whatever backlog is still left, and the monitor tick runs
        // this every 30 seconds. Null rather than 0 when they are skipped, so the
        // log cannot read "none left" for a table that was never measured.
        let historyRemaining: number | null = null;
        let outboxRemaining: number | null = null;
        if (this.getGlobalSettings().developer_mode === '1') {
            historyRemaining = (this.db.prepare(
                `SELECT COUNT(*) AS n FROM gitops_history WHERE ${GITOPS_HISTORY_PRUNEABLE}`,
            ).get(cutoff) as { n: number }).n;
            outboxRemaining = (this.db.prepare(
                `SELECT COUNT(*) AS n FROM gitops_settled_outbox
                 WHERE (drained_at IS NOT NULL AND created_at < ?)
                    OR (drained_at IS NULL AND created_at < ?)`,
            ).get(cutoff, undrainedCutoff) as { n: number }).n;
        }

        if (pruned.undrained > 0) {
            console.warn(
                `[DatabaseService] dropping ${pruned.undrained} undrained GitOps outbox row(s) older than ${days + UNDRAINED_OUTBOX_GRACE_DAYS} days`,
            );
        }

        return {
            history: pruned.history,
            outbox: pruned.outbox,
            historyRemaining,
            outboxRemaining,
        };
    }

    // --- Nodes ---

    private decryptNodeRow(row: any): Node {
        const crypto = CryptoService.getInstance();
        return {
            ...row,
            is_default: row.is_default === 1,
            mode: (row.mode === 'pilot_agent' ? 'pilot_agent' : 'proxy') as NodeMode,
            // Canonical on read as well, for a credential saved with surrounding whitespace.
            api_token: row.api_token ? canonicalNodeCredential(crypto.decrypt(row.api_token)) : '',
            pilot_last_seen: row.pilot_last_seen ?? null,
            pilot_agent_version: row.pilot_agent_version ?? null,
            pilot_credential_verified_at: row.pilot_credential_verified_at ?? null,
            pilot_credential_generation: row.pilot_credential_generation ?? null,
            pilot_reenrollment_requested_at: row.pilot_reenrollment_requested_at ?? null,
            last_successful_contact: row.last_successful_contact ?? null,
            cordoned: row.cordoned === 1,
            cordoned_at: row.cordoned_at ?? null,
            cordoned_reason: row.cordoned_reason ?? null,
            operator_installation_id: row.operator_installation_id ?? null,
            operator_identity_bound_at: row.operator_identity_bound_at ?? null,
            operator_pending_installation_id: row.operator_pending_installation_id ?? null,
            operator_pending_identity_at: row.operator_pending_identity_at ?? null,
            operator_reported_key_ids: row.operator_reported_key_ids ?? null,
            operator_reported_at: row.operator_reported_at ?? null,
            operator_reported_retired_key_ids: row.operator_reported_retired_key_ids ?? null,
        };
    }

    private static readonly NODE_COLUMNS =
        'id, name, type, compose_dir, is_default, status, created_at, api_url, api_token, mode, pilot_last_seen, pilot_agent_version, pilot_credential_verified_at, pilot_credential_generation, pilot_reenrollment_requested_at, last_successful_contact, cordoned, cordoned_at, cordoned_reason, operator_installation_id, operator_identity_bound_at, operator_pending_installation_id, operator_pending_identity_at, operator_reported_key_ids, operator_reported_at, operator_reported_retired_key_ids';

    public getNodes(): Node[] {
        const stmt = this.db.prepare(`SELECT ${DatabaseService.NODE_COLUMNS} FROM nodes ORDER BY is_default DESC, name ASC`);
        return stmt.all().map((row: any) => this.decryptNodeRow(row));
    }

    public getNode(id: number): Node | undefined {
        const stmt = this.db.prepare(`SELECT ${DatabaseService.NODE_COLUMNS} FROM nodes WHERE id = ?`);
        const row = stmt.get(id) as any;
        if (!row) return undefined;
        return this.decryptNodeRow(row);
    }

    /**
     * The node row already bound to an installation identity, if any.
     *
     * Used to refuse a second node that reports an identity another node
     * already holds: a restored or cloned node is a credential clone, and two
     * rows minting for one audience would defeat the audience check.
     */
    public getNodeByOperatorInstallationId(installationId: string): Node | undefined {
        if (!installationId) return undefined;
        const stmt = this.db.prepare(
            `SELECT ${DatabaseService.NODE_COLUMNS} FROM nodes WHERE operator_installation_id = ? LIMIT 1`,
        );
        const row = stmt.get(installationId) as any;
        if (!row) return undefined;
        return this.decryptNodeRow(row);
    }

    /** The node row holding a pending (unconfirmed) installation identity, if any. */
    public getNodeByOperatorPendingIdentity(installationId: string): Node | undefined {
        if (!installationId) return undefined;
        const stmt = this.db.prepare(
            `SELECT ${DatabaseService.NODE_COLUMNS} FROM nodes WHERE operator_pending_installation_id = ? LIMIT 1`,
        );
        const row = stmt.get(installationId) as any;
        if (!row) return undefined;
        return this.decryptNodeRow(row);
    }

    /**
     * Bind a node's installation identity.
     *
     * Idempotent when the same node reports the same identity. Refuses when
     * another node already holds it. A changed identity is never auto-bound,
     * and a pending identity blocks every later automatic bind until an
     * operator confirms it. That is what stops a reconnect loop from walking a
     * changed value into the binding.
     */
    public bindNodeOperatorIdentity(
        nodeId: number,
        installationId: string,
        boundAt = Date.now(),
    ): { ok: true } | { ok: false; reason: 'bound_elsewhere' | 'already_bound' | 'pending_confirmation' } {
        const node = this.getNode(nodeId);
        if (!node) throw new Error(`Node with id ${nodeId} not found`);
        if (node.operator_pending_installation_id) {
            if (node.operator_pending_installation_id !== installationId) {
                this.recordNodeOperatorIdentityPending(nodeId, installationId);
            }
            return { ok: false, reason: 'pending_confirmation' };
        }
        if (node.operator_installation_id === installationId) return { ok: true };
        if (node.operator_installation_id) return { ok: false, reason: 'already_bound' };
        const holder = this.getNodeByOperatorInstallationId(installationId)
            ?? this.getNodeByOperatorPendingIdentity(installationId);
        if (holder && holder.id !== nodeId) return { ok: false, reason: 'bound_elsewhere' };
        try {
            this.db.prepare(
                'UPDATE nodes SET operator_installation_id = ?, operator_identity_bound_at = ? WHERE id = ?'
            ).run(installationId, boundAt, nodeId);
        } catch (err) {
            // The unique index is the last line of defence against two writers
            // racing between the read above and this update.
            if (String((err as Error).message).includes('UNIQUE constraint')) {
                return { ok: false, reason: 'bound_elsewhere' };
            }
            throw err;
        }
        return { ok: true };
    }

    /**
     * Record a presented identity as pending without binding it. Minting is
     * stopped while a pending identity exists; only an explicit operator
     * confirmation can turn it into the binding.
     */
    public recordNodeOperatorIdentityPending(
        nodeId: number,
        installationId: string,
        presentedAt = Date.now(),
    ): { ok: true } | { ok: false; reason: 'bound_elsewhere' } {
        if (!installationId) throw new Error('pending installation identity is empty');
        const holder = this.getNodeByOperatorInstallationId(installationId)
            ?? this.getNodeByOperatorPendingIdentity(installationId);
        if (holder && holder.id !== nodeId) return { ok: false, reason: 'bound_elsewhere' };
        try {
            this.db.prepare(
                'UPDATE nodes SET operator_pending_installation_id = ?, operator_pending_identity_at = ? WHERE id = ?'
            ).run(installationId, presentedAt, nodeId);
        } catch (err) {
            if (String((err as Error).message).includes('UNIQUE constraint')) {
                return { ok: false, reason: 'bound_elsewhere' };
            }
            throw err;
        }
        return { ok: true };
    }

    /**
     * Confirm a recorded pending identity. The caller must present the exact
     * value the node reported; a fresh probe is not accepted as confirmation.
     */
    public confirmNodeOperatorIdentity(
        nodeId: number,
        installationId: string,
        boundAt = Date.now(),
    ): { ok: true } | { ok: false; reason: 'no_pending' | 'mismatch' | 'bound_elsewhere' } {
        const node = this.getNode(nodeId);
        if (!node) throw new Error(`Node with id ${nodeId} not found`);
        if (!node.operator_pending_installation_id) return { ok: false, reason: 'no_pending' };
        if (node.operator_pending_installation_id !== installationId) return { ok: false, reason: 'mismatch' };
        const holder = this.getNodeByOperatorInstallationId(installationId);
        if (holder && holder.id !== nodeId) return { ok: false, reason: 'bound_elsewhere' };
        const confirm = this.db.transaction(() => {
            this.db.prepare(
                'UPDATE nodes SET operator_installation_id = ?, operator_identity_bound_at = ?, operator_pending_installation_id = NULL, operator_pending_identity_at = NULL WHERE id = ?'
            ).run(installationId, boundAt, nodeId);
        });
        try {
            confirm();
        } catch (err) {
            if (String((err as Error).message).includes('UNIQUE constraint')) {
                return { ok: false, reason: 'bound_elsewhere' };
            }
            throw err;
        }
        return { ok: true };
    }

    /** Clear a binding and any pending identity. */
    public clearNodeOperatorIdentity(nodeId: number): void {
        this.db.prepare(
            'UPDATE nodes SET operator_installation_id = NULL, operator_identity_bound_at = NULL, operator_pending_installation_id = NULL, operator_pending_identity_at = NULL WHERE id = ?'
        ).run(nodeId);
    }

    /**
     * The id of the local node this instance's own Docker daemon belongs to:
     * the default node when it is local, else the lowest-id local node; null
     * when there is none. Reads ids only and decrypts no row, so a remote
     * node's credential that cannot be decrypted (a database restored without
     * its encryption key) never stands between this instance and its own node.
     */
    public getLocalNodeId(): number | null {
        const row = this.db.prepare(
            "SELECT id FROM nodes WHERE type = 'local' ORDER BY is_default DESC, id ASC LIMIT 1",
        ).get() as { id: number } | undefined;
        return row?.id ?? null;
    }

    /** The default node's id, local or remote. Reads the id only and decrypts no row. */
    public getDefaultNodeId(): number | null {
        const row = this.db.prepare('SELECT id FROM nodes WHERE is_default = 1 LIMIT 1')
            .get() as { id: number } | undefined;
        return row?.id ?? null;
    }

    /** Whether a node row still exists, without decrypting its credentials. */
    public nodeExists(id: number): boolean {
        return this.db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(id) !== undefined;
    }

    public getDefaultNode(): Node | undefined {
        const stmt = this.db.prepare(`SELECT ${DatabaseService.NODE_COLUMNS} FROM nodes WHERE is_default = 1 LIMIT 1`);
        const row = stmt.get() as any;
        if (!row) return undefined;
        return this.decryptNodeRow(row);
    }

    public addNode(node: Omit<Node, 'id' | 'status' | 'created_at' | 'mode' | 'cordoned' | 'cordoned_at' | 'cordoned_reason'> & { mode?: NodeMode }): number {
        const isLocal = node.type === 'local';
        // Guard against duplicate local nodes before any mutation so a throw
        // cannot leave the table in a broken state (e.g. default cleared).
        if (isLocal && this.getLocalNodeCount() > 0) {
            throw new Error('A local node already exists. Only one local node is allowed per instance.');
        }

        // When creating a local node and none exists (zero-local recovery),
        // make it the default so documentation remains accurate.
        const shouldBeDefault = node.is_default || isLocal;

        const apiToken = canonicalNodeCredential(node.api_token || '');
        const runInsert = () => {
            if (shouldBeDefault) {
                this.db.prepare('UPDATE nodes SET is_default = 0').run();
            }
            const crypto = CryptoService.getInstance();
            const stmt = this.db.prepare(
                'INSERT INTO nodes (name, type, compose_dir, is_default, status, created_at, api_url, api_token, mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
            );
            return stmt.run(
                node.name,
                node.type,
                node.compose_dir || '/app/compose',
                shouldBeDefault ? 1 : 0,
                'unknown',
                Date.now(),
                node.api_url || '',
                apiToken ? crypto.encrypt(apiToken) : '',
                node.mode || 'proxy'
            );
        };
        const result = this.db.transaction(runInsert)();
        return result.lastInsertRowid as number;
    }

    public updateNode(id: number, updates: Partial<Omit<Node, 'id' | 'created_at'>>): void {
        const node = this.getNode(id);
        if (!node) throw new Error(`Node with id ${id} not found`);

        if (updates.type !== undefined && updates.type !== node.type) {
            throw new Error('Node type cannot be changed after creation.');
        }

        if (updates.is_default) {
            this.db.prepare('UPDATE nodes SET is_default = 0').run();
        }

        const fields: string[] = [];
        const values: any[] = [];

        if (updates.name !== undefined) { fields.push('name = ?'); values.push(updates.name); }
        if (updates.type !== undefined) { fields.push('type = ?'); values.push(updates.type); }
        if (updates.compose_dir !== undefined) { fields.push('compose_dir = ?'); values.push(updates.compose_dir); }
        if (updates.is_default !== undefined) { fields.push('is_default = ?'); values.push(updates.is_default ? 1 : 0); }
        if (updates.status !== undefined) { fields.push('status = ?'); values.push(updates.status); }
        if (updates.api_url !== undefined) { fields.push('api_url = ?'); values.push(updates.api_url); }
        if (updates.api_token !== undefined) {
            fields.push('api_token = ?');
            const apiToken = canonicalNodeCredential(updates.api_token || '');
            values.push(apiToken ? CryptoService.getInstance().encrypt(apiToken) : '');
        }
        if (updates.mode !== undefined) { fields.push('mode = ?'); values.push(updates.mode); }
        if (updates.pilot_last_seen !== undefined) { fields.push('pilot_last_seen = ?'); values.push(updates.pilot_last_seen); }
        if (updates.pilot_agent_version !== undefined) { fields.push('pilot_agent_version = ?'); values.push(updates.pilot_agent_version); }
        if (updates.pilot_credential_verified_at !== undefined) { fields.push('pilot_credential_verified_at = ?'); values.push(updates.pilot_credential_verified_at); }
        if (updates.pilot_credential_generation !== undefined) { fields.push('pilot_credential_generation = ?'); values.push(updates.pilot_credential_generation); }
        if (updates.pilot_reenrollment_requested_at !== undefined) { fields.push('pilot_reenrollment_requested_at = ?'); values.push(updates.pilot_reenrollment_requested_at); }
        if (updates.operator_reported_key_ids !== undefined) { fields.push('operator_reported_key_ids = ?'); values.push(updates.operator_reported_key_ids); }
        if (updates.operator_reported_at !== undefined) { fields.push('operator_reported_at = ?'); values.push(updates.operator_reported_at); }
        if (updates.operator_reported_retired_key_ids !== undefined) { fields.push('operator_reported_retired_key_ids = ?'); values.push(updates.operator_reported_retired_key_ids); }

        if (fields.length === 0) return;

        values.push(id);
        this.db.prepare(`UPDATE nodes SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    }

    /**
     * Delete a node row and related per-node state.
     * For a non-default local-socket node, pass localCleanup so a ready tombstone
     * is inserted in the same transaction (caller enumerates tags/paths first).
     * Remote hub node records must omit localCleanup (no Docker tombstone).
     */
    public deleteNode(
        id: number,
        localCleanup?: { tombstoneId: string; tags: string[]; overridePaths: string[] },
    ): void {
        const node = this.getNode(id);
        // Protect the last local node regardless of is_default flag.
        if (node && node.type === 'local' && this.getLocalNodeCount() <= 1) {
            throw new Error('Cannot delete the only local node. Each Sencho instance must retain its local identity.');
        }
        if (node?.is_default) {
            throw new Error('Cannot delete the default node');
        }
        if (localCleanup && node?.type !== 'local') {
            throw new Error('Local cleanup tombstones are only valid for local-socket nodes');
        }
        this.db.transaction(() => {
            if (localCleanup && node?.type === 'local') {
                const now = Date.now();
                this.insertCleanupPending({
                    id: localCleanup.tombstoneId,
                    node_id: id,
                    stack_name: null,
                    status: 'ready',
                    target_kind: 'local_socket',
                    rollback_tags_json: JSON.stringify(localCleanup.tags),
                    override_paths_json: JSON.stringify(localCleanup.overridePaths),
                    prune_volumes_requested: 0,
                    required_blueprint_id: null,
                    created_at: now,
                    updated_at: now,
                });
            }
            this.db.prepare('DELETE FROM scheduled_task_runs WHERE task_id IN (SELECT id FROM scheduled_tasks WHERE node_id = ?)').run(id);
            this.db.prepare('DELETE FROM scheduled_tasks WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM stack_update_status WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM stack_decrypt_overlays WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM stack_compose_files WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM stack_label_assignments WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM stack_labels WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM stack_dossiers WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM stack_drift_findings WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM stack_exposure_intent WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM preflight_findings WHERE run_id IN (SELECT id FROM preflight_runs WHERE node_id = ?)').run(id);
            this.db.prepare('DELETE FROM preflight_runs WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM preflight_acknowledgements WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM finding_dismissals WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM stack_exposure WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM health_gate_runs WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM stack_update_recovery_generations WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM stack_deployed_projects WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM service_update_recovery WHERE node_id = ?').run(id);
            this.db.prepare('UPDATE blueprints SET pinned_node_id = NULL WHERE pinned_node_id = ?').run(id);
            this.deleteRoleAssignmentsByResource('node', String(id));
            this.deleteRoleAssignmentsByStackNode(id);
            this.db.prepare('DELETE FROM fleet_sync_status WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM node_update_skips WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM operator_key_retirement_nodes WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM operator_key_retirement_acks WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM node_sealing_keys WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM sealed_secret_deliveries WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM node_readiness WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM pilot_migration_events WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM pilot_migrations WHERE node_id = ?').run(id);
            this.db.prepare('DELETE FROM pilot_enrollments WHERE node_id = ?').run(id);
            this.db.prepare(
                'DELETE FROM notification_suppression_pending_retractions WHERE node_id = ?',
            ).run(id);
            this.db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
        })();
    }

    public updateNodeStatus(id: number, status: 'online' | 'offline' | 'unknown'): void {
        this.db.prepare('UPDATE nodes SET status = ? WHERE id = ?').run(status, id);
    }

    public setNodeCordoned(id: number, cordoned: boolean, reason: string | null): Node | undefined {
        if (cordoned) {
            this.db.prepare(
                'UPDATE nodes SET cordoned = 1, cordoned_at = ?, cordoned_reason = ? WHERE id = ?'
            ).run(Date.now(), reason, id);
        } else {
            this.db.prepare(
                'UPDATE nodes SET cordoned = 0, cordoned_at = NULL, cordoned_reason = NULL WHERE id = ?'
            ).run(id);
        }
        return this.getNode(id);
    }

    public setBlueprintPinnedNode(blueprintId: number, nodeId: number | null): Blueprint | undefined {
        this.db.prepare(
            `UPDATE blueprints SET pinned_node_id = ?, updated_at = ?,
                approval_status = 'pending',
                approved_intent_fingerprint = NULL,
                approved_blast_json = NULL,
                approved_at = NULL,
                approved_by = NULL
             WHERE id = ?`,
        ).run(nodeId, Date.now(), blueprintId);
        return this.getBlueprint(blueprintId);
    }

    /** Persist approval without bumping operational updated_at. */
    public setBlueprintApproval(
        blueprintId: number,
        input: {
            intentFingerprint: string;
            blastJson: string;
            approvedBy: string | null;
        },
    ): Blueprint | undefined {
        this.db.prepare(
            `UPDATE blueprints SET
                approval_status = 'approved',
                approved_intent_fingerprint = ?,
                approved_blast_json = ?,
                approved_at = ?,
                approved_by = ?
             WHERE id = ?`,
        ).run(input.intentFingerprint, input.blastJson, Date.now(), input.approvedBy, blueprintId);
        return this.getBlueprint(blueprintId);
    }

    public clearBlueprintApproval(blueprintId: number): void {
        this.db.prepare(
            `UPDATE blueprints SET
                approval_status = 'pending',
                approved_intent_fingerprint = NULL,
                approved_blast_json = NULL,
                approved_at = NULL,
                approved_by = NULL
             WHERE id = ?`,
        ).run(blueprintId);
    }

    /** True when any deployment row is not withdrawn (blocks rename). */
    public hasNonWithdrawnBlueprintDeployments(blueprintId: number): boolean {
        const row = this.db.prepare(
            `SELECT 1 AS ok FROM blueprint_deployments
             WHERE blueprint_id = ? AND status != 'withdrawn' LIMIT 1`,
        ).get(blueprintId) as { ok: number } | undefined;
        return !!row;
    }

    public updateNodeLastContact(nodeId: number): void {
        this.db.prepare('UPDATE nodes SET last_successful_contact = ? WHERE id = ?')
            .run(Math.floor(Date.now() / 1000), nodeId);
    }

    // --- Pilot enrollments ---

    public getPilotEnrollment(nodeId: number): PilotEnrollment | undefined {
        const row = this.db.prepare(
            'SELECT node_id, token_hash, expires_at, used_at, secret_fingerprint FROM pilot_enrollments WHERE node_id = ?'
        ).get(nodeId) as PilotEnrollment | undefined;
        return row;
    }

    public createPilotEnrollment(nodeId: number, tokenHash: string, expiresAt: number): void {
        const fingerprint = pilotSecretFingerprint(this.getGlobalSettings().auth_jwt_secret);
        this.db.prepare(
            `INSERT INTO pilot_enrollments (node_id, token_hash, expires_at, used_at, secret_fingerprint)
             VALUES (?, ?, ?, NULL, ?)
             ON CONFLICT(node_id) DO UPDATE SET
                token_hash = excluded.token_hash,
                expires_at = excluded.expires_at,
                used_at = NULL,
                secret_fingerprint = excluded.secret_fingerprint`
        ).run(nodeId, tokenHash, expiresAt, fingerprint);
    }

    public consumePilotEnrollment(tokenHash: string): PilotEnrollment | undefined {
        const now = Date.now();
        return this.db.transaction(() => {
            const row = this.db.prepare(
                `SELECT node_id, token_hash, expires_at, used_at, secret_fingerprint FROM pilot_enrollments
                 WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`
            ).get(tokenHash, now) as PilotEnrollment | undefined;
            if (!row) return undefined;
            this.db.prepare('UPDATE pilot_enrollments SET used_at = ? WHERE node_id = ?').run(now, row.node_id);
            return { ...row, used_at: now };
        })();
    }

    /** Record the signing-secret fingerprint on a pre-column row, before arming a migration. */
    public setPilotEnrollmentSecretFingerprint(nodeId: number, fingerprint: string): void {
        this.db.prepare('UPDATE pilot_enrollments SET secret_fingerprint = ? WHERE node_id = ?')
            .run(fingerprint, nodeId);
    }

    /**
     * Replace a node's enrollment row with the generation a migration is about
     * to hand back. The row is written used so the reconnect it exists for can
     * present the current shape immediately; the migration claim that owns this
     * write is the caller's transaction, not a second one.
     */
    private replacePilotEnrollmentGeneration(nodeId: number, generation: string, expiresAt: number, usedAt: number): void {
        const fingerprint = pilotSecretFingerprint(this.getGlobalSettings().auth_jwt_secret);
        this.db.prepare(
            `INSERT INTO pilot_enrollments (node_id, token_hash, expires_at, used_at, secret_fingerprint)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(node_id) DO UPDATE SET
                token_hash = excluded.token_hash,
                expires_at = excluded.expires_at,
                used_at = excluded.used_at,
                secret_fingerprint = excluded.secret_fingerprint`
        ).run(nodeId, generation, expiresAt, usedAt, fingerprint);
    }

    // --- Pilot assisted legacy migration ---

    public getPilotMigration(nodeId: number): PilotMigrationRow | undefined {
        return this.db.prepare('SELECT * FROM pilot_migrations WHERE node_id = ?').get(nodeId) as PilotMigrationRow | undefined;
    }

    public listPilotMigrations(): PilotMigrationRow[] {
        return this.db.prepare('SELECT * FROM pilot_migrations ORDER BY armed_at DESC').all() as PilotMigrationRow[];
    }

    /**
     * The only way into `armed`: one row appears for a node that had none. A
     * second call changes nothing, so two operators cannot open two windows and
     * a failed node cannot be re-armed.
     */
    public armPilotMigration(input: {
        nodeId: number;
        now: number;
        expiresAt: number;
        authorizedBy: string;
        attestation: string;
        windowSeconds: number;
        sourceGeneration: string;
        secretFingerprint: string | null;
    }): boolean {
        const result = this.db.prepare(
            `INSERT INTO pilot_migrations (
                node_id, state, armed_at, expires_at, authorized_by, attestation,
                window_seconds, source_generation, secret_fingerprint, updated_at
             ) VALUES (?, 'armed', ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(node_id) DO NOTHING`
        ).run(
            input.nodeId,
            input.now,
            input.expiresAt,
            input.authorizedBy,
            input.attestation,
            input.windowSeconds,
            input.sourceGeneration,
            input.secretFingerprint,
            input.now,
        );
        return result.changes === 1;
    }

    /**
     * Take exactly one legacy handshake for an armed node and write the new
     * generation in the same transaction. The conditional update is the claim:
     * a second concurrent handshake, or one after the window closed, changes
     * nothing.
     */
    public claimPilotMigrationAcceptance(input: {
        nodeId: number;
        now: number;
        legacyFingerprint: string;
        legacyIat: number;
        acceptedPeer: string | null;
        acceptedAgentVersion: string | null;
        newGeneration: string;
        newGenerationPrefix: string;
        newExpiresAt: number;
    }): boolean {
        return this.db.transaction(() => {
            const result = this.db.prepare(
                `UPDATE pilot_migrations SET
                    state = 'accepted',
                    accepted_at = ?,
                    legacy_fingerprint = ?,
                    legacy_iat = ?,
                    accepted_peer = ?,
                    accepted_agent_version = ?,
                    new_generation = ?,
                    new_generation_prefix = ?,
                    updated_at = ?
                 WHERE node_id = ? AND state = 'armed' AND expires_at > ?`
            ).run(
                input.now,
                input.legacyFingerprint,
                input.legacyIat,
                input.acceptedPeer,
                input.acceptedAgentVersion,
                input.newGeneration,
                input.newGenerationPrefix,
                input.now,
                input.nodeId,
                input.now,
            );
            if (result.changes !== 1) return false;
            this.replacePilotEnrollmentGeneration(input.nodeId, input.newGeneration, input.newExpiresAt, input.now);
            // The assigned credential is not verified until the agent
            // reconnects with it; the fleet view must read pending in between.
            this.db.prepare('UPDATE nodes SET pilot_reenrollment_requested_at = ? WHERE id = ?').run(input.now, input.nodeId);
            return true;
        })();
    }

    /** Move an accepted row to the terminal migrated state. Returns false when it was no longer accepted. */
    public markPilotMigrationVerified(nodeId: number, input: {
        now: number;
        peer: string | null;
        agentVersion: string | null;
    }): boolean {
        const result = this.db.prepare(
            `UPDATE pilot_migrations SET
                state = 'verified',
                verified_at = ?,
                verified_peer = ?,
                verified_agent_version = ?,
                updated_at = ?
             WHERE node_id = ? AND state = 'accepted'`
        ).run(input.now, input.peer, input.agentVersion, input.now, nodeId);
        return result.changes === 1;
    }

    /**
     * Record a reconnect with the minted credential after the window already
     * failed. The terminal failed row stays failed; the late exercise is kept
     * visible beside it and written once.
     */
    public markPilotMigrationLateVerified(nodeId: number, input: {
        now: number;
        peer: string | null;
        agentVersion: string | null;
    }): boolean {
        const result = this.db.prepare(
            `UPDATE pilot_migrations SET
                late_verified_at = ?,
                late_verified_peer = ?,
                late_verified_agent_version = ?,
                updated_at = ?
             WHERE node_id = ? AND state = 'failed' AND late_verified_at IS NULL`
        ).run(input.now, input.peer, input.agentVersion, input.now, nodeId);
        return result.changes === 1;
    }

    /**
     * Move an armed or accepted row to the terminal failed state. A failed row
     * never returns to armed. `raceSignal` names a replacement that happened
     * while the window was open and is kept beside the failure reason.
     */
    public failPilotMigration(nodeId: number, input: {
        now: number;
        reason: string;
        raceSignal?: string | null;
    }): boolean {
        const result = this.db.prepare(
            `UPDATE pilot_migrations SET
                state = 'failed',
                failed_at = ?,
                failure_reason = ?,
                race_signal = COALESCE(?, race_signal),
                updated_at = ?
             WHERE node_id = ? AND state IN ('armed', 'accepted')`
        ).run(input.now, input.reason, input.raceSignal ?? null, input.now, nodeId);
        return result.changes === 1;
    }

    public insertPilotMigrationEvent(event: {
        nodeId: number;
        at: number;
        actor: string;
        action: PilotMigrationAction;
        legacyFingerprint?: string | null;
        generationPrefix?: string | null;
        peerAddress?: string | null;
        agentVersion?: string | null;
        detail?: string | null;
    }): void {
        this.db.prepare(
            `INSERT INTO pilot_migration_events (
                node_id, at, actor, action, legacy_fingerprint, generation_prefix,
                peer_address, agent_version, detail
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            event.nodeId,
            event.at,
            event.actor,
            event.action,
            event.legacyFingerprint ?? null,
            event.generationPrefix ?? null,
            event.peerAddress ?? null,
            event.agentVersion ?? null,
            event.detail ?? null,
        );
    }

    public listPilotMigrationEvents(nodeId: number, limit = 50): PilotMigrationEvent[] {
        return this.db.prepare(
            'SELECT * FROM pilot_migration_events WHERE node_id = ? ORDER BY at DESC, id DESC LIMIT ?'
        ).all(nodeId, limit) as PilotMigrationEvent[];
    }

    /** The newest refused attempt for a node, used to bound the refused-attempt record. */
    public lastPilotMigrationRefusedAt(nodeId: number): number | null {
        const row = this.db.prepare(
            "SELECT MAX(at) AS at FROM pilot_migration_events WHERE node_id = ? AND action = 'refused'"
        ).get(nodeId) as { at: number | null } | undefined;
        return row?.at ?? null;
    }


    // --- Node bootstrap trust pins ---

    // The host column holds the lower-case spelling: DNS names are
    // case-insensitive, so one server must never hold two pins. The accessors
    // fold their input so a caller cannot reach a case variant of a pin.

    public getNodeBootstrapTrust(host: string, port: number): NodeBootstrapTrust | undefined {
        return this.db.prepare(
            'SELECT host, port, fingerprint, algorithm, approved_by, approved_at, last_seen_at FROM node_bootstrap_trust WHERE host = ? AND port = ?'
        ).get(host.toLowerCase(), port) as NodeBootstrapTrust | undefined;
    }

    /**
     * Fold pins stored under a mixed-case host into the lower-case row. Spellings
     * that hold the same key merge into the oldest approval. Spellings that hold
     * different keys cannot be ranked: the later pin never went through a
     * changed-key confirmation, and a replacement resets the approval time, so
     * neither "oldest" nor "newest" is known to be the key the operator last
     * chose. Neither is trusted: the host is dropped, and the next preflight
     * asks for a fresh trust decision. Every dropped key is logged and audited
     * with who approved it and when; the audit row is written in the same
     * transaction as the drop, so neither can be lost without the other.
     * Idempotent.
     */
    private migrateNodeBootstrapTrustHostCase(): void {
        const rows = this.db.prepare(
            `SELECT host, port, fingerprint, algorithm, approved_by, approved_at, last_seen_at FROM node_bootstrap_trust
             ORDER BY approved_at ASC, (host = lower(host)) DESC, last_seen_at DESC, host`
        ).all() as NodeBootstrapTrust[];
        if (!rows.some((row) => row.host !== row.host.toLowerCase())) return;
        const remove = this.db.prepare('DELETE FROM node_bootstrap_trust WHERE host = ? AND port = ?');
        const insert = this.db.prepare(
            `INSERT INTO node_bootstrap_trust (host, port, fingerprint, algorithm, approved_by, approved_at, last_seen_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
        );
        const audit = this.db.prepare(
            `INSERT INTO audit_log (timestamp, username, method, path, status_code, node_id, ip_address, summary)
             VALUES (?, 'system', 'MIGRATION', 'node_bootstrap_trust', 409, NULL, 'local', ?)`
        );
        const conflicts: Array<{ key: string; dropped: string }> = [];
        this.db.transaction(() => {
            const groups = new Map<string, NodeBootstrapTrust[]>();
            for (const row of rows) {
                const key = `${row.host.toLowerCase()}:${row.port}`;
                const group = groups.get(key);
                if (group) group.push(row);
                else groups.set(key, [row]);
            }
            for (const row of rows) remove.run(row.host, row.port);
            for (const [key, group] of groups) {
                if (new Set(group.map((row) => row.fingerprint)).size > 1) {
                    const dropped = group
                        .map((row) => `${sanitizeForLog(row.fingerprint)} (approved by ${sanitizeForLog(row.approved_by)} at ${Number.isFinite(new Date(row.approved_at).getTime()) ? new Date(row.approved_at).toISOString() : row.approved_at})`)
                        .join(', ');
                    audit.run(Date.now(), `bootstrap.trust.conflict: host=${sanitizeForLog(key)} dropped=${dropped}`);
                    conflicts.push({ key, dropped });
                    continue;
                }
                const oldest = group[0];
                const lastSeen = Math.max(...group.map((row) => row.last_seen_at));
                insert.run(oldest.host.toLowerCase(), oldest.port, oldest.fingerprint, oldest.algorithm, oldest.approved_by, oldest.approved_at, lastSeen);
            }
        })();
        for (const conflict of conflicts) {
            console.warn(`[Bootstrap] Conflicting host key pins for ${sanitizeForLog(conflict.key)}: dropped ${conflict.dropped}. The next preflight asks for a fresh trust decision.`);
        }
    }

    public upsertNodeBootstrapTrust(record: NodeBootstrapTrust): void {
        this.db.prepare(
            `INSERT INTO node_bootstrap_trust (host, port, fingerprint, algorithm, approved_by, approved_at, last_seen_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(host, port) DO UPDATE SET
                fingerprint = excluded.fingerprint,
                algorithm = excluded.algorithm,
                approved_by = excluded.approved_by,
                approved_at = excluded.approved_at,
                last_seen_at = excluded.last_seen_at`
        ).run(
            record.host.toLowerCase(),
            record.port,
            record.fingerprint,
            record.algorithm,
            record.approved_by,
            record.approved_at,
            record.last_seen_at,
        );
    }

    // --- Node bootstrap operations ---

    /** Operations kept for history; older inactive rows are pruned on insert. */
    public static readonly BOOTSTRAP_OPERATION_HISTORY = 50;
    /** Events kept per operation; older rows are pruned on insert. */
    public static readonly BOOTSTRAP_EVENTS_PER_OPERATION = 300;

    /**
     * Insert a new operation holding the per-target lock. Throws
     * `BOOTSTRAP_LOCK_HELD` when another active operation holds the same
     * target or host key; the partial unique indexes make the check atomic.
     */
    public insertNodeBootstrapOperation(op: NodeBootstrapOperation): void {
        const columns = BOOTSTRAP_OPERATION_COLUMNS;
        const insert = this.db.prepare(
            `INSERT INTO node_bootstrap_operations (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
        );
        try {
            this.db.transaction(() => {
                insert.run(...columns.map((column) => op[column]));
                // Only finished runs are trimmed, newest kept, read through the finished index: the holds are never read.
                const pruned = this.db.prepare(
                    `DELETE FROM node_bootstrap_operations WHERE active = 0 AND id NOT IN (
                        SELECT id FROM node_bootstrap_operations WHERE active = 0 ORDER BY created_at DESC, id DESC LIMIT ?
                    ) RETURNING id`
                ).all(DatabaseService.BOOTSTRAP_OPERATION_HISTORY) as Array<{ id: string }>;
                // The events of the runs just pruned also cascade; they are removed here as well, by the operation index.
                const dropEvents = this.db.prepare('DELETE FROM node_bootstrap_events WHERE operation_id = ?');
                for (const { id } of pruned) dropEvents.run(id);
            })();
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : '';
            if (message.includes('UNIQUE constraint failed')) {
                throw Object.assign(new Error('Another bootstrap operation holds this target.'), { code: 'BOOTSTRAP_LOCK_HELD' });
            }
            throw error;
        }
    }

    public getNodeBootstrapOperation(id: string): NodeBootstrapOperation | undefined {
        return this.db.prepare('SELECT * FROM node_bootstrap_operations WHERE id = ?').get(id) as NodeBootstrapOperation | undefined;
    }

    /** The active operation holding a target or host key, if any. */
    public getActiveNodeBootstrapOperation(targetKey: string, fingerprint: string | null): NodeBootstrapOperation | undefined {
        return this.db.prepare(
            'SELECT * FROM node_bootstrap_operations WHERE active = 1 AND (target_key = ? OR host_key_fingerprint = ?) ORDER BY created_at DESC LIMIT 1'
        ).get(targetKey, fingerprint ?? '') as NodeBootstrapOperation | undefined;
    }

    /**
     * One page of the operations that still hold their server, newest first,
     * after the row named by `after` (a keyset on creation time and id, so a
     * row that changes state or is released while an operator pages through
     * never shifts the rows still to come). Every hold is reachable by paging;
     * none is skipped.
     */
    public listActiveNodeBootstrapOperations(limit: number, after: { createdAt: number; id: string } | null = null): NodeBootstrapOperation[] {
        if (after === null) {
            return this.db.prepare(
                'SELECT * FROM node_bootstrap_operations WHERE active = 1 ORDER BY created_at DESC, id DESC LIMIT ?'
            ).all(limit) as NodeBootstrapOperation[];
        }
        // A row-value comparison, so the index is searched for the cursor instead of read from its newest end up to it.
        return this.db.prepare(
            `SELECT * FROM node_bootstrap_operations
             WHERE active = 1 AND (created_at, id) < (?, ?)
             ORDER BY created_at DESC, id DESC LIMIT ?`
        ).all(after.createdAt, after.id, limit) as NodeBootstrapOperation[];
    }

    /**
     * The latest operations that no longer hold their server, without those
     * whose node was deleted: a finished run has nothing left to follow, retry,
     * release or verify once its node is gone. A run that never registered a
     * node (`node_id` is null) stays. The record itself is kept, and is still
     * read by id. The filter runs before the limit, so hidden runs never take
     * a place from a run that is shown. Node ids are never reused.
     */
    public listFinishedNodeBootstrapOperations(limit: number): NodeBootstrapOperation[] {
        return this.db.prepare(
            `SELECT * FROM node_bootstrap_operations
             WHERE active = 0 AND (node_id IS NULL OR node_id IN (SELECT id FROM nodes))
             ORDER BY created_at DESC, id DESC LIMIT ?`
        ).all(limit) as NodeBootstrapOperation[];
    }

    public listNodeBootstrapOperationsInStates(states: readonly NodeBootstrapOperationState[]): NodeBootstrapOperation[] {
        if (states.length === 0) return [];
        return this.db.prepare(
            `SELECT * FROM node_bootstrap_operations WHERE state IN (${states.map(() => '?').join(', ')})`
        ).all(...states) as NodeBootstrapOperation[];
    }

    public updateNodeBootstrapOperation(id: string, updates: NodeBootstrapOperationProgress, now: number): void {
        const { assignments, values } = bootstrapAssignments(updates);
        assignments.push('updated_at = ?');
        this.db.prepare(
            `UPDATE node_bootstrap_operations SET ${assignments.join(', ')} WHERE id = ?`
        ).run(...values, now, id);
    }

    /**
     * Compare-and-set the lifecycle state. Returns false when the row is no
     * longer in one of `from`, so two writers can never both win a transition.
     */
    public transitionNodeBootstrapOperation(
        id: string,
        from: readonly NodeBootstrapOperationState[],
        updates: NodeBootstrapOperationTransition,
        now: number,
        options: { stillActive?: boolean } = {},
    ): boolean {
        const { assignments, values } = bootstrapAssignments(updates);
        assignments.push('updated_at = ?');
        // `stillActive` keeps a release that lands first from being undone: the row is only moved while it still holds its server.
        const result = this.db.prepare(
            `UPDATE node_bootstrap_operations SET ${assignments.join(', ')} WHERE id = ? AND state IN (${from.map(() => '?').join(', ')})${options.stillActive ? ' AND active = 1' : ''}`
        ).run(...values, now, id, ...from);
        return result.changes === 1;
    }

    public appendNodeBootstrapEvent(event: Omit<NodeBootstrapEvent, 'id'>): void {
        this.db.transaction(() => {
            this.db.prepare(
                `INSERT INTO node_bootstrap_events (operation_id, attempt, at, stage, step, status, message, detail)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(event.operation_id, event.attempt, event.at, event.stage, event.step, event.status, event.message, event.detail);
            this.db.prepare(
                `DELETE FROM node_bootstrap_events WHERE operation_id = ? AND id NOT IN (
                    SELECT id FROM node_bootstrap_events WHERE operation_id = ? ORDER BY id DESC LIMIT ?
                )`
            ).run(event.operation_id, event.operation_id, DatabaseService.BOOTSTRAP_EVENTS_PER_OPERATION);
        })();
    }

    /** Record a bootstrapped node as provisional, keeping the operation that registered it. Resets any earlier verdict. */
    public markNodeReadinessProvisional(nodeId: number, operationId: string, hubUrl: string, now: number): void {
        this.db.prepare(
            `INSERT INTO node_readiness (node_id, operation_id, hub_url, state, gates_json, verdict, agent_version, checked_at, updated_at)
             VALUES (?, ?, ?, 'provisional', NULL, NULL, NULL, NULL, ?)
             ON CONFLICT(node_id) DO UPDATE SET operation_id = excluded.operation_id, hub_url = excluded.hub_url, state = 'provisional',
               gates_json = NULL, verdict = NULL, agent_version = NULL, checked_at = NULL, updated_at = excluded.updated_at`
        ).run(nodeId, operationId, hubUrl, now);
    }

    public getNodeReadiness(nodeId: number): NodeReadinessRow | undefined {
        return this.db.prepare('SELECT * FROM node_readiness WHERE node_id = ?').get(nodeId) as NodeReadinessRow | undefined;
    }

    /** Every readiness row; one per bootstrapped node, so bounded by the node table. */
    public listNodeReadiness(): NodeReadinessRow[] {
        return this.db.prepare('SELECT * FROM node_readiness').all() as NodeReadinessRow[];
    }

    /**
     * Start a check for the run `operationId` that enrolled the node. False when
     * the row is gone or another run enrolled the node since.
     */
    public markNodeReadinessVerifying(nodeId: number, operationId: string | null, now: number): boolean {
        return this.db.prepare('UPDATE node_readiness SET state = \'verifying\', updated_at = ? WHERE node_id = ? AND operation_id IS ?')
            .run(now, nodeId, operationId).changes > 0;
    }

    /**
     * A node whose tunnel dropped is no longer known to be ready: a `ready` row
     * goes back to provisional, and so does a check in flight, whose answer then
     * no longer lands. A `not_ready` row keeps its reasons. The next tunnel-up
     * checks it again.
     */
    public demoteNodeReadinessOnDisconnect(nodeId: number, now: number): boolean {
        return this.db.prepare('UPDATE node_readiness SET state = \'provisional\', updated_at = ? WHERE node_id = ? AND state IN (\'ready\', \'verifying\')')
            .run(now, nodeId).changes > 0;
    }

    /** At startup no tunnel is up yet, so no node is known to be ready until its Pilot reconnects and passes again. */
    public demoteReadyNodeReadiness(now: number): number {
        return this.db.prepare('UPDATE node_readiness SET state = \'provisional\', updated_at = ? WHERE state = \'ready\'').run(now).changes;
    }

    /**
     * Store the verdict of a check started by `markNodeReadinessVerifying`. Only
     * lands while the row is still that check's: still `verifying` (a retry's new
     * enrollment, which keeps the run id, or a dropped tunnel resets it to
     * provisional), for the same run (another run may have enrolled the node),
     * and not removed. A late answer therefore never overwrites a newer state.
     */
    public recordNodeReadinessResult(
        nodeId: number,
        operationId: string | null,
        result: { state: 'ready' | 'not_ready'; gatesJson: string; agentVersion: string | null; checkedAt: number },
    ): boolean {
        return this.db.prepare(
            `UPDATE node_readiness SET state = ?, verdict = ?, gates_json = ?, agent_version = ?, checked_at = ?, updated_at = ?
             WHERE node_id = ? AND operation_id IS ? AND state = 'verifying'`
        ).run(result.state, result.state, result.gatesJson, result.agentVersion, result.checkedAt, result.checkedAt, nodeId, operationId).changes > 0;
    }

    /** Just the state of a bootstrap operation, for the node list (the full row carries the plan). */
    public getNodeBootstrapOperationState(id: string): NodeBootstrapOperationState | undefined {
        const row = this.db.prepare('SELECT state FROM node_bootstrap_operations WHERE id = ?').get(id) as { state: NodeBootstrapOperationState } | undefined;
        return row?.state;
    }

    public listNodeBootstrapEvents(operationId: string): NodeBootstrapEvent[] {
        return this.db.prepare(
            'SELECT * FROM node_bootstrap_events WHERE operation_id = ? ORDER BY id ASC'
        ).all(operationId) as NodeBootstrapEvent[];
    }

    public deletePilotEnrollment(nodeId: number): void {
        this.db.prepare('DELETE FROM pilot_enrollments WHERE node_id = ?').run(nodeId);
    }

    /**
     * One-time consume for a console_session JWT id. Inserts the jti on first
     * use; returns false when the jti was already recorded (replay).
     */
    public consumeConsoleSessionJti(jti: string, expiresAtMs: number): boolean {
        const now = Date.now();
        return this.db.transaction(() => {
            this.db.prepare('DELETE FROM console_session_jtis WHERE expires_at < ?').run(now);
            const result = this.db.prepare(
                'INSERT OR IGNORE INTO console_session_jtis (jti, used_at, expires_at) VALUES (?, ?, ?)',
            ).run(jti, now, expiresAtMs);
            return result.changes > 0;
        })();
    }

    // --- Stack Update Status ---

    /**
     * `services` is omitted by legacy (non-service-aware) callers; omitting it
     * leaves the stack's existing services_json untouched (COALESCE against the
     * current row) rather than erasing a per-service breakdown that a model-aware
     * caller persisted on a previous check.
     *
     * `unattendedPolicy` has the same split: omitted (`undefined`) means this
     * check could not evaluate the label, so the row keeps the last decision a
     * check that could read it recorded; `null` explicitly clears it.
     */
    public upsertStackUpdateStatus(
        nodeId: number,
        stackName: string,
        hasUpdate: boolean,
        checkedAt: number,
        checkStatus: StackCheckStatus = 'ok',
        lastError: string | null = null,
        services?: StackServiceStatus[],
        generation = 0,
        unattendedPolicy?: StackUpdateUnattendedPolicy | null,
    ): void {
        const servicesJson = services !== undefined ? stringifyServicesJson(services, generation) : null;
        const evaluatedPolicy = unattendedPolicy !== undefined;
        this.db.prepare(
            `INSERT INTO stack_update_status (node_id, stack_name, has_update, check_status, last_error, checked_at, services_json, unattended_policy_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(node_id, stack_name) DO UPDATE SET
               has_update = excluded.has_update,
               check_status = excluded.check_status,
               last_error = excluded.last_error,
               checked_at = excluded.checked_at,
               services_json = COALESCE(excluded.services_json, stack_update_status.services_json),
               unattended_policy_json = CASE WHEN ? THEN excluded.unattended_policy_json
                 ELSE stack_update_status.unattended_policy_json END`
        ).run(
            nodeId, stackName, hasUpdate ? 1 : 0, checkStatus, lastError, checkedAt, servicesJson,
            unattendedPolicy ? JSON.stringify(unattendedPolicy) : null,
            evaluatedPolicy ? 1 : 0,
        );
    }

    /**
     * Record a fully-failed check (no checkable image could be reached) without
     * touching has_update, so a transient registry outage cannot erase a real
     * update or flap the notification state. On an existing row it updates only
     * check_status / last_error / checked_at, leaving has_update intact; a
     * first-ever failed check inserts a row with has_update = 0 so the stack
     * still appears with its failure reason.
     *
     * `unattendedPolicy` follows the same rule as the upsert: omitted means the
     * check could not evaluate the label and the row keeps the last decision;
     * a value records the decision this check observed.
     */
    public recordStackCheckFailure(
        nodeId: number,
        stackName: string,
        lastError: string,
        checkedAt: number,
        services?: StackServiceStatus[],
        generation = 0,
        unattendedPolicy?: StackUpdateUnattendedPolicy,
    ): void {
        const servicesJson = services !== undefined ? stringifyServicesJson(services, generation) : null;
        const evaluatedPolicy = unattendedPolicy !== undefined;
        this.db.prepare(
            `INSERT INTO stack_update_status (node_id, stack_name, has_update, check_status, last_error, checked_at, services_json, unattended_policy_json)
             VALUES (?, ?, 0, 'failed', ?, ?, ?, ?)
             ON CONFLICT(node_id, stack_name) DO UPDATE SET
               check_status = 'failed',
               last_error = excluded.last_error,
               checked_at = excluded.checked_at,
               services_json = COALESCE(excluded.services_json, stack_update_status.services_json),
               unattended_policy_json = CASE WHEN ? THEN excluded.unattended_policy_json
                 ELSE stack_update_status.unattended_policy_json END`
        ).run(
            nodeId, stackName, lastError, checkedAt, servicesJson,
            unattendedPolicy ? JSON.stringify(unattendedPolicy) : null,
            evaluatedPolicy ? 1 : 0,
        );
    }

    /**
     * Update only the recorded unattended decision, leaving every update-status
     * field and the write generation untouched. Used when a check observed that
     * the Compose model cannot render: the update result is unknown, but the
     * unattended decision is known to fail closed, and prior update evidence
     * must survive. No existing row means there is nothing to annotate.
     */
    public recordUnattendedPolicy(
        nodeId: number,
        stackName: string,
        unattendedPolicy: StackUpdateUnattendedPolicy,
    ): number {
        return this.db.prepare(
            `UPDATE stack_update_status SET unattended_policy_json = ?
             WHERE node_id = ? AND stack_name = ?`
        ).run(JSON.stringify(unattendedPolicy), nodeId, stackName).changes;
    }

    /**
     * Raw has_update map for scanner retention and notification transitions.
     * Ignores check_status: a partial/failed row with has_update=1 stays true
     * so ImageUpdateService can preserve sticky state across incomplete runs.
     * API/Fleet consumers that need "confirmed update" must use
     * getConfirmedStackUpdateStatus instead.
     */
    public getStackUpdateStatus(nodeId?: number): Record<string, boolean> {
        const rows = nodeId !== undefined
            ? this.db.prepare('SELECT stack_name, has_update FROM stack_update_status WHERE node_id = ?').all(nodeId) as Array<{ stack_name: string; has_update: number }>
            : this.db.prepare('SELECT stack_name, has_update FROM stack_update_status').all() as Array<{ stack_name: string; has_update: number }>;
        const result: Record<string, boolean> = {};
        for (const row of rows) {
            result[row.stack_name] = row.has_update === 1;
        }
        return result;
    }

    /**
     * Confirmed-update projection for GET /api/image-updates and Fleet local
     * aggregation. True when has_update=1 and either the latest check completed
     * successfully (check_status='ok'), or a partial check confirmed an update
     * on at least one service while another image result stayed incomplete.
     * Failed checks and partial rows with only retained prior evidence are false.
     */
    public getConfirmedStackUpdateStatus(nodeId?: number): Record<string, boolean> {
        const rows = nodeId !== undefined
            ? this.db.prepare(
                `SELECT stack_name, has_update, check_status, services_json FROM stack_update_status WHERE node_id = ?`
            ).all(nodeId) as Array<{ stack_name: string; has_update: number; check_status: string | null; services_json: string | null }>
            : this.db.prepare(
                `SELECT stack_name, has_update, check_status, services_json FROM stack_update_status`
            ).all() as Array<{ stack_name: string; has_update: number; check_status: string | null; services_json: string | null }>;
        const result: Record<string, boolean> = {};
        for (const row of rows) {
            // Null check_status is treated as ok (legacy rows).
            const status = row.check_status ?? 'ok';
            const confirmedThisScan = status === 'partial'
                && parseServicesJson(row.services_json).some(service => service.checkStatus === 'ok' && service.hasUpdate);
            result[row.stack_name] = row.has_update === 1 && (status === 'ok' || confirmedThisScan);
        }
        return result;
    }

    /**
     * Rich per-stack update status (hasUpdate + check outcome + reason) for the
     * sidebar/readiness UI. Confirmed boolean maps use getConfirmedStackUpdateStatus;
     * raw prior state for the scanner stays on getStackUpdateStatus.
     */
    public getStackUpdateDetail(nodeId: number): Record<string, StackUpdateDetail> {
        const rows = this.db.prepare(
            'SELECT stack_name, has_update, check_status, last_error, checked_at, services_json, unattended_policy_json FROM stack_update_status WHERE node_id = ?'
        ).all(nodeId) as Array<{ stack_name: string; has_update: number; check_status: string | null; last_error: string | null; checked_at: number; services_json: string | null; unattended_policy_json: string | null }>;
        const result: Record<string, StackUpdateDetail> = {};
        for (const row of rows) {
            const services = parseServicesJson(row.services_json)
                .map(service => ({ ...service, lastError: clientSafeLastError(service.lastError) }));
            const unattendedPolicy = parseUnattendedPolicyJson(row.unattended_policy_json);
            result[row.stack_name] = {
                hasUpdate: row.has_update === 1,
                checkStatus: (row.check_status === 'failed' || row.check_status === 'partial') ? row.check_status : 'ok',
                lastError: clientSafeLastError(row.last_error),
                checkedAt: row.checked_at,
                ...(services.length > 0 ? { services } : {}),
                ...(unattendedPolicy ? { unattendedPolicy } : {}),
            };
        }
        return result;
    }

    /**
     * Prior per-service breakdown for a single stack, used by ImageUpdateService
     * to look up each service's last-known hasUpdate before reducing a fresh
     * check (so a preserved value survives a partial/failed re-check). Corrupt
     * or missing JSON yields an empty list.
     */
    public getStackServicesJson(nodeId: number, stackName: string): StackServiceStatus[] {
        const row = this.db.prepare(
            'SELECT services_json FROM stack_update_status WHERE node_id = ? AND stack_name = ?'
        ).get(nodeId, stackName) as { services_json: string | null } | undefined;
        return parseServicesJson(row?.services_json);
    }

    /**
     * Scanner write generation stored with services_json for this stack.
     * Used by preview reconcile to skip clearing a row written after the
     * preview observation watermark. Returns 0 when missing or unreadable.
     */
    public getStackUpdateWriteGeneration(nodeId: number, stackName: string): number {
        const row = this.db.prepare(
            'SELECT services_json FROM stack_update_status WHERE node_id = ? AND stack_name = ?'
        ).get(nodeId, stackName) as { services_json: string | null } | undefined;
        return parseServicesJsonGeneration(row?.services_json);
    }

    /** Deletes the full update row (aggregate + services_json). Returns deleted row count. */
    public clearStackUpdateStatus(nodeId: number, stackName: string): number {
        const result = this.db.prepare('DELETE FROM stack_update_status WHERE node_id = ? AND stack_name = ?').run(nodeId, stackName);
        return result.changes;
    }

    /** Deletes every update row for a node. Returns deleted row count. */
    public clearAllStackUpdateStatus(nodeId: number): number {
        const result = this.db.prepare('DELETE FROM stack_update_status WHERE node_id = ?').run(nodeId);
        return result.changes;
    }

    // --- Stack Scan Attempts ---
    //
    // Tracks the latest post-deploy scan attempt per (nodeId, stackName) so
    // operators can see when a scan was skipped or failed without scrolling
    // logs. One row per stack; the table is overwritten on every attempt.

    public recordStackScanAttempt(
        nodeId: number,
        stackName: string,
        status: 'ok' | 'partial' | 'failed' | 'skipped',
        errorMessage: string | null,
    ): void {
        this.db.prepare(
            `INSERT INTO stack_scan_attempts (node_id, stack_name, status, attempted_at, error_message)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(node_id, stack_name) DO UPDATE SET
               status = excluded.status,
               attempted_at = excluded.attempted_at,
               error_message = excluded.error_message`
        ).run(nodeId, stackName, status, Date.now(), errorMessage);
    }

    public getStackScanAttempt(nodeId: number, stackName: string): {
        status: string;
        attempted_at: number;
        error_message: string | null;
    } | null {
        const row = this.db.prepare(
            'SELECT status, attempted_at, error_message FROM stack_scan_attempts WHERE node_id = ? AND stack_name = ?'
        ).get(nodeId, stackName) as { status: string; attempted_at: number; error_message: string | null } | undefined;
        return row ?? null;
    }

    public clearStackScanAttempts(nodeId: number, stackName: string): void {
        this.db.prepare('DELETE FROM stack_scan_attempts WHERE node_id = ? AND stack_name = ?').run(nodeId, stackName);
    }

    public getNodeUpdateSummary(): Array<{ node_id: number; stacks_with_updates: number }> {
        const rows = this.db.prepare(
            `SELECT node_id, check_status, services_json
             FROM stack_update_status
             WHERE has_update = 1`
        ).all() as Array<{ node_id: number; check_status: string | null; services_json: string | null }>;
        const counts = new Map<number, number>();
        for (const row of rows) {
            const status = row.check_status ?? 'ok';
            const confirmedThisScan = status === 'partial'
                && parseServicesJson(row.services_json).some(service => service.checkStatus === 'ok' && service.hasUpdate);
            if (status !== 'ok' && !confirmedThisScan) continue;
            counts.set(row.node_id, (counts.get(row.node_id) ?? 0) + 1);
        }
        return [...counts]
            .sort(([left], [right]) => left - right)
            .map(([node_id, stacks_with_updates]) => ({ node_id, stacks_with_updates }));
    }

    public getNodeSchedulingSummary(): Array<{
        node_id: number;
        active_tasks: number;
        auto_update_enabled: number;
        next_run_at: number | null;
    }> {
        return this.db.prepare(`
            SELECT
                node_id,
                COUNT(*) as active_tasks,
                MAX(CASE WHEN action = 'update' AND enabled = 1 THEN 1 ELSE 0 END) as auto_update_enabled,
                MIN(next_run_at) as next_run_at
            FROM scheduled_tasks
            WHERE enabled = 1 AND node_id IS NOT NULL
            GROUP BY node_id
        `).all() as Array<{ node_id: number; active_tasks: number; auto_update_enabled: number; next_run_at: number | null }>;
    }

    // --- Webhooks ---

    public getWebhooks(): Webhook[] {
        return this.db.prepare('SELECT * FROM webhooks ORDER BY created_at DESC').all().map((row: any) => ({
            ...row,
            node_id: Number(row.node_id ?? this.getDefaultNode()?.id ?? 1),
            secret: this.openStoredSecret(row.secret as string),
            enabled: row.enabled === 1,
        }));
    }

    public getWebhook(id: number): Webhook | undefined {
        const row = this.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as any;
        if (!row) return undefined;
        return {
            ...row,
            node_id: Number(row.node_id ?? this.getDefaultNode()?.id ?? 1),
            secret: this.openStoredSecret(row.secret as string),
            enabled: row.enabled === 1,
        };
    }

    public addWebhook(webhook: Omit<Webhook, 'id' | 'created_at' | 'updated_at'>): number {
        const now = Date.now();
        const result = this.db.prepare(
            'INSERT INTO webhooks (node_id, name, stack_name, action, secret, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(
            webhook.node_id,
            webhook.name,
            webhook.stack_name,
            webhook.action,
            this.sealStoredSecret(webhook.secret),
            webhook.enabled ? 1 : 0,
            now,
            now,
        );
        return result.lastInsertRowid as number;
    }

    public updateWebhook(id: number, updates: Partial<Pick<Webhook, 'node_id' | 'name' | 'stack_name' | 'action' | 'enabled'>>): void {
        const fields: string[] = [];
        const values: (string | number)[] = [];

        if (updates.node_id !== undefined) { fields.push('node_id = ?'); values.push(updates.node_id); }
        if (updates.name !== undefined) { fields.push('name = ?'); values.push(updates.name); }
        if (updates.stack_name !== undefined) { fields.push('stack_name = ?'); values.push(updates.stack_name); }
        if (updates.action !== undefined) { fields.push('action = ?'); values.push(updates.action); }
        if (updates.enabled !== undefined) { fields.push('enabled = ?'); values.push(updates.enabled ? 1 : 0); }

        if (fields.length === 0) return;

        fields.push('updated_at = ?');
        values.push(Date.now());
        values.push(id);
        this.db.prepare(`UPDATE webhooks SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    }

    public deleteWebhook(id: number): void {
        this.db.prepare('DELETE FROM webhooks WHERE id = ?').run(id);
    }

    // --- Webhook Executions ---

    public getWebhookExecutions(webhookId: number, limit = 20): WebhookExecution[] {
        return this.db.prepare(
            'SELECT * FROM webhook_executions WHERE webhook_id = ? ORDER BY executed_at DESC LIMIT ?'
        ).all(webhookId, limit) as WebhookExecution[];
    }

    public addWebhookExecution(execution: Omit<WebhookExecution, 'id'>): number {
        const result = this.db.prepare(
            'INSERT INTO webhook_executions (webhook_id, action, status, trigger_source, duration_ms, error, executed_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(execution.webhook_id, execution.action, execution.status, execution.trigger_source, execution.duration_ms, execution.error, execution.executed_at);

        // Keep only last 100 executions per webhook
        this.db.prepare(
            'DELETE FROM webhook_executions WHERE webhook_id = ? AND id NOT IN (SELECT id FROM webhook_executions WHERE webhook_id = ? ORDER BY executed_at DESC LIMIT 100)'
        ).run(execution.webhook_id, execution.webhook_id);

        return result.lastInsertRowid as number;
    }

    // --- Git provider webhook endpoints (node-local) ---

    public listGitProviderEndpoints(stackName: string): Array<{
        id: string;
        stack_name: string;
        provider: string;
        encrypted_secret: string;
        encrypted_secret_previous: string | null;
        previous_secret_expires_at: number | null;
        enabled: number;
        event_scope: string;
        created_at: number;
        updated_at: number;
    }> {
        return this.db.prepare(
            'SELECT * FROM git_provider_endpoints WHERE stack_name = ? ORDER BY created_at ASC',
        ).all(stackName) as Array<{
            id: string;
            stack_name: string;
            provider: string;
            encrypted_secret: string;
            encrypted_secret_previous: string | null;
            previous_secret_expires_at: number | null;
            enabled: number;
            event_scope: string;
            created_at: number;
            updated_at: number;
        }>;
    }

    public getGitProviderEndpoint(id: string): {
        id: string;
        stack_name: string;
        provider: string;
        encrypted_secret: string;
        encrypted_secret_previous: string | null;
        previous_secret_expires_at: number | null;
        enabled: number;
        event_scope: string;
        created_at: number;
        updated_at: number;
    } | undefined {
        return this.db.prepare('SELECT * FROM git_provider_endpoints WHERE id = ?').get(id) as {
            id: string;
            stack_name: string;
            provider: string;
            encrypted_secret: string;
            encrypted_secret_previous: string | null;
            previous_secret_expires_at: number | null;
            enabled: number;
            event_scope: string;
            created_at: number;
            updated_at: number;
        } | undefined;
    }

    public insertGitProviderEndpoint(row: {
        id: string;
        stack_name: string;
        provider: string;
        encrypted_secret: string;
        event_scope: string;
    }): void {
        const now = Date.now();
        this.db.prepare(
            `INSERT INTO git_provider_endpoints (
              id, stack_name, provider, encrypted_secret, enabled, event_scope, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
        ).run(row.id, row.stack_name, row.provider, row.encrypted_secret, row.event_scope, now, now);
    }

    public updateGitProviderEndpoint(
        id: string,
        updates: Partial<{
            enabled: number;
            event_scope: string;
            encrypted_secret: string;
            encrypted_secret_previous: string | null;
            previous_secret_expires_at: number | null;
        }>,
    ): void {
        const fields: string[] = [];
        const values: Array<string | number | null> = [];
        if (updates.enabled !== undefined) { fields.push('enabled = ?'); values.push(updates.enabled); }
        if (updates.event_scope !== undefined) { fields.push('event_scope = ?'); values.push(updates.event_scope); }
        if (updates.encrypted_secret !== undefined) { fields.push('encrypted_secret = ?'); values.push(updates.encrypted_secret); }
        if (updates.encrypted_secret_previous !== undefined) { fields.push('encrypted_secret_previous = ?'); values.push(updates.encrypted_secret_previous); }
        if (updates.previous_secret_expires_at !== undefined) { fields.push('previous_secret_expires_at = ?'); values.push(updates.previous_secret_expires_at); }
        if (fields.length === 0) return;
        fields.push('updated_at = ?');
        values.push(Date.now());
        values.push(id);
        this.db.prepare(`UPDATE git_provider_endpoints SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    }

    public deleteGitProviderEndpoint(id: string): void {
        this.db.transaction(() => {
            this.db.prepare('DELETE FROM git_provider_deliveries WHERE endpoint_id = ?').run(id);
            this.db.prepare('DELETE FROM git_provider_endpoints WHERE id = ?').run(id);
        })();
    }

    public deleteGitProviderEndpointsForStack(stackName: string): number {
        return this.db.transaction(() => {
            this.db.prepare(
                'DELETE FROM git_provider_deliveries WHERE endpoint_id IN (SELECT id FROM git_provider_endpoints WHERE stack_name = ?)',
            ).run(stackName);
            const result = this.db.prepare('DELETE FROM git_provider_endpoints WHERE stack_name = ?').run(stackName);
            return result.changes;
        })();
    }

    public upsertGitProviderDelivery(args: {
        endpointId: string;
        deliveryId: string;
        state: string;
        eventType?: string | null;
        eventAction?: string | null;
        ref?: string | null;
        candidateSha?: string | null;
        outcomeClass?: string | null;
    }): {
        id: number;
        endpoint_id: string;
        delivery_id: string;
        state: string;
        event_type: string | null;
        event_action: string | null;
        ref: string | null;
        candidate_sha: string | null;
        outcome_class: string | null;
        received_at: number;
        updated_at: number;
    } {
        const now = Date.now();
        const existing = this.getGitProviderDelivery(args.endpointId, args.deliveryId);
        if (existing) {
            this.db.prepare(
                `UPDATE git_provider_deliveries SET
                  state = ?, event_type = COALESCE(?, event_type), event_action = COALESCE(?, event_action),
                  ref = COALESCE(?, ref), candidate_sha = COALESCE(?, candidate_sha),
                  outcome_class = COALESCE(?, outcome_class), updated_at = ?
                 WHERE id = ?`,
            ).run(
                args.state,
                args.eventType ?? null,
                args.eventAction ?? null,
                args.ref ?? null,
                args.candidateSha ?? null,
                args.outcomeClass ?? null,
                now,
                existing.id,
            );
            const row = this.db.prepare('SELECT * FROM git_provider_deliveries WHERE id = ?').get(existing.id);
            return row as {
                id: number;
                endpoint_id: string;
                delivery_id: string;
                state: string;
                event_type: string | null;
                event_action: string | null;
                ref: string | null;
                candidate_sha: string | null;
                outcome_class: string | null;
                received_at: number;
                updated_at: number;
            };
        }
        const result = this.db.prepare(
            `INSERT INTO git_provider_deliveries (
              endpoint_id, delivery_id, state, event_type, event_action, ref, candidate_sha, outcome_class, received_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
            args.endpointId,
            args.deliveryId,
            args.state,
            args.eventType ?? null,
            args.eventAction ?? null,
            args.ref ?? null,
            args.candidateSha ?? null,
            args.outcomeClass ?? null,
            now,
            now,
        );
        const row = this.db.prepare('SELECT * FROM git_provider_deliveries WHERE id = ?').get(result.lastInsertRowid);
        return row as {
            id: number;
            endpoint_id: string;
            delivery_id: string;
            state: string;
            event_type: string | null;
            event_action: string | null;
            ref: string | null;
            candidate_sha: string | null;
            outcome_class: string | null;
            received_at: number;
            updated_at: number;
        };
    }

    public getGitProviderDelivery(endpointId: string, deliveryId: string): {
        id: number;
        endpoint_id: string;
        delivery_id: string;
        state: string;
        event_type: string | null;
        event_action: string | null;
        ref: string | null;
        candidate_sha: string | null;
        outcome_class: string | null;
        received_at: number;
        updated_at: number;
    } | undefined {
        return this.db.prepare('SELECT * FROM git_provider_deliveries WHERE endpoint_id = ? AND delivery_id = ?')
            .get(endpointId, deliveryId) as {
            id: number;
            endpoint_id: string;
            delivery_id: string;
            state: string;
            event_type: string | null;
            event_action: string | null;
            ref: string | null;
            candidate_sha: string | null;
            outcome_class: string | null;
            received_at: number;
            updated_at: number;
        } | undefined;
    }

    public listGitProviderDeliveries(endpointId: string, limit = 20): Array<{
        id: number;
        endpoint_id: string;
        delivery_id: string;
        state: string;
        event_type: string | null;
        event_action: string | null;
        ref: string | null;
        candidate_sha: string | null;
        outcome_class: string | null;
        received_at: number;
        updated_at: number;
    }> {
        return this.db.prepare(
            'SELECT * FROM git_provider_deliveries WHERE endpoint_id = ? ORDER BY received_at DESC LIMIT ?',
        ).all(endpointId, limit) as Array<{
            id: number;
            endpoint_id: string;
            delivery_id: string;
            state: string;
            event_type: string | null;
            event_action: string | null;
            ref: string | null;
            candidate_sha: string | null;
            outcome_class: string | null;
            received_at: number;
            updated_at: number;
        }>;
    }

    public pruneGitProviderDeliveries(endpointId: string, keep: number): void {
        this.db.prepare(
            `DELETE FROM git_provider_deliveries WHERE endpoint_id = ? AND id NOT IN (
              SELECT id FROM git_provider_deliveries WHERE endpoint_id = ? ORDER BY received_at DESC LIMIT ?
            )`,
        ).run(endpointId, endpointId, keep);
    }

    // --- Users ---

    public getUsers(): Omit<User, 'password_hash'>[] {
        return this.db.prepare('SELECT id, username, role, auth_provider, provider_id, email, created_at, updated_at FROM users ORDER BY created_at ASC').all() as Omit<User, 'password_hash'>[];
    }

    public getUser(id: number): User | undefined {
        return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as User | undefined;
    }

    public getUserByUsername(username: string): User | undefined {
        return this.db.prepare('SELECT * FROM users WHERE username = ?').get(username) as User | undefined;
    }

    public getUserById(id: number): User | undefined {
        return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as User | undefined;
    }

    public getUserByProviderIdentity(authProvider: string, providerId: string): User | undefined {
        return this.db.prepare('SELECT * FROM users WHERE auth_provider = ? AND provider_id = ?').get(authProvider, providerId) as User | undefined;
    }

    public addUser(user: { username: string; password_hash: string; role: UserRole; auth_provider?: AuthProvider; provider_id?: string | null; email?: string | null }): number {
        const now = Date.now();
        const result = this.db.prepare(
            'INSERT INTO users (username, password_hash, role, auth_provider, provider_id, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(user.username, user.password_hash, user.role, user.auth_provider ?? 'local', user.provider_id ?? null, user.email ?? null, now, now);
        return result.lastInsertRowid as number;
    }

    public updateUser(id: number, updates: Partial<{ username: string; password_hash: string; role: string; email: string }>): void {
        const fields: string[] = [];
        const values: (string | number)[] = [];

        if (updates.username !== undefined) { fields.push('username = ?'); values.push(updates.username); }
        if (updates.password_hash !== undefined) { fields.push('password_hash = ?'); values.push(updates.password_hash); }
        if (updates.role !== undefined) { fields.push('role = ?'); values.push(updates.role); }
        if (updates.email !== undefined) { fields.push('email = ?'); values.push(updates.email); }

        if (fields.length === 0) return;

        fields.push('updated_at = ?');
        values.push(Date.now());
        values.push(id);
        this.db.prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    }

    public deleteUser(id: number): void {
        // Every user-owned row is removed here, in the same transaction, so that
        // cleanup does not depend on the driver enforcing ON DELETE CASCADE.
        // Preference rows are removed entirely at account deletion; tombstones
        // are a per-domain, browser-facing semantic only. Scheduled tasks keep
        // creator_user_id: a task whose creator is gone must fail authorization,
        // and a null creator would run it unchecked.
        this.transaction(() => {
            this.deleteUserPreferenceDomains(id);
            this.deleteRoleAssignmentsByUser(id);
            this.db.prepare('DELETE FROM api_tokens WHERE user_id = ?').run(id);
            this.db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(id);
            this.db.prepare('DELETE FROM community_support_state WHERE user_id = ?').run(id);
            this.db.prepare('DELETE FROM community_support_actions WHERE user_id = ?').run(id);
            this.deleteUserMfa(id);
            this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
        });
    }

    /**
     * Atomically apply `updates` unless doing so would demote the last remaining
     * admin. Returns false (nothing written) when the change would leave zero
     * admins, true otherwise. The current-role read, the admin count, and the
     * write run in a single transaction so a concurrent demote or delete of the
     * other admin cannot race the count to zero.
     */
    public updateUserIfNotLastAdmin(id: number, updates: Partial<{ username: string; password_hash: string; role: string; email: string }>): boolean {
        return this.transaction(() => {
            if (updates.role !== undefined && updates.role !== 'admin') {
                const current = this.db.prepare('SELECT role FROM users WHERE id = ?').get(id) as { role: string } | undefined;
                if (current?.role === 'admin' && this.getAdminCount() <= 1) return false;
            }
            this.updateUser(id, updates);
            return true;
        });
    }

    /**
     * Atomically delete the user unless it is the last remaining admin. Returns
     * false (nothing deleted) in that case, true otherwise. Same single-
     * transaction guard as {@link updateUserIfNotLastAdmin}.
     */
    public deleteUserIfNotLastAdmin(id: number): boolean {
        return this.transaction(() => {
            const current = this.db.prepare('SELECT role FROM users WHERE id = ?').get(id) as { role: string } | undefined;
            if (current?.role === 'admin' && this.getAdminCount() <= 1) return false;
            this.deleteUser(id);
            return true;
        });
    }

    public getUserCount(): number {
        return (this.db.prepare('SELECT COUNT(*) as count FROM users').get() as { count: number })?.count || 0;
    }

    public getAdminCount(): number {
        return (this.db.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'admin'").get() as { count: number })?.count || 0;
    }

    public bumpTokenVersion(userId: number): void {
        this.db.prepare('UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE id = ?').run(Date.now(), userId);
    }

    /**
     * Invalidate every active session by bumping every user's token_version in
     * one statement. Returns the number of users affected. Used by the
     * emergency `clear-sessions` CLI when a stolen cookie or a wedged login
     * state needs a clean sign-out of every user on this node.
     */
    public bumpAllTokenVersions(): number {
        const result = this.db.prepare('UPDATE users SET token_version = token_version + 1, updated_at = ?').run(Date.now());
        return result.changes;
    }

    // --- User sessions ---

    /**
     * Record a new session (or pending two-factor challenge) and return the ids
     * of the user's sessions revoked to stay within `maxActive`. In the same
     * transaction, rows past their expiry are pruned for every user, and when
     * the user now holds more than `maxActive` active sessions the least
     * recently renewed ones are revoked. Pending challenges never count
     * toward the cap.
     */
    public createUserSession(session: {
        id: string;
        userId: number;
        kind: UserSessionKind;
        remember: boolean;
        expiresAt: number;
    }, maxActive: number): string[] {
        const now = Date.now();
        return this.db.transaction(() => {
            this.db.prepare('DELETE FROM user_sessions WHERE expires_at < ?').run(now);
            this.db.prepare(
                'INSERT INTO user_sessions (id, user_id, kind, remember, created_at, last_refreshed_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            ).run(session.id, session.userId, session.kind, session.remember ? 1 : 0, now, now, session.expiresAt);
            if (session.kind !== 'session') return [];
            const evicted = this.db.prepare(
                `SELECT id FROM user_sessions
                 WHERE user_id = ? AND kind = 'session' AND revoked_at IS NULL AND expires_at >= ?
                 ORDER BY last_refreshed_at DESC, created_at DESC
                 LIMIT -1 OFFSET ?`,
            ).all(session.userId, now, maxActive) as { id: string }[];
            const revoke = this.db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE id = ?');
            for (const row of evicted) revoke.run(now, row.id);
            return evicted.map((row) => row.id);
        })();
    }

    /** One primary-key lookup; the caller decides whether the row is usable. */
    public getUserSession(id: string): UserSession | undefined {
        return this.db.prepare('SELECT * FROM user_sessions WHERE id = ?').get(id) as UserSession | undefined;
    }

    /**
     * Push an active (not revoked, not expired) session's expiry forward, for a
     * sliding refresh or a reissue. Returns false when the session has ended.
     */
    public extendUserSession(id: string, expiresAt: number): boolean {
        const now = Date.now();
        return this.db.prepare(
            'UPDATE user_sessions SET expires_at = MAX(expires_at, ?), last_refreshed_at = ? WHERE id = ? AND revoked_at IS NULL AND expires_at >= ?',
        ).run(expiresAt, now, id, now).changes > 0;
    }

    /**
     * Revoke one session. Returns the row as it was before revocation when this
     * call ended it, or undefined when it was unknown or already revoked.
     */
    public revokeUserSession(id: string): UserSession | undefined {
        return this.db.transaction(() => {
            const row = this.getUserSession(id);
            if (!row || row.revoked_at !== null) return undefined;
            this.db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE id = ?').run(Date.now(), id);
            return row;
        })();
    }

    // --- User MFA ---

    public getUserMfa(userId: number): UserMfa | undefined {
        return this.db.prepare('SELECT * FROM user_mfa WHERE user_id = ?').get(userId) as UserMfa | undefined;
    }

    /** Count of users with a completed (enabled) two-factor enrolment. */
    public getMfaEnrolledCount(): number {
        return (this.db.prepare('SELECT COUNT(*) as count FROM user_mfa WHERE enabled = 1').get() as { count: number })?.count || 0;
    }

    /**
     * Create or merge a user_mfa row. Any field left undefined on the update
     * object is preserved. Boolean flags are normalized to 0/1.
     */
    public upsertUserMfa(userId: number, updates: UserMfaUpdate): void {
        const now = Date.now();
        const existing = this.getUserMfa(userId);

        if (!existing) {
            this.db.prepare(
                `INSERT INTO user_mfa
                  (user_id, enabled, totp_secret_encrypted, backup_codes_json, sso_enforce_mfa,
                   failed_attempts, locked_until, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
                userId,
                updates.enabled ? 1 : 0,
                updates.totp_secret_encrypted ?? null,
                updates.backup_codes_json ?? null,
                updates.sso_enforce_mfa ? 1 : 0,
                updates.failed_attempts ?? 0,
                updates.locked_until ?? null,
                now,
                now,
            );
            return;
        }

        const fields: string[] = [];
        const values: (string | number | null)[] = [];
        if (updates.enabled !== undefined) { fields.push('enabled = ?'); values.push(updates.enabled ? 1 : 0); }
        if (updates.totp_secret_encrypted !== undefined) { fields.push('totp_secret_encrypted = ?'); values.push(updates.totp_secret_encrypted); }
        if (updates.backup_codes_json !== undefined) { fields.push('backup_codes_json = ?'); values.push(updates.backup_codes_json); }
        if (updates.sso_enforce_mfa !== undefined) { fields.push('sso_enforce_mfa = ?'); values.push(updates.sso_enforce_mfa ? 1 : 0); }
        if (updates.failed_attempts !== undefined) { fields.push('failed_attempts = ?'); values.push(updates.failed_attempts); }
        if (updates.locked_until !== undefined) { fields.push('locked_until = ?'); values.push(updates.locked_until); }

        if (fields.length === 0) return;

        fields.push('updated_at = ?');
        values.push(now);
        values.push(userId);
        this.db.prepare(`UPDATE user_mfa SET ${fields.join(', ')} WHERE user_id = ?`).run(...values);
    }

    public deleteUserMfa(userId: number): void {
        this.db.prepare('DELETE FROM user_mfa WHERE user_id = ?').run(userId);
        this.db.prepare('DELETE FROM mfa_used_tokens WHERE user_id = ?').run(userId);
    }

    /**
     * Single-query helper to enrich a user list with MFA status without the
     * N+1 cost of calling getUserMfa() per row.
     */
    public getUsersWithMfaEnabled(): Set<number> {
        const rows = this.db.prepare('SELECT user_id FROM user_mfa WHERE enabled = 1').all() as { user_id: number }[];
        return new Set(rows.map((r) => r.user_id));
    }

    public recordMfaFailure(userId: number): number {
        const row = this.db.prepare(
            `UPDATE user_mfa
                SET failed_attempts = failed_attempts + 1,
                    updated_at = ?
              WHERE user_id = ?
          RETURNING failed_attempts`
        ).get(Date.now(), userId) as { failed_attempts: number } | undefined;
        return row?.failed_attempts ?? 0;
    }

    public clearMfaFailures(userId: number): void {
        this.db.prepare(
            `UPDATE user_mfa
                SET failed_attempts = 0,
                    locked_until = NULL,
                    updated_at = ?
              WHERE user_id = ?`
        ).run(Date.now(), userId);
    }

    public lockMfa(userId: number, untilMs: number): void {
        this.db.prepare(
            `UPDATE user_mfa SET locked_until = ?, updated_at = ? WHERE user_id = ?`
        ).run(untilMs, Date.now(), userId);
    }

    public isMfaCodeUsed(userId: number, code: string, window: number): boolean {
        const row = this.db.prepare(
            'SELECT 1 FROM mfa_used_tokens WHERE user_id = ? AND code = ? AND window = ?'
        ).get(userId, code, window);
        return !!row;
    }

    public markMfaCodeUsed(userId: number, code: string, window: number): void {
        this.db.prepare(
            'INSERT OR IGNORE INTO mfa_used_tokens (user_id, code, window, used_at) VALUES (?, ?, ?, ?)'
        ).run(userId, code, window, Date.now());
    }

    public purgeOldMfaCodes(olderThanMs: number): number {
        const result = this.db.prepare('DELETE FROM mfa_used_tokens WHERE used_at < ?').run(olderThanMs);
        return result.changes;
    }

    /**
     * Atomically consume a single backup-code hash. Re-reads the stored set,
     * removes `matchedHash` if still present, and persists the shrunk set in
     * one synchronous transaction. Returns true when the hash was present (and
     * is now consumed), false when it was already gone (e.g. a concurrent
     * /login/mfa request carrying the same code consumed it first). This is the
     * single-use enforcement point: callers verify the code, then gate success
     * on this returning true, so two concurrent verifications of the same code
     * cannot both succeed.
     */
    public consumeBackupCodeHash(userId: number, matchedHash: string): boolean {
        const consume = this.db.transaction((): boolean => {
            const row = this.db
                .prepare('SELECT backup_codes_json FROM user_mfa WHERE user_id = ?')
                .get(userId) as { backup_codes_json: string | null } | undefined;
            const hashes: string[] = row?.backup_codes_json ? JSON.parse(row.backup_codes_json) : [];
            const idx = hashes.indexOf(matchedHash);
            if (idx === -1) return false;
            hashes.splice(idx, 1);
            this.db
                .prepare('UPDATE user_mfa SET backup_codes_json = ?, updated_at = ? WHERE user_id = ?')
                .run(JSON.stringify(hashes), Date.now(), userId);
            return true;
        });
        return consume();
    }

    // --- User Interface Preferences (per-user, per-domain versioned docs) ---

    /** Transport shape of one preference-domain row: the parsed document
     *  (`data`), server metadata, or a `corrupt` marker with the revision
     *  intact. Null means the row does not exist. */
    public static readonly PREFERENCE_DOMAIN_ENVELOPE = null as unknown as {
        data?: Record<string, unknown>;
        schemaVersion: number;
        revision: number;
        updatedAt: number;
        corrupt?: boolean;
    } | null;

    /**
     * Read one preference-domain row as a transport envelope. `data` is the
     * parsed document object (sanitized client-side); a row whose payload no
     * longer parses (schema drift, partial write) is reported as
     * `corrupt: true` with its revision intact so clients can repair it with a
     * conditional write instead of fabricating a winner. Parse failures are
     * logged server-side with the user, domain, and revision for diagnosis.
     */
    public getUserPreferenceDomain(userId: number, domain: string): NonNullable<typeof DatabaseService.PREFERENCE_DOMAIN_ENVELOPE> | null {
        const row = this.db
            .prepare('SELECT data, schema_version, revision, updated_at FROM user_preferences WHERE user_id = ? AND domain = ?')
            .get(userId, domain) as { data: string; schema_version: number; revision: number; updated_at: number } | undefined;
        if (!row) return null;
        if (row.schema_version === 0) {
            // Tombstone: the domain was deliberately reset. No data is served.
            return { schemaVersion: 0, revision: row.revision, updatedAt: row.updated_at };
        }
        if (row.schema_version === 1) {
            try {
                return { data: JSON.parse(row.data) as Record<string, unknown>, schemaVersion: 1, revision: row.revision, updatedAt: row.updated_at };
            } catch (err) {
                console.error(`[UserPreferences] corrupt row (user ${userId}, domain ${domain}, revision ${row.revision}):`, err);
                return { schemaVersion: 1, revision: row.revision, updatedAt: row.updated_at, corrupt: true };
            }
        }
        return { schemaVersion: row.schema_version, revision: row.revision, updatedAt: row.updated_at, corrupt: true };
    }

    /**
     * Atomically apply one preference mutation under a precondition. The
     * precondition check and the write run in a single transaction, so two
     * competing writers with the same `expectedRevision` cannot both succeed:
     * the integer revision is the guard, never `updated_at`.
     *
     * Precondition semantics:
     * - `expectedRevision` present: the row's current revision must equal it.
     * - `absentOnly`: the row must not exist (create-if-absent migration).
     * - neither: precondition failure (clients must always guard; there is no
     *   unguarded write path).
     *
     * Mutations set `schema_version = 1` and replace `data`, bumping the
     * revision by one (this un-tombstones and repairs corrupt rows in one
     * step). `mutation` receives the previous live document (`null` when the
     * row is absent, a tombstone, or corrupt) and returns the next stored
     * JSON. Returns `{ ok, row }` on success and `{ ok: false, current }`
     * (fresh envelope, nothing written; `current` is null when the row does
     * not exist, i.e. a conflict against a nonexistent baseline) on
     * precondition failure.
     */
    public mutateUserPreferenceDomain(
        userId: number,
        domain: string,
        expectedRevision: number | null,
        absentOnly: boolean,
        mutation: (previous: { data: string } | null) => string,
    ): { ok: true; row: { data: string; schemaVersion: number; revision: number; updatedAt: number } } | { ok: false; current: ReturnType<DatabaseService['getUserPreferenceDomain']> } {
        const write = this.db.transaction((): { ok: boolean; row?: { data: string; schemaVersion: number; revision: number; updatedAt: number }; current?: ReturnType<DatabaseService['getUserPreferenceDomain']> } => {
            const raw = this.db
                .prepare('SELECT data, schema_version, revision, updated_at FROM user_preferences WHERE user_id = ? AND domain = ?')
                .get(userId, domain) as { data: string; schema_version: number; revision: number; updated_at: number } | undefined;

            if (absentOnly && raw) return { ok: false, current: this.getUserPreferenceDomain(userId, domain) };
            if (expectedRevision !== null) {
                if (!raw || raw.revision !== expectedRevision) {
                    return { ok: false, current: this.getUserPreferenceDomain(userId, domain) };
                }
            }
            if (expectedRevision === null && !absentOnly) return { ok: false, current: this.getUserPreferenceDomain(userId, domain) };

            const nextData = mutation(raw && raw.schema_version === 1 ? { data: raw.data } : null);
            const now = Date.now();
            const nextRevision = (raw?.revision ?? 0) + 1;
            if (raw) {
                this.db.prepare(
                    'UPDATE user_preferences SET data = ?, schema_version = 1, revision = ?, updated_at = ? WHERE user_id = ? AND domain = ?'
                ).run(nextData, nextRevision, now, userId, domain);
            } else {
                this.db.prepare(
                    'INSERT INTO user_preferences (user_id, domain, schema_version, revision, data, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?)'
                ).run(userId, domain, nextRevision, nextData, now, now);
            }
            return {
                ok: true,
                row: { data: nextData, schemaVersion: 1, revision: nextRevision, updatedAt: now },
            };
        });
        const result = write();
        if (result.ok && result.row) return { ok: true, row: result.row };
        return { ok: false, current: result.current ?? null };
    }

    /**
     * Reset one domain: the row survives as a tombstone (schema_version 0)
     * under the same precondition contract as mutations. Tombstones carry
     * revisions like live documents, so a post-reset edit can conditionally
     * PUT against the tombstone's revision while a stale pre-reset edit
     * conflicts cleanly. Reset never re-enables migration (row existence is
     * the migration marker). Failure returns `{ ok: false, current }` where
     * `current` is null when the row does not exist.
     */
    public resetUserPreferenceDomain(
        userId: number,
        domain: string,
        expectedRevision: number | null,
        absentOnly: boolean,
    ): { ok: true; row: { schemaVersion: number; revision: number; updatedAt: number } } | { ok: false; current: ReturnType<DatabaseService['getUserPreferenceDomain']> } {
        const write = this.db.transaction((): { ok: boolean; row?: { schemaVersion: number; revision: number; updatedAt: number }; current?: ReturnType<DatabaseService['getUserPreferenceDomain']> } => {
            const raw = this.db
                .prepare('SELECT schema_version, revision, updated_at FROM user_preferences WHERE user_id = ? AND domain = ?')
                .get(userId, domain) as { schema_version: number; revision: number; updated_at: number } | undefined;

            if (absentOnly && raw) return { ok: false, current: this.getUserPreferenceDomain(userId, domain) };
            if (expectedRevision !== null) {
                if (!raw || raw.revision !== expectedRevision) {
                    return { ok: false, current: this.getUserPreferenceDomain(userId, domain) };
                }
            }
            if (expectedRevision === null && !absentOnly) return { ok: false, current: this.getUserPreferenceDomain(userId, domain) };

            const now = Date.now();
            const nextRevision = (raw?.revision ?? 0) + 1;
            if (raw) {
                this.db.prepare(
                    'UPDATE user_preferences SET data = ?, schema_version = 0, revision = ?, updated_at = ? WHERE user_id = ? AND domain = ?'
                ).run('{}', nextRevision, now, userId, domain);
            } else {
                this.db.prepare(
                    'INSERT INTO user_preferences (user_id, domain, schema_version, revision, data, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?, ?)'
                ).run(userId, domain, nextRevision, '{}', now, now);
            }
            return { ok: true, row: { schemaVersion: 0, revision: nextRevision, updatedAt: now } };
        });
        const result = write();
        if (result.ok && result.row) return { ok: true, row: result.row };
        return { ok: false, current: result.current ?? null };
    }

    /** Remove every preference row for a user (account deletion cleanup). */
    public deleteUserPreferenceDomains(userId: number): void {
        this.db.prepare('DELETE FROM user_preferences WHERE user_id = ?').run(userId);
    }

    // --- Role Assignments ---

    public getRoleAssignments(
        userId: number,
        resourceType: ResourceType,
        resourceId: string,
        nodeId?: number | null,
    ): RoleAssignment[] {
        if (resourceType === 'stack') {
            if (nodeId === undefined || nodeId === null) return [];
            return this.db.prepare(
                'SELECT * FROM role_assignments WHERE user_id = ? AND resource_type = ? AND resource_id = ? AND node_id = ?'
            ).all(userId, resourceType, resourceId, nodeId) as RoleAssignment[];
        }
        return this.db.prepare(
            'SELECT * FROM role_assignments WHERE user_id = ? AND resource_type = ? AND resource_id = ? AND node_id IS NULL'
        ).all(userId, resourceType, resourceId) as RoleAssignment[];
    }

    public getAllRoleAssignments(userId: number): RoleAssignment[] {
        return this.db.prepare(
            'SELECT * FROM role_assignments WHERE user_id = ? ORDER BY resource_type, resource_id, node_id'
        ).all(userId) as RoleAssignment[];
    }

    public addRoleAssignment(assignment: {
        user_id: number;
        role: UserRole;
        resource_type: ResourceType;
        resource_id: string;
        node_id?: number | null;
    }): number {
        const now = Date.now();
        const nodeId = assignment.resource_type === 'stack' ? assignment.node_id ?? null : null;
        if (assignment.resource_type === 'stack' && (nodeId === null || nodeId === undefined)) {
            throw new Error('node_id is required for stack role assignments');
        }
        const result = this.db.prepare(
            'INSERT INTO role_assignments (user_id, role, resource_type, resource_id, node_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(assignment.user_id, assignment.role, assignment.resource_type, assignment.resource_id, nodeId, now);
        return result.lastInsertRowid as number;
    }

    public getRoleAssignmentById(id: number): RoleAssignment | undefined {
        return this.db.prepare('SELECT * FROM role_assignments WHERE id = ?').get(id) as RoleAssignment | undefined;
    }

    public deleteRoleAssignment(id: number): void {
        this.db.prepare('DELETE FROM role_assignments WHERE id = ?').run(id);
    }

    public deleteRoleAssignmentsByUser(userId: number): void {
        this.db.prepare('DELETE FROM role_assignments WHERE user_id = ?').run(userId);
    }

    public deleteRoleAssignmentsByResource(resourceType: ResourceType, resourceId: string): void {
        this.db.prepare('DELETE FROM role_assignments WHERE resource_type = ? AND resource_id = ?').run(resourceType, resourceId);
    }

    /** Clear stack-scoped grants for one (nodeId, stackName) tuple. */
    public deleteRoleAssignmentsByStack(nodeId: number, stackName: string): void {
        this.db.prepare(
            "DELETE FROM role_assignments WHERE resource_type = 'stack' AND node_id = ? AND resource_id = ?"
        ).run(nodeId, stackName);
    }

    /**
     * Clear all stack-scoped grants for a node. These rows also cascade from
     * nodes through node_id. Node-scoped grants have a NULL node_id, so
     * deleting the node does not cascade to them: they need
     * deleteRoleAssignmentsByResource.
     */
    public deleteRoleAssignmentsByStackNode(nodeId: number): void {
        this.db.prepare(
            "DELETE FROM role_assignments WHERE resource_type = 'stack' AND node_id = ?"
        ).run(nodeId);
    }

    // --- SSO Config ---

    public getSSOConfigs(): SSOConfig[] {
        return this.db.prepare('SELECT * FROM sso_config ORDER BY provider ASC').all() as SSOConfig[];
    }

    public getSSOConfig(provider: string): SSOConfig | undefined {
        return this.db.prepare('SELECT * FROM sso_config WHERE provider = ?').get(provider) as SSOConfig | undefined;
    }

    public getEnabledSSOConfigs(): SSOConfig[] {
        return this.db.prepare('SELECT * FROM sso_config WHERE enabled = 1 ORDER BY provider ASC').all() as SSOConfig[];
    }

    public upsertSSOConfig(provider: string, enabled: boolean, configJson: string): void {
        const now = Date.now();
        const existing = this.getSSOConfig(provider);
        if (existing) {
            this.db.prepare('UPDATE sso_config SET enabled = ?, config_json = ?, updated_at = ? WHERE provider = ?')
                .run(enabled ? 1 : 0, configJson, now, provider);
        } else {
            this.db.prepare('INSERT INTO sso_config (provider, enabled, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
                .run(provider, enabled ? 1 : 0, configJson, now, now);
        }
    }

    public deleteSSOConfig(provider: string): void {
        this.db.prepare('DELETE FROM sso_config WHERE provider = ?').run(provider);
    }

    // --- Fleet Snapshots ---

    public createSnapshot(description: string, createdBy: string, nodeCount: number, stackCount: number, skippedNodes: string, skippedStacks = '[]', documentation = ''): number {
        // Dossier metadata can carry operational notes (static IPs, firewall
        // rules); encrypt it at rest with the same instance key as the file
        // bodies. An empty string means the snapshot captured no documentation.
        const storedDocs = documentation === '' ? '' : CryptoService.getInstance().encrypt(documentation);
        const result = this.db.prepare(
            'INSERT INTO fleet_snapshots (description, created_by, node_count, stack_count, skipped_nodes, skipped_stacks, documentation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(description, createdBy, nodeCount, stackCount, skippedNodes, skippedStacks, storedDocs, Date.now());
        return result.lastInsertRowid as number;
    }

    public insertSnapshotFiles(snapshotId: number, files: Array<{ nodeId: number; nodeName: string; stackName: string; filename: string; content: string }>): void {
        // Snapshot file bodies are compose.yaml and .env captures, so they carry
        // the same secrets as the live stack. Encrypt content at rest with the
        // instance key. Getters classify and decrypt per row (see
        // snapshotFileDecrypt.ts); unavailable rows omit content so callers
        // cannot treat damage as usable plaintext.
        const crypto = CryptoService.getInstance();
        const insert = this.db.prepare(
            'INSERT INTO fleet_snapshot_files (snapshot_id, node_id, node_name, stack_name, filename, content) VALUES (?, ?, ?, ?, ?, ?)'
        );
        const insertMany = this.db.transaction((rows: Array<{ nodeId: number; nodeName: string; stackName: string; filename: string; content: string }>) => {
            for (const row of rows) {
                insert.run(snapshotId, row.nodeId, row.nodeName, row.stackName, row.filename, crypto.encrypt(row.content));
            }
        });
        insertMany(files);
    }

    /**
     * Insert a cloud-imported snapshot and its files in one transaction.
     * The header and file rows commit together, so a failed file write rolls
     * the snapshot row back. File bodies and documentation are encrypted with
     * the instance key, matching a locally captured snapshot. The source
     * instance id and warning completeness travel with the row so restore can
     * tell an archived node id from one that exists here.
     */
    public importSnapshotArchive(snapshot: {
        description: string;
        createdBy: string;
        createdAt: number;
        nodeCount: number;
        stackCount: number;
        skippedNodes: string;
        skippedStacks: string;
        warningsKnown: boolean;
        sourceInstanceId: string | null;
        documentation: string;
        files: Array<{ nodeId: number; nodeName: string; stackName: string; filename: string; content: string }>;
    }): number {
        const crypto = CryptoService.getInstance();
        const storedDocs = snapshot.documentation === '' ? '' : crypto.encrypt(snapshot.documentation);
        const insertSnap = this.db.prepare(
            'INSERT INTO fleet_snapshots (description, created_by, node_count, stack_count, skipped_nodes, skipped_stacks, documentation, created_at, source_instance_id, origin, warnings_known) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        const insertFile = this.db.prepare(
            'INSERT INTO fleet_snapshot_files (snapshot_id, node_id, node_name, stack_name, filename, content) VALUES (?, ?, ?, ?, ?, ?)'
        );
        const write = this.db.transaction(() => {
            const result = insertSnap.run(
                snapshot.description,
                snapshot.createdBy,
                snapshot.nodeCount,
                snapshot.stackCount,
                snapshot.skippedNodes,
                snapshot.skippedStacks,
                storedDocs,
                snapshot.createdAt,
                snapshot.sourceInstanceId,
                'imported',
                snapshot.warningsKnown ? 1 : 0,
            );
            const snapshotId = Number(result.lastInsertRowid);
            for (const row of snapshot.files) {
                insertFile.run(snapshotId, row.nodeId, row.nodeName, row.stackName, row.filename, crypto.encrypt(row.content));
            }
            return snapshotId;
        });
        return write();
    }

    /** Archived node id -> destination node id for one snapshot. */
    public getSnapshotNodeMap(snapshotId: number): Array<{ source_node_id: number; target_node_id: number }> {
        return this.db.prepare(
            'SELECT source_node_id, target_node_id FROM fleet_snapshot_node_map WHERE snapshot_id = ? ORDER BY source_node_id'
        ).all(snapshotId) as Array<{ source_node_id: number; target_node_id: number }>;
    }

    /** Replace the whole mapping for a snapshot in one transaction. */
    public setSnapshotNodeMap(snapshotId: number, mappings: Array<{ sourceNodeId: number; targetNodeId: number }>): void {
        const remove = this.db.prepare('DELETE FROM fleet_snapshot_node_map WHERE snapshot_id = ?');
        const insert = this.db.prepare(
            'INSERT INTO fleet_snapshot_node_map (snapshot_id, source_node_id, target_node_id) VALUES (?, ?, ?)'
        );
        const write = this.db.transaction(() => {
            remove.run(snapshotId);
            for (const mapping of mappings) {
                insert.run(snapshotId, mapping.sourceNodeId, mapping.targetNodeId);
            }
        });
        write();
    }

    // The encrypted `documentation` blob is deliberately excluded from these
    // projections (it can be large and is decrypted only on demand). Callers
    // get a cheap `has_documentation` flag; read the blob with
    // getSnapshotDocumentation().
    private static readonly SNAPSHOT_COLUMNS =
        "id, description, created_by, node_count, stack_count, skipped_nodes, skipped_stacks, created_at, (documentation != '') AS has_documentation, source_instance_id, origin, warnings_known";

    public getSnapshots(limit = 50, offset = 0): FleetSnapshot[] {
        return this.db.prepare(
            `SELECT ${DatabaseService.SNAPSHOT_COLUMNS} FROM fleet_snapshots ORDER BY created_at DESC LIMIT ? OFFSET ?`
        ).all(limit, offset) as FleetSnapshot[];
    }

    /** Newest snapshot this instance captured; imported archives never count. */
    public getLatestLocalSnapshot(): FleetSnapshot | null {
        const row = this.db.prepare(
            `SELECT ${DatabaseService.SNAPSHOT_COLUMNS} FROM fleet_snapshots WHERE origin = 'local' ORDER BY created_at DESC LIMIT 1`
        ).get() as FleetSnapshot | undefined;
        return row ?? null;
    }

    public getSnapshot(id: number): FleetSnapshot | undefined {
        return this.db.prepare(`SELECT ${DatabaseService.SNAPSHOT_COLUMNS} FROM fleet_snapshots WHERE id = ?`).get(id) as FleetSnapshot | undefined;
    }

    /** Decrypted Stack Dossier metadata JSON captured with the snapshot, or '' when none. */
    public getSnapshotDocumentation(id: number): string {
        const row = this.db.prepare('SELECT documentation FROM fleet_snapshots WHERE id = ?').get(id) as { documentation: string } | undefined;
        if (!row || row.documentation === '') return '';
        try {
            // decrypt() returns non-ciphertext input unchanged.
            return CryptoService.getInstance().decrypt(row.documentation);
        } catch (e) {
            // A corrupt blob or a key rotation must not break the primary backup
            // flows: documentation is an optional side payload, so degrade to
            // "no documentation" rather than failing upload/detail/restore.
            console.error(`[DatabaseService] Failed to decrypt documentation for snapshot ${id}:`, (e as Error).message);
            return '';
        }
    }

    // Per-row classification isolates corrupt encrypted rows so intact stacks
    // remain readable. See helpers/snapshotFileDecrypt.ts.
    public getSnapshotFiles(snapshotId: number): SnapshotFileReadResult[] {
        const rows = this.db.prepare(
            'SELECT node_id, node_name, stack_name, filename, content FROM fleet_snapshot_files WHERE snapshot_id = ? ORDER BY node_name, stack_name'
        ).all(snapshotId) as SnapshotFileRow[];
        return this.mapSnapshotFileRows(rows, snapshotId);
    }

    public getSnapshotStackFiles(snapshotId: number, nodeId: number, stackName: string): SnapshotFileReadResult[] {
        const rows = this.db.prepare(
            'SELECT node_id, node_name, stack_name, filename, content FROM fleet_snapshot_files WHERE snapshot_id = ? AND node_id = ? AND stack_name = ?'
        ).all(snapshotId, nodeId, stackName) as SnapshotFileRow[];
        return this.mapSnapshotFileRows(rows, snapshotId);
    }

    /** Distinct archived nodes in a snapshot, without decrypting any content. */
    public getSnapshotSourceNodes(snapshotId: number): Array<{ node_id: number; node_name: string }> {
        return this.db.prepare(
            'SELECT DISTINCT node_id, node_name FROM fleet_snapshot_files WHERE snapshot_id = ? ORDER BY node_id'
        ).all(snapshotId) as Array<{ node_id: number; node_name: string }>;
    }

    private mapSnapshotFileRows(rows: SnapshotFileRow[], snapshotId: number): SnapshotFileReadResult[] {
        return rows.map(row => readSnapshotFileRow(row, snapshotId));
    }

    /**
     * Created-at of the most recent fleet snapshot covering a stack, or null.
     * Only snapshots this instance captured count: an imported archive's node
     * ids are the source installation's, so matching them here would claim
     * coverage this installation never had.
     */
    public getLatestSnapshotTimestampFor(nodeId: number, stackName: string): number | null {
        const row = this.db.prepare(
            `SELECT MAX(s.created_at) AS latest
             FROM fleet_snapshots s
             JOIN fleet_snapshot_files f ON f.snapshot_id = s.id
             WHERE f.node_id = ? AND f.stack_name = ? AND s.origin = 'local'`
        ).get(nodeId, stackName) as { latest: number | null } | undefined;
        return row?.latest ?? null;
    }

    public deleteSnapshot(id: number): void {
        // fleet_snapshot_files cascades from fleet_snapshots.
        // fleet_snapshot_node_map has no foreign key, so its rows must be
        // removed explicitly.
        const remove = this.db.transaction(() => {
            this.db.prepare('DELETE FROM fleet_snapshot_node_map WHERE snapshot_id = ?').run(id);
            this.db.prepare('DELETE FROM fleet_snapshots WHERE id = ?').run(id);
        });
        remove();
    }

    public getSnapshotCount(): number {
        return (this.db.prepare('SELECT COUNT(*) as count FROM fleet_snapshots').get() as { count: number })?.count || 0;
    }

    // --- Audit Log ---

    public insertAuditLog(entry: Omit<AuditLogEntry, 'id'>): void {
        this.auditLogBuffer.push(entry);
        if (this.auditLogBuffer.length >= AUDIT_LOG_FLUSH_THRESHOLD) {
            this.flushAuditLogBuffer();
            return;
        }
        if (!this.auditLogFlushTimer) {
            // unref(): the buffer flush should not by itself keep the process
            // alive. The HTTP server keeps the event loop running during
            // normal operation; on shutdown, the explicit flush in
            // bootstrap/shutdown.ts drains the buffer before db.close().
            this.auditLogFlushTimer = setTimeout(
                () => this.flushAuditLogBuffer(),
                AUDIT_LOG_FLUSH_INTERVAL_MS,
            );
            this.auditLogFlushTimer.unref();
        }
    }

    /**
     * Drain the audit-log buffer to disk in a single transaction. Safe to
     * call from any path: read methods flush before querying so callers
     * observe buffered writes, and the shutdown handler flushes before the
     * DB connection closes.
     */
    public flushAuditLogBuffer(): void {
        if (this.auditLogFlushTimer) {
            clearTimeout(this.auditLogFlushTimer);
            this.auditLogFlushTimer = null;
        }
        if (this.auditLogBuffer.length === 0) return;
        // Swap the buffer reference before running the transaction. Any
        // re-entrant insertAuditLog call (e.g. from a future hook that audits
        // its own writes) lands on the new empty buffer and survives to the
        // next flush, instead of being captured into the in-flight batch and
        // potentially dropped on transaction failure.
        const batch = this.auditLogBuffer;
        this.auditLogBuffer = [];
        if (!this.auditLogInsertStmt) {
            this.auditLogInsertStmt = this.db.prepare(
                'INSERT INTO audit_log (timestamp, username, method, path, status_code, node_id, ip_address, summary, acting_as, operator_username, operator_id, operator_hub_instance, correlation_id, operator_credential, operator_token_id, operator_token_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            );
        }
        const stmt = this.auditLogInsertStmt;
        const insertMany = this.db.transaction((entries: typeof batch) => {
            for (const entry of entries) {
                stmt.run(
                    entry.timestamp,
                    entry.username,
                    entry.method,
                    entry.path,
                    entry.status_code,
                    entry.node_id,
                    entry.ip_address,
                    entry.summary,
                    entry.acting_as ?? null,
                    entry.operator_username ?? null,
                    entry.operator_id ?? null,
                    entry.operator_hub_instance ?? null,
                    entry.correlation_id ?? null,
                    entry.operator_credential ?? null,
                    entry.operator_token_id ?? null,
                    entry.operator_token_name ?? null,
                );
            }
        });
        try {
            insertMany(batch);
        } catch (err) {
            console.error('[Audit] Failed to flush audit log buffer:', err);
        }
    }

    public getAuditLogs(filters: {
        page?: number;
        limit?: number;
        username?: string;
        method?: string;
        from?: number;
        to?: number;
        search?: string;
    } = {}): { entries: AuditLogEntry[]; total: number } {
        this.flushAuditLogBuffer();
        const page = filters.page ?? 1;
        const limit = filters.limit ?? 50;
        const offset = (page - 1) * limit;

        const conditions: string[] = [];
        const params: (string | number)[] = [];

        if (filters.username) {
            conditions.push('username = ?');
            params.push(filters.username);
        }
        if (filters.method) {
            conditions.push('method = ?');
            params.push(filters.method);
        }
        if (filters.from) {
            conditions.push('timestamp >= ?');
            params.push(filters.from);
        }
        if (filters.to) {
            conditions.push('timestamp <= ?');
            params.push(filters.to);
        }
        if (filters.search) {
            conditions.push('(summary LIKE ? OR path LIKE ? OR username LIKE ?)');
            const term = `%${filters.search}%`;
            params.push(term, term, term);
        }

        const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

        const total = (this.db.prepare(`SELECT COUNT(*) as count FROM audit_log ${where}`).get(...params) as { count: number })?.count || 0;
        const entries = this.db.prepare(
            `SELECT * FROM audit_log ${where} ORDER BY timestamp DESC LIMIT ? OFFSET ?`
        ).all(...params, limit, offset) as AuditLogEntry[];

        return { entries, total };
    }

    public cleanupOldAuditLogs(daysToKeep = 90): void {
        this.flushAuditLogBuffer();
        const cutoff = Date.now() - (daysToKeep * 24 * 60 * 60 * 1000);
        this.db.prepare('DELETE FROM audit_log WHERE timestamp < ?').run(cutoff);
    }

    public insertRegistryDeliveryEvent(params: {
        deliverySourceId: string;
        eventType: string;
        stack?: string | null;
        op?: string | null;
        attestationJti?: string | null;
        prepIdSha256?: string | null;
        tempDirId?: string | null;
        sourceHash?: string | null;
        prunedThroughSeq?: number | null;
    }): number {
        const eventId = crypto.randomUUID();
        const createdAt = Date.now();
        const result = this.db.prepare(`
            INSERT INTO registry_delivery_events (
                event_id, delivery_source_id, stack, op, attestation_jti,
                prep_id_sha256, temp_dir_id, event_type, source_hash, pruned_through_seq, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            eventId,
            params.deliverySourceId,
            params.stack ?? null,
            params.op ?? null,
            params.attestationJti ?? null,
            params.prepIdSha256 ?? null,
            params.tempDirId ?? null,
            params.eventType,
            params.sourceHash ?? null,
            params.prunedThroughSeq ?? null,
            createdAt,
        );
        return Number(result.lastInsertRowid);
    }

    public listRegistryDeliveryEvents(
        deliverySourceId: string,
        afterSeq: number,
        limit: number,
    ): import('../types/registryDeliveryEvidence').RegistryDeliveryEventRow[] {
        return this.db.prepare(`
            SELECT seq, event_id, delivery_source_id, stack, op, attestation_jti,
                   prep_id_sha256, temp_dir_id, event_type, source_hash, pruned_through_seq, created_at
            FROM registry_delivery_events
            WHERE delivery_source_id = ? AND seq > ?
            ORDER BY seq ASC
            LIMIT ?
        `).all(deliverySourceId, afterSeq, limit) as import('../types/registryDeliveryEvidence').RegistryDeliveryEventRow[];
    }

    public getRegistryDeliveryImportCursor(deliverySourceId: string): number {
        const row = this.db.prepare(
            'SELECT last_seq FROM registry_delivery_import_cursor WHERE delivery_source_id = ?',
        ).get(deliverySourceId) as { last_seq: number } | undefined;
        return row?.last_seq ?? 0;
    }

    public importRegistryDeliveryEventPage(
        hubNodeIdSnapshot: number,
        deliverySourceId: string,
        events: import('../types/registryDeliveryEvidence').RegistryDeliveryEventRow[],
    ): { imported: number; lastSeq: number } {
        if (events.length === 0) {
            return {
                imported: 0,
                lastSeq: this.getRegistryDeliveryImportCursor(deliverySourceId),
            };
        }

        const importPage = this.db.transaction((rows: import('../types/registryDeliveryEvidence').RegistryDeliveryEventRow[]) => {
            const insert = this.db.prepare(`
                INSERT OR IGNORE INTO registry_delivery_imported_events (
                    event_id, delivery_source_id, seq, hub_node_id_snapshot,
                    stack, op, attestation_jti, prep_id_sha256, temp_dir_id,
                    event_type, source_hash, pruned_through_seq, created_at, imported_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            let imported = 0;
            let maxSeq = this.getRegistryDeliveryImportCursor(deliverySourceId);
            const now = Date.now();
            for (const row of rows) {
                const result = insert.run(
                    row.event_id,
                    deliverySourceId,
                    row.seq,
                    hubNodeIdSnapshot,
                    row.stack,
                    row.op,
                    row.attestation_jti,
                    row.prep_id_sha256,
                    row.temp_dir_id,
                    row.event_type,
                    row.source_hash,
                    row.pruned_through_seq,
                    row.created_at,
                    now,
                );
                if (result.changes > 0) imported += 1;
                if (row.seq > maxSeq) maxSeq = row.seq;
            }
            this.db.prepare(`
                INSERT INTO registry_delivery_import_cursor (delivery_source_id, last_seq, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(delivery_source_id) DO UPDATE SET
                    last_seq = CASE
                        WHEN excluded.last_seq > registry_delivery_import_cursor.last_seq
                        THEN excluded.last_seq
                        ELSE registry_delivery_import_cursor.last_seq
                    END,
                    updated_at = excluded.updated_at
            `).run(deliverySourceId, maxSeq, now);
            return { imported, lastSeq: maxSeq };
        });

        return importPage(events);
    }

    public cleanupOldDeliveryEvents(daysToKeep = 90): number {
        const deliverySourceId = this.getGlobalSettings().delivery_source_id;
        if (!deliverySourceId) return 0;

        const cutoff = Date.now() - (daysToKeep * 24 * 60 * 60 * 1000);
        const maxPruned = this.db.prepare(`
            SELECT MAX(seq) as maxSeq FROM registry_delivery_events
            WHERE delivery_source_id = ? AND created_at < ?
        `).get(deliverySourceId, cutoff) as { maxSeq: number | null } | undefined;
        const prunedThrough = maxPruned?.maxSeq ?? null;
        if (prunedThrough === null) return 0;

        const result = this.db.prepare(`
            DELETE FROM registry_delivery_events
            WHERE delivery_source_id = ? AND created_at < ?
        `).run(deliverySourceId, cutoff);

        if (result.changes > 0) {
            this.insertRegistryDeliveryEvent({
                deliverySourceId,
                eventType: 'retention_gap',
                prunedThroughSeq: prunedThrough,
            });
        }
        return result.changes;
    }

    public getAuditLogsInRange(from: number, to: number, limit?: number): AuditLogEntry[] {
        this.flushAuditLogBuffer();
        if (limit !== undefined) {
            // Cap to the most-recent `limit` rows in the window, then return
            // them in ascending order to preserve this method's contract.
            return this.db.prepare(
                `SELECT * FROM (
                   SELECT * FROM audit_log WHERE timestamp >= ? AND timestamp < ?
                   ORDER BY timestamp DESC LIMIT ?
                 ) ORDER BY timestamp ASC`
            ).all(from, to, limit) as AuditLogEntry[];
        }
        return this.db.prepare(
            'SELECT * FROM audit_log WHERE timestamp >= ? AND timestamp < ? ORDER BY timestamp ASC'
        ).all(from, to) as AuditLogEntry[];
    }

    /**
     * Exact aggregate inputs for the audit signal-rail stats, computed with SQL
     * COUNT / GROUP BY rather than materializing rows. The counts and hourly
     * series stay exact regardless of window size (no row cap), while the
     * new-ip detection works over the small DISTINCT (user, ip) pair sets.
     */
    public getAuditStatsInputs(now: number): AuditStatsInput {
        this.flushAuditLogBuffer();
        const cutoff24h = now - 24 * 60 * 60 * 1000;
        const cutoff7d = now - 7 * 24 * 60 * 60 * 1000;
        const cutoff30d = now - 30 * 24 * 60 * 60 * 1000;
        // Every current-window query is upper-bounded by `now` so a future-dated
        // row (clock skew, a test fixture) never inflates the live counts.
        const countOf = (sql: string, ...params: number[]): number =>
            (this.db.prepare(sql).get(...params) as { c: number }).c;

        const events24 = countOf('SELECT COUNT(*) AS c FROM audit_log WHERE timestamp >= ? AND timestamp < ?', cutoff24h, now);
        const events7d = countOf('SELECT COUNT(*) AS c FROM audit_log WHERE timestamp >= ? AND timestamp < ?', cutoff7d, now);
        const actors24 = countOf("SELECT COUNT(DISTINCT username) AS c FROM audit_log WHERE timestamp >= ? AND timestamp < ? AND username != ''", cutoff24h, now);
        const failures24 = countOf('SELECT COUNT(*) AS c FROM audit_log WHERE timestamp >= ? AND timestamp < ? AND status_code >= 400', cutoff24h, now);

        const activityByHour = Array.from({ length: 24 }, () => 0);
        const failuresByHour = Array.from({ length: 24 }, () => 0);
        const hourRows = this.db.prepare(
            `SELECT CAST(strftime('%H', timestamp / 1000, 'unixepoch', 'localtime') AS INTEGER) AS hour,
                    COUNT(*) AS total,
                    SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS failures
             FROM audit_log WHERE timestamp >= ? AND timestamp < ? GROUP BY hour`,
        ).all(cutoff24h, now) as { hour: number; total: number; failures: number }[];
        for (const r of hourRows) {
            if (r.hour >= 0 && r.hour < 24) {
                activityByHour[r.hour] = r.total;
                failuresByHour[r.hour] = r.failures;
            }
        }

        // ORDER BY makes both the new-ip scan and the sample actor deterministic.
        const recentPairs = this.db.prepare(
            "SELECT DISTINCT username, ip_address FROM audit_log WHERE timestamp >= ? AND timestamp < ? AND username != '' AND ip_address != '' ORDER BY username, ip_address",
        ).all(cutoff24h, now) as { username: string; ip_address: string }[];
        const priorPairs = this.db.prepare(
            "SELECT DISTINCT username, ip_address FROM audit_log WHERE timestamp >= ? AND timestamp < ? AND username != '' AND ip_address != ''",
        ).all(cutoff30d, cutoff24h) as { username: string; ip_address: string }[];
        const priorByActor = new Map<string, Set<string>>();
        for (const p of priorPairs) {
            let set = priorByActor.get(p.username);
            if (!set) { set = new Set(); priorByActor.set(p.username, set); }
            set.add(p.ip_address);
        }
        let newIpCount = 0;
        let sampleNewIpActor: string | null = null;
        for (const p of recentPairs) {
            const prior = priorByActor.get(p.username);
            if (prior && prior.size > 0 && !prior.has(p.ip_address)) {
                newIpCount++;
                if (!sampleNewIpActor) sampleNewIpActor = p.username;
            }
        }

        return { events24, events7d, actors24, failures24, activityByHour, failuresByHour, newIpCount, sampleNewIpActor };
    }

    // --- API Tokens ---

    public addApiToken(token: Omit<ApiToken, 'id' | 'last_used_at' | 'revoked_at'>): number {
        const result = this.db.prepare(
            'INSERT INTO api_tokens (token_hash, name, scope, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(token.token_hash, token.name, token.scope, token.user_id, token.created_at, token.expires_at);
        return result.lastInsertRowid as number;
    }

    public getApiTokensByUser(userId: number): ApiToken[] {
        return this.db.prepare(
            'SELECT * FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC'
        ).all(userId) as ApiToken[];
    }

    public getApiTokenByHash(tokenHash: string): ApiToken | undefined {
        return this.db.prepare(
            'SELECT * FROM api_tokens WHERE token_hash = ?'
        ).get(tokenHash) as ApiToken | undefined;
    }

    public getApiTokenById(id: number): ApiToken | undefined {
        return this.db.prepare(
            'SELECT * FROM api_tokens WHERE id = ?'
        ).get(id) as ApiToken | undefined;
    }

    public revokeApiToken(id: number): void {
        this.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ?').run(Date.now(), id);
    }

    /**
     * Set the explicit node-administration grant on one token row. The caller
     * records the audit row that names the acting administrator.
     */
    public setApiTokenNodeAdministration(id: number, enabled: boolean): void {
        this.db.prepare('UPDATE api_tokens SET node_administration = ? WHERE id = ?').run(enabled ? 1 : 0, id);
    }

    public updateApiTokenLastUsed(id: number): void {
        this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(Date.now(), id);
    }

    public getActiveApiTokenCountByUser(userId: number): number {
        const row = this.db.prepare(
            'SELECT COUNT(*) AS cnt FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL'
        ).get(userId) as { cnt: number };
        return row.cnt;
    }

    public getActiveApiTokenByNameAndUser(name: string, userId: number): ApiToken | undefined {
        return this.db.prepare(
            'SELECT * FROM api_tokens WHERE name = ? AND user_id = ? AND revoked_at IS NULL LIMIT 1'
        ).get(name, userId) as ApiToken | undefined;
    }

    // --- Registries ---

    public getRegistries(): Registry[] {
        return this.db.prepare('SELECT * FROM registries ORDER BY name ASC').all() as Registry[];
    }

    public getRegistry(id: number): Registry | undefined {
        return this.db.prepare('SELECT * FROM registries WHERE id = ?').get(id) as Registry | undefined;
    }

    public addRegistry(reg: Omit<Registry, 'id'>): number {
        const result = this.db.prepare(
            'INSERT INTO registries (name, url, type, username, secret, aws_region, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(reg.name, reg.url, reg.type, reg.username, reg.secret, reg.aws_region, reg.created_at, reg.updated_at);
        return result.lastInsertRowid as number;
    }

    public updateRegistry(id: number, updates: Partial<Omit<Registry, 'id' | 'created_at'>>): void {
        const fields: string[] = [];
        const values: unknown[] = [];

        if (updates.name !== undefined) { fields.push('name = ?'); values.push(updates.name); }
        if (updates.url !== undefined) { fields.push('url = ?'); values.push(updates.url); }
        if (updates.type !== undefined) { fields.push('type = ?'); values.push(updates.type); }
        if (updates.username !== undefined) { fields.push('username = ?'); values.push(updates.username); }
        if (updates.secret !== undefined) { fields.push('secret = ?'); values.push(updates.secret); }
        if (updates.aws_region !== undefined) { fields.push('aws_region = ?'); values.push(updates.aws_region); }
        if (updates.updated_at !== undefined) { fields.push('updated_at = ?'); values.push(updates.updated_at); }

        if (fields.length === 0) return;

        values.push(id);
        this.db.prepare(`UPDATE registries SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    }

    public deleteRegistry(id: number): void {
        this.db.prepare('DELETE FROM registries WHERE id = ?').run(id);
    }

    // --- Stack Git Sources ---

    /**
     * Normalize the stored compose_paths column to a non-empty ordered array.
     * Legacy rows (column null), empty arrays, or malformed JSON all fall back
     * to the single compose_path so every consumer can rely on a usable list.
     */
    private normalizeComposePaths(raw: unknown, composePath: string): string[] {
        if (typeof raw === 'string' && raw.trim()) {
            try {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    const paths = parsed.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
                    if (paths.length > 0) return paths;
                }
            } catch {
                // fall through to the single-path fallback
            }
        }
        return [composePath];
    }

    private parseAppliedDeploySpec(raw: unknown): GitSourceAppliedSpec | null {
        if (typeof raw !== 'string' || !raw.trim()) return null;
        try {
            const parsed = JSON.parse(raw) as Partial<GitSourceAppliedSpec>;
            if (!parsed || !Array.isArray(parsed.files)) return null;
            const files = parsed.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0);
            if (files.length === 0) return null;
            return { files, contextDir: typeof parsed.contextDir === 'string' ? parsed.contextDir : null };
        } catch {
            return null;
        }
    }

    private parseGitSource(row: Record<string, unknown> | undefined): StackGitSource | undefined {
        if (!row) return undefined;
        const composePath = row.compose_path as string;
        return {
            id: row.id as number,
            stack_name: row.stack_name as string,
            repo_url: row.repo_url as string,
            branch: row.branch as string,
            compose_path: composePath,
            compose_paths: this.normalizeComposePaths(row.compose_paths, composePath),
            context_dir: (row.context_dir as string | null) ?? null,
            applied_deploy_spec: this.parseAppliedDeploySpec(row.applied_deploy_spec),
            manifest_version: row.manifest_version !== undefined && row.manifest_version !== null ? Number(row.manifest_version) : null,
            manifest_state: (row.manifest_state as GitSourceManifestState | null) ?? null,
            manifest_generation: (row.manifest_generation as string | null) ?? null,
            sync_env: Number(row.sync_env) === 1,
            env_path: (row.env_path as string | null) ?? null,
            auth_type: row.auth_type as GitSourceAuthType,
            encrypted_token: (row.encrypted_token as string | null) ?? null,
            encrypted_deploy_key: (row.encrypted_deploy_key as string | null) ?? null,
            ssh_known_hosts_entry: (row.ssh_known_hosts_entry as string | null) ?? null,
            ssh_host_key_fingerprint: (row.ssh_host_key_fingerprint as string | null) ?? null,
            encrypted_ca_bundle: (row.encrypted_ca_bundle as string | null) ?? null,
            auto_apply_on_webhook: Number(row.auto_apply_on_webhook) === 1,
            auto_deploy_on_apply: Number(row.auto_deploy_on_apply) === 1,
            last_applied_commit_sha: (row.last_applied_commit_sha as string | null) ?? null,
            last_applied_content_hash: (row.last_applied_content_hash as string | null) ?? null,
            pending_commit_sha: (row.pending_commit_sha as string | null) ?? null,
            pending_compose_content: (row.pending_compose_content as string | null) ?? null,
            pending_env_content: (row.pending_env_content as string | null) ?? null,
            pending_fetched_at: (row.pending_fetched_at as number | null) ?? null,
            last_debounce_at: (row.last_debounce_at as number | null) ?? null,
            pending_plan_fingerprint: (row.pending_plan_fingerprint as string | null) ?? null,
            pending_plan_blocked: row.pending_plan_blocked === undefined || row.pending_plan_blocked === null
                ? null
                : Number(row.pending_plan_blocked) === 1,
            pending_plan_summary: (row.pending_plan_summary as string | null) ?? null,
            last_plan_fingerprint: (row.last_plan_fingerprint as string | null) ?? null,
            last_plan_outcome: (row.last_plan_outcome as string | null) ?? null,
            encrypted_source_policy: row.encrypted_source_policy === 'require_encrypted'
                ? 'require_encrypted'
                : row.encrypted_source_policy === 'allow_plaintext'
                    ? 'allow_plaintext'
                    : null,
            created_at: row.created_at as number,
            updated_at: row.updated_at as number,
        };
    }

    public getGitSource(stackName: string): StackGitSource | undefined {
        const row = this.db.prepare('SELECT * FROM stack_git_sources WHERE stack_name = ?').get(stackName) as Record<string, unknown> | undefined;
        return this.parseGitSource(row);
    }

    public getGitSources(): StackGitSource[] {
        const rows = this.db.prepare('SELECT * FROM stack_git_sources ORDER BY stack_name ASC').all() as Record<string, unknown>[];
        return rows.map(r => this.parseGitSource(r)!);
    }

    public upsertGitSource(source: Omit<StackGitSource, 'id' | 'created_at' | 'updated_at' | 'applied_deploy_spec' | 'manifest_version' | 'manifest_state' | 'manifest_generation' | 'pending_plan_fingerprint' | 'pending_plan_blocked' | 'pending_plan_summary' | 'last_plan_fingerprint' | 'last_plan_outcome' | 'encrypted_source_policy'>): number {
        const now = Date.now();
        const existing = this.getGitSource(source.stack_name);
        const composePathsJson = JSON.stringify(source.compose_paths ?? [source.compose_path]);
        if (existing) {
            this.db.prepare(
                `UPDATE stack_git_sources SET
                    repo_url = ?, branch = ?, compose_path = ?, compose_paths = ?, context_dir = ?,
                    sync_env = ?, env_path = ?,
                    auth_type = ?, encrypted_token = ?, encrypted_deploy_key = ?,
                    ssh_known_hosts_entry = ?, ssh_host_key_fingerprint = ?,
                    encrypted_ca_bundle = ?,
                    auto_apply_on_webhook = ?, auto_deploy_on_apply = ?,
                    updated_at = ?
                 WHERE stack_name = ?`
            ).run(
                source.repo_url, source.branch, source.compose_path, composePathsJson, source.context_dir,
                source.sync_env ? 1 : 0, source.env_path,
                source.auth_type, source.encrypted_token, source.encrypted_deploy_key,
                source.ssh_known_hosts_entry, source.ssh_host_key_fingerprint,
                source.encrypted_ca_bundle,
                source.auto_apply_on_webhook ? 1 : 0, source.auto_deploy_on_apply ? 1 : 0,
                now, source.stack_name
            );
            return existing.id!;
        }
        const result = this.db.prepare(
            `INSERT INTO stack_git_sources
                (stack_name, repo_url, branch, compose_path, compose_paths, context_dir, sync_env, env_path,
                 auth_type, encrypted_token, encrypted_deploy_key, ssh_known_hosts_entry, ssh_host_key_fingerprint,
                 encrypted_ca_bundle,
                 auto_apply_on_webhook, auto_deploy_on_apply,
                 created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            source.stack_name, source.repo_url, source.branch, source.compose_path, composePathsJson, source.context_dir,
            source.sync_env ? 1 : 0, source.env_path,
            source.auth_type, source.encrypted_token, source.encrypted_deploy_key,
            source.ssh_known_hosts_entry, source.ssh_host_key_fingerprint,
            source.encrypted_ca_bundle,
            source.auto_apply_on_webhook ? 1 : 0, source.auto_deploy_on_apply ? 1 : 0,
            now, now
        );
        return result.lastInsertRowid as number;
    }

    /**
     * Persist (or clear) the deploy-time materialized compose file set. Called by
     * the Git apply/create paths after files land on disk; the deploy/lifecycle
     * path, the mesh service, and the image-update path read it back via
     * getGitSource(). Passing null resets the stack to single-file auto-discovery.
     */
    public setGitSourceAppliedSpec(stackName: string, spec: GitSourceAppliedSpec | null): void {
        this.db.prepare(
            `UPDATE stack_git_sources SET applied_deploy_spec = ?, updated_at = ? WHERE stack_name = ?`
        ).run(spec ? JSON.stringify(spec) : null, Date.now(), stackName);
    }

    public deleteGitSource(stackName: string): void {
        this.db.prepare('DELETE FROM stack_git_sources WHERE stack_name = ?').run(stackName);
    }

    /**
     * Persist the managed-project manifest cache columns. The manifest FILE in
     * the managed area is the source of truth; these columns are cheap
     * projections for GET/dashboard reads and carry the two states the file
     * cannot express ('migration_required', 'absent').
     */
    public setGitSourceManifestState(stackName: string, version: number | null, state: GitSourceManifestState | null, generation: string | null): void {
        this.db.prepare(
            `UPDATE stack_git_sources SET manifest_version = ?, manifest_state = ?, manifest_generation = ?, updated_at = ? WHERE stack_name = ?`
        ).run(version, state, generation, Date.now(), stackName);
    }

    public setGitSourcePending(
        stackName: string,
        commitSha: string,
        composeContent: string,
        envContent: string | null,
        plan?: { fingerprint: string; blocked: boolean; summary: string },
    ): void {
        this.db.prepare(
            `UPDATE stack_git_sources SET
                pending_commit_sha = ?,
                pending_compose_content = ?,
                pending_env_content = ?,
                pending_fetched_at = ?,
                pending_plan_fingerprint = ?,
                pending_plan_blocked = ?,
                pending_plan_summary = ?,
                updated_at = ?
             WHERE stack_name = ?`
        ).run(
            commitSha,
            composeContent,
            envContent,
            Date.now(),
            plan?.fingerprint ?? null,
            plan ? (plan.blocked ? 1 : 0) : null,
            plan?.summary ?? null,
            Date.now(),
            stackName,
        );
    }

    public updateGitSourcePendingPlan(
        stackName: string,
        composeContent: string,
        plan: { fingerprint: string; blocked: boolean; summary: string },
    ): void {
        this.db.prepare(
            `UPDATE stack_git_sources SET
                pending_compose_content = ?,
                pending_plan_fingerprint = ?,
                pending_plan_blocked = ?,
                pending_plan_summary = ?,
                updated_at = ?
             WHERE stack_name = ?`
        ).run(composeContent, plan.fingerprint, plan.blocked ? 1 : 0, plan.summary, Date.now(), stackName);
    }

    public setGitSourceLastPlan(stackName: string, fingerprint: string | null, outcome: string | null): void {
        this.db.prepare(
            `UPDATE stack_git_sources SET last_plan_fingerprint = ?, last_plan_outcome = ?, updated_at = ? WHERE stack_name = ?`
        ).run(fingerprint, outcome, Date.now(), stackName);
    }

    public clearGitSourcePending(stackName: string): void {
        this.db.prepare(
            `UPDATE stack_git_sources SET
                pending_commit_sha = NULL,
                pending_compose_content = NULL,
                pending_env_content = NULL,
                pending_fetched_at = NULL,
                pending_plan_fingerprint = NULL,
                pending_plan_blocked = NULL,
                pending_plan_summary = NULL,
                updated_at = ?
             WHERE stack_name = ?`
        ).run(Date.now(), stackName);
    }

    public markGitSourceApplied(stackName: string, commitSha: string, contentHash: string): void {
        this.db.prepare(
            `UPDATE stack_git_sources SET
                last_applied_commit_sha = ?,
                last_applied_content_hash = ?,
                pending_commit_sha = NULL,
                pending_compose_content = NULL,
                pending_env_content = NULL,
                pending_fetched_at = NULL,
                pending_plan_fingerprint = NULL,
                pending_plan_blocked = NULL,
                pending_plan_summary = NULL,
                updated_at = ?
             WHERE stack_name = ?`
        ).run(commitSha, contentHash, Date.now(), stackName);
    }

    /**
     * Clear the last-applied revision identity without removing the Git source
     * row. Used when compensating to a capture that had a null commit SHA
     * (first-apply preimage).
     */
    public clearGitSourceAppliedRevision(stackName: string): void {
        this.db.prepare(
            `UPDATE stack_git_sources SET
                last_applied_commit_sha = NULL,
                last_applied_content_hash = NULL,
                pending_commit_sha = NULL,
                pending_compose_content = NULL,
                pending_env_content = NULL,
                pending_fetched_at = NULL,
                pending_plan_fingerprint = NULL,
                pending_plan_blocked = NULL,
                pending_plan_summary = NULL,
                updated_at = ?
             WHERE stack_name = ?`
        ).run(Date.now(), stackName);
    }

    public touchGitSourceDebounce(stackName: string): void {
        this.db.prepare('UPDATE stack_git_sources SET last_debounce_at = ? WHERE stack_name = ?')
            .run(Date.now(), stackName);
    }

    // --- Scheduled Tasks ---

    public getScheduledTasks(): ScheduledTask[] {
        return this.db.prepare('SELECT * FROM scheduled_tasks ORDER BY created_at DESC').all() as ScheduledTask[];
    }

    public getScheduledTask(id: number): ScheduledTask | undefined {
        return this.db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as ScheduledTask | undefined;
    }

    public createScheduledTask(task: Omit<ScheduledTask, 'id' | 'creator_user_id'> & { creator_user_id?: number | null }): number {
        const result = this.db.prepare(
            'INSERT INTO scheduled_tasks (name, target_type, target_id, node_id, action, cron_expression, enabled, created_by, creator_user_id, created_at, updated_at, last_run_at, next_run_at, last_status, last_error, prune_targets, target_services, prune_label_filter, selector_type, selector_value, delete_after_run, run_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(
            task.name, task.target_type, task.target_id, task.node_id,
            task.action, task.cron_expression, task.enabled, task.created_by,
            task.creator_user_id ?? null,
            task.created_at, task.updated_at, task.last_run_at, task.next_run_at,
            task.last_status, task.last_error, task.prune_targets, task.target_services,
            task.prune_label_filter, task.selector_type ?? null, task.selector_value ?? null,
            task.delete_after_run ?? 0, task.run_at ?? null
        );
        return result.lastInsertRowid as number;
    }

    public updateScheduledTask(id: number, updates: Partial<Omit<ScheduledTask, 'id'>>): void {
        const fields: string[] = [];
        const values: unknown[] = [];

        const map: Record<string, unknown> = {
            name: updates.name, target_type: updates.target_type, target_id: updates.target_id,
            node_id: updates.node_id, action: updates.action, cron_expression: updates.cron_expression,
            enabled: updates.enabled, created_by: updates.created_by, updated_at: updates.updated_at,
            last_run_at: updates.last_run_at, next_run_at: updates.next_run_at,
            last_status: updates.last_status, last_error: updates.last_error,
            prune_targets: updates.prune_targets, target_services: updates.target_services,
            prune_label_filter: updates.prune_label_filter,
            selector_type: updates.selector_type,
            selector_value: updates.selector_value,
            delete_after_run: updates.delete_after_run,
            run_at: updates.run_at,
        };

        // `undefined` means "leave this column unchanged"; an explicit `null`
        // writes SQL NULL. Callers rely on this distinction (e.g. run_at: null
        // clears a one-shot's pin while an omitted run_at preserves it), so do
        // not relax this guard to a truthy or `!= null` check.
        for (const [col, val] of Object.entries(map)) {
            if (val !== undefined) {
                fields.push(`${col} = ?`);
                values.push(val);
            }
        }

        if (fields.length === 0) return;
        values.push(id);
        this.db.prepare(`UPDATE scheduled_tasks SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    }

    public deleteScheduledTask(id: number): void {
        this.db.transaction(() => {
            this.db.prepare('DELETE FROM scheduled_task_runs WHERE task_id = ?').run(id);
            this.db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id);
        })();
    }

    public getDueScheduledTasks(now: number): ScheduledTask[] {
        return this.db.prepare(
            'SELECT * FROM scheduled_tasks WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?'
        ).all(now) as ScheduledTask[];
    }

    public getScheduledTaskRuns(taskId: number, limit = 20, offset = 0): { runs: ScheduledTaskRun[]; total: number } {
        const runs = this.db.prepare(
            'SELECT * FROM scheduled_task_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT ? OFFSET ?'
        ).all(taskId, limit, offset) as ScheduledTaskRun[];
        const { total } = this.db.prepare(
            'SELECT COUNT(*) as total FROM scheduled_task_runs WHERE task_id = ?'
        ).get(taskId) as { total: number };
        return { runs, total };
    }

    public createScheduledTaskRun(run: Omit<ScheduledTaskRun, 'id'>): number {
        const result = this.db.prepare(
            'INSERT INTO scheduled_task_runs (task_id, started_at, completed_at, status, output, error, triggered_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(run.task_id, run.started_at, run.completed_at, run.status, run.output, run.error, run.triggered_by);
        return result.lastInsertRowid as number;
    }

    public updateScheduledTaskRun(id: number, updates: Partial<Omit<ScheduledTaskRun, 'id' | 'task_id'>>): void {
        const fields: string[] = [];
        const values: unknown[] = [];

        if (updates.completed_at !== undefined) { fields.push('completed_at = ?'); values.push(updates.completed_at); }
        if (updates.status !== undefined) { fields.push('status = ?'); values.push(updates.status); }
        if (updates.output !== undefined) { fields.push('output = ?'); values.push(updates.output); }
        if (updates.error !== undefined) { fields.push('error = ?'); values.push(updates.error); }

        if (fields.length === 0) return;
        values.push(id);
        this.db.prepare(`UPDATE scheduled_task_runs SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    }

    public getAllScheduledTaskRuns(taskId: number): ScheduledTaskRun[] {
        return this.db.prepare(
            'SELECT * FROM scheduled_task_runs WHERE task_id = ? ORDER BY started_at DESC'
        ).all(taskId) as ScheduledTaskRun[];
    }

    public markStaleRunsAsFailed(): number {
        const result = this.db.prepare(
            'UPDATE scheduled_task_runs SET status = ?, completed_at = ?, error = ? WHERE status = ?'
        ).run('failure', Date.now(), 'Server restarted during execution', 'running');
        return result.changes;
    }

    public cleanupOldTaskRuns(retentionDays = 30): void {
        const cutoff = Date.now() - (retentionDays * 24 * 60 * 60 * 1000);
        this.db.prepare('DELETE FROM scheduled_task_runs WHERE started_at < ?').run(cutoff);
    }

    // --- Vulnerability Scans ---

    public createVulnerabilityScan(
        scan: Omit<VulnerabilityScan, 'id' | 'policy_evaluation' | 'vuln_db_updated_at'> & {
            policy_evaluation?: string | null;
            /** Optional: a row starts in progress and the revision is written when it completes. */
            vuln_db_updated_at?: number | null;
        },
    ): number {
        const stmt = this.db.prepare(
            `INSERT INTO vulnerability_scans (
                node_id, image_ref, image_digest, platform, scanned_at,
                total_vulnerabilities, critical_count, high_count, medium_count,
                low_count, unknown_count, fixable_count,
                secret_count, misconfig_count, scanners_used,
                highest_severity, os_info, trivy_version, scan_duration_ms,
                triggered_by, status, error, stack_context, policy_evaluation,
                vuln_db_updated_at, packages_read
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const result = stmt.run(
            scan.node_id,
            scan.image_ref,
            scan.image_digest,
            scan.platform ?? null,
            scan.scanned_at,
            scan.total_vulnerabilities,
            scan.critical_count,
            scan.high_count,
            scan.medium_count,
            scan.low_count,
            scan.unknown_count,
            scan.fixable_count,
            scan.secret_count,
            scan.misconfig_count,
            scan.scanners_used,
            scan.highest_severity,
            scan.os_info,
            scan.trivy_version,
            scan.scan_duration_ms,
            scan.triggered_by,
            scan.status,
            scan.error,
            scan.stack_context,
            scan.policy_evaluation ?? null,
            scan.vuln_db_updated_at ?? null,
            scan.packages_read ?? null,
        );
        return result.lastInsertRowid as number;
    }

    public updateVulnerabilityScan(
        id: number,
        updates: Partial<Omit<VulnerabilityScan, 'id'>>,
    ): void {
        const ALLOWED_COLUMNS = new Set([
            'node_id', 'image_ref', 'image_digest', 'platform', 'scanned_at',
            'total_vulnerabilities', 'critical_count', 'high_count',
            'medium_count', 'low_count', 'unknown_count', 'fixable_count',
            'secret_count', 'misconfig_count', 'scanners_used',
            'highest_severity', 'os_info', 'trivy_version', 'scan_duration_ms',
            'triggered_by', 'status', 'error', 'stack_context', 'policy_evaluation',
            'vuln_db_updated_at', 'packages_read', 'scanned_image_id',
        ]);
        const fields: string[] = [];
        const values: unknown[] = [];
        for (const [key, value] of Object.entries(updates)) {
            if (!ALLOWED_COLUMNS.has(key)) continue;
            fields.push(`${key} = ?`);
            values.push(value);
        }
        if (fields.length === 0) return;
        values.push(id);
        this.db
            .prepare(`UPDATE vulnerability_scans SET ${fields.join(', ')} WHERE id = ?`)
            .run(...(values as never[]));
    }

    public getVulnerabilityScan(id: number): VulnerabilityScan | null {
        return (
            (this.db
                .prepare('SELECT * FROM vulnerability_scans WHERE id = ?')
                .get(id) as VulnerabilityScan | undefined) ?? null
        );
    }

    /**
     * Stable scan-history identity: prefer a non-empty digest, else image_ref.
     * TRIM so whitespace-only digests fall back to the reference (config scans,
     * legacy rows). Used for retention partitioning and cap metadata.
     */
    private static readonly SCAN_IDENTITY_SQL =
        `COALESCE(NULLIF(TRIM(image_digest), ''), image_ref)`;

    public getVulnerabilityScans(
        nodeId: number,
        opts: {
            imageRef?: string;
            imageRefLike?: string;
            imageDigest?: string;
            imageIdentityLike?: string;
            status?: VulnScanStatus;
            limit?: number;
            offset?: number;
        } = {},
    ): {
        items: VulnerabilityScan[];
        total: number;
        cappedIdentities: Array<{ key: string; kind: 'digest' | 'ref'; displayRef: string }>;
        perImageLimit: number;
    } {
        const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
        const offset = Math.max(0, opts.offset ?? 0);
        const where = ['node_id = ?'];
        const params: unknown[] = [nodeId];
        if (opts.imageRef) {
            where.push('image_ref = ?');
            params.push(opts.imageRef);
        }
        if (opts.imageDigest) {
            where.push('image_digest = ?');
            params.push(opts.imageDigest);
        }
        // Legacy reference-only substring filter (documented API; keep).
        if (opts.imageRefLike) {
            where.push('image_ref LIKE ?');
            params.push(`%${opts.imageRefLike}%`);
        }
        // Additive OR identity search: tag or digest fragment.
        if (opts.imageIdentityLike) {
            const like = `%${opts.imageIdentityLike}%`;
            where.push('(image_ref LIKE ? OR image_digest LIKE ?)');
            params.push(like, like);
        }
        if (opts.status) {
            where.push('status = ?');
            params.push(opts.status);
        }
        const whereSql = where.join(' AND ');
        const identitySql = DatabaseService.SCAN_IDENTITY_SQL;

        // Grouped history caps rows per digest identity so a hot digest cannot
        // drown out others. Exact imageRef or imageDigest deep-dives bypass the
        // cap so operators can page past retention.
        const applyPerImageCap = !opts.imageRef && !opts.imageDigest;
        const parsedLimit = parseInt(this.getGlobalSettings()['scan_history_per_image_limit'] ?? '50', 10);
        const perImageLimit = parsedLimit > 0 ? parsedLimit : 50;

        if (!applyPerImageCap) {
            const total = (
                this.db
                    .prepare(`SELECT COUNT(*) as cnt FROM vulnerability_scans WHERE ${whereSql}`)
                    .get(...(params as never[])) as { cnt: number }
            ).cnt;
            const items = this.db
                .prepare(
                    `SELECT * FROM vulnerability_scans WHERE ${whereSql} ORDER BY scanned_at DESC LIMIT ? OFFSET ?`,
                )
                .all(...(params as never[]), limit, offset) as VulnerabilityScan[];
            return { items, total, cappedIdentities: [], perImageLimit };
        }

        const rankedCte = `WITH ranked AS (
            SELECT *, ROW_NUMBER() OVER (PARTITION BY ${identitySql} ORDER BY scanned_at DESC) AS rn
            FROM vulnerability_scans
            WHERE ${whereSql}
        )`;
        const total = (
            this.db
                .prepare(`${rankedCte} SELECT COUNT(*) as cnt FROM ranked WHERE rn <= ?`)
                .get(...(params as never[]), perImageLimit) as { cnt: number }
        ).cnt;
        const items = this.db
            .prepare(
                `${rankedCte} SELECT id, node_id, image_ref, image_digest, scanned_at,
                    total_vulnerabilities, critical_count, high_count, medium_count, low_count,
                    unknown_count, fixable_count, secret_count, misconfig_count, scanners_used,
                    highest_severity, os_info, packages_read, trivy_version, scan_duration_ms, triggered_by,
                    status, error, stack_context, policy_evaluation
                 FROM ranked WHERE rn <= ?
                 ORDER BY scanned_at DESC LIMIT ? OFFSET ?`,
            )
            .all(...(params as never[]), perImageLimit, limit, offset) as VulnerabilityScan[];

        // Cap metadata keyed by digest identity. displayRef is the newest
        // image_ref in the bucket so UI copy stays accurate when multiple tags
        // share one digest. `>=` matches the daily prune keeping each identity
        // at exactly perImageLimit rows.
        const cappedRows = this.db
            .prepare(
                `WITH buckets AS (
                    SELECT
                      ${identitySql} AS identity_key,
                      image_ref,
                      image_digest,
                      COUNT(*) OVER (PARTITION BY ${identitySql}) AS cnt,
                      ROW_NUMBER() OVER (PARTITION BY ${identitySql} ORDER BY scanned_at DESC) AS rn
                    FROM vulnerability_scans
                    WHERE ${whereSql}
                  )
                  SELECT identity_key AS key,
                    CASE WHEN NULLIF(TRIM(image_digest), '') IS NOT NULL THEN 'digest' ELSE 'ref' END AS kind,
                    image_ref AS displayRef
                  FROM buckets
                  WHERE rn = 1 AND cnt >= ?`,
            )
            .all(...(params as never[]), perImageLimit) as Array<{
                key: string;
                kind: 'digest' | 'ref';
                displayRef: string;
            }>;

        return { items, total, cappedIdentities: cappedRows, perImageLimit };
    }

    /**
     * Per-identity scan history pruner. For each (node_id, digest-or-ref
     * identity), keep the newest N scans and delete older rows plus child
     * findings. The three finding tables also cascade from vulnerability_scans
     * (deleteOldScans relies on that); here they are deleted explicitly as well.
     * The subquery is self-contained to stay under SQLITE_MAX_VARIABLE_NUMBER
     * on large first-run backlogs.
     */
    public pruneScanHistoryPerImage(perImageLimit: number): number {
        const limit = Math.max(1, Math.floor(perImageLimit));
        const identitySql = DatabaseService.SCAN_IDENTITY_SQL;
        const overflowSubquery = `SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (
              PARTITION BY node_id, ${identitySql} ORDER BY scanned_at DESC
            ) AS rn
            FROM vulnerability_scans
          ) WHERE rn > ?`;
        const deleteChild = (table: string) =>
            this.db
                .prepare(`DELETE FROM ${table} WHERE scan_id IN (${overflowSubquery})`)
                .run(limit);
        const deleteParent = this.db.prepare(
            `DELETE FROM vulnerability_scans WHERE id IN (${overflowSubquery})`,
        );

        const txn = this.db.transaction(() => {
            deleteChild('vulnerability_details');
            deleteChild('secret_findings');
            deleteChild('misconfig_findings');
            return deleteParent.run(limit).changes;
        });
        return txn();
    }

    /**
     * Distinct image_refs that have at least one scan row for a node. Used by
     * the orphan-scan reconciler to compare stored scans against the artifacts
     * (images, stacks) that still exist on the host.
     */
    public getDistinctScanImageRefs(nodeId: number): string[] {
        return (
            this.db
                .prepare(
                    'SELECT DISTINCT image_ref FROM vulnerability_scans WHERE node_id = ?',
                )
                .all(nodeId) as Array<{ image_ref: string }>
        ).map((r) => r.image_ref);
    }

    /** The digests of the images one stored name stands for on a node. */
    public getScanDigests(nodeId: number, imageRef: string): string[] {
        return (
            this.db
                .prepare(
                    'SELECT DISTINCT image_digest FROM vulnerability_scans WHERE node_id = ? AND image_ref = ? AND image_digest IS NOT NULL',
                )
                .all(nodeId, imageRef) as Array<{ image_digest: string }>
        ).map((r) => r.image_digest);
    }

    /**
     * Delete every scan (and its findings) for one (node_id, image_ref). Used
     * to purge scans whose artifact is gone. The findings are deleted
     * explicitly, although they also cascade (see pruneScanHistoryPerImage).
     * Returns the parent rows removed; idempotent (0 when nothing matches).
     */
    public deleteScansByImageRef(nodeId: number, imageRef: string): number {
        const idSubquery =
            'SELECT id FROM vulnerability_scans WHERE node_id = ? AND image_ref = ?';
        const deleteChild = (table: string) =>
            this.db
                .prepare(`DELETE FROM ${table} WHERE scan_id IN (${idSubquery})`)
                .run(nodeId, imageRef);
        const deleteParent = this.db.prepare(
            'DELETE FROM vulnerability_scans WHERE node_id = ? AND image_ref = ?',
        );
        const txn = this.db.transaction(() => {
            deleteChild('vulnerability_details');
            deleteChild('secret_findings');
            deleteChild('misconfig_findings');
            return deleteParent.run(nodeId, imageRef).changes;
        });
        return txn();
    }

    /**
     * Purge the compose-config (misconfig) scans for a deleted stack, keyed by
     * the `stack:<name>` image_ref convention used by scanComposeStack.
     */
    public deleteStackScans(nodeId: number, stackName: string): number {
        return this.deleteScansByImageRef(nodeId, `stack:${stackName}`);
    }

    public getLatestScanForImage(
        nodeId: number,
        imageRef: string,
    ): VulnerabilityScan | null {
        return (
            (this.db
                .prepare(
                    'SELECT * FROM vulnerability_scans WHERE node_id = ? AND image_ref = ? ORDER BY scanned_at DESC LIMIT 1',
                )
                .get(nodeId, imageRef) as VulnerabilityScan | undefined) ?? null
        );
    }

    public getLatestScanSummaryByImageRefs(
        nodeId: number,
        imageRefs: string[],
    ): Map<string, { total: number; critical: number; high: number; scannedAt: number; packagesRead: boolean | null }> {
        const summary = new Map<string, { total: number; critical: number; high: number; scannedAt: number; packagesRead: boolean | null }>();
        if (imageRefs.length === 0) return summary;

        // Only a finished scan that ran the vulnerability scanner speaks for an image:
        // a newer config-only or in-progress row has zero counts that mean nothing.
        const refPlaceholders = imageRefs.map(() => '?').join(',');
        const setPlaceholders = VULN_BEARING_SCANNER_SETS.map(() => '?').join(', ');
        const rows = this.db
            .prepare(
                `SELECT image_ref, total_vulnerabilities, critical_count, high_count, scanned_at,
                    CASE WHEN packages_read IS NOT NULL THEN packages_read
                         WHEN os_info IS NOT NULL THEN 1 END AS packages_read
                 FROM vulnerability_scans v1
                 WHERE node_id = ?
                   AND image_ref IN (${refPlaceholders})
                   AND status = 'completed' AND scanners_used IN (${setPlaceholders})
                   AND scanned_at = (
                     SELECT MAX(scanned_at) FROM vulnerability_scans v2
                     WHERE v2.node_id = v1.node_id AND v2.image_ref = v1.image_ref
                       AND v2.status = 'completed' AND v2.scanners_used IN (${setPlaceholders})
                   )`,
            )
            .all(nodeId, ...imageRefs, ...VULN_BEARING_SCANNER_SETS, ...VULN_BEARING_SCANNER_SETS) as Array<{
                image_ref: string;
                total_vulnerabilities: number;
                critical_count: number;
                high_count: number;
                scanned_at: number;
                packages_read: number | null;
            }>;

        for (const row of rows) {
            summary.set(row.image_ref, {
                total: row.total_vulnerabilities,
                critical: row.critical_count,
                high: row.high_count,
                scannedAt: row.scanned_at,
                packagesRead: row.packages_read == null ? null : row.packages_read === 1,
            });
        }
        return summary;
    }

    /**
     * Latest completed scan for a digest, optionally restricted to the platform
     * whose image it read.
     *
     * A multi-arch reference stores every child under the same index digest.
     * The gate and every scan of a local image pass the platform so one child's
     * row cannot answer for another; only a caller that cannot name the child
     * omits it and keeps the historical digest-only lookup.
     */
    public getLatestScanByDigest(
        digest: string,
        scannersUsed?: string,
        platform?: string,
    ): VulnerabilityScan | null {
        if (!digest) return null;
        const clauses = ["image_digest = ?", "status = 'completed'"];
        const params: unknown[] = [digest];
        if (scannersUsed) {
            clauses.push('scanners_used = ?');
            params.push(scannersUsed);
        }
        if (platform) {
            clauses.push('platform = ?');
            params.push(platform);
        }
        return (
            (this.db
                .prepare(
                    `SELECT * FROM vulnerability_scans WHERE ${clauses.join(' AND ')} ORDER BY scanned_at DESC LIMIT 1`,
                )
                .get(...(params as never[])) as VulnerabilityScan | undefined) ?? null
        );
    }

    /**
     * Latest completed scan for a digest on one node.
     *
     * Scan rows are per node; a cache lookup that ignores `node_id` can answer
     * with another node's row. The scan detail routes reject such a row
     * (`scan.node_id !== req.nodeId`), so a manual scan that reused it would
     * hand the client a 404. The gate also must not let one node's scan stand in
     * for another node's image/platform. Callers that deliberately want the
     * historical all-nodes lookup keep `getLatestScanByDigest`.
     */
    public getLatestScanByDigestForNode(
        digest: string,
        nodeId: number,
        scannersUsed?: string,
        platform?: string,
        storedAs?: string,
    ): VulnerabilityScan | null {
        if (!digest) return null;
        // A row stored under a service name instead of an image reference (the
        // image of a project with decrypted values) answers only for a scan
        // stored under that same name (`storedAs`): the image would otherwise
        // never get a row under its own name.
        const clauses = ["image_digest = ?", "node_id = ?", "status = 'completed'", `(image_ref NOT LIKE '${SERVICE_NAMED_SCAN_SQL_LIKE}' OR image_ref = ?)`];
        const params: unknown[] = [digest, nodeId, storedAs ?? null];
        if (scannersUsed) {
            clauses.push('scanners_used = ?');
            params.push(scannersUsed);
        }
        if (platform) {
            clauses.push('platform = ?');
            params.push(platform);
        }
        return (
            (this.db
                .prepare(
                    `SELECT * FROM vulnerability_scans WHERE ${clauses.join(' AND ')} ORDER BY scanned_at DESC LIMIT 1`,
                )
                .get(...(params as never[])) as VulnerabilityScan | undefined) ?? null
        );
    }

    /**
     * Latest completed vulnerability-bearing scan for a digest ON A SPECIFIC NODE.
     *
     * Unlike getLatestScanByDigest, this filters by node_id so a read-only
     * response never surfaces a scan (or scan id) produced on another node, and
     * it restricts to scanner sets that actually ran the vulnerability scanner so
     * a secret-only or config scan is not mistaken for a clean vuln scan.
     */
    public getLatestVulnScanByDigestForNode(digest: string, nodeId: number): VulnerabilityScan | null {
        if (!digest) return null;
        const placeholders = VULN_BEARING_SCANNER_SETS.map(() => '?').join(', ');
        return (
            (this.db
                .prepare(
                    `SELECT * FROM vulnerability_scans WHERE image_digest = ? AND node_id = ? AND status = 'completed' AND scanners_used IN (${placeholders}) ORDER BY scanned_at DESC LIMIT 1`,
                )
                .get(digest, nodeId, ...VULN_BEARING_SCANNER_SETS) as VulnerabilityScan | undefined) ?? null
        );
    }

    /**
     * Delete one scan and its child findings. Used to discard the placeholder
     * row a caller opened before discovering the scan is served from cache: the
     * cached row is the history entry, and a placeholder left behind would
     * duplicate the same image, digest and timestamp. Idempotent (0 when the row
     * is already gone).
     */
    public deleteVulnerabilityScan(id: number): number {
        const deleteChild = (table: string) =>
            this.db.prepare(`DELETE FROM ${table} WHERE scan_id = ?`).run(id);
        const txn = this.db.transaction(() => {
            deleteChild('vulnerability_details');
            deleteChild('secret_findings');
            deleteChild('misconfig_findings');
            return this.db.prepare('DELETE FROM vulnerability_scans WHERE id = ?').run(id).changes;
        });
        return txn();
    }

    public deleteOldScans(olderThanMs: number): number {
        const cutoff = Date.now() - olderThanMs;
        const result = this.db
            .prepare('DELETE FROM vulnerability_scans WHERE scanned_at < ?')
            .run(cutoff);
        return result.changes;
    }

    public markStaleScansAsFailed(olderThanMs: number): number {
        const cutoff = Date.now() - olderThanMs;
        const result = this.db
            .prepare(
                `UPDATE vulnerability_scans
                 SET status = 'failed',
                     error = 'Scan did not complete within expected time',
                     scan_duration_ms = ? - scanned_at
                 WHERE status = 'in_progress' AND scanned_at < ?`,
            )
            .run(Date.now(), cutoff);
        return result.changes;
    }

    public isImageBeingScanned(nodeId: number, imageRef: string): boolean {
        const row = this.db
            .prepare(
                "SELECT id FROM vulnerability_scans WHERE node_id = ? AND image_ref = ? AND status = 'in_progress' LIMIT 1",
            )
            .get(nodeId, imageRef);
        return !!row;
    }

    public insertVulnerabilityDetails(
        scanId: number,
        details: Array<Omit<VulnerabilityDetail, 'id' | 'scan_id'>>,
    ): void {
        if (details.length === 0) return;
        const stmt = this.db.prepare(
            `INSERT INTO vulnerability_details (
                scan_id, vulnerability_id, pkg_name, installed_version,
                fixed_version, severity, title, description, primary_url,
                status, cvss_score, cvss_vector, cvss_source, vendor_severity,
                purl, pkg_path, layer_digest
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const txn = this.db.transaction((rows: typeof details) => {
            for (const d of rows) {
                stmt.run(
                    scanId,
                    d.vulnerability_id,
                    d.pkg_name,
                    d.installed_version,
                    d.fixed_version,
                    d.severity,
                    d.title,
                    d.description,
                    d.primary_url,
                    d.status ?? null,
                    d.cvss_score ?? null,
                    d.cvss_vector ?? null,
                    d.cvss_source ?? null,
                    d.vendor_severity ?? null,
                    d.purl ?? null,
                    d.pkg_path ?? null,
                    d.layer_digest ?? null,
                );
            }
        });
        txn(details);
    }

    public getVulnerabilityDetails(
        scanId: number,
        opts: { severity?: VulnSeverity; limit?: number; offset?: number } = {},
    ): { items: VulnerabilityDetail[]; total: number } {
        const limit = Math.max(1, Math.min(opts.limit ?? 100, 1000));
        const offset = Math.max(0, opts.offset ?? 0);
        const where = ['scan_id = ?'];
        const params: unknown[] = [scanId];
        if (opts.severity) {
            where.push('severity = ?');
            params.push(opts.severity);
        }
        const whereSql = where.join(' AND ');
        const total = (
            this.db
                .prepare(`SELECT COUNT(*) as cnt FROM vulnerability_details WHERE ${whereSql}`)
                .get(...(params as never[])) as { cnt: number }
        ).cnt;
        const severityOrder = `CASE severity
            WHEN 'CRITICAL' THEN 0
            WHEN 'HIGH' THEN 1
            WHEN 'MEDIUM' THEN 2
            WHEN 'LOW' THEN 3
            ELSE 4 END`;
        const items = this.db
            .prepare(
                `SELECT * FROM vulnerability_details WHERE ${whereSql} ORDER BY ${severityOrder}, pkg_name LIMIT ? OFFSET ?`,
            )
            .all(...(params as never[]), limit, offset) as VulnerabilityDetail[];
        return { items, total };
    }

    /**
     * All findings for a scan, unpaginated. Used by the pre-deploy policy gate
     * to re-derive severity from suppression-filtered findings, where every row
     * must be considered rather than a single display page.
     */
    public getAllVulnerabilityDetails(scanId: number): VulnerabilityDetail[] {
        return this.db
            .prepare('SELECT * FROM vulnerability_details WHERE scan_id = ?')
            .all(scanId) as VulnerabilityDetail[];
    }

    public insertSecretFindings(
        scanId: number,
        findings: Array<Omit<SecretFinding, 'id' | 'scan_id'>>,
    ): void {
        if (findings.length === 0) return;
        const stmt = this.db.prepare(
            `INSERT INTO secret_findings (
                scan_id, rule_id, category, severity, title, target, start_line, end_line, match_excerpt
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const txn = this.db.transaction((rows: typeof findings) => {
            for (const f of rows) {
                stmt.run(
                    scanId,
                    f.rule_id,
                    f.category,
                    f.severity,
                    f.title,
                    f.target,
                    f.start_line,
                    f.end_line,
                    f.match_excerpt,
                );
            }
        });
        txn(findings);
    }

    public getSecretFindings(
        scanId: number,
        opts: { severity?: VulnSeverity; limit?: number; offset?: number } = {},
    ): { items: SecretFinding[]; total: number } {
        const limit = Math.max(1, Math.min(opts.limit ?? 100, 1000));
        const offset = Math.max(0, opts.offset ?? 0);
        const where = ['scan_id = ?'];
        const params: unknown[] = [scanId];
        if (opts.severity) {
            where.push('severity = ?');
            params.push(opts.severity);
        }
        const whereSql = where.join(' AND ');
        const total = (
            this.db
                .prepare(`SELECT COUNT(*) as cnt FROM secret_findings WHERE ${whereSql}`)
                .get(...(params as never[])) as { cnt: number }
        ).cnt;
        const severityOrder = `CASE severity
            WHEN 'CRITICAL' THEN 0
            WHEN 'HIGH' THEN 1
            WHEN 'MEDIUM' THEN 2
            WHEN 'LOW' THEN 3
            ELSE 4 END`;
        const items = this.db
            .prepare(
                `SELECT * FROM secret_findings WHERE ${whereSql} ORDER BY ${severityOrder}, target LIMIT ? OFFSET ?`,
            )
            .all(...(params as never[]), limit, offset) as SecretFinding[];
        return { items, total };
    }

    public insertMisconfigFindings(
        scanId: number,
        findings: Array<Omit<MisconfigFinding, 'id' | 'scan_id'>>,
    ): void {
        if (findings.length === 0) return;
        const stmt = this.db.prepare(
            `INSERT INTO misconfig_findings (
                scan_id, rule_id, check_id, severity, title, message, resolution, target, primary_url
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const txn = this.db.transaction((rows: typeof findings) => {
            for (const f of rows) {
                stmt.run(
                    scanId,
                    f.rule_id,
                    f.check_id,
                    f.severity,
                    f.title,
                    f.message,
                    f.resolution,
                    f.target,
                    f.primary_url,
                );
            }
        });
        txn(findings);
    }

    public getMisconfigFindings(
        scanId: number,
        opts: { severity?: VulnSeverity; limit?: number; offset?: number } = {},
    ): { items: MisconfigFinding[]; total: number } {
        const limit = Math.max(1, Math.min(opts.limit ?? 100, 1000));
        const offset = Math.max(0, opts.offset ?? 0);
        const where = ['scan_id = ?'];
        const params: unknown[] = [scanId];
        if (opts.severity) {
            where.push('severity = ?');
            params.push(opts.severity);
        }
        const whereSql = where.join(' AND ');
        const total = (
            this.db
                .prepare(`SELECT COUNT(*) as cnt FROM misconfig_findings WHERE ${whereSql}`)
                .get(...(params as never[])) as { cnt: number }
        ).cnt;
        const severityOrder = `CASE severity
            WHEN 'CRITICAL' THEN 0
            WHEN 'HIGH' THEN 1
            WHEN 'MEDIUM' THEN 2
            WHEN 'LOW' THEN 3
            ELSE 4 END`;
        const items = this.db
            .prepare(
                `SELECT * FROM misconfig_findings WHERE ${whereSql} ORDER BY ${severityOrder}, target LIMIT ? OFFSET ?`,
            )
            .all(...(params as never[]), limit, offset) as MisconfigFinding[];
        return { items, total };
    }

    public getImageScanSummaries(nodeId: number): Record<string, ScanSummary> {
        // The per-image row is the latest scan overall (so a secret-only or
        // compose/config scan still contributes its secret/misconfig counts and
        // staleness), but the vulnerability counts are sourced from the latest
        // VULN-bearing scan via a LEFT JOIN. Without this, a newer secret-only
        // node scan would clobber an image's Critical/High posture to zero.
        const placeholders = VULN_BEARING_SCANNER_SETS.map(() => '?').join(', ');
        const rows = this.db
            .prepare(
                `SELECT base.image_ref, base.scanned_at,
                    base.secret_count, base.misconfig_count,
                    COALESCE(vuln.scan_id, base.id) AS scan_id,
                    COALESCE(vuln.highest_severity, base.highest_severity) AS highest_severity,
                    COALESCE(vuln.total_vulnerabilities, 0) AS total_vulnerabilities,
                    COALESCE(vuln.critical_count, 0) AS critical_count,
                    COALESCE(vuln.high_count, 0) AS high_count,
                    COALESCE(vuln.medium_count, 0) AS medium_count,
                    COALESCE(vuln.low_count, 0) AS low_count,
                    COALESCE(vuln.unknown_count, 0) AS unknown_count,
                    COALESCE(vuln.fixable_count, 0) AS fixable_count,
                    vuln.os_info AS os_info,
                    CASE WHEN vuln.packages_read IS NOT NULL THEN vuln.packages_read
                         WHEN vuln.os_info IS NOT NULL THEN 1 END AS packages_read
                 FROM vulnerability_scans base
                 INNER JOIN (
                   SELECT image_ref, MAX(scanned_at) AS max_scanned
                   FROM vulnerability_scans
                   WHERE node_id = ? AND status = 'completed'
                   GROUP BY image_ref
                 ) latest ON latest.image_ref = base.image_ref AND latest.max_scanned = base.scanned_at
                 LEFT JOIN (
                   SELECT v.image_ref, v.id AS scan_id, v.highest_severity, v.total_vulnerabilities, v.critical_count,
                          v.high_count, v.medium_count, v.low_count, v.unknown_count, v.fixable_count,
                          v.os_info, v.packages_read
                   FROM vulnerability_scans v
                   INNER JOIN (
                     SELECT image_ref, MAX(scanned_at) AS max_scanned
                     FROM vulnerability_scans
                     WHERE node_id = ? AND status = 'completed' AND scanners_used IN (${placeholders})
                     GROUP BY image_ref
                   ) lv ON lv.image_ref = v.image_ref AND lv.max_scanned = v.scanned_at
                   WHERE v.node_id = ? AND v.status = 'completed' AND v.scanners_used IN (${placeholders})
                 ) vuln ON vuln.image_ref = base.image_ref
                 WHERE base.node_id = ? AND base.status = 'completed'
                   AND base.image_ref NOT LIKE '${SENCHO_ROLLBACK_HOLD_SQL_LIKE}'
                   AND base.image_ref NOT LIKE '${SERVICE_NAMED_SCAN_SQL_LIKE}'`,
            )
            .all(nodeId, nodeId, ...VULN_BEARING_SCANNER_SETS, nodeId, ...VULN_BEARING_SCANNER_SETS, nodeId) as Array<{
                image_ref: string;
                scan_id: number;
                highest_severity: VulnSeverity | null;
                total_vulnerabilities: number;
                critical_count: number;
                high_count: number;
                medium_count: number;
                low_count: number;
                unknown_count: number;
                fixable_count: number;
                secret_count: number;
                misconfig_count: number;
                scanned_at: number;
                os_info: string | null;
                packages_read: number | null;
            }>;
        const out: Record<string, ScanSummary> = {};
        for (const r of rows) {
            out[r.image_ref] = {
                image_ref: r.image_ref,
                highest_severity: r.highest_severity,
                total: r.total_vulnerabilities,
                critical: r.critical_count,
                high: r.high_count,
                medium: r.medium_count,
                low: r.low_count,
                unknown: r.unknown_count,
                fixable: r.fixable_count,
                secret_count: r.secret_count,
                misconfig_count: r.misconfig_count,
                scanned_at: r.scanned_at,
                scan_id: r.scan_id,
                os_info: r.os_info ?? null,
                packages_read: r.packages_read == null ? null : r.packages_read === 1,
            };
        }
        return out;
    }

    /**
     * Critical/High vulnerability findings from the latest completed scan per
     * image on a node, for read-time posture math (suppression-aware fixable and
     * accepted counts). Selects only the identity columns posture needs and is
     * capped: `truncated` is set when the cap is hit so the caller can mark the
     * posture partial rather than silently undercount. Phase 2 intentionally
     * omits `status` (added by the findings-enrichment phase) so this runs
     * standalone against a not-yet-migrated `vulnerability_details`.
     */
    public getLatestCritHighVulnFindingsForNode(
        nodeId: number,
        limit = 5000,
    ): {
        items: Array<{ image_ref: string; vulnerability_id: string; pkg_name: string; fixed_version: string | null }>;
        truncated: boolean;
    } {
        const placeholders = VULN_BEARING_SCANNER_SETS.map(() => '?').join(', ');
        const rows = this.db
            .prepare(
                `SELECT vs.image_ref, vd.vulnerability_id, vd.pkg_name, vd.fixed_version
                 FROM vulnerability_details vd
                 INNER JOIN vulnerability_scans vs ON vs.id = vd.scan_id
                 INNER JOIN (
                   SELECT image_ref, MAX(scanned_at) AS max_scanned
                   FROM vulnerability_scans
                   WHERE node_id = ? AND status = 'completed' AND scanners_used IN (${placeholders})
                     AND image_ref NOT LIKE '${SENCHO_ROLLBACK_HOLD_SQL_LIKE}'
                     AND image_ref NOT LIKE '${SERVICE_NAMED_SCAN_SQL_LIKE}'
                   GROUP BY image_ref
                 ) latest ON latest.image_ref = vs.image_ref AND latest.max_scanned = vs.scanned_at
                 WHERE vs.node_id = ? AND vs.status = 'completed' AND vs.scanners_used IN (${placeholders})
                   AND vs.image_ref NOT LIKE '${SENCHO_ROLLBACK_HOLD_SQL_LIKE}'
                   AND vs.image_ref NOT LIKE '${SERVICE_NAMED_SCAN_SQL_LIKE}'
                   AND vd.severity IN ('CRITICAL', 'HIGH')
                 LIMIT ?`,
            )
            .all(nodeId, ...VULN_BEARING_SCANNER_SETS, nodeId, ...VULN_BEARING_SCANNER_SETS, limit + 1) as Array<{
                image_ref: string;
                vulnerability_id: string;
                pkg_name: string;
                fixed_version: string | null;
            }>;
        const truncated = rows.length > limit;
        return { items: truncated ? rows.slice(0, limit) : rows, truncated };
    }

    /**
     * Known-exploited (CISA KEV) findings at ANY severity from the latest
     * completed vuln-bearing scan per image, for the `knownExploited` posture
     * fact. The deploy gate blocks a KEV regardless of severity, so this is not
     * restricted to Critical/High the way the fixable/triage helpers are.
     * Suppression filtering is applied by the caller at read time. Same bounded
     * shape as `getLatestCritHighVulnFindingsForNode`.
     */
    public getLatestKevFindingsForNode(
        nodeId: number,
        limit = 5000,
    ): {
        items: Array<{ image_ref: string; vulnerability_id: string; pkg_name: string; fixed_version: string | null }>;
        truncated: boolean;
    } {
        const placeholders = VULN_BEARING_SCANNER_SETS.map(() => '?').join(', ');
        const rows = this.db
            .prepare(
                `SELECT vs.image_ref, vd.vulnerability_id, vd.pkg_name, vd.fixed_version
                 FROM vulnerability_details vd
                 INNER JOIN vulnerability_scans vs ON vs.id = vd.scan_id
                 INNER JOIN cve_intel ci ON ci.cve_id = vd.vulnerability_id AND ci.kev = 1
                 INNER JOIN (
                   SELECT image_ref, MAX(scanned_at) AS max_scanned
                   FROM vulnerability_scans
                   WHERE node_id = ? AND status = 'completed' AND scanners_used IN (${placeholders})
                     AND image_ref NOT LIKE '${SENCHO_ROLLBACK_HOLD_SQL_LIKE}'
                     AND image_ref NOT LIKE '${SERVICE_NAMED_SCAN_SQL_LIKE}'
                   GROUP BY image_ref
                 ) latest ON latest.image_ref = vs.image_ref AND latest.max_scanned = vs.scanned_at
                 WHERE vs.node_id = ? AND vs.status = 'completed' AND vs.scanners_used IN (${placeholders})
                   AND vs.image_ref NOT LIKE '${SENCHO_ROLLBACK_HOLD_SQL_LIKE}'
                   AND vs.image_ref NOT LIKE '${SERVICE_NAMED_SCAN_SQL_LIKE}'
                 LIMIT ?`,
            )
            .all(nodeId, ...VULN_BEARING_SCANNER_SETS, nodeId, ...VULN_BEARING_SCANNER_SETS, limit + 1) as Array<{
                image_ref: string;
                vulnerability_id: string;
                pkg_name: string;
                fixed_version: string | null;
            }>;
        const truncated = rows.length > limit;
        return { items: truncated ? rows.slice(0, limit) : rows, truncated };
    }

    /**
     * High-severity misconfiguration findings from the latest completed scan per
     * image on a node, for the acknowledgement-aware `dangerousCompose` posture
     * fact. Same bounded shape as `getLatestCritHighVulnFindingsForNode`.
     */
    public getLatestHighMisconfigFindingsForNode(
        nodeId: number,
        limit = 5000,
    ): { items: Array<{ rule_id: string; stack_context: string | null }>; truncated: boolean } {
        const rows = this.db
            .prepare(
                `SELECT mf.rule_id, vs.stack_context
                 FROM misconfig_findings mf
                 INNER JOIN vulnerability_scans vs ON vs.id = mf.scan_id
                 INNER JOIN (
                   SELECT image_ref, MAX(scanned_at) AS max_scanned
                   FROM vulnerability_scans
                   WHERE node_id = ? AND status = 'completed'
                   GROUP BY image_ref
                 ) latest ON latest.image_ref = vs.image_ref AND latest.max_scanned = vs.scanned_at
                 WHERE vs.node_id = ? AND vs.status = 'completed'
                   AND mf.severity IN ('CRITICAL', 'HIGH')
                 LIMIT ?`,
            )
            .all(nodeId, nodeId, limit + 1) as Array<{ rule_id: string; stack_context: string | null }>;
        const truncated = rows.length > limit;
        return { items: truncated ? rows.slice(0, limit) : rows, truncated };
    }

    /**
     * Critical/High findings (plus known-exploited findings at any severity)
     * from the latest completed scan per image, with the severity + CVSS the
     * overview's exploit-intel charts need. Same bounded shape as
     * getLatestCritHighVulnFindingsForNode (single latest-per-image JOIN, capped,
     * `truncated` flagged). A KEV finding gates a deploy regardless of its
     * severity, so a Medium/Low KEV is selected here (via the cve_intel join) to
     * match the gate. Intel (KEV/EPSS) and suppression filtering are applied by
     * the caller at read time.
     */
    public getLatestCritHighFindingsWithCvssForNode(
        nodeId: number,
        limit = 2000,
    ): {
        items: Array<{
            image_ref: string;
            scan_id: number;
            vulnerability_id: string;
            pkg_name: string;
            severity: VulnSeverity;
            cvss_score: number | null;
            fixed_version: string | null;
        }>;
        truncated: boolean;
    } {
        const placeholders = VULN_BEARING_SCANNER_SETS.map(() => '?').join(', ');
        const rows = this.db
            .prepare(
                `SELECT vs.image_ref, vs.id AS scan_id, vd.vulnerability_id, vd.pkg_name,
                        vd.severity, vd.cvss_score, vd.fixed_version
                 FROM vulnerability_details vd
                 INNER JOIN vulnerability_scans vs ON vs.id = vd.scan_id
                 LEFT JOIN cve_intel ci ON ci.cve_id = vd.vulnerability_id
                 INNER JOIN (
                   SELECT image_ref, MAX(scanned_at) AS max_scanned
                   FROM vulnerability_scans
                   WHERE node_id = ? AND status = 'completed' AND scanners_used IN (${placeholders})
                     AND image_ref NOT LIKE '${SENCHO_ROLLBACK_HOLD_SQL_LIKE}'
                     AND image_ref NOT LIKE '${SERVICE_NAMED_SCAN_SQL_LIKE}'
                   GROUP BY image_ref
                 ) latest ON latest.image_ref = vs.image_ref AND latest.max_scanned = vs.scanned_at
                 WHERE vs.node_id = ? AND vs.status = 'completed' AND vs.scanners_used IN (${placeholders})
                   AND vs.image_ref NOT LIKE '${SENCHO_ROLLBACK_HOLD_SQL_LIKE}'
                   AND vs.image_ref NOT LIKE '${SERVICE_NAMED_SCAN_SQL_LIKE}'
                   AND (vd.severity IN ('CRITICAL', 'HIGH') OR ci.kev = 1)
                 -- Rank by the same exploitation-risk tiers the overview list
                 -- displays (SecurityCharts exploitTier, "assume it's automatable"):
                 -- known-exploited (KEV) > elevated EPSS > unknown EPSS > known-low
                 -- EPSS. A finding with no EPSS evidence outranks one shown unlikely,
                 -- so when the cap truncates it keeps the rows the list ranks highest.
                 -- EPSS desc then CVSS desc break ties within a tier.
                 ORDER BY
                   CASE
                     WHEN ci.kev = 1 THEN 0
                     WHEN ci.epss_score IS NULL THEN 2
                     WHEN ci.epss_score >= ${HIGH_EPSS_THRESHOLD} THEN 1
                     ELSE 3
                   END,
                   COALESCE(ci.epss_score, -1) DESC,
                   COALESCE(vd.cvss_score, -1) DESC
                 LIMIT ?`,
            )
            .all(nodeId, ...VULN_BEARING_SCANNER_SETS, nodeId, ...VULN_BEARING_SCANNER_SETS, limit + 1) as Array<{
                image_ref: string;
                scan_id: number;
                vulnerability_id: string;
                pkg_name: string;
                severity: VulnSeverity;
                cvss_score: number | null;
                fixed_version: string | null;
            }>;
        const truncated = rows.length > limit;
        return { items: truncated ? rows.slice(0, limit) : rows, truncated };
    }

    /**
     * Distinct CVE ids present in stored findings, for the intel service to fetch
     * EPSS only for what exists (EPSS covers CVEs, not GHSA, so filter to CVE-*).
     */
    public getDistinctVulnerabilityCveIds(limit = 20000): string[] {
        const rows = this.db
            .prepare(
                `SELECT DISTINCT vulnerability_id FROM vulnerability_details
                 WHERE vulnerability_id LIKE 'CVE-%' LIMIT ?`,
            )
            .all(limit) as Array<{ vulnerability_id: string }>;
        return rows.map((r) => r.vulnerability_id);
    }

    /**
     * Replace the KEV membership set. Clears kev on every row first, then marks
     * the supplied CVEs, so a CVE removed from CISA's feed stops being flagged.
     * Preserves EPSS columns (ON CONFLICT only touches the kev fields).
     */
    public replaceKev(entries: Array<{ cve_id: string; date_added: string | null }>, now: number): void {
        const clear = this.db.prepare('UPDATE cve_intel SET kev = 0');
        const upsert = this.db.prepare(
            `INSERT INTO cve_intel (cve_id, kev, kev_date, updated_at)
             VALUES (?, 1, ?, ?)
             ON CONFLICT(cve_id) DO UPDATE SET kev = 1, kev_date = excluded.kev_date, updated_at = excluded.updated_at`,
        );
        const txn = this.db.transaction((rows: typeof entries) => {
            clear.run();
            for (const e of rows) upsert.run(e.cve_id, e.date_added, now);
        });
        txn(entries);
    }

    /** Upsert EPSS scores. Preserves kev columns (ON CONFLICT touches only EPSS). */
    public upsertEpss(entries: Array<{ cve_id: string; epss_score: number; epss_percentile: number }>, now: number): void {
        if (entries.length === 0) return;
        const upsert = this.db.prepare(
            `INSERT INTO cve_intel (cve_id, epss_score, epss_percentile, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(cve_id) DO UPDATE SET epss_score = excluded.epss_score,
               epss_percentile = excluded.epss_percentile, updated_at = excluded.updated_at`,
        );
        const txn = this.db.transaction((rows: typeof entries) => {
            for (const e of rows) upsert.run(e.cve_id, e.epss_score, e.epss_percentile, now);
        });
        txn(entries);
    }

    /**
     * Read-time intel join. Returns a map keyed by CVE id for the supplied ids
     * only (chunked to stay under SQLite's bound-parameter ceiling). Absent ids
     * simply have no entry.
     */
    public getCveIntel(cveIds: string[]): Map<string, CveIntel> {
        const out = new Map<string, CveIntel>();
        if (cveIds.length === 0) return out;
        const unique = [...new Set(cveIds)];
        const CHUNK = 900;
        for (let i = 0; i < unique.length; i += CHUNK) {
            const chunk = unique.slice(i, i + CHUNK);
            const placeholders = chunk.map(() => '?').join(', ');
            const rows = this.db
                .prepare(
                    `SELECT cve_id, kev, kev_date, epss_score, epss_percentile
                     FROM cve_intel WHERE cve_id IN (${placeholders})`,
                )
                .all(...chunk) as Array<{
                    cve_id: string;
                    kev: number;
                    kev_date: string | null;
                    epss_score: number | null;
                    epss_percentile: number | null;
                }>;
            for (const r of rows) {
                out.set(r.cve_id, {
                    kev: r.kev === 1,
                    kevDate: r.kev_date,
                    epssScore: r.epss_score,
                    epssPercentile: r.epss_percentile,
                });
            }
        }
        return out;
    }

    /**
     * Uncapped count of scans in a given status for a node. Unlike
     * `getVulnerabilityScans`, this never applies the per-image history cap, so
     * the Security overview reports the true number of (for example) failed
     * scans rather than a capped grouped total.
     */
    public countScansByStatus(nodeId: number, status: VulnScanStatus): number {
        return (
            this.db
                .prepare(
                    'SELECT COUNT(*) AS cnt FROM vulnerability_scans WHERE node_id = ? AND status = ?',
                )
                .get(nodeId, status) as { cnt: number }
        ).cnt;
    }

    /**
     * Daily Critical/High totals for the node over the last `days` days, for the
     * Security overview risk-trend chart. For each calendar day with scans, takes
     * the latest completed scan per image (so a re-scan replaces, not adds) and
     * sums the critical and high counts across images. Days with no scans are
     * omitted from the result.
     */
    public getDailyRiskTrend(
        nodeId: number,
        days = 30,
    ): Array<{ date: string; critical: number; high: number }> {
        const window = Math.max(1, Math.min(days, 365));
        const cutoffMs = Date.now() - window * 24 * 60 * 60 * 1000;
        const rows = this.db
            .prepare(
                `WITH daily_latest AS (
                   SELECT
                     DATE(scanned_at / 1000, 'unixepoch') AS day,
                     image_ref,
                     critical_count,
                     high_count,
                     ROW_NUMBER() OVER (
                       PARTITION BY DATE(scanned_at / 1000, 'unixepoch'), image_ref
                       ORDER BY scanned_at DESC
                     ) AS rn
                   FROM vulnerability_scans
                   WHERE node_id = ? AND status = 'completed' AND scanned_at >= ?
                     AND image_ref NOT LIKE '${SENCHO_ROLLBACK_HOLD_SQL_LIKE}'
                     AND image_ref NOT LIKE '${SERVICE_NAMED_SCAN_SQL_LIKE}'
                 )
                 SELECT day,
                        SUM(critical_count) AS critical,
                        SUM(high_count) AS high
                 FROM daily_latest
                 WHERE rn = 1
                 GROUP BY day
                 ORDER BY day ASC`,
            )
            .all(nodeId, cutoffMs) as Array<{ day: string; critical: number; high: number }>;
        return rows.map((r) => ({ date: r.day, critical: r.critical ?? 0, high: r.high ?? 0 }));
    }

    /**
     * Count of enabled block-on-deploy policies that are eligible to apply to
     * this node: fleet-wide (node_id IS NULL) or scoped to this node. Built on
     * `getScanPoliciesForUi` so a replica never counts policies scoped to a
     * sibling node's identity. Stack-pattern applicability is not evaluated
     * (there is no concrete stack name at overview scope), so this is an
     * approximate "is this node enforcing" indicator, not a per-stack guarantee.
     */
    public countEligibleBlockPolicies(
        nodeId: number,
        role: 'control' | 'replica',
        selfIdentity: string,
    ): number {
        return this.getScanPoliciesForUi(role, selfIdentity).filter(
            (p) =>
                p.enabled === 1 &&
                p.block_on_deploy === 1 &&
                (p.node_id === null || p.node_id === nodeId),
        ).length;
    }

    // --- Scan Policies ---

    public getScanPolicies(): ScanPolicy[] {
        return this.db
            .prepare('SELECT * FROM scan_policies ORDER BY created_at DESC')
            .all() as ScanPolicy[];
    }

    /**
     * Local-only scan policies (created on this instance, not replicated from a
     * control). Used by the fleet sync sender so it never re-replicates rows
     * that came from a control in the first place.
     */
    public getLocalScanPolicies(): ScanPolicy[] {
        return this.db
            .prepare('SELECT * FROM scan_policies WHERE replicated_from_control = 0 ORDER BY created_at DESC')
            .all() as ScanPolicy[];
    }

    /**
     * Variant of `getScanPolicies` for the security-settings UI.
     *
     * On a control instance: returns the full set, identical to
     * `getScanPolicies`.
     *
     * On a replica: returns only the policies that apply to THIS replica.
     * Replicated rows scoped to a different replica's identity (the
     * `node_identity` of a sibling node in the fleet) are filtered out so
     * an operator on Replica A cannot enumerate the names of identity-scoped
     * policies meant for Replica B. Internal evaluators
     * (`getMatchingPolicy`, `evaluateScanAgainstPolicies`) keep using the
     * unfiltered list because they already enforce identity matching at
     * evaluation time.
     */
    public getScanPoliciesForUi(role: 'control' | 'replica', selfIdentity: string): ScanPolicy[] {
        const all = this.getScanPolicies();
        if (role === 'control') return all;
        return all.filter((p) => {
            if (p.replicated_from_control === 0) return true;
            // Fleet-wide replicated rows have an empty node_identity and
            // apply on every replica.
            if (!p.node_identity) return true;
            return p.node_identity === selfIdentity;
        });
    }

    public getScanPolicy(id: number): ScanPolicy | null {
        return (
            (this.db
                .prepare('SELECT * FROM scan_policies WHERE id = ?')
                .get(id) as ScanPolicy | undefined) ?? null
        );
    }

    public createScanPolicy(
        policy: Omit<ScanPolicy, 'id' | 'created_at' | 'updated_at'>,
    ): ScanPolicy {
        const now = Date.now();
        const result = this.db
            .prepare(
                `INSERT INTO scan_policies (name, node_id, node_identity, stack_pattern, max_severity, block_on_deploy, enabled, block_on_severity, block_on_kev, block_on_fixable, replicated_from_control, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                policy.name,
                policy.node_id,
                policy.node_identity ?? '',
                policy.stack_pattern,
                policy.max_severity,
                policy.block_on_deploy,
                policy.enabled,
                policy.block_on_severity,
                policy.block_on_kev,
                policy.block_on_fixable,
                policy.replicated_from_control ?? 0,
                now,
                now,
            );
        return {
            ...policy,
            node_identity: policy.node_identity ?? '',
            replicated_from_control: policy.replicated_from_control ?? 0,
            id: result.lastInsertRowid as number,
            created_at: now,
            updated_at: now,
        };
    }

    public updateScanPolicy(
        id: number,
        updates: Partial<Omit<ScanPolicy, 'id' | 'created_at' | 'updated_at'>>,
    ): ScanPolicy | null {
        const existing = this.getScanPolicy(id);
        if (!existing) return null;
        const ALLOWED_COLUMNS = new Set([
            'name', 'node_id', 'node_identity', 'stack_pattern', 'max_severity',
            'block_on_deploy', 'enabled', 'block_on_severity', 'block_on_kev',
            'block_on_fixable', 'replicated_from_control',
        ]);
        const fields: string[] = [];
        const values: unknown[] = [];
        for (const [key, value] of Object.entries(updates)) {
            if (!ALLOWED_COLUMNS.has(key)) continue;
            fields.push(`${key} = ?`);
            values.push(value);
        }
        if (fields.length === 0) return existing;
        fields.push('updated_at = ?');
        values.push(Date.now());
        values.push(id);
        this.db
            .prepare(`UPDATE scan_policies SET ${fields.join(', ')} WHERE id = ?`)
            .run(...(values as never[]));
        return this.getScanPolicy(id);
    }

    public deleteScanPolicy(id: number): void {
        // policy_evaluation is a JSON blob containing the policyId of the policy
        // that produced it. Clear it on every scan referencing the deleted policy
        // so cached scans no longer report stale violations after the policy is gone.
        const clearEval = this.db.prepare(
            `UPDATE vulnerability_scans
                SET policy_evaluation = NULL
              WHERE json_extract(policy_evaluation, '$.policyId') = ?`,
        );
        const deletePolicy = this.db.prepare('DELETE FROM scan_policies WHERE id = ?');
        const txn = this.db.transaction((policyId: number) => {
            clearEval.run(policyId);
            deletePolicy.run(policyId);
        });
        txn(id);
    }

    /**
     * Replace all policies that were replicated from a control node with the
     * provided rows in a single transaction. Local-only policies (created on
     * this instance directly) are left untouched.
     *
     * Replicated policies always insert with fresh ids on the replica, so any
     * `vulnerability_scans.policy_evaluation` row pointing at a replicated
     * policy from the previous push refers to a now-deleted id. Clear those
     * orphaned cache entries inside the same transaction so a replica's UI
     * stops showing violations from a policy that no longer exists.
     */
    public replaceReplicatedScanPolicies(rows: ScanPolicy[]): void {
        const now = Date.now();
        const deleteStmt = this.db.prepare('DELETE FROM scan_policies WHERE replicated_from_control = 1');
        const insertStmt = this.db.prepare(
            `INSERT INTO scan_policies (name, node_id, node_identity, stack_pattern, max_severity, block_on_deploy, enabled, block_on_severity, block_on_kev, block_on_fixable, replicated_from_control, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        );
        const txn = this.db.transaction((policies: ScanPolicy[]) => {
            deleteStmt.run();
            for (const p of policies) {
                insertStmt.run(
                    p.name,
                    null,
                    p.node_identity ?? '',
                    p.stack_pattern,
                    p.max_severity,
                    p.block_on_deploy,
                    p.enabled,
                    // A legacy control omits the risk columns; default replicated rows
                    // to severity-only so an older control's intent is preserved.
                    p.block_on_severity ?? 1,
                    p.block_on_kev ?? 0,
                    p.block_on_fixable ?? 0,
                    p.created_at ?? now,
                    p.updated_at ?? now,
                );
            }
            this.clearOrphanPolicyEvaluations();
        });
        txn(rows);
    }

    public getMatchingPolicy(
        nodeId: number,
        stackName: string | null,
        selfIdentity: string,
    ): ScanPolicy | null {
        // Filter on node_id at SQL: rows are eligible when fleet-wide
        // (node_id IS NULL) or when locally scoped to this node (node_id = ?).
        // Replicated rows always insert node_id = NULL (see
        // replaceReplicatedScanPolicies), so identity scoping for replicated
        // rows is enforced in `matchesIdentity` below, not in SQL.
        const policies = this.db
            .prepare(
                'SELECT * FROM scan_policies WHERE enabled = 1 AND (node_id IS NULL OR node_id = ?)',
            )
            .all(nodeId) as ScanPolicy[];
        const matchesStack = (pattern: string | null): boolean => {
            if (!pattern) return true;
            if (!stackName) return false;
            return stackPatternMatches(stackName, pattern);
        };
        const matchesIdentity = (p: ScanPolicy): boolean => {
            // Locally created policies (never replicated) apply based on node_id logic already filtered.
            if (p.replicated_from_control === 0) return true;
            // Replicated policies without a specific identity are fleet-wide.
            if (!p.node_identity) return true;
            // Identity-scoped replicated policies only apply to their target instance.
            return p.node_identity === selfIdentity;
        };
        const scoped = policies.filter((p) => matchesStack(p.stack_pattern) && matchesIdentity(p));
        if (scoped.length === 0) return null;
        const isNodeScoped = (p: ScanPolicy): boolean => Boolean(p.node_id) || Boolean(p.node_identity);
        scoped.sort((a, b) => {
            const aNode = isNodeScoped(a);
            const bNode = isNodeScoped(b);
            if (aNode && !bNode) return -1;
            if (!aNode && bNode) return 1;
            if (a.stack_pattern && !b.stack_pattern) return -1;
            if (!a.stack_pattern && b.stack_pattern) return 1;
            // Deterministic tiebreaker: lowest id wins. Two rows in the same
            // scope class (e.g. both fleet-wide stack-wildcard) must resolve
            // to the same policy on every replica, regardless of SQLite row
            // iteration order.
            return a.id - b.id;
        });
        return scoped[0];
    }

    /**
     * Evaluate a completed scan against the matching policy for its node and
     * stack context. Returns the evaluation that should be persisted to the
     * scan row, or null when no policy matches.
     *
     * The result is informational. `violated=false` means a policy matched
     * but the scan was within limits; the UI surfaces a banner only when
     * `violated=true`. Blocking enforcement lives in the pre-deploy gate.
     *
     * `stackContext` defaults to the stack the row was written for. A scan row
     * is shared by every stack that deploys the same image on the node, so a
     * reader asking about one particular stack (the stack whose deploy cited
     * the row) passes that stack to get the verdict of its own policy.
     */
    public evaluateScanAgainstPolicies(
        nodeId: number,
        scan: VulnerabilityScan,
        selfIdentity: string,
        stackContext: string | null = scan.stack_context,
    ): PolicyEvaluation | null {
        const policy = this.getMatchingPolicy(nodeId, stackContext, selfIdentity);
        if (!policy) return null;
        const inputs = policyInputs(policy);
        // The pre-deploy gate filters suppressed findings when this setting is on,
        // so the informational banner honors them too; otherwise the banner could
        // claim a violation the gate would not enforce. With it off, both score the
        // raw findings. (The gate's truncation fail-closed rule stays gate-only;
        // the banner reflects the findings it can read and the gate is
        // authoritative for blocking.)
        const honorSuppressions = this.getGlobalSettings()['deploy_block_honor_suppressions'] === '1';
        let reasons: PolicyBlockReason[];
        const needsDetails = inputs.blockOnKev || inputs.blockOnFixable || honorSuppressions;
        if (!needsDetails) {
            // Severity-only banner from the stored aggregate: no per-finding read.
            const severityHit = inputs.blockOnSeverity && isSeverityAtLeast(scan.highest_severity, policy.max_severity);
            reasons = severityHit ? ['severity'] : [];
        } else {
            const findings = this.getAllVulnerabilityDetails(scan.id);
            const evalSet = honorSuppressions
                ? applySuppressions(findings, scan.image_ref, this.getCveSuppressions()).filter((f) => !f.suppressed)
                : findings;
            const intel = inputs.blockOnKev ? this.getCveIntel(evalSet.map((f) => f.vulnerability_id)) : null;
            reasons = evaluatePolicyRisk(evalSet, (cveId) => intel?.get(cveId)?.kev === true, inputs).reasons;
        }
        return {
            policyId: policy.id,
            policyName: policy.name,
            maxSeverity: policy.max_severity,
            reasons,
            violated: reasons.length > 0,
            evaluatedAt: Date.now(),
        };
    }

    /**
     * Persist a PolicyEvaluation onto a scan row. Pass null to clear.
     * Encoded as JSON so consumers round-trip through parsePolicyEvaluation().
     */
    public setScanPolicyEvaluation(
        scanId: number,
        evaluation: PolicyEvaluation | null,
    ): void {
        const json = evaluation ? JSON.stringify(evaluation) : null;
        this.db
            .prepare('UPDATE vulnerability_scans SET policy_evaluation = ? WHERE id = ?')
            .run(json, scanId);
    }

    // --- Fleet Sync Status ---

    public getFleetSyncStatuses(): FleetSyncStatus[] {
        return this.db
            .prepare('SELECT * FROM fleet_sync_status ORDER BY node_id, resource')
            .all() as FleetSyncStatus[];
    }

    public recordFleetSyncSuccess(nodeId: number, resource: string): void {
        const now = Date.now();
        this.db
            .prepare(
                `INSERT INTO fleet_sync_status (node_id, resource, last_success_at, last_failure_at, last_error,
                                                 sticky_error_code, sticky_error_expected, sticky_error_got)
                 VALUES (?, ?, ?, NULL, NULL, NULL, NULL, NULL)
                 ON CONFLICT(node_id, resource) DO UPDATE SET
                   last_success_at = excluded.last_success_at,
                   last_error = NULL,
                   sticky_error_code = NULL,
                   sticky_error_expected = NULL,
                   sticky_error_got = NULL`,
            )
            .run(nodeId, resource, now);
    }

    public recordFleetSyncFailure(nodeId: number, resource: string, error: string): void {
        const now = Date.now();
        this.db
            .prepare(
                `INSERT INTO fleet_sync_status (node_id, resource, last_failure_at, last_error)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(node_id, resource) DO UPDATE SET
                   last_failure_at = excluded.last_failure_at,
                   last_error = excluded.last_error`,
            )
            .run(nodeId, resource, now, error);
    }

    /**
     * Mark a (node, resource) pair as having hit a non-retriable failure. The
     * retry service skips sticky rows and the push paths short-circuit before
     * any HTTP call. The first such failure still records `last_failure_at` +
     * `last_error` via `recordFleetSyncFailure`; the sticky write is additive.
     *
     * `expected` and `got` carry the fingerprints from a 409
     * CONTROL_IDENTITY_MISMATCH response so the UI can render
     * "anchored to <expected>, this central is <got>" without parsing the
     * error string.
     */
    public setFleetSyncSticky(
        nodeId: number,
        resource: string,
        code: string,
        expected: string | null,
        got: string | null,
    ): void {
        this.db
            .prepare(
                `INSERT INTO fleet_sync_status (node_id, resource, sticky_error_code,
                                                 sticky_error_expected, sticky_error_got)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(node_id, resource) DO UPDATE SET
                   sticky_error_code = excluded.sticky_error_code,
                   sticky_error_expected = excluded.sticky_error_expected,
                   sticky_error_got = excluded.sticky_error_got`,
            )
            .run(nodeId, resource, code, expected, got);
    }

    public getFleetSyncStickyCode(nodeId: number, resource: string): string | null {
        const row = this.db
            .prepare(
                `SELECT sticky_error_code FROM fleet_sync_status
                 WHERE node_id = ? AND resource = ?`,
            )
            .get(nodeId, resource) as { sticky_error_code: string | null } | undefined;
        return row?.sticky_error_code ?? null;
    }

    /**
     * Clear every sticky-error row for one node id. Used by the
     * reset-anchor endpoint after the peer has acknowledged a reanchor; the
     * next push attempt re-tries normally.
     */
    public clearFleetSyncStickyForNode(nodeId: number): void {
        this.db
            .prepare(
                `UPDATE fleet_sync_status
                 SET sticky_error_code = NULL,
                     sticky_error_expected = NULL,
                     sticky_error_got = NULL
                 WHERE node_id = ?`,
            )
            .run(nodeId);
    }

    public getFailedSyncTargets(resource: string, maxAgeMs: number): FleetSyncStatus[] {
        const cutoff = Date.now() - maxAgeMs;
        return this.db
            .prepare(
                `SELECT * FROM fleet_sync_status
                 WHERE resource = ?
                   AND (last_failure_at IS NOT NULL AND last_failure_at > ?)
                   AND (last_success_at IS NULL OR last_success_at < last_failure_at)
                   AND sticky_error_code IS NULL`,
            )
            .all(resource, cutoff) as FleetSyncStatus[];
    }

    // --- CVE Suppressions ---

    public getCveSuppressions(): CveSuppression[] {
        return this.db
            .prepare('SELECT * FROM cve_suppressions ORDER BY cve_id, pkg_name')
            .all() as CveSuppression[];
    }

    /** Local-only CVE suppressions; mirrors `getLocalScanPolicies`. */
    public getLocalCveSuppressions(): CveSuppression[] {
        return this.db
            .prepare('SELECT * FROM cve_suppressions WHERE replicated_from_control = 0 ORDER BY cve_id, pkg_name')
            .all() as CveSuppression[];
    }

    public getCveSuppression(id: number): CveSuppression | null {
        return (
            (this.db.prepare('SELECT * FROM cve_suppressions WHERE id = ?')
                .get(id) as CveSuppression | undefined) ?? null
        );
    }

    public createCveSuppression(
        suppression: Omit<CveSuppression, 'id'>,
    ): CveSuppression {
        const result = this.db
            .prepare(
                `INSERT INTO cve_suppressions
                    (cve_id, pkg_name, image_pattern, reason, created_by, created_at, expires_at, replicated_from_control, status, justification)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                suppression.cve_id,
                suppression.pkg_name,
                suppression.image_pattern,
                suppression.reason,
                suppression.created_by,
                suppression.created_at,
                suppression.expires_at,
                suppression.replicated_from_control ?? 0,
                suppression.status ?? 'accepted',
                suppression.justification ?? null,
            );
        return {
            ...suppression,
            status: suppression.status ?? 'accepted',
            justification: suppression.justification ?? null,
            id: result.lastInsertRowid as number,
        };
    }

    public updateCveSuppression(
        id: number,
        updates: Partial<Pick<CveSuppression, 'reason' | 'image_pattern' | 'expires_at' | 'status' | 'justification'>>,
    ): CveSuppression | null {
        const existing = this.getCveSuppression(id);
        if (!existing) return null;
        const ALLOWED = new Set(['reason', 'image_pattern', 'expires_at', 'status', 'justification']);
        const fields: string[] = [];
        const values: unknown[] = [];
        for (const [key, value] of Object.entries(updates)) {
            if (!ALLOWED.has(key)) continue;
            fields.push(`${key} = ?`);
            values.push(value);
        }
        if (fields.length === 0) return existing;
        values.push(id);
        this.db
            .prepare(`UPDATE cve_suppressions SET ${fields.join(', ')} WHERE id = ?`)
            .run(...(values as never[]));
        return this.getCveSuppression(id);
    }

    public deleteCveSuppression(id: number): void {
        this.db.prepare('DELETE FROM cve_suppressions WHERE id = ?').run(id);
    }

    /**
     * Replace all replicated CVE suppressions in a single transaction.
     * Preserves rows flagged as locally created on this instance.
     */
    public replaceReplicatedCveSuppressions(rows: Array<Omit<CveSuppression, 'id'>>): void {
        const deleteStmt = this.db.prepare('DELETE FROM cve_suppressions WHERE replicated_from_control = 1');
        const insertStmt = this.db.prepare(
            `INSERT INTO cve_suppressions
                (cve_id, pkg_name, image_pattern, reason, created_by, created_at, expires_at, replicated_from_control, status, justification)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        );
        const txn = this.db.transaction((items: Array<Omit<CveSuppression, 'id'>>) => {
            deleteStmt.run();
            for (const s of items) {
                insertStmt.run(
                    s.cve_id,
                    s.pkg_name,
                    s.image_pattern,
                    s.reason,
                    s.created_by,
                    s.created_at,
                    s.expires_at,
                    // Back-compat: a control on an older version omits these in its push.
                    s.status ?? 'accepted',
                    s.justification ?? null,
                );
            }
        });
        txn(rows);
    }

    // --- Misconfig Acknowledgements ---

    public getMisconfigAcknowledgements(): MisconfigAcknowledgement[] {
        return this.db
            .prepare('SELECT * FROM misconfig_acknowledgements ORDER BY rule_id, stack_pattern')
            .all() as MisconfigAcknowledgement[];
    }

    /** Local-only acknowledgements; mirrors `getLocalCveSuppressions`. */
    public getLocalMisconfigAcknowledgements(): MisconfigAcknowledgement[] {
        return this.db
            .prepare('SELECT * FROM misconfig_acknowledgements WHERE replicated_from_control = 0 ORDER BY rule_id, stack_pattern')
            .all() as MisconfigAcknowledgement[];
    }

    public getMisconfigAcknowledgement(id: number): MisconfigAcknowledgement | null {
        return (
            (this.db.prepare('SELECT * FROM misconfig_acknowledgements WHERE id = ?')
                .get(id) as MisconfigAcknowledgement | undefined) ?? null
        );
    }

    public createMisconfigAcknowledgement(
        ack: Omit<MisconfigAcknowledgement, 'id'>,
    ): MisconfigAcknowledgement {
        const result = this.db
            .prepare(
                `INSERT INTO misconfig_acknowledgements
                    (rule_id, stack_pattern, reason, created_by, created_at, expires_at, replicated_from_control)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                ack.rule_id,
                ack.stack_pattern,
                ack.reason,
                ack.created_by,
                ack.created_at,
                ack.expires_at,
                ack.replicated_from_control ?? 0,
            );
        return { ...ack, id: result.lastInsertRowid as number };
    }

    public updateMisconfigAcknowledgement(
        id: number,
        updates: Partial<Pick<MisconfigAcknowledgement, 'reason' | 'stack_pattern' | 'expires_at'>>,
    ): MisconfigAcknowledgement | null {
        const existing = this.getMisconfigAcknowledgement(id);
        if (!existing) return null;
        const ALLOWED = new Set(['reason', 'stack_pattern', 'expires_at']);
        const fields: string[] = [];
        const values: unknown[] = [];
        for (const [key, value] of Object.entries(updates)) {
            if (!ALLOWED.has(key)) continue;
            fields.push(`${key} = ?`);
            values.push(value);
        }
        if (fields.length === 0) return existing;
        values.push(id);
        this.db
            .prepare(`UPDATE misconfig_acknowledgements SET ${fields.join(', ')} WHERE id = ?`)
            .run(...(values as never[]));
        return this.getMisconfigAcknowledgement(id);
    }

    public deleteMisconfigAcknowledgement(id: number): void {
        this.db.prepare('DELETE FROM misconfig_acknowledgements WHERE id = ?').run(id);
    }

    /**
     * Replace all replicated misconfig acknowledgements in a single transaction.
     * Preserves rows flagged as locally created on this instance.
     */
    public replaceReplicatedMisconfigAcknowledgements(
        rows: Array<Omit<MisconfigAcknowledgement, 'id'>>,
    ): void {
        const deleteStmt = this.db.prepare('DELETE FROM misconfig_acknowledgements WHERE replicated_from_control = 1');
        const insertStmt = this.db.prepare(
            `INSERT INTO misconfig_acknowledgements
                (rule_id, stack_pattern, reason, created_by, created_at, expires_at, replicated_from_control)
             VALUES (?, ?, ?, ?, ?, ?, 1)`,
        );
        const txn = this.db.transaction((items: Array<Omit<MisconfigAcknowledgement, 'id'>>) => {
            deleteStmt.run();
            for (const a of items) {
                insertStmt.run(
                    a.rule_id,
                    a.stack_pattern,
                    a.reason,
                    a.created_by,
                    a.created_at,
                    a.expires_at,
                );
            }
        });
        txn(rows);
    }

    /**
     * Null out `vulnerability_scans.policy_evaluation` rows whose `$.policyId`
     * no longer exists in `scan_policies`. Used after replicated rows are
     * wiped (sync replace, demote) so cached scan banners do not reference
     * deleted policies.
     */
    public clearOrphanPolicyEvaluations(): void {
        this.db
            .prepare(
                `UPDATE vulnerability_scans
                    SET policy_evaluation = NULL
                  WHERE policy_evaluation IS NOT NULL
                    AND CAST(json_extract(policy_evaluation, '$.policyId') AS INTEGER)
                        NOT IN (SELECT id FROM scan_policies)`,
            )
            .run();
    }

    /**
     * Atomically delete every replicated_from_control row from scan_policies,
     * cve_suppressions, and misconfig_acknowledgements, then null out any
     * orphaned policy_evaluation cache. Used by the demote endpoint and any
     * future "drop replicated state" operation.
     */
    public clearReplicatedRows(): void {
        this.transaction(() => {
            this.db.prepare('DELETE FROM scan_policies WHERE replicated_from_control = 1').run();
            this.db.prepare('DELETE FROM cve_suppressions WHERE replicated_from_control = 1').run();
            this.db.prepare('DELETE FROM misconfig_acknowledgements WHERE replicated_from_control = 1').run();
            this.clearOrphanPolicyEvaluations();
        });
    }

    // --- Stack Labels ---

    public getLabels(nodeId: number): Label[] {
        return this.db.prepare('SELECT * FROM stack_labels WHERE node_id = ? ORDER BY name').all(nodeId) as Label[];
    }

    public getLabel(id: number, nodeId: number): Label | null {
        return (this.db.prepare('SELECT * FROM stack_labels WHERE id = ? AND node_id = ?')
            .get(id, nodeId) as Label) ?? null;
    }

    public getLabelCount(nodeId: number): number {
        const row = this.db.prepare('SELECT COUNT(*) as cnt FROM stack_labels WHERE node_id = ?')
            .get(nodeId) as { cnt: number };
        return row.cnt;
    }

    public createLabel(nodeId: number, name: string, color: string): Label {
        const result = this.db.prepare(
            'INSERT INTO stack_labels (node_id, name, color) VALUES (?, ?, ?)'
        ).run(nodeId, name, color);
        return { id: result.lastInsertRowid as number, node_id: nodeId, name, color };
    }

    public updateLabel(id: number, nodeId: number, updates: { name?: string; color?: string }): Label | null {
        const label = this.db.prepare('SELECT * FROM stack_labels WHERE id = ? AND node_id = ?').get(id, nodeId) as Label | undefined;
        if (!label) return null;
        const name = updates.name ?? label.name;
        const color = updates.color ?? label.color;
        this.db.prepare('UPDATE stack_labels SET name = ?, color = ? WHERE id = ? AND node_id = ?').run(name, color, id, nodeId);
        return { ...label, name, color };
    }

    public deleteLabel(id: number, nodeId: number): void {
        this.db.prepare('DELETE FROM stack_labels WHERE id = ? AND node_id = ?').run(id, nodeId);
    }

    public setStackLabels(stackName: string, nodeId: number, labelIds: number[]): void {
        const txn = this.db.transaction(() => {
            if (labelIds.length > 0) {
                const placeholders = labelIds.map(() => '?').join(',');
                const validCount = this.db.prepare(
                    `SELECT COUNT(*) as cnt FROM stack_labels WHERE id IN (${placeholders}) AND node_id = ?`
                ).get(...labelIds, nodeId) as { cnt: number };
                if (validCount.cnt !== labelIds.length) {
                    throw new Error('One or more label IDs are invalid for this node');
                }
            }
            this.db.prepare('DELETE FROM stack_label_assignments WHERE stack_name = ? AND node_id = ?').run(stackName, nodeId);
            const insert = this.db.prepare('INSERT INTO stack_label_assignments (label_id, stack_name, node_id) VALUES (?, ?, ?)');
            for (const labelId of labelIds) {
                insert.run(labelId, stackName, nodeId);
            }
        });
        txn();
    }

    /**
     * Add labels to a stack without disturbing its existing assignments. Unlike
     * `setStackLabels` (replace), this is additive: validation and
     * `INSERT OR IGNORE` run in one transaction and the
     * `(label_id, stack_name, node_id)` primary key makes re-adds idempotent, so
     * two additive writes to the same stack never drop each other's labels. A
     * concurrent `setStackLabels` (replace) still wins last-writer, which is the
     * intended replace semantics, not a lost update.
     */
    public addStackLabels(stackName: string, nodeId: number, labelIds: number[]): void {
        if (labelIds.length === 0) return;
        const txn = this.db.transaction(() => {
            const placeholders = labelIds.map(() => '?').join(',');
            const validCount = this.db.prepare(
                `SELECT COUNT(*) as cnt FROM stack_labels WHERE id IN (${placeholders}) AND node_id = ?`
            ).get(...labelIds, nodeId) as { cnt: number };
            if (validCount.cnt !== labelIds.length) {
                throw new Error('One or more label IDs are invalid for this node');
            }
            const insert = this.db.prepare('INSERT OR IGNORE INTO stack_label_assignments (label_id, stack_name, node_id) VALUES (?, ?, ?)');
            for (const labelId of labelIds) {
                insert.run(labelId, stackName, nodeId);
            }
        });
        txn();
    }

    public getLabelsForStacks(nodeId: number): Record<string, Label[]> {
        const rows = this.db.prepare(`
            SELECT a.stack_name, l.id, l.node_id, l.name, l.color
            FROM stack_label_assignments a
            JOIN stack_labels l ON a.label_id = l.id
            WHERE a.node_id = ?
            ORDER BY l.name
        `).all(nodeId) as (Label & { stack_name: string })[];
        const result: Record<string, Label[]> = {};
        for (const row of rows) {
            if (!result[row.stack_name]) result[row.stack_name] = [];
            result[row.stack_name].push({ id: row.id, node_id: row.node_id, name: row.name, color: row.color });
        }
        return result;
    }

    public getStacksForLabel(labelId: number, nodeId: number): string[] {
        const rows = this.db.prepare('SELECT stack_name FROM stack_label_assignments WHERE label_id = ? AND node_id = ?')
            .all(labelId, nodeId) as { stack_name: string }[];
        return rows.map(r => r.stack_name);
    }

    public cleanupStaleAssignments(nodeId: number, validStackNames: string[]): number {
        if (validStackNames.length === 0) {
            const result = this.db.prepare('DELETE FROM stack_label_assignments WHERE node_id = ?').run(nodeId);
            return result.changes;
        }
        const placeholders = validStackNames.map(() => '?').join(',');
        const result = this.db.prepare(
            `DELETE FROM stack_label_assignments WHERE node_id = ? AND stack_name NOT IN (${placeholders})`
        ).run(nodeId, ...validStackNames);
        return result.changes;
    }

    // --- Node Labels (fleet-level orchestration) ---

    public listNodeLabels(nodeId?: number): NodeLabelRow[] {
        const sql = nodeId !== undefined
            ? 'SELECT id, node_id, label, created_at FROM node_labels WHERE node_id = ? ORDER BY label'
            : 'SELECT id, node_id, label, created_at FROM node_labels ORDER BY node_id, label';
        const rows = nodeId !== undefined
            ? this.db.prepare(sql).all(nodeId)
            : this.db.prepare(sql).all();
        return rows as NodeLabelRow[];
    }

    public listDistinctNodeLabels(): string[] {
        const rows = this.db.prepare('SELECT DISTINCT label FROM node_labels ORDER BY label').all() as { label: string }[];
        return rows.map(r => r.label);
    }

    public addNodeLabel(nodeId: number, label: string): NodeLabelRow {
        const trimmed = label.trim();
        if (!trimmed) throw new Error('Label must not be empty');
        const now = Date.now();
        const result = this.db.prepare(
            'INSERT OR IGNORE INTO node_labels (node_id, label, created_at) VALUES (?, ?, ?)'
        ).run(nodeId, trimmed, now);
        const row = result.changes > 0
            ? this.db.prepare('SELECT id, node_id, label, created_at FROM node_labels WHERE id = ?').get(result.lastInsertRowid)
            : this.db.prepare('SELECT id, node_id, label, created_at FROM node_labels WHERE node_id = ? AND label = ?').get(nodeId, trimmed);
        return row as NodeLabelRow;
    }

    public removeNodeLabel(nodeId: number, label: string): boolean {
        const result = this.db.prepare('DELETE FROM node_labels WHERE node_id = ? AND label = ?').run(nodeId, label);
        return result.changes > 0;
    }

    public getNodeLabelsMap(): Record<number, string[]> {
        const rows = this.db.prepare('SELECT node_id, label FROM node_labels ORDER BY node_id, label').all() as { node_id: number; label: string }[];
        const map: Record<number, string[]> = {};
        for (const row of rows) {
            if (!map[row.node_id]) map[row.node_id] = [];
            map[row.node_id].push(row.label);
        }
        return map;
    }

    // --- Blueprints ---

    private parseBlueprint(row: Record<string, unknown>): Blueprint {
        return {
            id: row.id as number,
            name: row.name as string,
            description: (row.description as string | null) ?? null,
            compose_content: row.compose_content as string,
            selector: JSON.parse(row.selector_json as string) as BlueprintSelector,
            drift_mode: row.drift_mode as DriftMode,
            classification: row.classification as BlueprintClassification,
            classification_reasons: row.classification_reasons
                ? (JSON.parse(row.classification_reasons as string) as string[])
                : [],
            enabled: row.enabled === 1,
            revision: row.revision as number,
            created_at: row.created_at as number,
            updated_at: row.updated_at as number,
            created_by: (row.created_by as string | null) ?? null,
            pinned_node_id: (row.pinned_node_id as number | null) ?? null,
            approval_status: (row.approval_status as 'pending' | 'approved' | undefined) === 'approved' ? 'approved' : 'pending',
            approved_intent_fingerprint: (row.approved_intent_fingerprint as string | null) ?? null,
            approved_blast_json: (row.approved_blast_json as string | null) ?? null,
            approved_at: (row.approved_at as number | null) ?? null,
            approved_by: (row.approved_by as string | null) ?? null,
            content_origin: row.content_origin === 'git' ? 'git' : 'inline',
            application_id: (row.application_id as string | null) ?? null,
        };
    }

    public listBlueprints(): Blueprint[] {
        return this.db.prepare('SELECT * FROM blueprints ORDER BY name')
            .all()
            .map(row => this.parseBlueprint(row as Record<string, unknown>));
    }

    public listEnabledBlueprints(): Blueprint[] {
        return this.db.prepare('SELECT * FROM blueprints WHERE enabled = 1 ORDER BY name')
            .all()
            .map(row => this.parseBlueprint(row as Record<string, unknown>));
    }

    public getBlueprint(id: number): Blueprint | undefined {
        const row = this.db.prepare('SELECT * FROM blueprints WHERE id = ?').get(id) as Record<string, unknown> | undefined;
        return row ? this.parseBlueprint(row) : undefined;
    }

    public getBlueprintByName(name: string): Blueprint | undefined {
        const row = this.db.prepare('SELECT * FROM blueprints WHERE name = ?').get(name) as Record<string, unknown> | undefined;
        return row ? this.parseBlueprint(row) : undefined;
    }

    public createBlueprint(input: {
        name: string;
        description: string | null;
        compose_content: string;
        selector: BlueprintSelector;
        drift_mode: DriftMode;
        classification: BlueprintClassification;
        classification_reasons: string[];
        enabled: boolean;
        created_by: string | null;
    }): Blueprint {
        const now = Date.now();
        const result = this.db.prepare(
            `INSERT INTO blueprints (name, description, compose_content, selector_json, drift_mode, classification, classification_reasons, enabled, revision, created_at, updated_at, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
        ).run(
            input.name,
            input.description,
            input.compose_content,
            JSON.stringify(input.selector),
            input.drift_mode,
            input.classification,
            JSON.stringify(input.classification_reasons),
            input.enabled ? 1 : 0,
            now,
            now,
            input.created_by,
        );
        const created = this.getBlueprint(result.lastInsertRowid as number);
        if (!created) throw new Error('Failed to fetch created blueprint');
        return created;
    }

    public updateBlueprint(id: number, updates: {
        name?: string;
        description?: string | null;
        compose_content?: string;
        selector?: BlueprintSelector;
        drift_mode?: DriftMode;
        classification?: BlueprintClassification;
        classification_reasons?: string[];
        enabled?: boolean;
        bumpRevision?: boolean;
    }): Blueprint | undefined {
        const existing = this.getBlueprint(id);
        if (!existing) return undefined;
        const fields: string[] = [];
        const values: unknown[] = [];
        if (updates.name !== undefined) { fields.push('name = ?'); values.push(updates.name); }
        if (updates.description !== undefined) { fields.push('description = ?'); values.push(updates.description); }
        if (updates.compose_content !== undefined) { fields.push('compose_content = ?'); values.push(updates.compose_content); }
        if (updates.selector !== undefined) { fields.push('selector_json = ?'); values.push(JSON.stringify(updates.selector)); }
        if (updates.drift_mode !== undefined) { fields.push('drift_mode = ?'); values.push(updates.drift_mode); }
        if (updates.classification !== undefined) { fields.push('classification = ?'); values.push(updates.classification); }
        if (updates.classification_reasons !== undefined) { fields.push('classification_reasons = ?'); values.push(JSON.stringify(updates.classification_reasons)); }
        if (updates.enabled !== undefined) { fields.push('enabled = ?'); values.push(updates.enabled ? 1 : 0); }
        if (updates.bumpRevision) { fields.push('revision = revision + 1'); }
        const invalidatesApproval = updates.name !== undefined
            || updates.compose_content !== undefined
            || updates.selector !== undefined
            || updates.drift_mode !== undefined
            || updates.enabled !== undefined;
        if (invalidatesApproval) {
            fields.push("approval_status = 'pending'");
            fields.push('approved_intent_fingerprint = NULL');
            fields.push('approved_blast_json = NULL');
            fields.push('approved_at = NULL');
            fields.push('approved_by = NULL');
        }
        fields.push('updated_at = ?');
        values.push(Date.now());
        values.push(id);
        this.db.prepare(`UPDATE blueprints SET ${fields.join(', ')} WHERE id = ?`).run(...values);
        return this.getBlueprint(id);
    }

    public updateBlueprintContentOrigin(
        id: number,
        contentOrigin: 'inline' | 'git',
        applicationId: string | null,
    ): Blueprint | undefined {
        if (contentOrigin === 'git' && !applicationId) {
            throw new Error('git content origin requires application_id');
        }
        if (contentOrigin === 'inline' && applicationId !== null) {
            throw new Error('inline content origin requires application_id to be null');
        }
        const existing = this.getBlueprint(id);
        if (!existing) return undefined;
        this.db.prepare(
            'UPDATE blueprints SET content_origin = ?, application_id = ?, updated_at = ? WHERE id = ?',
        ).run(contentOrigin, applicationId, Date.now(), id);
        return this.getBlueprint(id);
    }

    public deleteBlueprint(id: number): boolean {
        const result = this.db.prepare('DELETE FROM blueprints WHERE id = ?').run(id);
        return result.changes > 0;
    }

    // --- Blueprint Deployments ---

    private parseBlueprintDeployment(row: Record<string, unknown>): BlueprintDeployment {
        return {
            id: row.id as number,
            blueprint_id: row.blueprint_id as number,
            node_id: row.node_id as number,
            status: row.status as BlueprintDeploymentStatus,
            applied_revision: (row.applied_revision as number | null) ?? null,
            last_deployed_at: (row.last_deployed_at as number | null) ?? null,
            last_checked_at: (row.last_checked_at as number | null) ?? null,
            last_drift_at: (row.last_drift_at as number | null) ?? null,
            drift_summary: (row.drift_summary as string | null) ?? null,
            last_error: (row.last_error as string | null) ?? null,
        };
    }

    public listDeployments(blueprintId: number): BlueprintDeployment[] {
        return this.db.prepare('SELECT * FROM blueprint_deployments WHERE blueprint_id = ? ORDER BY node_id')
            .all(blueprintId)
            .map(row => this.parseBlueprintDeployment(row as Record<string, unknown>));
    }

    public listAllDeployments(): BlueprintDeployment[] {
        return this.db.prepare('SELECT * FROM blueprint_deployments')
            .all()
            .map(row => this.parseBlueprintDeployment(row as Record<string, unknown>));
    }

    public listDeploymentCountsByBlueprint(): BlueprintDeploymentStatusCount[] {
        return this.db.prepare(
            `SELECT blueprint_id, status, COUNT(*) AS count
             FROM blueprint_deployments
             GROUP BY blueprint_id, status`
        ).all() as BlueprintDeploymentStatusCount[];
    }

    public getDeployment(blueprintId: number, nodeId: number): BlueprintDeployment | undefined {
        const row = this.db.prepare('SELECT * FROM blueprint_deployments WHERE blueprint_id = ? AND node_id = ?').get(blueprintId, nodeId) as Record<string, unknown> | undefined;
        return row ? this.parseBlueprintDeployment(row) : undefined;
    }

    public upsertDeployment(input: {
        blueprint_id: number;
        node_id: number;
        status: BlueprintDeploymentStatus;
        applied_revision?: number | null;
        last_deployed_at?: number | null;
        last_checked_at?: number | null;
        last_drift_at?: number | null;
        drift_summary?: string | null;
        last_error?: string | null;
    }): BlueprintDeployment {
        const existing = this.getDeployment(input.blueprint_id, input.node_id);
        if (existing) {
            const fields: string[] = ['status = ?'];
            const values: unknown[] = [input.status];
            if (input.applied_revision !== undefined) { fields.push('applied_revision = ?'); values.push(input.applied_revision); }
            if (input.last_deployed_at !== undefined) { fields.push('last_deployed_at = ?'); values.push(input.last_deployed_at); }
            if (input.last_checked_at !== undefined) { fields.push('last_checked_at = ?'); values.push(input.last_checked_at); }
            if (input.last_drift_at !== undefined) { fields.push('last_drift_at = ?'); values.push(input.last_drift_at); }
            if (input.drift_summary !== undefined) { fields.push('drift_summary = ?'); values.push(input.drift_summary); }
            if (input.last_error !== undefined) { fields.push('last_error = ?'); values.push(input.last_error); }
            values.push(input.blueprint_id, input.node_id);
            this.db.prepare(`UPDATE blueprint_deployments SET ${fields.join(', ')} WHERE blueprint_id = ? AND node_id = ?`).run(...values);
        } else {
            this.db.prepare(
                `INSERT INTO blueprint_deployments (blueprint_id, node_id, status, applied_revision, last_deployed_at, last_checked_at, last_drift_at, drift_summary, last_error)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
                input.blueprint_id,
                input.node_id,
                input.status,
                input.applied_revision ?? null,
                input.last_deployed_at ?? null,
                input.last_checked_at ?? null,
                input.last_drift_at ?? null,
                input.drift_summary ?? null,
                input.last_error ?? null,
            );
        }
        const updated = this.getDeployment(input.blueprint_id, input.node_id);
        if (!updated) throw new Error('Failed to upsert deployment');
        return updated;
    }

    public deleteDeployment(blueprintId: number, nodeId: number): void {
        this.db.prepare('DELETE FROM blueprint_deployments WHERE blueprint_id = ? AND node_id = ?').run(blueprintId, nodeId);
    }

    // --- Secrets ---

    public listSecrets(): SecretRow[] {
        return this.db.prepare(
            'SELECT id, name, description, current_version, created_at, created_by, updated_at FROM secrets ORDER BY name ASC'
        ).all() as SecretRow[];
    }

    public getSecret(id: number): SecretRow | undefined {
        return this.db.prepare(
            'SELECT id, name, description, current_version, created_at, created_by, updated_at FROM secrets WHERE id = ?'
        ).get(id) as SecretRow | undefined;
    }

    public listSecretVersions(secretId: number): SecretVersionRow[] {
        return this.db.prepare(
            'SELECT id, secret_id, version, encrypted_payload, key_count, created_at, created_by, note FROM secret_versions WHERE secret_id = ? ORDER BY version DESC'
        ).all(secretId) as SecretVersionRow[];
    }

    public getCurrentSecretVersion(secretId: number): SecretVersionRow | undefined {
        return this.db.prepare(
            `SELECT v.id, v.secret_id, v.version, v.encrypted_payload, v.key_count, v.created_at, v.created_by, v.note
             FROM secret_versions v
             INNER JOIN secrets s ON s.id = v.secret_id AND s.current_version = v.version
             WHERE v.secret_id = ?`
        ).get(secretId) as SecretVersionRow | undefined;
    }

    public getSecretVersion(secretId: number, version: number): SecretVersionRow | undefined {
        return this.db.prepare(
            `SELECT id, secret_id, version, encrypted_payload, key_count, created_at, created_by, note
             FROM secret_versions WHERE secret_id = ? AND version = ?`
        ).get(secretId, version) as SecretVersionRow | undefined;
    }

    public createSecretWithVersion(input: {
        name: string;
        description: string;
        encryptedPayload: string;
        keyCount: number;
        createdBy: string;
        note: string;
    }): { id: number; version: number } {
        const now = Date.now();
        const txn = this.db.transaction(() => {
            const insertSecret = this.db.prepare(
                'INSERT INTO secrets (name, description, current_version, created_at, created_by, updated_at) VALUES (?, ?, 1, ?, ?, ?)'
            );
            const result = insertSecret.run(input.name, input.description, now, input.createdBy, now);
            const secretId = Number(result.lastInsertRowid);
            this.db.prepare(
                'INSERT INTO secret_versions (secret_id, version, encrypted_payload, key_count, created_at, created_by, note) VALUES (?, 1, ?, ?, ?, ?, ?)'
            ).run(secretId, input.encryptedPayload, input.keyCount, now, input.createdBy, input.note);
            return { id: secretId, version: 1 };
        });
        return txn();
    }

    public updateSecretWithVersion(input: {
        secretId: number;
        description: string | null;
        encryptedPayload: string;
        keyCount: number;
        createdBy: string;
        note: string;
        /** When set, the write is refused unless the bundle is still at this version. */
        expectedVersion?: number;
    }): { version: number } {
        const now = Date.now();
        const txn = this.db.transaction(() => {
            const current = this.db.prepare('SELECT current_version FROM secrets WHERE id = ?').get(input.secretId) as { current_version: number } | undefined;
            if (!current) throw new Error('Secret not found');
            if (input.expectedVersion !== undefined && current.current_version !== input.expectedVersion) {
                throw new SecretVersionConflictError(current.current_version);
            }
            const nextVersion = current.current_version + 1;
            this.db.prepare(
                'INSERT INTO secret_versions (secret_id, version, encrypted_payload, key_count, created_at, created_by, note) VALUES (?, ?, ?, ?, ?, ?, ?)'
            ).run(input.secretId, nextVersion, input.encryptedPayload, input.keyCount, now, input.createdBy, input.note);
            if (input.description === null) {
                this.db.prepare('UPDATE secrets SET current_version = ?, updated_at = ? WHERE id = ?').run(nextVersion, now, input.secretId);
            } else {
                this.db.prepare('UPDATE secrets SET current_version = ?, description = ?, updated_at = ? WHERE id = ?').run(nextVersion, input.description, now, input.secretId);
            }
            return { version: nextVersion };
        });
        return txn();
    }

    /** Update bundle metadata only; a stale version is refused the same way. */
    public updateSecretDescription(input: { secretId: number; description: string; expectedVersion: number }): { version: number } {
        const now = Date.now();
        const txn = this.db.transaction(() => {
            const current = this.db.prepare('SELECT current_version FROM secrets WHERE id = ?').get(input.secretId) as { current_version: number } | undefined;
            if (!current) throw new Error('Secret not found');
            if (current.current_version !== input.expectedVersion) {
                throw new SecretVersionConflictError(current.current_version);
            }
            this.db.prepare('UPDATE secrets SET description = ?, updated_at = ? WHERE id = ?').run(input.description, now, input.secretId);
            return { version: current.current_version };
        });
        return txn();
    }

    public deleteSecret(id: number): boolean {
        const result = this.db.prepare('DELETE FROM secrets WHERE id = ?').run(id);
        return result.changes > 0;
    }

    public insertSecretPushes(rows: Array<Omit<SecretPushRow, 'id'>>): void {
        if (rows.length === 0) return;
        const stmt = this.db.prepare(
            `INSERT INTO secret_pushes (secret_id, version, push_id, node_id, stack_name, env_file_basename, status, error, added_count, changed_count, unchanged_count, pushed_by, pushed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        const txn = this.db.transaction((entries: Array<Omit<SecretPushRow, 'id'>>) => {
            for (const r of entries) {
                stmt.run(
                    r.secret_id, r.version, r.push_id, r.node_id, r.stack_name, r.env_file_basename,
                    r.status, r.error, r.added_count, r.changed_count, r.unchanged_count, r.pushed_by, r.pushed_at,
                );
            }
        });
        txn(rows);
    }

    public listSecretPushes(secretId: number, limit = 50): SecretPushRow[] {
        return this.db.prepare(
            `SELECT id, secret_id, version, push_id, node_id, stack_name, env_file_basename, status, error,
                    added_count, changed_count, unchanged_count, pushed_by, pushed_at
             FROM secret_pushes
             WHERE secret_id = ?
             ORDER BY pushed_at DESC
             LIMIT ?`
        ).all(secretId, limit) as SecretPushRow[];
    }

    // --- Community Support campaign ---

    public getCommunitySupportState(userId: number): CommunitySupportStateRow | undefined {
        return this.db.prepare(
            `SELECT user_id, campaign_id, eligible_at, prompt_count, prompt_active, prompt_id,
                    last_prompt_at, next_prompt_at, status, suppression_until, opted_out_at,
                    self_reported_at, revision, updated_at
             FROM community_support_state WHERE user_id = ?`,
        ).get(userId) as CommunitySupportStateRow | undefined;
    }

    /**
     * Create the campaign row on first eligibility, or fill in `eligible_at` on a
     * row that exists without it. An existing live campaign is never reset: its
     * prompt count, schedule, suppression, self-report and opt-out are left
     * untouched, so a later milestone cannot re-arm the campaign.
     */
    public ensureCommunitySupportEligible(userId: number, campaignId: string, now: number): CommunitySupportStateRow {
        const write = this.db.transaction((): void => {
            const existing = this.getCommunitySupportState(userId);
            if (!existing) {
                this.db.prepare(
                    `INSERT INTO community_support_state
                        (user_id, campaign_id, eligible_at, prompt_count, prompt_active, prompt_id,
                         last_prompt_at, next_prompt_at, status, suppression_until, opted_out_at,
                         self_reported_at, revision, updated_at)
                     VALUES (?, ?, ?, 0, 0, NULL, NULL, ?, 'eligible', NULL, NULL, NULL, 1, ?)`,
                ).run(userId, campaignId, now, now, now);
                return;
            }
            const durable = existing.status === 'opted_out' || existing.self_reported_at !== null;
            if (existing.eligible_at !== null || durable) return;
            this.db.prepare(
                `UPDATE community_support_state
                 SET eligible_at = ?, next_prompt_at = ?, revision = revision + 1, updated_at = ?
                 WHERE user_id = ? AND eligible_at IS NULL`,
            ).run(now, existing.prompt_count === 0 ? now : existing.next_prompt_at, now, userId);
        });
        write();
        // The row is created or updated in the same transaction, so a re-read is
        // always present here.
        return this.getCommunitySupportState(userId)!;
    }

    /**
     * Reserve one prompt display in a single conditional UPDATE. The condition
     * is the whole "a display is due" rule, so simultaneous mounts cannot both
     * increment: SQLite re-evaluates the WHERE under the write lock, and the
     * loser sees prompt_active = 1 or a next_prompt_at in the future.
     *
     * Returns true when this call reserved the display.
     */
    public reserveCommunitySupportPrompt(userId: number, campaignId: string, now: number): boolean {
        const result = this.db.prepare(
            `UPDATE community_support_state
             SET prompt_count = prompt_count + 1,
                 prompt_active = 1,
                 prompt_id = ? || ':' || CAST(eligible_at AS TEXT) || ':' || CAST(prompt_count + 1 AS TEXT),
                 last_prompt_at = ?,
                 next_prompt_at = NULL,
                 suppression_until = NULL,
                 status = 'active',
                 revision = revision + 1,
                 updated_at = ?
             WHERE user_id = ?
               AND prompt_active = 0
               AND eligible_at IS NOT NULL
               AND opted_out_at IS NULL
               AND self_reported_at IS NULL
               AND prompt_count < 3
               AND next_prompt_at IS NOT NULL
               AND next_prompt_at <= ?
               AND (suppression_until IS NULL OR suppression_until <= ?)`,
        ).run(campaignId, now, now, userId, now, now);
        return result.changes > 0;
    }

    /**
     * Persist a preference chosen before any value action made the user
     * eligible. It creates the row with `eligible_at` NULL, so a later
     * eligibility evaluation can see the preference and must not re-arm it.
     */
    public insertCommunitySupportPreferenceState(
        userId: number,
        campaignId: string,
        status: 'opted_out' | 'suppressed',
        now: number,
    ): void {
        this.db.prepare(
            `INSERT OR IGNORE INTO community_support_state
                (user_id, campaign_id, eligible_at, prompt_count, prompt_active, prompt_id,
                 last_prompt_at, next_prompt_at, status, suppression_until, opted_out_at,
                 self_reported_at, revision, updated_at)
             VALUES (?, ?, NULL, 0, 0, NULL, NULL, NULL, ?, NULL, ?, ?, 1, ?)`,
        ).run(userId, campaignId, status, status === 'opted_out' ? now : null, status === 'suppressed' ? now : null, now);
    }

    /** Insert a deduped campaign action. Returns true only when this call inserted a new row. */
    public recordCommunitySupportAction(input: {
        userId: number;
        kind: string;
        sourceMethod: string;
        sourcePath: string;
        dedupKey: string;
        createdAt: number;
    }): boolean {
        const result = this.db.prepare(
            `INSERT OR IGNORE INTO community_support_actions
                (user_id, kind, source_method, source_path, dedup_key, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(input.userId, input.kind, input.sourceMethod, input.sourcePath, input.dedupKey, input.createdAt);
        return result.changes > 0;
    }

    public getCommunitySupportActionSummary(userId: number): CommunitySupportActionSummary {
        const row = this.db.prepare(
            `SELECT COUNT(*) AS total,
                    COUNT(DISTINCT kind) AS kinds,
                    COALESCE(SUM(CASE WHEN kind = 'deploy' THEN 1 ELSE 0 END), 0) AS deploys,
                    COUNT(DISTINCT DATE(created_at / 1000, 'unixepoch')) AS days
             FROM community_support_actions
             WHERE user_id = ?
               AND kind IN ('deploy', 'update', 'recovery', 'gitops', 'fleet')`,
        ).get(userId) as { total: number; kinds: number; deploys: number; days: number } | undefined;
        return {
            total: row?.total ?? 0,
            kinds: row?.kinds ?? 0,
            deploys: row?.deploys ?? 0,
            days: row?.days ?? 0,
        };
    }

    /**
     * Apply one state transition under a revision compare-and-set. Returns false
     * when another writer won the revision, so the caller can re-read and retry.
     */
    public updateCommunitySupportState(
        userId: number,
        expectedRevision: number,
        patch: CommunitySupportStatePatch,
        now: number,
    ): boolean {
        const columnMap: Record<keyof CommunitySupportStatePatch, string> = {
            campaign_id: 'campaign_id',
            eligible_at: 'eligible_at',
            prompt_count: 'prompt_count',
            prompt_active: 'prompt_active',
            prompt_id: 'prompt_id',
            last_prompt_at: 'last_prompt_at',
            next_prompt_at: 'next_prompt_at',
            status: 'status',
            suppression_until: 'suppression_until',
            opted_out_at: 'opted_out_at',
            self_reported_at: 'self_reported_at',
        };
        const fields: string[] = [];
        const values: Array<string | number | null> = [];
        for (const key of Object.keys(columnMap) as Array<keyof CommunitySupportStatePatch>) {
            if (patch[key] === undefined) continue;
            fields.push(`${columnMap[key]} = ?`);
            values.push(patch[key] as string | number | null);
        }
        if (fields.length === 0) return true;
        fields.push('revision = revision + 1', 'updated_at = ?');
        values.push(now, userId, expectedRevision);
        const result = this.db.prepare(
            `UPDATE community_support_state SET ${fields.join(', ')}
             WHERE user_id = ? AND revision = ?`,
        ).run(...values);
        return result.changes > 0;
    }

}
