import { Router, type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { requireBody } from '../middleware/tierGates';
import { checkPermission, requirePermission } from '../middleware/permissions';
import {
    DatabaseService,
    type Blueprint,
    type BlueprintSelector,
    type DriftMode,
} from '../services/DatabaseService';
import { BlueprintService, BlueprintNameConflictError, BlueprintOwnershipProbeError } from '../services/BlueprintService';
import { DeployedStackDeletionService } from '../services/DeployedStackDeletionService';
import { refuseIfSelfStack } from '../helpers/selfStackGuard';
import { markCommunitySupportMilestone } from '../helpers/communitySupportMilestone';
import { sendIfDockerEndpointProtected } from '../helpers/dockerEndpointRoute';
import { sendIfSecretVolumeProtected } from '../helpers/secretVolume';
import {
    BlueprintReconciler,
    messageForConfirmedOutcomes,
    messageForSnapshotFinishedWithStaleApproval,
    summarizeConfirmedOutcomes,
} from '../services/BlueprintReconciler';
import { BlueprintAnalyzer } from '../services/BlueprintAnalyzer';
import { buildBlueprintPreview, composeEffectiveApproval, evaluateLightweightEffectiveApproval } from '../services/blueprintPreviewProjection';
import {
    confirmableActionsEqual,
    deriveBlastFromConfirmableActions,
    intentFingerprint,
    parseConfirmableActionsBody,
    serializeApprovedBlast,
} from '../services/blueprintApproval';
import {
    commitBlueprintCreate,
    commitBlueprintDelete,
    commitBlueprintPin,
    commitBlueprintUpdate,
} from '../services/gitops/blueprintProducers';
import { projectBlueprintRevision, projectCommittedRevision } from '../helpers/gitopsResponse';
import { rollbackCandidatesForApplication } from '../services/gitops/rolloutRecovery';
import { isValidStackName } from '../utils/validation';
import { parseIntParam } from '../utils/parseIntParam';
import { auditActorUsername } from '../helpers/auditActor';
import {
    EnvInputEncryptedUnsupportedError,
    EnvInputRestoreTooLargeError,
    EnvInputsAbsentError,
    EnvInputsMarkerMismatchError,
    ENV_INPUT_PRESENCE_BATCH,
    KEY_PROBE_BATCH,
    envInputAbsence,
    parseEnvInputsBody,
    parseRequiredEnvInputs,
    type ParsedEnvInputFile,
} from '../services/gitops/blueprintEnvInputs';
import type { TargetDecryptBinding } from '../services/gitops/hubBlueprintDecrypt';
import {
    BlueprintKeyActionError,
    createBlueprintTargetKey,
    deleteBlueprintTargetKey,
    describeBlueprintEnvDelivery,
    importBlueprintTargetKey,
    repinBlueprintTargetKey,
} from '../services/gitops/blueprintEnvDelivery';
import { SopsIdentityStore } from '../services/gitops/sops/identityStore';
import { GitOpsStore } from '../services/gitops/store';
import { GitOpsTransitionError, GitOpsTransitions } from '../services/gitops/transitions';
import { newGitOpsId } from '../services/gitops/directApplication';
import {
    canonicalizeNodeIds,
    encodeGitOpsApprovedTargetEffectJson,
} from '../services/gitops/json';
import { isDebugEnabled } from '../utils/debug';
import path from 'path';
import { NodeRegistry } from '../services/NodeRegistry';
import { sanitizeForLog } from '../utils/safeLog';
import { isSqliteUniqueViolation, getErrorMessage } from '../utils/errors';
import {
    isDigestPinsMap,
    DigestPinsMismatchError,
    type DigestPinsMap,
} from '../services/gitops/digestPins';
import {
    GitManagedContentError,
    GitOpsBindingError,
    GitOpsBindingService,
    isGitManagedBlueprint,
} from '../services/gitops/binding';
import type { GitOpsRecoveryCapture } from '../services/gitops/recoveryCapture';

export const blueprintsRouter = Router();

blueprintsRouter.use(authMiddleware);

const VALID_DRIFT_MODES: readonly DriftMode[] = ['observe', 'suggest', 'enforce'];
const MAX_SELECTOR_ENTRIES = 200;
const MAX_DESCRIPTION_LENGTH = 2048;
export const MAX_BLUEPRINT_COMPOSE_BYTES = 96 * 1024;
const BLUEPRINT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

interface BlueprintBody {
    name?: unknown;
    description?: unknown;
    compose_content?: unknown;
    selector?: unknown;
    drift_mode?: unknown;
    enabled?: unknown;
}

/**
 * Nodes a Blueprint currently asks for, as the reconciler computes them.
 *
 * Passed into the revision-state producers rather than imported by them: the
 * reconciler reaches that layer, so importing it back would close a cycle.
 */
function desiredNodeIdsFor(blueprint: Blueprint): number[] {
    return BlueprintReconciler.getInstance()
        .listDesiredNodes(blueprint, DatabaseService.getInstance().getNodes())
        .map(node => node.id);
}

const GIT_MANAGED_INLINE_ERROR = 'Blueprint content is Git-managed and cannot be applied inline';

function refuseGitManagedContent(res: Response, blueprint: Blueprint, error: string): boolean {
    if (!isGitManagedBlueprint(blueprint)) return false;
    res.status(409).json({ error, code: 'git_managed_content' });
    return true;
}

function refuseGitManagedConflict(res: Response, error: unknown): boolean {
    if (
        !(error instanceof GitManagedContentError)
        && !(error instanceof GitOpsBindingError && error.code === 'git_managed_content')
    ) {
        return false;
    }
    res.status(409).json({ error: error.message, code: error.code });
    return true;
}

function respondBindingFailure(res: Response, error: unknown, context: string, clientMessage: string): void {
    if (error instanceof GitOpsBindingError) {
        const status = error.code === 'blueprint_not_found' || error.code === 'application_not_found' ? 404 : 409;
        res.status(status).json({ error: error.message, code: error.code });
        return;
    }
    console.error(`[Blueprints] ${context}:`, error);
    res.status(500).json({ error: clientMessage });
}

/**
 * A GitOps recovery binding as the hub sends it to a leaf on apply-local.
 *
 * Strict on shape so a malformed binding cannot reach the recovery row: each
 * field may be absent, null, or a non-empty string, and nothing else is
 * carried.
 */
function parseRecoveryBinding(value: unknown): GitOpsRecoveryCapture | null {
    if (typeof value !== 'object' || value === null) return null;
    const raw = value as { generationId?: unknown; artifactSetId?: unknown; sourceAcceptanceRef?: unknown };
    const field = (candidate: unknown): string | null | undefined => {
        if (candidate === null || candidate === undefined) return null;
        return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined;
    };
    const generationId = field(raw.generationId);
    const artifactSetId = field(raw.artifactSetId);
    const sourceAcceptanceRef = field(raw.sourceAcceptanceRef);
    if (generationId === undefined || artifactSetId === undefined || sourceAcceptanceRef === undefined) return null;
    return {
        gitops_generation_id: generationId,
        gitops_artifact_set_id: artifactSetId,
        gitops_source_acceptance_ref: sourceAcceptanceRef,
    };
}

async function respondBindingPreview(
    req: Request,
    res: Response,
    loadPreview: (blueprintId: number) => Promise<unknown>,
    context: string,
    clientMessage: string,
): Promise<void> {
    const blueprint = loadBlueprintForBindingEdit(req, res);
    if (!blueprint) return;
    try {
        res.json(await loadPreview(blueprint.id));
    } catch (error) {
        respondBindingFailure(res, error, context, clientMessage);
    }
}

function loadBlueprintForBindingEdit(req: Request, res: Response): Blueprint | null {
    if (!requirePermission(req, res, 'stack:edit')) return null;
    const id = parseIntParam(req, res, 'id');
    if (id === null) return null;
    const blueprint = DatabaseService.getInstance().getBlueprint(id);
    if (!blueprint) {
        res.status(404).json({ error: 'Blueprint not found' });
        return null;
    }
    if (!requirePermission(req, res, 'stack:edit', 'stack', blueprint.name)) return null;
    return blueprint;
}

function loadConvertBinding(req: Request, res: Response): { blueprint: Blueprint; applicationId: string } | null {
    const blueprint = loadBlueprintForBindingEdit(req, res);
    if (!blueprint) return null;
    if (!requireBody(req, res)) return null;
    const rawId = (req.body as { applicationId?: unknown } | null)?.applicationId;
    if (typeof rawId !== 'string' || rawId.trim().length === 0) {
        res.status(400).json({ error: 'applicationId is required' });
        return null;
    }
    const applicationId = rawId.trim();
    const application = GitOpsStore.getInstance().getApplication(applicationId);
    if (!application || application.target_mode !== 'direct' || application.lifecycle_status !== 'active' || !application.stack_name) {
        res.status(409).json({
            error: 'Select a live Direct GitOps application',
            code: 'application_not_direct',
        });
        return null;
    }
    if (!requirePermission(req, res, 'stack:edit', 'stack', application.stack_name)) return null;
    return { blueprint, applicationId };
}

function parseSelector(raw: unknown): { ok: true; selector: BlueprintSelector } | { ok: false; error: string } {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'selector is required' };
    const obj = raw as Record<string, unknown>;
    if (obj.type === 'nodes') {
        if (!Array.isArray(obj.ids)) return { ok: false, error: 'selector.ids must be an array' };
        if (obj.ids.length > MAX_SELECTOR_ENTRIES) return { ok: false, error: `selector.ids may not exceed ${MAX_SELECTOR_ENTRIES} entries` };
        const seen = new Set<number>();
        for (const v of obj.ids) {
            if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return { ok: false, error: 'selector.ids must contain positive integers' };
            seen.add(v);
        }
        return { ok: true, selector: { type: 'nodes', ids: Array.from(seen) } };
    }
    if (obj.type === 'labels') {
        const anyRaw = Array.isArray(obj.any) ? obj.any : [];
        const allRaw = Array.isArray(obj.all) ? obj.all : [];
        if (anyRaw.length > MAX_SELECTOR_ENTRIES || allRaw.length > MAX_SELECTOR_ENTRIES) {
            return { ok: false, error: `selector.any and selector.all may not exceed ${MAX_SELECTOR_ENTRIES} entries each` };
        }
        for (const v of [...anyRaw, ...allRaw]) {
            if (typeof v !== 'string') return { ok: false, error: 'selector labels must be strings' };
        }
        const any = Array.from(new Set(anyRaw as string[]));
        const all = Array.from(new Set(allRaw as string[]));
        return { ok: true, selector: { type: 'labels', any, all } };
    }
    return { ok: false, error: 'selector.type must be "labels" or "nodes"' };
}

