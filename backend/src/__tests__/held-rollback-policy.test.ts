/**
 * A rollback is judged by the image it will actually run.
 *
 * The recovery override launches opaque held tags, which the scanner refuses by
 * design. The policy is therefore asked about the image each held tag was
 * captured from, after proving the tag still points at it.
 *
 * Real: the database, the policy engine, the recovery service, the eligibility
 * probe the readiness panel reads, and ComposeService's deploy. Stand-ins: the
 * Docker daemon's image store and containers, the Compose processes, the
 * captured files and their restore, and the Trivy binary (including its refusal
 * of held tags).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { QUOTED_ROLLBACK_CODES, RAW_ROLLBACK_ERROR } from './helpers/rollbackCodes';
import { DataRestoreFenceError } from '../helpers/dataRestoreFenceError';
import { DockerEndpointProtectedError } from '../helpers/dockerEndpointError';
import { RollbackCopyError } from '../helpers/keptFilesNote';
import { RestoreLinkRefusedError, linkRefusalAfterKeep } from '../helpers/restoreLinkRefusal';
import { SecretVolumeProtectedError } from '../helpers/secretVolume';
import type { StackRecoveryReplicaCapture } from '../services/recoveryServicesJson';

const { restoreFromContext, project } = vi.hoisted(() => ({
  restoreFromContext: vi.fn(),
  /** What Compose answers for the project files: each service's platform, and the project's default one. */
  project: { services: {} as Record<string, { platform?: string; image?: string; pre_start?: unknown[] }>, defaultPlatform: '' as unknown, fails: false, stderr: '', output: null as string | null, images: null as string | null },
}));

