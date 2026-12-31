/**
 * Unit tests for SchedulerService — task execution, concurrent prevention,
 * license gating, cron parsing, and error handling.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ScanPolicy, ScheduledTask } from '../services/DatabaseService';

// ── Hoisted mocks ──────────────────────────────────────────────────────

const {
  mockGetDueScheduledTasks, mockCreateScheduledTaskRun, mockUpdateScheduledTaskRun,
  mockUpdateScheduledTask, mockCleanupOldTaskRuns, mockGetScheduledTask, mockGetNodes, mockGetNode,
  mockGetGlobalSettings, mockGetStackDossier,
  mockCreateSnapshot, mockInsertSnapshotFiles, mockClearStackUpdateStatus,
  mockMarkStaleRunsAsFailed, mockMarkStaleScansAsFailed, mockDeleteOldScans,
  mockGetTier, mockGetProxyHeaders,
  mockGetContainersByStack, mockRestartContainer, mockAssertNoEndpointContainers, mockFindContainerByName,
  mockStartContainer, mockStopContainer, mockPruneSystem,
  mockGetDocker,
  mockStackHeldImageIds,
  mockUpdateStack,
  mockGetStacks, mockGetStackContent, mockGetEnvContent, mockRefuseIfComposeFenced,
  mockCheckImage, mockRecheckStack,
  mockDispatchAlert, mockBroadcastEvent,
  mockGetProxyTarget,
  mockProbeRemoteMeta,
  mockRecheckRemoteStack,
  mockIsTrivyAvailable,
  mockScanAllNodeImages,
  mockDeleteScheduledTask,
  mockGetMatchingPolicy,
  mockRunCommand,
  mockAssertStackActionProjectClaimSafe,
  mockDeployStack,
  mockBackupStackFiles,
  mockCaptureCurrentBackup,
  mockEnforcePolicyPreDeploy,
  mockRenderConfig,
  mockRevalidateTrigger,
  mockInvalidateNodeCaches,
} = vi.hoisted(() => ({
  mockGetDueScheduledTasks: vi.fn().mockReturnValue([]),
  mockCreateScheduledTaskRun: vi.fn().mockReturnValue(1),
  mockUpdateScheduledTaskRun: vi.fn(),
  mockUpdateScheduledTask: vi.fn(),
  mockCleanupOldTaskRuns: vi.fn(),
  mockGetScheduledTask: vi.fn(),
  mockGetNodes: vi.fn().mockReturnValue([]),
  mockGetNode: vi.fn().mockReturnValue({ id: 1, name: 'local', type: 'local', status: 'online' }),
  mockGetGlobalSettings: vi.fn().mockReturnValue({}),
  mockGetStackDossier: vi.fn().mockReturnValue(undefined),
  mockCreateSnapshot: vi.fn().mockReturnValue(1),
  mockInsertSnapshotFiles: vi.fn(),
  mockClearStackUpdateStatus: vi.fn(),
  mockMarkStaleRunsAsFailed: vi.fn().mockReturnValue(0),
  mockMarkStaleScansAsFailed: vi.fn().mockReturnValue(0),
  mockDeleteOldScans: vi.fn().mockReturnValue(0),
  mockGetTier: vi.fn().mockReturnValue('paid'),
  mockGetProxyHeaders: vi.fn().mockReturnValue({ tier: 'paid' }),
  mockGetContainersByStack: vi.fn().mockResolvedValue([]),
  mockRestartContainer: vi.fn().mockResolvedValue(undefined),
  mockAssertNoEndpointContainers: vi.fn().mockResolvedValue(undefined),
  mockFindContainerByName: vi.fn().mockResolvedValue(null),
  mockStartContainer: vi.fn().mockResolvedValue(undefined),
  mockStopContainer: vi.fn().mockResolvedValue(undefined),
  mockPruneSystem: vi.fn().mockResolvedValue({ success: true, reclaimedBytes: 0 }),
  mockGetDocker: vi.fn(),
  mockStackHeldImageIds: vi.fn().mockReturnValue(new Set()),
  mockUpdateStack: vi.fn().mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null }),
  mockGetStacks: vi.fn().mockResolvedValue([]),
  mockGetStackContent: vi.fn().mockResolvedValue(''),
  mockRefuseIfComposeFenced: vi.fn().mockResolvedValue(undefined),
  mockGetEnvContent: vi.fn().mockResolvedValue(''),
  mockCheckImage: vi.fn().mockResolvedValue({ hasUpdate: false }),
  mockRecheckStack: vi.fn().mockResolvedValue({ outcome: 'cleared', warning: null }),
  mockDispatchAlert: vi.fn().mockResolvedValue({ persisted: true }),
  mockBroadcastEvent: vi.fn(),
  mockGetProxyTarget: vi.fn().mockReturnValue(null),
  mockProbeRemoteMeta: vi.fn().mockResolvedValue({ kind: 'no_target' }),
  mockRecheckRemoteStack: vi.fn().mockResolvedValue({ warning: null }),
  mockIsTrivyAvailable: vi.fn().mockReturnValue(true),
  mockScanAllNodeImages: vi.fn().mockResolvedValue({
    scanned: 0,
    skipped: 0,
    failed: 0,
    severity: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
    violations: [],
  }),
  mockDeleteScheduledTask: vi.fn(),
  mockGetMatchingPolicy: vi.fn().mockReturnValue(null),
  mockRunCommand: vi.fn().mockResolvedValue(undefined),
  mockAssertStackActionProjectClaimSafe: vi.fn().mockResolvedValue(undefined),
  mockDeployStack: vi.fn().mockResolvedValue(undefined),
  mockBackupStackFiles: vi.fn().mockResolvedValue(undefined),
  mockCaptureCurrentBackup: vi.fn().mockResolvedValue({ id: 'gen-1' }),
  mockEnforcePolicyPreDeploy: vi.fn(),
  mockRenderConfig: vi.fn().mockResolvedValue({
    rendered: JSON.stringify({ services: { web: { image: 'nginx:1' } } }),
    stderr: '', code: 0, timedOut: false,
  }),
  mockRevalidateTrigger: vi.fn().mockResolvedValue(null),
  mockInvalidateNodeCaches: vi.fn(),
}));

vi.mock('../helpers/cacheInvalidation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../helpers/cacheInvalidation')>();
  return {
    ...actual,
    invalidateNodeCaches: (...args: Parameters<typeof actual.invalidateNodeCaches>) => {
      mockInvalidateNodeCaches(...args);
      return actual.invalidateNodeCaches(...args);
    },
  };
});

vi.mock('../helpers/autoUpdateDigestGate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../helpers/autoUpdateDigestGate')>();
  return {
    ...actual,
    revalidateLocalAutoUpdateTrigger: (...args: Parameters<typeof actual.revalidateLocalAutoUpdateTrigger>) =>
      mockRevalidateTrigger(...args),
  };
});

vi.mock('../services/DatabaseService', () => ({
  DatabaseService: {
    getInstance: () => ({
      getDueScheduledTasks: mockGetDueScheduledTasks,
      createScheduledTaskRun: mockCreateScheduledTaskRun,
      updateScheduledTaskRun: mockUpdateScheduledTaskRun,
      updateScheduledTask: mockUpdateScheduledTask,
      cleanupOldTaskRuns: mockCleanupOldTaskRuns,
      getScheduledTask: mockGetScheduledTask,
      getUserById: (id: number) => id === 1 ? { id: 1, username: 'admin', role: 'admin' } : undefined,
      getNodes: mockGetNodes,
      getNode: mockGetNode,
      getGlobalSettings: mockGetGlobalSettings,
      getStackDossier: mockGetStackDossier,
      createSnapshot: mockCreateSnapshot,
      insertSnapshotFiles: mockInsertSnapshotFiles,
      clearStackUpdateStatus: mockClearStackUpdateStatus,
      markStaleRunsAsFailed: mockMarkStaleRunsAsFailed,
      markStaleScansAsFailed: mockMarkStaleScansAsFailed,
      deleteOldScans: mockDeleteOldScans,
      deleteScheduledTask: mockDeleteScheduledTask,
      getMatchingPolicy: mockGetMatchingPolicy,
    }),
  },
}));

vi.mock('../services/FleetSyncService', () => ({
  FleetSyncService: {
    getSelfIdentity: () => 'self-node',
  },
}));

vi.mock('../services/LicenseService', () => ({
  LicenseService: {
    getInstance: () => ({
      getTier: mockGetTier,
      getProxyHeaders: mockGetProxyHeaders,
    }),
  },
}));


vi.mock('../services/DockerController', () => ({
  default: {
    getInstance: () => ({
      getContainersByStack: mockGetContainersByStack,
      restartContainer: mockRestartContainer,
      assertNoDockerEndpointContainers: mockAssertNoEndpointContainers,
      findContainerByName: mockFindContainerByName,
      startContainer: mockStartContainer,
      stopContainer: mockStopContainer,
      pruneSystem: mockPruneSystem,
    }),
  },
}));

vi.mock('../services/SelfIdentityService', () => ({
  default: {
    getInstance: () => ({
      initialize: vi.fn().mockResolvedValue(undefined),
      isOwnContainer: vi.fn().mockReturnValue(false),
      isOwnImage: vi.fn().mockReturnValue(false),
      resetForTesting: vi.fn(),
    }),
  },
}));

vi.mock('../services/ComposeService', () => ({
  ComposeService: {
    getInstance: () => ({
      // A scheduled update evaluates io.sencho.update first and before the gate.
      renderConfig: mockRenderConfig,
      updateStack: mockUpdateStack,
      runCommand: mockRunCommand,
      assertStackActionProjectClaimSafe: mockAssertStackActionProjectClaimSafe,
      deployStack: mockDeployStack,
    }),
  },
}));

vi.mock('../services/FileSystemService', () => ({
  FileSystemService: {
    getInstance: () => ({
      getStacks: mockGetStacks,
      getStackContent: mockGetStackContent,
      refuseIfComposeFenced: mockRefuseIfComposeFenced,
      getEnvContent: mockGetEnvContent,
      backupStackFiles: mockBackupStackFiles,
    }),
  },
}));

vi.mock('../services/StackUpdateRecoveryService', () => ({
  StackUpdateRecoveryService: {
    getInstance: () => ({
      captureCurrentBackup: mockCaptureCurrentBackup,
      getHeldImageIds: mockStackHeldImageIds,
    }),
  },
}));

vi.mock('../services/ImageUpdateService', () => ({
  ImageUpdateService: {
    // Default on so existing executeUpdate tests keep prior behavior.
    isChecksEnabled: () => true,
    getInstance: () => ({
      checkImage: mockCheckImage,
      recheckStack: mockRecheckStack,
    }),
  },
  UPDATE_VERIFICATION_INCOMPLETE_WARNING:
    'The update command completed, but Sencho could not fully verify whether an image update remains.',
}));

vi.mock('../services/NotificationService', () => ({
  NotificationService: {
    getInstance: () => ({
      dispatchAlert: mockDispatchAlert,
      broadcastEvent: mockBroadcastEvent,
    }),
  },
}));

vi.mock('../services/CloudBackupService', () => ({
  CloudBackupService: {
    getInstance: () => ({
      isEnabled: () => false,
      isAutoUploadOn: () => false,
      uploadSnapshot: vi.fn().mockResolvedValue(undefined),
    }),
  },
}));

vi.mock('../services/NodeRegistry', () => ({
  NodeRegistry: {
    getInstance: () => ({
      getDefaultNodeId: () => 1,
      getNode: mockGetNode,
      getProxyTarget: mockGetProxyTarget,
      getDocker: mockGetDocker,
      probeRemoteMeta: mockProbeRemoteMeta,
    }),
  },
}));

vi.mock('../services/TrivyService', () => ({
  default: {
    getInstance: () => ({
      isTrivyAvailable: mockIsTrivyAvailable,
      scanAllNodeImages: mockScanAllNodeImages,
      getSource: () => 'managed',
      detectTrivy: vi.fn().mockResolvedValue(undefined),
    }),
  },
}));

vi.mock('../services/PolicyEnforcement', () => ({
  enforcePolicyPreDeploy: mockEnforcePolicyPreDeploy,
  // The mixed-fleet candidate decision has its own suite; here it must simply
  // allow, so the code around it is what these tests exercise.
  evaluateRemoteCandidateSupport: vi.fn().mockReturnValue({ ok: true, bypassed: false, violations: [] }),
}));

vi.mock('../helpers/registryDeliveryOutbound', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../helpers/registryDeliveryOutbound')>();
  return {
    ...actual,
    prepareOutboundRegistryDeliveryBody: vi.fn(
      (...args: Parameters<typeof actual.prepareOutboundRegistryDeliveryBody>) =>
        actual.prepareOutboundRegistryDeliveryBody(...args),
    ),
  };
});

// The policy module holds the ComposeService class from its own import, so
// a getInstance mock is not visible to it; these suites are about the code
// around the policy, which has its own tests.
vi.mock('../services/updatePolicy', () => import('./__helpers__/allowingUpdatePolicy').then(m => m.allowingUpdatePolicyModule()));

vi.mock('../services/RemoteImageUpdateService', () => ({
  RemoteImageUpdateService: {
    getInstance: () => ({ recheckRemoteStack: mockRecheckRemoteStack }),
  },
}));

import { SchedulerService } from '../services/SchedulerService';
import { HealthGateService } from '../services/HealthGateService';
import { StackOpLockService } from '../services/StackOpLockService';
import { prepareOutboundRegistryDeliveryBody } from '../helpers/registryDeliveryOutbound';
import { DockerEndpointProtectedError } from '../helpers/dockerEndpointError';

beforeEach(() => {
  vi.clearAllMocks();
  // Lifecycle/update handlers run through the real StackOpLockService; reset it
  // so a lock left held by one test cannot make a later test skip its op.
  StackOpLockService.resetForTests();
  // clearAllMocks only clears call history, not implementations, so restore the
  // mocks that individual tests mutate (tier, node lookup, proxy target) to
  // their documented defaults. Without this a test that points getNode at a
  // remote node or drops the tier leaks that state into every later test in the
  // file.
  mockGetTier.mockReturnValue('paid');
  mockGetNode.mockReturnValue({ id: 1, name: 'local', type: 'local', status: 'online' });
  mockGetProxyTarget.mockReturnValue(null);
  mockGetDocker.mockReset();
  mockPruneSystem.mockReset().mockResolvedValue({ success: true, reclaimedBytes: 0 });
  mockStackHeldImageIds.mockReturnValue(new Set());
  // Documentation capture is opt-in and off by default; reset so a test that
  // enables it does not leak into later snapshot tests.
  mockGetGlobalSettings.mockReturnValue({});
  mockGetStackDossier.mockReturnValue(undefined);
  // Default: the scan-policy gate allows. Individual tests override to a block.
  mockEnforcePolicyPreDeploy.mockResolvedValue({ ok: true, bypassed: false, violations: [] });
  mockRenderConfig.mockResolvedValue({
    rendered: JSON.stringify({ services: { web: { image: 'nginx:1' } } }),
    stderr: '', code: 0, timedOut: false,
  });
  mockRevalidateTrigger.mockResolvedValue(null);
  (SchedulerService as any).instance = undefined;
});

// ── calculateNextRun ───────────────────────────────────────────────────

describe('SchedulerService - calculateNextRun', () => {
  it('returns a future timestamp for valid cron expression', () => {
    const svc = SchedulerService.getInstance();
    const next = svc.calculateNextRun('*/5 * * * *'); // Every 5 minutes
    expect(next).toBeGreaterThan(Date.now());
  });

  it('throws on invalid cron expression', () => {
    const svc = SchedulerService.getInstance();
    expect(() => svc.calculateNextRun('not a cron')).toThrow();
  });
});

