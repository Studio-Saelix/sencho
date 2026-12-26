/**
 * The Docker endpoint guard inside the service-scoped update and restore paths
 * of StackUpdateOrchestrator: the up-front refusal leaves nothing behind, and a
 * refusal raised inside the Compose call (the in-lock re-check) keeps its code
 * instead of becoming a generic compose failure.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EffectiveServiceModelResult, EffectiveServiceSpec } from '../services/effectiveServiceModel';
import { allowingPolicy, blockingPolicy } from './__helpers__/updatePolicyFixture';

const { state } = vi.hoisted(() => ({
  state: {
    evaluateDockerEndpoint: vi.fn(),
    updateService: vi.fn(),
    assertUpProjectClaimSafe: vi.fn(),
    recreateServiceFromLocal: vi.fn(),
    prepare: vi.fn(),
    claim: vi.fn(),
    reactivate: vi.fn(),
    invalidate: vi.fn(),
    createIfEligible: vi.fn(),
    tag: vi.fn(),
    capturedGate: vi.fn(),
    servicePlatforms: vi.fn(),
    imageGate: vi.fn(),
    /** The variants the node holds of the captured image; the first is the daemon's default. */
    variants: [] as string[],
    model: null as EffectiveServiceModelResult | null,
    /** The image each tag names on the node. */
    tags: {} as Record<string, string>,
  },
}));

vi.mock('../services/ComposeService', () => ({
  ComposeProjectClaimError: class extends Error { code = 'project_claim_conflict'; },
  ComposeService: {
    getInstance: () => ({
      assertUpProjectClaimSafe: state.assertUpProjectClaimSafe,
      evaluateDockerEndpoint: state.evaluateDockerEndpoint,
      updateService: state.updateService,
      recreateServiceFromLocal: state.recreateServiceFromLocal,
      servicePlatforms: state.servicePlatforms,
    }),
  },
}));

vi.mock('../services/effectiveServiceModel', () => ({
  buildEffectiveServiceModel: vi.fn(async () => state.model),
}));

// Reads the labels of the real project, which these tests do not have.
vi.mock('../services/updatePolicy', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/updatePolicy')>(),
  assertUpdatePolicyUnchanged: async () => undefined,
}));

vi.mock('../services/StackUpdateRecoveryService', () => ({
  StackUpdateRecoveryService: {
    getInstance: () => ({ isRestoredCurrentPinActive: () => false }),
  },
}));

vi.mock('../services/HealthGateService', () => ({
  HealthGateService: { getInstance: () => ({ prepare: state.prepare }) },
}));

vi.mock('../services/AutoHealService', () => ({
  AutoHealService: { getInstance: () => ({ suppress: vi.fn(), clearSuppress: vi.fn() }) },
}));

vi.mock('../services/PolicyEnforcement', () => ({
  enforcePolicyForImageRefs: state.imageGate,
  enforcePolicyForCapturedImages: state.capturedGate,
}));

vi.mock('../services/DockerController', () => ({
  default: {
    getInstance: () => ({
      getDocker: () => ({
        listContainers: vi.fn().mockResolvedValue([]),
        getImage: (ref: string) => ({
          inspect: async () => (ref in state.tags ? { Id: state.tags[ref], RepoDigests: [] } : state.variants.length === 0 ? { Id: 'sha256:held', RepoDigests: [] } : {
            Id: 'sha256:held', RepoDigests: ['registry.example.com/proxy@sha256:held'],
            Os: state.variants[0].split('/')[0], Architecture: state.variants[0].split('/')[1],
          }),
          tag: state.tag,
        }),
        modem: {
          dial: (_options: unknown, done: (error: unknown, data: unknown) => void) => done(null, {
            Manifests: state.variants.map((platform) => ({
              Kind: 'image', Available: true,
              ImageData: { Platform: { os: platform.split('/')[0], architecture: platform.split('/')[1] } },
            })),
          }),
        },
      }),
    }),
  },
}));

vi.mock('../services/ServiceUpdateRecoveryService', () => ({
  ServiceUpdateRecoveryService: {
    getInstance: () => ({
      get: () => ({
        id: 'rec-1',
        node_id: 0,
        stack_name: 'web',
        service_name: 'socket-proxy',
        status: 'active',
        majority_image_id: 'sha256:held',
        declared_image_ref: 'proxy:1',
        replicas_json: JSON.stringify([{ imageId: 'sha256:held', repoDigest: null, imageRef: 'proxy:1' }]),
      }),
      claim: state.claim,
      startClaimRenewal: vi.fn(),
      stopClaimRenewal: vi.fn(),
      reactivate: state.reactivate,
      invalidate: state.invalidate,
      createIfEligible: state.createIfEligible,
    }),
  },
}));

