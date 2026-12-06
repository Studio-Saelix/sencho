/**
 * Preview-confirm apply binding and stale-guard behaviour.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import axios from 'axios';
import fs from 'fs';
import path from 'path';
import {
    setupTestDb,
    cleanupTestDb,
    loginAsTestAdmin,
    TEST_USERNAME,
} from './helpers/setupTestDb';

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let BlueprintReconciler: typeof import('../services/BlueprintReconciler').BlueprintReconciler;
let counter = 0;

function seedNode(): { id: number; name: string } {
    counter += 1;
    const name = `bp-preview-node-${counter}`;
    const db = DatabaseService.getInstance().getDb();
    const result = db.prepare(
        `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, created_at)
         VALUES (?, 'local', 'proxy', '/tmp/compose', 0, 'online', ?)`,
    ).run(name, Date.now());
    return { id: result.lastInsertRowid as number, name };
}

function validBlueprintBody(nodeId: number) {
    return {
        name: `bp-preview-${counter + 1}`,
        compose_content: 'services:\n  app:\n    image: nginx\n',
        selector: { type: 'nodes', ids: [nodeId] },
        drift_mode: 'observe',
    };
}

/**
 * A remote node standing in for a leaf, with the proxy target and the leaf's
 * two HTTP answers stubbed. The preview's create blocker reaches a remote node
 * through the proxy target, so a test that leaves it unstubbed makes the probe
 * throw and the catch paint a blocker over the result: it would pass whatever
 * the projection said. `collides` is whether the leaf lists the stack.
 *
 * Both URLs are stubbed separately because a mock answering every GET the same
 * way cannot show which call was made.
 */
async function seedRemoteLeaf(collides: boolean): Promise<{ id: number; stackName: string }> {
    counter += 1;
    const db = DatabaseService.getInstance().getDb();
    const id = db.prepare(
        `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, created_at)
         VALUES (?, 'remote', 'proxy', '/tmp/compose', 0, 'online', ?)`,
    ).run(`bp-preview-remote-${counter}`, Date.now()).lastInsertRowid as number;
    const stackName = 'bp-preview-collide';

    const { NodeRegistry } = await import('../services/NodeRegistry');
    const registry = NodeRegistry.getInstance();
    vi.spyOn(registry, 'getProxyTarget').mockReturnValue({
        nodeId: id,
        apiUrl: 'https://leaf.example.test:1852',
        apiToken: 'test-token',
        trustedLoopback: false,
    } as unknown as ReturnType<typeof registry.getProxyTarget>);
    const listUrl = 'https://leaf.example.test:1852/api/stacks';
    vi.spyOn(axios, 'get').mockImplementation((url: string) =>
        String(url) === listUrl
            ? Promise.resolve({ status: 200, data: collides ? [stackName] : [] })
            : Promise.resolve({ status: 404, data: { error: 'File not found', code: 'NOT_FOUND' } }));

    return { id, stackName };
}

beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ app } = await import('../index'));
    ({ DatabaseService } = await import('../services/DatabaseService'));
    ({ BlueprintReconciler } = await import('../services/BlueprintReconciler'));
    adminCookie = await loginAsTestAdmin(app);
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(BlueprintReconciler.getInstance(), 'reconcileConfirmedPlan').mockResolvedValue({ outcomes: [] });
    const db = DatabaseService.getInstance().getDb();
    db.prepare('DELETE FROM blueprint_deployments').run();
    db.prepare('DELETE FROM blueprints').run();
    db.prepare('DELETE FROM nodes WHERE is_default = 0').run();
});