vi.mock('../services/composeProjectContext', async () => {
  const actual = await vi.importActual<typeof import('../services/composeProjectContext')>('../services/composeProjectContext');
  return {
    ...actual,
    resolveComposeProjectContext: vi.fn(async () => ({ restoreFromContext })),
    resolveComposeProjectContextForGeneration: vi.fn(async () => ({ restoreFromContext })),
  };
});

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  /** `config --images`: one reference per line, and the name Compose gives the image of a service that names none. */
  const imageList = () => Object.entries(project.services).map(([name, { image }]) => `${image ?? `app-${name}`}\n`).join('');
  return {
    ...actual,
    spawn: vi.fn((_command: string, args: string[] = []) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(
          (args.includes('--images') ? project.images ?? imageList() : null) ?? project.output ?? JSON.stringify({ services: project.services, 'x-sencho-platform': project.defaultPlatform }),
        ));
        if (project.fails) child.stderr.emit('data', Buffer.from(project.stderr));
        child.emit('close', project.fails && args.includes('config') ? 1 : 0);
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
const CVE = 'CVE-2026-0001';

/** What the Docker daemon holds: reference or image ID to the image ID it resolves to. */
const local = new Map<string, string>();
/** Image IDs that cover several platforms, with what each variant holds; the first is the daemon's default. */
const variants = new Map<string, Record<string, 'clean' | 'critical'>>();
/** References whose lookup fails for a reason other than "no such image". */
const unreadable = new Set<string>();
const scanned: string[] = [];
/** Whether the daemon can list the variants it holds; older ones cannot. */
let listsVariants = true;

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
  store: typeof import('../services/RollbackGenerationStore').RollbackGenerationStore;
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
async function fakeScan(imageRef: string, _node?: number, _stack?: string | null, opts: { platform?: string | null } = {}) {
  scanned.push(opts.platform ? `${imageRef} ${opts.platform}` : imageRef);
  if (imageRef.startsWith('sencho-rb/')) throw new Error('Sencho rollback-hold images are recovery state and cannot be scanned');
  const registryDigest = opts.platform ? imageRef.split('@')[1] : undefined;
  const imageId = local.get(imageRef) ?? registryDigest;
  if (!imageId) throw new Error('unable to find the image');
  const held = variants.get(imageId);
  const contents = held ? held[opts.platform ?? Object.keys(held)[0]] : imageId === BLOCKED ? 'critical' : 'clean';
  if (!contents) throw new Error('no such platform');
  const critical = contents === 'critical' ? 1 : 0;
  const scanId = m.db.createVulnerabilityScan({
    node_id: nodeId, image_ref: imageRef, image_digest: imageId, platform: opts.platform ?? null, scanned_at: Date.now(),
    total_vulnerabilities: critical, critical_count: critical, high_count: 0, medium_count: 0, low_count: 0,
    unknown_count: 0, fixable_count: 0, secret_count: 0, misconfig_count: 0, scanners_used: 'vuln',
    highest_severity: critical ? 'CRITICAL' : null, os_info: null, trivy_version: '0.0.0', scan_duration_ms: 1,
    triggered_by: 'deploy-preflight', status: 'completed', error: null, stack_context: STACK,
  });
  if (critical) {
    m.db.insertVulnerabilityDetails(scanId, [{
      vulnerability_id: CVE, pkg_name: 'openssl', installed_version: '1', fixed_version: null, severity: 'CRITICAL',
      title: null, description: null, primary_url: null,
    }]);
  }
  return m.db.getVulnerabilityScan(scanId)!;
}

type Outcome = { rolledBack: true } | { refused: string; policy: boolean; why?: string };

/** Roll back as a person (`bypass` is the administrator's override) or, with no options, as Sencho itself. */
async function rollback(options?: { bypass: boolean }): Promise<Outcome> {
  restoreFromContext.mockClear();
  try {
    const done = await m.recovery.compensateWithCandidate(GEN, async () => undefined, options ? { ...options, actor: 'admin' } : undefined);
    expect(done).toBe(true);
    return { rolledBack: true };
  } catch (error) {
    const refusal = error as Error & { code?: string; failureClass?: string; policy?: unknown; violations?: Array<{ error?: string }> };
    expect(refusal.code).toBe('ROLLBACK_PROHIBITED');
    expect(refusal.failureClass).toBe('pre_mutation');
    expect(restoreFromContext).not.toHaveBeenCalled();
    return { refused: refusal.message, policy: Boolean(refusal.policy), why: refusal.violations?.map((v) => v.error).join() };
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
    store: (await import('../services/RollbackGenerationStore')).RollbackGenerationStore,
  };
  const stackDir = path.join(process.env.COMPOSE_DIR as string, STACK);
  mkdirSync(stackDir, { recursive: true });
  writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: web:latest\n');
  // The captured content only has to exist: what it says comes from `project`.
  writeFileSync(path.join(tmpDir, 'generation.json'), '{}');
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
  variants.clear();
  listsVariants = true;
  Object.assign(project, { services: {}, defaultPlatform: '', fails: false, stderr: '', output: null, images: null });
  for (const imageId of [PASSING, BLOCKED, OTHER]) local.set(imageId, imageId);
  restoreFromContext.mockReset().mockResolvedValue(undefined);
  m.db.updateGlobalSettings({ security_scanner_unavailable: 'block', security_scan_failure: 'block', deploy_block_honor_suppressions: '1' });
  for (const table of ['stack_update_recovery_generations', 'vulnerability_scans', 'cve_suppressions']) {
    m.db.getDb().prepare(`DELETE FROM ${table}`).run();
  }
  vi.spyOn(m.docker, 'getDocker').mockReturnValue({
    getImage: (ref: string) => ({
      inspect: async () => {
        if (unreadable.has(ref)) throw Object.assign(new Error('daemon timeout'), { statusCode: 500 });
        const imageId = local.get(ref);
        if (!imageId) throw Object.assign(new Error(`No such image: ${ref}`), { statusCode: 404 });
        const held = variants.get(imageId);
        if (!held) return { Id: imageId };
        const [Os, Architecture] = Object.keys(held)[0].split('/');
        return { Id: imageId, Os, Architecture, Descriptor: { mediaType: 'application/vnd.oci.image.index.v1+json' } };
      },
      tag: async () => undefined,
      remove: async () => undefined,
    }),
    modem: {
      dial: ({ path: url }: { path: string }, done: (error: unknown, data?: unknown) => void) => done(null, {
        Manifests: listsVariants ? Object.keys(variants.get(url.split('/')[2]) ?? {}).map((platform) => ({
          Kind: 'image', Available: true,
          ImageData: { Platform: { os: platform.split('/')[0], architecture: platform.split('/')[1] } },
        })) : undefined,
      }),
    },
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
  vi.spyOn(m.store, 'verifyGenerationContent').mockResolvedValue(true);
  vi.spyOn(m.store, 'copyPresentFilesToDir').mockResolvedValue(undefined);
  vi.spyOn(m.store, 'readVerifiedGeneration').mockResolvedValue({ managedRelativePaths: [], entries: [], invocation: null } as never);
  vi.spyOn(m.store, 'reconcileInterruptedRestore').mockResolvedValue(false);
  vi.spyOn(m.store, 'commitRestoreTransaction').mockResolvedValue(undefined);
  vi.spyOn(m.store, 'getGenerationDir').mockReturnValue(tmpDir);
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
      expect(await rollback(options)).toEqual({ policy: false, refused: expect.stringMatching(/no longer the one.*Deploy the version you want again\./) });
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
    expect(await rollback({ bypass: false })).toEqual({ policy: false, refused: 'The held image for service "web" could not be checked.' });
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

describe('services that share one image ID on different platforms', () => {
  const SHARED = id('e');
  const point = (over: Record<string, unknown> = {}) => {
    local.set(HOLD_WEB, SHARED);
    local.set(HOLD_API, SHARED);
    const digest = `registry.example.com/web@${SHARED}`;
    return insertPoint(
      [service('web', [replica(SHARED, HOLD_WEB, digest)]), service('api', [replica(SHARED, HOLD_API, digest)])],
      { content_path: '11111111-1111-4111-8111-111111111111', ...over },
    );
  };

  beforeEach(() => {
    local.set(SHARED, SHARED);
    variants.set(SHARED, { 'linux/amd64': 'clean', 'linux/386': 'critical' });
    project.services = { web: {}, api: { platform: 'linux/386' } };
  });

  it('refuses when only the variant the daemon does not read by default is blocked, and the panel agrees', async () => {
    point();
    expect(await panel()).toBe('prohibited');
    for (const outcome of [await rollback({ bypass: false }), await rollback()]) {
      expect(outcome).toMatchObject({ policy: true, refused: expect.stringContaining(SHARED) });
      expect((outcome as { refused: string }).refused).not.toContain('scan failed');
    }
    expect(scanned).toContain(`registry.example.com/web@${SHARED} linux/386`);
  });

  it('runs when every variant it would start passes, whatever another variant holds', async () => {
    project.services = { web: {}, api: { platform: 'linux/amd64' } };
    point();
    expect(await panel()).not.toBe('prohibited');
    expect(await rollback()).toEqual({ rolledBack: true });
  });

  it('follows the platform the project sets for services that name none', async () => {
    project.services = { web: {}, api: {} };
    point();
    expect(await rollback()).toEqual({ rolledBack: true });
    project.defaultPlatform = 'linux/386';
    expect(await panel()).toBe('prohibited');
    expect(await rollback()).toMatchObject({ policy: true });
  });

  it('reads the variant from where the image ran, not from another name the node also holds it under', async () => {
    local.set(HOLD_API, SHARED);
    insertPoint([service('api', [{ ...replica(SHARED, HOLD_API, `kept/copy@${SHARED}`), imageRef: 'registry.example.com/api:1' }])],
      { content_path: '11111111-1111-4111-8111-111111111111' });
    expect(await rollback()).toMatchObject({ policy: true });
    expect(scanned).toEqual([`registry.example.com/api@${SHARED} linux/386`]);
  });

  it.each([
    ['leaves out the name Compose gave the image of another service built from the same content', true, 'demo-web', SHARED],
    ['leaves out the name Compose gave the image before the service was renamed', true, 'demo-old', SHARED],
    ['keeps the registry name of an image that a service builds', true, 'registry.example.com/api', `registry.example.com/api@${SHARED}`],
    ['keeps the registry name of an image that no service builds', false, 'demo-api', `demo-api@${SHARED}`],
  ])('%s', async (_name, hasBuild, repository, asked) => {
    const api = { ...service('api', [replica(SHARED, HOLD_API, `${repository}@${SHARED}`)]), hasBuild };
    local.set(HOLD_WEB, PASSING);
    local.set(HOLD_API, SHARED);
    insertPoint([service('web', [replica(PASSING, HOLD_WEB)]), api], { content_path: '11111111-1111-4111-8111-111111111111' });
    await rollback();
    expect(scanned).toContain(`${asked} linux/386`);
  });

  it.each([
    ['refuses it for the variant the hook runs', 'critical', 'clean'],
    ['refuses it for the variant the service runs', 'clean', 'critical'],
    ['restores it when both pass', 'clean', 'clean'],
  ] as const)('judges a built image that a hook runs too by both variants, without the name Compose gave it: %s', async (_name, hookRuns, serviceRuns) => {
    variants.set(SHARED, { 'linux/amd64': hookRuns, 'linux/386': serviceRuns });
    project.services = { api: { platform: 'linux/386', pre_start: [{ command: ['true'] }] } };
    local.set(HOLD_API, SHARED);
    insertPoint([{ ...service('api', [replica(SHARED, HOLD_API, `demo-old@${SHARED}`)]), hasBuild: true }],
      { content_path: '11111111-1111-4111-8111-111111111111' });
    const passes = hookRuns === 'clean' && serviceRuns === 'clean';
    expect(await panel() === 'prohibited').toBe(!passes);
    scanned.length = 0;
    const outcome = await rollback();
    expect(outcome).toMatchObject(passes ? { rolledBack: true } : { policy: true, refused: expect.stringContaining('matched') });
    expect([...scanned].sort()).toEqual([SHARED, `${SHARED} linux/386`]);
    expect(JSON.stringify(outcome)).not.toContain('demo-old');
  });

  it('needs no project files when the node holds a single variant', async () => {
    variants.set(SHARED, { 'linux/amd64': 'clean' });
    project.fails = true;
    point();
    expect(await rollback()).toEqual({ rolledBack: true });
  });

  it.each<[string, () => Record<string, unknown> | void]>([
    ['the captured files cannot be rendered', () => { project.fails = true; }],
    ['the point holds no captured files', () => ({ content_path: null })],
    ['the captured files do not have the service', () => { project.services = { web: {} }; }],
    ['the node no longer holds the variant', () => { project.services.api = { platform: 'linux/arm64' }; }],
    ['the platform is not readable', () => { project.services.api = { platform: 'a/b/c/d' }; }],
    ['the project default is not an answer', () => { project.defaultPlatform = undefined; }],
  ])('leaves it to the scan failure setting when %s', async (_name, arrange) => {
    variants.set(SHARED, { 'linux/amd64': 'clean', 'linux/386': 'clean' });
    point(arrange() ?? {});
    expect(await panel()).toBe('prohibited');
    expect(await rollback()).toMatchObject({ policy: true, why: expect.stringContaining('could not be established') });
    m.db.updateGlobalSettings({ security_scan_failure: 'warn' });
    expect(await panel()).not.toBe('prohibited');
    expect(await rollback()).toEqual({ rolledBack: true });
  });

  it.each<[string, () => void, string]>([
    ['Compose quotes a line of an env file', () => {
      Object.assign(project, { fails: true, stderr: 'failed to read .env: line 2: unexpected character "\\n" in variable name "hunter2-value"' });
    }, 'could not render'],
    ['Compose names a required variable', () => {
      Object.assign(project, { fails: true, stderr: 'required variable DB_PASS is missing a value: hunter2-value' });
    }, 'DB_PASS'],
    ['the output is not a project', () => { project.output = 'hunter2-value'; }, 'could not render'],
  ])('never repeats project file content when %s', async (_name, arrange, reason) => {
    const logged = (['error', 'warn', 'log', 'info'] as const).map((level) => vi.spyOn(console, level));
    point();
    arrange();
    expect(await panel()).toBe('prohibited');
    const outcome = await rollback();
    expect(outcome).toMatchObject({ policy: true, why: expect.stringContaining(reason) });
    const said = JSON.stringify([outcome, logged.map((spy) => spy.mock.calls.map((call) => call.map(String)))]);
    expect(said).toContain('could not be established');
    expect(said).not.toContain('hunter2');
  });

  it('names no variable for a project from Git, where a file outside the repository can hold the name', async () => {
    Object.assign(project, { fails: true, stderr: 'required variable DB_PASS is missing a value: hunter2-value' });
    point({ gitops_generation_id: 'gen-1' });
    const outcome = await rollback();
    expect(outcome).toMatchObject({ policy: true, why: expect.stringContaining('could not render') });
    expect(JSON.stringify(outcome)).not.toContain('DB_PASS');
  });

  it('reads the captured files when the daemon cannot list the variants it holds', async () => {
    listsVariants = false;
    point();
    expect(await rollback()).toMatchObject({ policy: true });
  });
});

describe('an accepted finding scoped to an image name', () => {
  const accept = (imagePattern: string) => m.db.createCveSuppression({
    cve_id: CVE, pkg_name: null, image_pattern: imagePattern, reason: 'accepted', created_by: 'admin',
    created_at: Date.now(), expires_at: null, replicated_from_control: 0,
  } as never);
  /** `ranAs` is what the container was created from; undefined is a point captured before that was recorded. */
  const point = (ranAs?: string, declaredImageRef = 'web:1') => {
    local.set(HOLD_WEB, BLOCKED);
    insertPoint([{
      ...service('web', [{ ...replica(BLOCKED, HOLD_WEB), ...(ranAs ? { imageRef: ranAs } : {}) }]), declaredImageRef,
    }]);
  };
  const blocked = { policy: true, refused: expect.stringContaining('blocked rollback') };

  it('still allows that image, and the refusal without it names the image', async () => {
    point('web:1');
    expect(await rollback()).toMatchObject({ policy: true, refused: expect.stringContaining('web:1') });
    accept('web:1');
    expect(await panel()).not.toBe('prohibited');
    expect(await rollback()).toEqual({ rolledBack: true });
  });

  it('does not reach an image it was not given for', async () => {
    point('web:1');
    accept('web:2');
    accept('api:*');
    expect(await rollback()).toMatchObject(blocked);
  });

  it('does not reach the captured image through a tag the file declared before it was deployed', async () => {
    point('web:1', 'web:2');
    accept('web:2');
    expect(await rollback()).toMatchObject(blocked);
  });

  it.each([
    ['whole', BLOCKED],
    ['shortened', BLOCKED.slice(0, 'sha256:'.length + 12)],
  ])('still allows an image the Compose file gives by its ID, %s, for that ID', async (_name, id) => {
    for (const ranAs of [id, undefined]) {
      point(ranAs, id);
      expect(await rollback()).toMatchObject(blocked);
      accept(id);
      expect(await rollback()).toEqual({ rolledBack: true });
      for (const table of ['stack_update_recovery_generations', 'cve_suppressions']) m.db.getDb().prepare(`DELETE FROM ${table}`).run();
    }
  });

  it('does not take an ID that names another image', async () => {
    const other = `sha256:${'0'.repeat(12)}`;
    point(other, other);
    accept(other);
    expect(await rollback()).toMatchObject(blocked);
  });

  it('is not honored while accepted findings do not count for the policy', async () => {
    point('web:1');
    accept('web:1');
    m.db.updateGlobalSettings({ deploy_block_honor_suppressions: '0' });
    expect(await rollback()).toMatchObject(blocked);
  });

  it('reaches an older point only when a scan recorded this image under the declared name', async () => {
    point();
    accept('web:1');
    expect(await rollback()).toMatchObject(blocked);
    local.set('web:1', BLOCKED);
    await fakeScan('web:1');
    expect(await rollback()).toEqual({ rolledBack: true });
  });

  it('is not taken from a name the container only holds as recovery state', async () => {
    point(HOLD_WEB);
    accept('*:hold');
    expect(await rollback()).toMatchObject(blocked);
  });
});

describe('a held image that changes while the policy is being checked', () => {
  const CONTENT = '11111111-1111-4111-8111-111111111111';
  /** Runs `change` after the gate, then the check the up makes before Compose starts. */
  async function rollbackWhile(change: () => void) {
    const started = vi.fn();
    const revert = vi.mocked(m.store.reconcileInterruptedRestore);
    const error = await m.recovery.compensateWithCandidateOutcome(GEN, async (_path, _invocation, _overlay, confirm) => {
      change();
      revert.mockClear();
      await confirm(STACK);
      started();
    }).then(() => null, (e: Error) => e);
    return { error, started, revert };
  }

  it('refuses before anything starts, puts the files back and keeps the rollback point', async () => {
    local.set(HOLD_WEB, PASSING);
    insertPoint([service('web', [replica(PASSING, HOLD_WEB)])], { content_path: CONTENT });
    vi.spyOn(m.docker, 'listProjectMembers').mockResolvedValue([]);
    const { error, started, revert } = await rollbackWhile(() => { local.set(HOLD_WEB, BLOCKED); });
    expect(error).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
    expect(error?.message).toMatch(/service "web".*Deploy the version you want again\./);
    expect(started).not.toHaveBeenCalled();
    expect(restoreFromContext).toHaveBeenCalled();
    expect(revert).toHaveBeenCalledWith(nodeId, STACK, CONTENT, expect.objectContaining({ mayHaveRun: false }));
    expect(m.db.getStackUpdateRecoveryGeneration(GEN)).toMatchObject({ status: 'active', is_current: 1 });
  });

  it('names the kept files when the up fails after that check', async () => {
    const FILE = 'rollback-kept/1/app.conf';
    const entry = { place: `${STACK}/${FILE}`, inStack: FILE };
    local.set(HOLD_WEB, PASSING);
    insertPoint([service('web', [replica(PASSING, HOLD_WEB)])], { content_path: CONTENT });
    restoreFromContext.mockImplementationOnce(async (_meta: unknown, options: { onKept: (kept: typeof entry) => void }) => { options.onKept(entry); return null; });
    const { FileSystemService } = await import('../services/FileSystemService');
    vi.spyOn(FileSystemService.prototype, 'keptFilesNow').mockResolvedValue([{ entry, path: FILE }]);
    vi.spyOn(m.docker, 'listProjectMembers').mockResolvedValue([]);
    const answer = vi.fn();
    const outcome = await m.recovery.compensateWithCandidateOutcome(GEN, async (_path, _invocation, _overlay, confirm) => {
      answer(await confirm(STACK));
      throw new Error('up failed');
    });
    expect(answer).toHaveBeenCalledWith({ keptFiles: [entry] });
    expect(outcome).toMatchObject({ rolledBack: false, runtimeNote: expect.stringContaining(`"${FILE}"`) });
  });

  it('refuses when the same ID now starts another variant', async () => {
    const SHARED = id('e');
    local.set(HOLD_WEB, SHARED);
    local.set(SHARED, SHARED);
    variants.set(SHARED, { 'linux/amd64': 'clean' });
    insertPoint([service('web', [replica(SHARED, HOLD_WEB)])], { content_path: CONTENT });
    const { error, started } = await rollbackWhile(() => { variants.set(SHARED, { 'linux/386': 'critical', 'linux/amd64': 'clean' }); });
    expect(error).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
    expect(started).not.toHaveBeenCalled();
  });

  it('holds the point for recovery when the files cannot be put back', async () => {
    local.set(HOLD_WEB, PASSING);
    insertPoint([service('web', [replica(PASSING, HOLD_WEB)])], { content_path: CONTENT });
    const { error } = await rollbackWhile(() => {
      local.set(HOLD_WEB, BLOCKED);
      vi.mocked(m.store.reconcileInterruptedRestore).mockRejectedValue(new Error('disk full'));
    });
    expect(error).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'post_mutation' });
    expect(m.db.getStackUpdateRecoveryGeneration(GEN)).toMatchObject({ status: 'recovery_required' });
  });
});

describe('the policy and the containers an earlier rollback kept', () => {
  const kept = { id: 'kept-1', name: `${STACK}-web-1-replaced-abcdef012345`, fixedName: true, live: false, project: STACK, service: 'web', number: '1', own: true };
  const running = { ...kept, id: 'running-1', name: `${STACK}-web-1`, live: true };
  const watchRemovals = () => {
    vi.spyOn(m.docker, 'listProjectMembers').mockResolvedValue([kept, running]);
    return vi.spyOn(m.docker, 'removeContainers').mockResolvedValue([{ id: kept.id, success: true }] as never);
  };

  it.each(['manual', 'rollout'] as const)('leaves them and what runs alone when it refuses a %s rollback', async (cause) => {
    local.set(HOLD_WEB, BLOCKED);
    insertPoint([service('web', [replica(BLOCKED, HOLD_WEB)])]);
    const removed = watchRemovals();
    const up = vi.fn();
    const { ReplacedProject } = await import('../services/recoveryReplacedProject');
    const stepAside = vi.spyOn(ReplacedProject.prototype, 'stepAside');
    await expect(m.recovery.compensateWithCandidateOutcome(GEN, up, undefined, cause))
      .rejects.toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation', message: expect.stringContaining('blocked rollback') });
    for (const step of [up, stepAside, removed, restoreFromContext]) expect(step).not.toHaveBeenCalled();
  });

  it.each([
    ['keeps them when a deploy is refused for an image it fetched', true],
    ['removes them once a deploy passes', false],
  ])('%s', async (_name, refused) => {
    const inner = m.compose as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const step of ['assertSopsOverlayOrRefuse', 'ensureExternalNetworksForDeploy', 'noteComposeVersionSkew', 'supersedeGatesForContainerOp', 'retireStaleServiceRecoveries', 'assertProjectClaimForUp', 'refreshExposureCache']) {
      vi.spyOn(inner, step).mockResolvedValue(undefined);
    }
    vi.spyOn(m.compose, 'evaluateDockerEndpoint').mockResolvedValue(null);
    vi.spyOn(m.docker, 'getLegacyOrphanContainersByStack').mockResolvedValue([]);
    vi.spyOn(m.docker, 'removeOwnHooks').mockResolvedValue(undefined);
    const removed = watchRemovals();
    const error = await m.compose.deployStack(STACK, undefined, false, undefined, {
      pullServices: [], pullRefs: [], imagesFirst: 'build',
      verifyPulled: async () => { if (refused) throw new Error('blocked deploy'); },
    }).then(() => null, (e: Error) => e);
    if (refused) {
      expect(error?.message).toContain('blocked deploy');
      expect(removed).not.toHaveBeenCalled();
    } else {
      expect(removed).toHaveBeenCalledWith([kept.id]);
    }
  });
});

describe.each(['deploy', 'update'] as const)('the automatic rollback after a failed %s', (operation) => {
  /** Start a version that crashes; `up` for the previous version is recorded instead of run. No `imageId`: nothing ran before. */
  async function failingOperation(
    imageId: string | null,
    up: typeof m.compose.composeUpWithRecoveryOverride = async () => ({ mutatedByCompose: true }),
  ) {
    const inner = m.compose as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const step of [
      'assertSopsOverlayOrRefuse', 'ensureExternalNetworksForDeploy', 'noteComposeVersionSkew',
      'supersedeGatesForContainerOp', 'retireStaleServiceRecoveries', 'refreshExposureCache',
    ]) {
      vi.spyOn(inner, step).mockResolvedValue(undefined);
    }
    vi.spyOn(m.compose, 'evaluateDockerEndpoint').mockResolvedValue(null);
    vi.spyOn(m.docker, 'removeContainers').mockResolvedValue([]);
    vi.spyOn(m.docker, 'removeOwnHooks').mockResolvedValue(undefined);
    vi.spyOn(m.docker, 'classifyLegacyOrphansForUpdate').mockResolvedValue({ status: 'none' });
    vi.spyOn(m.compose as unknown as { assertProjectClaimForUp: () => Promise<void> }, 'assertProjectClaimForUp').mockResolvedValue(undefined);
    const upPrevious = vi.spyOn(m.compose, 'composeUpWithRecoveryOverride').mockImplementation(up);
    if (imageId) local.set(HOLD_WEB, imageId);
    vi.spyOn(m.recovery, 'captureCandidate').mockImplementation(async () => insertPoint(
      [service('web', imageId ? [replica(imageId, HOLD_WEB)] : [])], { status: 'candidate', phase: 'captured', is_current: 0 },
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

  it('cleans up but reports no rollback when the stack had nothing running before', async () => {
    const { error, upPrevious } = await failingOperation(null);
    expect(error?.message).toContain(CRASH);
    expect(error?.message).toContain('There was no previous version to bring back');
    expect(error?.message).not.toContain('The rollback did not run');
    expect(m.rollbackInfo(error)).toEqual({ attempted: true, rolledBack: false });
    expect(upPrevious).toHaveBeenCalledTimes(1);
  });

  it('leaves the previous version down when the policy blocks it, and still says why the new one failed', async () => {
    const { error, upPrevious } = await failingOperation(BLOCKED);
    expect(error?.message).toContain(CRASH);
    expect(error?.message).toContain('The rollback did not run: Policy "no-criticals" blocked rollback');
    expect(m.rollbackInfo(error)).toEqual({ attempted: true, rolledBack: false });
    expect(upPrevious).not.toHaveBeenCalled();
  });

  it('asks the policy before the links: a link refuses a version the policy allows, and is not looked at for one it blocks', async () => {
    restoreFromContext.mockRejectedValue(new RestoreLinkRefusedError('compose.yaml', 'other_stack'));
    const allowed = await failingOperation(PASSING);
    expect(scanned).toContain(PASSING);
    expect(allowed.error?.message).toContain(CRASH);
    expect(allowed.error?.message).toContain('The rollback did not run: "compose.yaml" is reached through a link into another stack');
    expect(m.rollbackInfo(allowed.error)).toEqual({ attempted: true, rolledBack: false });
    expect(allowed.upPrevious).not.toHaveBeenCalled();
    expect(restoreFromContext).toHaveBeenCalledTimes(1);

    m.db.getDb().prepare('DELETE FROM stack_update_recovery_generations').run();
    const blocked = await failingOperation(BLOCKED);
    expect(blocked.error?.message).toContain('The rollback did not run: Policy "no-criticals" blocked rollback');
    expect(blocked.error?.message).not.toContain('link');
    expect(restoreFromContext).toHaveBeenCalledTimes(1);
  });

  it.each(['a link', 'a failed copy'])('says what to fix when %s stops the restore after files had been kept', async (what) => {
    const link = new RestoreLinkRefusedError('compose.yaml', 'other_stack');
    link.message = linkRefusalAfterKeep(link);
    const reason = what === 'a link'
      ? Object.assign(link, { restoreRevertFailed: true })
      : new RollbackCopyError('.env', Object.assign(new Error('full'), { code: 'ENOSPC' }), false);
    restoreFromContext.mockRejectedValue(reason);
    const { error, upPrevious } = await failingOperation(PASSING);
    expect(error?.message).toContain(CRASH);
    expect(error?.message).toContain(`The rollback did not bring the previous version back. ${what === 'a link' ? '"compose.yaml" is reached' : 'Sencho could not keep a copy of ".env"'}`);
    expect(error?.message).toContain(what === 'a link' ? 'Replace the link with a regular file or folder' : 'check the files that the services mount');
    expect(error?.message).not.toMatch(/did not run|no files were (?:written|changed)/i);
    expect(m.rollbackInfo(error)).toEqual({ attempted: true, rolledBack: false });
    expect(upPrevious).not.toHaveBeenCalled();
  });

  it('refuses the previous version when its held image moves before it starts', async () => {
    const started = vi.fn();
    const { error } = await failingOperation(PASSING, async (...args) => {
      local.set(HOLD_WEB, BLOCKED);
      await args[5]?.(STACK);
      started();
      return { mutatedByCompose: true };
    });
    expect(error?.message).toContain('Deploy the version you want again.');
    expect(m.rollbackInfo(error)).toEqual({ attempted: true, rolledBack: false });
    expect(started).not.toHaveBeenCalled();
  });
});

describe('a rollback whose previous version restarts after the check', () => {
  it.each([
    ['manual', { rolledBack: true, notRestored: 'Kept.' }],
    ['rollout', { rolledBack: true, notRestored: 'Kept.' }],
    // The version it replaces is the one that failed, so it is not kept.
    ['failed_run', true],
  ] as const)('is a success for a %s restore', async (cause, outcome) => {
    const { ReplacedProject } = await import('../services/recoveryReplacedProject');
    const noted = vi.spyOn(ReplacedProject.prototype, 'notePassedCheck');
    const removed = vi.spyOn(ReplacedProject.prototype, 'remove');
    const kept = vi.spyOn(ReplacedProject.prototype, 'removeUnlessRestarting').mockResolvedValue(cause === 'failed_run' ? null : 'Kept.');
    try {
      local.set(HOLD_WEB, PASSING);
      insertPoint([service('web', [replica(PASSING, HOLD_WEB)])]);
      const up = async () => ({ mutatedByCompose: true as const });
      expect(await (cause === 'failed_run'
        ? m.recovery.compensateWithCandidate(GEN, up)
        : m.recovery.compensateWithCandidateOutcome(GEN, up, undefined, cause))).toEqual(outcome);
      expect(noted).toHaveBeenCalledOnce();
      expect(kept).toHaveBeenCalledOnce();
      expect(removed).toHaveBeenCalledTimes(cause === 'failed_run' ? 1 : 0);
    } finally {
      for (const spy of [noted, removed, kept]) spy.mockRestore();
    }
  });
});

describe('once a restore is complete', () => {
  const up = async (...args: unknown[]) => {
    await (args[3] as (project: string) => Promise<void>)(STACK);
    return { mutatedByCompose: true as const };
  };
  const isOpen = () => m.db.isComposeRunOpen(nodeId, STACK);

  beforeEach(() => {
    local.set(HOLD_WEB, PASSING);
    insertPoint([service('web', [replica(PASSING, HOLD_WEB)])]);
    m.db.openComposeRun(nodeId, STACK);
  });
  afterEach(() => m.db.closeComposeRun(nodeId, STACK));

  it('records the version, sets the replaced one aside and looks a second time, before it reports a rollout', async () => {
    const steps: string[] = [];
    const { ReplacedProject } = await import('../services/recoveryReplacedProject');
    const note = (step: string, answer?: unknown) => async () => { steps.push(step); return answer as never; };
    vi.spyOn(ReplacedProject.prototype, 'setAside').mockImplementation(note('set aside'));
    vi.spyOn(ReplacedProject.prototype, 'removeUnlessRestarting').mockImplementation(note('second look', null));
    vi.spyOn(m.recovery as unknown as { recordRestore: () => Promise<void> }, 'recordRestore').mockImplementation(note('version'));
    vi.spyOn(m.recovery as unknown as { beginGitOpsRecovery: () => unknown }, 'beginGitOpsRecovery').mockReturnValue({
      succeeded: () => { steps.push('rollout'); return null; }, failed: () => steps.push('failed'),
    });
    expect(await m.recovery.compensateWithCandidateOutcome(GEN, up, undefined, 'rollout')).toEqual({ rolledBack: true });
    expect(steps).toEqual(['set aside', 'version', 'second look', 'rollout']);
    expect(isOpen()).toBe(false);
  });

  it('leaves the run open when the second look did not find the previous version steady', async () => {
    const { ReplacedProject } = await import('../services/recoveryReplacedProject');
    vi.spyOn(ReplacedProject.prototype, 'removeUnlessRestarting').mockResolvedValue('Kept.');
    await m.recovery.compensateWithCandidateOutcome(GEN, up);
    expect(isOpen()).toBe(true);
  });

  it('removes what an earlier rollback kept of the project it starts, before it starts it', async () => {
    const aside = { id: 'kept-1', name: `${STACK}-web-1-replaced-abcdef012345`, fixedName: true, live: false, project: STACK, service: 'web', number: '1', own: true };
    vi.spyOn(m.docker, 'listProjectMembers').mockResolvedValue([aside]);
    const removed = vi.spyOn(m.docker, 'removeContainers').mockResolvedValue([{ id: aside.id, success: true }] as never);
    const started = vi.fn(() => expect(removed).toHaveBeenCalledWith([aside.id]));
    await m.recovery.compensateWithCandidateOutcome(GEN, async (...args) => { const result = await up(...args); started(); return result; });
    expect(started).toHaveBeenCalledOnce();
    expect(removed).toHaveBeenCalledOnce();
  });

  it.each([
    ['the database fails', async () => {
      vi.spyOn(m.recovery as unknown as { recordRestore: () => Promise<void> }, 'recordRestore').mockRejectedValue(new Error('disk full'));
    }],
    ['its snapshot cannot be cleaned up', async () => {
      m.db.getDb().prepare("UPDATE stack_update_recovery_generations SET content_path = '11111111-1111-4111-8111-111111111111'").run();
      writeFileSync(path.join(tmpDir, 'generation.json'), '{}');
      vi.spyOn(m.store, 'commitRestoreTransaction').mockRejectedValue(new Error('busy'));
      vi.spyOn(m.store, 'hasPendingRestoreIntent').mockResolvedValue(false);
    }],
  ])('does not start the replaced version again when %s', async (_what, fail) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { ReplacedProject } = await import('../services/recoveryReplacedProject');
    const putBack = vi.spyOn(ReplacedProject.prototype, 'putBack');
    const keep = vi.spyOn(ReplacedProject.prototype, 'keep').mockResolvedValue('Kept.');
    await fail();
    expect(await m.recovery.compensateWithCandidateOutcome(GEN, up)).toMatchObject({
      rolledBack: false, failureClass: 'post_mutation', runtimeNote: 'Kept.',
    });
    expect(putBack).not.toHaveBeenCalled();
    expect(keep).toHaveBeenCalledOnce();
  });
});

describe('a rollback that ends before the previous version starts', () => {
  const CONTENT = '11111111-1111-4111-8111-111111111111';
  const running = (project: string) => ({
    id: 'running-container', name: 'web', fixedName: false, live: true, project, service: 'web', number: '1', own: true,
  });
  const stopped = () => ({ ...service('web', [{ ...replica(PASSING, HOLD_WEB), state: 'stopped' as const }]), scale: 0 });
  const isOpen = () => m.db.isComposeRunOpen(nodeId, STACK);
  /** Like the real one: the run opens just before the step that stops the replaced version. */
  const upOf = (project: string, fails = false) => async (...args: unknown[]) => {
    m.db.openComposeRun(nodeId, STACK);
    await (args[3] as (project: string) => Promise<void>)(project);
    if (fails) throw new Error('up failed');
    return { mutatedByCompose: true as const };
  };
  const restore = (up: (...args: unknown[]) => Promise<{ mutatedByCompose: true }>) => m.recovery
    .compensateWithCandidateOutcome(GEN, up, undefined, 'manual')
    .catch((error: Error & { code?: string; failureClass?: string }) => ({
      code: error.code, message: error.message, failureClass: error.failureClass,
    }));

  beforeEach(() => {
    local.set(HOLD_WEB, PASSING);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(m.recovery as unknown as { currentProject: () => Promise<string> }, 'currentProject').mockResolvedValue('saved-name');
    vi.spyOn(m.docker, 'getContainersByStack').mockResolvedValue([]);
  });
  afterEach(() => m.db.closeComposeRun(nodeId, STACK));

  it.each([
    ['Docker does not answer before the first stop', true, false],
    ['the start fails', false, true],
  ])('leaves the run open only for what may have been changed, when %s', async (_what, isDockerDown, open) => {
    insertPoint([service('web', [replica(PASSING, HOLD_WEB)])], { content_path: CONTENT });
    const members = vi.spyOn(m.docker, 'listProjectMembers').mockResolvedValue([]);
    const { ReplacedProject } = await import('../services/recoveryReplacedProject');
    if (isDockerDown) members.mockRejectedValue(new Error('timeout'));
    vi.spyOn(ReplacedProject.prototype, 'putBack').mockResolvedValue(null);
    expect(await restore(upOf(STACK, !isDockerDown))).toMatchObject({ rolledBack: false });
    expect(isOpen()).toBe(open);
  });

  it.each([
    ['the project it was taken from runs', { content_path: CONTENT }, 'taken-from', true],
    ['it is from before the content store and the stack runs', {}, STACK, true],
    ['only a copy under another name runs', { content_path: CONTENT }, 'by-hand', false],
    ['only a leftover pre_start hook runs', { content_path: CONTENT }, 'taken-from', false, { hook: true as const }],
  ])('looks before it restores a file whether %s, for a point at which nothing ran', async (_what, over, project, refused, hook: { hook?: true } = {}) => {
    const { projectFingerprint } = await import('../services/recoveryEarlierProject');
    insertPoint([stopped()], { ...over, projects_at_capture: JSON.stringify([projectFingerprint(STACK, 'taken-from')]) });
    vi.spyOn(m.docker, 'listProjectMembers').mockResolvedValue([{ ...running(project), ...hook }]);
    const { stopsForNothing } = m.recovery;
    const row = m.db.getStackUpdateRecoveryGeneration(GEN)!;
    expect((await stopsForNothing.call(m.recovery, row)).running).toHaveLength(refused ? 1 : 0);
    if (!refused) return;
    expect(await restore(upOf(STACK))).toEqual({
      code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation',
      message: expect.stringMatching(/Nothing was changed\. To go back anyway, .*\(container ids: running-cont\), then roll back\.$/),
    });
    expect(restoreFromContext).not.toHaveBeenCalled();
  });

  it('does not say that nothing changed when the files of an older point stay in place', async () => {
    insertPoint([service('web', [replica(PASSING, HOLD_WEB)])]);
    vi.spyOn(m.docker, 'listProjectMembers').mockResolvedValue([]);
    const res = await restore(upOf('other-name'));
    expect(res).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'post_mutation' });
    expect(res).toMatchObject({ message: expect.stringContaining('No container was changed, but the files of the recovery point are in place now; the next deploy') });
    expect(res).not.toMatchObject({ message: expect.stringContaining('Nothing was changed') });
    const { rollbackNote } = await import('../helpers/rollbackNote');
    expect(rollbackNote({ code: 'ROLLBACK_PROHIBITED', error: (res as { message: string }).message }, false)).toContain('are in place now');
  });
});

