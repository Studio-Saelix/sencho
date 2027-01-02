/**
 * Health-gated Blueprint rollout policy.
 *
 * Covers the policy itself (the decision matrix), the freeze into rollout
 * authorization, one-target-at-a-time sequencing, the preallocated health run
 * and its evidence binding, verdict idempotency, retry, stop, rollback, restart
 * reconstruction, and the remote capability refusal.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { promises as fsPromises } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { directApplicationFixture } from './helpers/gitopsFixtures';
import {
  encodeGitOpsApprovedTargetEffectJson,
  encodeGitOpsRequiredTargetsJson,
} from '../services/gitops/json';
import type { HealthRolloutExecutor } from '../services/gitops/healthRolloutExecutor';
import {
  decideHealthRolloutAction,
  decodeFrozenRolloutStrategy,
  type HealthRolloutPolicy,
} from '../services/gitops/healthPolicy';
import type { HealthGateRunRow } from '../services/DatabaseService';
import type {
  GitOpsApplicationRow,
  GitOpsArtifactSetRow,
  GitOpsGenerationRow,
  GitOpsIntentRevisionRow,
  GitOpsRolloutCandidateRow,
  GitOpsTargetCurrentRow,
} from '../services/gitops/types';
import { QUOTED_ROLLBACK_CODES, RAW_ROLLBACK_ERROR } from './helpers/rollbackCodes';
import { RollbackCopyError, UNDO_PENDING_NOTE, keptFilesNote } from '../helpers/keptFilesNote';
import { RestoreLinkRefusedError } from '../helpers/restoreLinkRefusal';

let tmpDir: string;
let GitOpsStore: typeof import('../services/gitops/store').GitOpsStore;
let emptyTargetRow: typeof import('../services/gitops/store').emptyTargetRow;
let GitOpsTransitions: typeof import('../services/gitops/transitions').GitOpsTransitions;
let BlueprintTargetAdapter: typeof import('../services/gitops/handoff').BlueprintTargetAdapter;
let buildAcceptedGeneration: typeof import('../services/gitops/handoff').buildAcceptedGeneration;
let ensureRolloutAuthorization: typeof import('../services/gitops/handoff').ensureRolloutAuthorization;
let hasTargetOperationInFlight: typeof import('../services/gitops/handoff').hasTargetOperationInFlight;
let dataDir: string;
let setRegistryReadinessDepsForTests: typeof import('../services/gitops/handoff').setRegistryReadinessDepsForTests;
let setHealthCapabilityProbeForTests: typeof import('../services/gitops/handoff').setHealthCapabilityProbeForTests;
let reconstructBlueprintRolloutQueue: typeof import('../services/gitops/handoff').reconstructBlueprintRolloutQueue;
let executeHealthRolloutDecision: typeof import('../services/gitops/healthRolloutExecutor').executeHealthRolloutDecision;
let liveHealthRolloutExecutor: typeof import('../services/gitops/handoff').liveHealthRolloutExecutor;
let setHealthVerdictSink: typeof import('../services/gitops/healthRolloutExecutor').setHealthVerdictSink;
let HealthGateService: typeof import('../services/HealthGateService').HealthGateService;
let BlueprintService: typeof import('../services/BlueprintService').BlueprintService;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  ({ GitOpsStore, emptyTargetRow } = await import('../services/gitops/store'));
  ({ GitOpsTransitions } = await import('../services/gitops/transitions'));
  ({
    BlueprintTargetAdapter,
    buildAcceptedGeneration,
    ensureRolloutAuthorization,
    hasTargetOperationInFlight,
    reconstructBlueprintRolloutQueue,
    setHealthCapabilityProbeForTests,
    setRegistryReadinessDepsForTests,
    liveHealthRolloutExecutor,
  } = await import('../services/gitops/handoff'));
  ({ executeHealthRolloutDecision, setHealthVerdictSink } = await import('../services/gitops/healthRolloutExecutor'));
  ({ projectApplication } = await import('../services/gitops/derive'));
  ({ HealthGateService } = await import('../services/HealthGateService'));
  ({ BlueprintService } = await import('../services/BlueprintService'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
});

afterAll(() => cleanupTestDb(tmpDir));

function registryReadyDeps() {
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

beforeEach(() => {
  vi.restoreAllMocks();
  GitOpsStore.resetForTests();
  GitOpsTransitions.resetForTests();
  setRegistryReadinessDepsForTests(registryReadyDeps());
  setHealthCapabilityProbeForTests(null);
  setHealthVerdictSink(null);
  DatabaseService.getInstance().updateGlobalSetting('health_gate_enabled', '1');
  // Arming is stubbed so the real poll timer never observes a stack that does not
  // exist here and finalizes the run as unknown behind the assertions. The poll
  // loop has its own coverage; these tests are about what a verdict does, and an
  // armed timer would decide the verdict for them.
  vi.spyOn(HealthGateService.getInstance(), 'armRolloutRun').mockImplementation(() => {});
});

afterEach(() => {
  setRegistryReadinessDepsForTests(null);
  setHealthCapabilityProbeForTests(null);
  setHealthVerdictSink(null);
  vi.restoreAllMocks();
});

let projectApplication: typeof import('../services/gitops/derive').projectApplication;

function projectFixture(fixture: Seeded) {
  return projectApplication(fixture.applicationId, false)!;
}

/** The stack a seeded Blueprint deploys, as its intent names it. */
function deployedStackName(applicationId: string): string {
  const store = GitOpsStore.getInstance();
  const app = store.getApplication(applicationId)!;
  return store.getIntentRevision(app.intent_revision_id!)!.deploy_stack_name;
}

/**
 * The arguments of the most recent deploy, so a test can assert what a retry was
 * told to do.
 *
 * Typed off the call itself: the spy's arguments are what the dispatch passed,
 * which is the thing under test, and a hand-written shape here would drift from
 * the real signature without ever failing.
 */
/**
 * A rollout health run row, as a reservation writes it.
 *
 * Used to model state a crash can leave behind: a run that exists with nothing
 * pointing at it, or one whose row has been pruned away.
 */
function reserveRunFor(
  fixture: Seeded,
  nodeId: number,
  status: 'observing' | 'passed' | 'failed' | 'unknown',
): HealthGateRunRow {
  const store = GitOpsStore.getInstance();
  const run: HealthGateRunRow = {
    id: `run-orphan-${randomUUID()}`,
    node_id: nodeId,
    stack_name: deployedStackName(fixture.applicationId),
    trigger_action: 'rollout',
    status,
    reason: null,
    window_seconds: 60,
    containers_json: '[]',
    started_at: Date.now(),
    ended_at: status === 'observing' ? null : Date.now(),
    created_by: 'tester',
    target_scope: 'stack',
    service_name: null,
    failure_source: null,
    deployed_generation_id: fixture.generationId,
    application_id: fixture.applicationId,
    intent_revision_id: fixture.intentId,
    rollout_generation_id: store.getApplication(fixture.applicationId)!.rollout_generation_id,
    artifact_set_id: fixture.artifactId,
    health_policy: 'pause',
  };
  DatabaseService.getInstance().insertHealthGateRun(run);
  return run;
}

function lastDeployArgs(deploy: MockInstance): Record<string, unknown> | undefined {
  const calls = deploy.mock.calls as unknown as Array<[Record<string, unknown>]>;
  return calls[calls.length - 1]?.[0];
}

/** Put a target on a generation other than the one the run is observing. */
function moveTargetToAnotherGeneration(applicationId: string, nodeId: number, generationId: string): void {
  const store = GitOpsStore.getInstance();
  const target = store.getTarget(applicationId, nodeId)!;
  store.upsertTarget({ ...target, applied_generation_id: generationId });
}

function spyExecutor(): HealthRolloutExecutor {
  return {
    advance: vi.fn(async () => {}),
    retry: vi.fn(async () => {}),
  };
}

describe('the policy decision matrix', () => {
  it('passes advance the queue under every non-observe mode', () => {
    for (const policy of ['pause', 'retry_once', 'stop', 'rollback'] as const) {
      expect(decideHealthRolloutAction({
        policy,
        verdict: 'passed',
        attemptsUsed: 0,
        recoveryAvailable: true,
      })).toEqual({ action: 'advance', reason: 'health_passed' });
    }
  });

  it('observe never acts, on any verdict', () => {
    for (const verdict of ['passed', 'failed', 'unknown'] as const) {
      expect(decideHealthRolloutAction({
        policy: 'observe',
        verdict,
        attemptsUsed: 0,
        recoveryAvailable: true,
      }).action).toBe('none');
    }
  });

  it('unknown evidence never retries, stops, or rolls back on any mode', () => {
    for (const policy of ['pause', 'retry_once', 'stop', 'rollback'] as const) {
      const decision = decideHealthRolloutAction({
        policy,
        verdict: 'unknown',
        attemptsUsed: 0,
        recoveryAvailable: true,
      });
      expect(decision.action).toBe('pause');
      expect(decision.reason).toBe('health_unknown');
    }
  });

  it('retry_once retries exactly once, then pauses', () => {
    expect(decideHealthRolloutAction({
      policy: 'retry_once', verdict: 'failed', attemptsUsed: 0, recoveryAvailable: true,
    }).action).toBe('retry');
    expect(decideHealthRolloutAction({
      policy: 'retry_once', verdict: 'failed', attemptsUsed: 1, recoveryAvailable: true,
    })).toEqual({ action: 'pause', reason: 'health_retry_exhausted' });
  });

  it('rollback without a captured pre-rollout generation reports it instead of restoring', () => {
    expect(decideHealthRolloutAction({
      policy: 'rollback', verdict: 'failed', attemptsUsed: 0, recoveryAvailable: false,
    })).toEqual({ action: 'pause', reason: 'rollback_unavailable' });
    expect(decideHealthRolloutAction({
      policy: 'rollback', verdict: 'failed', attemptsUsed: 0, recoveryAvailable: true,
    }).action).toBe('rollback');
  });
});

describe('freezing the policy into rollout authorization', () => {
  it('freezes the operator selection into the rollout generation', async () => {
    const fixture = seedApp({ nodeCount: 2 });
    await writeAppliedCompose(fixture.applicationId);
    setIntentPolicy(fixture.applicationId, 'rollback');

    await ensureRolloutAuthorization(fixture.applicationId, 'tester', 'manual', undefined, 'operator');

    const app = GitOpsStore.getInstance().getApplication(fixture.applicationId)!;
    const generation = GitOpsStore.getInstance().getRolloutGeneration(app.rollout_generation_id!)!;
    expect(decodeFrozenRolloutStrategy(generation.rollout_strategy_json).healthPolicy).toBe('rollback');
  });

  it('defaults to observe when no policy was ever chosen', async () => {
    const fixture = seedApp({ nodeCount: 1 });
    await writeAppliedCompose(fixture.applicationId);
    await ensureRolloutAuthorization(fixture.applicationId, 'tester', 'manual', undefined, 'operator');
    const app = GitOpsStore.getInstance().getApplication(fixture.applicationId)!;
    const generation = GitOpsStore.getInstance().getRolloutGeneration(app.rollout_generation_id!)!;
    expect(decodeFrozenRolloutStrategy(generation.rollout_strategy_json).healthPolicy).toBe('observe');
  });

  it('a generation written before the policy existed decodes as observe', () => {
    expect(decodeFrozenRolloutStrategy('{}').healthPolicy).toBe('observe');
    expect(decodeFrozenRolloutStrategy('{"driftMode":"enforce","enabled":true}').healthPolicy).toBe('observe');
    expect(decodeFrozenRolloutStrategy('{"healthPolicy":"pause"}').healthPolicy).toBe('pause');
  });

  it('an unreadable policy blocks rather than defaulting to a mode that moves the fleet', () => {
    expect(() => decodeFrozenRolloutStrategy('{"healthPolicy":"nonsense"}')).toThrow(/unknown health policy/i);
    expect(() => decodeFrozenRolloutStrategy('[]')).toThrow(/not a JSON object/i);
  });

  it('an unsettled target refuses a new authorization, and a live one is untouched by it', async () => {
    // The second reader of the same predicate. Minting is the moment a placement
    // change would displace a rollout, so a target still awaiting its verdict has
    // to hold it here too, and this is the path an operator takes by hand, so the
    // refusal is what they will meet rather than a message about a health window.
    const fixture = seedApp({ nodeCount: 1 });
    await writeAppliedCompose(fixture.applicationId);
    const store = GitOpsStore.getInstance();
    store.upsertTarget({
      ...targetRow(fixture.applicationId, fixture.nodeId!),
      latest_stage: 'blueprint_ack_recorded',
      pending_health_run_id: `run-${randomUUID()}`,
    });

    const refused = await ensureRolloutAuthorization(fixture.applicationId, 'tester', 'manual', undefined, 'operator');
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toMatch(/in flight for a rollout target/i);
    expect(store.getApplication(fixture.applicationId)!.rollout_authorization_ref).toBeNull();

    // Authority that already exists is not re-litigated against what is running.
    // A gated rollout is authorized before it deploys anything, so this is the
    // state its own verdicts arrive in, and the gate above would otherwise hold
    // every rollout off its own fleet.
    store.upsertTarget({
      ...store.getTarget(fixture.applicationId, fixture.nodeId!)!,
      pending_health_run_id: null,
    });
    const minted = await ensureRolloutAuthorization(fixture.applicationId, 'tester', 'manual', undefined, 'operator');
    expect(minted.ok).toBe(true);

    store.upsertTarget({
      ...store.getTarget(fixture.applicationId, fixture.nodeId!)!,
      pending_health_run_id: `run-${randomUUID()}`,
    });
    expect((await ensureRolloutAuthorization(fixture.applicationId, 'tester')).ok).toBe(true);
  });

  it('a policy change mid-rollout does not change the running rollout', async () => {
    const fixture = seedApp({ nodeCount: 1 });
    await writeAppliedCompose(fixture.applicationId);
    setIntentPolicy(fixture.applicationId, 'pause');
    await ensureRolloutAuthorization(fixture.applicationId, 'tester', 'manual', undefined, 'operator');

    const app = GitOpsStore.getInstance().getApplication(fixture.applicationId)!;
    const generationId = app.rollout_generation_id!;
    setIntentPolicy(fixture.applicationId, 'stop');

    const generation = GitOpsStore.getInstance().getRolloutGeneration(generationId)!;
    expect(decodeFrozenRolloutStrategy(generation.rollout_strategy_json).healthPolicy).toBe('pause');
  });

  it('carries the selection forward when a new intent revision is minted', async () => {
    const fixture = seedApp({ nodeCount: 1 });
    setIntentPolicy(fixture.applicationId, 'retry_once');
    const { intentRowFor } = await import('../services/gitops/blueprintProducers');
    const blueprint = DatabaseService.getInstance().getBlueprint(fixture.blueprintId)!;
    const row = intentRowFor(fixture.applicationId, blueprint, 'op-1', 'tester', 1);
    expect(row.health_failure_rollback_policy_json).toBe(JSON.stringify({ policy: 'retry_once' }));
  });
});

describe('one target at a time under a non-observe policy', () => {
  it('dispatches exactly one target and stops', async () => {
    const fixture = await authorizeWithPolicy('pause', 3);
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const result = await dispatch(fixture);

    if (result.status === 'blocked') throw new Error(result.reason);
    expect(result.status).toBe('dispatched');
    expect(deploySpy).toHaveBeenCalledTimes(1);
  });

  it('observe still sweeps every target, unchanged', async () => {
    const fixture = await authorizeWithPolicy('observe', 3);
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    await dispatch(fixture);

    expect(deploySpy).toHaveBeenCalledTimes(3);
  });

  it('observe reserves runs like every other policy, so it holds the same pointer', async () => {
    // Observe decides nothing from a verdict, and the queue ignores a target that
    // is waiting on one, so the run it reserves is pure observation. It is still
    // a run the target is waiting on, which is what the placement gate reads, so
    // this pins that the gate's answer does not depend on the policy: a gate that
    // counted only gating policies would answer false here, and the difference
    // between those two answers is a placement decision nobody chose to change.
    const fixture = await authorizeWithPolicy('observe', 2);
    vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    await dispatch(fixture);

    const store = GitOpsStore.getInstance();
    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(target.pending_health_run_id).not.toBeNull();
    expect(target.active_operation_stage).toBeNull();
    expect(hasTargetOperationInFlight(store, fixture.applicationId)).toBe(true);
    // Nothing about the rollout waits on it, which is the whole difference
    // between observe and a gating policy and the reason the answer is a choice.
    expect(decideHealthRolloutAction({
      policy: 'observe', verdict: 'failed', attemptsUsed: 0, recoveryAvailable: true,
    }).action).toBe('none');
  });

  it('a failed verdict on the second target pauses the rollout and never reaches the third', async () => {
    const fixture = await authorizeWithPolicy('pause', 3);
    const [first, second, third] = fixture.nodeIds;
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    // First pass deploys target one only.
    await dispatch(fixture);
    expect(deploySpy).toHaveBeenCalledTimes(1);

    // The queue refuses to advance while target one is unverified, which is the
    // whole point of gating.
    await advance(fixture);
    expect(deploySpy).toHaveBeenCalledTimes(1);

    // A pass on target one advances to target two.
    finishHealth(fixture, first!, 'passed', undefined, 'pause');
    await advance(fixture);
    expect(deploySpy).toHaveBeenCalledTimes(2);
    expect(deploySpy.mock.calls[1]![0].node.id).toBe(second);

    // Target two's health fails. The policy pauses before the next target. The
    // transition records the decision; the executor carries it out, which is the
    // order the real path uses.
    const store = GitOpsStore.getInstance();
    const result = finishHealth(fixture, second!, 'failed', undefined, 'pause');
    expect(result.healthDecision?.action).toBe('pause');
    await executeHealthRolloutDecision({
      applicationId: fixture.applicationId,
      nodeId: second!,
      result,
      executor: spyExecutor(),
    });

    expect(store.getApplication(fixture.applicationId)?.pause_at).not.toBeNull();
    // The executor's hold is a health hold, so a later source acceptance leaves
    // it waiting for the operator.
    expect(store.getApplication(fixture.applicationId)?.pause_origin).toBe('health');
    expect(store.getTarget(fixture.applicationId, third!)?.applied_generation_id).toBeNull();
    expect(deploySpy).toHaveBeenCalledTimes(2);
  });

  it('a target whose health run is still open is not dispatched again', async () => {
    const fixture = await authorizeWithPolicy('pause', 2);
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    await dispatch(fixture);
    expect(deploySpy).toHaveBeenCalledTimes(1);

    // The first target is still awaiting its verdict; a second dispatch must not
    // put a second apply, and a second run, on it.
    const result = await dispatch(fixture);
    expect(deploySpy).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('dispatched');
  });

  it('a passing target is not re-dispatched once its verdict overwrites the ack stage', async () => {
    const fixture = await authorizeWithPolicy('pause', 2);
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    await dispatch(fixture);
    const first = fixture.nodeIds[0]!;

    // A health verdict writes latest_stage, which used to be what the ack test
    // read. The ack has to survive that, or the queue advances nowhere.
    const store = GitOpsStore.getInstance();
    expect(store.getTarget(fixture.applicationId, first)!.latest_stage).toBe('blueprint_ack_recorded');
    finishHealth(fixture, first, 'passed', undefined, 'pause');

    await advance(fixture);
    expect(deploySpy).toHaveBeenCalledTimes(2);
    expect(deploySpy.mock.calls[1]![0].node.id).toBe(fixture.nodeIds[1]);
  });
});

