/**
 * Every Docker Compose process Sencho starts is matched against a data
 * restore's directory fences at its spawn, by the files it actually opens
 * (its `-f` files, else the COMPOSE_FILE selection or the discovered root and
 * override, and its env files), and is registered until it exits, so a fence
 * recorded while it runs waits for it. A deploy and an update admit their `up`
 * before their first irreversible step and hold it until the up exits, and a
 * rollback registers its whole file set before its first write.
 *
 * Real: the stack files, the link walk, the selection, the admission and the
 * drain. Stand-ins: `child_process.spawn` (a call means Docker Compose was
 * started), the fence store's list of held directories, Sencho's own mounts
 * ("not in a container"), and a minimal node registry and database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import path from 'path';
import os from 'os';
import { promises as fsPromises } from 'fs';

const mockState = { composeDir: '', meshEnabled: false };

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: (signal?: string) => boolean;
  args: readonly string[];
}

const spawned: FakeChild[] = [];
/** When false, a spawned child stays running until the test closes it. */
const spawnControl = { autoClose: true, stdout: '{"services":{}}', throwNext: false };

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawn: vi.fn((_command: string, args: readonly string[]) => {
      if (spawnControl.throwNext) {
        spawnControl.throwNext = false;
        throw new Error('spawn ENOMEM');
      }
      const child = new EventEmitter() as FakeChild;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => true;
      child.args = args;
      spawned.push(child);
      if (spawnControl.autoClose) {
        setImmediate(() => {
          child.stdout.emit('data', Buffer.from(spawnControl.stdout));
          child.emit('close', 0);
        });
      }
      return child;
    }),
  };
});

vi.mock('../services/NodeRegistry', () => ({
  NodeRegistry: {
    getInstance: () => ({
      getComposeDir: () => mockState.composeDir,
      getDefaultNodeId: () => 1,
      getNode: () => ({ id: 1, type: 'local' }),
      getDocker: () => ({ listContainers: async () => [] }),
    }),
  },
}));

vi.mock('../utils/debug', () => ({ isDebugEnabled: () => false }));

const composeRun = vi.hoisted(() => ({ open: false }));
vi.mock('../services/DatabaseService', () => ({
  DatabaseService: {
    getInstance: () => ({
      getGitSource: () => undefined,
      getStackProjectEnvFiles: () => [],
      isMeshStackEnabled: () => mockState.meshEnabled,
      getRegistries: () => [],
      getGlobalSettings: () => ({}),
      openComposeRun: () => { const wasOpen = composeRun.open; composeRun.open = true; return wasOpen; },
      closeComposeRun: () => { composeRun.open = false; },
      getStackVersion: () => null,
    }),
  },
}));

import { ComposeService } from '../services/ComposeService';
import { FileSystemService } from '../services/FileSystemService';
import { MeshService } from '../services/MeshService';
import DockerController from '../services/DockerController';
import { RestoreFenceStore, waitForFsWorkOn, fsWorkInFlightCountForTests } from '../services/recovery/restoreFence';
import SelfIdentityService from '../services/SelfIdentityService';
import * as composeArgvFence from '../helpers/composeArgvFence';
import { isDataRestoreFenceError } from '../helpers/dataRestoreFenceError';
import { isDockerEndpointProtectedError } from '../helpers/dockerEndpointError';
import { composeSelectedInputPaths } from '../helpers/composeExpansionGuard';
import { resolveUpdatePolicy } from '../services/updatePolicy';

const NODE = 1;

