/**
 * A rollback is judged by the image it will actually run.
 *
 * The recovery override launches opaque held tags, which the scanner refuses by
 * design. The policy is therefore asked about the image each held tag was
 * captured from, after proving the tag still points at it.
 *
 * Real: the database, the policy engine, the recovery service, the eligibility
 * probe the readiness panel reads, and ComposeService's deploy. Stand-ins: the
 * Docker daemon's image store and containers, the Compose processes, the file
 * restore, and the Trivy binary (including its refusal of held tags).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import type { StackRecoveryReplicaCapture } from '../services/recoveryServicesJson';

const { restoreFromContext } = vi.hoisted(() => ({ restoreFromContext: vi.fn() }));

vi.mock('../services/composeProjectContext', async () => {
  const actual = await vi.importActual<typeof import('../services/composeProjectContext')>('../services/composeProjectContext');
  return { ...actual, resolveComposeProjectContext: vi.fn().mockResolvedValue({ restoreFromContext }) };
});

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawn: vi.fn(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from('{"services":{}}'));
        child.emit('close', 0);
      });
      return child;
    }),
  };
});

const STACK = 'app';
const GEN = 'held-rollback-point';
const id = (char: string) => `sha256:${char.repeat(64)}`;
const PASSING = id('a');
const BLOCKED = id('b');
const OTHER = id('c');
const HOLD_WEB = 'sencho-rb/aaaaaaaaaaaa/web:hold';
const HOLD_API = 'sencho-rb/aaaaaaaaaaaa/api:hold';
const DIGEST_REF = `registry.example.com/web@${id('d')}`;
const CRASH = 'CONTAINER_CRASHED';

/** What the Docker daemon holds: reference or image ID to the image ID it resolves to. */
const local = new Map<string, string>();
/** References whose lookup fails for a reason other than "no such image". */
const unreadable = new Set<string>();
const scanned: string[] = [];

let tmpDir: string;
let nodeId: number;
let m: {
  db: import('../services/DatabaseService').DatabaseService;
  compose: import('../services/ComposeService').ComposeService;
  rollbackInfo: typeof import('../services/ComposeService').getComposeRollbackInfo;
  recovery: import('../services/StackUpdateRecoveryService').StackUpdateRecoveryService;
  trivy: import('../services/TrivyService').default;
  docker: typeof import('../services/DockerController').default.prototype;
  assess: typeof import('../services/rollbackEligibility').assessGenerationEligibility;
};

function replica(imageId: string, rollbackTag: string | null, repoDigest: string | null = null): StackRecoveryReplicaCapture {
  return { containerId: 'c1', imageId, repoDigest, state: 'running', rollbackTag };
}

function service(serviceName: string, replicas: StackRecoveryReplicaCapture[]) {
  return { serviceName, scale: replicas.length, hasBuild: false, declaredImageRef: 'web:latest', referenceKind: 'moving_tag', replicas };
}

function insertPoint(services: unknown[], over: Record<string, unknown> = {}) {
  const now = Date.now();
  const row = {
    id: GEN, node_id: nodeId, stack_name: STACK, status: 'active', phase: 'immediate_verified', is_current: 1,
    backup_slot_id: null, content_path: null, operation_kind: 'deployment', override_path: 'recovery-override.yml',
    services_json: JSON.stringify(services), health_gate_id: null, gate_retain_until: null, artifact_expires_at: null,
    operation_lease_expires_at: now + 60_000, created_at: now, updated_at: now, created_by: 'tester',
    artifacts_retired: 0, released_at: null, released_by: null, ...over,
  };
  m.db.insertStackUpdateRecoveryGeneration(row as never);
  return row;
}

