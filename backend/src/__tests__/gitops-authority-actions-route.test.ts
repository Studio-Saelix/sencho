/**
 * Decomposed authority actions: source acceptance, placement approval, and
 * rollout authorization for Git-managed Blueprint applications.
 *
 * The routes are hub-owned and write the same authority records the combined
 * Apply flow writes, so the tests seed a Git-managed application at each stage
 * and assert the record plus the refusals that keep a stale review from
 * writing authority.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import bcrypt from 'bcrypt';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import { directApplicationFixture } from './helpers/gitopsFixtures';
import { commitBlueprintCreate } from '../services/gitops/blueprintProducers';
import { emptyTargetRow } from '../services/gitops/store';
import {
  encodeArtifactEvidenceJson,
  encodeGitOpsApprovedTargetEffectJson,
  encodeGitOpsRequiredTargetsJson,
} from '../services/gitops/json';
import { buildBlueprintPreview } from '../services/blueprintPreviewProjection';
import { buildPreflightEvidence } from '../services/gitops/preflight';
import type {
  GitOpsApplicationRow,
  GitOpsArtifactSetRow,
  GitOpsGenerationRow,
  GitOpsIntentRevisionRow,
  GitOpsRolloutCandidateRow,
} from '../services/gitops/types';

/**
 * What Accept source's confirmation carries for a fixture with no placement
 * approval, which is every one seeded here until the placement route runs.
 * `rolloutMayStart` is the promise the dialog made, not the policy column.
 */
function confirmationFor(rolloutMayStart = false) {
  return { placementApprovalRef: null, rolloutMayStart };
}

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let LicenseService: typeof import('../services/LicenseService').LicenseService;
let BlueprintReconciler: typeof import('../services/BlueprintReconciler').BlueprintReconciler;
let GitOpsStore: typeof import('../services/gitops/store').GitOpsStore;
let GitOpsTransitions: typeof import('../services/gitops/transitions').GitOpsTransitions;
let GitSourceService: typeof import('../services/GitSourceService').GitSourceService;
let setRegistryReadinessDepsForTests: typeof import('../services/gitops/handoff').setRegistryReadinessDepsForTests;
let holdBlockedRolloutDispatch: typeof import('../services/gitops/handoff').holdBlockedRolloutDispatch;
let adminCookie: string;
let viewerCookie: string;
let scopedCookie: string;
let deployerCookie: string;

function registryReadyTestDeps() {
  return {
    probeRemoteCapability: vi.fn(async () => ({ kind: 'supported' as const })),
    probeManifestAnonymous: vi.fn(async () => ({ classification: 'public' as const, status: 200 })),
    resolveHubDockerConfigForHost: vi.fn(async () => ({ state: 'missing' as const })),
    discoverOnTarget: vi.fn(async () => ({
      contractVersion: 1 as const,
      referencedHosts: [] as string[],
      referencedPullRefs: [] as string[],
      coveredHosts: [] as string[],
      sourceHash: 's',
      actionSetHash: 'a',
      deliverySourceId: 'd',
      attestation: 'tok',
    })),
    isControlNode: () => true,
    nowMs: () => 1_000_000,
  };
}

function insertGeneration(
  id: string,
  applicationId: string,
  materializationFingerprint = 'b'.repeat(64),
): GitOpsGenerationRow {
  const row: GitOpsGenerationRow = {
    id,
    application_id: applicationId,
    commit_sha: 'a'.repeat(40),
    repo_url: 'https://github.com/example/repo.git',
    configured_ref: 'main',
    resolved_ref_kind: 'branch',
    repo_identity_json: '{"host":"github.com","pathname":"/example/repo.git"}',
    manifest_version: 1,
    candidate_dir: `generations/candidate-${id}`,
    applied_dir: `generations/applied-${id}-0`,
    expected_invocation_json: '{}',
    materialization_fingerprint: materializationFingerprint,
    validation_ok: 1,
    plan_blocked: 0,
    change_plan_fingerprint: null,
    operation_id: `op-${id}`,
    trigger: 'manual',
    actor: 'tester',
    previous_generation_id: null,
    redacted_limitations_json: '[]',
    portable_manifest_json: '{"files":[{"path":"compose.yaml","role":"primary"}]}',
    compose_inputs_json: '{"composeFileOrder":["compose.yaml"]}',
    source_policy_evidence_json: null,
    security_policy_evidence_json: null,
    support_requirements_json: null,
    compatibility_requirements_json: null,
    secret_capability_json: null,
    created_at: 1,
  };
  GitOpsStore.getInstance().insertGeneration(row);
  return row;
}

function intentRow(id: string, applicationId: string, blueprintId: number): GitOpsIntentRevisionRow {
  return {
    id,
    application_id: applicationId,
    blueprint_id: blueprintId,
    compose_content_sha256: 'c'.repeat(64),
    blueprint_revision: 1,
    deploy_stack_name: `bp-${applicationId}`,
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

function candidateRow(
  id: string,
  applicationId: string,
  intentRevisionId: string,
  nodeIds: number[],
): GitOpsRolloutCandidateRow {
  return {
    id,
    application_id: applicationId,
    intent_revision_id: intentRevisionId,
    compose_content_sha256: 'c'.repeat(64),
    accepted_generation_id: null,
    artifact_set_id: null,
    required_targets_json: encodeGitOpsRequiredTargetsJson(nodeIds),
    authoritative: 1,
    provenance: 'intent_change',
    operation_id: 'op-cand',
    created_at: 1,
  };
}

function artifactRow(
  id: string,
  generationId: string,
  qualification: GitOpsArtifactSetRow['qualification'] = 'unresolved',
): GitOpsArtifactSetRow {
  const evidence =
    qualification === 'exact'
      ? { kind: 'exact' as const, identity: 'sha256:deadbeef' }
      : qualification === 'qualified'
        ? { kind: 'qualified' as const, identity: 'sha256:cafebabe' }
        : { kind: 'unresolved' as const };
  return {
    id,
    generation_id: generationId,
    evidence_version: 1,
    authoritative: 0,
    qualification,
    evidence_json: JSON.stringify(evidence),
    created_at: 1,
  };
}

function insertNode(name: string): number {
  const result = DatabaseService.getInstance().getDb().prepare(
    `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, created_at)
     VALUES (?, 'local', 'proxy', '/tmp/compose', 0, 'online', ?)`,
  ).run(name, Date.now());
  return result.lastInsertRowid as number;
}

type Seeded = {
  blueprintId: number;
  applicationId: string;
  intentId: string;
  candidateId: string;
  generationId: string;
  nodeIds: number[];
};

/**
 * A Git-managed Blueprint application. `sourceAccepted` controls whether the
 * candidate generation is waiting for acceptance (operable by the source
 * action) or already accepted with a placement approval left to write.
 */
function seedGitManagedBlueprint(opts: { sourceAccepted: boolean; nodeCount?: number }): Seeded {
  const store = GitOpsStore.getInstance();
  const nodeIds: number[] = [];
  for (let i = 0; i < (opts.nodeCount ?? 1); i += 1) {
    nodeIds.push(insertNode(`auth-node-${randomUUID().slice(0, 8)}`));
  }
  const applicationId = `app-${randomUUID().slice(0, 8)}`;
  const intentId = `intent-${randomUUID().slice(0, 8)}`;
  const candidateId = `cand-${randomUUID().slice(0, 8)}`;
  const generationId = `gen-${randomUUID().slice(0, 8)}`;
  const blueprint = DatabaseService.getInstance().createBlueprint({
    name: `bp-auth-${randomUUID().slice(0, 8)}`,
    description: null,
    compose_content: 'services:\n  snapshot:\n    image: nginx:stale\n',
    selector: { type: 'nodes', ids: nodeIds },
    drift_mode: 'suggest',
    classification: 'stateless',
    classification_reasons: [],
    enabled: true,
    created_by: 'tester',
  });
  DatabaseService.getInstance().updateBlueprintContentOrigin(blueprint.id, 'git', applicationId);

  const artifactId = `art-${randomUUID().slice(0, 8)}`;
  const acceptanceId = `acc-${randomUUID().slice(0, 8)}`;
  const row: GitOpsApplicationRow = {
    ...directApplicationFixture(applicationId, `src-${applicationId}`),
    target_mode: 'blueprint',
    lifecycle_key: `blueprint:${blueprint.id}`,
    stack_name: null,
    configured_source_stack_name: `src-${applicationId}`,
    blueprint_id: blueprint.id,
    intent_revision_id: intentId,
    rollout_candidate_id: candidateId,
    candidate_generation_id: opts.sourceAccepted ? null : generationId,
    accepted_generation_id: opts.sourceAccepted ? generationId : null,
    artifact_set_id: opts.sourceAccepted ? artifactId : null,
    latest_artifact_set_id: opts.sourceAccepted ? artifactId : null,
    source_acceptance_ref: opts.sourceAccepted ? acceptanceId : null,
    review_required: opts.sourceAccepted ? 0 : 1,
    source_policy: 'manual',
  };
  store.insertApplication(row);
  store.insertIntentRevision(intentRow(intentId, applicationId, blueprint.id));
  store.insertRolloutCandidate(candidateRow(candidateId, applicationId, intentId, nodeIds));
  insertGeneration(generationId, applicationId, row.materialization_fingerprint ?? undefined);
  if (opts.sourceAccepted) {
    store.insertArtifactSet(artifactRow(artifactId, generationId, 'exact'));
    store.insertApproval({
      id: acceptanceId,
      kind: 'source_acceptance',
      authority: 'operator',
      authoritative: 1,
      application_id: applicationId,
      generation_id: generationId,
      intent_revision_id: null,
      artifact_set_id: null,
      rollout_candidate_id: null,
      rollout_generation_id: null,
      source_acceptance_ref: null,
      placement_approval_ref: null,
      required_targets_json: null,
      preflight_fingerprint: null,
      fingerprint: null,
      blast_json: null,
      policy_provenance_json: null,
      actor: 'tester',
      created_at: 1,
    });
  }
  // Target rows, because a Blueprint application that has an approved placement
  // has targets, and every policy write resolves its target set from them. A
  // fixture with none leaves the rollout lifecycle writes authorizing on an empty
  // set, which is the one shape that cannot tell a per-target grant from an
  // application-wide one.
  for (const nodeId of nodeIds) {
    store.upsertTarget({ ...emptyTargetRow(applicationId, nodeId, Date.now()), target_status: 'active' });
  }
  return { blueprintId: blueprint.id, applicationId, intentId, candidateId, generationId, nodeIds };
}

/**
 * Approve the current placement plan through the real route, and return the
 * approval ref it recorded.
 *
 * Called twice in a row, this is the scenario the source confirmations have to
 * survive: the first ref is what an operator read, and the second is what
 * replaced it while their candidate was still waiting.
 */
async function approvePlacement(seeded: Seeded): Promise<string> {
  const preview = await buildBlueprintPreview(seeded.blueprintId);
  const res = await request(app)
    .post(`/api/gitops/applications/bp:${seeded.blueprintId}/placement/approve`)
    .set('Cookie', adminCookie)
    .send({ planFingerprint: preview!.planFingerprint, actions: preview!.confirmableActions });
  expect(res.status).toBe(200);
  const ref = GitOpsStore.getInstance().getApplication(seeded.applicationId)!.placement_approval_ref;
  expect(ref).toBeTruthy();
  return ref!;
}

/**
 * A scoped operator for the policy writes: no `stack:deploy` of their own, just a
 * grant on one stack and node.
 *
 * The only persona that can tell the per-target check from the application-wide
 * one. A role-based deployer passes either way, because a role grant is global
 * within its action, and a caller with neither is refused either way.
 */
function scopeRolesToTarget(seeded: Seeded, nodeId: number, roles: readonly string[]): void {
  const db = DatabaseService.getInstance();
  // Read off the intent rather than rebuilt from the fixture's naming, so the
  // assignment cannot silently drift from the stack the route authorizes against.
  const stackName = GitOpsStore.getInstance().getIntentRevision(seeded.intentId)!.deploy_stack_name;
  const userId = db.getUserByUsername('auth-scoped')!.id;
  // A stack assignment is node-qualified by the table's own CHECK.
  const insert = db.getDb().prepare(
    `INSERT INTO role_assignments (user_id, role, resource_type, resource_id, node_id, created_at)
     VALUES (?, ?, 'stack', ?, ?, ?)`,
  );
  roles.forEach((role, index) => insert.run(userId, role, stackName, nodeId, Date.now() + index));
}

async function seedAndLoginRole(
  username: string,
  password: string,
  role: 'viewer' | 'deployer',
): Promise<string> {
  const passwordHash = await bcrypt.hash(password, 1);
  DatabaseService.getInstance().addUser({ username, password_hash: passwordHash, role });
  const res = await request(app).post('/api/auth/login').send({ username, password });
  const cookies = res.headers['set-cookie'] as string | string[];
  return Array.isArray(cookies) ? cookies[0] : cookies;
}
beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ LicenseService } = await import('../services/LicenseService'));
  ({ BlueprintReconciler } = await import('../services/BlueprintReconciler'));
  ({ GitOpsStore } = await import('../services/gitops/store'));
  ({ GitOpsTransitions } = await import('../services/gitops/transitions'));
  ({ GitSourceService } = await import('../services/GitSourceService'));
  ({ setRegistryReadinessDepsForTests } = await import('../services/gitops/handoff'));
  ({ holdBlockedRolloutDispatch } = await import('../services/gitops/handoff'));
  ({ app } = await import('../index'));
  adminCookie = await loginAsTestAdmin(app);
  viewerCookie = await seedAndLoginRole('auth-viewer', 'auth-viewer-pass', 'viewer');
  // A `viewer` globally, so every grant it holds is a scoped assignment. The
  // scoped policy-write cases below are the only ones that can distinguish a
  // per-target grant from the application-wide one.
  scopedCookie = await seedAndLoginRole('auth-scoped', 'auth-scoped-pass', 'viewer');
  // A role grant is global within its action, which is what the empty target set
  // falls back to.
  deployerCookie = await seedAndLoginRole('auth-deployer', 'auth-deployer-pass', 'deployer');
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('community');
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('community');
  GitOpsStore.resetForTests();
  GitOpsTransitions.resetForTests();
  setRegistryReadinessDepsForTests(registryReadyTestDeps());
  DatabaseService.getInstance().getDb().prepare('DELETE FROM community_support_state').run();
  DatabaseService.getInstance().getDb().prepare('DELETE FROM community_support_actions').run();
});