describe('SchedulerService - calculateRunsWithin', () => {
  it('expands hourly cron into every firing within a 24h window when limit allows', () => {
    const svc = SchedulerService.getInstance();
    const from = Date.now();
    const to = from + 24 * 60 * 60 * 1000;
    const runs = svc.calculateRunsWithin('0 * * * *', from, to, 32);
    expect(runs.length).toBeGreaterThanOrEqual(23);
    expect(runs.length).toBeLessThanOrEqual(24);
    for (const run of runs) {
      expect(run).toBeGreaterThanOrEqual(from);
      expect(run).toBeLessThanOrEqual(to);
    }
  });

  it('returns a single firing for a daily cron', () => {
    const svc = SchedulerService.getInstance();
    const from = Date.now();
    const to = from + 24 * 60 * 60 * 1000;
    const runs = svc.calculateRunsWithin('0 3 * * *', from, to);
    expect(runs.length).toBeLessThanOrEqual(2);
    expect(runs.length).toBeGreaterThanOrEqual(1);
  });

  it('honours the limit parameter to avoid runaway expansions', () => {
    const svc = SchedulerService.getInstance();
    const from = Date.now();
    const to = from + 60 * 60 * 1000;
    const runs = svc.calculateRunsWithin('* * * * *', from, to, 5);
    expect(runs.length).toBe(5);
  });

  it('returns empty array for invalid cron instead of throwing', () => {
    const svc = SchedulerService.getInstance();
    const from = Date.now();
    const to = from + 60 * 60 * 1000;
    expect(svc.calculateRunsWithin('not a cron', from, to)).toEqual([]);
  });
});

// ── License gating ─────────────────────────────────────────────────────

describe('SchedulerService - scheduled tasks run on every tier', () => {
  function makeTask(overrides: Partial<any> = {}) {
    return {
      id: 1,
      name: 'test-task',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: 'my-stack',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
      ...overrides,
    };
  }

  it('runs tasks on the Community tier (no paid gate)', async () => {
    mockGetTier.mockReturnValue('community');
    mockGetDueScheduledTasks.mockReturnValue([makeTask()]);
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Service: 'web' }]);

    const svc = SchedulerService.getInstance();
    await (svc as any).tick();

    await new Promise(r => setTimeout(r, 50));
    expect(mockCreateScheduledTaskRun).toHaveBeenCalled();
  });

  it('runs update tasks on the Community tier', async () => {
    mockGetTier.mockReturnValue('community');
    mockGetDueScheduledTasks.mockReturnValue([makeTask({ action: 'update' })]);
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Image: 'nginx:latest' }]);
    mockCheckImage.mockResolvedValue({ hasUpdate: false });

    const svc = SchedulerService.getInstance();
    await (svc as any).tick();

    // Wait for the async task to settle
    await new Promise(r => setTimeout(r, 50));
    expect(mockCreateScheduledTaskRun).toHaveBeenCalled();
  });

  it('runs snapshot tasks on the Community tier', async () => {
    mockGetTier.mockReturnValue('community');
    mockGetDueScheduledTasks.mockReturnValue([makeTask({ action: 'snapshot', target_type: 'fleet' })]);

    const svc = SchedulerService.getInstance();
    await (svc as any).tick();

    await new Promise(r => setTimeout(r, 50));
    expect(mockCreateScheduledTaskRun).toHaveBeenCalled();
  });

  it('runs tasks on the paid tier', async () => {
    mockGetTier.mockReturnValue('paid');
    mockGetDueScheduledTasks.mockReturnValue([makeTask({ action: 'restart' })]);
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Service: 'web' }]);

    const svc = SchedulerService.getInstance();
    await (svc as any).tick();

    await new Promise(r => setTimeout(r, 50));
    expect(mockCreateScheduledTaskRun).toHaveBeenCalled();
  });
});

// ── Concurrent task prevention ─────────────────────────────────────────

describe('SchedulerService - concurrent task prevention', () => {
  it('does not execute a task that is already in runningTasks', async () => {
    mockGetTier.mockReturnValue('paid');
    mockGetDueScheduledTasks.mockReturnValue([{
      id: 42,
      name: 'running-task',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: 'my-stack',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    }]);

    const svc = SchedulerService.getInstance();
    // Pre-add the task to runningTasks
    (svc as any).runningTasks.add(42);

    await (svc as any).tick();
    await new Promise(r => setTimeout(r, 50));

    expect(mockCreateScheduledTaskRun).not.toHaveBeenCalled();
  });

  it('removes task from runningTasks after completion', async () => {
    mockGetTier.mockReturnValue('paid');
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Service: 'web' }]);

    const svc = SchedulerService.getInstance();
    mockGetScheduledTask.mockReturnValue({
      id: 99,
      name: 'trigger-test',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: 'my-stack',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });

    await svc.triggerTask(99, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect((svc as any).runningTasks.has(99)).toBe(false);
  });

  it('removes task from runningTasks even on failure', async () => {
    const svc = SchedulerService.getInstance();
    mockGetScheduledTask.mockReturnValue({
      id: 100,
      name: 'fail-test',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: null, // Will cause error: "requires target_id"
      node_id: null,
      created_by: 'admin',
      last_status: null,
    });

    await svc.triggerTask(100, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect((svc as any).runningTasks.has(100)).toBe(false);
    // Error should have been recorded
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({ status: 'failure' })
    );
  });
});

// ── triggerTask ────────────────────────────────────────────────────────

describe('SchedulerService - triggerTask', () => {
  it('throws when task not found', async () => {
    mockGetScheduledTask.mockReturnValue(undefined);

    const svc = SchedulerService.getInstance();
    await expect(svc.triggerTask(999, { userId: 1, username: 'admin', role: 'admin' } as const)).rejects.toThrow('Task not found');
  });

  it('throws when task is already running', async () => {
    mockGetScheduledTask.mockReturnValue({ id: 50, name: 'busy' });

    const svc = SchedulerService.getInstance();
    (svc as any).runningTasks.add(50);

    await expect(svc.triggerTask(50, { userId: 1, username: 'admin', role: 'admin' } as const)).rejects.toThrow('already running');
  });

  it('sets triggered_by to manual', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 55,
      name: 'manual-test',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: false, // Disabled — but triggerTask should still work
      target_id: 'my-stack',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Service: 'web' }]);

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(55, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockCreateScheduledTaskRun).toHaveBeenCalledWith(
      expect.objectContaining({ triggered_by: 'manual' })
    );
  });
});

// ── executeRestart ─────────────────────────────────────────────────────

