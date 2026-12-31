/**
 * The deploy policy must judge the project a deploy from Git runs.
 *
 * With encrypted files that is a decrypted copy, not the stack folder. Every
 * case writes both, and the real Compose CLI reads them for the gate as it
 * ships. Only the CLI is needed: `compose config` never asks the daemon. What
 * the registry, the local image store and Trivy would answer is given.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { format } from 'util';
import { setupTestDb, cleanupTestDb } from '../helpers/setupTestDb';
import type { PolicyEnforcementOptions } from '../../services/PolicyEnforcement';

function composeAccepts(content?: string): boolean {
  try {
    execFileSync('docker', ['compose', ...(content ? ['-f', '-', 'config', '--quiet'] : ['version'])], {
      input: content, stdio: ['pipe', 'ignore', 'ignore'], timeout: 30_000, windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

const DIGEST = `sha256:${'d'.repeat(64)}`;
/** What the node and the registry answer, and what the gate asked the registry for. */
const outside = vi.hoisted(() => ({ present: true, absent: '', heldId: '', taggedId: '', registry: 'resolves' as 'resolves' | 'fails' | 'real', resolved: [] as string[] }));
vi.mock('../../services/candidateImage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/candidateImage')>();
  return {
    ...actual,
    nodePlatformFor: async () => ({ os: 'linux', architecture: 'amd64' }),
    // The node holds the variant for its own platform only.
    localImageExists: async (_nodeId: number, ref: string, platform?: { architecture: string } | null) =>
      outside.present && ref !== outside.absent && (!platform || platform.architecture === 'amd64'),
    localImagePlatform: async () => 'linux/amd64',
    heldImage: async (_nodeId: number, ref: string) => {
      if (!outside.present) return null;
      // Docker finds the image with an ID by the ID, unless a tag with the same text names another one.
      const id = ref.startsWith('sha256:') && outside.taggedId === '' ? ref.padEnd('sha256:'.length + 64, '0') : outside.taggedId || outside.heldId;
      return { id, platform: 'linux/amd64', digests: [id], severalVariants: true };
    },
    resolveCandidateImage: async (...args: Parameters<typeof actual.resolveCandidateImage>) => {
      const [, ref, wanted] = args;
      outside.resolved.push(ref);
      // No registry is asked about a digest or a local ID.
      if (outside.registry === 'real' || ref.includes('sha256:')) return actual.resolveCandidateImage(...args);
      if (outside.registry === 'fails') {
        return { kind: 'unresolved', ref, state: 'unavailable', failureClass: 'registry_unavailable', reason: `Registry unreachable for ${ref}` };
      }
      return {
        kind: 'candidate', ref, scanRef: `${ref}@${DIGEST}`, indexDigest: DIGEST, platformDigest: DIGEST,
        platform: wanted ? `${wanted.os}/${wanted.architecture}` : 'linux/amd64', qualification: 'exact',
      };
    },
  };
});

const ENCRYPTED = 'ENC[AES256_GCM,data:x,iv:x,tag:x,type:str]';
const VALUE = 'decrypted-value-7';
const service = (name: string, ...lines: string[]) => [`  ${name}:`, ...lines.map((line) => `    ${line}`), ''].join('\n');
const HOOK = service('web', 'image: web:1', 'pre_start:', '  - image: hook:${SECRET}', '    command: ["true"]');

const HELD_ID = `sha256:${'e'.repeat(64)}`;
const job = (name: string, image: string) => `  ${name}:\n    image: ${image}\n    triggers:\n      schedule:\n        - cron: "0 0 * * *"\n`;
const JOBS = `jobs:\n${job('report', 'report:${SECRET}')}${job('tidy', 'tidy:1')}`;

