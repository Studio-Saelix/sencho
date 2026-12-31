/**
 * The deploy policy must judge an image a project gives by its ID.
 *
 * It is judged as the image the node holds. The real Compose CLI reads each
 * project, and the real daemon holds a small image built from nothing. Only what
 * Trivy would answer is given.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setupTestDb, cleanupTestDb } from '../helpers/setupTestDb';

const docker = (args: string[], input?: string) => execFileSync('docker', args, {
  input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 60_000, windowsHide: true,
}).trim();

function works(run: () => unknown): boolean {
  try {
    run();
    return true;
  } catch {
    return false;
  }
}

const hasDocker = works(() => docker(['info'])) && works(() => docker(['compose', 'version']));
const knowsHooks = hasDocker && works(() => docker(['compose', '-f', '-', 'config', '--quiet'],
  'name: probe\nservices:\n  web:\n    image: web:1\n    pre_start:\n      - image: hook:1\n        command: ["true"]\n'));

const TAG = `sencho-image-id-test:${process.pid}`;
const ABSENT = `sha256:${'a'.repeat(64)}`;

describe.skipIf(!hasDocker)('an image a project gives by its ID', () => {
  let tmpDir: string;
  let base: string;
  let nodeId: number;
  let count = 0;
  let stack: string;
  let id: string;
  let scanned: string[];
  let severity: 'LOW' | 'CRITICAL';

  const write = (rel: string, content: string) => {
    fs.mkdirSync(path.join(base, stack), { recursive: true });
    fs.writeFileSync(path.join(base, stack, rel), content);
  };
  const web = (image: string, ...lines: string[]) =>
    ['services:', '  web:', `    image: ${image}`, ...lines.map((line) => `    ${line}`), ''].join('\n');

  async function gate(imageSource: 'compose' | 'registry' | 'installed') {
    const { enforcePolicyPreDeploy } = await import('../../services/PolicyEnforcement');
    scanned = [];
    return enforcePolicyPreDeploy(stack, nodeId, { bypass: false, actor: 'u', imageSource });
  }

  beforeAll(async () => {
    const context = fs.mkdtempSync(path.join(os.tmpdir(), 'sencho-image-id-'));
    try {
      fs.writeFileSync(path.join(context, 'Dockerfile'), 'FROM scratch\nCOPY Dockerfile /\n');
      docker(['build', '-q', '-t', TAG, context]);
    } finally {
      fs.rmSync(context, { recursive: true, force: true });
    }
    id = docker(['image', 'inspect', TAG, '--format', '{{.Id}}']);
    tmpDir = await setupTestDb();
    const { NodeRegistry } = await import('../../services/NodeRegistry');
    const { DatabaseService } = await import('../../services/DatabaseService');
    nodeId = NodeRegistry.getInstance().getDefaultNodeId();
    base = NodeRegistry.getInstance().getComposeDir(nodeId);
    DatabaseService.getInstance().createScanPolicy({
      name: 'gate', node_id: null, node_identity: '', stack_pattern: null, max_severity: 'HIGH',
      block_on_deploy: 1, block_on_severity: 1, block_on_kev: 0, block_on_fixable: 0, enabled: 1, replicated_from_control: 0,
    });
  }, 90_000);
  afterAll(() => {
    if (id) docker(['image', 'rm', '-f', TAG]);
    cleanupTestDb(tmpDir);
  });

  beforeEach(async () => {
    count += 1;
    stack = `imageid${count}`;
    severity = 'LOW';
    const trivy = (await import('../../services/TrivyService')).default.getInstance();
    vi.spyOn(trivy, 'isTrivyAvailable').mockReturnValue(true);
    vi.spyOn(trivy, 'scanImagePreflight').mockImplementation(async (ref) => {
      scanned.push(ref);
      return { id: 1, status: 'completed', highest_severity: severity, scanned_at: Date.now(), image_digest: null } as never;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each<[string, () => string]>([
    ['whole', () => id],
    ['shortened', () => id.slice(0, 'sha256:'.length + 12)],
    ['from a variable', () => '${IMAGE}'],
  ])('is judged when it is %s', async (_name, image) => {
    const ref = image();
    write('compose.yaml', web(ref));
    write('.env', `IMAGE=${id}\n`);
    const shown = ref.startsWith('$') ? id : ref;
    for (const imageSource of ['compose', 'registry', 'installed'] as const) {
      severity = 'LOW';
      expect(await gate(imageSource)).toMatchObject({ ok: true, violations: [] });
      severity = 'CRITICAL';
      expect(await gate(imageSource)).toMatchObject({ ok: false, violations: [{ imageRef: shown, reasons: ['severity'] }] });
      expect(scanned).toEqual([shown]);
    }
  });

  it.skipIf(!knowsHooks)('is judged when a hook runs it', async () => {
    write('compose.yaml', web(TAG, 'pre_start:', `  - image: ${id}`, '    command: ["true"]'));
    severity = 'CRITICAL';
    const result = await gate('compose');
    expect(result.violations.map(({ imageRef }) => imageRef).sort()).toEqual([TAG, id].sort());
  });

  it('is judged in the content of a Blueprint', async () => {
    const { BlueprintAnalyzer } = await import('../../services/BlueprintAnalyzer');
    const { ComposeService } = await import('../../services/ComposeService');
    const { enforcePolicyForImageRefs } = await import('../../services/PolicyEnforcement');
    const content = web(id);
    const judge = () => enforcePolicyForImageRefs(stack, nodeId, BlueprintAnalyzer.extractImageRefs(content), {
      bypass: false, actor: 'u', imageSource: 'compose', unattended: true,
      projectPlatforms: () => ComposeService.getInstance(nodeId).projectPlatformsForContent(stack, content),
    }, undefined, true);
    scanned = [];
    expect((await judge()).ok).toBe(true);
    severity = 'CRITICAL';
    expect(await judge()).toMatchObject({ ok: false, violations: [{ imageRef: id }] });
    expect(scanned).toEqual([id, id]);
  });

  it('is refused in every operation while a tag with its text names another image', async () => {
    const short = id.slice(0, 'sha256:'.length + 12);
    const tag = `docker.io/library/${short}`;
    // The classic image store does not take such a tag.
    if (!works(() => docker(['build', '-q', '--label', 'other=1', '-t', tag, '-'], `FROM ${TAG}\n`))) return;
    try {
      expect(docker(['image', 'inspect', short, '--format', '{{.Id}}'])).not.toBe(id);
      write('compose.yaml', web(short));
      for (const imageSource of ['compose', 'registry', 'installed'] as const) {
        expect(await gate(imageSource)).toMatchObject({ ok: false, violations: [{ imageRef: short, error: expect.stringContaining('docker rmi') }] });
        expect(scanned).toEqual([]);
      }
      // The whole ID is read before a tag.
      write('compose.yaml', web(id));
      expect((await gate('compose')).ok).toBe(true);
    } finally {
      works(() => docker(['rmi', tag]));
    }
    write('compose.yaml', web(short));
    expect((await gate('compose')).ok).toBe(true);
  });

  it('is refused with what to do when the node does not hold it', async () => {
    write('compose.yaml', web(ABSENT));
    const result = await gate('compose');
    expect(result).toMatchObject({ ok: false, violations: [{ imageRef: ABSENT, error: expect.stringContaining('Load the image on the node') }] });
    expect(scanned).toEqual([]);
  });
});