describe('SchedulerService - executeRestart', () => {
  it('restarts all containers in a stack', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 60,
      name: 'restart-all',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: 'my-stack',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([
      { Id: 'c1', Service: 'web' },
      { Id: 'c2', Service: 'db' },
      // A rollback stopped and kept this one.
      { Id: 'c3', Service: 'web', Names: ['/my-stack-web-1-replaced-0123456789ab'], State: 'exited' },
    ]);

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(60, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockRestartContainer.mock.calls.map(([id]) => id)).toEqual(['c1', 'c2']);
  });

  it('skips the whole restart while a data restore owns the stack', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 65,
      name: 'restart-fenced',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: 'my-stack',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([
      { Id: 'c1', Service: 'web' },
      { Id: 'c2', Service: 'db' },
    ]);
    // The lock a staged overwrite holds for a stack whose model uses its volume.
    expect(StackOpLockService.getInstance().tryAcquire(1, 'my-stack', 'data_restore', 'system:data-restore').acquired).toBe(true);

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(65, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockRestartContainer).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({ status: 'failure', error: expect.stringContaining('data_restore') }),
    );
  });

  it('refuses the whole scheduled restart before restarting any sibling of the Docker endpoint container', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 62,
      name: 'restart-with-proxy',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: 'my-stack',
      node_id: 1,
      target_services: null,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([
      { Id: 'c1', Service: 'web' },
      { Id: 'c2', Service: 'socket-proxy' },
    ]);
    mockAssertNoEndpointContainers.mockRejectedValueOnce(new Error('carries the Docker connection'));

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(62, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockAssertNoEndpointContainers).toHaveBeenCalledWith(['c1', 'c2'], 'restart');
    expect(mockRestartContainer).not.toHaveBeenCalled();
  });

  it('restarts only specified services when target_services set', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 61,
      name: 'restart-filtered',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: 'my-stack',
      node_id: 1,
      target_services: JSON.stringify(['web']),
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([
      { Id: 'c1', Service: 'web' },
      { Id: 'c2', Service: 'db' },
    ]);

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(61, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockRestartContainer).toHaveBeenCalledTimes(1);
    expect(mockRestartContainer).toHaveBeenCalledWith('c1', { endpointGuard: 'batch-checked' });
  });

  it('refuses a scheduled restart when the Compose project is claimed twice', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 66,
      name: 'restart-shared-project',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: 'my-stack',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockAssertStackActionProjectClaimSafe.mockRejectedValueOnce(
      Object.assign(
        new Error('Sencho cannot restart "my-stack" because the Compose project is claimed by more than one stack. Nothing was stopped.'),
        { code: 'project_claim_conflict' },
      ),
    );

    await SchedulerService.getInstance().triggerTask(66, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockAssertStackActionProjectClaimSafe).toHaveBeenCalledWith('my-stack', 'restart');
    expect(mockRestartContainer).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        status: 'failure',
        error: expect.stringContaining('claimed by more than one stack'),
      }),
    );
  });

  it('ends the gate of every named service, not just the first', async () => {
    // The task restarts both services' containers, so both of their gates are
    // judging containers that are about to be replaced. Scoping the supersede to
    // the first name left the second one observing, and a poll in the gap
    // between a container exiting and starting again would record the scheduled
    // restart as a failed update and offer a Restore for a service that is fine.
    mockGetScheduledTask.mockReturnValue({
      id: 64,
      name: 'restart-two',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: 'my-stack',
      node_id: 1,
      target_services: JSON.stringify(['web', 'db']),
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([
      { Id: 'c1', Service: 'web' },
      { Id: 'c2', Service: 'db' },
    ]);
    const supersede = vi.spyOn(HealthGateService.prototype, 'supersedeForContainerOp').mockReturnValue(0);

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(64, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockRestartContainer).toHaveBeenCalledTimes(2);
    expect(supersede).toHaveBeenCalledWith(1, 'my-stack', expect.stringContaining('restarted'), ['web', 'db']);
    supersede.mockRestore();
  });

  it('records failure when no containers found', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 62,
      name: 'restart-empty',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: 'empty-stack',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([]);

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(62, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({ status: 'failure', error: expect.stringContaining('No containers') })
    );
  });

  it('restarts a standalone container by name', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 63,
      name: 'restart-ctr',
      action: 'restart',
      target_type: 'container',
      cron_expression: '0 3 * * *',
      enabled: true,
      target_id: 'watchtower',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockFindContainerByName.mockResolvedValue({
      id: 'abc123deadbeef',
      name: 'watchtower',
      state: 'running',
      image: 'containrrr/watchtower',
      stackProject: null,
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(63, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockFindContainerByName).toHaveBeenCalledWith('watchtower');
    expect(mockRestartContainer).toHaveBeenCalledWith('abc123deadbeef');
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        status: 'success',
        output: expect.stringContaining('watchtower'),
      }),
    );
  });

  it('records failure when container name is missing', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 64,
      name: 'restart-missing',
      action: 'restart',
      target_type: 'container',
      cron_expression: '0 3 * * *',
      enabled: true,
      target_id: 'gone-container',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockFindContainerByName.mockResolvedValue(null);

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(64, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        status: 'failure',
        error: expect.stringContaining('gone-container'),
      }),
    );
  });

  it('resolves a new container ID when the name matches after recreation', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 65,
      name: 'restart-recreated',
      action: 'restart',
      target_type: 'container',
      cron_expression: '0 3 * * *',
      enabled: true,
      target_id: 'sidecar',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockFindContainerByName
      .mockResolvedValueOnce({
        id: 'old-id-111',
        name: 'sidecar',
        state: 'running',
        image: 'sidecar:latest',
        stackProject: null,
      })
      .mockResolvedValueOnce({
        id: 'new-id-222',
        name: 'sidecar',
        state: 'running',
        image: 'sidecar:latest',
        stackProject: null,
      });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(65, { userId: 1, username: 'admin', role: 'admin' } as const);
    await svc.triggerTask(65, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockRestartContainer).toHaveBeenNthCalledWith(1, 'old-id-111');
    expect(mockRestartContainer).toHaveBeenNthCalledWith(2, 'new-id-222');
  });
});

// ── executePrune ───────────────────────────────────────────────────────

describe('SchedulerService - executePrune', () => {
  it('prunes all targets by default', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 70,
      name: 'prune-all',
      action: 'prune',
      cron_expression: '0 3 * * *',
      enabled: true,
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(70, { userId: 1, username: 'admin', role: 'admin' } as const);

    // Should prune all 4 targets
    expect(mockPruneSystem).toHaveBeenCalledTimes(4);
  });

  it('prunes only specified targets', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 71,
      name: 'prune-some',
      action: 'prune',
      cron_expression: '0 3 * * *',
      enabled: true,
      node_id: 1,
      prune_targets: JSON.stringify(['images', 'volumes']),
      created_by: 'admin',
      last_status: null,
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(71, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockPruneSystem).toHaveBeenCalledTimes(2);
    expect(mockPruneSystem).toHaveBeenCalledWith('images', undefined, expect.any(Function));
    expect(mockPruneSystem).toHaveBeenCalledWith('volumes', undefined, expect.any(Function));
  });

  it('includes label filter when configured', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 72,
      name: 'prune-labeled',
      action: 'prune',
      cron_expression: '0 3 * * *',
      enabled: true,
      node_id: 1,
      prune_targets: JSON.stringify(['containers']),
      prune_label_filter: 'env=staging',
      created_by: 'admin',
      last_status: null,
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(72, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockPruneSystem).toHaveBeenCalledWith('containers', 'env=staging', expect.any(Function));
  });

  it('marks scheduled prune runs as failed when a target prune fails', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 74,
      name: 'prune-fails',
      action: 'prune',
      cron_expression: '0 3 * * *',
      enabled: true,
      node_id: 1,
      prune_targets: JSON.stringify(['images']),
      created_by: 'admin',
      last_status: null,
    });
    mockPruneSystem.mockRejectedValueOnce(new Error('docker prune failed'));

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(74, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        status: 'failure',
        error: expect.stringContaining('images: failed (docker prune failed)'),
      }),
    );
    expect(mockUpdateScheduledTask).toHaveBeenCalledWith(
      74,
      expect.objectContaining({ last_status: 'failure' }),
    );
  });

  it('marks scheduled prune runs as failed when a target reports an unverified prune', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 75,
      name: 'prune-unverified',
      action: 'prune',
      cron_expression: '0 3 * * *',
      enabled: true,
      node_id: 1,
      prune_targets: JSON.stringify(['images']),
      created_by: 'admin',
      last_status: null,
    });
    mockPruneSystem.mockResolvedValueOnce({
      success: false,
      reclaimedBytes: 0,
      reclaimedBytesUnknown: false,
      failures: ['Image img-1 became protected or held before removal'],
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(75, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        status: 'failure',
        error: expect.stringMatching(/images: failed \(Image img-1 (?:is|became) protected or held/),
      }),
    );
    expect(mockUpdateScheduledTask).toHaveBeenCalledWith(
      75,
      expect.objectContaining({ last_status: 'failure' }),
    );
  });

  it('fails a scheduled prune when two labelled images were reviewed and a hold appears before removal', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 76,
      name: 'prune-label-hold',
      action: 'prune',
      cron_expression: '0 3 * * *',
      enabled: true,
      node_id: 1,
      prune_targets: JSON.stringify(['images']),
      prune_label_filter: 'env=staging',
      created_by: 'admin',
      last_status: null,
    });

    const { ServiceUpdateRecoveryService } = await import('../services/ServiceUpdateRecoveryService');
    vi.spyOn(ServiceUpdateRecoveryService.getInstance(), 'getHeldImageIds')
      .mockReturnValue(new Set());

    // Hold reads in order: initial review, one per reviewed image, then the
    // read immediately before the first removal. Taking the hold on that
    // fourth read models a generation captured after review.
    let holdReads = 0;
    mockStackHeldImageIds.mockImplementation(() => {
      holdReads += 1;
      return holdReads >= 4 ? new Set(['img-1']) : new Set();
    });

    const images = [
      { Id: 'img-1', RepoTags: ['app:1'], Labels: { env: 'staging' }, Containers: 0, Size: 100 },
      { Id: 'img-2', RepoTags: ['app:2'], Labels: { env: 'staging' }, Containers: 0, Size: 200 },
    ];
    const removed: string[] = [];
    const fakeDocker = {
      listImages: vi.fn(async () => images),
      listContainers: vi.fn(async () => []),
      getImage: vi.fn((id: string) => ({
        remove: vi.fn(async () => { removed.push(id); }),
      })),
    };
    mockGetDocker.mockReturnValue(fakeDocker);

    const actual = await vi.importActual<typeof import('../services/DockerController')>('../services/DockerController');
    const controller = actual.default.getInstance(1);
    mockPruneSystem.mockImplementation(
      (target: 'containers' | 'images' | 'networks' | 'volumes', label?: string, held?: (id: string) => boolean) =>
        controller.pruneSystem(target, label, held),
    );

    await SchedulerService.getInstance().triggerTask(76, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(removed).toEqual(['img-2']);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        status: 'failure',
        error: expect.stringMatching(/images: failed \(Image img-1 (?:is|became) protected or held/),
      }),
    );
    expect(mockUpdateScheduledTask).toHaveBeenCalledWith(
      76,
      expect.objectContaining({ last_status: 'failure' }),
    );
  });

  it('fails scheduled prune tasks that target remote nodes before pruning', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 73,
      name: 'remote-prune',
      action: 'prune',
      cron_expression: '0 3 * * *',
      enabled: true,
      node_id: 2,
      created_by: 'admin',
      last_status: null,
    });
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online' });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(73, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockPruneSystem).not.toHaveBeenCalled();
    expect(mockInvalidateNodeCaches).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        status: 'failure',
        error: expect.stringMatching(/local node/i),
      }),
    );
  });

  it('invalidates node caches for the target node after scheduled prune completes', async () => {
    mockGetNode.mockReturnValue({ id: 7, name: 'local-7', type: 'local', status: 'online' });
    mockGetScheduledTask.mockReturnValue({
      id: 77,
      name: 'prune-cache-invalidation',
      action: 'prune',
      cron_expression: '0 3 * * *',
      enabled: true,
      node_id: 7,
      prune_targets: JSON.stringify(['networks', 'volumes']),
      created_by: 'admin',
      last_status: null,
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(77, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockPruneSystem).toHaveBeenCalledTimes(2);
    expect(mockInvalidateNodeCaches).toHaveBeenCalledTimes(1);
    expect(mockInvalidateNodeCaches).toHaveBeenCalledWith(7);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({ status: 'success' }),
    );
  });

  it('invalidates node caches after partial prune failure when an earlier target completed', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 78,
      name: 'prune-partial-failure',
      action: 'prune',
      cron_expression: '0 3 * * *',
      enabled: true,
      node_id: 1,
      prune_targets: JSON.stringify(['networks', 'images']),
      created_by: 'admin',
      last_status: null,
    });
    mockPruneSystem
      .mockResolvedValueOnce({ success: true, reclaimedBytes: 0 })
      .mockRejectedValueOnce(new Error('docker prune failed'));

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(78, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockInvalidateNodeCaches).toHaveBeenCalledTimes(1);
    expect(mockInvalidateNodeCaches).toHaveBeenCalledWith(1);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({ status: 'failure' }),
    );
  });

  it('does not invalidate node caches when every prune target throws before completing', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 79,
      name: 'prune-all-throw',
      action: 'prune',
      cron_expression: '0 3 * * *',
      enabled: true,
      node_id: 1,
      prune_targets: JSON.stringify(['images']),
      created_by: 'admin',
      last_status: null,
    });
    mockPruneSystem.mockRejectedValueOnce(new Error('daemon unreachable'));

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(79, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockInvalidateNodeCaches).not.toHaveBeenCalled();
  });
});

