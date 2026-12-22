/**
 * Generation stability of the runtime drift repair path.
 *
 * A Blueprint's Enforce mode restores the identity a target was already
 * authorized for. These tests pin that promise: the repair reads the target's
 * own acknowledged generation, never the application's newest accepted one, and
 * refuses outright when the target's rollout generation has moved on.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { directApplicationFixture } from './helpers/gitopsFixtures';
import { newGitOpsId } from '../services/gitops/directApplication';
import { emptyTargetRow, GitOpsStore } from '../services/gitops/store';
import { GitOpsTransitions } from '../services/gitops/transitions';
import {
  encodeArtifactEvidenceJson,
  encodeGitOpsRequiredTargetsJson,
  type ServiceArtifactEvidence,
} from '../services/gitops/json';
import type {
  GitOpsGenerationRow,
  GitOpsRolloutGenerationRow,
} from '../services/gitops/types';
import type { Blueprint, Node } from '../services/DatabaseService';

vi.mock('../services/gitops/artifactResolve', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/gitops/artifactResolve')>();
  return {
    ...actual,
    resolvePlatformLabelForNode: vi.fn(async () => 'linux/amd64'),
  };
});

const OLD_DIGEST = `sha256:${'a'.repeat(64)}`;
const NEW_DIGEST = `sha256:${'b'.repeat(64)}`;

let tmpDir: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let BlueprintService: typeof import('../services/BlueprintService').BlueprintService;
let counter = 0;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ BlueprintService } = await import('../services/BlueprintService'));
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
  GitOpsStore.resetForTests();
  const db = DatabaseService.getInstance().getDb();
  db.prepare('DELETE FROM blueprint_deployments').run();
  db.prepare('DELETE FROM blueprints').run();
  db.prepare("DELETE FROM nodes WHERE is_default = 0").run();
  counter += 1;
});

function registryService(platformDigest: string, serviceName = 'web'): ServiceArtifactEvidence {
  return {
    serviceName,
    authoredRef: 'nginx:latest',
    source: 'registry',
    platform: 'linux/amd64',
    indexDigest: platformDigest,
    platformDigest,
    platformVariants: [{ platform: 'linux/amd64', digest: platformDigest }],
    localDigests: null,
    buildContextFingerprint: null,
    producedImageId: null,
    failureClass: null,
    resolvedAt: 1,
  };
}

function seedBlueprint(composeDir = '/tmp/compose', type: 'local' | 'remote' = 'local'): { bp: Blueprint; node: Node } {
  counter += 1;
  const nodeId = DatabaseService.getInstance().getDb().prepare(
    `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, api_url, api_token, created_at)
     VALUES (?, ?, 'proxy', ?, 0, 'online', ?, 'tok', ?)`,
  ).run(`gen-bind-${counter}`, type, composeDir, type === 'remote' ? 'https://remote.example.com:1852' : null, Date.now()).lastInsertRowid as number;
  const bp = DatabaseService.getInstance().createBlueprint({
    name: `gen-bind-bp-${counter}`,
    description: null,
    compose_content: 'services:\n  web:\n    image: nginx:latest\n',
    selector: { type: 'nodes', ids: [nodeId] },
    drift_mode: 'enforce',
    classification: 'stateless',
    classification_reasons: [],
    enabled: true,
    created_by: 'tester',
  });
  return { bp, node: DatabaseService.getInstance().getNode(nodeId)! };
}

type SeededGeneration = { generationId: string; artifactSetId: string; compose: string };

/**
 * Insert one accepted generation with its exact artifact set and a real
 * applied materialization on disk, so a repair that reads the wrong generation
 * produces observably different compose bytes rather than an error.
 */
async function seedGeneration(
  appId: string,
  stackName: string,
  platformDigest: string,
  compose: string,
  files: Record<string, string> = {},
): Promise<SeededGeneration> {
  const store = GitOpsStore.getInstance();
  const generationId = newGitOpsId();
  const artifactSetId = newGitOpsId();
  const appliedDir = `generations/${generationId}-applied`;
  const managedRoot = path.join(
    process.env.DATA_DIR || path.join(process.cwd(), 'data'),
    'git-managed',
    String((await import('../services/NodeRegistry')).NodeRegistry.getInstance().getDefaultNodeId()),
    stackName,
  );
  const appliedAbs = path.resolve(managedRoot, appliedDir);
  await fs.mkdir(appliedAbs, { recursive: true });
  await fs.writeFile(path.join(appliedAbs, 'compose.yaml'), compose, 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(appliedAbs, rel)), { recursive: true });
    await fs.writeFile(path.join(appliedAbs, rel), content, 'utf8');
  }

  const row: GitOpsGenerationRow = {
    id: generationId,
    application_id: appId,
    commit_sha: 'a'.repeat(40),
    repo_url: 'https://github.com/example/repo.git',
    configured_ref: 'main',
    resolved_ref_kind: null,
    repo_identity_json: JSON.stringify({ host: 'github.com', pathname: '/example/repo.git' }),
    manifest_version: 1,
    candidate_dir: `generations/${generationId}`,
    applied_dir: appliedDir,
    expected_invocation_json: '{}',
    materialization_fingerprint: 'a'.repeat(64),
    validation_ok: 1,
    plan_blocked: 0,
    change_plan_fingerprint: null,
    operation_id: `op-${generationId}`,
    trigger: 'test',
    actor: null,
    previous_generation_id: null,
    redacted_limitations_json: '[]',
    portable_manifest_json: null,
    compose_inputs_json: null,
    source_policy_evidence_json: null,
    security_policy_evidence_json: null,
    support_requirements_json: null,
    compatibility_requirements_json: null,
    secret_capability_json: null,
    created_at: Date.now(),
  };
  store.insertGeneration(row);
  store.insertArtifactSet({
    id: artifactSetId,
    generation_id: generationId,
    evidence_version: 1,
    authoritative: 0,
    qualification: 'exact',
    evidence_json: encodeArtifactEvidenceJson({
      kind: 'exact',
      identity: `exact:${platformDigest}`,
      services: [registryService(platformDigest)],
    }),
    created_at: Date.now(),
  });
  return { generationId, artifactSetId, compose };
}

