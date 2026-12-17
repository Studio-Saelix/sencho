import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { cleanupTestDb, setupTestDb, TEST_JWT_SECRET, TEST_USERNAME } from './helpers/setupTestDb';
import type { PruneItemOutcome, PrunePlan, PrunePlanItem } from '../services/prunePlan';
import { CacheService } from '../services/CacheService';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let authHeader: string;
let DockerController: typeof import('../services/DockerController').default;
let FileSystemService: typeof import('../services/FileSystemService').FileSystemService;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let activeBulkActions: typeof import('../routes/labels').activeBulkActions;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ default: DockerController } = await import('../services/DockerController'));
  ({ FileSystemService } = await import('../services/FileSystemService'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ activeBulkActions } = await import('../routes/labels'));
  authHeader = `Bearer ${signTestSession({ username: TEST_USERNAME }, TEST_JWT_SECRET, { expiresIn: '10m' })}`;
});

afterAll(() => cleanupTestDb(tmpDir));

afterEach(() => {
  vi.restoreAllMocks();
  activeBulkActions.clear();
});

function item(overrides: Partial<PrunePlanItem> = {}): PrunePlanItem {
  return {
    target: 'images',
    id: 'sha256:image',
    name: 'example/app:latest',
    sizeBytes: 256,
    managed: true,
    reason: 'Image is not used by any container',
    stackName: 'app',
    image: { references: ['example/app:latest'] },
    ...overrides,
  } as PrunePlanItem;
}

function plan(nodeId: number, fingerprint = `fingerprint-${nodeId}`, items: PrunePlanItem[] = [item()]): PrunePlan {
  return {
    nodeId,
    scope: 'managed',
    targets: ['images'],
    items,
    reclaimableBytes: items.reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0),
    fingerprint,
    createdAt: 1,
  };
}

function mockLocal(planFactory: (nodeId: number) => PrunePlan = (nodeId) => plan(nodeId)) {
  const fake = {
    buildPrunePlan: vi.fn(async (_targets, _scope, _stacks, nodeId: number) => planFactory(nodeId)),
    executePrunePlan: vi.fn(async (reviewedPlan: PrunePlan): Promise<{
      success: boolean;
      reclaimedBytes: number;
      outcomes: PruneItemOutcome[];
      mutated: boolean;
    }> => ({
      success: true,
      reclaimedBytes: reviewedPlan.reclaimableBytes,
      mutated: reviewedPlan.items.length > 0,
      outcomes: reviewedPlan.items.map((entry) => ({
        id: entry.id,
        target: entry.target,
        status: 'removed' as const,
        sizeBytes: entry.sizeBytes,
      })),
    })),
  };
  vi.spyOn(DockerController, 'getInstance').mockReturnValue(fake as unknown as ReturnType<typeof DockerController.getInstance>);
  vi.spyOn(FileSystemService.prototype, 'getStacks').mockResolvedValue(['app']);
  return fake;
}

function localReview(fingerprint: string) {
  const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
  return {
    local,
    body: {
      targets: ['images'],
      scope: 'managed',
      dryRun: false,
      reviewedNodes: [{ nodeId: local.id, reachable: true }],
      plans: [{ nodeId: local.id, fingerprint }],
    },
  };
}

function addRemote(name: string): number {
  return DatabaseService.getInstance().addNode({
    name,
    type: 'remote',
    api_url: `http://${name}.example:1852`,
    api_token: 'token',
    compose_dir: '/app/compose',
    is_default: false,
  });
}