// ── executeUpdate ──────────────────────────────────────────────────────

describe('SchedulerService - executeUpdate', () => {
  it('rejects a missing manual actor even when the resolved roster is empty', async () => {
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('update', { target_id: '*' }));
    mockGetStacks.mockResolvedValue([]);

    await SchedulerService.getInstance().triggerTask(300);

    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({
      status: 'failure', error: 'Scheduled update caller no longer exists.',
    }));
    expect(mockUpdateStack).not.toHaveBeenCalled();
    expect(mockCheckImage).not.toHaveBeenCalled();
  });

  it('authorizes the complete resolved roster before any stack mutation', async () => {
    mockGetStacks.mockResolvedValue(['allowed', 'denied']);
    const authorizeAll = vi.fn((_nodeId: number, stacks: readonly string[]) => {
      if (stacks.includes('denied')) throw new Error('Roster denied');
    });

    await expect(SchedulerService.getInstance()['executeUpdate'](
      makeLifecycleTask('update', { target_id: '*' }), authorizeAll,
    )).rejects.toThrow('Roster denied');

    expect(authorizeAll).toHaveBeenCalledWith(1, ['allowed', 'denied']);
    expect(mockGetContainersByStack).not.toHaveBeenCalled();
    expect(mockUpdateStack).not.toHaveBeenCalled();
    expect(mockCheckImage).not.toHaveBeenCalled();
  });

  it('updates stack when image update available', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 80,
      name: 'update-stack',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([
      { Id: 'c1', Image: 'nginx:latest' },
    ]);
    mockCheckImage.mockResolvedValue({ hasUpdate: true, digestUpdate: true }); // Update available

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(80, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateStack).toHaveBeenCalledWith('web-app', undefined, true, expect.any(Function));
    expect(mockRecheckStack).toHaveBeenCalledWith(1, 'web-app', { verification: true });
    expect(mockClearStackUpdateStatus).not.toHaveBeenCalled();
    expect(mockBroadcastEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'state-invalidate',
      scope: 'image-updates',
      nodeId: 1,
      stackName: 'web-app',
    }));
  });

  it('reports a scheduled auto-update refused because the Compose project is claimed twice', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 83,
      name: 'update-shared-project',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Image: 'nginx:latest' }]);
    mockCheckImage.mockResolvedValue({ hasUpdate: true, digestUpdate: true });
    mockUpdateStack.mockRejectedValueOnce(
      Object.assign(
        new Error('Sencho cannot run this operation on "web-app" because the Compose project is claimed by more than one stack.'),
        { code: 'project_claim_conflict' },
      ),
    );

    await SchedulerService.getInstance().triggerTask(83, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateStack).toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        output: expect.stringContaining('claimed by more than one stack'),
      }),
    );
  });

  it('refuses a scheduled update whose compose file a data restore is overwriting before the gate runs', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 81,
      name: 'update-fenced',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Image: 'nginx:latest' }]);
    mockCheckImage.mockResolvedValue({ hasUpdate: true, digestUpdate: true });
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    mockRefuseIfComposeFenced.mockRejectedValueOnce(new DataRestoreFenceError('/srv/web-app/data', 'browse', 'directory'));

    await SchedulerService.getInstance().triggerTask(81, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockRefuseIfComposeFenced).toHaveBeenCalledWith('web-app');
    expect(mockEnforcePolicyPreDeploy).not.toHaveBeenCalled();
    expect(mockUpdateStack).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({ output: expect.stringMatching(/Stack "web-app" failed: .*data restore is overwriting/) }),
    );
  });

  it('answers a scheduled update whose compose file cannot be rendered with the fence when a data restore holds it, and with the policy skip otherwise', async () => {
    const updatePolicy = await import('../services/updatePolicy');
    const actual = await vi.importActual<typeof import('../services/updatePolicy')>('../services/updatePolicy');
    const resolve = vi.spyOn(updatePolicy, 'resolveUpdatePolicy').mockImplementation(async (_nodeId, request) =>
      actual.evaluateUpdatePolicy({ renderable: false }, request));
    const recorded = vi.spyOn(updatePolicy, 'recordUpdatePolicyDecision').mockImplementation(() => undefined);
    mockGetScheduledTask.mockReturnValue({
      id: 82,
      name: 'update-unrendered',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Image: 'nginx:latest' }]);
    mockCheckImage.mockResolvedValue({ hasUpdate: true, digestUpdate: true });
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    try {
      mockRefuseIfComposeFenced.mockRejectedValueOnce(new DataRestoreFenceError('/srv/web-app/data', 'browse', 'directory'));
      await SchedulerService.getInstance().triggerTask(82, { userId: 1, username: 'admin', role: 'admin' } as const);
      expect(mockRefuseIfComposeFenced).toHaveBeenCalledWith('web-app');
      expect(recorded).not.toHaveBeenCalled();
      expect(mockUpdateScheduledTaskRun).toHaveBeenLastCalledWith(
        expect.any(Number),
        expect.objectContaining({ output: expect.stringMatching(/Stack "web-app" failed: .*data restore is overwriting/) }),
      );

      // Not fenced: the skip stands and is recorded.
      await SchedulerService.getInstance().triggerTask(82, { userId: 1, username: 'admin', role: 'admin' } as const);
      expect(recorded).toHaveBeenCalledTimes(1);
      expect(mockUpdateScheduledTaskRun).toHaveBeenLastCalledWith(
        expect.any(Number),
        expect.objectContaining({ output: expect.not.stringMatching(/failed/) }),
      );
      expect(mockEnforcePolicyPreDeploy).not.toHaveBeenCalled();
      expect(mockUpdateStack).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
      recorded.mockRestore();
    }
  });

  it('re-checks the trigger under the lock before a scheduled apply', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 187,
      name: 'update-label-change',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Image: 'nginx:latest' }]);
    mockCheckImage.mockResolvedValue({ hasUpdate: true, digestUpdate: true });
    mockRevalidateTrigger.mockResolvedValue('Stack "web-app": the only available update is skipped; no update applied');

    await SchedulerService.getInstance().triggerTask(187, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockRevalidateTrigger).toHaveBeenCalledWith(1, 'web-app', expect.any(Function), expect.any(Function));
    expect(mockUpdateStack).not.toHaveBeenCalled();
    expect(mockRecheckStack).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'success', output: expect.stringContaining('skipped') }),
    );
  });

  it('blocks scheduled Compose apply when a sibling image check failed', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 186,
      name: 'update-check-errors',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([
      { Id: 'c1', Image: 'nginx:latest' },
      { Id: 'c2', Image: 'redis:latest' },
    ]);
    mockCheckImage
      .mockResolvedValueOnce({ hasUpdate: true, digestUpdate: true, tagUpdate: false })
      .mockResolvedValueOnce({ hasUpdate: false, error: 'registry timeout', checkStatus: 'failed' });

    await SchedulerService.getInstance().triggerTask(186, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateStack).not.toHaveBeenCalled();
    expect(mockRecheckStack).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        status: 'success',
        output: expect.stringContaining('image check(s) failed'),
      }),
    );
  });

  it('runs a scheduled update on the community tier (no paid gate)', async () => {
    // Scheduled tasks are free, so a community licence runs the update like any
    // other tier.
    mockGetTier.mockReturnValue('community');
    mockGetScheduledTask.mockReturnValue({
      id: 82,
      name: 'update-community',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Image: 'nginx:latest' }]);
    mockCheckImage.mockResolvedValue({ hasUpdate: true, digestUpdate: true });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(82, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateStack).toHaveBeenCalledWith('web-app', undefined, true, expect.any(Function));
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'success' }),
    );
  });

  it('begins a health gate after a scheduled update succeeds', async () => {
    const { HealthGateService } = await import('../services/HealthGateService');
    const callOrder: string[] = [];
    const beginSpy = vi.spyOn(HealthGateService.getInstance(), 'beginStack').mockImplementation(() => {
      callOrder.push('beginStack');
      return 'gate-1';
    });
    mockRecheckStack.mockImplementation(async () => {
      callOrder.push('recheckStack');
      return { outcome: 'cleared', warning: null };
    });
    try {
      mockGetScheduledTask.mockReturnValue({
        id: 83,
        name: 'update-gated',
        action: 'update',
        cron_expression: '0 4 * * *',
        enabled: true,
        target_id: 'web-app',
        node_id: 1,
        created_by: 'admin',
        last_status: null,
      });
      mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Image: 'nginx:latest' }]);
      mockCheckImage.mockResolvedValue({ hasUpdate: true, digestUpdate: true });

      await SchedulerService.getInstance().triggerTask(83, { userId: 1, username: 'admin', role: 'admin' } as const);

      expect(beginSpy).toHaveBeenCalledWith(1, 'web-app', 'update', 'system:scheduler', { deployedGenerationId: null });
      expect(mockRecheckStack).toHaveBeenCalledWith(1, 'web-app', { verification: true });
      expect(callOrder.indexOf('beginStack')).toBeLessThan(callOrder.indexOf('recheckStack'));
    } finally {
      beginSpy.mockRestore();
    }
  });

  it('skips when all images up to date', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 81,
      name: 'update-no-change',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([
      { Id: 'c1', Image: 'nginx:latest' },
    ]);
    mockCheckImage.mockResolvedValue({ hasUpdate: false }); // No update

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(81, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateStack).not.toHaveBeenCalled();
  });


  it('skips Compose apply for tag-only availability (pinned semver cannot be rewritten)', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 185,
      name: 'update-tag-only',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([
      { Id: 'c1', Image: 'nginx:1.2.3' },
    ]);
    // Higher tag is visible (hasUpdate) but not actionable via Compose pull.
    mockCheckImage.mockResolvedValue({ hasUpdate: true, digestUpdate: false, tagUpdate: true });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(84, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateStack).not.toHaveBeenCalled();
    expect(mockClearStackUpdateStatus).not.toHaveBeenCalled();
    expect(mockDispatchAlert).not.toHaveBeenCalledWith(
      'info',
      'image_update_applied',
      expect.any(String),
      expect.anything(),
    );
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        status: 'success',
        output: expect.stringContaining('Compose pin unchanged'),
      }),
    );
  });

  it('handles wildcard target (*) by updating all stacks', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 82,
      name: 'update-all',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: '*',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetStacks.mockResolvedValue(['app1', 'app2']);
    mockGetContainersByStack.mockResolvedValue([
      { Id: 'c1', Image: 'nginx:latest' },
    ]);
    mockCheckImage.mockResolvedValue({ hasUpdate: true, digestUpdate: true });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(82, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateStack).toHaveBeenCalledTimes(2);
  });

  it('reports warning when all image checks fail (B3 fix)', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 83,
      name: 'update-check-fail',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([
      { Id: 'c1', Image: 'nginx:latest' },
    ]);
    mockCheckImage.mockResolvedValue({ hasUpdate: false, error: 'Registry unreachable for registry-1.docker.io/library/nginx:latest' });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(83, { userId: 1, username: 'admin', role: 'admin' } as const);

    // Should succeed (not throw) but output should contain warning
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        status: 'success',
        output: expect.stringContaining('WARNING'),
      })
    );
    expect(mockUpdateStack).not.toHaveBeenCalled();
  });

  it('reports partial check failures with success count (B3 fix)', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 84,
      name: 'update-partial-fail',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([
      { Id: 'c1', Image: 'nginx:latest' },
      { Id: 'c2', Image: 'redis:7' },
    ]);
    // First image check succeeds (no update), second fails
    mockCheckImage
      .mockResolvedValueOnce({ hasUpdate: false })
      .mockResolvedValueOnce({ hasUpdate: false, error: 'Registry unreachable' });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(84, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        status: 'success',
        output: expect.stringContaining('check(s) failed'),
      })
    );
  });

  it('warns when targeted stack has 0 containers (E1 fix)', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 85,
      name: 'update-missing-stack',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'deleted-stack',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([]);

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(85, { userId: 1, username: 'admin', role: 'admin' } as const);

    // Targeted (non-wildcard) stack with 0 containers should produce a WARNING
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        status: 'success',
        output: expect.stringContaining('WARNING'),
      })
    );
  });

  it('silently skips empty stacks in wildcard mode', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 86,
      name: 'update-wildcard-empty',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: '*',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetStacks.mockResolvedValue(['active-stack', 'empty-stack']);
    // First stack has containers, second has none
    mockGetContainersByStack
      .mockResolvedValueOnce([{ Id: 'c1', Image: 'nginx:latest' }])
      .mockResolvedValueOnce([]);
    mockCheckImage.mockResolvedValue({ hasUpdate: false });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(86, { userId: 1, username: 'admin', role: 'admin' } as const);

    // Empty stack in wildcard mode should say "skipped", not "WARNING"
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        status: 'success',
        output: expect.not.stringContaining('WARNING'),
      })
    );
  });

  it('dispatches a scan_finding warning and skips the stack when a policy blocks the update', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 88,
      name: 'blocked-update',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Image: 'nginx:1.14' }]);
    mockCheckImage.mockResolvedValue({ hasUpdate: true, digestUpdate: true });
    mockEnforcePolicyPreDeploy.mockResolvedValue({
      ok: false,
      bypassed: false,
      policy: { id: 1, name: 'block-high', max_severity: 'HIGH' },
      violations: [{ imageRef: 'nginx:1.14', severity: 'CRITICAL', criticalCount: 2, highCount: 5, scanId: 7, reasons: ['severity'] }],
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(88, { userId: 1, username: 'admin', role: 'admin' } as const);

    // Gate blocked it: the stack must not be updated.
    expect(mockUpdateStack).not.toHaveBeenCalled();
    // A scan_finding warning naming the policy and the offending image fired.
    const warn = mockDispatchAlert.mock.calls.find((c) => c[0] === 'warning' && c[1] === 'scan_finding');
    expect(warn).toBeDefined();
    expect(warn![2]).toContain('block-high');
    expect(warn![2]).toContain('nginx:1.14');
    expect(warn![2]).toContain('matched severity threshold');
    // The run completes (skip-and-continue), not a hard task failure.
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'success' }));
  });

  it('reports a failed run and an Auto-start warning when a policy blocks a scheduled auto-start', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 89,
      name: 'blocked-start',
      action: 'auto_start',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    // KEV-driven block (severity threshold not the trigger): the message must
    // name the matched input, never a severity ceiling it did not enforce.
    mockEnforcePolicyPreDeploy.mockResolvedValue({
      ok: false,
      bypassed: false,
      policy: { id: 1, name: 'block-high', max_severity: 'HIGH' },
      violations: [{ imageRef: 'nginx:1.14', severity: 'MEDIUM', criticalCount: 0, highCount: 0, kevCount: 1, scanId: 3, reasons: ['kev'] }],
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(89, { userId: 1, username: 'admin', role: 'admin' } as const);

    // Gate blocked it: the stack must not start.
    expect(mockDeployStack).not.toHaveBeenCalled();
    const warn = mockDispatchAlert.mock.calls.find((c) => c[0] === 'warning' && c[1] === 'scan_finding');
    expect(warn).toBeDefined();
    expect(warn![2]).toContain('Auto-start');
    expect(warn![2]).toContain('block-high');
    expect(warn![2]).toContain('known-exploited CVE (KEV)');
    expect(warn![2]).not.toContain('HIGH');
    // Auto-start does not skip-and-continue; the run is recorded as a failure.
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'failure' }));
  });

  it.each([
    ['auto_start', 'Auto-start', 'deploy', 'failure'],
    ['update', 'Auto-update', 'update', 'success'],
  ] as const)('warns that a scheduled %s was blocked when the images it fetched are refused', async (action, label, operation, status) => {
    const { PulledCandidateBlockedError } = await import('../helpers/policyGate');
    mockGetScheduledTask.mockReturnValue({
      id: 90, name: 'blocked-late', action, cron_expression: '0 4 * * *', enabled: true,
      target_id: 'web-app', node_id: 1, created_by: 'admin', last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Image: 'nginx:1.14' }]);
    mockCheckImage.mockResolvedValue({ hasUpdate: true, digestUpdate: true });
    const refusal = new PulledCandidateBlockedError({
      policy: { id: 1, name: 'block-high', max_severity: 'HIGH' } as ScanPolicy,
      violations: [{ imageRef: 'nginx:1.14', severity: 'CRITICAL', criticalCount: 2, highCount: 5, kevCount: 0, fixableCount: 0, scanId: 7, reasons: ['severity'] }],
    }, operation);
    (action === 'update' ? mockUpdateStack : mockDeployStack).mockRejectedValueOnce(refusal);

    await SchedulerService.getInstance().triggerTask(90, { userId: 1, username: 'admin', role: 'admin' } as const);

    const warnings = mockDispatchAlert.mock.calls.filter((c) => c[0] === 'warning' && c[1] === 'scan_finding');
    expect(warnings.map((c) => c[2])).toEqual([`${label} blocked for "web-app": ${refusal.message}`]);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status }));
  });

  it('sends no policy warning when a scheduled auto-start fails for another reason', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 91, name: 'failed-start', action: 'auto_start', cron_expression: '0 4 * * *', enabled: true,
      target_id: 'web-app', node_id: 1, created_by: 'admin', last_status: null,
    });
    mockDeployStack.mockRejectedValueOnce(new Error('registry unavailable'));

    await SchedulerService.getInstance().triggerTask(91, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert.mock.calls.filter((c) => c[1] === 'scan_finding')).toEqual([]);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'failure' }));
  });

  it('exposes isTaskRunning status', async () => {
    const svc = SchedulerService.getInstance();
    expect(svc.isTaskRunning(999)).toBe(false);
  });

  it('fleet target updates every stack discovered on the node', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 87,
      name: 'fleet-update',
      action: 'update',
      target_type: 'fleet',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: null,
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetStacks.mockResolvedValue(['app1', 'app2', 'app3']);
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Image: 'nginx:latest' }]);
    mockCheckImage.mockResolvedValue({ hasUpdate: true, digestUpdate: true });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(87, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateStack).toHaveBeenCalledTimes(3);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'success' })
    );
  });

  it('fleet target on empty node returns early with skipped message', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 89,
      name: 'fleet-update-empty-node',
      action: 'update',
      target_type: 'fleet',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: null,
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetStacks.mockResolvedValue([]);

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(89, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateStack).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        status: 'success',
        output: expect.stringContaining('No stacks found'),
      })
    );
  });
});