function seedRolloutGeneration(args: {
  appId: string;
  nodeId: number;
  generation: SeededGeneration;
  superseded: boolean;
}): string {
  const rolloutGenerationId = newGitOpsId();
  const row: GitOpsRolloutGenerationRow = {
    id: rolloutGenerationId,
    application_id: args.appId,
    intent_revision_id: newGitOpsId(),
    rollout_candidate_id: newGitOpsId(),
    accepted_generation_id: args.generation.generationId,
    artifact_set_id: args.generation.artifactSetId,
    placement_approval_ref: newGitOpsId(),
    // A generation with no policy snapshot is what one predating the policy
    // contract looks like, and this row is about which generation a target
    // may restore, so null is the honest value rather than a stand-in.
    policy_snapshot_json: null,
    source_acceptance_ref: newGitOpsId(),
    rollout_authorization_ref: newGitOpsId(),
    required_targets_json: encodeGitOpsRequiredTargetsJson([args.nodeId]),
    preflight_fingerprint: null,
    preflight_evidence_json: null,
    rollout_strategy_json: '{}',
    provenance: 'rollout_authorization',
    supersedes_generation_id: null,
    superseded_at: args.superseded ? Date.now() : null,
    withdrawn_at: null,
    operation_id: `op-${rolloutGenerationId}`,
    actor: null,
    trigger: 'test',
    created_at: Date.now(),
  };
  GitOpsStore.getInstance().insertRolloutGeneration(row);
  return rolloutGenerationId;
}

type GitManagedFixture = {
  appId: string;
  stackName: string;
  old: SeededGeneration;
  latest: SeededGeneration;
  oldRolloutGenerationId: string;
  latestRolloutGenerationId: string;
};

const OLD_COMPOSE = 'services:\n  web:\n    image: nginx@sha256:old\n';
const NEW_COMPOSE = 'services:\n  web:\n    image: nginx@sha256:new\n';

/**
 * A Git-managed Blueprint mid-rollout: the application has accepted a newer
 * generation while the target is still acknowledged against the older one.
 * That is the ordinary window between source acceptance and the rollout that
 * will advance the target, and it is the state a repair must not confuse.
 */
async function seedGitManagedMidRollout(
  bp: Blueprint,
  node: Node,
  oldFiles: Record<string, string> = {},
  oldCompose = OLD_COMPOSE,
): Promise<GitManagedFixture> {
  const store = GitOpsStore.getInstance();
  const appId = newGitOpsId();
  const stackName = `src-${appId}`;
  store.insertApplication({
    ...directApplicationFixture(appId, stackName),
    target_mode: 'blueprint',
    lifecycle_key: `blueprint:${bp.id}`,
    stack_name: null,
    configured_source_stack_name: stackName,
    blueprint_id: bp.id,
  });
  DatabaseService.getInstance().updateBlueprintContentOrigin(bp.id, 'git', appId);

  const old = await seedGeneration(appId, stackName, OLD_DIGEST, oldCompose, oldFiles);
  const oldRolloutGenerationId = seedRolloutGeneration({
    appId, nodeId: node.id, generation: old, superseded: false,
  });
  const latest = await seedGeneration(appId, stackName, NEW_DIGEST, NEW_COMPOSE);
  const latestRolloutGenerationId = seedRolloutGeneration({
    appId, nodeId: node.id, generation: latest, superseded: false,
  });

  const app = store.getApplication(appId)!;
  app.accepted_generation_id = latest.generationId;
  app.artifact_set_id = latest.artifactSetId;
  app.latest_artifact_set_id = latest.artifactSetId;
  app.rollout_generation_id = latestRolloutGenerationId;
  store.writeApplicationPointers(app);
  store.upsertTarget({
    ...emptyTargetRow(appId, node.id, Date.now()),
    desired_generation_id: old.generationId,
    applied_generation_id: old.generationId,
    deployed_generation_id: old.generationId,
    expected_artifact_set_id: old.artifactSetId,
    latest_artifact_set_id: old.artifactSetId,
    lkg_generation_id: old.generationId,
    lkg_artifact_set_id: old.artifactSetId,
    rollout_generation_id: oldRolloutGenerationId,
  });
  return { appId, stackName, old, latest, oldRolloutGenerationId, latestRolloutGenerationId };
}

