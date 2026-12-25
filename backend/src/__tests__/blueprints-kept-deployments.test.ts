/**
 * Deployments kept by an upgrade from a release that predates deployment
 * confirmation: the application exists, but no node has a target.
 *
 * What is under test is that such a deployment is really checked, that nothing
 * is written to a node on the strength of a confirmation nobody gave, and that
 * one operator Apply puts it under ordinary enforcement.
 */
import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Blueprint, BlueprintDeployment, DriftMode, Node } from '../services/DatabaseService';
import { cleanupTestDb, loginAsTestAdmin, setupTestDb } from './helpers/setupTestDb';
import { messageForConfirmedOutcomes, messageForSnapshotFinishedWithStaleApproval } from '../services/BlueprintReconciler';
import { intentFingerprint, serializeApprovedBlast } from '../services/blueprintApproval';
import { emptyTargetRow, GitOpsStore } from '../services/gitops/store';
import type { GitOpsTargetCurrentRow } from '../services/gitops/types';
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
  const conflict = vi.spyOn(BlueprintService.getInstance(), 'hasNameConflict').mockResolvedValue(false);
  const local = vi.spyOn(nodeFacing(), 'deployLocal').mockResolvedValue();
  const remote = vi.spyOn(nodeFacing(), 'deployRemote').mockResolvedValue();
  return { conflict, count: () => local.mock.calls.length + remote.mock.calls.length };
}

type Marker = Awaited<ReturnType<typeof BlueprintService.prototype.readMarker>>;
const ownMarker = (b: Blueprint): Marker => ({
  kind: 'present', marker: { blueprintId: b.id, revision: b.revision, lastApplied: 1_000 },
} as Marker);

/**
 * A second node beside the first, both placed by the same approved Blueprint
 * and both kept by the upgrade.
 */
function seedKeptPair(driftMode: DriftMode, classification: Blueprint['classification'] = 'stateless') {
  const first = seedNode();
  const second = seedNode('proxy');
  setContact(second, 'online');
  const db = DatabaseService.getInstance();
  const seeded = seedKept(first, driftMode, classification);
  db.updateBlueprint(seeded.id, { selector: { type: 'nodes', ids: [first.id, second.id] } });
  const blueprint = db.getBlueprint(seeded.id)!;
  db.setBlueprintApproval(blueprint.id, {
    intentFingerprint: intentFingerprint(blueprint),
    blastJson: serializeApprovedBlast([{ nodeId: first.id, outcome: 'place' }, { nodeId: second.id, outcome: 'place' }]),
    approvedBy: 'operator',
  });
  db.upsertDeployment({
    blueprint_id: blueprint.id, node_id: second.id, status: 'active',
    applied_revision: blueprint.revision, last_deployed_at: 1_000,
  });
  return { first, second, blueprint };
}