// ── Error handling & notifications ─────────────────────────────────────

describe('SchedulerService - error handling', () => {
  it('records failure status in DB on error', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 90,
      name: 'error-task',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: null,
      node_id: null,
      created_by: 'admin',
      last_status: null,
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(90, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateScheduledTask).toHaveBeenCalledWith(
      90,
      expect.objectContaining({ last_status: 'failure' })
    );
  });

  it('dispatches error notification on failure', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 91,
      name: 'notify-fail',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: null,
      node_id: null,
      created_by: 'admin',
      last_status: null,
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(91, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).toHaveBeenCalledWith('error', 'system', expect.stringContaining('failed'), { stackName: undefined, actor: 'system:scheduler' });
  });

  it('dispatches recovery notification when previous status was failure', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 92,
      name: 'recovery-task',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: 'my-stack',
      node_id: 1,
      created_by: 'admin',
      last_status: 'failure', // Previous run failed
    });
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Service: 'web' }]);

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(92, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).toHaveBeenCalledWith('info', 'system', expect.stringContaining('recovered'), { stackName: 'my-stack', actor: 'system:scheduler' });
  });
});

// ── Scheduled scan completion notifications ───────────────────────────

describe('SchedulerService - scheduled scan notifications', () => {
  function makeScanTask(overrides: Partial<any> = {}) {
    return {
      id: 200,
      name: 'nightly-scan',
      action: 'scan',
      cron_expression: '0 2 * * *',
      enabled: true,
      target_id: null,
      node_id: 1,
      created_by: 'admin',
      last_status: null,
      ...overrides,
    };
  }

  function scanResult(opts: {
    scanned?: number;
    skipped?: number;
    failed?: number;
    critical?: number;
    high?: number;
    medium?: number;
    low?: number;
    unknown?: number;
    totalImages?: number;
    processedImages?: number;
    truncated?: boolean;
    limitReason?: string;
  } = {}) {
    return {
      scanned: opts.scanned ?? 0,
      skipped: opts.skipped ?? 0,
      failed: opts.failed ?? 0,
      totalImages: opts.totalImages,
      processedImages: opts.processedImages,
      truncated: opts.truncated,
      limitReason: opts.limitReason,
      severity: {
        critical: opts.critical ?? 0,
        high: opts.high ?? 0,
        medium: opts.medium ?? 0,
        low: opts.low ?? 0,
        unknown: opts.unknown ?? 0,
      },
      violations: [],
    };
  }

  it('dispatches info-level notification when scan completes cleanly', async () => {
    mockGetScheduledTask.mockReturnValue(makeScanTask());
    mockScanAllNodeImages.mockResolvedValue(scanResult({ scanned: 3, skipped: 1 }));

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(200, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).toHaveBeenCalledWith(
      'info',
      'scan_finding',
      expect.stringContaining('nightly-scan'),
      { stackName: undefined, actor: 'system:scheduler' },
    );
    expect(mockDispatchAlert).toHaveBeenCalledWith(
      'info',
      'scan_finding',
      expect.stringContaining('Scanned 3 image(s)'),
      { stackName: undefined, actor: 'system:scheduler' },
    );
  });

  it('dispatches warning-level notification when scan has failures', async () => {
    mockGetScheduledTask.mockReturnValue(makeScanTask({ id: 201, name: 'flaky-scan' }));
    mockScanAllNodeImages.mockResolvedValue(scanResult({ scanned: 5, failed: 2 }));

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(201, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).toHaveBeenCalledWith(
      'warning',
      'scan_finding',
      expect.stringContaining('2 failed'),
      { stackName: undefined, actor: 'system:scheduler' },
    );
  });

  it('passes target_id to dispatchAlert when set', async () => {
    mockGetScheduledTask.mockReturnValue(makeScanTask({ id: 202, target_id: 'web-stack' }));
    mockScanAllNodeImages.mockResolvedValue(scanResult({ scanned: 1 }));

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(202, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).toHaveBeenCalledWith(
      'info',
      'scan_finding',
      expect.stringContaining('completed'),
      { stackName: 'web-stack', actor: 'system:scheduler' },
    );
  });

  it('fires only the scan notification when previous run was failure (no duplicate recovery alert)', async () => {
    mockGetScheduledTask.mockReturnValue(makeScanTask({
      id: 204,
      name: 'recovered-scan',
      last_status: 'failure',
    }));
    mockScanAllNodeImages.mockResolvedValue(scanResult({ scanned: 2 }));

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(204, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).toHaveBeenCalledTimes(1);
    expect(mockDispatchAlert).toHaveBeenCalledWith(
      'info',
      'scan_finding',
      expect.stringContaining('recovered-scan'),
      { stackName: undefined, actor: 'system:scheduler' },
    );
  });

  it('does not dispatch a scan notification for non-scan actions', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 203,
      name: 'restart-task',
      action: 'restart',
      cron_expression: '*/5 * * * *',
      enabled: true,
      target_id: 'my-stack',
      node_id: 1,
      created_by: 'admin',
      last_status: null,
    });
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Service: 'web' }]);

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(203, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).not.toHaveBeenCalled();
  });

  it('dispatches error-level notification when Trivy is unavailable', async () => {
    mockGetScheduledTask.mockReturnValue(makeScanTask({ id: 205, target_id: 'payment-stack' }));
    mockIsTrivyAvailable.mockReturnValueOnce(false);

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(205, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).toHaveBeenCalledWith(
      'error',
      'system',
      expect.stringMatching(/failed.*Trivy/i),
      { stackName: 'payment-stack', actor: 'system:scheduler' },
    );
  });

  it('fails scheduled scan tasks that target remote nodes before scanning', async () => {
    mockGetScheduledTask.mockReturnValue(makeScanTask({ id: 210, node_id: 2 }));
    mockGetNode
      .mockReturnValueOnce({ id: 2, name: 'remote', type: 'remote', status: 'online' })
      .mockReturnValueOnce({ id: 2, name: 'remote', type: 'remote', status: 'online' });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(210, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockScanAllNodeImages).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        status: 'failure',
        error: expect.stringMatching(/local node/i),
      }),
    );
  });

  it('includes severity counts in the notification message', async () => {
    mockGetScheduledTask.mockReturnValue(makeScanTask({ id: 206 }));
    mockScanAllNodeImages.mockResolvedValue(
      scanResult({ scanned: 3, skipped: 1, critical: 2, high: 5, medium: 10 }),
    );

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(206, { userId: 1, username: 'admin', role: 'admin' } as const);

    const message = mockDispatchAlert.mock.calls[0][2] as string;
    expect(message).toContain('2 critical');
    expect(message).toContain('5 high');
    expect(message).toContain('10 medium');
  });

  it('reports "No images to scan" when the node has nothing to scan', async () => {
    mockGetScheduledTask.mockReturnValue(makeScanTask({ id: 207 }));
    mockScanAllNodeImages.mockResolvedValue(scanResult());

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(207, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).toHaveBeenCalledWith(
      'info',
      'scan_finding',
      expect.stringContaining('No images to scan'),
      { stackName: undefined, actor: 'system:scheduler' },
    );
  });

  it('reports "All N image(s) already scanned recently" when every image was cached', async () => {
    mockGetScheduledTask.mockReturnValue(makeScanTask({ id: 208 }));
    mockScanAllNodeImages.mockResolvedValue(scanResult({ skipped: 12 }));

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(208, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).toHaveBeenCalledWith(
      'info',
      'scan_finding',
      expect.stringContaining('All 12 image(s) already scanned recently'),
      { stackName: undefined, actor: 'system:scheduler' },
    );
  });

  it('reports when scan-all stops at a configured bound', async () => {
    mockGetScheduledTask.mockReturnValue(makeScanTask({ id: 211 }));
    mockScanAllNodeImages.mockResolvedValue(scanResult({
      scanned: 100,
      totalImages: 250,
      processedImages: 100,
      truncated: true,
      limitReason: 'image limit 100 reached',
    }));

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(211, { userId: 1, username: 'admin', role: 'admin' } as const);

    const message = mockDispatchAlert.mock.calls[0][2] as string;
    expect(message).toContain('Scan limited after 100 of 250 image(s)');
    expect(message).toContain('image limit 100 reached');
  });

  it('persists the run as success even when notification dispatch throws', async () => {
    mockGetScheduledTask.mockReturnValue(makeScanTask({ id: 209 }));
    mockScanAllNodeImages.mockResolvedValue(scanResult({ scanned: 1 }));
    mockDispatchAlert.mockRejectedValueOnce(new Error('webhook down'));

    const svc = SchedulerService.getInstance();
    await expect(svc.triggerTask(209, { userId: 1, username: 'admin', role: 'admin' } as const)).resolves.not.toThrow();

    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({ status: 'success' }),
    );
  });
});

