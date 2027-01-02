import { allowingPolicy } from './__helpers__/updatePolicyFixture';

/**
 * Unit tests for ComposeService — subprocess handling, deploy/rollback,
 * registry auth temp dir management, and WebSocket output.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import os from 'os';
import path from 'path';
import type WebSocket from 'ws';
import { runWithDecryptedComposeOutput, WITHHELD_DECRYPTED_COMPOSE_OUTPUT } from '../helpers/decryptedComposeOutput';
import { WITHHELD_DECRYPTED_RENDER_OUTPUT, WITHHELD_DECRYPTED_REQUIRED_ENV_OUTPUT } from '../helpers/decryptedComposeOutput';
import { gitSecretsAreaBase } from '../services/gitops/managedPaths';
import type { KeptEntry } from '../services/keptFiles';

// ── Hoisted mocks ──────────────────────────────────────────────────────

const {
  mockSpawn, composeRun,
  mockGetContainersByStack, mockGetLegacyOrphanContainersByStack, mockRemoveContainers, mockListContainers,
  mockNoEnvTeardownProjectIsSafe,
  mockTeardownProjectClaim,
  mockUpProjectClaim,
  mockRemoveOwnHooks,
  mockListProjectMembers,
  mockRemoveConfirmedContainers,
  mockReadComposeProjectIdentity,
  mockContainerInspect, mockContainerLogs, mockImageInspect,
  mockGetRegistries, mockResolveDockerConfig,
  mockBackupStackFiles, mockRestoreStackFiles, mockKeptFilesNow,
  mockGetComposeFilename, mockGetOverrideFilename, mockEnsureStackOverride,
  mockMkdtempSync, mockWriteFileSync, mockUnlinkSync, mockRmdirSync,
  mockGetGlobalSettings, mockPruneDanglingImages, mockGetBindMounts,
  mockGetStackContent, mockGetEnvContent, mockRefuseIfComposeFenced,
  mockLoadStackBuildServices,
  mockResolveMissingExternalNetworks,
  mockCreateNetwork,
  mockAddNotificationHistory,
  mockIsMeshStackEnabled,
  mockClassifyLegacyOrphansForUpdate,
  mockCaptureCandidate,
  mockMarkAcquired,
  mockHandoff,
  mockMarkReconciling,
  mockMarkImmediateVerified,
  mockInvalidateActiveServiceRecoveries,
  mockSupersedeForContainerOp,
  mockAbandon,
  mockCompensateWithCandidate,
  mockBuildUnifiedHeldImagePredicate,
  mockGetRecovery,
  mockFsStat,
  mockPromisesMkdtemp,
  mockPromisesWriteFile,
  mockPromisesRm,
  mockCleanupDockerAuthTempDir,
  mockCreateDockerAuthTempDir,
  mockRecordRegistryDeliveryEvent,
  mockPreparedSourceFinalize,
  mockAssertComposeInputs,
  mockComposeFileVariable,
  MockComposeExpansionRefusal,
} = vi.hoisted(() => {
  const mockCleanupDockerAuthTempDir = vi.fn();
  class MockComposeExpansionRefusal extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'ComposeExpansionRefusal';
    }
  }
  return {
  mockComposeFileVariable: vi.fn<(opts: unknown) => Promise<{ files: string; separator: string } | null>>().mockResolvedValue(null),
  mockAssertComposeInputs: vi.fn<(opts: unknown) => Promise<void>>().mockResolvedValue(undefined),
  MockComposeExpansionRefusal,
  mockSpawn: vi.fn(),
  /** The stored record that a Compose run on the stack has begun. */
  composeRun: { open: false },
  mockGetContainersByStack: vi.fn().mockResolvedValue([]),
  mockNoEnvTeardownProjectIsSafe: vi.fn().mockResolvedValue({ safe: true }),
  mockTeardownProjectClaim: vi.fn().mockResolvedValue({ safe: true }),
  mockUpProjectClaim: vi.fn().mockResolvedValue({ safe: true }),
  mockRemoveOwnHooks: vi.fn().mockResolvedValue(undefined),
  mockListProjectMembers: vi.fn(),
  mockRemoveConfirmedContainers: vi.fn().mockResolvedValue(undefined),
  mockReadComposeProjectIdentity: vi.fn().mockResolvedValue({ project: 'my-stack', unknown: false }),
  mockGetLegacyOrphanContainersByStack: vi.fn().mockResolvedValue([]),
  mockRemoveContainers: vi.fn().mockResolvedValue([]),
  mockListContainers: vi.fn().mockResolvedValue([]),
  mockContainerInspect: vi.fn().mockResolvedValue({ State: { ExitCode: 0 } }),
  mockImageInspect: vi.fn(),
  mockContainerLogs: vi.fn().mockResolvedValue(Buffer.from('')),
  mockGetRegistries: vi.fn().mockReturnValue([]),
  mockResolveDockerConfig: vi.fn().mockResolvedValue({ config: { auths: {} }, warnings: [] }),
  mockBackupStackFiles: vi.fn().mockResolvedValue(undefined),
  mockRestoreStackFiles: vi.fn().mockResolvedValue(undefined),
  mockKeptFilesNow: vi.fn(async (_stack: string, entries: ReadonlyArray<{ place: string; inStack?: string }>) => (
    entries.map((entry) => ({ entry, path: entry.inStack ?? entry.place }))
  )),
  mockGetComposeFilename: vi.fn().mockResolvedValue('compose.yaml'),
  mockGetOverrideFilename: vi.fn().mockResolvedValue(null),
  mockEnsureStackOverride: vi.fn().mockResolvedValue(null),
  mockMkdtempSync: vi.fn().mockReturnValue('/tmp/sencho-docker-test'),
  mockWriteFileSync: vi.fn(),
  mockUnlinkSync: vi.fn(),
  mockRmdirSync: vi.fn(),
  mockGetGlobalSettings: vi.fn().mockReturnValue({}),
  mockPruneDanglingImages: vi.fn().mockResolvedValue({ reclaimedBytes: 0 }),
  mockGetBindMounts: vi.fn().mockResolvedValue(null),
  mockGetStackContent: vi.fn().mockResolvedValue(''),
  mockGetEnvContent: vi.fn().mockResolvedValue(''),
  mockRefuseIfComposeFenced: vi.fn().mockResolvedValue(undefined),
  mockLoadStackBuildServices: vi.fn().mockResolvedValue([]),
  mockResolveMissingExternalNetworks: vi.fn().mockResolvedValue({
    status: 'ok',
    autoCreateEnabled: false,
    stackName: 'my-stack',
    networks: [],
    declaredExternalCount: 0,
  }),
  mockCreateNetwork: vi.fn().mockResolvedValue({ id: 'net-1' }),
  mockAddNotificationHistory: vi.fn(),
  mockIsMeshStackEnabled: vi.fn().mockReturnValue(false),
  mockClassifyLegacyOrphansForUpdate: vi.fn().mockResolvedValue({ status: 'none' }),
  mockCaptureCandidate: vi.fn().mockResolvedValue({
    id: 'recovery-1',
    node_id: 1,
    stack_name: 'my-stack',
    status: 'candidate',
    phase: 'captured',
    override_path: '/test/compose/my-stack/.sencho-recovery-abc.yml',
  }),
  mockMarkAcquired: vi.fn().mockReturnValue(true),
  mockHandoff: vi.fn().mockReturnValue(true),
  mockMarkReconciling: vi.fn().mockReturnValue(true),
  mockMarkImmediateVerified: vi.fn().mockReturnValue(true),
  mockInvalidateActiveServiceRecoveries: vi.fn().mockReturnValue(0),
  mockSupersedeForContainerOp: vi.fn().mockReturnValue(0),
  mockAbandon: vi.fn().mockResolvedValue(true),
  mockCompensateWithCandidate: vi.fn().mockResolvedValue(true),
  mockBuildUnifiedHeldImagePredicate: vi.fn().mockReturnValue(() => false),
  mockGetRecovery: vi.fn().mockReturnValue(undefined),
  mockFsStat: vi.fn().mockResolvedValue({ isDirectory: () => true }),
  mockPromisesMkdtemp: vi.fn<(prefix: string) => Promise<string>>().mockResolvedValue('/tmp/sencho-digest-pins-XXXX'),
  mockPromisesWriteFile: vi.fn<(path: string, data: string | Buffer, opts?: unknown) => Promise<void>>().mockResolvedValue(undefined),
  mockPromisesRm: vi.fn<(path: string, opts?: unknown) => Promise<void>>().mockResolvedValue(undefined),
  mockCleanupDockerAuthTempDir,
  mockCreateDockerAuthTempDir: vi.fn(() => ({
    dirPath: '/tmp/sencho-docker-test',
    kind: 'local' as const,
    cleanup: mockCleanupDockerAuthTempDir,
  })),
  mockRecordRegistryDeliveryEvent: vi.fn(),
  mockPreparedSourceFinalize: vi.fn(),
  };
});

vi.mock('../helpers/dockerAuthTempDir', () => ({
  createDockerAuthTempDir: mockCreateDockerAuthTempDir,
}));

vi.mock('../helpers/registryDeliveryEvidence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../helpers/registryDeliveryEvidence')>();
  return {
    ...actual,
    recordRegistryDeliveryEvent: (...args: unknown[]) => mockRecordRegistryDeliveryEvent(...args),
  };
});

vi.mock('../services/preparedSourceStore', () => ({
  PreparedSourceStore: {
    getInstance: () => ({
      finalize: (...args: unknown[]) => mockPreparedSourceFinalize(...args),
    }),
  },
}));

vi.mock('child_process', () => ({ spawn: mockSpawn, execFile: vi.fn() }));

vi.mock('fs', () => ({
  default: {
    existsSync: () => false,
    mkdtempSync: (...args: unknown[]) => mockMkdtempSync(...args),
    writeFileSync: (...args: unknown[]) => mockWriteFileSync(...args),
    unlinkSync: (...args: unknown[]) => mockUnlinkSync(...args),
    rmdirSync: (...args: unknown[]) => mockRmdirSync(...args),
    promises: {
      stat: (...args: unknown[]) => mockFsStat(...args),
      readFile: async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }); },
      mkdtemp: (prefix: string) => mockPromisesMkdtemp(prefix),
      writeFile: (path: string, data: string | Buffer, opts?: unknown) => mockPromisesWriteFile(path, data, opts),
      rm: (path: string, opts?: unknown) => mockPromisesRm(path, opts),
    },
  },
  existsSync: () => false,
  mkdtempSync: (...args: unknown[]) => mockMkdtempSync(...args),
  writeFileSync: (...args: unknown[]) => mockWriteFileSync(...args),
  unlinkSync: (...args: unknown[]) => mockUnlinkSync(...args),
  rmdirSync: (...args: unknown[]) => mockRmdirSync(...args),
  promises: {
    stat: (...args: unknown[]) => mockFsStat(...args),
    readFile: async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }); },
    mkdtemp: (prefix: string) => mockPromisesMkdtemp(prefix),
    writeFile: (path: string, data: string | Buffer, opts?: unknown) => mockPromisesWriteFile(path, data, opts),
    rm: (path: string, opts?: unknown) => mockPromisesRm(path, opts),
  },
}));

const { mockEvaluateDockerEndpointGuard } = vi.hoisted(() => ({
  mockEvaluateDockerEndpointGuard: vi.fn(),
}));

vi.mock('../helpers/dockerEndpointGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../helpers/dockerEndpointGuard')>()),
  evaluateDockerEndpointGuard: mockEvaluateDockerEndpointGuard,
}));

vi.mock('../services/NodeRegistry', () => ({
  NodeRegistry: {
    getInstance: () => ({
      getDefaultNodeId: () => 1,
      getComposeDir: () => '/test/compose',
    }),
  },
}));

vi.mock('../services/DockerController', () => ({
  default: {
    getInstance: () => ({
      getContainersByStack: mockGetContainersByStack,
      noEnvTeardownProjectIsSafe: mockNoEnvTeardownProjectIsSafe,
      teardownProjectClaim: mockTeardownProjectClaim,
      upProjectClaim: mockUpProjectClaim,
      removeOwnHooks: mockRemoveOwnHooks,
      recordStackComposeFile: vi.fn(),
      removeConfirmedContainers: mockRemoveConfirmedContainers,
      listProjectMembers: mockListProjectMembers,
      getLegacyOrphanContainersByStack: mockGetLegacyOrphanContainersByStack,
      classifyLegacyOrphansForUpdate: mockClassifyLegacyOrphansForUpdate,
      removeContainers: mockRemoveContainers,
      pruneDanglingImages: mockPruneDanglingImages,
      createNetwork: mockCreateNetwork,
      getDocker: () => ({
        listContainers: mockListContainers,
        // The volume-removing down reads the node's secret-labelled volumes; none here.
        listVolumes: async () => ({ Volumes: [], Warnings: [] }),
        getContainer: () => ({
          inspect: mockContainerInspect,
          logs: mockContainerLogs,
        }),
        getImage: () => ({ inspect: mockImageInspect }),
      }),
    }),
  },
}));

vi.mock('../services/composeIdentity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/composeIdentity')>()),
  readComposeProjectIdentity: (...args: unknown[]) => mockReadComposeProjectIdentity(...args),
}));

vi.mock('../services/DatabaseService', () => ({
  DatabaseService: {
    getInstance: () => ({
      getRegistries: mockGetRegistries,
      getGlobalSettings: mockGetGlobalSettings,
      getGitSource: () => undefined,
      getStackProjectEnvFiles: () => [],
      addNotificationHistory: mockAddNotificationHistory,
      isMeshStackEnabled: (...args: unknown[]) => mockIsMeshStackEnabled(...args),
      getDb: () => ({
        prepare: () => ({ get: () => undefined, all: () => [], run: () => undefined }),
      }),
      openComposeRun: () => { const wasOpen = composeRun.open; composeRun.open = true; return wasOpen; },
      closeComposeRun: () => { composeRun.open = false; },
      getStackVersion: () => null,
    }),
  },
}));

vi.mock('../services/RegistryService', () => ({
  RegistryService: {
    getInstance: () => ({
      resolveDockerConfig: mockResolveDockerConfig,
    }),
  },
}));

vi.mock('../services/FileSystemService', () => ({
  FileSystemService: {
    getInstance: () => ({
      backupStackFiles: mockBackupStackFiles,
      restoreStackFiles: mockRestoreStackFiles,
      keptFilesNow: mockKeptFilesNow,
      getComposeFilename: mockGetComposeFilename,
      getOverrideFilename: mockGetOverrideFilename,
      getStackContent: mockGetStackContent,
      getEnvContent: mockGetEnvContent,
      refuseIfComposeFenced: mockRefuseIfComposeFenced,
    }),
  },
}));

vi.mock('../services/LogFormatter', () => ({
  LogFormatter: { process: (line: string) => line },
}));

// runCommand and the deploy/update paths route through authoredComposeArgs, which
// resolves the (optional) mesh override. The hoisted mock defaults to "no override"
// so a single-file stack yields plain `docker compose <action>` args deterministically;
// individual tests set a path to exercise the mesh-injection branch.
vi.mock('../services/MeshService', () => ({
  MeshService: {
    getInstance: () => ({ ensureStackOverride: mockEnsureStackOverride }),
  },
}));

vi.mock('../services/recoveryHeldImages', () => ({
  buildUnifiedHeldImagePredicate: mockBuildUnifiedHeldImagePredicate,
}));

// The alias-expansion guard reads the real stack directory, which this suite
// does not create; the helper's own tests cover that read. Here the mock is used
// to prove the call sites run it before spawning, and what they do when it
// refuses.
vi.mock('../helpers/composeExpansionGuard', () => ({
  assertComposeInputsWithinExpansionLimits: mockAssertComposeInputs,
  composeFileVariable: mockComposeFileVariable,
  ComposeExpansionRefusal: MockComposeExpansionRefusal,
}));

vi.mock('../services/StackUpdateRecoveryService', () => ({
  StackUpdateRecoveryService: {
    getInstance: () => ({
      captureCandidate: mockCaptureCandidate,
      markAcquired: mockMarkAcquired,
      handoff: mockHandoff,
      markReconciling: mockMarkReconciling,
      markImmediateVerified: mockMarkImmediateVerified,
      abandon: mockAbandon,
      compensateWithCandidate: mockCompensateWithCandidate,
      get: mockGetRecovery,
      linkGateOrRetain: vi.fn(),
    }),
  },
}));


vi.mock('../services/HealthGateService', () => ({
  HealthGateService: {
    getInstance: () => ({
      supersedeForContainerOp: mockSupersedeForContainerOp,
    }),
  },
}));

vi.mock('../services/ServiceUpdateRecoveryService', () => ({
  ServiceUpdateRecoveryService: {
    getInstance: () => ({
      invalidateActiveForStack: mockInvalidateActiveServiceRecoveries,
    }),
  },
}));

vi.mock('../services/SelfIdentityService', () => ({
  default: {
    getInstance: () => ({
      getBindMounts: mockGetBindMounts,
      isRecoveryVolume: (name: string) => name === 'registered-repository-volume',
    }),
  },
}));

vi.mock('../services/ImageUpdateService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/ImageUpdateService')>()),
  loadStackBuildServices: (...args: unknown[]) => mockLoadStackBuildServices(...args),
}));

vi.mock('../services/network/resolveMissingExternalNetworks', () => ({
  resolveMissingExternalNetworks: (...args: unknown[]) => mockResolveMissingExternalNetworks(...args),
}));

import { ComposeDownFailedError, ComposeService, getComposeRollbackInfo, type GitOpsDeployHandle } from '../services/ComposeService';
import type { RollbackInvocationRecord } from '../types/rollbackGeneration';
import { DriftLedgerService } from '../services/DriftLedgerService';

const originalComposeTimeout = process.env.SENCHO_COMPOSE_COMMAND_TIMEOUT_MS;
const originalStallTimeout = process.env.SENCHO_COMPOSE_STALL_TIMEOUT_MS;
const originalSenchoMode = process.env.SENCHO_MODE;

/** Creates an EventEmitter that mimics a child_process spawn result */
function createMockProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
    killed: boolean;
  };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kill = vi.fn(() => {
    proc.killed = true;
    return true;
  });
  return proc;
}

/**
 * runCommand now awaits the authored compose args (mesh override resolution) before
 * spawning, so the child is created one microtask after the call. Tests that drive
 * the mock child's events must wait for the spawn first, or the event fires before
 * any listener is attached.
 */
async function waitForSpawn() {
  await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
}

/** Sets up mockSpawn to auto-close with exit code 0 on next tick */
function setupAutoCloseSpawn(exitCode = 0) {
  mockSpawn.mockImplementation(() => {
    const proc = createMockProcess();
    // Emit close asynchronously (next microtask)
    Promise.resolve().then(() => proc.emit('close', exitCode));
    return proc;
  });
}

type MockWebSocket = EventEmitter & {
  readyState: number;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  OPEN: number;
} & WebSocket;

function createMockWs(): MockWebSocket {
  const ws = new EventEmitter() as MockWebSocket;
  Object.assign(ws, {
    readyState: 1,
    send: vi.fn(),
    close: vi.fn(),
    OPEN: 1,
  });
  return ws;
}

beforeEach(() => {
  vi.clearAllMocks();
  composeRun.open = false;
  // The secret volume guard is covered in secret-volume-deploy-guard.test.ts;
  // here it passes, as the mocked endpoint guard does.
  vi.spyOn(ComposeService.prototype, 'evaluateSecretVolumeUse').mockResolvedValue(null);
  vi.spyOn(ComposeService.prototype, 'evaluateHookVolumeCleanup').mockResolvedValue(null);
  // clearAllMocks() clears call records but not implementations, so a mockResolvedValue
  // set by one test persists into the next. Re-assert the safe "no mesh override, no user
  // override, base = compose.yaml" baseline here so a stray override from an earlier test
  // cannot leak forward and add phantom -f flags.
  mockGetComposeFilename.mockResolvedValue('compose.yaml');
  mockGetOverrideFilename.mockResolvedValue(null);
  mockEnsureStackOverride.mockResolvedValue(null);
  mockRefuseIfComposeFenced.mockResolvedValue(undefined);
  mockIsMeshStackEnabled.mockReturnValue(false);
  mockGetRegistries.mockReturnValue([]);
  mockResolveDockerConfig.mockResolvedValue({ config: { auths: {} }, warnings: [] });
  mockGetBindMounts.mockResolvedValue(null);
  mockEvaluateDockerEndpointGuard.mockResolvedValue(null);
  mockReadComposeProjectIdentity.mockResolvedValue({ project: 'my-stack', unknown: false });
  mockUpProjectClaim.mockResolvedValue({ safe: true });
  mockRemoveOwnHooks.mockReset().mockResolvedValue(undefined);
  mockListProjectMembers.mockResolvedValue([]);
  mockTeardownProjectClaim.mockResolvedValue({ safe: true });
  mockLoadStackBuildServices.mockResolvedValue([]);
  mockAssertComposeInputs.mockResolvedValue(undefined);
  mockComposeFileVariable.mockResolvedValue(null);
  mockResolveMissingExternalNetworks.mockResolvedValue({
    status: 'ok',
    autoCreateEnabled: false,
    stackName: 'my-stack',
    networks: [],
    declaredExternalCount: 0,
  });
  mockCreateNetwork.mockResolvedValue({ id: 'net-1' });
  mockClassifyLegacyOrphansForUpdate.mockResolvedValue({ status: 'none' });
  mockCaptureCandidate.mockResolvedValue({
    id: 'recovery-1',
    node_id: 1,
    stack_name: 'my-stack',
    status: 'candidate',
    phase: 'captured',
    override_path: '/test/compose/my-stack/.sencho-recovery-abc.yml',
  });
  mockMarkAcquired.mockReturnValue(true);
  mockHandoff.mockReturnValue(true);
  mockMarkReconciling.mockReturnValue(true);
  mockMarkImmediateVerified.mockReturnValue(true);
  mockAbandon.mockResolvedValue(true);
  mockIsMeshStackEnabled.mockReturnValue(false);
  mockCompensateWithCandidate.mockResolvedValue(true);
  mockBuildUnifiedHeldImagePredicate.mockReturnValue(() => false);
  mockFsStat.mockResolvedValue({ isDirectory: () => true });
  mockPromisesMkdtemp.mockResolvedValue('/tmp/sencho-digest-pins-XXXX');
  mockPromisesWriteFile.mockResolvedValue(undefined);
  mockPromisesRm.mockResolvedValue(undefined);
  delete process.env.SENCHO_MODE;
  // The Compose version notice probes the running version before `up`. Reads as
  // unavailable by default so no test spawns an extra `compose version`; the
  // notice tests below set the version explicitly.
  vi.spyOn(ComposeService.prototype, 'composeVersion').mockResolvedValue(null);
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  if (originalComposeTimeout === undefined) {
    delete process.env.SENCHO_COMPOSE_COMMAND_TIMEOUT_MS;
  } else {
    process.env.SENCHO_COMPOSE_COMMAND_TIMEOUT_MS = originalComposeTimeout;
  }
  if (originalStallTimeout === undefined) {
    delete process.env.SENCHO_COMPOSE_STALL_TIMEOUT_MS;
  } else {
    process.env.SENCHO_COMPOSE_STALL_TIMEOUT_MS = originalStallTimeout;
  }
  if (originalSenchoMode === undefined) {
    delete process.env.SENCHO_MODE;
  } else {
    process.env.SENCHO_MODE = originalSenchoMode;
  }
});

// ── Docker endpoint guard wiring ───────────────────────────────────────