describe('POST /api/fleet/labels/fleet-prune', () => {
  it('requires authentication and validates the request', async () => {
    expect((await request(app).post('/api/fleet/labels/fleet-prune').send({})).status).toBe(401);
    const invalid = await request(app)
      .post('/api/fleet/labels/fleet-prune')
      .set('Authorization', authHeader)
      .send({ targets: ['containers'], dryRun: true });
    expect(invalid.status).toBe(400);
    for (const scope of [undefined, 'everything', 1]) {
      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({ targets: ['images'], scope, dryRun: true });
      expect(response.status).toBe(400);
    }
  });

  it('rejects malformed remote plan contracts', async () => {
    mockLocal();
    const remoteId = addRemote('remote-malformed-plan');
    const base = plan(remoteId);
    const malformedPlans = [
      { ...base, targets: ['images', 'images'] },
      { ...base, items: [item(), item()], reclaimableBytes: 512 },
      { ...base, reclaimableBytes: -1 },
      { ...base, nodeId: 'remote' },
      { ...base, createdAt: Number.NaN },
    ];
    try {
      for (const malformed of malformedPlans) {
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(malformed), { status: 200 }));
        const response = await request(app)
          .post('/api/fleet/labels/fleet-prune')
          .set('Authorization', authHeader)
          .send({ targets: ['images', 'volumes'], scope: 'managed', dryRun: true });
        const remote = response.body.results.find((result: { nodeId: number }) => result.nodeId === remoteId);
        expect(remote).toMatchObject({ reachable: true, code: 'REMOTE_PLAN_INVALID' });
        expect(remote.fingerprint).toBeUndefined();
        vi.restoreAllMocks();
        mockLocal();
      }
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('returns itemized dry-run plans without taking the destructive lock', async () => {
    const fake = mockLocal();
    const response = await request(app)
      .post('/api/fleet/labels/fleet-prune')
      .set('Authorization', authHeader)
      .send({ targets: ['images'], scope: 'managed', dryRun: true });

    expect(response.status).toBe(200);
    expect(response.body.results[0]).toMatchObject({
      reachable: true,
      fingerprint: expect.stringMatching(/^fingerprint-/),
      reclaimableBytes: 256,
      items: [expect.objectContaining({ name: 'example/app:latest', managed: true, stackName: 'app' })],
      targets: [{ target: 'images', success: true, reclaimedBytes: 256, dryRun: true }],
    });
    expect(fake.executePrunePlan).not.toHaveBeenCalled();
    expect(activeBulkActions.size).toBe(0);
  });

  it('loads known stacks for All unused attribution', async () => {
    mockLocal();
    const stackSpy = vi.spyOn(FileSystemService.prototype, 'getStacks');
    await request(app)
      .post('/api/fleet/labels/fleet-prune')
      .set('Authorization', authHeader)
      .send({ targets: ['images'], scope: 'all', dryRun: true });
    expect(stackSpy).toHaveBeenCalled();
  });

  it('rejects missing, duplicate, and malformed reviewed entries', async () => {
    mockLocal();
    const { local } = localReview(`fingerprint-${DatabaseService.getInstance().getNodes()[0].id}`);
    const cases = [
      { reviewedNodes: [{ nodeId: local.id, reachable: true }], plans: [] },
      { reviewedNodes: [{ nodeId: local.id, reachable: true }, { nodeId: local.id, reachable: true }], plans: [] },
      { reviewedNodes: [{ nodeId: local.id, reachable: true }], plans: [{ nodeId: local.id, fingerprint: '' }] },
    ];
    for (const testCase of cases) {
      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({ targets: ['images'], scope: 'managed', dryRun: false, ...testCase });
      expect([400, 409]).toContain(response.status);
    }
  });

  it('executes a valid empty plan and releases the lock', async () => {
    const fake = mockLocal((nodeId) => plan(nodeId, `empty-${nodeId}`, []));
    const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
    const response = await request(app)
      .post('/api/fleet/labels/fleet-prune')
      .set('Authorization', authHeader)
      .send({
        targets: ['images'], scope: 'managed', dryRun: false,
        reviewedNodes: [{ nodeId: local.id, reachable: true }],
        plans: [{ nodeId: local.id, fingerprint: `empty-${local.id}` }],
      });
    expect(response.status).toBe(200);
    expect(fake.executePrunePlan).toHaveBeenCalledTimes(1);
    expect(response.body.results[0].outcomes).toEqual([]);
    expect(activeBulkActions.size).toBe(0);
  });

  it('invalidates local node caches when a failed image outcome is mutated', async () => {
    const fake = mockLocal();
    fake.executePrunePlan.mockResolvedValue({
      success: false,
      reclaimedBytes: 0,
      mutated: true,
      outcomes: [{ target: 'images', id: 'sha256:image', status: 'failed', error: 'tags remain' }],
    });
    const invalidate = vi.spyOn(CacheService.getInstance(), 'invalidate');
    const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
    const response = await request(app)
      .post('/api/fleet/labels/fleet-prune')
      .set('Authorization', authHeader)
      .send({
        targets: ['images'], scope: 'managed', dryRun: false,
        reviewedNodes: [{ nodeId: local.id, reachable: true }],
        plans: [{ nodeId: local.id, fingerprint: `fingerprint-${local.id}` }],
      });
    expect(response.status).toBe(200);
    expect(response.body.results[0].outcomes[0].status).toBe('failed');
    expect(invalidate).toHaveBeenCalledWith(`stats:${local.id}`);
    expect(invalidate).toHaveBeenCalledWith(`stack-statuses:${local.id}`);
  });

  it('fails closed when a local prune lock is active', async () => {
    const fake = mockLocal();
    const { local, body } = localReview(`fingerprint-${DatabaseService.getInstance().getNodes()[0].id}`);
    const remoteId = addRemote('remote-lock-check');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const lockKey = `bulk-prune:${local.id}`;
    activeBulkActions.add(lockKey);
    try {
      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({
          ...body,
          reviewedNodes: [...body.reviewedNodes, { nodeId: remoteId, reachable: true }],
          plans: [...body.plans, { nodeId: remoteId, fingerprint: 'remote-plan' }],
        });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('PRUNE_ALREADY_RUNNING');
      expect(fake.buildPrunePlan).not.toHaveBeenCalled();
      expect(fake.executePrunePlan).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(activeBulkActions.has(lockKey)).toBe(true);
    } finally {
      activeBulkActions.delete(lockKey);
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('returns a node failure when local execution setup fails after preflight', async () => {
    const fake = mockLocal();
    vi.spyOn(FileSystemService.prototype, 'getStacks')
      .mockResolvedValueOnce(['app'])
      .mockRejectedValueOnce(new Error('stack inventory unavailable'));
    const { body } = localReview(`fingerprint-${DatabaseService.getInstance().getNodes()[0].id}`);
    const response = await request(app)
      .post('/api/fleet/labels/fleet-prune')
      .set('Authorization', authHeader)
      .send(body);

    expect(response.status).toBe(200);
    expect(response.body.results[0]).toMatchObject({
      code: 'PRUNE_EXECUTE_FAILED',
      error: 'stack inventory unavailable',
      targets: [{ success: false }],
    });
    expect(fake.executePrunePlan).not.toHaveBeenCalled();
  });

  it('prevents every destructive call when one node plan is stale', async () => {
    const fake = mockLocal();
    const remoteId = addRemote('remote-stale');
    try {
      const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
        JSON.stringify(plan(99, 'remote-new')),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ));
      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({
          targets: ['images'], scope: 'managed', dryRun: false,
          reviewedNodes: [{ nodeId: local.id, reachable: true }, { nodeId: remoteId, reachable: true }],
          plans: [
            { nodeId: local.id, fingerprint: `fingerprint-${local.id}` },
            { nodeId: remoteId, fingerprint: 'remote-old' },
          ],
        });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('PRUNE_PLAN_STALE');
      expect(fake.executePrunePlan).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0][0])).toContain('/api/system/internal/prune/plan');
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('rejects a reviewed-unreachable node that becomes reachable', async () => {
    const fake = mockLocal();
    const remoteId = addRemote('remote-newly-reachable');
    try {
      const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(plan(99)), { status: 200 }));
      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({
          targets: ['images'], scope: 'managed', dryRun: false,
          reviewedNodes: [{ nodeId: local.id, reachable: true }, { nodeId: remoteId, reachable: false }],
          plans: [{ nodeId: local.id, fingerprint: `fingerprint-${local.id}` }],
        });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('PRUNE_NODE_REACHABILITY_CHANGED');
      expect(fake.executePrunePlan).not.toHaveBeenCalled();
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('rejects a reviewed-reachable node that becomes unreachable', async () => {
    const fake = mockLocal();
    const remoteId = addRemote('remote-now-offline');
    try {
      const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('connect ECONNREFUSED'));
      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({
          targets: ['images'], scope: 'managed', dryRun: false,
          reviewedNodes: [{ nodeId: local.id, reachable: true }, { nodeId: remoteId, reachable: true }],
          plans: [
            { nodeId: local.id, fingerprint: `fingerprint-${local.id}` },
            { nodeId: remoteId, fingerprint: 'remote-plan' },
          ],
        });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('PRUNE_NODE_REACHABILITY_CHANGED');
      expect(fake.executePrunePlan).not.toHaveBeenCalled();
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('rejects a changed configured-node roster before preflight', async () => {
    const fake = mockLocal();
    const remoteId = addRemote('remote-added-after-review');
    try {
      const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({
          targets: ['images'], scope: 'managed', dryRun: false,
          reviewedNodes: [{ nodeId: local.id, reachable: true }],
          plans: [{ nodeId: local.id, fingerprint: `fingerprint-${local.id}` }],
        });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('PRUNE_NODE_ROSTER_CHANGED');
      expect(fake.buildPrunePlan).not.toHaveBeenCalled();
      expect(fake.executePrunePlan).not.toHaveBeenCalled();
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('rejects a present but incomplete remote outcome list', async () => {
    const fake = mockLocal();
    const remoteId = addRemote('remote-bad-outcomes');
    try {
      const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify(plan(remoteId, 'remote-reviewed')), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          success: true,
          reclaimedBytes: 256,
          outcomes: [],
        }), { status: 200 }));
      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({
          targets: ['images'], scope: 'managed', dryRun: false,
          reviewedNodes: [{ nodeId: local.id, reachable: true }, { nodeId: remoteId, reachable: true }],
          plans: [
            { nodeId: local.id, fingerprint: `fingerprint-${local.id}` },
            { nodeId: remoteId, fingerprint: 'remote-reviewed' },
          ],
        });

      expect(response.status).toBe(200);
      expect(fake.executePrunePlan).toHaveBeenCalledTimes(1);
      expect(response.body.results.find((result: { nodeId: number }) => result.nodeId === remoteId)).toMatchObject({
        code: 'REMOTE_PRUNE_INVALID',
        error: 'Remote returned malformed or incomplete prune outcomes',
      });
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('rejects malformed numeric and success fields in remote execute results', async () => {
    mockLocal();
    const remoteId = addRemote('remote-bad-result-fields');
    const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
    const remotePlan = plan(remoteId, 'remote-fields');
    const malformedResults = [
      { success: 'yes', reclaimedBytes: 256 },
      { success: true, reclaimedBytes: -1 },
      {
        success: true, reclaimedBytes: 0,
        outcomes: [{ target: 'images', id: 'sha256:image', status: 'removed', sizeBytes: -1 }],
      },
    ];
    try {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      for (const malformed of malformedResults) {
        fetchSpy
          .mockResolvedValueOnce(new Response(JSON.stringify(remotePlan), { status: 200 }))
          .mockResolvedValueOnce(new Response(JSON.stringify(malformed), { status: 200 }));
        const response = await request(app)
          .post('/api/fleet/labels/fleet-prune')
          .set('Authorization', authHeader)
          .send({
            targets: ['images'], scope: 'managed', dryRun: false,
            reviewedNodes: [{ nodeId: local.id, reachable: true }, { nodeId: remoteId, reachable: true }],
            plans: [{ nodeId: local.id, fingerprint: `fingerprint-${local.id}` }, { nodeId: remoteId, fingerprint: 'remote-fields' }],
          });
        expect(response.body.results.find((result: { nodeId: number }) => result.nodeId === remoteId)).toMatchObject({
          code: 'REMOTE_PRUNE_INVALID',
        });
      }
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('projects mixed local outcomes and accepts a legacy remote total', async () => {
    const items = [
      item({ id: 'removed', sizeBytes: 100 }),
      item({ id: 'skipped', sizeBytes: 200 }),
      item({ id: 'failed', sizeBytes: 300 }),
    ];
    const fake = mockLocal((nodeId) => plan(nodeId, `mixed-${nodeId}`, items));
    fake.executePrunePlan.mockResolvedValue({
      success: false,
      reclaimedBytes: 100,
      mutated: true,
      outcomes: [
        { target: 'images', id: 'removed', status: 'removed', sizeBytes: 100 },
        { target: 'images', id: 'skipped', status: 'skipped', reason: 'became active' },
        { target: 'images', id: 'failed', status: 'failed', error: 'remove failed' },
      ],
    });
    const remoteId = addRemote('remote-legacy-total');
    const remotePlan = plan(remoteId, 'legacy-plan', []);
    try {
      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify(remotePlan), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, reclaimedBytes: 999 }), { status: 200 }));
      const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({
          targets: ['images'], scope: 'managed', dryRun: false,
          reviewedNodes: [{ nodeId: local.id, reachable: true }, { nodeId: remoteId, reachable: true }],
          plans: [{ nodeId: local.id, fingerprint: `mixed-${local.id}` }, { nodeId: remoteId, fingerprint: 'legacy-plan' }],
        });
      const localResult = response.body.results.find((result: { nodeId: number }) => result.nodeId === local.id);
      expect(localResult.targets[0]).toMatchObject({
        success: false, reclaimedBytes: 100, removed: 1, skipped: 1, failed: 1,
      });
      const remoteResult = response.body.results.find((result: { nodeId: number }) => result.nodeId === remoteId);
      expect(remoteResult.reclaimedBytes).toBe(999);
      expect(remoteResult.outcomes).toBeUndefined();
      expect(remoteResult.targets[0]).toMatchObject({ success: true, reclaimedBytes: 0 });
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('falls back to the legacy routes when an older node reports the internal route missing', async () => {
    mockLocal();
    const remoteId = addRemote('remote-legacy-node');
    const remotePlan = plan(remoteId, 'legacy-node-plan');
    const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('', { status: 404 }))
        .mockResolvedValueOnce(new Response(JSON.stringify(remotePlan), { status: 200 }))
        .mockResolvedValueOnce(new Response('', { status: 404 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, reclaimedBytes: 256 }), { status: 200 }));

      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({
          targets: ['images'], scope: 'managed', dryRun: false,
          reviewedNodes: [{ nodeId: local.id, reachable: true }, { nodeId: remoteId, reachable: true }],
          plans: [{ nodeId: local.id, fingerprint: `fingerprint-${local.id}` }, { nodeId: remoteId, fingerprint: 'legacy-node-plan' }],
        });

      expect(response.status).toBe(200);
      const remoteResult = response.body.results.find((result: { nodeId: number }) => result.nodeId === remoteId);
      expect(remoteResult).toMatchObject({ reachable: true, reclaimedBytes: 256, targets: [{ success: true }] });

      const urls = fetchSpy.mock.calls.map((call) => String(call[0]));
      expect(urls).toEqual([
        'http://remote-legacy-node.example:1852/api/system/internal/prune/plan',
        'http://remote-legacy-node.example:1852/api/system/prune/plan',
        'http://remote-legacy-node.example:1852/api/system/internal/prune/system',
        'http://remote-legacy-node.example:1852/api/system/prune/system',
      ]);

      const planInit = fetchSpy.mock.calls[0][1]!;
      const legacyPlanInit = fetchSpy.mock.calls[1][1]!;
      expect(legacyPlanInit.body).toBe(planInit.body);
      expect(legacyPlanInit.headers).toEqual(planInit.headers);
      expect((legacyPlanInit.headers as Record<string, string>).Authorization).toBe('Bearer token');

      const executeInit = fetchSpy.mock.calls[2][1]!;
      const legacyExecuteInit = fetchSpy.mock.calls[3][1]!;
      expect(legacyExecuteInit.body).toBe(executeInit.body);
      expect(legacyExecuteInit.headers).toEqual(executeInit.headers);
      expect((legacyExecuteInit.headers as Record<string, string>).Authorization).toBe('Bearer token');

      const logged = warn.mock.calls.map((call) => call.join(' '));
      expect(logged.some((line) => line.includes('/api/system/prune/plan'))).toBe(true);
      expect(logged.some((line) => line.includes('/api/system/prune/system'))).toBe(true);
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('does not fall back when the internal plan route answers 403', async () => {
    mockLocal();
    const remoteId = addRemote('remote-forbidden-node');
    try {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }));
      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({ targets: ['images'], scope: 'managed', dryRun: true });

      expect(response.status).toBe(200);
      const remote = response.body.results.find((result: { nodeId: number }) => result.nodeId === remoteId);
      expect(remote).toMatchObject({ reachable: true, code: 'REMOTE_PLAN_FAILED' });
      expect(remote.error).toContain('remote-forbidden-node');
      expect(remote.error).toContain('/api/system/internal/prune/plan');
      expect(remote.error).toContain('forbidden');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0][0])).toBe('http://remote-forbidden-node.example:1852/api/system/internal/prune/plan');
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('does not fall back when the internal plan route answers 500', async () => {
    mockLocal();
    const remoteId = addRemote('remote-broken-node');
    try {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(JSON.stringify({ error: 'internal failure' }), { status: 500 }));
      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({ targets: ['images'], scope: 'managed', dryRun: true });

      expect(response.status).toBe(200);
      const remote = response.body.results.find((result: { nodeId: number }) => result.nodeId === remoteId);
      expect(remote).toMatchObject({ reachable: true, code: 'REMOTE_PLAN_FAILED' });
      expect(remote.error).toContain('remote-broken-node');
      expect(remote.error).toContain('/api/system/internal/prune/plan');
      expect(remote.error).toContain('internal failure');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0][0])).toBe('http://remote-broken-node.example:1852/api/system/internal/prune/plan');
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('reports a node whose internal and legacy routes are both missing as too old without pruning', async () => {
    mockLocal();
    const remoteId = addRemote('remote-ancient-node');
    const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
    try {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('', { status: 404 }))
        .mockResolvedValueOnce(new Response('', { status: 404 }));

      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({
          targets: ['images'], scope: 'managed', dryRun: false,
          reviewedNodes: [{ nodeId: local.id, reachable: true }, { nodeId: remoteId, reachable: true }],
          plans: [{ nodeId: local.id, fingerprint: `fingerprint-${local.id}` }, { nodeId: remoteId, fingerprint: 'ancient-node-plan' }],
        });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('REMOTE_NODE_TOO_OLD');
      const remote = response.body.results.find((result: { nodeId: number }) => result.nodeId === remoteId);
      expect(remote).toMatchObject({ code: 'REMOTE_NODE_TOO_OLD' });
      expect(remote.error).toContain('remote-ancient-node');
      expect(remote.error).toContain('too old for fleet prune');
      expect(remote.error).toContain('upgraded');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls.map((call) => String(call[0]))).toEqual([
        'http://remote-ancient-node.example:1852/api/system/internal/prune/plan',
        'http://remote-ancient-node.example:1852/api/system/prune/plan',
      ]);
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('reports an API-token credential refusal with the fix and does not prune the node', async () => {
    mockLocal();
    const remoteId = addRemote('remote-api-token-node');
    const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
    try {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
        error: 'Only the control instance can call this endpoint.',
        code: 'HUB_BACKGROUND_REQUIRED',
      }), { status: 403 }));

      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({
          targets: ['images'], scope: 'managed', dryRun: false,
          reviewedNodes: [{ nodeId: local.id, reachable: true }, { nodeId: remoteId, reachable: true }],
          plans: [{ nodeId: local.id, fingerprint: `fingerprint-${local.id}` }, { nodeId: remoteId, fingerprint: 'api-token-node-plan' }],
        });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('REMOTE_NODE_CREDENTIAL_IS_API_TOKEN');
      const remote = response.body.results.find((result: { nodeId: number }) => result.nodeId === remoteId);
      expect(remote).toMatchObject({ code: 'REMOTE_NODE_CREDENTIAL_IS_API_TOKEN' });
      expect(remote.error).toContain('remote-api-token-node');
      expect(remote.error).toContain('API token');
      expect(remote.error).toContain('requires a node token');
      expect(remote.error).toContain('replace the node credential with a node token');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0][0])).toBe('http://remote-api-token-node.example:1852/api/system/internal/prune/plan');
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('reports an API-token credential refusal during execution without a legacy retry', async () => {
    mockLocal();
    const remoteId = addRemote('remote-api-token-execute-node');
    const remotePlan = plan(remoteId, 'api-token-execute-plan');
    const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
    try {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify(remotePlan), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          error: 'Only the control instance can call this endpoint.',
          code: 'HUB_BACKGROUND_REQUIRED',
        }), { status: 403 }));

      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({
          targets: ['images'], scope: 'managed', dryRun: false,
          reviewedNodes: [{ nodeId: local.id, reachable: true }, { nodeId: remoteId, reachable: true }],
          plans: [{ nodeId: local.id, fingerprint: `fingerprint-${local.id}` }, { nodeId: remoteId, fingerprint: 'api-token-execute-plan' }],
        });

      expect(response.status).toBe(200);
      const remote = response.body.results.find((result: { nodeId: number }) => result.nodeId === remoteId);
      expect(remote).toMatchObject({ code: 'REMOTE_NODE_CREDENTIAL_IS_API_TOKEN', reclaimedBytes: 0 });
      expect(remote.error).toContain('remote-api-token-execute-node');
      expect(remote.error).toContain('replace the node credential with a node token');
      expect(remote.targets[0]).toMatchObject({ success: false });
      expect(fetchSpy.mock.calls.map((call) => String(call[0]))).toEqual([
        'http://remote-api-token-execute-node.example:1852/api/system/internal/prune/plan',
        'http://remote-api-token-execute-node.example:1852/api/system/internal/prune/system',
      ]);
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });

  it('keeps both requests on the internal routes when they answer 200', async () => {
    mockLocal();
    const remoteId = addRemote('remote-current-node');
    const remotePlan = plan(remoteId, 'current-node-plan');
    const local = DatabaseService.getInstance().getNodes().find((node) => node.type === 'local')!;
    try {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify(remotePlan), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, reclaimedBytes: 256 }), { status: 200 }));

      const response = await request(app)
        .post('/api/fleet/labels/fleet-prune')
        .set('Authorization', authHeader)
        .send({
          targets: ['images'], scope: 'managed', dryRun: false,
          reviewedNodes: [{ nodeId: local.id, reachable: true }, { nodeId: remoteId, reachable: true }],
          plans: [{ nodeId: local.id, fingerprint: `fingerprint-${local.id}` }, { nodeId: remoteId, fingerprint: 'current-node-plan' }],
        });

      expect(response.status).toBe(200);
      const urls = fetchSpy.mock.calls.map((call) => String(call[0]));
      expect(urls).toEqual([
        'http://remote-current-node.example:1852/api/system/internal/prune/plan',
        'http://remote-current-node.example:1852/api/system/internal/prune/system',
      ]);
      expect(urls.some((url) => url.endsWith('/api/system/prune/plan') || url.endsWith('/api/system/prune/system'))).toBe(false);
    } finally {
      DatabaseService.getInstance().deleteNode(remoteId);
    }
  });
});
