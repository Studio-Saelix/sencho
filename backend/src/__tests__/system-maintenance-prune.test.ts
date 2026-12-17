/**
 * Route-level tests for prune estimate timeouts (F-6) and the fingerprinted
 * prune plan / stale-409 path used by Resources.
 *
 * vi.useFakeTimers does not compose with supertest's lazy dispatch, so the
 * withTimeout budget is capped instead (see helpers/fastTimeouts).
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { requestedTimeoutBudgets, resetRequestedTimeoutBudgets } from './helpers/fastTimeouts';
import { signTestSession } from './helpers/sessionToken';

vi.mock('../utils/withTimeout', async (importOriginal) =>
  (await import('./helpers/fastTimeouts')).withFastTimeouts(await importOriginal()));

let tmpDir: string;
let app: import('express').Express;
let authHeader: string;
let DockerController: typeof import('../services/DockerController').default;
let FileSystemService: typeof import('../services/FileSystemService').FileSystemService;
let CacheService: typeof import('../services/CacheService').CacheService;
let stackReadinessSummaryKey: typeof import('../services/readiness/stackReadinessSummary').stackReadinessSummaryKey;
let activeBulkActions: typeof import('../helpers/bulkActionLocks').activeBulkActions;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ default: DockerController } = await import('../services/DockerController'));
  ({ FileSystemService } = await import('../services/FileSystemService'));
  ({ CacheService } = await import('../services/CacheService'));
  ({ stackReadinessSummaryKey } = await import('../services/readiness/stackReadinessSummary'));
  ({ activeBulkActions } = await import('../helpers/bulkActionLocks'));
  // 10-minute expiry survives the full file even when two timeout tests
  // burn ~8.5s each in real-timer mode.
  const token = signTestSession({ username: TEST_USERNAME }, TEST_JWT_SECRET, { expiresIn: '10m' });
  authHeader = `Bearer ${token}`;
});

afterAll(() => cleanupTestDb(tmpDir));

afterEach(() => {
  activeBulkActions.clear();
  vi.restoreAllMocks();
});

function stubFsStacks() {
  vi.spyOn(FileSystemService, 'getInstance').mockReturnValue({
    getStacks: vi.fn().mockResolvedValue([]),
  } as unknown as ReturnType<typeof FileSystemService.getInstance>);
}

function stubEstimate(
  impl: () => Promise<{ reclaimableBytes: number }>,
  method: 'estimateSystemReclaim' | 'estimateManagedReclaim' = 'estimateSystemReclaim',
) {
  vi.spyOn(DockerController, 'getInstance').mockReturnValue({
    [method]: vi.fn().mockImplementation(impl),
  } as unknown as ReturnType<typeof DockerController.getInstance>);
}

function samplePlan(fingerprint = 'abc123') {
  return {
    scope: 'managed' as const,
    targets: ['volumes' as const],
    items: [{ target: 'volumes' as const, id: 'v1', name: 'v1', sizeBytes: 42 }],
    reclaimableBytes: 42,
    fingerprint,
    createdAt: Date.now(),
    nodeId: 1,
  };
}

beforeEach(() => {
  resetRequestedTimeoutBudgets();
});

describe('Prune estimate endpoints return 503 on slow docker df (F-6)', () => {
  it('POST /api/system/prune/estimate returns 503 docker_df_slow when estimateSystemReclaim never settles', async () => {
    stubFsStacks();
    stubEstimate(() => new Promise(() => { /* never resolves */ }));

    const t0 = Date.now();
    const res = await request(app)
      .post('/api/system/prune/estimate')
      .set('Authorization', authHeader)
      .send({ target: 'volumes', scope: 'all' });
    const elapsed = Date.now() - t0;

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('docker_df_slow');
    expect(res.body.error).toMatch(/Docker daemon is busy/);
    // The route asked for the full 12s budget; the capped wait kept this fast.
    expect(requestedTimeoutBudgets()).toEqual([12_000]);
    expect(elapsed).toBeLessThan(2_000);
  });

  it('POST /api/system/prune/system dry-run returns 503 docker_df_slow when buildPrunePlan never settles', async () => {
    stubFsStacks();
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({
      buildPrunePlan: vi.fn().mockImplementation(() => new Promise(() => { /* never resolves */ })),
    } as unknown as ReturnType<typeof DockerController.getInstance>);

    const res = await request(app)
      .post('/api/system/prune/system')
      .set('Authorization', authHeader)
      .send({ target: 'volumes', scope: 'all', dryRun: true });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('docker_df_slow');
  });

  it('estimate route succeeds normally when estimateSystemReclaim resolves quickly', async () => {
    stubFsStacks();
    stubEstimate(() => Promise.resolve({ reclaimableBytes: 42 }));

    const res = await request(app)
      .post('/api/system/prune/estimate')
      .set('Authorization', authHeader)
      .send({ target: 'volumes', scope: 'all' });

    expect(res.status).toBe(200);
    expect(res.body.reclaimableBytes).toBe(42);
  });

  it('estimate route returns 5xx (not 503 docker_df_slow) on unrelated daemon error', async () => {
    stubFsStacks();
    stubEstimate(() => Promise.reject(new Error('daemon unreachable')));

    const res = await request(app)
      .post('/api/system/prune/estimate')
      .set('Authorization', authHeader)
      .send({ target: 'volumes', scope: 'all' });

    expect(res.status).toBe(500);
    expect(res.body.code).not.toBe('docker_df_slow');
  });

  it('managed images estimate returns 503 docker_df_slow when estimateManagedReclaim never settles', async () => {
    stubFsStacks();
    stubEstimate(
      () => new Promise(() => { /* never resolves */ }),
      'estimateManagedReclaim',
    );

    const t0 = Date.now();
    const res = await request(app)
      .post('/api/system/prune/estimate')
      .set('Authorization', authHeader)
      .send({ target: 'images', scope: 'managed' });
    const elapsed = Date.now() - t0;

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('docker_df_slow');
    expect(res.body.error).toMatch(/Docker daemon is busy/);
    // The route asked for the full 12s budget; the capped wait kept this fast.
    expect(requestedTimeoutBudgets()).toEqual([12_000]);
    expect(elapsed).toBeLessThan(2_000);
  });
});