function setContact(node: Node, status: 'online' | 'offline') {
  DatabaseService.getInstance().getDb().prepare(
    'UPDATE nodes SET status = ?, last_successful_contact = ?, pilot_last_seen = ? WHERE id = ?',
  ).run(status, Math.floor(Date.now() / 1000), Date.now(), node.id);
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
    // A stateful Blueprint stays held after the Apply, so no row may promise a repair.
    expect(row(blueprint, node).drift_summary).not.toMatch(/resumes repair/);
    expect(alerts.map(([category]) => category), 'one hold is one alert').toEqual(['blueprint_drift_repair_held']);
    expect(deploys.count()).toBe(0);
    expect(targetOf(blueprint, node), 'no confirmation is invented').toBeUndefined();
  });

  it.each<[DriftMode, string]>([
    ['suggest', 'blueprint_drift_detected'],
    ['enforce', 'blueprint_drift_repair_held'],
  ])('files its %s alert under this instance when a remote node is the default', async (mode, category) => {
    const db = DatabaseService.getInstance().getDb();
    const localId = DatabaseService.getInstance().getLocalNodeId()!;
    const node = seedNode('proxy');
    const blueprint = seedKept(node, mode);
    stubNode(blueprint, GONE);
    db.prepare('UPDATE nodes SET is_default = (id = ?)').run(node.id);
    try {
      await tick(blueprint);
      await vi.waitFor(() => expect(db.prepare(
        'SELECT node_id FROM notification_history WHERE stack_name = ? AND category = ?',
      ).all(blueprint.name, category)).toEqual([{ node_id: localId }]));
    } finally {
      db.prepare('UPDATE nodes SET is_default = (id = ?)').run(localId);
    }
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

  it.each([
    ['a newer failure', 'port in use', 'Earlier: '],
    ['nothing else', null, ''],
  ])('sends the text of a failed automatic rollback apart from %s', async (_name, error, prefix) => {
    const node = seedNode();
    const blueprint = seedKept(node, 'suggest');
    const note = `${prefix}The automatic rollback failed. It did not restore the previous version.`;
    DatabaseService.getInstance().upsertDeployment({
      blueprint_id: blueprint.id, node_id: node.id, status: 'failed', last_error: [error, note].filter(Boolean).join('\n'),
    });
    const detail = await request(app).get(`/api/blueprints/${blueprint.id}`).set('Cookie', cookie);
    expect(detail.body.deployments[0]).toMatchObject({ last_error: error, rollbackNote: note });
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

  it.each<DriftMode>(['observe', 'enforce'])('leaves a node whose marker cannot be read alone in %s, says what to fix, and retries nothing later', async (mode) => {
    const node = seedNode('proxy');
    setContact(node, 'online');
    const blueprint = seedKept(node, mode);
    const { probe } = stubNode(blueprint, { kind: 'running' });
    const refusal = 'the node answered HTTP 403: refused. upgrade Sencho on the node to 0.100.0 or later.';
    const marker = vi.spyOn(BlueprintService.getInstance(), 'readMarker').mockResolvedValue({ kind: 'failed', error: refusal });
    const deploys = spyDeploys();
    deploys.conflict.mockRejectedValue(new Error(`Cannot verify stack ownership: ${refusal}`));

    const plan = await preview(blueprint);
    const res = await applyNow(blueprint);

    expect(plan.summary.blocker).toBe(0);
    expect(plan.executorActions).toEqual([{ nodeId: node.id, action: 'check_observe' }]);
    expect(plan.changes[0]).toMatchObject({ severity: 'warning' });
    expect(plan.changes[0].detail).toMatch(/does not redeploy this node/i);
    expect(plan.changes[0].detail).toContain('0.100.0 or later');
    expect(res.status).toBe(200);
    expect(res.body.outcomes).toEqual([expect.objectContaining({ status: 'skipped', error: expect.stringContaining(refusal) })]);
    expect(row(blueprint, node)).toMatchObject({ status: 'active', last_error: null, last_deployed_at: 1_000 });

    // The node is upgraded: the marker reads, and still only an Apply redeploys.
    marker.mockResolvedValue(ownMarker(blueprint));
    deploys.conflict.mockResolvedValue(false);
    probe.mockResolvedValue({ kind: 'running' });
    await tick(blueprint);
    expect(deploys.count()).toBe(0);
    await applyNow(blueprint);
    expect(deploys.count()).toBe(1);
  });

  it('writes nothing when the marker stops being readable after the preview', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'observe');
    const deploys = spyDeploys();
    // Preview for the operator, preview inside Apply, then the deploy's own look.
    deploys.conflict.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockRejectedValue(new Error('ETIMEDOUT'));

    const res = await applyNow(blueprint);

    expect(res.body.outcomes).toEqual([expect.objectContaining({ status: 'skipped', error: 'Not redeployed: ETIMEDOUT' })]);
    expect(row(blueprint, node).status).toBe('active');
    expect(deploys.count()).toBe(0);
  });

  it.each<DriftMode>(['observe', 'suggest', 'enforce'])('applies the reachable node in %s and leaves the disconnected one for later', async (mode) => {
    const { first, second, blueprint } = seedKeptPair(mode);
    setContact(second, 'offline');
    stubNode(blueprint, { kind: 'unreachable', detail: 'ECONNREFUSED' });
    const deploys = spyDeploys();

    const res = await applyNow(blueprint);

    expect(res.status).toBe(200);
    expect(res.body.outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: first.id, status: 'ok' }),
      expect.objectContaining({ nodeId: second.id, status: 'skipped', error: 'Check not completed: ECONNREFUSED' }),
    ]));
    expect(deploys.count()).toBe(1);
    expect(row(blueprint, second)).toMatchObject({ status: 'active', last_deployed_at: 1_000 });
  });

  it('says the marker and containers were checked when only the image could not be compared', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'observe');
    stubNode(blueprint, { kind: 'running' });
    spyDeploys();
    await applyNow(blueprint);
    vi.spyOn(BlueprintService.getInstance() as unknown as { observeRuntimeIdentity: () => Promise<null> }, 'observeRuntimeIdentity')
      .mockResolvedValue(null);

    const res = await applyNow(blueprint);

    expect(res.body.outcomes[0]).toMatchObject({ action: 'check_observe', status: 'skipped' });
    expect(res.body.outcomes[0].error).toBe(
      'Marker and containers passed their check, but the image was not compared: runtime identity could not be collected',
    );
  });
});