function validateName(name: unknown): string | null {
    if (typeof name !== 'string') return 'name must be a string';
    const trimmed = name.trim();
    if (trimmed.length === 0) return 'name is required';
    if (trimmed.length > 64) return 'name must be 64 characters or fewer';
    if (!isValidStackName(trimmed)) return 'name must be alphanumeric, hyphens, or underscores only';
    // Compose normalizes project names to lowercase; require it up-front so container labels match.
    if (!BLUEPRINT_NAME_PATTERN.test(trimmed)) return 'name must be lowercase letters, digits, hyphens, and underscores (must start with a letter or digit)';
    return null;
}

function validateDescription(description: unknown): string | null {
    if (description == null) return null;
    if (typeof description !== 'string') return 'description must be a string';
    if (description.length > MAX_DESCRIPTION_LENGTH) return `description must be ${MAX_DESCRIPTION_LENGTH} characters or fewer`;
    return null;
}

function validateDriftMode(mode: unknown): string | null {
    if (typeof mode !== 'string') return 'drift_mode must be a string';
    if (!VALID_DRIFT_MODES.includes(mode as DriftMode)) return `drift_mode must be one of: ${VALID_DRIFT_MODES.join(', ')}`;
    return null;
}

function validateComposeContent(composeContent: unknown): string | null {
    if (typeof composeContent !== 'string' || composeContent.trim().length === 0) {
        return 'compose_content must be a non-empty string';
    }
    if (Buffer.byteLength(composeContent, 'utf8') > MAX_BLUEPRINT_COMPOSE_BYTES) {
        return `compose_content must be ${MAX_BLUEPRINT_COMPOSE_BYTES} bytes or fewer`;
    }
    const analysis = BlueprintAnalyzer.analyze(composeContent);
    if (analysis.parseError) return `compose_content must be valid YAML: ${analysis.parseError}`;
    return null;
}

function summarizeBlueprint(blueprintId: number) {
    const db = DatabaseService.getInstance();
    const blueprint = db.getBlueprint(blueprintId);
    if (!blueprint) return null;
    const deployments = db.listDeployments(blueprintId);
    const counts: Record<string, number> = {};
    for (const dep of deployments) {
        counts[dep.status] = (counts[dep.status] ?? 0) + 1;
    }
    const auth = evaluateLightweightEffectiveApproval(blueprintId);
    const application = GitOpsStore.getInstance().getLiveBlueprintApplication(blueprintId);
    return {
        blueprint,
        deployments,
        statusCounts: counts,
        effectiveApproval: auth?.effectiveApproval ?? 'pending',
        unauthorizedActions: auth?.unauthorizedActions ?? [],
        gitopsRevision: projectBlueprintRevision(blueprintId),
        // The prior generations a rollout rollback can select. Read from the
        // hub's own rollout-generation history: the projection has no
        // generation list, and the node's recovery points live on the node.
        rollbackCandidates: application ? rollbackCandidatesForApplication(application.id) : [],
    };
}

blueprintsRouter.get('/', (req: Request, res: Response): void => {
    if (!requirePermission(req, res, 'node:read')) return;
    try {
        const db = DatabaseService.getInstance();
        const blueprints = db.listBlueprints();
        const deploymentCountsByBlueprint = new Map<number, { counts: Record<string, number>; total: number }>();
        if (blueprints.length > 0) {
            for (const row of db.listDeploymentCountsByBlueprint()) {
                let entry = deploymentCountsByBlueprint.get(row.blueprint_id);
                if (!entry) {
                    entry = { counts: {}, total: 0 };
                    deploymentCountsByBlueprint.set(row.blueprint_id, entry);
                }
                entry.counts[row.status] = (entry.counts[row.status] ?? 0) + row.count;
                entry.total += row.count;
            }
        }
        const summaries = blueprints.map(b => {
            const deploymentStats = deploymentCountsByBlueprint.get(b.id);
            const auth = evaluateLightweightEffectiveApproval(b.id);
            return {
                ...b,
                deploymentCounts: deploymentStats?.counts ?? {},
                deploymentTotal: deploymentStats?.total ?? 0,
                effectiveApproval: auth?.effectiveApproval ?? 'pending',
                unauthorizedActions: auth?.unauthorizedActions ?? [],
                gitopsRevision: projectBlueprintRevision(b.id),
            };
        });
        res.json(summaries);
    } catch (error) {
        console.error('[Blueprints] List error:', error);
        res.status(500).json({ error: 'Failed to list blueprints' });
    }
});

blueprintsRouter.post('/', (req: Request, res: Response): void => {
    if (!requirePermission(req, res, 'stack:create')) return;
    if (!requireBody(req, res)) return;
    const body = req.body as BlueprintBody;
    const nameError = validateName(body.name);
    if (nameError) { res.status(400).json({ error: nameError }); return; }
    const composeError = validateComposeContent(body.compose_content);
    if (composeError) { res.status(400).json({ error: composeError }); return; }
    const descError = validateDescription(body.description);
    if (descError) { res.status(400).json({ error: descError }); return; }
    const selectorResult = parseSelector(body.selector);
    if (!selectorResult.ok) { res.status(400).json({ error: selectorResult.error }); return; }
    const driftModeError = validateDriftMode(body.drift_mode ?? 'suggest');
    if (driftModeError) { res.status(400).json({ error: driftModeError }); return; }
    try {
        const composeContent = body.compose_content as string;
        const analysis = BlueprintAnalyzer.analyze(composeContent);
        const blueprint = commitBlueprintCreate({
            name: (body.name as string).trim(),
            description: typeof body.description === 'string' ? body.description : null,
            compose_content: composeContent,
            selector: selectorResult.selector,
            drift_mode: (body.drift_mode as DriftMode | undefined) ?? 'suggest',
            classification: analysis.classification,
            classification_reasons: analysis.reasons,
            enabled: body.enabled === undefined ? true : Boolean(body.enabled),
            created_by: req.user?.username ?? null,
        }, desiredNodeIdsFor);
        res.status(201).json({ ...blueprint, gitopsRevision: projectCommittedRevision(blueprint.id, 'blueprint create') });
    } catch (error) {
        if (isSqliteUniqueViolation(error)) {
            res.status(409).json({ error: 'A blueprint with that name already exists' });
            return;
        }
        console.error('[Blueprints] Create error:', error);
        res.status(500).json({ error: 'Failed to create blueprint' });
    }
});