describe('ComposeService - Docker endpoint guard', () => {
  const refusal = {
    reason: 'provider' as const,
    service: 'socket-proxy',
    message: 'Service "socket-proxy" carries the Docker connection Sencho is using.',
  };

  it.each(['stop', 'restart', 'down'] as const)('refuses runCommand %s before spawning compose', async (action) => {
    mockEvaluateDockerEndpointGuard.mockResolvedValue(refusal);

    await expect(ComposeService.getInstance(1).runCommand('my-stack', action)).rejects.toMatchObject({
      name: 'DockerEndpointProtectedError',
      code: 'docker_endpoint_protected',
      reason: 'provider',
    });

    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('classifies restart separately from stop, so restarting Sencho stays allowed', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    const svc = ComposeService.getInstance(1);

    const restart = svc.runCommand('my-stack', 'restart');
    await waitForSpawn();
    proc.emit('close', 0);
    await restart;
    const stop = svc.runCommand('my-stack', 'stop');
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
    proc.emit('close', 0);
    await stop;

    const kinds = mockEvaluateDockerEndpointGuard.mock.calls.map(call => call[0].mutation.kind);
    expect(kinds).toEqual(['restart', 'stop']);
  });

  it('does not consult the guard for start', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = ComposeService.getInstance(1).runCommand('my-stack', 'start');
    await waitForSpawn();
    proc.emit('close', 0);
    await promise;

    expect(mockEvaluateDockerEndpointGuard).not.toHaveBeenCalled();
  });

  it('refuses runDown, downStack, and a service-scoped update for the protected service', async () => {
    mockEvaluateDockerEndpointGuard.mockResolvedValue(refusal);
    const svc = ComposeService.getInstance(1);

    await expect(svc.runDown('my-stack')).rejects.toMatchObject({ code: 'docker_endpoint_protected' });
    // downStack swallows teardown failures; a refusal is not one of them.
    await expect(svc.downStack('my-stack')).rejects.toMatchObject({ code: 'docker_endpoint_protected' });
    await expect(svc.updateService('my-stack', 'socket-proxy', false)).rejects.toMatchObject({ code: 'docker_endpoint_protected' });
    await expect(svc.recreateServiceFromLocal('my-stack', 'socket-proxy')).rejects.toMatchObject({ code: 'docker_endpoint_protected' });

    const mutations = mockEvaluateDockerEndpointGuard.mock.calls.map(call => call[0].mutation);
    expect(mutations).toEqual([
      { kind: 'stop' },
      { kind: 'stop' },
      { kind: 'service', service: 'socket-proxy' },
      { kind: 'service', service: 'socket-proxy' },
    ]);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('refuses deployStack and updateStack before any compose work starts', async () => {
    mockEvaluateDockerEndpointGuard.mockResolvedValue(refusal);
    const svc = ComposeService.getInstance(1);

    await expect(svc.deployStack('my-stack')).rejects.toMatchObject({ code: 'docker_endpoint_protected' });
    await expect(svc.updateStack('my-stack')).rejects.toMatchObject({ code: 'docker_endpoint_protected' });

    const kinds = mockEvaluateDockerEndpointGuard.mock.calls.map(call => call[0].mutation.kind);
    expect(kinds).toEqual(['up', 'update']);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('refuses a recovery up, which pins every service to its rollback tag, as an update of the stack', async () => {
    mockEvaluateDockerEndpointGuard.mockResolvedValue(refusal);

    await expect(
      ComposeService.getInstance(1).composeUpWithRecoveryOverride('my-stack', '/tmp/override.yml'),
    ).rejects.toMatchObject({ code: 'docker_endpoint_protected' });

    expect(mockEvaluateDockerEndpointGuard.mock.calls.map(call => call[0].mutation)).toEqual([{ kind: 'update' }]);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('names the services a digest-pin overlay rewrites, which the config hash cannot see', async () => {
    mockEvaluateDockerEndpointGuard.mockResolvedValue(refusal);
    const pin = `socket-proxy@sha256:${'a'.repeat(64)}`;

    await expect(
      ComposeService.getInstance(1).deployStack('my-stack', undefined, false, { source: 'blueprint', actor: 'system:blueprint', digestPins: { 'socket-proxy': pin } }),
    ).rejects.toMatchObject({ code: 'docker_endpoint_protected' });

    expect(mockEvaluateDockerEndpointGuard.mock.calls[0][0].mutation).toEqual({ kind: 'up', pinnedServices: ['socket-proxy'] });
  });

  it('computes the hash against the overlay directory a GitOps deploy runs, not the live stack', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    mockEvaluateDockerEndpointGuard.mockImplementation(async (input: { probes: { configHash(s: string): Promise<string | null> } }) => {
      await input.probes.configHash('socket-proxy');
      return null;
    });

    const check = ComposeService.getInstance(1).evaluateDockerEndpoint('my-stack', { kind: 'up' }, '/tmp/overlay-dir');
    await waitForSpawn();
    proc.emit('close', 0);
    await check;

    expect(mockSpawn).toHaveBeenCalledWith('docker', expect.any(Array), expect.objectContaining({ cwd: '/tmp/overlay-dir' }));
  });

  it('hands the guard the overlay a Git deploy runs, so the hash is computed against it', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    mockEvaluateDockerEndpointGuard.mockImplementation(async (input: { probes: { configHash(s: string): Promise<string | null> } }) => {
      await input.probes.configHash('socket-proxy');
      return { reason: 'provider', service: 'socket-proxy', message: 'refused' };
    });

    const deploy = ComposeService.getInstance(1).deployStack('my-stack', undefined, false, { source: 'git_apply', overlayDir: '/tmp/ov-guard' });
    const settled = expect(deploy).rejects.toMatchObject({ code: 'docker_endpoint_protected' });
    await waitForSpawn();
    proc.emit('close', 0);
    await settled;

    expect(mockSpawn).toHaveBeenCalledWith('docker', expect.any(Array), expect.objectContaining({ cwd: '/tmp/ov-guard' }));
  });

  it('looks up the local image id for the guard, and reports an uninspectable image as unknown', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const seen: unknown[] = [];
    mockEvaluateDockerEndpointGuard.mockImplementation(async (input: { probes: { localImage(ref: string): Promise<unknown> } }) => {
      mockImageInspect.mockResolvedValueOnce({ Id: 'sha256:abc' });
      seen.push(await input.probes.localImage('proxy:latest'));
      mockImageInspect.mockRejectedValueOnce(new Error('no such image'));
      seen.push(await input.probes.localImage('proxy:latest'));
      return null;
    });

    await ComposeService.getInstance(1).evaluateDockerEndpoint('my-stack', { kind: 'up' });

    expect(seen).toEqual([{ state: 'id', id: 'sha256:abc' }, { state: 'unknown' }]);
  });

  it('hands the guard the Compose version that would run the deploy, so a container from another version is not called unchanged', async () => {
    vi.mocked(ComposeService.prototype.composeVersion).mockRestore();
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    let version: string | null = null;
    mockEvaluateDockerEndpointGuard.mockImplementation(async (input: { probes: { composeVersion(): Promise<string | null> } }) => {
      version = await input.probes.composeVersion();
      return null;
    });

    const check = ComposeService.getInstance(1).evaluateDockerEndpoint('my-stack', { kind: 'up' });
    await waitForSpawn();
    proc.stdout.emit('data', Buffer.from('5.8.1\n'));
    proc.emit('close', 0);
    await check;

    expect(mockSpawn).toHaveBeenCalledWith('docker', ['compose', 'version', '--short'], expect.anything());
    expect(version).toBe('5.8.1');
  });

  it('reports an unreadable Compose version as null rather than throwing', async () => {
    vi.mocked(ComposeService.prototype.composeVersion).mockRestore();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    let version: string | null = 'unset';
    mockEvaluateDockerEndpointGuard.mockImplementation(async (input: { probes: { composeVersion(): Promise<string | null> } }) => {
      version = await input.probes.composeVersion();
      return null;
    });

    const check = ComposeService.getInstance(1).evaluateDockerEndpoint('my-stack', { kind: 'up' });
    await waitForSpawn();
    proc.stderr.emit('data', Buffer.from('docker: unknown command'));
    proc.emit('close', 1);
    await check;

    expect(version).toBeNull();
  });

  it('gives up on a hung Compose version probe instead of blocking the deploy', async () => {
    vi.mocked(ComposeService.prototype.composeVersion).mockRestore();
    vi.useFakeTimers();
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);
      let version: string | null = 'unset';
      mockEvaluateDockerEndpointGuard.mockImplementation(async (input: { probes: { composeVersion(): Promise<string | null> } }) => {
        const pending = input.probes.composeVersion();
        await vi.advanceTimersByTimeAsync(5_000);
        version = await pending;
        return null;
      });

      await ComposeService.getInstance(1).evaluateDockerEndpoint('my-stack', { kind: 'up' });

      expect(proc.kill).toHaveBeenCalled();
      expect(version).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands the guard the rendered Compose config, so a label set only in the file is seen', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    let rendered: string | null = null;
    mockEvaluateDockerEndpointGuard.mockImplementation(async (input: { probes: { renderConfig(): Promise<string | null> } }) => {
      rendered = await input.probes.renderConfig();
      return null;
    });

    const check = ComposeService.getInstance(1).evaluateDockerEndpoint('my-stack', { kind: 'stop' });
    await waitForSpawn();
    proc.stdout.emit('data', Buffer.from(JSON.stringify({ name: 'my-stack', services: { proxy: { labels: { 'io.sencho.infrastructure': 'true' } } } })));
    proc.emit('close', 0);
    await check;

    expect(mockSpawn).toHaveBeenCalledWith('docker', expect.arrayContaining(['compose', 'config', '--format', 'json']), expect.anything());
    expect(rendered).toContain('io.sencho.infrastructure');
  });

  it('tells the guard why the Compose config could not be rendered, so a failed render is a refusal and not an empty model', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    let failure: unknown = null;
    mockEvaluateDockerEndpointGuard.mockImplementation(async (input: { probes: { renderConfig(): Promise<string | null> } }) => {
      failure = await input.probes.renderConfig().catch((error: unknown) => error);
      return null;
    });

    const check = ComposeService.getInstance(1).evaluateDockerEndpoint('my-stack', { kind: 'up' });
    await waitForSpawn();
    proc.stderr.emit('data', Buffer.from('services.web.image must be a string\nsecond line'));
    proc.emit('close', 1);
    await check;

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('services.web.image must be a string');
  });

  it('says a render timed out, and withholds Compose\'s diagnostics for an overlay render', async () => {
    const service = ComposeService.getInstance(1);
    const render = vi.spyOn(service, 'renderConfig');
    let failure: unknown = null;
    mockEvaluateDockerEndpointGuard.mockImplementation(async (input: { probes: { renderConfig(): Promise<string | null> } }) => {
      failure = await input.probes.renderConfig().catch((error: unknown) => error);
      return null;
    });

    render.mockResolvedValueOnce({ rendered: null, stderr: '', code: null, timedOut: true });
    await service.evaluateDockerEndpoint('my-stack', { kind: 'up' });
    expect((failure as Error).message).toBe('docker compose config timed out');

    render.mockResolvedValueOnce({ rendered: null, stderr: 'secret=hunter2 is invalid', code: 1, timedOut: false, withheld: true });
    await service.evaluateDockerEndpoint('my-stack', { kind: 'up' });
    expect((failure as Error).message).toContain('diagnostics are withheld');
    expect((failure as Error).message).not.toContain('hunter2');
    render.mockRestore();
  });

  it('names the error in the render failure, not a warning Compose printed before it', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    let failure: unknown = null;
    mockEvaluateDockerEndpointGuard.mockImplementation(async (input: { probes: { renderConfig(): Promise<string | null> } }) => {
      failure = await input.probes.renderConfig().catch((error: unknown) => error);
      return null;
    });

    const check = ComposeService.getInstance(1).evaluateDockerEndpoint('my-stack', { kind: 'up' });
    await waitForSpawn();
    proc.stderr.emit('data', Buffer.from('time="2026-10-26T00:00:00Z" level=warning msg="The \\"FOO\\" variable is not set"\nWARN[0000] version is obsolete\nrequired variable BAR is missing a value: set BAR'));
    proc.emit('close', 1);
    await check;

    expect((failure as Error).message).toBe('required variable BAR is missing a value: set BAR');
  });

  it('turns a guard check that cannot run into a refusal, never a pass', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockEvaluateDockerEndpointGuard.mockRejectedValue(new Error('node lookup failed'));

    await expect(ComposeService.getInstance(1).runCommand('my-stack', 'stop')).rejects.toMatchObject({
      name: 'DockerEndpointProtectedError',
      reason: 'unresolved',
    });
    await expect(ComposeService.getInstance(1).runCommand('my-stack', 'stop')).rejects.toThrow(/node lookup failed/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('computes the config hash with the authored invocation and parses `service hash` output', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    let hash: string | null = null;
    mockEvaluateDockerEndpointGuard.mockImplementation(async (input: { probes: { configHash(s: string): Promise<string | null> } }) => {
      hash = await input.probes.configHash('socket-proxy');
      return null;
    });

    const svc = ComposeService.getInstance(1);
    const check = svc.evaluateDockerEndpoint('my-stack', { kind: 'up' });
    await waitForSpawn();
    proc.stdout.emit('data', Buffer.from('socket-proxy 4f9a1c\n'));
    proc.emit('close', 0);
    await check;

    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', 'config', '--hash=socket-proxy'],
      expect.objectContaining({ cwd: expect.stringContaining('my-stack') }),
    );
    expect(hash).toBe('4f9a1c');
  });

  it('reports an unavailable hash as null rather than throwing', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    let hash: string | null = 'unset';
    mockEvaluateDockerEndpointGuard.mockImplementation(async (input: { probes: { configHash(s: string): Promise<string | null> } }) => {
      hash = await input.probes.configHash('socket-proxy');
      return null;
    });

    const check = ComposeService.getInstance(1).evaluateDockerEndpoint('my-stack', { kind: 'up' });
    await waitForSpawn();
    proc.stderr.emit('data', Buffer.from('invalid compose project'));
    proc.emit('close', 1);
    await check;

    expect(hash).toBeNull();
  });

  it.each([undefined, '/data/git-secrets/overlay'])('logs what Compose says of a failed hash unless it read a decrypt overlay: %s', async (overlayDir) => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockEvaluateDockerEndpointGuard.mockImplementation(async (input: { probes: { configHash(s: string): Promise<string | null> } }) => {
      await input.probes.configHash('socket-proxy');
      return null;
    });
    try {
      const check = ComposeService.getInstance(1).evaluateDockerEndpoint('my-stack', { kind: 'up' }, overlayDir);
      await waitForSpawn();
      proc.stderr.emit('data', Buffer.from('invalid compose project'));
      proc.emit('close', 1);
      await check;
      expect(JSON.stringify(warn.mock.calls).includes('invalid compose project')).toBe(overlayDir === undefined);
    } finally {
      warn.mockRestore();
    }
  });
});

// ── runCommand ─────────────────────────────────────────────────────────

describe('ComposeService - runCommand', () => {
  it('spawns docker compose with the correct action', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const svc = ComposeService.getInstance(1);
    const promise = svc.runCommand('my-stack', 'restart');
    await waitForSpawn();
    proc.emit('close', 0);
    await promise;

    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', 'restart'],
      expect.objectContaining({ cwd: expect.stringContaining('my-stack') })
    );
  });

  it.each(['start', 'restart'] as const)('does not %s a stack whose files select containers that a rollback kept', async (action) => {
    const kept = { Id: 'abcdef0123456789', Names: ['/secret-web-1-replaced-abcdef012345'], State: 'exited' };
    mockGetContainersByStack.mockResolvedValueOnce([kept]);
    const error = await ComposeService.getInstance(1).runCommand('my-stack', action).catch((reason: Error) => reason);
    expect(error).toMatchObject({ message: expect.stringContaining('(container ids: abcdef012345). Deploy the stack instead. ') });
    // A deploy removes the containers of another project that hold a name it looks for, and leaves the rest.
    expect(String(error)).toContain('that can remove some or all of its containers, and leaves the others running. Its volumes are kept. ');
    expect(String(error)).toMatch(/To be sure that none keep running, stop them on the host first\.$/);
    expect(String(error)).not.toContain('secret');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('resolves on exit code 0', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const svc = ComposeService.getInstance(1);
    const promise = svc.runCommand('my-stack', 'start');
    await waitForSpawn();
    proc.emit('close', 0);

    await expect(promise).resolves.toBeUndefined();
  });

  it('rejects on non-zero exit code', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const svc = ComposeService.getInstance(1);
    const promise = svc.runCommand('my-stack', 'stop');
    await waitForSpawn();
    proc.stderr.emit('data', Buffer.from('service not found'));
    proc.emit('close', 1);

    await expect(promise).rejects.toThrow('service not found');
  });

  it('redacts secrets from command failure errors', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const svc = ComposeService.getInstance(1);
    const promise = svc.runCommand('my-stack', 'stop');
    await waitForSpawn();
    proc.stderr.emit('data', Buffer.from('token=abc123SECRET password=hunter2 Authorization: Bearer abc.def.ghi'));
    proc.emit('close', 1);

    await expect(promise).rejects.toThrow('token=[redacted]');
    await expect(promise).rejects.toThrow('password=[redacted]');
    await expect(promise).rejects.not.toThrow('abc.def.ghi');
  });

  it('sends output to WebSocket when provided', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    const ws = createMockWs();

    const svc = ComposeService.getInstance(1);
    const promise = svc.runCommand('my-stack', 'restart', ws);
    await waitForSpawn();
    proc.stdout.emit('data', Buffer.from('Restarting...'));
    proc.emit('close', 0);
    await promise;

    expect(ws.send).toHaveBeenCalledWith('Restarting...');
  });

  it('kills and rejects commands that exceed the compose timeout', async () => {
    process.env.SENCHO_COMPOSE_COMMAND_TIMEOUT_MS = '1000';
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const svc = ComposeService.getInstance(1);
    const promise = svc.runCommand('my-stack', 'restart');
    const expectation = expect(promise).rejects.toThrow('Command timed out after 1s');
    let settled = false;
    promise.finally(() => { settled = true; }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1000);

    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(settled).toBe(false);
    proc.emit('close', null);
    await expectation;
  });

  it('keeps the command running when the WebSocket disconnects (progress socket is output-only)', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    const ws = createMockWs();

    const svc = ComposeService.getInstance(1);
    const promise = svc.runCommand('my-stack', 'restart', ws);
    await waitForSpawn();
    // The deploy is owned by its HTTP request; closing the progress socket
    // (panel minimized, navigated away, connection blip) must not abort it.
    ws.emit('close');
    expect(proc.kill).not.toHaveBeenCalled();

    // The command still completes on its own exit, not the socket close.
    proc.emit('close', 0);
    await expect(promise).resolves.toBeUndefined();
  });

  it('rewrites ENOMEM spawn failures as host out-of-memory', async () => {
    const freememSpy = vi.spyOn(os, 'freemem').mockReturnValue(32 * 1024 * 1024);
    const totalmemSpy = vi.spyOn(os, 'totalmem').mockReturnValue(6612 * 1024 * 1024);
    try {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);
      const ws = createMockWs();

      const svc = ComposeService.getInstance(1);
      const promise = svc.runCommand('my-stack', 'restart', ws);
      await waitForSpawn();
      const err = Object.assign(new Error('spawn docker ENOMEM'), { code: 'ENOMEM' });
      proc.emit('error', err);

      await expect(promise).rejects.toThrow(/Out of memory while launching docker/);
      const sendCalls = ws.send.mock.calls.map(c => c[0] as string);
      expect(sendCalls.some(msg => msg.includes('Out of memory while launching docker'))).toBe(true);
    } finally {
      freememSpy.mockRestore();
      totalmemSpy.mockRestore();
    }
  });

  it('rewrites ENOENT spawn failures as host OOM when free memory is below the floor', async () => {
    const freememSpy = vi.spyOn(os, 'freemem').mockReturnValue(32 * 1024 * 1024);
    const totalmemSpy = vi.spyOn(os, 'totalmem').mockReturnValue(6612 * 1024 * 1024);
    try {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);
      const ws = createMockWs();

      const svc = ComposeService.getInstance(1);
      const promise = svc.runCommand('my-stack', 'restart', ws);
      await waitForSpawn();
      const err = Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
      proc.emit('error', err);

      await expect(promise).rejects.toThrow(/Out of memory while launching docker/);
      const sendCalls = ws.send.mock.calls.map(c => c[0] as string);
      expect(sendCalls.some(msg => msg.includes('reported as ENOENT under memory pressure'))).toBe(true);
    } finally {
      freememSpy.mockRestore();
      totalmemSpy.mockRestore();
    }
  });

  it('preserves "Docker CLI unavailable" wording on healthy-memory ENOENT for docker', async () => {
    const freememSpy = vi.spyOn(os, 'freemem').mockReturnValue(2 * 1024 * 1024 * 1024);
    const totalmemSpy = vi.spyOn(os, 'totalmem').mockReturnValue(6612 * 1024 * 1024);
    try {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const svc = ComposeService.getInstance(1);
      const promise = svc.runCommand('my-stack', 'restart');
      await waitForSpawn();
      const err = Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
      proc.emit('error', err);

      await expect(promise).rejects.toThrow('Docker CLI unavailable on this node');
    } finally {
      freememSpy.mockRestore();
      totalmemSpy.mockRestore();
    }
  });
});

// ── authoredComposeArgs: mesh + user override ──────────────────────────

// ── gate invalidation: end before the compose up, never on a refusal ──────

/**
 * The two commit points every stack-scoped runtime change passes through, and
 * the one ordering invariant they share: the gates a change invalidates end
 * after the compose arguments and the registry auth for the compose up have
 * resolved, so a run refused at either costs no live gate, and before Compose
 * can replace a container, so no poll in the compose up's own seconds records
 * the replacement as a failed update.
 *
 * `commitResolution` is which resolution belongs to the compose up: a deploy
 * resolves it on its first, an update on its second because the pull in the
 * acquisition phase resolves first.
 */
const STACK_RUNTIME_WRITES = [
  {
    label: 'deployStack',
    reason: 'redeployed during the observation',
    commitResolution: 1,
    write: (svc: ComposeService) => svc.deployStack('my-stack', undefined, true),
  },
  {
    label: 'updateStack',
    reason: 'updated during the observation',
    commitResolution: 2,
    write: (svc: ComposeService) => svc.updateStack('my-stack', undefined, true),
  },
];

describe.each(STACK_RUNTIME_WRITES)('ComposeService - $label and the health gates', ({ reason, commitResolution, write }) => {
  it('ends the gates before Compose can replace a container', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);

    const promise = write(ComposeService.getInstance(1));
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(mockSupersedeForContainerOp).toHaveBeenCalledWith(1, 'my-stack', expect.stringContaining(reason));
    // The up is the first spawn for a deploy and the second for an update that
    // pulls first, so the gate end is pinned against that one.
    const upIndex = mockSpawn.mock.calls.findIndex(c => (c[1] as string[]).join(' ').includes('up -d'));
    expect(upIndex).toBeGreaterThanOrEqual(0);
    expect(mockSupersedeForContainerOp.mock.invocationCallOrder[0])
      .toBeLessThan(mockSpawn.mock.invocationCallOrder[upIndex]);
  });

  it('ends no gate when the compose up\'s own arguments cannot be resolved', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    // A mesh stack whose override cannot be generated fails argument resolution,
    // which happens long before any handoff, so the previous workload is
    // provably intact and a gate must keep observing. Failing only the
    // resolution that belongs to the up is what makes this an assertion about
    // the gate end: the earlier resolutions, which run under both placements,
    // succeed here.
    mockIsMeshStackEnabled.mockReturnValue(true);
    let resolutions = 0;
    mockEnsureStackOverride.mockImplementation(async () => {
      resolutions += 1;
      if (resolutions === commitResolution) throw new Error('mesh override generation failed');
      // A mesh stack refuses a null override, so the resolutions that are not
      // the subject of this test have to hand one back.
      return '/data/mesh/overrides/1/my-stack.override.yml';
    });

    await write(ComposeService.getInstance(1)).then(() => null, () => null);

    // The up never ran, so nothing was replaced, and no gate was ended. An
    // update that pulled first has legitimately spawned by now.
    expect(mockSpawn.mock.calls.some(c => (c[1] as string[]).includes('up'))).toBe(false);
    expect(mockSupersedeForContainerOp).not.toHaveBeenCalled();
  });

  it('ends no gate when the compose up\'s own registry auth cannot be resolved', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockGetRegistries.mockReturnValue([{ url: 'https://registry.example.com' }]);
    // Same shape as above, for the credential resolution the up depends on.
    let resolutions = 0;
    mockResolveDockerConfig.mockImplementation(async () => {
      resolutions += 1;
      if (resolutions === commitResolution) throw new Error('docker config unavailable');
      return { config: { auths: {} }, warnings: [] };
    });

    await write(ComposeService.getInstance(1)).then(() => null, () => null);

    // The up never ran, so nothing was replaced, and no gate was ended. An
    // update that pulled first has legitimately spawned by now.
    expect(mockSpawn.mock.calls.some(c => (c[1] as string[]).includes('up'))).toBe(false);
    expect(mockSupersedeForContainerOp).not.toHaveBeenCalled();
  });
});

describe('ComposeService - the record that a Compose run has begun', () => {
  const TOUCHES_CONTAINERS = new Set(['up', 'down', 'start', 'stop', 'restart']);
  /** Spawns that close with `code`, and whether the record stood when each command that touches containers started. */
  const spawns = (code = 0) => {
    const openAtStart: boolean[] = [];
    mockSpawn.mockImplementation((_command: string, args: string[]) => {
      // The step that only fetches and builds images is an up that starts nothing.
      const touches = args.some((arg) => TOUCHES_CONTAINERS.has(arg)) && !args.includes('--no-start');
      if (touches) openAtStart.push(composeRun.open);
      const proc = createMockProcess();
      void Promise.resolve().then(() => {
        if (args.includes('config')) proc.stdout.emit('data', Buffer.from('{}'));
        proc.emit('close', touches ? code : 0);
      });
      return proc;
    });
    return openAtStart;
  };
  const settle = async (run: Promise<unknown>) => {
    const outcome = run.then(() => true, () => false);
    await vi.advanceTimersByTimeAsync(3100);
    return outcome;
  };
  const container = (State: string) => ({ Id: `c-${State}`, State, Labels: {} });

  describe.each(STACK_RUNTIME_WRITES)('$label', ({ write }) => {
    it.each([
      ['the services run', [container('running')]],
      ['a one-time job has finished', [container('running'), container('exited')]],
      // The record says that a run was cut short or failed. This one was not,
      // and a capture sees the state of such a container itself.
      ['a container never started', [container('running'), container('created')]],
      ['a container is between two restarts', [container('restarting')]],
    ])('closes it when the up went through and %s', async (_what, containers) => {
      const openAtStart = spawns();
      mockContainerInspect.mockResolvedValue({ State: { ExitCode: 0 } });
      mockListContainers.mockResolvedValue(containers);
      composeRun.open = true;
      expect(await settle(write(ComposeService.getInstance(1)))).toBe(true);
      expect(openAtStart).toEqual([true]);
      expect(composeRun.open).toBe(false);
    });

    it('keeps it when the up fails', async () => {
      const openAtStart = spawns(1);
      mockListContainers.mockResolvedValue([]);
      expect(await settle(write(ComposeService.getInstance(1)))).toBe(false);
      expect(openAtStart).toEqual([true]);
      expect(composeRun.open).toBe(true);
    });
  });

  it('opens it for a recovery up, which its caller closes', async () => {
    const openAtStart = spawns();
    await ComposeService.getInstance(1).composeUpWithRecoveryOverride('my-stack', '/tmp/override.yml');
    expect(openAtStart).toEqual([true]);
    expect(composeRun.open).toBe(true);
  });

  it.each<[string, (svc: ComposeService) => Promise<unknown>]>([
    ['stop', (svc) => svc.runCommand('my-stack', 'stop')],
    ['start', (svc) => svc.runCommand('my-stack', 'start')],
    ['take down', (svc) => svc.runDown('my-stack')],
    ['service update', (svc) => svc.updateService('my-stack', 'web', false)],
    ['service restore', (svc) => svc.recreateServiceFromLocal('my-stack', 'web')],
  ])('leaves it as it was after a %s, and open when that fails', async (_what, run) => {
    const openAtStart = spawns();
    await run(ComposeService.getInstance(1));
    expect(composeRun.open).toBe(false);
    composeRun.open = true;
    await run(ComposeService.getInstance(1));
    expect(composeRun.open).toBe(true);
    expect(openAtStart).toEqual([true, true]);

    composeRun.open = false;
    spawns(1);
    await expect(run(ComposeService.getInstance(1))).rejects.toThrow();
    expect(composeRun.open).toBe(true);
  });
});

describe('ComposeService - authoredComposeArgs mesh override', () => {
  const MESH_OVERRIDE = '/app/data/mesh/overrides/1/my-stack.override.yml';

  it('preserves a user compose.override.yml between the base and the mesh override', async () => {
    // Single-file stack opted into mesh, with a hand-authored override on disk.
    mockEnsureStackOverride.mockResolvedValue(MESH_OVERRIDE);
    mockGetComposeFilename.mockResolvedValue('compose.yaml');
    mockGetOverrideFilename.mockResolvedValue('compose.override.yml');

    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const svc = ComposeService.getInstance(1);
    const promise = svc.runCommand('my-stack', 'restart');
    await waitForSpawn();
    proc.emit('close', 0);
    await promise;

    // The user override sits between the base and the mesh override as a bare basename
    // (resolved against the stack-dir cwd); only the mesh override is an absolute path.
    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', '-f', 'compose.yaml', '-f', 'compose.override.yml', '-f', MESH_OVERRIDE, 'restart'],
      expect.objectContaining({ cwd: expect.stringContaining('my-stack') })
    );
  });

  it('emits base + mesh override only when no user override exists', async () => {
    mockEnsureStackOverride.mockResolvedValue(MESH_OVERRIDE);
    mockGetComposeFilename.mockResolvedValue('compose.yaml');
    mockGetOverrideFilename.mockResolvedValue(null);

    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const svc = ComposeService.getInstance(1);
    const promise = svc.runCommand('my-stack', 'restart');
    await waitForSpawn();
    proc.emit('close', 0);
    await promise;

    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', '-f', 'compose.yaml', '-f', MESH_OVERRIDE, 'restart'],
      expect.objectContaining({ cwd: expect.stringContaining('my-stack') })
    );
  });

  it('does not look up or emit a user override when mesh is disabled', async () => {
    // A user override on disk must not introduce -f flags for a non-mesh stack;
    // implicit compose discovery already resolves it when no -f is passed.
    mockEnsureStackOverride.mockResolvedValue(null);
    mockGetOverrideFilename.mockResolvedValue('compose.override.yml');

    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const svc = ComposeService.getInstance(1);
    const promise = svc.runCommand('my-stack', 'restart');
    await waitForSpawn();
    proc.emit('close', 0);
    await promise;

    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', 'restart'],
      expect.objectContaining({ cwd: expect.stringContaining('my-stack') })
    );
    // The override lookup is gated inside the mesh branch.
    expect(mockGetOverrideFilename).not.toHaveBeenCalled();
  });

  it('drops the user override and still deploys when the lookup throws', async () => {
    // A present override that cannot be resolved (e.g. EACCES) must not crash the
    // deploy: the mesh override still applies and the deploy proceeds without the
    // user override, with a warning logged.
    mockEnsureStackOverride.mockResolvedValue(MESH_OVERRIDE);
    mockGetComposeFilename.mockResolvedValue('compose.yaml');
    mockGetOverrideFilename.mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const svc = ComposeService.getInstance(1);
    const promise = svc.runCommand('my-stack', 'restart');
    await waitForSpawn();
    proc.emit('close', 0);
    await promise;

    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', '-f', 'compose.yaml', '-f', MESH_OVERRIDE, 'restart'],
      expect.objectContaining({ cwd: expect.stringContaining('my-stack') })
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not resolve user compose override'),
      expect.anything()
    );
    warnSpy.mockRestore();
  });

  it('aborts the deploy when the override lookup hits a containment-guard rejection', async () => {
    // A symlink-escape (or invalid-name) rejection from the override lookup is a hard
    // error: it must propagate and abort the deploy, never degrade to "no override".
    mockEnsureStackOverride.mockResolvedValue(MESH_OVERRIDE);
    mockGetComposeFilename.mockResolvedValue('compose.yaml');
    mockGetOverrideFilename.mockRejectedValue(Object.assign(new Error('symlink escape'), { code: 'SYMLINK_ESCAPE' }));

    const svc = ComposeService.getInstance(1);
    await expect(svc.runCommand('my-stack', 'restart')).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' });
    // The error is thrown while building the args, before docker is ever spawned.
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('leak sanity: a default single-file stack still emits no -f flags', async () => {
    // Proves the override-setting tests above do not leak through the shared mocks.
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const svc = ComposeService.getInstance(1);
    const promise = svc.runCommand('my-stack', 'restart');
    await waitForSpawn();
    proc.emit('close', 0);
    await promise;

    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', 'restart'],
      expect.objectContaining({ cwd: expect.stringContaining('my-stack') })
    );
  });
});

// ── deployStack and updateStack project ownership ─────────────────────