import { StackUpdateOrchestrator } from '../services/StackUpdateOrchestrator';
import { DockerEndpointProtectedError } from '../helpers/dockerEndpointError';
import { ComposeProjectClaimError } from '../services/ComposeService';

const orch = () => StackUpdateOrchestrator.getInstance();
const policyOptions = { bypass: false, actor: 'tester' };
const refusal = { reason: 'provider' as const, service: 'socket-proxy', message: 'Service "socket-proxy" carries the Docker connection.' };

function spec(name: string): EffectiveServiceSpec {
  return { name, declaredImage: 'proxy:1', hasBuild: false, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false };
}

const ctx = {
  nodeId: 0, stackName: 'web', target: { scope: 'service' as const, serviceName: 'socket-proxy' }, trigger: 'manual' as const, actor: 'tester',
  // The brand can only come from the evaluator, so the fixture policy is minted
  // through it against a model that contains the target service.
  policy: allowingPolicy('web', { scope: 'service', serviceName: 'socket-proxy' }, 'manual', { 'socket-proxy': {} }),
};

beforeEach(() => {
  vi.clearAllMocks();
  state.model = { renderable: true, services: [spec('app'), spec('socket-proxy')] };
  state.evaluateDockerEndpoint.mockResolvedValue(null);
  state.updateService.mockResolvedValue(undefined);
  state.assertUpProjectClaimSafe.mockResolvedValue(undefined);
  state.recreateServiceFromLocal.mockResolvedValue(undefined);
  state.prepare.mockResolvedValue({ prepareToken: 'tok', snapshotOk: true });
  state.claim.mockReturnValue({ id: 'rec-1' });
  state.createIfEligible.mockReturnValue({ eligible: false });
  state.tag.mockResolvedValue(undefined);
  state.variants = [];
  state.tags = { 'proxy:1': 'sha256:updated', 'proxy:2': 'sha256:other' };
  state.servicePlatforms.mockResolvedValue(new Map());
  state.capturedGate.mockResolvedValue({ ok: true, bypassed: false, violations: [] });
  state.imageGate.mockResolvedValue({ ok: true, bypassed: false, violations: [] });
});

describe('service-scoped update', () => {
  it('keeps the refusal code when the guard refuses inside the compose call, without a generic compose failure', async () => {
    state.updateService.mockRejectedValue(new DockerEndpointProtectedError(refusal));

    const result = await orch().execute(ctx, { policyOptions });

    expect(result).toMatchObject({
      kind: 'service_failed',
      code: 'docker_endpoint_protected',
      error: refusal.message,
      mutationStage: 'compose',
    });
  });

  it('throws a data restore fence refusal inside the compose call as itself, for the route to answer as the fence', async () => {
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    const fence = new DataRestoreFenceError('/srv/data', 'browse', 'directory');
    state.updateService.mockRejectedValue(fence);

    await expect(orch().execute(ctx, { policyOptions })).rejects.toBe(fence);
  });

  it('still reports any other compose error as a compose failure', async () => {
    state.updateService.mockRejectedValue(new Error('pull access denied'));

    const result = await orch().execute(ctx, { policyOptions });

    expect(result).toMatchObject({ kind: 'service_failed', code: 'service_update_compose_failed', error: 'pull access denied' });
  });

  it('refuses up front, before the gate is prepared or any compose call', async () => {
    state.evaluateDockerEndpoint.mockResolvedValue(refusal);

    const result = await orch().execute(ctx, { policyOptions });

    expect(result).toMatchObject({ kind: 'service_failed', code: 'docker_endpoint_protected' });
    expect(state.prepare).not.toHaveBeenCalled();
    expect(state.updateService).not.toHaveBeenCalled();
  });
});

