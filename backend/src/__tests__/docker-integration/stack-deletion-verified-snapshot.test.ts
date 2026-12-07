/**
 * Docker-backed: a stack teardown must act on the rendered model the guard
 * verified, not on whatever the stack directory points at when Compose starts.
 *
 * Each case changes the authored inputs after the guard render but before the
 * down, using one of the ways the live tree can move: a writable bind root
 * inside the stack, an include shared with a sibling, a loose nested candidate
 * moved into place, and a hardlink edited through its other path. The changed
 * model declares and mounts a second volume, and a real `docker compose up`
 * recreates the service on it. Only the snapshot teardown removes the volume
 * the guard verified; the volume added after the guard stays.
 *
 * Skipped automatically when Docker or the Compose plugin is unavailable.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb } from '../helpers/setupTestDb';

function dockerAvailable(): boolean {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 8_000, windowsHide: true });
    execFileSync('docker', ['compose', 'version'], { stdio: 'ignore', timeout: 8_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

const hasDocker = dockerAvailable();
const TEST_IMAGE = 'alpine:3.20';

function ensureImage(image: string): void {
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: 10_000, windowsHide: true });
    return;
  } catch {
    // The runner starts without the image; fetch it once before any stack is
    // created so `compose up --pull never` stays deterministic.
  }
  execFileSync('docker', ['pull', image], { stdio: 'ignore', timeout: 120_000, windowsHide: true });
}

let tmpDir: string;
let nodeId: number;
let ComposeService: typeof import('../../services/ComposeService').ComposeService;

beforeAll(async () => {
  if (hasDocker) ensureImage(TEST_IMAGE);
  tmpDir = await setupTestDb();
  nodeId = (await import('../../services/DatabaseService')).DatabaseService.getInstance().getNodes()[0].id;
  ({ ComposeService } = await import('../../services/ComposeService'));
});

afterAll(() => cleanupTestDb(tmpDir));

function docker(args: string[], cwd: string): void {
  execFileSync('docker', args, {
    cwd,
    stdio: 'ignore',
    timeout: 60_000,
    windowsHide: true,
    env: {
      ...process.env,
      PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    },
  });
}

function compose(project: string, cwd: string, args: string[]): void {
  docker(['compose', '-p', project, ...args], cwd);
}

function volumeExists(name: string): boolean {
  try {
    execFileSync('docker', ['volume', 'inspect', name], { stdio: 'ignore', timeout: 10_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function containerExists(project: string): boolean {
  const out = execFileSync('docker', [
    'ps', '-a', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.ID}}',
  ], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  return out.trim() !== '';
}

function removeDockerProject(project: string, cwd: string): void {
  try { compose(project, cwd, ['down', '--volumes', '--remove-orphans']); } catch { /* best effort */ }
  try { execFileSync('docker', ['ps', '-a', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.ID}}'], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
    .split(/\s+/).filter(Boolean).forEach((id) => execFileSync('docker', ['rm', '-f', id], { stdio: 'ignore', timeout: 20_000, windowsHide: true })); } catch { /* best effort */ }
  for (const name of [`${project}_verified`, `${project}_victim`]) {
    try { execFileSync('docker', ['volume', 'rm', '-f', name], { stdio: 'ignore', timeout: 20_000, windowsHide: true }); } catch { /* best effort */ }
  }
  try { execFileSync('docker', ['network', 'ls', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.Name}}'], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
    .split(/\s+/).filter(Boolean).forEach((name) => execFileSync('docker', ['network', 'rm', name], { stdio: 'ignore', timeout: 20_000, windowsHide: true })); } catch { /* best effort */ }
}

const ROOT = (includePath: string): string => [
  'include:',
  `  - ${includePath}`,
  'services:',
  '  web:',
  `    image: ${TEST_IMAGE}`,
  '    command: ["sleep", "300"]',
  '  keep:',
  `    image: ${TEST_IMAGE}`,
  '    command: ["sleep", "300"]',
  '    volumes:',
  '      - verified:/verified',
  'volumes:',
  '  verified:',
  '',
].join('\n');

const LAYER_WITH_VICTIM = [
  'services:',
  '  web:',
  '    volumes:',
  '      - victim:/victim',
  'volumes:',
  '  victim:',
  '',
].join('\n');

interface Case {
  name: string;
  stack: string;
  /** Files to write before the initial render. */
  authored: Record<string, string>;
  /** Change an authored input after the guard render, returning the new include target to re-read. */
  mutate: (dirs: { stackDir: string; siblingDir: string; outsideFile: string }) => void;
}

