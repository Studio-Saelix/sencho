/**
 * A rollback brings back as many replicas of a service as ran at the capture,
 * whatever number its files set. Compose refuses a service whose `scale` and
 * `deploy.replicas` differ, so the layer that the rollback adds has to agree
 * with both.
 *
 * Every case captures a real rollback point, rolls back to it, and renders the
 * project that the rollback would start with the real Compose CLI. Only the CLI
 * is needed: `compose config` never asks the daemon, and what the daemon would
 * say about containers and images is given.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { CompensationComposeUp, StackUpdateRecoveryService } from '../../services/StackUpdateRecoveryService';
import { findSharedLoss, findShrinking } from '../../helpers/rollbackContainerLoss';
import { rollbackErrorNote } from '../../helpers/rollbackNote';
import { cleanupTestDb, setupTestDb } from '../helpers/setupTestDb';

function composeAvailable(): boolean {
  try {
    execFileSync('docker', ['compose', 'version'], { stdio: 'ignore', timeout: 8_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

const IMAGE = `sha256:${'e'.repeat(64)}`;

/** How the files set the number of replicas of `web`. */
const SET_BY: Record<string, (count: number) => string[]> = {
  'deploy.replicas': (count) => ['deploy:', `  replicas: ${count}`, '  resources: { limits: { memory: 50M } }'],
  scale: (count) => [`scale: ${count}`],
  both: (count) => [`scale: ${count}`, 'deploy:', `  replicas: ${count}`],
  neither: () => [],
};

/** What the files set, the states of the containers of `web` at the capture, and how many of them ran. */
const CAPTURED: Array<[string, number, string[], number]> = [
  ['stopped', 3, ['exited', 'exited', 'exited'], 0],
  ['partly running', 3, ['running', 'exited', 'running'], 2],
  ['fully running', 3, ['running', 'running', 'running'], 3],
  ['set to zero', 0, [], 0],
  ['set to zero, and started by hand', 0, ['running'], 1],
];

