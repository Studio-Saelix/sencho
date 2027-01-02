/**
 * Integration tests verifying that deploy_failure notifications are dispatched
 * when stack action routes encounter errors.
 *
 * Covers: deploy, down, restart, stop, update
 *
 * ComposeService and DockerController are mocked so no real Docker daemon is
 * required. NotificationService.dispatchAlert is spied on to assert dispatch.
 */
import { describe, it, expect, beforeAll, afterAll, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { ComposeRollbackError } from '../services/ComposeService';
import * as policyGate from '../helpers/policyGate';
import { keptFilesNote } from '../helpers/keptFilesNote';
import type { StackUpdateRecoveryGenerationRow } from '../services/DatabaseService';

// ── Hoisted mocks (must come before importing the app) ──────────────────────

const {
  mockDeployStack,
  mockRunCommand,
  mockRunDown,
  mockUpdateStack,
  mockGetContainersByStack,
  mockRestartContainer,
  mockStopContainer,
  mockListContainers,
  mockIsTrivyAvailable,
  mockGetImageDigest,
  mockRunScanAndPersist,
  mockGetBackupInfo,
  mockRestoreStackFiles,
  mockSnapshotStackFiles,
} = vi.hoisted(() => ({
  mockDeployStack: vi.fn(),
  mockRunCommand: vi.fn(),
  mockRunDown: vi.fn(),
  mockUpdateStack: vi.fn(),
  mockGetContainersByStack: vi.fn(),
  mockRestartContainer: vi.fn(),
  mockStopContainer: vi.fn(),
  mockListContainers: vi.fn(),
  mockIsTrivyAvailable: vi.fn(),
  mockGetImageDigest: vi.fn(),
  mockRunScanAndPersist: vi.fn(),
  mockGetBackupInfo: vi.fn(),
  mockRestoreStackFiles: vi.fn(),
  mockSnapshotStackFiles: vi.fn(),
}));

vi.mock('../services/ComposeService', async () => {
  const actual = await vi.importActual<typeof import('../services/ComposeService')>(
    '../services/ComposeService',
  );
  return {
    ...actual,
    ComposeService: {
      ...actual.ComposeService,
      getInstance: () => ({
        evaluateDockerEndpoint: async () => null,
        renderConfig: async () => ({
          rendered: JSON.stringify({ services: { web: { image: 'nginx:1' } } }),
          stderr: '', code: 0, timedOut: false,
        }),
        deployStack: mockDeployStack,
        runCommand: mockRunCommand,
        runDown: mockRunDown,
        updateStack: mockUpdateStack,
      }),
    },
  };
});

// The policy module holds the ComposeService class from its own import, so
// a getInstance mock is not visible to it; these suites are about the code
// around the policy, which has its own tests.
vi.mock('../services/updatePolicy', () => import('./__helpers__/allowingUpdatePolicy').then(m => m.allowingUpdatePolicyModule()));

vi.mock('../services/DockerController', async () => {
  const actual = await vi.importActual<typeof import('../services/DockerController')>(
    '../services/DockerController',
  );
  return {
    ...actual,
    default: {
      ...actual.default,
      getInstance: () => ({
        getContainersByStack: mockGetContainersByStack,
        restartContainer: mockRestartContainer,
        stopContainer: mockStopContainer,
        assertNoDockerEndpointContainers: vi.fn().mockResolvedValue(undefined),
        getDocker: () => ({
          listContainers: mockListContainers,
        }),
      }),
    },
  };
});

vi.mock('../services/TrivyService', async () => {
  const actual = await vi.importActual<typeof import('../services/TrivyService')>(
    '../services/TrivyService',
  );
  return {
    ...actual,
    default: {
      ...actual.default,
      getInstance: () => ({
        isTrivyAvailable: mockIsTrivyAvailable,
        getImageDigest: mockGetImageDigest,
        getImagePlatform: async () => null,
        runScanAndPersist: mockRunScanAndPersist,
      }),
    },
  };
});

vi.mock('../services/FileSystemService', () => ({
  FileSystemService: {
    getInstance: () => ({
      getStacks: vi.fn().mockResolvedValue([]),
      getBaseDir: () => '/tmp/compose',
      refuseIfComposeFenced: vi.fn().mockResolvedValue(undefined),
      admitStackFileWork: vi.fn().mockResolvedValue({ recheck: () => null, release: () => undefined }),
      readComposeFile: vi.fn().mockResolvedValue(''),
      hasComposeFile: vi.fn().mockResolvedValue(true),
      getBackupInfo: mockGetBackupInfo,
      restoreStackFiles: mockRestoreStackFiles,
      snapshotStackFiles: mockSnapshotStackFiles,
      keepReplacedMounts: async () => ({ root: '/tmp/compose', files: new Map(), unchanged: new Set() }),
      keptFilesNow: async () => [],
    }),
  },
}));

// ── Setup ───────────────────────────────────────────────────────────────────

let tmpDir: string;
let app: import('express').Express;
let authCookie: string;
let dispatchAlertSpy: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  authCookie = await loginAsTestAdmin(app);

  const { NotificationService } = await import('../services/NotificationService');
  dispatchAlertSpy = vi
    .spyOn(NotificationService.getInstance(), 'dispatchAlert')
    .mockResolvedValue({ persisted: true });
});