describe('a service with hooks', () => {
  const refused = { ok: false, bypassed: false, violations: [], policy: { name: 'no-criticals' } };

  beforeEach(() => {
    state.model = { renderable: true, services: [spec('app'), { ...spec('socket-proxy'), hookImages: ['hook:1'] }] };
  });

  it('asks the policy about the images of the hooks before an update', async () => {
    state.imageGate.mockResolvedValue(refused);

    const result = await orch().execute(ctx, { policyOptions });

    expect(state.imageGate.mock.calls[0].slice(0, 3)).toEqual(['web', 0, ['proxy:1', 'hook:1']]);
    expect(result).toMatchObject({ kind: 'service_failed', code: 'policy_blocked' });
    expect(state.updateService).not.toHaveBeenCalled();
  });

  it('asks it about the service that is updated, and about no other', async () => {
    state.imageGate.mockResolvedValue(refused);

    await orch().execute(ctx, { policyOptions });

    expect(state.imageGate.mock.calls[0][6]).toMatchObject({ renderable: true, services: [{ name: 'socket-proxy' }] });
    expect(state.imageGate.mock.calls[0][6].services).toHaveLength(1);
  });

  it('asks it about what the node starts for them before a restore when the platform of the service is unreadable', async () => {
    state.variants = ['linux/amd64', 'linux/386'];
    state.servicePlatforms.mockResolvedValue(new Map([['socket-proxy', { platform: 'linux/unknown', hook: true }]]));
    state.capturedGate.mockResolvedValue(refused);

    await orch().restore({ ...ctx, recoveryId: 'rec-1' } as never, { policyOptions } as never);

    expect(state.capturedGate.mock.calls[0][2]).toEqual([
      { ref: 'sha256:held', platform: null, names: ['proxy:1'], unproven: expect.any(String) },
      { ref: 'sha256:held', platform: null, names: ['proxy:1'] },
      { ref: 'hook:1', platform: null, names: ['hook:1'] },
    ]);
  });

  it('asks the policy about what the node starts for them before a restore', async () => {
    state.variants = ['linux/amd64', 'linux/386'];
    state.servicePlatforms.mockResolvedValue(new Map([['socket-proxy', { platform: 'linux/386', hook: true }]]));
    state.capturedGate.mockResolvedValue(refused);

    const result = await orch().restore({ ...ctx, recoveryId: 'rec-1' } as never, { policyOptions } as never);

    expect(state.capturedGate.mock.calls[0][2]).toEqual([
      { ref: 'registry-1.docker.io/library/proxy@sha256:held', platform: 'linux/386', names: ['proxy:1'] },
      { ref: 'sha256:held', platform: null, names: ['proxy:1'] },
      { ref: 'hook:1', platform: null, names: ['hook:1'] },
    ]);
    expect(result).toMatchObject({ kind: 'service_failed', code: 'policy_blocked' });
    expect(state.recreateServiceFromLocal).not.toHaveBeenCalled();
  });
});

describe('a Compose project another stack or folder holds', () => {
  const restoreOptions = { policyOptions, recoveryId: 'rec-1' };
  const claim = () => new ComposeProjectClaimError('the project belongs to another folder');

  it('refuses a service update before the recovery row, the gate or Compose', async () => {
    state.assertUpProjectClaimSafe.mockRejectedValue(claim());

    const result = await orch().execute(ctx, { policyOptions });

    expect(result).toMatchObject({ kind: 'service_failed', code: 'project_claim_conflict', error: 'the project belongs to another folder' });
    expect(state.createIfEligible).not.toHaveBeenCalled();
    expect(state.prepare).not.toHaveBeenCalled();
    expect(state.updateService).not.toHaveBeenCalled();
  });

  it('refuses a service restore before the claim, the retag or Compose', async () => {
    state.assertUpProjectClaimSafe.mockRejectedValue(claim());

    const result = await orch().restore(ctx, restoreOptions);

    expect(result).toMatchObject({ kind: 'service_failed', code: 'project_claim_conflict', recoveryId: 'rec-1' });
    expect(state.claim).not.toHaveBeenCalled();
    expect(state.tag).not.toHaveBeenCalled();
    expect(state.recreateServiceFromLocal).not.toHaveBeenCalled();
  });

  it('keeps the code when the project is taken between the first check and Compose', async () => {
    state.updateService.mockRejectedValue(claim());
    state.recreateServiceFromLocal.mockRejectedValue(claim());

    expect(await orch().execute(ctx, { policyOptions })).toMatchObject({ kind: 'service_failed', code: 'project_claim_conflict' });
    expect(await orch().restore(ctx, restoreOptions)).toMatchObject({ kind: 'service_failed', code: 'project_claim_conflict' });
    expect(state.reactivate).toHaveBeenCalledWith('rec-1');
  });

  it('does not take a failed check for a refusal', async () => {
    state.assertUpProjectClaimSafe.mockRejectedValue(new Error('daemon unreachable'));

    await expect(orch().execute(ctx, { policyOptions })).rejects.toThrow('daemon unreachable');
    expect(state.updateService).not.toHaveBeenCalled();
  });
});