blueprintsRouter.get('/:id', (req: Request, res: Response): void => {
    if (!requirePermission(req, res, 'node:read')) return;
    const id = parseIntParam(req, res, 'id');
    if (id === null) return;
    try {
        const summary = summarizeBlueprint(id);
        if (!summary) { res.status(404).json({ error: 'Blueprint not found' }); return; }
        res.json(summary);
    } catch (error) {
        console.error('[Blueprints] Get error:', error);
        res.status(500).json({ error: 'Failed to fetch blueprint' });
    }
});

blueprintsRouter.put('/:id', (req: Request, res: Response): void => {
    if (!requirePermission(req, res, 'stack:edit')) return;
    if (!requireBody(req, res)) return;
    const id = parseIntParam(req, res, 'id');
    if (id === null) return;
    const body = req.body as BlueprintBody;
    const updates: Parameters<DatabaseService['updateBlueprint']>[1] = {};
    if (body.name !== undefined) {
        const nameError = validateName(body.name);
        if (nameError) { res.status(400).json({ error: nameError }); return; }
        const nextName = (body.name as string).trim();
        const existing = DatabaseService.getInstance().getBlueprint(id);
        if (existing && existing.name !== nextName
            && DatabaseService.getInstance().hasNonWithdrawnBlueprintDeployments(id)) {
            res.status(409).json({
                error: 'Rename is blocked while non-withdrawn deployments or guards exist. Withdraw or resolve them first.',
                code: 'RENAME_BLOCKED',
            });
            return;
        }
        updates.name = nextName;
    }
    if (body.description !== undefined) {
        const descError = validateDescription(body.description);
        if (descError) { res.status(400).json({ error: descError }); return; }
        updates.description = body.description as string | null;
    }
    if (body.compose_content !== undefined) {
        const composeError = validateComposeContent(body.compose_content);
        if (composeError) { res.status(400).json({ error: composeError }); return; }
        const composeContent = body.compose_content as string;
        const analysis = BlueprintAnalyzer.analyze(composeContent);
        updates.compose_content = composeContent;
        updates.classification = analysis.classification;
        updates.classification_reasons = analysis.reasons;
        updates.bumpRevision = true;
    }
    if (body.selector !== undefined) {
        const selectorResult = parseSelector(body.selector);
        if (!selectorResult.ok) { res.status(400).json({ error: selectorResult.error }); return; }
        updates.selector = selectorResult.selector;
    }
    if (body.drift_mode !== undefined) {
        const driftModeError = validateDriftMode(body.drift_mode);
        if (driftModeError) { res.status(400).json({ error: driftModeError }); return; }
        updates.drift_mode = body.drift_mode as DriftMode;
    }
    if (body.enabled !== undefined) {
        const next = Boolean(body.enabled);
        if (!next) {
            // Refuse to disable a blueprint with active deployments. Operator must withdraw explicitly.
            const existing = DatabaseService.getInstance().getBlueprint(id);
            if (existing?.enabled) {
                const deployments = DatabaseService.getInstance().listDeployments(id);
                // A held repair is still a running workload, so it blocks a
                // disable the same way a drifted one does. Leaving it out let a
                // Blueprint be disabled while its containers kept running.
                const blocking = deployments.filter(d =>
                    d.status === 'active' || d.status === 'drifted' || d.status === 'correcting' || d.status === 'repair_held' || d.status === 'evict_blocked',
                );
                if (blocking.length > 0) {
                    res.status(409).json({
                        error: `Cannot disable a blueprint with ${blocking.length} active or drifted deployment(s). Withdraw each deployment first.`,
                        code: 'has_active_deployments',
                    });
                    return;
                }
            }
        }
        updates.enabled = next;
    }
    try {
        const { blueprint: updated } = commitBlueprintUpdate(id, updates, req.user?.username ?? null, desiredNodeIdsFor);
        if (!updated) { res.status(404).json({ error: 'Blueprint not found' }); return; }
        res.json({ ...updated, gitopsRevision: projectCommittedRevision(id, 'blueprint update') });
    } catch (error) {
        if (isSqliteUniqueViolation(error)) {
            res.status(409).json({ error: 'A blueprint with that name already exists' });
            return;
        }
        if (refuseGitManagedConflict(res, error)) return;
        console.error('[Blueprints] Update error:', error);
        res.status(500).json({ error: 'Failed to update blueprint' });
    }
});

blueprintsRouter.delete('/:id', async (req: Request, res: Response): Promise<void> => {
    if (!requirePermission(req, res, 'stack:delete')) return;
    const id = parseIntParam(req, res, 'id');
    if (id === null) return;
    try {
        const blueprint = DatabaseService.getInstance().getBlueprint(id);
        if (!blueprint) { res.status(404).json({ error: 'Blueprint not found' }); return; }
        if (refuseGitManagedContent(
            res,
            blueprint,
            'Retire or detach Git-managed content before deleting this Blueprint',
        )) return;
        // Refuse delete on stateful blueprints that still have a stack Sencho deployed and
        // owns on a node; the operator must withdraw those explicitly so the snapshot-vs-destroy
        // choice is made. "Deployed by us" is last_deployed_at != null, which holds regardless of
        // the current status (a previously deployed stack that later failed still carries it). A
        // never-deployed row (e.g. a reconciler-created pending_state_review awaiting first deploy)
        // has nothing of ours on the node, so it must not block delete. name_conflict is a
        // same-name stack we do not own, and withdrawn is already gone, so neither blocks.
        if (blueprint.classification === 'stateful' || blueprint.classification === 'unknown') {
            const deployments = DatabaseService.getInstance().listDeployments(id);
            const blocking = deployments.filter(d =>
                d.last_deployed_at != null && d.status !== 'name_conflict' && d.status !== 'withdrawn',
            );
            if (blocking.length > 0) {
                res.status(409).json({
                    error: `Cannot delete a stateful blueprint with ${blocking.length} live deployment(s). Withdraw each from the deployment table first.`,
                    code: 'stateful_deployments_blocking',
                });
                return;
            }
        }
        // Withdraw owned deployments before delete. Fail closed: if any withdraw does not
        // complete as withdrawn, keep the blueprint (and its deployment rows) so the operator
        // can retry. Never orphan a live stack by deleting the only control-plane record.
        const nodes = DatabaseService.getInstance().getNodes();
        const deployments = DatabaseService.getInstance().listDeployments(id);
        for (const dep of deployments) {
            if (dep.last_deployed_at == null || dep.status === 'name_conflict' || dep.status === 'withdrawn') continue;
            const node = nodes.find(n => n.id === dep.node_id);
            if (!node) continue;
            try {
                const outcome = await BlueprintService.getInstance().withdrawFromNode(blueprint, node);
                if (outcome.status !== 'withdrawn') {
                    res.status(409).json({
                        error: `Cannot delete blueprint: withdraw on node "${node.name}" ended as ${outcome.status}. Resolve that deployment, then retry.`,
                        code: 'withdraw_failed_blocking_delete',
                        nodeId: node.id,
                        withdrawStatus: outcome.status,
                    });
                    return;
                }
            } catch (err) {
                console.warn(`[Blueprints] Pre-delete withdraw failed for blueprint ${id} on node ${node.id}:`, err);
                res.status(409).json({
                    error: `Cannot delete blueprint: withdraw on node "${node.name}" failed. Resolve that deployment, then retry.`,
                    code: 'withdraw_failed_blocking_delete',
                    nodeId: node.id,
                });
                return;
            }
        }
        commitBlueprintDelete(id, req.user?.username ?? null);
        res.status(204).end();
    } catch (error) {
        if (refuseGitManagedConflict(res, error)) return;
        console.error('[Blueprints] Delete error:', error);
        res.status(500).json({ error: 'Failed to delete blueprint' });
    }
});

