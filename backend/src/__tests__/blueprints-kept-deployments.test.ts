/**
 * Deployments kept by an upgrade from a release that predates deployment
 * confirmation: the application exists, but no node has a target.
 *
 * What is under test is that such a deployment is really checked, that nothing
 * is written to a node on the strength of a confirmation nobody gave, and that
 * one operator Apply puts it under ordinary enforcement.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Blueprint, BlueprintDeployment, DriftMode, Node } from '../services/DatabaseService';
import { cleanupTestDb, loginAsTestAdmin, setupTestDb } from './helpers/setupTestDb';
import { intentFingerprint, serializeApprovedBlast } from '../services/blueprintApproval';
import { GitOpsStore } from '../services/gitops/store';
import { migrateInlineBlueprints } from '../services/gitops/migrate';

let tmpDir: string;
let app: import('express').Express;
let cookie: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let BlueprintService: typeof import('../services/BlueprintService').BlueprintService;
let BlueprintReconciler: typeof import('../services/BlueprintReconciler').BlueprintReconciler;
let NotificationService: typeof import('../services/NotificationService').NotificationService;
let NodeRegistry: typeof import('../services/NodeRegistry').NodeRegistry;
let counter = 0;

/** The private node-facing calls, replaced so no daemon or network is needed. */
type NodeFacing = {
  containerHealth: (name: string, node: Node) => Promise<
    { kind: 'running' } | { kind: 'not_running' | 'unreachable'; detail: string }
  >;
  deployLocal: () => Promise<void>;
  deployRemote: () => Promise<void>;
};

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ BlueprintService } = await import('../services/BlueprintService'));
  ({ BlueprintReconciler } = await import('../services/BlueprintReconciler'));
  ({ NotificationService } = await import('../services/NotificationService'));
  ({ NodeRegistry } = await import('../services/NodeRegistry'));
  cookie = await loginAsTestAdmin(app);
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
  const db = DatabaseService.getInstance().getDb();
  db.prepare('DELETE FROM blueprint_deployments').run();
  db.prepare('DELETE FROM blueprints').run();
  db.prepare('DELETE FROM nodes WHERE is_default = 0').run();
});

type NodeKind = 'local' | 'proxy' | 'pilot';

function seedNode(kind: NodeKind = 'local'): Node {
  counter += 1;
  const id = DatabaseService.getInstance().getDb().prepare(
    `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, created_at)
     VALUES (?, ?, ?, '/tmp/compose', 0, 'online', ?)`,
  ).run(
    `kept-node-${counter}`, kind === 'local' ? 'local' : 'remote', kind === 'pilot' ? 'pilot_agent' : 'proxy', Date.now(),
  ).lastInsertRowid as number;
  return DatabaseService.getInstance().getNode(id)!;
}

/** A Blueprint as an old release left it: approved, deployed, never modelled. */
function seedKept(node: Node, driftMode: DriftMode, classification: Blueprint['classification'] = 'stateless'): Blueprint {
  counter += 1;
  const db = DatabaseService.getInstance();
  const blueprint = db.createBlueprint({
    name: `kept-${counter}`,
    description: null,
    compose_content: 'services:\n  app:\n    image: nginx:1.27\n',
    selector: { type: 'nodes', ids: [node.id] },
    drift_mode: driftMode,
    classification,
    classification_reasons: [],
    enabled: true,
    created_by: null,
  });
  db.setBlueprintApproval(blueprint.id, {
    intentFingerprint: intentFingerprint(blueprint),
    blastJson: serializeApprovedBlast([{ nodeId: node.id, outcome: 'place' }]),
    approvedBy: 'operator',
  });
  db.upsertDeployment({
    blueprint_id: blueprint.id,
    node_id: node.id,
    status: 'active',
    applied_revision: blueprint.revision,
    last_deployed_at: 1_000,
  });
  migrateInlineBlueprints();
  return db.getBlueprint(blueprint.id)!;
}

function nodeFacing(): NodeFacing {
  return BlueprintService.getInstance() as unknown as NodeFacing;
}

function stubNode(blueprint: Blueprint, health: Awaited<ReturnType<NodeFacing['containerHealth']>>) {
  vi.spyOn(BlueprintService.getInstance(), 'readMarker').mockResolvedValue({
    kind: 'present',
    marker: { blueprintId: blueprint.id, revision: blueprint.revision, lastApplied: 1_000 },
  } as Awaited<ReturnType<typeof BlueprintService.prototype.readMarker>>);
  const probe = vi.spyOn(nodeFacing(), 'containerHealth').mockResolvedValue(health);
  return { probe };
}