describe('ComposeService - same-named Compose project', () => {
  it.each([
    ['deployStack', (svc: ComposeService) => svc.deployStack('my-stack', undefined, true)],
    ['updateStack', (svc: ComposeService) => svc.updateStack('my-stack', undefined, true)],
  ])('refuses %s before Compose runs when the project is running from another folder', async (_label, run) => {
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
    mockUpProjectClaim.mockResolvedValue({
      safe: false,
      reason: 'the Compose project has a running container (web-1) from another folder (/opt/stacks/shop-copy)',
    });

    await expect(run(ComposeService.getInstance(1))).rejects.toMatchObject({
      name: 'ComposeProjectClaimError',
      code: 'project_claim_conflict',
    });

    expect(mockUpProjectClaim).toHaveBeenCalledWith('my-stack', 'shop');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it.each([
    ['deployStack', (svc: ComposeService) => svc.deployStack('my-stack', undefined, true)],
    ['updateStack', (svc: ComposeService) => svc.updateStack('my-stack', undefined, true)],
  ])('refuses %s before Compose runs when a running container claims a removed folder', async (_label, run) => {
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
    mockUpProjectClaim.mockResolvedValue({
      safe: false,
      reason: 'the Compose project has a running container from a folder Sencho cannot find (hand-made-shop)',
    });

    await expect(run(ComposeService.getInstance(1))).rejects.toMatchObject({
      name: 'ComposeProjectClaimError',
      code: 'project_claim_conflict',
      message: expect.stringContaining('hand-made-shop'),
    });

    expect(mockUpProjectClaim).toHaveBeenCalledWith('my-stack', 'shop');
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockRemoveContainers).not.toHaveBeenCalled();
  });

  describe.each([
    ['deployStack', (svc: ComposeService) => svc.deployStack('my-stack', undefined, true)],
    ['updateStack', (svc: ComposeService) => svc.updateStack('my-stack', undefined, true)],
  ])('%s and what a rollback had set aside', (_label, run) => {
    beforeEach(() => {
      setupAutoCloseSpawn();
      mockListProjectMembers.mockResolvedValue([{
        id: 'kept-1', name: 'my-stack-web-1-replaced-abcdef012345', fixedName: true, live: false, project: 'my-stack', service: 'web', number: '1', own: true,
      }]);
    });

    it('removes it before Compose starts the project again', async () => {
      const spawnedBefore: string[][] = [];
      mockRemoveContainers.mockImplementation(async (ids: string[]) => {
        spawnedBefore.push(...mockSpawn.mock.calls.map((call) => call[1] as string[]));
        return ids.map((id) => ({ id, success: true }));
      });
      const done = run(ComposeService.getInstance(1));
      await vi.advanceTimersByTimeAsync(3100);
      await done;
      expect(mockRemoveContainers).toHaveBeenCalledExactlyOnceWith(['kept-1']);
      const starts = (args: string[]) => args.includes('up') && !args.includes('--no-start');
      expect(spawnedBefore.filter(starts)).toEqual([]);
      expect(mockSpawn.mock.calls.some((call) => starts(call[1] as string[]))).toBe(true);
    });

    it('keeps it when the check just before the start refuses', async () => {
      mockUpProjectClaim.mockResolvedValueOnce({ safe: true }).mockResolvedValue({ safe: false, reason: 'another project took the name' });
      const refused = expect(run(ComposeService.getInstance(1))).rejects.toMatchObject({ code: 'project_claim_conflict' });
      await vi.advanceTimersByTimeAsync(3100);
      await refused;
      expect(mockUpProjectClaim).toHaveBeenCalledTimes(2);
      expect(mockRemoveContainers).not.toHaveBeenCalled();
    });
  });

  // The recovery up runs with --remove-orphans, so it would remove the other
  // folder's containers if it ran. It checks the project its own invocation
  // renders, and the live files only when that render cannot be read.
  it.each([
    ['the project its render names', { rendered: JSON.stringify({ name: 'restored', services: {} }), stderr: '', code: 0, timedOut: false }, 'restored'],
    ['the live project when its render cannot be read', { rendered: null, stderr: 'boom', code: 1, timedOut: false }, 'shop'],
    ['the live project when its render is not a model', { rendered: '[]', stderr: '', code: 0, timedOut: false }, 'shop'],
    ['the live project when its render is not JSON', { rendered: 'name: x', stderr: '', code: 0, timedOut: false }, 'shop'],
    ['the live project when its render throws', new Error('decrypted-value-in-error'), 'shop'],
  ])('refuses a recovery up before Compose runs, checking %s', async (_label, outcome, project) => {
    const svc = ComposeService.getInstance(1);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const render = vi.spyOn(svc, 'renderConfig');
    if (outcome instanceof Error) render.mockRejectedValue(outcome);
    else render.mockResolvedValue(outcome as Awaited<ReturnType<ComposeService['renderConfig']>>);
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
    mockUpProjectClaim.mockResolvedValue({
      safe: false,
      reason: 'the Compose project has a running container (web-1) from another folder (/opt/stacks/shop-copy)',
    });
    const beforeUp = vi.fn();
    try {
      await expect(svc.composeUpWithRecoveryOverride('my-stack', '/tmp/override.yml', undefined, undefined, undefined, beforeUp))
        .rejects.toMatchObject({ name: 'ComposeProjectClaimError', code: 'project_claim_conflict' });

      expect(mockUpProjectClaim).toHaveBeenCalledWith('my-stack', project, { rollback: true });
      expect(beforeUp).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
      // The render can run on a decrypt overlay, so its error text never reaches the log.
      expect(JSON.stringify(warn.mock.calls)).not.toContain('decrypted-value-in-error');
    } finally {
      render.mockRestore();
      warn.mockRestore();
    }
  });

  // The live files of an overlay deploy hold ciphertext, so a project name that
  // is encrypted is readable only from a render of the overlay. That render has
  // to run the up's own layers: the name can differ without the Mesh one.
  it.each([
    ['without a Mesh layer', null],
    ['with a Mesh layer', '/test/mesh/my-stack.override.yml'],
  ])('refuses an overlay deploy on the project its own up would run, %s', async (_label, mesh) => {
    mockEnsureStackOverride.mockResolvedValue(mesh);
    const overlayDir = path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1');
    mockSpawn.mockImplementation((_command: string, args: string[], opts: { cwd?: string }) => {
      const proc = createMockProcess();
      const upRender = opts?.cwd === overlayDir && (!mesh || args.includes(mesh));
      Promise.resolve().then(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({ name: upRender ? 'victim' : 'my-stack', services: {} })));
        proc.emit('close', 0);
      });
      return proc;
    });
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'encaes256_gcmdata', unknown: false });
    mockUpProjectClaim.mockImplementation(async (_stack: string, project: string) => (project === 'victim'
      ? { safe: false, reason: 'the Compose project has a running container (web-1) from another folder (/opt/stacks/victim)' }
      : { safe: true }));

    const error = await ComposeService.getInstance(1)
      .deployStack('my-stack', undefined, false, { source: 'git_apply', overlayDir })
      .then(() => null, (e: Error) => e);

    expect(error).toMatchObject({ name: 'ComposeProjectClaimError', code: 'project_claim_conflict' });
    // The name came from the decrypted files, so neither it nor the folder
    // that shares it reaches the message.
    expect(error?.message).not.toContain('victim');
    // The live-file check still runs, as it did before the render one.
    expect(mockUpProjectClaim).toHaveBeenCalledWith('my-stack', 'encaes256_gcmdata');
    expect(mockSpawn.mock.calls.some((call) => (call[1] as string[]).includes('up'))).toBe(false);
    expect(mockRemoveContainers).not.toHaveBeenCalled();
  });

  // The live files cannot stand in: an encrypted name is ciphertext in them.
  it.each([
    ['fails', { rendered: null, stderr: '', code: 1, timedOut: false, withheld: true }],
    ['times out', { rendered: null, stderr: '', code: null, timedOut: true, withheld: true }],
  ])('refuses an overlay deploy before Compose runs when the render of its up %s', async (_label, outcome) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const render = vi.spyOn(ComposeService.prototype, 'renderConfig').mockResolvedValue(outcome);
    const overlayDir = path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1');
    try {
      await expect(ComposeService.getInstance(1).deployStack('my-stack', undefined, false, { source: 'git_apply', overlayDir }))
        .rejects.toMatchObject({ code: 'project_claim_conflict', message: expect.stringContaining('could not read') });
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(mockRemoveContainers).not.toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).toContain(outcome.timedOut ? 'timed out' : 'diagnostics are withheld');
    } finally {
      render.mockRestore();
      warn.mockRestore();
    }
  });

  // The live files cannot stand in for a restore from an overlay either. The
  // refusal is a project claim one, which leaves the recovery point for a retry.
  it.each([
    ['fails', { rendered: null, stderr: '', code: 1, timedOut: false, withheld: true }, 'diagnostics are withheld'],
    ['times out', { rendered: null, stderr: '', code: null, timedOut: true, withheld: true }, 'timed out'],
    ['is not a model', { rendered: '["decrypted-value-in-error"]', stderr: '', code: 0, timedOut: false }, 'not a Compose model'],
    ['is not JSON', { rendered: 'decrypted-value-in-error', stderr: '', code: 0, timedOut: false }, 'not JSON'],
    ['throws', new Error('decrypted-value-in-error'), 'Could not render'],
  ])('refuses an overlay recovery up whose render %s, and runs it on a retry', async (_label, outcome, logged) => {
    const svc = ComposeService.getInstance(1);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const render = vi.spyOn(svc, 'renderConfig');
    if (outcome instanceof Error) render.mockRejectedValue(outcome);
    else render.mockResolvedValue(outcome);
    const execute = vi.spyOn(svc as unknown as { execute: () => Promise<void> }, 'execute')
      .mockResolvedValue(undefined);
    const beforeUp = vi.fn();
    const overlay = { overlayDir: path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1') };
    const recover = () => svc.composeUpWithRecoveryOverride('my-stack', '/tmp/override.yml', undefined, undefined, overlay, beforeUp);
    try {
      await expect(recover())
        .rejects.toMatchObject({ code: 'project_claim_conflict', message: expect.stringContaining('could not read') });
      expect(beforeUp).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).toContain(logged);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('decrypted-value-in-error');

      render.mockResolvedValue({ rendered: JSON.stringify({ name: 'my-stack', services: {} }), stderr: '', code: 0, timedOut: false });
      await recover();
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      render.mockRestore();
      execute.mockRestore();
      warn.mockRestore();
    }
  });

  it('names neither the decrypted project nor the other folder when it refuses an overlay recovery up', async () => {
    const svc = ComposeService.getInstance(1);
    const render = vi.spyOn(svc, 'renderConfig').mockResolvedValue(
      { rendered: JSON.stringify({ name: 'sealed-name', services: {} }), stderr: '', code: 0, timedOut: false },
    );
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'encaes256_gcmdata', unknown: false });
    mockUpProjectClaim.mockResolvedValue({
      safe: false,
      reason: 'the Compose project "sealed-name" has a running container (web-1) from another folder (/opt/stacks/neighbour)',
      remedy: 'stop the containers in /opt/stacks/neighbour',
    });
    try {
      const error = await svc
        .composeUpWithRecoveryOverride('my-stack', '/tmp/override.yml', undefined, undefined, {
          overlayDir: path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1'),
        })
        .then(() => null, (e: Error) => e);

      expect(error).toMatchObject({ code: 'project_claim_conflict' });
      expect(error?.message).not.toContain('sealed-name');
      expect(error?.message).not.toContain('neighbour');
      expect(mockUpProjectClaim).toHaveBeenCalledWith('my-stack', 'sealed-name', { rollback: true });
      expect(mockSpawn).not.toHaveBeenCalled();
    } finally {
      render.mockRestore();
    }
  });

  // The stack's `name:` comes from an encrypted value: the cause and the removal
  // have to reach the operator without the name.
  it.each([
    ['restore', (svc: ComposeService, overlayDir: string) => svc
      .composeUpWithRecoveryOverride('my-stack', '/tmp/override.yml', undefined, undefined, { overlayDir })],
    ['deploy', (svc: ComposeService, overlayDir: string) => svc
      .deployStack('my-stack', undefined, false, { source: 'git_apply', overlayDir })],
  ])('tells a hidden-name %s which containers have no creation record and how to remove them', async (_label, run) => {
    const rendered = JSON.stringify({ name: 'sealed-name', services: {} });
    const svc = ComposeService.getInstance(1);
    const render = vi.spyOn(svc, 'renderConfig')
      .mockResolvedValue({ rendered, stderr: '', code: 0, timedOut: false });
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'encaes256_gcmdata', unknown: false });
    mockUpProjectClaim.mockImplementation(async (_stack: string, project: string) => (project === 'sealed-name'
      ? {
        safe: false,
        decryptFolder: 'unrecorded',
        reason: 'the Compose project has a running container from a decrypt folder this installation has no record of creating (11111111-2222-4333-8444-555555555555)',
        remedy: 'not shown here',
        containerIds: ['a1b2c3d4e5f6', 'f6e5d4c3b2a1'],
      }
      : { safe: true }));
    try {
      const error = await run(svc, path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1')).then(() => null, (e: Error) => e);

      expect(error).toMatchObject({ code: 'project_claim_conflict' });
      expect(error?.message).toContain('no record of creating (11111111-2222-4333-8444-555555555555) (container ids: a1b2c3d4e5f6, f6e5d4c3b2a1)');
      expect(error?.message).toContain('remove them on the host with `docker rm -f <container id>` (named volumes are kept; data inside the containers and in anonymous volumes is lost)');
      expect(error?.message).not.toContain('sealed-name');
    } finally {
      render.mockRestore();
    }
  });

  // Removing a container does not repair a folder Sencho cannot inspect.
  it('tells a hidden-name deploy to repair a decrypt folder it cannot inspect, not to remove containers', async () => {
    const svc = ComposeService.getInstance(1);
    const render = vi.spyOn(svc, 'renderConfig').mockResolvedValue(
      { rendered: JSON.stringify({ name: 'sealed-name', services: {} }), stderr: '', code: 0, timedOut: false },
    );
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'encaes256_gcmdata', unknown: false });
    mockUpProjectClaim.mockImplementation(async (_stack: string, project: string) => (project === 'sealed-name'
      ? {
        safe: false,
        decryptFolder: 'unverified',
        reason: 'the Compose project has a running container from this stack\'s decrypt folder, which Sencho could not inspect (op-id)',
        remedy: 'repair the git-secrets area of the data folder',
      }
      : { safe: true }));
    try {
      const overlayDir = path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1');
      const error = await svc.deployStack('my-stack', undefined, false, { source: 'git_apply', overlayDir })
        .then(() => null, (e: Error) => e);

      expect(error?.message).toContain('could not inspect (op-id). Nothing was started or replaced; repair the git-secrets area of the data folder');
      expect(error?.message).not.toContain('docker rm');
      expect(error?.message).not.toContain('sealed-name');
    } finally {
      render.mockRestore();
    }
  });

  it('lists the container ids of an unrecorded folder under a visible project name', async () => {
    mockUpProjectClaim.mockResolvedValue({
      safe: false,
      decryptFolder: 'unrecorded',
      reason: 'the Compose project has a running container from a decrypt folder this installation has no record of creating (op-id)',
      remedy: 'remove it',
      containerIds: ['a1b2c3d4e5f6'],
    });

    await expect(ComposeService.getInstance(1).deployStack('my-stack'))
      .rejects.toThrow('no record of creating (op-id) (container ids: a1b2c3d4e5f6). Nothing was started or replaced; remove it, then try again.');
  });

  it('still refuses an overlay deploy on the live project when the rendered one is free', async () => {
    mockSpawn.mockImplementation(() => {
      const proc = createMockProcess();
      Promise.resolve().then(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({ name: 'op-1', services: {} })));
        proc.emit('close', 0);
      });
      return proc;
    });
    mockUpProjectClaim.mockImplementation(async (_stack: string, project: string) => (project === 'my-stack'
      ? { safe: false, reason: 'the Compose project has a running container (web-1) from another folder (/opt/stacks/shop-copy)' }
      : { safe: true }));
    const overlayDir = path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1');

    await expect(ComposeService.getInstance(1).deployStack('my-stack', undefined, false, { source: 'git_apply', overlayDir }))
      .rejects.toMatchObject({ code: 'project_claim_conflict', message: expect.stringContaining('/opt/stacks/shop-copy') });
    expect(mockSpawn.mock.calls.some((call) => (call[1] as string[]).includes('up'))).toBe(false);
  });

  it('runs the caller\'s step once a recovery up passes its guards, before Compose is spawned', async () => {
    const svc = ComposeService.getInstance(1);
    const render = vi.spyOn(svc, 'renderConfig').mockResolvedValue(
      { rendered: JSON.stringify({ name: 'shop', services: {} }), stderr: '', code: 0, timedOut: false } as Awaited<ReturnType<ComposeService['renderConfig']>>,
    );
    const order: string[] = [];
    const execute = vi.spyOn(svc as unknown as { execute: () => Promise<void> }, 'execute')
      .mockImplementation(async () => { order.push('compose up'); });
    const beforeUp = vi.fn(() => { order.push('before up'); });
    try {
      await expect(svc.composeUpWithRecoveryOverride('my-stack', '/tmp/override.yml', undefined, undefined, undefined, beforeUp))
        .resolves.toEqual({ mutatedByCompose: true });

      expect(mockUpProjectClaim).toHaveBeenCalledWith('my-stack', 'shop', { rollback: true });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['before up', 'compose up']);
    } finally {
      render.mockRestore();
      execute.mockRestore();
    }
  });

  it('runs deploy when only this folder uses the project', async () => {
    mockSpawn.mockImplementation(() => {
      const proc = createMockProcess();
      Promise.resolve().then(() => proc.emit('close', 0));
      return proc;
    });
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });

    const promise = ComposeService.getInstance(1).deployStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);

    await expect(promise).resolves.toMatchObject({ recoveryId: null });
    expect(mockUpProjectClaim).toHaveBeenCalledWith('my-stack', 'shop');
  });

  it('runs update when only this folder uses the project', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });

    const promise = ComposeService.getInstance(1).updateStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);

    await promise;
    expect(mockUpProjectClaim).toHaveBeenCalledWith('my-stack', 'shop');
    expect(mockSpawn).toHaveBeenCalled();
  });

  it.each(['restart', 'stop', 'down'] as const)(
    'refuses runCommand %s before Compose runs when the project is claimed twice',
    async (action) => {
      mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
      mockTeardownProjectClaim.mockResolvedValueOnce({
        safe: false,
        reason: 'the Compose project is claimed by more than one stack',
      });

      await expect(ComposeService.getInstance(1).runCommand('my-stack', action)).rejects.toMatchObject({
        name: 'ComposeProjectClaimError',
        code: 'project_claim_conflict',
        message: expect.stringContaining('claimed by more than one stack'),
      });

      expect(mockTeardownProjectClaim).toHaveBeenCalledWith('my-stack', 'shop', {});
      expect(mockSpawn).not.toHaveBeenCalled();
    },
  );

  describe('refusal remedy matches the cause', () => {
    const rename = 'rename the Compose project "shop" by giving one of the stacks a different project name';

    it('tells an up refused for a name collision to rename the project', async () => {
      mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
      mockUpProjectClaim.mockResolvedValue({
        safe: false,
        reason: 'the Compose project is claimed by more than one stack',
        remedy: rename,
      });

      const error = await ComposeService.getInstance(1).deployStack('my-stack', undefined, true).then(() => null, (e: unknown) => e);

      expect(error).toMatchObject({
        code: 'project_claim_conflict',
        message: `Sencho cannot run this operation on "my-stack" because the Compose project is claimed by more than one stack. Nothing was started or replaced; ${rename}, then try again.`,
      });
      expect((error as Error).message).not.toContain('stop the other stack');
    });

    it('tells an up refused for a removed folder to check its owner and take it down once', async () => {
      mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
      mockUpProjectClaim.mockResolvedValue({
        safe: false,
        reason: 'the Compose project has a stopped container (shop-web-1) from a folder Sencho cannot find (old-shop)',
        remedy: 'check that it does not belong to another project. If it is this stack\'s own, take it down once',
      });

      await expect(ComposeService.getInstance(1).updateStack('my-stack', undefined, true)).rejects.toMatchObject({
        code: 'project_claim_conflict',
        message: 'Sencho cannot run this operation on "my-stack" because the Compose project has a stopped container (shop-web-1) from a folder Sencho cannot find (old-shop). Nothing was started or replaced; check that it does not belong to another project. If it is this stack\'s own, take it down once, then try again.',
      });
    });

    it('does not invent a remedy for an up refused for another cause', async () => {
      mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
      mockUpProjectClaim.mockResolvedValue({ safe: false, reason: 'the containers on this node could not be listed' });

      const error = await ComposeService.getInstance(1).deployStack('my-stack', undefined, true).then(() => null, (e: unknown) => e);

      expect((error as Error).message).toContain('Nothing was started or replaced; fix that, then try again.');
      expect((error as Error).message).not.toContain('stop the other stack');
    });

    it('tells a stack action refused for a name collision to rename the project', async () => {
      mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
      mockTeardownProjectClaim.mockResolvedValueOnce({
        safe: false,
        reason: 'the Compose project belongs to another stack',
        remedy: rename,
      });

      await expect(ComposeService.getInstance(1).runCommand('my-stack', 'stop')).rejects.toMatchObject({
        code: 'project_claim_conflict',
        message: `Sencho cannot stop "my-stack" because the Compose project belongs to another stack. Nothing was stopped; ${rename}, then try again.`,
      });
    });

    it('tells a stack action refused for a one-off to remove it', async () => {
      mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
      mockTeardownProjectClaim.mockResolvedValueOnce({
        safe: false,
        reason: 'the Compose project has a running one-off container (shop_web_run_1) started from another stack folder (other)',
        remedy: 'remove that one-off container',
      });

      await expect(ComposeService.getInstance(1).runCommand('my-stack', 'restart')).rejects.toMatchObject({
        message: 'Sencho cannot restart "my-stack" because the Compose project has a running one-off container (shop_web_run_1) started from another stack folder (other). Nothing was stopped; remove that one-off container, then try again.',
      });
    });

    it('never falls back to advice about stopping the other stack', async () => {
      mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
      mockTeardownProjectClaim.mockResolvedValueOnce({ safe: false, reason: 'the stack roster could not be read' });

      const error = await ComposeService.getInstance(1).runCommand('my-stack', 'stop').then(() => null, (e: unknown) => e);

      expect((error as Error).message).toContain('Nothing was stopped; fix the cause, then try again.');
      expect((error as Error).message).not.toContain('stop the other stack');
    });

    it('tells a teardown refused for a name collision to rename the project', async () => {
      setupAutoCloseSpawn();
      mockTeardownProjectClaim.mockResolvedValueOnce({
        safe: false,
        reason: 'the Compose project is claimed by more than one stack',
        remedy: rename,
      });
      const svc = ComposeService.getInstance(1);
      stubRenderedVolumes(svc, ['my-stack_data']);

      await expect(svc.downStack('my-stack')).rejects.toMatchObject({
        code: 'project_claim_conflict',
        message: `Sencho cannot take "my-stack" down because the Compose project is claimed by more than one stack. Nothing was stopped; ${rename}, then try again.`,
      });
    });
  });

  it('refuses Take down before Compose runs when the project is claimed twice', async () => {
    setupAutoCloseSpawn();
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
    mockTeardownProjectClaim.mockResolvedValueOnce({
      safe: false,
      reason: 'the Compose project is claimed by more than one stack',
    });

    await expect(ComposeService.getInstance(1).runDown('my-stack')).rejects.toMatchObject({
      name: 'ComposeProjectClaimError',
      code: 'project_claim_conflict',
      message: expect.stringContaining('Nothing was stopped'),
    });

    expect(mockTeardownProjectClaim).toHaveBeenCalledWith('my-stack', 'shop', {
      requireVolumeAttribution: false,
      confirmed: new Set(),
    });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('removes the containers the operator confirmed before the down, and hands an open question back', async () => {
    setupAutoCloseSpawn();
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
    const confirm = [{ id: 'old-1', name: 'shop-web-1', service: 'web', folder: '/srv/old', oneOff: false }];
    mockTeardownProjectClaim.mockResolvedValueOnce({ safe: false, reason: 'a stopped container', confirm });
    const svc = ComposeService.getInstance(1);
    await expect(svc.runDown('my-stack')).rejects.toMatchObject({ code: 'project_claim_conflict', confirmContainers: confirm });
    expect(mockSpawn).not.toHaveBeenCalled();

    mockTeardownProjectClaim.mockResolvedValueOnce({ safe: true, accepted: ['old-1'] });
    mockRemoveConfirmedContainers.mockImplementationOnce(async () => { expect(mockSpawn).not.toHaveBeenCalled(); });
    await svc.runDown('my-stack', { confirmContainers: ['old-1'] });
    expect(mockTeardownProjectClaim).toHaveBeenLastCalledWith('my-stack', 'shop', {
      requireVolumeAttribution: false,
      confirmed: new Set(['old-1']),
    });
    expect(mockRemoveConfirmedContainers).toHaveBeenCalledWith(['old-1']);
    expect(mockSpawn).toHaveBeenCalled();
  });

  // Nobody is there to confirm, so these pass no confirmation at all.
  it.each(['down', 'stop', 'restart'] as const)('confirms nothing for a scheduled %s', async (action) => {
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
    mockTeardownProjectClaim.mockResolvedValueOnce({ safe: false, reason: 'a stopped container' });
    await expect(ComposeService.getInstance(1).runCommand('my-stack', action)).rejects.toMatchObject({ code: 'project_claim_conflict' });
    expect(mockTeardownProjectClaim).toHaveBeenLastCalledWith('my-stack', 'shop', {});
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it.each([
    ['updateService', (svc: ComposeService) => svc.updateService('my-stack', 'web', false)],
    ['recreateServiceFromLocal', (svc: ComposeService) => svc.recreateServiceFromLocal('my-stack', 'web')],
  ])('refuses %s before Compose runs when the project is another one\'s', async (_label, run) => {
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
    mockUpProjectClaim.mockResolvedValue({ safe: false, reason: 'the Compose project has a running container (web-1) from another folder (/srv/other)' });
    await expect(run(ComposeService.getInstance(1))).rejects.toMatchObject({ code: 'project_claim_conflict' });
    expect(mockUpProjectClaim).toHaveBeenCalledWith('my-stack', 'shop');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  describe('the image step of a deploy', () => {
    const commands = () => mockSpawn.mock.calls.map(([, args]) => (args as string[]).join(' '));
    const isStep = (args: string[]) => args.includes('--no-start');
    const stepCall = () => mockSpawn.mock.calls.find(([, args]) => isStep(args as string[])) as [string, string[], { env: Record<string, string> }];
    const UP = 'compose up -d --remove-orphans --pull never --no-build';
    const foreign = { safe: false, reason: 'the Compose project has a running container (web-1) from another folder (/srv/other)' };
    const marker = () => /"name":"(sencho-image-step-[^"]+)"/.exec(String(mockPromisesWriteFile.mock.calls.at(-1)?.[1]))?.[1] ?? '';

    /** Compose as it answers here: `step` is what the image step prints and how it exits. */
    function compose({ step }: { step?: () => [string, number] } = {}): void {
      mockSpawn.mockImplementation((_command: string, args: string[]) => {
        const proc = createMockProcess();
        const [output, code] = isStep(args) ? (step ?? (() => [` Image nginx:1 Pulled \nexternal volume "${marker()}" not found\n`, 1] as [string, number]))()
          : ['', 0];
        void Promise.resolve().then(() => {
          if (output) proc.stdout.emit('data', Buffer.from(output));
          proc.emit('close', code);
        });
        return proc;
      });
    }

    type DeployArgs = Parameters<ComposeService['deployStack']> extends [string, ...infer Rest] ? Rest : never;
    async function deploy(...rest: DeployArgs): Promise<void> {
      const run = ComposeService.getInstance(1).deployStack('my-stack', ...rest);
      run.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(3100);
      await run;
    }

    beforeEach(() => {
      mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
      mockUpProjectClaim.mockResolvedValue({ safe: true });
      compose();
    });

    it('runs the up with a file that stops it after the images, removes that file, and lets the real up fetch nothing', async () => {
      const ws = createMockWs();
      await deploy(ws);

      expect(commands()).toContain(UP);
      expect(commands().filter((line) => line.includes(' up '))).toEqual([
        expect.stringMatching(/^compose -f compose\.yaml -f (\S+)\/image-step\.json up --no-start --no-recreate$/), UP,
      ]);
      const [file, body] = mockPromisesWriteFile.mock.calls.at(-1) as [string, string];
      expect(stepCall()[1]).toContain(file);
      expect(JSON.parse(body)).toEqual({
        services: { [marker()]: expect.objectContaining({ pull_policy: 'never', volumes: [`${marker()}:/${marker()}`] }) },
        volumes: { [marker()]: { name: marker(), external: true } },
      });
      expect(mockPromisesRm).toHaveBeenCalledWith(path.dirname(file), { recursive: true, force: true });
      const shown = ws.send.mock.calls.map(([text]) => String(text)).join('');
      expect(shown).toContain('Image nginx:1 Pulled');
      expect(shown).not.toContain(marker());
      expect(shown).not.toContain('Command exited with code 1');
    });

    it.each([
      ['json', (name: string) => `{"error":true,"message":"external volume \\"${name}\\" not found"}\n`],
      ['tty', (name: string) => `\u001b[?25h\u001b[0Gexternal volume "${name}" not found\r\n`],
    ])('takes the stop after the images for what it is with %s progress, also when the output is withheld', async (_mode, stop) => {
      compose({ step: () => [stop(marker()), 1] });
      const ws = createMockWs();
      await deploy(ws);
      await runWithDecryptedComposeOutput({ stackName: 'my-stack', nodeId: 1 }, () => deploy(ws));
      expect(commands().filter((line) => line === UP)).toHaveLength(2);
      expect(ws.send.mock.calls.map(([text]) => String(text)).join('')).not.toContain(marker());
    });

    it.each([
      ['a failed pull', () => ['Error response from daemon: manifest unknown\n', 1]],
      ['a failed pull that also names the step\'s own service', () => [`${marker()} Warning\nmanifest unknown\n`, 1]],
    ] as Array<[string, () => [string, number]]>)('fails the deploy on %s, with nothing replaced', async (_label, step) => {
      compose({ step });
      await expect(deploy(undefined, true)).rejects.toThrow('manifest unknown');
      expect(commands()).not.toContain(UP);
      expect(mockHandoff).not.toHaveBeenCalled();
      expect(mockRemoveContainers).not.toHaveBeenCalled();
      expect(mockPromisesRm).toHaveBeenCalledWith(path.dirname(String(mockPromisesWriteFile.mock.calls.at(-1)?.[0])), { recursive: true, force: true });
    });

    it.each([
      ['../shared/a.yaml:compose.yaml', ':'],
      ['a.yaml;b.yaml', ';'],
    ])('adds its file to the ones COMPOSE_FILE selects: %s', async (selected, separator) => {
      mockComposeFileVariable.mockResolvedValue({ files: selected, separator });
      await deploy();
      expect(mockComposeFileVariable).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/test/compose/my-stack', invocation: ['compose'] }));
      const files = `${selected}${separator}`;
      const [, args, { env }] = stepCall();
      expect(args).toEqual(['compose', 'up', '--no-start', '--no-recreate']);
      expect(env.COMPOSE_FILE.startsWith(files)).toBe(true);
      expect(env.COMPOSE_FILE.slice(files.length)).toMatch(/^\/\S+\/image-step\.json$/);
      expect(env.COMPOSE_PATH_SEPARATOR).toBe(separator);
      const up = mockSpawn.mock.calls.find(([, args]) => (args as string[]).join(' ') === UP) as [string, string[], { env: Record<string, string> }];
      expect(up[2].env.COMPOSE_FILE).toBeUndefined();
    });

    it('starts nothing when the files the stack selects cannot be read', async () => {
      mockComposeFileVariable.mockRejectedValue(new MockComposeExpansionRefusal('Env file ".env" was refused.'));
      await expect(deploy()).rejects.toThrow('Env file ".env" was refused.');
      expect(commands().filter((line) => line.includes(' up '))).toEqual([]);
    });

    it('keeps an up that may not pull from pulling in the step too', async () => {
      await deploy(undefined, false, undefined, { pullServices: [], pullRefs: [] });
      expect(stepCall()[1].slice(-4)).toEqual(['--no-start', '--no-recreate', '--pull', 'never']);
      expect(commands()).toContain(UP);
    });

    it.each([
      ['deploy', (svc: ComposeService) => svc.deployStack('my-stack', undefined, true), { project: 'shop', madeFor: ['orphan-1'] }],
      ['update', (svc: ComposeService) => svc.updateStack('my-stack', undefined, true), { project: 'shop', madeFor: ['orphan-1'] }],
      ['service update', (svc: ComposeService) => svc.updateService('my-stack', 'web', true), { project: 'shop', service: 'web' }],
      ['local service up', (svc: ComposeService) => svc.recreateServiceFromLocal('my-stack', 'web'), { project: 'shop', service: 'web' }],
      ['recovery up', (svc: ComposeService) => svc.composeUpWithRecoveryOverride('my-stack', '/recovery.yaml'), { project: 'shop' }],
    ])('removes the leftover hooks of the stack just before the up of a %s, and starts nothing when that fails', async (_label, run, scope) => {
      vi.spyOn(ComposeService.prototype, 'renderConfig').mockResolvedValue({
        rendered: JSON.stringify({ name: 'shop', services: { web: { image: 'nginx' } } }), stderr: '', code: 0, timedOut: false,
      });
      mockGetLegacyOrphanContainersByStack.mockResolvedValue([{ Id: 'orphan-1' }]);
      mockClassifyLegacyOrphansForUpdate.mockResolvedValue({ status: 'orphans', ids: ['orphan-1'] });
      mockRemoveContainers.mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, success: true })));
      const ups = () => commands().filter((line) => / up -d /.test(line)).length;
      const go = async () => {
        const running = run(ComposeService.getInstance(1));
        running.catch(() => undefined);
        await vi.advanceTimersByTimeAsync(3100);
        await running;
      };
      try {
        mockRemoveOwnHooks.mockImplementation(async () => { expect(ups()).toBe(0); });
        await go();
        expect(mockRemoveOwnHooks).toHaveBeenCalledExactlyOnceWith('my-stack', scope);
        expect(ups()).toBe(1);

        mockHandoff.mockClear();
        mockRemoveContainers.mockClear();
        mockRemoveOwnHooks.mockRejectedValue(new Error('hook not removed'));
        await expect(go()).rejects.toThrow('hook not removed');
        expect(ups()).toBe(1);
        expect(mockHandoff).not.toHaveBeenCalled();
        expect(mockRemoveContainers).not.toHaveBeenCalled();
      } finally {
        vi.mocked(ComposeService.prototype.renderConfig).mockRestore();
        mockGetLegacyOrphanContainersByStack.mockResolvedValue([]);
        mockClassifyLegacyOrphansForUpdate.mockResolvedValue({ status: 'none' });
      }
    });

    it.each([
      ['recovery up', (svc: ComposeService, step: () => Promise<void>) => svc.composeUpWithRecoveryOverride('my-stack', '/recovery.yaml', undefined, undefined, undefined, step)],
      ['local service up', (svc: ComposeService, step: () => Promise<void>) => svc.recreateServiceFromLocal('my-stack', 'web', undefined, step)],
      ['service update', (svc: ComposeService, step: () => Promise<void>) => svc.updateService('my-stack', 'web', true, undefined, step)],
    ])('leaves the leftover hooks when the last step before the up of a %s fails', async (_label, run) => {
      vi.spyOn(ComposeService.prototype, 'renderConfig').mockResolvedValue({
        rendered: JSON.stringify({ name: 'shop', services: { web: { image: 'nginx' } } }), stderr: '', code: 0, timedOut: false,
      });
      try {
        await expect(run(ComposeService.getInstance(1), async () => { throw new Error('Nothing was changed'); })).rejects.toThrow('Nothing was changed');
        expect(mockRemoveOwnHooks).not.toHaveBeenCalled();
        expect(commands().filter((line) => / up -d /.test(line))).toEqual([]);
      } finally {
        vi.mocked(ComposeService.prototype.renderConfig).mockRestore();
      }
    });

    it.each([
      ['makes every container again once the leftover hooks are gone', null],
      ['has named the kept files when a leftover hook cannot be removed', new Error('hook not removed')],
    ])('a recovery up that kept files %s', async (_label, failure) => {
      vi.spyOn(ComposeService.prototype, 'renderConfig').mockResolvedValue({
        rendered: JSON.stringify({ name: 'shop', services: { web: { image: 'nginx' } } }), stderr: '', code: 0, timedOut: false,
      });
      const ws = createMockWs();
      const told = () => vi.mocked(ws.send).mock.calls.some(([line]) => String(line).includes('"rollback-kept/1/app.conf"'));
      const ups = () => commands().filter((line) => / up -d /.test(line));
      const step = vi.fn(async () => { expect(mockRemoveOwnHooks).not.toHaveBeenCalled(); return { keptFiles: [{ place: 'my-stack/rollback-kept/1/app.conf', inStack: 'rollback-kept/1/app.conf' }] }; });
      mockRemoveOwnHooks.mockImplementation(async () => {
        expect([step.mock.calls.length, told(), ups().length]).toEqual([1, true, 0]);
        if (failure) throw failure;
      });
      try {
        const up = ComposeService.getInstance(1).composeUpWithRecoveryOverride('my-stack', '/recovery.yaml', ws, undefined, undefined, step);
        if (failure) await expect(up).rejects.toThrow(failure.message);
        else await up;
        expect(mockRemoveOwnHooks).toHaveBeenCalledTimes(1);
        expect(ups()).toEqual(failure ? [] : [expect.stringMatching(/ --force-recreate$/)]);
      } finally {
        vi.mocked(ComposeService.prototype.renderConfig).mockRestore();
      }
    });

    it.each([
      ['a recovery up', (svc: ComposeService, ws: WebSocket, keptFiles: KeptEntry[]) => svc.composeUpWithRecoveryOverride('my-stack', '/recovery.yaml', ws, undefined, undefined, async () => ({ keptFiles }))],
      ['a deploy', (svc: ComposeService, ws: WebSocket, keptFiles: KeptEntry[]) => svc.deployStack('my-stack', ws, false, { source: 'rollback', actor: null, keptFiles })],
    ])('makes every container again in %s when a file was kept that is gone by now', async (_label, run) => {
      const render = vi.spyOn(ComposeService.prototype, 'renderConfig').mockResolvedValue({
        rendered: JSON.stringify({ name: 'my-stack', services: { web: { image: 'nginx' } } }), stderr: '', code: 0, timedOut: false,
      });
      const ws = createMockWs();
      const ups = () => commands().filter((line) => / up -d /.test(line));
      try {
        mockKeptFilesNow.mockResolvedValueOnce([]);
        await run(ComposeService.getInstance(1), ws, [{ place: 'shared/app.env.before-rollback-t' }]);
        expect(ups()).toEqual([expect.stringContaining(' --force-recreate')]);
        expect(vi.mocked(ws.send).mock.calls.join('')).not.toContain('Sencho kept');
        await run(ComposeService.getInstance(1), ws, []);
        expect(ups()[1]).not.toContain('--force-recreate');
      } finally {
        render.mockRestore();
      }
    });

    it.each([
      ['deploy', (svc: ComposeService) => svc.deployStack('my-stack', undefined, true), / up --no-start --no-recreate$/],
      ['update', (svc: ComposeService) => svc.updateStack('my-stack', undefined, true), /^compose pull$/],
      ['service update', (svc: ComposeService) => svc.updateService('my-stack', 'built', true), /^compose build --pull built$/],
    ])('refuses the up of a %s when another project started under the name meanwhile, and keeps the earlier rollback point', async (label, run, fetch) => {
      vi.spyOn(ComposeService.prototype, 'renderConfig').mockResolvedValueOnce({
        rendered: JSON.stringify({ name: 'shop', services: { built: { build: { context: '.' } } } }), stderr: '', code: 0, timedOut: false,
      });
      mockUpProjectClaim.mockImplementation(async () => (commands().some((line) => fetch.test(line)) ? foreign : { safe: true }));
      await expect(run(ComposeService.getInstance(1))).rejects.toMatchObject({ code: 'project_claim_conflict' });

      expect(commands().at(-1)).toMatch(fetch);
      expect(mockHandoff).not.toHaveBeenCalled();
      expect(mockRemoveContainers).not.toHaveBeenCalled();
      expect(mockRemoveOwnHooks).not.toHaveBeenCalled();
      expect(mockSupersedeForContainerOp).not.toHaveBeenCalled();
      if (label !== 'service update') expect(mockAbandon).toHaveBeenCalledWith('recovery-1');
      vi.mocked(ComposeService.prototype.renderConfig).mockRestore();
    });
  });

  describe('when Sencho cannot work out the project name', () => {
    const outcome = (rendered: string | null) => ({ rendered, stderr: '', code: rendered ? 0 : 1, timedOut: false });
    const ups: Array<[string, (svc: ComposeService) => Promise<unknown>]> = [
      ['deploy', (svc) => svc.deployStack('my-stack')],
      ['update', (svc) => svc.updateStack('my-stack')],
      ['service update', (svc) => svc.updateService('my-stack', 'web', false)],
    ];

    it.each(ups)('checks a %s against the name Compose renders', async (_label, run) => {
      const svc = ComposeService.getInstance(1);
      const render = vi.spyOn(svc, 'renderConfig').mockResolvedValue(outcome(JSON.stringify({ name: 'rendered', services: {} })));
      mockReadComposeProjectIdentity.mockResolvedValue({ project: null, unknown: true });
      mockUpProjectClaim.mockResolvedValue({ safe: false, reason: 'theirs' });
      try {
        await expect(run(svc)).rejects.toMatchObject({ code: 'project_claim_conflict' });
        expect(mockUpProjectClaim).toHaveBeenCalledWith('my-stack', 'rendered');
        expect(mockSpawn).not.toHaveBeenCalled();
      } finally {
        render.mockRestore();
      }
    });

    it.each(ups)('refuses a %s when the render gives none either', async (_label, run) => {
      const svc = ComposeService.getInstance(1);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const render = vi.spyOn(svc, 'renderConfig').mockResolvedValue(outcome(null));
      mockReadComposeProjectIdentity.mockResolvedValue({ project: null, unknown: true });
      try {
        await expect(run(svc)).rejects.toMatchObject({
          code: 'project_claim_conflict',
          message: expect.stringContaining('could not read which Compose project these files select'),
        });
        expect(mockUpProjectClaim).not.toHaveBeenCalled();
        expect(mockSpawn).not.toHaveBeenCalled();
      } finally {
        render.mockRestore();
        warn.mockRestore();
      }
    });
  });

  it('takes down a genuinely owned stack and restarts it through runCommand', async () => {
    setupAutoCloseSpawn();
    mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
    mockTeardownProjectClaim.mockResolvedValue({ safe: true });

    const svc = ComposeService.getInstance(1);
    await svc.runDown('my-stack');
    const restart = svc.runCommand('my-stack', 'restart');
    await vi.advanceTimersByTimeAsync(3100);
    await restart;

    expect(mockTeardownProjectClaim).toHaveBeenCalledWith('my-stack', 'shop', {
      requireVolumeAttribution: false,
      confirmed: new Set(),
    });
    expect(mockSpawn).toHaveBeenCalled();
  });
});