describe('a refusal after the files of an older point were restored', () => {
  it('says to stop the running containers on the host, where Stop no longer finds them', async () => {
    local.set(HOLD_WEB, PASSING);
    insertPoint([service('web', [replica(PASSING, HOLD_WEB)])]);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(m.recovery as unknown as { currentProject: () => Promise<string> }, 'currentProject').mockResolvedValue('other');
    vi.spyOn(m.docker, 'listProjectMembers').mockResolvedValue([
      { id: 'abcdef0123456789', name: 'other-web-1', fixedName: false, live: true, project: 'other', service: 'web', number: '1', own: true },
    ]);
    const error = await m.recovery.compensateWithCandidateOutcome(GEN, async (...args) => {
      await args[3]?.(STACK);
      return { mutatedByCompose: true };
    }, undefined, 'manual').catch((reason: Error & { code?: string; failureClass?: string }) => reason) as Error;
    const said = '(container ids: abcdef012345). No container was changed, but the files of the recovery point are in place now. '
      + 'If nobody needs them, stop them on the host, then roll back again';
    expect(error).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'post_mutation', message: expect.stringContaining(said) });
    const { rollbackNote } = await import('../helpers/rollbackNote');
    expect(rollbackNote({ code: 'ROLLBACK_PROHIBITED', error: error.message }, false)).toContain(said);
  });
});