/** The scanner's answer: held tags refused, everything else judged by the image it resolves to. */
async function fakeScan(imageRef: string) {
  scanned.push(imageRef);
  if (imageRef.startsWith('sencho-rb/')) throw new Error('Sencho rollback-hold images are recovery state and cannot be scanned');
  const imageId = local.get(imageRef);
  if (!imageId) throw new Error('unable to find the image');
  const critical = imageId === BLOCKED ? 1 : 0;
  const scanId = m.db.createVulnerabilityScan({
    node_id: nodeId, image_ref: imageRef, image_digest: null, platform: null, scanned_at: Date.now(),
    total_vulnerabilities: critical, critical_count: critical, high_count: 0, medium_count: 0, low_count: 0,
    unknown_count: 0, fixable_count: 0, secret_count: 0, misconfig_count: 0, scanners_used: 'vuln',
    highest_severity: critical ? 'CRITICAL' : null, os_info: null, trivy_version: '0.0.0', scan_duration_ms: 1,
    triggered_by: 'deploy-preflight', status: 'completed', error: null, stack_context: STACK,
  });
  return m.db.getVulnerabilityScan(scanId)!;
}

type Outcome = { rolledBack: true } | { refused: string; policy: boolean };

/** Roll back as a person (`bypass` is the administrator's override) or, with no options, as Sencho itself. */
async function rollback(options?: { bypass: boolean }): Promise<Outcome> {
  try {
    const done = await m.recovery.compensateWithCandidate(GEN, async () => undefined, options ? { ...options, actor: 'admin' } : undefined);
    expect(done).toBe(true);
    return { rolledBack: true };
  } catch (error) {
    const refusal = error as Error & { code?: string; failureClass?: string; policy?: unknown };
    expect(refusal.code).toBe('ROLLBACK_PROHIBITED');
    expect(refusal.failureClass).toBe('pre_mutation');
    expect(restoreFromContext).not.toHaveBeenCalled();
    return { refused: refusal.message, policy: Boolean(refusal.policy) };
  }
}