function spyAlerts(): string[][] {
  const alerts: string[][] = [];
  vi.spyOn(NotificationService.getInstance(), 'dispatchAlert').mockImplementation(async (_level, category, message) => {
    alerts.push([category, message]);
    return { persisted: true };
  });
  return alerts;
}

function spyDeploys() {
  vi.spyOn(BlueprintService.getInstance(), 'hasNameConflict').mockResolvedValue(false);
  const local = vi.spyOn(nodeFacing(), 'deployLocal').mockResolvedValue();
  const remote = vi.spyOn(nodeFacing(), 'deployRemote').mockResolvedValue();
  return { count: () => local.mock.calls.length + remote.mock.calls.length };
}

const row = (b: Blueprint, n: Node): BlueprintDeployment => DatabaseService.getInstance().getDeployment(b.id, n.id)!;
const tick = (b: Blueprint) => BlueprintReconciler.getInstance().reconcileOne(b.id);
const GONE = { kind: 'not_running' as const, detail: 'no containers running for this blueprint' };

function targetOf(b: Blueprint, n: Node) {
  const store = GitOpsStore.getInstance();
  return store.getTarget(store.getLiveBlueprintApplication(b.id)!.id, n.id);
}

async function preview(b: Blueprint) {
  const res = await request(app).get(`/api/blueprints/${b.id}/preview`).set('Cookie', cookie);
  expect(res.status).toBe(200);
  return res.body;
}

async function applyNow(b: Blueprint) {
  const plan = await preview(b);
  return request(app).post(`/api/blueprints/${b.id}/apply`).set('Cookie', cookie).send({
    planFingerprint: plan.planFingerprint,
    gitopsFingerprint: plan.gitopsFingerprint,
    actions: plan.confirmableActions,
  });
}

describe('checking a deployment kept by an upgrade', () => {
  it.each<NodeKind>(['local', 'proxy', 'pilot'])('records a removed container as drift on a %s node', async (kind) => {
    const node = seedNode(kind);
    const blueprint = seedKept(node, 'observe');
    stubNode(blueprint, GONE);

    await tick(blueprint);

    expect(row(blueprint, node)).toMatchObject({ status: 'drifted', drift_summary: GONE.detail });
  });

  it('alerts once per drift episode in Suggest', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'suggest');
    stubNode(blueprint, GONE);
    const alerts = spyAlerts();

    await tick(blueprint);
    await tick(blueprint);

    expect(alerts.map(([category]) => category)).toEqual(['blueprint_drift_detected']);
  });

  it.each(['stateless', 'stateful'] as const)('holds the Enforce repair of a %s Blueprint, names the way out, and writes nothing to the node', async (classification) => {
    const node = seedNode();
    const blueprint = seedKept(node, 'enforce', classification);
    const { probe } = stubNode(blueprint, GONE);
    const alerts = spyAlerts();
    const deploys = spyDeploys();

    await tick(blueprint);
    probe.mockResolvedValue({ kind: 'not_running', detail: 'container "/app" is exited' });
    await tick(blueprint);

    expect(row(blueprint, node).status).toBe('repair_held');
    expect(row(blueprint, node).drift_summary).toContain('Apply now');
    expect(alerts.map(([category]) => category), 'one hold is one alert').toEqual(['blueprint_drift_repair_held']);
    expect(deploys.count()).toBe(0);
    expect(targetOf(blueprint, node), 'no confirmation is invented').toBeUndefined();
  });

  it('answers unverified, with no hold, when the node cannot be reached', async () => {
    const node = seedNode('proxy');
    const blueprint = seedKept(node, 'enforce');
    stubNode(blueprint, { kind: 'unreachable', detail: 'remote stack lookup returned HTTP 502' });
    const alerts = spyAlerts();

    const result = await BlueprintService.getInstance().checkForDrift(blueprint, node);
    await tick(blueprint);

    expect(result).toEqual({ kind: 'unverified', reason: 'remote stack lookup returned HTTP 502' });
    expect(row(blueprint, node).status).toBe('active');
    expect(alerts).toEqual([]);
  });

  it('leaves a healthy deployment alone, however often the migration and the tick run', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'enforce');
    stubNode(blueprint, { kind: 'running' });
    const alerts = spyAlerts();
    const deploys = spyDeploys();

    await tick(blueprint);
    migrateInlineBlueprints();
    await tick(blueprint);

    expect(row(blueprint, node)).toMatchObject({ status: 'active', last_deployed_at: 1_000 });
    expect(alerts).toEqual([]);
    expect(deploys.count()).toBe(0);
    expect(targetOf(blueprint, node)).toBeUndefined();
  });

  it('never calls a healthy deployment matched, because its image was not compared', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'observe');
    stubNode(blueprint, { kind: 'running' });

    const result = await BlueprintService.getInstance().checkForDrift(blueprint, node);

    expect(result.kind).toBe('unverified');
  });

  it.each<DriftMode>(['suggest', 'enforce'])('clears the drift in %s once the containers are back', async (mode) => {
    const node = seedNode();
    const blueprint = seedKept(node, mode);
    const { probe } = stubNode(blueprint, GONE);
    spyAlerts();
    await tick(blueprint);
    expect(row(blueprint, node).status).not.toBe('active');

    probe.mockResolvedValue({ kind: 'running' });
    await tick(blueprint);

    expect(row(blueprint, node)).toMatchObject({ status: 'active', drift_summary: null });
  });
});