describe('an Apply that overlaps a background check', () => {
  /** Starts a tick whose container check hangs, and returns how to finish it. */
  async function tickDuringCheck(blueprint: Blueprint) {
    const { probe } = stubNode(blueprint, GONE);
    let finish!: (health: typeof GONE | { kind: 'running' }) => void;
    let started!: () => void;
    const checking = new Promise<void>((resolve) => { started = resolve; });
    probe.mockImplementationOnce(() => {
      started();
      return new Promise((resolve) => { finish = resolve; });
    });
    const pass = tick(blueprint);
    await checking;
    return async (health: typeof GONE | { kind: 'running' }) => { finish(health); await pass; };
  }

  it.each<DriftMode>(['observe', 'suggest', 'enforce'])('keeps the retry of an Apply that failed meanwhile in %s', async (mode) => {
    const node = seedNode();
    const blueprint = seedKept(node, mode);
    const alerts = spyAlerts();
    const deploys = spyDeploys();
    const finishCheck = await tickDuringCheck(blueprint);
    vi.spyOn(nodeFacing(), 'deployLocal').mockRejectedValueOnce(new Error('policy blocked'));
    await applyNow(blueprint);
    expect(row(blueprint, node).status).toBe('failed');

    await finishCheck(GONE);

    expect(row(blueprint, node)).toMatchObject({ status: 'failed', last_error: 'policy blocked' });
    expect(alerts.filter(([category]) => category.startsWith('blueprint_drift'))).toEqual([]);

    const before = deploys.count();
    await tick(blueprint);
    expect(deploys.count() - before, 'the next pass retries it').toBe(1);
    expect(row(blueprint, node).status).toBe('active');
  });

  it.each<DriftMode>(['observe', 'suggest', 'enforce'])('does not report what ran before an Apply that succeeded meanwhile in %s', async (mode) => {
    const node = seedNode();
    const blueprint = seedKept(node, mode);
    const alerts = spyAlerts();
    const deploys = spyDeploys();
    const finishCheck = await tickDuringCheck(blueprint);
    await applyNow(blueprint);

    await finishCheck(GONE);

    expect(row(blueprint, node)).toMatchObject({ status: 'active', drift_summary: null });
    expect(alerts).toEqual([]);
    expect(deploys.count()).toBe(1);
  });
});