describe('ComposeService - deployStack', () => {
  it('fails closed when a mesh-enabled stack cannot generate its override', async () => {
    mockIsMeshStackEnabled.mockReturnValue(true);
    mockEnsureStackOverride.mockRejectedValue(new Error('mesh override write failed'));

    const svc = ComposeService.getInstance(1);
    await expect(svc.validateExactComposeInvocation('my-stack')).rejects.toThrow(/mesh override write failed/i);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('blocks a pilot deploy with relative binds before replacing containers when path mapping differs', async () => {
    process.env.SENCHO_MODE = 'pilot';
    const composeDir = path.resolve('/test/compose');
    mockGetBindMounts.mockResolvedValue([
      { source: '/opt/docker/sencho', destination: composeDir },
    ]);
    const configProc = createMockProcess();
    mockSpawn.mockReturnValue(configProc);

    const svc = ComposeService.getInstance(1);
    const result = svc.deployStack('my-stack').then(() => null, (error: Error) => error);
    await waitForSpawn();
    configProc.stdout.emit('data', Buffer.from(JSON.stringify({
      name: 'my-stack',
      services: {
        db: {
          image: 'postgres:17',
          volumes: [{
            type: 'bind',
            source: path.join(composeDir, 'my-stack', 'data'),
            target: '/var/lib/postgresql/data',
          }],
        },
      },
    })));
    configProc.emit('close', 0);

    const error = await result;
    expect(error?.message).toContain('1:1');
    expect(mockGetLegacyOrphanContainersByStack).not.toHaveBeenCalled();
    expect(mockRemoveContainers).not.toHaveBeenCalled();
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('allows a pilot deploy that uses only absolute external bind sources', async () => {
    process.env.SENCHO_MODE = 'pilot';
    const composeDir = path.resolve('/test/compose');
    mockGetBindMounts.mockResolvedValue([
      { source: '/opt/docker/sencho', destination: composeDir },
    ]);
    let spawnCount = 0;
    mockSpawn.mockImplementation(() => {
      spawnCount += 1;
      const proc = createMockProcess();
      Promise.resolve().then(() => {
        if (spawnCount === 1) {
          proc.stdout.emit('data', Buffer.from(JSON.stringify({
            name: 'my-stack',
            services: {
              db: {
                image: 'postgres:17',
                volumes: [{
                  type: 'bind',
                  source: '/srv/postgres/data',
                  target: '/var/lib/postgresql/data',
                }],
              },
            },
          })));
        }
        proc.emit('close', 0);
      });
      return proc;
    });
    mockListContainers.mockResolvedValue([]);

    const promise = ComposeService.getInstance(1).deployStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);

    await expect(promise).resolves.toEqual({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    expect(mockGetLegacyOrphanContainersByStack).toHaveBeenCalledWith('my-stack');
  });

  // A Git deploy runs Compose out of a decrypt overlay, so the guard has to read
  // the overlay: the live project may fail outright (a typed value held in an
  // encrypted env file), and where it does render it describes a model the deploy
  // is not about to run, which Compose can resolve differently once the values in
  // front of a bind are decrypted. The mock below branches on the spawn's cwd, so
  // each render is answered with the model that belongs to it: the live project
  // clears the bind below, the overlay does not, and the refusal has to come from
  // the overlay. Without a cwd branch one render would answer for both, which is
  // the mistake this test exists to catch.
  function setupOverlayBindRenders(options: {
    overlayDir: string;
    overlayBindSource: string;
  }): () => number {
    const composeDir = path.resolve('/test/compose');
    // Reset explicitly: the file's beforeEach clears call records but not
    // implementations, so a guard left on by an earlier test would put an extra
    // Compose render in front of the assertions below.
    mockGetGlobalSettings.mockReturnValue({});
    mockGetBindMounts.mockResolvedValue([
      { source: '/srv/example-apps', destination: composeDir },
    ]);
    let spawnCount = 0;
    mockSpawn.mockImplementation((_command: string, _args: string[], opts: { cwd?: string }) => {
      spawnCount += 1;
      const proc = createMockProcess();
      const source = opts?.cwd === options.overlayDir
        ? options.overlayBindSource
        : '/srv/postgres/data';
      Promise.resolve().then(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          name: 'my-stack',
          services: {
            db: {
              image: 'postgres:17',
              volumes: [{
                type: 'bind',
                source,
                target: '/var/lib/postgresql/data',
              }],
            },
          },
        })));
        proc.emit('close', 0);
      });
      return proc;
    });
    return () => spawnCount;
  }

  it('refuses a mismapped pilot overlay deploy whose overlay resolves a relative bind', async () => {
    process.env.SENCHO_MODE = 'pilot';
    const overlayDir = path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1');
    const spawnCount = setupOverlayBindRenders({
      overlayDir,
      overlayBindSource: path.join(overlayDir, 'data'),
    });

    const error = await ComposeService.getInstance(1)
      .deployStack('my-stack', undefined, false, { source: 'git_apply', overlayDir })
      .then(() => null, (e: Error) => e);

    expect(error, 'the deploy must refuse, not resolve, on a relative bind only the overlay shows').not.toBeNull();
    expect(error?.message).toContain('1:1');
    expect(error?.message).toContain(path.resolve('/test/compose'));
    expect(error?.message).toContain('/srv/example-apps');
    // The refusal came before anything was cleaned up, removed, or started.
    expect(mockGetLegacyOrphanContainersByStack).not.toHaveBeenCalled();
    expect(mockRemoveContainers).not.toHaveBeenCalled();
    // Two renders, the claim check's and the Pilot guard's, and no compose up:
    // the containers were never replaced.
    expect(spawnCount()).toBe(2);
    expect(
      mockSpawn.mock.calls.some((call) => Array.isArray(call[1]) && (call[1] as string[]).includes('up')),
      'compose up must never run for a refused deploy',
    ).toBe(false);
  });

  it('allows a mismapped pilot overlay deploy whose binds are all absolute external sources', async () => {
    process.env.SENCHO_MODE = 'pilot';
    const overlayDir = path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1');
    setupOverlayBindRenders({ overlayDir, overlayBindSource: '/srv/postgres/data' });
    mockListContainers.mockResolvedValue([]);

    const promise = ComposeService.getInstance(1)
      .deployStack('my-stack', undefined, false, { source: 'git_apply', overlayDir });
    await vi.advanceTimersByTimeAsync(3100);

    await expect(promise).resolves.toEqual({
      recoveryId: null,
      deployedGenerationId: null,
      gitopsOperationId: null,
    });
    expect(mockGetLegacyOrphanContainersByStack).toHaveBeenCalledWith('my-stack');
  });

  it('blocks a pilot service restore with relative binds before Compose up', async () => {
    process.env.SENCHO_MODE = 'pilot';
    const composeDir = path.resolve('/test/compose');
    mockGetBindMounts.mockResolvedValue([
      { source: '/opt/docker/sencho', destination: composeDir },
    ]);
    const configProc = createMockProcess();
    mockSpawn.mockReturnValue(configProc);

    const svc = ComposeService.getInstance(1);
    const result = svc.recreateServiceFromLocal('my-stack', 'db').then(() => null, (error: Error) => error);
    await waitForSpawn();
    configProc.stdout.emit('data', Buffer.from(JSON.stringify({
      name: 'my-stack',
      services: {
        db: {
          image: 'postgres:17',
          volumes: [{
            type: 'bind',
            source: path.join(composeDir, 'my-stack', 'data'),
            target: '/var/lib/postgresql/data',
          }],
        },
      },
    })));
    configProc.emit('close', 0);

    const error = await result;
    expect(error?.message).toContain('1:1');
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('does not remove compose-managed containers before deploy (#1565)', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockGetLegacyOrphanContainersByStack.mockResolvedValue([]);

    const svc = ComposeService.getInstance(1);
    const promise = svc.deployStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(mockGetLegacyOrphanContainersByStack).toHaveBeenCalledWith('my-stack');
    expect(mockRemoveContainers).not.toHaveBeenCalled();
    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', 'up', '-d', '--remove-orphans', '--pull', 'never', '--no-build'],
      expect.any(Object),
    );
  });

  it('removes legacy orphan containers when compose ps is empty', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockGetLegacyOrphanContainersByStack.mockResolvedValue([
      { Id: 'legacy-c1' },
      { Id: 'legacy-c2' },
    ]);

    const svc = ComposeService.getInstance(1);
    const promise = svc.deployStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(mockRemoveContainers).toHaveBeenCalledWith(['legacy-c1', 'legacy-c2']);
    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', 'up', '-d', '--remove-orphans', '--pull', 'never', '--no-build'],
      expect.any(Object),
    );
  });

  it('runs docker compose up -d --remove-orphans', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);

    const svc = ComposeService.getInstance(1);
    const promise = svc.deployStack('my-stack');

    // Advance past the 3s health probe timeout
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', 'up', '-d', '--remove-orphans', '--pull', 'never', '--no-build'],
      expect.any(Object)
    );
  });

  it('pulls and verifies a plain-up candidate before a pull-disabled up', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    const order: string[] = [];
    const base = mockSpawn.getMockImplementation()!;
    mockSpawn.mockImplementation((command: string, args: string[], opts: { cwd?: string }) => {
      if (args.includes('pull') && !args.includes('--ignore-buildable')) order.push('pull');
      if (args.includes('up') && args.includes('--remove-orphans')) order.push('up');
      return base(command, args, opts);
    });
    const verifyPulled = vi.fn(async () => { order.push('verify'); });

    const promise = ComposeService.getInstance(1)
      .deployStack('my-stack', undefined, false, undefined, {
        pullServices: ['web'],
        pullRefs: [],
        verifyPulled,
      });
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    // The fetch happens first, the verifier sees what landed, and up cannot
    // fetch again behind its back.
    expect(order).toEqual(['pull', 'verify', 'up']);
    const spawnArgs = mockSpawn.mock.calls.map((call) => call[1] as string[]);
    const pullArgs = spawnArgs.find((args) => args.includes('pull') && !args.includes('--ignore-buildable'));
    expect(pullArgs).toContain('web');
    // A build-backed service is only in the candidate list when its pull policy
    // makes Compose fetch it, so the boundary must not skip it as buildable.
    expect(pullArgs).not.toContain('--ignore-buildable');
    const upArgs = spawnArgs.find((args) => args.includes('up') && args.includes('--remove-orphans'));
    expect(upArgs).toEqual(expect.arrayContaining(['--pull', 'never']));
  });

  it('lets the image step fetch by the pull policies and verifies what it leaves when the gate asks for that', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    const ups: string[][] = [];
    const seenByVerifier: number[] = [];
    const base = mockSpawn.getMockImplementation()!;
    mockSpawn.mockImplementation((command: string, args: string[], opts: { cwd?: string }) => {
      if (args.includes('up')) ups.push(args);
      return base(command, args, opts);
    });

    const promise = ComposeService.getInstance(1).deployStack('my-stack', undefined, false, undefined, {
      pullServices: [], pullRefs: [], imagesFirst: 'pull', verifyPulled: async () => { seenByVerifier.push(ups.length); },
    });
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    // The step that only fetches and builds, the verifier, then the up that starts what was verified.
    expect(seenByVerifier).toEqual([1]);
    expect(ups).toHaveLength(2);
    expect(ups[0]).toContain('--no-start');
    expect(ups[0]).not.toContain('--pull');
    expect(ups[1]).toEqual(expect.arrayContaining(['--pull', 'never', '--no-build']));
  });

  it('pulls nothing in the image step for the services whose image is given by its ID', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    const steps: unknown[] = [];
    const base = mockSpawn.getMockImplementation()!;
    mockSpawn.mockImplementation((command: string, args: string[], opts: { cwd?: string }) => {
      if (args.includes('--no-start')) steps.push(JSON.parse(String(mockPromisesWriteFile.mock.calls.at(-1)?.[1])).services);
      return base(command, args, opts);
    });
    for (const keepImages of [['web', 'api'], undefined]) {
      const promise = ComposeService.getInstance(1).deployStack('my-stack', undefined, false, undefined, {
        pullServices: [], pullRefs: [], imagesFirst: 'pull', keepImages, verifyPulled: async () => undefined,
      });
      await vi.advanceTimersByTimeAsync(3100);
      await promise;
    }
    const marker = [expect.stringMatching(/^sencho-image-step-/), expect.objectContaining({ pull_policy: 'never' })];
    expect(steps.map((services) => Object.entries(services as object))).toEqual([
      [['web', { pull_policy: 'never' }], ['api', { pull_policy: 'never' }], marker], [marker],
    ]);
  });

  it.each([
    ['the image step fails', 'image step', []],
    ['the fetched image is refused', 'verify', []],
    ['the fetched image is accepted', null, ['containers change', 'up']],
  ])('says that containers change only after the fetched images are checked when %s', async (_name, fails, after) => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    const order: string[] = [];
    const step = (name: string) => { order.push(name); if (name === fails) throw new Error(`${name} failed`); };
    const base = mockSpawn.getMockImplementation()!;
    mockSpawn.mockImplementation((command: string, args: string[], opts: { cwd?: string }) => {
      if (args.includes('up')) step(args.includes('--no-start') ? 'image step' : 'up');
      return base(command, args, opts);
    });

    const outcome = ComposeService.getInstance(1).deployStack(
      'my-stack', undefined, false, { source: 'rollback', actor: null, beforeUp: () => step('containers change') },
      { pullServices: [], pullRefs: [], imagesFirst: 'pull', verifyPulled: async () => step('verify') },
    ).then(() => null, (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(3100);

    // A rollback puts the previous files back for a failure before that signal.
    expect(await outcome).toBe(fails && `${fails} failed`);
    expect(order).toEqual([...(fails === 'image step' ? ['image step'] : ['image step', 'verify']), ...after]);
  });

  it('runs up with pulls disabled when an interval policy is not due yet', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);

    const promise = ComposeService.getInstance(1)
      .deployStack('my-stack', undefined, false, undefined, { pullServices: [], pullRefs: [] });
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    const spawnArgs = mockSpawn.mock.calls.map((call) => call[1] as string[]);
    expect(spawnArgs.some((args) => args[1] === 'pull')).toBe(false);
    const upArgs = spawnArgs.find((args) => args.includes('up') && args.includes('--remove-orphans'));
    expect(upArgs).toEqual(expect.arrayContaining(['--pull', 'never']));
  });

  it('pulls an unattributed candidate by ref instead of refreshing the whole project', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);

    const promise = ComposeService.getInstance(1)
      .deployStack('my-stack', undefined, false, undefined, {
        pullServices: [],
        pullRefs: [{ ref: 'registry.example.com/hook:1' }, { ref: 'registry.example.com/hook:2', platform: 'linux/arm64' }],
        verifyPulled: vi.fn(async () => undefined),
      });
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    const commands = mockSpawn.mock.calls.map((call) => call[1] as string[]);
    expect(commands.some((args) => args.includes('compose') && args.includes('pull'))).toBe(false);
    expect(commands).toContainEqual(['pull', 'registry.example.com/hook:1']);
    expect(commands).toContainEqual(['pull', '--platform', 'linux/arm64', 'registry.example.com/hook:2']);
  });

  it('never runs up when the pulled image fails verification', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    const order: string[] = [];
    const base = mockSpawn.getMockImplementation()!;
    mockSpawn.mockImplementation((command: string, args: string[], opts: { cwd?: string }) => {
      if (args.includes('pull') && !args.includes('--ignore-buildable')) order.push('pull');
      if (args.includes('up') && args.includes('--remove-orphans')) order.push('up');
      return base(command, args, opts);
    });
    const verifyPulled = vi.fn(async () => { throw new Error('candidate moved'); });

    const error = await ComposeService.getInstance(1)
      .deployStack('my-stack', undefined, false, undefined, {
        pullServices: ['web'],
        pullRefs: [],
        verifyPulled,
      })
      .then(() => null, (e: Error) => e);

    expect(error?.message).toBe('candidate moved');
    // The block lands before any container is replaced, and before legacy
    // orphans are removed.
    expect(order).toEqual(['pull']);
    expect(mockGetLegacyOrphanContainersByStack).not.toHaveBeenCalled();
  });

  it('abandons the atomic generation and throws the fence refusal itself when a compose file the up names is fenced', async () => {
    const { DataRestoreFenceError, isDataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    // The argv check sits where the up's argv is assembled, beside this guard:
    // the refusal lands there, before Compose is handed the up.
    mockAssertComposeInputs.mockImplementation(async (opts: unknown) => {
      const { invocation } = opts as { invocation: string[] };
      if (invocation.includes('up')) throw new DataRestoreFenceError('/srv/data', 'browse', 'directory');
    });
    try {
      const error = await ComposeService.getInstance(1).deployStack('my-stack', undefined, true).then(() => null, (e: unknown) => e);
      expect(isDataRestoreFenceError(error)).toBe(true);
      expect(getComposeRollbackInfo(error)).toBeNull();
      expect(mockAbandon).toHaveBeenCalledWith('recovery-1');
      expect(mockCompensateWithCandidate).not.toHaveBeenCalled();
      expect(mockSpawn.mock.calls.some(([, args]) => (args as string[]).includes('up'))).toBe(false);
    } finally {
      mockAssertComposeInputs.mockReset().mockResolvedValue(undefined);
    }
  });

  it('keeps the original error and says why when a data restore fence refused the rollback', async () => {
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([{
      Id: 'crashed-c1',
      State: 'exited',
      Labels: { 'com.docker.compose.project': 'my-stack' },
    }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    const fence = new DataRestoreFenceError('/srv/data', 'browse', 'directory');
    mockCompensateWithCandidate.mockRejectedValueOnce(fence);

    const result = ComposeService.getInstance(1).deployStack('my-stack', undefined, true).then(() => null, (e: Error) => e);
    await vi.runAllTimersAsync();
    const error = await result;
    expect(error!.message).toContain('CONTAINER_CRASHED');
    expect(error!.message).toContain(`The rollback did not run: ${fence.message}`);
    expect(getComposeRollbackInfo(error)).toEqual({ attempted: true, rolledBack: false });
  });

  it('abandons the atomic generation on a candidate block instead of compensating a runtime nothing replaced', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    const verifyPulled = vi.fn(async () => {
      throw Object.assign(new Error('candidate moved'), { name: 'PulledCandidateBlockedError' });
    });

    await expect(ComposeService.getInstance(1)
      .deployStack('my-stack', undefined, true, undefined, {
        pullServices: ['web'], pullRefs: [], verifyPulled,
      }))
      .rejects.toThrow('candidate moved');

    expect(mockAbandon).toHaveBeenCalledWith('recovery-1');
    expect(mockCompensateWithCandidate).not.toHaveBeenCalled();
  });

  it('captures recovery generation when atomic=true', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);

    const svc = ComposeService.getInstance(1);
    const promise = svc.deployStack('my-stack', undefined, true);

    await vi.advanceTimersByTimeAsync(3100);
    const result = await promise;

    expect(result).toEqual({ recoveryId: 'recovery-1', deployedGenerationId: null, gitopsOperationId: null });
    expect(mockCaptureCandidate).toHaveBeenCalledWith(expect.objectContaining({
      stackName: 'my-stack',
      operationKind: 'deployment',
      createdBy: 'atomic-deploy',
    }));
    expect(mockHandoff).toHaveBeenCalled();
    expect(mockMarkImmediateVerified).toHaveBeenCalledWith('recovery-1');
  });

  it('retires the stack service-recovery snapshots on success, atomic or not', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);

    const svc = ComposeService.getInstance(1);
    const atomic = svc.deployStack('my-stack', undefined, true);
    await vi.advanceTimersByTimeAsync(3100);
    await atomic;
    expect(mockInvalidateActiveServiceRecoveries).toHaveBeenCalledWith(1, 'my-stack');

    // A deploy without a rollback generation still replaced every service's
    // image, so the per-service snapshots are just as stale.
    mockInvalidateActiveServiceRecoveries.mockClear();
    const plain = svc.deployStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);
    await plain;
    expect(mockInvalidateActiveServiceRecoveries).toHaveBeenCalledWith(1, 'my-stack');
  });

  it('leaves the stack service-recovery snapshots alone when the deploy fails', async () => {
    setupAutoCloseSpawn();
    mockSpawn.mockImplementation(() => { const e = new Error('compose failed'); (e as unknown as { code?: number }).code = 1; throw e; });

    await expect(ComposeService.getInstance(1).deployStack('my-stack', undefined, true)).rejects.toThrow();
    expect(mockInvalidateActiveServiceRecoveries).not.toHaveBeenCalled();
  });

  it('still reports the deploy as successful when retiring stale recoveries fails', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockInvalidateActiveServiceRecoveries.mockImplementationOnce(() => {
      throw new Error('recovery table is locked');
    });

    const svc = ComposeService.getInstance(1);
    const promise = svc.deployStack('my-stack', undefined, true);
    await vi.advanceTimersByTimeAsync(3100);

    // The deploy landed and its evidence is recorded; failing to retire an offer
    // must not turn that into a failed deploy.
    await expect(promise).resolves.toMatchObject({ recoveryId: 'recovery-1' });
  });

  it('ends health gate observations before a stop or down runs, and never for a start', async () => {
    setupAutoCloseSpawn();
    const svc = ComposeService.getInstance(1);

    // Ordering is the point: the gate must be ended before Compose can change a
    // container, or a poll landing in the stop window records the deliberate
    // stop as a failed update.
    await svc.runCommand('my-stack', 'stop');
    expect(mockSupersedeForContainerOp).toHaveBeenCalledWith(1, 'my-stack', expect.stringContaining('stopped'));
    expect(mockSupersedeForContainerOp.mock.invocationCallOrder[0])
      .toBeLessThan(mockSpawn.mock.invocationCallOrder[0]);

    mockSupersedeForContainerOp.mockClear();
    await svc.runDown('my-stack');
    expect(mockSupersedeForContainerOp).toHaveBeenCalledWith(1, 'my-stack', expect.stringContaining('taken down'));

    // A start does not disturb the containers a gate is observing.
    mockSupersedeForContainerOp.mockClear();
    await svc.runCommand('my-stack', 'start');
    expect(mockSupersedeForContainerOp).not.toHaveBeenCalled();
  });

  it('ends the gates a completed deploy or update invalidated', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);

    const deploy = ComposeService.getInstance(1).deployStack('my-stack', undefined, true);
    await vi.advanceTimersByTimeAsync(3100);
    await deploy;
    // The callers that open a replacement gate supersede again a moment later;
    // this is what covers the ones that never do (fleet, labels, templates,
    // mesh, blueprint, scheduled deploy).
    expect(mockSupersedeForContainerOp).toHaveBeenCalledWith(1, 'my-stack', expect.stringContaining('redeployed'));
    // Still before Compose can replace a container, whichever route the
    // arguments took to get there.
    const up = mockSpawn.mock.calls.findIndex(([, args]) => (args as string[]).join(' ').includes('up -d'));
    expect(mockSupersedeForContainerOp.mock.invocationCallOrder[0])
      .toBeLessThan(mockSpawn.mock.invocationCallOrder[up]);
  });

  it('blocks deploy before backup when missing external networks need a prompt', async () => {
    const { MissingExternalNetworksError } = await import('../services/network/missingExternalNetworksError');
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'ok',
      autoCreateEnabled: false,
      stackName: 'my-stack',
      networks: [{
        name: 'arr-net',
        keys: ['arr'],
        declarations: [{ key: 'arr', driverKind: 'bridge', unsupportedFeatures: [] }],
        safe: true,
        unsupportedFeatures: [],
        creationSpec: { driver: 'bridge', options: 'default' },
      }],
      declaredExternalCount: 1,
    });

    const svc = ComposeService.getInstance(1);
    await expect(svc.deployStack('my-stack', undefined, true)).rejects.toBeInstanceOf(MissingExternalNetworksError);
    expect(mockCaptureCandidate).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockAddNotificationHistory).not.toHaveBeenCalled();
  });

  it('surfaces the resolver\'s render diagnosis instead of a generic sentence', async () => {
    const { MissingExternalNetworksError } = await import('../services/network/missingExternalNetworksError');
    // What the resolver reports for a compose file Docker Compose refuses,
    // e.g. a malformed port spec. The operator has to be told what to fix.
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'render_unavailable',
      autoCreateEnabled: false,
      stackName: 'my-stack',
      networks: [],
      declaredExternalCount: 0,
      renderError: 'Sencho could not render the effective Compose model: invalid proto: udp/tcp. Check the compose and env files.',
    });

    const svc = ComposeService.getInstance(1);
    const thrown = await svc.deployStack('my-stack', undefined, true).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(MissingExternalNetworksError);
    expect((thrown as Error).message).toContain('invalid proto: udp/tcp');
    expect((thrown as Error).message).not.toContain('could not render this stack');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('falls back to the generic render sentence when the resolver gives none', async () => {
    const { MissingExternalNetworksError } = await import('../services/network/missingExternalNetworksError');
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'render_unavailable',
      autoCreateEnabled: false,
      stackName: 'my-stack',
      networks: [],
      declaredExternalCount: 0,
    });

    const svc = ComposeService.getInstance(1);
    const thrown = await svc.deployStack('my-stack', undefined, true).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(MissingExternalNetworksError);
    expect((thrown as Error).message).toBe(
      'Sencho could not render this stack\'s Compose model to check external networks.',
    );
  });

  it('auto-creates safe missing networks and records history-only activity', async () => {
    const missing = [{
      name: 'arr-net',
      keys: ['arr'],
      declarations: [{ key: 'arr', driverKind: 'bridge' as const, unsupportedFeatures: [] as const }],
      safe: true,
      unsupportedFeatures: [] as const,
      creationSpec: { driver: 'bridge' as const, options: 'default' as const },
    }];
    mockResolveMissingExternalNetworks
      .mockResolvedValueOnce({
        status: 'ok',
        autoCreateEnabled: true,
        stackName: 'my-stack',
        networks: missing,
        declaredExternalCount: 1,
      })
      .mockResolvedValueOnce({
        status: 'ok',
        autoCreateEnabled: true,
        stackName: 'my-stack',
        networks: [],
        declaredExternalCount: 1,
      });
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);

    const svc = ComposeService.getInstance(1);
    const promise = svc.deployStack(
      'my-stack',
      undefined,
      true,
      { source: 'scheduler', actor: 'system:scheduler' },
    );
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(mockCreateNetwork).toHaveBeenCalledWith({ Name: 'arr-net', Driver: 'bridge' });
    expect(mockAddNotificationHistory).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        category: 'network_auto_created',
        level: 'info',
        actor_username: 'system:scheduler',
        stack_name: 'my-stack',
      }),
    );
    expect(mockCaptureCandidate).toHaveBeenCalled();
  });

  it('does not wrap a missing-external prompt in ComposeRollbackError when atomic', async () => {
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'ok',
      autoCreateEnabled: false,
      stackName: 'my-stack',
      networks: [{
        name: 'arr-net',
        keys: ['arr'],
        declarations: [{ key: 'arr', driverKind: 'bridge', unsupportedFeatures: [] }],
        safe: true,
        unsupportedFeatures: [],
        creationSpec: { driver: 'bridge', options: 'default' },
      }],
      declaredExternalCount: 1,
    });

    const svc = ComposeService.getInstance(1);
    const error = await svc.deployStack('my-stack', undefined, true).then(() => null, (e: Error) => e);
    expect(getComposeRollbackInfo(error)).toBeNull();
    expect(error?.name).toBe('MissingExternalNetworksError');
  });

  it('aborts atomic deploy before docker side effects when capture fails', async () => {
    mockCaptureCandidate.mockRejectedValueOnce(new Error('disk full'));

    const svc = ComposeService.getInstance(1);

    await expect(svc.deployStack('my-stack', undefined, true)).rejects.toThrow('disk full');
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockGetLegacyOrphanContainersByStack).not.toHaveBeenCalled();
  });

  it('throws sanitized CONTAINER_CRASHED when exited container has non-zero exit code', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([{
      Id: 'crashed-c1',
      State: 'exited',
      Labels: { 'com.docker.compose.project': 'my-stack' },
    }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    mockContainerLogs.mockResolvedValue(Buffer.from('SECRET_TOKEN=leaked'));

    const svc = ComposeService.getInstance(1);
    // Attach catch handler immediately so rejection is never "unhandled"
    const result = svc.deployStack('my-stack').then(() => null, (e: Error) => e);

    await vi.runAllTimersAsync();
    const error = await result;
    expect(error).not.toBeNull();
    expect(error!.message).toContain('CONTAINER_CRASHED');
    expect(error!.message).not.toContain('SECRET_TOKEN');
    expect(mockContainerLogs).not.toHaveBeenCalled();
  });

  it.each(['deployStack', 'updateStack'] as const)('does not take a failed pre_start hook for a crash of %s', async (run) => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([{
      Id: 'hook-1', State: 'exited', Labels: { 'com.docker.compose.project': 'my-stack', 'com.docker.compose.hook': 'pre_start' },
    }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    const done = ComposeService.getInstance(1)[run]('my-stack').then(() => null, (e: Error) => e);
    await vi.runAllTimersAsync();
    expect(await done).toBeNull();
  });

  it('rolls back on failure when atomic=true', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([{
      Id: 'crashed-c1',
      State: 'exited',
      Labels: { 'com.docker.compose.project': 'my-stack' },
    }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    mockContainerLogs.mockResolvedValue(Buffer.from('Error'));

    const svc = ComposeService.getInstance(1);
    const result = svc.deployStack('my-stack', undefined, true).then(() => null, (e: Error) => e);

    await vi.runAllTimersAsync();
    const error = await result;
    expect(error).not.toBeNull();
    expect(error!.message).toContain('CONTAINER_CRASHED');
    expect(getComposeRollbackInfo(error)).toEqual({ attempted: true, rolledBack: true });
    expect(mockCompensateWithCandidate).toHaveBeenCalledWith('recovery-1', expect.any(Function), undefined, expect.any(Function));
  });

  it('reports rollback failure when atomic restore fails', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([{
      Id: 'crashed-c1',
      State: 'exited',
      Labels: { 'com.docker.compose.project': 'my-stack' },
    }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    mockCompensateWithCandidate.mockResolvedValueOnce(false);

    const svc = ComposeService.getInstance(1);
    const result = svc.deployStack('my-stack', undefined, true).then(() => null, (e: Error) => e);

    await vi.runAllTimersAsync();
    const error = await result;
    expect(error).not.toBeNull();
    expect(getComposeRollbackInfo(error)).toEqual({ attempted: true, rolledBack: false });
  });

  it('wraps a missing hold tag as rolledBack=false without replacing the original error', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([{
      Id: 'crashed-c1',
      State: 'exited',
      Labels: { 'com.docker.compose.project': 'my-stack' },
    }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    mockCompensateWithCandidate.mockRejectedValueOnce(
      Object.assign(new Error('Held recovery image is missing'), { code: 'HELD_IMAGE_MISSING' }),
    );

    const svc = ComposeService.getInstance(1);
    const result = svc.deployStack('my-stack', undefined, true).then(() => null, (e: Error) => e);

    await vi.runAllTimersAsync();
    const error = await result;
    expect(error).not.toBeNull();
    expect(error!.message).toContain('CONTAINER_CRASHED');
    expect(getComposeRollbackInfo(error)).toEqual({ attempted: true, rolledBack: false });
  });

  it.each(['RECOVERY_PROBE_FAILED', 'RECOVERY_UP_FAILED', 'HELD_IMAGE_MISSING'])('says after the original error what a rollback that failed with %s left running', async (code) => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([{
      Id: 'crashed-c1',
      State: 'exited',
      Labels: { 'com.docker.compose.project': 'my-stack' },
    }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    mockCompensateWithCandidate.mockRejectedValueOnce(
      Object.assign(new Error('a value from the project'), { code, runtimeNote: 'Containers still run (container ids: c2).' }),
    );

    const svc = ComposeService.getInstance(1);
    const result = svc.deployStack('my-stack', undefined, true).then(() => null, (e: Error) => e);

    await vi.runAllTimersAsync();
    const error = await result;
    expect(error!.message).toMatch(/^CONTAINER_CRASHED[^]* The rollback did not bring the previous version back\. Containers still run \(container ids: c2\)\.$/);
    expect(error!.message).not.toContain('a value from the project');
    expect(getComposeRollbackInfo(error)).toEqual({ attempted: true, rolledBack: false });
  });

  it('keeps the original error and says why when the Docker endpoint guard refused the rollback', async () => {
    const { DockerEndpointProtectedError } = await import('../helpers/dockerEndpointError');
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([{
      Id: 'crashed-c1',
      State: 'exited',
      Labels: { 'com.docker.compose.project': 'my-stack' },
    }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    mockCompensateWithCandidate.mockRejectedValueOnce(
      new DockerEndpointProtectedError({ reason: 'provider', service: 'socket-proxy', message: 'Service "socket-proxy" carries the Docker connection.' }),
    );

    const svc = ComposeService.getInstance(1);
    const result = svc.deployStack('my-stack', undefined, true).then(() => null, (e: Error) => e);

    await vi.runAllTimersAsync();
    const error = await result;
    expect(error).not.toBeNull();
    expect(error!.message).toContain('CONTAINER_CRASHED');
    expect(error!.message).toContain('The rollback did not run: Service "socket-proxy" carries the Docker connection.');
    expect(getComposeRollbackInfo(error)).toEqual({ attempted: true, rolledBack: false });
  });

  it.each([
    ['deploy', (svc: ComposeService) => svc.deployStack('my-stack', undefined, true)],
    ['update', (svc: ComposeService) => svc.updateStack('my-stack')],
  ])('keeps why the %s failed when the policy refused the rollback', async (_name, run) => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([{
      Id: 'crashed-c1',
      State: 'exited',
      Labels: { 'com.docker.compose.project': 'my-stack' },
    }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    mockCompensateWithCandidate.mockRejectedValueOnce(
      Object.assign(new Error('Policy "no-criticals" blocked rollback'), { code: 'ROLLBACK_PROHIBITED' }),
    );

    const result = run(ComposeService.getInstance(1)).then(() => null, (e: Error) => e);
    await vi.runAllTimersAsync();
    const error = await result;
    expect(error!.message).toContain('CONTAINER_CRASHED');
    expect(error!.message).toContain('The rollback did not run: Policy "no-criticals" blocked rollback');
    expect(getComposeRollbackInfo(error)).toEqual({ attempted: true, rolledBack: false });
  });

  describe.each([
    ['deploy', (svc: ComposeService) => svc.deployStack('my-stack', undefined, true)],
    ['update', (svc: ComposeService) => svc.updateStack('my-stack')],
  ] as const)('a link or a failed copy that stops the rollback of a failed %s', (_name, run) => {
    async function failWith(rollbackError: Error): Promise<Error> {
      setupAutoCloseSpawn();
      mockListContainers.mockResolvedValue([{
        Id: 'crashed-c1',
        State: 'exited',
        Labels: { 'com.docker.compose.project': 'my-stack' },
      }]);
      mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
      mockCompensateWithCandidate.mockRejectedValueOnce(rollbackError);
      const result = run(ComposeService.getInstance(1)).then(() => null, (e: Error) => e);
      await vi.runAllTimersAsync();
      const error = await result;
      expect(error!.message).toContain('CONTAINER_CRASHED');
      expect(getComposeRollbackInfo(error)).toEqual({ attempted: true, rolledBack: false });
      return error!;
    }
    async function linkRefusal(): Promise<Error> {
      const { RestoreLinkRefusedError } = await import('../helpers/restoreLinkRefusal');
      return new RestoreLinkRefusedError('compose.yaml', 'other_stack');
    }
    async function copyFailure(areKeptFilesBack: boolean): Promise<Error> {
      const { RollbackCopyError } = await import('../helpers/keptFilesNote');
      return new RollbackCopyError('.env', Object.assign(new Error('full'), { code: 'ENOSPC' }), areKeptFilesBack);
    }

    it('is told without the claim that the rollback did not run, once files had been kept', async () => {
      const { linkRefusalAfterKeep, RestoreLinkRefusedError } = await import('../helpers/restoreLinkRefusal');
      const late = new RestoreLinkRefusedError('compose.yaml', 'other_stack');
      late.message = linkRefusalAfterKeep(late);
      for (const reason of [late, await copyFailure(false)]) {
        const { message } = await failWith(Object.assign(reason, { failureClass: 'post_mutation' }));
        expect(message).toContain(`The rollback did not bring the previous version back. ${reason.message}`);
        expect(message).not.toContain('did not run');
        expect(message).not.toMatch(/no files were (?:written|changed)/i);
      }
    });

    it('is told as a rollback that did not run when nothing was changed', async () => {
      const link = await failWith(Object.assign(await linkRefusal(), { failureClass: 'pre_mutation' }));
      expect(link.message).toContain('The rollback did not run: "compose.yaml" is reached through a link into another stack, so no files were written.');
      const copy = await failWith(Object.assign(await copyFailure(true), { failureClass: 'pre_mutation' }));
      expect(copy.message).toContain('The rollback did not run, so the version that failed is still in place. Sencho could not keep a copy of ".env"');
    });
  });

  it('does not roll back when atomic=false', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([{
      Id: 'crashed-c1',
      State: 'exited',
    }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    mockContainerLogs.mockResolvedValue(Buffer.from('Error'));

    const svc = ComposeService.getInstance(1);
    const result = svc.deployStack('my-stack', undefined, false).then(() => null, (e: Error) => e);

    await vi.runAllTimersAsync();
    const error = await result;
    expect(error).not.toBeNull();
    expect(error!.message).toContain('CONTAINER_CRASHED');
    expect(mockRestoreStackFiles).not.toHaveBeenCalled();
  });

  // The Git dispatch settlement correlates a failed deploy to its GitOps
  // operation by reading the id ComposeService stamps on the error before
  // rethrowing. These tests spy the private tracking opener directly (the
  // suite's mocked DatabaseService never yields a live application for the
  // real store), so what they pin is the stamping contract on both rethrow
  // arms, not the store lookups behind it. GitOpsDeployHandle is imported
  // from the production module, so the spy cannot drift from its shape.
  function mockTrackedDeploy(handle: GitOpsDeployHandle | null) {
    return vi.spyOn(
      ComposeService.prototype as unknown as {
        beginGitOpsDeploy: (stackName: string) => GitOpsDeployHandle | null;
      },
      'beginGitOpsDeploy',
    ).mockReturnValue(handle);
  }
  const trackedHandle = (): GitOpsDeployHandle => ({
    generationId: 'gen-1',
    gitopsOperationId: 'deploy-op-tracked',
    bound: vi.fn(),
    failed: vi.fn(),
  });

  it('stamps the GitOps deploy operation id on a failed plain deploy error', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([{ Id: 'crashed-c1', State: 'exited' }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    mockContainerLogs.mockResolvedValue(Buffer.from('Error'));
    const spy = mockTrackedDeploy(trackedHandle());

    try {
      const svc = ComposeService.getInstance(1);
      const result = svc.deployStack('my-stack').then(() => null, (e: Error) => e);

      await vi.runAllTimersAsync();
      const error = await result;
      expect((error as Error & { gitopsDeployOperationId?: string }).gitopsDeployOperationId)
        .toBe('deploy-op-tracked');
    } finally {
      spy.mockRestore();
    }
  });

  it('stamps the GitOps deploy operation id on the atomic rollback wrapper', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([{
      Id: 'crashed-c1',
      State: 'exited',
      Labels: { 'com.docker.compose.project': 'my-stack' },
    }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    mockContainerLogs.mockResolvedValue(Buffer.from('Error'));
    const spy = mockTrackedDeploy(trackedHandle());

    try {
      const svc = ComposeService.getInstance(1);
      const result = svc.deployStack('my-stack', undefined, true).then(() => null, (e: Error) => e);

      await vi.runAllTimersAsync();
      const error = await result;
      expect(getComposeRollbackInfo(error)).toEqual({ attempted: true, rolledBack: true });
      // The caller catches the wrapper, not the inner error, so the id must be
      // mirrored onto the wrapper itself.
      expect((error as Error & { gitopsDeployOperationId?: string }).gitopsDeployOperationId)
        .toBe('deploy-op-tracked');
    } finally {
      spy.mockRestore();
    }
  });

  it('stamps the GitOps deploy operation id on a failed update error', async () => {
    // updateStack opens its GitOps deploy handle immediately before the
    // recreate, so the same crashed-container probe its post-mutation path
    // reaches must carry the id too: the stamp is mirrored on this seam so
    // any caller correlating a failed deploy reads it off the thrown error
    // whichever mutation method ran.
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([{ Id: 'crashed-c1', State: 'exited' }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    mockContainerLogs.mockResolvedValue(Buffer.from('Error'));
    const spy = mockTrackedDeploy(trackedHandle());

    try {
      const svc = ComposeService.getInstance(1);
      const result = svc.updateStack('my-stack').then(() => null, (e: Error) => e);

      await vi.runAllTimersAsync();
      const error = await result;
      expect((error as Error).message).toContain('CONTAINER_CRASHED');
      expect((error as Error & { gitopsDeployOperationId?: string }).gitopsDeployOperationId)
        .toBe('deploy-op-tracked');
    } finally {
      spy.mockRestore();
    }
  });

  it('opens no GitOps deploy for a deploy a data restore fence refuses up front, atomic or not, and starts no Compose process', async () => {
    const { DataRestoreFenceError, isDataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    setupAutoCloseSpawn();
    const handle = trackedHandle();
    const spy = mockTrackedDeploy(handle);
    mockRefuseIfComposeFenced.mockRejectedValue(new DataRestoreFenceError('/srv/data', 'browse', 'directory'));
    try {
      for (const atomic of [true, false]) {
        const error = await ComposeService.getInstance(1).deployStack('my-stack', undefined, atomic).then(() => null, (e: unknown) => e);
        expect(isDataRestoreFenceError(error), `atomic=${atomic}`).toBe(true);
      }
      expect(mockRefuseIfComposeFenced).toHaveBeenCalledWith('my-stack', { pinsComposeFiles: false });
      expect(spy).not.toHaveBeenCalled();
      expect(handle.failed).not.toHaveBeenCalled();
      expect(mockCaptureCandidate).not.toHaveBeenCalled();
      expect(mockEvaluateDockerEndpointGuard).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('asks a digest-pinned deploy for the root and the override it names', async () => {
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    mockRefuseIfComposeFenced.mockRejectedValue(new DataRestoreFenceError('/srv/data', 'browse', 'directory'));
    await ComposeService.getInstance(1)
      .deployStack('my-stack', undefined, false, { source: 'manual', actor: null, digestPins: { web: `nginx@sha256:${'a'.repeat(64)}` } } as never)
      .catch(() => undefined);
    expect(mockRefuseIfComposeFenced).toHaveBeenCalledWith('my-stack', { pinsComposeFiles: true });
  });

  it('opens no GitOps deploy for an update whose up a data restore fence refuses, and does not compensate it', async () => {
    const { DataRestoreFenceError, isDataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    const handle = trackedHandle();
    const spy = mockTrackedDeploy(handle);
    // The up-front ask passed; the fence is recorded by the time the up's argv is assembled.
    mockAssertComposeInputs.mockImplementation(async (opts: unknown) => {
      const { invocation } = opts as { invocation: string[] };
      if (invocation.includes('up')) throw new DataRestoreFenceError('/srv/data', 'browse', 'directory');
    });
    try {
      const error = await ComposeService.getInstance(1).updateStack('my-stack').then(() => null, (e: unknown) => e);
      expect(isDataRestoreFenceError(error)).toBe(true);
      expect(spy).not.toHaveBeenCalled();
      expect(handle.failed).not.toHaveBeenCalled();
      expect(mockCompensateWithCandidate).not.toHaveBeenCalled();
      expect(mockAbandon).toHaveBeenCalled();
      expect(mockSpawn.mock.calls.some(([, args]) => (args as string[]).includes('up'))).toBe(false);
    } finally {
      spy.mockRestore();
      mockAssertComposeInputs.mockReset().mockResolvedValue(undefined);
    }
  });

  /** An overlay deploy goes no further unless the render of its up names a project. */
  const READABLE_RENDER = { rendered: JSON.stringify({ name: 'my-stack', services: {} }), stderr: '', code: 0, timedOut: false };

  // A deploy against a GitOps decrypt overlay runs Compose over decrypted
  // secret files, and Compose echoes interpolated values back in its
  // diagnostics (`unable to get image 'audit-...?': invalid reference
  // format`). Nothing about that text is recognisable as a secret, so the
  // whole subprocess output is withheld for the life of the operation rather
  // than filtered. The control below pins the other side of the same
  // boundary: a deploy without an overlay still reports Compose's words.
  const leakingDiagnostic = 'unable to get image \'audit-decrypted-value-marker:?\': invalid reference format';

  async function runFailingDeploy(
    ctx?: { source: 'git_apply'; overlayDir: string },
  ): Promise<{ error: Error | null; streamed: string }> {
    const proc = createMockProcess();
    const failing = new Promise<void>((started) => {
      mockSpawn.mockImplementation((_command: string, args: string[]) => {
        if (args.includes('up')) {
          started();
          return proc;
        }
        const read = createMockProcess();
        void Promise.resolve().then(() => read.emit('close', 0));
        return read;
      });
    });
    mockGetGlobalSettings.mockReturnValue({});
    mockGetLegacyOrphanContainersByStack.mockResolvedValue([]);
    // An overlay deploy renders for its claim check; the process that fails is the first up.
    const render = vi.spyOn(ComposeService.prototype, 'renderConfig')
      .mockResolvedValue(READABLE_RENDER);
    const ws = createMockWs();

    const result = ComposeService.getInstance(1)
      .deployStack('my-stack', ws, false, ctx)
      .then(() => null, (e: Error) => e);

    await failing;
    proc.stderr.emit('data', Buffer.from(`${leakingDiagnostic}\n`));
    proc.emit('close', 1);

    const error = await result;
    render.mockRestore();
    const streamed = ws.send.mock.calls.map((call) => String(call[0])).join('');
    return { error, streamed };
  }

  it('withholds Compose output when the deploy runs against a decrypt overlay', async () => {
    const { error, streamed } = await runFailingDeploy({
      source: 'git_apply',
      overlayDir: path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1'),
    });
    expect(error?.message).toBe(WITHHELD_DECRYPTED_COMPOSE_OUTPUT);
    expect(streamed).not.toContain('audit-decrypted-value-marker');
    // Sencho's own framing still reaches the operator: it names no secret.
    expect(streamed).toContain('Command exited with code 1');
  });

  it('still surfaces the Compose diagnostic when no decrypt overlay is in play', async () => {
    const { error, streamed } = await runFailingDeploy();
    expect(error?.message).toContain(leakingDiagnostic);
    expect(streamed).toContain(leakingDiagnostic);
  });

  it.each([
    ['names an image it pulls by reference', false, '=== Pulling web:decrypted-tag ==='],
    ['does not name it when the deploy runs against a decrypt overlay', true, '=== Pulling an image ==='],
  ])('%s', async (_name, withOverlay, heading) => {
    const render = vi.spyOn(ComposeService.prototype, 'renderConfig').mockResolvedValue(READABLE_RENDER);
    setupAutoCloseSpawn(0);
    mockListContainers.mockResolvedValue([]);
    const ws = createMockWs();
    const ctx = withOverlay
      ? { source: 'git_apply' as const, overlayDir: path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1') }
      : undefined;

    await ComposeService.getInstance(1)
      .deployStack('my-stack', ws, false, ctx, { pullServices: [], pullRefs: [{ ref: 'web:decrypted-tag' }] });

    const streamed = ws.send.mock.calls.map((call) => String(call[0])).join('');
    render.mockRestore();
    expect(streamed).toContain(heading);
    expect(streamed.includes('decrypted-tag')).toBe(!withOverlay);
  });

  // The external-network gate renders the Compose model before `up`. On a Git
  // deploy the model the deploy will use is the decrypt overlay's, so the gate
  // has to read that one: a live render resolves typed values (a published
  // port, an external network name) out of ciphertext and refuses a deploy
  // whose own model already validated.
  it('gates external networks on the overlay the deploy runs Compose in', async () => {
    const render = vi.spyOn(ComposeService.prototype, 'renderConfig').mockResolvedValue(READABLE_RENDER);
    setupAutoCloseSpawn(0);
    mockListContainers.mockResolvedValue([]);
    const overlayDir = path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1');

    await ComposeService.getInstance(1).deployStack('my-stack', undefined, false, {
      source: 'git_apply',
      overlayDir,
    });

    expect(mockResolveMissingExternalNetworks).toHaveBeenCalledWith(1, 'my-stack', {
      stackDirOverride: overlayDir,
    });
    render.mockRestore();
  });

  it('surfaces the withheld render text, not Compose words, when the gate cannot read the model', async () => {
    mockListContainers.mockResolvedValue([]);
    mockResolveMissingExternalNetworks.mockResolvedValue({
      status: 'render_unavailable',
      autoCreateEnabled: false,
      stackName: 'my-stack',
      networks: [],
      declaredExternalCount: 0,
      renderError: WITHHELD_DECRYPTED_RENDER_OUTPUT,
    });
    const render = vi.spyOn(ComposeService.prototype, 'renderConfig')
      .mockResolvedValue(READABLE_RENDER);

    const error = await ComposeService.getInstance(1)
      .deployStack('my-stack', undefined, false, {
        source: 'git_apply',
        overlayDir: path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1'),
      })
      .then(() => null, (e: Error) => e);
    render.mockRestore();

    expect(error?.message).toBe(WITHHELD_DECRYPTED_RENDER_OUTPUT);
    expect(error?.message).not.toContain('audit-decrypted-value-marker');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('gates external networks on the live project when no overlay is in play', async () => {
    setupAutoCloseSpawn(0);
    mockListContainers.mockResolvedValue([]);

    await ComposeService.getInstance(1).deployStack('my-stack');

    expect(mockResolveMissingExternalNetworks).toHaveBeenCalledWith(1, 'my-stack', {
      stackDirOverride: undefined,
    });
  });

  // The required-variable guard spawns its own `config --quiet` instead of going
  // through execute, so the overlay-substitution boundary does not come for
  // free: that render reads plaintext secrets, and a `:?` message is itself
  // interpolated, so Compose prints a decrypted value inside the very phrase the
  // name-only parser keys on. The guard must refuse on the exit code alone.
  const nestedGuardDiagnostic =
    'required variable MISSING is missing a value: required variable audit-decrypted-value-marker is missing\n';

  async function runOverlayGuardDeploy(): Promise<Error> {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    mockGetGlobalSettings.mockReturnValue({ env_block_deploy_on_missing_required: '1' });

    const result = ComposeService.getInstance(1)
      .deployStack('my-stack', undefined, false, {
        source: 'git_apply',
        overlayDir: path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1'),
      })
      .then(() => null, (e: Error) => e);

    await waitForSpawn();
    proc.stderr.emit('data', Buffer.from(nestedGuardDiagnostic));
    proc.emit('close', 1);

    try {
      const error = await result;
      expect(error).not.toBeNull();
      return error as Error;
    } finally {
      // The file's beforeEach clears call records but not implementations, so a
      // guard left on here would put an extra config render in front of every
      // later test.
      mockGetGlobalSettings.mockReturnValue({});
    }
  }

  it('refuses an overlay deploy whose variable check failed, without naming a variable', async () => {
    const error = await runOverlayGuardDeploy();

    expect(error.message).toBe(`Deploy blocked: ${WITHHELD_DECRYPTED_REQUIRED_ENV_OUTPUT}then deploy again.`);
    expect(error.message).not.toContain('audit-decrypted-value-marker');
    expect(error.message).not.toContain('MISSING');
    // The refusal came before anything was pulled, created, or started.
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockResolveMissingExternalNetworks).not.toHaveBeenCalled();
    // The variable check speaks before the endpoint guard: a render that fails on
    // a missing required variable is reported as that, not as an unreadable model.
    expect(mockEvaluateDockerEndpointGuard).not.toHaveBeenCalled();
    // The check is handed no stream to read at all, so the diagnostic could not
    // be collected even by a later change: this is not a promise about the code
    // that runs today, it is the shape of the spawn.
    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['config', '--quiet']),
      expect.objectContaining({ stdio: 'ignore' }),
    );
  });

  it('lets an overlay deploy through when its variable check resolved', async () => {
    const render = vi.spyOn(ComposeService.prototype, 'renderConfig').mockResolvedValue(READABLE_RENDER);
    mockListContainers.mockResolvedValue([]);
    setupAutoCloseSpawn(0);
    mockGetGlobalSettings.mockReturnValue({ env_block_deploy_on_missing_required: '1' });
    const overlayDir = path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1');

    try {
      await ComposeService.getInstance(1).deployStack('my-stack', undefined, false, {
        source: 'git_apply',
        overlayDir,
      });

      // Reaching the network gate is proof the guard let the deploy past: a
      // failing check would have refused it first.
      expect(mockResolveMissingExternalNetworks).toHaveBeenCalledWith(1, 'my-stack', {
        stackDirOverride: overlayDir,
      });
    } finally {
      mockGetGlobalSettings.mockReturnValue({});
    }
    render.mockRestore();
  });

  it('refuses rather than waits on an overlay variable check that never returns', async () => {
    // The check reads nothing but an exit code, so an unbounded one would hold
    // the deploy open with no diagnostic to explain the wait. A killed child
    // closes with no code, which the guard treats as a refusal.
    const proc = createMockProcess();
    proc.kill = vi.fn(() => {
      proc.emit('close', null);
      return true;
    });
    mockSpawn.mockReturnValue(proc);
    mockGetGlobalSettings.mockReturnValue({ env_block_deploy_on_missing_required: '1' });

    try {
      const result = ComposeService.getInstance(1)
        .deployStack('my-stack', undefined, false, {
          source: 'git_apply',
          overlayDir: path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1'),
        })
        .then(() => null, (e: Error) => e);

      await waitForSpawn();
      await vi.advanceTimersByTimeAsync(20_000);
      const error = await result;

      expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
      expect(error?.message).toBe(
        `Deploy blocked: ${WITHHELD_DECRYPTED_REQUIRED_ENV_OUTPUT}then deploy again.`,
      );
      expect(mockSpawn).toHaveBeenCalledTimes(1);
    } finally {
      mockGetGlobalSettings.mockReturnValue({});
    }
  });
});

// ── renderConfig: the decrypt-overlay preflight render ────────────────

describe('ComposeService - renderConfig over a decrypt overlay', () => {
  const overlayDir = path.join(gitSecretsAreaBase(), '1', 'my-stack', 'op-1');

  it('renders from the overlay working directory', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = ComposeService.getInstance(1).renderConfig('my-stack', { stackDirOverride: overlayDir });
    await waitForSpawn();
    proc.stdout.emit('data', Buffer.from(JSON.stringify({ name: 'my-stack', services: {}, networks: {} })));
    proc.emit('close', 0);
    const result = await promise;

    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['compose', 'config', '--format', 'json']),
      expect.objectContaining({ cwd: overlayDir }),
    );
    expect(result.rendered).toContain('my-stack');
  });

  it('pins the stack project name on the overlay render, the way the deploy does', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = ComposeService.getInstance(1).renderConfig('my-stack', { stackDirOverride: overlayDir });
    await waitForSpawn();
    proc.emit('close', 0);
    await promise;

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args.slice(0, 3)).toEqual(['compose', '-p', 'my-stack']);
  });

  it('leaves the live render without a project-name pin', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = ComposeService.getInstance(1).renderConfig('my-stack');
    await waitForSpawn();
    proc.emit('close', 0);
    await promise;

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args).not.toContain('-p');
  });

  it('withholds Compose stderr from the decrypted render while keeping the model', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = ComposeService.getInstance(1).renderConfig('my-stack', { stackDirOverride: overlayDir });
    await waitForSpawn();
    proc.stdout.emit('data', Buffer.from(JSON.stringify({ name: 'my-stack', services: {}, networks: {} })));
    proc.stderr.emit('data', Buffer.from('invalid IP address: audit-decrypted-value-marker'));
    proc.emit('close', 0);
    const result = await promise;

    expect(result.rendered).toContain('my-stack');
    expect(result.stderr).toBe('');
    expect(result.withheld).toBe(true);
    expect(JSON.stringify(result)).not.toContain('audit-decrypted-value-marker');
  });

  it('withholds a failed decrypted render, which is the failure a typed ciphertext value produces', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = ComposeService.getInstance(1).renderConfig('my-stack', { stackDirOverride: overlayDir });
    await waitForSpawn();
    proc.stderr.emit('data', Buffer.from('invalid IP address: audit-decrypted-value-marker'));
    proc.emit('close', 1);
    const result = await promise;

    expect(result.rendered).toBeNull();
    expect(result.stderr).toBe('');
    expect(result.withheld).toBe(true);
    expect(JSON.stringify(result)).not.toContain('audit-decrypted-value-marker');
  });

  it('reports no model for a decrypted render that exceeded the size limit', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = ComposeService.getInstance(1).renderConfig('my-stack', { stackDirOverride: overlayDir });
    await waitForSpawn();
    // Past the 5 MiB cap renderConfig enforces, with a decrypted value in it.
    proc.stdout.emit('data', Buffer.from(`"AUDIT_TOKEN":"audit-decrypted-value-marker${'x'.repeat(5 * 1024 * 1024)}"`));
    proc.emit('close', 0);
    const result = await promise;

    expect(result.rendered).toBeNull();
    expect(result.stderr).toBe('');
    expect(result.withheld).toBe(true);
    expect(JSON.stringify(result)).not.toContain('audit-decrypted-value-marker');
  });

  it('refuses a working directory outside the git-secrets area, before any spawn', async () => {
    mockSpawn.mockClear();

    await expect(
      ComposeService.getInstance(1).renderConfig('my-stack', { stackDirOverride: '/etc' }),
    ).rejects.toThrow('Invalid stack path');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('keeps reporting Compose stderr for a live render', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = ComposeService.getInstance(1).renderConfig('my-stack');
    await waitForSpawn();
    proc.stderr.emit('data', Buffer.from('invalid proto: udp/tcp'));
    proc.emit('close', 1);
    const result = await promise;

    expect(result.stderr).toBe('invalid proto: udp/tcp');
    expect(result.withheld).toBeUndefined();
  });

  it('returns a Sencho refusal instead of spawning Compose for an input that expands past the alias budget', async () => {
    mockSpawn.mockClear();
    mockAssertComposeInputs.mockRejectedValueOnce(
      new MockComposeExpansionRefusal('Compose file "compose.yaml" expands to more than 250,000 nodes through nested YAML aliases.'),
    );

    const result = await ComposeService.getInstance(1).renderConfig('my-stack');

    expect(result.rendered).toBeNull();
    expect(result.refusal).toContain('nested YAML aliases');
    // The refusal is Sencho's own text, not Compose's diagnostic, so it never
    // travels through the field readers trust as Compose output.
    expect(result.stderr).toBe('');
    expect(result.withheld).toBeUndefined();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('keeps the refusal visible on a decrypted render while withholding Compose diagnostics', async () => {
    mockAssertComposeInputs.mockRejectedValueOnce(new MockComposeExpansionRefusal('Compose file "compose.yaml" was refused.'));

    const result = await ComposeService.getInstance(1).renderConfig('my-stack', { stackDirOverride: overlayDir });

    expect(result.rendered).toBeNull();
    expect(result.refusal).toBe('Compose file "compose.yaml" was refused.');
    expect(result.stderr).toBe('');
    expect(result.withheld).toBe(true);
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

describe('ComposeService - alias-expansion guard on mutating invocations', () => {
  it('refuses a deploy/update invocation before Compose runs', async () => {
    mockSpawn.mockClear();
    mockAssertComposeInputs.mockRejectedValueOnce(
      new MockComposeExpansionRefusal('Compose file "compose.yaml" expands to more than 250,000 nodes through nested YAML aliases.'),
    );

    await expect(ComposeService.getInstance(1).validateExactComposeInvocation('my-stack'))
      .rejects.toThrow('nested YAML aliases');
    // The guard sees the whole invocation, so its env selection and project
    // directory are the ones the child would run with, not just the -f list.
    expect(mockAssertComposeInputs).toHaveBeenCalledWith(expect.objectContaining({
      invocation: expect.arrayContaining(['compose', 'config', '--quiet']),
    }));
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('refuses a captured recovery invocation, which bypasses the authored prefix', async () => {
    mockSpawn.mockClear();
    mockAssertComposeInputs.mockRejectedValueOnce(
      new MockComposeExpansionRefusal('Compose file "compose.yaml" expands to more than 250,000 nodes through nested YAML aliases.'),
    );
    const invocation = {
      composeArgsPrefix: ['-p', 'my-stack'],
      projectDirectory: null,
      projectName: 'my-stack',
    } as unknown as RollbackInvocationRecord;

    await expect(ComposeService.getInstance(1).buildComposeArgsWithRecoveryOverride(
      'my-stack',
      ['up', '-d'],
      null,
      invocation,
    )).rejects.toThrow('nested YAML aliases');
    // The captured prefix, not the authored one, is what the guard measures.
    expect(mockAssertComposeInputs).toHaveBeenCalledWith(expect.objectContaining({
      invocation: expect.arrayContaining(['compose', '-p', 'my-stack', 'up', '-d']),
    }));
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

// ── updateStack: build-aware ───────────────────────────────────────────

describe('ComposeService - updateStack build-aware', () => {
  it('runs build --pull, pull --ignore-buildable, and up when build services exist', async () => {
    mockLoadStackBuildServices.mockResolvedValueOnce(['app']);
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);

    const svc = ComposeService.getInstance(1);
    const promise = svc.updateStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    const spawnArgs = mockSpawn.mock.calls.map(c => c[1] as string[]);
    expect(spawnArgs.some(args => args.includes('build') && args.includes('--pull'))).toBe(true);
    expect(spawnArgs.some(args => args.includes('pull') && args.includes('--ignore-buildable'))).toBe(true);
    const upArgs = spawnArgs.find(args => args.includes('up') && args.includes('-d'));
    expect(upArgs).toEqual(expect.arrayContaining(['up', '-d', '--pull', 'never', '--no-build']));
  });

  it('runs plain pull + up when no build services exist', async () => {
    mockLoadStackBuildServices.mockResolvedValueOnce([]);
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);

    const svc = ComposeService.getInstance(1);
    const promise = svc.updateStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    const spawnArgs = mockSpawn.mock.calls.map(c => c[1] as string[]);
    expect(spawnArgs.some(args => args.includes('build'))).toBe(false);
    expect(spawnArgs.some(args => args.includes('pull') && !args.includes('--ignore-buildable'))).toBe(true);
    const upArgs = spawnArgs.find(args => args.includes('up') && args.includes('-d'));
    expect(upArgs).toEqual(expect.arrayContaining(['up', '-d', '--pull', 'never', '--no-build']));
  });

  it('recreates a build-backed service without pulling over the build', async () => {
    // `pull_policy: always` on a service that also builds would make `up` fetch
    // the registry image after the build, behind the gate that evaluated the
    // installed image.
    setupAutoCloseSpawn();

    await ComposeService.getInstance(1).updateService('my-stack', 'app', true);

    const spawnArgs = mockSpawn.mock.calls.map(c => c[1] as string[]);
    expect(spawnArgs.some(args => args.includes('build') && args.includes('app'))).toBe(true);
    const upArgs = spawnArgs.find(args => args.includes('up'));
    expect(upArgs).toEqual(expect.arrayContaining(['up', '-d', '--pull', 'never', '--no-build', 'app']));
  });

  it('recreates a pulled service without pulling it again', async () => {
    setupAutoCloseSpawn();

    await ComposeService.getInstance(1).updateService('my-stack', 'web', false);

    const spawnArgs = mockSpawn.mock.calls.map(c => c[1] as string[]);
    expect(spawnArgs.some(args => args.includes('pull') && args.includes('web'))).toBe(true);
    const upArgs = spawnArgs.find(args => args.includes('up'));
    expect(upArgs).toEqual(expect.arrayContaining(['up', '-d', '--pull', 'never', '--no-build', 'web']));
  });

  it('abandons recovery and leaves runtime untouched when acquire fails before handoff', async () => {
    mockLoadStackBuildServices.mockResolvedValueOnce(['app']);
    let spawnCount = 0;
    mockSpawn.mockImplementation(() => {
      spawnCount += 1;
      const proc = createMockProcess();
      Promise.resolve().then(() => proc.emit('close', spawnCount === 1 ? 1 : 0));
      return proc;
    });
    mockListContainers.mockResolvedValue([]);

    const svc = ComposeService.getInstance(1);
    const result = svc.updateStack('my-stack', undefined, true).then(() => null, (e: Error) => e);
    await vi.advanceTimersByTimeAsync(3100);
    const error = await result;

    expect(error).not.toBeNull();
    expect(mockAbandon).toHaveBeenCalledWith('recovery-1');
    expect(mockHandoff).not.toHaveBeenCalled();
    expect(mockRemoveContainers).not.toHaveBeenCalled();
    expect(mockCompensateWithCandidate).not.toHaveBeenCalled();
    const spawnArgs = mockSpawn.mock.calls.map(c => c[1] as string[]);
    expect(spawnArgs.some(args => args.includes('up'))).toBe(false);
  });
});

// ── pullStackImages: acquire images, reconcile nothing ─────────────────

describe('ComposeService - pullStackImages', () => {
  it('pulls with --ignore-buildable and never builds when build services exist', async () => {
    mockGetRegistries.mockReturnValue([]);
    mockLoadStackBuildServices.mockResolvedValueOnce(['app']);
    setupAutoCloseSpawn();

    const svc = ComposeService.getInstance(1);
    const promise = svc.pullStackImages('my-stack', allowingPolicy('my-stack'));
    await vi.advanceTimersByTimeAsync(3100);
    const result = await promise;

    expect(result).toEqual({ skippedBuildBacked: ['app'] });
    const spawnArgs = mockSpawn.mock.calls.map(c => c[1] as string[]);
    expect(spawnArgs).toHaveLength(1);
    expect(spawnArgs[0]).toContain('pull');
    expect(spawnArgs[0]).toContain('--ignore-buildable');
    expect(spawnArgs[0]).not.toContain('build');
    expect(spawnArgs[0]).not.toContain('up');
    // A successful pull opens no recovery generation either: the same four
    // recovery entry points the failure case asserts stay cold on this path.
    expect(mockCaptureCandidate).not.toHaveBeenCalled();
    expect(mockMarkAcquired).not.toHaveBeenCalled();
    expect(mockHandoff).not.toHaveBeenCalled();
    expect(mockAbandon).not.toHaveBeenCalled();
  });

  it('always passes --ignore-buildable, even when the skip list is empty', async () => {
    // The safety promise is "skip, never build", and it must not depend on
    // loadStackBuildServices having seen every build: declaration. A build:
    // that only compose.override.yaml declares is invisible to that scan, so
    // the flag is unconditional and the list is only the report.
    mockGetRegistries.mockReturnValue([]);
    mockLoadStackBuildServices.mockResolvedValueOnce([]);
    setupAutoCloseSpawn();

    const svc = ComposeService.getInstance(1);
    const promise = svc.pullStackImages('my-stack', allowingPolicy('my-stack'));
    await vi.advanceTimersByTimeAsync(3100);
    const result = await promise;

    expect(result).toEqual({ skippedBuildBacked: [] });
    const spawnArgs = mockSpawn.mock.calls.map(c => c[1] as string[]);
    expect(spawnArgs).toHaveLength(1);
    expect(spawnArgs[0]).toContain('pull');
    expect(spawnArgs[0]).toContain('--ignore-buildable');
    expect(spawnArgs[0]).not.toContain('build');
  });

  it('refuses the pull when a required env var is missing, without running it', async () => {
    // A pull resolves the same project a deploy would, so the operator gets the
    // same operator-facing missing-variable message rather than a raw compose
    // failure, and the pull itself never starts.
    mockGetRegistries.mockReturnValue([]);
    mockGetGlobalSettings.mockReturnValue({ env_block_deploy_on_missing_required: '1' });
    mockSpawn.mockImplementation(() => {
      const proc = createMockProcess();
      Promise.resolve().then(() => {
        proc.stderr.emit('data', Buffer.from('required variable "API_KEY" is missing'));
        proc.emit('close', 1);
      });
      return proc;
    });

    const svc = ComposeService.getInstance(1);
    // No "Deploy blocked:" prefix: the editor wraps this in its own
    // "Image pull failed:" prefix, and the remedy names the chosen action rather
    // than telling the operator to deploy, which is a different action.
    await expect(svc.pullStackImages('my-stack', allowingPolicy('my-stack'))).rejects.toThrow(
      'required environment variable API_KEY is missing. Define it in a .env or env_file, then run Save & Pull Images again.',
    );

    // Only the config render ran; nothing reached the pull.
    const spawnArgs = mockSpawn.mock.calls.map(c => c[1] as string[]);
    expect(spawnArgs.some(args => args.includes('config'))).toBe(true);
    expect(spawnArgs.some(args => args.includes('pull'))).toBe(false);
  });

  it('keeps the published deploy wording byte-identical on the default path', async () => {
    // This exact sentence is quoted verbatim in a published tutorial and burned
    // into two committed screenshots, so the deploy refusal is frozen copy. The
    // pull path passes its own wording and must not be able to shift this.
    mockGetGlobalSettings.mockReturnValue({ env_block_deploy_on_missing_required: '1' });
    mockSpawn.mockImplementation(() => {
      const proc = createMockProcess();
      Promise.resolve().then(() => {
        proc.stderr.emit('data', Buffer.from('required variable "DB_PASSWORD" is missing'));
        proc.emit('close', 1);
      });
      return proc;
    });

    const svc = ComposeService.getInstance(1);
    await expect(svc.validateStackForMutation('my-stack')).rejects.toThrow(
      'Deploy blocked: required environment variable DB_PASSWORD is missing. ' +
        'Define it in a .env or env_file, then deploy again.',
    );
  });

  it('still pulls when the required-env guard is switched off', async () => {
    // The guard is opt-in by setting, so the default path must be unaffected.
    mockGetRegistries.mockReturnValue([]);
    mockGetGlobalSettings.mockReturnValue({ env_block_deploy_on_missing_required: '0' });
    mockLoadStackBuildServices.mockResolvedValueOnce([]);
    setupAutoCloseSpawn();

    const svc = ComposeService.getInstance(1);
    const promise = svc.pullStackImages('my-stack', allowingPolicy('my-stack'));
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    const spawnArgs = mockSpawn.mock.calls.map(c => c[1] as string[]);
    expect(spawnArgs.some(args => args.includes('pull'))).toBe(true);
  });

  it('runs the pull under the registry-auth temp config when registries exist', async () => {
    mockGetRegistries.mockReturnValue([{ url: 'https://registry.example.com' }]);
    mockResolveDockerConfig.mockResolvedValue({
      config: { auths: { 'registry.example.com': { auth: 'dGVzdA==' } } },
      warnings: [],
    });
    mockGetGlobalSettings.mockReturnValue({ delivery_source_id: 'test-delivery-source' });
    setupAutoCloseSpawn();

    const svc = ComposeService.getInstance(1);
    const promise = svc.pullStackImages('my-stack', allowingPolicy('my-stack'));
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    const spawnOptions = mockSpawn.mock.calls[0][2] as { env?: Record<string, string> };
    expect(spawnOptions.env?.DOCKER_CONFIG).toBe('/tmp/sencho-docker-test');
    expect(mockCleanupDockerAuthTempDir).toHaveBeenCalled();
  });

  it('names the skipped build-backed services on the terminal stream', async () => {
    mockGetRegistries.mockReturnValue([]);
    mockLoadStackBuildServices.mockResolvedValueOnce(['app', 'worker']);
    setupAutoCloseSpawn();
    const ws = createMockWs();

    const svc = ComposeService.getInstance(1);
    const promise = svc.pullStackImages('my-stack', allowingPolicy('my-stack'), ws);
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    const sendCalls = ws.send.mock.calls.map(c => c[0] as string);
    expect(
      sendCalls.some(msg => msg.includes('Skipping build-backed services') && msg.includes('app, worker')),
    ).toBe(true);
  });

  // The recovery generation is opened by deploy/update, and a pull must not open
  // one even when the compose call fails. These assertions pin that on the pull's
  // own paths; they are a regression tripwire, not a proof of the call graph.
  it('touches no recovery state when the pull fails', async () => {
    mockGetRegistries.mockReturnValue([]);
    mockLoadStackBuildServices.mockResolvedValueOnce(['app']);
    mockSpawn.mockImplementation(() => {
      const proc = createMockProcess();
      Promise.resolve().then(() => {
        proc.stderr.emit('data', Buffer.from('manifest unknown'));
        proc.emit('close', 1);
      });
      return proc;
    });

    const svc = ComposeService.getInstance(1);
    const result = svc.pullStackImages('my-stack', allowingPolicy('my-stack')).then(() => null, (e: Error) => e);
    await vi.runAllTimersAsync();
    const error = await result;

    expect(error).toBeInstanceOf(Error);
    expect(mockCaptureCandidate).not.toHaveBeenCalled();
    expect(mockMarkAcquired).not.toHaveBeenCalled();
    expect(mockHandoff).not.toHaveBeenCalled();
    expect(mockAbandon).not.toHaveBeenCalled();
  });
});

// ── updateStack: prune-on-update ───────────────────────────────────────

describe('ComposeService - updateStack service-recovery retirement', () => {
  it('retires the stack service-recovery snapshots after a successful update', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockGetGlobalSettings.mockReturnValue({});

    const promise = ComposeService.getInstance(1).updateStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    // The update replaced every service's image, so the snapshots taken before
    // it stop being rollback targets.
    expect(mockInvalidateActiveServiceRecoveries).toHaveBeenCalledWith(1, 'my-stack');
  });

  it('leaves them alone when the update never reaches Compose', async () => {
    setupAutoCloseSpawn();
    mockClassifyLegacyOrphansForUpdate.mockResolvedValueOnce({
      status: 'classification_failed', error: 'daemon said no',
    });

    await expect(ComposeService.getInstance(1).updateStack('my-stack')).rejects.toThrow(/classification/i);
    expect(mockInvalidateActiveServiceRecoveries).not.toHaveBeenCalled();
  });
});

describe('ComposeService - updateStack prune-on-update', () => {
  it('prunes dangling images after a successful update when prune_on_update=1', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockGetGlobalSettings.mockReturnValue({ prune_on_update: '1' });
    mockPruneDanglingImages.mockResolvedValue({
      success: true, reclaimedBytes: 2_097_152, reclaimedBytesUnknown: false, failures: [],
    });

    const svc = ComposeService.getInstance(1);
    const promise = svc.updateStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(mockPruneDanglingImages).toHaveBeenCalledTimes(1);
  });

  it('streams a reclaim figure only when the daemon reports bytes', async () => {
    mockListContainers.mockResolvedValue([]);
    mockGetGlobalSettings.mockReturnValue({ prune_on_update: '1' });
    const ws = createMockWs();

    // The containerd image store reports SpaceReclaimed=0 even when it removes
    // images, so a zero figure must be omitted rather than shown as "0.0 MB".
    setupAutoCloseSpawn();
    mockPruneDanglingImages.mockResolvedValueOnce({
      success: true, reclaimedBytes: 0, reclaimedBytesUnknown: false, failures: [],
    });
    let p = ComposeService.getInstance(1).updateStack('my-stack', ws);
    await vi.advanceTimersByTimeAsync(3100);
    await p;
    expect(ws.send).toHaveBeenCalledWith('=== Pruned dangling images ===\n');

    ws.send.mockClear();
    setupAutoCloseSpawn();
    mockPruneDanglingImages.mockResolvedValueOnce({
      success: true, reclaimedBytes: 5 * 1024 * 1024, reclaimedBytesUnknown: false, failures: [],
    });
    p = ComposeService.getInstance(1).updateStack('my-stack', ws);
    await vi.advanceTimersByTimeAsync(3100);
    await p;
    expect(ws.send).toHaveBeenCalledWith('=== Pruned dangling images · reclaimed 5.0 MB ===\n');
  });

  it('streams unknown reclaimed bytes rather than a misleading zero', async () => {
    mockListContainers.mockResolvedValue([]);
    mockGetGlobalSettings.mockReturnValue({ prune_on_update: '1' });
    const ws = createMockWs();
    setupAutoCloseSpawn();
    mockPruneDanglingImages.mockResolvedValueOnce({
      success: true, reclaimedBytes: 1024, reclaimedBytesUnknown: true, failures: [],
    });

    const p = ComposeService.getInstance(1).updateStack('my-stack', ws);
    await vi.advanceTimersByTimeAsync(3100);
    await p;

    expect(ws.send).toHaveBeenCalledWith('=== Pruned dangling images · reclaimed unknown ===\n');
  });

  it('reports a rejected prune distinctly from a successful no-op', async () => {
    mockListContainers.mockResolvedValue([]);
    mockGetGlobalSettings.mockReturnValue({ prune_on_update: '1' });
    const ws = createMockWs();
    setupAutoCloseSpawn();
    mockPruneDanglingImages.mockResolvedValueOnce({
      success: false,
      reclaimedBytes: 0,
      reclaimedBytesUnknown: false,
      failures: ['Image references changed before removal: img-1'],
    });

    const p = ComposeService.getInstance(1).updateStack('my-stack', ws);
    await vi.advanceTimersByTimeAsync(3100);
    await p;

    expect(ws.send).toHaveBeenCalledWith(
      '=== Image prune did not complete: Image references changed before removal: img-1 ===\n',
    );
  });

  it('does not prune when prune_on_update=0', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockGetGlobalSettings.mockReturnValue({ prune_on_update: '0' });

    const svc = ComposeService.getInstance(1);
    const promise = svc.updateStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(mockPruneDanglingImages).not.toHaveBeenCalled();
  });

  it('does not prune when the setting key is absent (fail-safe for un-backfilled DBs)', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockGetGlobalSettings.mockReturnValue({});

    const svc = ComposeService.getInstance(1);
    const promise = svc.updateStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(mockPruneDanglingImages).not.toHaveBeenCalled();
  });

  it('does not prune when the update itself fails (prune is success-only)', async () => {
    setupAutoCloseSpawn();
    // A container that exited non-zero makes the post-update health probe throw,
    // so control never reaches the prune block that follows it.
    mockListContainers.mockResolvedValue([{ Id: 'c1', State: 'exited' }]);
    mockContainerInspect.mockResolvedValue({ State: { ExitCode: 1 } });
    mockGetGlobalSettings.mockReturnValue({ prune_on_update: '1' });

    const svc = ComposeService.getInstance(1);
    const promise = svc.updateStack('my-stack');
    // Attach the rejection expectation before advancing timers so the throw
    // (which fires mid-advance) is never momentarily unhandled.
    const rejection = expect(promise).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(3100);
    await rejection;

    expect(mockPruneDanglingImages).not.toHaveBeenCalled();
  });

  it('does not roll back an atomic update when the post-update prune throws', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockGetGlobalSettings.mockReturnValue({ prune_on_update: '1' });
    mockPruneDanglingImages.mockRejectedValueOnce(new Error('docker busy'));

    const svc = ComposeService.getInstance(1);
    const promise = svc.updateStack('my-stack', undefined, true); // atomic
    await vi.advanceTimersByTimeAsync(3100);

    // The update already succeeded before the prune ran, so a prune failure
    // must neither reject nor trigger the atomic restore.
    await expect(promise).resolves.toEqual({ recoveryId: 'recovery-1', deployedGenerationId: null, gitopsOperationId: null });
    expect(mockRestoreStackFiles).not.toHaveBeenCalled();
  });

  it('does not fail the update when the prune throws', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockGetGlobalSettings.mockReturnValue({ prune_on_update: '1' });
    mockPruneDanglingImages.mockRejectedValueOnce(new Error('docker busy'));

    const svc = ComposeService.getInstance(1);
    const promise = svc.updateStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);

    await expect(promise).resolves.toEqual({ recoveryId: 'recovery-1', deployedGenerationId: null, gitopsOperationId: null });
  });
});

// ── withRegistryAuth ───────────────────────────────────────────────────

describe('ComposeService - drift reconcile hook', () => {
  it('reconciles the drift ledger after a successful update', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockGetGlobalSettings.mockReturnValue({});
    const spy = vi.spyOn(DriftLedgerService.getInstance(), 'reconcileStack').mockResolvedValue({ detected: 0, resolved: 0 });

    const promise = ComposeService.getInstance(1).updateStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(spy).toHaveBeenCalledWith(1, 'my-stack');
    spy.mockRestore();
  });

  it('reconciles the drift ledger after a successful deploy', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockGetGlobalSettings.mockReturnValue({});
    const spy = vi.spyOn(DriftLedgerService.getInstance(), 'reconcileStack').mockResolvedValue({ detected: 0, resolved: 0 });

    const promise = ComposeService.getInstance(1).deployStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(spy).toHaveBeenCalledWith(1, 'my-stack');
    spy.mockRestore();
  });

  it('layers a digest overlay, keeps compose.override.yml, and uses --pull never', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockGetOverrideFilename.mockResolvedValue('compose.override.yml');
    const overlayDir = '/tmp/sencho-digest-pins-testXXXX';
    mockPromisesMkdtemp.mockResolvedValue(overlayDir);

    const pin = `nginx@sha256:${'a'.repeat(64)}`;
    const promise = ComposeService.getInstance(1).deployStack('my-stack', undefined, false, {
      source: 'blueprint',
      digestPins: { web: pin },
    });
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(mockPromisesWriteFile).toHaveBeenCalled();
    const writeArgs = mockPromisesWriteFile.mock.calls[0];
    expect(String(writeArgs[0])).toContain('overlay.yml');
    expect(String(writeArgs[1])).toContain(pin);
    const dockerArgs = mockSpawn.mock.calls.find((call) => call[0] === 'docker' && Array.isArray(call[1]) && call[1].join(' ').includes('up -d'))?.[1] as string[];
    expect(dockerArgs).toEqual(expect.arrayContaining([
      '-f', 'compose.yaml',
      '-f', 'compose.override.yml',
      '-f', `${overlayDir}/overlay.yml`,
      'up', '-d', '--remove-orphans',
      '--pull', 'never',
    ]));
    expect(mockPromisesRm).toHaveBeenCalledWith(overlayDir, { recursive: true, force: true });
  });

  it('does not reconcile the ledger when a deploy fails', async () => {
    setupAutoCloseSpawn(1); // non-zero exit => the deploy rejects before the post-success hook
    mockListContainers.mockResolvedValue([]);
    mockGetGlobalSettings.mockReturnValue({});
    const spy = vi.spyOn(DriftLedgerService.getInstance(), 'reconcileStack').mockResolvedValue({ detected: 0, resolved: 0 });

    const result = await ComposeService.getInstance(1).deployStack('my-stack').then(() => null, (e: Error) => e);
    expect(result).toBeInstanceOf(Error);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('ComposeService - withRegistryAuth', () => {
  it('passes default env when no registries configured', async () => {
    mockGetRegistries.mockReturnValue([]);
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);

    const svc = ComposeService.getInstance(1);
    const promise = svc.deployStack('my-stack');

    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(mockMkdtempSync).not.toHaveBeenCalled();
  });

  it('creates temp config dir when registries exist', async () => {
    mockGetRegistries.mockReturnValue([{ url: 'https://registry.example.com', username: 'user', password: 'pass' }]);
    mockResolveDockerConfig.mockResolvedValue({ config: { auths: { 'registry.example.com': { auth: 'dXNlcjpwYXNz' } } }, warnings: [] });
    mockGetGlobalSettings.mockReturnValue({ delivery_source_id: 'test-delivery-source' });
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);

    const svc = ComposeService.getInstance(1);
    const promise = svc.deployStack('my-stack');

    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(mockCreateDockerAuthTempDir).toHaveBeenCalled();
    expect(mockCleanupDockerAuthTempDir).toHaveBeenCalled();
  });

  it('surfaces resolveDockerConfig warnings to the WebSocket output', async () => {
    mockGetRegistries.mockReturnValue([{ url: 'https://registry.example.com' }]);
    mockResolveDockerConfig.mockResolvedValue({
      config: { auths: {} },
      warnings: ['Registry "broken" credentials unavailable: bad key'],
    });
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    const ws = createMockWs();

    const svc = ComposeService.getInstance(1);
    const promise = svc.deployStack('my-stack', ws);

    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    const sendCalls = ws.send.mock.calls.map(c => c[0]);
    expect(sendCalls.some((msg: string) => msg.includes('[Sencho] Warning') && msg.includes('bad key'))).toBe(true);
  });

  it('cleans up temp dir even on command failure', async () => {
    mockGetRegistries.mockReturnValue([{ url: 'https://registry.example.com' }]);
    mockResolveDockerConfig.mockResolvedValue({ config: { auths: { 'registry.example.com': { auth: 'dGVzdA==' } } }, warnings: [] });
    mockGetGlobalSettings.mockReturnValue({ delivery_source_id: 'test-delivery-source' });

    // Make spawn fail
    mockSpawn.mockImplementation(() => {
      const proc = createMockProcess();
      Promise.resolve().then(() => {
        proc.stderr.emit('data', Buffer.from('pull failed'));
        proc.emit('close', 1);
      });
      return proc;
    });

    const svc = ComposeService.getInstance(1);
    const result = svc.deployStack('my-stack').then(() => null, (e: Error) => e);

    await vi.runAllTimersAsync();
    const error = await result;
    expect(error).not.toBeNull();
    expect(mockCleanupDockerAuthTempDir).toHaveBeenCalled();
  });
});

describe('ComposeService - registry delivery cleanup logging', () => {
  const deliveryEnvelope = {
    attestation: 'test-token',
    auths: [],
    notAfter: Date.now() + 60_000,
    deliverySourceId: 'delivery-src-1',
  };

  async function deployWithDeliveryContext(): Promise<void> {
    const { runWithRegistryDeliveryContext } = await import('../helpers/registryDeliveryContext');
    const svc = ComposeService.getInstance(1);
    await runWithRegistryDeliveryContext({
      envelope: deliveryEnvelope,
      nodeId: 1,
      stack: 'my-stack',
      stage: 'stack-deploy',
      seamResult: { auths: { 'registry.example.com': { auth: 'dGVzdA==' } }, prepId: 'prep-1' },
      seamSettled: true,
    }, async () => {
      const promise = svc.deployStack('my-stack');
      await vi.advanceTimersByTimeAsync(3100);
      await promise;
    });
  }

  beforeEach(() => {
    mockGetRegistries.mockReturnValue([]);
    mockGetGlobalSettings.mockReturnValue({ delivery_source_id: 'delivery-src-1' });
    mockCleanupDockerAuthTempDir.mockReset();
    mockCleanupDockerAuthTempDir.mockImplementation(() => undefined);
    mockRecordRegistryDeliveryEvent.mockReset();
    mockPreparedSourceFinalize.mockReset();
    mockPreparedSourceFinalize.mockImplementation(() => undefined);
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
  });

  it('logs cleanup failure when evidence records successfully', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockCleanupDockerAuthTempDir.mockImplementation(() => {
      throw new Error('cleanup failed');
    });

    await deployWithDeliveryContext();

    expect(mockRecordRegistryDeliveryEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'cleanup_failed',
    }));
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Registry delivery temp dir cleanup failed'),
      expect.any(String),
      'cleanup failed',
    );
    errorSpy.mockRestore();
  });

  it('logs both cleanup and evidence failures without changing deploy success', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockCleanupDockerAuthTempDir.mockImplementation(() => {
      throw new Error('cleanup failed');
    });
    mockRecordRegistryDeliveryEvent.mockImplementation(() => {
      throw new Error('evidence failed');
    });

    await deployWithDeliveryContext();

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Registry delivery cleanup and evidence both failed'),
      expect.any(String),
      'evidence failed',
      'cleanup failed',
    );
    errorSpy.mockRestore();
  });

  it('logs prepared-source finalization failure without changing deploy success', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockPreparedSourceFinalize.mockImplementation(() => {
      throw new Error('finalize failed');
    });

    await deployWithDeliveryContext();

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Registry delivery prepared-source finalize failed'),
      'prep-1',
      'finalize failed',
    );
    errorSpy.mockRestore();
  });
});

// ── runDown ────────────────────────────────────────────────────────────

const RECOVERY_REPOSITORY_VOLUME = 'sencho-recovery-b90046dbc292-f10bb14901f3-g3';

/** Make `renderConfig` answer with a model that declares the named Docker volumes. */
function stubRenderedVolumes(svc: ComposeService, names: string[]) {
  return vi.spyOn(svc, 'renderConfig').mockResolvedValue({
    rendered: JSON.stringify({
      name: 'my-stack',
      services: { web: { image: 'alpine:3.20' } },
      volumes: Object.fromEntries(names.map((name, index) => [`vol${index}`, { name }])),
    }),
    stderr: '',
    code: 0,
    timedOut: false,
  });
}

describe('ComposeService - a volume removal that would delete the recovery repository', () => {
  const declared = [
    ['the active repository volume', RECOVERY_REPOSITORY_VOLUME],
    ['a kept volume of a replaced repository', 'sencho-recovery-b90046dbc292-f10bb14901f3-g4'],
    ['a volume the engine registered under another name', 'registered-repository-volume'],
  ] as const;

  for (const [label, volume] of declared) {
    it(`refuses runDown --volumes for a stack that declares ${label}`, async () => {
      setupAutoCloseSpawn();
      const svc = ComposeService.getInstance(1);
      stubRenderedVolumes(svc, ['my-stack_data', volume]);

      await expect(svc.runDown('my-stack', { removeVolumes: true })).rejects.toMatchObject({ code: 'recovery_volume_protected' });
      expect(mockSpawn).not.toHaveBeenCalledWith('docker', expect.arrayContaining(['down']), expect.anything());
    });

    it(`refuses downStack --volumes for a stack that declares ${label}, and does not swallow it`, async () => {
      setupAutoCloseSpawn();
      const svc = ComposeService.getInstance(1);
      stubRenderedVolumes(svc, [volume]);

      await expect(svc.downStack('my-stack', { removeVolumes: true })).rejects.toMatchObject({ code: 'recovery_volume_protected' });
      expect(mockSpawn).not.toHaveBeenCalledWith('docker', expect.arrayContaining(['down']), expect.anything());
    });
  }

  const unfinished = [
    ['Compose rejects the project (a non-zero exit, which `down` can still get past)', { rendered: null, stderr: 'required variable is missing', code: 15, timedOut: false }],
    ['the render timed out', { rendered: null, stderr: 'timed out', code: null, timedOut: true }],
    ['the render was killed at the size cap or did not spawn', { rendered: null, stderr: 'too large', code: null, timedOut: false }],
    ['the render is not JSON', { rendered: 'not json', stderr: '', code: 0, timedOut: false }],
    ['the render is JSON that is not a model (null)', { rendered: 'null', stderr: '', code: 0, timedOut: false }],
    ['the render is JSON that is not a model (an array)', { rendered: '[]', stderr: '', code: 0, timedOut: false }],
    ['the render states a volume set that is not a map', { rendered: '{"name":"my-stack","services":{},"volumes":[]}', stderr: '', code: 0, timedOut: false }],
  ] as const;

  for (const [label, result] of unfinished) {
    it(`refuses runDown and downStack when ${label}, because nothing can then be promised`, async () => {
      setupAutoCloseSpawn();
      const svc = ComposeService.getInstance(1);
      vi.spyOn(svc, 'renderConfig').mockResolvedValue({ ...result });

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await expect(svc.runDown('my-stack', { removeVolumes: true })).rejects.toMatchObject({ code: 'recovery_volume_protected' });
      await expect(svc.downStack('my-stack', { removeVolumes: true })).rejects.toMatchObject({ code: 'recovery_volume_protected' });
      expect(mockSpawn).not.toHaveBeenCalledWith('docker', expect.arrayContaining(['down']), expect.anything());
      // The refusal is never silent: the node log says the check could not run.
      expect(warn.mock.calls.some((call) => String(call[0]).includes('recovery repository'))).toBe(true);
      warn.mockRestore();
    });
  }

  it('still takes a stack that cannot be rendered down without volumes through runDown, while downStack refuses before stopping anything', async () => {
    setupAutoCloseSpawn();
    const svc = ComposeService.getInstance(1);
    vi.spyOn(svc, 'renderConfig').mockResolvedValue({ rendered: null, stderr: 'required variable is missing', code: 15, timedOut: false });

    await svc.runDown('my-stack');
    await expect(svc.downStack('my-stack')).rejects.toBeInstanceOf(ComposeDownFailedError);

    expect(mockSpawn).toHaveBeenCalledWith('docker', ['compose', 'down'], expect.any(Object));
    // The refused down ran no Compose process at all.
    expect(mockSpawn.mock.calls.filter(([, args]) => (args as string[]).includes('down'))).toHaveLength(1);
  });

  it('does not swallow a data restore fence refusal of a teardown, and starts no down', async () => {
    const { DataRestoreFenceError, isDataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    setupAutoCloseSpawn();
    mockAssertComposeInputs.mockRejectedValueOnce(new DataRestoreFenceError('/srv/data', 'browse', 'directory'));
    const error = await ComposeService.getInstance(1).downStack('my-stack').then(() => null, (e: unknown) => e);
    expect(isDataRestoreFenceError(error)).toBe(true);
    expect(mockSpawn.mock.calls.some(([, args]) => (args as string[]).includes('down'))).toBe(false);
  });

  it('still takes the same stack down, and deletes it, without removing volumes', async () => {
    setupAutoCloseSpawn();
    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, [RECOVERY_REPOSITORY_VOLUME]);

    await svc.runDown('my-stack');
    await svc.downStack('my-stack');
    await svc.downStack('my-stack', { removeVolumes: false });

    expect(mockSpawn).toHaveBeenCalledWith('docker', ['compose', 'down'], expect.any(Object));
    const downSnapshotCalls = mockSpawn.mock.calls
      .map((call) => call[1] as string[])
      .filter((args) => args[0] === 'compose' && args.includes('-f') && args.includes('down'));
    expect(downSnapshotCalls).toHaveLength(2);
    for (const args of downSnapshotCalls) {
      expect(args).not.toContain('--volumes');
      expect(args).toContain('--remove-orphans');
      expect(args[args.indexOf('-p') + 1]).toBe('my-stack');
    }
  });

  it('runs the authored down invocation instead of a normalised snapshot', async () => {
    setupAutoCloseSpawn();
    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, ['my-stack_data']);

    await svc.runDown('my-stack', { removeVolumes: true });

    // A rendered JSON model drops profile-disabled services and the authored
    // env-file selection. The command Compose runs must be the authored one.
    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', 'down', '--volumes'],
      expect.any(Object),
    );
  });

  it('removes the volumes of a stack that declares none of the repository', async () => {
    setupAutoCloseSpawn();
    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, ['my-stack_data', 'sencho-data']);

    await svc.downStack('my-stack', { removeVolumes: true });

    const args = mockSpawn.mock.calls.at(-1)?.[1] as string[];
    expect(args.slice(0, 2)).toEqual(['compose', '-f']);
    expect(args).toContain('--volumes');
    expect(args).toContain('--remove-orphans');
    expect(args[args.indexOf('-p') + 1]).toBe('my-stack');
    // The snapshot lives outside the stack directory it verifies.
    expect(args[args.indexOf('-f') + 1].startsWith('/test/compose/my-stack/')).toBe(false);
  });
});