// ── Cleanup ────────────────────────────────────────────────────────────

describe('SchedulerService - cleanup', () => {
  it('calls cleanupOldTaskRuns(30) on every tick', async () => {
    mockGetTier.mockReturnValue('paid');
    mockGetDueScheduledTasks.mockReturnValue([]);

    const svc = SchedulerService.getInstance();
    await (svc as any).tick();

    expect(mockCleanupOldTaskRuns).toHaveBeenCalledWith(30);
  });
});

// ── isProcessing guard ─────────────────────────────────────────────────

describe('SchedulerService - isProcessing guard', () => {
  it('skips tick if already processing', async () => {
    const svc = SchedulerService.getInstance();
    (svc as any).isProcessing = true;

    await (svc as any).tick();

    // Short-circuits before fetching due tasks (the first DB call inside tick).
    expect(mockGetDueScheduledTasks).not.toHaveBeenCalled();
  });

  it('resets isProcessing after tick completes (even on error)', async () => {
    mockGetDueScheduledTasks.mockImplementationOnce(() => { throw new Error('boom'); });

    const svc = SchedulerService.getInstance();
    await (svc as any).tick();

    expect((svc as any).isProcessing).toBe(false);
  });
});

// ── Stale run cleanup (T1) ───────────────────────────────────────────

describe('SchedulerService - stale run cleanup', () => {
  it('calls markStaleRunsAsFailed on start and logs when records exist', () => {
    mockMarkStaleRunsAsFailed.mockReturnValue(2);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const svc = SchedulerService.getInstance();
    svc.start();

    expect(mockMarkStaleRunsAsFailed).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Cleaned up 2 stale run record(s)'));

    logSpy.mockRestore();
    svc.stop();
  });

  it('does not log when no stale runs exist', () => {
    mockMarkStaleRunsAsFailed.mockReturnValue(0);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const svc = SchedulerService.getInstance();
    svc.start();

    expect(mockMarkStaleRunsAsFailed).toHaveBeenCalledTimes(1);
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('stale'));

    logSpy.mockRestore();
    svc.stop();
  });
});

// ── Invalid cron at execution time (T2) ──────────────────────────────

describe('SchedulerService - invalid cron at execution time', () => {
  it('disables task and records error when cron becomes invalid', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 95,
      name: 'bad-cron-task',
      action: 'restart',
      cron_expression: 'INVALID CRON',
      enabled: true,
      target_id: null,
      node_id: null,
      created_by: 'admin',
      last_status: null,
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(95, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateScheduledTask).toHaveBeenCalledWith(
      95,
      expect.objectContaining({
        enabled: 0,
        last_status: 'failure',
        last_error: expect.stringContaining('no longer valid'),
      })
    );

    expect(mockDispatchAlert).toHaveBeenCalledWith(
      'error',
      'system',
      expect.stringContaining('failed'),
      { stackName: undefined, actor: 'system:scheduler' },
    );
  });
});

// ── executeSnapshot (T3) ─────────────────────────────────────────────

describe('SchedulerService - executeSnapshot', () => {
  it('creates a fleet snapshot capturing all local nodes', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 75,
      name: 'nightly-snapshot',
      action: 'snapshot',
      target_type: 'fleet',
      cron_expression: '0 3 * * *',
      enabled: true,
      created_by: 'admin',
      last_status: null,
    });
    mockGetNodes.mockReturnValue([
      { id: 1, name: 'local', type: 'local' },
    ]);
    mockGetStacks.mockResolvedValue(['app1']);
    mockGetStackContent.mockResolvedValue('version: "3"\nservices:\n  web:\n    image: nginx');

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(75, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockCreateSnapshot).toHaveBeenCalledWith(
      expect.stringContaining('nightly-snapshot'),
      'admin',
      1,
      1,
      expect.any(String),
      expect.any(String),
      '',
    );
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'success' })
    );
  });

  it('handles nodes with no stacks gracefully', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 76,
      name: 'empty-snapshot',
      action: 'snapshot',
      target_type: 'fleet',
      cron_expression: '0 3 * * *',
      enabled: true,
      created_by: 'admin',
      last_status: null,
    });
    mockGetNodes.mockReturnValue([
      { id: 1, name: 'local', type: 'local' },
    ]);
    mockGetStacks.mockResolvedValue([]);

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(76, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockCreateSnapshot).toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'success' })
    );
  });

  it('captures dossier documentation when the snapshot_documentation setting is on', async () => {
    mockGetScheduledTask.mockReturnValue({
      id: 77,
      name: 'documented-snapshot',
      action: 'snapshot',
      target_type: 'fleet',
      cron_expression: '0 3 * * *',
      enabled: true,
      created_by: 'admin',
      last_status: null,
    });
    mockGetNodes.mockReturnValue([{ id: 1, name: 'local', type: 'local' }]);
    mockGetStacks.mockResolvedValue(['app1']);
    mockGetStackContent.mockResolvedValue('services: {}\n');
    mockGetGlobalSettings.mockReturnValue({ snapshot_documentation: '1' });
    mockGetStackDossier.mockReturnValue({ purpose: 'documented', owner: '', access_urls: '', static_ip: '', vlan: '', firewall_notes: '', reverse_proxy_notes: '', backup_notes: '', upgrade_notes: '', recovery_notes: '', custom_notes: '' });

    await SchedulerService.getInstance().triggerTask(77, { userId: 1, username: 'admin', role: 'admin' } as const);

    const docArg = mockCreateSnapshot.mock.calls.at(-1)?.[6] as string;
    expect(docArg).toBeTruthy();
    expect(JSON.parse(docArg).stacks[0]).toMatchObject({ stackName: 'app1', dossier: { purpose: 'documented' } });
  });
});

// ── executeUpdateRemote (T4) ─────────────────────────────────────────

describe('SchedulerService - executeUpdateRemote', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports a remote node that cannot confirm the label as a failed run, without asking a legacy endpoint', async () => {
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online' });
    mockGetProxyTarget.mockReturnValue({ apiUrl: 'http://remote:1852', apiToken: 'test-token' });
    // The probe cannot confirm the node evaluates io.sencho.update.
    mockProbeRemoteMeta.mockResolvedValue({ kind: 'no_target' });

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ result: 'Stack "web-app": updated (nginx:latest).' }),
    });
    vi.stubGlobal('fetch', mockFetch);

    mockGetScheduledTask.mockReturnValue({
      id: 88,
      name: 'remote-update',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 2,
      created_by: 'admin',
      last_status: null,
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(88, { userId: 1, username: 'admin', role: 'admin' } as const);

    // The unattended update did not happen and the run is not green: a node that
    // cannot confirm the label is a failure, never a silent mutation.
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'failure', error: expect.stringContaining('did not answer') }),
    );
  });

  it('records a failure when the remote node is too old to evaluate the label', async () => {
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online' });
    mockGetProxyTarget.mockReturnValue({ apiUrl: 'http://remote:1852', apiToken: 'test-token' });
    const { OFFLINE_META } = await import('../services/CapabilityRegistry');
    mockProbeRemoteMeta.mockResolvedValue({
      kind: 'ok',
      meta: { ...OFFLINE_META, online: true, capabilities: ['remote-image-inspect-v1', 'remote-auto-update-checked-v1'] },
    });

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ result: 'Stack "web-app": updated (nginx:latest).' }),
    });
    vi.stubGlobal('fetch', mockFetch);

    mockGetScheduledTask.mockReturnValue({
      id: 89,
      name: 'remote-update-fail',
      action: 'update',
      cron_expression: '0 4 * * *',
      enabled: true,
      target_id: 'web-app',
      node_id: 2,
      created_by: 'admin',
      last_status: null,
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(89, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'failure', error: expect.stringContaining('does not evaluate io.sencho.update') }),
    );
  });

  it('records a failure when a fleet-wide run reaches a node too old to evaluate the label', async () => {
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online' });
    mockGetProxyTarget.mockReturnValue({ apiUrl: 'http://remote:1852', apiToken: 'test-token' });
    const { OFFLINE_META } = await import('../services/CapabilityRegistry');
    mockProbeRemoteMeta.mockResolvedValue({
      kind: 'ok',
      meta: { ...OFFLINE_META, online: true, capabilities: ['remote-image-inspect-v1', 'remote-auto-update-checked-v1'] },
    });

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ result: 'Node "remote" failed: it does not evaluate io.sencho.update; update Sencho on that node.' }),
    });
    vi.stubGlobal('fetch', mockFetch);

    mockGetScheduledTask.mockReturnValue({
      id: 90,
      name: 'remote-fleet-old',
      action: 'update',
      target_type: 'fleet',
      target_id: '*',
      cron_expression: '0 4 * * *',
      enabled: true,
      node_id: 2,
      created_by: 'admin',
      last_status: null,
    });

    const svc = SchedulerService.getInstance();
    await svc.triggerTask(90, { userId: 1, username: 'admin', role: 'admin' } as const);

    // A fleet-wide run updates nothing on that node, so it is a failure rather
    // than a green run with a sad line.
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'failure', error: expect.stringContaining('does not evaluate io.sencho.update') }),
    );
  });

});