// Node-to-node atomic blueprint apply. A hub posts here on the node that owns
// the stack so the create / write compose+marker / deploy runs under that node's
// per-stack lock (a remote node's lock is process-local and cannot be held by
// the hub over separate HTTP calls). Gated by per-stack stack:edit
// and stack:deploy, the same permissions as the PUT-compose + deploy it bundles;
// the node token the hub presents satisfies them.
blueprintsRouter.post('/apply-local', async (req: Request, res: Response): Promise<void> => {
    const body = (req.body ?? {}) as {
        stackName?: unknown;
        composeContent?: unknown;
        markerContent?: unknown;
        allowGitManagedContent?: unknown;
        digestPins?: unknown;
        captureRecovery?: unknown;
        recoveryBinding?: unknown;
        envInputs?: unknown;
        requireEnvInputs?: unknown;
        hubInstanceId?: unknown;
    };
    if (typeof body.stackName !== 'string' || !isValidStackName(body.stackName)) {
        res.status(400).json({ error: 'Invalid stack name' });
        return;
    }
    // Same per-stack RBAC as writing the compose file and deploying it directly.
    if (!requirePermission(req, res, 'stack:edit', 'stack', body.stackName)) return;
    if (!requirePermission(req, res, 'stack:deploy', 'stack', body.stackName)) return;
    if (typeof body.composeContent !== 'string' || typeof body.markerContent !== 'string') {
        res.status(400).json({ error: 'composeContent and markerContent are required strings' });
        return;
    }
    if (Buffer.byteLength(body.composeContent, 'utf8') > MAX_BLUEPRINT_COMPOSE_BYTES) {
        res.status(413).json({ error: 'compose content too large' });
        return;
    }
    const marker = BlueprintService.parseMarker(body.markerContent);
    if (marker === null) {
        res.status(400).json({ error: 'Invalid blueprint marker' });
        return;
    }
    if (body.captureRecovery !== undefined && typeof body.captureRecovery !== 'boolean') {
        res.status(400).json({ error: 'captureRecovery must be a boolean' });
        return;
    }
    const recoveryBinding = body.recoveryBinding === undefined
        ? null
        : parseRecoveryBinding(body.recoveryBinding);
    if (body.recoveryBinding !== undefined && recoveryBinding === null) {
        res.status(400).json({
            error: 'recoveryBinding must be an object of generationId, artifactSetId, and sourceAcceptanceRef, each absent, null, or a non-empty string',
        });
        return;
    }
    let digestPins: DigestPinsMap | undefined;
    if (body.digestPins !== undefined) {
        if (!isDigestPinsMap(body.digestPins)) {
            res.status(400).json({ error: 'digestPins must be an object of serviceName to image@digest strings' });
            return;
        }
        // Authoritative key check runs after compose is written, against the
        // leaf's rendered model (compose + override + multi-file specs).
        digestPins = body.digestPins;
    }
    // Both node_proxy and pilot_tunnel are the hub-to-leaf machine hop: a
    // Pilot-forwarded request is authenticated by the agent's loopback token
    // rather than the hub's node token, and the auth middleware treats the two
    // as the same credential. Browser sessions and opaque API tokens hold
    // neither scope, so they still cannot opt a git-managed Blueprint into
    // snapshot compose writes.
    const isHubLeafMachineHop = req.machineAuthScope === 'node_proxy'
        || req.machineAuthScope === 'pilot_tunnel';
    const allowGitManaged = body.allowGitManagedContent === true
        && typeof marker.applicationId === 'string'
        && marker.applicationId.length > 0
        && isHubLeafMachineHop;
    // A recovery capture on a Blueprint apply is a hub-driven rollout feature:
    // a leaf has no GitOps rows of its own, so the hub both asks for the
    // capture and supplies the binding it should record. Only the machine-auth
    // hub hop may request it, on the same rule as git-managed content.
    const captureRecovery = body.captureRecovery === true
        && isHubLeafMachineHop;
    // Environment files travel only with git-managed content on the machine
    // hop. Anywhere else they are refused rather than ignored, because an
    // ignored file is exactly the silent drop a rollout must never report as
    // deployed.
    let envInputs: ParsedEnvInputFile[] | undefined;
    if (body.envInputs !== undefined) {
        if (!allowGitManaged) {
            res.status(400).json({ error: 'envInputs are accepted only with git-managed content on the hub-to-node hop' });
            return;
        }
        const parsed = parseEnvInputsBody(body.envInputs);
        if (!parsed.ok) {
            res.status(400).json({ error: parsed.error });
            return;
        }
        envInputs = parsed.files;
    }
    // A drift repair names the delivered environment files that must already be
    // in the stack; the apply is refused under the stack lease when one is not.
    // Only with git-managed content on the machine hop, like envInputs, and
    // never together with envInputs: an apply that delivers files has nothing
    // to require.
    let requireEnvInputs: string[] | undefined;
    if (body.requireEnvInputs !== undefined) {
        const list = allowGitManaged && envInputs === undefined ? parseRequiredEnvInputs(body.requireEnvInputs) : null;
        if (!list) {
            res.status(400).json({ error: 'requireEnvInputs must be a list of stack-relative environment file paths, sent only with a git-managed repair on the hub-to-node hop' });
            return;
        }
        requireEnvInputs = list;
    }
    // Encrypted files are decrypted here only with this node's own keys pinned
    // to the hub and Blueprint the hop names. The marker sent with this request
    // names the Blueprint; the hub names itself.
    let targetDecrypt: TargetDecryptBinding | undefined;
    if (envInputs?.some((file) => file.encryption === 'sops-age')) {
        const hubInstanceId = body.hubInstanceId;
        if (typeof hubInstanceId !== 'string' || hubInstanceId.trim() === '' || hubInstanceId.length > 200) {
            res.status(400).json({ error: 'Encrypted environment files need the hub identity on the request' });
            return;
        }
        targetDecrypt = {
            hubInstanceId,
            blueprintId: marker.blueprintId,
            applicationId: marker.applicationId ?? 'unknown',
            generationId: marker.generationId ?? 'unknown',
        };
    }
    try {
        const outcome = await BlueprintService.getInstance().applyLocalUnderLock(
            req.nodeId,
            body.stackName,
            body.composeContent,
            body.markerContent,
            '/api/blueprints/apply-local',
            {
                allowGitManaged,
                digestPins,
                captureRecovery,
                recoveryBinding: recoveryBinding ?? undefined,
                envInputs,
                targetDecrypt,
                requireEnvInputs,
            },
        );
        if (!outcome.ran) {
            res.status(409).json({
                error: `${body.stackName} is busy: another operation (${outcome.existingAction}) is already in progress`,
                code: 'stack_op_in_progress',
                inProgress: { action: outcome.existingAction },
            });
            return;
        }
        markCommunitySupportMilestone(res, 'gitops');
        res.json({
            deployed: true,
            ...(outcome.policyEvidence ? { policyEvidence: outcome.policyEvidence } : {}),
            ...(outcome.envInputs ? { envInputs: outcome.envInputs } : {}),
        });
    } catch (error) {
        if (error instanceof EnvInputEncryptedUnsupportedError || error instanceof EnvInputRestoreTooLargeError) {
            res.status(422).json({ error: error.message, code: error.code });
            return;
        }
        if (error instanceof EnvInputsAbsentError) {
            res.status(409).json({ error: error.message, code: error.code });
            return;
        }
        if (error instanceof EnvInputsMarkerMismatchError) {
            res.status(400).json({ error: error.message, code: error.code });
            return;
        }
        if ((error as { code?: unknown } | null)?.code === 'missing_key') {
            res.status(422).json({ error: getErrorMessage(error, 'No key on this node opens the encrypted files'), code: 'missing_key' });
            return;
        }
        if (error instanceof DigestPinsMismatchError) {
            res.status(400).json({ error: error.message });
            return;
        }
        if (error instanceof BlueprintNameConflictError) {
            res.status(409).json({ error: error.message, code: 'name_conflict' });
            return;
        }
        if (error instanceof BlueprintOwnershipProbeError) {
            console.error('[Blueprints] apply-local ownership probe failed:', sanitizeForLog(error.message));
            res.status(500).json({ error: error.message });
            return;
        }
        if (refuseGitManagedConflict(res, error)) return;
        if (sendIfDockerEndpointProtected(res, error)) return;
        if (sendIfSecretVolumeProtected(res, error)) return;
        console.error('[Blueprints] apply-local error:', sanitizeForLog(getErrorMessage(error, 'apply failed')));
        res.status(500).json({ error: getErrorMessage(error, 'Blueprint apply failed') });
    }
});