describe('ComposeService - runDown', () => {
  it('runs plain docker compose down by default', async () => {
    setupAutoCloseSpawn();

    const svc = ComposeService.getInstance(1);
    await svc.runDown('my-stack');

    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', 'down'],
      expect.any(Object)
    );
  });

  it('runs docker compose down --volumes when removeVolumes is true', async () => {
    setupAutoCloseSpawn();

    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, ['my-stack_data']);
    await svc.runDown('my-stack', { removeVolumes: true });

    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', 'down', '--volumes'],
      expect.any(Object)
    );
  });

  it('does not pass --volumes when removeVolumes is false', async () => {
    setupAutoCloseSpawn();

    const svc = ComposeService.getInstance(1);
    const render = stubRenderedVolumes(svc, [RECOVERY_REPOSITORY_VOLUME]);
    await svc.runDown('my-stack', { removeVolumes: false });
    // Plain down removes no volume, so it neither renders nor refuses.
    expect(render).not.toHaveBeenCalled();

    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['compose', 'down'],
      expect.any(Object)
    );
  });
});

// ── downStack ──────────────────────────────────────────────────────────

describe('ComposeService - downStack', () => {
  const snapshotDownArgs = (): string[] => mockSpawn.mock.calls.at(-1)?.[1] as string[];

  it('runs docker compose down with volumes and remove-orphans when removeVolumes is true', async () => {
    setupAutoCloseSpawn();

    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, ['my-stack_data']);
    await svc.downStack('my-stack', { removeVolumes: true });

    const args = snapshotDownArgs();
    expect(args.slice(0, 2)).toEqual(['compose', '-f']);
    expect(args).toContain('--volumes');
    expect(args).toContain('--remove-orphans');
    expect(args[args.indexOf('-p') + 1]).toBe('my-stack');
  });

  it('retries the render without env-file resolution when a service env_file is missing', async () => {
    setupAutoCloseSpawn();
    const svc = ComposeService.getInstance(1);
    const rendered = JSON.stringify({
      name: 'my-stack',
      services: { web: { image: 'alpine:3.20' } },
      volumes: {},
    });
    const renderSpy = vi.spyOn(svc, 'renderConfig')
      .mockResolvedValueOnce({
        rendered: null,
        stderr: 'env file /tmp/x/app.env not found: stat /tmp/x/app.env: no such file or directory',
        missingEnvFile: true,
        code: 1,
        timedOut: false,
      })
      .mockResolvedValueOnce({ rendered, stderr: '', code: 0, timedOut: false });

    await svc.downStack('my-stack');

    expect(renderSpy).toHaveBeenCalledTimes(2);
    expect(renderSpy.mock.calls[1]?.[1]).toMatchObject({ noEnvResolution: true });
    const args = snapshotDownArgs();
    expect(args[args.indexOf('-p') + 1]).toBe('my-stack');
  });

  it('runs docker compose down without --volumes when removeVolumes is false', async () => {
    setupAutoCloseSpawn();

    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, ['my-stack_data']);
    await svc.downStack('my-stack', { removeVolumes: false });

    const args = snapshotDownArgs();
    expect(args.slice(0, 2)).toEqual(['compose', '-f']);
    expect(args).not.toContain('--volumes');
    expect(args).toContain('--remove-orphans');
    expect(args[args.indexOf('-p') + 1]).toBe('my-stack');
  });

  it('defaults to no --volumes when options are omitted (safe default)', async () => {
    setupAutoCloseSpawn();

    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, ['my-stack_data']);
    await svc.downStack('my-stack');

    const args = snapshotDownArgs();
    expect(args.slice(0, 2)).toEqual(['compose', '-f']);
    expect(args).not.toContain('--volumes');
    expect(args).toContain('--remove-orphans');
  });

  describe('when a rollback has no rendered model', () => {
    const rollback = async () => {
      const svc = ComposeService.getInstance(1);
      vi.spyOn(svc, 'renderConfig').mockResolvedValue({ rendered: null, stderr: 'broken', code: 1, timedOut: false });
      await svc.downStack('my-stack', { allowUnverifiedRender: true });
    };
    const downs = () => mockSpawn.mock.calls.filter(([, args]) => (args as string[]).includes('down'));

    it('refuses a project that is not the stack\'s alone', async () => {
      setupAutoCloseSpawn();
      mockReadComposeProjectIdentity.mockResolvedValue({ project: 'shop', unknown: false });
      mockTeardownProjectClaim.mockResolvedValue({ safe: false, reason: 'theirs', remedy: 'look' });

      await expect(rollback()).rejects.toMatchObject({ code: 'project_claim_conflict' });

      expect(mockTeardownProjectClaim).toHaveBeenCalledWith('my-stack', 'shop', { requireVolumeAttribution: false, forDelete: true });
      expect(downs()).toEqual([]);
    });

    it.each([
      ['refuses it when it is not the stack\'s alone', { safe: false, reason: 'theirs', remedy: 'look' }, 0],
      ['takes it down when it is', { safe: true }, 1],
    ])('asks Compose for a project name Sencho cannot read, and %s', async (_label, claim, ran) => {
      mockReadComposeProjectIdentity.mockResolvedValue({ project: null, unknown: true });
      mockTeardownProjectClaim.mockResolvedValue(claim);
      mockSpawn.mockImplementation((_command: string, args: string[]) => {
        const proc = createMockProcess();
        void Promise.resolve().then(() => {
          if (args.includes('config')) proc.stdout.emit('data', Buffer.from(JSON.stringify({ name: 'shop', services: {} })));
          proc.emit('close', 0);
        });
        return proc;
      });

      const outcome = await rollback().then(() => null, (error: unknown) => error);

      if (ran) expect(outcome).toBeNull();
      else expect(outcome).toMatchObject({ code: 'project_claim_conflict' });
      expect(mockTeardownProjectClaim).toHaveBeenCalledWith('my-stack', 'shop', { requireVolumeAttribution: false, forDelete: true });
      expect(downs()).toHaveLength(ran);
    });

    it('takes down nothing when the project cannot be read', async () => {
      setupAutoCloseSpawn();
      mockReadComposeProjectIdentity.mockResolvedValue({ project: null, unknown: true });

      await expect(rollback()).rejects.toThrow(/nothing was stopped/);

      expect(downs()).toEqual([]);
    });
  });

  it('does not retry without env files for a teardown that removes volumes', async () => {
    setupAutoCloseSpawn();
    const svc = ComposeService.getInstance(1);
    const renderSpy = vi.spyOn(svc, 'renderConfig').mockResolvedValue({
      rendered: null,
      stderr: 'env file /tmp/x/app.env not found: stat /tmp/x/app.env: no such file or directory',
      missingEnvFile: true,
      code: 1,
      timedOut: false,
    });

    await expect(svc.downStack('my-stack', { removeVolumes: true })).rejects.toBeTruthy();

    expect(renderSpy.mock.calls.every((call) => call[1]?.noEnvResolution !== true)).toBe(true);
  });

  it('refuses a teardown when the Compose project is claimed by another stack', async () => {
    setupAutoCloseSpawn();
    mockTeardownProjectClaim.mockResolvedValueOnce({
      safe: false,
      reason: 'the Compose project is claimed by more than one stack',
    });
    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, ['my-stack_data']);

    await expect(svc.downStack('my-stack')).rejects.toMatchObject({
      name: 'ComposeProjectClaimError',
      code: 'project_claim_conflict',
    });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('checks volume attribution before stopping a volume teardown', async () => {
    setupAutoCloseSpawn();
    mockTeardownProjectClaim.mockResolvedValueOnce({
      safe: false,
      reason: 'an unreadable stack (broken) may claim the Compose project',
    });
    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, ['my-stack_data']);

    await expect(svc.downStack('my-stack', { removeVolumes: true })).rejects.toMatchObject({
      name: 'ComposeProjectClaimError',
      code: 'project_claim_conflict',
    });
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockTeardownProjectClaim).toHaveBeenCalledWith(
      'my-stack',
      'my-stack',
      { requireVolumeAttribution: true, forDelete: true },
    );
  });

  it('does not require volume attribution for a plain teardown', async () => {
    setupAutoCloseSpawn();
    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, ['my-stack_data']);

    await svc.downStack('my-stack');

    expect(mockTeardownProjectClaim).toHaveBeenCalledWith(
      'my-stack',
      'my-stack',
      { requireVolumeAttribution: false, forDelete: true },
    );
  });

  it('writes the snapshot under Sencho data with owner-only permissions and removes it after the down', async () => {
    setupAutoCloseSpawn();

    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, ['my-stack_data']);
    await svc.downStack('my-stack', { removeVolumes: true });

    expect(mockPromisesMkdtemp).toHaveBeenCalledWith(expect.stringMatching(/sencho-teardown-$/));
    expect(mockPromisesWriteFile).toHaveBeenCalledWith(
      expect.stringMatching(/compose\.snapshot\.yaml$/),
      expect.any(String),
      expect.objectContaining({ mode: 0o600, flag: 'wx' }),
    );
    expect(mockPromisesRm).toHaveBeenCalledWith(
      expect.stringMatching(/sencho-digest-pins-XXXX$/),
      expect.objectContaining({ recursive: true, force: true }),
    );
  });

  it('pins the normalized project name and writes the rendered model into the snapshot', async () => {
    setupAutoCloseSpawn();
    const svc = ComposeService.getInstance(1);
    const rendered = JSON.stringify({
      name: 'My.Stack',
      services: { web: { image: 'alpine:3.20' } },
      volumes: { data: { name: 'my-stack_data' } },
    });
    vi.spyOn(svc, 'renderConfig').mockResolvedValue({ rendered, stderr: '', code: 0, timedOut: false });

    await svc.downStack('my-stack', { removeVolumes: true });

    const args = snapshotDownArgs();
    expect(args[args.indexOf('-p') + 1]).toBe('mystack');
    expect(mockPromisesWriteFile).toHaveBeenCalledWith(expect.any(String), rendered, expect.any(Object));
  });

  it('removes the snapshot even when the down fails', async () => {
    mockSpawn.mockImplementation(() => {
      const proc = createMockProcess();
      Promise.resolve().then(() => proc.emit('close', 1));
      return proc;
    });

    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, ['my-stack_data']);
    await expect(svc.downStack('my-stack')).rejects.toBeInstanceOf(ComposeDownFailedError);
    expect(mockPromisesRm).toHaveBeenCalled();
  });

  it('reports a failed teardown instead of swallowing it', async () => {
    mockSpawn.mockImplementation(() => {
      const proc = createMockProcess();
      Promise.resolve().then(() => proc.emit('close', 1));
      return proc;
    });

    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, ['my-stack_data']);
    await expect(svc.downStack('my-stack')).rejects.toBeInstanceOf(ComposeDownFailedError);
  });

  it('refuses before stopping anything when the model names no usable project', async () => {
    setupAutoCloseSpawn();
    const svc = ComposeService.getInstance(1);
    vi.spyOn(svc, 'renderConfig').mockResolvedValue({
      rendered: JSON.stringify({ name: '---', services: {} }),
      stderr: '',
      code: 0,
      timedOut: false,
    });

    await expect(svc.downStack('my-stack', { removeVolumes: true })).rejects.toBeInstanceOf(ComposeDownFailedError);
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

// ── stall (idle-output) backstop ───────────────────────────────────────

describe('ComposeService - idle-output stall backstop', () => {
  it('terminates a silent update step and rejects with STACK_STALLED_OUTPUT', async () => {
    process.env.SENCHO_COMPOSE_STALL_TIMEOUT_MS = '1000';
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const svc = ComposeService.getInstance(1);
    // The pull emits nothing; the idle backstop should fire after 1s.
    const result = svc.updateStack('my-stack').then(() => null, (e: Error) => e);
    await vi.advanceTimersByTimeAsync(1000);

    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    proc.emit('close', null);
    const error = await result;
    expect(error).not.toBeNull();
    expect(error!.message).toContain('STACK_STALLED_OUTPUT');
  });

  it('sends a stalled marker to the WebSocket before terminating', async () => {
    process.env.SENCHO_COMPOSE_STALL_TIMEOUT_MS = '1000';
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    const ws = createMockWs();

    const svc = ComposeService.getInstance(1);
    const result = svc.updateStack('my-stack', ws).then(() => null, (e: Error) => e);
    await vi.advanceTimersByTimeAsync(1000);
    proc.emit('close', null);
    await result;

    const sendCalls = ws.send.mock.calls.map(c => c[0] as string);
    expect(sendCalls.some(msg => msg.includes('appears stalled and was stopped'))).toBe(true);
  });

  it('does not stall when output keeps arriving within the idle window', async () => {
    process.env.SENCHO_COMPOSE_STALL_TIMEOUT_MS = '1000';
    mockListContainers.mockResolvedValue([]);
    const proc = createMockProcess();
    // deployStack now spawns a second child (exposure refresh via renderConfig)
    // after the up command closes. Return the controlled proc for the up spawn,
    // and a fresh auto-closing proc for the config spawn so the test does not
    // hang on the already-closed proc.
    let spawnCount = 0;
    mockSpawn.mockImplementation(() => {
      spawnCount += 1;
      if (spawnCount === 1) return proc;
      const configProc = createMockProcess();
      Promise.resolve().then(() => configProc.emit('close', 0));
      return configProc;
    });

    const svc = ComposeService.getInstance(1);
    // deployStack spawns a single `up`; emit output every 600ms (< 1s window)
    // so the idle timer resets and never fires.
    const promise = svc.deployStack('my-stack');
    await vi.advanceTimersByTimeAsync(600);
    proc.stdout.emit('data', Buffer.from('pulling layer a...'));
    await vi.advanceTimersByTimeAsync(600);
    proc.stdout.emit('data', Buffer.from('pulling layer b...'));
    await vi.advanceTimersByTimeAsync(600);
    expect(proc.kill).not.toHaveBeenCalled();

    proc.emit('close', 0);
    await vi.advanceTimersByTimeAsync(3100); // health probe
    await promise;
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it('does not arm the idle backstop for runCommand (down/restart/stop stay silent-safe)', async () => {
    process.env.SENCHO_COMPOSE_STALL_TIMEOUT_MS = '1000';
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const svc = ComposeService.getInstance(1);
    const promise = svc.runCommand('my-stack', 'restart');
    // A silent restart longer than the stall window must not be killed: the
    // idle backstop is only armed for deploy/update compose steps.
    await vi.advanceTimersByTimeAsync(1500);
    expect(proc.kill).not.toHaveBeenCalled();

    proc.emit('close', 0);
    await promise;
  });

  it('terminates compose when the registry delivery abort signal fires', async () => {
    const { runWithRegistryDeliveryContext } = await import('../helpers/registryDeliveryContext');
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    const abortController = new AbortController();

    const svc = ComposeService.getInstance(1);
    const result = runWithRegistryDeliveryContext(
      {
        envelope: {
          attestation: 'unused',
          auths: [],
          notAfter: Date.now() + 60_000,
          deliverySourceId: 'test',
        },
        nodeId: 1,
        stack: 'my-stack',
        stage: 'stack-deploy',
        abortSignal: abortController.signal,
      },
      () => svc.runCommand('my-stack', 'restart'),
    ).then(() => null, (e: Error) => e);

    await waitForSpawn();
    abortController.abort();
    proc.emit('close', null);

    const error = await result;
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(error).not.toBeNull();
    expect((error as Error).message).toContain('OPERATION_ABORTED');
  });

  it('falls back to the default stall window when the env value is invalid', async () => {
    process.env.SENCHO_COMPOSE_STALL_TIMEOUT_MS = '0'; // invalid → default (10min)
    mockListContainers.mockResolvedValue([]);
    const proc = createMockProcess();
    // Same pattern as the stall test above: the second spawn (exposure refresh)
    // needs its own auto-closing proc so deployStack can resolve after close.
    let spawnCount = 0;
    mockSpawn.mockImplementation(() => {
      spawnCount += 1;
      if (spawnCount === 1) return proc;
      const configProc = createMockProcess();
      Promise.resolve().then(() => configProc.emit('close', 0));
      return configProc;
    });

    const svc = ComposeService.getInstance(1);
    const promise = svc.deployStack('my-stack');
    // Far below the 10-minute default: a '0' that leaked through would fire at 0ms.
    await vi.advanceTimersByTimeAsync(2000);
    expect(proc.kill).not.toHaveBeenCalled();

    proc.emit('close', 0);
    await vi.advanceTimersByTimeAsync(3100); // health probe
    await promise;
  });

  it('abandons the update\'s generation and throws the fence refusal itself when a compose file the up names is fenced', async () => {
    const { DataRestoreFenceError, isDataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockAssertComposeInputs.mockImplementation(async (opts: unknown) => {
      const { invocation } = opts as { invocation: string[] };
      if (invocation.includes('up')) throw new DataRestoreFenceError('/srv/data', 'browse', 'directory');
    });
    try {
      const result = ComposeService.getInstance(1).updateStack('my-stack', undefined, true).then(() => null, (e: unknown) => e);
      await vi.runAllTimersAsync();
      const error = await result;
      expect(isDataRestoreFenceError(error)).toBe(true);
      expect(getComposeRollbackInfo(error)).toBeNull();
      expect(mockAbandon).toHaveBeenCalledWith('recovery-1');
      expect(mockCompensateWithCandidate).not.toHaveBeenCalled();
      expect(mockSpawn.mock.calls.some(([, args]) => (args as string[]).includes('up'))).toBe(false);
    } finally {
      mockAssertComposeInputs.mockReset().mockResolvedValue(undefined);
    }
  });

  it('surfaces STACK_STALLED_OUTPUT on acquire stall without runtime compensation', async () => {
    process.env.SENCHO_COMPOSE_STALL_TIMEOUT_MS = '1000';
    const pullProc = createMockProcess();
    mockSpawn.mockImplementation(() => pullProc);

    const svc = ComposeService.getInstance(1);
    const result = svc.updateStack('my-stack', undefined, true).then(() => null, (e: Error) => e);
    await vi.advanceTimersByTimeAsync(1000); // idle backstop fires on the silent pull
    pullProc.emit('close', null);
    await vi.runAllTimersAsync();

    const error = await result;
    expect(error).not.toBeNull();
    expect(error!.message).toContain('STACK_STALLED_OUTPUT');
    // Acquire failure is pre-handoff: abandon candidate, do not wrap as ComposeRollbackError.
    expect(getComposeRollbackInfo(error)).toBeNull();
    expect(mockAbandon).toHaveBeenCalledWith('recovery-1');
    expect(mockCompensateWithCandidate).not.toHaveBeenCalled();
  });
});

// ── streamLogs ─────────────────────────────────────────────────────────

describe('ComposeService - streamLogs', () => {
  it('stops before container discovery when the socket closes during the directory check', async () => {
    const ws = createMockWs();
    ComposeService.getInstance(1).streamLogs('mystack', ws);
    ws.emit('close');
    await vi.advanceTimersByTimeAsync(0);

    expect(mockGetContainersByStack).not.toHaveBeenCalled();
  });

  it('does not start followers after a disconnect during discovery, even on a revisit', async () => {
    const svc = ComposeService.getInstance(1);
    const first = createMockWs();
    const next = createMockWs();
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    const containers = [{ Names: ['/mystack-web-1'], State: 'running', Id: 'abc' }];
    mockGetContainersByStack.mockImplementationOnce(async () => {
      first.emit('close');
      return containers;
    }).mockResolvedValue(containers);

    svc.streamLogs('mystack', first);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockSpawn).not.toHaveBeenCalled();

    svc.streamLogs('mystack', next);
    await waitForSpawn();
    next.emit('close');
    expect(proc.kill).toHaveBeenCalledTimes(1);
    proc.emit('close');
    await vi.advanceTimersByTimeAsync(3000);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('keeps the remaining follower attached when a failed spawn emits error and close', async () => {
    mockGetContainersByStack.mockResolvedValue([
      { Id: 'abc', State: 'running' },
      { Id: 'def', State: 'running' },
    ]);
    const failed = new EventEmitter(); // File descriptor exhaustion leaves both pipes unavailable.
    const live = createMockProcess();
    mockSpawn.mockReturnValueOnce(failed).mockReturnValueOnce(live);
    const ws = createMockWs();
    ComposeService.getInstance(1).streamLogs('mystack', ws);
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));

    failed.emit('error', new Error('spawn failed'));
    failed.emit('close');
    await vi.advanceTimersByTimeAsync(1500);
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    ws.emit('close');
    expect(live.kill).toHaveBeenCalledTimes(1);
  });

  it('emits a normalized container name prefix for each container', async () => {
    mockGetContainersByStack.mockResolvedValue([
      { Names: ['/mystack-redis-1'], State: 'running', Id: 'abc123' },
      { Names: ['/mystack-api-1'], State: 'running', Id: 'def456' },
    ]);

    const ws = createMockWs();
    const svc = ComposeService.getInstance(1);

    const proc1 = createMockProcess();
    const proc2 = createMockProcess();
    mockSpawn
      .mockReturnValueOnce(proc1)
      .mockReturnValueOnce(proc2);

    svc.streamLogs('mystack', ws);
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));

    // Emit stdout from each container.
    proc1.stdout.emit('data', Buffer.from('2024-01-01T00:00:00Z redis log line\n'));
    proc2.stdout.emit('data', Buffer.from('2024-01-01T00:00:01Z api response\n'));

    const calls = (ws.send as ReturnType<typeof vi.fn>).mock.calls as string[][];
    const sentLines = calls.flatMap(c => c[0].split('\r\n')).filter(Boolean);

    expect(sentLines).toContain('redis | 2024-01-01T00:00:00Z redis log line');
    expect(sentLines).toContain('api | 2024-01-01T00:00:01Z api response');
  });

  it('prefixes flushBuffer trailing line on child close', async () => {
    mockGetContainersByStack.mockResolvedValue([
      { Names: ['/mystack-web-1'], State: 'running', Id: 'ghi789' },
    ]);

    const ws = createMockWs();
    const svc = ComposeService.getInstance(1);

    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    svc.streamLogs('mystack', ws);
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());

    // Emit a line without a trailing newline, then close.
    proc.stdout.emit('data', Buffer.from('trailing content'));
    proc.emit('close', 0);

    const calls = (ws.send as ReturnType<typeof vi.fn>).mock.calls as string[][];
    const sentLines = calls.flatMap(c => c[0].split('\r\n')).filter(Boolean);

    expect(sentLines).toContain('web | trailing content');
  });

  it('joins chunk-split lines and prefixes once', async () => {
    mockGetContainersByStack.mockResolvedValue([
      { Names: ['/mystack-db-1'], State: 'running', Id: 'jkl012' },
    ]);

    const ws = createMockWs();
    const svc = ComposeService.getInstance(1);

    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    svc.streamLogs('mystack', ws);
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());

    // Split a single line across two data events.
    proc.stdout.emit('data', Buffer.from('2024-01-01T00:00:00Z partial '));
    proc.stdout.emit('data', Buffer.from('end of line\n'));

    const calls = (ws.send as ReturnType<typeof vi.fn>).mock.calls as string[][];
    const sentLines = calls.flatMap(c => c[0].split('\r\n')).filter(Boolean);

    expect(sentLines).toContain('db | 2024-01-01T00:00:00Z partial end of line');
  });

  it('normalizes dotted container names', async () => {
    mockGetContainersByStack.mockResolvedValue([
      { Names: ['/mystack-api.v1-1'], State: 'running', Id: 'mno345' },
    ]);

    const ws = createMockWs();
    const svc = ComposeService.getInstance(1);

    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    svc.streamLogs('mystack', ws);
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());

    proc.stdout.emit('data', Buffer.from('2024-01-01T00:00:00Z started\n'));

    const calls = (ws.send as ReturnType<typeof vi.fn>).mock.calls as string[][];
    const sentLines = calls.flatMap(c => c[0].split('\r\n')).filter(Boolean);

    // normalizeContainerName strips stack prefix and -1 replica suffix, leaving 'api.v1'.
    expect(sentLines).toContain('api.v1 | 2024-01-01T00:00:00Z started');
  });

  it('passes raw container name to docker logs, not normalized name', async () => {
    mockGetContainersByStack.mockResolvedValue([
      { Names: ['/mystack-redis-1'], State: 'running', Id: 'pqr678' },
    ]);

    const ws = createMockWs();
    const svc = ComposeService.getInstance(1);

    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    svc.streamLogs('mystack', ws);
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());

    // Verify that docker logs uses the raw name, not the normalized one.
    expect(mockSpawn).toHaveBeenCalledWith(
      'docker',
      ['logs', '-f', '-t', '--tail', '100', 'mystack-redis-1'],
      expect.anything(),
    );
  });

  it('does not reschedule when the stack directory is gone', async () => {
    mockFsStat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const ws = createMockWs();
    const svc = ComposeService.getInstance(1);

    svc.streamLogs('mystack', ws);
    await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());

    const sent = (ws.send as ReturnType<typeof vi.fn>).mock.calls
      .flatMap((c) => String(c[0]).split(/\r?\n/))
      .filter(Boolean);
    expect(sent.some((line) => line.includes('Stack directory is gone'))).toBe(true);
    expect(mockGetContainersByStack).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4000);
    expect(mockGetContainersByStack).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledTimes(1);
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('retries every 2s when the stack dir exists and no containers are found', async () => {
    mockGetContainersByStack.mockResolvedValue([]);
    const ws = createMockWs();
    const svc = ComposeService.getInstance(1);

    svc.streamLogs('mystack', ws);
    await vi.waitFor(() => expect(mockGetContainersByStack).toHaveBeenCalledTimes(1));

    await vi.advanceTimersByTimeAsync(2000);
    expect(mockGetContainersByStack).toHaveBeenCalledTimes(2);

    const sent = (ws.send as ReturnType<typeof vi.fn>).mock.calls
      .flatMap((c) => String(c[0]))
      .join('');
    expect(sent).toContain('No containers found. Waiting for activity');
  });

  it('names the refusal on the log stream instead of a bare "Error tracking containers"', async () => {
    mockGetContainersByStack.mockRejectedValue(
      new MockComposeExpansionRefusal('Compose file "compose.yaml" expands to more than 250,000 nodes through nested YAML aliases.'),
    );
    const ws = createMockWs();
    const svc = ComposeService.getInstance(1);

    svc.streamLogs('mystack', ws);
    await vi.waitFor(() => expect(mockGetContainersByStack).toHaveBeenCalledTimes(1));

    const sent = (ws.send as ReturnType<typeof vi.fn>).mock.calls.flatMap((c) => String(c[0])).join('');
    expect(sent).toContain('nested YAML aliases');
    expect(sent).not.toContain('Error tracking containers');
    // The file may be fixed while the stream is open, so it keeps retrying.
    await vi.advanceTimersByTimeAsync(2000);
    expect(mockGetContainersByStack).toHaveBeenCalledTimes(2);
    mockGetContainersByStack.mockReset();
  });

  it('stops retrying after the websocket closes', async () => {
    mockGetContainersByStack.mockResolvedValue([]);
    const ws = createMockWs();
    const svc = ComposeService.getInstance(1);

    svc.streamLogs('mystack', ws);
    await vi.waitFor(() => expect(mockGetContainersByStack).toHaveBeenCalledTimes(1));

    ws.readyState = 3;
    ws.emit('close');
    await vi.advanceTimersByTimeAsync(4000);
    expect(mockGetContainersByStack).toHaveBeenCalledTimes(1);
  });

  it('stops the empty-container retry after the stack directory disappears', async () => {
    mockGetContainersByStack.mockResolvedValue([]);
    const ws = createMockWs();
    const svc = ComposeService.getInstance(1);

    svc.streamLogs('mystack', ws);
    await vi.waitFor(() => expect(mockGetContainersByStack).toHaveBeenCalledTimes(1));

    mockFsStat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    await vi.advanceTimersByTimeAsync(2000);

    expect(mockGetContainersByStack).toHaveBeenCalledTimes(1);
    const sent = (ws.send as ReturnType<typeof vi.fn>).mock.calls
      .flatMap((c) => String(c[0]))
      .join('');
    expect(sent).toContain('No containers found. Waiting for activity');
    expect(sent).toContain('Stack directory is gone');
    expect(ws.close).not.toHaveBeenCalled();

    const sendsAfterGone = (ws.send as ReturnType<typeof vi.fn>).mock.calls.length;
    await vi.advanceTimersByTimeAsync(4000);
    expect(mockGetContainersByStack).toHaveBeenCalledTimes(1);
    expect(ws.send).toHaveBeenCalledTimes(sendsAfterGone);
    expect(ws.close).not.toHaveBeenCalled();
  });
});