// ── Lifecycle actions (auto_backup, auto_stop, auto_down, auto_start) ───

function makeLifecycleTask(action: ScheduledTask['action'], overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 300,
    name: `lifecycle-${action}`,
    action,
    target_type: 'stack',
    target_id: 'my-stack',
    node_id: 1,
    cron_expression: '0 2 * * *',
    enabled: 1,
    created_by: 'admin',
    creator_user_id: null,
    created_at: 0,
    updated_at: 0,
    last_run_at: null,
    next_run_at: null,
    last_status: null,
    last_error: null,
    prune_targets: null,
    target_services: null,
    prune_label_filter: null, selector_type: null, selector_value: null,
    delete_after_run: 0,
    ...overrides,
  };
}

describe('SchedulerService - lifecycle actions', () => {
  it('auto_stop calls runCommand with "stop"', async () => {
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_stop'));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockRunCommand).toHaveBeenCalledWith('my-stack', 'stop');
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'success' }));
  });

  it('auto_down calls runCommand with "down"', async () => {
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_down'));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockRunCommand).toHaveBeenCalledWith('my-stack', 'down');
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'success' }));
  });

  it('auto_start calls deployStack', async () => {
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_start'));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockDeployStack).toHaveBeenCalledWith('my-stack', undefined, undefined, {
      source: 'scheduler',
      actor: 'system:scheduler',
    }, undefined);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'success' }));
  });

  it.each([
    ['auto_stop', 'runCommand'],
    ['auto_down', 'runCommand'],
    ['auto_start', 'deployStack'],
    ['restart', 'runCommand'],
  ] as const)('%s refused by the Docker endpoint guard records a failed run with the reason', async (action, method) => {
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask(action));
    const refusal = new DockerEndpointProtectedError({
      reason: 'provider',
      service: 'socket-proxy',
      message: 'Service "socket-proxy" carries the Docker connection Sencho is using.',
    });
    if (action === 'restart') {
      mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Service: 'web' }, { Id: 'c2', Service: 'socket-proxy' }]);
      mockAssertNoEndpointContainers.mockRejectedValueOnce(refusal);
    } else {
      (method === 'runCommand' ? mockRunCommand : mockDeployStack).mockRejectedValueOnce(refusal);
    }

    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({
      status: 'failure',
      error: expect.stringContaining('carries the Docker connection'),
    }));
  });

  it.each([
    ['auto_stop', mockStopContainer],
    ['restart', mockRestartContainer],
  ] as const)('%s on a standalone container refused by the guard records a failed run with the reason', async (action, containerOp) => {
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask(action, { target_type: 'container', target_id: 'socket-proxy' }));
    mockFindContainerByName.mockResolvedValue({ id: 'abc123deadbeef', name: 'socket-proxy', state: 'running', image: 'proxy', stackProject: null });
    containerOp.mockRejectedValueOnce(new DockerEndpointProtectedError({
      reason: 'provider',
      service: 'socket-proxy',
      message: 'Service "socket-proxy" carries the Docker connection Sencho is using.',
    }));

    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(containerOp).toHaveBeenCalledWith('abc123deadbeef');
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({
      status: 'failure',
      error: expect.stringContaining('carries the Docker connection'),
    }));
  });

  it('auto_backup captures a current recovery generation', async () => {
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_backup'));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockCaptureCurrentBackup).toHaveBeenCalledWith({
      nodeId: 1,
      stackName: 'my-stack',
      createdBy: 'system:scheduler',
    });
    expect(mockBackupStackFiles).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'success' }));
  });

  it('auto_stop records failure when target_id is missing', async () => {
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_stop', { target_id: null }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockRunCommand).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'failure' }));
  });

  it('auto_backup records failure when node_id is missing', async () => {
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_backup', { node_id: null }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockCaptureCurrentBackup).not.toHaveBeenCalled();
    expect(mockBackupStackFiles).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'failure' }));
  });

  it('records failure (not success) and skips the op when the stack lock is held', async () => {
    // A manual operation holds the lock; the scheduled lifecycle op must skip
    // rather than race, and surface as a failed run instead of a silent success.
    StackOpLockService.getInstance().tryAcquire(1, 'my-stack', 'deploy', 'admin');
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_stop'));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockRunCommand).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'failure' }));
    expect(mockUpdateScheduledTask).toHaveBeenCalledWith(300, expect.objectContaining({ last_status: 'failure' }));
  });

  it('paid tier executes lifecycle actions', async () => {
    mockGetTier.mockReturnValue('paid');
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_stop'));
    mockGetDueScheduledTasks.mockReturnValue([makeLifecycleTask('auto_stop')]);

    const svc = SchedulerService.getInstance();
    await (svc as any).tick();

    await new Promise(r => setTimeout(r, 50));
    expect(mockRunCommand).toHaveBeenCalled();
  });
});

// ── Lifecycle remote proxy ──────────────────────────────────────────────

describe('SchedulerService - lifecycle remote proxy', () => {
  beforeEach(() => {
    mockProbeRemoteMeta.mockResolvedValue({ kind: 'no_target' });
    mockRecheckRemoteStack.mockReset().mockResolvedValue({ warning: null });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const remoteHeaders = expect.objectContaining({
    'Authorization': 'Bearer tkn',
    'x-sencho-tier': 'paid',
  });

  function stubRemote(okBody: unknown = { success: true }) {
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online' });
    mockGetProxyTarget.mockReturnValue({ apiUrl: 'http://remote:1852', apiToken: 'tkn' });
    const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => okBody });
    vi.stubGlobal('fetch', mockFetch);
    return mockFetch;
  }

  it('auto_stop proxies to the remote stop endpoint instead of running locally', async () => {
    const fetchMock = stubRemote();
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_stop', { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://remote:1852/api/stacks/my-stack/stop',
      expect.objectContaining({ method: 'POST', headers: remoteHeaders }),
    );
    expect(mockRunCommand).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'success' }));
  });

  it.each([
    ['auto_stop', {}],
    ['auto_down', {}],
    ['auto_start', {}],
    ['auto_stop', { target_type: 'container', target_id: 'socket-proxy' }],
  ] as const)('%s on a remote node that refuses with its own guard records a failed run carrying the reason', async (action, overrides) => {
    const fetchMock = stubRemote();
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      text: async () => JSON.stringify({ error: 'Service "socket-proxy" carries the Docker connection Sencho is using.', code: 'docker_endpoint_protected', reason: 'provider' }),
      json: async () => ({ error: 'Service "socket-proxy" carries the Docker connection Sencho is using.', code: 'docker_endpoint_protected', reason: 'provider' }),
    });
    mockFindContainerByName.mockResolvedValue({ id: 'abc123deadbeef', name: 'socket-proxy', state: 'running', image: 'proxy', stackProject: null });
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask(action, { node_id: 2, ...overrides }));

    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({
      status: 'failure',
      error: expect.stringContaining('carries the Docker connection'),
    }));
  });

  it('auto_down proxies to the remote down endpoint', async () => {
    const fetchMock = stubRemote();
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_down', { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://remote:1852/api/stacks/my-stack/down',
      expect.objectContaining({ method: 'POST' }),
    );
    // A schedule cannot confirm whose containers the project holds.
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('confirmContainers');
    expect(mockRunCommand).not.toHaveBeenCalled();
  });

  it('auto_start proxies to the remote deploy endpoint and skips the hub policy gate', async () => {
    const fetchMock = stubRemote();
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_start', { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://remote:1852/api/stacks/my-stack/deploy',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(mockDeployStack).not.toHaveBeenCalled();
    expect(mockEnforcePolicyPreDeploy).not.toHaveBeenCalled();
  });

  it.each([false, true])('auto_start awaits verification without retrying (verification failure: %s)', async verificationFails => {
    const fetchMock = stubRemote({ success: true, applied: true, healthGateId: 'health' });
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online' });
    const { OFFLINE_META } = await import('../services/CapabilityRegistry');
    mockProbeRemoteMeta.mockResolvedValue({
      kind: 'ok', meta: { ...OFFLINE_META, capabilities: ['remote-image-inspect-v1'] },
    });
    let release!: () => void;
    mockRecheckRemoteStack.mockImplementationOnce(() => new Promise<{ warning: null }>((resolve, reject) => {
      release = () => verificationFails ? reject(new Error('verification offline')) : resolve({ warning: null });
    }));

    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_start', { node_id: 2 }));
    const run = SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    await vi.waitFor(() => expect(mockRecheckRemoteStack).toHaveBeenCalledWith(2, 'my-stack', expect.any(AbortSignal), { verification: true }));
    expect(mockUpdateScheduledTaskRun).not.toHaveBeenCalled();
    release();
    await run;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'success' }));
  });

  it('preserves successful deploy for a mixed-version target without hub recheck', async () => {
    const fetchMock = stubRemote({ success: true, healthGateId: 'health', recheckWarning: 'target warning' });
    const { OFFLINE_META } = await import('../services/CapabilityRegistry');
    mockProbeRemoteMeta.mockResolvedValue({ kind: 'ok', meta: { ...OFFLINE_META, capabilities: [] } });
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_start', { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' });
    expect(mockRecheckRemoteStack).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'success' }));
  });

  it.each(['auto_stop', 'auto_down', 'auto_backup', 'restart'] as const)('does not verify %s', async action => {
    const fetchMock = stubRemote();
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask(action, { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockProbeRemoteMeta).not.toHaveBeenCalled();
    expect(mockRecheckRemoteStack).not.toHaveBeenCalled();
  });

  it.each([{ success: false }, { applied: false }, { status: 'skipped' }])('does not verify a non-applied deploy response %j', async payload => {
    vi.mocked(prepareOutboundRegistryDeliveryBody).mockResolvedValueOnce({ ok: true, body: {}, augmented: false });
    const fetchMock = stubRemote(payload);
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_start', { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The capability probe is the hub's mixed-fleet check, not verification: an
    // unapplied deploy is still never rechecked.
    expect(mockRecheckRemoteStack).not.toHaveBeenCalled();
  });

  it('auto_backup proxies to the remote backup endpoint', async () => {
    const fetchMock = stubRemote();
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_backup', { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://remote:1852/api/stacks/my-stack/backup',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(mockCaptureCurrentBackup).not.toHaveBeenCalled();
    expect(mockBackupStackFiles).not.toHaveBeenCalled();
  });

  it('restart (all services) proxies to the remote restart endpoint', async () => {
    const fetchMock = stubRemote();
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('restart', { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://remote:1852/api/stacks/my-stack/restart',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(mockGetContainersByStack).not.toHaveBeenCalled();
  });

  it('restart with target_services fans out to per-service restart endpoints', async () => {
    const fetchMock = stubRemote();
    mockGetScheduledTask.mockReturnValue(
      makeLifecycleTask('restart', { node_id: 2, target_services: JSON.stringify(['api', 'worker']) }),
    );
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://remote:1852/api/stacks/my-stack/services/api/restart',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'http://remote:1852/api/stacks/my-stack/services/worker/restart',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('records failure when the remote node returns an error', async () => {
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online' });
    mockGetProxyTarget.mockReturnValue({ apiUrl: 'http://remote:1852', apiToken: 'tkn' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: 'Docker daemon is unreachable' }),
    }));
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_stop', { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'failure', error: expect.stringContaining('Remote node "remote" (id=2): Docker daemon is unreachable') }),
    );
  });

  it('keeps a host path out of the stored run history while preserving the remote reason', async () => {
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online' });
    mockGetProxyTarget.mockReturnValue({ apiUrl: 'http://remote:1852', apiToken: 'tkn' });
    const privatePath = '/srv/private/compose/scheduled/.env';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({
        error: `Stack "web" was refused by Compose: the env file "${privatePath}" could not be read.`,
        code: 'compose_inputs_refused',
      }),
    }));
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_stop', { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    const recorded = vi.mocked(mockUpdateScheduledTaskRun).mock.calls.at(-1)?.[1] as { error?: string } | undefined;
    expect(recorded?.error).toContain('was refused by Compose');
    expect(recorded?.error).toContain('[path]');
    expect(recorded?.error).not.toContain(privatePath);
    const notified = vi.mocked(mockDispatchAlert).mock.calls.at(-1)?.[2] as string | undefined;
    expect(notified).toContain('was refused by Compose');
    expect(notified).not.toContain(privatePath);
  });

  it('falls back to the HTTP status when the remote error body is not JSON', async () => {
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online' });
    mockGetProxyTarget.mockReturnValue({ apiUrl: 'http://remote:1852', apiToken: 'tkn' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => { throw new Error('not json'); },
    }));
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_down', { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'failure', error: expect.stringContaining('Remote node "remote" (id=2): HTTP 502') }),
    );
  });

  it('records failure when the remote proxy target is unavailable', async () => {
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online', mode: 'proxy' });
    // getProxyTarget defaults to null (proxy credentials missing / unreachable).
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_stop', { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        status: 'failure',
        error: expect.stringContaining('Remote node "remote" (id=2): Remote node not configured'),
      }),
    );
  });

  it('records pilot-aware no-target messaging when the tunnel is disconnected', async () => {
    mockGetNode.mockReturnValue({
      id: 2,
      name: 'edge-pilot',
      type: 'remote',
      status: 'online',
      mode: 'pilot_agent',
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_stop', { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        status: 'failure',
        error: expect.stringContaining(
          'Remote node "edge-pilot" (id=2): Pilot tunnel to "edge-pilot" is disconnected',
        ),
      }),
    );
  });

  it('restart fan-out fails fast and names already-restarted services', async () => {
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online' });
    mockGetProxyTarget.mockReturnValue({ apiUrl: 'http://remote:1852', apiToken: 'tkn' });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) })
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: 'boom' }) });
    vi.stubGlobal('fetch', fetchMock);
    mockGetScheduledTask.mockReturnValue(
      makeLifecycleTask('restart', { node_id: 2, target_services: JSON.stringify(['api', 'worker', 'cache']) }),
    );
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    // Third service is never reached after the second fails.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const call = (mockUpdateScheduledTaskRun as ReturnType<typeof vi.fn>).mock.calls.at(-1)!;
    const errorMsg: string = call[1].error;
    // Node context appears exactly once (via postToRemoteStack's inner prefix, not duplicated
    // by executeRestartRemote's catch wrapper).
    const nodeLabel = 'Remote node "remote" (id=2)';
    expect(errorMsg).toContain(nodeLabel);
    expect(errorMsg.indexOf(nodeLabel)).toBe(errorMsg.lastIndexOf(nodeLabel));
    expect(errorMsg).toContain('already restarted: api');
    expect(errorMsg).toContain('worker');
    expect(errorMsg).toContain('boom');
  });

  it('keeps the registry delivery refusal code in the persisted task and run errors', async () => {
    const fetchMock = stubRemote();
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_start', { node_id: 2 }));

    vi.mocked(prepareOutboundRegistryDeliveryBody).mockResolvedValueOnce({
      ok: false as const,
      status: 409,
      code: 'REGISTRY_DELIVERY_CREDENTIAL_UNAVAILABLE',
      error: 'Registry credentials unavailable for challenged image hosts',
    });

    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);

    // The refusal is answered before any proxy fetch leaves the hub.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({
      status: 'failure',
      error: expect.stringContaining('[REGISTRY_DELIVERY_CREDENTIAL_UNAVAILABLE]'),
    }));
    expect(mockUpdateScheduledTask).toHaveBeenCalledWith(300, expect.objectContaining({
      last_status: 'failure',
      last_error: expect.stringContaining(
        'Remote node "remote" (id=2): Registry credentials unavailable for challenged image hosts [REGISTRY_DELIVERY_CREDENTIAL_UNAVAILABLE]',
      ),
    }));
  });
});

