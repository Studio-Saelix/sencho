/**
 * An atomic deploy that a data restore's directory fence refuses (or a policy
 * block stops) before Compose has been handed the `up` leaves the stack's
 * recovery points exactly as they were: its own candidate is abandoned, the
 * previous rollback point stays current and `active`, nothing is left for the
 * reconcile sweep to flag as stuck, no compensation runs, and the refusal
 * leaves the deploy as itself. The handoff, which supersedes the previous
 * point, comes only after the up's admission and the legacy-orphan lookup.
 *
 * Real: the database and its generation transitions (`handoff`,
 * `markReconciling`, `abandon`), the stack files, the link walk, the Compose
 * file selection and the admission. Stand-ins: `child_process.spawn` (a call
 * means Docker Compose was started), the fence store's list of held
 * directories, the Docker daemon, and `captureCandidate`, which inserts the
 * candidate row the real capture would without needing a daemon to inspect.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import path from 'path';
import { promises as fsPromises, readFileSync } from 'fs';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import * as composeArgvFence from '../helpers/composeArgvFence';

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: (signal?: string) => boolean;
  args: readonly string[];
}

const spawned: FakeChild[] = [];
/** What every spawned command prints: the model, for a `config`. */
const rendered = { model: '{"services":{}}' };

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawn: vi.fn((_command: string, args: readonly string[]) => {
      const child = new EventEmitter() as FakeChild;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => true;
      child.args = args;
      spawned.push(child);
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(rendered.model));
        child.emit('close', 0);
      });
      return child;
    }),
  };
});

vi.mock('../utils/debug', () => ({ isDebugEnabled: () => false }));

const STACK = 'app';
const PREVIOUS = 'prev-point';
const CANDIDATE = 'new-candidate';

let tmpDir: string;
let nodeId: number;
let composeDir: string;
let stackDir: string;
let fenced: string;
let fences: Array<{ senchoPath: string; hostPath: string; aliases: string[] }>;

type ComposeServiceType = import('../services/ComposeService').ComposeService;
type Modules = {
  ComposeService: typeof import('../services/ComposeService').ComposeService;
  DockerController: typeof import('../services/DockerController').default;
  DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
  StackUpdateRecoveryService: typeof import('../services/StackUpdateRecoveryService').StackUpdateRecoveryService;
  RestoreFenceStore: typeof import('../services/recovery/restoreFence').RestoreFenceStore;
  fsWorkInFlightCountForTests: typeof import('../services/recovery/restoreFence').fsWorkInFlightCountForTests;
  isDataRestoreFenceError: typeof import('../helpers/dataRestoreFenceError').isDataRestoreFenceError;
  SelfIdentityService: typeof import('../services/SelfIdentityService').default;
  DriftLedgerService: typeof import('../services/DriftLedgerService').DriftLedgerService;
};
let m: Modules;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const { NodeRegistry } = await import('../services/NodeRegistry');
  nodeId = NodeRegistry.getInstance().getDefaultNodeId();
  composeDir = await fsPromises.realpath(process.env.COMPOSE_DIR as string);
  m = {
    ComposeService: (await import('../services/ComposeService')).ComposeService,
    DockerController: (await import('../services/DockerController')).default,
    DatabaseService: (await import('../services/DatabaseService')).DatabaseService,
    StackUpdateRecoveryService: (await import('../services/StackUpdateRecoveryService')).StackUpdateRecoveryService,
    RestoreFenceStore: (await import('../services/recovery/restoreFence')).RestoreFenceStore,
    fsWorkInFlightCountForTests: (await import('../services/recovery/restoreFence')).fsWorkInFlightCountForTests,
    isDataRestoreFenceError: (await import('../helpers/dataRestoreFenceError')).isDataRestoreFenceError,
    SelfIdentityService: (await import('../services/SelfIdentityService')).default,
    DriftLedgerService: (await import('../services/DriftLedgerService')).DriftLedgerService,
  };
});

afterAll(() => {
  cleanupTestDb(tmpDir);
});

function generationRow(id: string, over: Record<string, unknown>) {
  const now = Date.now();
  return {
    id, node_id: nodeId, stack_name: STACK, status: 'candidate', phase: 'captured', is_current: 0,
    backup_slot_id: null, content_path: null, operation_kind: 'deployment', override_path: null,
    services_json: '[]', health_gate_id: null, gate_retain_until: null, artifact_expires_at: null,
    operation_lease_expires_at: now + 60_000, created_at: now, updated_at: now,
    created_by: 'atomic-deploy', artifacts_retired: 0, released_at: null, released_by: null,
    ...over,
  };
}

/** The `pull` and `up` commands Compose was started with (the preliminary renders are not). */
function composeMutations(): string[] {
  return spawned.map((c) => c.args.join(' ')).filter((a) => /\b(pull|up)\b/.test(a));
}