describe('ComposeService - updateStack safe ordering', () => {
  it('never broad-removes Compose-managed containers before up', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockGetContainersByStack.mockResolvedValue([{ Id: 'should-not-remove' }]);

    const svc = ComposeService.getInstance(1);
    const promise = svc.updateStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(mockGetContainersByStack).not.toHaveBeenCalled();
    expect(mockRemoveContainers).not.toHaveBeenCalled();
    expect(mockCaptureCandidate).toHaveBeenCalled();
    expect(mockClassifyLegacyOrphansForUpdate).toHaveBeenCalledWith('my-stack');
    expect(mockHandoff).toHaveBeenCalled();
  });

  it('removes only classified orphans after handoff', async () => {
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([]);
    mockClassifyLegacyOrphansForUpdate.mockResolvedValueOnce({
      status: 'orphans',
      ids: ['orphan-1'],
    });
    mockRemoveContainers.mockResolvedValueOnce([{ id: 'orphan-1', success: true }]);

    const svc = ComposeService.getInstance(1);
    const promise = svc.updateStack('my-stack');
    await vi.advanceTimersByTimeAsync(3100);
    await promise;

    expect(mockHandoff).toHaveBeenCalled();
    expect(mockRemoveContainers).toHaveBeenCalledWith(['orphan-1']);
  });

  describe('when the Docker endpoint guard steps in after handoff', () => {
    const refusalMessage = 'Service "socket-proxy" carries the Docker connection.';

    it('names the guard\'s reason when it refuses to remove an orphan container', async () => {
      setupAutoCloseSpawn();
      mockListContainers.mockResolvedValue([]);
      mockClassifyLegacyOrphansForUpdate.mockResolvedValueOnce({ status: 'orphans', ids: ['proxy-1'] });
      mockRemoveContainers.mockResolvedValueOnce([{ id: 'proxy-1', success: false, error: refusalMessage, refused: true }]);

      const svc = ComposeService.getInstance(1);
      const result = svc.updateStack('my-stack').then(() => null, (e: Error) => e);
      await vi.advanceTimersByTimeAsync(3100);
      const error = await result;

      expect(error).not.toBeNull();
      expect(error!.message).toContain('Failed to remove 1 legacy orphan container(s) after handoff');
      expect(error!.message).toContain(refusalMessage);
    });

    it('keeps the update error and says why when the guard refused the rollback', async () => {
      const { DockerEndpointProtectedError } = await import('../helpers/dockerEndpointError');
      setupAutoCloseSpawn();
      mockListContainers.mockResolvedValue([]);
      mockClassifyLegacyOrphansForUpdate.mockResolvedValueOnce({ status: 'orphans', ids: ['orphan-1'] });
      mockRemoveContainers.mockResolvedValueOnce([{ id: 'orphan-1', success: false, error: 'removal failed' }]);
      mockCompensateWithCandidate.mockRejectedValueOnce(
        new DockerEndpointProtectedError({ reason: 'provider', service: 'socket-proxy', message: refusalMessage }),
      );

      const svc = ComposeService.getInstance(1);
      const result = svc.updateStack('my-stack').then(() => null, (e: Error) => e);
      await vi.advanceTimersByTimeAsync(3100);
      const error = await result;

      expect(error).not.toBeNull();
      expect(error!.message).toContain('Failed to remove 1 legacy orphan container(s) after handoff');
      expect(error!.message).toContain(`The rollback did not run: ${refusalMessage}`);
      expect(getComposeRollbackInfo(error)).toEqual({ attempted: true, rolledBack: false });
    });
  });
});