// Preflight key probe, hub-to-node hop only: which of the asked recipients
// this node holds keys for, among its keys pinned to the named hub and
// Blueprint or not pinned yet. Answers recipient ids only, and only ones the
// hub asked about.
blueprintsRouter.post('/sops-readiness', (req: Request, res: Response): void => {
    if (req.machineAuthScope !== 'node_proxy' && req.machineAuthScope !== 'pilot_tunnel') {
        res.status(403).json({ error: 'The key probe is answered to the hub only' });
        return;
    }
    const body = (req.body ?? {}) as { stackName?: unknown; blueprintId?: unknown; hubInstanceId?: unknown; files?: unknown };
    if (typeof body.stackName !== 'string' || !isValidStackName(body.stackName)) {
        res.status(400).json({ error: 'Invalid stack name' });
        return;
    }
    if (!requirePermission(req, res, 'stack:read', 'stack', body.stackName)) return;
    if (typeof body.blueprintId !== 'number' || !Number.isInteger(body.blueprintId) || body.blueprintId <= 0
        || typeof body.hubInstanceId !== 'string' || body.hubInstanceId.trim() === '' || !Array.isArray(body.files)
        || body.files.length > KEY_PROBE_BATCH) {
        res.status(400).json({ error: 'blueprintId, hubInstanceId and files are required' });
        return;
    }
    const held = new Set(SopsIdentityStore.getInstance().blueprintTargetIdentityMap(body.stackName, {
        hubInstanceId: body.hubInstanceId,
        blueprintId: body.blueprintId,
    }).identities.keys());
    const files: Array<{ path: string; held: string[] }> = [];
    for (const entry of body.files) {
        const file = entry as { path?: unknown; recipients?: unknown } | null;
        if (!file || typeof file.path !== 'string' || !Array.isArray(file.recipients)) {
            res.status(400).json({ error: 'Each file needs a path and recipients' });
            return;
        }
        const asked = file.recipients.filter((r): r is string => typeof r === 'string');
        files.push({ path: file.path, held: asked.filter((r) => held.has(r)) });
    }
    res.json({ contractVersion: 1, files });
});

// A drift repair's presence question, hub-to-node hop only: is each named
// environment file still a regular file in the stack. Answers with the first
// file that is not, named by path, never its content, using the same check
// apply-local runs under the stack lease for the repair that follows.
blueprintsRouter.post('/env-inputs-presence', async (req: Request, res: Response): Promise<void> => {
    if (req.machineAuthScope !== 'node_proxy' && req.machineAuthScope !== 'pilot_tunnel') {
        res.status(403).json({ error: 'The presence check is answered to the hub only' });
        return;
    }
    const body = (req.body ?? {}) as { stackName?: unknown; paths?: unknown };
    if (typeof body.stackName !== 'string' || !isValidStackName(body.stackName)) {
        res.status(400).json({ error: 'Invalid stack name' });
        return;
    }
    if (!requirePermission(req, res, 'stack:read', 'stack', body.stackName)) return;
    const paths = parseRequiredEnvInputs(body.paths, ENV_INPUT_PRESENCE_BATCH);
    if (!paths) {
        res.status(400).json({ error: 'paths must be a list of stack-relative environment file paths' });
        return;
    }
    const baseDir = path.resolve(NodeRegistry.getInstance().getComposeDir(req.nodeId));
    const stackDir = path.resolve(baseDir, body.stackName);
    if (!stackDir.startsWith(baseDir + path.sep)) {
        res.status(400).json({ error: 'Invalid path' });
        return;
    }
    try {
        res.json({ contractVersion: 1, missing: await envInputAbsence(stackDir, paths) });
    } catch (error) {
        console.error('[Blueprints] env input presence check failed:', sanitizeForLog(getErrorMessage(error, 'unknown')));
        res.status(500).json({ error: 'Could not check the environment files on this node' });
    }
});

// Node-to-node atomic blueprint withdraw. Ownership is validated under the
// delete lock on this node. Requires stack:delete and refuses Sencho's own stack.
blueprintsRouter.post('/withdraw-local', async (req: Request, res: Response): Promise<void> => {
    const body = (req.body ?? {}) as { stackName?: unknown; blueprintId?: unknown };
    if (typeof body.stackName !== 'string' || !isValidStackName(body.stackName)) {
        res.status(400).json({ error: 'Invalid stack name' });
        return;
    }
    if (typeof body.blueprintId !== 'number' || !Number.isInteger(body.blueprintId) || body.blueprintId <= 0) {
        res.status(400).json({ error: 'blueprintId must be a positive integer' });
        return;
    }
    if (!requirePermission(req, res, 'stack:delete', 'stack', body.stackName)) return;
    if (await refuseIfSelfStack(req, res, body.stackName)) return;

    try {
        const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
            nodeId: req.nodeId,
            stackName: body.stackName,
            pruneVolumes: false,
            actor: req.user?.username ?? 'system:blueprint',
            requireBlueprintId: body.blueprintId,
        });
        if (result.ok) {
            res.json({
                status: result.status === 'already_absent' ? 'already_absent' : 'withdrawn',
            });
            return;
        }
        if (result.code === 'name_conflict') {
            res.status(409).json({ error: result.error, code: 'name_conflict' });
            return;
        }
        if (result.code === 'lock_conflict') {
            res.status(409).json({
                error: result.error,
                code: 'stack_op_in_progress',
                inProgress: { action: result.existingAction },
            });
            return;
        }
        // A data restore overwriting a directory the stack holds is a refusal to
        // try again later, the same answer DELETE /api/stacks/:stackName gives.
        if (
          result.code === 'docker_endpoint_protected' ||
          result.code === 'compose_inputs_refused' ||
          result.code === 'data_restore' ||
          result.code === 'project_claim_conflict'
        ) {
            res.status(409).json({ error: result.error, code: result.code });
            return;
        }
        res.status(500).json({ error: result.error });
    } catch (error) {
        console.error('[Blueprints] withdraw-local error:', sanitizeForLog(getErrorMessage(error, 'withdraw failed')));
        res.status(500).json({ error: getErrorMessage(error, 'Blueprint withdraw failed') });
    }
});

