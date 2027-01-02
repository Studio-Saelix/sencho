/**
 * Rollout recovery coordination: which targets a scope resolves to, and how a
 * remote target's restore request is formed and interpreted.
 *
 * The route suite covers the recorded transitions; these tests pin the
 * evidence rules underneath them.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { directApplicationFixture } from './helpers/gitopsFixtures';
import { emptyTargetRow, GitOpsStore } from '../services/gitops/store';
import { insertHistory } from '../services/gitops/history';
import { encodeGitOpsRequiredTargetsJson } from '../services/gitops/json';
import {
  restoreFailureMutated,
  resolveRollbackTargets,
  restoreTargetToGeneration,
  rollbackCandidatesForApplication,
} from '../services/gitops/rolloutRecovery';
import { RollbackCopyError } from '../helpers/keptFilesNote';
import { RestoreLinkRefusedError } from '../helpers/restoreLinkRefusal';
import { NodeRegistry } from '../services/NodeRegistry';
import { PROXY_SCOPED_STACK_ACTIONS_HEADER, PROXY_SCOPED_STACK_NAME_HEADER } from '../services/license-headers';
import type { GitOpsApplicationRow, GitOpsIntentRevisionRow, GitOpsRolloutCandidateRow, GitOpsRolloutGenerationRow, GitOpsTargetCurrentRow } from '../services/gitops/types';

let tmpDir: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let counter = 0;

function insertNode(type: 'local' | 'remote', apiUrl?: string): number {
  counter += 1;
  return DatabaseService.getInstance().addNode({
    name: `rollout-recovery-${counter}`,
    type,
    mode: 'proxy',
    compose_dir: '/tmp/compose',
    is_default: false,
    api_url: apiUrl,
    api_token: apiUrl ? 'remote-tok' : undefined,
  });
}

function intentRow(id: string, applicationId: string, blueprintId: number, stackName: string): GitOpsIntentRevisionRow {
  return {
    id,
    application_id: applicationId,
    blueprint_id: blueprintId,
    compose_content_sha256: 'c'.repeat(64),
    blueprint_revision: 1,
    deploy_stack_name: stackName,
    selector_json: '{}',
    pinned_node_id: null,
    cordon_implications_json: '[]',
    rollout_strategy_json: '{}',
    runtime_drift_policy: null,
    stateful_policy_json: null,
    health_failure_rollback_policy_json: null,
    operation_id: 'op-intent',
    actor: 'tester',
    created_at: 1,
  };
}

function seedApplication(opts: { nodeIds: number[]; stackName: string; candidateRequired?: number[] }): {
  app: GitOpsApplicationRow;
} {
  const store = GitOpsStore.getInstance();
  counter += 1;
  const blueprintId = 9000 + counter;
  const applicationId = `app-${Math.random().toString(36).slice(2, 10)}`;
  const intentId = `intent-${applicationId}`;
  const candidateId = `cand-${applicationId}`;
  const app: GitOpsApplicationRow = {
    ...directApplicationFixture(applicationId, `src-${applicationId}`),
    target_mode: 'blueprint',
    lifecycle_key: `blueprint:${applicationId}`,
    stack_name: null,
    configured_source_stack_name: null,
    blueprint_id: blueprintId,
    intent_revision_id: intentId,
    rollout_candidate_id: candidateId,
  };
  store.insertApplication(app);
  store.insertIntentRevision(intentRow(intentId, applicationId, blueprintId, opts.stackName));
  const candidate: GitOpsRolloutCandidateRow = {
    id: candidateId,
    application_id: applicationId,
    intent_revision_id: intentId,
    compose_content_sha256: 'c'.repeat(64),
    accepted_generation_id: null,
    artifact_set_id: null,
    required_targets_json: encodeGitOpsRequiredTargetsJson(opts.candidateRequired ?? opts.nodeIds),
    authoritative: 1,
    provenance: 'intent_change',
    operation_id: 'op-cand',
    created_at: 1,
  };
  store.insertRolloutCandidate(candidate);
  for (const nodeId of opts.nodeIds) {
    store.upsertTarget(emptyTargetRow(applicationId, nodeId, 1));
  }
  return { app: store.getApplication(applicationId)! };
}

function seedRolloutGeneration(app: GitOpsApplicationRow, nodeIds: number[]): GitOpsRolloutGenerationRow {
  counter += 1;
  const row: GitOpsRolloutGenerationRow = {
    id: `rgen-${counter}`,
    application_id: app.id,
    intent_revision_id: app.intent_revision_id!,
    rollout_candidate_id: app.rollout_candidate_id!,
    accepted_generation_id: null,
    artifact_set_id: null,
    placement_approval_ref: null,
    source_acceptance_ref: null,
    rollout_authorization_ref: null,
    required_targets_json: encodeGitOpsRequiredTargetsJson(nodeIds),
    preflight_fingerprint: null,
    preflight_evidence_json: null,
    rollout_strategy_json: '{}',
    policy_snapshot_json: null,
    provenance: 'placement_approval',
    supersedes_generation_id: null,
    superseded_at: null,
    withdrawn_at: null,
    operation_id: 'op-rgen',
    actor: 'tester',
    trigger: 'test',
    created_at: 1,
  };
  GitOpsStore.getInstance().insertRolloutGeneration(row);
  DatabaseService.getInstance().getDb()
    .prepare('UPDATE gitops_applications SET rollout_generation_id = ? WHERE id = ?')
    .run(row.id, app.id);
  return row;
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
  GitOpsStore.resetForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resolveRollbackTargets', () => {
  it('resolves all changed targets from the last rollout generation when no authorization is live', () => {
    const { app } = seedApplication({ nodeIds: [1, 2], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1, 2]);
    const resolved = resolveRollbackTargets(GitOpsStore.getInstance().getApplication(app.id)!, { kind: 'all_changed' }, 'gen-restore');
    expect(resolved).toEqual({ ok: true, nodeIds: [1, 2], skipped: [] });
  });

  it('returns only the failing target for the failed scope', () => {
    const { app } = seedApplication({ nodeIds: [1, 2], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1, 2]);
    const store = GitOpsStore.getInstance();
    const failing = store.getTarget(app.id, 2)!;
    store.upsertTarget({ ...failing, failure_stage: 'blueprint_deploy' });

    const resolved = resolveRollbackTargets(store.getApplication(app.id)!, { kind: 'failed' }, 'gen-restore');
    expect(resolved).toEqual({ ok: true, nodeIds: [2], skipped: [] });
  });

  it('refuses the failed scope when nothing failed', () => {
    const { app } = seedApplication({ nodeIds: [1, 2], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1, 2]);
    const resolved = resolveRollbackTargets(GitOpsStore.getInstance().getApplication(app.id)!, { kind: 'failed' }, 'gen-restore');
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.code).toBe('NO_FAILED_TARGETS');
  });

  it('refuses a named target that is not in the frozen set', () => {
    const { app } = seedApplication({ nodeIds: [1, 2], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1, 2]);
    const resolved = resolveRollbackTargets(GitOpsStore.getInstance().getApplication(app.id)!, {
      kind: 'target',
      nodeId: 99,
    }, 'gen-restore');
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.code).toBe('TARGET_NOT_IN_ROLLOUT');
  });

  it('refuses when the frozen set has no live targets left', () => {
    const { app } = seedApplication({ nodeIds: [1], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1]);
    const store = GitOpsStore.getInstance();
    const target = store.getTarget(app.id, 1)!;
    store.upsertTarget({ ...target, target_status: 'tombstoned' });
    const resolved = resolveRollbackTargets(store.getApplication(app.id)!, { kind: 'all_changed' }, 'gen-restore');
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.code).toBe('ROLLBACK_UNAVAILABLE');
  });

  it('refuses when there is no frozen set at all', () => {
    const { app } = seedApplication({ nodeIds: [1], stackName: 'bp-stack' });
    const resolved = resolveRollbackTargets(GitOpsStore.getInstance().getApplication(app.id)!, { kind: 'all_changed' }, 'gen-restore');
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.code).toBe('ROLLBACK_UNAVAILABLE');
  });

  /** Record that the target's last operation finished on `gen-restore`, with the row as given. */
  function finishedOn(
    app: GitOpsApplicationRow,
    nodeId: number,
    row: Partial<GitOpsTargetCurrentRow> = {},
    last: { stage: Parameters<typeof insertHistory>[1]['stage']; proven: boolean; at?: number } = { stage: 'blueprint_ack_recorded', proven: true },
  ): void {
    const store = GitOpsStore.getInstance();
    store.upsertTarget({ ...store.getTarget(app.id, nodeId)!, applied_generation_id: 'gen-restore', ...row });
    insertHistory(DatabaseService.getInstance().getDb(), {
      application: store.getApplication(app.id)!, nodeId, dedupeTarget: `node:${nodeId}`, operationId: `op-${nodeId}-${last.stage}`,
      stage: last.stage, outcome: 'committed', trigger: 'test', actor: 'tester',
      before: {}, after: { proven: last.proven }, commitSha: null, at: last.at ?? Date.now(),
    });
  }

  const DAY_MS = 24 * 60 * 60 * 1000;
  const historyOf = (app: GitOpsApplicationRow, nodeId: number) => DatabaseService.getInstance().getDb()
    .prepare('SELECT stage FROM gitops_history WHERE application_id = ? AND node_id = ? ORDER BY created_at, rowid')
    .pluck().all(app.id, nodeId);

  it('skips targets already running the selected generation', () => {
    const { app } = seedApplication({ nodeIds: [1, 2], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1, 2]);
    const store = GitOpsStore.getInstance();
    finishedOn(app, 1);

    const all = resolveRollbackTargets(store.getApplication(app.id)!, { kind: 'all_changed' }, 'gen-restore');
    expect(all).toEqual({
      ok: true,
      nodeIds: [2],
      skipped: [{ nodeId: 1, code: 'TARGET_ALREADY_CURRENT', reason: 'It already runs the selected generation.' }],
    });

    const single = resolveRollbackTargets(store.getApplication(app.id)!, { kind: 'target', nodeId: 1 }, 'gen-restore');
    expect(single.ok).toBe(false);
    if (!single.ok) expect(single.code).toBe('TARGET_ALREADY_CURRENT');
  });

  it('lists a target that is no longer active, and one that is unreachable but already current', () => {
    const { app } = seedApplication({ nodeIds: [1, 2, 3], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1, 2, 3]);
    const store = GitOpsStore.getInstance();
    store.upsertTarget({ ...store.getTarget(app.id, 1)!, target_status: 'tombstoned' });
    finishedOn(app, 2, { connectivity: 'unreachable' });
    const row = store.getApplication(app.id)!;

    expect(resolveRollbackTargets(row, { kind: 'all_changed' }, 'gen-restore')).toMatchObject({
      nodeIds: [3],
      skipped: [{ nodeId: 1, code: 'TARGET_NOT_ACTIVE' }, { nodeId: 2, code: 'TARGET_ALREADY_CURRENT' }],
    });
    expect(resolveRollbackTargets(row, { kind: 'failed' }, 'gen-restore')).toMatchObject({
      ok: false,
      code: 'NO_FAILED_TARGETS',
      skipped: [{ nodeId: 2, code: 'TARGET_ALREADY_CURRENT' }],
    });
  });

  it.each([
    ['it finished on another version', { applied_generation_id: 'gen-other' }],
    ['a deploy is still running', { active_operation_stage: 'blueprint_deploy_started' }],
    ['a restore of it failed', { recovery_phase: 'failed' }],
  ] as const)('does not take a target as current when %s', (_why, state) => {
    const { app } = seedApplication({ nodeIds: [1], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1]);
    const store = GitOpsStore.getInstance();
    finishedOn(app, 1, state);
    const row = store.getApplication(app.id)!;
    for (const scope of [{ kind: 'all_changed' }, { kind: 'target', nodeId: 1 }] as const) {
      expect(resolveRollbackTargets(row, scope, 'gen-restore')).toEqual({ ok: true, nodeIds: [1], skipped: [] });
    }
  });

  it.each([
    'blueprint_ack_recorded',
    'recovery_succeeded',
  ] as const)('does not take a target as current when its last %s was recorded without proof', (stage) => {
    const { app } = seedApplication({ nodeIds: [1], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1]);
    finishedOn(app, 1, {}, { stage, proven: false });
    const row = GitOpsStore.getInstance().getApplication(app.id)!;
    for (const scope of [{ kind: 'all_changed' }, { kind: 'target', nodeId: 1 }] as const) {
      expect(resolveRollbackTargets(row, scope, 'gen-restore')).toEqual({ ok: true, nodeIds: [1], skipped: [] });
    }
  });

  it('takes a target as current once a restore finished on it, whatever failed before', () => {
    const { app } = seedApplication({ nodeIds: [1], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1]);
    finishedOn(app, 1, {}, { stage: 'blueprint_deploy_failed', proven: true });
    finishedOn(app, 1, {}, { stage: 'recovery_succeeded', proven: true });
    expect(resolveRollbackTargets(GitOpsStore.getInstance().getApplication(app.id)!, { kind: 'target', nodeId: 1 }, 'gen-restore'))
      .toMatchObject({ ok: false, code: 'TARGET_ALREADY_CURRENT' });
  });

  it.each([
    'blueprint_withdraw_started', 'blueprint_withdraw_failed', 'blueprint_withdrawn', 'target_tombstoned',
  ] as const)('does not take a target as current when a %s came after its last deploy', (stage) => {
    const { app } = seedApplication({ nodeIds: [1], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1]);
    finishedOn(app, 1);
    finishedOn(app, 1, {}, { stage, proven: true });
    expect(resolveRollbackTargets(GitOpsStore.getInstance().getApplication(app.id)!, { kind: 'target', nodeId: 1 }, 'gen-restore'))
      .toEqual({ ok: true, nodeIds: [1], skipped: [] });
  });

  it('still skips a node that never left the selected version once its history is past the window', () => {
    const { app } = seedApplication({ nodeIds: [1, 2], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1, 2]);
    const past = (days: number) => ({ proven: true, at: Date.now() - days * DAY_MS });
    for (const nodeId of [1, 2]) {
      finishedOn(app, nodeId, {}, { stage: 'blueprint_deploy_started', ...past(41) });
      finishedOn(app, nodeId, {}, { stage: 'blueprint_ack_recorded', ...past(40) });
    }
    // Only the first node was sent the next version, and that was stopped.
    finishedOn(app, 1, {}, { stage: 'blueprint_deploy_failed', proven: true });

    DatabaseService.getInstance().cleanupOldGitOpsHistory(30);

    expect(historyOf(app, 1)).toEqual(['blueprint_deploy_failed']);
    expect(historyOf(app, 2)).toEqual(['blueprint_ack_recorded']);
    expect(resolveRollbackTargets(GitOpsStore.getInstance().getApplication(app.id)!, { kind: 'all_changed' }, 'gen-restore'))
      .toMatchObject({ ok: true, nodeIds: [1], skipped: [{ nodeId: 2, code: 'TARGET_ALREADY_CURRENT' }] });
  });

  it('still asks a node that was withdrawn longer ago than the window and is a target again without a deploy', () => {
    const { app } = seedApplication({ nodeIds: [1, 2], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1, 2]);
    const store = GitOpsStore.getInstance();
    const at = Date.now() - 40 * DAY_MS;
    finishedOn(app, 2, {}, { stage: 'blueprint_ack_recorded', proven: true, at });
    finishedOn(app, 2, { target_status: 'tombstoned' }, { stage: 'blueprint_withdrawn', proven: true, at: at + 1 });
    finishedOn(app, 1);
    DatabaseService.getInstance().cleanupOldGitOpsHistory(30);
    expect(historyOf(app, 2)).toEqual(['blueprint_withdrawn']);
    store.upsertTarget({ ...store.getTarget(app.id, 2)!, target_status: 'active' });
    expect(resolveRollbackTargets(store.getApplication(app.id)!, { kind: 'all_changed' }, 'gen-restore'))
      .toMatchObject({ ok: true, nodeIds: [2], skipped: [{ nodeId: 1, code: 'TARGET_ALREADY_CURRENT' }] });
  });

  it('keeps no history of a target past the window once its application is retired', () => {
    const { app } = seedApplication({ nodeIds: [1], stackName: 'bp-stack' });
    finishedOn(app, 1, {}, { stage: 'blueprint_ack_recorded', proven: true, at: Date.now() - 40 * DAY_MS });
    DatabaseService.getInstance().getDb().prepare("UPDATE gitops_applications SET lifecycle_status = 'deleted' WHERE id = ?").run(app.id);
    DatabaseService.getInstance().cleanupOldGitOpsHistory(30);
    expect(historyOf(app, 1)).toEqual([]);
  });

  // An earlier release pruned these rows too, so after an update they can be missing.
  it('goes by the target itself when its history was already pruned', () => {
    const { app } = seedApplication({ nodeIds: [1, 2, 3], stackName: 'bp-stack' });
    seedRolloutGeneration(app, [1, 2, 3]);
    const store = GitOpsStore.getInstance();
    const states: Array<Partial<GitOpsTargetCurrentRow>> = [
      {}, { failure_stage: 'blueprint_deploy' }, { interruption_stage: 'blueprint_deploy_started' },
    ];
    states.forEach((state, i) => {
      store.upsertTarget({ ...store.getTarget(app.id, i + 1)!, applied_generation_id: 'gen-restore', ...state });
    });
    expect(resolveRollbackTargets(store.getApplication(app.id)!, { kind: 'all_changed' }, 'gen-restore'))
      .toMatchObject({ ok: true, nodeIds: [2, 3], skipped: [{ nodeId: 1, code: 'TARGET_ALREADY_CURRENT' }] });
  });

  it('returns no candidates for a Direct application or one with no rollout history', () => {
    const { app } = seedApplication({ nodeIds: [1], stackName: 'bp-stack' });
    expect(rollbackCandidatesForApplication(app.id)).toEqual([]);

    const directId = `direct-${app.id}`;
    GitOpsStore.getInstance().insertApplication({
      ...app,
      id: directId,
      target_mode: 'direct',
      lifecycle_key: `direct:${directId}`,
      stack_name: directId,
      blueprint_id: null,
      configured_source_stack_name: directId,
    });
    expect(rollbackCandidatesForApplication(directId)).toEqual([]);
  });

  it('lists prior generations newest first and excludes the current one', () => {
    const { app } = seedApplication({ nodeIds: [1], stackName: 'bp-stack' });
    const store = GitOpsStore.getInstance();
    const db = DatabaseService.getInstance().getDb();
    db.prepare('UPDATE gitops_applications SET accepted_generation_id = ? WHERE id = ?')
      .run('gen-current', app.id);
    const older = seedRolloutGeneration(store.getApplication(app.id)!, [1]);
    const current = seedRolloutGeneration(store.getApplication(app.id)!, [1]);
    db.prepare('UPDATE gitops_rollout_generations SET accepted_generation_id = ?, created_at = 1 WHERE id = ?')
      .run('gen-older', older.id);
    db.prepare('UPDATE gitops_rollout_generations SET accepted_generation_id = ?, created_at = 2 WHERE id = ?')
      .run('gen-current', current.id);

    expect(rollbackCandidatesForApplication(app.id)).toEqual([
      { generationId: 'gen-older', rolloutGenerationId: older.id, createdAt: 1 },
    ]);
  });
});