describe('ComposeService - Compose version notice', () => {
  const wsWithLog = () => {
    const log: string[] = [];
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1,
      OPEN: 1,
      send: vi.fn((data: string) => { log.push(data); }),
      close: vi.fn(),
    });
    return { ws, log };
  };
  const mismatched = (service: string) => ({
    Id: `${service}-1`,
    Names: [`/my-stack-${service}-1`],
    State: 'running',
    Labels: {
      'com.docker.compose.project': 'my-stack',
      'com.docker.compose.service': service,
      'com.docker.compose.version': '2.38.1',
    },
  });
  const matching = (service: string) => ({
    ...mismatched(service),
    Labels: { ...mismatched(service).Labels, 'com.docker.compose.version': '5.8.1' },
  });

  it('writes one explanation line before the up when a container was created by another version', async () => {
    const { ws, log } = wsWithLog();
    // Record how long the sent-output log is when `execute` spawns the up, so
    // "before the up" is asserted against the spawn itself.
    const logLengthAtSpawn: number[] = [];
    mockSpawn.mockImplementation(() => {
      logLengthAtSpawn.push(log.length);
      const proc = createMockProcess();
      Promise.resolve().then(() => proc.emit('close', 0));
      return proc;
    });
    mockListContainers.mockResolvedValue([mismatched('web')]);
    vi.spyOn(ComposeService.prototype, 'composeVersion').mockResolvedValue('5.8.1');

    const deploy = ComposeService.getInstance(1).deployStack('my-stack', ws as unknown as WebSocket);
    await vi.advanceTimersByTimeAsync(3100);
    await deploy;

    const notice = log.find(line => line.includes('runs this deploy'));
    expect(notice).toContain('=== Docker Compose 5.8.1 runs this deploy; web was created by Docker Compose 2.38.1');
    expect(notice).toContain('can be recreated even if its configuration is unchanged');
    expect(log.indexOf(notice as string)).toBeGreaterThanOrEqual(0);
    // The notice was already in the log when the up (the last spawn) started.
    expect(logLengthAtSpawn[logLengthAtSpawn.length - 1]).toBeGreaterThan(log.indexOf(notice as string));
  });

  it('names every affected service and pluralizes', async () => {
    const { ws, log } = wsWithLog();
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([mismatched('web'), mismatched('db')]);
    vi.spyOn(ComposeService.prototype, 'composeVersion').mockResolvedValue('5.8.1');

    const deploy = ComposeService.getInstance(1).deployStack('my-stack', ws as unknown as WebSocket);
    await vi.advanceTimersByTimeAsync(3100);
    await deploy;

    const notice = log.find(line => line.includes('runs this deploy'));
    expect(notice).toContain('db and web were created by Docker Compose 2.38.1');
    expect(notice).toContain('even if their configuration is unchanged');
  });

  it('writes nothing when every container matches the running version', async () => {
    const { ws, log } = wsWithLog();
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([matching('web')]);
    vi.spyOn(ComposeService.prototype, 'composeVersion').mockResolvedValue('5.8.1');

    const deploy = ComposeService.getInstance(1).deployStack('my-stack', ws as unknown as WebSocket);
    await vi.advanceTimersByTimeAsync(3100);
    await deploy;

    expect(log.some(line => line.includes('runs this deploy'))).toBe(false);
  });

  it('composeVersion logs and returns null when the CLI cannot be spawned', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorProc = createMockProcess();
    mockSpawn.mockImplementationOnce(() => {
      Promise.resolve().then(() => errorProc.emit('error', Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' })));
      return errorProc;
    });
    // Exercise the real probe rather than the beforeEach stub.
    vi.mocked(ComposeService.prototype.composeVersion).mockRestore();

    await expect(ComposeService.getInstance(1).composeVersion()).resolves.toBeNull();
    expect(warn.mock.calls.some(call => String(call[0]).includes('compose version unavailable'))).toBe(true);
  });

  it('writes nothing when the running version cannot be read, and still deploys', async () => {
    const { ws, log } = wsWithLog();
    setupAutoCloseSpawn();
    mockListContainers.mockResolvedValue([mismatched('web')]);

    const deploy = ComposeService.getInstance(1).deployStack('my-stack', ws as unknown as WebSocket);
    await vi.advanceTimersByTimeAsync(3100);
    await expect(deploy).resolves.toEqual({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });

    expect(log.some(line => line.includes('runs this deploy'))).toBe(false);
  });

  it('writes nothing when the container list fails, logs, and still deploys', async () => {
    const { ws, log } = wsWithLog();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setupAutoCloseSpawn();
    mockListContainers.mockRejectedValueOnce(new Error('docker gone'));
    mockListContainers.mockResolvedValue([]);

    const deploy = ComposeService.getInstance(1).deployStack('my-stack', ws as unknown as WebSocket);
    await vi.advanceTimersByTimeAsync(3100);
    await expect(deploy).resolves.toEqual({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });

    expect(log.some(line => line.includes('runs this deploy'))).toBe(false);
    expect(warn.mock.calls.some(call => String(call[0]).includes('Compose version notice unavailable'))).toBe(true);
  });

  it('writes the update notice on updateStack, before Compose runs', async () => {
    const { ws, log } = wsWithLog();
    const logLengthAtSpawn: number[] = [];
    mockSpawn.mockImplementation(() => {
      logLengthAtSpawn.push(log.length);
      const proc = createMockProcess();
      Promise.resolve().then(() => proc.emit('close', 0));
      return proc;
    });
    mockListContainers.mockResolvedValue([mismatched('web')]);
    mockClassifyLegacyOrphansForUpdate.mockResolvedValue({ status: 'none' });
    vi.spyOn(ComposeService.prototype, 'composeVersion').mockResolvedValue('5.8.1');

    const update = ComposeService.getInstance(1).updateStack('my-stack', ws as unknown as WebSocket);
    await vi.advanceTimersByTimeAsync(3100);
    await update;

    const notice = log.find(line => line.includes('runs this update'));
    expect(notice).toContain('=== Docker Compose 5.8.1 runs this update; web was created by Docker Compose 2.38.1');
    const noticeIndex = log.indexOf(notice as string);
    const recreating = log.findIndex(line => line.includes('Recreating containers'));
    expect(recreating).toBeGreaterThanOrEqual(0);
    expect(noticeIndex).toBeGreaterThan(recreating);
    // The notice was already in the log when the up (the last spawn) started.
    expect(logLengthAtSpawn[logLengthAtSpawn.length - 1]).toBeGreaterThan(noticeIndex);
  });
});