describe.skipIf(!composeAvailable())('the replicas a rollback starts', () => {
  let tmpDir: string;
  let stackDir: string;
  let nodeId: number;
  let count = 0;
  let stack: string;
  let recovery: StackUpdateRecoveryService;
  let containers: Array<{ Id: string; State: string; Names: string[]; Labels: Record<string, string> }>;

  beforeAll(async () => {
    tmpDir = await setupTestDb();
    const { NodeRegistry } = await import('../../services/NodeRegistry');
    nodeId = NodeRegistry.getInstance().getDefaultNodeId();
    recovery = (await import('../../services/StackUpdateRecoveryService')).StackUpdateRecoveryService.getInstance();
  });
  afterAll(() => cleanupTestDb(tmpDir));

  beforeEach(async () => {
    const { NodeRegistry } = await import('../../services/NodeRegistry');
    stack = `replicas${count += 1}`;
    stackDir = path.join(NodeRegistry.getInstance().getComposeDir(nodeId), stack);
    fs.mkdirSync(stackDir, { recursive: true });
    const DockerController = (await import('../../services/DockerController')).default;
    vi.spyOn(DockerController.prototype, 'listProjectMembers').mockResolvedValue([]);
    vi.spyOn(DockerController.prototype, 'removeOwnHooks').mockResolvedValue(undefined as never);
    vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue({
      listContainers: async () => containers,
      listVolumes: async () => ({ Volumes: [], Warnings: null }),
      getContainer: (id: string) => ({
        inspect: async () => ({
          Id: id, Image: IMAGE, Config: { Image: 'web:1' }, Mounts: [],
          State: { Status: containers.find((container) => container.Id === id)?.State },
        }),
      }),
      getImage: () => ({
        inspect: async () => ({ Id: IMAGE, Os: 'linux', Architecture: 'amd64', RepoDigests: [] }),
        tag: async () => undefined,
      }),
    } as never);
    // It counts the containers that the up started, and none is started here.
    vi.spyOn(recovery, 'probeRecoveredStack').mockResolvedValue(true);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  const container = (service: string, number: number, State: string) => ({
    Id: `${service}-${number}`, State, Names: [`/${stack}-${service}-${number}`],
    Labels: {
      'com.docker.compose.project': stack,
      'com.docker.compose.service': service,
      'com.docker.compose.container-number': String(number),
    },
  });

  /** A point of the stack as it is now. `side` runs, so that there is something to go back to. */
  async function capture(web: string[], states: string[]) {
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), [
      'services:', '  web:', '    image: web:1', ...web.map((line) => `    ${line}`), '  side:', '    image: web:1', '',
    ].join('\n'));
    containers = [container('side', 1, 'running'), ...states.map((state, index) => container('web', index + 1, state))];
    return recovery.captureCandidate({ nodeId, stackName: stack, createdBy: 'tester' });
  }

  /** What the up of a rollback starts, as Compose reads it. */
  let started: Record<string, { image: string; scale?: number; deploy?: { replicas?: number; resources?: unknown } }>;
  const replicasOf = (service: string) => started[service].scale ?? started[service].deploy?.replicas ?? 1;
  const render = (args: string[]) => {
    started = JSON.parse(execFileSync('docker', args, { cwd: stackDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 })).services;
  };
  const up: CompensationComposeUp = async (override, invocation) => {
    const { ComposeService } = await import('../../services/ComposeService');
    render(await ComposeService.getInstance(nodeId)
      .buildComposeArgsWithRecoveryOverride(stack, ['config', '--format', 'json'], override, invocation));
  };

  /** The file of a point as 0.99.0 wrote it. */
  function asEarlierRelease(override: string) {
    const text = fs.readFileSync(override, 'utf8').replace(/ {4}deploy:\n {6}replicas: \d+\n/g, '');
    expect(text).toMatch(/^ {4}scale: \d+$/m);
    expect(text).not.toContain('replicas');
    fs.writeFileSync(override, text);
  }

  describe.each(Object.keys(SET_BY))('with the number set by %s', (setBy) => {
    it.each(CAPTURED.filter(([, files]) => setBy !== 'neither' || files > 0))('%s', async (_name, files, states, ran) => {
      const point = await capture(SET_BY[setBy](files), states);
      for (const madeBy of ['this release', '0.99.0']) {
        if (madeBy === '0.99.0') asEarlierRelease(point.override_path!);
        expect(await recovery.compensateWithCandidateOutcome(point.id, up), madeBy).toMatchObject({ rolledBack: true });
        expect(replicasOf('web'), madeBy).toBe(ran);
        expect(replicasOf('side'), madeBy).toBe(1);
        expect(started.side.image, madeBy).toMatch(/^sencho-rb\//);
        if (states.length > 0) expect(started.web.image, madeBy).toMatch(/^sencho-rb\//);
        if (setBy === 'deploy.replicas') expect(started.web.deploy?.resources, madeBy).toMatchObject({ limits: { memory: '52428800' } });
      }
    });
  });

  it.each(['rollback button', 'rollout rollback', 'rollback of a failed run'])('the same for a %s', async (cause) => {
    const point = await capture(SET_BY['deploy.replicas'](3), ['running', 'exited', 'running']);
    asEarlierRelease(point.override_path!);
    if (cause === 'rollback of a failed run') expect(await recovery.compensateWithCandidate(point.id, up)).toBe(true);
    else {
      expect(await recovery.compensateWithCandidateOutcome(point.id, up, undefined, cause === 'rollout rollback' ? 'rollout' : 'manual'))
        .toMatchObject({ rolledBack: true });
    }
    expect(replicasOf('web')).toBe(2);
    expect(fs.readdirSync(stackDir).filter((name) => name.endsWith('.new'))).toEqual([]);
  });

  it('does not write through links in the stack folder', async () => {
    const point = await capture(SET_BY['deploy.replicas'](3), ['exited']);
    const override = point.override_path!;
    asEarlierRelease(override);
    const outside = path.join(tmpDir, 'outside.yml');
    fs.renameSync(override, outside);
    const before = fs.readFileSync(outside, 'utf8');
    fs.symlinkSync(outside, override);
    fs.symlinkSync(outside, `${override}.new`);
    expect(await recovery.compensateWithCandidateOutcome(point.id, up)).toMatchObject({ rolledBack: true });
    expect(replicasOf('web')).toBe(0);
    expect(fs.readFileSync(outside, 'utf8')).toBe(before);
    expect(fs.lstatSync(override).isFile()).toBe(true);
  });

  it.each(['a pipe', 'a link to a pipe'])('does not wait for %s in the place of its layer', async (kind) => {
    const point = await capture(SET_BY['deploy.replicas'](3), ['exited']);
    const override = point.override_path!;
    const pipe = kind === 'a pipe' ? override : path.join(tmpDir, 'pipe');
    fs.rmSync(override);
    execFileSync('mkfifo', [pipe]);
    if (pipe !== override) fs.symlinkSync(pipe, override);
    expect(await recovery.compensateWithCandidateOutcome(point.id, up)).toMatchObject({ rolledBack: true });
    expect(replicasOf('web')).toBe(0);
    expect(fs.lstatSync(override).isFile()).toBe(true);
  }, 15_000);

  it('a restore of one service starts the number its files set, with no count of its own', async () => {
    const { ComposeService } = await import('../../services/ComposeService');
    await capture(SET_BY['deploy.replicas'](3), ['running', 'exited', 'running']);
    const compose = ComposeService.getInstance(nodeId);
    const inner = compose as unknown as {
      execute: (command: string, args: string[]) => Promise<void>;
      assertUpProjectClaimSafe: () => Promise<string>;
    };
    vi.spyOn(inner, 'assertUpProjectClaimSafe').mockResolvedValue(stack);
    const run = vi.spyOn(inner, 'execute').mockResolvedValue(undefined);
    await compose.recreateServiceFromLocal(stack, 'web');
    const args = run.mock.calls.map(([, given]) => given).find((given) => given.includes('up'))!;
    expect(args).not.toContain('--scale');
    render([...args.slice(0, args.indexOf('up')), 'config', '--format', 'json']);
    expect(replicasOf('web')).toBe(3);
  });

  describe('that would remove a container something is lost with', () => {
    const LOSSY: Array<[string, string[], string[], string[], RegExp]> = [
      ['a running service uses the network of the stopped one',
        ['image: web:1'], ['exited'], ['network_mode: service:web'], /^The rollback would remove the container of service "web", .* and service "side" cannot start /],
      ['a running service uses the volumes of the stopped one',
        ['image: web:1', 'deploy: { replicas: 1 }'], ['exited'], ['volumes_from: [web]'], /^The rollback would remove the container of service "web", /],
      ['a stopped service has a volume without a name',
        ['image: web:1', 'deploy: { replicas: 1 }'], ['exited'], [], /^The rollback would remove a container of service "web", .* volume that has no name/],
      ['a partly running service has one',
        ['image: web:1', 'deploy: { replicas: 3 }'], ['running', 'exited', 'running'], [], /^The rollback would remove a container of service "web", .* volume that has no name/],
    ];

    /** An up that ends where Compose would start; `run` has what it would have run. */
    async function guardedUp() {
      const { ComposeService } = await import('../../services/ComposeService');
      const compose = ComposeService.getInstance(nodeId);
      const inner = compose as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      for (const guard of ['evaluateDockerEndpoint', 'evaluateSecretVolumeUse', 'evaluateHookVolumeCleanup'] as const) {
        vi.spyOn(compose, guard).mockResolvedValue(null);
      }
      vi.spyOn(inner, 'assertSafePilotBindMapping').mockResolvedValue(undefined);
      vi.spyOn(inner, 'assertRenderedUpProjectClaimSafe').mockResolvedValue(stack);
      const run = vi.spyOn(inner, 'execute').mockResolvedValue(undefined);
      const recoveryUp: CompensationComposeUp = async (override, invocation, overlay, beforeUp, madeByRun) => {
        await compose.composeUpWithRecoveryOverride(stack, override, undefined, invocation, overlay, beforeUp, madeByRun);
      };
      return { compose, recoveryUp, ups: () => run.mock.calls.filter(([, args]) => (args as string[]).includes('up')).length };
    }
    const running = (service: string, number = 1) => ({
      ...container(service, number, 'running'), Mounts: [{ Type: 'volume', Name: 'a'.repeat(64) }],
    });
    const isRefused = { code: 'ROLLBACK_PROHIBITED', message: expect.stringContaining('volume that has no name') };

    it.each(LOSSY)('is refused and leaves everything as it was: %s', async (_name, web, states, side, message) => {
      const { compose, recoveryUp, ups } = await guardedUp();

      const file = path.join(stackDir, 'compose.yaml');
      const earlier = ['services:', '  web:', ...web.map((line) => `    ${line}`), '  side:', '    image: web:1', ...side.map((line) => `    ${line}`), ''].join('\n');
      fs.writeFileSync(file, earlier);
      containers = [container('side', 1, 'running'), ...states.map((state, index) => container('web', index + 1, state))];
      const point = await recovery.captureCandidate({ nodeId, stackName: stack, createdBy: 'tester' });
      // The update started all of them, on its own files.
      const updated = earlier.replaceAll('web:1', 'web:2');
      fs.writeFileSync(file, updated);
      const now = containers.map((one) => ({
        ...one, State: 'running', Mounts: one.Labels['com.docker.compose.service'] === 'web' ? [{ Type: 'volume', Name: 'a'.repeat(64) }] : [],
      }));
      containers = now;

      // Each time again: the point stays usable, and the refusal stays the same.
      for (const cause of ['manual', 'rollout'] as const) {
        const refusal = await recovery.compensateWithCandidateOutcome(point.id, recoveryUp, undefined, cause).then(() => null, (error: unknown) => error);
        expect(refusal, cause).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation', message: expect.stringMatching(message) });
        expect(rollbackErrorNote(refusal), cause).toContain((refusal as Error).message.slice(0, 80));
        expect(fs.readFileSync(file, 'utf8'), cause).toBe(updated);
      }
      await expect(recovery.compensateWithCandidate(point.id, recoveryUp)).rejects.toMatchObject({ message: expect.stringMatching(message) });
      expect(fs.readFileSync(file, 'utf8')).toBe(updated);
      expect(ups()).toBe(0);

      // The way out the message names: a deploy of the earlier files keeps every container.
      fs.writeFileSync(file, earlier);
      const args = await compose.buildComposeArgsWithRecoveryOverride(stack, ['config', '--format', 'json'], null, null);
      render(args);
      expect(findSharedLoss({ services: started }, stack, now as never)).toBeNull();
      expect(findShrinking({ services: started }, now as never).size).toBe(0);
    });

    it('is done after a failed first deploy, whose own containers have the volume', async () => {
      const { recoveryUp, ups } = await guardedUp();
      fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: web:1\n    deploy: { replicas: 1 }\n');
      containers = [];
      const point = await recovery.captureCandidate({ nodeId, stackName: stack, createdBy: 'tester' });
      containers = [running('web')];
      // What is left to say: no version ran before.
      await expect(recovery.compensateWithCandidate(point.id, recoveryUp)).rejects.toMatchObject({ code: 'NO_PREVIOUS_VERSION' });
      expect(ups()).toBe(1);
    });

    it('is done when a deploy that added the service fails, and refused once that deploy has worked', async () => {
      const { recoveryUp, ups } = await guardedUp();
      // The edit that adds `web` is saved before the deploy, so the point holds it.
      const point = await capture(['deploy: { replicas: 1 }'], []);
      containers = [container('side', 1, 'running'), running('web')];
      expect(await recovery.compensateWithCandidate(point.id, recoveryUp)).toBe(true);
      expect(ups()).toBe(1);

      for (const cause of ['manual', 'rollout'] as const) {
        await expect(recovery.compensateWithCandidateOutcome(point.id, recoveryUp, undefined, cause), cause).rejects.toMatchObject(isRefused);
      }
      expect(ups()).toBe(1);
    });

    it('is refused after a failed run that scaled the service up: which container would stay is not known', async () => {
      const { recoveryUp } = await guardedUp();
      const point = await capture(['deploy: { replicas: 3 }'], ['running']);
      containers = [container('side', 1, 'running'), ...[1, 2, 3].map((number) => running('web', number))];
      await expect(recovery.compensateWithCandidate(point.id, recoveryUp)).rejects.toMatchObject(isRefused);
    });

    // An earlier release set only `scale`. What Compose refused then is refused here, and nothing else.
    it.each<[string, string[]]>([
      ['deploy.replicas', ['deploy: { replicas: 1 }']],
      ['deploy.replicas and scale', ['scale: 1', 'deploy: { replicas: 1 }']],
      ['scale, beside other deploy settings', ['scale: 1', 'deploy: { resources: { limits: { memory: 50M } } }']],
      ['scale', ['scale: 1']],
      ['nothing, beside other deploy settings', ['deploy: { resources: { limits: { memory: 50M } } }']],
    ])('is refused only where an earlier release failed, with the number set by %s', async (_name, web) => {
      const { compose, recoveryUp, ups } = await guardedUp();
      const point = await capture(web, ['exited']);
      containers = [container('side', 1, 'running'), running('web')];
      asEarlierRelease(point.override_path!);
      const before = await compose.buildComposeArgsWithRecoveryOverride(stack, ['config', '--format', 'json'], point.override_path, null);
      let failedBefore = false;
      try { render(before); } catch (error) {
        failedBefore = true;
        expect(String(error)).toContain("can't set distinct values on 'scale' and 'deploy.replicas'");
      }
      for (const cause of ['manual', 'rollout'] as const) {
        const outcome = recovery.compensateWithCandidateOutcome(point.id, recoveryUp, undefined, cause);
        if (failedBefore) await expect(outcome, cause).rejects.toMatchObject(isRefused);
        else expect(await outcome, cause).toMatchObject({ rolledBack: true });
      }
      if (failedBefore) await expect(recovery.compensateWithCandidate(point.id, recoveryUp)).rejects.toMatchObject(isRefused);
      else expect(await recovery.compensateWithCandidate(point.id, recoveryUp)).toBe(true);
      expect(failedBefore).toBe(web.some((line) => line.includes('replicas')));
      expect(ups()).toBe(failedBefore ? 0 : 3);
    });
  });
});