describe('restoreTargetToGeneration on a remote node', () => {
  function remoteApp(nodeId: number): GitOpsApplicationRow {
    const { app } = seedApplication({ nodeIds: [nodeId], stackName: 'bp-stack' });
    return GitOpsStore.getInstance().getApplication(app.id)!;
  }

  it('posts the expected generation with the acting user credential', async () => {
    const nodeId = insertNode('remote', 'https://remote.example.com:1852');
    const app = remoteApp(nodeId);
    const postSpy = vi.spyOn(axios, 'post').mockResolvedValue({
      status: 200,
      data: { message: 'rolled back', gitopsGenerationId: 'gen-restore' },
    });

    const outcome = await restoreTargetToGeneration({
      app,
      stackName: 'bp-stack',
      nodeId,
      generationId: 'gen-restore',
      actor: 'operator',
      role: 'deployer',
      scopedActions: ['stack:deploy'],
    });

    expect(outcome).toEqual({ ok: true });
    const [url, body, config] = postSpy.mock.calls[0] as [string, unknown, { headers: Record<string, string> }];
    expect(url).toBe('https://remote.example.com:1852/api/stacks/bp-stack/rollback');
    expect(body).toEqual({ expectedGitopsGenerationId: 'gen-restore' });
    expect(config.headers.Authorization).toBe('Bearer remote-tok');
    expect(config.headers[PROXY_SCOPED_STACK_NAME_HEADER]).toBe('bp-stack');
    expect(config.headers[PROXY_SCOPED_STACK_ACTIONS_HEADER]).toContain('stack:deploy');
  });

  it('carries back which services the node left out', async () => {
    const nodeId = insertNode('remote', 'https://remote.example.com:1852');
    const app = remoteApp(nodeId);
    const target = {
      app, stackName: 'bp-stack', nodeId, generationId: 'gen-restore', actor: 'operator', role: 'admin', scopedActions: [],
    };
    const post = vi.spyOn(axios, 'post');
    post.mockResolvedValue({ status: 200, data: { gitopsGenerationId: 'gen-restore', notRestored: 'without "cache"' } });
    expect(await restoreTargetToGeneration(target)).toEqual({ ok: true, notRestored: 'without "cache"' });
    post.mockResolvedValue({ status: 200, data: { gitopsGenerationId: 'gen-restore', notRestored: { cache: 1 } } });
    expect(await restoreTargetToGeneration(target)).toEqual({ ok: true });
  });

  it('carries back the decision the node allowed the restore on', async () => {
    const nodeId = insertNode('remote', 'https://remote.example.com:1852');
    const app = remoteApp(nodeId);
    const policyEvidence = {
      policy: { id: 3, name: 'prod-gate' },
      bypassed: false,
      evidence: { outcome: 'allow', summary: 'scanner unavailable', records: [], applications: [] },
    };
    vi.spyOn(axios, 'post').mockResolvedValue({
      status: 200,
      data: { message: 'rolled back', gitopsGenerationId: 'gen-restore', policyEvidence },
    });

    const outcome = await restoreTargetToGeneration({
      app,
      stackName: 'bp-stack',
      nodeId,
      generationId: 'gen-restore',
      actor: 'operator',
      role: 'admin',
      scopedActions: ['stack:deploy'],
    });

    expect(outcome).toEqual({ ok: true, policyEvidence });
  });

  it('carries the node refusal code and message back', async () => {
    const nodeId = insertNode('remote', 'https://remote.example.com:1852');
    const app = remoteApp(nodeId);
    vi.spyOn(axios, 'post').mockResolvedValue({
      status: 409,
      data: { error: 'The current recovery point does not restore the requested application generation.', code: 'RECOVERY_POINT_MISMATCH' },
    });

    const outcome = await restoreTargetToGeneration({
      app,
      stackName: 'bp-stack',
      nodeId,
      generationId: 'gen-restore',
      actor: null,
      role: 'admin',
      scopedActions: ['stack:deploy'],
    });

    expect(outcome).toEqual({
      ok: false,
      code: 'RECOVERY_POINT_MISMATCH',
      error: 'The current recovery point does not restore the requested application generation.',
    });
  });

  it('fails a 2xx that does not echo the requested generation, without calling it a refusal', async () => {
    const nodeId = insertNode('remote', 'https://remote.example.com:1852');
    const app = remoteApp(nodeId);
    const postSpy = vi.spyOn(axios, 'post').mockResolvedValue({
      status: 200,
      data: { message: 'rolled back' },
    });

    const first = await restoreTargetToGeneration({
      app,
      stackName: 'bp-stack',
      nodeId,
      generationId: 'gen-restore',
      actor: null,
      role: 'admin',
      scopedActions: ['stack:deploy'],
    });
    expect(first.ok).toBe(false);
    // The node answered 2xx, so it restored something; without the echo the
    // hub cannot prove it was the requested generation, and this must not be
    // treated as a refusal that moved nothing.
    if (!first.ok) expect(first.code).toBe('RECOVERY_POINT_UNCONFIRMED');
    if (!first.ok) expect(restoreFailureMutated(first)).toBe(true);

    postSpy.mockResolvedValue({ status: 200, data: { gitopsGenerationId: 'gen-someone-else' } });
    const second = await restoreTargetToGeneration({
      app,
      stackName: 'bp-stack',
      nodeId,
      generationId: 'gen-restore',
      actor: null,
      role: 'admin',
      scopedActions: ['stack:deploy'],
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe('RECOVERY_POINT_UNCONFIRMED');
  });

  it('carries the restoring node classification of a refusal', async () => {
    const nodeId = insertNode('remote', 'https://remote.example.com:1852');
    const app = remoteApp(nodeId);
    vi.spyOn(axios, 'post').mockResolvedValue({
      status: 409,
      data: {
        error: 'Rollback is prohibited for this generation',
        code: 'ROLLBACK_PROHIBITED',
        failureClass: 'post_mutation',
      },
    });

    const outcome = await restoreTargetToGeneration({
      app,
      stackName: 'bp-stack',
      nodeId,
      generationId: 'gen-restore',
      actor: null,
      role: 'admin',
      scopedActions: ['stack:deploy'],
    });

    expect(outcome.ok).toBe(false);
    // The node knows whether its files had moved; the hub must not guess the
    // class back from a code that is thrown on both sides of the move.
    if (!outcome.ok) expect(outcome.failureClass).toBe('post_mutation');
    if (!outcome.ok) expect(restoreFailureMutated(outcome)).toBe(true);
  });

  it.each(['restore_link_refused', 'rollback_copy_failed', undefined])('carries the code %s of a node whose restore did not complete', async (code) => {
    const nodeId = insertNode('remote', 'https://remote.example.com:1852');
    const app = remoteApp(nodeId);
    const answer = { error: 'Rollback restore did not complete: why.', failureClass: 'post_mutation' as const };
    vi.spyOn(axios, 'post').mockResolvedValue({ status: 500, data: { ...answer, ...(code ? { code } : {}) } });
    const outcome = await restoreTargetToGeneration({
      app, stackName: 'bp-stack', nodeId, generationId: 'gen-restore', actor: null, role: 'admin', scopedActions: ['stack:deploy'],
    });
    expect(outcome).toEqual({ ok: false, code: code ?? 'ROLLBACK_FAILED', ...answer });
  });

  it('maps a bare 403 to PERMISSION_DENIED', async () => {
    const nodeId = insertNode('remote', 'https://remote.example.com:1852');
    const app = remoteApp(nodeId);
    vi.spyOn(axios, 'post').mockResolvedValue({ status: 403, data: {} });

    const outcome = await restoreTargetToGeneration({
      app,
      stackName: 'bp-stack',
      nodeId,
      generationId: 'gen-restore',
      actor: null,
      role: 'viewer',
      scopedActions: [],
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('PERMISSION_DENIED');
  });

  it('refuses a non-admin restore through a saved user session credential, before the request', async () => {
    const credential = jwt.sign(
      { username: 'legacy-node-credential', role: 'admin', tv: 1 },
      TEST_JWT_SECRET,
      { expiresIn: '5m' },
    );
    const nodeId = DatabaseService.getInstance().addNode({
      name: 'rollout-recovery-user-session',
      type: 'remote',
      mode: 'proxy',
      compose_dir: '/tmp/compose',
      is_default: false,
      api_url: 'https://remote.example.com:1852',
      api_token: credential,
    });
    const app = remoteApp(nodeId);
    const postSpy = vi.spyOn(axios, 'post');

    const outcome = await restoreTargetToGeneration({
      app,
      stackName: 'bp-stack',
      nodeId,
      generationId: 'gen-restore',
      actor: 'operator',
      role: 'viewer',
      scopedActions: [],
    });

    expect(outcome).toMatchObject({ ok: false, code: 'RESTORE_NOT_SENT', failureClass: 'pre_mutation' });
    if (!outcome.ok) expect(outcome.error).toMatch(/user session/i);
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('fails closed when the node cannot be reached', async () => {
    const nodeId = insertNode('remote', 'https://remote.example.com:1852');
    const app = remoteApp(nodeId);
    vi.spyOn(axios, 'post').mockRejectedValue(new Error('ECONNREFUSED'));

    const outcome = await restoreTargetToGeneration({
      app,
      stackName: 'bp-stack',
      nodeId,
      generationId: 'gen-restore',
      actor: null,
      role: 'admin',
      scopedActions: ['stack:deploy'],
    });

    expect(outcome).toEqual({ ok: false, code: 'NODE_UNREACHABLE', error: 'The restore request to the owning node failed.' });
  });

  it('fails closed when the node has no proxy target', async () => {
    const nodeId = insertNode('remote');
    const app = remoteApp(nodeId);
    vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget').mockReturnValue(null);

    const outcome = await restoreTargetToGeneration({
      app,
      stackName: 'bp-stack',
      nodeId,
      generationId: 'gen-restore',
      actor: null,
      role: 'admin',
      scopedActions: ['stack:deploy'],
    });

    // No request left the hub, so this restore moved nothing: the caller can
    // settle instead of holding for a restore that never ran.
    expect(outcome).toEqual({
      ok: false,
      code: 'RESTORE_NOT_SENT',
      error: 'The owning node is unreachable.',
      failureClass: 'pre_mutation',
    });
  });
});

describe('restoreTargetToGeneration on a local node', () => {
  const service = (extra: object) => JSON.stringify([{
    serviceName: 'web', scale: 0, hasBuild: false, declaredImageRef: 'web', referenceKind: 'moving_tag', replicas: [], ...extra,
  }]);
  const ownRollback = /The stack's own Rollback can still restore it/;

  it.each<[string, object, RegExp[]]>([
    ['was taken by an earlier release', { gitops_generation_id: 'gen-restore', from_git: null }, [/an earlier version of Sencho/, ownRollback, /roll the Blueprint out/]],
    ['names no version', { gitops_generation_id: null, from_git: 1 }, [/names no version, because it was not proven/, ownRollback, /roll the Blueprint out/]],
    ['was taken while a service did not run', { gitops_generation_id: null, from_git: 1, services_json: service({ unsettled: true }) }, [/not running normally \(web\)/, ownRollback, /Rolling the Blueprint out again/]],
    ['holds another version', { gitops_generation_id: 'gen-other', from_git: 1 }, [/holds another version/, /own Rollback restores the one it holds/, /roll it out again/]],
  ])('says why and what to do when the point %s, and touches nothing', async (_what, point, says) => {
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const nodeId = DatabaseService.getInstance().getNodes().find(node => node.type === 'local')!.id;
    const { app } = seedApplication({ nodeIds: [nodeId], stackName: 'bp-stack' });
    const recovery = StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'getCurrent').mockReturnValue({ id: 'rec-0', services_json: service({}), ...point } as never);
    const compensate = vi.spyOn(recovery, 'compensateWithCandidateOutcome');

    const outcome = await restoreTargetToGeneration({
      app: GitOpsStore.getInstance().getApplication(app.id)!, stackName: 'bp-stack', nodeId, generationId: 'gen-restore',
      actor: 'operator', role: 'admin', scopedActions: ['stack:deploy'],
    });

    expect(outcome).toMatchObject({ ok: false, code: 'RECOVERY_POINT_MISMATCH' });
    for (const text of says) expect((outcome as { error: string }).error).toMatch(text);
    expect(compensate).not.toHaveBeenCalled();
  });

  it('refuses a restore that would recreate the container carrying the Docker connection, before touching the stack', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const nodeId = DatabaseService.getInstance().getNodes().find(node => node.type === 'local')!.id;
    const { app: seeded } = seedApplication({ nodeIds: [nodeId], stackName: 'bp-stack' });
    const app = GitOpsStore.getInstance().getApplication(seeded.id)!;
    const recovery = StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'getCurrent').mockReturnValue({ id: 'rec-1', gitops_generation_id: 'gen-restore', from_git: 1 } as never);
    const compensate = vi.spyOn(recovery, 'compensateWithCandidateOutcome');
    const { FileSystemService } = await import('../services/FileSystemService');
    const fenceCheck = vi.spyOn(FileSystemService.prototype, 'refuseIfComposeFenced').mockResolvedValue(undefined);
    const evaluate = vi.spyOn(ComposeService.prototype, 'evaluateDockerEndpoint').mockResolvedValue({
      reason: 'provider',
      service: 'socket-proxy',
      message: 'Service "socket-proxy" carries the Docker connection Sencho is using.',
    });

    const outcome = await restoreTargetToGeneration({
      app,
      stackName: 'bp-stack',
      nodeId,
      generationId: 'gen-restore',
      actor: 'operator',
      role: 'admin',
      scopedActions: ['stack:deploy'],
    });

    expect(evaluate).toHaveBeenCalledWith('bp-stack', { kind: 'update' });
    // The restore's up names the root file and override itself, so the fence is
    // asked for those up front; a refusal for a file that rendered (no
    // renderFailed) is then the guard's own answer and is not asked again.
    expect(fenceCheck).toHaveBeenCalledTimes(1);
    expect(fenceCheck).toHaveBeenCalledWith('bp-stack', { pinsComposeFiles: true });
    expect(outcome).toEqual({
      ok: false,
      code: 'docker_endpoint_protected',
      error: 'Service "socket-proxy" carries the Docker connection Sencho is using.',
      failureClass: 'pre_mutation',
    });
    expect(compensate).not.toHaveBeenCalled();
    expect(restoreFailureMutated(outcome as { code: string; failureClass?: 'pre_mutation' })).toBe(false);
  });

  it('asks the fence for a compose file the endpoint check could not render, and answers its refusal as nothing moved', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const { FileSystemService } = await import('../services/FileSystemService');
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    const nodeId = DatabaseService.getInstance().getNodes().find(node => node.type === 'local')!.id;
    const { app: seeded } = seedApplication({ nodeIds: [nodeId], stackName: 'bp-stack-4' });
    const app = GitOpsStore.getInstance().getApplication(seeded.id)!;
    const recovery = StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'getCurrent').mockReturnValue({ id: 'rec-4', gitops_generation_id: 'gen-restore', from_git: 1 } as never);
    const compensate = vi.spyOn(recovery, 'compensateWithCandidateOutcome');
    vi.spyOn(ComposeService.prototype, 'evaluateDockerEndpoint').mockResolvedValue({
      reason: 'unresolved', service: null, message: 'could not render', renderFailed: true,
    });
    const fence = new DataRestoreFenceError('/srv/data', 'container', 'directory');
    const fenceCheck = vi.spyOn(FileSystemService.prototype, 'refuseIfComposeFenced').mockRejectedValue(fence);

    const outcome = await restoreTargetToGeneration({
      app, stackName: 'bp-stack-4', nodeId, generationId: 'gen-restore', actor: 'operator', role: 'admin', scopedActions: ['stack:deploy'],
    });

    expect(fenceCheck).toHaveBeenCalledWith('bp-stack-4', { pinsComposeFiles: true });
    expect(outcome).toEqual({ ok: false, code: 'data_restore', error: fence.message, failureClass: 'pre_mutation' });
    expect(compensate).not.toHaveBeenCalled();
  });

  it('keeps any other failure of the endpoint check unclassified, so it is not read as nothing moved', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const nodeId = DatabaseService.getInstance().getNodes().find(node => node.type === 'local')!.id;
    const { app: seeded } = seedApplication({ nodeIds: [nodeId], stackName: 'bp-stack-5' });
    const app = GitOpsStore.getInstance().getApplication(seeded.id)!;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const recovery = StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'getCurrent').mockReturnValue({ id: 'rec-5', gitops_generation_id: 'gen-restore', from_git: 1 } as never);
    const compensate = vi.spyOn(recovery, 'compensateWithCandidateOutcome');
    vi.spyOn(ComposeService.prototype, 'evaluateDockerEndpoint').mockRejectedValue(new Error('docker is not answering'));

    const outcome = await restoreTargetToGeneration({
      app, stackName: 'bp-stack-5', nodeId, generationId: 'gen-restore', actor: 'operator', role: 'admin', scopedActions: ['stack:deploy'],
    });

    expect(outcome).toEqual({ ok: false, code: 'ROLLBACK_FAILED', error: 'docker is not answering' });
    expect(compensate).not.toHaveBeenCalled();
  });

  it('answers a fence refusal raised by the endpoint check itself as nothing moved, before any restore', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    const nodeId = DatabaseService.getInstance().getNodes().find(node => node.type === 'local')!.id;
    const { app: seeded } = seedApplication({ nodeIds: [nodeId], stackName: 'bp-stack-3' });
    const app = GitOpsStore.getInstance().getApplication(seeded.id)!;
    const recovery = StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'getCurrent').mockReturnValue({ id: 'rec-3', gitops_generation_id: 'gen-restore', from_git: 1 } as never);
    const compensate = vi.spyOn(recovery, 'compensateWithCandidateOutcome');
    const fence = new DataRestoreFenceError('/srv/data', 'unproven', 'directory');
    vi.spyOn(ComposeService.prototype, 'evaluateDockerEndpoint').mockRejectedValue(fence);

    const outcome = await restoreTargetToGeneration({
      app,
      stackName: 'bp-stack-3',
      nodeId,
      generationId: 'gen-restore',
      actor: 'operator',
      role: 'admin',
      scopedActions: ['stack:deploy'],
    });

    expect(outcome).toEqual({ ok: false, code: 'data_restore', error: fence.message, failureClass: 'pre_mutation' });
    expect(compensate).not.toHaveBeenCalled();
    expect(restoreFailureMutated(outcome as { code: string; failureClass?: 'pre_mutation' })).toBe(false);
  });

  it('classifies a refusal raised inside the restore as nothing moved, with the node\'s own failure class', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const { DockerEndpointProtectedError } = await import('../helpers/dockerEndpointError');
    const nodeId = DatabaseService.getInstance().getNodes().find(node => node.type === 'local')!.id;
    const { app: seeded } = seedApplication({ nodeIds: [nodeId], stackName: 'bp-stack-2' });
    const app = GitOpsStore.getInstance().getApplication(seeded.id)!;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const recovery = StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'getCurrent').mockReturnValue({ id: 'rec-2', gitops_generation_id: 'gen-restore', from_git: 1 } as never);
    vi.spyOn(ComposeService.prototype, 'evaluateDockerEndpoint').mockResolvedValue(null);
    vi.spyOn(recovery, 'compensateWithCandidateOutcome').mockRejectedValue(
      Object.assign(
        new DockerEndpointProtectedError({ reason: 'provider', service: 'socket-proxy', message: 'carries the Docker connection' }),
        { failureClass: 'pre_mutation' },
      ),
    );

    const outcome = await restoreTargetToGeneration({
      app,
      stackName: 'bp-stack-2',
      nodeId,
      generationId: 'gen-restore',
      actor: 'operator',
      role: 'admin',
      scopedActions: ['stack:deploy'],
    });

    expect(outcome).toEqual({
      ok: false,
      code: 'docker_endpoint_protected',
      error: 'carries the Docker connection',
      failureClass: 'pre_mutation',
    });
  });

  it.each([
    ['restore_link_refused', new RestoreLinkRefusedError('compose.yaml', 'other_stack')],
    ['rollback_copy_failed', new RollbackCopyError('.env', null, false)],
    ['ROLLBACK_FAILED', undefined],
  ])('answers %s for a restore that did not complete, and that files may have changed', async (code, stoppedBy) => {
    const { ComposeService } = await import('../services/ComposeService');
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const nodeId = DatabaseService.getInstance().getNodes().find(node => node.type === 'local')!.id;
    const { app: seeded } = seedApplication({ nodeIds: [nodeId], stackName: 'bp-stack-7' });
    const app = GitOpsStore.getInstance().getApplication(seeded.id)!;
    const recovery = StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'getCurrent').mockReturnValue({ id: 'rec-7', gitops_generation_id: 'gen-restore', from_git: 1 } as never);
    vi.spyOn(ComposeService.prototype, 'evaluateDockerEndpoint').mockResolvedValue(null);
    vi.spyOn(recovery, 'compensateWithCandidateOutcome').mockResolvedValue({
      rolledBack: false, failureClass: 'post_mutation', reason: 'why.', ...(stoppedBy ? { stoppedBy } : {}),
    });
    const outcome = await restoreTargetToGeneration({
      app, stackName: 'bp-stack-7', nodeId, generationId: 'gen-restore', actor: 'operator', role: 'admin', scopedActions: ['stack:deploy'],
    });
    expect(outcome).toEqual({ ok: false, code, error: 'The restore did not complete: why.', failureClass: 'post_mutation' });
  });

  it('hands the restore\'s last held-image check to the up, which runs it just before Compose starts', async () => {
    const { ComposeService } = await import('../services/ComposeService');
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const nodeId = DatabaseService.getInstance().getNodes().find(node => node.type === 'local')!.id;
    const { app: seeded } = seedApplication({ nodeIds: [nodeId], stackName: 'bp-stack-6' });
    const app = GitOpsStore.getInstance().getApplication(seeded.id)!;
    const recovery = StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'getCurrent').mockReturnValue({ id: 'rec-6', gitops_generation_id: 'gen-restore', from_git: 1 } as never);
    vi.spyOn(ComposeService.prototype, 'evaluateDockerEndpoint').mockResolvedValue(null);
    const up = vi.spyOn(ComposeService.prototype, 'composeUpWithRecoveryOverride').mockResolvedValue({ mutatedByCompose: true });
    const confirmHeldImages = async () => undefined;
    const compensate = vi.spyOn(recovery, 'compensateWithCandidateOutcome').mockImplementation(async (_id, composeUp) => {
      await composeUp('/override.yml', null, undefined, confirmHeldImages);
      return { rolledBack: true, notRestored: 'without "cache"' };
    });

    const outcome = await restoreTargetToGeneration({
      app, stackName: 'bp-stack-6', nodeId, generationId: 'gen-restore', actor: 'operator', role: 'admin', scopedActions: ['stack:deploy'],
    });

    expect(outcome).toEqual({ ok: true, notRestored: 'without "cache"' });
    expect(compensate.mock.calls[0][3]).toBe('rollout');
    expect(up.mock.calls[0][5]).toBe(confirmHeldImages);
  });
});

