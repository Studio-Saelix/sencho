/**
 * The deploy policy must judge every service a rollback starts from Git files.
 *
 * A rollback point holds the images of the services the stored files name. When
 * a file is encrypted, the rollback runs a decrypted copy, which can start more.
 *
 * Real: the encryption, the capture and the restore of the files, the policy
 * engine and the Compose CLI that reads the project (`compose config` never asks
 * the daemon). Stand-ins: the daemon, the up itself, and Trivy.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { format } from 'util';
import { setupTestDb, cleanupTestDb } from '../helpers/setupTestDb';
import { directApplicationFixture } from '../helpers/gitopsFixtures';
import { buildSopsAgeDotenvDocument } from '../helpers/sopsFixtures';
import type { AllowedPolicyEvidence } from '../../services/allowedPolicyEvidence';

vi.mock('../../services/candidateImage', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/candidateImage')>(),
  nodePlatformFor: async () => ({ os: 'linux', architecture: 'amd64' }),
  localImageExists: async () => true,
  localImagePlatform: async () => 'linux/amd64',
}));

function hasComposeCli(): boolean {
  try {
    execFileSync('docker', ['compose', 'version'], { stdio: 'ignore', timeout: 30_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

const WEB_ID = `sha256:${'a'.repeat(64)}`;
const VALUE = 'decrypted-value-7';
const COMMIT = 'a'.repeat(40);
const WEB = '  web:\n    image: web:1\n';
const JOB = '  job:\n    image: job:1\n    profiles: [extra]\n';

describe.skipIf(!hasComposeCli())('a rollback of a stack with encrypted files', () => {
  let tmpDir: string;
  let nodeId: number;
  let count = 0;
  let stack: string;
  let stackDir: string;
  let policyId: number;
  /** The images Trivy was asked about, and those with a critical finding. */
  let scanned: string[];
  let critical: string[];
  let scansFail: boolean;
  /** The images the node does not hold, which Trivy cannot read. */
  let absent: string[];
  /** The services that have a running container at the capture. */
  let running: string[];
  let logged: string[];
  /** The decrypted copies the rollback ran from. */
  let ups: string[];

  const db = async () => (await import('../../services/DatabaseService')).DatabaseService.getInstance();
  const recovery = async () => (await import('../../services/StackUpdateRecoveryService')).StackUpdateRecoveryService.getInstance();

  /** A stack whose `.env` is encrypted, with a rollback point, and then a newer version in the folder. */
  async function rollbackPoint(services: string, values: Record<string, string>): Promise<string> {
    const { GitOpsStore, emptyTargetRow } = await import('../../services/gitops/store');
    const { SopsIdentityStore } = await import('../../services/gitops/sops/identityStore');
    const age = await import('age-encryption');
    const identity = await age.generateIdentity();
    const recipient = await age.identityToRecipient(identity);
    const app = directApplicationFixture(`app-${stack}`, stack);
    GitOpsStore.getInstance().insertApplication(app);
    await SopsIdentityStore.getInstance().importIdentity({ applicationId: app.id, stackName: stack, identity });
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), `services:\n${services}`);
    fs.writeFileSync(path.join(stackDir, '.env'), await buildSopsAgeDotenvDocument({ values, identity, recipient }));
    const generation = `gen-${stack}`;
    GitOpsStore.getInstance().insertGeneration({
      id: generation, application_id: app.id, commit_sha: COMMIT, repo_url: 'https://github.com/example/repo.git',
      configured_ref: 'main', resolved_ref_kind: 'branch', repo_identity_json: '{"host":"github.com","pathname":"/example/repo.git"}',
      manifest_version: 1, candidate_dir: 'generations/candidate', applied_dir: 'generations/applied',
      expected_invocation_json: '{"composeFileOrder":["compose.yaml"],"projectName":null,"projectDirectory":null,"envFileOrder":[]}',
      materialization_fingerprint: 'c'.repeat(64), validation_ok: 1, plan_blocked: 0, change_plan_fingerprint: null, operation_id: `op-${stack}`,
      trigger: 'manual', actor: 'tester', previous_generation_id: null, redacted_limitations_json: '[]', portable_manifest_json: null,
      compose_inputs_json: null, source_policy_evidence_json: null, security_policy_evidence_json: null, support_requirements_json: null,
      compatibility_requirements_json: '{}', created_at: Date.now(),
      secret_capability_json: JSON.stringify({
        policy: 'allow_plaintext', ready: true, requiredRecipients: [recipient],
        inputs: [{ role: 'env', encryption: 'sops-age', recipientIds: [recipient], sourcePath: '.env', materializedPath: '.env' }],
      }),
    });
    // The capture reads the version from the record of the last deploy.
    GitOpsStore.getInstance().upsertTarget({ ...emptyTargetRow(app.id, nodeId, Date.now()), deployed_generation_id: generation });
    const service = await recovery();
    const point = await service.captureCandidate({ nodeId, stackName: stack, createdBy: null, operationKind: 'git_apply' });
    expect(point.gitops_generation_id).toBe(generation);
    // Only `web` has a captured image. The stored files do not define any other service that runs.
    expect(JSON.parse(point.services_json).map(({ serviceName, notInFiles }: { serviceName: string; notInFiles?: true }) => [serviceName, notInFiles === true]))
      .toEqual(running.map((name) => [name, name !== 'web']));
    service.markAcquired(point.id);
    service.handoff(point.id, nodeId, stack);
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: web:2\n');
    return point.id;
  }

  async function rollback(point: string, options: { bypass?: boolean; onAllowed?: (evidence: AllowedPolicyEvidence) => void } = {}) {
    scanned = [];
    ups = [];
    const outcome = await (await recovery()).compensateWithCandidateOutcome(point, async (_override, _invocation, overlay) => {
      ups.push(overlay?.overlayDir ?? '');
    }, { bypass: false, actor: 'admin', ...options }).catch((error: Error & { code?: string; failureClass?: string }) => error);
    // Decrypted files never outlive the rollback, whatever it answered.
    const { gitSecretsAreaBase } = await import('../../services/gitops/managedPaths');
    const left = path.join(gitSecretsAreaBase(), String(nodeId), stack);
    expect(fs.existsSync(left) ? fs.readdirSync(left) : []).toEqual([]);
    return outcome;
  }

  /** What a refusal must leave: nothing started, the newer files in place, and the rollback point usable. */
  async function expectNothingMoved(point: string) {
    expect(ups).toEqual([]);
    expect(fs.readFileSync(path.join(stackDir, 'compose.yaml'), 'utf8')).toContain('web:2');
    expect((await db()).getStackUpdateRecoveryGeneration(point)?.status).toBe('active');
  }

  /** Everything the instance stores, as text. */
  async function stored(): Promise<string> {
    const raw = (await db()).getDb();
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    return JSON.stringify(tables.map(({ name }) => raw.prepare(`SELECT * FROM "${name}"`).all()));
  }

  beforeAll(async () => {
    tmpDir = await setupTestDb();
    const { NodeRegistry } = await import('../../services/NodeRegistry');
    nodeId = NodeRegistry.getInstance().getDefaultNodeId();
    policyId = (await db()).createScanPolicy({
      name: 'gate', node_id: null, node_identity: '', stack_pattern: null, max_severity: 'HIGH',
      block_on_deploy: 1, block_on_severity: 1, block_on_kev: 0, block_on_fixable: 0, enabled: 1, replicated_from_control: 0,
    }).id;
    (await db()).updateGlobalSetting('developer_mode', '1');
  });
  afterAll(() => cleanupTestDb(tmpDir));

  beforeEach(async () => {
    count += 1;
    stack = `rollstack${count}`;
    stackDir = path.join(process.env.COMPOSE_DIR as string, stack);
    critical = [];
    scansFail = false;
    absent = [];
    running = ['web'];
    scanned = [];
    const image = { Id: WEB_ID, RepoDigests: [], Os: 'linux', Architecture: 'amd64' };
    const DockerController = (await import('../../services/DockerController')).default;
    vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue({
      listContainers: async () => running.map((name) => ({
        Id: `${name}-1`, State: 'running', Labels: { 'com.docker.compose.project': stack, 'com.docker.compose.service': name },
      })),
      getContainer: () => ({ inspect: async () => ({ State: { Status: 'running' }, Image: WEB_ID, Config: { Image: 'web:1' } }) }),
      getImage: () => ({ inspect: async () => image, tag: async () => undefined, remove: async () => undefined }),
      listVolumes: async () => ({ Volumes: [] }),
    } as never);
    vi.spyOn(await recovery(), 'probeRecoveredStack').mockResolvedValue(true);
    const trivy = (await import('../../services/TrivyService')).default.getInstance();
    vi.spyOn(trivy, 'isTrivyAvailable').mockReturnValue(true);
    vi.spyOn(trivy, 'getVulnerabilityDbInfo').mockResolvedValue(null);
    vi.spyOn(trivy, 'scanImage').mockImplementation(async (ref) => {
      scanned.push(ref);
      if (absent.includes(ref)) throw new Error('unable to find the image');
      if (scansFail) throw new Error('the scan did not finish');
      const found = critical.includes(ref) ? 1 : 0;
      return {
        imageRef: ref, imageDigest: null, platform: 'linux/amd64', scannedAt: Date.now(),
        totalVulnerabilities: found, criticalCount: found, highCount: 0, mediumCount: 0, lowCount: 0, unknownCount: 0,
        fixableCount: 0, secretCount: 0, scannersUsed: 'vuln', highestSeverity: found ? 'CRITICAL' : null, vulnerabilities: [], secrets: [],
        metadata: { os: null, trivyVersion: null, scanDurationMs: 1 },
      };
    });
    logged = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(format(...args)); });
    }
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    const settings = await db();
    settings.updateGlobalSetting('security_scan_failure', 'block');
    settings.updateScanPolicy(policyId, { block_on_deploy: 1 });
  });

  it('runs when every service it starts passes', async () => {
    const point = await rollbackPoint(WEB + JOB, { COMPOSE_PROFILES: 'extra' });
    expect(await rollback(point)).toEqual({ rolledBack: true });
    expect([...scanned].sort()).toEqual(['job:1', WEB_ID].sort());
    expect(ups).toHaveLength(1);
    expect(fs.readFileSync(path.join(stackDir, 'compose.yaml'), 'utf8')).toContain('web:1');
  });

  it('is refused, with nothing started, when a service an encrypted profile adds has a finding', async () => {
    const point = await rollbackPoint(WEB + JOB, { COMPOSE_PROFILES: 'extra' });
    critical = ['job:1'];
    expect(await rollback(point)).toMatchObject({
      code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation', message: expect.stringContaining('job:1'),
    });
    await expectNothingMoved(point);
    // The point still works once the finding is gone, and an administrator can go ahead before that.
    expect(await rollback(point, { bypass: true })).toEqual({ rolledBack: true });
    expect(ups).toHaveLength(1);
  });

  it('is refused when the finding is on a service that ran at the capture and only the decrypted copy defines', async () => {
    running = ['web', 'job'];
    // Compose refuses the stored files with every profile on, so the point records the service as missing
    // from them, and Sencho cannot tell that the image has a plain name.
    const point = await rollbackPoint(`${WEB}${JOB}    network_mode: "service:\${PEER}"\n`, { COMPOSE_PROFILES: 'extra', PEER: 'web' });
    critical = ['job:1'];
    expect(await rollback(point)).toMatchObject({
      code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation', message: expect.stringContaining('(image of service job)'),
    });
    await expectNothingMoved(point);
    critical = [];
    expect(await rollback(point)).toMatchObject({ rolledBack: true });
    expect([...scanned].sort()).toEqual(['job:1', WEB_ID].sort());
    expect(ups).toHaveLength(1);
  });

  it.each([
    ['scale', '    scale: 0\n'],
    ['deploy.replicas', '    deploy:\n      replicas: 0\n'],
  ])('is not decided by a further service with zero replicas, set by %s', async (_name, zero) => {
    const point = await rollbackPoint(WEB + JOB + zero, { COMPOSE_PROFILES: 'extra' });
    critical = ['job:1'];
    expect(await rollback(point)).toEqual({ rolledBack: true });
    expect(scanned).toEqual([WEB_ID]);
    expect(ups).toHaveLength(1);
  });

  it('is not decided by an image that is missing for a service with zero replicas', async () => {
    const point = await rollbackPoint(`${WEB}${JOB}    scale: 0\n`, { COMPOSE_PROFILES: 'extra' });
    absent = ['job:1'];
    expect(await rollback(point)).toEqual({ rolledBack: true });
    expect(scanned).toEqual([WEB_ID]);
  });

  it('is refused when the image is missing for a service that starts', async () => {
    const point = await rollbackPoint(WEB + JOB, { COMPOSE_PROFILES: 'extra' });
    absent = ['job:1'];
    expect(await rollback(point)).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
    await expectNothingMoved(point);
  });

  it('is refused before any file is written, and reads no further service, when a file is a link into another stack', async () => {
    const point = await rollbackPoint(WEB + JOB, { COMPOSE_PROFILES: 'extra' });
    critical = ['job:1'];
    const other = `${stackDir}-other`;
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'compose.yaml'), 'services:\n  web:\n    image: web:9\n');
    fs.writeFileSync(path.join(other, '.env'), 'OTHER=1\n');
    const env = path.join(stackDir, '.env');
    const encrypted = fs.readFileSync(env);
    fs.rmSync(env);
    fs.symlinkSync(path.join(other, '.env'), env);
    expect(await rollback(point)).toMatchObject({ code: 'restore_link_refused', failureClass: 'pre_mutation' });
    expect(scanned).toEqual([WEB_ID]);
    await expectNothingMoved(point);
    expect(fs.readFileSync(path.join(other, '.env'), 'utf8')).toBe('OTHER=1\n');
    // With a file in its place, the finding on the further service decides again.
    fs.rmSync(env);
    fs.writeFileSync(env, encrypted);
    expect(await rollback(point)).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
    await expectNothingMoved(point);
  });

  it('judges only what its point holds when the decrypted copy starts nothing else', async () => {
    const point = await rollbackPoint(WEB + JOB, { OTHER: 'x' });
    critical = ['job:1'];
    expect(await rollback(point)).toEqual({ rolledBack: true });
    expect(scanned).toEqual([WEB_ID]);
  });

  it('names no decrypted value when it shows an image an encrypted value names', async () => {
    const point = await rollbackPoint(`${WEB}  job:\n    image: job:\${TAG}\n    profiles: [extra]\n`, { COMPOSE_PROFILES: 'extra', TAG: VALUE });
    critical = [`job:${VALUE}`];
    const refused = await rollback(point) as Error & { violations?: unknown; evidence?: unknown };
    expect(scanned).toContain(`job:${VALUE}`);
    expect(refused.message).toContain('(image of service job)');
    await expectNothingMoved(point);
    await rollback(point, { bypass: true });
    expect(JSON.stringify([refused.message, refused.violations, refused.evidence])).not.toContain(VALUE);
    expect(await stored()).not.toContain(VALUE);
    expect(logged.join('\n')).not.toContain(VALUE);
  });

  it.each([
    ['an image reference that cannot be read', `${WEB}  job:\n    image: job:\${TAG}\n    profiles: [extra]\n`, { COMPOSE_PROFILES: 'extra', TAG: 'two words' },
      'could not read the image reference, so the image was not scanned. Check the image', 'the reference of (image of service job) could not be read'],
    ['files Compose cannot read', `${WEB}  job:\n    image: job:1\n    profiles: [extra]\n    depends_on: [missing]\n`, { COMPOSE_PROFILES: 'extra', TAG: 'two words' },
      'could not read the Compose project of this version, so its images were not scanned. Try again', 'the Compose project of this version could not be read'],
  ])('follows the Scan failed setting for %s', async (_name, services, values, says, warns) => {
    const { NotificationService } = await import('../../services/NotificationService');
    const alerts = vi.spyOn(NotificationService.getInstance(), 'dispatchAlert');
    const point = await rollbackPoint(services, values);
    const refused = await rollback(point);
    expect(refused).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
    expect((refused as Error).message).toContain(says);
    expect((refused as Error).message.match(/Sencho could not read/g)).toHaveLength(1);
    await expectNothingMoved(point);
    (await db()).updateGlobalSetting('security_scan_failure', 'warn');
    const reported: AllowedPolicyEvidence[] = [];
    expect(await rollback(point, { onAllowed: (evidence) => reported.push(evidence) })).toEqual({ rolledBack: true });
    expect(ups).toHaveLength(1);
    expect(reported.at(-1)?.evidence.outcome).toBe('warn');
    expect(alerts.mock.calls.map(([, , message]) => message).join('\n')).toContain(warns);
    expect(JSON.stringify([(refused as Error).message, reported])).not.toContain('two words');
    expect(await stored()).not.toContain('two words');
    expect(logged.join('\n')).not.toContain('two words');
  });

  it('reports what it was allowed on for the captured and the further services together', async () => {
    const point = await rollbackPoint(WEB + JOB, { COMPOSE_PROFILES: 'extra' });
    scansFail = true;
    (await db()).updateGlobalSetting('security_scan_failure', 'warn');
    const reported: AllowedPolicyEvidence[] = [];
    expect(await rollback(point, { onAllowed: (evidence) => reported.push(evidence) })).toEqual({ rolledBack: true });
    const last = reported.at(-1)?.evidence;
    expect(last?.outcome).toBe('warn');
    expect(last?.applications).toHaveLength(2);
    expect(JSON.stringify(last)).toContain('job:1');
  });

  it('reads no project without a blocking policy', async () => {
    const point = await rollbackPoint(WEB + JOB, { COMPOSE_PROFILES: 'extra' });
    (await db()).updateScanPolicy(policyId, { block_on_deploy: 0 });
    const { ComposeService } = await import('../../services/ComposeService');
    const read = vi.spyOn(ComposeService.prototype, 'projectPlatforms');
    critical = ['job:1'];
    expect(await rollback(point)).toEqual({ rolledBack: true });
    expect(read).not.toHaveBeenCalled();
    expect(scanned).toEqual([]);
  });
});