afterAll(() => {
  vi.restoreAllMocks();
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  mockDeployStack.mockReset().mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
  mockRunCommand.mockReset();
  mockRunDown.mockReset();
  mockUpdateStack.mockReset().mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
  mockGetContainersByStack.mockReset();
  mockRestartContainer.mockReset();
  mockStopContainer.mockReset();
  mockListContainers.mockReset();
  mockIsTrivyAvailable.mockReset();
  mockGetImageDigest.mockReset();
  mockRunScanAndPersist.mockReset();
  mockIsTrivyAvailable.mockReturnValue(true);
  mockListContainers.mockResolvedValue([{ Image: 'nginx:latest' }]);
  mockGetImageDigest.mockResolvedValue(null);
  mockRunScanAndPersist.mockResolvedValue({
    critical_count: 0,
    high_count: 0,
  });
  mockGetBackupInfo.mockReset();
  mockRestoreStackFiles.mockReset();
  mockSnapshotStackFiles.mockReset();
  mockGetBackupInfo.mockResolvedValue({ exists: true, timestamp: 1 });
  mockRestoreStackFiles.mockResolvedValue(undefined);
  mockSnapshotStackFiles.mockResolvedValue({ adoptKept: () => undefined, recordRestored: async () => {}, revert: async () => {} });
  dispatchAlertSpy.mockClear();
});

// ── Tests ───────────────────────────────────────────────────────────────────

describe('deploy_failure notification on /deploy error', () => {
  it('dispatches deploy_failure alert with correct stackName when deployStack throws', async () => {
    mockDeployStack.mockRejectedValue(new Error('image pull failed'));

    const res = await request(app)
      .post('/api/stacks/myapp/deploy')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);

    await new Promise(resolve => setImmediate(resolve));

    expect(dispatchAlertSpy).toHaveBeenCalledWith(
      'error',
      'deploy_failure',
      expect.stringContaining('image pull failed'),
      expect.objectContaining({ stackName: 'myapp', actor: 'testadmin' }),
    );
  });

  it('includes the error message in the dispatched alert', async () => {
    mockDeployStack.mockRejectedValue(new Error('network timeout'));

    await request(app)
      .post('/api/stacks/webapp/deploy')
      .set('Cookie', authCookie);

    await new Promise(resolve => setImmediate(resolve));

    const call = dispatchAlertSpy.mock.calls[0];
    expect(call[0]).toBe('error');
    expect(call[1]).toBe('deploy_failure');
    expect(call[2]).toContain('network timeout');
    expect(call[3]).toEqual({ stackName: 'webapp', actor: 'testadmin' });
  });

  it('returns rolledBack=true only when compose rollback completed', async () => {
    mockDeployStack.mockRejectedValue(
      new ComposeRollbackError(new Error('image pull failed'), true, true),
    );

    const res = await request(app)
      .post('/api/stacks/myapp/deploy')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ rolledBack: true });
  });

  it('returns rolledBack=false when compose rollback failed', async () => {
    mockDeployStack.mockRejectedValue(
      new ComposeRollbackError(new Error('image pull failed'), true, false),
    );

    const res = await request(app)
      .post('/api/stacks/myapp/deploy')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ rolledBack: false });
  });

  it('uses trusted proxy tier headers for remote atomic deploys', async () => {
    mockDeployStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    const token = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });

    const res = await request(app)
      .post('/api/stacks/myapp/deploy')
      .set('Authorization', `Bearer ${token}`)
      .set('x-sencho-tier', 'paid');

    expect(res.status).toBe(200);
    expect(mockDeployStack.mock.calls[0][2]).toBe(true);
  });
});