describe('POST /api/blueprints/:id/apply confirm binding', () => {
    it('rejects apply without planFingerprint', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        const res = await request(app)
            .post(`/api/blueprints/${created.body.id}/apply`)
            .set('Cookie', adminCookie)
            .send({});
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('CONFIRM_REQUIRED');
    });

    it('rejects stale fingerprint with PREVIEW_STALE', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);

        const res = await request(app)
            .post(`/api/blueprints/${created.body.id}/apply`)
            .set('Cookie', adminCookie)
            .send({
                planFingerprint: 'deadbeef',
                gitopsFingerprint: preview.body.gitopsFingerprint,
                actions: preview.body.confirmableActions,
            });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('PREVIEW_STALE');
    });

    it('rejects an omitted evidence fingerprint when the preview carries one', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);
        expect(preview.body.gitopsFingerprint).toEqual(expect.any(String));

        const reconcileSpy = vi.mocked(BlueprintReconciler.getInstance().reconcileConfirmedPlan);
        const res = await request(app)
            .post(`/api/blueprints/${created.body.id}/apply`)
            .set('Cookie', adminCookie)
            .send({
                planFingerprint: preview.body.planFingerprint,
                actions: preview.body.confirmableActions,
            });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('PREVIEW_STALE');
        expect(reconcileSpy).not.toHaveBeenCalled();
    });

    it('applies with a null evidence fingerprint when the Blueprint has no live application', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        DatabaseService.getInstance().getDb().prepare(
            `UPDATE gitops_applications SET lifecycle_status = 'deleted' WHERE blueprint_id = ?`,
        ).run(created.body.id);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);
        expect(preview.body.gitops.targetMode).toBe('not_applicable');
        expect(preview.body.gitopsFingerprint).toBeNull();

        const reconcileSpy = vi.mocked(BlueprintReconciler.getInstance().reconcileConfirmedPlan);
        const res = await request(app)
            .post(`/api/blueprints/${created.body.id}/apply`)
            .set('Cookie', adminCookie)
            .send({
                planFingerprint: preview.body.planFingerprint,
                gitopsFingerprint: null,
                actions: preview.body.confirmableActions,
            });
        expect(res.status).toBe(200);
        expect(res.body.effectiveApproval).toBe('approved');
        expect(reconcileSpy).toHaveBeenCalledWith(created.body.id, preview.body.executorActions);
    });

    it('rejects moved GitOps evidence with PREVIEW_STALE even when intent still matches', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);
        expect(preview.body.gitops.targetMode).toBe('inline_blueprint');
        expect(preview.body.gitopsFingerprint).toEqual(expect.any(String));

        // The recorded authority moves under the preview without touching the
        // Blueprint row, so the intent fingerprint alone would still confirm.
        DatabaseService.getInstance().getDb().prepare(
            `UPDATE gitops_applications SET placement_approval_ref = ?, rollout_generation_id = ?
             WHERE blueprint_id = ?`,
        ).run('approval-outside-preview', 'generation-outside-preview', created.body.id);

        const reconcileSpy = vi.mocked(BlueprintReconciler.getInstance().reconcileConfirmedPlan);
        const res = await request(app)
            .post(`/api/blueprints/${created.body.id}/apply`)
            .set('Cookie', adminCookie)
            .send({
                planFingerprint: preview.body.planFingerprint,
                gitopsFingerprint: preview.body.gitopsFingerprint,
                actions: preview.body.confirmableActions,
            });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('PREVIEW_STALE');
        expect(res.body.preview.gitopsFingerprint).not.toBe(preview.body.gitopsFingerprint);
        expect(reconcileSpy).not.toHaveBeenCalled();
    });

    it('persists approval and calls reconcileConfirmedPlan with executor actions', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);
        expect(preview.body.effectiveApproval).toBe('pending');
        expect(preview.body.planFingerprint).toBeTruthy();

        const reconcileSpy = vi.mocked(BlueprintReconciler.getInstance().reconcileConfirmedPlan);
        const res = await request(app)
            .post(`/api/blueprints/${created.body.id}/apply`)
            .set('Cookie', adminCookie)
            .send({
                planFingerprint: preview.body.planFingerprint,
                gitopsFingerprint: preview.body.gitopsFingerprint,
                actions: preview.body.confirmableActions,
            });
        expect(res.status).toBe(200);
        expect(res.body.effectiveApproval).toBe('approved');
        expect(res.body.outcomes).toEqual([]);
        expect(res.body.outcomeSummary).toEqual({
            total: 0,
            ok: 0,
            failed: 0,
            pending: 0,
            skipped: 0,
        });
        expect(reconcileSpy).toHaveBeenCalledWith(created.body.id, preview.body.executorActions);

        const detail = await request(app)
            .get(`/api/blueprints/${created.body.id}`)
            .set('Cookie', adminCookie);
        expect(detail.status).toBe(200);
        expect(detail.body.effectiveApproval).toBe('approved');

        const stored = DatabaseService.getInstance().getBlueprint(created.body.id)!;
        expect(stored.approval_status).toBe('approved');
        expect(stored.approved_intent_fingerprint).toBe(preview.body.planFingerprint);
        expect(stored.updated_at).toBe(created.body.updated_at);

        const { GitOpsStore } = await import('../services/gitops/store');
        const { decodeGitOpsRequiredTargetsJson } = await import('../services/gitops/json');
        const store = GitOpsStore.getInstance();
        const gitopsApp = store.getLiveBlueprintApplication(created.body.id)!;
        expect(gitopsApp.placement_approval_ref).toBeTruthy();
        expect(gitopsApp.rollout_generation_id).toBeTruthy();
        expect(gitopsApp.legacy_combined_approval_ref).toBeNull();
        const placement = store.getApproval(gitopsApp.placement_approval_ref!);
        expect(placement?.kind).toBe('placement_approval');
        expect(placement?.authoritative).toBe(1);
        expect(placement?.intent_revision_id).toBe(gitopsApp.intent_revision_id);
        const generation = store.getRolloutGeneration(gitopsApp.rollout_generation_id!)!;
        expect(generation.provenance).toBe('legacy_inline');
        expect(generation.placement_approval_ref).toBe(gitopsApp.placement_approval_ref);
        expect(generation.accepted_generation_id).toBeNull();
        expect(generation.artifact_set_id).toBeNull();
        expect(generation.source_acceptance_ref).toBeNull();
        expect(generation.rollout_authorization_ref).toBeNull();
        const intent = store.getIntentRevision(gitopsApp.intent_revision_id!)!;
        expect(generation.rollout_strategy_json).toBe(intent.rollout_strategy_json);
        expect(decodeGitOpsRequiredTargetsJson(generation.required_targets_json).nodeIds).toEqual([node.id]);
    });

    it('returns GITOPS_PLACEMENT_FAILED when the live app lacks intent or candidate', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);

        const { GitOpsStore } = await import('../services/gitops/store');
        const store = GitOpsStore.getInstance();
        const gitopsApp = store.getLiveBlueprintApplication(created.body.id)!;
        DatabaseService.getInstance().getDb().prepare(
            `UPDATE gitops_applications SET intent_revision_id = ? WHERE id = ?`,
        ).run('intent-missing', gitopsApp.id);

        const reconcileSpy = vi.mocked(BlueprintReconciler.getInstance().reconcileConfirmedPlan);
        const res = await request(app)
            .post(`/api/blueprints/${created.body.id}/apply`)
            .set('Cookie', adminCookie)
            .send({
                planFingerprint: preview.body.planFingerprint,
                gitopsFingerprint: preview.body.gitopsFingerprint,
                actions: preview.body.confirmableActions,
            });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('GITOPS_PLACEMENT_FAILED');
        expect(reconcileSpy).not.toHaveBeenCalled();

        const stored = DatabaseService.getInstance().getBlueprint(created.body.id)!;
        expect(stored.approval_status).toBe('pending');
        expect(stored.approved_intent_fingerprint).toBeNull();
        const after = store.getLiveBlueprintApplication(created.body.id)!;
        expect(after.placement_approval_ref).toBeNull();
        expect(after.rollout_generation_id).toBeNull();
    });

    it('returns PREVIEW_STALE when compose drifts between preview and approval persist', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);

        const db = DatabaseService.getInstance();
        const originalSet = db.setBlueprintApproval.bind(db);
        vi.spyOn(db, 'setBlueprintApproval').mockImplementation((id, input) => {
            // Concurrent edit landed compose v2 before approval was written; Apply
            // still persists the v1 fingerprint onto that row.
            db.getDb().prepare('UPDATE blueprints SET compose_content = ? WHERE id = ?').run(
                'services:\n  app:\n    image: nginx:evil\n',
                id,
            );
            return originalSet(id, input);
        });

        const reconcileSpy = vi.mocked(BlueprintReconciler.getInstance().reconcileConfirmedPlan);
        const res = await request(app)
            .post(`/api/blueprints/${created.body.id}/apply`)
            .set('Cookie', adminCookie)
            .send({
                planFingerprint: preview.body.planFingerprint,
                gitopsFingerprint: preview.body.gitopsFingerprint,
                actions: preview.body.confirmableActions,
            });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('PREVIEW_STALE');
        expect(reconcileSpy).not.toHaveBeenCalled();

        const stored = DatabaseService.getInstance().getBlueprint(created.body.id)!;
        expect(stored.approval_status).toBe('pending');
        expect(stored.approved_intent_fingerprint).toBeNull();
    });

    it('returns PREVIEW_STALE when reconcileConfirmedPlan refuses after approval', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);

        vi.mocked(BlueprintReconciler.getInstance().reconcileConfirmedPlan).mockResolvedValueOnce({
            outcomes: [],
            refused: true,
        });

        const res = await request(app)
            .post(`/api/blueprints/${created.body.id}/apply`)
            .set('Cookie', adminCookie)
            .send({
                planFingerprint: preview.body.planFingerprint,
                gitopsFingerprint: preview.body.gitopsFingerprint,
                actions: preview.body.confirmableActions,
            });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('PREVIEW_STALE');

        const stored = DatabaseService.getInstance().getBlueprint(created.body.id)!;
        expect(stored.approval_status).toBe('pending');
        expect(stored.approved_intent_fingerprint).toBeNull();
    });

    it('reports live pending approval when approval is cleared during reconcile', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);

        vi.mocked(BlueprintReconciler.getInstance().reconcileConfirmedPlan).mockImplementationOnce(async (id) => {
            // Concurrent edit invalidated approval while the confirmed snapshot ran.
            DatabaseService.getInstance().clearBlueprintApproval(id);
            return {
                outcomes: [{
                    nodeId: node.id,
                    nodeName: node.name,
                    action: 'create',
                    status: 'ok',
                }],
            };
        });

        const res = await request(app)
            .post(`/api/blueprints/${created.body.id}/apply`)
            .set('Cookie', adminCookie)
            .send({
                planFingerprint: preview.body.planFingerprint,
                gitopsFingerprint: preview.body.gitopsFingerprint,
                actions: preview.body.confirmableActions,
            });
        expect(res.status).toBe(200);
        expect(res.body.effectiveApproval).toBe('pending');
        expect(res.body.message).toMatch(/approval is no longer current/i);
        expect(res.body.outcomes).toHaveLength(1);
        expect(res.body.outcomes[0].status).toBe('ok');
        expect(res.body.outcomeSummary.ok).toBe(1);

        const stored = DatabaseService.getInstance().getBlueprint(created.body.id)!;
        expect(stored.approval_status).toBe('pending');
    });

    it('returns failed outcomes without pretending the rollout was clean', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);

        vi.mocked(BlueprintReconciler.getInstance().reconcileConfirmedPlan).mockResolvedValueOnce({
            outcomes: [{
                nodeId: node.id,
                nodeName: node.name,
                action: 'create',
                status: 'failed',
                error: 'EHOSTUNREACH',
            }],
        });

        const res = await request(app)
            .post(`/api/blueprints/${created.body.id}/apply`)
            .set('Cookie', adminCookie)
            .send({
                planFingerprint: preview.body.planFingerprint,
                gitopsFingerprint: preview.body.gitopsFingerprint,
                actions: preview.body.confirmableActions,
            });
        expect(res.status).toBe(200);
        expect(res.body.effectiveApproval).toBe('approved');
        expect(res.body.message).toMatch(/node failures/i);
        expect(res.body.outcomeSummary.failed).toBe(1);
        expect(res.body.outcomes[0].error).toBe('EHOSTUNREACH');
    });

    it('marks create as blocked when an unmanaged same-name stack already exists', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        const composeDir = process.env.COMPOSE_DIR!;
        DatabaseService.getInstance().getDb()
            .prepare('UPDATE nodes SET compose_dir = ? WHERE id = ?')
            .run(composeDir, node.id);

        const stackDir = path.join(composeDir, created.body.name as string);
        fs.mkdirSync(stackDir, { recursive: true });
        fs.writeFileSync(path.join(stackDir, 'docker-compose.yml'), 'services:\n  app:\n    image: nginx\n');

        const { BlueprintService } = await import('../services/BlueprintService');
        const conflict = await BlueprintService.getInstance().hasNameConflict(
            created.body.name as string,
            DatabaseService.getInstance().getNode(node.id)!,
            created.body.id as number,
        );
        expect(conflict).toBe(true);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);
        const change = preview.body.changes.find((c: { nodeId: number }) => c.nodeId === node.id);
        expect(change.action).toBe('blocked_name_conflict');
        expect(change.severity).toBe('blocker');
        expect(preview.body.summary.blocker).toBeGreaterThan(0);
        // Name-conflict detection must not mutate unmanaged alternate compose files.
        expect(fs.readFileSync(path.join(stackDir, 'docker-compose.yml'), 'utf-8'))
            .toBe('services:\n  app:\n    image: nginx\n');
    });

    it('marks create as blocked when an unmanaged same-name stack exists on a remote node', async () => {
        // The preview's create blocker asks one question per node, and on a
        // remote node it is answered by the leaf's stack list. That list could
        // only ever answer "no such stack", so a remote collision was never
        // flagged: the row read as a plain create, the operator was asked to
        // confirm an action the leaf would then refuse, and the refusal arrived
        // a round trip later as a parked row instead of here.
        const remote = await seedRemoteLeaf(true);

        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send({ ...validBlueprintBody(remote.id), name: remote.stackName });
        expect(created.status).toBe(201);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);
        const change = preview.body.changes.find((c: { nodeId: number }) => c.nodeId === remote.id);
        expect(change.action).toBe('blocked_name_conflict');
        expect(change.severity).toBe('blocker');
        expect(preview.body.summary.blocker).toBeGreaterThan(0);
    });

    it('leaves a remote create as a plain create when the leaf lists no such stack', async () => {
        const remote = await seedRemoteLeaf(false);

        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send({ ...validBlueprintBody(remote.id), name: remote.stackName });
        expect(created.status).toBe(201);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);
        const change = preview.body.changes.find((c: { nodeId: number }) => c.nodeId === remote.id);
        expect(change.action).toBe('create');
        expect(preview.body.summary.blocker).toBe(0);
    });

    it('hasNameConflict is false for a matching marker and true for a foreign marker', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        const composeDir = process.env.COMPOSE_DIR!;
        DatabaseService.getInstance().getDb()
            .prepare('UPDATE nodes SET compose_dir = ? WHERE id = ?')
            .run(composeDir, node.id);
        const nodeObj = DatabaseService.getInstance().getNode(node.id)!;
        const stackName = created.body.name as string;
        const blueprintId = created.body.id as number;
        const stackDir = path.join(composeDir, stackName);
        fs.mkdirSync(stackDir, { recursive: true });
        fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx\n');
        fs.writeFileSync(
            path.join(stackDir, '.blueprint.json'),
            JSON.stringify({ blueprintId, revision: 1, lastApplied: 1 }),
        );

        const { BlueprintService } = await import('../services/BlueprintService');
        const svc = BlueprintService.getInstance();
        expect(await svc.hasNameConflict(stackName, nodeObj, blueprintId)).toBe(false);

        fs.writeFileSync(
            path.join(stackDir, '.blueprint.json'),
            JSON.stringify({ blueprintId: blueprintId + 99, revision: 1, lastApplied: 1 }),
        );
        expect(await svc.hasNameConflict(stackName, nodeObj, blueprintId)).toBe(true);
    });

    it('blocks rename while a non-withdrawn deployment exists', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        DatabaseService.getInstance().upsertDeployment({
            blueprint_id: created.body.id,
            node_id: node.id,
            status: 'active',
            applied_revision: 1,
            last_deployed_at: Date.now(),
        });

        const res = await request(app)
            .put(`/api/blueprints/${created.body.id}`)
            .set('Cookie', adminCookie)
            .send({ name: 'renamed-while-live' });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('RENAME_BLOCKED');
    });
});