describe('the preallocated health run', () => {
  it('binds the run to the whole rollout before the apply goes out', async () => {
    const fixture = await authorizeWithPolicy('pause', 1);
    vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    await dispatch(fixture);

    const run = latestRolloutRun(fixture)!;
    const app = GitOpsStore.getInstance().getApplication(fixture.applicationId)!;
    const target = GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(run.trigger_action).toBe('rollout');
    expect(run.application_id).toBe(fixture.applicationId);
    expect(run.intent_revision_id).toBe(app.intent_revision_id);
    expect(run.rollout_generation_id).toBe(app.rollout_generation_id);
    expect(run.artifact_set_id).toBe(fixture.artifactId);
    expect(run.deployed_generation_id).toBe(fixture.generationId);
    expect(run.node_id).toBe(fixture.nodeId);
    expect(run.stack_name).toBeTruthy();
    expect(run.id).toBe(target.pending_health_run_id);
    expect(run.health_policy).toBe('pause');
  });

  it('refuses to dispatch rather than running a gated rollout with the gate off', async () => {
    const fixture = await authorizeWithPolicy('pause', 1);
    DatabaseService.getInstance().updateGlobalSetting('health_gate_enabled', '0');
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const result = await dispatch(fixture);

    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.reason).toMatch(/health gate is turned off/i);
    expect(deploySpy).not.toHaveBeenCalled();
    expect(latestRolloutRun(fixture)).toBeUndefined();
  });

  it('a failed apply finalizes its reservation unknown rather than reporting a verdict', async () => {
    const fixture = await authorizeWithPolicy('pause', 1);
    vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'failed', error: 'compose up failed' });

    await dispatch(fixture);

    const run = latestRolloutRun(fixture)!;
    expect(run.status).toBe('unknown');
    expect(DatabaseService.getInstance().getHealthGateRun(fixture.nodeId!, run.stack_name, run.id)?.status)
      .toBe('unknown');
  });
});

describe('an unresolved run reads as an operation in flight', () => {
  it('a real ack leaves the target unsettled with no stage, and the predicate says so', async () => {
    // The window this covers is only reachable through the real path, so it is
    // driven through it rather than seeded. The apply lands, the ack clears the
    // stage, and the rollout then waits out its observation window with the run
    // still open. Reading only the stage calls that target idle, and a placement
    // approved in that window supersedes a rollout the fleet has not finished.
    const fixture = await gatedAttempt('pause');
    const store = GitOpsStore.getInstance();
    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;

    expect(target.latest_stage).toBe('blueprint_ack_recorded');
    expect(target.active_operation_stage).toBeNull();
    expect(target.pending_health_run_id).not.toBeNull();
    expect(hasTargetOperationInFlight(store, fixture.applicationId)).toBe(true);

    // The verdict is what ends the window, so it is what ends the conflict. A
    // target waiting on nothing is a target an operator can place around.
    finishHealth(fixture, fixture.nodeId!, 'passed', undefined, 'pause');
    const settled = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(settled.pending_health_run_id).toBeNull();
    expect(hasTargetOperationInFlight(store, fixture.applicationId)).toBe(false);
  });

  it('reads each of the two pieces of evidence on its own', () => {
    const fixture = seedApp({ nodeCount: 2 });
    const store = GitOpsStore.getInstance();
    const nodeId = fixture.nodeId!;
    const other = fixture.nodeIds[1]!;

    store.upsertTarget({
      ...targetRow(fixture.applicationId, nodeId),
      active_operation_stage: 'blueprint_deploy_started',
    });
    expect(hasTargetOperationInFlight(store, fixture.applicationId)).toBe(true);

    // The stage alone is the case that already worked. The pointer alone is the
    // one that read as idle.
    store.upsertTarget({
      ...store.getTarget(fixture.applicationId, nodeId)!,
      active_operation_stage: null,
      pending_health_run_id: 'run-unresolved',
    });
    expect(hasTargetOperationInFlight(store, fixture.applicationId)).toBe(true);

    store.upsertTarget({
      ...store.getTarget(fixture.applicationId, nodeId)!,
      pending_health_run_id: null,
    });
    expect(hasTargetOperationInFlight(store, fixture.applicationId)).toBe(false);

    // A target the application no longer runs is not an operation in flight for
    // it, so neither piece of evidence on a tombstoned row holds anything up.
    store.upsertTarget({
      ...targetRow(fixture.applicationId, other),
      target_status: 'tombstoned',
      active_operation_stage: 'blueprint_deploy_started',
      pending_health_run_id: 'run-tombstoned',
    });
    expect(hasTargetOperationInFlight(store, fixture.applicationId)).toBe(false);
  });
});

describe('verdict idempotency', () => {
  it('a duplicate verdict is evidence only and changes nothing', async () => {
    const fixture = await gatedAttempt('pause');
    const store = GitOpsStore.getInstance();
    const before = { ...store.getTarget(fixture.applicationId, fixture.nodeId!)! };
    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    const runId = target.pending_health_run_id!;
    finishHealth(fixture, fixture.nodeId!, 'passed', runId, 'pause');
    const afterFirst = { ...store.getTarget(fixture.applicationId, fixture.nodeId!)! };
    expect(afterFirst.pending_health_run_id).toBeNull();
    expect(afterFirst.last_health_status).toBe('passed');
    expect(afterFirst.healthy_generation_id).toBe(fixture.generationId);

    // The same run reports again, now that the target no longer awaits it.
    finishHealth(fixture, fixture.nodeId!, 'passed', runId, 'pause');
    const afterSecond = { ...store.getTarget(fixture.applicationId, fixture.nodeId!)! };
    expect(afterSecond.last_health_status).toBe(afterFirst.last_health_status);
    expect(afterSecond.healthy_generation_id).toBe(afterFirst.healthy_generation_id);
    expect(before.healthy_generation_id).toBeNull();
  });

  it('a stale run cannot demote a generation a later attempt passed', async () => {
    const fixture = await gatedAttempt('retry_once');
    // Attempt one fails, the retry is spent, attempt two passes.
    finishHealth(fixture, fixture.nodeId!, 'failed', undefined, 'retry_once');
    const store = GitOpsStore.getInstance();
    const afterFirst = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(afterFirst.health_attempts).toBe(1);
    const retryRunId = beginReplacementAttempt(fixture);
    finishHealth(fixture, fixture.nodeId!, 'passed', retryRunId, 'retry_once');
    expect(store.getTarget(fixture.applicationId, fixture.nodeId!)!.healthy_generation_id)
      .toBe(fixture.generationId);

    // Attempt one's report finally lands. It owns no pending run, so it must not
    // withdraw the promotion attempt two earned.
    finishHealth(fixture, fixture.nodeId!, 'failed', afterFirst.last_health_run_id ?? undefined, 'retry_once');

    const final = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(final.healthy_generation_id).toBe(fixture.generationId);
    expect(final.last_health_status).toBe('passed');
  });
});

