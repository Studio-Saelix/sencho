import { apiFetch } from './api';
import type { GitOpsRevisionCarrier, GitOpsRevisionProjection, GitOpsRevisionsCarrier } from '@/types/gitops';

export type DriftMode = 'observe' | 'suggest' | 'enforce';
export type ContentOrigin = 'inline' | 'git';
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

/** How each deployment status reads to an operator, shared by the catalog and the sheet. */
export const DEPLOYMENT_STATUS_LABEL: Record<BlueprintDeploymentStatus, string> = {
    pending: 'Pending',
    pending_state_review: 'Awaiting confirmation',
    deploying: 'Deploying',
    active: 'Active',
    drifted: 'Drifted',
    correcting: 'Correcting',
    repair_held: 'Repair held',
    failed: 'Failed',
    withdrawing: 'Withdrawing',
    withdrawn: 'Withdrawn',
    evict_blocked: 'Evict blocked',
    name_conflict: 'Name conflict',
};

export type BlueprintSelector =
    | { type: 'labels'; any: string[]; all: string[] }
    | { type: 'nodes'; ids: number[] };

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
    approval_status?: 'pending' | 'approved';
    approved_at?: number | null;
    approved_by?: string | null;
    content_origin: ContentOrigin;
    application_id: string | null;
}

export type EffectiveApproval = 'pending' | 'approved' | 'reapproval_required';

export interface BlueprintListItem extends Blueprint, GitOpsRevisionCarrier {
    deploymentCounts: Partial<Record<BlueprintDeploymentStatus, number>>;
    deploymentTotal: number;
    /** Deployments only an Apply puts under full drift checks and repair. Absent from an older backend. */
    deploymentsAwaitingApply?: number;
    effectiveApproval?: EffectiveApproval;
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
    /** What an automatic rollback that failed left to say. It can be older than `last_error` and `drift_summary`. */
    rollbackNote?: string | null;
    /**
     * No deploy has been confirmed on this node, so the image cannot be compared
     * and nothing is repaired there until the next Apply. Absent from an older backend.
     */
    awaitingApply?: boolean;
}

/** Note the GitOps revision sits on the envelope, a sibling of `blueprint`, not inside it. */
export interface BlueprintSummary extends GitOpsRevisionCarrier {
    blueprint: Blueprint;
    deployments: BlueprintDeployment[];
    statusCounts: Partial<Record<BlueprintDeploymentStatus, number>>;
    effectiveApproval?: EffectiveApproval;
    /** Prior generations a Git-managed rollout rollback can select. */
    rollbackCandidates?: Array<{ generationId: string; rolloutGenerationId: string; createdAt: number }>;
}

/**
 * Create, update and pin all answer with the Blueprint plus its revision.
 *
 * Declared and deliberately unread: every caller re-reads the catalog or the
 * detail immediately afterwards and that read carries the same projection. The
 * field is named here so the next reader does not take these for a bare
 * Blueprint and quietly drop it.
 */
export type BlueprintMutationResult = Blueprint & GitOpsRevisionCarrier;

export interface AnalyzerResult {
    classification: BlueprintClassification;
    reasons: string[];
    hasNamedVolumes: boolean;
    hasBindMounts: boolean;
    hasExternalVolumes: boolean;
    hasTmpfsOnly: boolean;
    parseError?: string;
}

export type PreviewAction =
    | 'create'
    | 'update'
    | 'remove'
    | 'check_observe'
    | 'check_enforce'
    | 'redeploy_unconfirmed'
    | 'await_state_review'
    | 'await_evict_confirm'
    | 'clear_stale_guard'
    | 'clear_reversed_evict'
    | 'in_flight_deploy'
    | 'in_flight_correct'
    | 'in_flight_withdraw'
    | 'skip_cordoned'
    | 'skip_withdrawn'
    | 'blocked_name_conflict';

export interface BlueprintPreviewWarning {
    id: string;
    message: string;
    source?: string;
    severity?: string;
}