describe('a Compose process is admitted by the files it opens, and held until it exits', () => {
  let root: string;
  let composeDir: string;
  let dataDir: string;
  let stackDir: string;
  let fenced: string;
  let fences: Array<{ senchoPath: string; hostPath: string; aliases: string[] }>;
  let originalDataDir: string | undefined;
  let originalComposeFile: string | undefined;

  beforeEach(async () => {
    root = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sencho-proc-fence-')));
    composeDir = path.join(root, 'compose');
    dataDir = path.join(root, 'data');
    stackDir = path.join(composeDir, 'app');
    fenced = path.join(stackDir, 'data');
    await fsPromises.mkdir(fenced, { recursive: true });
    await fsPromises.mkdir(dataDir, { recursive: true });
    mockState.composeDir = composeDir;
    mockState.meshEnabled = false;
    originalDataDir = process.env.DATA_DIR;
    originalComposeFile = process.env.COMPOSE_FILE;
    delete process.env.COMPOSE_FILE;
    process.env.DATA_DIR = dataDir;
    spawned.length = 0;
    spawnControl.autoClose = true;
    spawnControl.throwNext = false;
    // A clear root file, and an override that is a readable link into the
    // directory a restore is overwriting. No COMPOSE_FILE: discovery opens both.
    await fsPromises.writeFile(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    await fsPromises.writeFile(path.join(fenced, 'compose.override.yml'), 'services: {}\n');
    await fsPromises.symlink(path.join('data', 'compose.override.yml'), path.join(stackDir, 'compose.override.yml'));
    fences = [];
    vi.spyOn(SelfIdentityService.getInstance(), 'getBindMounts').mockResolvedValue(null);
    vi.spyOn(RestoreFenceStore.getInstance(), 'liveFencedFsTargets').mockImplementation(() => fences);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const child of spawned) child.emit('close', 0);
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    if (originalComposeFile === undefined) delete process.env.COMPOSE_FILE;
    else process.env.COMPOSE_FILE = originalComposeFile;
    await fsPromises.rm(root, { recursive: true, force: true });
  });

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

  async function makeInverseFixture(): Promise<void> {
    // Root and override clear; the COMPOSE_FILE layer is in the held directory.
    await fsPromises.rm(path.join(stackDir, 'compose.override.yml'));
    await fsPromises.writeFile(path.join(stackDir, 'compose.override.yml'), 'services: {}\n');
    await fsPromises.writeFile(path.join(fenced, 'layer.yml'), 'services: {}\n');
    await fsPromises.writeFile(path.join(stackDir, '.env'), 'COMPOSE_FILE=compose.yaml:data/layer.yml\n');
  }

  describe('which files a Compose run opens', () => {
    it('names the discovered root and override for an argv with no file, and the env file', async () => {
      const paths = await composeSelectedInputPaths({ cwd: stackDir, invocation: ['compose', 'config'] });
      expect(paths).toEqual([
        path.join(stackDir, '.env'),
        path.join(stackDir, 'compose.yaml'),
        path.join(stackDir, 'compose.override.yml'),
      ]);
    });

    it('names a COMPOSE_FILE selection from the env file or from the environment instead of discovery', async () => {
      await makeInverseFixture();
      const fromFile = await composeSelectedInputPaths({ cwd: stackDir, invocation: ['compose', 'config'] });
      expect(fromFile).toContain(path.join(fenced, 'layer.yml'));
      expect(fromFile).not.toContain(path.join(stackDir, 'compose.override.yml'));
      await fsPromises.rm(path.join(stackDir, '.env'));
      const fromEnv = await composeSelectedInputPaths({
        cwd: stackDir,
        invocation: ['compose', 'config'],
        env: (name) => (name === 'COMPOSE_FILE' ? 'data/layer.yml' : undefined),
      });
      expect(fromEnv).toContain(path.join(fenced, 'layer.yml'));
    });

    it('names only the -f files when the argv names some, whatever COMPOSE_FILE says', async () => {
      await makeInverseFixture();
      const paths = await composeSelectedInputPaths({ cwd: stackDir, invocation: ['compose', '-f', 'compose.yaml', '-f', 'compose.override.yml', 'up'] });
      expect(paths).not.toContain(path.join(fenced, 'layer.yml'));
      expect(paths).toContain(path.join(stackDir, 'compose.override.yml'));
    });

    it('stops the override candidates at the first one present, keeping a dangling one before it', async () => {
      await fsPromises.rm(path.join(stackDir, 'compose.override.yml'));
      await fsPromises.writeFile(path.join(stackDir, 'docker-compose.override.yml'), 'services: {}\n');
      await fsPromises.writeFile(path.join(fenced, 'shadowed.yml'), 'services: {}\n');
      await fsPromises.symlink(path.join('data', 'gone.yml'), path.join(stackDir, 'compose.override.yaml'));
      const paths = await composeSelectedInputPaths({ cwd: stackDir, invocation: ['compose', 'config'] });
      const overrides = paths.filter((p) => p.includes('override'));
      // compose.override.yml is missing, compose.override.yaml dangles, docker-compose.override.yml wins.
      expect(overrides.map((p) => path.basename(p))).toEqual(['compose.override.yml', 'compose.override.yaml', 'docker-compose.override.yml']);
    });
  });

  describe('the renders a mutation runs before its own checks', () => {
    it('refuses a render that names no file, by the override discovery opens, and starts no Compose process', async () => {
      holdFence();
      const error = await refusal(ComposeService.getInstance(NODE).renderConfig('app'));
      expect(isDataRestoreFenceError(error), String(error)).toBe(true);
      expect(spawned).toHaveLength(0);
    });

    it('refuses a render whose COMPOSE_FILE layer is held, from the env file and from the environment', async () => {
      await makeInverseFixture();
      holdFence();
      expect(isDataRestoreFenceError(await refusal(ComposeService.getInstance(NODE).renderConfig('app')))).toBe(true);
      await fsPromises.rm(path.join(stackDir, '.env'));
      process.env.COMPOSE_FILE = 'compose.yaml:data/layer.yml';
      expect(isDataRestoreFenceError(await refusal(ComposeService.getInstance(NODE).renderConfig('app')))).toBe(true);
      expect(spawned).toHaveLength(0);
    });

    it('refuses a render of a captured or spec prefix that names a held file', async () => {
      await fsPromises.writeFile(path.join(fenced, 'captured.yml'), 'services: {}\n');
      holdFence();
      const error = await refusal(ComposeService.getInstance(NODE).renderConfig('app', {
        composePrefix: ['compose', '-f', 'compose.yaml', '-f', 'data/captured.yml'],
      }));
      expect(isDataRestoreFenceError(error), String(error)).toBe(true);
      expect(spawned).toHaveLength(0);
    });

    it('the inverse Mesh fixture: the pinned command is admitted, the unpinned preliminary renders are refused and pass the fence on', async () => {
      await makeInverseFixture();
      const meshLayer = path.join(dataDir, 'mesh.override.yml');
      await fsPromises.writeFile(meshLayer, 'services: {}\n');
      vi.spyOn(MeshService.getInstance(), 'ensureStackOverride').mockResolvedValue(meshLayer);
      mockState.meshEnabled = true;
      holdFence();
      const svc = ComposeService.getInstance(NODE);
      // The pinned argv names root, override and the Mesh layer: Compose
      // ignores COMPOSE_FILE then, so the held layer is not an input.
      await expect(svc.validateExactComposeInvocation('app')).resolves.toBeUndefined();
      expect(spawned).toHaveLength(1);
      expect(spawned[0].args).toEqual(expect.arrayContaining(['-f', meshLayer, 'config', '--quiet']));
      // The unpinned render (the endpoint guard's, the required-variable
      // check's) reads the held layer: the fence answers, and the guard passes
      // that on (docker-endpoint-guard.test.ts), not "could not render".
      const rendered = await refusal(svc.renderConfig('app'));
      expect(isDataRestoreFenceError(rendered), String(rendered)).toBe(true);
      expect(isDockerEndpointProtectedError(rendered)).toBe(false);
      // The update policy's render: the fence, not an unrenderable policy.
      const policy = await refusal(resolveUpdatePolicy(NODE, { stack: 'app', target: { scope: 'stack' }, trigger: 'manual' }));
      expect(isDataRestoreFenceError(policy), String(policy)).toBe(true);
      expect(spawned).toHaveLength(1);
    });

    it('admits a render whose files are clear of the held directory', async () => {
      await fsPromises.mkdir(path.join(root, 'elsewhere'));
      holdFence(path.join(root, 'elsewhere'));
      const result = await ComposeService.getInstance(NODE).renderConfig('app');
      expect(result.rendered).not.toBeNull();
      expect(spawned).toHaveLength(1);
      expect(fsWorkInFlightCountForTests()).toBe(0);
    });
  });

  describe('a process already running when the fence is recorded', () => {
    it('is waited for by the restore until it exits, and only then is the directory clear', async () => {
      spawnControl.autoClose = false;
      const svc = ComposeService.getInstance(NODE);
      const render = svc.renderConfig('app');
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      // The restore records its fence now and drains the work on the directory.
      holdFence();
      const target = fences[0];
      await expect(waitForFsWorkOn(target, 50)).resolves.toBe(false);
      spawned[0].stdout.emit('data', Buffer.from('{}'));
      spawned[0].emit('close', 0);
      await render;
      await expect(waitForFsWorkOn(target, 50)).resolves.toBe(true);
    });

    it('does not hold off a fence on a directory it does not open', async () => {
      spawnControl.autoClose = false;
      const render = ComposeService.getInstance(NODE).renderConfig('app');
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      await fsPromises.mkdir(path.join(root, 'elsewhere'));
      holdFence(path.join(root, 'elsewhere'));
      await expect(waitForFsWorkOn(fences[0], 50)).resolves.toBe(true);
      spawned[0].emit('close', 0);
      await render;
    });
  });

  describe('a deploy and an update admit their up before their first irreversible step', () => {
    function stubPreliminaries(svc: ComposeService): { execute: ReturnType<typeof vi.spyOn> } {
      const inner = svc as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      vi.spyOn(inner, 'assertSopsOverlayOrRefuse').mockResolvedValue(undefined);
      vi.spyOn(inner, 'ensureExternalNetworksForDeploy').mockResolvedValue(undefined);
      vi.spyOn(inner, 'noteComposeVersionSkew').mockResolvedValue(undefined);
      vi.spyOn(inner, 'supersedeGatesForContainerOp').mockResolvedValue(undefined);
      // The secret volume guard reads the node's volumes; it has its own tests.
      vi.spyOn(inner, 'assertNoSecretVolumeUse').mockResolvedValue(undefined);
      // Its hook-cleanup half lists the node's containers; so does it.
      vi.spyOn(inner, 'assertNoHookVolumeCleanup').mockResolvedValue(undefined);
      vi.spyOn(svc, 'evaluateDockerEndpoint').mockResolvedValue(null);
      return { execute: vi.spyOn(inner, 'execute').mockResolvedValue(undefined) };
    }

    it('refuses a verified deploy whose up became fenced during the verification pull: no orphan removed, no up, no GitOps record', async () => {
      const svc = ComposeService.getInstance(NODE);
      const realExecute = (svc as unknown as { execute: (...a: unknown[]) => Promise<void> }).execute.bind(svc);
      const { execute } = stubPreliminaries(svc);
      // Only the pull is stubbed: the run that prepares the images asks for its own admission.
      execute.mockImplementation(async (...args: unknown[]) => ((args[1] as string[]).includes('pull') ? undefined : realExecute(...args)));
      const begin = vi.spyOn(svc as unknown as { beginGitOpsDeploy: () => null }, 'beginGitOpsDeploy');
      const orphans = vi.spyOn(DockerController.prototype, 'getLegacyOrphanContainersByStack').mockResolvedValue([{ Id: 'old' }]);
      const removed = vi.spyOn(DockerController.prototype, 'removeContainers').mockResolvedValue([]);
      const error = await refusal(svc.deployStack('app', undefined, false, undefined, {
        pullServices: ['web'],
        pullRefs: [],
        // The fence is recorded while the deploy verifies what it pulled.
        verifyPulled: async () => { holdFence(); },
      }));
      expect(isDataRestoreFenceError(error), String(error)).toBe(true);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(execute.mock.calls[0][1]).toEqual(expect.arrayContaining(['pull', 'web']));
      expect(execute.mock.calls[1][1]).toEqual(expect.arrayContaining(['up', '--no-start']));
      expect(spawned).toHaveLength(0);
      expect(orphans).not.toHaveBeenCalled();
      expect(removed).not.toHaveBeenCalled();
      expect(begin).not.toHaveBeenCalled();
      expect(fsWorkInFlightCountForTests()).toBe(0);
    });

    it('a deploy admitted before the fence keeps its lease through the up, and the fence waits for it', async () => {
      const svc = ComposeService.getInstance(NODE);
      const { execute } = stubPreliminaries(svc);
      vi.spyOn(DockerController.prototype, 'getLegacyOrphanContainersByStack').mockImplementation(async () => {
        // Recorded after the up's admission: the drain finds the up and waits.
        holdFence();
        await expect(waitForFsWorkOn(fences[0], 20)).resolves.toBe(false);
        return [];
      });
      vi.spyOn(svc as unknown as { retireStaleServiceRecoveries: () => Promise<void> }, 'retireStaleServiceRecoveries').mockResolvedValue(undefined);
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      const deployed = svc.deployStack('app', undefined, false);
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
      expect(execute.mock.calls[0][1]).toEqual(expect.arrayContaining(['up', '--no-start']));
      // The up ran under the lease admitted before the orphan check.
      expect(execute.mock.calls[1][1]).toEqual(expect.arrayContaining(['up', '-d']));
      expect(execute.mock.calls[1][8]).toEqual(expect.objectContaining({ release: expect.any(Function) }));
      vi.runAllTimers();
      vi.useRealTimers();
      await deployed;
      await expect(waitForFsWorkOn(fences[0], 20)).resolves.toBe(true);
    });

    it('refuses an update whose up is fenced before it hands off its recovery point or removes a legacy orphan', async () => {
      const svc = ComposeService.getInstance(NODE);
      const { execute } = stubPreliminaries(svc);
      const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
      const recovery = StackUpdateRecoveryService.getInstance();
      vi.spyOn(recovery, 'captureCandidate').mockResolvedValue({ id: 'gen-1' } as never);
      const abandon = vi.spyOn(recovery, 'abandon').mockResolvedValue(undefined as never);
      vi.spyOn(recovery, 'markAcquired').mockReturnValue(true);
      const handoff = vi.spyOn(recovery, 'handoff').mockReturnValue(true);
      const classify = vi.spyOn(DockerController.prototype, 'classifyLegacyOrphansForUpdate')
        .mockResolvedValue({ status: 'orphans', ids: ['old'] });
      const removed = vi.spyOn(DockerController.prototype, 'removeContainers').mockResolvedValue([]);
      const admission = vi.spyOn(composeArgvFence, 'admitComposeProcess');
      // The fence lands while the pulls run, before the policy is confirmed.
      const error = await refusal(svc.updateStack('app', undefined, true, async () => { holdFence(); }));
      expect(isDataRestoreFenceError(error), String(error)).toBe(true);
      // Refused by the up's own admission, the one call to it, not by a later step.
      expect(admission).toHaveBeenCalledTimes(1);
      await expect(admission.mock.results[0].value).rejects.toBe(error);
      expect(classify).not.toHaveBeenCalled();
      expect(handoff).not.toHaveBeenCalled();
      expect(removed).not.toHaveBeenCalled();
      expect(abandon).toHaveBeenCalledWith('gen-1');
      expect(execute.mock.calls.every((call: unknown[]) => !(call[1] as string[]).includes('up'))).toBe(true);
      expect(fsWorkInFlightCountForTests()).toBe(0);
    });
  });

  describe('a take down admits its down before it removes the containers the operator confirmed', () => {
    function stubTakeDown(svc: ComposeService, atClaim: () => void) {
      const inner = svc as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      vi.spyOn(inner, 'assertDockerEndpointSafe').mockResolvedValue(undefined);
      vi.spyOn(inner, 'assertNoHookVolumeCleanup').mockResolvedValue(undefined);
      vi.spyOn(inner, 'assertStackActionProjectClaimSafe').mockImplementation(async () => { atClaim(); return ['old']; });
      vi.spyOn(inner, 'supersedeGatesForContainerOp').mockResolvedValue(undefined);
      return {
        execute: vi.spyOn(inner, 'execute').mockResolvedValue(undefined),
        removed: vi.spyOn(DockerController.prototype, 'removeConfirmedContainers').mockResolvedValue(undefined),
      };
    }

    it('removes none of them when a restore takes one of its files during the claim check', async () => {
      const svc = ComposeService.getInstance(NODE);
      const { execute, removed } = stubTakeDown(svc, () => holdFence());
      const error = await refusal(svc.runDown('app', { confirmContainers: ['old'] }));
      expect(isDataRestoreFenceError(error), String(error)).toBe(true);
      expect(removed).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(fsWorkInFlightCountForTests()).toBe(0);
    });

    it('holds the lease from the removal through the down, and releases it after', async () => {
      const svc = ComposeService.getInstance(NODE);
      const { execute, removed } = stubTakeDown(svc, () => undefined);
      removed.mockImplementation(async () => {
        holdFence();
        await expect(waitForFsWorkOn(fences[0], 20)).resolves.toBe(false);
      });
      await svc.runDown('app', { confirmContainers: ['old'] });
      expect(removed).toHaveBeenCalledWith(['old']);
      expect(execute.mock.calls[0][1]).toEqual(expect.arrayContaining(['down']));
      expect(execute.mock.calls[0][8]).toEqual(expect.objectContaining({ release: expect.any(Function) }));
      expect(fsWorkInFlightCountForTests()).toBe(0);
    });
  });

  describe('a single-service restore admits its up before it retags the recovery image', () => {
    function stubRestorePreliminaries(svc: ComposeService): { execute: ReturnType<typeof vi.spyOn>; fenceAtLastCheck: () => void; removed: ReturnType<typeof vi.spyOn> } {
      const inner = svc as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      vi.spyOn(inner, 'assertSopsOverlayOrRefuse').mockResolvedValue(undefined);
      vi.spyOn(inner, 'assertRequiredEnvPresent').mockResolvedValue(undefined);
      vi.spyOn(inner, 'assertDockerEndpointSafe').mockResolvedValue(undefined);
      // The secret volume guard reads the node's volumes; it has its own tests.
      vi.spyOn(inner, 'assertNoSecretVolumeUse').mockResolvedValue(undefined);
      // Its hook-cleanup half lists the node's containers; so does it.
      vi.spyOn(inner, 'assertNoHookVolumeCleanup').mockResolvedValue(undefined);
      let atLastCheck: () => void = () => undefined;
      // The last check before the up's argv is built: a fence recorded here is
      // recorded after every early ask the restore made.
      vi.spyOn(inner, 'assertSafePilotBindMapping').mockImplementation(async () => { atLastCheck(); });
      return {
        execute: vi.spyOn(inner, 'execute').mockResolvedValue(undefined),
        fenceAtLastCheck: () => { atLastCheck = () => holdFence(); },
        removed: vi.spyOn(DockerController.prototype, 'removeOwnHooks').mockResolvedValue(undefined),
      };
    }

    it('runs the retag after the up is admitted and right before Compose is started, under the lease, and releases it after', async () => {
      const svc = ComposeService.getInstance(NODE);
      const { execute, removed } = stubRestorePreliminaries(svc);
      const events: string[] = [];
      execute.mockImplementation(async () => { events.push('up'); });
      removed.mockImplementation(async () => { events.push('remove hooks'); });
      await svc.recreateServiceFromLocal('app', 'web', undefined, async () => {
        events.push('retag');
        // The restore's own lease is already held: a fence recorded now waits.
        holdFence();
        await expect(waitForFsWorkOn(fences[0], 20)).resolves.toBe(false);
      });
      expect(events).toEqual(['retag', 'remove hooks', 'up']);
      expect(execute.mock.calls[0][8]).toEqual(expect.objectContaining({ release: expect.any(Function) }));
      expect(fsWorkInFlightCountForTests()).toBe(0);
      await expect(waitForFsWorkOn(fences[0], 20)).resolves.toBe(true);
    });

    it('refuses a fence recorded after the restore\'s early asks before the retag runs, and starts no up', async () => {
      const svc = ComposeService.getInstance(NODE);
      const { execute, fenceAtLastCheck, removed } = stubRestorePreliminaries(svc);
      fenceAtLastCheck();
      const retag = vi.fn(async () => undefined);
      const error = await refusal(svc.recreateServiceFromLocal('app', 'web', undefined, retag));
      expect(isDataRestoreFenceError(error), String(error)).toBe(true);
      expect(retag).not.toHaveBeenCalled();
      expect(removed).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(fsWorkInFlightCountForTests()).toBe(0);
    });

    it('releases the lease, leaves the hooks and starts no up when the retag itself fails', async () => {
      const svc = ComposeService.getInstance(NODE);
      const { execute, removed } = stubRestorePreliminaries(svc);
      const error = await refusal(svc.recreateServiceFromLocal('app', 'web', undefined, async () => { throw new Error('no such image'); }));
      expect(String(error)).toContain('no such image');
      expect(removed).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(fsWorkInFlightCountForTests()).toBe(0);
    });

    it('leaves the hooks when a data restore starts between the pull and the up of a service update', async () => {
      const svc = ComposeService.getInstance(NODE);
      const { execute, removed } = stubRestorePreliminaries(svc);
      const error = await refusal(svc.updateService('app', 'web', false, undefined, async () => { holdFence(); }));
      expect(isDataRestoreFenceError(error), String(error)).toBe(true);
      expect(removed).not.toHaveBeenCalled();
      expect(execute.mock.calls.map((call: unknown[]) => (call[1] as string[]).includes('up'))).toEqual([false]);
      expect(fsWorkInFlightCountForTests()).toBe(0);
    });

    it('removes the hooks of a service update under the lease of its up', async () => {
      const svc = ComposeService.getInstance(NODE);
      const { execute, removed } = stubRestorePreliminaries(svc);
      removed.mockImplementation(async () => {
        holdFence();
        await expect(waitForFsWorkOn(fences[0], 20)).resolves.toBe(false);
      });
      await svc.updateService('app', 'web', false);
      expect(removed).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[1][8]).toEqual(expect.objectContaining({ release: expect.any(Function) }));
      expect(fsWorkInFlightCountForTests()).toBe(0);
    });
  });

  describe('the spawn itself', () => {
    it('releases the lease when the spawn throws, so no later restore waits on it', async () => {
      spawnControl.throwNext = true;
      const error = await refusal(ComposeService.getInstance(NODE).renderConfig('app'));
      expect(String(error)).toContain('ENOMEM');
      expect(fsWorkInFlightCountForTests()).toBe(0);
      holdFence();
      await expect(waitForFsWorkOn(fences[0], 20)).resolves.toBe(true);
    });

    it('does not start a command whose client disconnected while it was being admitted', async () => {
      const svc = ComposeService.getInstance(NODE) as unknown as {
        execute(command: string, args: string[], cwd: string, ws?: unknown, throwOnError?: boolean, env?: unknown, idle?: number, signal?: AbortSignal): Promise<void>;
      };
      const controller = new AbortController();
      const run = svc.execute('docker', ['compose', 'up', '-d'], stackDir, undefined, true, undefined, undefined, controller.signal);
      // The abort lands while the admission is still reading the stack's files.
      controller.abort();
      await expect(run).rejects.toThrow(/OPERATION_ABORTED/);
      expect(spawned).toHaveLength(0);
      expect(fsWorkInFlightCountForTests()).toBe(0);
    });

    it('refuses a stop fenced at its last step with no spawn, and leaves the record of a begun Compose run as it was', async () => {
      const svc = ComposeService.getInstance(NODE);
      const inner = svc as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      vi.spyOn(inner, 'assertStackActionProjectClaimSafe').mockResolvedValue(undefined);
      vi.spyOn(inner, 'supersedeGatesForContainerOp').mockImplementation(async () => { holdFence(); });
      for (const open of [false, true]) {
        fences.length = 0;
        spawned.length = 0;
        composeRun.open = open;
        const error = await refusal(svc.runCommand('app', 'stop'));
        expect(isDataRestoreFenceError(error), String(error)).toBe(true);
        expect(spawned.filter((child) => child.args.includes('stop'))).toHaveLength(0);
        expect(composeRun.open).toBe(open);
      }
      composeRun.open = false;
    });

    it('answers a down --volumes whose volume render is fenced with the fence, not "volumes could not be verified"', async () => {
      holdFence();
      const svc = ComposeService.getInstance(NODE) as unknown as { assertNoRecoveryVolumeRemoval(stack: string): Promise<void> };
      const error = await refusal(svc.assertNoRecoveryVolumeRemoval('app'));
      expect(isDataRestoreFenceError(error), String(error)).toBe(true);
      expect(spawned).toHaveLength(0);
    });

    it('refuses a captured `compose` read and the orphan classification `ps` with no spawn, and passes the fence on', async () => {
      holdFence();
      const svc = ComposeService.getInstance(NODE) as unknown as { captureCompose(args: string[], cwd: string): Promise<string> };
      expect(isDataRestoreFenceError(await refusal(svc.captureCompose(['config', '--images'], stackDir)))).toBe(true);
      const classified = await refusal(DockerController.getInstance(NODE).classifyLegacyOrphansForUpdate('app'));
      expect(isDataRestoreFenceError(classified), String(classified)).toBe(true);
      expect(spawned).toHaveLength(0);
    });
  });

  describe('the up-front override check', () => {
    it('does not refuse for a held override a clear one shadows, and still refuses for a winning name that dangles into the held directory', async () => {
      const fsSvc = FileSystemService.getInstance(NODE);
      // A clear winner; the lower-priority sibling links into the held directory.
      await fsPromises.rm(path.join(stackDir, 'compose.override.yml'));
      await fsPromises.writeFile(path.join(stackDir, 'compose.override.yml'), 'services: {}\n');
      await fsPromises.writeFile(path.join(fenced, 'sibling.yml'), 'services: {}\n');
      await fsPromises.symlink(path.join('data', 'sibling.yml'), path.join(stackDir, 'docker-compose.override.yml'));
      holdFence();
      await expect(fsSvc.refuseIfComposeFenced('app')).resolves.toBeUndefined();
      await expect(ComposeService.getInstance(NODE).renderConfig('app')).resolves.toMatchObject({ code: 0 });
      // Mid-swap: the winning name is now a link whose target the restore moved aside.
      await fsPromises.rm(path.join(stackDir, 'compose.override.yml'));
      await fsPromises.symlink(path.join('data', 'moved-aside.yml'), path.join(stackDir, 'compose.override.yml'));
      const error = await refusal(fsSvc.refuseIfComposeFenced('app'));
      expect(isDataRestoreFenceError(error), String(error)).toBe(true);
    });
  });

  describe('a stack file transaction', () => {
    it('asks every file a backup slot holds when the transaction restores it', async () => {
      // The slot holds an env file the stack no longer lists, and the live
      // name it is restored to links into the held directory.
      const slot = path.join(dataDir, 'backups', String(NODE), 'app');
      await fsPromises.mkdir(slot, { recursive: true });
      await fsPromises.writeFile(path.join(slot, 'old.env'), 'A=1\n');
      await fsPromises.rm(path.join(stackDir, 'compose.override.yml'));
      await fsPromises.symlink(path.join('data', 'old.env'), path.join(stackDir, 'old.env'));
      holdFence();
      const fsSvc = FileSystemService.getInstance(NODE);
      const live = await fsSvc.admitStackFileWork('app');
      live.release();
      const error = await refusal(fsSvc.admitStackFileWork('app', [], [], { backupSlot: true }));
      expect(isDataRestoreFenceError(error), String(error)).toBe(true);
    });

    it('refuses when a recovery point\'s captured layer is held, though the live selection does not name it', async () => {
      const shared = path.join(composeDir, 'shared');
      await fsPromises.mkdir(shared);
      await fsPromises.writeFile(path.join(shared, 'base.yml'), 'services: {}\n');
      // Live: only the stack's own files, none held. Captured: the shared layer.
      await fsPromises.rm(path.join(stackDir, 'compose.override.yml'));
      holdFence(shared);
      const fsSvc = FileSystemService.getInstance(NODE);
      const live = await fsSvc.admitStackFileWork('app');
      live.release();
      const error = await refusal(fsSvc.admitStackFileWork('app', [], [['-f', '../shared/base.yml']]));
      expect(isDataRestoreFenceError(error), String(error)).toBe(true);
    });

    it('refuses a managed file that links into a held directory, and holds a fence recorded later off until it is released', async () => {
      const fsSvc = FileSystemService.getInstance(NODE);
      const lease = await fsSvc.admitStackFileWork('app');
      holdFence();
      await expect(waitForFsWorkOn(fences[0], 20)).resolves.toBe(false);
      lease.release();
      await expect(waitForFsWorkOn(fences[0], 20)).resolves.toBe(true);
      const error = await refusal(fsSvc.admitStackFileWork('app'));
      expect(isDataRestoreFenceError(error), String(error)).toBe(true);
    });
  });
});