/** The posture half of what the readiness panel shows for the current point. */
const panel = () => m.assess(m.db.getStackUpdateRecoveryGeneration(GEN)!);

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const { NodeRegistry } = await import('../services/NodeRegistry');
  nodeId = NodeRegistry.getInstance().getDefaultNodeId();
  const compose = await import('../services/ComposeService');
  m = {
    db: (await import('../services/DatabaseService')).DatabaseService.getInstance(),
    compose: compose.ComposeService.getInstance(nodeId),
    rollbackInfo: compose.getComposeRollbackInfo,
    recovery: (await import('../services/StackUpdateRecoveryService')).StackUpdateRecoveryService.getInstance(),
    trivy: (await import('../services/TrivyService')).default.getInstance(),
    docker: (await import('../services/DockerController')).default.prototype,
    assess: (await import('../services/rollbackEligibility')).assessGenerationEligibility,
  };
  const stackDir = path.join(process.env.COMPOSE_DIR as string, STACK);
  mkdirSync(stackDir, { recursive: true });
  writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: web:latest\n');
  m.db.createScanPolicy({
    name: 'no-criticals', node_id: null, node_identity: '', stack_pattern: null, max_severity: 'CRITICAL',
    block_on_deploy: 1, block_on_severity: 1, block_on_kev: 0, block_on_fixable: 0, enabled: 1, replicated_from_control: 0,
  });
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  local.clear();
  unreadable.clear();
  scanned.length = 0;
  for (const imageId of [PASSING, BLOCKED, OTHER]) local.set(imageId, imageId);
  restoreFromContext.mockReset().mockResolvedValue(undefined);
  m.db.updateGlobalSettings({ security_scanner_unavailable: 'block', security_scan_failure: 'block' });
  m.db.getDb().prepare('DELETE FROM stack_update_recovery_generations').run();
  vi.spyOn(m.docker, 'getDocker').mockReturnValue({
    getImage: (ref: string) => ({
      inspect: async () => {
        if (unreadable.has(ref)) throw Object.assign(new Error('daemon timeout'), { statusCode: 500 });
        const imageId = local.get(ref);
        if (!imageId) throw Object.assign(new Error(`No such image: ${ref}`), { statusCode: 404 });
        return { Id: imageId };
      },
      tag: async () => undefined,
      remove: async () => undefined,
    }),
    listVolumes: async () => ({ Volumes: [] }),
    listContainers: async () => [{ Id: 'new-1', State: 'exited', Labels: { 'com.docker.compose.project': STACK } }],
    getContainer: () => ({
      inspect: async () => ({ State: { ExitCode: 1 } }),
      logs: async () => Buffer.from(''),
    }),
  } as never);
  vi.spyOn(m.trivy, 'isTrivyAvailable').mockReturnValue(true);
  vi.spyOn(m.trivy, 'scanImagePreflight').mockImplementation(fakeScan);
  vi.spyOn(m.recovery, 'probeRecoveredStack').mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a rollback is judged by the image it will run', () => {
  it('runs an image that passes, for a person and for Sencho itself, and the panel agrees', async () => {
    local.set(HOLD_WEB, PASSING);
    insertPoint([service('web', [replica(PASSING, HOLD_WEB)])]);
    expect(await panel()).not.toBe('prohibited');
    expect(await rollback({ bypass: false })).toEqual({ rolledBack: true });
    expect(await rollback()).toEqual({ rolledBack: true });
    expect(scanned.every((ref) => ref === PASSING)).toBe(true);
  });

  it('refuses an image the policy blocks on both paths, names the finding, and the panel agrees', async () => {
    local.set(HOLD_WEB, BLOCKED);
    insertPoint([service('web', [replica(BLOCKED, HOLD_WEB)])]);
    expect(await panel()).toBe('prohibited');
    for (const outcome of [await rollback({ bypass: false }), await rollback()]) {
      expect(outcome).toMatchObject({ policy: true, refused: expect.stringContaining(BLOCKED) });
      expect((outcome as { refused: string }).refused).not.toContain('evidence was unavailable');
    }
  });

  it('lets an administrator override the policy finding by explicit choice', async () => {
    local.set(HOLD_WEB, BLOCKED);
    insertPoint([service('web', [replica(BLOCKED, HOLD_WEB)])]);
    expect(await rollback({ bypass: true })).toEqual({ rolledBack: true });
  });

  it('refuses a held tag that now points at another image, override or not, and the panel agrees', async () => {
    local.set(HOLD_WEB, OTHER);
    insertPoint([service('web', [replica(PASSING, HOLD_WEB)])]);
    expect(await panel()).toBe('prohibited');
    for (const options of [{ bypass: false }, { bypass: true }, undefined]) {
      expect(await rollback(options)).toEqual({ policy: false, refused: expect.stringContaining('no longer points at the image') });
    }
    expect(scanned).toEqual([]);
  });

  it('refuses a running service with no captured image, and the panel agrees', async () => {
    insertPoint([{ ...service('web', []), scale: 1 }]);
    expect(await panel()).toBe('prohibited');
    expect(await rollback({ bypass: true })).toEqual({ policy: false, refused: expect.stringContaining('no held image references') });
  });

  it('refuses a held tag that cannot be read, and the panel does not claim an answer', async () => {
    local.set(HOLD_WEB, PASSING);
    unreadable.add(HOLD_WEB);
    insertPoint([service('web', [replica(PASSING, HOLD_WEB)])]);
    expect(await panel()).toBe('unknown');
    expect(await rollback({ bypass: false })).toEqual({ policy: false, refused: expect.stringContaining('could not be checked') });
  });

  it.each([
    ['a locally built image with no digest', null, null, PASSING],
    ['a digest that resolves to the captured image', DIGEST_REF, PASSING, DIGEST_REF],
    ['a digest that resolves to another image', DIGEST_REF, OTHER, PASSING],
    ['a digest that is not on this node', DIGEST_REF, null, PASSING],
    ['a digest recorded under a held name', `sencho-rb/bbbbbbbbbbbb/web@${PASSING}`, PASSING, PASSING],
  ])('judges %s by the captured image', async (_name, repoDigest, digestResolvesTo, judged) => {
    local.set(HOLD_WEB, PASSING);
    if (repoDigest && digestResolvesTo) local.set(repoDigest, digestResolvesTo);
    insertPoint([service('web', [replica(PASSING, HOLD_WEB, repoDigest)])]);
    expect(await rollback()).toEqual({ rolledBack: true });
    expect(scanned).toEqual([judged]);
  });

  it('judges every image when replicas or services differ, so one blocked image refuses the rollback', async () => {
    local.set(HOLD_WEB, PASSING);
    local.set(HOLD_API, OTHER);
    insertPoint([service('web', [replica(PASSING, HOLD_WEB), replica(BLOCKED, null)]), service('api', [replica(OTHER, HOLD_API)])]);
    expect(await panel()).toBe('prohibited');
    scanned.length = 0;
    expect(await rollback()).toMatchObject({ policy: true, refused: expect.stringContaining(BLOCKED) });
    expect([...scanned].sort()).toEqual([PASSING, BLOCKED, OTHER].sort());
  });

  it('refuses a captured image reference the scanner cannot be asked about', async () => {
    const unusable = 'not a reference';
    local.set(unusable, unusable);
    local.set(HOLD_WEB, unusable);
    insertPoint([service('web', [replica(unusable, HOLD_WEB)])]);
    expect(await panel()).toBe('prohibited');
    expect(await rollback()).toMatchObject({ policy: true });
  });

  it.each([
    ['security_scanner_unavailable', () => vi.spyOn(m.trivy, 'isTrivyAvailable').mockReturnValue(false)],
    ['security_scan_failure', () => vi.spyOn(m.trivy, 'scanImagePreflight').mockRejectedValue(new Error('scan engine crashed'))],
  ])('follows %s when no scan answer is available', async (setting, breakScanner) => {
    local.set(HOLD_WEB, PASSING);
    insertPoint([service('web', [replica(PASSING, HOLD_WEB)])]);
    breakScanner();
    expect(await panel()).toBe('prohibited');
    expect(await rollback()).toMatchObject({ policy: true });
    m.db.updateGlobalSettings({ [setting]: 'warn' });
    expect(await panel()).not.toBe('prohibited');
    expect(await rollback()).toEqual({ rolledBack: true });
  });
});