export interface BlueprintPreview {
    blueprintId: number;
    classification: BlueprintClassification;
    matchedNodes: Array<{ id: number; name: string; type: 'local' | 'remote' }>;
    plannedDeployments: Array<{ id: number; name: string }>;
    plannedDriftChecks: Array<{ id: number; name: string }>;
    plannedEvictions: number[];
    name: string;
    revision: number;
    updatedAt: number;
    driftMode: DriftMode;
    stackName: string;
    approvalStatus: 'pending' | 'approved';
    effectiveApproval: EffectiveApproval;
    /**
     * Which authority makes `effectiveApproval` approved, or null when nothing
     * does. Absent on payloads from an older backend, which is the same as null.
     */
    approvalAuthority?: 'legacy_combined' | 'configured_policy' | null;
    /**
     * Why a policy-approved plan is still waiting, or null when nothing is
     * holding it. Absent on payloads from an older backend, which shows no
     * reason line.
     */
    approvalHoldReason?: string | null;
    planFingerprint: string;
    generatedAt: number;
    summary: { safe: number; warning: number; blocker: number; total: number };
    changes: Array<{
        nodeId: number;
        nodeName: string;
        nodeType: 'local' | 'remote';
        mode?: string | null;
        status: 'online' | 'offline' | 'unknown';
        contactAt?: number | null;
        contactSource?: 'local' | 'pilot_last_seen' | 'last_successful_contact';
        action: PreviewAction;
        severity: 'safe' | 'warning' | 'blocker';
        kind: 'executor' | 'informational';
        detail: string;
        reachabilityNote: string;
    }>;
    confirmableActions: Array<{ nodeId: number; action: PreviewAction }>;
    executorActions: Array<{ nodeId: number; action: PreviewAction }>;
    unauthorizedActions: Array<{ nodeId: number; action: PreviewAction }>;
    requirements: {
        variables: Array<{ name: string; required: boolean; hasDefault: boolean; alternate: boolean; likelySecret: boolean }>;
        envFiles: Array<{ path: string; required: boolean }>;
        composeSecrets: Array<{ name: string }>;
    };
    compatibilityWarnings: string[];
    healthNote: string;
    blockers: BlueprintPreviewWarning[];
    warnings: BlueprintPreviewWarning[];
    /**
     * The canonical GitOps projection for this Blueprint's application, or the
     * absent arm when it has none. Rendered through the same lookups and cards
     * every other GitOps surface uses; the preview derives nothing from it.
     */
    gitops: GitOpsRevisionProjection;
    /**
     * Digest of the authority evidence this preview shows. Apply refuses with
     * PREVIEW_STALE when it no longer matches, so an acceptance, artifact
     * identity, placement approval, preflight result, or rollout authorization
     * that moved under the operator cannot execute. Null when the Blueprint has
     * no live application and there is nothing to bind.
     */
    gitopsFingerprint: string | null;
}

export type WithdrawConfirm = 'standard' | 'snapshot_then_evict' | 'evict_and_destroy';
export type AcceptMode = 'fresh' | 'restore_from_snapshot';

async function expectJson<T>(res: Response, fallback: string): Promise<T> {
    if (!res.ok) {
        let detail = fallback;
        try {
            const body = await res.json();
            if (body && typeof body === 'object' && typeof body.error === 'string') detail = body.error;
        } catch {
            // body not JSON
        }
        const err = new Error(detail) as Error & { status: number };
        err.status = res.status;
        throw err;
    }
    return res.json() as Promise<T>;
}

async function expectNoContent(res: Response, fallback: string): Promise<void> {
    if (!res.ok) {
        let detail = fallback;
        try {
            const body = await res.json();
            if (body && typeof body === 'object' && typeof body.error === 'string') detail = body.error;
        } catch {
            // body not JSON
        }
        const err = new Error(detail) as Error & { status: number };
        err.status = res.status;
        throw err;
    }
}

// ---- Blueprints CRUD ----

export async function listBlueprints(): Promise<BlueprintListItem[]> {
    const res = await apiFetch('/blueprints', { localOnly: true });
    return expectJson<BlueprintListItem[]>(res, 'Failed to load blueprints');
}

export async function getBlueprint(id: number): Promise<BlueprintSummary> {
    const res = await apiFetch(`/blueprints/${id}`, { localOnly: true });
    return expectJson<BlueprintSummary>(res, 'Failed to load blueprint');
}

export interface CreateBlueprintInput {
    name: string;
    description?: string | null;
    compose_content: string;
    selector: BlueprintSelector;
    drift_mode?: DriftMode;
    enabled?: boolean;
}