describe('service-scoped restore', () => {
  const restoreOptions = { policyOptions, recoveryId: 'rec-1' };

  it.each([
    ['the variant the live project gives the service', new Map([['socket-proxy', { platform: 'linux/386', hook: false }]]),
      { ref: 'registry-1.docker.io/library/proxy@sha256:held', platform: 'linux/386', names: ['proxy:1'] }],
    ['the image as the daemon reads it when that is the variant it starts', new Map([['socket-proxy', { platform: null, hook: false }]]),
      { ref: 'sha256:held', platform: null, names: ['proxy:1'] }],
    ['an unproven variant when the project cannot say', new Map(),
      { ref: 'sha256:held', platform: null, names: ['proxy:1'], unproven: expect.stringContaining('could not be established') }],
  ])('asks the policy about %s, and a refusal comes before the claim', async (_name, platforms, target) => {
    state.variants = ['linux/amd64', 'linux/386'];
    state.servicePlatforms.mockResolvedValue(platforms);
    state.capturedGate.mockResolvedValue({ ok: false, bypassed: false, violations: [], policy: { name: 'no-criticals' } });

    const result = await orch().restore({ ...ctx, recoveryId: 'rec-1' } as never, { policyOptions } as never);

    expect(state.capturedGate).toHaveBeenCalledWith('web', 0, [target], policyOptions);
    expect(result).toMatchObject({ kind: 'service_failed', code: 'policy_blocked' });
    expect(state.claim).not.toHaveBeenCalled();
    expect(state.tag).not.toHaveBeenCalled();
  });

  it('refuses up front, before the claim, the retag, or the gate', async () => {
    state.evaluateDockerEndpoint.mockResolvedValue(refusal);

    const result = await orch().restore(ctx, restoreOptions);

    expect(result).toMatchObject({ kind: 'service_failed', code: 'docker_endpoint_protected', error: refusal.message, recoveryId: 'rec-1' });
    expect(state.claim).not.toHaveBeenCalled();
    expect(state.tag).not.toHaveBeenCalled();
    expect(state.prepare).not.toHaveBeenCalled();
    expect(state.recreateServiceFromLocal).not.toHaveBeenCalled();
  });

  it('keeps the refusal code when the guard refuses inside the recreate, and gives the claimed recovery back', async () => {
    state.recreateServiceFromLocal.mockRejectedValue(new DockerEndpointProtectedError(refusal));

    const result = await orch().restore(ctx, restoreOptions);

    expect(result).toMatchObject({
      kind: 'service_failed',
      code: 'docker_endpoint_protected',
      error: refusal.message,
      mutationStage: 'compose',
      recoveryId: 'rec-1',
    });
    // The snapshot was claimed before the refusal; it must be restorable again.
    expect(state.reactivate).toHaveBeenCalledWith('rec-1');
    expect(state.invalidate).not.toHaveBeenCalled();
  });

  it('throws a data restore fence refusal inside the recreate as itself, and gives the claimed recovery back', async () => {
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    const fence = new DataRestoreFenceError('/srv/data', 'browse', 'directory');
    state.recreateServiceFromLocal.mockRejectedValue(fence);

    await expect(orch().restore(ctx, restoreOptions)).rejects.toBe(fence);
    expect(state.reactivate).toHaveBeenCalledWith('rec-1');
  });

  it('retags the recovery image only through the recreate, which runs it once its up is admitted', async () => {
    const order: string[] = [];
    state.tag.mockImplementation(async () => { order.push('tag'); });
    state.recreateServiceFromLocal.mockImplementation(async (_stack: string, _service: string, _ws: unknown, beforeUp?: () => Promise<void>) => {
      order.push('admitted');
      await beforeUp?.();
      order.push('up');
    });

    await orch().restore(ctx, restoreOptions);

    expect(order).toEqual(['admitted', 'tag', 'up']);
  });

  it('leaves the declared tag where it was when the recreate is refused before its retag step, the fence or a failed render', async () => {
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    const fence = new DataRestoreFenceError('/srv/data', 'browse', 'directory');
    state.recreateServiceFromLocal.mockRejectedValue(fence);
    await expect(orch().restore(ctx, restoreOptions)).rejects.toBe(fence);
    state.recreateServiceFromLocal.mockRejectedValue(new Error('could not render'));
    await expect(orch().restore(ctx, restoreOptions)).resolves.toMatchObject({ code: 'restore_compose_failed' });
    expect(state.tag).not.toHaveBeenCalled();
  });

  it('reports a failed retag as a retag failure, not as a compose failure, and gives the claimed recovery back', async () => {
    state.tag.mockRejectedValue(new Error('image gone'));
    state.recreateServiceFromLocal.mockImplementation(async (_stack: string, _service: string, _ws: unknown, beforeUp?: () => Promise<void>) => {
      await beforeUp?.();
    });

    const result = await orch().restore(ctx, restoreOptions);

    expect(result).toMatchObject({
      kind: 'service_failed',
      code: 'restore_retag_failed',
      error: 'image gone',
      mutationStage: 'retag',
      recoveryId: 'rec-1',
    });
    expect(state.reactivate).toHaveBeenCalledWith('rec-1');
  });

  it('still reports any other recreate error as a restore compose failure', async () => {
    state.recreateServiceFromLocal.mockRejectedValue(new Error('no such image'));

    const result = await orch().restore(ctx, restoreOptions);

    expect(result).toMatchObject({ kind: 'service_failed', code: 'restore_compose_failed', error: 'no such image' });
  });
});