describe('runtime repair reads the target\'s acknowledged generation', () => {
  it('reapplies the acknowledged generation while the target\'s rollout generation is still live', async () => {
    const { bp, node } = seedBlueprint();
    const fixture = await seedGitManagedMidRollout(bp, node);
    const store = GitOpsStore.getInstance();

    // The application has moved on; the target has not. Asserted up front so a
    // fixture that silently stopped diverging cannot make the assertion below
    // pass for the wrong reason.
    const app = store.getApplication(fixture.appId)!;
    expect(app.accepted_generation_id).toBe(fixture.latest.generationId);
    expect(store.getTarget(fixture.appId, node.id)?.desired_generation_id).toBe(fixture.old.generationId);

    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);

    expect(outcome).toEqual({ status: 'active' });
    expect(deploySpy).toHaveBeenCalledTimes(1);
    expect(
      deploySpy.mock.calls[0]?.[0]?.composeContent,
      'a repair must restore the generation the target acknowledged, not the newest accepted one',
    ).toBe(OLD_COMPOSE);
  });

  it('holds without deploying once the target\'s rollout generation is superseded', async () => {
    const { bp, node } = seedBlueprint();
    const fixture = await seedGitManagedMidRollout(bp, node);
    const store = GitOpsStore.getInstance();
    store.markRolloutGenerationSuperseded(fixture.oldRolloutGenerationId, Date.now());

    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);

    expect(outcome.status).toBe('repair_held');
    expect(outcome.holdReason).toBe('rollout_superseded');
    expect(deploySpy, 'a superseded rollout must not be repaired behind the rollout that replaced it')
      .not.toHaveBeenCalled();
  });

  it('holds rather than falling back to the application\'s newest artifact set', async () => {
    const { bp, node } = seedBlueprint();
    const fixture = await seedGitManagedMidRollout(bp, node);
    const store = GitOpsStore.getInstance();
    const target = store.getTarget(fixture.appId, node.id)!;
    // A target that has never acknowledged a generation: the state a node added
    // after the last rollout is in until the next one advances it. The store
    // forbids an artifact pointer without a desired generation, so both ack
    // pointers go together, and the application still points at the newest.
    store.upsertTarget({
      ...target,
      desired_generation_id: null,
      expected_artifact_set_id: null,
      latest_artifact_set_id: null,
    });

    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().enforceDigestRepair(bp, node);

    expect(outcome.status).toBe('repair_held');
    expect(outcome.holdReason).toBe('evidence_incomplete');
    expect(deploySpy).not.toHaveBeenCalled();
  });

  it('pins the acknowledged artifact set, not the newest one, when both are resolvable', async () => {
    const { bp, node } = seedBlueprint();
    await seedGitManagedMidRollout(bp, node);
    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().enforceDigestRepair(bp, node);

    expect(outcome).toEqual({ status: 'active' });
    expect(deploySpy.mock.calls[0]?.[0]?.digestPins).toEqual({ web: `nginx@${OLD_DIGEST}` });
  });

  it('does not hold a target whose recovery already finished', async () => {
    // `recovery_phase` keeps a terminal value for the life of the target and is
    // never reset to null, so testing the column for non-null would hold every
    // target that has ever been rolled back, permanently. Only an in-progress
    // recovery owns the target.
    const { bp, node } = seedBlueprint();
    const fixture = await seedGitManagedMidRollout(bp, node);
    const store = GitOpsStore.getInstance();
    const target = store.getTarget(fixture.appId, node.id)!;
    store.upsertTarget({ ...target, recovery_phase: 'complete' });
    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().enforceDigestRepair(bp, node);

    expect(outcome).toEqual({ status: 'active' });
    expect(deploySpy).toHaveBeenCalledTimes(1);
  });

  it('holds while a recovery failed, because an explicit deploy is withheld too', async () => {
    // A failed recovery is terminal but unresolved, and the model already
    // refuses an operator-initiated deploy on it. Auto-repair letting through
    // what the operator cannot do would be the worse of the two errors.
    const { bp, node } = seedBlueprint();
    const fixture = await seedGitManagedMidRollout(bp, node);
    const store = GitOpsStore.getInstance();
    const target = store.getTarget(fixture.appId, node.id)!;
    store.upsertTarget({
      ...target,
      recovery_phase: 'failed',
      recovery_ref: 'rb-held',
      recovery_failure_class: 'partial',
    });
    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().enforceDigestRepair(bp, node);

    expect(outcome.status).toBe('repair_held');
    expect(outcome.holdReason).toBe('recovery_bound');
    expect(deploySpy).not.toHaveBeenCalled();
  });

  it('holds while a retry is in flight over a refused target', async () => {
    // A retry over a refused target sets `restoring` and leaves the old
    // pre_mutation claim on the row. Repair must not read that claim and race
    // the restore that is moving files.
    const { bp, node } = seedBlueprint();
    const fixture = await seedGitManagedMidRollout(bp, node);
    const store = GitOpsStore.getInstance();
    const target = store.getTarget(fixture.appId, node.id)!;
    store.upsertTarget({
      ...target,
      recovery_phase: 'restoring',
      failure_stage: 'recovery',
      failure_class: 'pre_mutation',
      recovery_failure_class: 'pre_mutation',
    });
    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().enforceDigestRepair(bp, node);

    expect(outcome.status).toBe('repair_held');
    expect(outcome.holdReason).toBe('recovery_bound');
    expect(deploySpy).not.toHaveBeenCalled();
  });

  it('proceeds when a deploy failure replaced a refused recovery', async () => {
    // Driven through the real writers: a refused rollback, then a deploy
    // failure that retires the refusal and leaves the deploy failure standing.
    const { bp, node } = seedBlueprint();
    const fixture = await seedGitManagedMidRollout(bp, node);
    const store = GitOpsStore.getInstance();
    const tx = GitOpsTransitions.getInstance();
    const envelope = (operationId: string) => ({
      operationId, actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    const target = store.getTarget(fixture.appId, node.id)!;
    tx.rollbackInProgress({
      applicationId: fixture.appId,
      nodeId: node.id,
      recoveryRef: 'rb-replaced',
      recoveryGenerationId: target.recovery_generation_id ?? fixture.old.generationId,
      envelope: envelope('op-replaced-open'),
    });
    tx.rollbackPartialFailed({
      applicationId: fixture.appId,
      nodeId: node.id,
      recoveryRef: 'rb-replaced',
      failureClass: 'pre_mutation',
      envelope: envelope('op-replaced-fail'),
    });
    tx.blueprintDeployFailed({
      applicationId: fixture.appId,
      nodeId: node.id,
      failureClass: 'deploy_failed',
      envelope: envelope('op-replaced-deploy'),
    });
    const replaced = store.getTarget(fixture.appId, node.id)!;
    expect(replaced.recovery_phase).toBeNull();
    expect(replaced.recovery_failure_class).toBeNull();
    expect(replaced.failure_stage).toBe('blueprint_deploy');

    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().enforceDigestRepair(bp, node);

    expect(outcome.status).toBe('active');
    expect(deploySpy).toHaveBeenCalledTimes(1);
  });

  it('holds after a deploy failure lands beside a restore that is still moving', async () => {
    // Built through the real transitions rather than by writing the row: a
    // refusal, a retry that opens over it, then a deploy failure that must not
    // clear the restore that is running or release the hold.
    const { bp, node } = seedBlueprint();
    const fixture = await seedGitManagedMidRollout(bp, node);
    const store = GitOpsStore.getInstance();
    const tx = GitOpsTransitions.getInstance();
    const target = store.getTarget(fixture.appId, node.id)!;
    const envelope = (operationId: string) => ({
      operationId, actor: 'tester', trigger: 'manual', at: Date.now(),
    });

    tx.rollbackInProgress({
      applicationId: fixture.appId,
      nodeId: node.id,
      recoveryRef: 'rb-real-a',
      recoveryGenerationId: target.recovery_generation_id ?? fixture.old.generationId,
      envelope: envelope('op-real-a'),
    });
    tx.rollbackPartialFailed({
      applicationId: fixture.appId,
      nodeId: node.id,
      recoveryRef: 'rb-real-a',
      failureClass: 'pre_mutation',
      envelope: envelope('op-real-a-terminal'),
    });
    tx.rollbackInProgress({
      applicationId: fixture.appId,
      nodeId: node.id,
      recoveryRef: 'rb-real-b',
      recoveryGenerationId: target.recovery_generation_id ?? fixture.old.generationId,
      envelope: envelope('op-real-b'),
    });
    tx.blueprintDeployFailed({
      applicationId: fixture.appId,
      nodeId: node.id,
      failureClass: 'deploy_failed',
      envelope: envelope('op-real-deploy-fail'),
    });
    const live = store.getTarget(fixture.appId, node.id)!;
    expect(live.recovery_phase).toBe('restoring');
    expect(live.recovery_ref).toBe('rb-real-b');

    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().enforceDigestRepair(bp, node);

    expect(outcome.status).toBe('repair_held');
    expect(outcome.holdReason).toBe('recovery_bound');
    expect(deploySpy).not.toHaveBeenCalled();
  });

  it('proceeds while a recovery failed before it could move anything', async () => {
    // A refused rollback records `failed` on the target so the refusal stays
    // visible, but it moved nothing by construction and deliberately sets no
    // application hold. Auto-repair follows the same distinction.
    const { bp, node } = seedBlueprint();
    const fixture = await seedGitManagedMidRollout(bp, node);
    const store = GitOpsStore.getInstance();
    const target = store.getTarget(fixture.appId, node.id)!;
    store.upsertTarget({
      ...target,
      recovery_phase: 'failed',
      failure_class: 'pre_mutation',
      failure_stage: 'recovery',
    });
    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().enforceDigestRepair(bp, node);

    expect(outcome.status).toBe('active');
    expect(deploySpy).toHaveBeenCalledTimes(1);
  });


  it('holds while a recovery is still moving on the target', async () => {
    const { bp, node } = seedBlueprint();
    const fixture = await seedGitManagedMidRollout(bp, node);
    const store = GitOpsStore.getInstance();
    const target = store.getTarget(fixture.appId, node.id)!;
    store.upsertTarget({ ...target, recovery_phase: 'restoring' });
    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().enforceDigestRepair(bp, node);

    expect(outcome.status).toBe('repair_held');
    expect(outcome.holdReason).toBe('recovery_bound');
    expect(deploySpy, 'a repair must not fight the recovery that owns the target')
      .not.toHaveBeenCalled();
  });

  it('holds while a rollout is waiting on this target\'s health verdict', async () => {
    const { bp, node } = seedBlueprint();
    const fixture = await seedGitManagedMidRollout(bp, node);
    const store = GitOpsStore.getInstance();
    const target = store.getTarget(fixture.appId, node.id)!;
    store.upsertTarget({ ...target, pending_health_run_id: 'run-1' });
    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().enforceDigestRepair(bp, node);

    expect(outcome.status).toBe('repair_held');
    expect(outcome.holdReason).toBe('recovery_bound');
    expect(deploySpy).not.toHaveBeenCalled();
  });
});