describe('which deployments count as kept', () => {
  async function awaitingApply(blueprint: Blueprint): Promise<boolean[]> {
    const res = await request(app).get(`/api/blueprints/${blueprint.id}`).set('Cookie', cookie);
    return res.body.deployments.map((d: { awaitingApply: boolean }) => d.awaitingApply);
  }

  it('still counts one whose only Apply failed, once an eviction was called off', async () => {
    const node = seedNode();
    const other = seedNode();
    const blueprint = seedKept(node, 'enforce', 'stateful');
    const { probe } = stubNode(blueprint, GONE);
    spyAlerts();
    const deploys = spyDeploys();
    vi.spyOn(nodeFacing(), 'deployLocal').mockRejectedValueOnce(new Error('policy blocked'));
    await applyNow(blueprint);
    expect(row(blueprint, node).status).toBe('failed');

    const retarget = async (to: Node) => {
      DatabaseService.getInstance().updateBlueprint(blueprint.id, { selector: { type: 'nodes', ids: [to.id] } });
      await applyNow(blueprint);
    };
    await retarget(other);
    expect(row(blueprint, node).status).toBe('evict_blocked');
    await retarget(node);
    expect(row(blueprint, node).status).toBe('active');

    expect(await awaitingApply(blueprint)).toContain(true);
    await tick(blueprint);
    expect(row(blueprint, node).drift_summary).toContain('Apply now');

    const before = deploys.count();
    await applyNow(blueprint);
    expect(deploys.count() - before).toBe(1);
    probe.mockResolvedValue({ kind: 'running' });
    expect(await awaitingApply(blueprint)).not.toContain(true);
  });

  it('still counts it when the same Apply succeeded on another node', async () => {
    const { first, second, blueprint } = seedKeptPair('enforce', 'stateful');
    stubNode(blueprint, GONE);
    spyAlerts();
    const deploys = spyDeploys();
    vi.spyOn(nodeFacing(), 'deployLocal').mockRejectedValueOnce(new Error('policy blocked'));
    await applyNow(blueprint);
    expect(row(blueprint, first).status).toBe('failed');
    expect(row(blueprint, second).status).toBe('active');
    expect(targetOf(blueprint, first), 'accepting the revision names it on every node').toMatchObject({
      intent_revision_id: null, desired_generation_id: expect.any(String), applied_generation_id: null,
    });

    const retarget = async (...to: Node[]) => {
      DatabaseService.getInstance().updateBlueprint(blueprint.id, { selector: { type: 'nodes', ids: to.map((n) => n.id) } });
      await applyNow(blueprint);
    };
    await retarget(second);
    expect(row(blueprint, first).status).toBe('evict_blocked');
    await retarget(first, second);
    expect(row(blueprint, first).status).toBe('active');

    expect((await preview(blueprint)).executorActions).toContainEqual({ nodeId: first.id, action: 'redeploy_unconfirmed' });
    const before = deploys.count();
    await applyNow(blueprint);
    expect(deploys.count() - before, 'only the node that was never confirmed').toBe(1);
    expect(targetOf(blueprint, first)?.intent_revision_id).not.toBeNull();
    expect(await awaitingApply(blueprint)).toEqual([false, false]);
  });

  /** A target beside the kept row, holding nothing but what the case gives it. */
  function seedTarget(blueprint: Blueprint, node: Node, fields: Partial<GitOpsTargetCurrentRow>) {
    const store = GitOpsStore.getInstance();
    const live = store.getLiveBlueprintApplication(blueprint.id)!;
    store.upsertTarget({ ...emptyTargetRow(live.id, node.id, Date.now()), target_status: 'active', ...fields });
  }

  it('does not count one whose placement was ended on purpose', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'enforce');
    seedTarget(blueprint, node, {});
    expect(await awaitingApply(blueprint), 'the target alone confirms nothing').toEqual([true]);

    seedTarget(blueprint, node, { target_status: 'tombstoned' });

    expect(await awaitingApply(blueprint)).toEqual([false]);
  });

  it('does not count one a deploy confirmed before the revision was accepted', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'enforce');
    const live = GitOpsStore.getInstance().getLiveBlueprintApplication(blueprint.id)!;
    expect(live.intent_revision_id).not.toBeNull();

    seedTarget(blueprint, node, { intent_revision_id: live.intent_revision_id });

    expect(await awaitingApply(blueprint)).toEqual([false]);
  });

  it.each(['failed', 'pending', 'evict_blocked', 'name_conflict'] as const)('does not count one that reads %s', async (status) => {
    const node = seedNode();
    const blueprint = seedKept(node, 'enforce');
    DatabaseService.getInstance().upsertDeployment({ blueprint_id: blueprint.id, node_id: node.id, status });

    expect(await awaitingApply(blueprint)).toEqual([false]);
  });

  it('does not count one that runs an older revision, which an update brings forward', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'enforce');
    DatabaseService.getInstance().upsertDeployment({
      blueprint_id: blueprint.id, node_id: node.id, status: 'active', applied_revision: blueprint.revision - 1,
    });

    expect(await awaitingApply(blueprint)).toEqual([false]);
  });

  it('does not count one of a Git-managed Blueprint, where Apply is not the way out', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'enforce');
    const live = GitOpsStore.getInstance().getLiveBlueprintApplication(blueprint.id)!;
    DatabaseService.getInstance().getDb().prepare(
      "UPDATE gitops_applications SET target_mode = 'blueprint', configured_repo_url = 'https://example.invalid/x.git' WHERE id = ?",
    ).run(live.id);

    expect(await awaitingApply(blueprint)).toEqual([false]);
  });
});