blueprintsRouter.post('/:id/apply', async (req: Request, res: Response): Promise<void> => {
    if (!requirePermission(req, res, 'stack:create')) return;
    if (!requirePermission(req, res, 'stack:deploy')) return;
    const id = parseIntParam(req, res, 'id');
    if (id === null) return;
    try {
        const blueprint = DatabaseService.getInstance().getBlueprint(id);
        if (!blueprint) { res.status(404).json({ error: 'Blueprint not found' }); return; }
        if (refuseGitManagedContent(res, blueprint, GIT_MANAGED_INLINE_ERROR)) return;
        if (!blueprint.enabled) {
            res.status(409).json({ error: 'Blueprint is disabled. Enable it before applying.', code: 'blueprint_disabled' });
            return;
        }

        const body = (req.body ?? {}) as { planFingerprint?: unknown; actions?: unknown; gitopsFingerprint?: unknown };
        if (typeof body.planFingerprint !== 'string' || body.planFingerprint.length === 0) {
            res.status(400).json({ error: 'planFingerprint is required', code: 'CONFIRM_REQUIRED' });
            return;
        }
        // The intent fingerprint covers compose content and selector intent. The
        // evidence fingerprint covers the GitOps authority facts the unified
        // preview displays (acceptance, artifact identity, placement approval,
        // rollout authorization). A Git-bound Blueprint must echo both; a
        // Blueprint with no live application has neither and stays unchanged.
        const gitopsFingerprint = typeof body.gitopsFingerprint === 'string' ? body.gitopsFingerprint : null;
        const parsedActions = parseConfirmableActionsBody(body.actions);
        if (!parsedActions.ok) {
            res.status(400).json({ error: `Invalid actions: ${parsedActions.reason}`, code: 'CONFIRM_REQUIRED' });
            return;
        }

        const preview = await buildBlueprintPreview(id, { gitOps: true });
        if (!preview) {
            res.status(404).json({ error: 'Blueprint not found' });
            return;
        }
        if (preview.summary.blocker > 0) {
            res.status(409).json({ error: 'Plan has blockers', code: 'PLAN_BLOCKED', preview });
            return;
        }
        if (
            body.planFingerprint !== preview.planFingerprint
            || gitopsFingerprint !== preview.gitopsFingerprint
            || !confirmableActionsEqual(parsedActions.actions, preview.confirmableActions)
        ) {
            res.status(409).json({ error: 'Preview is stale; refresh and confirm again', code: 'PREVIEW_STALE', preview });
            return;
        }

        const blast = deriveBlastFromConfirmableActions(preview.confirmableActions);
        const approved = DatabaseService.getInstance().setBlueprintApproval(id, {
            intentFingerprint: preview.planFingerprint,
            blastJson: serializeApprovedBlast(blast),
            approvedBy: req.user?.username ?? null,
        });
        // Dual-write: blueprints.approval_* above remains the legacy surface.
        // When a live GitOps app exists, also open placement_approval plus a
        // legacy_inline generation so the reconciler can fail closed on
        // place-outside-frozen or remove of a still-required node. Missing
        // app (pre-migration edge) is logged and skipped; legacy columns
        // still gate reconcileConfirmedPlan.
        const store = GitOpsStore.getInstance();
        const gitopsApp = store.getLiveBlueprintApplication(id);
        const clearDualWrite = (applicationId: string | null) => {
            DatabaseService.getInstance().clearBlueprintApproval(id);
            if (!applicationId) return;
            try {
                GitOpsTransitions.getInstance().placementInvalidated({
                    applicationId,
                    envelope: {
                        operationId: newGitOpsId(),
                        actor: req.user?.username ?? null,
                        trigger: 'blueprint_apply_refuse',
                        at: Date.now(),
                    },
                });
            } catch (error) {
                console.error(
                    '[Blueprints] Failed to invalidate GitOps placement after Apply refuse:',
                    sanitizeForLog(getErrorMessage(error, 'placementInvalidated failed')),
                );
            }
        };
        const refuseStale = async (code: string, message: string): Promise<void> => {
            const fresh = await buildBlueprintPreview(id, { gitOps: true });
            res.status(409).json({ error: message, code, preview: fresh });
        };

        if (!gitopsApp) {
            console.warn(
                `[Blueprints] Apply: no live GitOps application for blueprint ${id}; legacy approval only`,
            );
        } else {
            const intent = gitopsApp.intent_revision_id
                ? store.getIntentRevision(gitopsApp.intent_revision_id)
                : undefined;
            const candidate = gitopsApp.rollout_candidate_id
                ? store.getRolloutCandidate(gitopsApp.rollout_candidate_id)
                : undefined;
            if (!intent || !candidate) {
                console.error(
                    `[Blueprints] Apply: live GitOps application for blueprint ${id} lacks intent or candidate; refusing`,
                );
                clearDualWrite(gitopsApp.id);
                await refuseStale(
                    'GITOPS_PLACEMENT_FAILED',
                    'Blueprint placement is not ready; refresh and confirm again',
                );
                return;
            }
            const requiredNodeIds = canonicalizeNodeIds(
                blast.filter((entry) => entry.outcome === 'place').map((entry) => entry.nodeId),
            );
            const at = Date.now();
            try {
                GitOpsTransitions.getInstance().placementApproved({
                    applicationId: gitopsApp.id,
                    approvalId: newGitOpsId(),
                    intentRevisionId: intent.id,
                    blastJson: encodeGitOpsApprovedTargetEffectJson(blast),
                    requiredNodeIds,
                    fingerprint: preview.planFingerprint,
                    // An operator applied the Blueprint, so the authority is
                    // theirs and no policy decided it.
                    authority: 'operator',
                    policyProvenanceJson: null,
                    actor: req.user?.username ?? null,
                    envelope: {
                        operationId: newGitOpsId(),
                        actor: req.user?.username ?? null,
                        trigger: 'blueprint_apply',
                        at,
                    },
                    rolloutGenerationId: newGitOpsId(),
                    candidateId: candidate.id,
                    strategyJson: intent.rollout_strategy_json,
                });
            } catch (error) {
                console.error(
                    '[Blueprints] GitOps placement approval failed; clearing dual-write:',
                    sanitizeForLog(getErrorMessage(error, 'placementApproved failed')),
                );
                clearDualWrite(gitopsApp.id);
                const code = error instanceof GitOpsTransitionError
                    ? 'GITOPS_PLACEMENT_FAILED'
                    : 'PREVIEW_STALE';
                await refuseStale(
                    code,
                    code === 'GITOPS_PLACEMENT_FAILED'
                        ? 'Blueprint placement could not be recorded; refresh and confirm again'
                        : 'Preview is stale; refresh and confirm again',
                );
                return;
            }
        }
        // planFingerprint is from an earlier preview. Concurrent compose/selector
        // edits can invalidate it before approval persists, or the reconciler can
        // refuse if the live gate no longer matches. Both paths clear and 409.
        const approvalMatches = !!approved && intentFingerprint(approved) === preview.planFingerprint;
        const plan = approvalMatches
            ? await BlueprintReconciler.getInstance().reconcileConfirmedPlan(id, preview.executorActions)
            : null;
        if (!plan || plan.refused) {
            clearDualWrite(gitopsApp?.id ?? null);
            await refuseStale('PREVIEW_STALE', 'Preview is stale; refresh and confirm again');
            return;
        }
        // Snapshot deploy may finish after a concurrent edit cleared approval.
        // Report the live composed approval, the same authority the preview and
        // the tick read; do not hardcode "approved".
        const live = DatabaseService.getInstance().getBlueprint(id);
        const { effectiveApproval } = live
            ? composeEffectiveApproval(live, preview.executorActions)
            : { effectiveApproval: 'pending' as const };
        const outcomeSummary = summarizeConfirmedOutcomes(plan.outcomes);
        const message = effectiveApproval === 'approved'
            ? messageForConfirmedOutcomes(outcomeSummary)
            : messageForSnapshotFinishedWithStaleApproval(outcomeSummary);
        // Eligibility follows a genuine completed action, not the approval
        // gate: an all-failed, all-pending, skipped or zero-action apply is
        // approved but did not deploy anything. Partial success (ok > 0) still
        // counts.
        if (outcomeSummary.ok > 0) markCommunitySupportMilestone(res, 'gitops');
        res.json({
            message,
            blueprintId: id,
            effectiveApproval,
            outcomes: plan.outcomes,
            outcomeSummary,
        });
    } catch (error) {
        console.error('[Blueprints] Apply error:', error);
        res.status(500).json({ error: 'Failed to apply blueprint' });
    }
});

blueprintsRouter.post('/:id/withdraw/:nodeId', async (req: Request, res: Response): Promise<void> => {
    const id = parseIntParam(req, res, 'id');
    if (id === null) return;
    const nodeId = parseIntParam(req, res, 'nodeId');
    if (nodeId === null) return;
    const confirm = typeof req.body?.confirm === 'string' ? req.body.confirm : 'standard';
    if (!['standard', 'snapshot_then_evict', 'evict_and_destroy'].includes(confirm)) {
        res.status(400).json({ error: 'confirm must be one of: standard, snapshot_then_evict, evict_and_destroy' });
        return;
    }
    try {
        const blueprint = DatabaseService.getInstance().getBlueprint(id);
        if (!blueprint) { res.status(404).json({ error: 'Blueprint not found' }); return; }
        if (!requirePermission(req, res, 'stack:delete', 'stack', blueprint.name, nodeId)) return;
        const node = DatabaseService.getInstance().getNode(nodeId);
        if (!node) { res.status(404).json({ error: 'Node not found' }); return; }
        const isStateful = blueprint.classification === 'stateful' || blueprint.classification === 'unknown';
        if (isStateful && confirm === 'standard') {
            res.status(409).json({
                error: 'This blueprint is stateful. Pass confirm = "snapshot_then_evict" or "evict_and_destroy" to evict.',
                code: 'evict_blocked',
            });
            return;
        }
        // Destructive eviction (and reconciler-queued evict_blocked rows) require a
        // current approved remove outcome. Plain stateless "standard" withdraw
        // remains an immediate operator stop (no remove blast required).
        const existingDep = DatabaseService.getInstance().getDeployment(id, nodeId);
        const destructiveConfirm = confirm === 'snapshot_then_evict' || confirm === 'evict_and_destroy';
        if (destructiveConfirm || existingDep?.status === 'evict_blocked') {
            const guard = BlueprintReconciler.getInstance().validateWithdrawConfirmation(id, nodeId);
            if (!guard.ok) {
                res.status(409).json({ error: guard.error, code: guard.code });
                return;
            }
        }
        let snapshotId: number | null = null;
        if (confirm === 'snapshot_then_evict') {
            const compose = blueprint.compose_content;
            if (!compose || compose.trim().length === 0) {
                res.status(500).json({
                    error: 'Blueprint has no compose content to snapshot',
                    code: 'snapshot_failed',
                });
                return;
            }
            try {
                const db = DatabaseService.getInstance();
                const username = req.user?.username ?? 'admin';
                snapshotId = db.createSnapshot(
                    `Pre-eviction: blueprint=${blueprint.name} node=${node.name}`,
                    username,
                    1,
                    1,
                    '[]',
                );
                db.insertSnapshotFiles(snapshotId, [{
                    nodeId: node.id,
                    nodeName: node.name,
                    stackName: blueprint.name,
                    filename: 'compose.yaml',
                    content: compose,
                }]);
            } catch (snapErr) {
                console.error('[Blueprints] Pre-eviction snapshot failed:', snapErr);
                if (snapshotId !== null) {
                    try { DatabaseService.getInstance().deleteSnapshot(snapshotId); }
                    catch (cleanupErr) { console.error('[Blueprints] Failed to clean up orphan snapshot row:', cleanupErr); }
                }
                res.status(500).json({
                    error: 'Failed to capture compose snapshot before eviction',
                    code: 'snapshot_failed',
                });
                return;
            }
        }
        const result = await BlueprintService.getInstance().withdrawFromNode(blueprint, node);
        res.json({
            status: result.status,
            error: result.error ?? null,
            snapshotPolicy: confirm,
            snapshotId,
        });
    } catch (error) {
        console.error('[Blueprints] Withdraw error:', error);
        res.status(500).json({ error: getErrorMessage(error, 'Failed to withdraw blueprint') });
    }
});