/** Whether a command is the up that replaces containers, and not the one that only fetches the images. */
const isRealUp = (args: readonly string[]): boolean => args.includes('up') && !args.includes('--no-start');
const realUps = (execute: { mock: { calls: unknown[][] } }): unknown[][] => execute.mock.calls.filter((call) => isRealUp(call[1] as string[]));

function db() {
  return m.DatabaseService.getInstance();
}

function rowOf(id: string) {
  return db().getStackUpdateRecoveryGeneration(id);
}

function holdFence(dir: string = fenced): void {
  fences.splice(0, fences.length, { senchoPath: dir, hostPath: dir, aliases: [] });
}

async function refusal(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  return null;
}

/** What a recovery point that is left behind would show an operator. */
function expectPreviousPointUntouched() {
  const prev = rowOf(PREVIOUS);
  expect(prev?.status).toBe('active');
  expect(prev?.is_current).toBe(1);
  expect(db().getCurrentStackUpdateRecovery(nodeId, STACK)?.id).toBe(PREVIOUS);
  const candidate = rowOf(CANDIDATE);
  expect(candidate?.status).toBe('abandoned');
  expect(candidate?.is_current).toBe(0);
  // Once its lease lapses, nothing about the candidate is flagged as stuck.
  const farFuture = Date.now() + 24 * 60 * 60 * 1000;
  expect(db().listStuckStackUpdateRecoveryGenerations(farFuture).filter((r) => r.stack_name === STACK)).toEqual([]);
}