describe.each(['deploy', 'update'] as const)('the automatic rollback after a failed %s', (operation) => {
  /** Start a version that crashes; `up` for the previous version is recorded instead of run. */
  async function failingOperation(imageId: string) {
    const inner = m.compose as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const step of [
      'assertSopsOverlayOrRefuse', 'ensureExternalNetworksForDeploy', 'noteComposeVersionSkew',
      'supersedeGatesForContainerOp', 'retireStaleServiceRecoveries', 'refreshExposureCache',
    ]) {
      vi.spyOn(inner, step).mockResolvedValue(undefined);
    }
    vi.spyOn(m.compose, 'evaluateDockerEndpoint').mockResolvedValue(null);
    vi.spyOn(m.docker, 'removeContainers').mockResolvedValue([]);
    vi.spyOn(m.docker, 'classifyLegacyOrphansForUpdate').mockResolvedValue({ status: 'none' });
    vi.spyOn(m.compose as unknown as { assertProjectClaimForUp: () => Promise<void> }, 'assertProjectClaimForUp').mockResolvedValue(undefined);
    const upPrevious = vi.spyOn(m.compose, 'composeUpWithRecoveryOverride').mockResolvedValue({ mutatedByCompose: true } as never);
    local.set(HOLD_WEB, imageId);
    vi.spyOn(m.recovery, 'captureCandidate').mockImplementation(async () => insertPoint(
      [service('web', [replica(imageId, HOLD_WEB)])], { status: 'candidate', phase: 'captured', is_current: 0 },
    ) as never);
    const run = operation === 'deploy' ? m.compose.deployStack(STACK, undefined, true) : m.compose.updateStack(STACK);
    const error = await run.then(() => null, (e: Error) => e);
    return { error, upPrevious };
  }

  it('restores the previous version when its image passes', async () => {
    const { error, upPrevious } = await failingOperation(PASSING);
    expect(error?.message).toContain(CRASH);
    expect(m.rollbackInfo(error)).toEqual({ attempted: true, rolledBack: true });
    expect(upPrevious).toHaveBeenCalledTimes(1);
  });

  it('leaves the previous version down when the policy blocks it, and still says why the new one failed', async () => {
    const { error, upPrevious } = await failingOperation(BLOCKED);
    expect(error?.message).toContain(CRASH);
    expect(error?.message).toContain('The rollback did not run: Policy "no-criticals" blocked rollback');
    expect(m.rollbackInfo(error)).toEqual({ attempted: true, rolledBack: false });
    expect(upPrevious).not.toHaveBeenCalled();
  });
});