describe('health gate begin call sites', () => {
  let beginSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    const { HealthGateService } = await import('../services/HealthGateService');
    beginSpy = vi.spyOn(HealthGateService.getInstance(), 'beginStack').mockReturnValue('gate-123') as ReturnType<typeof vi.spyOn>;
  });

  afterEach(() => {
    beginSpy.mockRestore();
  });

  it('begins a gate after a manual deploy and returns its id', async () => {
    mockDeployStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    const res = await request(app)
      .post('/api/stacks/myapp/deploy')
      .set('Cookie', authCookie)
      .send({ skip_scan: true });
    expect(res.status).toBe(200);
    expect(beginSpy).toHaveBeenCalledWith(expect.any(Number), 'myapp', 'deploy', 'testadmin', { deployedGenerationId: null });
    expect(res.body.healthGateId).toBe('gate-123');
  });

  it('links the deploy recovery generation to the observing gate', async () => {
    mockDeployStack.mockResolvedValue({ deployedGenerationId: null, recoveryId: 'rec-deploy' });
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const linkSpy = vi.spyOn(StackUpdateRecoveryService.getInstance(), 'linkGateOrRetain');
    const res = await request(app)
      .post('/api/stacks/myapp/deploy')
      .set('Cookie', authCookie)
      .send({ skip_scan: true });
    expect(res.status).toBe(200);
    expect(linkSpy).toHaveBeenCalledWith('rec-deploy', 'gate-123');
    linkSpy.mockRestore();
  });

  it('begins a gate after a manual update and returns its id', async () => {
    mockUpdateStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    const res = await request(app)
      .post('/api/stacks/myapp/update')
      .set('Cookie', authCookie)
      .send({ skip_scan: true });
    // eslint-disable-next-line no-console
    console.log('DEBUG-UPDATE-BODY', res.status, JSON.stringify(res.body));
    expect(res.status).toBe(200);
    expect(beginSpy).toHaveBeenCalledWith(expect.any(Number), 'myapp', 'update', 'testadmin', { deployedGenerationId: null });
    expect(res.body.healthGateId).toBe('gate-123');
  });

  it('begins a gate per stack in a bulk update and carries ids in the results', async () => {
    mockUpdateStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    const res = await request(app)
      .post('/api/stacks/bulk')
      .set('Cookie', authCookie)
      .send({ action: 'update', stackNames: ['myapp', 'webapp'] });
    expect(res.status).toBe(200);
    expect(beginSpy).toHaveBeenCalledWith(expect.any(Number), 'myapp', 'update', 'testadmin', { deployedGenerationId: null });
    expect(beginSpy).toHaveBeenCalledWith(expect.any(Number), 'webapp', 'update', 'testadmin', { deployedGenerationId: null });
    const items = res.body.results as Array<{ stackName: string; ok: boolean; healthGateId?: string | null }>;
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.ok).toBe(true);
      expect(item.healthGateId).toBe('gate-123');
    }
  });

  it('does not begin a gate on a failed deploy', async () => {
    mockDeployStack.mockRejectedValue(new Error('boom'));
    await request(app).post('/api/stacks/myapp/deploy').set('Cookie', authCookie);
    expect(beginSpy).not.toHaveBeenCalled();
  });

  it('takes the note about an automatic rollback off the node when the file backup is restored', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const db = DatabaseService.getInstance();
    const blueprint = db.createBlueprint({
      name: 'myapp', description: null, compose_content: 'services: {}\n', selector: { type: 'nodes', ids: [1] },
      drift_mode: 'suggest', classification: 'stateless', classification_reasons: [], enabled: true, created_by: 'admin',
    });
    db.upsertDeployment({
      blueprint_id: blueprint.id, node_id: 1, status: 'active',
      last_error: 'The automatic rollback failed. It may not have started the previous version.',
    });
    mockDeployStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    await request(app).post('/api/stacks/myapp/rollback').set('Cookie', authCookie).expect(200);
    expect(db.getDeployment(blueprint.id, 1)?.last_error).toBeNull();
    db.deleteBlueprint(blueprint.id);
  });

  it('never begins a gate for the rollback recovery path', async () => {
    mockDeployStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    const res = await request(app)
      .post('/api/stacks/myapp/rollback')
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(beginSpy).not.toHaveBeenCalled();
  });
});