beforeEach(async () => {
  (await import('../services/StackOpLockService')).StackOpLockService.resetForTests();
  spawned.length = 0;
  rendered.model = '{"services":{}}';
  fenced = path.join(composeDir, STACK, 'data');
  stackDir = path.join(composeDir, STACK);
  await fsPromises.rm(stackDir, { recursive: true, force: true });
  await fsPromises.mkdir(fenced, { recursive: true });
  await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
  // The override is a readable link into the directory a restore overwrites.
  await fsPromises.writeFile(path.join(fenced, 'compose.override.yml'), 'services: {}\n');
  await fsPromises.symlink(path.join('data', 'compose.override.yml'), path.join(stackDir, 'compose.override.yml'));
  fences = [];
  // Whose containers the project holds is not what these tests are about.
  vi.spyOn(m.DockerController.prototype, 'upProjectClaim').mockResolvedValue({ safe: true });
  vi.spyOn(m.SelfIdentityService.getInstance(), 'getBindMounts').mockResolvedValue(null);
  vi.spyOn(m.RestoreFenceStore.getInstance(), 'liveFencedFsTargets').mockImplementation(() => fences);

  db().getDb().prepare('DELETE FROM stack_update_recovery_generations').run();
  db().insertStackUpdateRecoveryGeneration(generationRow(PREVIOUS, {
    status: 'active', phase: 'immediate_verified', is_current: 1, operation_kind: 'update',
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const child of spawned) child.emit('close', 0);
});

/** Stand-ins around the deploy that need no Docker daemon. */
function harness(over: { fenceAtCapture?: boolean } = {}) {
  const svc: ComposeServiceType = m.ComposeService.getInstance(nodeId);
  const inner = svc as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  vi.spyOn(inner, 'assertSopsOverlayOrRefuse').mockResolvedValue(undefined);
  vi.spyOn(inner, 'ensureExternalNetworksForDeploy').mockResolvedValue(undefined);
  vi.spyOn(inner, 'noteComposeVersionSkew').mockResolvedValue(undefined);
  vi.spyOn(inner, 'supersedeGatesForContainerOp').mockResolvedValue(undefined);
  vi.spyOn(inner, 'retireStaleServiceRecoveries').mockResolvedValue(undefined);
  vi.spyOn(inner, 'refreshExposureCache').mockResolvedValue(undefined);
  vi.spyOn(svc, 'evaluateDockerEndpoint').mockResolvedValue(null);
  vi.spyOn(m.DriftLedgerService.getInstance(), 'recordBaseline').mockResolvedValue(undefined as never);
  vi.spyOn(m.DriftLedgerService.getInstance(), 'reconcileStack').mockResolvedValue(undefined as never);
  // DockerController.getInstance builds a new controller per call, so the
  // stand-ins sit on the prototype.
  const dockerController = m.DockerController.prototype;
  vi.spyOn(dockerController, 'getDocker').mockReturnValue({ listVolumes: async () => ({ Volumes: [] }), listContainers: async () => [] } as never);
  const removed = vi.spyOn(dockerController, 'removeContainers').mockResolvedValue([]);

  const recovery = m.StackUpdateRecoveryService.getInstance();
  vi.spyOn(recovery, 'captureCandidate').mockImplementation(async () => {
    const row = generationRow(CANDIDATE, {});
    db().insertStackUpdateRecoveryGeneration(row as never);
    if (over.fenceAtCapture) holdFence();
    return row as never;
  });
  const compensate = vi.spyOn(recovery, 'compensateWithCandidate').mockResolvedValue(true);
  const begin = vi.spyOn(svc as unknown as { beginGitOpsDeploy: () => null }, 'beginGitOpsDeploy').mockReturnValue(null);
  return { svc, inner, removed, compensate, begin, dockerController };
}

describe('an atomic deploy refused before Compose is handed its up leaves the previous rollback point current', () => {
  it('refuses at the up admission after the verification pull, and abandons the candidate it captured', async () => {
    const { svc, removed, compensate, begin } = harness();
    const inner = svc as unknown as { execute: (...a: unknown[]) => Promise<void> };
    const realExecute = inner.execute.bind(svc);
    // Only the pull is stubbed: the run that prepares the images asks for its own admission.
    const execute = vi.spyOn(inner, 'execute')
      .mockImplementation(async (...args: unknown[]) => ((args[1] as string[]).includes('pull') ? undefined : realExecute(...args)));
    const error = await refusal(svc.deployStack(STACK, undefined, true, undefined, {
      pullServices: ['web'],
      pullRefs: [],
      // The fence is recorded while the deploy verifies what it pulled.
      verifyPulled: async () => { holdFence(); },
    }));
    expect(m.isDataRestoreFenceError(error), String(error)).toBe(true);
    expectPreviousPointUntouched();
    expect(compensate).not.toHaveBeenCalled();
    expect(removed).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(realUps(execute)).toEqual([]);
    expect(composeMutations()).toEqual([]);
    expect(m.fsWorkInFlightCountForTests()).toBe(0);
  });

  it('refuses at the verification pull\'s own spawn admission, with the pull never started', async () => {
    const { svc, compensate } = harness();
    const realExecute = (svc as unknown as { execute: (...a: unknown[]) => Promise<void> }).execute.bind(svc);
    // The fence lands in the moment between the capture and the pull's spawn.
    vi.spyOn(svc as unknown as { execute: (...a: unknown[]) => Promise<void> }, 'execute')
      .mockImplementation(async (...args: unknown[]) => { holdFence(); return realExecute(...args); });
    const error = await refusal(svc.deployStack(STACK, undefined, true, undefined, {
      pullServices: ['web'],
      pullRefs: [],
    }));
    expect(m.isDataRestoreFenceError(error), String(error)).toBe(true);
    expect(composeMutations()).toEqual([]);
    expectPreviousPointUntouched();
    expect(compensate).not.toHaveBeenCalled();
  });

  it('refuses an up argv that names a file a fence recorded after the capture holds', async () => {
    const { svc, compensate, begin } = harness({ fenceAtCapture: true });
    const error = await refusal(svc.deployStack(STACK, undefined, true));
    expect(m.isDataRestoreFenceError(error), String(error)).toBe(true);
    expect(composeMutations()).toEqual([]);
    expectPreviousPointUntouched();
    expect(compensate).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
  });

  it('refuses an up whose model mounts a directory a restore holds, whichever stack the restore recorded', async () => {
    const { svc, compensate, begin } = harness();
    const library = path.join(tmpDir, 'library');
    await fsPromises.mkdir(library, { recursive: true });
    holdFence(library);
    rendered.model = JSON.stringify({
      name: STACK,
      services: { web: { image: 'nginx', volumes: [{ type: 'bind', source: library, target: '/data' }] } },
    });
    const error = await refusal(svc.deployStack(STACK, undefined, true));
    expect(m.isDataRestoreFenceError(error), String(error)).toBe(true);
    expect(composeMutations()).toEqual([]);
    expectPreviousPointUntouched();
    expect(compensate).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(m.fsWorkInFlightCountForTests()).toBe(0);
  });

  it('refuses a deploy a policy block stopped at the verification step, the same way', async () => {
    const { svc, compensate } = harness();
    vi.spyOn(svc as unknown as { execute: () => Promise<void> }, 'execute').mockResolvedValue(undefined);
    const blocked = Object.assign(new Error('blocked by policy'), { name: 'PulledCandidateBlockedError' });
    const error = await refusal(svc.deployStack(STACK, undefined, true, undefined, {
      pullServices: ['web'],
      pullRefs: [],
      verifyPulled: async () => { throw blocked; },
    }));
    expect(error).toBe(blocked);
    expectPreviousPointUntouched();
    expect(compensate).not.toHaveBeenCalled();
  });

  it('abandons the candidate, rethrows the original error and compensates nothing when a verification pull fails before the up', async () => {
    const { svc, compensate, begin } = harness();
    const execute = vi.spyOn(svc as unknown as { execute: () => Promise<void> }, 'execute').mockRejectedValue(new Error('pull access denied'));
    const error = await refusal(svc.deployStack(STACK, undefined, true, undefined, {
      pullServices: ['web'],
      pullRefs: [],
    }));
    // Nothing was replaced, so the failure is the pull's own, not a rolled-back deploy.
    expect(String(error)).toContain('pull access denied');
    expect(error).not.toBeInstanceOf((await import('../services/ComposeService')).ComposeRollbackError);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(compensate).not.toHaveBeenCalled();
    // A failure that is not a fence refusal is still recorded as a failed deploy that moved nothing.
    expect(begin).toHaveBeenCalledTimes(1);
    expectPreviousPointUntouched();
  });

  it('refuses at the legacy-orphan lookup\'s own `compose ps` with no Compose error logged, no orphan removed and no GitOps record', async () => {
    const { svc, dockerController, removed, compensate, begin } = harness();
    const execute = vi.spyOn(svc as unknown as { execute: () => Promise<void> }, 'execute').mockResolvedValue(undefined);
    // A fence recorded after the up's admission and before the lookup's own.
    vi.spyOn(dockerController as unknown as { isStackDirectoryAbsent: () => Promise<boolean> }, 'isStackDirectoryAbsent')
      .mockImplementation(async () => { holdFence(); return false; });
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const error = await refusal(svc.deployStack(STACK, undefined, true));
    expect(m.isDataRestoreFenceError(error), String(error)).toBe(true);
    expect(errorLog.mock.calls.some((call) => String(call[0]).includes('Docker Compose Error'))).toBe(false);
    // The up is stubbed at `execute`, so "never handed the up" is asserted there.
    expect(realUps(execute)).toEqual([]);
    expect(removed).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expectPreviousPointUntouched();
    expect(compensate).not.toHaveBeenCalled();
    expect(m.fsWorkInFlightCountForTests()).toBe(0);
  });

  it('hands the candidate off only after the up is admitted, and supersedes the previous point when the deploy runs', async () => {
    const { svc } = harness();
    const events: string[] = [];
    const realAdmit = composeArgvFence.admitComposeProcess;
    vi.spyOn(composeArgvFence, 'admitComposeProcess').mockImplementation(async (...args) => {
      const lease = await realAdmit(...args);
      events.push('admit');
      return lease;
    });
    const recovery = m.StackUpdateRecoveryService.getInstance();
    const realHandoff = recovery.handoff.bind(recovery);
    vi.spyOn(recovery, 'handoff').mockImplementation((...args) => {
      events.push('handoff');
      return realHandoff(...args);
    });
    vi.spyOn(svc as unknown as { execute: (c: string, a: string[]) => Promise<void> }, 'execute')
      .mockImplementation(async (_c, args) => { events.push(isRealUp(args) ? 'up' : args.includes('up') ? 'images' : 'pull'); });
    await svc.deployStack(STACK, undefined, true, undefined, {
      pullServices: ['web'],
      pullRefs: [],
      verifyPulled: async () => { events.push('verified'); },
    });
    expect(events).toEqual(['pull', 'verified', 'images', 'admit', 'handoff', 'up']);
    expect(rowOf(CANDIDATE)?.status).toBe('active');
    expect(rowOf(CANDIDATE)?.is_current).toBe(1);
    expect(rowOf(PREVIOUS)?.status).toBe('superseded');
  });
});

describe('a deploy whose handoff cannot complete after its up was admitted', () => {
  it('abandons the candidate it could not hand off, starts no up and does not compensate', async () => {
    const { svc, compensate, begin } = harness();
    const execute = vi.spyOn(svc as unknown as { execute: () => Promise<void> }, 'execute').mockResolvedValue(undefined);
    const recovery = m.StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'handoff').mockReturnValue(false);
    const abandon = vi.spyOn(recovery, 'abandon');
    const error = await refusal(svc.deployStack(STACK, undefined, true));
    expect(String(error)).toContain('Failed to hand off recovery generation');
    expect(abandon).toHaveBeenCalledWith(CANDIDATE);
    expect(realUps(execute)).toEqual([]);
    expect(compensate).not.toHaveBeenCalled();
    // Not a fence refusal, so the deploy is recorded as a failed one that moved nothing.
    expect(begin).toHaveBeenCalledTimes(1);
    expectPreviousPointUntouched();
    expect(m.fsWorkInFlightCountForTests()).toBe(0);
  });

  it('compensates a candidate it handed off but could not mark reconciling, as an update does, and releases its lease', async () => {
    const { svc, compensate } = harness();
    const execute = vi.spyOn(svc as unknown as { execute: () => Promise<void> }, 'execute').mockResolvedValue(undefined);
    const recovery = m.StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'markReconciling').mockReturnValue(false);
    const error = await refusal(svc.deployStack(STACK, undefined, true));
    expect(String((error as { originalError?: unknown })?.originalError ?? error)).toContain('Failed to mark recovery generation as reconciling');
    expect(realUps(execute)).toEqual([]);
    expect(compensate).toHaveBeenCalledTimes(1);
    expect(m.fsWorkInFlightCountForTests()).toBe(0);
  });

  it('reports a compensation the project claim guard refused as a refused rollback, keeping the deploy\'s own failure', async () => {
    const { svc, compensate } = harness();
    vi.spyOn(svc as unknown as { execute: () => Promise<void> }, 'execute').mockResolvedValue(undefined);
    const recovery = m.StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'markReconciling').mockReturnValue(false);
    const { ComposeProjectClaimError, ComposeRollbackError } = await import('../services/ComposeService');
    compensate.mockRejectedValueOnce(new ComposeProjectClaimError(
      'Sencho cannot run this operation on "x" because the Compose project has a running container (web-1) from another folder (/srv/other).',
    ));
    const error = await refusal(svc.deployStack(STACK, undefined, true));
    expect(error).toBeInstanceOf(ComposeRollbackError);
    expect(error).toMatchObject({ rollbackAttempted: true, rolledBack: false });
    expect(String((error as { originalError?: unknown }).originalError)).toContain('Failed to mark recovery generation as reconciling');
    expect(String((error as Error).message)).toContain('from another folder');
  });

  it('reports a compensation a link refused as a refused rollback, keeping the deploy\'s own failure', async () => {
    const { svc, compensate } = harness();
    vi.spyOn(svc as unknown as { execute: () => Promise<void> }, 'execute').mockResolvedValue(undefined);
    vi.spyOn(m.StackUpdateRecoveryService.getInstance(), 'markReconciling').mockReturnValue(false);
    const { ComposeRollbackError } = await import('../services/ComposeService');
    const { RestoreLinkRefusedError } = await import('../helpers/restoreLinkRefusal');
    compensate.mockRejectedValueOnce(new RestoreLinkRefusedError('compose.yaml', 'other_stack'));
    const error = await refusal(svc.deployStack(STACK, undefined, true));
    expect(error).toBeInstanceOf(ComposeRollbackError);
    expect(error).toMatchObject({ rollbackAttempted: true, rolledBack: false });
    expect(String((error as { originalError?: unknown }).originalError)).toContain('Failed to mark recovery generation as reconciling');
    expect(String((error as Error).message)).toContain('Replace the link with a regular file or folder');
  });
});