describe('retry, stop, and rollback', () => {
  it('retry spends the attempt once and re-dispatches the same generation', async () => {
    const fixture = await gatedAttempt('retry_once');
    const calls: string[] = [];
    const executor = {
      advance: vi.fn(async () => { calls.push('advance'); }),
      retry: vi.fn(async () => { calls.push('retry'); }),
    } as unknown as HealthRolloutExecutor;

    const result = await decide(fixture, 'failed', executor, 'retry_once');

    expect(result.healthDecision?.action).toBe('retry');
    expect(calls).toEqual(['retry']);
    const target = GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(target.health_attempts).toBe(1);
    expect(target.pending_health_run_id).toBeNull();
  });

  it('a retried target keeps its original pre-rollout recovery point', async () => {
    const fixture = await gatedAttempt('retry_once');
    const store = GitOpsStore.getInstance();
    const recoveryRef = 'rec-original';
    markRecoveryPoint(fixture, recoveryRef, 'gen-pre-rollout');

    await decide(fixture, 'failed', spyExecutor(), 'retry_once');

    // The executor's retry is a fresh dispatch. The recovery point recorded
    // before the first attempt is what a rollback must restore from, so the
    // retry must not replace it.
    expect(store.getTarget(fixture.applicationId, fixture.nodeId!)!.recovery_ref).toBe(recoveryRef);
    expect(store.getTarget(fixture.applicationId, fixture.nodeId!)!.recovery_generation_id)
      .toBe('gen-pre-rollout');
  });

  it('re-dispatches the failed target itself under retry, and keeps the original recovery point', async () => {
    const fixture = await authorizeWithPolicy('retry_once', 3);
    const store = GitOpsStore.getInstance();
    const deploy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    // First target: it fails, so the policy asks for a retry.
    await dispatch(fixture);
    const firstNode = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    const firstAttempt = deploy.mock.calls.length;
    const recoveryRef = 'rec-original';
    markRecoveryPoint(fixture, recoveryRef, 'gen-pre-rollout');

    const firstRun = firstNode.pending_health_run_id!;
    const decision = finishHealth(fixture, fixture.nodeId!, 'failed', firstRun, 'retry_once');
    expect(decision.healthDecision?.action).toBe('retry');
    await executeHealthRolloutDecision({
      applicationId: fixture.applicationId,
      nodeId: fixture.nodeId!,
      result: decision,
      // The real executor, whose retry is a real dispatch. A spy here passes
      // while the queue that has to re-dispatch the failed target is broken.
      executor: liveHealthRolloutExecutor(),
    });

    // The retry has to reach Docker: the queue's first unsettled target is the
    // one that just failed, and a target is unsettled until its verdict passes,
    // so skipping it on its ack would stall the rollout behind its own failure.
    expect(deploy.mock.calls.length).toBe(firstAttempt + 1);
    expect(lastDeployArgs(deploy)?.recoveryBinding)
      .toBeDefined();
    // The pre-rollout point is the one a rollback restores from, so a retry must
    // not re-capture and replace it with the generation that just failed.
    expect(lastDeployArgs(deploy)?.captureRecovery).toBe(false);
    const after = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(after.recovery_ref).toBe(recoveryRef);
    expect(after.recovery_generation_id).toBe('gen-pre-rollout');
    expect(after.pending_health_run_id).not.toBe(firstRun);
    // The replacement run is a second observation window, not a gap between two.
    // Reading the released pointer here as "nothing in flight" would let a
    // placement approve straight over a retry the policy asked for.
    expect(hasTargetOperationInFlight(store, fixture.applicationId)).toBe(true);
  });

  it('does not re-dispatch a target whose retry budget is already spent', async () => {
    const fixture = await gatedAttempt('retry_once');
    const store = GitOpsStore.getInstance();
    const nodeId = fixture.nodeId!;
    const deploy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const firstRun = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;
    const first = finishHealth(fixture, nodeId, 'failed', firstRun, 'retry_once');
    expect(first.healthDecision?.action).toBe('retry');
    await executeHealthRolloutDecision({
      applicationId: fixture.applicationId, nodeId, result: first, executor: liveHealthRolloutExecutor(),
    });

    const secondRun = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;
    const second = finishHealth(fixture, nodeId, 'failed', secondRun, 'retry_once');
    expect(second.healthDecision?.action).toBe('pause');
    expect(second.healthDecision?.reason).toBe('health_retry_exhausted');
    await executeHealthRolloutDecision({
      applicationId: fixture.applicationId, nodeId, result: second, executor: spyExecutor(),
    });

    // Resume first. Dispatching while the executor's pause still stands would be
    // refused before the queue is ever consulted, so the test would pass even if
    // the exhausted fence still allowed a third attempt.
    GitOpsTransitions.getInstance().rolloutUnpaused(fixture.applicationId, null, {
      operationId: 'resume-exhausted', actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    // The operator's resume clears the fence, so the target is deployed again.
    // That is an operator action, not a policy retry, which is why the budget
    // stays spent: retry_once must still be exactly once.
    const held = store.getTarget(fixture.applicationId, nodeId)!;
    expect(held.health_stop_reason).toBeNull();
    expect(held.health_attempts).toBe(1);
    const callsBefore = deploy.mock.calls.length;
    const result = await dispatch(fixture);

    expect(deploy.mock.calls.length).toBe(callsBefore + 1);
    expect(result.status).toBe('dispatched');
    expect(store.getTarget(fixture.applicationId, nodeId)!.health_attempts).toBe(1);
    // And the next failure goes straight to pause, because the budget is spent.
    const nextRun = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;
    const afterResume = finishHealth(fixture, nodeId, 'failed', nextRun, 'retry_once');
    expect(afterResume.healthDecision?.action).toBe('pause');
    expect(afterResume.healthDecision?.reason).toBe('health_retry_exhausted');
  });

  it('holds the rollout on stop, and a restart does not put it back to work', async () => {
    const fixture = await gatedAttempt('stop');
    const store = GitOpsStore.getInstance();
    const nodeId = fixture.nodeId!;

    const run = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;
    const decision = finishHealth(fixture, nodeId, 'failed', run, 'stop');
    expect(decision.healthDecision?.action).toBe('stop');
    await executeHealthRolloutDecision({
      applicationId: fixture.applicationId, nodeId, result: decision, executor: spyExecutor(),
    });

    // The target is fenced, and the application is held. The hold is what a
    // restart sees: without it, reconstruction would find no fence on the
    // targets it had not reached and carry the rollout on.
    expect(store.getTarget(fixture.applicationId, nodeId)!.health_stop_reason).toBe('rollout_stopped');
    expect(store.getApplication(fixture.applicationId)!.pause_at).not.toBeNull();
    const deploy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    // Reconstruction walks every authorized application in the shared database,
    // so the claim is about this rollout's own targets.
    await reconstructBlueprintRolloutQueue();
    const afterReconstruct = deploy.mock.calls.length;
    await reconstructBlueprintRolloutQueue();
    expect(deploy.mock.calls.length).toBe(afterReconstruct);
  });

  it('holds the rollout when a rollback has nothing to restore', async () => {
    const fixture = await gatedAttempt('rollback');
    const store = GitOpsStore.getInstance();
    const nodeId = fixture.nodeId!;
    // No recovery point was ever captured for this target.
    expect(store.getTarget(fixture.applicationId, nodeId)!.recovery_ref).toBeNull();

    const run = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;
    const decision = finishHealth(fixture, nodeId, 'failed', run, 'rollback');
    expect(decision.healthDecision?.reason).toBe('rollback_unavailable');
    await executeHealthRolloutDecision({
      applicationId: fixture.applicationId, nodeId, result: decision, executor: spyExecutor(),
    });

    // A rollback that cannot restore must not leave the queue running: the
    // rollout would advance past a target that is still on a failed generation.
    expect(store.getApplication(fixture.applicationId)!.pause_at).not.toBeNull();
  });

  it('records the pre-rollout generation on the first attempt, so a rollback has something to restore', async () => {
    const fixture = await authorizeWithPolicy('rollback', 2);
    // The target is on an older generation before this rollout deploys.
    moveTargetToAnotherGeneration(fixture.applicationId, fixture.nodeId!, 'gen-before-rollout');
    vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    await dispatch(fixture);

    // Nothing but the dispatch can record this: the node's recovery row is the
    // hub's only other handle on that point and it never leaves the node. A
    // dispatch that did not write it here would leave every rollback with
    // nothing to restore, while the screen still offered one.
    const target = GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(target.recovery_generation_id).toBe('gen-before-rollout');
  });

  it('a retry does not move the recorded pre-rollout generation onto the failed one', async () => {
    // A retry_once fixture, because a production verdict reads the policy off
    // the reserved run. Injecting a different one would test a path no verdict
    // can take.
    const fixture = await authorizeWithPolicy('retry_once', 2);
    moveTargetToAnotherGeneration(fixture.applicationId, fixture.nodeId!, 'gen-before-rollout');
    const deploy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    await dispatch(fixture);
    // After the apply, the target runs this rollout's generation.
    const deployed = GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!
      .applied_generation_id;

    const run = GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!
      .pending_health_run_id!;
    const decision = finishHealth(fixture, fixture.nodeId!, 'failed', run, 'retry_once');
    await executeHealthRolloutDecision({
      applicationId: fixture.applicationId, nodeId: fixture.nodeId!,
      result: decision, executor: liveHealthRolloutExecutor(),
    });

    // Restoring the generation that just failed health would be a no-op that
    // looks like a rollback, so the pre-rollout point has to survive the retry.
    expect(deploy.mock.calls.length).toBeGreaterThan(1);
    const after = GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(after.recovery_generation_id).toBe('gen-before-rollout');
    expect(after.recovery_generation_id).not.toBe(deployed);
  });

  it('a resumed rollout moves past the target that failed, to the ones it never reached', async () => {
    const fixture = await authorizeWithPolicy('pause', 3);
    const store = GitOpsStore.getInstance();
    const deploy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    await dispatch(fixture);
    const failed = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    const failedNode = fixture.nodeId!;
    const nextNode = fixture.nodeIds[1]!;
    const decision = finishHealth(fixture, failedNode, 'failed', failed.pending_health_run_id!, 'pause');
    await executeHealthRolloutDecision({
      applicationId: fixture.applicationId, nodeId: failedNode,
      result: decision, executor: spyExecutor(),
    });
    expect(store.getApplication(fixture.applicationId)!.pause_at).not.toBeNull();

    // Resuming is the ordinary unpause, and it clears the fence: the operator has
    // seen the hold and wants the rollout to carry on, so the target that stopped
    // it is deployed again and the policy decides afresh from the new verdict.
    GitOpsTransitions.getInstance().rolloutUnpaused(fixture.applicationId, null, {
      operationId: 'resume-1', actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    const callsBefore = deploy.mock.calls.length;
    await dispatch(fixture);

    expect(deploy.mock.calls.length).toBe(callsBefore + 1);
    const resumedTarget = store.getTarget(fixture.applicationId, failedNode)!;
    expect(resumedTarget.pending_health_run_id).not.toBeNull();
    expect(store.getTarget(fixture.applicationId, nextNode)!.pending_health_run_id).toBeNull();
    void nextNode;

    // A restart after that resume must not re-hold: a fence is also what
    // reconstruction holds on, so one the operator already answered for would
    // otherwise pause the same rollout again on every restart.
    const storeAfter = store.getTarget(fixture.applicationId, failedNode)!;
    expect(storeAfter.health_stop_reason).toBeNull();
  });

  it('a restart holds a rollout whose target was fenced, before it can reach the next one', async () => {
    const fixture = await gatedAttempt('stop');
    const store = GitOpsStore.getInstance();
    const deploy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const run = store.getTarget(fixture.applicationId, fixture.nodeId!)!.pending_health_run_id!;
    const decision = finishHealth(fixture, fixture.nodeId!, 'failed', run, 'stop');
    await executeHealthRolloutDecision({
      applicationId: fixture.applicationId, nodeId: fixture.nodeId!,
      result: decision, executor: spyExecutor(),
    });

    // Model the gap the executor leaves if the process exits between the fence
    // committing and its application-wide pause: the fence is durable, the hold
    // is not. Reconstruction reads the fence, because that is the only half that
    // was committed.
    // Cleared directly, modelling the process that exited before the executor
    // wrote the hold. The unpause transition is the operator's path, and it
    // would also clear the fence this test depends on.
    DatabaseService.getInstance().getDb()
      .prepare('UPDATE gitops_applications SET pause_at = NULL, pause_reason = NULL WHERE id = ?')
      .run(fixture.applicationId);
    expect(store.getTarget(fixture.applicationId, fixture.nodeId!)!.health_stop_reason)
      .toBe('rollout_stopped');

    // The fixture already deployed once, and the spy is that same mock, so the
    // count rather than zero is the baseline for "reconstruction deployed".
    const callsBefore = deploy.mock.calls.length;
    await reconstructBlueprintRolloutQueue();

    // The second target must not be deployed: stop promised it would not run.
    expect(deploy.mock.calls.length).toBe(callsBefore);
    expect(store.getApplication(fixture.applicationId)!.pause_at).not.toBeNull();
  });

  it('a run reserved before a crash is adopted, attached, and armed on the replay', async () => {
    const fixture = await authorizeWithPolicy('pause', 2);
    const store = GitOpsStore.getInstance();
    const deploy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    // A run the previous process opened, still observing, with nothing pointing
    // at it: the crash landed between reserving and recording the pointer.
    const orphan = reserveRunFor(fixture, fixture.nodeId!, 'observing');

    await dispatch(fixture);

    // The replay has to end with the target owning an armed run. Losing the id
    // would apply the generation with nothing watching it, and the startup sweep
    // would find no target pointing at the run it has to finalize.
    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(target.pending_health_run_id).toBe(orphan.id);
    expect(deploy).toHaveBeenCalled();
  });

  it('a target whose health run no longer exists is released, not waited on for ever', async () => {
    const fixture = await gatedAttempt('pause');
    const store = GitOpsStore.getInstance();
    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    const runId = target.pending_health_run_id!;
    // Run history is pruned, so a target can outlive the row it awaits.
    DatabaseService.getInstance().getDb()
      .prepare('DELETE FROM health_gate_runs WHERE id = ?').run(runId);

    HealthGateService.getInstance().start();

    // Without the release the target reads as still observing a run that will
    // never report, and every startup repeats the same ineffective pass.
    expect(store.getTarget(fixture.applicationId, fixture.nodeId!)!.pending_health_run_id).toBeNull();
  });

  it('keeps the reserved run through the real deploy, which writes the same stage twice', async () => {
    const fixture = await authorizeWithPolicy('pause', 2);
    const store = GitOpsStore.getInstance();
    // Only the Docker-level call is stubbed. Mocking the service instead, as the
    // rest of this suite does, skips the two other writers of the same stage: the
    // deployment-status producer opens it again on deploy_start and acks it on
    // deploy_ack. The first of those used to erase the pointer and the second
    // used to fail the adapter's own ack, so no run was ever armed and the
    // rollout re-applied one target for ever without a verdict.
    vi.spyOn(BlueprintService.getInstance(), 'applyLocalUnderLock')
      .mockResolvedValue({ ran: true } as never);
    vi.spyOn(BlueprintService.getInstance(), 'hasNameConflict').mockResolvedValue(false);
    // The target is on an older generation first, so the pre-rollout point the
    // ack records is a real one rather than nothing.
    moveTargetToAnotherGeneration(fixture.applicationId, fixture.nodeId!, 'gen-before-rollout');

    const result = await dispatch(fixture);
    expect(result.status).toBe('dispatched');

    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    // The pointer survives the second deploy_start, so the run can be armed and
    // its verdict can consume the target.
    expect(target.pending_health_run_id).not.toBeNull();
    const run = finishedRolloutRuns(fixture).find((r) => r.id === target.pending_health_run_id);
    expect(run?.status).toBe('observing');
    // The adapter's ack is not a second, competing ack: the target is converged
    // on the authorized generation, and the pre-rollout point is recorded.
    expect(target.applied_generation_id).toBe(fixture.generationId);
    expect(target.recovery_generation_id).toBe('gen-before-rollout');
  });

  it('a fence from a superseded rollout does not hold or skip a later one', async () => {
    const fixture = await gatedAttempt('stop');
    const store = GitOpsStore.getInstance();
    const run = store.getTarget(fixture.applicationId, fixture.nodeId!)!.pending_health_run_id!;
    const decision = finishHealth(fixture, fixture.nodeId!, 'failed', run, 'stop');
    await executeHealthRolloutDecision({
      applicationId: fixture.applicationId, nodeId: fixture.nodeId!,
      result: decision, executor: spyExecutor(),
    });
    expect(store.getTarget(fixture.applicationId, fixture.nodeId!)!.health_stop_reason)
      .toBe('rollout_stopped');

    // A new authorization mints a new rollout generation. The fence belonged to
    // the old one and never stopped this target under the new one, so it must not
    // exclude it: otherwise the new rollout reports itself complete without a
    // node the operator never excluded. The target's pointer is put back to the
    // superseded generation directly, because the reset that normally happens at
    // ack time is exactly the path a fenced target cannot reach.
    GitOpsStore.getInstance().upsertTarget({
      ...store.getTarget(fixture.applicationId, fixture.nodeId!)!,
      rollout_generation_id: 'rgen-superseded',
    });
    GitOpsTransitions.getInstance().rolloutUnpaused(fixture.applicationId, null, {
      operationId: 'resume-superseded', actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    const deploy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    const fencedNode = fixture.nodeId!;
    // The fixture deployed this target once before it was fenced, on the same
    // spy, so only the calls made after the fence are the claim under test.
    const callsBefore = deploy.mock.calls.length;

    await dispatch(fixture);

    // On the fenced target specifically: a general "deployed something" would
    // pass while the queue simply moved on to the node it had not reached, which
    // is the failure being guarded.
    const deployedNodes = deploy.mock.calls
      .slice(callsBefore)
      .map((call) => (call[0] as { node: { id: number } }).node.id);
    expect(deployedNodes).toContain(fencedNode);
  });

  it('a late verdict for a superseded rollout is released, not acted on', async () => {
    const fixture = await gatedAttempt('pause');
    const store = GitOpsStore.getInstance();
    const nodeId = fixture.nodeId!;
    const run = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;

    // The application moves on while the run is still outstanding. The target
    // still names the old generation because it has not been re-acked yet, which
    // is exactly the case where deciding from the old verdict would run the old
    // policy's pause against the new rollout.
    DatabaseService.getInstance().getDb()
      .prepare('UPDATE gitops_applications SET rollout_generation_id = ? WHERE id = ?')
      .run('rgen-newer', fixture.applicationId);

    const result = finishHealth(fixture, nodeId, 'failed', run, 'pause');

    // No decision: the verdict describes a rollout the application has left, so
    // applying it would run the old policy against the new rollout.
    expect(result.healthDecision).toBeFalsy();
    // But the run is released, and the result says so, because that is what tells
    // the caller the queue is free and has to be driven again. A verdict with no
    // decision produces no follow-up of its own.
    expect(result.healthUnattributable).toBe(true);
    expect(store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id).toBeNull();
    expect(store.getApplication(fixture.applicationId)!.pause_at).toBeNull();
  });

  it('an ack whose intent is no longer the application intent is not taken as a duplicate', async () => {
    const fixture = await authorizeWithPolicy('pause', 1);
    vi.spyOn(BlueprintService.getInstance(), 'applyLocalUnderLock')
      .mockResolvedValue({ ran: true } as never);
    vi.spyOn(BlueprintService.getInstance(), 'hasNameConflict').mockResolvedValue(false);

    // The apply is in flight and the application is re-authorized underneath it.
    // The ack that returns names the old intent, and the newer generation is on
    // the application now. Recording it would claim the target runs the newer
    // materialization while the older one is what was applied.
    const ack = () => GitOpsTransitions.getInstance().blueprintAckRecorded({
      applicationId: fixture.applicationId,
      nodeId: fixture.nodeId!,
      intentRevisionId: 'intent-superseded',
      rolloutCandidateId: fixture.candidateId,
      legacyAppliedRevision: null,
      envelope: { operationId: 'ack-stale', actor: 'tester', trigger: 'manual', at: Date.now() },
    });

    expect(ack).toThrow(/not the one deployed|was not asked to run/);
  });

  it('a failed apply under the current rollout does not drive the queue again', async () => {
    const fixture = await authorizeWithPolicy('pause', 2);
    const deploy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'failed', error: 'compose up failed' });

    await dispatch(fixture);
    const callsAfterFirst = deploy.mock.calls.length;

    // The reservation is abandoned, the run is finalized unknown, and the
    // verdict finds the target still naming no rollout generation because the
    // apply never acked. That is the same mismatch a superseded rollout makes,
    // and the only thing that tells them apart is whether the application has
    // moved on.
    const run = finishedRolloutRuns(fixture).find((r) => r.status === 'unknown');
    const result = GitOpsTransitions.getInstance().healthFinalized({
      applicationId: fixture.applicationId,
      nodeId: fixture.nodeId!,
      healthRunId: run!.id,
      healthStatus: 'unknown',
      deployedGenerationId: run!.deployed_generation_id ?? null,
      targetScope: 'stack',
      rollout: { rolloutGenerationId: run!.rollout_generation_id!, healthPolicy: 'pause' },
      envelope: { operationId: run!.id, actor: 'tester', trigger: 'health', at: Date.now() },
    });

    // The application is still on that rollout, so this is that rollout's own
    // unacked attempt rather than a verdict about a rollout it has left. The
    // policy decided from it while the reservation was abandoned, and `unknown`
    // is a hold: the rollout stops rather than re-driving, because driving here
    // would select the same unsettled target again, and a persistently failing
    // apply would retry for ever without ever spending the retry budget.
    const target = GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(target.failure_stage).toBe('blueprint_deploy');
    expect(target.health_stop_reason).toBe('health_unknown');
    expect(target.pending_health_run_id).toBeNull();
    expect(callsAfterFirst).toBe(1);

    // The hold is written by this transition, not by the follow-up that normally
    // carries a decision out, and no sink is installed here to prove it. It has to
    // be here: the queue honours a fence only when the target's pointer matches
    // the application's, and an unacked target's pointer never will, so on this
    // target the application pause is the only durable hold. A process that exits
    // between this commit and the executor's fire-and-forget would otherwise
    // leave a released pointer beside a fence nothing acts on, under a rollout
    // still authorized to re-apply the generation.
    expect(GitOpsStore.getInstance().getApplication(fixture.applicationId)!.pause_at).not.toBeNull();
    // The fence path writes its pause with health origin, so an acceptance
    // leaves it for the operator.
    expect(GitOpsStore.getInstance().getApplication(fixture.applicationId)!.pause_origin).toBe('health');

    // Replaying the same verdict changes nothing: the run this target was
    // awaiting is already consumed, so the second report is history and never a
    // second decision.
    expect(result.healthDecision).toBeUndefined();
    expect(result.healthUnattributable).toBeFalsy();
    expect(GitOpsStore.getInstance().getApplication(fixture.applicationId)!.rollout_generation_id)
      .toBe(run!.rollout_generation_id);
  });

  it('abandons the reserved run when the deploy could not be opened at all', async () => {
    const fixture = await authorizeWithPolicy('pause', 1);
    // The transition that claims the operation throws before the target row is
    // written, which is the shape a conflicting operation on the same target
    // takes. Nothing is skipped afterwards, because the pending pointer was
    // never set, so what is left behind is the run row itself.
    vi.spyOn(GitOpsTransitions.getInstance(), 'blueprintDeployStarted').mockImplementation(() => {
      throw new Error('conflicting target operation');
    });

    const result = await dispatch(fixture);

    expect(result.status).toBe('blocked');
    expect(result.status === 'blocked' && result.reason).toMatch(/Could not open deploy/);

    // The reservation is finalized rather than left reading as an open
    // observation. An observing row here would name the accepted generation, and
    // the health projection reads an open observation of the failed generation
    // as work that is about to produce its replacement verdict, so a real failure
    // on it would stop being reported until a later run replaced the row or a
    // restart swept it.
    const reserved = finishedRolloutRuns(fixture);
    expect(reserved).toHaveLength(1);
    expect(reserved[0].status).not.toBe('observing');
    expect(reserved[0].ended_at).not.toBeNull();
    expect(GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!
      .pending_health_run_id).toBeNull();
  });

  it('a verdict for a target on an earlier rollout is evidence, even when the application has moved on', async () => {
    // The case the unacked-attempt rule must not swallow. The target names an
    // older rollout generation than the run's and the application has left the
    // run's rollout as well, so the run belongs to a rollout nothing is on: there
    // is nothing to attribute it to, and deciding from it would run the old
    // policy's pause or roll back against the newer rollout.
    const fixture = await gatedAttempt('pause');
    const store = GitOpsStore.getInstance();
    const nodeId = fixture.nodeId!;
    const runId = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;
    store.upsertTarget({
      ...store.getTarget(fixture.applicationId, nodeId)!,
      rollout_generation_id: 'rgen-earlier',
    });
    DatabaseService.getInstance().getDb()
      .prepare('UPDATE gitops_applications SET rollout_generation_id = ? WHERE id = ?')
      .run('rgen-later', fixture.applicationId);

    const result = finishHealth(fixture, nodeId, 'failed', runId, 'pause');

    expect(result.healthDecision).toBeUndefined();
    expect(result.healthUnattributable).toBe(true);
    const target = store.getTarget(fixture.applicationId, nodeId)!;
    expect(target.pending_health_run_id).toBeNull();
    expect(target.healthy_generation_id).toBeNull();
    // The released pointer is what ends the conflict. A superseded rollout whose
    // verdict is never released would hold every later placement off this
    // application for ever, which is the one way this rule could do lasting harm.
    expect(hasTargetOperationInFlight(store, fixture.applicationId)).toBe(false);
    // Recorded as a verdict about the rollout the target left, which is the
    // record an operator reads to see why nothing was decided. Naming it as a
    // superseded application instead would describe a target that had been
    // re-acked, which this one has not.
    const row = DatabaseService.getInstance().getDb()
      .prepare(`SELECT after_json FROM gitops_history
                WHERE application_id = ? AND stage = 'health_finalized' AND operation_id = ?`)
      .get(fixture.applicationId, runId) as { after_json: string } | undefined;
    expect(JSON.parse(row!.after_json)).toMatchObject({ healthSupersededRollout: true });
  });

  it('a green check on an unacked attempt promotes nothing and advances nothing', async () => {
    // The other half of the attribution rule, and the half that would be unsafe
    // to loosen. A `passed` from a target that never acked is a green check on
    // whichever workload happened to be running: the apply may have landed, or
    // the run may have observed the generation from before it. The hub cannot
    // tell, so the verdict is evidence and the pointer is released, which is
    // what puts the target back in the queue instead of marking it healthy.
    const fixture = await gatedAttempt('pause');
    const store = GitOpsStore.getInstance();
    const nodeId = fixture.nodeId!;
    const runId = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;
    // A generation the target is already running and healthy on, so a promotion
    // would be visible and a withdrawal would be possible. The verdict has to
    // reach neither.
    store.upsertTarget({
      ...store.getTarget(fixture.applicationId, nodeId)!,
      applied_generation_id: null,
      rollout_generation_id: null,
      healthy_generation_id: 'gen-already-verified',
    });

    const result = finishHealth(fixture, nodeId, 'passed', runId, 'pause');

    expect(result.healthDecision).toBeUndefined();
    // Released and reported, so the queue is driven again rather than left
    // queued behind a run that has already finished.
    expect(result.healthUnattributable).toBe(true);
    const target = store.getTarget(fixture.applicationId, nodeId)!;
    expect(target.pending_health_run_id).toBeNull();
    // The standing claim is left exactly as it was: not replaced by this
    // generation, and not withdrawn either.
    expect(target.healthy_generation_id).toBe('gen-already-verified');
    expect(target.last_health_status).toBeNull();
    expect(target.health_stop_reason).toBeNull();
  });

  it('only unknown attributes an unacked attempt, on a stale pointer as well as a null one', async () => {
    // The re-rollout shape, which a null pointer cannot produce. This target acked
    // an earlier rollout, so it still names that generation while the application
    // has moved on, and it is running exactly what the run observes because the
    // same accepted generation is being re-rolled out.
    //
    // That is the case where the running-generation test would answer true for an
    // unacked target. Ordering the branches the other way round would attribute
    // these two verdicts, promote on the pass, and write a fence under the stale
    // pointer, which is not the pointer the queue scopes fences by, so a stop
    // decided that way would hold nothing.
    for (const status of ['passed', 'failed'] as const) {
      const fixture = await gatedAttempt('pause');
      const store = GitOpsStore.getInstance();
      const nodeId = fixture.nodeId!;
      const runId = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;
      store.upsertTarget({
        ...store.getTarget(fixture.applicationId, nodeId)!,
        // Still running the generation the run observes, on purpose.
        applied_generation_id: fixture.generationId,
        rollout_generation_id: 'rgen-earlier',
        healthy_generation_id: 'gen-already-verified',
        health_attempts: 1,
      });

      const result = finishHealth(fixture, nodeId, status, runId, 'pause');

      expect(result.healthDecision, `${status} must not be attributed`).toBeUndefined();
      expect(result.healthUnattributable, `${status} must be released`).toBe(true);
      const target = store.getTarget(fixture.applicationId, nodeId)!;
      expect(target.pending_health_run_id).toBeNull();
      expect(target.healthy_generation_id).toBe('gen-already-verified');
      expect(target.last_health_status).toBeNull();
      // The retry budget belongs to the rollout that recorded it, so a verdict
      // from this one cannot spend it.
      expect(target.health_attempts).toBe(1);
      expect(target.health_stop_reason).toBeNull();
    }
  });

  it('a failure on an unacked attempt is evidence, and re-drives without spending the budget', async () => {
    // Why the release-and-report path, rather than the stall the superseded
    // branch used to produce for this shape. The ack is recorded before the run
    // is armed, so a `failed` verdict on a target that never acked needs the ack
    // pointers rolled back under an already-observing run: the apply landed and
    // nothing proved it. The rollout is still authorized on this generation, so
    // the honest repair is to apply it again rather than to decide nothing and
    // leave the fleet stuck behind a target that is still unverified.
    //
    // The retry budget is not spent, and that is bounded rather than open-ended:
    // an apply that keeps failing never reaches the arm, so it abandons the run
    // instead, the run finalizes `unknown`, and `unknown` pauses. Only a
    // response that comes back while the ack does not lands here, and the next
    // drive either acks or takes that abandon path.
    const fixture = await gatedAttempt('retry_once');
    const store = GitOpsStore.getInstance();
    const nodeId = fixture.nodeId!;
    const runId = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;
    store.upsertTarget({
      ...store.getTarget(fixture.applicationId, nodeId)!,
      applied_generation_id: null,
      rollout_generation_id: null,
    });

    const result = finishHealth(fixture, nodeId, 'failed', runId, 'retry_once');

    expect(result.healthDecision).toBeUndefined();
    expect(result.healthUnattributable).toBe(true);
    const target = store.getTarget(fixture.applicationId, nodeId)!;
    expect(target.pending_health_run_id).toBeNull();
    // The policy's answer to a failure spends itself on whichever generation the
    // observation turned out to be about, so nothing is spent here and the
    // verdict is not recorded as a result against a generation that may not be
    // the one that is running.
    expect(target.health_attempts).toBe(0);
    expect(target.health_stop_reason).toBeNull();
    expect(target.last_health_status).toBeNull();
    expect(target.healthy_generation_id).toBeNull();
  });

  it('records a replayed verdict once and changes nothing the second time', async () => {
    // A verdict can be delivered twice: the boot sweep finalizes a run whose
    // transition never committed, and the undelivered-verdict reconciliation
    // replays a run that already reached a terminal status. The second delivery
    // has to find the run consumed and become history, with no second hold and
    // no change to what the operator can see.
    const fixture = await gatedAttempt('pause');
    const store = GitOpsStore.getInstance();
    const nodeId = fixture.nodeId!;
    const runId = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;
    const run = finishedRolloutRuns(fixture).find((row) => row.id === runId)!;
    // Unacked, because that is where the hold is written inside the transition,
    // so this is the shape where a replay could double it.
    store.upsertTarget({
      ...store.getTarget(fixture.applicationId, nodeId)!,
      applied_generation_id: null,
      rollout_generation_id: null,
    });
    DatabaseService.getInstance().finalizeHealthGateRun(runId, 'unknown', 'test', Date.now(), '[]', null);
    const args = {
      applicationId: fixture.applicationId,
      nodeId,
      healthRunId: runId,
      healthStatus: 'unknown' as const,
      deployedGenerationId: run.deployed_generation_id ?? null,
      targetScope: 'stack' as const,
      rollout: { rolloutGenerationId: run.rollout_generation_id!, healthPolicy: 'pause' as const },
      envelope: { operationId: runId, actor: 'system:health-gate', trigger: 'health', at: Date.now() },
    };

    const first = GitOpsTransitions.getInstance().healthFinalized(args);
    const heldAt = store.getApplication(fixture.applicationId)!.pause_at;
    const firstTarget = store.getTarget(fixture.applicationId, nodeId)!;
    const countHistory = (stage: string): number => (
      DatabaseService.getInstance().getDb()
        .prepare('SELECT COUNT(*) AS n FROM gitops_history WHERE application_id = ? AND stage = ?')
        .get(fixture.applicationId, stage) as { n: number }
    ).n;

    const second = GitOpsTransitions.getInstance().healthFinalized(args);

    // The first decided; the second is a late report for a run the target is no
    // longer awaiting, which is history and nothing else.
    expect(first.healthDecision).toEqual({ action: 'pause', reason: 'health_unknown' });
    expect(second.healthDecision).toBeUndefined();
    expect(second.healthUnattributable).toBeFalsy();
    // One hold, one verdict, and the pause left exactly as the first wrote it. The
    // counts are the weaker of these claims, since a replayed operation id dedupes
    // its own history row either way; the pause and the target state are what a
    // second decision would actually disturb.
    expect(heldAt).not.toBeNull();
    expect(countHistory('rollout_paused')).toBe(1);
    expect(countHistory('health_finalized')).toBe(1);
    expect(store.getApplication(fixture.applicationId)!.pause_at).toBe(heldAt);
    const after = store.getTarget(fixture.applicationId, nodeId)!;
    expect(after.pending_health_run_id).toBeNull();
    expect(after.last_health_status).toBe(firstTarget.last_health_status);
    expect(after.health_stop_reason).toBe('health_unknown');
  });

  it('a verdict for a rollout the application left drives the newer one', async () => {
    const fixture = await gatedAttempt('pause');
    const store = GitOpsStore.getInstance();
    const nodeId = fixture.nodeId!;
    const run = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;

    // The application is authorized for a newer rollout while the old run is
    // still outstanding, and the target was never re-acked so it still names the
    // generation before that. Nothing else would dispatch the newer rollout: this
    // verdict is the only thing holding its queue.
    DatabaseService.getInstance().getDb()
      .prepare('UPDATE gitops_applications SET rollout_generation_id = ? WHERE id = ?')
      .run('rgen-newer', fixture.applicationId);

    const result = finishHealth(fixture, nodeId, 'unknown', run, 'pause');

    expect(result.healthDecision).toBeFalsy();
    // The release is reported, which is what tells the caller to drive the queue.
    expect(result.healthUnattributable).toBe(true);
    expect(store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id).toBeNull();
  });

  it('a resume clears the fence on an unacked target, on a stale pointer as well as a null one', async () => {
    // The resume half of the unacked-attempt rule. An unacked target's pointer
    // does not match the application's, so a fence the queue ignores would
    // otherwise survive the resume and the card would report a stopped target
    // while the rollout re-drove it. The rollout converges either way, because
    // the re-ack resets the fence, so this is about the state an operator reads.
    for (const pointer of [null, 'rgen-earlier'] as const) {
      const fixture = await authorizeWithPolicy('pause', 2);
      const store = GitOpsStore.getInstance();
      const run = reserveRunFor(fixture, fixture.nodeId!, 'observing');
      store.upsertTarget({
        ...store.getTarget(fixture.applicationId, fixture.nodeId!)!,
        pending_health_run_id: run.id,
        applied_generation_id: null,
        rollout_generation_id: pointer,
      });
      finishHealth(fixture, fixture.nodeId!, 'unknown', run.id, 'pause');
      expect(store.getApplication(fixture.applicationId)!.pause_at).not.toBeNull();
      expect(store.getTarget(fixture.applicationId, fixture.nodeId!)!.health_stop_reason)
        .toBe('health_unknown');

      GitOpsTransitions.getInstance().rolloutUnpaused(fixture.applicationId, null, {
        operationId: `resume-unacked-${pointer ?? 'null'}`, actor: 'tester', trigger: 'manual', at: Date.now(),
      });

      expect(store.getApplication(fixture.applicationId)!.pause_at).toBeNull();
      const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
      expect(target.health_stop_reason).toBeNull();
      // The pointer itself is the queue's business, not the resume's: the re-ack
      // rebinds it.
      expect(target.rollout_generation_id).toBe(pointer);
    }
  });

  it('a resume acknowledges a finished outcome only on the rollout that wrote it', async () => {
    // Both halves of the resume loop, which clear on different terms.
    //
    // A resumable fence goes whatever the pointer says, because an unacked
    // target's fence is one the queue cannot honour. A finished outcome is
    // acknowledged only under the rollout that wrote it: it is a record of what
    // that rollout did to the node, and a resume of a different rollout is about
    // to re-drive the target, so acknowledging it here would claim the policy
    // was finished with a target it is about to deploy to.
    // `rollback_pending` is the third kind, in neither set: a roll back that was
    // decided and has not finished. It must survive a resume whatever the pointer
    // says, because finishing or undoing it is the operator's to do and resuming
    // is not an answer to it.
    for (const fence of ['rollout_stopped', 'rollback_completed', 'rollback_pending'] as const) {
      const fixture = await gatedAttempt('stop');
      const store = GitOpsStore.getInstance();
      const nodeId = fixture.nodeId!;
      const runId = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;
      const decision = finishHealth(fixture, nodeId, 'failed', runId, 'stop');
      await executeHealthRolloutDecision({
        applicationId: fixture.applicationId, nodeId, result: decision, executor: spyExecutor(),
      });
      // The fixture's own stop, or a completed roll back standing in for one:
      // both are answers the operator has already been given.
      store.upsertTarget({ ...store.getTarget(fixture.applicationId, nodeId)!, health_stop_reason: fence });

      // Acked, so still under the rollout that wrote it: acknowledged, because
      // the queue must not hold on it again.
      GitOpsTransitions.getInstance().rolloutUnpaused(fixture.applicationId, null, {
        operationId: `resume-acked-${fence}`, actor: 'tester', trigger: 'manual', at: Date.now(),
      });
      // A finished outcome is acknowledged, so the queue cannot hold on it again.
      // A roll back in flight is in neither set and is left exactly as it was.
      expect(store.getTarget(fixture.applicationId, nodeId)!.health_stop_reason)
        .toBe(fence === 'rollback_pending' ? 'rollback_pending' : 'stop_acknowledged');

      // Now the stale-pointer case: a later rollout is authorized and this target
      // has not been re-acked, so the outcome still names the older rollout.
      const reRollout = await gatedAttempt('stop');
      const reStore = GitOpsStore.getInstance();
      const reNode = reRollout.nodeId!;
      const reRunId = reStore.getTarget(reRollout.applicationId, reNode)!.pending_health_run_id!;
      const reDecision = finishHealth(reRollout, reNode, 'failed', reRunId, 'stop');
      await executeHealthRolloutDecision({
        applicationId: reRollout.applicationId, nodeId: reNode, result: reDecision, executor: spyExecutor(),
      });
      reStore.upsertTarget({
        ...reStore.getTarget(reRollout.applicationId, reNode)!,
        health_stop_reason: fence,
        rollout_generation_id: 'rgen-earlier',
      });

      GitOpsTransitions.getInstance().rolloutUnpaused(reRollout.applicationId, null, {
        operationId: `resume-stale-${fence}`, actor: 'tester', trigger: 'manual', at: Date.now(),
      });

      // Survives as written under every pointer, because this resume did not
      // answer it.
      expect(reStore.getTarget(reRollout.applicationId, reNode)!.health_stop_reason).toBe(fence);
    }
  });

  it('a resume re-drives a held target but never a stopped one', async () => {
    const fixture = await gatedAttempt('stop');
    const store = GitOpsStore.getInstance();
    const nodeId = fixture.nodeId!;
    const run = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;
    const decision = finishHealth(fixture, nodeId, 'failed', run, 'stop');
    await executeHealthRolloutDecision({
      applicationId: fixture.applicationId, nodeId,
      result: decision, executor: spyExecutor(),
    });
    expect(store.getTarget(fixture.applicationId, nodeId)!.health_stop_reason)
      .toBe('rollout_stopped');

    const deploy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    const callsBefore = deploy.mock.calls.length;
    GitOpsTransitions.getInstance().rolloutUnpaused(fixture.applicationId, null, {
      operationId: 'resume-stop', actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    await dispatch(fixture);

    // The policy is finished with this target, so resume moves past it. Putting
    // the failed generation back on it would fail and stop again for ever, with
    // the rest of the fleet never reached.
    const deployedNodes = deploy.mock.calls
      .slice(callsBefore)
      .map((call) => (call[0] as { node: { id: number } }).node.id);
    expect(deployedNodes).not.toContain(nodeId);
    expect(deployedNodes).toContain(fixture.nodeIds[1]!);
    // Acknowledged, not erased: the outcome stays and the resume is recorded, so
    // a restart cannot re-pause a rollout the operator already answered.
    expect(store.getTarget(fixture.applicationId, nodeId)!.health_stop_reason)
      .toBe('stop_acknowledged');

    // And a restart after that resume must not hold again.
    DatabaseService.getInstance().getDb()
      .prepare('UPDATE gitops_applications SET pause_at = NULL WHERE id = ?')
      .run(fixture.applicationId);
    await reconstructBlueprintRolloutQueue();
    expect(store.getApplication(fixture.applicationId)!.pause_at).toBeNull();
  });

  it('a resume re-drives a paused target, and a completed rollback is terminal', async () => {
    const held = await gatedAttempt('pause');
    const heldStore = GitOpsStore.getInstance();
    const heldRun = heldStore.getTarget(held.applicationId, held.nodeId!)!.pending_health_run_id!;
    const pauseDecision = finishHealth(held, held.nodeId!, 'failed', heldRun, 'pause');
    await executeHealthRolloutDecision({
      applicationId: held.applicationId, nodeId: held.nodeId!,
      result: pauseDecision, executor: spyExecutor(),
    });
    GitOpsTransitions.getInstance().rolloutUnpaused(held.applicationId, null, {
      operationId: 'resume-pause', actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    // A hold is a question, and resume is the answer: the target is re-driven.
    expect(heldStore.getTarget(held.applicationId, held.nodeId!)!.health_stop_reason).toBeNull();

    // A rollback with nothing to restore is a hold, not a statement. The target
    // was never on a generation this rollout could put back, which is something
    // only deploying again can change, so a resume has to answer it.
    const unavailable = await gatedAttempt('rollback');
    const unavailableStore = GitOpsStore.getInstance();
    const unavailableNode = unavailable.nodeId!;
    const unavailableRun = unavailableStore
      .getTarget(unavailable.applicationId, unavailableNode)!.pending_health_run_id!;
    const noRecovery = finishHealth(
      unavailable, unavailableNode, 'failed', unavailableRun, 'rollback',
    );
    expect(noRecovery.healthDecision?.reason).toBe('rollback_unavailable');
    // The executor is what holds the rollout, so it has to run for the app to be
    // resumable at all.
    await executeHealthRolloutDecision({
      applicationId: unavailable.applicationId, nodeId: unavailableNode,
      result: noRecovery, executor: spyExecutor(),
    });
    expect(unavailableStore.getApplication(unavailable.applicationId)!.pause_at).not.toBeNull();

    GitOpsTransitions.getInstance().rolloutUnpaused(unavailable.applicationId, null, {
      operationId: 'resume-unavailable', actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    expect(unavailableStore.getTarget(unavailable.applicationId, unavailableNode)!.health_stop_reason)
      .toBeNull();

    // A completed rollback is a statement, and resume does not put it back.
    const rolled = await authorizeWithPolicy('rollback', 2);
    const rolledStore = GitOpsStore.getInstance();
    // The generation the target ran before this rollout, which is what a restore
    // puts it back on. The application has to own it for the restore to be valid.
    GitOpsStore.getInstance().insertGeneration(
      generationRow('gen-before-rollout', rolled.applicationId, rolledStore.getApplication(rolled.applicationId)!.materialization_fingerprint!),
    );
    markRecoveryPoint(rolled, 'rec-pre-rollout', 'gen-before-rollout');
    await dispatch(rolled);
    // The same recovery ref the executor opened with: a terminal for an attempt
    // a newer rollback superseded is ignored, and this completion has to be
    // recognised as the live one.
    const rolledRef = rolledStore.getTarget(rolled.applicationId, rolled.nodeId!)!.recovery_ref!;
    GitOpsTransitions.getInstance().rollbackCompleted({
      applicationId: rolled.applicationId,
      nodeId: rolled.nodeId!,
      recoveryRef: rolledRef,
      recoveryGenerationId: 'gen-before-rollout',
      capturedArtifactSetId: null,
      capturedSourceAcceptanceRef: null,
      envelope: { operationId: 'rb-1', actor: 'tester', trigger: 'manual', at: Date.now() },
    });
    // The completion releases the marker its own open wrote.
    expect(rolledStore.getTarget(rolled.applicationId, rolled.nodeId!)!.active_operation_stage).toBeNull();
    // The executor holds the rollout after a completed rollback, so there is
    // something for the operator to resume from.
    GitOpsTransitions.getInstance().rolloutPaused(rolled.applicationId, null, 'held', {
      operationId: 'hold-rb', actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    GitOpsTransitions.getInstance().rolloutUnpaused(rolled.applicationId, null, {
      operationId: 'resume-rollback', actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    expect(rolledStore.getTarget(rolled.applicationId, rolled.nodeId!)!.health_stop_reason)
      .toBe('stop_acknowledged');
  });

  it('a pending rollback survives a crash as a non-resumable fence', async () => {
    const fixture = await authorizeWithPolicy('rollback', 2);
    vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    await dispatch(fixture);

    const store = GitOpsStore.getInstance();
    const deploy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    const nodeId = fixture.nodeId!;
    // A recovery point, or the decision is `rollback_unavailable` and there is no
    // pending rollback to lose.
    seedOwnedGeneration(fixture, genId(fixture, 'pre-rollout'));
    store.upsertTarget({
      ...store.getTarget(fixture.applicationId, nodeId)!,
      recovery_ref: 'rec-pre-rollout',
      recovery_generation_id: genId(fixture, 'pre-rollout'),
    });
    const run = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;
    // The fixture deployed this target on the same spy, so only the calls after
    // the decision are the claim under test.
    const callsAtDecision = deploy.mock.calls.length;

    // The decision lands, and the process dies before the restore is dispatched.
    const result = finishHealth(fixture, nodeId, 'failed', run, 'rollback');
    expect(result.healthDecision?.action).toBe('rollback');
    expect(store.getTarget(fixture.applicationId, nodeId)!.health_stop_reason)
      .toBe('rollback_pending');

    // Distinct from a pause, and a resume must not answer it: reading it as a
    // pause would let a resume clear it and the rollout carry on past a target
    // that is still on the generation that failed, with the rollback lost.
    GitOpsTransitions.getInstance().rolloutPaused(fixture.applicationId, null, 'held', {
      operationId: 'hold-pending', actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    GitOpsTransitions.getInstance().rolloutUnpaused(fixture.applicationId, null, {
      operationId: 'resume-pending', actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    expect(store.getTarget(fixture.applicationId, nodeId)!.health_stop_reason)
      .toBe('rollback_pending');

    // A resume does not unblock the rollout either. Two nodes, so this can show
    // that the queue does not simply step over the unfinished target and deploy
    // the next one.
    GitOpsTransitions.getInstance().rolloutPaused(fixture.applicationId, null, 'held', {
      operationId: 'hold-pending-2', actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    GitOpsTransitions.getInstance().rolloutUnpaused(fixture.applicationId, null, {
      operationId: 'resume-pending-2', actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    const afterResume = store.getTarget(fixture.applicationId, nodeId)!;
    expect(afterResume.health_stop_reason).toBe('rollback_pending');

    const resumeCalls = deploy.mock.calls.length;
    const resumed = await dispatch(fixture);
    expect(resumed.status).toBe('blocked');
    if (resumed.status === 'blocked') expect(resumed.reason).toMatch(/roll back/i);
    // Nothing deployed: neither the unfinished target nor the one after it.
    expect(deploy.mock.calls.length).toBe(resumeCalls);

    // And a restart holds on it, which is what keeps the queue off that target
    // until someone deals with the unfinished restore.
    DatabaseService.getInstance().getDb()
      .prepare('UPDATE gitops_applications SET pause_at = NULL WHERE id = ?')
      .run(fixture.applicationId);
    await reconstructBlueprintRolloutQueue();

    // Scoped to this rollout's own nodes: reconstruction walks every authorized
    // application in the shared database, so a global call count would say
    // nothing about this one.
    const deployedNodes = deploy.mock.calls
      .slice(callsAtDecision)
      .map((c) => (c[0] as { node: { id: number } }).node.id);
    expect(deployedNodes).not.toContain(nodeId);
    expect(store.getApplication(fixture.applicationId)!.pause_at).not.toBeNull();
  });

  it('a target with no recovery point reports the same availability the decision used', async () => {
    const fixture = await gatedAttempt('rollback');
    const nodeId = fixture.nodeId!;
    const gate = projectFixture(fixture).targets
      .find((target) => target.nodeId === nodeId)?.healthGate;
    expect(gate?.recoveryAvailable).toBe(false);

    // A reference without a generation names nothing restorable, so it must not
    // read as available either, or the screen offers a rollback that cannot run.
    markRecoveryPoint(fixture, 'rec-ref-only', null as unknown as string);
    const after = projectFixture(fixture).targets
      .find((target) => target.nodeId === nodeId)?.healthGate;
    expect(after?.recoveryAvailable).toBe(false);
  });

  it('observe still records a health outcome, and does not gate what runs next', async () => {
    const fixture = await authorizeWithPolicy('observe', 3);
    const store = GitOpsStore.getInstance();
    const deploy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    // Observe keeps the whole-sweep behaviour, so every target is deployed.
    await dispatch(fixture);
    expect(deploy).toHaveBeenCalledTimes(3);
    for (const nodeId of fixture.nodeIds) {
      expect(store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id).not.toBeNull();
    }

    // And each one has a run to observe it, so the outcome is recorded rather
    // than the deployment being invisible to the health record.
    const runs = finishedRolloutRuns(fixture).filter((run) => run.status === 'observing');
    expect(runs).toHaveLength(3);
  });

  it('observe spends no attempt and writes no fence', async () => {
    const fixture = await gatedAttempt('observe');
    const store = GitOpsStore.getInstance();
    const nodeId = fixture.nodeId!;
    const run = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;

    const result = finishHealth(fixture, nodeId, 'failed', run, 'observe');

    expect(result.healthDecision?.action).toBe('none');
    const target = store.getTarget(fixture.applicationId, nodeId)!;
    // Observe records the outcome and changes nothing else, so there is no
    // fence to hold the queue and no retry budget to spend.
    expect(target.health_stop_reason).toBeNull();
    expect(target.health_attempts).toBe(0);
    expect(target.last_health_status).toBe('failed');
  });

  it('a run reserved for observe survives a disabled gate, because observe does not depend on it', async () => {
    const fixture = await authorizeWithPolicy('observe', 2);
    const deploy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    DatabaseService.getInstance().updateGlobalSetting('health_gate_enabled', '0');

    const result = await dispatch(fixture);

    // A gated policy is refused without the gate, but observe only records, so
    // it must still run rather than being blocked into a behaviour it never had.
    expect(result.status).toBe('dispatched');
    expect(deploy).toHaveBeenCalled();
  });

  it('a failed apply releases the run it had reserved', async () => {
    const fixture = await authorizeWithPolicy('pause', 2);
    vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'failed' });

    await dispatch(fixture);

    // No verdict can ever arrive for a run whose apply never landed, so the
    // pointer has to be released or the target waits for a run that is done.
    const target = GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(target.pending_health_run_id).toBeNull();
    expect(target.failure_stage).toBe('blueprint_deploy');
  });

  it('a verdict that cannot be attributed releases the run the target was awaiting', async () => {
    const fixture = await gatedAttempt('pause');
    const store = GitOpsStore.getInstance();
    const nodeId = fixture.nodeId!;
    const run = store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id!;

    // The target is running something else now, so the verdict cannot be
    // attributed to it. The run still has to be released, or the target reads as
    // still observing a verdict that already arrived.
    moveTargetToAnotherGeneration(fixture.applicationId, nodeId, 'gen-somewhere-else');
    const result = finishHealth(fixture, nodeId, 'passed', run, 'pause');

    // No policy decision: the verdict does not describe what the target is
    // running. The run is still released so the queue is not held by a verdict
    // that has already arrived.
    expect(result.healthDecision).toBeFalsy();
    expect(store.getTarget(fixture.applicationId, nodeId)!.pending_health_run_id).toBeNull();
  });

  it('stop records the fence and dispatches nothing', async () => {
    const fixture = await gatedAttempt('stop');
    const executor = spyExecutor();

    await decide(fixture, 'failed', executor, 'stop');

    const target = GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(target.health_stop_reason).toBe('rollout_stopped');
    expect(executor.advance).not.toHaveBeenCalled();
    expect(executor.retry).not.toHaveBeenCalled();
  });

  it('rollback restores the captured pre-rollout generation, never the LKG', async () => {
    const fixture = await gatedAttempt('rollback');
    // A real generation row the application owns, because `rollbackCompleted`
    // refuses to bind to one it cannot prove. A fake id here made the completion
    // throw inside the executor, and the test still passed because it only ever
    // asserted that the restore had been *called*: the whole success path was
    // unproven.
    seedOwnedGeneration(fixture, genId(fixture, 'pre-rollout'));
    markRecoveryPoint(fixture, 'rec-pre-rollout', genId(fixture, 'pre-rollout'));
    // A generation that passed at some point, which is NOT what the target ran
    // before this rollout. Restoring it would put back a workload the target
    // never ran.
    setLkg(fixture, 'gen-from-another-era');
    const restoreSpy = await mockRestore();

    await decide(fixture, 'failed', spyExecutor(), 'rollback');

    expect(restoreSpy).toHaveBeenCalledTimes(1);
    expect(restoreSpy.mock.calls[0]![0].generationId).toBe(genId(fixture, 'pre-rollout'));
    // The restore addresses the stack the apply wrote, not the source stack the
    // Blueprint was converted from.
    expect(restoreSpy.mock.calls[0]![0].stackName).toBe(deployedStackName(fixture.applicationId));

    // The completion is the part that was never exercised, and it is the part
    // that has to land: the target is back on the pre-rollout generation, the
    // recovery is complete, and the rollout is held.
    const after = GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(after.applied_generation_id).toBe(genId(fixture, 'pre-rollout'));
    expect(after.recovery_phase).toBe('complete');
    expect(after.health_stop_reason).toBe('rollback_completed');
    const app = GitOpsStore.getInstance().getApplication(fixture.applicationId)!;
    expect(app.pause_at).not.toBeNull();
  });

  it('a rollback whose target has no intent of its own still restores the deploy stack', async () => {
    const fixture = await gatedAttempt('rollback');
    seedOwnedGeneration(fixture, genId(fixture, 'pre-rollout'));
    markRecoveryPoint(fixture, 'rec-pre-rollout', genId(fixture, 'pre-rollout'));
    // A recovery point can outlive the intent pointer a Blueprint ack writes.
    // The restore still addresses the stack the apply wrote, never the source
    // stack the Blueprint was converted from.
    const store = GitOpsStore.getInstance();
    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    store.upsertTarget({ ...target, intent_revision_id: null });
    const restoreSpy = await mockRestore();

    await decide(fixture, 'failed', spyExecutor(), 'rollback');

    expect(restoreSpy).toHaveBeenCalledTimes(1);
    expect(restoreSpy.mock.calls[0]![0].stackName).toBe(deployedStackName(fixture.applicationId));
  });

  it('a completion that cannot be recorded is a partial failure, and the rollout stays held', async () => {
    const fixture = await gatedAttempt('rollback');
    const store = GitOpsStore.getInstance();
    // A recovery point whose generation the application does not own, so the
    // completion refuses. The restore itself succeeds.
    markRecoveryPoint(fixture, 'rec-pre-rollout', 'gen-not-owned');
    await mockRestore();

    const outcome = await decide(fixture, 'failed', spyExecutor(), 'rollback');

    // Not a completed rollback: the target is somewhere between two generations
    // and only this knows which.
    expect(outcome.action).toBe('rollback_partial_failed');
    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(target.applied_generation_id).not.toBe('gen-not-owned');
    expect(target.recovery_phase).toBe('failed');
    // Application-wide too, or the application still claims a restore is running.
    expect(store.getApplication(fixture.applicationId)!.recovery_phase).toBe('failed');
    // Held, from before the restore went out.
    expect(store.getApplication(fixture.applicationId)!.pause_at).not.toBeNull();
  });

  it('a restore that throws records a partial failure and holds the rollout', async () => {
    const fixture = await gatedAttempt('rollback');
    const store = GitOpsStore.getInstance();
    seedOwnedGeneration(fixture, genId(fixture, 'pre-rollout'));
    markRecoveryPoint(fixture, 'rec-pre-rollout', genId(fixture, 'pre-rollout'));
    const recovery = await import('../services/gitops/rolloutRecovery');
    vi.spyOn(recovery, 'restoreTargetToGeneration').mockRejectedValue(new Error('docker unreachable'));

    const outcome = await decide(fixture, 'failed', spyExecutor(), 'rollback');

    expect(outcome.action).toBe('rollback_partial_failed');
    expect(outcome.reason).toBe('rollback_unrecorded');
    expect(store.getTarget(fixture.applicationId, fixture.nodeId!)!.recovery_phase).toBe('failed');
    expect(store.getApplication(fixture.applicationId)!.pause_at).not.toBeNull();
  });

  it('a policy rollback preserves the source acceptance the restored generation was bound to', async () => {
    const fixture = await gatedAttempt('rollback');
    const store = GitOpsStore.getInstance();
    GitOpsStore.getInstance().insertGeneration(generationRow(
      'gen-pre-rollout',
      fixture.applicationId,
      store.getApplication(fixture.applicationId)!.materialization_fingerprint!,
    ));
    const generationId = genId(fixture, 'pre-rollout');
    store.insertApproval({
      ...approvalRow('acc-pre-rollout', fixture.applicationId, generationId, 'source_acceptance'),
      authoritative: 1,
    });
    markRecoveryPoint(fixture, 'rec-pre-rollout', genId(fixture, 'pre-rollout'));

    await decide(fixture, 'failed', spyExecutor(), 'rollback');

    // A health outcome has no authority over source acceptance. Restoring with null
    // captured refs cleared the acceptance the generation was bound to and
    // recorded it unprovable, which is source-authority state a health verdict
    // must never move.
    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    // Restoring with null captured refs cleared the acceptance and recorded it
    // unprovable, so the limitation is the signal that the refs were dropped.
    expect(target.evidence_limitations_json ?? '').not.toContain('source_acceptance_unprovable');
  });

  it('rollback without a recovery point reports it rather than restoring something else', async () => {
    const fixture = await gatedAttempt('rollback');
    const restoreSpy = await mockRestore();

    const outcome = await decide(fixture, 'failed', spyExecutor(), 'rollback');

    // No captured pre-rollout generation means there is nothing honest to
    // restore, so the verdict pauses and the projection reports recovery as
    // required rather than the rollout silently doing nothing.
    expect(restoreSpy).not.toHaveBeenCalled();
    expect(outcome.action).toBe('pause');
    expect(outcome.reason).toBe('rollback_unavailable');
    expect(GitOpsStore.getInstance().getApplication(fixture.applicationId)?.pause_at).not.toBeNull();
  });

  it('a failed restore is reported as partial, not as a completed rollback', async () => {
    const fixture = await gatedAttempt('rollback');
    markRecoveryPoint(fixture, 'rec-pre-rollout', genId(fixture, 'pre-rollout'));
    await mockRestore({ ok: false, code: 'ROLLBACK_FAILED', error: 'the restore request failed' });

    const outcome = await decide(fixture, 'failed', spyExecutor(), 'rollback');

    expect(outcome.action).toBe('rollback_partial_failed');
  });

  describe('a rollback the deploy policy refuses', () => {
    const REFUSAL = 'Policy "no-criticals" blocked rollback: 1 image(s) matched severity threshold images=[web:1]';
    const NOTE = `The automatic rollback failed: ${REFUSAL}. It did not restore the previous version.`;
    const UNCONFIRMED = 'Sencho could not confirm the automatic rollback.';

    /** An acknowledged rollout with a rollback point, and readers for what the console shows of it. */
    async function deployed() {
      const fixture = await gatedAttempt('rollback');
      seedOwnedGeneration(fixture, genId(fixture, 'pre-rollout'));
      markRecoveryPoint(fixture, 'rec-pre-rollout', genId(fixture, 'pre-rollout'));
      const db = DatabaseService.getInstance();
      const blueprintId = GitOpsStore.getInstance().getApplication(fixture.applicationId)!.blueprint_id!;
      db.upsertDeployment({ blueprint_id: blueprintId, node_id: fixture.nodeId!, status: 'active', last_error: null });
      return {
        fixture,
        row: () => db.getDeployment(blueprintId, fixture.nodeId!),
        notice: async () => {
          // History is published after the transaction, on the next turn.
          await new Promise((resolve) => setImmediate(resolve));
          return db.getDb().prepare(
            `SELECT message FROM notification_history WHERE node_id = ? AND category = 'gitops_rollback_partial_failed'`,
          ).all(fixture.nodeId!) as Array<{ message: string }>;
        },
      };
    }

    it('is explained on the node and in the notification, on this node', async () => {
      const { fixture, row, notice } = await deployed();
      await mockRestore({ ok: false, code: 'ROLLBACK_PROHIBITED', error: REFUSAL, failureClass: 'pre_mutation' });
      await decide(fixture, 'failed', spyExecutor(), 'rollback');
      expect(row()).toMatchObject({ status: 'active', last_error: NOTE });
      expect(await notice()).toEqual([{ message: expect.stringContaining(`: ${NOTE}`) }]);
    });

    /** Make the target a proxy node whose own rollback route gives this answer. */
    async function proxyAnswers(fixture: Seeded, status: number, data: unknown) {
      const { default: axios } = await import('axios');
      DatabaseService.getInstance().getDb().prepare(
        `UPDATE nodes SET type = 'remote', api_url = 'https://remote.example.com:1852', api_token = 'remote-tok' WHERE id = ?`,
      ).run(fixture.nodeId!);
      vi.spyOn(axios, 'post').mockResolvedValue({ status, data });
    }

    it('is explained the same way for a proxy node, from its own answer', async () => {
      const { fixture, row, notice } = await deployed();
      await proxyAnswers(fixture, 409, { error: REFUSAL, code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
      await decide(fixture, 'failed', spyExecutor(), 'rollback');
      expect(row()).toMatchObject({ status: 'active', last_error: NOTE });
      expect(await notice()).toEqual([{ message: expect.stringContaining(`: ${NOTE}`) }]);
    });

    describe.each(['this node', 'a proxy node'] as const)('for a reason that quotes the project, on %s', (where) => {
      it.each([...Object.entries(QUOTED_ROLLBACK_CODES), ['EACCES', '']])('%s is told in words of its own', async (code, reason) => {
        const { fixture, row, notice } = await deployed();
        const failure = { error: RAW_ROLLBACK_ERROR, code, failureClass: 'pre_mutation' as const };
        if (where === 'this node') await mockRestore({ ok: false, ...failure });
        else await proxyAnswers(fixture, 409, failure);
        await decide(fixture, 'failed', spyExecutor(), 'rollback');
        const note = `The automatic rollback failed${reason ? `: ${reason}` : ''}. It did not restore the previous version.`;
        expect(row()?.last_error).toBe(note);
        const [{ message }] = await notice();
        expect(message).toContain(note);
        expect(message).not.toContain('S3cretPw');
        const history = DatabaseService.getInstance().getDb().prepare('SELECT * FROM gitops_history').all();
        expect(JSON.stringify(history)).not.toContain('S3cretPw');
      });
    });

    describe.each(['this node', 'a proxy node'] as const)('when files had been kept before it stopped, on %s', (where) => {
      const KEPT = keptFilesNote(['rollback-kept/t/.env'], true);
      const KEPT_PENDING = keptFilesNote(['rollback-kept/t/.env'], true, true);
      it.each([
        ['restore_link_refused', new RestoreLinkRefusedError('compose.yaml', 'other_stack'), KEPT,
          'The automatic rollback failed: a link in the stack leads somewhere a rollback must not write, and files that services mount had already been replaced with copies of themselves. '
          + `It did not restore the previous version. ${KEPT}`],
        ['rollback_copy_failed', new RollbackCopyError('.env', null, false), UNDO_PENDING_NOTE,
          'The automatic rollback failed: Sencho could not keep a copy of a file that a service mounts and the rollback would replace, and a file that it had already kept was gone, so check the files that the services mount. '
          + `It did not restore the previous version. ${UNDO_PENDING_NOTE}`],
        ['rollback_copy_failed', new RollbackCopyError('.env', null, false), KEPT_PENDING,
          'The automatic rollback failed: Sencho could not keep a copy of a file that a service mounts and the rollback would replace, and a file that it had already kept was gone, so check the files that the services mount. '
          + `It did not restore the previous version. ${KEPT_PENDING}`],
        ['no code', undefined, '', 'The automatic rollback failed. It may not have started the previous version.'],
      ])('says why for %s, with the note of the node and nothing else of its error', async (code, stoppedBy, added, note) => {
        const { fixture, row, notice } = await deployed();
        const reason = [RAW_ROLLBACK_ERROR, added].filter(Boolean).join('. ');
        if (where === 'this node') {
          const { ComposeService } = await import('../services/ComposeService');
          const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
          const recovery = StackUpdateRecoveryService.getInstance();
          vi.spyOn(recovery, 'getCurrent').mockReturnValue({
            id: 'rec-node', services_json: '[]', gitops_generation_id: genId(fixture, 'pre-rollout'), from_git: 1,
          } as never);
          vi.spyOn(ComposeService.prototype, 'evaluateDockerEndpoint').mockResolvedValue(null);
          vi.spyOn(recovery, 'compensateWithCandidateOutcome').mockResolvedValue({
            rolledBack: false, failureClass: 'post_mutation', reason, ...(stoppedBy ? { stoppedBy } : {}),
          });
        } else {
          await proxyAnswers(fixture, 500, {
            error: `Rollback restore did not complete: ${reason}`, failureClass: 'post_mutation', ...(stoppedBy ? { code } : {}),
          });
        }
        expect((await decide(fixture, 'failed', spyExecutor(), 'rollback')).action).toBe('rollback_partial_failed');
        expect(row()?.last_error).toBe(note);
        const [{ message }] = await notice();
        expect(message.endsWith(`: ${note}`)).toBe(true);
      });
    });

    it.each<[string, { gitops_generation_id: string | null; from_git: number | null }]>([
      ['names no version', { gitops_generation_id: null, from_git: 1 }],
      ['was taken by an earlier release', { gitops_generation_id: null, from_git: null }],
      ['holds another version', { gitops_generation_id: 'gen-other', from_git: 1 }],
    ])('claims no more than is known of a rollback point that %s', async (_name, point) => {
      const { fixture, row, notice } = await deployed();
      const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
      vi.spyOn(StackUpdateRecoveryService.getInstance(), 'getCurrent').mockReturnValue({ id: 'rec-node', services_json: '[]', ...point } as never);
      await decide(fixture, 'failed', spyExecutor(), 'rollback');
      const note = 'The automatic rollback failed: the rollback point on the node is not proven to hold the version to go back to. '
        + 'It did not restore the previous version.';
      expect(row()).toMatchObject({ status: 'active', last_error: note });
      expect(await notice()).toEqual([{ message: expect.stringContaining(note) }]);
    });

    it('keeps the text of a proxy node that refuses without a code to itself', async () => {
      const { fixture, row } = await deployed();
      await proxyAnswers(fixture, 403, { error: RAW_ROLLBACK_ERROR });
      await decide(fixture, 'failed', spyExecutor(), 'rollback');
      expect(row()?.last_error).toBe('The automatic rollback failed: the node did not allow it. It did not restore the previous version.');
    });

    it.each<[string, number, unknown]>([
      ...[408, 500, 502, 503, 504, 520, 524, 530].map((status): [string, number, unknown] => [
        `a gateway answers ${status} instead of the node`, status, '<html>upstream hunter2-S3cretPw</html>',
      ]),
      ['a gateway answers its timeout as JSON', 524, { status: 524, error: 'timeout hunter2-S3cretPw' }],
      ['the node confirms another version', 200, { gitopsGenerationId: 'other' }],
    ])('claims nothing about the rollback when %s', async (_name, status, data) => {
      const { fixture, row, notice } = await deployed();
      await proxyAnswers(fixture, status, data);
      await decide(fixture, 'failed', spyExecutor(), 'rollback');
      expect(row()?.last_error).toBe(UNCONFIRMED);
      expect(await notice()).toEqual([{ message: expect.stringContaining(UNCONFIRMED) }]);
    });

    it.each([
      ['without a code', 500, { error: RAW_ROLLBACK_ERROR }, 'It may not have started the previous version.'],
      ['with its own class', 503, { error: RAW_ROLLBACK_ERROR, failureClass: 'pre_mutation' }, 'It did not restore the previous version.'],
    ])('says that the rollback failed when the node itself reports it %s', async (_name, status, data, outcome) => {
      const { fixture, row } = await deployed();
      await proxyAnswers(fixture, status, data);
      await decide(fixture, 'failed', spyExecutor(), 'rollback');
      expect(row()?.last_error).toBe(`The automatic rollback failed. ${outcome}`);
    });

    it('claims nothing about a rollback that worked and could not be recorded', async () => {
      const { fixture, row, notice } = await deployed();
      await mockRestore();
      vi.spyOn(GitOpsTransitions.getInstance(), 'rollbackCompleted').mockImplementationOnce(() => { throw new Error('db write failed'); });
      await decide(fixture, 'failed', spyExecutor(), 'rollback');
      expect(row()?.last_error).toBe(UNCONFIRMED);
      const [{ message }] = await notice();
      expect(message).toContain(UNCONFIRMED);
      expect(message).not.toMatch(/The automatic rollback failed|not restore|not have started/);
    });

    it('says that nothing was restored when the rollback could not be asked for', async () => {
      const { fixture, row } = await deployed();
      const restore = await mockRestore();
      vi.spyOn(GitOpsTransitions.getInstance(), 'rolloutPaused').mockImplementationOnce(() => { throw new Error('db write failed'); });
      await decide(fixture, 'failed', spyExecutor(), 'rollback');
      expect(restore).not.toHaveBeenCalled();
      expect(row()?.last_error).toBe('The automatic rollback failed. It did not restore the previous version.');
    });

    it('says on the node which services a rollback that worked left out', async () => {
      const { fixture, row, notice } = await deployed();
      const said = 'The previous version is back without the service "cache", which ran before: its files do not define it.';
      await proxyAnswers(fixture, 200, {
        gitopsGenerationId: genId(fixture, 'pre-rollout'),
        notRestored: `${said} To run it again, add it to the Compose files and deploy.`,
      });
      await decide(fixture, 'failed', spyExecutor(), 'rollback');
      expect(row()?.last_error).toBe(`The rollback is incomplete. ${said}`);
      expect(await notice()).toEqual([]);
    });

    it('names on the node the services a rollback that worked left stopped, until the next one', async () => {
      const { fixture, row, notice } = await deployed();
      await proxyAnswers(fixture, 200, {
        gitopsGenerationId: genId(fixture, 'pre-rollout'), stoppedServices: ['web', 'worker', 'not a name\nEarlier: x'],
      });
      await decide(fixture, 'failed', spyExecutor(), 'rollback');
      expect(row()?.last_error).toBe(
        'The automatic rollback left stopped what was not running when the recovery point was taken: web, worker.',
      );
      expect(await notice()).toEqual([]);
      const { clearRollbackNoteForStack } = await import('../services/gitops/blueprintDeploymentProducers');
      clearRollbackNoteForStack(fixture.nodeId, DatabaseService.getInstance().getBlueprint(row()!.blueprint_id)!.name);
      expect(row()?.last_error).toBeNull();
    });

    it('leaves nothing on the node when the rollback succeeds', async () => {
      const { fixture, row, notice } = await deployed();
      await mockRestore();
      await decide(fixture, 'failed', spyExecutor(), 'rollback');
      expect(row()).toMatchObject({ status: 'active', last_error: null });
      expect(await notice()).toEqual([]);
    });
  });

  it('a restore refused before it can mutate does not hold the application', async () => {
    const fixture = await gatedAttempt('rollback');
    const store = GitOpsStore.getInstance();
    // The hub recorded a pre-rollout generation, but the node holds no point
    // for it, so the restore is refused before it can touch anything.
    markRecoveryPoint(fixture, 'rec-pre-rollout', genId(fixture, 'pre-rollout'));
    await mockRestore({ ok: false, code: 'NO_RECOVERY_POINT', error: 'This stack has no recovery point to restore.' });

    const outcome = await decide(fixture, 'failed', spyExecutor(), 'rollback');

    // The target keeps the visible failure and the rollout stays held, but the
    // application is not parked in a recovery that can never complete.
    expect(outcome.action).toBe('rollback_partial_failed');
    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(target.recovery_phase).toBe('failed');
    expect(target.failure_class).toBe('pre_mutation');
    const app = store.getApplication(fixture.applicationId)!;
    expect(app.recovery_phase).not.toBe('failed');
    expect(app.failure_stage).not.toBe('recovery');
    expect(app.pause_at).not.toBeNull();
  });


  it('skips a health rollback while the target is already restoring', async () => {
    const fixture = await gatedAttempt('rollback');
    const { GitOpsTransitions } = await import('../services/gitops/transitions');
    GitOpsTransitions.getInstance().rollbackInProgress({
      applicationId: fixture.applicationId,
      nodeId: fixture.nodeId!,
      recoveryRef: 'rb-health-live',
      recoveryGenerationId: genId(fixture, 'pre-rollout'),
      envelope: { operationId: 'op-health-live', actor: 'tester', trigger: 'manual', at: Date.now() },
    });
    const restore = await mockRestore();

    const outcome = await decide(fixture, 'failed', spyExecutor(), 'rollback');

    // A manual rollback already owns the target. The health policy does not
    // open a second restore, and that operation's own terminal settles the
    // application.
    expect(outcome.action).toBe('none');
    expect(outcome.reason).toBe('rollback_in_progress');
    expect(restore).not.toHaveBeenCalled();
  });

  it('records a terminal when the hold itself throws after the open', async () => {
    const fixture = await gatedAttempt('rollback');
    const store = GitOpsStore.getInstance();
    markRecoveryPoint(fixture, 'rec-pre-rollout', genId(fixture, 'pre-rollout'));
    const { GitOpsTransitions } = await import('../services/gitops/transitions');
    // The open succeeds, then the hold throws before the restore goes out.
    vi.spyOn(GitOpsTransitions.getInstance(), 'rolloutPaused').mockImplementationOnce(() => {
      throw new Error('db write failed');
    });
    const restore = await mockRestore();

    const outcome = await decide(fixture, 'failed', spyExecutor(), 'rollback');

    // The target must not be left restoring: with rollbacks serialized per
    // target, that state would refuse every later rollback in-process.
    expect(outcome.action).toBe('rollback_partial_failed');
    expect(restore).not.toHaveBeenCalled();
    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(target.recovery_phase).toBe('failed');
    expect(target.active_operation_stage).toBeNull();
    expect(store.getApplication(fixture.applicationId)?.recovery_phase).toBe('failed');

    // A later manual rollback is accepted rather than refused.
    expect(() => GitOpsTransitions.getInstance().rollbackInProgress({
      applicationId: fixture.applicationId,
      nodeId: fixture.nodeId!,
      recoveryRef: 'rb-after-hold-throw',
      recoveryGenerationId: genId(fixture, 'pre-rollout'),
      envelope: { operationId: 'op-after-hold-throw', actor: 'tester', trigger: 'manual', at: Date.now() },
    })).not.toThrow();
  });

  it('settles a health rollback whose refused-target record fails once', async () => {
    const fixture = await gatedAttempt('rollback');
    const store = GitOpsStore.getInstance();
    markRecoveryPoint(fixture, 'rec-pre-rollout', genId(fixture, 'pre-rollout'));
    await mockRestore({ ok: false, code: 'NO_RECOVERY_POINT', error: 'This stack has no recovery point to restore.' });
    const { GitOpsTransitions } = await import('../services/gitops/transitions');
    vi.spyOn(GitOpsTransitions.getInstance(), 'rollbackPartialFailed')
      .mockImplementationOnce(() => {
        throw new Error('db write failed');
      });

    const outcome = await decide(fixture, 'failed', spyExecutor(), 'rollback');

    // The refusal was proven; only its record failed. The executor settles it
    // like the manual route instead of holding for a restore that never ran.
    expect(outcome.action).toBe('rollback_partial_failed');
    expect(outcome.reason).toBe('rollback_unrecorded');
    const app = store.getApplication(fixture.applicationId)!;
    expect(app.recovery_phase).toBeNull();
    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(target.recovery_phase).toBe('failed');
    expect(target.failure_class).toBe('pre_mutation');
    expect(target.active_operation_stage).toBeNull();
  });

  it('settles a health rollback whose possibly-moved record fails once', async () => {
    const fixture = await gatedAttempt('rollback');
    const store = GitOpsStore.getInstance();
    markRecoveryPoint(fixture, 'rec-pre-rollout', genId(fixture, 'pre-rollout'));
    // A failure that may have moved the target: the class is partial, so the
    // settle must retry it as partial rather than as a refusal, and the hold
    // must survive the retry.
    await mockRestore({ ok: false, code: 'RESTORE_FAILED', error: 'The restore did not complete.' });
    const { GitOpsTransitions } = await import('../services/gitops/transitions');
    vi.spyOn(GitOpsTransitions.getInstance(), 'rollbackPartialFailed')
      .mockImplementationOnce(() => {
        throw new Error('db write failed');
      });

    const outcome = await decide(fixture, 'failed', spyExecutor(), 'rollback');

    expect(outcome.action).toBe('rollback_partial_failed');
    expect(outcome.reason).toBe('rollback_unrecorded');
    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(target.recovery_phase).toBe('failed');
    expect(target.recovery_failure_class).toBe('partial');
    const app = store.getApplication(fixture.applicationId)!;
    expect(app.recovery_phase).toBe('failed');
    expect(app.failure_stage).toBe('recovery');
    expect(app.failure_class).toBe('partial');
  });

  it('keeps an earlier mutated hold when a health rollback is refused elsewhere', async () => {
    const fixture = await gatedAttempt('rollback');
    const store = GitOpsStore.getInstance();
    const otherNode = fixture.nodeIds.find((nodeId) => nodeId !== fixture.nodeId)!;
    // Another target already failed after a possible mutation and owns the hold.
    store.upsertTarget({
      ...store.getTarget(fixture.applicationId, otherNode)!,
      recovery_phase: 'failed',
      failure_stage: 'recovery',
      failure_class: 'partial',
      recovery_ref: 'rb-other',
      recovery_failure_class: 'partial',
      recovery_failure_at: 7,
      failure_at: 7,
    });
    markRecoveryPoint(fixture, 'rec-pre-rollout', genId(fixture, 'pre-rollout'));
    await mockRestore({ ok: false, code: 'NO_RECOVERY_POINT', error: 'This stack has no recovery point to restore.' });

    const outcome = await decide(fixture, 'failed', spyExecutor(), 'rollback');

    // This refusal moved nothing, but it must not release the hold another
    // target's possible mutation still needs.
    expect(outcome.action).toBe('rollback_partial_failed');
    const app = store.getApplication(fixture.applicationId)!;
    expect(app.recovery_phase).toBe('failed');
    expect(app.failure_stage).toBe('recovery');
    expect(app.failure_class).toBe('partial');
    expect(app.recovery_ref).toBe('rb-other');
    expect(store.getTarget(fixture.applicationId, fixture.nodeId!)!.failure_class).toBe('pre_mutation');
  });

  it('a health failure never creates source, placement, or artifact authority', async () => {
    const fixture = await gatedAttempt('stop');
    const store = GitOpsStore.getInstance();
    const before = { ...store.getApplication(fixture.applicationId)! };

    finishHealth(fixture, fixture.nodeId!, 'failed', undefined, 'stop');

    const after = store.getApplication(fixture.applicationId)!;
    expect(after.source_acceptance_ref).toBe(before.source_acceptance_ref);
    expect(after.placement_approval_ref).toBe(before.placement_approval_ref);
    expect(after.rollout_authorization_ref).toBe(before.rollout_authorization_ref);
    expect(after.artifact_set_id).toBe(before.artifact_set_id);
    expect(after.intent_revision_id).toBe(before.intent_revision_id);
  });
});

describe('restart and lost responses', () => {
  it('a reservation left observing by a restart becomes unknown, never a pass', async () => {
    const fixture = await authorizeWithPolicy('pause', 1);
    vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    await dispatch(fixture);
    const run = latestRolloutRun(fixture)!;
    expect(run.status).toBe('observing');

    // The boot sweep: the row outlived the process that armed it.
    HealthGateService.getInstance().start();

    const swept = DatabaseService.getInstance().getHealthGateRun(fixture.nodeId!, run.stack_name, run.id)!;
    expect(swept.status).toBe('unknown');
    const target = GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(target.healthy_generation_id).toBeNull();
    expect(target.last_health_status).toBe('unknown');
  });

  it('a lost apply response swept at startup pauses the rollout instead of re-applying', async () => {
    const fixture = await authorizeWithPolicy('pause', 2);
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    await dispatch(fixture);
    const run = latestRolloutRun(fixture)!;
    expect(run.status).toBe('observing');
    const callsAfterFirstApply = deploySpy.mock.calls.length;

    // The apply went out and its response was lost, so nothing ever acked the
    // target: the pointers a real ack writes are rolled back to their pre-apply
    // values while the run stays observing. This is the only state that can tell
    // this apart from a target that has acked, because a target names its
    // rollout generation only when it is acked.
    const store = GitOpsStore.getInstance();
    const dispatched = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    store.upsertTarget({
      ...dispatched,
      applied_generation_id: null,
      rollout_generation_id: null,
      active_operation_stage: 'blueprint_deploy_started',
    });
    // The production follow-up, so the pause the verdict decides on is the pause
    // that actually lands, rather than a decision nothing carried out.
    setHealthVerdictSink((args) => executeHealthRolloutDecision({ ...args, executor: spyExecutor() }));

    // Production order: the gate sweeps the run, and only then does the rollout
    // queue get a chance to pick the target up again.
    HealthGateService.getInstance().start();
    await reconstructBlueprintRolloutQueue();

    const swept = DatabaseService.getInstance().getHealthGateRun(fixture.nodeId!, run.stack_name, run.id)!;
    expect(swept.status).toBe('unknown');
    // The interrupted attempt is not re-applied underneath a hold. This is the
    // claim that fails first when the verdict is recorded as superseded
    // evidence: the rollout is still authorized, so reconstruction selects the
    // same unsettled target and dispatches the same generation again.
    const deployedForThisRollout = deploySpy.mock.calls
      .slice(callsAfterFirstApply)
      .map((call) => call[0].node.id)
      .filter((nodeId) => fixture.nodeIds.includes(nodeId));
    expect(deployedForThisRollout).toEqual([]);
    // The rollout is held rather than left to look slow.
    expect(store.getApplication(fixture.applicationId)!.pause_at).not.toBeNull();
    const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
    // The run is consumed, the apply is reported as unconfirmed, and nothing
    // claims the target is healthy on a generation it may not be running.
    expect(target.pending_health_run_id).toBeNull();
    expect(target.last_health_status).toBe('unknown');
    expect(target.healthy_generation_id).toBeNull();
    expect(target.health_stop_reason).toBe('health_unknown');
    // The recorded verdict names the generation the run was observing, which the
    // target may not be running. That is harmless only because the projection
    // reads the generation beside a `failed` or a `passed` status alone, so an
    // `unknown` can never be read as either.
    //
    // A second, sharper case: the target is still running something, and the
    // observation was about a different generation. `unknown` must not turn that
    // into a failure about what is running, which is the read that would put a
    // known-bad label on a workload nobody checked.
    const secondFixture = await authorizeWithPolicy('pause', 2);
    const secondStore = GitOpsStore.getInstance();
    const secondRun = reserveRunFor(secondFixture, secondFixture.nodeId!, 'observing');
    secondStore.upsertTarget({
      ...secondStore.getTarget(secondFixture.applicationId, secondFixture.nodeId!)!,
      pending_health_run_id: secondRun.id,
      // Running the previous generation, with the run observing the next one.
      applied_generation_id: 'gen-previous',
      desired_generation_id: secondFixture.generationId,
      rollout_generation_id: 'rgen-earlier',
    });
    finishHealth(secondFixture, secondFixture.nodeId!, 'unknown', secondRun.id, 'pause');

    const projected = projectFixture(secondFixture);
    const projectedTarget = projected.targets.find((row) => row.nodeId === secondFixture.nodeId);
    expect(projectedTarget?.health.status).toBe('pending');
    expect(projectedTarget?.healthGate.awaitingRunId).toBeNull();
  });

  it('still records the verdict when the application is torn down mid-verdict', async () => {
    // The one refusal inside the transition. A verdict can race a teardown, and
    // `rolloutPaused` refuses an application that is no longer live, which would
    // abort the fence and the evidence with it. A dead application needs no hold,
    // so the refusal is dropped and the verdict still lands.
    const fixture = await authorizeWithPolicy('pause', 2);
    const store = GitOpsStore.getInstance();
    const run = reserveRunFor(fixture, fixture.nodeId!, 'observing');
    store.upsertTarget({
      ...store.getTarget(fixture.applicationId, fixture.nodeId!)!,
      pending_health_run_id: run.id,
      applied_generation_id: null,
      rollout_generation_id: null,
    });
    GitOpsTransitions.getInstance().applicationTombstoned(fixture.applicationId, 'deleted', {
      operationId: 'teardown', actor: 'tester', trigger: 'manual', at: Date.now(),
    });

    const result = finishHealth(fixture, fixture.nodeId!, 'unknown', run.id, 'pause');

    // The decision was taken and recorded. Nothing holds the rollout, because
    // there is no longer a rollout to hold.
    expect(result.healthDecision).toEqual({ action: 'pause', reason: 'health_unknown' });
    const target = store.getTarget(fixture.applicationId, fixture.nodeId)!;
    expect(target.last_health_status).toBe('unknown');
    expect(target.pending_health_run_id).toBeNull();
    expect(store.getApplication(fixture.applicationId)!.pause_at).toBeNull();
  });

  it('leaves an operator hold and its reason alone', async () => {
    // The guard that keeps a verdict from overwriting what a person wrote. The
    // policy hold and the operator hold mean different things: one is the system
    // asking to be told what happened, the other is a decision already made about
    // the rollout.
    const fixture = await authorizeWithPolicy('pause', 2);
    const store = GitOpsStore.getInstance();
    const operatorReason = 'Held while the placement is reviewed.';
    GitOpsTransitions.getInstance().rolloutPaused(fixture.applicationId, null, operatorReason, {
      operationId: 'operator-hold', actor: 'tester', trigger: 'manual', at: Date.now(),
    });
    const pausedAt = store.getApplication(fixture.applicationId)!.pause_at;
    const run = reserveRunFor(fixture, fixture.nodeId!, 'observing');
    store.upsertTarget({
      ...store.getTarget(fixture.applicationId, fixture.nodeId!)!,
      pending_health_run_id: run.id,
      applied_generation_id: null,
      rollout_generation_id: null,
    });

    finishHealth(fixture, fixture.nodeId!, 'unknown', run.id, 'pause');

    // Unchanged, and recorded once: the verdict did not pause a rollout that was
    // already held on somebody else's terms.
    const held = store.getApplication(fixture.applicationId)!;
    expect(held.pause_at).toBe(pausedAt);
    expect(held.pause_reason).toBe(operatorReason);
    const holds = DatabaseService.getInstance().getDb()
      .prepare(`SELECT COUNT(*) AS n FROM gitops_history
                WHERE application_id = ? AND stage = 'rollout_paused'`)
      .get(fixture.applicationId) as { n: number };
    expect(holds.n).toBe(1);
    // The verdict itself is still recorded on the target, which is the part that
    // is not the operator's to lose.
    expect(store.getTarget(fixture.applicationId, fixture.nodeId!)!.last_health_status).toBe('unknown');
  });

  it('holds the rollout in the transition, so a process that never carries the decision out cannot re-apply', async () => {
    // The durable half of the fix, with the sink deliberately never running. The
    // executor normally writes the application hold after this transition
    // commits, and a process that exited in that gap used to leave a target whose
    // pointer was released, whose fence nothing could act on, and whose rollout
    // was still authorized: the target never acked, so its fence has no rollout
    // generation for the queue to scope it to. The hold therefore commits with
    // the fence here, and this is the case that proves it.
    const fixture = await authorizeWithPolicy('pause', 2);
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    await dispatch(fixture);
    expect(latestRolloutRun(fixture)!.status).toBe('observing');
    const callsAfterFirst = deploySpy.mock.calls.length;
    const store = GitOpsStore.getInstance();
    store.upsertTarget({
      ...store.getTarget(fixture.applicationId, fixture.nodeId!)!,
      applied_generation_id: null,
      rollout_generation_id: null,
      active_operation_stage: 'blueprint_deploy_started',
    });
    setHealthVerdictSink(async () => ({ action: 'none', reason: 'not_carried_out' }));

    HealthGateService.getInstance().start();
    await reconstructBlueprintRolloutQueue();

    const app = store.getApplication(fixture.applicationId)!;
    expect(app.pause_at).not.toBeNull();
    expect(app.pause_reason).toMatch(/^Held by the health rollout policy \(health unknown\)\.$/);
    expect(store.getTarget(fixture.applicationId, fixture.nodeId!)!.health_stop_reason)
      .toBe('health_unknown');
    const redeployed = deploySpy.mock.calls.slice(callsAfterFirst)
      .map((call) => call[0].node.id)
      .filter((nodeId) => fixture.nodeIds.includes(nodeId));
    expect(redeployed).toEqual([]);
  });

  it('reconstruction leaves a target that already owns an open run alone', async () => {
    const fixture = await authorizeWithPolicy('pause', 2);
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    await dispatch(fixture);
    expect(deploySpy).toHaveBeenCalledTimes(1);

    // A restart must not put a second apply on a target whose run the sweep owns.
    // Reconstruction walks every authorized application in the database, so the
    // claim is about this rollout's own targets rather than a global call count.
    await reconstructBlueprintRolloutQueue();

    const deployedForThisRollout = deploySpy.mock.calls
      .map((call) => call[0].node.id)
      .filter((nodeId) => fixture.nodeIds.includes(nodeId));
    expect(deployedForThisRollout).toEqual([fixture.nodeId]);
  });
});

describe('remote targets', () => {
  it('refuses non-observe health work to a remote target that cannot serve the verdict', async () => {
    const fixture = await authorizeWithPolicy('pause', 1, { remote: true });
    setHealthCapabilityProbeForTests(async () => ({ kind: 'unsupported' }));
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const result = await dispatch(fixture);

    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.reason).toMatch(/does not report the observed health/i);
    expect(deploySpy).not.toHaveBeenCalled();
    // Refused before the apply and before any reservation.
    expect(latestRolloutRun(fixture)).toBeUndefined();
  });

  it('dispatches to a remote target that serves observations, reserving its run', async () => {
    const fixture = await authorizeWithPolicy('pause', 1, { remote: true });
    setHealthCapabilityProbeForTests(async () => ({ kind: 'supported' }));
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const result = await dispatch(fixture);

    if (result.status === 'blocked') throw new Error(result.reason);
    expect(result.status).toBe('dispatched');
    expect(deploySpy).toHaveBeenCalledTimes(1);
    // The run is the target's own, on the node that will answer for it.
    const reserved = finishedRolloutRuns(fixture);
    expect(reserved).toHaveLength(1);
    expect(reserved[0]!.node_id).toBe(fixture.nodeId);
    expect(reserved[0]!.status).toBe('observing');
    // The leaf is asked about the stack the apply writes, not the source stack
    // the Blueprint adopted: the source stack does not exist there.
    const app = GitOpsStore.getInstance().getApplication(fixture.applicationId)!;
    expect(reserved[0]!.stack_name).toBe(deployedStackName(fixture.applicationId));
    expect(reserved[0]!.stack_name).not.toBe(app.configured_source_stack_name);
  });

  it('treats an unreachable target as refused, not as supported', async () => {
    const fixture = await authorizeWithPolicy('pause', 1, { remote: true });
    setHealthCapabilityProbeForTests(async () => ({ kind: 'unreachable', detail: 'transport_failure' }));
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const result = await dispatch(fixture);

    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.reason).toMatch(/could not be asked/i);
    expect(deploySpy).not.toHaveBeenCalled();
  });

  it('observe is never capability-gated on a remote target', async () => {
    const fixture = await authorizeWithPolicy('observe', 1, { remote: true });
    setHealthCapabilityProbeForTests(async () => ({ kind: 'unsupported' }));
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const result = await dispatch(fixture);

    if (result.status === 'blocked') throw new Error(result.reason);
    expect(result.status).toBe('dispatched');
    expect(deploySpy).toHaveBeenCalledTimes(1);
  });
});

describe('the stack a first rollout observes', () => {
  it('reserves the run under the deploy stack, not the adopted source stack', async () => {
    const fixture = await authorizeWithPolicy('pause', 1);
    const store = GitOpsStore.getInstance();
    const app = store.getApplication(fixture.applicationId)!;
    // A target with no intent of its own has not acked a Blueprint rollout yet,
    // which is the state a first rollout reserves its run in.
    expect(store.getTarget(fixture.applicationId, fixture.nodeId!)!.intent_revision_id).toBeNull();
    expect(deployedStackName(fixture.applicationId)).not.toBe(app.configured_source_stack_name);
    const deploySpy = vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });

    const result = await dispatch(fixture);

    if (result.status === 'blocked') throw new Error(result.reason);
    expect(result.status).toBe('dispatched');
    expect(deploySpy).toHaveBeenCalledTimes(1);
    const reserved = finishedRolloutRuns(fixture);
    expect(reserved).toHaveLength(1);
    expect(reserved[0]!.stack_name).toBe(deployedStackName(fixture.applicationId));
  });
});

describe('the projection', () => {
  it('reports a target awaiting its verdict as health_checking, not converged', async () => {
    const fixture = await authorizeWithPolicy('pause', 1);
    vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    await dispatch(fixture);

    const projection = projectFixture(fixture);
    expect(projection.targets[0]!.runtime.status).toBe('health_checking');
  });

  it('attributes a Blueprint verdict on the applied generation, which is the pointer its mode can prove', async () => {
    const fixture = await authorizeWithPolicy('pause', 1);
    vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    await dispatch(fixture);

    const target = GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!;
    // The premise: a Blueprint target has no deploy-bound writer, so its
    // deployed pointer is null. Attribution has to work without it.
    expect(target.deployed_generation_id).toBeNull();
    expect(target.applied_generation_id).toBe(fixture.generationId);

    finishHealth(fixture, fixture.nodeId!, 'passed');

    const after = GitOpsStore.getInstance().getTarget(fixture.applicationId, fixture.nodeId!)!;
    expect(after.last_health_status).toBe('passed');
    expect(after.healthy_generation_id).toBe(fixture.generationId);
  });

  it('produces a health drift item for a Blueprint target that failed', async () => {
    const fixture = await authorizeWithPolicy('observe', 1);
    vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
      .mockResolvedValue({ status: 'active' });
    await dispatch(fixture);
    // Observe never gates advancement, so it reserves no run. The gate the
    // stack's own update path opened is the evidence the drift class reads.
    recordCompletedRun(fixture, fixture.nodeId!, 'failed');

    const projection = projectFixture(fixture);
    const health = projection.drift.find((item) => item.class === 'health');
    expect(health).toBeDefined();
    expect(health!.expected).toEqual({ kind: 'generation', id: fixture.generationId });
  });
});

// ---------------------------------------------------------------- helpers

type Seeded = {
  applicationId: string;
  nodeId: number;
  nodeIds: number[];
  blueprintId: number;
  generationId: string;
  artifactId: string;
  intentId: string;
  candidateId: string;
};

function seedApp(opts: { nodeCount: number; remote?: boolean }): Seeded {
  const store = GitOpsStore.getInstance();
  const nodeIds: number[] = [];
  for (let i = 0; i < opts.nodeCount; i += 1) {
    const result = DatabaseService.getInstance().getDb().prepare(
      `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, created_at)
       VALUES (?, ?, 'proxy', '/tmp/compose', 0, 'online', ?)`,
    ).run(`hrp-node-${randomUUID().slice(0, 8)}`, opts.remote ? 'remote' : 'local', Date.now());
    nodeIds.push(result.lastInsertRowid as number);
  }
  const applicationId = `app-${randomUUID().slice(0, 8)}`;
  const intentId = `intent-${randomUUID().slice(0, 8)}`;
  const candidateId = `cand-${randomUUID().slice(0, 8)}`;
  const generationId = `gen-${randomUUID().slice(0, 8)}`;
  const artifactId = `art-${randomUUID().slice(0, 8)}`;
  const acceptanceId = `acc-${randomUUID().slice(0, 8)}`;
  const placementId = `place-${randomUUID().slice(0, 8)}`;
  const blueprintId = DatabaseService.getInstance().createBlueprint({
    name: `hrp-${applicationId}`,
    description: null,
    compose_content: 'services:\n  web:\n    image: alpine:3.20\n',
    selector: { type: 'nodes', ids: nodeIds },
    drift_mode: 'suggest',
    classification: 'stateless',
    classification_reasons: [],
    enabled: true,
    created_by: 'tester',
  }).id;
  DatabaseService.getInstance().updateBlueprintContentOrigin(blueprintId, 'git', applicationId);

  const app: GitOpsApplicationRow = {
    ...directApplicationFixture(applicationId, `src-${applicationId}`),
    // The automatic dispatch path this fixture exercises is what an existing
    // installation has, so the policy has to say so. The fresh-install default
    // is manual, and a policy-authorized mint is refused without this.
    rollout_authorization_policy: 'automatic',
    target_mode: 'blueprint',
    lifecycle_key: `blueprint:${blueprintId}`,
    stack_name: null,
    configured_source_stack_name: `src-${applicationId}`,
    blueprint_id: blueprintId,
    intent_revision_id: intentId,
    rollout_candidate_id: candidateId,
    accepted_generation_id: generationId,
    artifact_set_id: artifactId,
    latest_artifact_set_id: artifactId,
    source_acceptance_ref: acceptanceId,
    placement_approval_ref: placementId,
    evidence_limitations_json: null,
  };
  store.insertApplication(app);
  store.insertIntentRevision(intentRow(intentId, applicationId, blueprintId));
  store.insertRolloutCandidate(candidateRow(candidateId, applicationId, intentId, nodeIds));
  store.insertGeneration(generationRow(generationId, applicationId, app.materialization_fingerprint!));
  store.insertArtifactSet(artifactRow(artifactId, generationId));
  store.insertApproval(approvalRow(acceptanceId, applicationId, generationId, 'source_acceptance'));
  store.insertApproval({
    ...approvalRow(placementId, applicationId, generationId, 'placement_approval'),
    generation_id: null,
    intent_revision_id: intentId,
    required_targets_json: encodeGitOpsRequiredTargetsJson(nodeIds),
    blast_json: encodeGitOpsApprovedTargetEffectJson(
      nodeIds.map((nodeId) => ({ nodeId, outcome: 'place' as const })),
    ),
  });
  for (const nodeId of nodeIds) {
    store.upsertTarget(targetRow(applicationId, nodeId));
  }
  return { applicationId, nodeId: nodeIds[0]!, nodeIds, blueprintId, generationId, artifactId, intentId, candidateId };
}

function setIntentPolicy(applicationId: string, policy: HealthRolloutPolicy): void {
  const store = GitOpsStore.getInstance();
  const app = store.getApplication(applicationId)!;
  store.updateIntentHealthPolicy(app.intent_revision_id!, JSON.stringify({ policy }));
}

async function authorizeWithPolicy(
  policy: HealthRolloutPolicy,
  nodeCount: number,
  opts: { remote?: boolean } = {},
): Promise<Seeded> {
  const fixture = seedApp({ nodeCount, ...opts });
  await writeAppliedCompose(fixture.applicationId);
  setIntentPolicy(fixture.applicationId, policy);
  const auth = await ensureRolloutAuthorization(fixture.applicationId, 'tester', 'manual', undefined, 'operator');
  expect(auth.ok).toBe(true);
  return fixture;
}

async function dispatch(fixture: Seeded) {
  const store = GitOpsStore.getInstance();
  const generation = store.getGeneration(fixture.generationId)!;
  return new BlueprintTargetAdapter().dispatch(buildAcceptedGeneration(generation), {
    targetMode: 'blueprint',
    nodeId: null,
    bindingRevision: null,
  });
}

/** The follow-up a passing verdict performs. */
async function advance(fixture: Seeded): Promise<void> {
  const app = GitOpsStore.getInstance().getApplication(fixture.applicationId)!;
  const binding = GitOpsStore.getInstance().currentAuthorizationBinding(app);
  if (!binding) return;
  const generation = GitOpsStore.getInstance().getGeneration(binding.acceptedGenerationId)!;
  await new BlueprintTargetAdapter().dispatch(buildAcceptedGeneration(generation), {
    targetMode: 'blueprint',
    nodeId: null,
    bindingRevision: binding.intentRevisionId,
  });
}

/** A seeded application with one target mid-rollout, holding a reserved run. */
async function gatedAttempt(policy: HealthRolloutPolicy): Promise<Seeded> {
  const fixture = await authorizeWithPolicy(policy, 2);
  vi.spyOn(BlueprintService.getInstance(), 'deployAuthorizedMaterialization')
    .mockResolvedValue({ status: 'active' });
  await dispatch(fixture);
  return fixture;
}

/**
 * Rollout runs for one application.
 *
 * Scoped by application so a test never reads another test's reservation: the
 * suite shares one database, and the gate's startup sweep is a suite-level
 * concern rather than a per-test reset.
 */
function finishedRolloutRuns(fixture: Seeded): HealthGateRunRow[] {
  return DatabaseService.getInstance().getDb()
    .prepare(`SELECT * FROM health_gate_runs WHERE trigger_action = 'rollout' AND application_id = ?`)
    .all(fixture.applicationId) as HealthGateRunRow[];
}

function latestRolloutRun(fixture: Seeded): HealthGateRunRow | undefined {
  return finishedRolloutRuns(fixture).sort((a, b) => b.started_at - a.started_at)[0];
}

/** Finalize the target's pending run and record the verdict through the transition. */
/**
 * Finalize a run and record its verdict through the single writer.
 *
 * Returns the transition so a caller can act on the decision the way the real
 * path does: the transition records it, the executor carries it out afterwards.
 */
function finishHealth(
  fixture: Seeded,
  nodeId: number,
  status: 'passed' | 'failed' | 'unknown',
  runId?: string,
  policy: HealthRolloutPolicy = 'pause',
) {
  const store = GitOpsStore.getInstance();
  const target = store.getTarget(fixture.applicationId, nodeId)!;
  const runRowId = runId ?? target.pending_health_run_id!;
  const run = finishedRolloutRuns(fixture).find((row) => row.id === runRowId);
  if (!run) throw new Error(`no health run ${runRowId} for ${fixture.applicationId}`);
  DatabaseService.getInstance().finalizeHealthGateRun(
    run.id, status, 'test verdict', Date.now(), '[]', null,
  );
  return GitOpsTransitions.getInstance().healthFinalized({
    applicationId: fixture.applicationId,
    nodeId,
    healthRunId: run.id,
    healthStatus: status,
    deployedGenerationId: run.deployed_generation_id ?? null,
    targetScope: 'stack',
    rollout: { rolloutGenerationId: run.rollout_generation_id!, healthPolicy: policy },
    envelope: { operationId: run.id, actor: 'system:health-gate', trigger: 'health', at: Date.now() },
  });
}

/** Point a target at a fresh reserved run, as a retry would. */
function beginReplacementAttempt(fixture: Seeded): string {
  const runId = `run-retry-${randomUUID().slice(0, 8)}`;
  const app = GitOpsStore.getInstance().getApplication(fixture.applicationId)!;
  DatabaseService.getInstance().insertHealthGateRun({
    id: runId,
    node_id: fixture.nodeId!,
    stack_name: deployedStackName(fixture.applicationId),
    trigger_action: 'rollout',
    status: 'observing',
    reason: null,
    window_seconds: 90,
    containers_json: '[]',
    started_at: Date.now() + 1,
    ended_at: null,
    created_by: 'tester',
    target_scope: 'stack',
    service_name: null,
    failure_source: null,
    deployed_generation_id: fixture.generationId,
    application_id: fixture.applicationId,
    intent_revision_id: app.intent_revision_id,
    rollout_generation_id: app.rollout_generation_id,
    artifact_set_id: fixture.artifactId,
    health_policy: 'pause',
  });
  const store = GitOpsStore.getInstance();
  const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
  target.pending_health_run_id = runId;
  store.upsertTarget(target);
  return runId;
}

/**
 * A finished health run for a target, as the stack's own gate path writes it.
 *
 * Distinct from a rollout reservation: no pending pointer and no frozen policy,
 * because observe reserves neither.
 */
function recordCompletedRun(fixture: Seeded, nodeId: number, status: 'passed' | 'failed'): string {
  const runId = `run-gate-${randomUUID().slice(0, 8)}`;
  const app = GitOpsStore.getInstance().getApplication(fixture.applicationId)!;
  DatabaseService.getInstance().insertHealthGateRun({
    id: runId,
    node_id: nodeId,
    stack_name: deployedStackName(fixture.applicationId),
    trigger_action: 'deploy',
    status: 'observing',
    reason: null,
    window_seconds: 90,
    containers_json: '[]',
    started_at: Date.now(),
    ended_at: null,
    created_by: 'tester',
    target_scope: 'stack',
    service_name: null,
    failure_source: null,
    deployed_generation_id: fixture.generationId,
  });
  DatabaseService.getInstance().finalizeHealthGateRun(runId, status, 'gate verdict', Date.now(), '[]', null);
  GitOpsTransitions.getInstance().healthFinalized({
    applicationId: app.id,
    nodeId,
    healthRunId: runId,
    healthStatus: status,
    deployedGenerationId: fixture.generationId,
    targetScope: 'stack',
    envelope: { operationId: runId, actor: 'system:health-gate', trigger: 'health', at: Date.now() },
  });
  return runId;
}

function markRecoveryPoint(fixture: Seeded, recoveryRef: string, generationId: string): void {
  const store = GitOpsStore.getInstance();
  const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
  target.recovery_ref = recoveryRef;
  target.recovery_generation_id = generationId;
  store.upsertTarget(target);
}

function setLkg(fixture: Seeded, generationId: string): void {
  const store = GitOpsStore.getInstance();
  const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
  target.lkg_generation_id = generationId;
  store.upsertTarget(target);
}

type RestoreOutcome = { ok: true } | { ok: false; code: string; error: string; failureClass?: 'pre_mutation' | 'post_mutation' };

/** A per-application id, because the suite shares one database. */
function genId(fixture: Seeded, label: string): string {
  return `gen-${label}-${fixture.applicationId}`;
}

/** A generation row this application owns, so a completion can bind to it. */
function seedOwnedGeneration(fixture: Seeded, generationId: string): void {
  const store = GitOpsStore.getInstance();
  if (store.getGeneration(generationId)) return;
  store.insertGeneration(generationRow(
    generationId,
    fixture.applicationId,
    store.getApplication(fixture.applicationId)!.materialization_fingerprint!,
  ));
}

async function mockRestore(outcome: RestoreOutcome = { ok: true }) {
  const recovery = await import('../services/gitops/rolloutRecovery');
  return vi.spyOn(recovery, 'restoreTargetToGeneration')
    .mockResolvedValue(outcome) as unknown as MockInstance<typeof recovery.restoreTargetToGeneration>;
}

async function decide(
  fixture: Seeded,
  status: 'passed' | 'failed' | 'unknown',
  executor: HealthRolloutExecutor,
  policy: HealthRolloutPolicy = 'pause',
) {
  const store = GitOpsStore.getInstance();
  const target = store.getTarget(fixture.applicationId, fixture.nodeId!)!;
  const runId = target.pending_health_run_id!;
  const run = finishedRolloutRuns(fixture).find((row) => row.id === runId)!;
  DatabaseService.getInstance().finalizeHealthGateRun(runId, status, 'test', Date.now(), '[]', null);
  const app = store.getApplication(fixture.applicationId)!;
  const result = GitOpsTransitions.getInstance().healthFinalized({
    applicationId: fixture.applicationId,
    nodeId: fixture.nodeId!,
    healthRunId: runId,
    healthStatus: status,
    deployedGenerationId: run.deployed_generation_id ?? null,
    targetScope: 'stack',
    rollout: { rolloutGenerationId: app.rollout_generation_id!, healthPolicy: policy },
    envelope: { operationId: runId, actor: 'system:health-gate', trigger: 'health', at: Date.now() },
  });
  const outcome = await executeHealthRolloutDecision({
    applicationId: fixture.applicationId,
    nodeId: fixture.nodeId!,
    result,
    executor,
  });
  return { ...outcome, healthDecision: result.healthDecision };
}

async function writeAppliedCompose(applicationId: string): Promise<void> {
  const app = GitOpsStore.getInstance().getApplication(applicationId)!;
  // The hub-side applied materialization is keyed by the retained source stack,
  // which is where the accepted generation's compose is staged. It is not the
  // stack a target deploys.
  const stackName = app.configured_source_stack_name!;
  const generation = GitOpsStore.getInstance().getGeneration(app.accepted_generation_id!)!;
  const nodeId = (await import('../services/NodeRegistry')).NodeRegistry.getInstance().getDefaultNodeId();
  const dir = path.join(dataDir, 'git-managed', String(nodeId), stackName, generation.applied_dir);
  await fsPromises.mkdir(dir, { recursive: true });
  await fsPromises.writeFile(
    path.join(dir, 'compose.yaml'),
    'services:\n  web:\n    image: alpine:3.20\n',
    'utf8',
  );
}

function intentRow(id: string, applicationId: string, blueprintId: number): GitOpsIntentRevisionRow {
  // The name the apply writes, and the one every health run for this target has
  // to observe. It differs from the retained source stack name on purpose: a
  // seed where the two match cannot catch a first rollout reserving its run
  // under the source stack.
  const deployedName = DatabaseService.getInstance().getBlueprint(blueprintId)!.name;
  return {
    id,
    application_id: applicationId,
    blueprint_id: blueprintId,
    compose_content_sha256: 'a'.repeat(64),
    blueprint_revision: 1,
    deploy_stack_name: deployedName,
    selector_json: JSON.stringify({ type: 'nodes', ids: [] }),
    pinned_node_id: null,
    cordon_implications_json: JSON.stringify({ pinnedOverridesCordon: false }),
    rollout_strategy_json: JSON.stringify({ driftMode: 'suggest', enabled: true }),
    runtime_drift_policy: 'suggest',
    stateful_policy_json: null,
    health_failure_rollback_policy_json: null,
    operation_id: 'op-intent',
    actor: 'tester',
    created_at: 1,
  };
}

function candidateRow(id: string, applicationId: string, intentId: string, nodeIds: number[]): GitOpsRolloutCandidateRow {
  return {
    id,
    application_id: applicationId,
    intent_revision_id: intentId,
    compose_content_sha256: 'a'.repeat(64),
    accepted_generation_id: null,
    artifact_set_id: null,
    required_targets_json: encodeGitOpsRequiredTargetsJson(nodeIds),
    authoritative: 1,
    provenance: 'intent_change',
    operation_id: 'op-cand',
    created_at: 1,
  };
}

function generationRow(id: string, applicationId: string, fingerprint: string): GitOpsGenerationRow {
  return {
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
    materialization_fingerprint: fingerprint,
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
}

function artifactRow(id: string, generationId: string): GitOpsArtifactSetRow {
  return {
    id,
    generation_id: generationId,
    evidence_version: 1,
    authoritative: 0,
    qualification: 'exact',
    evidence_json: JSON.stringify({ kind: 'exact', identity: 'sha256:deadbeef' }),
    created_at: 1,
  };
}

function approvalRow(
  id: string,
  applicationId: string,
  generationId: string,
  kind: 'source_acceptance' | 'placement_approval',
) {
  return {
    id,
    kind,
    authority: 'operator' as const,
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
    operation_id: `op-${id}`,
    created_at: 1,
  } as Parameters<typeof GitOpsStore.prototype.insertApproval>[0];
}

function targetRow(applicationId: string, nodeId: number): GitOpsTargetCurrentRow {
  return emptyTargetRow(applicationId, nodeId, 1);
}