export async function createBlueprint(input: CreateBlueprintInput): Promise<BlueprintMutationResult> {
    const res = await apiFetch('/blueprints', {
        method: 'POST',
        body: JSON.stringify(input),
        localOnly: true,
    });
    return expectJson<BlueprintMutationResult>(res, 'Failed to create blueprint');
}

export interface UpdateBlueprintInput {
    name?: string;
    description?: string | null;
    compose_content?: string;
    selector?: BlueprintSelector;
    drift_mode?: DriftMode;
    enabled?: boolean;
}

export async function updateBlueprint(id: number, input: UpdateBlueprintInput): Promise<BlueprintMutationResult> {
    const res = await apiFetch(`/blueprints/${id}`, {
        method: 'PUT',
        body: JSON.stringify(input),
        localOnly: true,
    });
    return expectJson<BlueprintMutationResult>(res, 'Failed to update blueprint');
}

export async function deleteBlueprint(id: number): Promise<void> {
    const res = await apiFetch(`/blueprints/${id}`, { method: 'DELETE', localOnly: true });
    return expectNoContent(res, 'Failed to delete blueprint');
}

// ---- Apply / Withdraw / Accept / Preview ----

export interface ApplyBlueprintOutcome {
    nodeId: number;
    nodeName: string;
    action: PreviewAction;
    status: 'ok' | 'failed' | 'name_conflict' | 'pending' | 'skipped';
    error?: string | null;
}

export interface ApplyBlueprintResult {
    message: string;
    blueprintId: number;
    effectiveApproval: string;
    outcomes: ApplyBlueprintOutcome[];
    outcomeSummary: {
        total: number;
        ok: number;
        failed: number;
        pending: number;
        skipped: number;
    };
}

export async function applyBlueprint(
    id: number,
    confirm: {
        planFingerprint: string;
        gitopsFingerprint: string | null;
        actions: Array<{ nodeId: number; action: PreviewAction }>;
    },
): Promise<ApplyBlueprintResult> {
    const res = await apiFetch(`/blueprints/${id}/apply`, {
        method: 'POST',
        body: JSON.stringify(confirm),
        localOnly: true,
    });
    return expectJson(res, 'Failed to apply blueprint');
}

export async function pinBlueprint(id: number, nodeId: number | null): Promise<BlueprintMutationResult> {
    const res = await apiFetch(`/blueprints/${id}/pin`, {
        method: 'PUT',
        body: JSON.stringify({ nodeId }),
        localOnly: true,
    });
    return expectJson<BlueprintMutationResult>(res, 'Failed to update blueprint pin');
}

export async function withdrawDeployment(
    blueprintId: number,
    nodeId: number,
    confirm: WithdrawConfirm,
): Promise<{ status: BlueprintDeploymentStatus; error: string | null; snapshotPolicy: WithdrawConfirm; snapshotId: number | null }> {
    const res = await apiFetch(`/blueprints/${blueprintId}/withdraw/${nodeId}`, {
        method: 'POST',
        body: JSON.stringify({ confirm }),
        localOnly: true,
    });
    return expectJson(res, 'Failed to withdraw deployment');
}

export async function acceptDeployment(
    blueprintId: number,
    nodeId: number,
    mode: AcceptMode,
): Promise<{ status: string; mode: AcceptMode }> {
    const res = await apiFetch(`/blueprints/${blueprintId}/accept/${nodeId}`, {
        method: 'POST',
        body: JSON.stringify({ mode }),
        localOnly: true,
    });
    return expectJson(res, 'Failed to accept deployment');
}

export interface RecheckResult {
    /** True when the name is free and the row moved back to pending for the next reconcile. */
    cleared: boolean;
    status: BlueprintDeploymentStatus;
}

/** Re-evaluate a name conflict on one node. Never deploys; a cleared row waits for the next reconcile. */
export async function recheckNameConflict(blueprintId: number, nodeId: number): Promise<RecheckResult> {
    const res = await apiFetch(`/blueprints/${blueprintId}/deployments/${nodeId}/recheck`, {
        method: 'POST',
        localOnly: true,
    });
    return expectJson<RecheckResult>(res, 'Failed to check the name conflict');
}

export async function previewBlueprint(id: number): Promise<BlueprintPreview> {
    const res = await apiFetch(`/blueprints/${id}/preview`, { localOnly: true });
    return expectJson<BlueprintPreview>(res, 'Failed to preview blueprint');
}