blueprintsRouter.post('/:id/accept/:nodeId', async (req: Request, res: Response): Promise<void> => {
    const id = parseIntParam(req, res, 'id');
    if (id === null) return;
    const nodeId = parseIntParam(req, res, 'nodeId');
    if (nodeId === null) return;
    const mode = typeof req.body?.mode === 'string' ? req.body.mode : '';
    if (!['fresh', 'restore_from_snapshot'].includes(mode)) {
        res.status(400).json({ error: 'mode must be "fresh" or "restore_from_snapshot"' });
        return;
    }
    try {
        const blueprint = DatabaseService.getInstance().getBlueprint(id);
        if (!blueprint) { res.status(404).json({ error: 'Blueprint not found' }); return; }
        if (refuseGitManagedContent(res, blueprint, GIT_MANAGED_INLINE_ERROR)) return;
        if (!requirePermission(req, res, 'stack:deploy', 'stack', blueprint.name, nodeId)) return;
        const guard = BlueprintReconciler.getInstance().validateGuardConfirmation(id, nodeId, 'accept');
        if (!guard.ok) {
            res.status(409).json({ error: guard.error, code: guard.code });
            return;
        }
        // 'restore_from_snapshot' is reserved for the future Volume Migration feature.
        // v1 always proceeds with a fresh deploy; the mode is recorded for audit purposes only.
        await BlueprintReconciler.getInstance().forceDeploy(id, nodeId);
        res.json({ status: 'deploying', mode });
    } catch (error) {
        console.error('[Blueprints] Accept error:', error);
        res.status(500).json({ error: getErrorMessage(error, 'Failed to accept deployment') });
    }
});

/**
 * Check a name-conflict row again. Re-runs the ownership check only: a name
 * still taken leaves the row as it is, a name that is free releases the row to
 * `pending` so the next reconcile tick decides what happens. It never deploys,
 * and a check that cannot tell leaves the row in conflict and answers an error.
 * Same authority as accepting a deployment on this node.
 */
blueprintsRouter.post('/:id/deployments/:nodeId/recheck', async (req: Request, res: Response): Promise<void> => {
    const id = parseIntParam(req, res, 'id');
    if (id === null) return;
    const nodeId = parseIntParam(req, res, 'nodeId');
    if (nodeId === null) return;
    try {
        const db = DatabaseService.getInstance();
        const blueprint = db.getBlueprint(id);
        if (!blueprint) { res.status(404).json({ error: 'Blueprint not found' }); return; }
        if (refuseGitManagedContent(res, blueprint, GIT_MANAGED_INLINE_ERROR)) return;
        if (!requirePermission(req, res, 'stack:deploy', 'stack', blueprint.name, nodeId)) return;
        const node = db.getNode(nodeId);
        const deployment = db.getDeployment(id, nodeId);
        if (!node || !deployment) { res.status(404).json({ error: 'Deployment not found' }); return; }
        if (deployment.status !== 'name_conflict') {
            res.status(409).json({ error: 'This deployment is not in a name conflict.', code: 'not_name_conflict', status: deployment.status });
            return;
        }
        const result = await BlueprintService.getInstance().recheckNameConflict(blueprint, node);
        res.json({ cleared: result.cleared, status: result.deployment.status });
    } catch (error) {
        if (error instanceof BlueprintOwnershipProbeError) {
            console.error('[Blueprints] Name conflict recheck could not verify ownership:', sanitizeForLog(error.message));
            res.status(500).json({ error: error.message, code: 'ownership_probe_failed' });
            return;
        }
        console.error('[Blueprints] Recheck error:', sanitizeForLog(getErrorMessage(error, 'recheck failed')));
        res.status(500).json({ error: getErrorMessage(error, 'Failed to recheck the name conflict') });
    }
});

blueprintsRouter.get('/:id/preview', async (req: Request, res: Response): Promise<void> => {
    if (!requirePermission(req, res, 'node:read')) return;
    const id = parseIntParam(req, res, 'id');
    if (id === null) return;
    try {
        const preview = await buildBlueprintPreview(id, { gitOps: true });
        if (!preview) { res.status(404).json({ error: 'Blueprint not found' }); return; }
        res.json(preview);
    } catch (error) {
        console.error('[Blueprints] Preview error:', error);
        res.status(500).json({ error: 'Failed to preview blueprint' });
    }
});

// Environment-file delivery per node for a Git-managed Blueprint, with each
// node's own keys for its stack. Hub-only, like the rest of the catalog.
function loadBlueprintForKeys(req: Request, res: Response): Blueprint | null {
    const id = parseIntParam(req, res, 'id');
    if (id === null) return null;
    const blueprint = DatabaseService.getInstance().getBlueprint(id);
    if (!blueprint) {
        res.status(404).json({ error: 'Blueprint not found' });
        return null;
    }
    return blueprint;
}

/** A key action is authorized for the Blueprint's stack on the node it acts on. */
function loadKeyActionTarget(req: Request, res: Response): { blueprint: Blueprint; nodeId: number } | null {
    const blueprint = loadBlueprintForKeys(req, res);
    if (!blueprint) return null;
    const nodeId = parseIntParam(req, res, 'nodeId');
    if (nodeId === null) return null;
    if (!requirePermission(req, res, 'stack:edit', 'stack', blueprint.name, nodeId)) return null;
    return { blueprint, nodeId };
}

function respondKeyActionFailure(res: Response, error: unknown, context: string): void {
    if (error instanceof BlueprintKeyActionError) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
    }
    console.error(`[Blueprints] ${context}:`, sanitizeForLog(getErrorMessage(error, 'unknown')));
    res.status(502).json({ error: 'The node could not be reached.' });
}

blueprintsRouter.get('/:id/env-delivery', async (req: Request, res: Response): Promise<void> => {
    if (!requirePermission(req, res, 'node:read')) return;
    const blueprint = loadBlueprintForKeys(req, res);
    if (!blueprint) return;
    try {
        // Each node row is shown only to a caller who may read the stack there.
        res.json(await describeBlueprintEnvDelivery(
            blueprint.id,
            (nodeId) => checkPermission(req, 'stack:read', 'stack', blueprint.name, nodeId),
        ));
    } catch (error) {
        console.error('[Blueprints] env delivery view failed:', sanitizeForLog(getErrorMessage(error, 'unknown')));
        res.status(500).json({ error: 'Failed to read environment-file delivery' });
    }
});

blueprintsRouter.post('/:id/target-keys/:nodeId', async (req: Request, res: Response): Promise<void> => {
    const keyTarget = loadKeyActionTarget(req, res);
    if (!keyTarget) return;
    const { blueprint, nodeId } = keyTarget;
    try {
        const label = typeof req.body?.label === 'string' ? req.body.label.slice(0, 120) : null;
        const created = await createBlueprintTargetKey(blueprint.id, nodeId, label);
        res.locals.auditSummary = `Created a key for Blueprint "${blueprint.name}" on node ${nodeId}`;
        res.status(201).json(created);
    } catch (error) {
        respondKeyActionFailure(res, error, 'create key');
    }
});