describe('a repair never starts a stack without the environment files its generation delivers', () => {
  const ENV_COMPOSE = 'services:\n  web:\n    image: nginx@sha256:old\n    env_file: config/app.env\n';
  const ENV_FILES = { '.env': 'TAG=one\n', 'config/app.env': 'MODE=prod\n' };

  async function composeRoot(): Promise<string> {
    const dir = path.join(tmpDir, `env-repair-${counter}`);
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  async function writeStack(dir: string, stackName: string, files: Record<string, string>): Promise<void> {
    await fs.mkdir(path.join(dir, stackName), { recursive: true });
    await fs.writeFile(path.join(dir, stackName, 'compose.yaml'), ENV_COMPOSE, 'utf8');
    for (const [rel, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, stackName, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, stackName, rel), content, 'utf8');
    }
  }

  /**
   * Record the delivery a rollout of this generation made to the target: the
   * generation's declared digest and the target's matching applied digest.
   * Without this the fixture is a target acknowledged before rollouts carried
   * environment files.
   */
  async function markDelivered(appId: string, generationId: string, nodeId: number): Promise<void> {
    const store = GitOpsStore.getInstance();
    const { readAppliedDeliveryBundle, envInputsDigest, envInputRecords } = await import('../services/gitops/blueprintEnvInputs');
    const bundle = await readAppliedDeliveryBundle(store.getApplication(appId)!, store.getGeneration(generationId)!);
    const digest = envInputsDigest(envInputRecords(bundle.envInputs))!;
    store.setGenerationEnvInputsDigest(generationId, digest);
    store.upsertTarget({ ...store.getTarget(appId, nodeId)!, applied_env_inputs_digest: digest });
  }

  async function delivering(dir: string): Promise<{ bp: Blueprint; node: Node }> {
    const { bp, node } = seedBlueprint(dir);
    const fixture = await seedGitManagedMidRollout(bp, node, ENV_FILES, ENV_COMPOSE);
    await markDelivered(fixture.appId, fixture.old.generationId, node.id);
    return { bp, node };
  }

  it('repairs a target acknowledged before rollouts carried environment files as before, requiring nothing', async () => {
    // Acknowledged on a build whose rollouts never delivered env files: no
    // digest on the generation or the target. The repository holds a .env the
    // node never received, and the node runs compose alone.
    const dir = await composeRoot();
    const { bp, node } = seedBlueprint(dir);
    await seedGitManagedMidRollout(bp, node, ENV_FILES, ENV_COMPOSE);
    await fs.mkdir(path.join(dir, bp.name), { recursive: true });
    await fs.writeFile(path.join(dir, bp.name, 'compose.yaml'), ENV_COMPOSE, 'utf8');
    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);

    expect(outcome).toEqual({ status: 'active' });
    expect(deploySpy).toHaveBeenCalledTimes(1);
    expect(deploySpy.mock.calls[0]?.[0]?.requireEnvInputs).toBeUndefined();
  });

  it('requires nothing of a target that recorded no delivery, even when its generation now declares files', async () => {
    const dir = await composeRoot();
    const { bp, node } = seedBlueprint(dir);
    const fixture = await seedGitManagedMidRollout(bp, node, ENV_FILES, ENV_COMPOSE);
    await markDelivered(fixture.appId, fixture.old.generationId, node.id);
    const store = GitOpsStore.getInstance();
    store.upsertTarget({ ...store.getTarget(fixture.appId, node.id)!, applied_env_inputs_digest: null });
    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);

    expect(outcome).toEqual({ status: 'active' });
    expect(deploySpy.mock.calls[0]?.[0]?.requireEnvInputs).toBeUndefined();
  });

  it('requires nothing when the generation records no declared set, as the delivery evidence reads it', async () => {
    const dir = await composeRoot();
    const { bp, node } = seedBlueprint(dir);
    const fixture = await seedGitManagedMidRollout(bp, node, ENV_FILES, ENV_COMPOSE);
    await markDelivered(fixture.appId, fixture.old.generationId, node.id);
    DatabaseService.getInstance().getDb().prepare('UPDATE gitops_generations SET env_inputs_digest = NULL WHERE id = ?')
      .run(fixture.old.generationId);
    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);

    expect(outcome).toEqual({ status: 'active' });
    expect(deploySpy.mock.calls[0]?.[0]?.requireEnvInputs).toBeUndefined();
  });

  it('holds, without deploying, when the stack directory is gone and the repair would create it', async () => {
    const dir = await composeRoot();
    const { bp, node } = await delivering(dir);
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization');

    const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);

    expect(outcome.status).toBe('repair_held');
    expect(outcome.holdReason).toBe('env_inputs_absent');
    expect(outcome.error).toMatch(/environment file/);
    expect(deploySpy).not.toHaveBeenCalled();
  });

  it('holds, without deploying, when a delivered file was removed from the stack', async () => {
    const dir = await composeRoot();
    const { bp, node } = await delivering(dir);
    await writeStack(dir, bp.name, { '.env': 'TAG=one\n' });
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization');

    const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);

    expect(outcome.status).toBe('repair_held');
    expect(outcome.holdReason).toBe('env_inputs_absent');
    expect(deploySpy).not.toHaveBeenCalled();
  });

  it('repairs as before when the stack and its delivered files are there, and asks the apply to check them again', async () => {
    const dir = await composeRoot();
    const { bp, node } = await delivering(dir);
    await writeStack(dir, bp.name, ENV_FILES);
    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);

    expect(outcome).toEqual({ status: 'active' });
    expect(deploySpy).toHaveBeenCalledTimes(1);
    expect(deploySpy.mock.calls[0]?.[0]?.composeContent).toBe(ENV_COMPOSE);
    expect(deploySpy.mock.calls[0]?.[0]?.requireEnvInputs).toEqual(['.env', 'config/app.env']);
    expect(deploySpy.mock.calls[0]?.[0]?.envInputs).toBeUndefined();
  });

  async function remoteDelivering(capabilities: string[] | null) {
    const { bp, node } = seedBlueprint('/app/compose', 'remote');
    const remoteFixture = await seedGitManagedMidRollout(bp, node, ENV_FILES, ENV_COMPOSE);
    await markDelivered(remoteFixture.appId, remoteFixture.old.generationId, node.id);
    const { NodeRegistry } = await import('../services/NodeRegistry');
    const { OFFLINE_META } = await import('../services/CapabilityRegistry');
    vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget')
      .mockReturnValue({ apiUrl: 'https://remote.example.com:1852', apiToken: 'tok', trustedLoopback: false });
    vi.spyOn(NodeRegistry.getInstance(), 'probeRemoteMeta').mockResolvedValue(capabilities === null
      ? { kind: 'transport_failure', detail: 'timeout' }
      : { kind: 'ok', meta: { ...OFFLINE_META, online: true, capabilities } });
    const axios = (await import('axios')).default;
    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    return { bp, node, axios, deploySpy };
  }

  it('repairs a remote target through the node\'s own apply route, over a proxy and a Pilot hop, once its files are there', async () => {
    // The hub's requests are answered by the real routes, so the marker the hub
    // builds is judged by the guard the node applies to it. Only the Compose
    // run is stubbed.
    const { app } = await import('../index');
    const { ComposeService } = await import('../services/ComposeService');
    const { getActiveCapabilities, OFFLINE_META } = await import('../services/CapabilityRegistry');
    const { NodeRegistry } = await import('../services/NodeRegistry');
    const axios = (await import('axios')).default;
    const composeDir = process.env.COMPOSE_DIR as string;
    // A Pilot target has no token on the hub: the agent signs the request with
    // its own node credential when it hands it to the node over loopback.
    const token = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });
    const hops: Record<string, import('../services/NodeRegistry').ProxyTarget> = {
      proxy: { apiUrl: 'https://remote.example.com:1852', apiToken: token, trustedLoopback: false },
      pilot: { apiUrl: 'http://127.0.0.1:45999', apiToken: '', trustedLoopback: true },
    };
    for (const [hop, target] of Object.entries(hops)) {
      const { bp, node } = seedBlueprint(composeDir, 'remote');
      const fixture = await seedGitManagedMidRollout(bp, node, ENV_FILES, ENV_COMPOSE);
      await markDelivered(fixture.appId, fixture.old.generationId, node.id);
      await writeStack(composeDir, bp.name, {
        '.env': ENV_FILES['.env'],
        '.blueprint.json': JSON.stringify({ blueprintId: bp.id, revision: bp.revision, lastApplied: 1, applicationId: fixture.appId }),
      });
      const local = (url: string): string => url.replace(target.apiUrl, '');
      vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget').mockReturnValue(target);
      vi.spyOn(NodeRegistry.getInstance(), 'probeRemoteMeta')
        .mockResolvedValue({ kind: 'ok', meta: { ...OFFLINE_META, online: true, capabilities: [...getActiveCapabilities()] } });
      vi.spyOn(axios, 'get').mockImplementation(async (url: string) => {
        const res = await request(app).get(local(url)).set('Authorization', `Bearer ${token}`);
        return { status: res.status, data: res.body };
      });
      vi.spyOn(axios, 'post').mockImplementation(async (url: string, body: unknown) => {
        const res = await request(app).post(local(url)).set('Authorization', `Bearer ${token}`).send(body as object);
        return { status: res.status, data: res.body };
      });
      const composeRun = vi.spyOn(ComposeService.prototype, 'deployStack')
        .mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });

      const held = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);
      expect(held.holdReason, hop).toBe('env_inputs_absent');
      expect(composeRun, hop).not.toHaveBeenCalled();

      // Putting the file back is the way out the hold names.
      await writeStack(composeDir, bp.name, ENV_FILES);
      const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);
      expect(outcome, hop).toEqual({ status: 'active' });
      expect(composeRun, hop).toHaveBeenCalledTimes(1);
      const marker = JSON.parse(await fs.readFile(path.join(composeDir, bp.name, '.blueprint.json'), 'utf8'));
      expect(marker, hop).toMatchObject({ applicationId: fixture.appId, generationId: fixture.old.generationId });
      vi.restoreAllMocks();
    }
  });

  it('asks a remote node which delivered file is not a regular file, by path only, and holds on one', async () => {
    const { bp, node, axios, deploySpy } = await remoteDelivering(['blueprint-repair-env-check-v1']);
    const asked: Array<[string, unknown]> = [];
    const post = vi.spyOn(axios, 'post').mockImplementation(async (url: string, body: unknown) => {
      asked.push([url, body]);
      return { status: 200, data: { contractVersion: 1, missing: { path: 'config/app.env', state: 'not_regular' } } };
    });
    const held = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);
    expect(held.status).toBe('repair_held');
    expect(held.holdReason).toBe('env_inputs_absent');
    expect(asked).toEqual([[
      'https://remote.example.com:1852/api/blueprints/env-inputs-presence',
      { stackName: bp.name, paths: ['.env', 'config/app.env'] },
    ]]);
    expect(deploySpy).not.toHaveBeenCalled();

    post.mockImplementation(async () => ({ status: 200, data: { contractVersion: 1, missing: null } }));
    const repaired = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);
    expect(repaired).toEqual({ status: 'active' });
    expect(deploySpy.mock.calls[0]?.[0]?.requireEnvInputs).toEqual(['.env', 'config/app.env']);
  });

  it('asks about a long list in batches the node accepts', async () => {
    const { bp, node, axios, deploySpy } = await remoteDelivering(['blueprint-repair-env-check-v1']);
    const { ENV_INPUT_PRESENCE_BATCH } = await import('../services/gitops/blueprintEnvInputs');
    const all = Array.from({ length: ENV_INPUT_PRESENCE_BATCH + 44 }, (_, i) => `conf/f${i}.env`);
    vi.spyOn(await import('../services/gitops/blueprintEnvInputs'), 'deliveredEnvInputPaths').mockResolvedValue(all);
    const sizes: number[] = [];
    vi.spyOn(axios, 'post').mockImplementation(async (_url: string, body: unknown) => {
      sizes.push((body as { paths: string[] }).paths.length);
      return { status: 200, data: { contractVersion: 1, missing: null } };
    });

    const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);

    expect(outcome).toEqual({ status: 'active' });
    expect(sizes).toEqual([ENV_INPUT_PRESENCE_BATCH, 44]);
    expect(deploySpy.mock.calls[0]?.[0]?.requireEnvInputs).toHaveLength(ENV_INPUT_PRESENCE_BATCH + 44);
  });

  it('never reads a 404 or an answer that is not the check\'s own as a missing file', async () => {
    const { bp, node, axios, deploySpy } = await remoteDelivering(['blueprint-repair-env-check-v1']);
    const post = vi.spyOn(axios, 'post');
    for (const answer of [
      { status: 404, data: { error: 'File not found', code: 'NOT_FOUND' } },
      { status: 404, data: '<html>gateway</html>' },
      { status: 503, data: { error: 'busy' } },
      { status: 200, data: { files: [] } },
    ]) {
      post.mockResolvedValue(answer);
      const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);
      expect(outcome.status, JSON.stringify(answer)).toBe('failed');
      expect(outcome.error).toMatch(/Could not confirm/);
    }
    expect(deploySpy).not.toHaveBeenCalled();
  });

  it('holds when the node cannot check or recheck the files, and fails when its version cannot be read', async () => {
    const older = await remoteDelivering(['blueprint-env-inputs-v1']);
    const post = vi.spyOn(older.axios, 'post');
    const held = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(older.bp, older.node);
    expect(held.status).toBe('repair_held');
    expect(held.holdReason).toBe('env_inputs_unverifiable');
    expect(held.error).toMatch(/Upgrade the node/);
    expect(post).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    const unreachable = await remoteDelivering(null);
    // Were the version not checked first, this answer would let the repair through.
    vi.spyOn(unreachable.axios, 'post').mockResolvedValue({ status: 200, data: { contractVersion: 1, missing: null } });
    const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(unreachable.bp, unreachable.node);
    expect(outcome.status).toBe('failed');
    expect(unreachable.deploySpy).not.toHaveBeenCalled();
  });

  it('holds on a delivered file that became a directory or a link, as a node would', async () => {
    for (const replace of ['directory', 'link'] as const) {
      const dir = await composeRoot();
      const { bp, node } = await delivering(dir);
      await writeStack(dir, bp.name, { '.env': 'TAG=one\n' });
      const target = path.join(dir, bp.name, 'config/app.env');
      if (replace === 'directory') await fs.mkdir(target, { recursive: true });
      else {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(path.join(dir, bp.name, 'config/real.env'), 'MODE=prod\n');
        await fs.symlink(path.join(dir, bp.name, 'config/real.env'), target);
      }
      const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization');

      const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);

      expect(outcome.status, replace).toBe('repair_held');
      expect(outcome.holdReason, replace).toBe('env_inputs_absent');
      expect(deploySpy, replace).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  });

  it('holds, rather than failing, when the files go between the hub check and the stack lease', async () => {
    const dir = await composeRoot();
    const { bp, node } = await delivering(dir);
    await writeStack(dir, bp.name, {
      '.blueprint.json': JSON.stringify({ blueprintId: bp.id, revision: bp.revision, lastApplied: 1, applicationId: 'x' }),
    });
    const service = BlueprintService.getInstance();

    // The hub check is skipped by calling the deploy directly, as if the file
    // went in the window after it passed.
    const outcome = await service.deployAuthorizedMaterialization({
      blueprint: bp,
      node,
      composeContent: ENV_COMPOSE,
      marker: { blueprintId: bp.id, revision: bp.revision, lastApplied: Date.now(), applicationId: 'x' },
      auditPath: `/api/blueprints/${bp.id}/enforce-reapply`,
      requireEnvInputs: ['.env', 'config/app.env'],
    });

    expect(outcome.status).toBe('repair_held');
    expect(outcome.holdReason).toBe('env_inputs_absent');
    expect(DatabaseService.getInstance().getDeployment(bp.id, node.id)?.status).toBe('drifted');
    // The started operation ends as refused with the workload intact, not as
    // a live deploy and not as one that changed anything.
    const target = GitOpsStore.getInstance().getTarget(GitOpsStore.getInstance().getLiveBlueprintApplication(bp.id)!.id, node.id)!;
    expect(target.active_operation_stage).toBeNull();
    expect(target.failure_class).toBe('env_inputs_absent');
    expect(await fs.readFile(path.join(dir, bp.name, 'compose.yaml'), 'utf8')).toBe(ENV_COMPOSE);
  });

  it('checks nothing for a generation that recorded it delivers no environment files', async () => {
    const dir = await composeRoot();
    const { bp, node } = seedBlueprint(dir);
    const fixture = await seedGitManagedMidRollout(bp, node, ENV_FILES, ENV_COMPOSE);
    await markDelivered(fixture.appId, fixture.old.generationId, node.id);
    const { NO_ENV_INPUTS } = await import('../services/gitops/envInputEvidence');
    GitOpsStore.getInstance().setGenerationEnvInputsDigest(fixture.old.generationId, NO_ENV_INPUTS);
    const deploySpy = vi
      .spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const outcome = await BlueprintService.getInstance().reapplyAuthorizedMaterialization(bp, node);

    expect(outcome).toEqual({ status: 'active' });
    expect(deploySpy.mock.calls[0]?.[0]?.requireEnvInputs).toBeUndefined();
  });
});

describe('the held repair reason for environment files', () => {
  it('names the two ways back: the file on the node, or a new commit once the stack folder is gone', async () => {
    // A new commit alone does not redeliver while the folder is there: its
    // rollout cannot record the stack's current state without the file.
    const { describeRuntimeRepairHold } = await import('../services/gitops/runtimeRepairBinding');
    expect(describeRuntimeRepairHold('env_inputs_absent')).toMatch(/Restore the files on the node; or remove the stack folder there, with anything else in it, and push a new commit to the source, whose rollout writes the folder and its files again$/);
  });
});