describe('the Apply message', () => {
  it.each([
    ['failed', { failed: 1, pending: 0 }],
    ['pending', { failed: 0, pending: 1 }],
    ['neither', { failed: 0, pending: 0 }],
  ])('mentions what was not completed beside a %s node', (_name, counts) => {
    const summary = { total: 2, ok: 0, skipped: 1, ...counts };
    expect(messageForConfirmedOutcomes(summary)).toMatch(/not completed/);
    expect(messageForSnapshotFinishedWithStaleApproval(summary)).toMatch(/not completed.*approval is no longer current/);
    expect(messageForConfirmedOutcomes({ ...summary, skipped: 0 })).not.toMatch(/not completed/);
  });
});

describe('a kept deployment whose stack folder is not this Blueprint\'s', () => {
  const foreign = [
    ['has no marker', { kind: 'missing' }],
    ['carries another Blueprint\'s marker', { kind: 'present', marker: { blueprintId: 999_999, revision: 1, lastApplied: 1 } }],
  ] as Array<[string, Marker]>;

  it.each(foreign)('names the stack to move, not just Apply, when the folder %s', async (_name, marker) => {
    const node = seedNode();
    const blueprint = seedKept(node, 'enforce');
    vi.spyOn(BlueprintService.getInstance(), 'readMarker').mockResolvedValue(marker);
    const alerts = spyAlerts();
    const deploys = spyDeploys();
    deploys.conflict.mockResolvedValue(true);

    await tick(blueprint);
    const plan = await preview(blueprint);
    const res = await applyNow(blueprint);

    expect(row(blueprint, node).status).toBe('repair_held');
    expect(row(blueprint, node).drift_summary).toMatch(/rename or remove that stack on the node/i);
    expect(plan.changes[0].detail).toMatch(/rename or remove that stack on the node/i);
    expect(res.body.outcomes[0]).toMatchObject({ status: 'skipped', error: expect.stringMatching(/^Not redeployed: .*rename or remove/i) });
    expect(row(blueprint, node).status, 'Apply leaves the row as it was').toBe('repair_held');
    expect(alerts).toHaveLength(1);
    expect(deploys.count()).toBe(0);
  });

  it('reads a malformed marker on the local disk as one that is not valid', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'enforce');
    const dir = path.join(tmpDir, `compose-${node.id}`, blueprint.name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.blueprint.json'), 'not json');
    vi.spyOn(NodeRegistry.getInstance(), 'getComposeDir').mockReturnValue(path.dirname(dir));

    await tick(blueprint);

    expect(row(blueprint, node).drift_summary).toMatch(/no valid marker/i);
    expect((await preview(blueprint)).changes[0].detail).toMatch(/no valid marker/i);
  });

  it('offers the redeploy when the folder is gone with its marker', async () => {
    const node = seedNode();
    const blueprint = seedKept(node, 'enforce');
    vi.spyOn(BlueprintService.getInstance(), 'readMarker').mockResolvedValue({ kind: 'missing' });
    const deploys = spyDeploys();

    await tick(blueprint);
    expect(row(blueprint, node).drift_summary).toMatch(/Apply now redeploys/);
    await applyNow(blueprint);

    expect(deploys.count()).toBe(1);
    expect(row(blueprint, node).status).toBe('active');
  });
});
