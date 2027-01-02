/**
 * Direct tests for StackUpdateRecoveryService artifact lifecycle and compensation probe.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockTag = vi.fn().mockResolvedValue(undefined);
const mockRefuseIfComposeFenced = vi.fn().mockResolvedValue(undefined);
/** The stack file transaction's lease, and the order it was taken and released in. */
const leaseEvents: string[] = [];
const mockAdmitStackFileWork = vi.fn(async (..._args: unknown[]) => {
  leaseEvents.push('admit');
  return { recheck: () => null, release: () => { leaseEvents.push('release'); } };
});
const mockRemove = vi.fn().mockResolvedValue(undefined);
const mockListContainers = vi.fn().mockResolvedValue([]);
const mockListProjectMembers = vi.fn().mockResolvedValue([]);
const mockInspectContainer = vi.fn();
const mockGetContainer = vi.fn((..._args: unknown[]) => ({ inspect: mockInspectContainer }));
const mockGetImage = vi.fn((ref: string) => ({
  tag: mockTag,
  remove: mockRemove,
  inspect: vi.fn().mockResolvedValue({
    Id: 'sha256:abc',
    RepoDigests: ['nginx@sha256:digest'],
    Os: 'linux',
    Architecture: 'amd64',
  }),
  _ref: ref,
}));

vi.mock('../services/DockerController', () => ({
  default: {
    getInstance: () => ({
      listProjectMembers: mockListProjectMembers,
      getDocker: () => ({
        listContainers: mockListContainers,
        getContainer: mockGetContainer,
        getImage: mockGetImage,
      }),
    }),
  },
}));

/** Every kept file is there, unless a test says otherwise. Each place is answered once, as the real lookup does. */
const mockKeptFilesNow = vi.fn(async (entries: readonly KeptEntry[]) => [...new Map(entries.map((entry) => [entry.place, { entry, path: entry.inStack ?? entry.place }])).values()]);
vi.mock('../services/FileSystemService', () => ({
  FileSystemService: {
    getInstance: () => ({
      getBaseDir: () => '/test/compose',
      backupStackFiles: vi.fn().mockResolvedValue(undefined),
      restoreStackFiles: vi.fn().mockResolvedValue(undefined),
      // No stack here belongs to a Blueprint, so none has a marker.
      readStackFile: vi.fn().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
      refuseIfComposeFenced: (...args: unknown[]) => mockRefuseIfComposeFenced(...args),
      admitStackFileWork: (...args: unknown[]) => mockAdmitStackFileWork(...args),
      keptFilesNow: (_stack: string, entries: readonly KeptEntry[]) => mockKeptFilesNow(entries),
    }),
  },
}));

vi.mock('../services/composeProjectContext', () => ({
  classifyReferenceKind: () => 'moving_tag',
  resolveComposeProjectContext: vi.fn().mockResolvedValue({
    validateForMutation: vi.fn().mockResolvedValue(undefined),
    backupFromContext: vi.fn().mockResolvedValue('11111111-1111-4111-8111-111111111111'),
    restoreFromContext: vi.fn().mockResolvedValue(undefined),
  }),
  resolveComposeProjectContextForGeneration: vi.fn().mockResolvedValue({
    validateForMutation: vi.fn().mockResolvedValue(undefined),
    backupFromContext: vi.fn().mockResolvedValue('11111111-1111-4111-8111-111111111111'),
    restoreFromContext: vi.fn().mockResolvedValue(undefined),
    backupSlotId: '11111111-1111-4111-8111-111111111111',
  }),
}));

const mockResolveRollbackInventory = vi.fn(async (..._args: unknown[]) => ({ entries: [] as Array<{ relativePath: string }>, ownedUncapturedRelativePaths: [] as string[] }));
vi.mock('../services/rollbackInventory', () => ({
  resolveRollbackInventory: (...args: unknown[]) => mockResolveRollbackInventory(...args),
}));

vi.mock('../services/RollbackGenerationStore', () => ({
  RollbackGenerationStore: {
    retireGenerationContent: vi.fn().mockResolvedValue(undefined),
    getGenerationDir: vi.fn(() => '/tmp/gen'),
    verifyGenerationContent: vi.fn().mockResolvedValue(false),
    commitRestoreTransaction: vi.fn().mockResolvedValue(undefined),
    reconcileInterruptedRestore: vi.fn().mockResolvedValue(false),
    restoreCapturedGitManifest: vi.fn().mockResolvedValue(undefined),
    hasPendingRestoreIntent: vi.fn().mockResolvedValue(false),
    toldKeptFiles: vi.fn().mockResolvedValue([]),
    recordToldKeptFiles: vi.fn().mockResolvedValue(undefined),
    isRestoreInFlight: vi.fn().mockReturnValue(false),
    attachImages: vi.fn().mockResolvedValue(undefined),
    clearMark: vi.fn().mockResolvedValue(undefined),
    readVerifiedGeneration: vi.fn().mockRejectedValue(new Error('no content in this suite')),
  },
  getBackupBaseDir: () => '/tmp/backups',
}));

vi.mock('../services/GitProjectManifestService', () => ({
  GitProjectManifestService: {
    getInstance: () => ({
      readRawManifestText: vi.fn().mockResolvedValue(null),
      writeManifest: vi.fn().mockResolvedValue(undefined),
      clearManifestFile: vi.fn().mockResolvedValue(undefined),
    }),
  },
  MANIFEST_FILENAME: 'manifest.v1.json',
}));


vi.mock('../services/PolicyEnforcement', () => ({
  enforcePolicyForCapturedImages: vi.fn().mockResolvedValue({ ok: true, bypassed: false, violations: [] }),
  enforcePolicyPreDeploy: vi.fn().mockResolvedValue({ ok: true, bypassed: false, violations: [] }),
}));

vi.mock('../services/rollbackEligibility', () => ({
  assessGenerationEligibility: vi.fn().mockResolvedValue('eligible'),
  evaluateRollbackEligibility: vi.fn(),
}));

vi.mock('../services/effectiveServiceModel', () => ({
  // No profile hides a service unless a test says so.
  readServiceNamesOfAllProfiles: vi.fn().mockResolvedValue([]),
  buildEffectiveServiceModel: vi.fn().mockResolvedValue({
    renderable: true,
    services: [{ name: 'web', declaredImage: 'nginx:latest', hasBuild: false, expectedReplicas: 1 }],
  }),
}));

const mockValidateExact = vi.fn().mockResolvedValue(undefined);
vi.mock('../services/ComposeService', async () => {
  const actual = await vi.importActual<typeof import('../services/ComposeService')>('../services/ComposeService');
  return {
    ...actual,
    ComposeService: {
      getInstance: () => ({
        validateExactComposeInvocation: mockValidateExact,
        buildAuthoredComposeArgs: vi.fn().mockResolvedValue(['compose', '-f', 'compose.yaml', 'config', '--quiet']),
      }),
    },
    getComposeCommandTimeoutMs: () => 60_000,
  };
});

const mockUnlink = vi.fn().mockResolvedValue(undefined);
const mockWriteFile = vi.fn().mockResolvedValue(undefined);
const mockRealpath = vi.fn(async (p: string) => p);
const mockAccess = vi.fn().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
const mockLstat = vi.fn().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
const mockReaddir = vi.fn().mockResolvedValue([]);
const mockStat = vi.fn();
const mockRm = vi.fn().mockResolvedValue(undefined);
vi.mock('fs/promises', () => ({
  default: {
    unlink: (p: string) => mockUnlink(p),
    writeFile: (p: string, data: string, enc?: string) => mockWriteFile(p, data, enc),
    realpath: (p: string) => mockRealpath(p),
    access: (p: string) => mockAccess(p),
    readdir: (p: string) => mockReaddir(p),
    stat: (p: string) => mockStat(p),
    rm: (p: string, opts?: unknown) => mockRm(p, opts),
    lstat: (p: string) => mockLstat(p),
  },
  unlink: (p: string) => mockUnlink(p),
  writeFile: (p: string, data: string, enc?: string) => mockWriteFile(p, data, enc),
  realpath: (p: string) => mockRealpath(p),
  access: (p: string) => mockAccess(p),
  readdir: (p: string) => mockReaddir(p),
  stat: (p: string) => mockStat(p),
  rm: (p: string, opts?: unknown) => mockRm(p, opts),
  lstat: (p: string) => mockLstat(p),
}));

import { DatabaseService, type StackUpdateRecoveryGenerationRow } from '../services/DatabaseService';
import { keptEntryInStack, type KeptEntry } from '../services/keptFiles';
import { ReplacedProject } from '../services/recoveryReplacedProject';
import { StackUpdateRecoveryService } from '../services/StackUpdateRecoveryService';

/** What a capture records for one running service. */
const RUNNING_WEB = JSON.stringify([{
  serviceName: 'web', scale: 1, hasBuild: false, declaredImageRef: 'nginx:latest', referenceKind: 'moving_tag',
  replicas: [{ containerId: 'c1', imageId: 'sha256:abc', repoDigest: null, state: 'running', rollbackTag: 'sencho-rb/aaaaaaaaaaaa/web:hold' }],
}]);