describe.skipIf(!composeAccepts())('the project a deploy from Git runs', () => {
  let tmpDir: string;
  let base: string;
  let nodeId: number;
  let count = 0;
  let stack: string;
  let overlayDir: string;
  let policyId: number;
  /** The images Trivy was asked to scan. */
  let scanned: string[];
  let scanResult: 'clean' | 'critical' | 'fails';
  let logged: string[];

  const db = async () => (await import('../../services/DatabaseService')).DatabaseService.getInstance();

  /** The stack folder with the value encrypted, and the copy with it decrypted. */
  function project(services: string, value = VALUE, name = 'SECRET') {
    for (const [dir, content] of [[path.join(base, stack), ENCRYPTED], [overlayDir, value]]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'compose.yaml'), `services:\n${services}`);
      fs.writeFileSync(path.join(dir, '.env'), `${name}=${content}\n`);
    }
  }

  async function gate(more: Partial<PolicyEnforcementOptions> = {}) {
    const { enforcePolicyPreDeploy } = await import('../../services/PolicyEnforcement');
    outside.resolved.length = 0;
    scanned = [];
    return enforcePolicyPreDeploy(stack, nodeId, { bypass: false, actor: 'u', imageSource: 'compose', overlayDir, ...more });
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
    base = NodeRegistry.getInstance().getComposeDir(nodeId);
    policyId = (await db()).createScanPolicy({
      name: 'gate', node_id: null, node_identity: '', stack_pattern: null, max_severity: 'HIGH',
      block_on_deploy: 1, block_on_severity: 1, block_on_kev: 0, block_on_fixable: 0, enabled: 1, replicated_from_control: 0,
    }).id;
    // The debug lines are part of what must not name a decrypted value.
    (await db()).updateGlobalSetting('developer_mode', '1');
  });
  afterAll(() => cleanupTestDb(tmpDir));

  beforeEach(async () => {
    count += 1;
    stack = `gitstack${count}`;
    scanResult = 'clean';
    Object.assign(outside, { present: true, absent: '', heldId: DIGEST, taggedId: '', registry: 'resolves' });
    const { gitSecretsAreaBase } = await import('../../services/gitops/managedPaths');
    overlayDir = path.join(gitSecretsAreaBase(), String(nodeId), stack, '00000000-0000-4000-8000-000000000001');
    const trivy = (await import('../../services/TrivyService')).default.getInstance();
    vi.spyOn(trivy, 'isTrivyAvailable').mockReturnValue(true);
    vi.spyOn(trivy, 'getVulnerabilityDbInfo').mockResolvedValue(null);
    vi.spyOn(trivy, 'scanImage').mockImplementation(async (ref) => {
      scanned.push(ref);
      if (scanResult === 'fails') throw new Error(`trivy could not read ${ref}`);
      const critical = scanResult === 'critical' ? 1 : 0;
      return {
        imageRef: ref, imageDigest: DIGEST, platform: 'linux/amd64', scannedAt: Date.now(),
        totalVulnerabilities: critical, criticalCount: critical, highCount: 0, mediumCount: 0, lowCount: 0, unknownCount: 0,
        fixableCount: 0, secretCount: 0, scannersUsed: 'vuln', highestSeverity: critical ? 'CRITICAL' : null, vulnerabilities: [], secrets: [],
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

  it.each<[string, string, string, string, string[], string]>([
    ['an image tag', service('web', 'image: web:${SECRET}'), VALUE, 'SECRET', [`web:${VALUE}`], '(image of service web)'],
    ['a whole image', service('web', 'image: "${SECRET}"'), 'private/web:2', 'SECRET', ['private/web:2'], '(image of service web)'],
    ['the active profiles', service('web', 'image: web:1') + service('job', 'image: job:1', 'profiles: [extra]'), 'extra', 'COMPOSE_PROFILES',
      ['job:1', 'web:1'], 'job:1'],
    ...(composeAccepts(`name: probe\nservices:\n${HOOK}`)
      ? [['the image of a hook', HOOK, VALUE, 'SECRET', [`hook:${VALUE}`, 'web:1'], '(hook image of service web)'] satisfies [string, string, string, string, string[], string]]
      : []),
  ])('is judged when an encrypted value names %s', async (_name, services, value, variable, images, shown) => {
    project(services, value, variable);
    expect((await gate()).ok).toBe(true);
    expect([...scanned].sort()).toEqual(images);

    scanResult = 'critical';
    const blocked = await gate();
    expect(blocked.ok).toBe(false);
    expect(blocked.violations.map(({ imageRef }) => imageRef)).toContain(shown);
    // An image the repository shows keeps its name.
    if (images.includes('web:1')) expect(blocked.violations.map(({ imageRef }) => imageRef)).toContain('web:1');
  });

  it.skipIf(!composeAccepts(`name: probe\nservices:\n${HOOK}`))('keeps the service name of a hook image for the check after the pull', async () => {
    const { verifyPulledCandidates } = await import('../../helpers/policyGate');
    project(HOOK);
    outside.present = false;
    const { evaluatedCandidates } = await gate();
    expect(evaluatedCandidates).toContainEqual(expect.objectContaining({
      ref: `hook:${VALUE}`, shownAs: '(hook image of service web)', variants: [null],
    }));
    scanResult = 'critical';
    const blocked = await verifyPulledCandidates(stack, nodeId, evaluatedCandidates, { bypass: false, actor: 'u' })
      .then(() => null, (error: Error & { gate?: unknown }) => error);
    expect(blocked?.message).toContain('(hook image of service web)');
    expect(JSON.stringify([blocked?.message, blocked?.gate])).not.toContain(VALUE);
    expect(await stored()).not.toContain(VALUE);
    expect(logged.join('\n')).not.toContain(VALUE);
  });

  it.skipIf(!composeAccepts(`name: probe\nservices:\n${HOOK}`)).each([
    ['a tag another service builds', `${HOOK}${service('tools', 'image: hook:${SECRET}', 'build: .')}`, VALUE, `hook:${VALUE}`],
    ['a tag another service runs and never pulls', `${HOOK}${service('tools', 'image: hook:${SECRET}', 'pull_policy: never')}`, VALUE, `hook:${VALUE}`],
  ])('judges the image of a hook as the node holds it after the image step, with %s from an encrypted value', async (_name, services, value, ref) => {
    const { evaluatedDeployCandidateVerification } = await import('../../helpers/policyGate');
    const options = { bypass: false, actor: 'u' };
    project(services, value);
    const first = await gate();
    expect(first.ok).toBe(true);
    const hook = first.evaluatedCandidates?.find((candidate) => candidate.ref === ref);
    expect(hook).toMatchObject({ variants: [null], shownAs: expect.stringMatching(/^\((hook )?image of service (web|tools)\)$/) });
    const boundary = evaluatedDeployCandidateVerification(stack, nodeId, first.evaluatedCandidates, options, first.pullServices, first.noPullOnUp);
    expect(boundary?.imagesFirst).toBeDefined();

    // The image step replaced what the node held.
    outside.heldId = `sha256:${'b'.repeat(64)}`;
    scanResult = 'critical';
    scanned = [];
    const blocked = await boundary?.verifyPulled?.().then(() => null, (error: Error & { gate?: unknown }) => error);
    expect(scanned).toEqual([ref]);
    expect(blocked?.message).toContain(hook?.shownAs);
    expect(JSON.stringify([blocked?.message, blocked?.gate])).not.toContain(value);
    expect(await stored()).not.toContain(value);
    expect(logged.join('\n')).not.toContain(value);

    scanResult = 'clean';
    await expect(boundary?.verifyPulled?.()).resolves.toBeUndefined();
  });

  it.skipIf(!composeAccepts(`name: probe\nservices:\n${HOOK}`)).each([
    ['a service', service('web', 'image: "${SECRET}"')],
    ['a hook', service('web', 'image: web:1', 'pre_start:', '  - image: "${SECRET}"', '    command: ["true"]')],
  ])('refuses an image %s gives by its ID in an encrypted value once Docker finds another one for it', async (_name, services) => {
    const { evaluatedDeployCandidateVerification } = await import('../../helpers/policyGate');
    project(services, HELD_ID);
    const first = await gate();
    expect(first.ok).toBe(true);
    const boundary = evaluatedDeployCandidateVerification(stack, nodeId, first.evaluatedCandidates, { bypass: false, actor: 'u' }, first.pullServices, first.noPullOnUp);
    await expect(boundary?.verifyPulled?.()).resolves.toBeUndefined();

    outside.taggedId = `sha256:${'b'.repeat(64)}`;
    scanned = [];
    const blocked = await boundary?.verifyPulled?.().then(() => null, (error: Error & { gate?: unknown }) => error);
    expect(scanned).toEqual([]);
    expect(blocked?.message).toMatch(/\((hook )?image of service web\)/);
    // The tag stays, so the next attempt is refused before anything is pulled.
    const again = await gate();
    expect(again).toMatchObject({ ok: false, violations: [{ imageRef: expect.stringMatching(/image of service web/), error: expect.stringContaining('docker rmi') }] });
    expect(scanned).not.toContain(HELD_ID);
    expect(JSON.stringify([blocked?.message, blocked?.gate, again.violations, again.evidence])).not.toContain(HELD_ID);
    expect(logged.join('\n')).not.toContain(HELD_ID);
  });

  it.each([['nothing', false], ['the image for one platform', true]])('pulls an encrypted tag for each platform that runs it when the node holds %s', async (_held, present) => {
    const { evaluatedDeployCandidateVerification } = await import('../../helpers/policyGate');
    outside.present = present;
    const pulls = async (platform: string) => {
      project(service('first', 'image: app:${SECRET}', 'platform: linux/amd64') + service('second', 'image: app:${SECRET}', `platform: ${platform}`));
      const result = await gate();
      expect(result.ok).toBe(true);
      return evaluatedDeployCandidateVerification(stack, nodeId, result.evaluatedCandidates, { bypass: false, actor: 'u' }, result.pullServices, result.noPullOnUp);
    };
    const image = `app:${VALUE}`;
    expect(await pulls('linux/386')).toMatchObject({
      pullServices: ['first', 'second'], pullRefs: [{ ref: image, platform: 'linux/amd64' }, { ref: image, platform: 'linux/386' }],
    });
    const same = await pulls('linux/amd64');
    if (present) expect(same).toBeUndefined();
    else expect(same).toMatchObject({ pullServices: ['first', 'second'], pullRefs: [] });
  });

  it.skipIf(!composeAccepts(`name: probe\nservices:\n${HOOK}`))('judges the held image of a hook before the pull when a service of another platform runs the same encrypted tag', async () => {
    project(HOOK + service('third', 'image: hook:${SECRET}', 'platform: linux/386'));
    const trivy = (await import('../../services/TrivyService')).default.getInstance();
    const scan = vi.mocked(trivy.scanImage).getMockImplementation();
    // Only the image the node holds has a finding, not the one the registry has for the other platform.
    vi.mocked(trivy.scanImage).mockImplementation(async (ref, node, options) => {
      scanResult = ref === `hook:${VALUE}` && !options?.scanRef ? 'critical' : 'clean';
      if (!scan) throw new Error('the scanner is not given');
      return scan(ref, node, options);
    });
    const blocked = await gate();
    expect(blocked.ok).toBe(false);
    expect(blocked.violations.map(({ imageRef }) => imageRef)).toEqual(['(image of service third)']);
    expect(JSON.stringify(blocked.violations)).not.toContain(VALUE);
    expect(await stored()).not.toContain(VALUE);
    expect(logged.join('\n')).not.toContain(VALUE);

    vi.mocked(trivy.scanImage).mockImplementation(async (ref, node, options) => {
      if (!scan) throw new Error('the scanner is not given');
      scanResult = 'clean';
      return scan(ref, node, options);
    });
    expect((await gate()).ok).toBe(true);
  });

  it.skipIf(!composeAccepts(`name: probe\nservices:\n${HOOK}`))('pulls an image the node does not hold by the digest an encrypted value names, once it is judged', async () => {
    const { evaluatedDeployCandidateVerification } = await import('../../helpers/policyGate');
    // Compose cannot pull the image of a service whose hook names a local ID.
    project(service('web', 'image: app@${SECRET}', 'pre_start:', `  - image: "${HELD_ID}"`, '    command: ["true"]')
      + service('beside', 'image: web:1', 'pull_policy: daily'), `sha256:${'f'.repeat(64)}`);
    const pinned = `app@sha256:${'f'.repeat(64)}`;
    outside.absent = pinned;
    const first = await gate();
    expect(first.ok).toBe(true);
    expect(scanned).toContain(pinned);
    const boundary = evaluatedDeployCandidateVerification(
      stack, nodeId, first.evaluatedCandidates, { bypass: false, actor: 'u' }, first.pullServices, first.noPullOnUp,
    );
    expect(boundary?.pullRefs).toEqual([{ ref: pinned }]);
    expect(boundary?.pullServices).not.toContain('web');

    scanResult = 'critical';
    const blocked = await gate();
    expect(blocked.ok).toBe(false);
    expect(blocked.violations.map(({ imageRef }) => imageRef)).toContain('(image of service web)');
    expect(JSON.stringify(blocked.violations)).not.toContain(pinned);
    expect(await stored()).not.toContain(pinned);
    expect(logged.join('\n')).not.toContain(pinned);
  });

  it.skipIf(!composeAccepts(`name: probe\nservices:\n${service('web', 'image: web:1')}${JOBS}`))('judges the image of a job, and shows its name only when the repository does', async () => {
    project(service('web', 'image: web:1') + JOBS);
    scanResult = 'critical';
    const blocked = await gate();
    expect([...scanned].sort()).toEqual([`report:${VALUE}`, 'tidy:1', 'web:1']);
    expect(blocked.violations.map(({ imageRef }) => imageRef).sort()).toEqual(['(image of a job)', 'tidy:1', 'web:1']);
    expect(await stored()).not.toContain(VALUE);
    expect(logged.join('\n')).not.toContain(VALUE);
  });

  it('pulls what the decrypted pull policy pulls', async () => {
    project(service('web', 'image: web:1', 'pull_policy: ${SECRET}'), 'always');
    const result = await gate();
    expect(outside.resolved).toEqual(['web:1']);
    expect(result.pullServices).toEqual(['web']);
  });

  it('is judged when the encrypted form of a value is not valid where it stands', async () => {
    project(service('web', 'image: web:1', 'ports: ["${SECRET}:80"]'), '8080');
    expect((await gate()).ok).toBe(true);
    expect(scanned).toEqual(['web:1']);
  });

  it('is not judged without a blocking policy or a scanner', async () => {
    project(service('web', 'image: web:${SECRET}'), 'a b');
    const { ComposeService } = await import('../../services/ComposeService');
    const read = vi.spyOn(ComposeService.prototype, 'listStackImages');
    (await db()).updateScanPolicy(policyId, { block_on_deploy: 0 });
    expect(await gate()).toMatchObject({ ok: true, violations: [] });
    (await db()).updateScanPolicy(policyId, { block_on_deploy: 1 });
    const trivy = (await import('../../services/TrivyService')).default.getInstance();
    vi.mocked(trivy.isTrivyAvailable).mockReturnValue(false);
    expect(await gate()).toMatchObject({ ok: true, violations: [], trivyMissing: true });
    expect(read).not.toHaveBeenCalled();
    expect(scanned).toEqual([]);
  });

  it('blocks on a reference that cannot be read, and says what to do', async () => {
    const { assertPolicyGateAllows } = await import('../../helpers/policyGate');
    project(service('web', 'image: web:${SECRET}'), 'two words');
    const message = await assertPolicyGateAllows(stack, nodeId, { bypass: false, actor: 'u', imageSource: 'compose', overlayDir })
      .then(() => '', (error: Error) => error.message);
    expect(message).toContain('images=[(image of service web)]. Sencho could not read the image reference');
    expect(message).toContain('Check the image and the variables it uses in the Compose files.');
    expect(message).not.toContain('two words');
    expect(scanned).toEqual([]);

    (await db()).updateGlobalSetting('security_scan_failure', 'warn');
    expect(await gate()).toMatchObject({ ok: true, violations: [], evidence: { outcome: 'warn' } });
    expect(await stored()).not.toContain('two words');
    expect(logged.join('\n')).not.toContain('two words');
  });

  it('scans the tags Docker accepts beyond the usual ones, in a plain stack', async () => {
    project(service('web', 'image: web:1-') + service('job', 'image: job:1..2'));
    expect(await gate({ overlayDir: undefined })).toMatchObject({ ok: true, violations: [] });
    expect(scanned).toHaveLength(2);
    const rows = (await db()).getDb().prepare('SELECT image_ref FROM vulnerability_scans WHERE stack_context = ? ORDER BY image_ref').all(stack);
    expect(rows).toEqual([{ image_ref: 'job:1..2' }, { image_ref: 'web:1-' }]);
  });

  it('sends an operation on the stack folder to Git when it is the encrypted form that cannot be read', async () => {
    const { DatabaseService } = await import('../../services/DatabaseService');
    vi.spyOn(DatabaseService.getInstance(), 'getGitSource').mockReturnValue({} as never);
    project(service('web', 'image: web:${SECRET}'));
    fs.writeFileSync(path.join(base, stack, '.env'), `SECRET=${ENCRYPTED}\nsops_version=3.9.0\nsops_mac=${ENCRYPTED}\nsops_age__list_0__map_recipient=age1x\nsops_age__list_0__map_enc=x\n`);
    const result = await gate({ overlayDir: undefined });
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([expect.objectContaining({
      imageRef: '(image of service web)', error: expect.stringContaining('Deploy or update it through Git apply'),
    })]);
    expect(JSON.stringify(result)).not.toContain('ENC[');
  });

  it.each([
    ['passes', () => undefined, true],
    ['matches the policy', () => { scanResult = 'critical'; }, false],
    ['cannot be scanned', () => { scanResult = 'fails'; }, false],
    ['cannot be resolved', () => { Object.assign(outside, { present: false, registry: 'fails' }); }, false],
    ['is on a registry that does not answer', () => { Object.assign(outside, { present: false, registry: 'real' }); }, false],
    ['is in a project Compose refuses', () => {
      fs.appendFileSync(path.join(overlayDir, 'compose.yaml'), service('broken', 'image: web:1', 'ports: ["${SECRET}:80"]'));
    }, false],
  ])('names no decrypted value when an image %s', async (_name, arrange, ok) => {
    const host = `${VALUE}.invalid`;
    project(service('web', 'image: ${SECRET}/web:1'), host);
    arrange();
    const { describePolicyBlock } = await import('../../helpers/policyGate');
    const result = await gate();
    expect(result.ok).toBe(ok);
    const bypassed = await gate({ bypass: true });
    (await db()).updateGlobalSetting('security_scan_failure', 'warn');
    await gate();

    const { evaluatedCandidates: _internal, ...shown } = result;
    expect(JSON.stringify([shown, bypassed.violations, bypassed.evidence])).not.toContain(VALUE);
    expect(describePolicyBlock(result.policy, result.violations, 'deploy', result.evidence)).not.toContain(VALUE);
    expect(await stored()).not.toContain(VALUE);
    expect(logged.join('\n')).not.toContain(VALUE);
  });

  it('leaves a scan stored under a service name out of the answers for other scans', async () => {
    project(service('web', 'image: web:${SECRET}'));
    await gate();
    const store = await db();
    const rows = store.getDb().prepare('SELECT image_ref FROM vulnerability_scans WHERE stack_context = ?').all(stack);
    expect(rows).toEqual([{ image_ref: `(image of service web in stack ${stack})` }]);
    expect(store.getLatestScanByDigestForNode(DIGEST, nodeId, 'vuln', 'linux/amd64')?.image_ref ?? '').not.toContain('(');
    expect(Object.keys(store.getImageScanSummaries(nodeId)).join()).not.toContain('(');
    // The cleanup finds the image by the digest the row keeps.
    expect(store.getScanDigests(nodeId, `(image of service web in stack ${stack})`)).toEqual([DIGEST]);
  });

  it('honors a suppression made from the scan stored under a service name', async () => {
    project(service('web', 'image: web:${SECRET}'));
    const store = await db();
    const finding = { vulnerability_id: 'CVE-2099-0001', pkg_name: 'openssl', installed_version: '1', fixed_version: null, severity: 'CRITICAL' };
    scanResult = 'critical';
    vi.spyOn(store, 'getAllVulnerabilityDetails').mockReturnValue([finding] as never);
    store.updateGlobalSetting('deploy_block_honor_suppressions', '1');
    const suppression = store.createCveSuppression({
      cve_id: finding.vulnerability_id, pkg_name: null, image_pattern: '(image of service web in stack other)', reason: 'r',
      created_by: 'u', created_at: 1, expires_at: null, replicated_from_control: 0, status: 'accepted', justification: null,
    } as never);
    try {
      expect((await gate()).ok).toBe(false);
      store.updateCveSuppression(suppression.id, { image_pattern: `(image of service web in stack ${stack})` });
      expect((await gate()).ok).toBe(true);
    } finally {
      store.deleteCveSuppression(suppression.id);
      store.updateGlobalSetting('deploy_block_honor_suppressions', '0');
    }
  });

  describe('for a staged version that is accepted without a person', () => {
    const app = (more: object = {}) => ({
      id: 'app', compose_paths_json: '["compose.yaml"]', context_dir: null, sync_env: 1, target_mode: 'direct', ...more,
    });

    async function accept(services: string, env: string | null, more: object = {}, parsed: string[] = ['web:1']) {
      const { evaluateCandidatePolicy } = await import('../../services/PolicyEnforcement');
      const { GitSourceService } = await import('../../services/GitSourceService');
      const { stackManagedRoot } = await import('../../services/gitops/directApplication');
      const staged = path.join(stackManagedRoot(stack), 'generations', 'candidate-1');
      fs.mkdirSync(staged, { recursive: true });
      fs.writeFileSync(path.join(staged, 'compose.yaml'), `services:\n${services}`);
      if (env !== null) fs.writeFileSync(path.join(staged, '.env'), env);
      outside.resolved.length = 0;
      scanned = [];
      return evaluateCandidatePolicy(stack, nodeId, parsed, {
        bypass: false, actor: 'u',
        projectPlatforms: () => GitSourceService.getInstance().stagedCandidatePlatforms(
          stack, app(more) as never,
          { id: 'gen', candidate_dir: 'generations/candidate-1', commit_sha: 'c'.repeat(40), secret_capability_json: null } as never,
        ),
      });
    }
    const JOB = service('web', 'image: web:1') + service('job', 'image: job:1', 'profiles: [extra]') + service('own', 'build: .');

    it('judges the images of the profiles that will run, and nothing it builds', async () => {
      expect((await accept(JOB, 'A=1\n', {}, ['web:1', 'job:1'])).status).toBe('allowed');
      expect(outside.resolved).toEqual(['web:1']);
      expect((await accept(JOB, 'COMPOSE_PROFILES=extra\n', {}, ['web:1', 'job:1'])).status).toBe('allowed');
      expect([...outside.resolved].sort()).toEqual(['job:1', 'web:1']);
      expect((await accept(JOB, 'A=1\n', { target_mode: 'blueprint' }, ['web:1', 'job:1'])).status).toBe('allowed');
      expect([...outside.resolved].sort()).toEqual(['job:1', 'web:1']);
    });

    it('judges what the .env the stack folder keeps names, and shows its service', async () => {
      project(service('web', 'image: web:${SECRET}'));
      fs.writeFileSync(path.join(base, stack, '.env'), `SECRET=${VALUE}\n`);
      scanResult = 'critical';
      const result = await accept(service('web', 'image: web:${SECRET}'), null, { sync_env: 0 }, ['web:']);
      expect(outside.resolved).toEqual([`web:${VALUE}`]);
      expect(result).toMatchObject({ status: 'blocked', violations: [{ imageRef: '(image of service web)' }] });
      expect(JSON.stringify(result)).not.toContain(VALUE);
    });

    it('leaves an image named by its local ID to the deploy that follows', async () => {
      expect((await accept(service('web', 'image: web:1') + service('tool', `image: ${HELD_ID}`), 'A=1\n')).status).toBe('allowed');
      expect(outside.resolved).toEqual(['web:1']);
    });

    it('holds a version that does not render, even when it seems to name no image', async () => {
      expect((await accept(service('web', 'image: web:1', 'ports: ["no:port"]'), 'A=1\n', {}, [])).status).toBe('unavailable');
      expect(scanned).toEqual([]);
    });
  });
});