describe('a recovery up refused by what it mounts', () => {
  it('does not run the step of a restore that is going ahead', async () => {
    const { svc } = harness();
    const library = path.join(tmpDir, 'recovery-library');
    await fsPromises.mkdir(library, { recursive: true });
    holdFence(library);
    const override = path.join(tmpDir, 'recovery-override.yml');
    await fsPromises.writeFile(override, 'services: {}\n');
    const modelOn = (source: string) => JSON.stringify({
      name: STACK,
      services: { web: { image: 'nginx', volumes: [{ type: 'bind', source, target: '/data' }] } },
    });
    const beforeUp = vi.fn();
    const recover = () => svc.composeUpWithRecoveryOverride(STACK, override, undefined, undefined, undefined, beforeUp);

    rendered.model = modelOn(library);
    const error = await refusal(recover());
    expect(m.isDataRestoreFenceError(error), String(error)).toBe(true);
    expect(composeMutations()).toEqual([]);
    expect(beforeUp).not.toHaveBeenCalled();
    expect(m.fsWorkInFlightCountForTests()).toBe(0);

    rendered.model = modelOn(path.join(tmpDir, 'elsewhere'));
    await recover();
    expect(beforeUp).toHaveBeenCalledTimes(1);
    expect(composeMutations()).toHaveLength(1);
    expect(m.fsWorkInFlightCountForTests()).toBe(0);

    // The caller's own last check can refuse too, and then nothing starts.
    beforeUp.mockRejectedValue(new Error('the held image moved'));
    await expect(recover()).rejects.toThrow('the held image moved');
    expect(composeMutations()).toHaveLength(1);
    expect(m.fsWorkInFlightCountForTests()).toBe(0);
  });
});