export async function analyzeCompose(composeContent: string): Promise<AnalyzerResult> {
    const res = await apiFetch('/blueprints/analyze', {
        method: 'POST',
        body: JSON.stringify({ compose_content: composeContent }),
        localOnly: true,
    });
    return expectJson<AnalyzerResult>(res, 'Failed to analyze compose');
}

export interface ContentBindingView {
    contentOrigin: ContentOrigin;
    applicationId: string | null;
    repoUrl: string | null;
    ref: string | null;
    composePaths: string[] | null;
    contextDir: string | null;
    sourcePolicy: string | null;
    lifecycleStatus: string | null;
    blockedRollout: boolean;
    snapshotPresent: boolean;
}

export interface BindingPreviewApplication {
    id: string | null;
    stackName: string | null;
    repoUrl: string | null;
    ref: string | null;
    composePaths: string[] | null;
    contextDir: string | null;
    sourcePolicy: string | null;
    lifecycleStatus: string | null;
}

export type BindingMarkerClassification = 'managed' | 'unmanaged' | 'conflicting' | 'unproven';

export interface BindingPreviewMarker {
    nodeId: number;
    nodeName: string;
    classification: BindingMarkerClassification;
}

export interface BindingPreview {
    transition: 'adopt' | 'convert' | 'retire' | 'detach';
    currentOrigin: ContentOrigin;
    proposedOrigin: ContentOrigin;
    application: BindingPreviewApplication;
    /**
     * The plan preview, without the GitOps projection and its evidence digest:
     * no binding surface reads them, and computing them would let a projection
     * fault fail this preview.
     */
    blueprintPreview: Omit<BlueprintPreview, 'gitops' | 'gitopsFingerprint'> | null;
    markers: BindingPreviewMarker[];
    rollbackLimitations: string[];
}

export interface DirectGitSourceOption {
    applicationId: string;
    stackName: string;
    repoUrl: string;
    ref: string;
}

export async function getContentBinding(blueprintId: number): Promise<ContentBindingView> {
    const res = await apiFetch(`/blueprints/${blueprintId}/content-binding`, { localOnly: true });
    return expectJson<ContentBindingView>(res, 'Failed to load the Git-managed source');
}

export async function previewConvertContentBinding(
    blueprintId: number,
    applicationId: string,
): Promise<BindingPreview> {
    const res = await apiFetch(`/blueprints/${blueprintId}/content-binding/preview`, {
        method: 'POST',
        body: JSON.stringify({ applicationId }),
        localOnly: true,
    });
    return expectJson<BindingPreview>(res, 'Failed to preview conversion');
}

export async function convertContentBinding(
    blueprintId: number,
    applicationId: string,
): Promise<ContentBindingView> {
    const res = await apiFetch(`/blueprints/${blueprintId}/content-binding`, {
        method: 'PUT',
        body: JSON.stringify({ applicationId }),
        localOnly: true,
    });
    return expectJson<ContentBindingView>(res, 'Failed to convert this Blueprint to Git-managed content');
}

export async function previewDetachContentBinding(blueprintId: number): Promise<BindingPreview> {
    const res = await apiFetch(`/blueprints/${blueprintId}/content-binding/detach/preview`, {
        method: 'POST',
        localOnly: true,
    });
    return expectJson<BindingPreview>(res, 'Failed to preview detach');
}

export async function detachContentBinding(blueprintId: number): Promise<ContentBindingView> {
    const res = await apiFetch(`/blueprints/${blueprintId}/content-binding`, {
        method: 'DELETE',
        localOnly: true,
    });
    return expectJson<ContentBindingView>(res, 'Failed to detach Git-managed content');
}

export async function previewRetireContentBinding(blueprintId: number): Promise<BindingPreview> {
    const res = await apiFetch(`/blueprints/${blueprintId}/content-binding/retire/preview`, {
        method: 'POST',
        localOnly: true,
    });
    return expectJson<BindingPreview>(res, 'Failed to preview retire');
}

export async function retireContentBinding(blueprintId: number): Promise<ContentBindingView> {
    const res = await apiFetch(`/blueprints/${blueprintId}/content-binding/retire`, {
        method: 'POST',
        localOnly: true,
    });
    return expectJson<ContentBindingView>(res, 'Failed to retire Git-managed content');
}