afterEach(async () => {
  setRegistryReadinessDepsForTests(null);
  // A case that fails while the interceptor holds preflight open would leave
  // every later evaluation awaiting a promise nobody releases.
  (await import('../services/gitops/registryReadiness')).setEvaluateRegistryReadinessForTests(null);
});

describe('POST /api/gitops/applications/:id/source/accept', () => {
  it('accepts the waiting candidate as an operator', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({ generationId: seeded.generationId, confirmation: confirmationFor() });
    expect(res.status).toBe(200);
    const row = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(row.accepted_generation_id).toBe(seeded.generationId);
    expect(row.source_acceptance_ref).toBeTruthy();
    expect(row.candidate_generation_id).toBeNull();
    const approval = GitOpsStore.getInstance().getApproval(row.source_acceptance_ref!)!;
    expect(approval.kind).toBe('source_acceptance');
    expect(approval.authority).toBe('operator');
    expect(approval.generation_id).toBe(seeded.generationId);
  });

  it('accepts the source without consulting the deploy grant under the automatic policy', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    // The Automatic rollout policy is the authority for starting the rollout,
    // as it is for the SourceController's automatic acceptance; the acceptance
    // is `stack:create` and the deploy grant is not part of it.
    DatabaseService.getInstance().getDb().prepare(
      'UPDATE gitops_applications SET rollout_authorization_policy = ? WHERE id = ?',
    ).run('automatic', seeded.applicationId);
    const permissions = await import('../middleware/permissions');
    const checkSpy = vi.spyOn(permissions, 'checkPermission')
      .mockImplementation(((_req, action) => action !== 'stack:deploy') as typeof permissions.checkPermission);
    const handoffSpy = vi.spyOn(await import('../services/gitops/gitManagedHandoff'), 'dispatchPreparedGitManagedGeneration')
      .mockResolvedValue({ status: 'dispatched', reason: null });

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({ generationId: seeded.generationId, confirmation: confirmationFor(true) });
    checkSpy.mockRestore();

    expect(res.status).toBe(200);
    expect(res.body.dispatched).toBe(true);
    expect(handoffSpy).toHaveBeenCalledTimes(1);
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.accepted_generation_id)
      .toBe(seeded.generationId);
    handoffSpy.mockRestore();
  });

  it('withholds the automatic handoff while a target has an unfinished rollback', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    DatabaseService.getInstance().getDb().prepare(
      "UPDATE gitops_target_current SET health_stop_reason = 'rollback_pending' WHERE application_id = ? AND node_id = ?",
    ).run(seeded.applicationId, seeded.nodeIds[0]);
    DatabaseService.getInstance().getDb().prepare(
      'UPDATE gitops_applications SET rollout_authorization_policy = ? WHERE id = ?',
    ).run('automatic', seeded.applicationId);
    const dispatchSpy = vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration');

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({ generationId: seeded.generationId, confirmation: confirmationFor(true) });

    expect(res.status).toBe(200);
    expect(res.body.dispatched).toBe(false);
    // The accept path shares the handoff gate, so the fence is respected here
    // even though the dispatch's own guard is scoped to the live generation,
    // and the reason reaches the operator instead of being a silent skip.
    expect(res.body.note).toContain('unfinished rollback');
    expect(dispatchSpy).not.toHaveBeenCalled();
    const held = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(held.pause_at).not.toBeNull();
    expect(held.pause_reason).toContain('unfinished rollback');
    dispatchSpy.mockRestore();
  });

  it('reports the preparation note and the dispatch refusal together', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const handoffSpy = vi.spyOn(await import('../services/gitops/gitManagedHandoff'), 'dispatchPreparedGitManagedGeneration')
      .mockResolvedValue({ status: 'blocked', reason: 'Deploy to node 2 failed: registry unreachable.' });

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({ generationId: seeded.generationId, confirmation: confirmationFor() });

    expect(res.status).toBe(200);
    expect(res.body.dispatched).toBe(false);
    // The fixture's preparation leaves a note, so this is the case where the
    // refusal would otherwise be hidden.
    expect(res.body.note).toContain('staged candidate');
    expect(res.body.note).toContain('Deploy to node 2 failed: registry unreachable.');
    handoffSpy.mockRestore();
  });

  it('reports a skipped handoff reason in the accept note', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const handoffSpy = vi.spyOn(await import('../services/gitops/gitManagedHandoff'), 'dispatchPreparedGitManagedGeneration')
      .mockResolvedValue({ status: 'skipped', reason: 'the rollout authorization policy requires an operator' });

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({ generationId: seeded.generationId, confirmation: confirmationFor() });

    expect(res.status).toBe(200);
    expect(res.body.dispatched).toBe(false);
    // A skipped handoff is not a plain success: the operator needs to know the
    // rollout is waiting for them.
    expect(res.body.note).toContain('requires an operator');
    handoffSpy.mockRestore();
  });

  it('does not repeat the artifact reason when the preparation note already covers it', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const handoffSpy = vi.spyOn(await import('../services/gitops/gitManagedHandoff'), 'dispatchPreparedGitManagedGeneration')
      .mockResolvedValue({ status: 'skipped', reason: 'the artifact identity is not resolved yet' });

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({ generationId: seeded.generationId, confirmation: confirmationFor() });

    expect(res.status).toBe(200);
    expect(res.body.dispatched).toBe(false);
    // The preparation note already says the identity is unresolved; the handoff
    // skip is the same fact and must not be repeated.
    expect(res.body.note).not.toContain('is not resolved yet');
    expect(res.body.note).toContain('staged candidate');
    handoffSpy.mockRestore();
  });

  it('refuses a generation that is not the current candidate', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({ generationId: 'gen-something-else', confirmation: confirmationFor() });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SOURCE_ACCEPTANCE_REFUSED');
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.source_acceptance_ref).toBeNull();
  });

  it('requires the generation the caller reviewed', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CONFIRM_REQUIRED');
  });

  it('requires the confirmation the operator read', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({ generationId: seeded.generationId });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CONFIRM_REQUIRED');
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.accepted_generation_id).toBeNull();
  });

  it('refuses a confirmation it cannot read', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({ generationId: seeded.generationId, confirmation: { placementApprovalRef: null, rolloutMayStart: 'yes' } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CONFIRM_REQUIRED');
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.accepted_generation_id).toBeNull();
  });

  it('refuses an acceptance whose placement approval was replaced while the candidate waited', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const reviewed = await approvePlacement(seeded);
    const replacement = await approvePlacement(seeded);
    expect(replacement).not.toBe(reviewed);

    const dispatchSpy = vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration');
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({
        generationId: seeded.generationId,
        confirmation: { placementApprovalRef: reviewed, rolloutMayStart: false },
      });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CONFIRMATION_STALE');
    expect(res.body.error).toContain('approved placement changed');
    // Nothing consequential happened: the acceptance never committed, so the
    // generation the operator did not agree to is still only a candidate.
    const row = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(row.accepted_generation_id).toBeNull();
    expect(row.source_acceptance_ref).toBeNull();
    expect(dispatchSpy).not.toHaveBeenCalled();
    dispatchSpy.mockRestore();
  });

  it('refuses an acceptance when rollout authorization became automatic after the confirmation promised a wait', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const reviewed = await approvePlacement(seeded);
    DatabaseService.getInstance().getDb().prepare(
      'UPDATE gitops_applications SET rollout_authorization_policy = ? WHERE id = ?',
    ).run('automatic', seeded.applicationId);
    const dispatchSpy = vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration');

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({
        generationId: seeded.generationId,
        confirmation: { placementApprovalRef: reviewed, rolloutMayStart: false },
      });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CONFIRMATION_STALE');
    expect(res.body.error).toContain('authorizes without an operator');
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.accepted_generation_id).toBeNull();
    expect(dispatchSpy).not.toHaveBeenCalled();
    dispatchSpy.mockRestore();
  });

  it('accepts a confirmation that still names the current placement', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const reviewed = await approvePlacement(seeded);

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({
        generationId: seeded.generationId,
        confirmation: { placementApprovalRef: reviewed, rolloutMayStart: false },
      });

    expect(res.status).toBe(200);
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.accepted_generation_id)
      .toBe(seeded.generationId);
  });

  it('stops before the dispatch when the placement moved during preparation', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const reviewed = await approvePlacement(seeded);
    DatabaseService.getInstance().getDb().prepare(
      'UPDATE gitops_applications SET rollout_authorization_policy = ? WHERE id = ?',
    ).run('automatic', seeded.applicationId);
    const materialization = await import('../services/gitops/gitManagedMaterialization');
    vi.spyOn(materialization, 'prepareAcceptedGitManagedGeneration').mockImplementation(async () => {
      // The acceptance has committed and preparation is still running, which
      // is the window a second session can move the placement in.
      await approvePlacement(seeded);
      return { materialized: true, artifact: 'resolved' as const, note: null };
    });
    const dispatchSpy = vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration');

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({
        generationId: seeded.generationId,
        confirmation: { placementApprovalRef: reviewed, rolloutMayStart: true },
      });

    expect(res.status).toBe(200);
    expect(res.body.dispatched).toBe(false);
    expect(res.body.note).toContain('approved placement changed');
    // The acceptance stands and nothing was deployed: the operator's review
    // was about a placement that no longer exists, so no node was touched.
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.accepted_generation_id)
      .toBe(seeded.generationId);

    // And the refusal outlives this request. The reconciler re-drives any
    // accepted generation with no confirmation to check, so a pause is the only
    // thing that keeps it from deploying to the new placement on the next tick.
    const held = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(held.pause_at).not.toBeNull();
    expect(held.pause_reason).toContain('approved placement changed');
    expect(held.pause_origin).toBe('operator');
    await BlueprintReconciler.getInstance().tick();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.pause_at).not.toBeNull();
    dispatchSpy.mockRestore();
  });

  it('does not hold the rollout for a stale confirmation a manual policy could not have acted on', async () => {
    // A manual policy never dispatches from the handoff, and its Authorize is
    // already the operator's decision against the placement as it stands. A hold
    // for drift that arrives during preparation would add a resume step before
    // that, and block the authorize, for a rollout that was never going to
    // start. The confirmation was current when the route read it, so this is the
    // only window it can drift in.
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const reviewed = await approvePlacement(seeded);
    const materialization = await import('../services/gitops/gitManagedMaterialization');
    vi.spyOn(materialization, 'prepareAcceptedGitManagedGeneration').mockImplementation(async () => {
      await approvePlacement(seeded);
      return { materialized: true, artifact: 'resolved' as const, note: null };
    });
    const dispatchSpy = vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration');

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({
        generationId: seeded.generationId,
        confirmation: { placementApprovalRef: reviewed, rolloutMayStart: false },
      });

    expect(res.status).toBe(200);
    const row = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(row.accepted_generation_id).toBe(seeded.generationId);
    expect(row.pause_at).toBeNull();
    expect(dispatchSpy).not.toHaveBeenCalled();
    dispatchSpy.mockRestore();
  });

  it('keeps an operator hold across a later source acceptance', async () => {
    // The whole reason the hold carries an operator origin. A system hold is
    // released by the next source acceptance, and on an automatic source that
    // is the next poll, so an operator-origin hold that a poll could clear
    // would leave the drift unguarded after one cycle.
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const reviewed = await approvePlacement(seeded);
    DatabaseService.getInstance().getDb().prepare(
      'UPDATE gitops_applications SET rollout_authorization_policy = ? WHERE id = ?',
    ).run('automatic', seeded.applicationId);
    const materialization = await import('../services/gitops/gitManagedMaterialization');
    vi.spyOn(materialization, 'prepareAcceptedGitManagedGeneration').mockImplementation(async () => {
      await approvePlacement(seeded);
      return { materialized: true, artifact: 'resolved' as const, note: null };
    });
    await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({
        generationId: seeded.generationId,
        confirmation: { placementApprovalRef: reviewed, rolloutMayStart: true },
      })
      .expect(200);
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.pause_origin).toBe('operator');

    // A newer commit accepted on the policy's own behalf, which is what a poll
    // does on an automatic source.
    const store = GitOpsStore.getInstance();
    const accepted = store.getApplication(seeded.applicationId)!;
    DatabaseService.getInstance().getDb().prepare(
      'UPDATE gitops_applications SET source_policy = ? WHERE id = ?',
    ).run('automatic', seeded.applicationId);
    const nextGenerationId = `gen-${seeded.applicationId}-next`;
    insertGeneration(nextGenerationId, seeded.applicationId, accepted.materialization_fingerprint ?? undefined);
    const env = {
      operationId: `fetch-next-${seeded.applicationId}`,
      actor: 'system:source-controller',
      trigger: 'poll' as const,
      at: Date.now(),
    };
    GitOpsTransitions.getInstance().fetchStarted(accepted.id, env);
    GitOpsTransitions.getInstance().fetched(accepted.id, 'c'.repeat(40), env);
    GitOpsTransitions.getInstance().candidateReady(accepted.id, nextGenerationId, false, env);
    GitOpsTransitions.getInstance().sourceAccepted({
      applicationId: accepted.id,
      generationId: nextGenerationId,
      artifactSetId: `art-${nextGenerationId}`,
      sourceAcceptanceId: `sa-${nextGenerationId}`,
      authority: 'configured_policy',
      envelope: { operationId: `accept-next-${seeded.applicationId}`, actor: 'system:source-controller', trigger: 'poll', at: Date.now() },
    });

    const afterAcceptance = store.getApplication(seeded.applicationId)!;
    expect(afterAcceptance.accepted_generation_id).toBe(nextGenerationId);
    expect(afterAcceptance.pause_at).not.toBeNull();
    expect(afterAcceptance.pause_reason).toContain('approved placement changed');
  });

  it('drops the rollout pause when the Blueprint is demoted', async () => {
    // Every resume route resolves a Git-managed Blueprint and answers
    // NOT_GIT_MANAGED for this row afterwards, so a pause carried across the
    // mode change would be one nothing could clear.
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    GitOpsTransitions.getInstance().rolloutPaused(
      seeded.applicationId,
      null,
      'The approved placement changed after this was confirmed; review the current placement, then resume the rollout',
      { operationId: `pause-${seeded.applicationId}`, actor: 'system:rollout-dispatch', trigger: 'manual', at: Date.now() },
      'operator',
    );
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.pause_at).not.toBeNull();

    GitOpsTransitions.getInstance().convertBlueprintToDirect({
      applicationId: seeded.applicationId,
      stackName: `retired-${seeded.applicationId}`,
      envelope: { operationId: `retire-${seeded.applicationId}`, actor: 'tester', trigger: 'manual', at: Date.now() },
    });

    const retired = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(retired.target_mode).toBe('direct');
    expect(retired.pause_at).toBeNull();
    expect(retired.pause_reason).toBeNull();
  });

  it('records the confirmed placement on the acceptance it commits', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const reviewed = await approvePlacement(seeded);

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({
        generationId: seeded.generationId,
        confirmation: { placementApprovalRef: reviewed, rolloutMayStart: false },
      });

    expect(res.status).toBe(200);
    const row = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    // The whole claim has to outlive this request. A later re-drive carries no
    // confirmation of its own, so this stored claim is what it checks.
    expect(GitOpsStore.getInstance().storedSourceConfirmation(row)).toEqual({
      status: 'present',
      confirmation: { placementApprovalRef: reviewed, rolloutMayStart: false },
    });
  });

  it('records a confirmation that no placement was approved', async () => {
    // Naming none is a real answer. It is not the same as an acceptance that
    // was never confirmed, and a placement that appears afterwards is a
    // different destination.
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({ generationId: seeded.generationId, confirmation: { placementApprovalRef: null, rolloutMayStart: false } });

    expect(res.status).toBe(200);
    const row = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(GitOpsStore.getInstance().storedSourceConfirmation(row)).toEqual({
      status: 'present',
      confirmation: { placementApprovalRef: null, rolloutMayStart: false },
    });
  });

  /** The unresolved seed the acceptance writes is version 1; this is the next one. */
  function recordExecutableArtifact(seeded: Seeded): void {
    GitOpsTransitions.getInstance().recordArtifactEvidence({
      applicationId: seeded.applicationId,
      generationId: seeded.generationId,
      artifactSetId: `art-${randomUUID().slice(0, 8)}`,
      evidenceVersion: 2,
      qualification: 'exact',
      evidenceJson: encodeArtifactEvidenceJson({ kind: 'exact', identity: 'sha256:deadbeef' }),
      authoritative: 0,
      envelope: { operationId: randomUUID(), actor: 'tester', trigger: 'manual', at: Date.now() },
    });
  }

  it('holds a confirmed waiting rollout when authorization is armed after the request is gone', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const reviewed = await approvePlacement(seeded);
    const accepted = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({
        generationId: seeded.generationId,
        confirmation: { placementApprovalRef: reviewed, rolloutMayStart: false },
      });
    expect(accepted.status).toBe(200);
    const store = GitOpsStore.getInstance();
    expect(store.getApplication(seeded.applicationId)!.pause_at).toBeNull();
    recordExecutableArtifact(seeded);
    GitOpsTransitions.getInstance().rolloutAuthorizationPolicyChanged({
      applicationId: seeded.applicationId,
      policy: 'automatic',
      envelope: { operationId: randomUUID(), actor: 'tester', trigger: 'manual', at: Date.now() },
    });
    const { SourceController } = await import('../services/gitops/SourceController');
    SourceController.resetForTests();
    GitOpsTransitions.resetForTests();
    const dispatchSpy = vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration');

    await BlueprintReconciler.getInstance().tick();

    expect(dispatchSpy).not.toHaveBeenCalled();
    const held = store.getApplication(seeded.applicationId)!;
    expect(held.pause_reason).toContain('authorizing without an operator');
    expect(held.pause_origin).toBe('operator');
    expect(held.rollout_authorization_ref).toBeNull();
    expect(held.accepted_generation_id).toBe(seeded.generationId);
    expect(store.storedSourceConfirmation(held)).toEqual({
      status: 'present',
      confirmation: { placementApprovalRef: reviewed, rolloutMayStart: false },
    });
    dispatchSpy.mockRestore();
  });

  it('holds when a placement appears after a confirmation that none was approved', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const accepted = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({
        generationId: seeded.generationId,
        confirmation: { placementApprovalRef: null, rolloutMayStart: true },
      });
    expect(accepted.status).toBe(200);
    GitOpsTransitions.getInstance().rolloutAuthorizationPolicyChanged({
      applicationId: seeded.applicationId,
      policy: 'automatic',
      envelope: { operationId: randomUUID(), actor: 'tester', trigger: 'manual', at: Date.now() },
    });
    const reviewed = await approvePlacement(seeded);
    recordExecutableArtifact(seeded);
    const { SourceController } = await import('../services/gitops/SourceController');
    SourceController.resetForTests();
    GitOpsTransitions.resetForTests();
    const dispatchSpy = vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration');

    await BlueprintReconciler.getInstance().tick();

    expect(dispatchSpy).not.toHaveBeenCalled();
    const held = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(held.pause_reason).toContain('approved placement changed');
    expect(held.rollout_authorization_ref).toBeNull();
    expect(held.placement_approval_ref).toBe(reviewed);
    dispatchSpy.mockRestore();
  });

  it('lets an operator authorize replace a promise that the rollout would wait', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const reviewed = await approvePlacement(seeded);
    const accepted = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({
        generationId: seeded.generationId,
        confirmation: { placementApprovalRef: reviewed, rolloutMayStart: false },
      });
    expect(accepted.status).toBe(200);
    recordExecutableArtifact(seeded);
    GitOpsTransitions.getInstance().rolloutAuthorizationPolicyChanged({
      applicationId: seeded.applicationId,
      policy: 'automatic',
      envelope: { operationId: randomUUID(), actor: 'tester', trigger: 'manual', at: Date.now() },
    });
    setRegistryReadinessDepsForTests(registryReadyTestDeps());

    const authorize = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/authorize`)
      .set('Cookie', adminCookie)
      .send({});

    expect(authorize.status).toBe(200);
    const row = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(row.rollout_authorization_ref).toBeTruthy();
    expect(GitOpsStore.getInstance().storedSourceConfirmation(row)).toEqual({
      status: 'present',
      confirmation: { placementApprovalRef: reviewed, rolloutMayStart: true },
    });
    // A later test ticks every Blueprint. This rollout is authorized, so that
    // tick would dispatch it; the case under test is the claim, not the dispatch.
    DatabaseService.getInstance().getDb().prepare(
      `UPDATE gitops_applications SET rollout_authorization_policy = 'manual' WHERE id = ?`,
    ).run(seeded.applicationId);
  });

  it('still authorizes an acceptance that was never confirmed', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    await approvePlacement(seeded);
    const envelope = {
      operationId: `poll-${seeded.applicationId}`,
      actor: 'system:source-controller',
      trigger: 'poll' as const,
      at: Date.now(),
    };
    GitOpsTransitions.getInstance().sourcePolicyChanged(seeded.applicationId, 'automatic', envelope);
    GitOpsTransitions.getInstance().rolloutAuthorizationPolicyChanged({
      applicationId: seeded.applicationId,
      policy: 'automatic',
      envelope: { ...envelope, operationId: `roll-${seeded.applicationId}` },
    });
    GitOpsTransitions.getInstance().sourceAccepted({
      applicationId: seeded.applicationId,
      generationId: seeded.generationId,
      artifactSetId: `art-${seeded.generationId}`,
      sourceAcceptanceId: `sa-${seeded.generationId}`,
      authority: 'configured_policy',
      envelope,
    });
    recordExecutableArtifact(seeded);
    setRegistryReadinessDepsForTests(registryReadyTestDeps());
    const { ensureRolloutAuthorization } = await import('../services/gitops/handoff');

    const auth = await ensureRolloutAuthorization(
      seeded.applicationId, 'system:source-controller', 'blueprint_dispatch', undefined, 'configured_policy',
    );

    const row = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(auth.ok).toBe(true);
    expect(row.pause_at).toBeNull();
    expect(row.rollout_authorization_ref).toBeTruthy();
    expect(GitOpsStore.getInstance().storedSourceConfirmation(row)).toEqual({ status: 'absent' });
    // A later test ticks every Blueprint. This rollout is authorized, so that
    // tick would dispatch it; the case under test is the missing confirmation.
    DatabaseService.getInstance().getDb().prepare(
      `UPDATE gitops_applications SET rollout_authorization_policy = 'manual' WHERE id = ?`,
    ).run(seeded.applicationId);
  });

  it('treats a placement pointer recorded without a confirmation object as a promise to wait', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    await approvePlacement(seeded);
    const envelope = {
      operationId: `legacy-${seeded.applicationId}`,
      actor: 'system:source-controller',
      trigger: 'poll' as const,
      at: Date.now(),
    };
    GitOpsTransitions.getInstance().sourcePolicyChanged(seeded.applicationId, 'automatic', envelope);
    GitOpsTransitions.getInstance().rolloutAuthorizationPolicyChanged({
      applicationId: seeded.applicationId,
      policy: 'automatic',
      envelope: { ...envelope, operationId: `roll-${seeded.applicationId}` },
    });
    GitOpsTransitions.getInstance().sourceAccepted({
      applicationId: seeded.applicationId,
      generationId: seeded.generationId,
      artifactSetId: `art-${seeded.generationId}`,
      sourceAcceptanceId: `sa-${seeded.generationId}`,
      authority: 'configured_policy',
      envelope,
    });
    const store = GitOpsStore.getInstance();
    const accepted = store.getApplication(seeded.applicationId)!;
    DatabaseService.getInstance().getDb().prepare(
      'UPDATE gitops_approvals SET placement_approval_ref = ? WHERE id = ?',
    ).run(accepted.placement_approval_ref, accepted.source_acceptance_ref);
    recordExecutableArtifact(seeded);
    setRegistryReadinessDepsForTests(registryReadyTestDeps());
    const { ensureRolloutAuthorization } = await import('../services/gitops/handoff');

    const auth = await ensureRolloutAuthorization(
      seeded.applicationId, 'system:source-controller', 'blueprint_dispatch', undefined, 'configured_policy',
    );

    expect(auth.ok).toBe(false);
    const held = store.getApplication(seeded.applicationId)!;
    expect(held.pause_reason).toContain('authorizing without an operator');
    expect(held.rollout_authorization_ref).toBeNull();
    expect(store.storedSourceConfirmation(held)).toEqual({
      status: 'present',
      confirmation: { placementApprovalRef: accepted.placement_approval_ref, rolloutMayStart: false },
    });
  });

  /**
   * An application holding an acceptance that recorded the placement the
   * operator confirmed, whose policy authorizes on its own, with executable
   * artifact evidence so authorization can actually reach its mint.
   *
   * Driven through the real route, because the recording is the route's
   * contract. Returns the accepted generation id.
   */
  async function confirmedAcceptedApp(opts: { nodeCount?: number } = {}): Promise<{ seeded: Seeded; acceptedGenerationId: string }> {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false, nodeCount: opts.nodeCount });
    const reviewed = await approvePlacement(seeded);
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({
        generationId: seeded.generationId,
        confirmation: { placementApprovalRef: reviewed, rolloutMayStart: true },
      });
    expect(res.status).toBe(200);
    const row = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(GitOpsStore.getInstance().confirmedPlacementForAcceptance(row)).toBe(reviewed);
    // A new row advancing the pointer: the acceptance seeded an unresolved set
    // and this evidence is the next version of it.
    GitOpsTransitions.getInstance().recordArtifactEvidence({
      applicationId: seeded.applicationId,
      generationId: seeded.generationId,
      artifactSetId: `art-${randomUUID().slice(0, 8)}`,
      evidenceVersion: 2,
      qualification: 'exact',
      evidenceJson: encodeArtifactEvidenceJson({ kind: 'exact', identity: 'sha256:deadbeef' }),
      authoritative: 0,
      envelope: { operationId: randomUUID(), actor: 'tester', trigger: 'manual', at: Date.now() },
    });
    // Whatever the accept route answered or held is not what these cases are
    // about; they start from a clean row with the acceptance in force.
    DatabaseService.getInstance().getDb().prepare(
      `UPDATE gitops_applications SET rollout_authorization_policy = 'automatic', pause_at = NULL,
         pause_reason = NULL, pause_origin = 'operator', preflight_fingerprint = NULL,
         latest_preflight_evidence_json = NULL WHERE id = ?`,
    ).run(seeded.applicationId);
    setRegistryReadinessDepsForTests(registryReadyTestDeps());
    return { seeded, acceptedGenerationId: seeded.generationId };
  }

  it('refuses to authorize a confirmed acceptance whose placement was replaced', async () => {
    const { seeded, acceptedGenerationId } = await confirmedAcceptedApp({ nodeCount: 2 });
    const store = GitOpsStore.getInstance();
    const reviewed = store.getApplication(seeded.applicationId)!.placement_approval_ref;
    const replacement = await approvePlacement(seeded);
    expect(replacement).not.toBe(reviewed);
    const dispatchSpy = vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration');

    const { ensureRolloutAuthorization } = await import('../services/gitops/handoff');
    const auth = await ensureRolloutAuthorization(
      seeded.applicationId, 'system:source-controller', 'blueprint_dispatch', undefined, 'configured_policy',
    );

    // This is the reconciler's call shape, and it carries no confirmation: the
    // durable record is the only thing that can refuse it.
    expect(auth.ok).toBe(false);
    expect(dispatchSpy).not.toHaveBeenCalled();
    const held = store.getApplication(seeded.applicationId)!;
    expect(held.pause_at).not.toBeNull();
    expect(held.pause_reason).toContain('approved placement changed');
    expect(held.pause_origin).toBe('operator');
    // The accepted content stands. Only its destination needs a person.
    expect(held.accepted_generation_id).toBe(acceptedGenerationId);
    expect(held.rollout_authorization_ref).toBeNull();

    // A later reconcile must not get through either, which is what the hold is for.
    await BlueprintReconciler.getInstance().tick();
    expect(dispatchSpy).not.toHaveBeenCalled();
    dispatchSpy.mockRestore();
  });

  it('lets an operator resume after a confirmed acceptance is held', async () => {
    const { seeded } = await confirmedAcceptedApp({ nodeCount: 2 });
    const store = GitOpsStore.getInstance();
    await approvePlacement(seeded);

    const { ensureRolloutAuthorization } = await import('../services/gitops/handoff');
    const refused = await ensureRolloutAuthorization(
      seeded.applicationId, 'system:source-controller', 'blueprint_dispatch', undefined, 'configured_policy',
    );
    expect(refused.ok).toBe(false);
    expect(store.getApplication(seeded.applicationId)!.pause_at).not.toBeNull();

    // Resume is the operator saying they have looked, so the acceptance stops
    // being bound to the placement it was confirmed against.
    const resume = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/resume`)
      .set('Cookie', adminCookie)
      .send({});
    expect(resume.status).toBe(200);
    const resumed = store.getApplication(seeded.applicationId)!;
    expect(resumed.pause_at).toBeNull();
    expect(store.storedSourceConfirmation(resumed)).toEqual({ status: 'absent' });
  });

  it('refuses to mint when the placement changed while preflight was evaluating', async () => {
    const { seeded } = await confirmedAcceptedApp({ nodeCount: 2 });
    const store = GitOpsStore.getInstance();

    // Hold preflight open once it has been handed the node set it is about, so
    // the placement can be replaced while that await is outstanding. The whole
    // evaluation is intercepted rather than one probe inside it, because which
    // probes run depends on the artifact's registry hosts and the await under
    // test is the one the mint sits behind either way.
    let release!: () => void;
    const opened = new Promise<void>((resolve) => { release = resolve; });
    let preflighted: readonly number[] = [];
    const { setEvaluateRegistryReadinessForTests } = await import('../services/gitops/registryReadiness');
    setEvaluateRegistryReadinessForTests(async (input) => {
      preflighted = [...input.requiredNodeIds];
      await opened;
      return buildPreflightEvidence({
        artifactSetId: input.artifactSetId,
        registryReadiness: 'not_required',
        targets: input.requiredNodeIds.map((nodeId) => ({
          nodeId,
          sourceClass: 'public' as const,
          readiness: 'not_required' as const,
          hosts: [],
          expired: false,
        })),
      });
    });

    const { ensureRolloutAuthorization } = await import('../services/gitops/handoff');
    const pending = ensureRolloutAuthorization(
      seeded.applicationId, 'system:source-controller', 'blueprint_dispatch', undefined, 'configured_policy',
    );
    await vi.waitFor(() => expect(preflighted.length).toBeGreaterThan(0));
    const preflightPlacement = store.getApplication(seeded.applicationId)!.placement_approval_ref;
    const replacement = await approvePlacement(seeded);
    expect(replacement).not.toBe(preflightPlacement);
    release();
    const auth = await pending;

    // Readiness evidence was collected for the nodes read before the await.
    // Minting a rollout that names the replacement ones would pair the two.
    expect(auth.ok).toBe(false);
    const after = store.getApplication(seeded.applicationId)!;
    expect(after.rollout_authorization_ref).toBeNull();
  });

  it('refuses to mint when a source acceptance lands while preflight is evaluating', async () => {
    // The same window, on the source half. An acceptance does not move the
    // placement or the frozen set, so a check that watched only those two would
    // pass here and mint a rollout naming the new generation and artifact set
    // with readiness evidence evaluated for the old ones.
    const { seeded } = await confirmedAcceptedApp({ nodeCount: 2 });
    const store = GitOpsStore.getInstance();

    let release!: () => void;
    const opened = new Promise<void>((resolve) => { release = resolve; });
    let entered = false;
    const { setEvaluateRegistryReadinessForTests } = await import('../services/gitops/registryReadiness');
    setEvaluateRegistryReadinessForTests(async (input) => {
      entered = true;
      await opened;
      return buildPreflightEvidence({
        artifactSetId: input.artifactSetId,
        registryReadiness: 'not_required',
        targets: input.requiredNodeIds.map((nodeId) => ({
          nodeId,
          sourceClass: 'public' as const,
          readiness: 'not_required' as const,
          hosts: [],
          expired: false,
        })),
      });
    });

    const { ensureRolloutAuthorization } = await import('../services/gitops/handoff');
    const pending = ensureRolloutAuthorization(
      seeded.applicationId, 'system:source-controller', 'blueprint_dispatch', undefined, 'configured_policy',
    );
    await vi.waitFor(() => expect(entered).toBe(true));

    // A newer commit accepted by the policy's own behalf, the ordinary way
    // content moves while a rollout is being prepared.
    const before = store.getApplication(seeded.applicationId)!;
    // A policy acceptance is refused on a source that is not automatic, so this
    // stands for the ordinary automatic source the acceptance would race on.
    DatabaseService.getInstance().getDb().prepare(
      'UPDATE gitops_applications SET source_policy = ? WHERE id = ?',
    ).run('automatic', seeded.applicationId);
    const nextGenerationId = `gen-${seeded.applicationId}-midflight`;
    insertGeneration(nextGenerationId, seeded.applicationId, before.materialization_fingerprint ?? undefined);
    const envelope = {
      operationId: `fetch-mid-${seeded.applicationId}`,
      actor: 'system:source-controller',
      trigger: 'poll' as const,
      at: Date.now(),
    };
    GitOpsTransitions.getInstance().fetchStarted(before.id, envelope);
    GitOpsTransitions.getInstance().fetched(before.id, 'd'.repeat(40), envelope);
    GitOpsTransitions.getInstance().candidateReady(before.id, nextGenerationId, false, envelope);
    GitOpsTransitions.getInstance().sourceAccepted({
      applicationId: before.id,
      generationId: nextGenerationId,
      artifactSetId: `art-${nextGenerationId}`,
      sourceAcceptanceId: `sa-${nextGenerationId}`,
      authority: 'configured_policy',
      envelope,
    });
    release();
    const auth = await pending;

    expect(auth.ok).toBe(false);
    expect(store.getApplication(seeded.applicationId)!.rollout_authorization_ref).toBeNull();
  });

  it('does not re-litigate a placement the operator has already authorized', async () => {
    // The operator's own authorize is exempt from the confirmation guard,
    // because it is the decision the confirmation deferred. If the recording
    // stayed pointing at the replaced approval, the next time the authorization
    // lapsed the automatic policy would hold a rollout asking the operator to
    // resume a placement they had deliberately authorized.
    const { seeded } = await confirmedAcceptedApp({ nodeCount: 2 });
    const store = GitOpsStore.getInstance();
    const staleRecording = store.confirmedPlacementForAcceptance(store.getApplication(seeded.applicationId)!);
    expect(staleRecording).toBeTruthy();
    const replacement = await approvePlacement(seeded);
    expect(replacement).not.toBe(staleRecording);

    const authorize = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/authorize`)
      .set('Cookie', adminCookie)
      .send({});
    expect(authorize.status).toBe(200);

    const authorized = store.getApplication(seeded.applicationId)!;
    expect(authorized.rollout_authorization_ref).toBeTruthy();
    expect(authorized.pause_at).toBeNull();
    // Re-pointed at what the operator decided, and the rollout they just
    // authorized is allowed to start, so a later replacement is still caught
    // rather than the guard going quiet for good.
    expect(store.storedSourceConfirmation(authorized)).toEqual({
      status: 'present',
      confirmation: { placementApprovalRef: replacement, rolloutMayStart: true },
    });
  });

  it('authorizes normally when the placement did not change during preflight', async () => {
    const { seeded } = await confirmedAcceptedApp({ nodeCount: 2 });
    const store = GitOpsStore.getInstance();

    const { ensureRolloutAuthorization } = await import('../services/gitops/handoff');
    const auth = await ensureRolloutAuthorization(
      seeded.applicationId, 'system:source-controller', 'blueprint_dispatch', undefined, 'configured_policy',
    );

    expect(auth.ok).toBe(true);
    const after = store.getApplication(seeded.applicationId)!;
    expect(after.rollout_authorization_ref).toBeTruthy();
    expect(after.pause_at).toBeNull();
  });

  it('lets the operator resume after reviewing the placement that moved', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const reviewed = await approvePlacement(seeded);
    DatabaseService.getInstance().getDb().prepare(
      'UPDATE gitops_applications SET rollout_authorization_policy = ? WHERE id = ?',
    ).run('automatic', seeded.applicationId);
    const materialization = await import('../services/gitops/gitManagedMaterialization');
    vi.spyOn(materialization, 'prepareAcceptedGitManagedGeneration').mockImplementation(async () => {
      await approvePlacement(seeded);
      return { materialized: true, artifact: 'resolved' as const, note: null };
    });
    await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({
        generationId: seeded.generationId,
        confirmation: { placementApprovalRef: reviewed, rolloutMayStart: true },
      })
      .expect(200);
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.pause_at).not.toBeNull();

    const resume = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/resume`)
      .set('Cookie', adminCookie)
      .send({});
    expect(resume.status).toBe(200);
    const resumed = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(resumed.pause_at).toBeNull();
    expect(resumed.accepted_generation_id).toBe(seeded.generationId);
  });

  it('refuses a Direct application id', async () => {
    const res = await request(app)
      .post('/api/gitops/applications/1:some-direct-app/source/accept')
      .set('Cookie', adminCookie)
      .send({ generationId: 'gen-1', confirmation: confirmationFor() });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NOT_GIT_MANAGED');
  });

  it('rejects a caller without stack:create', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', viewerCookie)
      .send({ generationId: seeded.generationId, confirmation: confirmationFor() });
    expect(res.status).toBe(403);
  });
});