describe('failure classification on deploy/update error responses', () => {
  it('classifies a failed deploy and includes failure in the body', async () => {
    mockDeployStack.mockRejectedValue(
      new Error('Bind for 0.0.0.0:8080 failed: port is already allocated'),
    );

    const res = await request(app)
      .post('/api/stacks/myapp/deploy')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);
    expect(res.body.failure).toMatchObject({ reason: 'port_conflict' });
    expect(typeof res.body.failure.label).toBe('string');
    expect(typeof res.body.failure.suggestion).toBe('string');
  });

  it('classifies a failed update and includes failure in the body', async () => {
    mockUpdateStack.mockRejectedValue(
      new Error('pull access denied for private/app, repository does not exist'),
    );

    const res = await request(app)
      .post('/api/stacks/myapp/update')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);
    expect(res.body.failure).toMatchObject({ reason: 'image_pull_failed' });
  });

  it('classifies the underlying cause when the update was rolled back', async () => {
    mockUpdateStack.mockRejectedValue(
      new ComposeRollbackError(
        new Error('dependency failed to start: container app-db-1 is unhealthy'),
        true,
        true,
      ),
    );

    const res = await request(app)
      .post('/api/stacks/myapp/update')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      rolledBack: true,
      failure: { reason: 'healthcheck_failed' },
    });
  });

  it('falls back to unknown for unrecognized failures', async () => {
    mockDeployStack.mockRejectedValue(new Error('weird one-off explosion'));

    const res = await request(app)
      .post('/api/stacks/myapp/deploy')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);
    expect(res.body.failure).toMatchObject({ reason: 'unknown' });
  });

  it('classifies mixed replica image capture refusals', async () => {
    mockDeployStack.mockRejectedValue(
      new Error('Service "web" has mixed replica images; refusing recovery capture that cannot restore exact prior identity'),
    );

    const res = await request(app)
      .post('/api/stacks/myapp/deploy')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);
    expect(res.body.failure).toMatchObject({ reason: 'mixed_replica_images' });
  });

  it('classifies rollback coverage refusals', async () => {
    mockDeployStack.mockRejectedValue(
      new Error('Rollback coverage is unavailable: Case-colliding managed paths "App.conf" and "app.conf"'),
    );

    const res = await request(app)
      .post('/api/stacks/myapp/deploy')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);
    expect(res.body.failure).toMatchObject({ reason: 'rollback_coverage_unavailable' });
  });
});

describe('post-deploy scan opt-out', () => {
  it('does not trigger a post-deploy scan when skip_scan is true', async () => {
    mockDeployStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });

    const res = await request(app)
      .post('/api/stacks/myapp/deploy')
      .set('Cookie', authCookie)
      .send({ skip_scan: true });

    expect(res.status).toBe(200);
    await new Promise(resolve => setImmediate(resolve));

    expect(mockListContainers).not.toHaveBeenCalled();
    expect(mockRunScanAndPersist).not.toHaveBeenCalled();
  });
});

