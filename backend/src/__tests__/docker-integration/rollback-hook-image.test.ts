/**
 * Docker-backed: a rollback runs the `pre_start` hooks that name the image of a
 * service on the version it restores, wherever the tag points by then.
 *
 * The tag is moved to an image the deploy policy blocks before the rollback.
 * Every hook writes the version it runs to a volume, so the test reads what
 * really started. Skipped when Docker, or a Compose that knows `pre_start`, is
 * unavailable.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb } from '../helpers/setupTestDb';

const STACK = 'rbhook';
const TAG = 'sencho-rbhook:v';
const PREVIOUS = 'busybox:1.36.1';
const NEWER = 'busybox:1.36.0';

const docker = (args: string[], input?: string) => execFileSync('docker', args, {
  encoding: 'utf8', input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], timeout: 120_000, windowsHide: true,
}).trim();

const hook = (name: string, image?: string) => [
  ...(image ? [`      - image: ${image}`, '        command:'] : ['      - command:']),
  `          ["sh", "-c", "echo ${name} $$(busybox | head -n1 | cut -d' ' -f2) >> /out/log"]`,
];
const PROJECT = [
  'services:',
  '  web:',
  `    image: ${TAG}`,
  '    command: ["sleep", "3600"]',
  '    stop_grace_period: 0s',
  '    volumes: ["out:/out"]',
  '    pre_start:',
  ...hook('same', TAG),
  ...hook('spelled', `docker.io/library/${TAG}`),
  ...hook('inherited'),
  '  side:',
  `    image: ${PREVIOUS}`,
  '    command: ["sleep", "3600"]',
  '    stop_grace_period: 0s',
  '    volumes: ["out:/out"]',
  '    pre_start:',
  ...hook('sibling', TAG),
  'volumes:',
  '  out:',
  '',
].join('\n');

function hooksCanRun(): boolean {
  try {
    docker(['info']);
    docker(['compose', '-f', '-', 'config', '--quiet'], `name: probe\n${PROJECT}`);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hooksCanRun())('the pre_start hooks of a rollback', () => {
  let tmpDir: string;
  let stackDir: string;
  let nodeId: number;
  let blocked: string;
  const compose = (...args: string[]) => docker(['compose', '-p', STACK, '--project-directory', stackDir, '-f', path.join(stackDir, 'compose.yaml'), ...args]);
  const started = () => compose('exec', '-T', 'web', 'cat', '/out/log').split('\n').sort();
  const all = (version: string) => ['inherited', 'same', 'sibling', 'spelled'].map((name) => `${name} v${version}`);

  beforeAll(async () => {
    tmpDir = await setupTestDb();
    stackDir = path.join(process.env.COMPOSE_DIR!, STACK);
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), PROJECT);
    const { DatabaseService } = await import('../../services/DatabaseService');
    const db = DatabaseService.getInstance();
    nodeId = db.getDefaultNode()!.id!;
    db.createScanPolicy({
      name: 'gate', node_id: null, node_identity: '', stack_pattern: null, max_severity: 'HIGH',
      block_on_deploy: 1, block_on_severity: 1, block_on_kev: 0, block_on_fixable: 0, enabled: 1, replicated_from_control: 0,
    });
    for (const image of [PREVIOUS, NEWER]) docker(['pull', '-q', image]);
    blocked = docker(['image', 'inspect', NEWER, '--format', '{{.Id}}']);
  }, 300_000);

  beforeEach(async () => {
    const TrivyService = (await import('../../services/TrivyService')).default;
    vi.spyOn(TrivyService.getInstance(), 'isTrivyAvailable').mockReturnValue(true);
    vi.spyOn(TrivyService.getInstance(), 'scanImagePreflight').mockImplementation(async (ref) => ({
      id: 1, status: 'completed', scanned_at: Date.now(), image_digest: null,
      highest_severity: docker(['image', 'inspect', ref, '--format', '{{.Id}}']) === blocked ? 'CRITICAL' : 'LOW',
    }) as never);
    docker(['tag', PREVIOUS, TAG]);
    compose('up', '-d', '--pull', 'never');
  }, 120_000);

  afterEach(() => {
    vi.restoreAllMocks();
    compose('down', '--volumes', '--remove-orphans');
  }, 120_000);
  afterAll(() => {
    try {
      docker(['rmi', '-f', TAG]);
    } finally {
      cleanupTestDb(tmpDir);
    }
  });

  async function rollBackAfterTagMoved(cause: 'manual' | 'rollout' | 'failed_run') {
    const { StackUpdateRecoveryService } = await import('../../services/StackUpdateRecoveryService');
    const { ComposeService } = await import('../../services/ComposeService');
    const recovery = StackUpdateRecoveryService.getInstance();
    const point = await recovery.captureCandidate({ nodeId, stackName: STACK, createdBy: null, operationKind: 'update' });
    recovery.markAcquired(point.id);
    recovery.handoff(point.id, nodeId, STACK);
    expect(started()).toEqual(all('1.36.1'));
    compose('exec', '-T', 'web', 'rm', '/out/log');
    docker(['tag', NEWER, TAG]);
    const up = (...[override, invocation, overlay, beforeUp]: Parameters<Parameters<typeof recovery.compensateWithCandidate>[1]>) =>
      ComposeService.getInstance(nodeId).composeUpWithRecoveryOverride(STACK, override, undefined, invocation, overlay, beforeUp);
    return cause === 'failed_run'
      ? recovery.compensateWithCandidate(point.id, up)
      : (await recovery.compensateWithCandidateOutcome(point.id, up, undefined, cause)).rolledBack;
  }

  it.each(['manual', 'rollout', 'failed_run'] as const)('run the version a %s one restores, not the blocked one the tag names', async (cause) => {
    expect(await rollBackAfterTagMoved(cause)).toBe(true);
    expect(started()).toEqual(all('1.36.1'));
    // The tag is not the rollback's to move.
    expect(docker(['image', 'inspect', TAG, '--format', '{{.Id}}'])).toBe(blocked);
  }, 240_000);
});