describe('POST /api/gitops/applications/:id/rollout/health-policy', () => {
  const applicationOf = (blueprintId: number) => `bp:${blueprintId}`;

  it('records the operator selection on the current intent revision', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const intentBefore = GitOpsStore.getInstance()
      .getIntentRevision(seeded.intentId)!.health_failure_rollback_policy_json;

    const res = await request(app)
      .post(`/api/gitops/applications/${applicationOf(seeded.blueprintId)}/rollout/health-policy`)
      .set('Cookie', adminCookie)
      .send({ policy: 'pause' });

    expect(res.status).toBe(200);
    const intentAfter = GitOpsStore.getInstance().getIntentRevision(seeded.intentId)!;
    expect(intentAfter.health_failure_rollback_policy_json).not.toBe(intentBefore);
    expect(JSON.parse(intentAfter.health_failure_rollback_policy_json!)).toEqual({ policy: 'pause' });
  });

  it('rejects a mode that is not one of the five', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const res = await request(app)
      .post(`/api/gitops/applications/${applicationOf(seeded.blueprintId)}/rollout/health-policy`)
      .set('Cookie', adminCookie)
      .send({ policy: 'rollback-everything' });
    expect(res.status).toBe(400);
  });

  it('rejects a missing policy', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const res = await request(app)
      .post(`/api/gitops/applications/${applicationOf(seeded.blueprintId)}/rollout/health-policy`)
      .set('Cookie', adminCookie)
      .send({});
    expect(res.status).toBe(400);
  });

  // The write names in advance what the system may do to each node's stack,
  // including restoring a previous generation, so it is gated on every target
  // rather than the application-wide grant its sibling writes take.
  it('rejects a caller without stack:deploy', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const res = await request(app)
      .post(`/api/gitops/applications/${applicationOf(seeded.blueprintId)}/rollout/health-policy`)
      .set('Cookie', viewerCookie)
      .send({ policy: 'stop' });
    expect(res.status).toBe(403);
  });

  it('leaves the intent untouched when the caller is refused', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const before = GitOpsStore.getInstance().getIntentRevision(seeded.intentId)!
      .health_failure_rollback_policy_json;
    await request(app)
      .post(`/api/gitops/applications/${applicationOf(seeded.blueprintId)}/rollout/health-policy`)
      .set('Cookie', viewerCookie)
      .send({ policy: 'rollback' });
    const after = GitOpsStore.getInstance().getIntentRevision(seeded.intentId)!
      .health_failure_rollback_policy_json;
    expect(after).toBe(before);
  });

  it('lets an operator whose deploy grant covers the target set it', async () => {
    // The per-target branch, which the empty target set could never reach: a
    // caller holding no application-wide grant is authorized because every
    // target it names is a stack it can deploy to.
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    scopeRolesToTarget(seeded, seeded.nodeIds[0]!, ['deployer', 'auditor']);

    const res = await request(app)
      .post(`/api/gitops/applications/${applicationOf(seeded.blueprintId)}/rollout/health-policy`)
      .set('Cookie', scopedCookie)
      .send({ policy: 'pause' });

    expect(res.status).toBe(200);
    expect(JSON.parse(
      GitOpsStore.getInstance().getIntentRevision(seeded.intentId)!.health_failure_rollback_policy_json!,
    )).toEqual({ policy: 'pause' });
  });

  it('refuses an operator scoped to only some of the targets', async () => {
    // The same grant, on an application with a second target the assignment does
    // not name. A health policy decides what the system may do to each target's
    // stack, so a caller entitled to set it for one node and not another is
    // refused outright rather than half-applied.
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true, nodeCount: 2 });
    expect(seeded.nodeIds).toHaveLength(2);
    // The grant names the first target only, so the second is what the write is
    // refused over. The caller is a global viewer, so it can read the application
    // and is refused only on the deploy authority the per-target loop requires.
    scopeRolesToTarget(seeded, seeded.nodeIds[0]!, ['deployer']);

    const res = await request(app)
      .post(`/api/gitops/applications/${applicationOf(seeded.blueprintId)}/rollout/health-policy`)
      .set('Cookie', scopedCookie)
      .send({ policy: 'pause' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
    expect(GitOpsStore.getInstance().getIntentRevision(seeded.intentId)!
      .health_failure_rollback_policy_json).toBeNull();
  });

  it('needs the application-wide grant when there is no target to check', async () => {
    // The empty-set branch. Nothing is placed yet, so there is no per-target grant
    // to resolve and the write falls back to the application-wide one. A loop over
    // no targets would otherwise authorize the write on its own absence.
    //
    // The caller holds no deploy grant anywhere, so this is the refusal the branch
    // exists to produce rather than one about which targets a grant happens to
    // name. The paired case below shows the same application admitting a caller
    // who does hold that grant.
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true, nodeCount: 0 });
    expect(GitOpsStore.getInstance().listTargets(seeded.applicationId)).toEqual([]);
    const res = await request(app)
      .post(`/api/gitops/applications/${applicationOf(seeded.blueprintId)}/rollout/health-policy`)
      .set('Cookie', scopedCookie)
      .send({ policy: 'pause' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
    expect(GitOpsStore.getInstance().getIntentRevision(seeded.intentId)!
      .health_failure_rollback_policy_json).toBeNull();
  });

  it('refuses a grant naming a different node than the only target', async () => {
    // The one-target version of the same refusal, and the shape a single-node
    // rollout actually has. A grant scoped to another node is not a grant on this
    // target, whatever else it covers.
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    expect(seeded.nodeIds).toHaveLength(1);
    const otherNode = insertNode(`auth-node-elsewhere-${randomUUID().slice(0, 8)}`);
    scopeRolesToTarget(seeded, otherNode, ['deployer']);

    const res = await request(app)
      .post(`/api/gitops/applications/${applicationOf(seeded.blueprintId)}/rollout/health-policy`)
      .set('Cookie', scopedCookie)
      .send({ policy: 'pause' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
    expect(GitOpsStore.getInstance().getIntentRevision(seeded.intentId)!
      .health_failure_rollback_policy_json).toBeNull();
  });

  it('refuses a read-only grant, so seeing the policy is not authority over it', async () => {
    // The read half of the scoped persona, on its own. Read access is what lets
    // the policy control render at all, and this is the case that shows it is not
    // also the authority to set it: the same stack and node, granted only the read.
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    scopeRolesToTarget(seeded, seeded.nodeIds[0]!, ['auditor']);

    const res = await request(app)
      .post(`/api/gitops/applications/${applicationOf(seeded.blueprintId)}/rollout/health-policy`)
      .set('Cookie', scopedCookie)
      .send({ policy: 'pause' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
    expect(GitOpsStore.getInstance().getIntentRevision(seeded.intentId)!
      .health_failure_rollback_policy_json).toBeNull();
  });

  it('lets a role-based deployer through with no target to check', async () => {
    // The other half of the empty-set branch. With nothing placed there is no
    // per-target grant to resolve, and the fallback is an application-wide check
    // that names no resource at all, so only a role can satisfy it. A scoped
    // assignment cannot, which is why the case beside this one refuses one, and
    // both are the same branch seen from the two sides it has to serve.
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true, nodeCount: 0 });
    expect(GitOpsStore.getInstance().listTargets(seeded.applicationId)).toEqual([]);

    const res = await request(app)
      .post(`/api/gitops/applications/${applicationOf(seeded.blueprintId)}/rollout/health-policy`)
      .set('Cookie', deployerCookie)
      .send({ policy: 'pause' });

    expect(res.status).toBe(200);
    expect(JSON.parse(
      GitOpsStore.getInstance().getIntentRevision(seeded.intentId)!.health_failure_rollback_policy_json!,
    )).toEqual({ policy: 'pause' });
  });
});