export async function previewAdoptBlueprint(
    stackName: string,
    blueprintId: number,
): Promise<BindingPreview> {
    const res = await apiFetch(`/stacks/${encodeURIComponent(stackName)}/git-source/adopt-blueprint/preview`, {
        method: 'POST',
        body: JSON.stringify({ blueprintId }),
        localOnly: true,
    });
    return expectJson<BindingPreview>(res, 'Failed to preview Blueprint adoption');
}

export async function adoptBlueprintFromStack(
    stackName: string,
    blueprintId: number,
): Promise<ContentBindingView> {
    const res = await apiFetch(`/stacks/${encodeURIComponent(stackName)}/git-source/adopt-blueprint`, {
        method: 'POST',
        body: JSON.stringify({ blueprintId }),
        localOnly: true,
    });
    return expectJson<ContentBindingView>(res, 'Failed to adopt this Git source onto a Blueprint');
}

type GitSourceListRow = {
    stack_name: string;
    repo_url: string;
    branch: string;
} & Partial<GitOpsRevisionCarrier>;

export async function listDirectGitSourceOptions(): Promise<DirectGitSourceOption[]> {
    const res = await apiFetch('/git-sources', { localOnly: true });
    const rows = await expectJson<GitSourceListRow[]>(res, 'Failed to load Git sources');
    const options: DirectGitSourceOption[] = [];
    for (const row of rows) {
        const revision = row.gitopsRevision;
        if (revision?.targetMode !== 'direct' || !revision.applicationId) continue;
        options.push({
            applicationId: revision.applicationId,
            stackName: row.stack_name,
            repoUrl: row.repo_url,
            ref: row.branch,
        });
    }
    return options;
}

// ---- Node labels ----

export async function listAllNodeLabels(): Promise<Record<number, string[]>> {
    const res = await apiFetch('/node-labels', { localOnly: true });
    return expectJson<Record<number, string[]>>(res, 'Failed to load node labels');
}

export async function listDistinctLabels(): Promise<string[]> {
    const res = await apiFetch('/node-labels/all', { localOnly: true });
    const data = await expectJson<{ labels: string[] }>(res, 'Failed to load distinct labels');
    return data.labels;
}

export async function getLabelsForNode(nodeId: number): Promise<string[]> {
    const res = await apiFetch(`/node-labels/${nodeId}`, { localOnly: true });
    const data = await expectJson<{ nodeId: number; labels: string[] }>(res, 'Failed to load labels for node');
    return data.labels;
}

export async function addNodeLabel(
    nodeId: number,
    label: string,
): Promise<{ nodeId: number; label: string } & GitOpsRevisionsCarrier> {
    const res = await apiFetch(`/node-labels/${nodeId}`, {
        method: 'POST',
        body: JSON.stringify({ label }),
        localOnly: true,
    });
    return expectJson(res, 'Failed to add label');
}

export async function removeNodeLabel(nodeId: number, label: string): Promise<void> {
    const res = await apiFetch(`/node-labels/${nodeId}/${encodeURIComponent(label)}`, {
        method: 'DELETE',
        localOnly: true,
    });
    return expectNoContent(res, 'Failed to remove label');
}

// ---- helpers ----

export function describeSelector(selector: BlueprintSelector): string {
    if (selector.type === 'nodes') {
        return selector.ids.length === 0
            ? 'no nodes selected'
            : `${selector.ids.length} node${selector.ids.length === 1 ? '' : 's'}`;
    }
    const parts: string[] = [];
    if (selector.all.length > 0) parts.push(`all=[${selector.all.join(', ')}]`);
    if (selector.any.length > 0) parts.push(`any=[${selector.any.join(', ')}]`);
    return parts.length === 0 ? 'no labels selected' : parts.join(' · ');
}

export function statusTone(status: BlueprintDeploymentStatus): 'success' | 'brand' | 'warning' | 'destructive' | 'muted' {
    switch (status) {
        case 'active': return 'success';
        case 'deploying':
        case 'correcting': return 'brand';
        case 'pending':
        case 'pending_state_review':
        case 'evict_blocked':
        case 'drifted':
        case 'repair_held':
        case 'withdrawing': return 'warning';
        case 'failed':
        case 'name_conflict': return 'destructive';
        case 'withdrawn':
        default: return 'muted';
    }
}