blueprintsRouter.post('/:id/target-keys/:nodeId/import', async (req: Request, res: Response): Promise<void> => {
    const keyTarget = loadKeyActionTarget(req, res);
    if (!keyTarget) return;
    const { blueprint, nodeId } = keyTarget;
    const identity = typeof req.body?.identity === 'string' ? req.body.identity : '';
    if (!identity.trim()) {
        res.status(400).json({ error: 'identity is required' });
        return;
    }
    try {
        const label = typeof req.body?.label === 'string' ? req.body.label.slice(0, 120) : null;
        const imported = await importBlueprintTargetKey(blueprint.id, nodeId, identity, label);
        res.locals.auditSummary = `Imported a key for Blueprint "${blueprint.name}" on node ${nodeId}`;
        res.status(201).json(imported);
    } catch (error) {
        respondKeyActionFailure(res, error, 'import key');
    }
});

// The audited re-pin: points a node key at this hub and this Blueprint, for an
// operator who may edit the Blueprint's stack on that node.
blueprintsRouter.post('/:id/target-keys/:nodeId/:keyId/pin', async (req: Request, res: Response): Promise<void> => {
    const keyTarget = loadKeyActionTarget(req, res);
    if (!keyTarget) return;
    const { blueprint, nodeId } = keyTarget;
    try {
        const key = await repinBlueprintTargetKey(blueprint.id, nodeId, req.params.keyId as string);
        res.locals.auditSummary = `Pinned a key on node ${nodeId} to Blueprint "${blueprint.name}"`;
        res.json(key);
    } catch (error) {
        respondKeyActionFailure(res, error, 're-pin key');
    }
});

blueprintsRouter.delete('/:id/target-keys/:nodeId/:keyId', async (req: Request, res: Response): Promise<void> => {
    const keyTarget = loadKeyActionTarget(req, res);
    if (!keyTarget) return;
    const { blueprint, nodeId } = keyTarget;
    try {
        await deleteBlueprintTargetKey(blueprint.id, nodeId, req.params.keyId as string);
        res.locals.auditSummary = `Removed a key for Blueprint "${blueprint.name}" on node ${nodeId}`;
        res.status(204).end();
    } catch (error) {
        respondKeyActionFailure(res, error, 'remove key');
    }
});

blueprintsRouter.get('/:id/content-binding', (req: Request, res: Response): void => {
    if (!requirePermission(req, res, 'node:read')) return;
    const id = parseIntParam(req, res, 'id');
    if (id === null) return;
    try {
        const binding = GitOpsBindingService.getInstance().describeContentBinding(id);
        if (!binding) {
            res.status(404).json({ error: 'Blueprint not found' });
            return;
        }
        res.json(binding);
    } catch (error) {
        console.error('[Blueprints] Content-binding get error:', error);
        res.status(500).json({ error: 'Failed to read Blueprint content binding' });
    }
});

blueprintsRouter.post('/:id/content-binding/preview', async (req: Request, res: Response): Promise<void> => {
    const target = loadConvertBinding(req, res);
    if (!target) return;
    try {
        const preview = await GitOpsBindingService.getInstance().previewConvertInlineToGit({
            blueprintId: target.blueprint.id,
            applicationId: target.applicationId,
        });
        res.json(preview);
    } catch (error) {
        respondBindingFailure(res, error, 'Content-binding preview error', 'Failed to preview Blueprint content binding');
    }
});

blueprintsRouter.put('/:id/content-binding', (req: Request, res: Response): void => {
    const target = loadConvertBinding(req, res);
    if (!target) return;
    try {
        const service = GitOpsBindingService.getInstance();
        service.convertInlineToGit({
            blueprintId: target.blueprint.id,
            applicationId: target.applicationId,
            actor: auditActorUsername(req),
        });
        res.json(service.describeContentBinding(target.blueprint.id));
    } catch (error) {
        respondBindingFailure(res, error, 'Content-binding convert error', 'Failed to convert Blueprint content binding');
    }
});

blueprintsRouter.post('/:id/content-binding/detach/preview', (req, res) => respondBindingPreview(
    req,
    res,
    (blueprintId) => GitOpsBindingService.getInstance().previewDetachToInline(blueprintId),
    'Content-binding detach preview error',
    'Failed to preview Blueprint detach',
));

blueprintsRouter.post('/:id/content-binding/retire/preview', (req, res) => respondBindingPreview(
    req,
    res,
    (blueprintId) => GitOpsBindingService.getInstance().previewRetireToDirect(blueprintId),
    'Content-binding retire preview error',
    'Failed to preview Blueprint retire',
));

blueprintsRouter.post('/:id/content-binding/retire', (req: Request, res: Response): void => {
    const blueprint = loadBlueprintForBindingEdit(req, res);
    if (!blueprint) return;
    try {
        const service = GitOpsBindingService.getInstance();
        service.retireToDirect({
            blueprintId: blueprint.id,
            actor: auditActorUsername(req),
        });
        res.json(service.describeContentBinding(blueprint.id));
    } catch (error) {
        respondBindingFailure(res, error, 'Content-binding retire error', 'Failed to retire Blueprint content binding');
    }
});

blueprintsRouter.delete('/:id/content-binding', (req: Request, res: Response): void => {
    const blueprint = loadBlueprintForBindingEdit(req, res);
    if (!blueprint) return;
    try {
        const service = GitOpsBindingService.getInstance();
        service.detachToInline({
            blueprintId: blueprint.id,
            actor: auditActorUsername(req),
        });
        res.json(service.describeContentBinding(blueprint.id));
    } catch (error) {
        respondBindingFailure(res, error, 'Content-binding detach error', 'Failed to detach Blueprint content binding');
    }
});

blueprintsRouter.put('/:id/pin', async (req: Request, res: Response): Promise<void> => {
    if (!requireBody(req, res)) return;
    const id = parseIntParam(req, res, 'id');
    if (id === null) return;
    const rawNodeId = (req.body as { nodeId?: unknown }).nodeId;
    let nodeId: number | null;
    if (rawNodeId === null) {
        nodeId = null;
    } else if (typeof rawNodeId === 'number' && Number.isInteger(rawNodeId) && rawNodeId > 0) {
        nodeId = rawNodeId;
    } else {
        res.status(400).json({ error: 'nodeId must be a positive integer or null' });
        return;
    }
    if (!requirePermission(req, res, 'node:manage', nodeId === null ? undefined : 'node', nodeId === null ? undefined : String(nodeId))) return;
    try {
        const blueprint = DatabaseService.getInstance().getBlueprint(id);
        if (!blueprint) { res.status(404).json({ error: 'Blueprint not found' }); return; }
        if (nodeId !== null) {
            const node = DatabaseService.getInstance().getNode(nodeId);
            if (!node) { res.status(404).json({ error: 'Node not found' }); return; }
        }
        const { blueprint: updated } = commitBlueprintPin(id, nodeId, req.user?.username ?? null, desiredNodeIdsFor);
        if (!updated) { res.status(404).json({ error: 'Blueprint not found' }); return; }
        if (isDebugEnabled()) console.log('[Federation:diag] pinned blueprint=%s node=%s', sanitizeForLog(id), sanitizeForLog(nodeId));
        // Projected before the reconcile is kicked off, so the response describes
        // the state this request committed rather than whatever the background
        // pass has reached by the time it is serialized.
        const gitopsRevision = projectCommittedRevision(id, 'blueprint pin');
        // A pin that moved, including clearing one, waits for Confirm Apply, so
        // reconcileOne cannot place the freed node on its own. Re-pinning the
        // node already pinned changes nothing and leaves approval intact.
        // Called either way so the resulting state is evaluated immediately
        // instead of waiting for the next tick.
        if (updated.enabled) {
            BlueprintReconciler.getInstance().reconcileOne(id).catch(err => {
                console.warn('[Blueprints] post-pin reconcileOne failed:', err);
            });
        }
        res.json({ ...updated, gitopsRevision });
    } catch (error) {
        console.error('[Blueprints] Pin error:', error);
        res.status(500).json({ error: 'Failed to update blueprint pin' });
    }
});

blueprintsRouter.post('/analyze', (req: Request, res: Response): void => {
    if (!requireBody(req, res)) return;
    const composeContent = typeof req.body?.compose_content === 'string' ? req.body.compose_content : '';
    if (!composeContent.trim()) {
        res.status(400).json({ error: 'compose_content is required' });
        return;
    }
    if (Buffer.byteLength(composeContent, 'utf8') > MAX_BLUEPRINT_COMPOSE_BYTES) {
        res.status(400).json({ error: `compose_content must be ${MAX_BLUEPRINT_COMPOSE_BYTES} bytes or fewer` });
        return;
    }
    const result = BlueprintAnalyzer.analyze(composeContent);
    res.json(result);
});