describe('a Blueprint apply that took a recovery point and stops before Compose is handed the up', () => {
  const LIVE = 'services:\n  web:\n    image: nginx:previous\n';
  const LEFTOVER = 'services:\n  web:\n    image: nginx:leftover\n';
  const NEXT = 'services:\n  web:\n    image: nginx:next\n';
  const marker = JSON.stringify({ blueprintId: 7, revision: 2, lastApplied: 1 });
  const read = (name: string) => fsPromises.readFile(path.join(stackDir, name), 'utf8');

  /** The stack as an earlier apply left it, with its real recovery capture. Only the applied version mounts `nextMount`. */
  async function blueprintApply(nextMount = path.join(tmpDir, 'elsewhere')) {
    const deploy = harness();
    vi.mocked(m.StackUpdateRecoveryService.getInstance().captureCandidate).mockRestore();
    await fsPromises.unlink(path.join(stackDir, 'compose.override.yml'));
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), LIVE);
    await fsPromises.writeFile(path.join(stackDir, 'docker-compose.yml'), LEFTOVER);
    await fsPromises.writeFile(path.join(stackDir, '.blueprint.json'), JSON.stringify({ blueprintId: 7, revision: 1, lastApplied: 1 }));
    vi.spyOn(rendered, 'model', 'get').mockImplementation(() => modelOn(
      readFileSync(path.join(stackDir, 'compose.yaml'), 'utf8') === NEXT ? nextMount : path.join(tmpDir, 'elsewhere'),
    ));
    // Each call builds a service, so the apply is given the one the stand-ins sit on.
    vi.spyOn(m.ComposeService, 'getInstance').mockReturnValue(deploy.svc);
    const { BlueprintService } = await import('../services/BlueprintService');
    const apply = () => BlueprintService.getInstance().applyLocalUnderLock(
      nodeId, STACK, NEXT, marker, '/api/blueprints/apply-local', { captureRecovery: true },
    );
    return { ...deploy, apply };
  }

  function modelOn(source: string): string {
    return JSON.stringify({
      name: STACK,
      services: { web: { image: 'nginx', volumes: [{ type: 'bind', source, target: '/data' }] } },
    });
  }

  /** The points this apply took, the earlier one left out. */
  function takenPoints() {
    return db().getDb().prepare(
      'SELECT status, is_current FROM stack_update_recovery_generations WHERE stack_name = ? AND id != ?',
    ).all(STACK, PREVIOUS);
  }

  async function expectNothingChanged({ removed }: Awaited<ReturnType<typeof blueprintApply>>) {
    expect(composeMutations()).toEqual([]);
    expect(removed).not.toHaveBeenCalled();
    expect(await read('compose.yaml')).toBe(LIVE);
    expect(await read('docker-compose.yml')).toBe(LEFTOVER);
    expect(await read('.blueprint.json')).toContain('"revision":1');
    expect(rowOf(PREVIOUS)).toMatchObject({ status: 'active', is_current: 1 });
    expect(db().getCurrentStackUpdateRecovery(nodeId, STACK)?.id).toBe(PREVIOUS);
    expect(takenPoints()).toEqual([{ status: 'abandoned', is_current: 0 }]);
    expect(m.fsWorkInFlightCountForTests()).toBe(0);
  }

  it('starts nothing, puts the files back and keeps the earlier rollback point when a data restore refuses it', async () => {
    const library = path.join(tmpDir, 'blueprint-library');
    await fsPromises.mkdir(library, { recursive: true });
    const run = await blueprintApply(library);
    run.compensate.mockRestore();
    holdFence(library);
    const error = await refusal(run.apply());
    expect(m.isDataRestoreFenceError(error), String(error)).toBe(true);
    await expectNothingChanged(run);
  });

  it('does the same when the project claim guard refuses it', async () => {
    const run = await blueprintApply();
    run.compensate.mockRestore();
    const { ComposeProjectClaimError } = await import('../services/ComposeService');
    const claimed = new ComposeProjectClaimError('Refused. Nothing was started or replaced; fix that, then try again.');
    vi.spyOn(run.inner, 'assertUpProjectClaimSafe').mockRejectedValue(claimed);
    expect(await refusal(run.apply())).toBe(claimed);
    await expectNothingChanged(run);
  });

  /** The process stops while the apply waits before its up; only what is on disk and in the database is left. */
  async function crashBeforeUp() {
    const run = await blueprintApply();
    await new Promise<void>((reached) => {
      vi.spyOn(run.inner, 'assertUpProjectClaimSafe').mockImplementation(() => { reached(); return new Promise(() => undefined); });
      void run.apply();
    });
    expect(await read('compose.yaml')).toBe(NEXT);
    return run;
  }

  async function restart() {
    const { StackOpLockService } = await import('../services/StackOpLockService');
    StackOpLockService.resetForTests();
    await m.StackUpdateRecoveryService.getInstance().reconcileInterruptedRestoresAtStartup();
  }

  /** The periodic clean-up, once the lease of the point has lapsed. */
  async function sweepAfterLease() {
    db().getDb().prepare('UPDATE stack_update_recovery_generations SET operation_lease_expires_at = 1 WHERE id != ?').run(PREVIOUS);
    const recovery = m.StackUpdateRecoveryService.getInstance();
    const live = recovery as unknown as { started: boolean };
    live.started = true;
    try { await recovery.reconcileIncomplete(); } finally { live.started = false; }
  }

  /** The id of the point the first apply took. */
  function takenId(): string {
    return (db().getDb().prepare(
      'SELECT id FROM stack_update_recovery_generations WHERE id != ? ORDER BY created_at LIMIT 1',
    ).get(PREVIOUS) as { id: string }).id;
  }

  const livePath = () => path.join(stackDir, 'compose.yaml');

  /** The point is the one a rollback uses, and it still offers the files the stack had before the apply. */
  async function expectPreviousFilesOffered(point: string) {
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    expect(db().getCurrentStackUpdateRecovery(nodeId, STACK)).toMatchObject({ id: point, is_current: 1, artifacts_retired: 0 });
    expect(await RollbackGenerationStore.verifyGenerationContent(nodeId, STACK, rowOf(point)?.content_path ?? '')).toBe(true);
    await fsPromises.mkdir(stackDir, { recursive: true });
    expect(await m.StackUpdateRecoveryService.getInstance().revertToGenerationContent(point)).toBe(true);
    expect(await read('compose.yaml')).toBe(LIVE);
    expect(await read('docker-compose.yml')).toBe(LEFTOVER);
  }

  it('makes the point the current one after a crash before the up, and writes no file at the start', async () => {
    await crashBeforeUp();
    const point = takenId();
    const before = await fsPromises.stat(livePath());
    await restart();
    await sweepAfterLease();
    expect(await read('compose.yaml')).toBe(NEXT);
    expect((await fsPromises.stat(livePath())).mtimeMs).toBe(before.mtimeMs);
    expect(rowOf(PREVIOUS)).toMatchObject({ status: 'superseded', is_current: 0 });
    await expectPreviousFilesOffered(point);
  });

  it.each([
    ['the stack folder is missing', () => fsPromises.rm(stackDir, { recursive: true, force: true })],
    ['the compose file reads as binary', () => fsPromises.writeFile(livePath(), Buffer.alloc(4096, 0xff))],
    ['the compose file is over the size that is read', () => fsPromises.writeFile(livePath(), `${NEXT}#${'x'.repeat(3 * 1024 * 1024)}`)],
    ['the compose file was edited', () => fsPromises.writeFile(livePath(), `${NEXT}# edited\n`)],
  ])('keeps the point as the current one when %s at the start after a crash', async (_what, damage) => {
    await crashBeforeUp();
    const point = takenId();
    await damage();
    await restart();
    await sweepAfterLease();
    await expectPreviousFilesOffered(point);
  });

  it('drops the point when the stack has a newer one, which stays current', async () => {
    await crashBeforeUp();
    const point = takenId();
    db().getDb().prepare("UPDATE stack_update_recovery_generations SET status = 'superseded', is_current = 0 WHERE id = ?").run(PREVIOUS);
    db().insertStackUpdateRecoveryGeneration(generationRow('newer-point', {
      status: 'active', phase: 'immediate_verified', is_current: 1, created_at: Date.now() + 1000,
    }) as never);
    await restart();
    expect(db().getCurrentStackUpdateRecovery(nodeId, STACK)?.id).toBe('newer-point');
    expect(rowOf(point)).toMatchObject({ status: 'abandoned', is_current: 0 });
    expect(await read('compose.yaml')).toBe(NEXT);
  });

  /** The process stops while a refused apply is putting the files back: they are back, but the restore was never closed. */
  async function crashDuringPutBack(point: string) {
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    const commit = vi.spyOn(RollbackGenerationStore, 'commitRestoreTransaction').mockResolvedValue(undefined);
    await m.StackUpdateRecoveryService.getInstance().revertToGenerationContent(point);
    commit.mockRestore();
    expect(await RollbackGenerationStore.hasPendingRestoreIntent(nodeId, STACK, point)).toBe(true);
    vi.spyOn(RollbackGenerationStore, 'isRestoreInFlight').mockReturnValue(false);
    return RollbackGenerationStore;
  }

  it('keeps the point as the current one when a start fails after a crash during the put-back', async () => {
    await crashBeforeUp();
    const point = takenId();
    const store = await crashDuringPutBack(point);
    const unreadable = vi.spyOn(store, 'reconcileInterruptedRestore').mockRejectedValue(new Error('EIO'));
    await expect(restart()).rejects.toThrow('Unresolved interrupted restore');
    await sweepAfterLease();
    expect(db().getCurrentStackUpdateRecovery(nodeId, STACK)?.id).toBe(point);
    unreadable.mockRestore();
    await restart();
    expect(await store.hasPendingRestoreIntent(nodeId, STACK, point)).toBe(false);
    await expectPreviousFilesOffered(point);
  });

  it('neither strands nor drops the point when it could not be settled while its put-back is open', async () => {
    await crashBeforeUp();
    const point = takenId();
    const store = await crashDuringPutBack(point);
    const unreadable = vi.spyOn(store, 'reconcileInterruptedRestore').mockRejectedValue(new Error('EIO'));
    const handoff = vi.spyOn(m.StackUpdateRecoveryService.getInstance(), 'handoff').mockImplementation(() => { throw new Error('database is locked'); });
    await expect(restart()).rejects.toThrow('Unresolved interrupted restore');
    expect(rowOf(point)).toMatchObject({ status: 'candidate', artifacts_retired: 0 });
    unreadable.mockRestore();
    handoff.mockRestore();
    await restart();
    await expectPreviousFilesOffered(point);
  });

  it('does not drop the point for a newer one while its put-back is still open', async () => {
    await crashBeforeUp();
    const point = takenId();
    const store = await crashDuringPutBack(point);
    const unreadable = vi.spyOn(store, 'reconcileInterruptedRestore').mockRejectedValue(new Error('EIO'));
    db().insertStackUpdateRecoveryGeneration(generationRow('newer-point', {
      status: 'superseded', phase: 'immediate_verified', created_at: Date.now() + 1000,
    }) as never);
    await expect(restart()).rejects.toThrow('Unresolved interrupted restore');
    expect(rowOf(point)).toMatchObject({ status: 'candidate', artifacts_retired: 0 });
    unreadable.mockRestore();
    await restart();
    expect(await store.hasPendingRestoreIntent(nodeId, STACK, point)).toBe(false);
    expect(await read('compose.yaml')).toBe(NEXT);
  });

  it('keeps the point through the next apply of the same rollout, which goes back to it when the up fails', async () => {
    const run = await crashBeforeUp();
    const point = takenId();
    await restart();
    // The restore puts the real files back; only its containers are left out.
    run.compensate.mockImplementation((id) => m.StackUpdateRecoveryService.getInstance().revertToGenerationContent(id));
    vi.spyOn(run.inner, 'assertUpProjectClaimSafe').mockResolvedValue(undefined);
    vi.spyOn(run.svc as unknown as { execute: (c: string, a: string[]) => Promise<void> }, 'execute')
      .mockImplementation(async (_c, args) => { if (isRealUp(args)) throw new Error('up failed'); });
    expect(String(await refusal(run.apply()))).toContain('up failed');
    expect(run.compensate).toHaveBeenCalledWith(point, expect.any(Function), undefined, expect.any(Function));
    expect(takenPoints()).toHaveLength(1);
    expect(rowOf(point)).toMatchObject({ status: 'active', phase: 'reconciling' });
    expect(await read('compose.yaml')).toBe(LIVE);
    await expectPreviousFilesOffered(point);
  });

  it('refuses the next apply before it writes a file while a restore of the kept point is still open', async () => {
    const run = await crashBeforeUp();
    const point = takenId();
    await restart();
    await crashDuringPutBack(point);
    await fsPromises.writeFile(livePath(), 'services: {}\n');
    vi.spyOn(run.inner, 'assertUpProjectClaimSafe').mockResolvedValue(undefined);
    expect(await refusal(run.apply())).toMatchObject({ code: 'RESTORE_INTENT_BLOCKING' });
    expect(composeMutations()).toEqual([]);
    expect(await read('compose.yaml')).toBe('services: {}\n');
    expect(db().getCurrentStackUpdateRecovery(nodeId, STACK)?.id).toBe(point);
  });

  it('keeps the point through a next apply that is refused, and leaves the files that apply found', async () => {
    const run = await crashBeforeUp();
    const point = takenId();
    await restart();
    vi.spyOn(run.inner, 'assertUpProjectClaimSafe').mockRejectedValue(new Error('refused'));
    expect(String(await refusal(run.apply()))).toContain('refused');
    expect(composeMutations()).toEqual([]);
    expect(await read('compose.yaml')).toBe(NEXT);
    expect(takenPoints()).toHaveLength(1);
    await expectPreviousFilesOffered(point);
  });

  it('takes a new point once an apply started Compose from the kept one', async () => {
    const run = await crashBeforeUp();
    const point = takenId();
    await restart();
    vi.spyOn(run.inner, 'assertUpProjectClaimSafe').mockResolvedValue(undefined);
    vi.spyOn(run.svc as unknown as { execute: () => Promise<void> }, 'execute').mockResolvedValue(undefined);
    await run.apply();
    expect(db().getCurrentStackUpdateRecovery(nodeId, STACK)).toMatchObject({ id: point, status: 'active', phase: 'immediate_verified' });
    await run.apply();
    expect(rowOf(point)?.status).toBe('superseded');
    expect(takenPoints()).toHaveLength(2);
  });

  it('leaves the point of an apply that is still running alone when its lease lapses', async () => {
    await crashBeforeUp();
    await sweepAfterLease();
    expect(await read('compose.yaml')).toBe(NEXT);
    expect(takenPoints()).toEqual([{ status: 'candidate', is_current: 0 }]);
  });

  it('hands its point off once nothing can refuse the up, and restores from it when the up fails', async () => {
    const run = await blueprintApply();
    vi.spyOn(run.svc as unknown as { execute: (c: string, a: string[]) => Promise<void> }, 'execute')
      .mockImplementation(async (_c, args) => { if (isRealUp(args)) throw new Error('up failed'); });
    expect(String(await refusal(run.apply()))).toContain('up failed');
    expect(run.compensate).toHaveBeenCalledTimes(1);
    expect(rowOf(PREVIOUS)?.status).toBe('superseded');
    expect(takenPoints()).toEqual([{ status: 'active', is_current: 1 }]);
    expect(await read('compose.yaml')).toBe(LIVE);
  });
});