describe('POST /api/gitops/applications/:id/placement/approve', () => {
  it('records the reviewed placement as an operator and opens a placement generation', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const preview = await buildBlueprintPreview(seeded.blueprintId);
    expect(preview).not.toBeNull();
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/placement/approve`)
      .set('Cookie', adminCookie)
      .send({ planFingerprint: preview!.planFingerprint, actions: preview!.confirmableActions });
    expect(res.status).toBe(200);
    const store = GitOpsStore.getInstance();
    const row = store.getApplication(seeded.applicationId)!;
    expect(row.placement_approval_ref).toBeTruthy();
    const approval = store.getApproval(row.placement_approval_ref!)!;
    expect(approval.kind).toBe('placement_approval');
    expect(approval.authority).toBe('operator');
    expect(approval.intent_revision_id).toBe(seeded.intentId);
    expect(store.getRolloutGeneration(row.rollout_generation_id!)?.provenance).toBe('placement_approval');
  });

  it('refuses a stale plan with a fresh preview', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const preview = await buildBlueprintPreview(seeded.blueprintId);
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/placement/approve`)
      .set('Cookie', adminCookie)
      .send({ planFingerprint: '0'.repeat(64), actions: preview!.confirmableActions });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PREVIEW_STALE');
    expect(res.body.preview.planFingerprint).toBe(preview!.planFingerprint);
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.placement_approval_ref).toBeNull();
  });

  it('refuses when the reviewed actions move', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const preview = await buildBlueprintPreview(seeded.blueprintId);
    // The fixture is a never-placed enumerable node, so the plan it reviews
    // has a place to diverge from.
    expect(preview!.confirmableActions.length).toBeGreaterThan(0);
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/placement/approve`)
      .set('Cookie', adminCookie)
      .send({ planFingerprint: preview!.planFingerprint, actions: [] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PREVIEW_STALE');
  });

  it('refuses a disabled Blueprint before writing placement authority', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    DatabaseService.getInstance().updateBlueprint(seeded.blueprintId, { enabled: false });
    const preview = await buildBlueprintPreview(seeded.blueprintId);
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/placement/approve`)
      .set('Cookie', adminCookie)
      .send({ planFingerprint: preview!.planFingerprint, actions: preview!.confirmableActions });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('BLUEPRINT_DISABLED');
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.placement_approval_ref).toBeNull();
  });

  it('refuses an Inline Blueprint application', async () => {
    const blueprint = commitBlueprintCreate({
      name: `bp-inline-${randomUUID().slice(0, 8)}`,
      description: null,
      compose_content: 'services:\n  app:\n    image: nginx\n',
      selector: { type: 'nodes', ids: [1] },
      drift_mode: 'suggest',
      classification: 'stateless',
      classification_reasons: [],
      enabled: true,
      created_by: 'tester',
    }, () => [1]);
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${blueprint.id}/placement/approve`)
      .set('Cookie', adminCookie)
      .send({ planFingerprint: 'a'.repeat(64), actions: [] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NOT_GIT_MANAGED');
  });

  it('rejects a caller without stack:deploy', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/placement/approve`)
      .set('Cookie', viewerCookie)
      .send({ planFingerprint: 'a'.repeat(64), actions: [] });
    expect(res.status).toBe(403);
  });
});