describe('the image the Compose file names', () => {
  const restoreOptions = { policyOptions, recoveryId: 'rec-1' };
  const files = (over: Partial<EffectiveServiceSpec>): EffectiveServiceModelResult =>
    ({ renderable: true, services: [spec('app'), { ...spec('socket-proxy'), ...over }] });
  const refused = { kind: 'service_failed', code: 'service_image_changed' };
  /** Runs the step before `up` once `change` happened, and records whether `up` came. */
  const composeRuns = (change: () => void) => {
    const run = { started: false };
    const compose = async (...args: unknown[]) => {
      change();
      await (args.at(-1) as () => Promise<void>)();
      run.started = true;
    };
    state.updateService.mockImplementation(compose);
    state.recreateServiceFromLocal.mockImplementation(compose);
    return run;
  };

  it.each<[string, Partial<EffectiveServiceSpec>]>([
    ['another tag', { declaredImage: 'proxy:2' }],
    ['no image', { declaredImage: null, hasBuild: true }],
  ])('refuses a restore before the policy, the claim and Compose when it is %s', async (_name, over) => {
    state.model = files(over);

    expect(await orch().restore(ctx, restoreOptions)).toMatchObject({ ...refused, recoveryId: 'rec-1' });
    expect(state.capturedGate).not.toHaveBeenCalled();
    expect(state.claim).not.toHaveBeenCalled();
    expect(state.recreateServiceFromLocal).not.toHaveBeenCalled();
  });

  it('moves no tag for a restore when it already means the previous image', async () => {
    state.tags['proxy:2'] = 'sha256:held';
    state.model = files({ declaredImage: 'proxy:2' });
    const run = composeRuns(() => undefined);

    await orch().restore(ctx, restoreOptions);

    expect(run.started).toBe(true);
    expect(state.tag).not.toHaveBeenCalled();
  });

  it('starts nothing for a restore when that name moves to another image after the policy judged it', async () => {
    state.tags['proxy:2'] = 'sha256:held';
    state.model = files({ declaredImage: 'proxy:2' });
    const run = composeRuns(() => { state.tags['proxy:2'] = 'sha256:other'; });

    expect(await orch().restore(ctx, restoreOptions)).toMatchObject(refused);
    expect(run.started).toBe(false);
  });

  it.each<[string, () => void]>([
    ['image', () => { state.model = files({ declaredImage: 'proxy:2', hookImages: ['hook:1'] }); }],
    ['hook image', () => { state.model = files({ hookImages: ['hook:2'] }); }],
    ['image a hook tag names', () => { state.tags['hook:1'] = 'sha256:other'; }],
    ['platform', () => { state.servicePlatforms.mockResolvedValue(new Map([['socket-proxy', { platform: 'linux/386', hook: false }]])); }],
    ['use of its own image by a hook', () => { state.servicePlatforms.mockResolvedValue(new Map([['socket-proxy', { platform: null, hook: true }]])); }],
  ])('starts nothing when the %s changes after the policy judged it', async (_name, change) => {
    state.servicePlatforms.mockResolvedValue(new Map([['socket-proxy', { platform: null, hook: false }]]));
    state.model = files({ hookImages: ['hook:1'] });
    const run = composeRuns(change);

    expect(await orch().restore(ctx, restoreOptions)).toMatchObject(refused);
    expect(run.started).toBe(false);
    expect(state.tag).not.toHaveBeenCalled();
    expect(state.reactivate).toHaveBeenCalledWith('rec-1');
  });

  it.each<[string, boolean, () => void]>([
    ['the image of a service it pulls', false, () => { state.model = files({ declaredImage: 'proxy:2', hookImages: ['hook:1'] }); }],
    ['the platform of a service it pulls', false, () => { state.servicePlatforms.mockResolvedValue(new Map([['socket-proxy', { platform: 'linux/386', hook: false }]])); }],
    ['the use of its own image by a hook', false, () => { state.servicePlatforms.mockResolvedValue(new Map([['socket-proxy', { platform: null, hook: true }]])); }],
    ['the image of a hook of a service it builds', true, () => { state.tags['hook:1'] = 'sha256:other'; }],
  ])('starts nothing for an update when %s changes after the policy judged it', async (_name, hasBuild, change) => {
    state.model = files({ hasBuild, hookImages: ['hook:1'] });
    state.servicePlatforms.mockResolvedValue(new Map([['socket-proxy', { platform: null, hook: false }]]));
    const run = composeRuns(change);

    expect(await orch().execute(ctx, { policyOptions })).toMatchObject(refused);
    expect(run.started).toBe(false);
  });

  const judgedAs = (subject: 'installed' | 'candidate') => ({
    ok: true, bypassed: false, violations: [],
    evidence: { records: [{ source: 'vulnerability_scan', state: 'current', target: 'proxy:1', collectedAt: 1, subject }] },
  });

  it('starts nothing for an update when its tag moves after the policy judged the image the node held', async () => {
    state.imageGate.mockResolvedValue(judgedAs('installed'));
    const run = composeRuns(() => { state.tags['proxy:1'] = 'sha256:other'; });

    expect(await orch().execute(ctx, { policyOptions })).toMatchObject(refused);
    expect(run.started).toBe(false);
  });

  it.each([
    ['the policy judged the image of the registry', judgedAs('candidate')],
    ['no policy judged an image', { ok: true, bypassed: false, violations: [] }],
  ])('goes on with an update that pulls another image when %s', async (_name, gate) => {
    state.imageGate.mockResolvedValue(gate);
    const run = composeRuns(() => { state.tags['proxy:1'] = 'sha256:pulled'; });

    await orch().execute(ctx, { policyOptions });

    expect(run.started).toBe(true);
  });

  it('goes on with an update to a digest the node did not hold', async () => {
    const pinned = 'proxy@sha256:abc';
    state.tags[pinned] = 'sha256:before';
    state.model = files({ declaredImage: pinned });
    const gate = judgedAs('installed');
    gate.evidence.records[0].target = pinned;
    state.imageGate.mockResolvedValue(gate);
    const run = composeRuns(() => { state.tags[pinned] = 'sha256:pulled'; });

    await orch().execute(ctx, { policyOptions });

    expect(run.started).toBe(true);
  });

  it.each<[string, string | null, string]>([
    ['declares', 'proxy:1', 'proxy:1'],
    ['leaves to Compose to name', null, 'project-socket-proxy'],
  ])('goes on with an update when a hook runs the image just built, which the service %s', async (_name, declaredImage, name) => {
    const model = files({ declaredImage, hasBuild: true, hookImages: ['hook:1'] });
    state.model = { ...model, projectName: 'project' } as EffectiveServiceModelResult;
    const run = composeRuns(() => { state.tags[name] = 'sha256:built'; state.tags['hook:1'] = 'sha256:built'; });

    await orch().execute(ctx, { policyOptions });

    expect(run.started).toBe(true);
  });

  it.each([true, false])('goes on with an update when nothing changes (builds its image: %s)', async (hasBuild) => {
    state.model = files({ hasBuild, hookImages: ['hook:1'] });
    const run = composeRuns(() => undefined);

    await orch().execute(ctx, { policyOptions });

    expect(run.started).toBe(true);
  });
});

describe('policy contract on the service branch', () => {
  it('reports a non-allowing decision as update_policy_blocked, not as a Compose failure', async () => {
    const result = await orch().execute(
      { ...ctx, policy: blockingPolicy('web', { scope: 'service', serviceName: 'socket-proxy' }) },
      { policyOptions },
    );

    expect(result).toMatchObject({ kind: 'service_failed', code: 'update_policy_blocked' });
    expect(state.updateService).not.toHaveBeenCalled();
  });
});
