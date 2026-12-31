import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { EvidenceGateDecision } from '../services/securityEvidence';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { signTestSession } from './helpers/sessionToken';

let mockFsStacks: string[] = [];
const deployStack = vi.fn();
const evaluateDockerEndpoint = vi.fn();
const evaluateSecretVolumeUse = vi.fn();
const evaluateHookVolumeCleanup = vi.fn();
const createSharedRender = vi.fn(() => vi.fn());
const getContainersByStack = vi.fn();
const stopContainer = vi.fn();
const restartContainer = vi.fn();
const assertNoDockerEndpointContainers = vi.fn();
const enforcePolicyPreDeploy = vi.fn();
const invalidateNodeCaches = vi.fn();

vi.mock('../services/FileSystemService', () => ({
  FileSystemService: {
    getInstance: vi.fn(() => ({
      getStacks: vi.fn(async () => mockFsStacks),
    })),
  },
}));

vi.mock('../services/ComposeService', () => ({
  ComposeService: {
    getInstance: vi.fn(() => ({ deployStack, evaluateDockerEndpoint, evaluateSecretVolumeUse, evaluateHookVolumeCleanup, createSharedRender })),
  },
}));

vi.mock('../services/DockerController', () => ({
  default: {
    getInstance: vi.fn(() => ({
      getContainersByStack,
      stopContainer,
      restartContainer,
      assertNoDockerEndpointContainers,
    })),
  },
}));

vi.mock('../services/PolicyEnforcement', () => ({
  enforcePolicyPreDeploy,
}));

vi.mock('../helpers/cacheInvalidation', () => ({
  invalidateNodeCaches,
}));

let tmpDir: string;
let app: import('express').Express;
let authHeader: string;
let db: import('../services/DatabaseService').DatabaseService;
let LicenseService: typeof import('../services/LicenseService').LicenseService;
let activeBulkActions: typeof import('../routes/labels').activeBulkActions;
let StackOpLockService: typeof import('../services/StackOpLockService').StackOpLockService;
let labelCounter = 0;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ LicenseService } = await import('../services/LicenseService'));
  ({ activeBulkActions } = await import('../routes/labels'));
  ({ StackOpLockService } = await import('../services/StackOpLockService'));
  const { DatabaseService } = await import('../services/DatabaseService');
  db = DatabaseService.getInstance();
  authHeader = `Bearer ${signTestSession({ username: TEST_USERNAME }, TEST_JWT_SECRET, { expiresIn: '1m' })}`;
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
  // restoreAllMocks only resets spies; bare vi.fn() mocks keep their call
  // history across tests. Clear them all so each test sees a fresh slate
  // before its `.not.toHaveBeenCalled()` assertions run.
  vi.clearAllMocks();
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('paid');
  mockFsStacks = ['alpha', 'beta'];
  deployStack.mockResolvedValue(undefined);
  evaluateDockerEndpoint.mockResolvedValue(null);
  evaluateSecretVolumeUse.mockResolvedValue(null);
  evaluateHookVolumeCleanup.mockResolvedValue(null);
  getContainersByStack.mockResolvedValue([{ Id: 'container-1' }]);
  stopContainer.mockResolvedValue(undefined);
  restartContainer.mockResolvedValue(undefined);
  assertNoDockerEndpointContainers.mockResolvedValue(undefined);
  enforcePolicyPreDeploy.mockResolvedValue({ ok: true });
  activeBulkActions.clear();
  StackOpLockService.resetForTests();
  db.getDb().prepare('DELETE FROM stack_label_assignments').run();
  db.getDb().prepare('DELETE FROM stack_labels').run();
});

async function createAssignedLabel(stacks: string[] = ['alpha']) {
  const created = await request(app)
    .post('/api/labels')
    .set('Authorization', authHeader)
    .send({ name: `bulk-${++labelCounter}`, color: 'teal' });
  expect(created.status).toBe(201);

  for (const stack of stacks) {
    const assigned = await request(app)
      .put(`/api/stacks/${stack}/labels`)
      .set('Authorization', authHeader)
      .send({ labelIds: [created.body.id] });
    expect(assigned.status).toBe(200);
  }

  return created.body as { id: number; node_id: number; name: string; color: string };
}