describe('POST /api/gitops/applications/:id/rollout/authorize', () => {
  it('mints an operator authorization and dispatches the accepted generation', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const transitions = GitOpsTransitions.getInstance();
    // Approve placement the same way the placement route does, then authorize.
    const preview = await buildBlueprintPreview(seeded.blueprintId);
    transitions.placementApproved({
      applicationId: seeded.applicationId,
      approvalId: `place-${randomUUID().slice(0, 8)}`,
      intentRevisionId: seeded.intentId,
      blastJson: encodeGitOpsApprovedTargetEffectJson(
        seeded.nodeIds.map(nodeId => ({ nodeId, outcome: 'place' as const })),
      ),
      requiredNodeIds: seeded.nodeIds,
      fingerprint: preview!.planFingerprint,
      actor: 'tester',
      envelope: { operationId: randomUUID(), actor: 'tester', trigger: 'manual', at: Date.now() },
      rolloutGenerationId: `rgen-${randomUUID().slice(0, 8)}`,
      candidateId: seeded.candidateId,
      authority: 'operator',
      policyProvenanceJson: null,
      provenance: 'placement_approval',
    });
    // The dispatch is exercised by its own suite; here it stands in for
    // "the rollout started" so the route result can be asserted.
    const dispatchSpy = vi
      .spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration')
      .mockResolvedValue({ status: 'dispatched' });

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/authorize`)
      .set('Cookie', adminCookie)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, dispatched: true, note: null });
    expect(dispatchSpy).toHaveBeenCalledTimes(1);

    const store = GitOpsStore.getInstance();
    const row = store.getApplication(seeded.applicationId)!;
    const approval = store.getApproval(row.rollout_authorization_ref!)!;
    expect(approval.kind).toBe('rollout_authorization');
    expect(approval.authority).toBe('operator');
    // An operator authorization names no policy, because none decided it. The
    // route is the other half of the pair: the automatic mint records the
    // configured snapshot, and this one must not claim one.
    expect(approval.policy_provenance_json).toBeNull();
    expect(store.getRolloutGeneration(row.rollout_generation_id!)?.provenance).toBe('rollout_authorization');

    const adminId = DatabaseService.getInstance().getUserByUsername('testadmin')!.id;
    const milestone = DatabaseService.getInstance().getDb().prepare(
      "SELECT kind FROM community_support_actions WHERE user_id = ? AND kind = 'gitops'",
    ).get(adminId);
    expect(milestone).toBeTruthy();
  });

  it('refuses when placement approval is missing', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const dispatchSpy = vi
      .spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration')
      .mockResolvedValue({ status: 'dispatched' });
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/authorize`)
      .set('Cookie', adminCookie)
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ROLLOUT_AUTHORIZATION_REFUSED');
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.rollout_authorization_ref).toBeNull();
  });

  it('records the authorization and reports a blocked dispatch as a note', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const transitions = GitOpsTransitions.getInstance();
    transitions.placementApproved({
      applicationId: seeded.applicationId,
      approvalId: `place-${randomUUID().slice(0, 8)}`,
      intentRevisionId: seeded.intentId,
      blastJson: encodeGitOpsApprovedTargetEffectJson(
        seeded.nodeIds.map(nodeId => ({ nodeId, outcome: 'place' as const })),
      ),
      requiredNodeIds: seeded.nodeIds,
      fingerprint: null,
      actor: 'tester',
      envelope: { operationId: randomUUID(), actor: 'tester', trigger: 'manual', at: Date.now() },
      rolloutGenerationId: `rgen-${randomUUID().slice(0, 8)}`,
      candidateId: seeded.candidateId,
      authority: 'operator',
      policyProvenanceJson: null,
      provenance: 'placement_approval',
    });
    vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration')
      .mockResolvedValue({ status: 'blocked', reason: 'Deploy to node 2 failed: registry unreachable.', holdable: true });
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/authorize`)
      .set('Cookie', adminCookie)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.dispatched).toBe(false);
    expect(res.body.note).toBe('Deploy to node 2 failed: registry unreachable.');
    const held = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(held.rollout_authorization_ref).toBeTruthy();
    // The refusal is durable: a note alone leaves the projection reading
    // `rollout_queued` with nothing to act on, so the rollout is held with the
    // reason the operator needs and Resume as the resolving verb.
    expect(held.pause_at).not.toBeNull();
    expect(held.pause_reason).toBe('Deploy to node 2 failed: registry unreachable.');
    // An existing hold is never overwritten: the first reason is the incident
    // the operator has to answer.
    holdBlockedRolloutDispatch(seeded.applicationId, { reason: 'a different reason', holdable: true });
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.pause_reason)
      .toBe('Deploy to node 2 failed: registry unreachable.');

    const adminId = DatabaseService.getInstance().getUserByUsername('testadmin')!.id;
    const milestone = DatabaseService.getInstance().getDb().prepare(
      "SELECT kind FROM community_support_actions WHERE user_id = ? AND kind = 'gitops'",
    ).get(adminId);
    expect(milestone).toBeUndefined();
  });

  it('does not hold a transient dispatch refusal such as lock contention', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const transitions = GitOpsTransitions.getInstance();
    transitions.placementApproved({
      applicationId: seeded.applicationId,
      approvalId: `place-${randomUUID().slice(0, 8)}`,
      intentRevisionId: seeded.intentId,
      blastJson: encodeGitOpsApprovedTargetEffectJson(
        seeded.nodeIds.map(nodeId => ({ nodeId, outcome: 'place' as const })),
      ),
      requiredNodeIds: seeded.nodeIds,
      fingerprint: null,
      actor: 'tester',
      envelope: { operationId: randomUUID(), actor: 'tester', trigger: 'manual', at: Date.now() },
      rolloutGenerationId: `rgen-${randomUUID().slice(0, 8)}`,
      candidateId: seeded.candidateId,
      authority: 'operator',
      policyProvenanceJson: null,
      provenance: 'placement_approval',
    });
    vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration')
      .mockResolvedValue({
        status: 'blocked',
        reason: 'Deploy to node 2 is already in progress.',
        holdable: false,
      });
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/authorize`)
      .set('Cookie', adminCookie)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.dispatched).toBe(false);
    const stored = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(stored.rollout_authorization_ref).toBeTruthy();
    // Lock contention resolves when the holder finishes; pausing here would
    // stop a healthy rollout that another dispatch is already advancing.
    expect(stored.pause_at).toBeNull();
  });

  it('does not hold a dispatch refusal that never reached an authorization', () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    holdBlockedRolloutDispatch(seeded.applicationId, { reason: 'nothing authorized yet', holdable: true });
    const app = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(app.pause_at).toBeNull();
  });

  it('refuses a disabled Blueprint before recording rollout authority', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    DatabaseService.getInstance().updateBlueprint(seeded.blueprintId, { enabled: false });
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/authorize`)
      .set('Cookie', adminCookie)
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('BLUEPRINT_DISABLED');
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.rollout_authorization_ref).toBeNull();
  });

  it('refuses a recorded placement approval the frozen set no longer matches', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const store = GitOpsStore.getInstance();
    const transitions = GitOpsTransitions.getInstance();
    const preview = await buildBlueprintPreview(seeded.blueprintId);
    transitions.placementApproved({
      applicationId: seeded.applicationId,
      approvalId: `place-${randomUUID().slice(0, 8)}`,
      intentRevisionId: seeded.intentId,
      blastJson: encodeGitOpsApprovedTargetEffectJson(
        seeded.nodeIds.map(nodeId => ({ nodeId, outcome: 'place' as const })),
      ),
      requiredNodeIds: seeded.nodeIds,
      fingerprint: preview!.planFingerprint,
      actor: 'tester',
      envelope: { operationId: randomUUID(), actor: 'tester', trigger: 'manual', at: Date.now() },
      rolloutGenerationId: `rgen-${randomUUID().slice(0, 8)}`,
      candidateId: seeded.candidateId,
      authority: 'operator',
      policyProvenanceJson: null,
      provenance: 'placement_approval',
    });
    // A frozen set the recorded blast no longer covers: the approval places a
    // node the candidate set no longer contains. Written directly, because
    // every transition that moves a candidate also clears the approval.
    const extraNodeId = insertNode(`auth-node-extra-${randomUUID().slice(0, 8)}`);
    DatabaseService.getInstance().getDb().prepare(
      'UPDATE gitops_rollout_candidates SET required_targets_json = ? WHERE id = ?',
    ).run(encodeGitOpsRequiredTargetsJson([extraNodeId]), seeded.candidateId);

    const dispatchSpy = vi
      .spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration')
      .mockResolvedValue({ status: 'dispatched' });
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/authorize`)
      .set('Cookie', adminCookie)
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ROLLOUT_AUTHORIZATION_REFUSED');
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(store.getApplication(seeded.applicationId)!.rollout_authorization_ref).toBeNull();
  });

  it('names the unresolved artifact identity when an operator-accepted generation is authorized', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });

    // The operator review chain, through the routes only: the acceptance seed
    // carries an unresolved artifact set, exactly as production does.
    const accept = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({ generationId: seeded.generationId, confirmation: confirmationFor() });
    expect(accept.status).toBe(200);
    const accepted = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(GitOpsStore.getInstance().getArtifactSet(accepted.artifact_set_id!)?.qualification).toBe('unresolved');

    const preview = await buildBlueprintPreview(seeded.blueprintId);
    const approve = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/placement/approve`)
      .set('Cookie', adminCookie)
      .send({ planFingerprint: preview!.planFingerprint, actions: preview!.confirmableActions });
    expect(approve.status).toBe(200);

    const dispatchSpy = vi
      .spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration')
      .mockResolvedValue({ status: 'dispatched' });
    const authorize = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/authorize`)
      .set('Cookie', adminCookie)
      .send({});
    expect(authorize.status).toBe(409);
    expect(authorize.body.code).toBe('ROLLOUT_AUTHORIZATION_REFUSED');
    expect(authorize.body.error).toMatch(/artifact identity/i);
    expect(authorize.body.error).not.toMatch(/registry readiness/i);
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.rollout_authorization_ref).toBeNull();
  });

  it('authorizes and dispatches once executable artifact evidence is recorded', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: false });
    await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/source/accept`)
      .set('Cookie', adminCookie)
      .send({ generationId: seeded.generationId, confirmation: confirmationFor() })
      .expect(200);
    const preview = await buildBlueprintPreview(seeded.blueprintId);
    await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/placement/approve`)
      .set('Cookie', adminCookie)
      .send({ planFingerprint: preview!.planFingerprint, actions: preview!.confirmableActions })
      .expect(200);

    // No producer resolves artifact evidence for a Git-managed Blueprint yet,
    // so this records what that producer will write: resolved evidence for the
    // accepted generation, advancing the pointer. It proves the chain
    // completes once evidence exists, and guards the refusal above from
    // over-reaching.
    const appRow = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    GitOpsTransitions.getInstance().recordArtifactEvidence({
      applicationId: seeded.applicationId,
      generationId: appRow.accepted_generation_id!,
      artifactSetId: `art-${randomUUID().slice(0, 8)}`,
      evidenceVersion: 2,
      qualification: 'exact',
      evidenceJson: encodeArtifactEvidenceJson({ kind: 'exact', identity: 'sha256:deadbeef' }),
      authoritative: 0,
      envelope: { operationId: randomUUID(), actor: 'tester', trigger: 'manual', at: Date.now() },
    });
    expect(GitOpsStore.getInstance().getApplication(seeded.applicationId)!.artifact_set_id).toBeTruthy();

    const dispatchSpy = vi
      .spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration')
      .mockResolvedValue({ status: 'dispatched' });
    const authorize = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/authorize`)
      .set('Cookie', adminCookie)
      .send({});
    expect(authorize.status).toBe(200);
    expect(authorize.body).toMatchObject({ dispatched: true, note: null });
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const authorized = GitOpsStore.getInstance().getApplication(seeded.applicationId)!;
    expect(authorized.rollout_authorization_ref).toBeTruthy();
  });

  it('rejects a caller without stack:deploy', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/authorize`)
      .set('Cookie', viewerCookie)
      .send({});
    expect(res.status).toBe(403);
  });
});