describe('a rollback to files that do not define a service that ran', () => {
  const ran = () => service('worker', [replica(PASSING, HOLD_WEB)]);
  const added = () => service('site', []);
  const missing = () => ({ ...service('web', []), scale: 1, notInFiles: true });
  const restore = (cause: 'manual' | 'rollout') => m.recovery
    .compensateWithCandidateOutcome(GEN, async () => ({ mutatedByCompose: true }), undefined, cause)
    .catch((error: Error & { code?: string }) => ({ code: error.code, message: error.message }));

  it.each([
    ['manual', 'was removed', () => [ran(), missing()], true],
    ['manual', 'looks renamed', () => [added(), ran(), missing()], false],
    ['rollout', 'looks renamed', () => [added(), ran(), missing()], true],
    ['rollout', 'was the only one that ran', () => [added(), missing()], false],
  ] as const)('of a %s restore, when that service %s', async (cause, _what, services, restored) => {
    local.set(HOLD_WEB, PASSING);
    insertPoint(services());
    expect(await restore(cause)).toEqual(restored
      ? { rolledBack: true, notRestored: expect.stringContaining('back without the service "web"') }
      : { code: 'ROLLBACK_PROHIBITED', message: expect.stringContaining('do not define the service "web"') });
  });
});

describe.each(['this node', 'a proxy node'] as const)('a Git rollout that crashes on %s', (where) => {
  const markerFile = () => path.join(process.env.COMPOSE_DIR as string, STACK, '.blueprint.json');
  const NOT_RESTORED = 'It did not restore the previous version.';
  const MAYBE_DOWN = 'It may not have started the previous version.';
  const CRASHED = `${CRASH}\nExit Code: 1\nContainer exited after deployment. Check container logs for details.`;

  /** Roll the crashing version out over `imageId`, and return the answer and the row the console lists. */
  async function crashOver(
    imageId: string | null,
    up: () => Promise<unknown> = async () => ({ mutatedByCompose: true }),
    contentPath: string | null = null,
    earlier: { note: string; refusedBeforeStart?: boolean } | null = null,
    alsoRan: unknown[] = [],
  ) {
    const { BlueprintService } = await import('../services/BlueprintService');
    const { FileSystemService } = await import('../services/FileSystemService');
    const blueprint = m.db.createBlueprint({
      name: STACK, description: null, compose_content: 'services: {}\n', selector: { type: 'nodes', ids: [nodeId] },
      drift_mode: 'suggest', classification: 'stateless', classification_reasons: [], enabled: true, created_by: 'admin',
    });
    const marker = { blueprintId: blueprint.id, revision: 1, lastApplied: 1, applicationId: 'app-1', bindingRevision: 'intent-1' };
    writeFileSync(markerFile(), JSON.stringify(marker));
    vi.spyOn(FileSystemService.prototype, 'writeStackFile').mockResolvedValue(undefined);
    vi.spyOn(FileSystemService.prototype, 'removeAlternateRootComposeFiles').mockResolvedValue(undefined);
    if (imageId) local.set(HOLD_WEB, imageId);
    local.set('web:next', PASSING);
    vi.spyOn(m.recovery, 'getUnfinishedCurrent').mockResolvedValue(null as never);
    vi.spyOn(m.recovery, 'markFilesReplaced').mockResolvedValue(undefined);
    vi.spyOn(m.recovery, 'captureCandidate').mockImplementation(async () => insertPoint(
      [service('web', imageId ? [replica(imageId, HOLD_WEB)] : []), ...alsoRan], { status: 'candidate', phase: 'captured', is_current: 0, content_path: contentPath },
    ) as never);
    const proto = Object.getPrototypeOf(m.compose) as typeof m.compose;
    vi.spyOn(proto, 'deployStack').mockImplementation(async (_stack, _ws, _atomic, context) => {
      if (!earlier?.refusedBeforeStart) context?.beforeUp?.();
      throw new Error(CRASHED);
    });
    const upPrevious = vi.spyOn(proto, 'composeUpWithRecoveryOverride').mockImplementation(up as never);
    const target = where === 'this node' ? nodeId : await proxyNode();
    if (earlier) {
      m.db.upsertDeployment({ blueprint_id: blueprint.id, node_id: target, status: 'active', last_error: earlier.note });
    }
    const outcome = await BlueprintService.getInstance().deployAuthorizedMaterialization({
      blueprint, node: m.db.getNode(target)!, composeContent: 'services:\n  web:\n    image: web:next\n',
      marker, auditPath: '/api/blueprints/1/rollout/app-1', captureRecovery: true,
    });
    return { outcome, row: m.db.getDeployment(blueprint.id, target), upPrevious };
  }

  /** A node behind the proxy, whose own apply route answers the rollout. */
  async function proxyNode(): Promise<number> {
    const [{ default: axios }, { default: request }, { default: jwt }, { app }, { TEST_JWT_SECRET }] = await Promise.all([
      import('axios'), import('supertest'), import('jsonwebtoken'), import('../index'), import('./helpers/setupTestDb'),
    ]);
    vi.spyOn(axios, 'get').mockResolvedValue({ status: 200, data: [] });
    vi.spyOn(axios, 'post').mockImplementation(async (url, body) => {
      const answer = await request(app).post(new URL(url).pathname)
        .set('Authorization', `Bearer ${jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' })}`)
        .send(body as object);
      return { status: answer.status, data: answer.body };
    });
    return m.db.addNode({
      name: `proxy-${Date.now()}`, type: 'remote', mode: 'proxy', compose_dir: '/tmp/compose', is_default: false,
      api_url: 'https://remote.example.com:1852', api_token: 'remote-tok',
    });
  }

  afterEach(() => {
    rmSync(markerFile(), { force: true });
    m.db.getDb().prepare('DELETE FROM blueprint_deployments').run();
    m.db.getDb().prepare('DELETE FROM blueprints').run();
  });

  it('says that the previous version was not restored, and names the policy, image and finding', async () => {
    const { outcome, row, upPrevious } = await crashOver(BLOCKED);
    expect(outcome.status).toBe('failed');
    expect(outcome.error).toContain(CRASHED);
    expect(outcome.error).toMatch(new RegExp(
      `\\nThe automatic rollback failed: Policy "no-criticals" blocked rollback: .*matched severity threshold.*${BLOCKED}.*\\. It did not restore the previous version\\.$`,
    ));
    expect(row).toMatchObject({ status: 'failed', last_error: outcome.error });
    expect(upPrevious).not.toHaveBeenCalled();
  });

  it('says only why the new version failed when the previous one is back', async () => {
    const { outcome, row, upPrevious } = await crashOver(PASSING);
    expect(outcome.error).toMatch(/Check container logs for details\.$/);
    expect(row?.last_error).toBe(outcome.error);
    expect(upPrevious).toHaveBeenCalledTimes(1);
  });

  it('says that there was no version to bring back when the stack had nothing running before', async () => {
    const { outcome, row, upPrevious } = await crashOver(null);
    expect(outcome.error).toMatch(/details\.\nThe automatic rollback failed: the stack had no running containers under its project name before, so there was no version to bring back\. It did not restore the previous version\.$/);
    expect(row?.last_error).toBe(outcome.error);
    expect(upPrevious).toHaveBeenCalledTimes(1);
  });

  it('says that a service that ran before is not in the earlier files, once the others are back, without its name', async () => {
    const cache = { ...service('cache', []), scale: 1, notInFiles: true };
    const { outcome, row, upPrevious } = await crashOver(PASSING, undefined, null, null, [cache]);
    expect(outcome.error).toMatch(/details\.\nThe rollback is incomplete\. The previous version is back without one or more services that ran before: its files do not define them\.$/);
    expect(row?.last_error).toBe(outcome.error);
    expect(upPrevious).toHaveBeenCalledTimes(1);
  });

  describe('over the note of an earlier rollback that failed', () => {
    const note = 'The automatic rollback failed: another operation was running on the stack. It did not restore the previous version.';

    it('keeps it when the deploy was refused before it started anything', async () => {
      const { outcome, row } = await crashOver(PASSING, undefined, null, { note, refusedBeforeStart: true });
      expect(outcome.error).not.toContain('automatic rollback');
      expect(row?.last_error).toBe(`${outcome.error}\nEarlier: ${note}`);
    });

    it('replaces it when the rollback of this deploy fails too', async () => {
      const { outcome, row } = await crashOver(BLOCKED, undefined, null, { note });
      expect(outcome.error).toContain('Policy "no-criticals" blocked rollback');
      expect(row?.last_error).toBe(outcome.error);
    });

    it('drops it when the rollback of this deploy works', async () => {
      const { outcome, row } = await crashOver(PASSING, undefined, null, { note });
      expect(outcome.error).toMatch(/Check container logs for details\.$/);
      expect(row?.last_error).toBe(outcome.error);
    });
  });

  it('quotes nothing of a rollback that Compose failed, and does not claim to know what runs', async () => {
    const { outcome } = await crashOver(PASSING, async () => { throw new Error('/srv/private.env: line 3: TOKEN=abc'); });
    expect(outcome.error).toMatch(/details\.\nThe automatic rollback failed\. It may not have started the previous version\.$/);
  });

  it.each<[code: string, ending: string, refuse: () => Error | Promise<Error>]>([
    ['docker_endpoint_protected', NOT_RESTORED, () => new DockerEndpointProtectedError({ reason: 'unresolved', service: null, message: RAW_ROLLBACK_ERROR })],
    ['secret_volume_protected', NOT_RESTORED, () => new SecretVolumeProtectedError(RAW_ROLLBACK_ERROR)],
    ['project_claim_conflict', NOT_RESTORED, async () => new (await import('../services/ComposeService')).ComposeProjectClaimError(RAW_ROLLBACK_ERROR)],
    ['data_restore', NOT_RESTORED, () => new DataRestoreFenceError(RAW_ROLLBACK_ERROR, 'stack', 'directory')],
    ['ROLLBACK_PROHIBITED', NOT_RESTORED, () => new Error(RAW_ROLLBACK_ERROR)],
    ['GENERATION_CONTENT_MISSING', MAYBE_DOWN, () => new Error(RAW_ROLLBACK_ERROR)],
    ['HELD_IMAGE_MISSING', MAYBE_DOWN, () => new Error(RAW_ROLLBACK_ERROR)],
    ['RECOVERY_PROBE_FAILED', MAYBE_DOWN, () => new Error(RAW_ROLLBACK_ERROR)],
  ])('words %s itself when the start of the previous version ends with it', async (code, ending, refuse) => {
    const up = async () => { throw Object.assign(await refuse(), { code }); };
    const { outcome, row } = await crashOver(PASSING, up, '11111111-1111-4111-8111-111111111111');
    const reason = QUOTED_ROLLBACK_CODES[code];
    expect(outcome.error?.split('\n').at(-1)).toBe(`The automatic rollback failed${reason ? `: ${reason}` : ''}. ${ending}`);
    expect(`${outcome.error}${row?.last_error}`).not.toContain('S3cretPw');
  });

  it('says that the held image could not be checked, without what Docker answered', async () => {
    unreadable.add(HOLD_WEB);
    const { outcome } = await crashOver(PASSING);
    expect(outcome.error).toMatch(/\nThe automatic rollback failed: The held image for service "web" could not be checked\. It did not restore the previous version\.$/);
    expect(outcome.error).not.toContain('daemon timeout');
  });
});