const CASES: Case[] = [
  {
    name: 'a writable bind root inside the stack directory',
    stack: 'snapbind',
    authored: {
      'compose.yaml': ROOT('./authored/layer.yaml'),
      'authored/layer.yaml': 'services: {}\n',
    },
    mutate: ({ stackDir }) => {
      fs.writeFileSync(path.join(stackDir, 'authored', 'layer.yaml'), LAYER_WITH_VICTIM);
    },
  },
  {
    name: 'an include shared with a sibling stack',
    stack: 'snapshared',
    authored: {
      'compose.yaml': ROOT('../snapshared-sibling/layer.yaml'),
    },
    mutate: ({ siblingDir }) => {
      fs.writeFileSync(path.join(siblingDir, 'layer.yaml'), LAYER_WITH_VICTIM);
    },
  },
  {
    name: 'a loose nested candidate moved into place by import',
    stack: 'snapimport',
    authored: {
      'compose.yaml': ROOT('./nested/candidate.yaml'),
      'nested/candidate.yaml': 'services: {}\n',
      'candidate-incoming.yaml': LAYER_WITH_VICTIM,
    },
    mutate: ({ stackDir }) => {
      fs.renameSync(path.join(stackDir, 'candidate-incoming.yaml'), path.join(stackDir, 'nested', 'candidate.yaml'));
    },
  },
  {
    name: 'a hardlinked compose layer edited through its other path',
    stack: 'snaphardlink',
    authored: {
      'compose.yaml': ROOT('./linked/layer.yaml'),
    },
    mutate: ({ outsideFile }) => {
      fs.writeFileSync(outsideFile, LAYER_WITH_VICTIM);
    },
  },
];

describe.skipIf(!hasDocker)('stack deletion acts on the verified Compose snapshot', () => {
  for (const testCase of CASES) {
    it(`removes only the volume verified before the guard for ${testCase.name}`, async () => {
      const project = `${testCase.stack}${randomBytes(3).toString('hex')}`;
      const composeDir = process.env.COMPOSE_DIR!;
      const stackDir = path.join(composeDir, project);
      const siblingDir = path.join(composeDir, `${testCase.stack}-sibling`);
      const outsideFile = path.join(composeDir, `${project}-outside.yaml`);

      const cleanup = () => {
        removeDockerProject(project, stackDir);
        fs.rmSync(stackDir, { recursive: true, force: true });
        fs.rmSync(siblingDir, { recursive: true, force: true });
        try { fs.rmSync(outsideFile, { force: true }); } catch { /* best effort */ }
      };

      try {
        fs.mkdirSync(path.join(stackDir, 'authored'), { recursive: true });
        fs.mkdirSync(path.join(stackDir, 'nested'), { recursive: true });
        fs.mkdirSync(path.join(stackDir, 'linked'), { recursive: true });
        fs.mkdirSync(siblingDir, { recursive: true });
        for (const [relative, content] of Object.entries(testCase.authored)) {
          const target = path.join(stackDir, relative);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, content);
        }
        if (testCase.stack === 'snapshared') {
          fs.writeFileSync(path.join(siblingDir, 'layer.yaml'), 'services: {}\n');
        }
        if (testCase.stack === 'snaphardlink') {
          fs.writeFileSync(outsideFile, 'services: {}\n');
          fs.linkSync(outsideFile, path.join(stackDir, 'linked', 'layer.yaml'));
        }

        // Start the stack from the authored files the guard will render.
        compose(project, stackDir, ['up', '-d', '--pull', 'never']);
        expect(volumeExists(`${project}_verified`)).toBe(true);
        expect(volumeExists(`${project}_victim`)).toBe(false);

        const svc = ComposeService.getInstance(nodeId);
        const realRender = svc.renderConfig.bind(svc);
        let changed = false;
        vi.spyOn(svc, 'renderConfig').mockImplementation(async (...args) => {
          const result = await realRender(...args);
          if (!changed) {
            changed = true;
            // The guard has its model; now move the live tree and rebuild the
            // service on the unverified volume, as a concurrent edit/import
            // followed by a deploy can.
            testCase.mutate({ stackDir, siblingDir, outsideFile });
            compose(project, stackDir, ['up', '-d', '--force-recreate', '--pull', 'never']);
          }
          return result;
        });

        await svc.downStack(project, { removeVolumes: true });

        expect(containerExists(project)).toBe(false);
        expect(volumeExists(`${project}_verified`)).toBe(false);
        // The volume the changed model declared and mounted after the guard is
        // never part of the verified snapshot.
        expect(volumeExists(`${project}_victim`)).toBe(true);
        // The staging file is gone on the successful path too.
        const leftovers = fs.readdirSync(process.env.DATA_DIR!).filter((name) => name.startsWith('sencho-teardown-'));
        expect(leftovers).toEqual([]);
      } finally {
        vi.restoreAllMocks();
        cleanup();
      }
    });
  }
});