describe('preview projection status precedence', () => {
    it('emits informational in_flight_deploy for a leaving deploying row, not remove', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send({
                ...validBlueprintBody(node.id),
                selector: { type: 'nodes', ids: [] },
            });
        expect(created.status).toBe(201);

        DatabaseService.getInstance().upsertDeployment({
            blueprint_id: created.body.id,
            node_id: node.id,
            status: 'deploying',
            applied_revision: 1,
        });

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);
        const row = preview.body.changes.find((c: { nodeId: number }) => c.nodeId === node.id);
        expect(row?.action).toBe('in_flight_deploy');
        expect(row?.kind).toBe('informational');
        expect(preview.body.executorActions.some(
            (a: { nodeId: number; action: string }) => a.nodeId === node.id && a.action === 'remove',
        )).toBe(false);
    });

    it('emits clear_stale_guard for never-deployed pending_state_review leavers', async () => {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send({
                name: `bp-stale-${counter}`,
                compose_content: 'services:\n  app:\n    image: nginx\n    volumes:\n      - data:/data\nvolumes:\n  data:\n',
                selector: { type: 'nodes', ids: [] },
                drift_mode: 'observe',
            });
        expect(created.status).toBe(201);

        DatabaseService.getInstance().upsertDeployment({
            blueprint_id: created.body.id,
            node_id: node.id,
            status: 'pending_state_review',
            last_deployed_at: null,
        });

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);
        const row = preview.body.changes.find((c: { nodeId: number }) => c.nodeId === node.id);
        expect(row?.action).toBe('clear_stale_guard');
        expect(preview.body.executorActions).toContainEqual({ nodeId: node.id, action: 'clear_stale_guard' });
    });

    it('emits skip_withdrawn for a severed target the selector wants again', async () => {
        // The finding this pins. A withdrawal tombstones the placement's target,
        // and a tombstoned node is invisible to every automatic action, which is
        // deliberate: only an explicit deploy re-opens it. Re-adding the label
        // used to leave the node selected, online, and absent from the preview
        // entirely, so the plan read as nothing to do with no way to find out
        // why. The row says what the operator has to do, and stays
        // informational so automatic placement still never revives it.
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send({
                name: `bp-severed-${counter}`,
                compose_content: 'services:\n  app:\n    image: nginx:1.27\n',
                selector: { type: 'nodes', ids: [node.id] },
                drift_mode: 'observe',
            });
        expect(created.status).toBe(201);

        const { GitOpsStore, emptyTargetRow } = await import('../services/gitops/store');
        const store = GitOpsStore.getInstance();
        // The Blueprint create already opens a placement for it, so the tombstone
        // goes on the application that exists rather than a second one.
        const placement = store.getLiveBlueprintApplication(created.body.id);
        if (!placement) throw new Error('expected a placement for the new Blueprint');
        store.upsertTarget({
            ...emptyTargetRow(placement.id, node.id, 1),
            target_status: 'tombstoned',
        });

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);
        const row = preview.body.changes.find((c: { nodeId: number }) => c.nodeId === node.id);
        expect(row?.action).toBe('skip_withdrawn');
        expect(row?.kind).toBe('informational');
        expect(row?.detail).toMatch(/deploy/i);
        // Informational, so it takes no side in the plan and never authorizes a
        // mutate on its own.
        expect(preview.body.executorActions).not.toContainEqual({ nodeId: node.id, action: 'skip_withdrawn' });
        expect(preview.body.confirmableActions).not.toContainEqual({ nodeId: node.id, action: 'skip_withdrawn' });
    });

    it('does not report the same node twice when a severed target also has an in-flight row', async () => {
        // The row this fix adds is informational, and the status-precedence pass
        // that follows pushes its own row with no `seen` guard. A node that is
        // severed, desired, and carrying a `withdrawing` deployment row would
        // therefore be reported twice: once by this fix and once by the
        // precedence pass. The precedence row is the specific, actionable truth
        // about what is happening right now, so it wins and this row stands
        // down rather than piling a second explanation onto the same node.
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send({
                name: `bp-severed-inflight-${counter}`,
                compose_content: 'services:\n  app:\n    image: nginx:1.27\n',
                selector: { type: 'nodes', ids: [node.id] },
                drift_mode: 'observe',
            });
        expect(created.status).toBe(201);

        const { GitOpsStore, emptyTargetRow } = await import('../services/gitops/store');
        const store = GitOpsStore.getInstance();
        const placement = store.getLiveBlueprintApplication(created.body.id);
        if (!placement) throw new Error('expected a placement for the new Blueprint');
        store.upsertTarget({
            ...emptyTargetRow(placement.id, node.id, 1),
            target_status: 'tombstoned',
        });
        DatabaseService.getInstance().upsertDeployment({
            blueprint_id: created.body.id,
            node_id: node.id,
            status: 'withdrawing',
            applied_revision: 1,
        });

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);
        const rows = preview.body.changes.filter((c: { nodeId: number }) => c.nodeId === node.id);
        expect(rows).toHaveLength(1);
        // The in-flight withdrawal is what the operator has to know about now;
        // the "deploy again to restore" note would only add a second, competing
        // instruction for the same node.
        expect(rows[0]?.action).toBe('in_flight_withdraw');
    });
});