describe('a rollback that the policy and the check of whose containers these are both look at', () => {
  const RECOVERY_ID = 'service-recovery-point';
  let api: import('supertest').Agent;
  let steps: string[];
  let containers: Array<Record<string, unknown>>;
  /** Runs once the ownership check passed. */
  let afterOwnership: () => void;
  let afterStart: () => void;
  const runCompose = vi.mocked(spawn).getMockImplementation()!;

  const stackDir = () => path.join(process.env.COMPOSE_DIR as string, STACK);
  const container = (dir: string, State = 'running') => ({
    Id: (dir === stackDir() ? '1' : '2').repeat(64), Names: ['/app-web-1'], State,
    Labels: {
      'com.docker.compose.project': STACK, 'com.docker.compose.service': 'web',
      'com.docker.compose.project.working_dir': dir, 'com.docker.compose.project.config_files': path.join(dir, 'compose.yaml'),
    },
  });
  const ofAnotherProject = () => container('/srv/other');
  /** What happened, each step once per run of the same step. */
  const order = () => steps.filter((step, i) => step !== steps[i - 1]);

  beforeAll(async () => {
    const [{ default: request }, { app }, { loginAsTestAdmin }] = await Promise.all([
      import('supertest'), import('../index'), import('./helpers/setupTestDb'),
    ]);
    api = request.agent(app).set('Cookie', await loginAsTestAdmin(app)) as unknown as import('supertest').Agent;
  });

  beforeEach(async () => {
    steps = [];
    containers = [container(stackDir())];
    afterOwnership = () => undefined;
    afterStart = () => undefined;
    project.output = JSON.stringify({
      name: STACK, services: Object.fromEntries(['web', 'api'].map((name) => [name, { image: `${name}:latest`, pull_policy: 'never' }])), 'x-sencho-platform': '',
    });
    project.images = 'web:latest\napi:latest\n';
    local.set('web:latest', PASSING);
    local.set('api:latest', PASSING);

    vi.mocked(spawn).mockImplementation(((command: string, args: string[], options: object) => {
      // An image step starts and replaces nothing.
      if (args.includes('up') && !args.includes('--no-start')) {
        steps.push('up');
        afterStart();
      }
      return runCompose(command, args, options);
    }) as never);
    vi.mocked(m.trivy.scanImagePreflight).mockImplementation((async (...args: Parameters<typeof fakeScan>) => {
      steps.push('policy');
      return fakeScan(...args);
    }) as never);
    const daemon = {
      ...m.docker.getDocker(),
      listContainers: async () => containers,
      getContainer: () => ({
        inspect: async () => ({ State: { Status: 'running', ExitCode: 1 }, Image: PASSING, Config: {}, Mounts: [] }),
        logs: async () => Buffer.from(''),
      }),
    } as never;
    vi.mocked(m.docker.getDocker).mockReturnValue(daemon);
    const { NodeRegistry } = await import('../services/NodeRegistry');
    vi.spyOn(NodeRegistry.getInstance(), 'getDocker').mockReturnValue(daemon);
    const claim = m.docker.upProjectClaim;
    vi.spyOn(m.docker, 'upProjectClaim').mockImplementation(async function (this: typeof m.docker, ...args) {
      steps.push('ownership');
      const answer = await claim.apply(this, args);
      if (answer.safe) afterOwnership();
      return answer;
    });
    const { ComposeService } = await import('../services/ComposeService');
    vi.spyOn(ComposeService.prototype, 'evaluateDockerEndpoint').mockResolvedValue(null);
  });

  afterEach(() => {
    vi.mocked(spawn).mockImplementation(runCompose);
    m.db.getDb().prepare('DELETE FROM service_update_recovery').run();
  });

  const refusedBy = {
    policy: { status: 409, body: expect.objectContaining({ error: expect.stringContaining('no-criticals') }) },
    ownership: { status: 409, body: expect.objectContaining({ code: 'project_claim_conflict', error: expect.stringContaining('Nothing was started or replaced') }) },
  };

  describe('from a rollback point', () => {
    const post = () => api.post(`/api/stacks/${STACK}/rollback`).send({});
    const point = (imageId: string) => {
      local.set(HOLD_WEB, imageId);
      insertPoint([service('web', [replica(imageId, HOLD_WEB)])], {
        content_path: '11111111-1111-4111-8111-111111111111', override_path: path.join(tmpDir, 'recovery-override.yml'),
      });
      writeFileSync(path.join(tmpDir, 'recovery-override.yml'), 'services: {}\n');
    };
    const pointIsIntact = () => expect(m.db.getStackUpdateRecoveryGeneration(GEN)).toMatchObject({ status: 'active', is_current: 1 });

    it('asks the policy, then whose containers these are, and only then starts the previous version', async () => {
      point(PASSING);
      const answer = await post();
      expect(answer.body).toMatchObject({ recoveryId: GEN });
      expect(order()).toEqual(['policy', 'ownership', 'up']);
    });

    it('is refused for a container of another project although the policy allows it, with the files put back', async () => {
      point(PASSING);
      containers.push(ofAnotherProject());
      const answer = await post();
      expect(answer).toMatchObject(refusedBy.ownership);
      expect(answer.body.failureClass).toBe('pre_mutation');
      expect(order()).toEqual(['policy', 'ownership']);
      expect(restoreFromContext).toHaveBeenCalledTimes(1);
      expect(m.store.reconcileInterruptedRestore).toHaveBeenCalledTimes(2);
      pointIsIntact();
    });

    it('is refused by the policy before any file moves when both would refuse it', async () => {
      point(BLOCKED);
      containers.push(ofAnotherProject());
      const answer = await post();
      expect(answer).toMatchObject(refusedBy.policy);
      expect(answer.body).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
      expect(order()).toEqual(['policy']);
      expect(restoreFromContext).not.toHaveBeenCalled();
      pointIsIntact();
    });

    it('is still refused for another project when an administrator overrides the policy', async () => {
      point(BLOCKED);
      containers.push(ofAnotherProject());
      const answer = await api.post(`/api/stacks/${STACK}/rollback?ignorePolicy=true`).send({});
      expect(answer).toMatchObject(refusedBy.ownership);
      expect(steps).not.toContain('up');
      pointIsIntact();
    });

    it('is refused when the held image moves after the containers were checked', async () => {
      point(PASSING);
      afterOwnership = () => { local.set(HOLD_WEB, BLOCKED); };
      const answer = await post();
      expect(answer).toMatchObject({ status: 409, body: { code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' } });
      expect(answer.body.error).toContain('Deploy the version you want again.');
      expect(order()).toEqual(['policy', 'ownership']);
      pointIsIntact();
    });

    it('leaves a run that was open before as it was when it is refused', async () => {
      m.db.openComposeRun(nodeId, STACK);
      point(PASSING);
      afterOwnership = () => { local.set(HOLD_WEB, BLOCKED); };
      expect((await post()).body).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
      expect(m.db.isComposeRunOpen(nodeId, STACK)).toBe(true);
      m.db.closeComposeRun(nodeId, STACK);
    });

    it('leaves no trace of a Compose run when the held image moves before Compose starts', async () => {
      const record = JSON.stringify({
        version: { generationId: 'B', artifactSetId: 'artifacts-B', fromGit: true, composeSha256: 'b'.repeat(64) }, containers: ['1'.repeat(64)],
      });
      m.db.setStackVersion(nodeId, STACK, record);
      m.db.closeComposeRun(nodeId, STACK);
      point(PASSING);
      afterOwnership = () => { local.set(HOLD_WEB, BLOCKED); };
      expect((await post()).body).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
      expect(steps).not.toContain('up');
      expect(m.db.isComposeRunOpen(nodeId, STACK)).toBe(false);
      expect(m.db.getStackVersion(nodeId, STACK)).toBe(record);
      m.db.setStackVersion(nodeId, STACK, null);
    });
  });

  describe('from the backup of the files, on a stack without a rollback point', () => {
    const post = () => api.post(`/api/stacks/${STACK}/rollback`).send({});
    const composeFile = () => path.join(stackDir(), 'compose.yaml');
    const [BACKED_UP, CURRENT] = ['1', '2'].map((tag) => `services:\n  web:\n    image: web:latest\n    labels: { version: "${tag}" }\n`);

    beforeEach(async () => {
      const { FileSystemService } = await import('../services/FileSystemService');
      writeFileSync(composeFile(), BACKED_UP);
      await FileSystemService.getInstance(nodeId).backupStackFiles(STACK);
      writeFileSync(composeFile(), CURRENT);
    });

    it('asks the policy, then whose containers these are, and only then starts the previous version', async () => {
      const answer = await post();
      expect(answer.body).toMatchObject({ message: expect.stringContaining('rolled back') });
      expect(order()).toEqual(['policy', 'ownership', 'up']);
      expect(readFileSync(composeFile(), 'utf8')).toBe(BACKED_UP);
    });

    it.each<[string, string, boolean, keyof typeof refusedBy, string[]]>([
      ['the policy', BLOCKED, false, 'policy', ['policy']],
      ['the policy when both would refuse it', BLOCKED, true, 'policy', ['policy']],
      ['the check of the containers although the policy allows it', PASSING, true, 'ownership', ['policy', 'ownership']],
    ])('is refused by %s, with the files put back', async (_name, image, foreign, by, asked) => {
      local.set('web:latest', image);
      if (foreign) containers.push(ofAnotherProject());
      expect(await post()).toMatchObject(refusedBy[by]);
      expect(order()).toEqual(asked);
      // A policy refusal is answered first; the files follow right after.
      await vi.waitFor(() => expect(readFileSync(composeFile(), 'utf8')).toBe(CURRENT));
    });
  });

  describe('of one service', () => {
    const post = () => api.post(`/api/stacks/${STACK}/services/web/restore`).send({ recoveryId: RECOVERY_ID });
    const point = (imageId: string) => m.db.insertServiceUpdateRecovery({
      id: RECOVERY_ID, node_id: nodeId, stack_name: STACK, service_name: 'web',
      replicas_json: JSON.stringify([{ imageId, repoDigest: null, imageRef: 'web:latest' }]), majority_image_id: imageId,
      declared_image_ref: 'web:latest', weak_floating_tag: 0, health_gate_id: null, status: 'active',
      expires_at: Date.now() + 3_600_000, claim_expires_at: null, created_at: Date.now(), created_by: 'admin',
    });

    it('asks whose containers these are, then the policy, and the first again right before the start', async () => {
      point(PASSING);
      await post();
      expect(order()).toEqual(['ownership', 'policy', 'ownership', 'up']);
    });

    it.each<[string, string, boolean, keyof typeof refusedBy, string[]]>([
      ['the policy although the containers are its own', BLOCKED, false, 'policy', ['ownership', 'policy']],
      ['the check of the containers when both would refuse it', BLOCKED, true, 'ownership', ['ownership']],
      ['the check of the containers although the policy allows it', PASSING, true, 'ownership', ['ownership']],
    ])('is refused by %s', async (_name, image, foreign, by, asked) => {
      point(image);
      if (foreign) containers.push(ofAnotherProject());
      expect(await post()).toMatchObject(refusedBy[by]);
      expect(order()).toEqual(asked);
      expect(m.db.getServiceUpdateRecovery(RECOVERY_ID)).toMatchObject({ status: 'active' });
    });

    it('is refused for a container that appears while the policy is asked', async () => {
      point(PASSING);
      let checks = 0;
      afterOwnership = () => { if (++checks === 1) containers.push(ofAnotherProject()); };
      expect(await post()).toMatchObject(refusedBy.ownership);
      expect(order()).toEqual(['ownership', 'policy', 'ownership']);
      expect(m.db.getServiceUpdateRecovery(RECOVERY_ID)).toMatchObject({ status: 'active' });
    });
  });

  describe('after a deploy that crashed', () => {
    /** The deploy starts, and its container has exited when Sencho looks. */
    async function crashOver(imageId: string, foreign = false) {
      local.set(HOLD_WEB, imageId);
      const override = path.join(tmpDir, 'recovery-override.yml');
      writeFileSync(override, 'services: {}\n');
      vi.spyOn(m.recovery, 'captureCandidate').mockImplementation(async () => insertPoint(
        [service('web', [replica(imageId, HOLD_WEB)])],
        { status: 'candidate', phase: 'captured', is_current: 0, override_path: override, content_path: '11111111-1111-4111-8111-111111111111' },
      ) as never);
      afterStart = () => {
        containers = [container(stackDir(), 'exited'), ...(foreign ? [ofAnotherProject()] : [])];
        afterStart = () => undefined;
      };
      return api.post(`/api/stacks/${STACK}/deploy`).send({});
    }

    it('starts the previous version after both checks', async () => {
      const answer = await crashOver(PASSING);
      expect(answer.body).toMatchObject({ rolledBack: true, error: expect.stringContaining(CRASH) });
      expect(order().slice(-4)).toEqual(['up', 'policy', 'ownership', 'up']);
    });

    it('does not start it over a container of another project, and says so with the reason of the crash', async () => {
      const answer = await crashOver(PASSING, true);
      expect(answer.body).toMatchObject({ rolledBack: false, error: expect.stringContaining(CRASH) });
      expect(answer.body.error).toMatch(/The rollback did not run: Sencho cannot run this operation/);
      expect(order().slice(-3)).toEqual(['up', 'policy', 'ownership']);
    });

    it('does not start an image the policy blocks, whoever the containers belong to', async () => {
      const answer = await crashOver(BLOCKED, true);
      expect(answer.body).toMatchObject({ rolledBack: false, error: expect.stringContaining(CRASH) });
      expect(answer.body.error).toContain('The rollback did not run: Policy "no-criticals" blocked rollback');
      expect(order().slice(-2)).toEqual(['up', 'policy']);
    });
  });
});
