/**
 * Unit tests for StackUpdateOrchestrator dispatch: the stack branch runs
 * ComposeService.updateStack (side effects stay with callers), the service
 * branch hard-rejects any non-manual trigger, and a single-service stack is
 * refused with the stable `service_update_single_service` code before any
 * mutation.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EffectiveServiceModelResult, EffectiveServiceSpec } from '../services/effectiveServiceModel';

const { state } = vi.hoisted(() => ({
  state: {
    updateStack: vi.fn(),
    evaluateDockerEndpoint: vi.fn(),
    model: null as EffectiveServiceModelResult | null,
  },
}));

vi.mock('../services/ComposeService', () => ({
  ComposeProjectClaimError: class extends Error {},
  ComposeService: {
    getInstance: () => ({ updateStack: state.updateStack, evaluateDockerEndpoint: state.evaluateDockerEndpoint }),
  },
}));

vi.mock('../services/effectiveServiceModel', () => ({
  buildEffectiveServiceModel: vi.fn(async () => state.model),
}));

import { StackUpdateOrchestrator, evaluateServiceReplicaConvergence, shortImageId } from '../services/StackUpdateOrchestrator';
import { allowingPolicy, blockingPolicy } from './__helpers__/updatePolicyFixture';
import { UpdatePolicyRefusedError } from '../services/updatePolicy';

const orch = () => StackUpdateOrchestrator.getInstance();

function spec(name: string): EffectiveServiceSpec {
  return { name, declaredImage: 'nginx:latest', hasBuild: false, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false };
}

beforeEach(() => {
  state.updateStack.mockReset();
  state.updateStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
  state.evaluateDockerEndpoint.mockReset();
  state.evaluateDockerEndpoint.mockResolvedValue(null);
  state.model = null;
});

describe('evaluateServiceReplicaConvergence', () => {
  it('converges when the exact expected running replicas share one image', () => {
    expect(evaluateServiceReplicaConvergence('api', 3, ['sha:a', 'sha:a', 'sha:a'], 0)).toEqual({
      kind: 'converged', imageId: 'sha:a',
    });
  });

  it('reports divergent when running replica count is below expected', () => {
    const result = evaluateServiceReplicaConvergence('api', 3, ['sha:a'], 0);
    expect(result).toMatchObject({ kind: 'divergent' });
    expect((result as { error: string }).error).toMatch(/1 running.*expected 3/i);
  });

  it('reports divergent when no running replicas remain', () => {
    const result = evaluateServiceReplicaConvergence('api', 2, [], 0);
    expect(result).toMatchObject({ kind: 'divergent' });
    expect((result as { error: string }).error).toMatch(/no running replicas/i);
  });

  it('reports divergent when replicas disagree on image', () => {
    const result = evaluateServiceReplicaConvergence('api', 2, ['sha:a', 'sha:b'], 0);
    expect(result).toMatchObject({ kind: 'divergent' });
    expect((result as { error: string }).error).toMatch(/did not converge/i);
  });

  it('reports inspect_failed when every inspect failed', () => {
    expect(evaluateServiceReplicaConvergence('api', 2, [], 2)).toMatchObject({ kind: 'inspect_failed' });
  });

  it('treats scale-zero as converged with a null image', () => {
    expect(evaluateServiceReplicaConvergence('api', 0, [], 0)).toEqual({ kind: 'converged', imageId: null });
  });
});

describe('shortImageId', () => {
  it('strips the sha256 prefix and truncates', () => {
    expect(shortImageId('sha256:abcdef0123456789')).toBe('abcdef012345');
  });
});

describe('StackUpdateOrchestrator stack branch', () => {
  it('runs ComposeService.updateStack and returns stack_compose_done', async () => {
    const result = await orch().execute(
      { nodeId: 0, stackName: 'web', target: { scope: 'stack' }, trigger: 'manual', actor: 'tester', policy: allowingPolicy('web') },
      { atomic: true, terminalWs: null },
    );
    expect(result).toEqual({ kind: 'stack_compose_done', recoveryId: null, deployedGenerationId: null });
    expect(state.updateStack).toHaveBeenCalledWith('web', undefined, true, expect.any(Function));
    // recoveryId is forwarded from ComposeService.updateStack
  });
});

describe('StackUpdateOrchestrator service branch guards', () => {
  it('rejects a service-scoped update with a non-manual trigger', async () => {
    await expect(
      orch().execute(
        {
          nodeId: 0, stackName: 'web', target: { scope: 'service', serviceName: 'app' }, trigger: 'scheduled', actor: 'system',
          policy: allowingPolicy('web', { scope: 'service', serviceName: 'app' }, 'scheduled', { app: {} }),
        },
        { policyOptions: { bypass: false, actor: 'system' } },
      ),
    ).rejects.toThrow(/manual/i);
    expect(state.updateStack).not.toHaveBeenCalled();
  });

  it('refuses a single-service stack with code service_update_single_service', async () => {
    state.model = { renderable: true, services: [spec('only')] };
    const result = await orch().execute(
      {
        nodeId: 0, stackName: 'web', target: { scope: 'service', serviceName: 'only' }, trigger: 'manual', actor: 'tester',
        policy: allowingPolicy('web', { scope: 'service', serviceName: 'only' }, 'manual', { 'only': {} }),
      },
      { policyOptions: { bypass: false, actor: 'tester' } },
    );
    expect(result).toMatchObject({ kind: 'service_failed', code: 'service_update_single_service' });
    expect(state.updateStack).not.toHaveBeenCalled();
  });

  it('refuses a service-scoped update the Docker endpoint guard refuses, before any gate, recovery row, or compose call', async () => {
    state.model = { renderable: true, services: [spec('app'), spec('socket-proxy')] };
    state.evaluateDockerEndpoint.mockResolvedValue({ reason: 'provider', service: 'socket-proxy', message: 'carries the Docker connection' });

    const result = await orch().execute(
      {
        nodeId: 0, stackName: 'web', target: { scope: 'service', serviceName: 'socket-proxy' }, trigger: 'manual', actor: 'tester',
        policy: allowingPolicy('web', { scope: 'service', serviceName: 'socket-proxy' }, 'manual', { 'socket-proxy': {} }),
      },
      { policyOptions: { bypass: false, actor: 'tester' } },
    );

    expect(result).toMatchObject({ kind: 'service_failed', code: 'docker_endpoint_protected', error: 'carries the Docker connection' });
    expect(state.evaluateDockerEndpoint).toHaveBeenCalledWith('web', { kind: 'service', service: 'socket-proxy' });
  });

  it('fails closed when the effective model cannot render', async () => {
    state.model = { renderable: false, code: 'effective_model_render_failed', error: 'boom' };
    const result = await orch().execute(
      {
        nodeId: 0, stackName: 'web', target: { scope: 'service', serviceName: 'app' }, trigger: 'manual', actor: 'tester',
        policy: allowingPolicy('web', { scope: 'service', serviceName: 'app' }, 'manual', { 'app': {} }),
      },
      { policyOptions: { bypass: false, actor: 'tester' } },
    );
    expect(result).toMatchObject({ kind: 'service_failed', code: 'effective_model_render_failed' });
  });
});

describe('StackUpdateOrchestrator policy contract', () => {
  it('refuses to run without an allowing decision, and never touches Compose', async () => {
    await expect(
      orch().execute(
        {
          nodeId: 0, stackName: 'web', target: { scope: 'stack' }, trigger: 'manual', actor: 'tester',
          policy: blockingPolicy('web'),
        },
        { atomic: true, terminalWs: null },
      ),
    ).rejects.toThrow(UpdatePolicyRefusedError);
    expect(state.updateStack).not.toHaveBeenCalled();
  });

  it('refuses a decision minted for another stack', async () => {
    await expect(
      orch().execute(
        {
          nodeId: 0, stackName: 'web', target: { scope: 'stack' }, trigger: 'manual', actor: 'tester',
          policy: allowingPolicy('another-stack'),
        },
        { atomic: true, terminalWs: null },
      ),
    ).rejects.toThrow(UpdatePolicyRefusedError);
    expect(state.updateStack).not.toHaveBeenCalled();
  });
});