describe('deploy_failure notification on /down error', () => {
  it('dispatches deploy_failure alert when runDown throws', async () => {
    mockRunDown.mockRejectedValue(new Error('container removal error'));

    const res = await request(app)
      .post('/api/stacks/myapp/down')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);

    await new Promise(resolve => setImmediate(resolve));

    expect(dispatchAlertSpy).toHaveBeenCalledWith(
      'error',
      'deploy_failure',
      expect.any(String),
      expect.objectContaining({ stackName: 'myapp', actor: 'testadmin' }),
    );
  });
});

describe('deploy_failure notification on /restart error', () => {
  it('dispatches deploy_failure alert when restartContainer throws', async () => {
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Service: 'web' }]);
    mockRestartContainer.mockRejectedValue(new Error('restart daemon error'));

    const res = await request(app)
      .post('/api/stacks/myapp/restart')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);

    await new Promise(resolve => setImmediate(resolve));

    expect(dispatchAlertSpy).toHaveBeenCalledWith(
      'error',
      'deploy_failure',
      expect.stringContaining('restart daemon error'),
      expect.objectContaining({ stackName: 'myapp', actor: 'testadmin' }),
    );
  });
});

describe('deploy_failure notification on /stop error', () => {
  it('dispatches deploy_failure alert when stopContainer throws', async () => {
    mockGetContainersByStack.mockResolvedValue([{ Id: 'c1', Service: 'web' }]);
    mockStopContainer.mockRejectedValue(new Error('stop daemon error'));

    const res = await request(app)
      .post('/api/stacks/myapp/stop')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);

    await new Promise(resolve => setImmediate(resolve));

    expect(dispatchAlertSpy).toHaveBeenCalledWith(
      'error',
      'deploy_failure',
      expect.stringContaining('stop daemon error'),
      expect.objectContaining({ stackName: 'myapp', actor: 'testadmin' }),
    );
  });
});

describe('deploy_failure notification on /update error', () => {
  it('dispatches deploy_failure alert with correct stackName when updateStack throws', async () => {
    mockUpdateStack.mockRejectedValue(new Error('image not found'));

    const res = await request(app)
      .post('/api/stacks/myapp/update')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);

    await new Promise(resolve => setImmediate(resolve));

    expect(dispatchAlertSpy).toHaveBeenCalledWith(
      'error',
      'deploy_failure',
      expect.stringContaining('image not found'),
      expect.objectContaining({ stackName: 'myapp', actor: 'testadmin' }),
    );
  });

  it('returns rollback completion status when updateStack throws rollback metadata', async () => {
    mockUpdateStack.mockRejectedValue(
      new ComposeRollbackError(new Error('image not found'), true, false),
    );

    const res = await request(app)
      .post('/api/stacks/myapp/update')
      .set('Cookie', authCookie);

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ rolledBack: false });
  });

  it('uses trusted proxy tier headers for remote atomic updates', async () => {
    mockUpdateStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    const token = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });

    const res = await request(app)
      .post('/api/stacks/myapp/update')
      .set('Authorization', `Bearer ${token}`)
      .set('x-sencho-tier', 'paid');

    expect(res.status).toBe(200);
    expect(mockUpdateStack.mock.calls[0][2]).toBe(true);
  });
});