describe('restoreFailureMutated', () => {
  it.each([
    ['NO_RECOVERY_POINT', undefined, false],
    ['RECOVERY_POINT_MISMATCH', undefined, false],
    ['STACK_NOT_FOUND', undefined, false],
    ['self_stack_protected', undefined, false],
    ['docker_endpoint_protected', undefined, false],
    ['PERMISSION_DENIED', undefined, false],
    // A busy stack means another operation is moving it right now, so the
    // refusal cannot prove the target is unchanged.
    ['STACK_BUSY', undefined, true],
    ['stack_op_in_progress', undefined, true],
    // The node answered 2xx without an echo: it restored something unproven.
    ['RECOVERY_POINT_UNCONFIRMED', undefined, true],
    // Thrown on both sides of the file move, so the code alone cannot decide.
    ['ROLLBACK_PROHIBITED', undefined, true],
    ['GENERATION_CONTENT_MISSING', undefined, true],
    ['ROLLBACK_FAILED', undefined, true],
    ['ANY_NEW_CODE', undefined, true],
    // The restoring node's own classification wins when it crossed the wire.
    ['ROLLBACK_PROHIBITED', 'pre_mutation', false],
    ['GENERATION_CONTENT_MISSING', 'pre_mutation', false],
    ['RECOVERY_PROBE_FAILED', 'post_mutation', true],
    ['NO_RECOVERY_POINT', 'post_mutation', true],
  ] as const)('code %s with class %s can have mutated: %s', (code, failureClass, expected) => {
    expect(restoreFailureMutated({
      code,
      ...(failureClass ? { failureClass } : {}),
    })).toBe(expected);
  });
});