// ── Remote container proxy error context ─────────────────────────────

describe('SchedulerService - remote container proxy error context', () => {
  it('prefixes transport failures with node context', async () => {
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online' });
    mockGetProxyTarget.mockReturnValue({ apiUrl: 'http://remote:1852', apiToken: 'tkn' });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')));
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_stop', { node_id: 2 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        status: 'failure',
        error: expect.stringContaining('Remote node "remote" (id=2): connect ECONNREFUSED'),
      }),
    );
  });

  it('prefixes remote container list failures with node context', async () => {
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online' });
    mockGetProxyTarget.mockReturnValue({ apiUrl: 'http://remote:1852', apiToken: 'tkn' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: 'Docker daemon is unreachable' }),
    }));
    mockGetScheduledTask.mockReturnValue({
      ...makeLifecycleTask('restart', { node_id: 2 }),
      target_type: 'container',
      target_services: null,
    });
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        status: 'failure',
        error: expect.stringContaining('Remote node "remote" (id=2): Docker daemon is unreachable'),
      }),
    );
  });

  it('prefixes remote container action failures with node context', async () => {
    mockGetNode.mockReturnValue({ id: 2, name: 'remote', type: 'remote', status: 'online' });
    mockGetProxyTarget.mockReturnValue({ apiUrl: 'http://remote:1852', apiToken: 'tkn' });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ([{ Id: 'ctrdeadbeef01', Names: ['/watchtower'], State: 'running', Image: 'containrrr/watchtower' }]),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ error: 'container stop failed' }),
      });
    vi.stubGlobal('fetch', fetchMock);
    mockGetScheduledTask.mockReturnValue({
      ...makeLifecycleTask('auto_stop', { node_id: 2, target_id: 'watchtower' }),
      target_type: 'container',
      target_services: null,
    });
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toContain('/api/containers/ctrdeadbeef01/stop');
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        status: 'failure',
        error: expect.stringContaining('Remote node "remote" (id=2): container stop failed'),
      }),
    );
  });

});

// ── Unpaid-tier guard in executeTask ────────────────────────────────────

describe('SchedulerService - community tier runs lifecycle actions', () => {
  it('executes a lifecycle action and records success on the community tier', async () => {
    mockGetTier.mockReturnValue('community');
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_stop'));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockRunCommand).toHaveBeenCalled();
    expect(mockCreateScheduledTaskRun).toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'success' }),
    );
  });
});

// ── delete_after_run ────────────────────────────────────────────────────

describe('SchedulerService - delete_after_run', () => {
  it('deletes task after successful run when delete_after_run is 1', async () => {
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_backup', { delete_after_run: 1 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockDeleteScheduledTask).toHaveBeenCalledWith(300);
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'success' }));
  });

  it('does not delete task when run fails even if delete_after_run is 1', async () => {
    mockCaptureCurrentBackup.mockRejectedValueOnce(new Error('disk full'));
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_backup', { delete_after_run: 1 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockDeleteScheduledTask).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTaskRun).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'failure' }));
  });

  it('does not delete task when delete_after_run is 0', async () => {
    mockGetScheduledTask.mockReturnValue(makeLifecycleTask('auto_backup', { delete_after_run: 0 }));
    await SchedulerService.getInstance().triggerTask(300, { userId: 1, username: 'admin', role: 'admin' } as const);
    expect(mockDeleteScheduledTask).not.toHaveBeenCalled();
    expect(mockUpdateScheduledTask).toHaveBeenCalledWith(300, expect.objectContaining({ last_status: 'success' }));
  });
});

// ── Node-neutral failure alerts (local vs remote) ──────────────────────

describe('SchedulerService - node-neutral failure alerts', () => {
  function makeContainerTask(overrides: Partial<ScheduledTask> & { id: number; name: string }) {
    return {
      action: 'restart',
      target_type: 'container',
      target_id: 'web',
      cron_expression: '0 * * * *',
      enabled: true,
      node_id: 1,
      created_by: 'admin',
      last_status: null,
      ...overrides,
    };
  }

  it('dispatches local offline failure without the seed node name', async () => {
    mockGetScheduledTask.mockReturnValue(makeContainerTask({ id: 400, name: 'offline-local', node_id: 1 }));
    mockGetNode.mockReturnValue({ id: 1, name: 'Local', type: 'local', status: 'offline' });

    await SchedulerService.getInstance().triggerTask(400, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).toHaveBeenCalledWith(
      'error',
      'system',
      'Scheduled task "offline-local" (restart) failed: Target node is offline',
      { stackName: 'web', actor: 'system:scheduler' },
    );
  });

  it('dispatches remote offline failure with the authoritative node name', async () => {
    mockGetScheduledTask.mockReturnValue(makeContainerTask({ id: 401, name: 'offline-remote', node_id: 2 }));
    mockGetNode.mockReturnValue({ id: 2, name: 'sencho-test-02', type: 'remote', status: 'offline' });

    await SchedulerService.getInstance().triggerTask(401, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).toHaveBeenCalledWith(
      'error',
      'system',
      'Scheduled task "offline-remote" (restart) failed: Target node "sencho-test-02" is offline',
      { stackName: 'web', actor: 'system:scheduler' },
    );
  });

  it('dispatches local missing-container failure with this-node wording', async () => {
    mockGetScheduledTask.mockReturnValue(makeContainerTask({ id: 402, name: 'missing-local', node_id: 1 }));
    mockGetNode.mockReturnValue({ id: 1, name: 'Local', type: 'local', status: 'online' });
    mockFindContainerByName.mockResolvedValue(null);

    await SchedulerService.getInstance().triggerTask(402, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).toHaveBeenCalledWith(
      'error',
      'system',
      'Scheduled task "missing-local" (restart) failed: Container "web" not found on this node. It may have been renamed or removed.',
      { stackName: 'web', actor: 'system:scheduler' },
    );
  });

  it('dispatches remote missing-container failure with the authoritative node name', async () => {
    mockGetScheduledTask.mockReturnValue(makeContainerTask({ id: 403, name: 'missing-remote', node_id: 2 }));
    mockGetNode.mockReturnValue({ id: 2, name: 'sencho-test-02', type: 'remote', status: 'online' });
    mockGetProxyTarget.mockReturnValue({
      apiUrl: 'http://remote:1852',
      apiToken: 'test-token',
    });
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ([]),
    });
    vi.stubGlobal('fetch', mockFetch);

    await SchedulerService.getInstance().triggerTask(403, { userId: 1, username: 'admin', role: 'admin' } as const);

    expect(mockDispatchAlert).toHaveBeenCalledWith(
      'error',
      'system',
      'Scheduled task "missing-remote" (restart) failed: Container "web" not found on node "sencho-test-02". It may have been renamed or removed.',
      { stackName: 'web', actor: 'system:scheduler' },
    );
  });

  it('missing node lookup keeps the id fallback, not this-node wording', () => {
    mockGetNode.mockReturnValue(undefined);
    const svc = SchedulerService.getInstance() as unknown as {
      containerNotFoundMessage: (containerName: string, nodeId: number) => string;
    };
    expect(svc.containerNotFoundMessage('web', 99)).toBe(
      'Container "web" not found on node "99". It may have been renamed or removed.',
    );
  });
});