describe('generation rollback error mapping', () => {
  function stubCurrentGeneration(id: string, gitopsGenerationId?: string): StackUpdateRecoveryGenerationRow {
    return {
      id,
      node_id: 1,
      stack_name: 'myapp',
      status: 'active',
      phase: 'immediate_verified',
      is_current: 1,
      backup_slot_id: id,
      content_path: null,
      operation_kind: null,
      override_path: '/tmp/override.yml',
      services_json: '[]',
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: 0,
      updated_at: 0,
      created_by: null,
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
      gitops_generation_id: gitopsGenerationId,
      from_git: 1,
    };
  }

  async function withGenerationRollback(
    compensate: () => Promise<import('../services/StackUpdateRecoveryService').CompensationOutcome>,
  ) {
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const svc = StackUpdateRecoveryService.getInstance();
    const getSpy = vi.spyOn(svc, 'getCurrent').mockReturnValue(stubCurrentGeneration('gen-1'));
    const compensateSpy = vi.spyOn(svc, 'compensateWithCandidateOutcome').mockImplementation(compensate);
    try {
      return await request(app).post('/api/stacks/myapp/rollback').set('Cookie', authCookie);
    } finally {
      getSpy.mockRestore();
      compensateSpy.mockRestore();
    }
  }

  it('returns HELD_IMAGE_MISSING when the hold tag is gone', async () => {
    const res = await withGenerationRollback(async () => {
      throw Object.assign(new Error('Held recovery image is missing'), { code: 'HELD_IMAGE_MISSING' });
    });
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      code: 'HELD_IMAGE_MISSING',
      error: 'Held recovery image is missing',
    });
    // No classification was attached, so nothing rides the wire the hub could
    // mistake for proof.
    expect(res.body.failureClass).toBeUndefined();
  });

  it('carries the service classification when the restore could prove one', async () => {
    const res = await withGenerationRollback(async () => {
      throw Object.assign(new Error('Rollback is prohibited for this generation'), {
        code: 'ROLLBACK_PROHIBITED',
        failureClass: 'post_mutation',
      });
    });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'ROLLBACK_PROHIBITED',
      // The same code is thrown before and after the file move; the catch that
      // knows which is the only writer of this field.
      failureClass: 'post_mutation',
    });
  });

  it('carries the classification through the generic error path as well', async () => {
    const res = await withGenerationRollback(async () => {
      throw Object.assign(new Error('Recovery generation content is missing'), {
        code: 'GENERATION_CONTENT_MISSING',
        failureClass: 'pre_mutation',
      });
    });
    // A code this route has no specific branch for must still not drop the
    // node's own verdict; the hub would otherwise park the application.
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      error: 'Recovery generation content is missing',
      failureClass: 'pre_mutation',
    });
  });

  it('returns RECOVERY_PROBE_FAILED when restore completed but the probe failed', async () => {
    const res = await withGenerationRollback(async () => {
      throw Object.assign(new Error('Recovery health probe failed'), { code: 'RECOVERY_PROBE_FAILED' });
    });
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      code: 'RECOVERY_PROBE_FAILED',
      error: 'Rollback restore completed but recovery probe failed.',
    });
  });

  it('returns a generic restore failure when compensation returns false', async () => {
    const res = await withGenerationRollback(async () => ({ rolledBack: false, failureClass: 'pre_mutation' }));
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      error: 'Rollback restore did not complete.',
      // A false now carries the service's classification; without it the hub
      // would have to treat the failure as one that may have moved the stack.
      failureClass: 'pre_mutation',
    });
    expect(res.body.code).toBeUndefined();
  });

  it('alerts with the reason of a restore that did not complete, and the note on kept files once at its end', async () => {
    const runtimeNote = keptFilesNote(['rollback-kept/t/.env'], true);
    const res = await withGenerationRollback(async () => ({
      rolledBack: false, failureClass: 'post_mutation', reason: `no space left on device. ${runtimeNote}`, runtimeNote,
    }));
    const text = `Rollback restore did not complete: no space left on device. ${runtimeNote}`;
    expect(res.status).toBe(500);
    expect(res.body.error).toBe(text);
    expect(dispatchAlertSpy.mock.calls.map((call: unknown[]) => call[2])).toEqual([text]);
  });

  it('restores the requested generation when the recovery point names it', async () => {
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const svc = StackUpdateRecoveryService.getInstance();
    const getSpy = vi.spyOn(svc, 'getCurrent').mockReturnValue(stubCurrentGeneration('gen-1', 'gen-app-1'));
    const compensateSpy = vi.spyOn(svc, 'compensateWithCandidateOutcome').mockResolvedValue({ rolledBack: true });
    try {
      const res = await request(app)
        .post('/api/stacks/myapp/rollback')
        .set('Cookie', authCookie)
        .send({ expectedGitopsGenerationId: 'gen-app-1' });
      expect(res.status).toBe(200);
      expect(compensateSpy).toHaveBeenCalledTimes(1);
    } finally {
      getSpy.mockRestore();
      compensateSpy.mockRestore();
    }
  });

  it('refuses when the stack has no recovery point at all', async () => {
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const svc = StackUpdateRecoveryService.getInstance();
    const getSpy = vi.spyOn(svc, 'getCurrent').mockReturnValue(undefined);
    const compensateSpy = vi.spyOn(svc, 'compensateWithCandidateOutcome').mockResolvedValue({ rolledBack: true });
    try {
      const res = await request(app)
        .post('/api/stacks/myapp/rollback')
        .set('Cookie', authCookie)
        .send({ expectedGitopsGenerationId: 'gen-app-1' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('NO_RECOVERY_POINT');
      expect(compensateSpy).not.toHaveBeenCalled();
    } finally {
      getSpy.mockRestore();
      compensateSpy.mockRestore();
    }
  });

  it('refuses when the recovery point names a different generation', async () => {
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const svc = StackUpdateRecoveryService.getInstance();
    const getSpy = vi.spyOn(svc, 'getCurrent').mockReturnValue(stubCurrentGeneration('gen-1', 'gen-app-1'));
    const compensateSpy = vi.spyOn(svc, 'compensateWithCandidateOutcome').mockResolvedValue({ rolledBack: true });
    try {
      const res = await request(app)
        .post('/api/stacks/myapp/rollback')
        .set('Cookie', authCookie)
        .send({ expectedGitopsGenerationId: 'gen-app-2' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('RECOVERY_POINT_MISMATCH');
      expect(compensateSpy).not.toHaveBeenCalled();
    } finally {
      getSpy.mockRestore();
      compensateSpy.mockRestore();
    }
  });
});

describe('rollback file-revert safety on a policy-blocked rollback', () => {
  it('does not deploy and alerts the operator when the post-block file revert fails', async () => {
    // The restored backup is blocked by policy after files were already restored.
    const gateSpy = vi
      .spyOn(policyGate, 'runPolicyGate')
      .mockImplementation(async (_req, res, _stack, _node, _overrides, describeRefusal) => {
        res.status(409).json(await describeRefusal?.('Rollback blocked by policy'));
        return false;
      });
    // The revert that should undo the restore itself fails (e.g. EACCES on a
    // chowned bind mount), leaving disk inconsistent with the deployed stack.
    mockSnapshotStackFiles.mockResolvedValue({
      adoptKept: () => undefined,
      recordRestored: async () => {},
      revert: async () => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      },
    });
    try {
      const res = await request(app)
        .post('/api/stacks/myapp/rollback')
        .set('Cookie', authCookie);

      expect(res.status).toBe(409);
      // The answer waits for the undo, so it can say the files are not back.
      expect(res.body).toMatchObject({
        error: expect.stringContaining('could not be put back'),
        failureClass: 'post_mutation',
      });
      // The rollback must not have deployed the blocked target.
      expect(mockDeployStack).not.toHaveBeenCalled();
      await new Promise(resolve => setImmediate(resolve));
      // The revert failure is escalated on the persistent alert feed.
      expect(dispatchAlertSpy).toHaveBeenCalledWith(
        'error',
        'deploy_failure',
        expect.stringContaining('EACCES'),
        expect.objectContaining({ stackName: 'myapp', actor: 'testadmin' }),
      );
    } finally {
      gateSpy.mockRestore();
    }
  });

  it('reverts cleanly and stays quiet when the policy block revert succeeds', async () => {
    const revert = vi.fn().mockResolvedValue(undefined);
    const gateSpy = vi
      .spyOn(policyGate, 'runPolicyGate')
      .mockImplementation(async (_req, res, _stack, _node, _overrides, describeRefusal) => {
        res.status(409).json(await describeRefusal?.('Rollback blocked by policy'));
        return false;
      });
    mockSnapshotStackFiles.mockResolvedValue({ adoptKept: () => undefined, recordRestored: async () => {}, revert });
    try {
      const res = await request(app)
        .post('/api/stacks/myapp/rollback')
        .set('Cookie', authCookie);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'Rollback blocked by policy' });
      expect(revert).toHaveBeenCalledTimes(1);
      expect(mockDeployStack).not.toHaveBeenCalled();
      await new Promise(resolve => setImmediate(resolve));
      expect(dispatchAlertSpy).not.toHaveBeenCalled();
    } finally {
      gateSpy.mockRestore();
    }
  });
});