describe('what the surfaces say about a kept deployment', () => {
  it('marks it as awaiting an Apply in the detail and the list', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'suggest');

    const detail = await request(app).get(`/api/blueprints/${blueprint.id}`).set('Cookie', cookie);
    const list = await request(app).get('/api/blueprints').set('Cookie', cookie);

    expect(detail.body.deployments).toEqual([expect.objectContaining({ node_id: node.id, awaitingApply: true })]);
    expect(list.body.find((b: { id: number }) => b.id === blueprint.id).deploymentsAwaitingApply).toBe(1);
  });

  it('previews the redeploy, with the moving tag warning, and keeps the plan approved', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'observe');

    const plan = await preview(blueprint);

    expect(plan.executorActions).toEqual([{ nodeId: node.id, action: 'redeploy_unconfirmed' }]);
    expect(plan.effectiveApproval).toBe('approved');
    expect(plan.changes[0]).toMatchObject({ severity: 'warning' });
    expect(plan.changes[0].detail).toMatch(/redeploys the approved revision/i);
    expect(plan.changes[0].detail).toMatch(/newer image/i);
    expect(plan.plannedDriftChecks).toEqual([]);
  });
});

describe('Apply on a kept deployment', () => {
  it.each<NodeKind>(['local', 'proxy', 'pilot'])('redeploys once on a %s node and then hands over to ordinary checks', async (kind) => {
    const node = seedNode(kind);
    const blueprint = seedKept(node, 'enforce');
    if (kind !== 'local') {
      vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget').mockReturnValue(null);
      DatabaseService.getInstance().getDb().prepare(
        'UPDATE nodes SET last_successful_contact = ?, pilot_last_seen = ? WHERE id = ?',
      ).run(Math.floor(Date.now() / 1000), Date.now(), node.id);
    }
    stubNode(blueprint, GONE);
    spyAlerts();
    const deploys = spyDeploys();
    await tick(blueprint);
    expect(row(blueprint, node).status).toBe('repair_held');
    expect(deploys.count()).toBe(0);

    const res = await applyNow(blueprint);

    expect(res.status).toBe(200);
    expect(res.body.outcomes).toEqual([expect.objectContaining({ action: 'redeploy_unconfirmed', status: 'ok' })]);
    expect(deploys.count()).toBe(1);
    expect(row(blueprint, node)).toMatchObject({ status: 'active', drift_summary: null });
    expect(targetOf(blueprint, node)).toMatchObject({ target_status: 'active' });
    expect((await preview(blueprint)).executorActions).toEqual([{ nodeId: node.id, action: 'check_enforce' }]);
    const detail = await request(app).get(`/api/blueprints/${blueprint.id}`).set('Cookie', cookie);
    expect(detail.body.deployments[0].awaitingApply).toBe(false);
  });

  it('reports a check it could not do as not done', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'observe');
    stubNode(blueprint, { kind: 'running' });
    spyDeploys();
    await applyNow(blueprint);
    vi.spyOn(BlueprintService.getInstance(), 'checkForDrift').mockResolvedValue({
      kind: 'unverified', reason: 'remote stack lookup returned HTTP 502',
    });

    const res = await applyNow(blueprint);

    expect(res.body.outcomeSummary).toMatchObject({ ok: 0, skipped: 1 });
    expect(res.body.outcomes[0].error).toContain('remote stack lookup returned HTTP 502');
    expect(res.body.message).toMatch(/not completed/i);
  });
});