describe('Stack Labels bulk actions', () => {
  it('deploys every existing stack assigned to the label', async () => {
    const label = await createAssignedLabel(['alpha']);

    const res = await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'deploy' });

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([{ stackName: 'alpha', success: true }]);
    expect(enforcePolicyPreDeploy).toHaveBeenCalledWith('alpha', label.node_id, expect.any(Object));
    expect(deployStack).toHaveBeenCalledWith('alpha', undefined, false, {
      source: 'labels',
      actor: TEST_USERNAME,
    }, undefined);
    expect(invalidateNodeCaches).toHaveBeenCalledWith(label.node_id);
  });

  it('reports partial Docker stop failures without aborting other stacks', async () => {
    const label = await createAssignedLabel(['alpha', 'beta']);
    getContainersByStack.mockImplementation(async (stackName: string) => {
      if (stackName === 'beta') throw new Error('socket permission denied');
      return [{ Id: `${stackName}-1` }];
    });

    const res = await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'stop' });

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { stackName: 'alpha', success: true },
      { stackName: 'beta', success: false, error: 'socket permission denied' },
    ]);
    expect(stopContainer).toHaveBeenCalledWith('alpha-1', { endpointGuard: 'batch-checked' });
    expect(invalidateNodeCaches).toHaveBeenCalledWith(label.node_id);
  });

  it('does not restart a container that a rollback kept', async () => {
    const label = await createAssignedLabel(['alpha']);
    getContainersByStack.mockResolvedValue([
      { Id: 'live', Names: ['/alpha-web-1'], State: 'running' },
      { Id: 'kept', Names: ['/alpha-web-1-replaced-0123456789ab'], State: 'exited' },
    ]);
    const res = await request(app).post(`/api/labels/${label.id}/action`).set('Authorization', authHeader).send({ action: 'restart' });
    expect(res.status).toBe(200);
    expect(restartContainer.mock.calls.map(([id]) => id)).toEqual(['live']);
  });

  it('refuses a stack whose containers include the Docker endpoint container before stopping any of them', async () => {
    const label = await createAssignedLabel(['alpha', 'beta']);
    getContainersByStack.mockImplementation(async (stackName: string) => [{ Id: `${stackName}-1` }, { Id: `${stackName}-proxy` }]);
    assertNoDockerEndpointContainers.mockImplementation(async (ids: string[]) => {
      if (ids.includes('alpha-proxy')) throw new Error('Service "socket-proxy" carries the Docker connection Sencho is using.');
    });

    const res = await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'stop' });

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { stackName: 'alpha', success: false, error: 'Service "socket-proxy" carries the Docker connection Sencho is using.' },
      { stackName: 'beta', success: true },
    ]);
    expect(assertNoDockerEndpointContainers).toHaveBeenCalledWith(['alpha-1', 'alpha-proxy'], 'stop');
    expect(stopContainer).not.toHaveBeenCalledWith('alpha-1', expect.anything());
    expect(stopContainer).toHaveBeenCalledWith('beta-1', { endpointGuard: 'batch-checked' });
  });

  it('refuses a restart whose stack includes the Docker endpoint container before restarting any of them', async () => {
    const label = await createAssignedLabel(['alpha']);
    getContainersByStack.mockResolvedValue([{ Id: 'alpha-1' }, { Id: 'alpha-proxy' }]);
    assertNoDockerEndpointContainers.mockRejectedValue(new Error('Service "socket-proxy" carries the Docker connection Sencho is using.'));

    const res = await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'restart' });

    expect(res.body.results).toEqual([
      { stackName: 'alpha', success: false, error: 'Service "socket-proxy" carries the Docker connection Sencho is using.' },
    ]);
    expect(assertNoDockerEndpointContainers).toHaveBeenCalledWith(['alpha-1', 'alpha-proxy'], 'restart');
    expect(restartContainer).not.toHaveBeenCalled();
  });

  it('reports a deploy the Docker endpoint guard refuses as a failed row carrying the reason', async () => {
    const label = await createAssignedLabel(['alpha']);
    const { DockerEndpointProtectedError } = await import('../helpers/dockerEndpointError');
    deployStack.mockRejectedValue(new DockerEndpointProtectedError({
      reason: 'provider',
      service: 'socket-proxy',
      message: 'Service "socket-proxy" carries the Docker connection Sencho is using.',
    }));

    const res = await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'deploy' });

    expect(res.body.results).toEqual([
      { stackName: 'alpha', success: false, error: 'Service "socket-proxy" carries the Docker connection Sencho is using.' },
    ]);
  });

  describe('dry run', () => {
    const refusal = { reason: 'provider', service: 'socket-proxy', message: 'Service "socket-proxy" carries the Docker connection Sencho is using.' };

    it.each([
      ['stop', { kind: 'stop' }],
      ['restart', { kind: 'restart' }],
      ['deploy', { kind: 'up' }],
    ] as const)('answers a %s the guard would refuse as a failure, without running it', async (action, mutation) => {
      const label = await createAssignedLabel(['alpha']);
      evaluateDockerEndpoint.mockResolvedValue(refusal);

      const res = await request(app)
        .post(`/api/labels/${label.id}/action`)
        .set('Authorization', authHeader)
        .send({ action, dryRun: true });

      expect(res.body.results).toEqual([{ stackName: 'alpha', success: false, error: refusal.message, dryRun: true }]);
      // A deploy dry run shares one render with the secret volume check.
      if (mutation.kind === 'up') expect(evaluateDockerEndpoint).toHaveBeenCalledWith('alpha', mutation, undefined, expect.any(Function));
      else expect(evaluateDockerEndpoint).toHaveBeenCalledWith('alpha', mutation);
      expect(deployStack).not.toHaveBeenCalled();
      expect(stopContainer).not.toHaveBeenCalled();
      expect(restartContainer).not.toHaveBeenCalled();
    });

    it('still answers success when the guard allows it', async () => {
      const label = await createAssignedLabel(['alpha']);

      const res = await request(app)
        .post(`/api/labels/${label.id}/action`)
        .set('Authorization', authHeader)
        .send({ action: 'stop', dryRun: true });

      expect(res.body.results).toEqual([{ stackName: 'alpha', success: true, dryRun: true }]);
    });
  });

  it('rejects a second bulk action while the node lock is held', async () => {
    const label = await createAssignedLabel(['alpha']);
    activeBulkActions.add(`bulk:${label.node_id}`);

    const res = await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'restart' });

    expect(res.status).toBe(429);
    expect(res.body.error).toContain('already running');
    expect(restartContainer).not.toHaveBeenCalled();
  });

  it('skips a stack whose per-stack lock is held by a manual operation', async () => {
    const label = await createAssignedLabel(['alpha', 'beta']);
    // A manual operation holds 'alpha'; the bulk deploy must not race it.
    StackOpLockService.getInstance().tryAcquire(label.node_id, 'alpha', 'update', 'admin');

    const res = await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'deploy' });

    expect(res.status).toBe(200);
    const alpha = res.body.results.find((r: { stackName: string }) => r.stackName === 'alpha');
    const beta = res.body.results.find((r: { stackName: string }) => r.stackName === 'beta');
    expect(alpha).toMatchObject({ stackName: 'alpha', success: false });
    expect(alpha.error).toContain('another operation (update) is already in progress');
    expect(beta).toEqual({ stackName: 'beta', success: true });
    // 'alpha' was skipped; only 'beta' reached ComposeService.
    expect(deployStack).toHaveBeenCalledTimes(1);
    expect(deployStack).toHaveBeenCalledWith('beta', undefined, false, {
      source: 'labels',
      actor: TEST_USERNAME,
    }, undefined);
  });

  it.each([false, true])('returns structured policy blocks without deploying (dryRun=%s)', async (dryRun) => {
    const label = await createAssignedLabel(['alpha']);
    const violations = [{ imageRef: 'nginx:latest', severity: 'CRITICAL', reasons: ['severity'] }];
    const evidence: EvidenceGateDecision = {
      outcome: 'allow',
      records: [{ source: 'vulnerability_scan', state: 'current', target: 'nginx:latest', collectedAt: 1234 }],
      applications: [],
      summary: '',
    };
    enforcePolicyPreDeploy.mockResolvedValue({
      ok: false,
      policy: {
        id: 3,
        name: 'block-criticals',
        max_severity: 'HIGH',
        block_on_severity: 1,
        block_on_kev: 0,
        block_on_fixable: 0,
      },
      violations,
      evidence,
    });

    const res = await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'deploy', dryRun });

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      {
        stackName: 'alpha',
        success: false,
        code: 'policy_blocked',
        error: expect.stringContaining('Policy "block-criticals" blocked deploy'),
        policy: {
          id: 3,
          name: 'block-criticals',
          maxSeverity: 'HIGH',
          blockOnSeverity: 1,
          blockOnKev: 0,
          blockOnFixable: 0,
        },
        violations,
        evidence,
        ...(dryRun ? { dryRun: true } : {}),
      },
    ]);
    expect(res.body.results[0].error).toContain('matched severity threshold');
    expect(enforcePolicyPreDeploy).toHaveBeenCalledWith('alpha', label.node_id, expect.any(Object));
    expect(deployStack).not.toHaveBeenCalled();
    expect(evaluateDockerEndpoint).not.toHaveBeenCalled();
    if (dryRun) expect(invalidateNodeCaches).not.toHaveBeenCalled();
  });

  it('returns structured post-pull policy blocks and continues deploying subsequent stacks', async () => {
    const label = await createAssignedLabel(['alpha', 'beta']);
    const { PulledCandidateBlockedError } = await import('../helpers/policyGate');
    const blocked = new PulledCandidateBlockedError({
      policy: {
        id: 4, name: 'pulled-image-gate', max_severity: 'HIGH',
        block_on_severity: 1, block_on_kev: 0, block_on_fixable: 0,
        node_id: label.node_id, node_identity: '', stack_pattern: '*',
        block_on_deploy: 1, enabled: 1, replicated_from_control: 0,
        created_at: 0, updated_at: 0,
      },
      violations: [{
        imageRef: 'nginx:latest', severity: 'CRITICAL', reasons: ['severity'],
        criticalCount: 1, highCount: 0, kevCount: 0, fixableCount: 0, scanId: 9,
      }],
      evidence: {
        outcome: 'allow',
        records: [{ source: 'vulnerability_scan', state: 'current', target: 'nginx:latest', collectedAt: 1234 }],
        applications: [], summary: '',
      },
    });
    deployStack.mockRejectedValueOnce(blocked);

    const res = await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'deploy' });

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      {
        stackName: 'alpha', success: false, error: blocked.message, code: 'policy_blocked',
        policy: {
          id: 4, name: 'pulled-image-gate', maxSeverity: 'HIGH',
          blockOnSeverity: 1, blockOnKev: 0, blockOnFixable: 0,
        },
        violations: blocked.gate.violations,
        evidence: blocked.gate.evidence,
      },
      { stackName: 'beta', success: true },
    ]);
    expect(deployStack).toHaveBeenCalledTimes(2);
    expect(deployStack).toHaveBeenNthCalledWith(2, 'beta', undefined, false, {
      source: 'labels', actor: TEST_USERNAME,
    }, undefined);
  });

  it.each([false, true])('omits unavailable policy-block evidence (dryRun=%s)', async (dryRun) => {
    const label = await createAssignedLabel(['alpha']);
    enforcePolicyPreDeploy.mockResolvedValue({
      ok: false,
      policy: { name: 'block-criticals', max_severity: 'HIGH' },
      violations: [{ imageRef: 'nginx:latest', severity: 'CRITICAL', reasons: ['severity'] }],
    });

    const res = await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'deploy', dryRun });

    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ code: 'policy_blocked', success: false });
    expect(res.body.results[0]).not.toHaveProperty('evidence');
    expect(deployStack).not.toHaveBeenCalled();
  });

  it('dry-run deploy reports success when the policy gate passes, without touching Docker', async () => {
    const label = await createAssignedLabel(['alpha']);
    enforcePolicyPreDeploy.mockResolvedValue({ ok: true });

    const res = await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'deploy', dryRun: true });

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { stackName: 'alpha', success: true, dryRun: true },
    ]);
    expect(enforcePolicyPreDeploy).toHaveBeenCalledWith('alpha', label.node_id, expect.any(Object));
    expect(deployStack).not.toHaveBeenCalled();
    expect(invalidateNodeCaches).not.toHaveBeenCalled();
  });

  it('dry-run deploy asks the gate not to record an allowed decision, because nothing is allowed', async () => {
    const label = await createAssignedLabel(['alpha']);

    await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'deploy', dryRun: true });
    expect(enforcePolicyPreDeploy).toHaveBeenLastCalledWith(
      'alpha', label.node_id, expect.objectContaining({ recordAllowedEvidence: false }),
    );

    await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'deploy' });
    expect(enforcePolicyPreDeploy).toHaveBeenLastCalledWith(
      'alpha', label.node_id, expect.objectContaining({ recordAllowedEvidence: true }),
    );
  });

  it('reports the evidence a stack was allowed on, per stack, for a real and a dry-run deploy', async () => {
    const label = await createAssignedLabel(['alpha']);
    enforcePolicyPreDeploy.mockResolvedValue({
      ok: true,
      bypassed: false,
      policy: { id: 3, name: 'prod-gate' },
      violations: [],
      evidence: {
        outcome: 'allow',
        records: [{ source: 'scanner_availability', state: 'unavailable', target: '(node)', collectedAt: null }],
        applications: [],
        summary: 'x',
      },
    });

    const real = await request(app).post(`/api/labels/${label.id}/action`).set('Authorization', authHeader).send({ action: 'deploy' });
    expect(real.body.results[0]).toMatchObject({
      stackName: 'alpha',
      success: true,
      policyEvidence: { policy: { name: 'prod-gate' }, bypassed: false },
    });

    const dry = await request(app).post(`/api/labels/${label.id}/action`).set('Authorization', authHeader).send({ action: 'deploy', dryRun: true });
    expect(dry.body.results[0].policyEvidence.evidence.records[0]).toMatchObject({ state: 'unavailable' });
  });

  it('dry-run stop reports per-stack success without dispatching real stops', async () => {
    const label = await createAssignedLabel(['alpha', 'beta']);

    const res = await request(app)
      .post(`/api/labels/${label.id}/action`)
      .set('Authorization', authHeader)
      .send({ action: 'stop', dryRun: true });

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { stackName: 'alpha', success: true, dryRun: true },
      { stackName: 'beta', success: true, dryRun: true },
    ]);
    expect(getContainersByStack).not.toHaveBeenCalled();
    expect(stopContainer).not.toHaveBeenCalled();
    expect(invalidateNodeCaches).not.toHaveBeenCalled();
  });
});