describe('Prune plan routes', () => {
  it('POST /api/system/prune/plan returns an itemized plan', async () => {
    stubFsStacks();
    const plan = samplePlan('fp-plan');
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({
      buildPrunePlan: vi.fn().mockResolvedValue(plan),
    } as unknown as ReturnType<typeof DockerController.getInstance>);

    const res = await request(app)
      .post('/api/system/prune/plan')
      .set('Authorization', authHeader)
      .send({ target: 'volumes', scope: 'managed' });

    expect(res.status).toBe(200);
    expect(res.body.fingerprint).toBe('fp-plan');
    expect(res.body.items).toHaveLength(1);
    expect(res.body.reclaimableBytes).toBe(42);
  });

  it('names the unreadable stack instead of returning a generic failure', async () => {
    stubFsStacks();
    const { PruneOwnershipUnknownError } = await import('../services/DockerController');
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({
      buildPrunePlan: vi.fn().mockRejectedValue(new PruneOwnershipUnknownError(['broken-stack'])),
    } as unknown as ReturnType<typeof DockerController.getInstance>);

    const res = await request(app)
      .post('/api/system/prune/plan')
      .set('Authorization', authHeader)
      .send({ target: 'volumes', scope: 'managed' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PRUNE_OWNERSHIP_UNKNOWN');
    expect(res.body.stacks).toEqual(['broken-stack']);
    expect(res.body.error).toContain('broken-stack');
    expect(res.body.error).not.toBe('Failed to build prune plan');
  });

  it('POST /api/system/prune/system with a matching fingerprint executes the plan', async () => {
    stubFsStacks();
    const plan = samplePlan('fp-ok');
    const executePrunePlan = vi.fn().mockResolvedValue({
      outcomes: [{ id: 'v1', target: 'volumes', status: 'removed', sizeBytes: 42 }],
      reclaimedBytes: 42,
      success: true,
      mutated: true,
    });
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({
      buildPrunePlan: vi.fn().mockResolvedValue(plan),
      executePrunePlan,
    } as unknown as ReturnType<typeof DockerController.getInstance>);
    const invalidate = vi.spyOn(CacheService.getInstance(), 'invalidate');

    const res = await request(app)
      .post('/api/system/prune/system')
      .set('Authorization', authHeader)
      .send({ target: 'volumes', scope: 'managed', planFingerprint: 'fp-ok' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.reclaimedBytes).toBe(42);
    expect(res.body.outcomes).toHaveLength(1);
    expect(res.body).not.toHaveProperty('mutated');
    expect(executePrunePlan).toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledWith('stats:1');
    expect(invalidate).toHaveBeenCalledWith('stack-statuses:1');
  });

  it('carries planned and estimated byte provenance into the plan response', async () => {
    stubFsStacks();
    const plan = samplePlan('fp-provenance');
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({
      buildPrunePlan: vi.fn().mockResolvedValue(plan),
      executePrunePlan: vi.fn().mockResolvedValue({
        outcomes: [{
          id: 'img1',
          target: 'images',
          status: 'removed',
          sizeBytes: 600,
          sizeBytesSource: 'evidenced',
          sizeBytesEstimated: true,
        }],
        reclaimedBytes: 600,
        plannedBytes: 42,
        reclaimedBytesEstimated: true,
        success: true,
        mutated: true,
      }),
    } as unknown as ReturnType<typeof DockerController.getInstance>);

    const res = await request(app)
      .post('/api/system/prune/system')
      .set('Authorization', authHeader)
      .send({ target: 'images', scope: 'managed', planFingerprint: 'fp-provenance' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.reclaimedBytes).toBe(600);
    expect(res.body.plannedBytes).toBe(42);
    expect(res.body.reclaimedBytesEstimated).toBe(true);
    expect(res.body.message).toMatch(/estimate/i);
    expect(res.body.message).toContain('Planned estimate 42 bytes');
  });

  it('rejects an overlapping destructive prune on the same node', async () => {
    stubFsStacks();
    const plan = samplePlan('fp-lock');
    let releaseExecution!: () => void;
    const executionBlocked = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const executePrunePlan = vi.fn().mockImplementation(async () => {
      await executionBlocked;
      return { outcomes: [], reclaimedBytes: 0, success: true };
    });
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({
      buildPrunePlan: vi.fn().mockResolvedValue(plan),
      executePrunePlan,
    } as unknown as ReturnType<typeof DockerController.getInstance>);

    const firstRequest = request(app)
      .post('/api/system/prune/system')
      .set('Authorization', authHeader)
      .send({ target: 'volumes', scope: 'managed', planFingerprint: 'fp-lock' });
    const firstResponse = firstRequest.then((response) => response);
    await vi.waitFor(() => expect(executePrunePlan).toHaveBeenCalledTimes(1));

    const overlapping = await request(app)
      .post('/api/system/prune/system')
      .set('Authorization', authHeader)
      .send({ target: 'volumes', scope: 'managed', planFingerprint: 'fp-lock' });

    expect(overlapping.status).toBe(409);
    expect(overlapping.body.code).toBe('PRUNE_ALREADY_RUNNING');
    expect(executePrunePlan).toHaveBeenCalledTimes(1);

    releaseExecution();
    expect((await firstResponse).status).toBe(200);
    expect(activeBulkActions.size).toBe(0);
  });

  it('POST /api/system/prune/system returns 409 PRUNE_PLAN_STALE on fingerprint mismatch', async () => {
    stubFsStacks();
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({
      buildPrunePlan: vi.fn().mockResolvedValue(samplePlan('fp-current')),
      executePrunePlan: vi.fn(),
    } as unknown as ReturnType<typeof DockerController.getInstance>);

    const res = await request(app)
      .post('/api/system/prune/system')
      .set('Authorization', authHeader)
      .send({ target: 'volumes', scope: 'managed', planFingerprint: 'fp-stale' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PRUNE_PLAN_STALE');
  });

  it('dry-run returns plan fields without executing deletes', async () => {
    stubFsStacks();
    const plan = samplePlan('fp-dry');
    const executePrunePlan = vi.fn();
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({
      buildPrunePlan: vi.fn().mockResolvedValue(plan),
      executePrunePlan,
    } as unknown as ReturnType<typeof DockerController.getInstance>);

    const res = await request(app)
      .post('/api/system/prune/system')
      .set('Authorization', authHeader)
      .send({ target: 'volumes', scope: 'managed', dryRun: true });

    expect(res.status).toBe(200);
    expect(res.body.dryRun).toBe(true);
    expect(res.body.fingerprint).toBe('fp-dry');
    expect(res.body.items).toHaveLength(1);
    expect(executePrunePlan).not.toHaveBeenCalled();
  });

  it('invalidates node caches when a failed image outcome is mutated', async () => {
    stubFsStacks();
    const plan = samplePlan('fp-partial');
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({
      buildPrunePlan: vi.fn().mockResolvedValue(plan),
      executePrunePlan: vi.fn().mockResolvedValue({
        outcomes: [{ id: 'img-multi', target: 'images', status: 'failed', error: 'tags remain' }],
        reclaimedBytes: 0,
        success: false,
        mutated: true,
      }),
    } as unknown as ReturnType<typeof DockerController.getInstance>);
    const invalidate = vi.spyOn(CacheService.getInstance(), 'invalidate');

    const res = await request(app)
      .post('/api/system/prune/system')
      .set('Authorization', authHeader)
      .send({ target: 'volumes', scope: 'managed', planFingerprint: 'fp-partial' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.outcomes[0].status).toBe('failed');
    expect(res.body.message).toContain('Prune did not complete');
    expect(res.body.message).toContain('1 failure');
    expect(res.body.message).toContain('tags remain');
    expect(invalidate).toHaveBeenCalledWith('stats:1');
    expect(invalidate).toHaveBeenCalledWith('stack-statuses:1');
  });

  it('does not invalidate node caches when a failed outcome is not mutated', async () => {
    stubFsStacks();
    const plan = samplePlan('fp-nomut');
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({
      buildPrunePlan: vi.fn().mockResolvedValue(plan),
      executePrunePlan: vi.fn().mockResolvedValue({
        outcomes: [{ id: 'img-multi', target: 'images', status: 'failed', error: 'references changed' }],
        reclaimedBytes: 0,
        success: false,
        mutated: false,
      }),
    } as unknown as ReturnType<typeof DockerController.getInstance>);
    const invalidate = vi.spyOn(CacheService.getInstance(), 'invalidate');

    const res = await request(app)
      .post('/api/system/prune/system')
      .set('Authorization', authHeader)
      .send({ target: 'volumes', scope: 'managed', planFingerprint: 'fp-nomut' });

    expect(res.status).toBe(200);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('reports an unverified legacy prune as did not complete, keeping success false and failures', async () => {
    stubFsStacks();
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({
      pruneSystem: vi.fn().mockResolvedValue({
        success: false,
        reclaimedBytes: 0,
        reclaimedBytesUnknown: false,
        failures: ['Image img-1 became protected or held before removal'],
      }),
    } as unknown as ReturnType<typeof DockerController.getInstance>);

    const res = await request(app)
      .post('/api/system/prune/system')
      .set('Authorization', authHeader)
      .send({ target: 'images', scope: 'all' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.failures).toEqual(['Image img-1 became protected or held before removal']);
    expect(res.body.message).toContain('Prune did not complete');
    expect(res.body.message).toContain('1 failure');
    expect(res.body.message).toContain('Image img-1 became protected or held before removal');
  });

  it('legacy no-fingerprint containers prune omits mutated from the JSON body', async () => {
    stubFsStacks();
    const executePrunePlan = vi.fn().mockResolvedValue({
      outcomes: [{ id: 'c1', target: 'containers', status: 'removed' }],
      reclaimedBytes: 0,
      success: true,
      mutated: true,
    });
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({
      buildPrunePlan: vi.fn().mockResolvedValue(samplePlan('unused')),
      executePrunePlan,
    } as unknown as ReturnType<typeof DockerController.getInstance>);

    const res = await request(app)
      .post('/api/system/prune/system')
      .set('Authorization', authHeader)
      .send({ target: 'containers', scope: 'managed' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.reclaimedBytes).toBe(0);
    expect(res.body.outcomes).toEqual([
      { id: 'c1', target: 'containers', status: 'removed' },
    ]);
    expect(res.body).not.toHaveProperty('mutated');
  });

  it.each(['networks', 'images', 'volumes'] as const)(
    'legacy no-fingerprint %s prune (scope=all) invalidates node caches',
    async (target) => {
      stubFsStacks();
      vi.spyOn(DockerController, 'getInstance').mockReturnValue({
        pruneSystem: vi.fn().mockResolvedValue({ success: true, reclaimedBytes: 0 }),
      } as unknown as ReturnType<typeof DockerController.getInstance>);
      const invalidate = vi.spyOn(CacheService.getInstance(), 'invalidate');
      const invalidateNamespace = vi.spyOn(CacheService.getInstance(), 'invalidateNamespace');

      const res = await request(app)
        .post('/api/system/prune/system')
        .set('Authorization', authHeader)
        .send({ target, scope: 'all' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(invalidate).toHaveBeenCalledWith('stats:1');
      expect(invalidate).toHaveBeenCalledWith('stack-statuses:1');
      expect(invalidate).toHaveBeenCalledWith(stackReadinessSummaryKey(1));
      expect(invalidateNamespace).toHaveBeenCalledWith('networking-aggregate:1');
    },
  );

  it.each(['networks', 'images', 'volumes'] as const)(
    'legacy no-fingerprint %s prune (scope=managed) invalidates node caches',
    async (target) => {
      stubFsStacks();
      vi.spyOn(DockerController, 'getInstance').mockReturnValue({
        pruneManagedOnly: vi.fn().mockResolvedValue({ success: true, reclaimedBytes: 0 }),
      } as unknown as ReturnType<typeof DockerController.getInstance>);
      const invalidate = vi.spyOn(CacheService.getInstance(), 'invalidate');
      const invalidateNamespace = vi.spyOn(CacheService.getInstance(), 'invalidateNamespace');

      const res = await request(app)
        .post('/api/system/prune/system')
        .set('Authorization', authHeader)
        .send({ target, scope: 'managed' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(invalidate).toHaveBeenCalledWith('stats:1');
      expect(invalidate).toHaveBeenCalledWith('stack-statuses:1');
      expect(invalidate).toHaveBeenCalledWith(stackReadinessSummaryKey(1));
      expect(invalidateNamespace).toHaveBeenCalledWith('networking-aggregate:1');
    },
  );
});