describe('POST /api/blueprints/:id/apply campaign attribution', () => {
    let CommunitySupportService: typeof import('../services/CommunitySupportService').CommunitySupportService;
    let service: import('../services/CommunitySupportService').CommunitySupportService;
    let campaignUserId: number;

    beforeAll(async () => {
        ({ CommunitySupportService } = await import('../services/CommunitySupportService'));
        service = CommunitySupportService.getInstance();
        campaignUserId = DatabaseService.getInstance().getUserByUsername(TEST_USERNAME)!.id;
    });

    beforeEach(() => {
        const db = DatabaseService.getInstance().getDb();
        db.prepare('DELETE FROM community_support_actions').run();
        db.prepare('DELETE FROM community_support_state').run();
        // A previously deployed person is one action away from eligibility, so
        // a wrongly attributed apply would make them eligible immediately.
        service.recordMilestone(campaignUserId, 'deploy', 'POST', '/api/stacks/web/deploy');
        expect(service.getState(campaignUserId, { evaluate: false }).eligible).toBe(false);
    });

    async function applyWithOutcomes(statuses: string[]): Promise<{
        response: request.Response;
        eligible: boolean;
    }> {
        const node = seedNode();
        counter += 1;
        const created = await request(app)
            .post('/api/blueprints')
            .set('Cookie', adminCookie)
            .send(validBlueprintBody(node.id));
        expect(created.status).toBe(201);

        // No live GitOps application keeps this route on the legacy approval
        // path, whose effective approval is what used to (wrongly) mark.
        DatabaseService.getInstance().getDb().prepare(
            `UPDATE gitops_applications SET lifecycle_status = 'deleted' WHERE blueprint_id = ?`,
        ).run(created.body.id);

        const preview = await request(app)
            .get(`/api/blueprints/${created.body.id}/preview`)
            .set('Cookie', adminCookie);
        expect(preview.status).toBe(200);
        expect(preview.body.gitopsFingerprint).toBeNull();

        vi.mocked(BlueprintReconciler.getInstance().reconcileConfirmedPlan).mockResolvedValue({
            outcomes: statuses.map((status) => ({
                nodeId: node.id,
                nodeName: node.name,
                action: 'create' as const,
                status: status as 'ok' | 'failed' | 'pending' | 'skipped' | 'name_conflict',
                error: status === 'failed' ? 'injected failure' : null,
            })),
        });

        const response = await request(app)
            .post(`/api/blueprints/${created.body.id}/apply`)
            .set('Cookie', adminCookie)
            .send({
                planFingerprint: preview.body.planFingerprint,
                gitopsFingerprint: null,
                actions: preview.body.confirmableActions,
            });
        return {
            response,
            eligible: service.getState(campaignUserId, { evaluate: false }).eligible,
        };
    }

    it('records nothing for an approved apply with no completed action', async () => {
        const { response, eligible } = await applyWithOutcomes([]);
        expect(response.status).toBe(200);
        expect(response.body.effectiveApproval).toBe('approved');
        expect(response.body.outcomeSummary).toMatchObject({ total: 0, ok: 0 });
        expect(eligible).toBe(false);
    });

    for (const outcome of ['failed', 'pending', 'skipped'] as const) {
        it(`records nothing when every outcome is ${outcome}`, async () => {
            const { response, eligible } = await applyWithOutcomes([outcome, outcome]);
            expect(response.status).toBe(200);
            expect(response.body.effectiveApproval).toBe('approved');
            expect(response.body.outcomeSummary).toMatchObject({ ok: 0 });
            expect(eligible).toBe(false);
        });
    }

    it('records a genuine completed outcome', async () => {
        const { response, eligible } = await applyWithOutcomes(['ok']);
        expect(response.status).toBe(200);
        expect(response.body.effectiveApproval).toBe('approved');
        expect(response.body.outcomeSummary).toMatchObject({ ok: 1 });
        expect(eligible).toBe(true);
        expect(DatabaseService.getInstance().getCommunitySupportActionSummary(campaignUserId).total).toBe(2);
    });

    it('records a partial success when at least one outcome completed', async () => {
        const { response, eligible } = await applyWithOutcomes(['ok', 'failed']);
        expect(response.status).toBe(200);
        expect(response.body.outcomeSummary).toMatchObject({ total: 2, ok: 1, failed: 1 });
        expect(eligible).toBe(true);
    });
});