describe('StackUpdateRecoveryService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    StackUpdateRecoveryService.resetForTests();
    vi.spyOn(DatabaseService.prototype, 'getGitSource').mockReturnValue(undefined as never);
    vi.spyOn(DatabaseService.prototype, 'listStackUpdateRecoveryGenerationsForNode')
      .mockReturnValue([]);
    mockListContainers.mockResolvedValue([
      { Id: 'c1', State: 'running', Labels: { 'com.docker.compose.service': 'web' } },
    ]);
    mockInspectContainer.mockResolvedValue({
      State: { Status: 'running', ExitCode: 0 },
      Image: 'sha256:abc',
    });
    mockValidateExact.mockResolvedValue(undefined);
    mockUnlink.mockResolvedValue(undefined);
    mockWriteFile.mockResolvedValue(undefined);
    mockRealpath.mockImplementation(async (p: string) => p);
    mockRemove.mockResolvedValue(undefined);
    mockTag.mockResolvedValue(undefined);
    mockGetContainer.mockImplementation(() => ({ inspect: mockInspectContainer }));
  });

  it('validates exact invocation before tagging images', async () => {
    const order: string[] = [];
    mockValidateExact.mockImplementation(async () => { order.push('validate'); });
    mockTag.mockImplementation(async () => { order.push('tag'); });
    mockWriteFile.mockImplementation(async () => { order.push('write'); });

    let inserted: StackUpdateRecoveryGenerationRow | undefined;
    const spyInsert = vi.spyOn(DatabaseService.prototype, 'insertStackUpdateRecoveryGeneration')
      .mockImplementation((row) => {
        inserted = row;
        order.push('insert');
      });
    vi.spyOn(DatabaseService.prototype, 'getGlobalSettings').mockReturnValue({});

    await StackUpdateRecoveryService.getInstance().captureCandidate({
      nodeId: 1,
      stackName: 'my-stack',
      createdBy: 'test',
    });

    expect(order.indexOf('validate')).toBeLessThan(order.indexOf('tag'));
    expect(order.indexOf('tag')).toBeLessThan(order.indexOf('write'));
    expect(order.indexOf('write')).toBeLessThan(order.indexOf('insert'));
    expect(inserted).toMatchObject({
      gitops_generation_id: null,
      gitops_artifact_set_id: null,
      gitops_source_acceptance_ref: null,
    });
    spyInsert.mockRestore();
  });

  it('does not store a name Compose gave a built image of a Git stack, which can show an earlier project name', async () => {
    vi.spyOn(DatabaseService.prototype, 'getGitSource').mockReturnValue({ stack_name: 'my-stack' } as never);
    vi.spyOn(DatabaseService.prototype, 'getGlobalSettings').mockReturnValue({});
    const { buildEffectiveServiceModel } = await import('../services/effectiveServiceModel');
    const digests = async (hasBuild: boolean, digest: string) => {
      vi.mocked(buildEffectiveServiceModel).mockResolvedValueOnce({
        renderable: true, services: [{ name: 'web', declaredImage: null, hasBuild, expectedReplicas: 1 }],
      } as never);
      mockGetImage.mockImplementation((ref: string) => ({
        tag: mockTag, remove: mockRemove, _ref: ref,
        inspect: vi.fn().mockResolvedValue({ Id: 'sha256:abc', RepoDigests: [digest], Os: 'linux', Architecture: 'amd64' }),
      }));
      const insert = vi.spyOn(DatabaseService.prototype, 'insertStackUpdateRecoveryGeneration').mockImplementation(() => undefined);
      await StackUpdateRecoveryService.getInstance().captureCandidate({ nodeId: 1, stackName: 'my-stack', createdBy: 'test' });
      const [{ services_json: stored }] = insert.mock.calls[0];
      insert.mockRestore();
      return JSON.parse(stored)[0].replicas[0].repoDigest;
    };

    expect(await digests(true, 'hidden-web@sha256:digest')).toBeNull();
    expect(await digests(true, 'registry.example.com/web@sha256:digest')).toBe('registry.example.com/web@sha256:digest');
    expect(await digests(false, 'nginx@sha256:digest')).toBe('nginx@sha256:digest');
  });

  it('fails, and records nothing, when nothing is in the project and other project names cannot be listed', async () => {
    mockListContainers.mockResolvedValue([]);
    mockListProjectMembers.mockRejectedValueOnce(new Error('daemon timeout'));
    const insert = vi.spyOn(DatabaseService.prototype, 'insertStackUpdateRecoveryGeneration').mockImplementation(() => undefined);
    vi.spyOn(DatabaseService.prototype, 'getGlobalSettings').mockReturnValue({});

    await expect(StackUpdateRecoveryService.getInstance().captureCandidate({ nodeId: 1, stackName: 'my-stack', createdBy: 'test' }))
      .rejects.toThrow('daemon timeout');

    expect(insert).not.toHaveBeenCalled();
    insert.mockRestore();
  });

  it('retires opaque tags and override on abandon', async () => {
    const row = {
      id: 'gen-1',
      node_id: 1,
      stack_name: 'my-stack',
      status: 'candidate' as const,
      phase: 'captured' as const,
      is_current: 0,
      backup_slot_id: null,
      content_path: null,
      operation_kind: null,
      override_path: '/test/compose/my-stack/.sencho-recovery-aaaaaaaaaaaa.yml',
      services_json: JSON.stringify([{
        serviceName: 'web',
        scale: 1,
        hasBuild: false,
        declaredImageRef: 'nginx:latest',
        referenceKind: 'moving_tag',
        replicas: [{ containerId: 'c1', imageId: 'sha256:abc', repoDigest: null, state: 'running', rollbackTag: 'sencho-rb/aaaaaaaaaaaa/web:hold' }],
      }]),
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    };

    vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue(row);
    vi.spyOn(DatabaseService.prototype, 'abandonStackUpdateRecoveryGeneration').mockReturnValue(true);
    const markRetired = vi.spyOn(DatabaseService.prototype, 'markStackUpdateRecoveryArtifactsRetired')
      .mockReturnValue(true);

    const ok = await StackUpdateRecoveryService.getInstance().abandon('gen-1');
    expect(ok).toBe(true);
    expect(mockRemove).toHaveBeenCalled();
    expect(mockUnlink).toHaveBeenCalledWith(row.override_path);
    expect(markRetired).toHaveBeenCalledWith('gen-1');
  });

  it('does not mark restored_current when recovery probe finds crashed containers', async () => {
    const servicesJson = JSON.stringify([{
      serviceName: 'web',
      scale: 1,
      hasBuild: false,
      declaredImageRef: 'nginx:latest',
      referenceKind: 'moving_tag',
      replicas: [{ containerId: 'c1', imageId: 'sha256:abc', repoDigest: null, state: 'running', rollbackTag: 'sencho-rb/x/web:hold' }],
    }]);
    const row = {
      id: 'gen-2',
      node_id: 1,
      stack_name: 'my-stack',
      status: 'active' as const,
      phase: 'reconciling' as const,
      is_current: 1,
      backup_slot_id: 'b1',
      content_path: null,
      operation_kind: null,
      override_path: '/test/compose/my-stack/.sencho-recovery-bbbbbbbbbbbb.yml',
      services_json: servicesJson,
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    };
    vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue(row);
    const update = vi.spyOn(DatabaseService.prototype, 'updateStackUpdateRecoveryGeneration')
      .mockImplementation(() => undefined);

    mockListContainers.mockResolvedValue([{ Id: 'c1', State: 'exited', Labels: { 'com.docker.compose.service': 'web' } }]);
    mockInspectContainer.mockResolvedValue({ State: { ExitCode: 0 } });
    const putBack = vi.spyOn(ReplacedProject.prototype, 'putBack');

    vi.useFakeTimers();
    const result = StackUpdateRecoveryService.getInstance().compensateWithCandidate(
      'gen-2',
      async () => undefined,
    ).then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3100);
    const error = await result;
    vi.useRealTimers();

    expect(error).toMatchObject({ code: 'RECOVERY_PROBE_FAILED' });
    expect(update).toHaveBeenCalledWith('gen-2', expect.objectContaining({ status: 'recovery_required' }));
    expect(update).not.toHaveBeenCalledWith(
      'gen-2',
      expect.objectContaining({ status: 'restored_current' }),
    );
    // The up ended well, so there is no container the engine may still be creating.
    expect(putBack.mock.calls).toEqual([[false]]);
    putBack.mockRestore();
  });

  describe('a Docker endpoint guard refusal of the restore up', () => {
    const genId = '77777777-7777-4777-8777-777777777777';

    async function refuseRestoreUp(opts: { contentPath: string | null; revert?: 'clean' | 'fails'; refusedBeforeRestore?: boolean; fence?: boolean; claim?: boolean }) {
      const { DockerEndpointProtectedError } = await import('../helpers/dockerEndpointError');
      const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
      const { resolveComposeProjectContext, resolveComposeProjectContextForGeneration } = await import('../services/composeProjectContext');
      const context = {
        validateForMutation: vi.fn().mockResolvedValue(undefined),
        backupFromContext: vi.fn().mockResolvedValue(genId),
        restoreFromContext: opts.refusedBeforeRestore
          ? vi.fn().mockRejectedValue(new DockerEndpointProtectedError({ reason: 'provider', service: 'socket-proxy', message: 'carries the Docker connection' }))
          : vi.fn().mockResolvedValue(undefined),
        nodeId: 1,
        stackName: 'my-stack',
        stackDir: '/test/compose/my-stack',
        backupSlotId: genId,
        toComposeArgs: vi.fn(),
        resolveServiceImageMap: vi.fn(),
      } as never;
      vi.mocked(resolveComposeProjectContext).mockResolvedValue(context);
      vi.mocked(resolveComposeProjectContextForGeneration).mockResolvedValue(context);

      if (opts.contentPath) mockAccess.mockResolvedValue(undefined);
      const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
      // The first call is the pre-compensate reconcile; the second is the revert after the failure.
      vi.mocked(RollbackGenerationStore.reconcileInterruptedRestore).mockReset();
      vi.mocked(RollbackGenerationStore.reconcileInterruptedRestore).mockResolvedValueOnce(false);
      if (opts.revert === 'fails') {
        vi.mocked(RollbackGenerationStore.reconcileInterruptedRestore).mockRejectedValueOnce(new Error('revert failed'));
      } else {
        vi.mocked(RollbackGenerationStore.reconcileInterruptedRestore).mockResolvedValue(true);
      }

      vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue({
        id: genId,
        node_id: 1,
        stack_name: 'my-stack',
        status: 'active',
        phase: 'reconciling',
        is_current: 1,
        backup_slot_id: genId,
        content_path: opts.contentPath,
        operation_kind: opts.contentPath ? 'update' : null,
        override_path: '/test/compose/my-stack/.sencho-recovery-cccccccccccc.yml',
        services_json: RUNNING_WEB,
        health_gate_id: null,
        gate_retain_until: null,
        artifact_expires_at: null,
        operation_lease_expires_at: null,
        created_at: Date.now(),
        updated_at: Date.now(),
        created_by: null,
        artifacts_retired: 0,
        released_at: null,
        released_by: null,
      } as never);
      const update = vi.spyOn(DatabaseService.prototype, 'updateStackUpdateRecoveryGeneration')
        .mockImplementation(() => undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const failed = vi.fn();
      vi.spyOn(StackUpdateRecoveryService.prototype as unknown as { beginGitOpsRecovery: () => unknown }, 'beginGitOpsRecovery')
        .mockReturnValue({ failed, succeeded: vi.fn() });

      const outcome = StackUpdateRecoveryService.getInstance().compensateWithCandidateOutcome(
        genId,
        async () => {
          leaseEvents.push('up');
          if (opts.fence) throw new DataRestoreFenceError('/srv/data', 'browse', 'directory');
          if (opts.claim) {
            const { ComposeProjectClaimError } = await import('../services/ComposeService');
            throw new ComposeProjectClaimError('Sencho cannot run this operation on "my-stack" because the Compose project has a running container (web-1) from another folder (/srv/other).');
          }
          throw new DockerEndpointProtectedError({ reason: 'provider', service: 'socket-proxy', message: 'carries the Docker connection' });
        },
      );
      return { outcome, update, failed };
    }

    it('asks the fence for the files the restore up names before any file moves, and moves nothing when one is held', async () => {
      const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
      const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
      const composeUp = vi.fn();
      // The same generation row and stand-ins as the up refusals below; its own run is not this case.
      const { outcome, update, failed } = await refuseRestoreUp({ contentPath: genId, revert: 'clean', fence: true });
      await outcome.catch(() => undefined);
      const { resolveComposeProjectContextForGeneration } = await import('../services/composeProjectContext');
      const restore = vi.fn().mockResolvedValue(undefined);
      vi.mocked(resolveComposeProjectContextForGeneration).mockResolvedValue({ restoreFromContext: restore } as never);
      vi.mocked(RollbackGenerationStore.reconcileInterruptedRestore).mockClear();
      const begin = vi.mocked((StackUpdateRecoveryService.prototype as unknown as { beginGitOpsRecovery: () => unknown }).beginGitOpsRecovery);
      begin.mockClear();
      update.mockClear();
      failed.mockClear();
      mockRefuseIfComposeFenced.mockClear();
      mockRefuseIfComposeFenced.mockRejectedValueOnce(new DataRestoreFenceError('/srv/data', 'browse', 'directory'));

      await expect(StackUpdateRecoveryService.getInstance().compensateWithCandidateOutcome(genId, composeUp))
        .rejects.toMatchObject({ code: 'data_restore', failureClass: 'pre_mutation' });
      expect(mockRefuseIfComposeFenced).toHaveBeenCalledWith('my-stack', { pinsComposeFiles: true });
      expect(RollbackGenerationStore.reconcileInterruptedRestore).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
      expect(composeUp).not.toHaveBeenCalled();
      expect(begin).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    it('registers the whole file transaction, the captured invocation\'s files included, before any file moves, and holds it through the up and the revert', async () => {
      const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
      vi.mocked(RollbackGenerationStore.readVerifiedGeneration).mockResolvedValueOnce({
        managedRelativePaths: ['compose.yaml', '.env'],
        entries: [{ relativePath: 'compose.yaml' }],
        invocation: { composeArgsPrefix: ['compose', '-f', '../shared/base.yml', '-f', 'compose.yaml'], composeLayers: ['compose.yaml'] },
      } as never);
      leaseEvents.length = 0;
      mockAdmitStackFileWork.mockClear();
      // A live file the stack gained after capture is written or deleted too.
      mockResolveRollbackInventory.mockResolvedValueOnce({ entries: [{ relativePath: 'later.env' }], ownedUncapturedRelativePaths: [] });
      const { outcome } = await refuseRestoreUp({ contentPath: genId, revert: 'clean', fence: true });
      const { resolveComposeProjectContextForGeneration } = await import('../services/composeProjectContext');
      // The context refuseRestoreUp hands every call; the restore asks for it only after the admission.
      const context = await (vi.mocked(resolveComposeProjectContextForGeneration).getMockImplementation() as unknown as () => Promise<{ restoreFromContext: () => Promise<void> }>)();
      vi.mocked(context.restoreFromContext).mockImplementation(async () => { leaseEvents.push('restore'); });
      // The first call is the pre-compensate reconcile; the next is the revert after the refused up.
      vi.mocked(RollbackGenerationStore.reconcileInterruptedRestore).mockReset();
      vi.mocked(RollbackGenerationStore.reconcileInterruptedRestore)
        .mockImplementationOnce(async () => { leaseEvents.push('reconcile'); return false; })
        .mockImplementation(async () => { leaseEvents.push('revert'); return true; });
      await expect(outcome).rejects.toMatchObject({ code: 'data_restore', failureClass: 'pre_mutation' });
      expect(mockAdmitStackFileWork).toHaveBeenCalledWith(
        'my-stack',
        expect.arrayContaining(['compose.yaml', '.env', 'later.env']),
        [['-f', '../shared/base.yml', '-f', 'compose.yaml']],
        { backupSlot: false },
      );
      // Admitted first, released last: the pre-compensate reconcile, the
      // restore, the refused up and the revert all ran under it.
      expect(leaseEvents).toEqual(['admit', 'reconcile', 'restore', 'up', 'revert', 'release']);
    });

    it('moves nothing when a data restore holds a file of the transaction at its registration', async () => {
      const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
      const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
      const composeUp = vi.fn();
      const { outcome, update, failed } = await refuseRestoreUp({ contentPath: genId, revert: 'clean', fence: true });
      await outcome.catch(() => undefined);
      const { resolveComposeProjectContextForGeneration } = await import('../services/composeProjectContext');
      const restore = vi.fn().mockResolvedValue(undefined);
      vi.mocked(resolveComposeProjectContextForGeneration).mockResolvedValue({ restoreFromContext: restore } as never);
      vi.mocked(RollbackGenerationStore.reconcileInterruptedRestore).mockClear();
      const begin = vi.mocked((StackUpdateRecoveryService.prototype as unknown as { beginGitOpsRecovery: () => unknown }).beginGitOpsRecovery);
      begin.mockClear();
      update.mockClear();
      failed.mockClear();
      mockAdmitStackFileWork.mockRejectedValueOnce(new DataRestoreFenceError('/srv/shared', 'browse', 'directory'));
      await expect(StackUpdateRecoveryService.getInstance().compensateWithCandidateOutcome(genId, composeUp))
        .rejects.toMatchObject({ code: 'data_restore', failureClass: 'pre_mutation' });
      expect(RollbackGenerationStore.reconcileInterruptedRestore).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
      expect(composeUp).not.toHaveBeenCalled();
      expect(begin).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    it('rethrows it as pre_mutation, unmarked and recorded as such, when the restored files were reverted cleanly', async () => {
      const { outcome, update, failed } = await refuseRestoreUp({ contentPath: genId, revert: 'clean' });

      await expect(outcome).rejects.toMatchObject({ code: 'docker_endpoint_protected', failureClass: 'pre_mutation' });
      expect(update).not.toHaveBeenCalledWith(genId, expect.objectContaining({ status: 'recovery_required' }));
      // The class recorded for the recovery is the one the caller receives.
      expect(failed).toHaveBeenCalledTimes(1);
      expect(failed).toHaveBeenCalledWith('pre_mutation');
    });

    it('rethrows a data restore fence refusal of the up as pre_mutation, unmarked, when the restored files were reverted cleanly', async () => {
      const { outcome, update, failed } = await refuseRestoreUp({ contentPath: genId, revert: 'clean', fence: true });

      await expect(outcome).rejects.toMatchObject({ code: 'data_restore', failureClass: 'pre_mutation' });
      expect(update).not.toHaveBeenCalledWith(genId, expect.objectContaining({ status: 'recovery_required' }));
      expect(failed).toHaveBeenCalledWith('pre_mutation');
    });

    it('rethrows a project claim refusal of the up as pre_mutation, unmarked, when the restored files were reverted cleanly', async () => {
      const { outcome, update, failed } = await refuseRestoreUp({ contentPath: genId, revert: 'clean', claim: true });

      await expect(outcome).rejects.toMatchObject({ code: 'project_claim_conflict', failureClass: 'pre_mutation' });
      expect(update).not.toHaveBeenCalledWith(genId, expect.objectContaining({ status: 'recovery_required' }));
      expect(failed).toHaveBeenCalledWith('pre_mutation');
    });

    it('holds a refusal of the up as post_mutation, with what the undo could not do, once containers were stopped for it', async () => {
      const changed = vi.spyOn(ReplacedProject.prototype, 'changedContainers', 'get').mockReturnValue(true);
      const putBack = vi.spyOn(ReplacedProject.prototype, 'putBack').mockResolvedValue('Some containers could not be started again.');
      try {
        const { outcome, update, failed } = await refuseRestoreUp({ contentPath: genId, revert: 'clean', claim: true });

        await expect(outcome).resolves.toEqual({
          rolledBack: false, failureClass: 'post_mutation', reason: expect.stringMatching(/from another folder.* could not be started again\.$/),
          runtimeNote: 'Some containers could not be started again.',
        });
        expect(update).toHaveBeenCalledWith(genId, expect.objectContaining({ status: 'recovery_required' }));
        expect(failed).toHaveBeenCalledWith('post_mutation');
        // The up failed, so the engine may still be creating a container.
        expect(putBack.mock.calls).toEqual([[true]]);
      } finally {
        changed.mockRestore();
        putBack.mockRestore();
      }
    });

    it('holds a project claim refusal as post_mutation and marks recovery_required when the revert fails', async () => {
      const { outcome, update, failed } = await refuseRestoreUp({ contentPath: genId, revert: 'fails', claim: true });

      await expect(outcome).resolves.toEqual({ rolledBack: false, failureClass: 'post_mutation', reason: expect.stringContaining('from another folder') });
      expect(update).toHaveBeenCalledWith(genId, expect.objectContaining({ status: 'recovery_required' }));
      expect(failed).toHaveBeenCalledWith('post_mutation');
    });

    it('holds a fence refusal as post_mutation and marks recovery_required when the revert fails', async () => {
      const { outcome, update, failed } = await refuseRestoreUp({ contentPath: genId, revert: 'fails', fence: true });

      await expect(outcome).resolves.toEqual({ rolledBack: false, failureClass: 'post_mutation', reason: expect.stringContaining('data restore is overwriting') });
      expect(update).toHaveBeenCalledWith(genId, expect.objectContaining({ status: 'recovery_required' }));
      expect(failed).toHaveBeenCalledWith('post_mutation');
    });

    it('rethrows it as pre_mutation, unmarked, when it is raised before any file was restored', async () => {
      const { outcome, update, failed } = await refuseRestoreUp({ contentPath: genId, refusedBeforeRestore: true });

      await expect(outcome).rejects.toMatchObject({ code: 'docker_endpoint_protected', failureClass: 'pre_mutation' });
      expect(update).not.toHaveBeenCalledWith(genId, expect.objectContaining({ status: 'recovery_required' }));
      expect(failed).toHaveBeenCalledWith('pre_mutation');
    });

    it('holds as post_mutation and marks recovery_required when the revert of the restored files fails', async () => {
      const { outcome, update, failed } = await refuseRestoreUp({ contentPath: genId, revert: 'fails' });

      await expect(outcome).resolves.toEqual({ rolledBack: false, failureClass: 'post_mutation', reason: 'carries the Docker connection' });
      expect(update).toHaveBeenCalledWith(genId, expect.objectContaining({ status: 'recovery_required' }));
      expect(failed).toHaveBeenCalledTimes(1);
      expect(failed).toHaveBeenCalledWith('post_mutation');
    });

    it('holds as post_mutation when files were restored but there is no generation content to revert them from', async () => {
      const { outcome, update, failed } = await refuseRestoreUp({ contentPath: null });

      await expect(outcome).resolves.toEqual({ rolledBack: false, failureClass: 'post_mutation', reason: 'carries the Docker connection' });
      expect(update).toHaveBeenCalledWith(genId, expect.objectContaining({ status: 'recovery_required' }));
      expect(failed).toHaveBeenCalledWith('post_mutation');
    });
  });

  it('throws HELD_IMAGE_MISSING when compensation compose-up cannot find the hold tag, and says what another failed start left', async () => {
    const servicesJson = JSON.stringify([{
      serviceName: 'web',
      scale: 1,
      hasBuild: false,
      declaredImageRef: 'nginx:latest',
      referenceKind: 'moving_tag',
      replicas: [{ containerId: 'c1', imageId: 'sha256:abc', repoDigest: null, state: 'running', rollbackTag: 'sencho-rb/x/web:hold' }],
    }]);
    const row = {
      id: 'gen-missing-hold',
      node_id: 1,
      stack_name: 'my-stack',
      status: 'active' as const,
      phase: 'reconciling' as const,
      is_current: 1,
      backup_slot_id: 'b1',
      content_path: null,
      operation_kind: null,
      override_path: '/test/compose/my-stack/.sencho-recovery-bbbbbbbbbbbb.yml',
      services_json: servicesJson,
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    };
    vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue(row);
    const update = vi.spyOn(DatabaseService.prototype, 'updateStackUpdateRecoveryGeneration')
      .mockImplementation(() => undefined);

    await expect(
      StackUpdateRecoveryService.getInstance().compensateWithCandidate(
        'gen-missing-hold',
        async () => {
          throw new Error('Error response from daemon: No such image: sencho-rb/x/web:hold');
        },
      ),
    ).rejects.toMatchObject({ code: 'HELD_IMAGE_MISSING', message: 'Held recovery image is missing' });
    expect(update).toHaveBeenCalledWith('gen-missing-hold', expect.objectContaining({ status: 'recovery_required' }));

    // The error of the start can quote a value from the project, so only Sencho's own words go with it.
    const putBack = vi.spyOn(ReplacedProject.prototype, 'putBack').mockResolvedValue('Containers still run.');
    const failed = await StackUpdateRecoveryService.getInstance()
      .compensateWithCandidate('gen-missing-hold', async () => { throw new Error('port 80 is taken'); })
      .catch((error: unknown) => error);
    expect(failed).toMatchObject({ code: 'RECOVERY_UP_FAILED', runtimeNote: 'Containers still run.', failureClass: 'post_mutation' });
    expect((failed as Error).message).not.toContain('port 80');
    putBack.mockRestore();
  });

  it('fails closed when content_path is set but generation dir is missing', async () => {
    const genId = '11111111-1111-4111-8111-111111111111';
    const restoreSpy = vi.fn().mockResolvedValue(undefined);
    const { resolveComposeProjectContext, resolveComposeProjectContextForGeneration } =
      await import('../services/composeProjectContext');
    vi.mocked(resolveComposeProjectContext).mockResolvedValue({
      validateForMutation: vi.fn().mockResolvedValue(undefined),
      backupFromContext: vi.fn().mockResolvedValue(genId),
      restoreFromContext: restoreSpy,
      nodeId: 1,
      stackName: 'my-stack',
      stackDir: '/test/compose/my-stack',
      backupSlotId: null,
      toComposeArgs: vi.fn(),
      resolveServiceImageMap: vi.fn(),
    });
    vi.mocked(resolveComposeProjectContextForGeneration).mockResolvedValue({
      validateForMutation: vi.fn().mockResolvedValue(undefined),
      backupFromContext: vi.fn().mockResolvedValue(genId),
      restoreFromContext: restoreSpy,
      nodeId: 1,
      stackName: 'my-stack',
      stackDir: '/test/compose/my-stack',
      backupSlotId: genId,
      toComposeArgs: vi.fn(),
      resolveServiceImageMap: vi.fn(),
    });

    const row = {
      id: genId,
      node_id: 1,
      stack_name: 'my-stack',
      status: 'active' as const,
      phase: 'reconciling' as const,
      is_current: 1,
      backup_slot_id: genId,
      content_path: genId,
      operation_kind: 'update' as const,
      override_path: '/test/compose/my-stack/.sencho-recovery-bbbbbbbbbbbb.yml',
      services_json: '[]',
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    };
    vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue(row);
    const update = vi.spyOn(DatabaseService.prototype, 'updateStackUpdateRecoveryGeneration')
      .mockImplementation(() => undefined);
    mockAccess.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

    await expect(
      StackUpdateRecoveryService.getInstance().compensateWithCandidate(genId, async () => undefined),
    ).rejects.toMatchObject({ code: 'GENERATION_CONTENT_MISSING', failureClass: 'pre_mutation' });

    expect(restoreSpy).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(genId, expect.objectContaining({ status: 'recovery_required' }));
  });

  const capturedWebReplica = {
    containerId: 'c1',
    imageId: 'sha256:oldimg',
    repoDigest: null,
    state: 'running' as const,
    rollbackTag: 'sencho-rb/aaaaaaaaaaaa/web:hold',
  };

  it('probeRecoveredStack rejects empty runtime when expected replicas were running', async () => {
    const servicesJson = JSON.stringify([{
      serviceName: 'web', scale: 1, hasBuild: false, declaredImageRef: 'nginx:latest',
      referenceKind: 'moving_tag', replicas: [capturedWebReplica],
    }]);
    mockListContainers.mockResolvedValue([]);
    vi.useFakeTimers();
    const promise = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', servicesJson);
    await vi.advanceTimersByTimeAsync(3100);
    await expect(promise).resolves.toBe(false);
    vi.useRealTimers();
  });

  it.each([[true, true], [false, false]])('probeRecoveredStack expects a service outside the restored files: not when it is marked so (%s)', async (marked, answer) => {
    const missing = {
      serviceName: 'cache', scale: 1, hasBuild: false, declaredImageRef: null, referenceKind: 'none', replicas: [],
      ...(marked ? { notInFiles: true } : {}),
    };
    mockListContainers.mockResolvedValue([]);
    vi.useFakeTimers();
    const promise = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', JSON.stringify([missing]));
    await vi.advanceTimersByTimeAsync(3100);
    await expect(promise).resolves.toBe(answer);
    vi.useRealTimers();
  });

  it('probeRecoveredStack rejects restarting and unhealthy expected containers', async () => {
    const servicesJson = JSON.stringify([{
      serviceName: 'web', scale: 1, hasBuild: false, declaredImageRef: 'nginx:latest',
      referenceKind: 'moving_tag', replicas: [capturedWebReplica],
    }]);

    mockListContainers.mockResolvedValue([
      { Id: 'c1', State: 'restarting', Labels: { 'com.docker.compose.service': 'web' } },
    ]);
    vi.useFakeTimers();
    let promise = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', servicesJson);
    await vi.advanceTimersByTimeAsync(3100);
    await expect(promise).resolves.toBe(false);
    vi.useRealTimers();

    mockListContainers.mockResolvedValue([
      { Id: 'c1', State: 'running', Labels: { 'com.docker.compose.service': 'web' } },
    ]);
    mockInspectContainer.mockResolvedValue({
      Image: 'sha256:oldimg',
      State: { Status: 'running', Health: { Status: 'unhealthy' } },
    });
    vi.useFakeTimers();
    promise = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', servicesJson);
    await vi.advanceTimersByTimeAsync(3100);
    await expect(promise).resolves.toBe(false);
    vi.useRealTimers();
  });

  it('probeRecoveredStack accepts a container that restarted during the wait and runs now', async () => {
    vi.useFakeTimers();
    try {
      mockListContainers.mockResolvedValue([{ Id: 'c1', State: 'running', Labels: { 'com.docker.compose.service': 'web' } }]);
      mockInspectContainer.mockResolvedValue({
        State: { Status: 'running', StartedAt: new Date(Date.now() + 1000).toISOString() }, Image: 'sha256:abc', RestartCount: 2,
      });
      // An app that exits until its database accepts connections does this on every start.
      const promise = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', JSON.stringify([{
        serviceName: 'web', scale: 1, hasBuild: false, declaredImageRef: 'nginx:latest', referenceKind: 'moving_tag',
        replicas: [{ containerId: 'c0', imageId: 'sha256:abc', repoDigest: null, state: 'running', rollbackTag: 'sencho-rb/x/web:hold' }],
      }]));
      await vi.advanceTimersByTimeAsync(3100);
      expect(await promise).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('probeRecoveredStack rejects healthy containers running a mismatched image', async () => {
    const servicesJson = JSON.stringify([{
      serviceName: 'web', scale: 1, hasBuild: false, declaredImageRef: 'nginx:latest',
      referenceKind: 'moving_tag', replicas: [capturedWebReplica],
    }]);
    mockListContainers.mockResolvedValue([
      { Id: 'c1', State: 'running', Labels: { 'com.docker.compose.service': 'web' } },
    ]);
    mockInspectContainer.mockResolvedValue({
      Image: 'sha256:newfailed',
      Config: { Image: 'nginx:alpine' },
      State: { Status: 'running' },
    });
    vi.useFakeTimers();
    const promise = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', servicesJson);
    await vi.advanceTimersByTimeAsync(3100);
    await expect(promise).resolves.toBe(false);
    vi.useRealTimers();
  });

  it('probeRecoveredStack rejects a running replica for a service captured at scale zero', async () => {
    const servicesJson = JSON.stringify([{
      serviceName: 'worker', scale: 0, hasBuild: false, declaredImageRef: 'busybox:latest',
      referenceKind: 'moving_tag',
      replicas: [{
        containerId: 'c0', imageId: 'sha256:worker', repoDigest: null, state: 'stopped',
        rollbackTag: 'sencho-rb/aaaaaaaaaaaa/worker:hold',
      }],
    }]);
    mockListContainers.mockResolvedValue([
      { Id: 'c0', State: 'running', Labels: { 'com.docker.compose.service': 'worker' } },
    ]);
    mockInspectContainer.mockResolvedValue({
      Image: 'sha256:worker',
      State: { Status: 'running' },
    });
    vi.useFakeTimers();
    const promise = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', servicesJson);
    await vi.advanceTimersByTimeAsync(3100);
    await expect(promise).resolves.toBe(false);
    vi.useRealTimers();
  });

  it('probeRecoveredStack accepts healthy running replicas matching capture scale and image', async () => {
    const servicesJson = JSON.stringify([{
      serviceName: 'web', scale: 1, hasBuild: false, declaredImageRef: 'nginx:latest',
      referenceKind: 'moving_tag', replicas: [capturedWebReplica],
    }]);
    mockListContainers.mockResolvedValue([
      { Id: 'c1', State: 'running', Labels: { 'com.docker.compose.service': 'web' } },
    ]);
    mockInspectContainer.mockResolvedValue({
      Image: 'sha256:oldimg',
      Config: { Image: 'sencho-rb/aaaaaaaaaaaa/web:hold' },
      State: { Status: 'running' },
    });
    vi.useFakeTimers();
    const promise = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', servicesJson);
    await vi.advanceTimersByTimeAsync(3100);
    await expect(promise).resolves.toBe(true);
    vi.useRealTimers();
  });

  it('probeRecoveredStack rejects extra running replicas beyond captured scale', async () => {
    const servicesJson = JSON.stringify([{
      serviceName: 'web', scale: 1, hasBuild: false, declaredImageRef: 'nginx:latest',
      referenceKind: 'moving_tag', replicas: [capturedWebReplica],
    }]);
    mockListContainers.mockResolvedValue([
      { Id: 'c1', State: 'running', Labels: { 'com.docker.compose.service': 'web' } },
      { Id: 'c2', State: 'running', Labels: { 'com.docker.compose.service': 'web' } },
    ]);
    mockInspectContainer.mockResolvedValue({
      Image: 'sha256:oldimg',
      State: { Status: 'running' },
    });
    vi.useFakeTimers();
    const promise = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', servicesJson);
    await vi.advanceTimersByTimeAsync(3100);
    await expect(promise).resolves.toBe(false);
    vi.useRealTimers();
  });

  it('probeRecoveredStack rejects unexpected running services', async () => {
    const servicesJson = JSON.stringify([{
      serviceName: 'web', scale: 1, hasBuild: false, declaredImageRef: 'nginx:latest',
      referenceKind: 'moving_tag', replicas: [capturedWebReplica],
    }]);
    mockListContainers.mockResolvedValue([
      { Id: 'c1', State: 'running', Labels: { 'com.docker.compose.service': 'web' } },
      { Id: 'c2', State: 'running', Labels: { 'com.docker.compose.service': 'sidecar' } },
    ]);
    mockInspectContainer.mockResolvedValue({
      Image: 'sha256:oldimg',
      State: { Status: 'running' },
    });
    vi.useFakeTimers();
    const promise = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', servicesJson);
    await vi.advanceTimersByTimeAsync(3100);
    await expect(promise).resolves.toBe(false);
    vi.useRealTimers();
  });

  it('probeRecoveredStack accepts a running service behind a profile that is off, which Compose leaves alone', async () => {
    const { readServiceNamesOfAllProfiles } = await import('../services/effectiveServiceModel');
    vi.mocked(readServiceNamesOfAllProfiles).mockResolvedValueOnce(['web', 'tool']);
    mockListContainers.mockResolvedValue([
      { Id: 'c1', State: 'running', Labels: { 'com.docker.compose.service': 'web' } },
      { Id: 'c2', State: 'running', Labels: { 'com.docker.compose.service': 'tool' } },
    ]);
    mockInspectContainer.mockResolvedValue({ Image: 'sha256:oldimg', State: { Status: 'running' } });
    vi.useFakeTimers();
    const promise = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', JSON.stringify([{
      serviceName: 'web', scale: 1, hasBuild: false, declaredImageRef: 'nginx:latest',
      referenceKind: 'moving_tag', replicas: [capturedWebReplica],
    }]));
    await vi.advanceTimersByTimeAsync(3100);
    await expect(promise).resolves.toBe(true);
    vi.useRealTimers();
  });

  it('probeRecoveredStack rejects structurally empty service objects', async () => {
    vi.useFakeTimers();
    const promise = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', '[{}]');
    await vi.advanceTimersByTimeAsync(3100);
    await expect(promise).resolves.toBe(false);
    vi.useRealTimers();
  });

  it('does not take the container of a pre_start hook for a replica of its service', async () => {
    mockListContainers.mockResolvedValue([
      { Id: 'hook', State: 'exited', Labels: { 'com.docker.compose.service': 'web', 'com.docker.compose.hook': 'pre_start' } },
      { Id: 'c1', State: 'running', Labels: { 'com.docker.compose.service': 'web' } },
    ]);
    mockGetContainer.mockImplementation((...args: unknown[]) => ({
      inspect: vi.fn().mockResolvedValue({
        Id: String(args[0]),
        State: { Status: args[0] === 'hook' ? 'exited' : 'running', ExitCode: 0 },
        Image: args[0] === 'hook' ? 'sha256:migrate' : 'sha256:oldimg',
      }),
    }));
    vi.spyOn(DatabaseService.prototype, 'getGlobalSettings').mockReturnValue({});

    const insert = vi.spyOn(DatabaseService.prototype, 'insertStackUpdateRecoveryGeneration').mockImplementation(() => undefined);
    await StackUpdateRecoveryService.getInstance().captureCandidate({ nodeId: 1, stackName: 'my-stack', createdBy: 'test' });
    const web = (JSON.parse(insert.mock.calls[0][0].services_json) as Array<{ serviceName: string; scale: number; replicas: Array<{ containerId: string }> }>)
      .find(({ serviceName }) => serviceName === 'web');
    expect(web).toMatchObject({ scale: 1, replicas: [{ containerId: 'c1' }] });

    // Nor for a container that keeps the restored stack from running.
    vi.useFakeTimers();
    const probe = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', JSON.stringify([{
      serviceName: 'web', scale: 1, hasBuild: false, declaredImageRef: 'nginx:latest',
      referenceKind: 'moving_tag', replicas: [capturedWebReplica],
    }]));
    await vi.advanceTimersByTimeAsync(3100);
    await expect(probe).resolves.toBe(true);
    vi.useRealTimers();
  });

  it('refuses capture when a service has mixed replica image IDs', async () => {
    mockListContainers.mockResolvedValue([
      { Id: 'c1', State: 'running', Labels: { 'com.docker.compose.service': 'web' } },
      { Id: 'c2', State: 'running', Labels: { 'com.docker.compose.service': 'web' } },
    ]);
    mockGetContainer.mockImplementation((...args: unknown[]) => ({
      inspect: vi.fn().mockResolvedValue({
        Id: String(args[0] ?? 'c1'),
        State: { Status: 'running', ExitCode: 0 },
        Image: args[0] === 'c1' ? 'sha256:aaa' : 'sha256:bbb',
      }),
    }));
    vi.spyOn(DatabaseService.prototype, 'getGlobalSettings').mockReturnValue({});

    await expect(
      StackUpdateRecoveryService.getInstance().captureCandidate({
        nodeId: 1,
        stackName: 'my-stack',
        createdBy: 'test',
      }),
    ).rejects.toMatchObject({ code: 'MIXED_REPLICA_IMAGES' });
    // Refuse must happen before hold tagging so mixed identity cannot leave Docker residue.
    expect(mockTag).not.toHaveBeenCalled();
  });

  it('getHeldImageIds fails closed when held-image listing throws', () => {
    vi.spyOn(DatabaseService.prototype, 'listHeldStackUpdateRecoveryImageIds')
      .mockImplementation(() => {
        throw new Error('Malformed stack recovery services_json while listing held images');
      });
    expect(StackUpdateRecoveryService.getInstance().getHeldImageIds(1)).toBeNull();
  });

  it('does not mark artifacts retired when tag removal fails', async () => {
    const row = {
      id: 'gen-3',
      node_id: 1,
      stack_name: 'my-stack',
      status: 'abandoned' as const,
      phase: 'captured' as const,
      is_current: 0,
      backup_slot_id: null,
      content_path: null,
      operation_kind: null,
      override_path: null,
      services_json: JSON.stringify([{
        serviceName: 'web', scale: 1, hasBuild: false, declaredImageRef: 'nginx:latest',
        referenceKind: 'moving_tag',
        replicas: [{ containerId: 'c1', imageId: 'sha256:abc', repoDigest: null, state: 'running', rollbackTag: 'sencho-rb/cccccccccccc/web:hold' }],
      }]),
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: Date.now() - 1,
      operation_lease_expires_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    };
    mockRemove.mockRejectedValueOnce(Object.assign(new Error('docker busy'), { statusCode: 500 }));
    const markRetired = vi.spyOn(DatabaseService.prototype, 'markStackUpdateRecoveryArtifactsRetired')
      .mockReturnValue(true);
    const ok = await StackUpdateRecoveryService.getInstance().retireGenerationArtifacts(row);
    expect(ok).toBe(false);
    expect(markRetired).not.toHaveBeenCalled();
  });
  it('uses legacy restore for UUID backup_slot_id when content_path is null (B1)', async () => {
    const legacyUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const { resolveComposeProjectContext, resolveComposeProjectContextForGeneration } =
      await import('../services/composeProjectContext');
    const restoreSpy = vi.fn().mockResolvedValue(undefined);
    vi.mocked(resolveComposeProjectContext).mockResolvedValue({
      validateForMutation: vi.fn().mockResolvedValue(undefined),
      backupFromContext: vi.fn().mockResolvedValue(legacyUuid),
      restoreFromContext: restoreSpy,
      nodeId: 1,
      stackName: 'my-stack',
      stackDir: '/test/compose/my-stack',
      backupSlotId: null,
      toComposeArgs: vi.fn(),
      resolveServiceImageMap: vi.fn(),
    } as never);
    vi.mocked(resolveComposeProjectContextForGeneration).mockClear();

    const row = {
      id: 'gen-legacy',
      node_id: 1,
      stack_name: 'my-stack',
      status: 'active' as const,
      phase: 'reconciling' as const,
      is_current: 1,
      backup_slot_id: legacyUuid,
      content_path: null,
      operation_kind: 'update' as const,
      override_path: '/test/compose/my-stack/.sencho-recovery-aaaaaaaaaaaa.yml',
      services_json: '[]',
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    };
    vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue(row);
    vi.spyOn(DatabaseService.prototype, 'updateStackUpdateRecoveryGeneration').mockImplementation(() => undefined);
    mockListContainers.mockResolvedValue([]);

    vi.useFakeTimers();
    const result = StackUpdateRecoveryService.getInstance().compensateWithCandidate(
      'gen-legacy',
      async () => undefined,
    ).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(3100);
    const answer = await result;
    vi.useRealTimers();

    // The point recorded nothing running: the restore completes, but no version came back.
    expect(answer).toMatchObject({ code: 'NO_PREVIOUS_VERSION' });
    expect(resolveComposeProjectContextForGeneration).not.toHaveBeenCalled();
    expect(resolveComposeProjectContext).toHaveBeenCalled();
    expect(restoreSpy).toHaveBeenCalled();
  });

  it('refuses compensation when held recovery images fail policy (B4)', async () => {
    const { enforcePolicyForCapturedImages } = await import('../services/PolicyEnforcement');
    vi.mocked(enforcePolicyForCapturedImages).mockResolvedValueOnce({
      ok: false,
      bypassed: false,
      violations: [{ imageRef: 'sha256:abc', reasons: ['critical'] }] as never,
      policy: { name: 'block-crit' } as never,
      evidence: { outcome: 'block', summary: 'scan failed', records: [], applications: [] } as never,
    });

    const genId = '11111111-1111-4111-8111-111111111111';
    const restoreSpy = vi.fn().mockResolvedValue({
      priorRecords: { appliedDeploySpec: null, lkgHint: null },
      invocation: { composeArgsPrefix: [], projectDirectory: null, projectName: 'my-stack', explicitComposeFiles: [] },
    });
    const { resolveComposeProjectContextForGeneration, resolveComposeProjectContext } =
      await import('../services/composeProjectContext');
    vi.mocked(resolveComposeProjectContextForGeneration).mockResolvedValue({
      validateForMutation: vi.fn().mockResolvedValue(undefined),
      backupFromContext: vi.fn().mockResolvedValue(genId),
      restoreFromContext: restoreSpy,
      nodeId: 1,
      stackName: 'my-stack',
      stackDir: '/test/compose/my-stack',
      backupSlotId: genId,
      toComposeArgs: vi.fn(),
      resolveServiceImageMap: vi.fn(),
    } as never);
    vi.mocked(resolveComposeProjectContext).mockResolvedValue({
      validateForMutation: vi.fn().mockResolvedValue(undefined),
      backupFromContext: vi.fn().mockResolvedValue(genId),
      restoreFromContext: restoreSpy,
      nodeId: 1,
      stackName: 'my-stack',
      stackDir: '/test/compose/my-stack',
      backupSlotId: null,
      toComposeArgs: vi.fn(),
      resolveServiceImageMap: vi.fn(),
    } as never);

    const row = {
      id: genId,
      node_id: 1,
      stack_name: 'my-stack',
      status: 'active' as const,
      phase: 'reconciling' as const,
      is_current: 1,
      backup_slot_id: genId,
      content_path: genId,
      operation_kind: 'update' as const,
      override_path: '/test/compose/my-stack/.sencho-recovery-bbbbbbbbbbbb.yml',
      services_json: JSON.stringify([{
        serviceName: 'web',
        scale: 1,
        hasBuild: false,
        declaredImageRef: 'nginx:latest',
        referenceKind: 'moving_tag',
        replicas: [{
          containerId: 'c1',
          imageId: 'sha256:abc',
          repoDigest: null,
          state: 'running',
          rollbackTag: 'sencho-rb/aaaaaaaaaaaa/web:hold',
        }],
      }]),
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    };
    vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue(row);
    const update = vi.spyOn(DatabaseService.prototype, 'updateStackUpdateRecoveryGeneration')
      .mockImplementation(() => undefined);
    mockAccess.mockResolvedValue(undefined);

    const onAllowed = vi.fn();
    await expect(
      StackUpdateRecoveryService.getInstance().compensateWithCandidate(
        genId,
        async () => undefined,
        { bypass: false, actor: 'admin', onAllowed },
      ),
    ).rejects.toMatchObject({
      code: 'ROLLBACK_PROHIBITED',
      // The gate answers before any file moves, so the refusal moved nothing, and
      // it carries the decision the block dialog renders.
      failureClass: 'pre_mutation',
      policy: { name: 'block-crit' },
      violations: [expect.objectContaining({ imageRef: 'sha256:abc' })],
      evidence: { outcome: 'block' },
    });
    expect(restoreSpy).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalledWith(genId, expect.objectContaining({ status: 'restored_current' }));
    // The caller's in-request callback must survive the options being rebuilt
    // here, or a rollback through a recovery generation loses its decision.
    expect(enforcePolicyForCapturedImages).toHaveBeenCalledWith(
      'my-stack',
      1,
      [expect.objectContaining({ ref: 'sha256:abc', platform: null })],
      expect.objectContaining({ actor: 'admin', onAllowed }),
    );
  });

  it('holds when the restore fails mid-write and its own revert does not land', async () => {
    const genId = '66666666-6666-4666-8666-666666666666';
    // The store could not put the live files back after a partial write, so
    // this is not a refusal that moved nothing; it has to hold.
    const restoreSpy = vi.fn().mockRejectedValue(
      Object.assign(new Error('write failed mid-restore'), { restoreRevertFailed: true }),
    );
    const { resolveComposeProjectContextForGeneration } = await import('../services/composeProjectContext');
    vi.mocked(resolveComposeProjectContextForGeneration).mockResolvedValue({
      validateForMutation: vi.fn().mockResolvedValue(undefined),
      backupFromContext: vi.fn().mockResolvedValue(genId),
      restoreFromContext: restoreSpy,
      nodeId: 1,
      stackName: 'my-stack',
      stackDir: '/test/compose/my-stack',
      backupSlotId: genId,
      toComposeArgs: vi.fn(),
      resolveServiceImageMap: vi.fn(),
    } as never);

    vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue({
      id: genId,
      node_id: 1,
      stack_name: 'my-stack',
      status: 'active',
      phase: 'reconciling',
      is_current: 1,
      backup_slot_id: genId,
      content_path: genId,
      operation_kind: 'update',
      override_path: '/test/compose/my-stack/.sencho-recovery-dddddddddddd.yml',
      services_json: RUNNING_WEB,
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    } as never);
    vi.spyOn(DatabaseService.prototype, 'updateStackUpdateRecoveryGeneration')
      .mockImplementation(() => undefined);
    mockAccess.mockResolvedValue(undefined);

    await expect(
      StackUpdateRecoveryService.getInstance().compensateWithCandidateOutcome(genId, async () => undefined),
    ).resolves.toEqual({ rolledBack: false, failureClass: 'post_mutation', reason: 'write failed mid-restore' });
    expect(restoreSpy).toHaveBeenCalled();
  });

  it('refuses compensation when services_json is malformed', async () => {
    const genId = '55555555-5555-4555-8555-555555555555';
    const restoreSpy = vi.fn().mockResolvedValue({
      priorRecords: { appliedDeploySpec: null, lkgHint: null },
      invocation: { composeArgsPrefix: [], projectDirectory: null, projectName: 'my-stack', explicitComposeFiles: [] },
    });
    const { resolveComposeProjectContextForGeneration } = await import('../services/composeProjectContext');
    vi.mocked(resolveComposeProjectContextForGeneration).mockResolvedValue({
      validateForMutation: vi.fn().mockResolvedValue(undefined),
      backupFromContext: vi.fn().mockResolvedValue(genId),
      restoreFromContext: restoreSpy,
      nodeId: 1,
      stackName: 'my-stack',
      stackDir: '/test/compose/my-stack',
      backupSlotId: genId,
      toComposeArgs: vi.fn(),
      resolveServiceImageMap: vi.fn(),
    } as never);

    vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue({
      id: genId,
      node_id: 1,
      stack_name: 'my-stack',
      status: 'active',
      phase: 'reconciling',
      is_current: 1,
      backup_slot_id: genId,
      content_path: genId,
      operation_kind: 'update',
      override_path: '/test/compose/my-stack/.sencho-recovery-cccccccccccc.yml',
      services_json: '{not-json',
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    } as never);
    mockAccess.mockResolvedValue(undefined);

    await expect(
      StackUpdateRecoveryService.getInstance().compensateWithCandidate(genId, async () => undefined),
    ).rejects.toMatchObject({ code: 'ROLLBACK_PROHIBITED' });
    expect(restoreSpy).not.toHaveBeenCalled();
  });

  it('refuses compensation when services_json is structurally empty objects', async () => {
    const genId = '66666666-6666-4666-8666-666666666666';
    const restoreSpy = vi.fn().mockResolvedValue({
      priorRecords: { appliedDeploySpec: null, lkgHint: null },
      invocation: { composeArgsPrefix: [], projectDirectory: null, projectName: 'my-stack', explicitComposeFiles: [] },
    });
    const { resolveComposeProjectContextForGeneration } = await import('../services/composeProjectContext');
    vi.mocked(resolveComposeProjectContextForGeneration).mockResolvedValue({
      validateForMutation: vi.fn().mockResolvedValue(undefined),
      backupFromContext: vi.fn().mockResolvedValue(genId),
      restoreFromContext: restoreSpy,
      nodeId: 1,
      stackName: 'my-stack',
      stackDir: '/test/compose/my-stack',
      backupSlotId: genId,
      toComposeArgs: vi.fn(),
      resolveServiceImageMap: vi.fn(),
    } as never);

    const { assessGenerationEligibility } = await import('../services/rollbackEligibility');
    vi.mocked(assessGenerationEligibility).mockResolvedValueOnce('eligible');

    vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue({
      id: genId,
      node_id: 1,
      stack_name: 'my-stack',
      status: 'active',
      phase: 'reconciling',
      is_current: 1,
      backup_slot_id: genId,
      content_path: genId,
      operation_kind: 'update',
      override_path: '/test/compose/my-stack/.sencho-recovery-dddddddddddd.yml',
      services_json: '[{}]',
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    } as never);
    mockAccess.mockResolvedValue(undefined);

    await expect(
      StackUpdateRecoveryService.getInstance().compensateWithCandidate(genId, async () => undefined),
    ).rejects.toMatchObject({ code: 'ROLLBACK_PROHIBITED' });
    expect(restoreSpy).not.toHaveBeenCalled();
  });


  it('restores captured Git appliedDeploySpec on compensate (B2)', async () => {
    const genId = '22222222-2222-4222-8222-222222222222';
    const priorSpec = { files: ['compose.yaml', 'docker-compose.override.yaml'], contextDir: 'app' };
    const restoreSpy = vi.fn().mockResolvedValue({
      priorRecords: {
        appliedDeploySpec: JSON.stringify(priorSpec),
        lkgHint: null,
        lastAppliedContentHash: 'hash-prior',
        manifestState: 'active',
        manifestGeneration: 'generations/prior',
      },
      git: {
        repoUrl: 'https://example.com/r.git',
        branch: 'main',
        commitSha: 'abc1234deadbeef',
        manifestVersion: 3,
      },
    });
    const { resolveComposeProjectContextForGeneration } = await import('../services/composeProjectContext');
    vi.mocked(resolveComposeProjectContextForGeneration).mockResolvedValue({
      validateForMutation: vi.fn().mockResolvedValue(undefined),
      backupFromContext: vi.fn().mockResolvedValue(genId),
      restoreFromContext: restoreSpy,
      nodeId: 1,
      stackName: 'my-stack',
      stackDir: '/test/compose/my-stack',
      backupSlotId: genId,
      toComposeArgs: vi.fn(),
      resolveServiceImageMap: vi.fn(),
    } as never);

    vi.spyOn(DatabaseService.prototype, 'getGitSource').mockReturnValue({
      stack_name: 'my-stack',
      applied_deploy_spec: { files: ['compose.yaml'], contextDir: null },
      last_applied_commit_sha: 'newsha',
      last_applied_content_hash: 'hash-new',
      manifest_version: 3,
      manifest_state: 'active',
      manifest_generation: 'generations/new',
    } as never);
    const setSpec = vi.spyOn(DatabaseService.prototype, 'setGitSourceAppliedSpec').mockImplementation(() => undefined);
    const markApplied = vi.spyOn(DatabaseService.prototype, 'markGitSourceApplied').mockImplementation(() => undefined);
    const setManifest = vi.spyOn(DatabaseService.prototype, 'setGitSourceManifestState').mockImplementation(() => undefined);

    const row = {
      id: genId,
      node_id: 1,
      stack_name: 'my-stack',
      status: 'active' as const,
      phase: 'reconciling' as const,
      is_current: 1,
      backup_slot_id: genId,
      content_path: genId,
      operation_kind: 'git_apply' as const,
      override_path: '/test/compose/my-stack/.sencho-recovery-bbbbbbbbbbbb.yml',
      services_json: '[]',
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    };
    vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue(row);
    vi.spyOn(DatabaseService.prototype, 'updateStackUpdateRecoveryGeneration').mockImplementation(() => undefined);
    mockAccess.mockResolvedValue(undefined);
    mockListContainers.mockResolvedValue([]);

    vi.useFakeTimers();
    const result = StackUpdateRecoveryService.getInstance().compensateWithCandidate(genId, async () => undefined)
      .catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(3100);
    const answer = await result;
    vi.useRealTimers();

    expect(answer).toMatchObject({ code: 'NO_PREVIOUS_VERSION' });
    expect(setSpec).toHaveBeenCalledWith('my-stack', priorSpec);
    expect(markApplied).toHaveBeenCalledWith('my-stack', 'abc1234deadbeef', 'hash-prior');
    expect(setManifest).toHaveBeenCalledWith('my-stack', 3, 'active', 'generations/prior');
  });


  it('clears null appliedDeploySpec on compensate', async () => {
    const genId = '33333333-3333-4333-8333-333333333333';
    const restoreSpy = vi.fn().mockResolvedValue({
      priorRecords: {
        appliedDeploySpec: null,
        lkgHint: null,
        lastAppliedContentHash: null,
        manifestState: null,
        manifestGeneration: null,
      },
      git: null,
    });
    const { resolveComposeProjectContextForGeneration } = await import('../services/composeProjectContext');
    vi.mocked(resolveComposeProjectContextForGeneration).mockResolvedValue({
      validateForMutation: vi.fn().mockResolvedValue(undefined),
      backupFromContext: vi.fn().mockResolvedValue(genId),
      restoreFromContext: restoreSpy,
      nodeId: 1,
      stackName: 'my-stack',
      stackDir: '/test/compose/my-stack',
      backupSlotId: genId,
      toComposeArgs: vi.fn(),
      resolveServiceImageMap: vi.fn(),
    } as never);

    vi.spyOn(DatabaseService.prototype, 'getGitSource').mockReturnValue({
      stack_name: 'my-stack',
      applied_deploy_spec: { files: ['compose.yaml'], contextDir: null },
      last_applied_commit_sha: 'newsha',
      last_applied_content_hash: 'hash-new',
      manifest_version: null,
      manifest_state: null,
      manifest_generation: null,
    } as never);
    const setSpec = vi.spyOn(DatabaseService.prototype, 'setGitSourceAppliedSpec').mockImplementation(() => undefined);

    const row = {
      id: genId,
      node_id: 1,
      stack_name: 'my-stack',
      status: 'active' as const,
      phase: 'reconciling' as const,
      is_current: 1,
      backup_slot_id: genId,
      content_path: genId,
      operation_kind: 'git_apply' as const,
      override_path: '/test/compose/my-stack/.sencho-recovery-bbbbbbbbbbbb.yml',
      services_json: '[]',
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    };
    vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue(row);
    vi.spyOn(DatabaseService.prototype, 'updateStackUpdateRecoveryGeneration').mockImplementation(() => undefined);
    mockAccess.mockResolvedValue(undefined);
    mockListContainers.mockResolvedValue([]);

    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    vi.mocked(RollbackGenerationStore.commitRestoreTransaction).mockClear();

    vi.useFakeTimers();
    const result = StackUpdateRecoveryService.getInstance().compensateWithCandidate(genId, async () => undefined)
      .catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(3100);
    const answer = await result;
    vi.useRealTimers();

    expect(answer).toMatchObject({ code: 'NO_PREVIOUS_VERSION' });
    expect(setSpec).toHaveBeenCalledWith('my-stack', null);
    expect(RollbackGenerationStore.commitRestoreTransaction).toHaveBeenCalled();
  });

  it('does not commit Git state or the restore transaction when probe fails after generation restore', async () => {
    const genId = '44444444-4444-4444-8444-444444444444';
    const restoreSpy = vi.fn().mockResolvedValue({
      priorRecords: { appliedDeploySpec: null, lkgHint: null, lastAppliedContentHash: null, manifestState: null, manifestGeneration: null },
      git: null,
    });
    const { resolveComposeProjectContextForGeneration } = await import('../services/composeProjectContext');
    vi.mocked(resolveComposeProjectContextForGeneration).mockResolvedValue({
      validateForMutation: vi.fn().mockResolvedValue(undefined),
      backupFromContext: vi.fn().mockResolvedValue(genId),
      restoreFromContext: restoreSpy,
      nodeId: 1,
      stackName: 'my-stack',
      stackDir: '/test/compose/my-stack',
      backupSlotId: genId,
      toComposeArgs: vi.fn(),
      resolveServiceImageMap: vi.fn(),
    } as never);

    const servicesJson = JSON.stringify([{
      serviceName: 'web',
      scale: 1,
      hasBuild: false,
      declaredImageRef: 'nginx:latest',
      referenceKind: 'moving_tag',
      replicas: [{ containerId: 'c1', imageId: 'sha256:abc', repoDigest: null, state: 'running', rollbackTag: 'sencho-rb/x/web:hold' }],
    }]);
    const row = {
      id: genId,
      node_id: 1,
      stack_name: 'my-stack',
      status: 'active' as const,
      phase: 'reconciling' as const,
      is_current: 1,
      backup_slot_id: genId,
      content_path: genId,
      operation_kind: 'update' as const,
      override_path: '/test/compose/my-stack/.sencho-recovery-bbbbbbbbbbbb.yml',
      services_json: servicesJson,
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    };
    vi.spyOn(DatabaseService.prototype, 'getGitSource').mockReturnValue({
      stack_name: 'my-stack',
      applied_deploy_spec: { files: ['compose.yaml'], contextDir: null },
      last_applied_commit_sha: 'newsha',
      last_applied_content_hash: 'hash-new',
      manifest_version: 3,
      manifest_state: 'active',
      manifest_generation: 'generations/new',
    } as never);
    const setSpec = vi.spyOn(DatabaseService.prototype, 'setGitSourceAppliedSpec').mockImplementation(() => undefined);
    const updateGen = vi.spyOn(DatabaseService.prototype, 'updateStackUpdateRecoveryGeneration')
      .mockImplementation(() => undefined);
    vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue(row);
    mockAccess.mockResolvedValue(undefined);
    mockListContainers.mockResolvedValue([{ Id: 'c1', State: 'exited', Labels: { 'com.docker.compose.service': 'web' } }]);
    mockInspectContainer.mockResolvedValue({ State: { ExitCode: 1 } });

    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    vi.mocked(RollbackGenerationStore.commitRestoreTransaction).mockClear();
    vi.mocked(RollbackGenerationStore.restoreCapturedGitManifest).mockClear();
    vi.mocked(RollbackGenerationStore.reconcileInterruptedRestore).mockClear();

    vi.useFakeTimers();
    const result = StackUpdateRecoveryService.getInstance().compensateWithCandidate(genId, async () => undefined)
      .then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3100);
    const error = await result;
    vi.useRealTimers();

    expect(error).toMatchObject({ code: 'RECOVERY_PROBE_FAILED' });
    expect(restoreSpy).toHaveBeenCalled();
    expect(setSpec).not.toHaveBeenCalled();
    expect(RollbackGenerationStore.commitRestoreTransaction).not.toHaveBeenCalled();
    expect(RollbackGenerationStore.restoreCapturedGitManifest).not.toHaveBeenCalled();
    expect(RollbackGenerationStore.reconcileInterruptedRestore).toHaveBeenCalledWith(1, 'my-stack', genId, expect.anything());
    expect(updateGen).toHaveBeenCalledWith(genId, expect.objectContaining({ status: 'recovery_required' }));
  });

  it('fails closed when interrupted restore reconcile leaves a pending intent', async () => {
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    vi.mocked(RollbackGenerationStore.reconcileInterruptedRestore).mockResolvedValueOnce(false);
    vi.mocked(RollbackGenerationStore.hasPendingRestoreIntent).mockResolvedValueOnce(true);

    vi.spyOn(DatabaseService.prototype, 'getNodes').mockReturnValue([
      { id: 1, name: 'local', type: 'local' } as never,
    ]);
    vi.spyOn(DatabaseService.prototype, 'listStackUpdateRecoveryGenerationsForNode').mockReturnValue([
      {
        id: 'gen-intent',
        node_id: 1,
        stack_name: 'my-stack',
        status: 'recovery_required',
        phase: 'reconciling',
        is_current: 1,
        backup_slot_id: 'gen-intent',
        content_path: 'gen-intent',
        operation_kind: 'update',
        override_path: null,
        services_json: '[]',
        health_gate_id: null,
        gate_retain_until: null,
        artifact_expires_at: null,
        operation_lease_expires_at: null,
        created_at: Date.now(),
        updated_at: Date.now(),
        created_by: null,
        artifacts_retired: 0,
        released_at: null,
        released_by: null,
      },
    ] as never);
    vi.spyOn(DatabaseService.prototype, 'updateStackUpdateRecoveryGeneration')
      .mockImplementation(() => undefined);

    await expect(
      StackUpdateRecoveryService.getInstance().reconcileInterruptedRestoresAtStartup(),
    ).rejects.toThrow(/Unresolved interrupted restore intent/);
  });

  describe('the alert about a leftover restore that kept a file', () => {
    const KEPT = 'rollback-kept/20260114T093012Z-undone/data/app.db';
    const LATER = 'rollback-kept/20260114T093012Z-undone/data/later.db';

    /**
     * The alerts after one sweep for each entry of `undos`, which says what is kept after
     * that try, whether it finishes, whether it is the first of a new Sencho process,
     * whether the Rollback button makes that try, and whether the database cannot be written.
     */
    async function sweeps(id: string, undos: Array<{ keeps: string[]; finishes: boolean; isRestart?: boolean; isRollback?: boolean; isDatabaseFull?: boolean; during?: () => void }>, canSave = true): Promise<string[]> {
      const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
      const { NotificationService } = await import('../services/NotificationService');
      const alert = vi.spyOn(NotificationService.prototype, 'dispatchAlert').mockResolvedValue({ persisted: true });
      vi.spyOn(DatabaseService.prototype, 'getNodes').mockReturnValue([{ id: 1, name: 'local', type: 'local' } as never]);
      vi.spyOn(DatabaseService.prototype, 'listStaleStackUpdateRecoveryCandidates').mockReturnValue([]);
      vi.spyOn(DatabaseService.prototype, 'listStackUpdateRecoveryGenerationsForNode').mockReturnValue([
        { id, node_id: 1, stack_name: 'my-stack', content_path: id, status: 'active' },
      ] as never);
      const update = vi.spyOn(DatabaseService.prototype, 'updateStackUpdateRecoveryGeneration');
      let saved: readonly KeptEntry[] = [];
      let isOpen = true;
      vi.mocked(RollbackGenerationStore.toldKeptFiles).mockImplementation(async () => (isOpen ? [...saved] : []));
      vi.mocked(RollbackGenerationStore.recordToldKeptFiles).mockImplementation(async (_node, _stack, _path, told) => { if (canSave) saved = told; });
      for (const { keeps, finishes, isRestart = false, isRollback = false, isDatabaseFull = false, during } of undos) {
        if (isRestart) StackUpdateRecoveryService.resetForTests();
        vi.mocked(RollbackGenerationStore.reconcileInterruptedRestore).mockImplementationOnce(async (_node, _stack, _path, options) => {
          if (!isOpen) return false;
          during?.();
          for (const file of keeps) options?.onKept?.(keptEntryInStack('my-stack', file));
          if (!finishes) throw new Error('disk full');
          saved = [];
          isOpen = false;
          return true;
        });
        update.mockImplementation(() => { if (isDatabaseFull) throw new Error('database or disk is full'); });
        if (isDatabaseFull) alert.mockResolvedValueOnce({ persisted: false });
        const service = StackUpdateRecoveryService.getInstance();
        await (isRollback ? service.compensateWithCandidate(id, async () => undefined) : service.reconcileInterruptedRestoresAtStartup()).catch(() => undefined);
      }
      return alert.mock.calls.map(([, , message]) => message);
    }

    it('says that the rollback was undone, and that containers may still write to the file', async () => {
      const messages = await sweeps('gen-whole', [{ keeps: [KEPT], finishes: true }]);

      expect(messages).toEqual([expect.stringContaining('Sencho undid a rollback of my-stack that had not finished.')]);
      expect(messages[0]).toContain(`"${KEPT}"`);
      expect(messages[0]).toContain('may still be writing to the kept files, so do not delete them');
    });

    it('does not say so when the undo stopped part way, and tells it once', async () => {
      const messages = await sweeps('gen-part', [{ keeps: [KEPT], finishes: false }, { keeps: [KEPT], finishes: false }]);

      expect(messages).toEqual([expect.stringContaining('Sencho could not undo all of a rollback of my-stack that had not finished.')]);
      expect(messages[0]).toContain(`"${KEPT}"`);
      expect(messages[0]).not.toContain('Sencho undid a rollback');
      expect(messages[0]).toContain('Sencho has not finished undoing the rollback.');
      expect(messages[0].endsWith('An edit to the stack files before that can be lost.')).toBe(true);
    });

    it('tells it once also when it cannot save that', async () => {
      expect(await sweeps('gen-full', [{ keeps: [KEPT], finishes: false }, { keeps: [KEPT], finishes: false }], false)).toHaveLength(1);
    });

    it('says that the undo is done when a later try finishes it and keeps nothing new, and then no more', async () => {
      const messages = await sweeps('gen-later', [
        { keeps: [KEPT], finishes: false }, { keeps: [], finishes: false }, { keeps: [], finishes: true }, { keeps: [], finishes: true },
      ]);

      expect(messages).toEqual([expect.stringContaining('could not undo all'), expect.stringContaining('Sencho undid a rollback of my-stack')]);
      expect(messages[1]).toContain(`"${KEPT}"`);
      expect(messages[1]).not.toContain('has not finished undoing');
      expect(messages[1]).not.toContain('can be lost');
    });

    it('does not repeat after a restart of Sencho what the try before it told, but says when the undo is done', async () => {
      const messages = await sweeps('gen-restarted', [
        { keeps: [KEPT], finishes: false }, { keeps: [KEPT], finishes: false, isRestart: true }, { keeps: [KEPT], finishes: true, isRestart: true },
      ]);

      expect(messages).toEqual([expect.stringContaining('could not undo all'), expect.stringContaining('Sencho undid a rollback of my-stack')]);
      expect(messages[1]).toContain(`"${KEPT}"`);
    });

    it('names a file that only a later failing try kept', async () => {
      const messages = await sweeps('gen-more', [{ keeps: [KEPT], finishes: false }, { keeps: [LATER], finishes: false }]);

      expect(messages).toHaveLength(2);
      expect(messages[1]).toContain('could not undo all');
      expect(messages[1]).toContain(`"${KEPT}", "${LATER}"`);
    });

    it('says nothing more when a rollback has finished the undo, which names the files itself', async () => {
      vi.spyOn(DatabaseService.prototype, 'getStackUpdateRecoveryGeneration').mockReturnValue(
        { id: 'gen-button', node_id: 1, stack_name: 'my-stack', content_path: 'gen-button', status: 'active', services_json: '[]' } as never,
      );
      const messages = await sweeps('gen-button', [
        { keeps: [KEPT], finishes: false }, { keeps: [KEPT], finishes: true, isRollback: true }, { keeps: [], finishes: true },
      ]);

      expect(messages).toEqual([expect.stringContaining('could not undo all')]);
    });

    it('says at the next sweep that the undo is done, with every file, when neither that nor the status could be saved', async () => {
      const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const messages = await sweeps('gen-db-full', [
        { keeps: [KEPT, LATER], finishes: true, isDatabaseFull: true }, { keeps: [], finishes: true }, { keeps: [], finishes: true },
      ]);

      // The first one was lost.
      expect(messages).toHaveLength(2);
      expect(messages[1]).toContain('Sencho undid a rollback of my-stack');
      expect(messages[1]).toContain(`"${KEPT}", "${LATER}"`);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Files kept'), 'my-stack', JSON.stringify([KEPT, LATER]));
    });

    it('names a new file also when one that was told goes away during the same try, so that there are as many as before', async () => {
      const isDeleted = { value: false };
      const lookUp = mockKeptFilesNow.getMockImplementation()!;
      mockKeptFilesNow.mockImplementation(async (entries) => (
        (await lookUp(entries)).filter(({ path }) => !(isDeleted.value && path === KEPT))
      ));
      try {
        const store = (await import('../services/RollbackGenerationStore')).RollbackGenerationStore;
        const messages = await sweeps('gen-equal', [
          { keeps: [KEPT], finishes: false },
          { keeps: [LATER], finishes: false, during: () => { isDeleted.value = true; } },
        ]);
        expect(messages).toHaveLength(2);
        expect(messages[1]).toContain(`"${LATER}"`);
        expect(messages[1]).not.toContain(KEPT);
        expect(vi.mocked(store.recordToldKeptFiles).mock.calls.at(-1)?.[3]).toEqual([keptEntryInStack('my-stack', LATER)]);
      } finally {
        mockKeptFilesNow.mockImplementation(lookUp);
      }
    });

    it('sends nothing when the undo is done and no file is left to name', async () => {
      mockKeptFilesNow.mockImplementationOnce(async () => []).mockImplementationOnce(async () => []);
      expect(await sweeps('gen-none', [{ keeps: [KEPT], finishes: true }])).toEqual([]);
    });

    it('names a new file that got the name of one the user had deleted', async () => {
      const entry = keptEntryInStack('my-stack', KEPT);
      // Before and after the first try, and before the second, which finds that the file is gone.
      mockKeptFilesNow.mockImplementationOnce(async () => [])
        .mockImplementationOnce(async () => [{ entry, path: KEPT }])
        .mockImplementationOnce(async () => []);

      expect(await sweeps('gen-reused', [{ keeps: [KEPT], finishes: false }, { keeps: [KEPT], finishes: false }])).toHaveLength(2);
    });
  });

  it('leaves a restore this process is still driving to its own transaction', async () => {
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    vi.mocked(RollbackGenerationStore.reconcileInterruptedRestore).mockClear();
    vi.mocked(RollbackGenerationStore.isRestoreInFlight).mockReturnValueOnce(true);
    vi.spyOn(DatabaseService.prototype, 'getNodes').mockReturnValue([
      { id: 1, name: 'local', type: 'local' } as never,
    ]);
    vi.spyOn(DatabaseService.prototype, 'listStackUpdateRecoveryGenerationsForNode').mockReturnValue([
      { id: 'gen-live', node_id: 1, stack_name: 'my-stack', content_path: 'gen-live' },
    ] as never);

    await StackUpdateRecoveryService.getInstance().reconcileInterruptedRestoresAtStartup();

    expect(RollbackGenerationStore.isRestoreInFlight).toHaveBeenCalledWith(1, 'my-stack', 'gen-live');
    expect(RollbackGenerationStore.reconcileInterruptedRestore).not.toHaveBeenCalled();
  });

  it('blocks capture while a restore intent remains pending', async () => {
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    vi.mocked(RollbackGenerationStore.hasPendingRestoreIntent).mockResolvedValueOnce(true);
    vi.spyOn(DatabaseService.prototype, 'listStackUpdateRecoveryGenerationsForNode').mockReturnValue([
      {
        id: 'gen-block',
        node_id: 1,
        stack_name: 'my-stack',
        content_path: 'gen-block',
      },
    ] as never);

    await expect(
      StackUpdateRecoveryService.getInstance().captureCandidate({
        nodeId: 1,
        stackName: 'my-stack',
        createdBy: null,
        operationKind: 'update',
      }),
    ).rejects.toThrow(/interrupted restore/);
  });

  it('excludes Compose one-off containers from replica capture and mixed-image checks', async () => {
    mockListContainers.mockResolvedValue([
      { Id: 'c1', State: 'running', Labels: { 'com.docker.compose.service': 'web' } },
      {
        Id: 'c-run',
        State: 'running',
        Labels: { 'com.docker.compose.service': 'web', 'com.docker.compose.oneoff': 'True' },
      },
      {
        Id: 'c-stop',
        State: 'exited',
        Labels: { 'com.docker.compose.service': 'web', 'com.docker.compose.oneoff': 'True' },
      },
    ]);
    mockGetContainer.mockImplementation((...args: unknown[]) => ({
      inspect: vi.fn().mockResolvedValue({
        Id: String(args[0] ?? 'c1'),
        State: { Status: args[0] === 'c-stop' ? 'exited' : 'running', ExitCode: 0 },
        Image: args[0] === 'c1' ? 'sha256:abc' : 'sha256:oneoff',
      }),
    }));
    const spyInsert = vi.spyOn(DatabaseService.prototype, 'insertStackUpdateRecoveryGeneration')
      .mockImplementation(() => undefined);
    vi.spyOn(DatabaseService.prototype, 'getGlobalSettings').mockReturnValue({});

    await StackUpdateRecoveryService.getInstance().captureCandidate({
      nodeId: 1,
      stackName: 'my-stack',
      createdBy: 'test',
    });

    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    expect(RollbackGenerationStore.attachImages).toHaveBeenCalledWith(
      1,
      'my-stack',
      '11111111-1111-4111-8111-111111111111',
      [
        expect.objectContaining({
          serviceName: 'web',
          imageId: 'sha256:abc',
          repoDigest: 'nginx@sha256:digest',
          platform: 'linux/amd64',
          declaredImageRef: 'nginx:latest',
        }),
      ],
    );
    const inserted = spyInsert.mock.calls[0]?.[0] as { services_json: string };
    const services = JSON.parse(inserted.services_json) as Array<{
      scale: number;
      replicas: Array<{ containerId: string }>;
    }>;
    expect(services[0].scale).toBe(1);
    expect(services[0].replicas.map((r) => r.containerId)).toEqual(['c1']);
  });

  it('probeRecoveredStack ignores running and stopped one-off containers', async () => {
    const servicesJson = JSON.stringify([{
      serviceName: 'web',
      scale: 1,
      hasBuild: false,
      declaredImageRef: 'nginx:latest',
      referenceKind: 'moving_tag',
      replicas: [{
        containerId: 'c1',
        imageId: 'sha256:abc',
        repoDigest: null,
        state: 'running',
        rollbackTag: 'sencho-rb/x/web:hold',
      }],
    }]);
    mockListContainers.mockResolvedValue([
      { Id: 'c1', State: 'running', Labels: { 'com.docker.compose.service': 'web' } },
      {
        Id: 'c-run',
        State: 'running',
        Labels: { 'com.docker.compose.service': 'web', 'com.docker.compose.oneoff': 'True' },
      },
      {
        Id: 'c-stop',
        State: 'exited',
        Labels: { 'com.docker.compose.service': 'web', 'com.docker.compose.oneoff': 'True' },
      },
    ]);
    mockGetContainer.mockImplementation((...args: unknown[]) => ({
      inspect: vi.fn().mockResolvedValue({
        Image: args[0] === 'c1' ? 'sha256:abc' : 'sha256:oneoff',
        State: { Status: args[0] === 'c-stop' ? 'exited' : 'running' },
      }),
    }));
    vi.useFakeTimers();
    const promise = StackUpdateRecoveryService.getInstance().probeRecoveredStack(1, 'my-stack', servicesJson);
    await vi.advanceTimersByTimeAsync(3100);
    await expect(promise).resolves.toBe(true);
    vi.useRealTimers();
  });

  it('captureCurrentBackup hands off a candidate to immediate_verified', async () => {
    const svc = StackUpdateRecoveryService.getInstance();
    const genId = '55555555-5555-4555-8555-555555555555';
    const row = { id: genId, node_id: 1, stack_name: 'my-stack' };
    vi.spyOn(svc, 'getCurrent').mockReturnValue(undefined);
    vi.spyOn(svc, 'captureCandidate').mockResolvedValue(row as never);
    vi.spyOn(svc, 'markAcquired').mockReturnValue(true);
    vi.spyOn(svc, 'handoff').mockReturnValue(true);
    vi.spyOn(svc, 'markReconciling').mockReturnValue(true);
    vi.spyOn(svc, 'markImmediateVerified').mockReturnValue(true);
    vi.spyOn(svc, 'get').mockReturnValue({
      ...row,
      status: 'active',
      phase: 'immediate_verified',
      is_current: 1,
    } as never);

    const result = await svc.captureCurrentBackup({
      nodeId: 1,
      stackName: 'my-stack',
      createdBy: 'admin',
    });

    expect(svc.captureCandidate).toHaveBeenCalledWith({
      nodeId: 1,
      stackName: 'my-stack',
      createdBy: 'admin',
      operationKind: 'manual_backup',
    });
    expect(svc.handoff).toHaveBeenCalledWith(genId, 1, 'my-stack');
    expect(result.phase).toBe('immediate_verified');
  });

  it('captureCurrentBackup abandons the candidate when handoff fails', async () => {
    const svc = StackUpdateRecoveryService.getInstance();
    const genId = '66666666-6666-4666-8666-666666666666';
    const row = { id: genId, node_id: 1, stack_name: 'my-stack' };
    vi.spyOn(svc, 'getCurrent').mockReturnValue(undefined);
    vi.spyOn(svc, 'captureCandidate').mockResolvedValue(row as never);
    vi.spyOn(svc, 'markAcquired').mockReturnValue(true);
    vi.spyOn(svc, 'handoff').mockReturnValue(false);
    const abandon = vi.spyOn(svc, 'abandon').mockResolvedValue(true);

    await expect(
      svc.captureCurrentBackup({ nodeId: 1, stackName: 'my-stack', createdBy: 'admin' }),
    ).rejects.toThrow(/hand off/);
    expect(abandon).toHaveBeenCalledWith(genId);
  });

  it('captureCurrentBackup does not abandon after a successful handoff', async () => {
    const svc = StackUpdateRecoveryService.getInstance();
    const genId = '77777777-7777-4777-8777-777777777777';
    const row = { id: genId, node_id: 1, stack_name: 'my-stack' };
    vi.spyOn(svc, 'getCurrent').mockReturnValue(undefined);
    vi.spyOn(svc, 'captureCandidate').mockResolvedValue(row as never);
    vi.spyOn(svc, 'markAcquired').mockReturnValue(true);
    vi.spyOn(svc, 'handoff').mockReturnValue(true);
    vi.spyOn(svc, 'markReconciling').mockReturnValue(true);
    vi.spyOn(svc, 'markImmediateVerified').mockReturnValue(false);
    vi.spyOn(svc, 'get').mockReturnValue({
      ...row,
      status: 'active',
      phase: 'reconciling',
      is_current: 1,
    } as never);
    const abandon = vi.spyOn(svc, 'abandon').mockResolvedValue(true);

    const result = await svc.captureCurrentBackup({
      nodeId: 1,
      stackName: 'my-stack',
      createdBy: 'admin',
    });
    expect(abandon).not.toHaveBeenCalled();
    expect(result.is_current).toBe(1);
  });

  it('captureCurrentBackup refuses to replace a generation while a health gate is observing', async () => {
    const svc = StackUpdateRecoveryService.getInstance();
    vi.spyOn(svc, 'getCurrent').mockReturnValue({
      id: 'cur',
      node_id: 1,
      stack_name: 'my-stack',
      health_gate_id: 'gate-1',
    } as never);
    vi.spyOn(DatabaseService.prototype, 'getHealthGateRun').mockReturnValue({ status: 'observing' } as never);
    const capture = vi.spyOn(svc, 'captureCandidate');

    await expect(
      svc.captureCurrentBackup({ nodeId: 1, stackName: 'my-stack', createdBy: 'admin' }),
    ).rejects.toMatchObject({ code: 'HEALTH_GATE_OBSERVING' });
    expect(capture).not.toHaveBeenCalled();
  });
});