describe('POST /api/gitops/applications/:id/rollout/rollback', () => {
  /** A synthetic live authorization for the application's accepted source. */
  function insertAuthorization(applicationId: string, acceptedGenerationId: string, nodeIds: number[]): string {
    const store = GitOpsStore.getInstance();
    const app = store.getApplication(applicationId)!;
    const id = `rgen-${randomUUID().slice(0, 8)}`;
    store.insertRolloutGeneration({
      id,
      application_id: applicationId,
      intent_revision_id: app.intent_revision_id!,
      rollout_candidate_id: app.rollout_candidate_id!,
      accepted_generation_id: acceptedGenerationId,
      artifact_set_id: app.artifact_set_id,
      placement_approval_ref: app.placement_approval_ref,
      source_acceptance_ref: app.source_acceptance_ref,
      rollout_authorization_ref: `auth-${randomUUID().slice(0, 8)}`,
      required_targets_json: encodeGitOpsRequiredTargetsJson(nodeIds),
      preflight_fingerprint: null,
      preflight_evidence_json: null,
      rollout_strategy_json: '{}',
      policy_snapshot_json: null,
      provenance: 'rollout_authorization',
      supersedes_generation_id: null,
      superseded_at: null,
      withdrawn_at: null,
      operation_id: `op-${randomUUID().slice(0, 8)}`,
      actor: 'tester',
      trigger: 'manual',
      created_at: 1,
    });
    return id;
  }

  it('withdraws the latest authorization when the pointer is a placement generation', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const store = GitOpsStore.getInstance();
    const application = store.getApplication(seeded.applicationId)!;
    const authorizationId = insertAuthorization(seeded.applicationId, application.accepted_generation_id!, seeded.nodeIds);
    DatabaseService.getInstance().getDb().prepare(
      'UPDATE gitops_applications SET rollout_generation_id = ?, rollout_authorization_ref = ? WHERE id = ?',
    ).run(authorizationId, `auth-${randomUUID().slice(0, 8)}`, seeded.applicationId);

    // A system supersede moves the pointer off the authorization, and a
    // re-approval leaves it on a placement generation.
    GitOpsTransitions.getInstance().placementInvalidated({
      applicationId: seeded.applicationId,
      envelope: { operationId: randomUUID(), actor: 'system:reconciler', trigger: 'poll', at: Date.now() },
    });
    GitOpsTransitions.getInstance().placementApproved({
      applicationId: seeded.applicationId,
      approvalId: `place-${randomUUID().slice(0, 8)}`,
      intentRevisionId: application.intent_revision_id!,
      blastJson: encodeGitOpsApprovedTargetEffectJson(
        seeded.nodeIds.map((nodeId) => ({ nodeId, outcome: 'place' as const })),
      ),
      requiredNodeIds: seeded.nodeIds,
      fingerprint: null,
      actor: 'tester',
      envelope: { operationId: randomUUID(), actor: 'tester', trigger: 'manual', at: Date.now() },
      rolloutGenerationId: `rgen-${randomUUID().slice(0, 8)}`,
      candidateId: application.rollout_candidate_id!,
      authority: 'operator',
      policyProvenanceJson: null,
      provenance: 'placement_approval',
    });
    expect(store.getRolloutGeneration(store.getApplication(seeded.applicationId)!.rollout_generation_id!)!.provenance)
      .toBe('placement_approval');

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/rollback`)
      .set('Cookie', adminCookie)
      .send({ generationId: seeded.generationId, scope: { kind: 'all_changed' } });

    expect(res.status).toBe(200);
    // The withdrawal lands on the authorization the automatic policy would
    // re-mint, not on the placement pointer.
    const latest = store.latestRolloutAuthorizationForAcceptedGeneration(
      seeded.applicationId,
      application.accepted_generation_id!,
    )!;
    expect(latest.id).toBe(authorizationId);
    expect(latest.withdrawn_at).not.toBeNull();
  });

  it('reaches the restore for a fenced target after the pointer detached', async () => {
    const seeded = seedGitManagedBlueprint({ sourceAccepted: true });
    const store = GitOpsStore.getInstance();
    const application = store.getApplication(seeded.applicationId)!;
    const authorizationId = insertAuthorization(seeded.applicationId, application.accepted_generation_id!, seeded.nodeIds);
    store.upsertTarget({
      ...store.getTarget(seeded.applicationId, seeded.nodeIds[0])!,
      health_stop_reason: 'rollback_pending',
      rollout_generation_id: authorizationId,
    });
    DatabaseService.getInstance().getDb().prepare(
      'UPDATE gitops_applications SET rollout_generation_id = NULL, rollout_authorization_ref = NULL WHERE id = ?',
    ).run(seeded.applicationId);

    const res = await request(app)
      .post(`/api/gitops/applications/bp:${seeded.blueprintId}/rollout/rollback`)
      .set('Cookie', adminCookie)
      .send({ generationId: seeded.generationId, scope: { kind: 'all_changed' } });

    // The fence names the generation whose targets moved, so the route resolves
    // a target set and reaches the restore instead of ROLLBACK_UNAVAILABLE.
    expect(res.status).toBe(200);
    expect(res.body.code).toBeUndefined();
    expect(Array.isArray(res.body.results)).toBe(true);
    expect(res.body.results).toHaveLength(1);
  });
});