// ── Update policy re-check immediately before `up` ─────────────────────

describe('ComposeService - update policy re-check in updateStack', () => {
  it('refuses to recreate when the policy changed between the pull and the up', async () => {
    mockGetRegistries.mockReturnValue([]);
    mockClassifyLegacyOrphansForUpdate.mockResolvedValue({ status: 'none' });
    setupAutoCloseSpawn();
    const policyChanged = new Error('The update policy changed while the update was running');

    await expect(
      ComposeService.getInstance(1).updateStack(
        'my-stack',
        undefined,
        true,
        () => Promise.reject(policyChanged),
      ),
    ).rejects.toThrow(/policy changed/);

    const spawnArgs = mockSpawn.mock.calls.map(c => c[1] as string[]);
    // The pull ran; the recreation never did.
    expect(spawnArgs.some(args => args.includes('pull') || args.includes('--pull'))).toBe(true);
    expect(spawnArgs.some(args => args.includes('up'))).toBe(false);
  });

  it('recreates when the re-check passes', async () => {
    mockGetRegistries.mockReturnValue([]);
    mockClassifyLegacyOrphansForUpdate.mockResolvedValue({ status: 'none' });
    setupAutoCloseSpawn();
    const beforeUp = vi.fn().mockResolvedValue(undefined);

    await ComposeService.getInstance(1).updateStack('my-stack', undefined, true, beforeUp);

    expect(beforeUp).toHaveBeenCalledTimes(1);
    const spawnArgs = mockSpawn.mock.calls.map(c => c[1] as string[]);
    expect(spawnArgs.some(args => args.includes('up'))).toBe(true);
  });
});

describe('ComposeService - a refused stack is never reported as torn down or stopped', () => {
  const REFUSAL = 'Compose file "compose.yaml" expands to more than 250,000 nodes through nested YAML aliases.';

  it('downStack hands the refusal to its caller instead of swallowing it as "nothing to clean up"', async () => {
    mockSpawn.mockClear();
    mockSupersedeForContainerOp.mockClear();
    mockAssertComposeInputs.mockRejectedValue(new MockComposeExpansionRefusal(REFUSAL));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      await expect(ComposeService.getInstance(1).downStack('my-stack')).rejects.toBeInstanceOf(MockComposeExpansionRefusal);
      await expect(ComposeService.getInstance(1).downStack('my-stack', { removeVolumes: false })).rejects.toThrow('nested YAML aliases');
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(warn.mock.calls.some((call) => String(call[0]).includes('nothing to clean up'))).toBe(false);
      // The stack keeps running, so a refused teardown must not end the health
      // gates that observe it.
      expect(mockSupersedeForContainerOp).not.toHaveBeenCalled();
    } finally {
      mockAssertComposeInputs.mockReset();
      mockAssertComposeInputs.mockResolvedValue(undefined);
      warn.mockRestore();
    }
  });

  it('downStack reports an ordinary teardown failure instead of swallowing it', async () => {
    const svc = ComposeService.getInstance(1);
    stubRenderedVolumes(svc, ['my-stack_data']);
    mockSpawn.mockImplementation(() => { throw new Error('spawn docker ENOENT'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(svc.downStack('my-stack')).rejects.toBeInstanceOf(ComposeDownFailedError);
    expect(warn.mock.calls.some((call) => call.map(String).join(' ').includes('Some containers or volumes may still be in place'))).toBe(true);
    warn.mockRestore();
  });

  it.each(['down', 'stop', 'restart', 'start'] as const)('runCommand %s rejects with the refusal before Compose runs', async (action) => {
    mockSpawn.mockClear();
    mockAssertComposeInputs.mockRejectedValueOnce(new MockComposeExpansionRefusal(REFUSAL));

    await expect(ComposeService.getInstance(1).runCommand('my-stack', action)).rejects.toBeInstanceOf(MockComposeExpansionRefusal);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('runDown rejects with the refusal before Compose runs', async () => {
    mockSpawn.mockClear();
    mockAssertComposeInputs.mockRejectedValueOnce(new MockComposeExpansionRefusal(REFUSAL));

    await expect(ComposeService.getInstance(1).runDown('my-stack')).rejects.toBeInstanceOf(MockComposeExpansionRefusal);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it.each(['runDown', 'downStack'] as const)('%s --volumes names the refusal, not "volumes could not be checked"', async (method) => {
    mockSpawn.mockClear();
    const svc = ComposeService.getInstance(1);
    vi.spyOn(svc, 'renderConfig').mockResolvedValue({
      rendered: null, stderr: '', code: null, timedOut: false, refusal: REFUSAL,
    });

    await expect(svc[method]('my-stack', { removeVolumes: true })).rejects.toBeInstanceOf(MockComposeExpansionRefusal);
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});
