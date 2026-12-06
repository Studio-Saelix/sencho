import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  meta: vi.fn(), target: vi.fn(), checks: vi.fn(), fetch: vi.fn(), prepare: vi.fn(),
  authorize: vi.fn(), inspect: vi.fn(), roster: vi.fn(), recheck: vi.fn(),
}));
vi.mock('../services/NodeRegistry', () => ({ NodeRegistry: { getInstance: () => ({ probeRemoteMeta: mocks.meta, getProxyTarget: mocks.target, getNode: () => ({ name: 'node-b' }) }) } }));
vi.mock('../services/ImageUpdateService', () => ({ ImageUpdateService: { isChecksEnabled: mocks.checks } }));
vi.mock('../services/LicenseService', () => ({ LicenseService: { getInstance: () => ({ getProxyHeaders: () => ({ tier: 'community' }) }) } }));
vi.mock('../services/license-headers', () => ({ PROXY_TIER_HEADER: 'x-proxy-tier' }));
vi.mock('../helpers/registryDeliveryOutbound', () => ({ prepareOutboundRegistryDeliveryBody: mocks.prepare, throwRegistryDeliveryRefusal: () => { throw new Error('delivery refused'); } }));
vi.mock('../utils/outboundTarget', () => ({ safeRemoteFetch: mocks.fetch }));
vi.mock('../services/hubPostUpdateVerification', () => ({ awaitHubPostUpdateVerification: mocks.recheck }));
import { AutoUpdateRemoteCoordinator } from '../services/AutoUpdateRemoteCoordinator';
import type { ImageCheckResult } from '../services/ImageUpdateService';

const CAPABLE = { kind: 'ok' as const, meta: { capabilities: ['remote-image-inspect-v1', 'remote-auto-update-checked-v1', 'sencho-label-policy-v1'] } };
const TARGET = { apiUrl: 'https://node.example', apiToken: 'token', trustedLoopback: true };
const FACTS = {
  name: 'web', model: { renderable: true as const }, services: [], observationToken: 'observation',
  images: [{ ref: 'nginx:1', localDigests: [], platform: { os: 'linux', architecture: 'amd64' }, emptyReason: 'none' as const }],
};
const scanner = () => ({ inspectRemoteStack: mocks.inspect, getRemoteRoster: mocks.roster, recheckRemoteStack: mocks.recheck });
const input = () => ({ nodeId: 2, selection: { target: 'web' } as const, caller: { kind: 'scheduled' as const, authorizeAll: mocks.authorize }, scanner: scanner() });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.meta.mockResolvedValue(CAPABLE);
  mocks.target.mockReturnValue(TARGET);
  mocks.checks.mockReturnValue(true);
  mocks.prepare.mockImplementation(async ({ body }) => ({ ok: true, body, augmented: false }));
  mocks.inspect.mockImplementation(async (_node: number, stack: string) => ({
    facts: { ...FACTS, name: stack }, imageResults: new Map([['nginx:1', { hasUpdate: true, digestUpdate: true, checkStatus: 'ok' }]]),
  }));
  mocks.fetch.mockImplementation(async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    return new Response(JSON.stringify({ contractVersion: 1, stack: body.stack, result: 'applied', applied: true, healthGateId: 'health' }), { status: 200 });
  });
  mocks.recheck.mockResolvedValue({ status: 'verified', source: 'hub_authority', completedAt: 1, detail: null });
});
afterEach(() => { vi.useRealTimers(); });

describe('remote automatic update coordinator', () => {
  it('authorizes the roster, applies once, verifies once, and reports the stable message', async () => {
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(mocks.authorize).toHaveBeenCalledTimes(1);
    expect(mocks.inspect).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(mocks.fetch.mock.calls[0][1].body));
    expect(body).toMatchObject({ contractVersion: 1, stack: 'web', digestUpdateImages: ['nginx:1'], observationToken: 'observation' });
    expect(result).toEqual({ handled: true, result: 'Stack "web": updated (nginx:1).', applied: true });
  });

  it('expands the wildcard from the roster and authorizes every stack before work', async () => {
    mocks.roster.mockResolvedValue(['web', 'api']);
    const result = await new AutoUpdateRemoteCoordinator().execute({ ...input(), selection: { target: '*' } });
    expect(mocks.authorize).toHaveBeenCalledWith(2, ['web', 'api']);
    expect(mocks.inspect).toHaveBeenCalledTimes(2);
    expect(result.handled ? result.result : null).toContain('"api": updated');
  });

  it('fails a stack when the node cannot evaluate io.sencho.update, rather than skipping it green', async () => {
    mocks.meta.mockResolvedValue({ kind: 'ok', meta: { capabilities: ['remote-image-inspect-v1', 'remote-auto-update-checked-v1'] } });
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result).toEqual({
      handled: true,
      failed: true,
      result: 'Stack "web" failed: node "node-b" does not evaluate io.sencho.update; update Sencho on that node.',
    });
    expect(mocks.authorize).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('fails a wildcard run once at the node when there is no roster to name', async () => {
    mocks.meta.mockResolvedValue({ kind: 'ok', meta: { capabilities: [] } });
    const result = await new AutoUpdateRemoteCoordinator().execute({ ...input(), selection: { target: '*' } });
    expect(result).toEqual({
      handled: true,
      failed: true,
      result: 'Node "node-b" failed: it does not evaluate io.sencho.update; update Sencho on that node.',
    });
    expect(mocks.roster).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['the checked update contract', ['sencho-label-policy-v1', 'remote-image-inspect-v1']],
    ['the inspect contract', ['sencho-label-policy-v1', 'remote-auto-update-checked-v1']],
  ])('fails a node that advertises the label policy but lacks %s, naming the real gap', async (_missing, capabilities) => {
    mocks.meta.mockResolvedValue({ kind: 'ok', meta: { capabilities } });
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result).toEqual({
      handled: true,
      failed: true,
      result: 'Stack "web" failed: node "node-b" advertises the label policy but does not support checked remote updates; update Sencho on that node.',
    });
    expect(mocks.authorize).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('fails a wildcard run once at the node when checked remote updates are unsupported', async () => {
    mocks.meta.mockResolvedValue({ kind: 'ok', meta: { capabilities: ['sencho-label-policy-v1'] } });
    const result = await new AutoUpdateRemoteCoordinator().execute({ ...input(), selection: { target: '*' } });
    expect(result).toEqual({
      handled: true,
      failed: true,
      result: 'Node "node-b" failed: it advertises the label policy but does not support checked remote updates; update Sencho on that node.',
    });
    expect(mocks.roster).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('reports an unreachable node as unreachable, without falling back to a legacy mutation', async () => {
    mocks.meta.mockResolvedValue({ kind: 'transport_failure' });
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result).toEqual({
      handled: true,
      failed: true,
      result: 'Stack "web" failed: node "node-b" did not answer, so the update could not be checked against io.sencho.update.',
    });
    // The legacy endpoint is never asked, so an old node cannot mutate without
    // the label being evaluated.
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('carries the candidate digest so the target can enforce a digest ignore', async () => {
    const digest = `sha256:${'d'.repeat(64)}`;
    mocks.meta.mockResolvedValue({
      kind: 'ok',
      meta: {
        capabilities: [
          'remote-image-inspect-v1', 'remote-auto-update-checked-v1', 'sencho-label-policy-v1',
          'sencho-label-detection-v1', 'sencho-checked-candidate-digest-v1',
        ],
      },
    });
    mocks.inspect.mockResolvedValue({
      facts: {
        ...FACTS,
        services: [{ name: 'web', declaredImage: 'nginx:1', runtimeImages: [], hasBuild: false }],
        directives: [],
      },
      imageResults: new Map([['nginx:1', {
        hasUpdate: true, digestUpdate: true, checkStatus: 'ok',
        detection: {
          hasUpdate: true, digestUpdate: true, tagUpdate: false, nextTag: '1', digestError: null,
          tagEnumKind: 'skipped', tagEnumReason: null, checkStatus: 'ok', reason: null,
          semverBump: 'patch', candidateDigest: digest,
        },
      }]]),
    });
    await new AutoUpdateRemoteCoordinator().execute(input());
    const body = JSON.parse(String(mocks.fetch.mock.calls[0][1].body));
    expect(body.digestCandidates).toEqual({ 'nginx:1': digest });
  });

  it('omits candidate digests for a detection target that predates the candidate contract', async () => {
    const digest = `sha256:${'e'.repeat(64)}`;
    mocks.meta.mockResolvedValue({
      kind: 'ok',
      meta: {
        capabilities: [
          'remote-image-inspect-v1', 'remote-auto-update-checked-v1', 'sencho-label-policy-v1',
          'sencho-label-detection-v1',
        ],
      },
    });
    mocks.inspect.mockResolvedValue({
      facts: {
        ...FACTS,
        services: [{ name: 'web', declaredImage: 'nginx:1', runtimeImages: [], hasBuild: false }],
        directives: [],
      },
      imageResults: new Map([['nginx:1', {
        hasUpdate: true, digestUpdate: true, checkStatus: 'ok',
        detection: {
          hasUpdate: true, digestUpdate: true, tagUpdate: false, nextTag: '1', digestError: null,
          tagEnumKind: 'skipped', tagEnumReason: null, checkStatus: 'ok', reason: null,
          semverBump: 'patch', candidateDigest: digest,
        },
      }]]),
    });
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    const body = JSON.parse(String(mocks.fetch.mock.calls[0][1].body));
    expect(body).not.toHaveProperty('digestCandidates');
    expect(result).toEqual({ handled: true, result: 'Stack "web": updated (nginx:1).', applied: true });
  });

  it('carries the trigger the run was asked for', async () => {
    await new AutoUpdateRemoteCoordinator().execute(input());
    const scheduled = JSON.parse(String(mocks.fetch.mock.calls[0][1].body));
    expect(scheduled.trigger).toBe('scheduled');

    mocks.fetch.mockClear();
    await new AutoUpdateRemoteCoordinator().execute({
      ...input(),
      caller: { kind: 'interactive', authorizeAll: mocks.authorize },
    });
    const interactive = JSON.parse(String(mocks.fetch.mock.calls[0][1].body));
    expect(interactive.trigger).toBe('automatic');
  });

  it('relays a policy skip as an outcome, with the target reasons', async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      contractVersion: 1, stack: 'web', result: 'update_policy_skipped', applied: false, healthGateId: null,
      updatePolicy: {
        contract: 1, stack: 'web', target: { scope: 'stack' }, trigger: 'scheduled',
        evaluation: 'evaluated', decision: 'skip',
        services: [
          { service: 'web', policy: 'manual', eligible: false, reason: 'set to manual' },
          { service: 'db', policy: 'default', eligible: true },
        ],
        fingerprint: 'a'.repeat(40), reason: '"web" is set to manual',
      },
    }), { status: 200 }));
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result).toEqual({ handled: true, result: 'Stack "web": skipped by update policy (web: manual).' });
    expect(mocks.recheck).not.toHaveBeenCalled();
  });

  it('refuses a skip whose policy answer cannot be read', async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      contractVersion: 1, stack: 'web', result: 'update_policy_skipped', applied: false, healthGateId: null,
      updatePolicy: { contract: 1, stack: 'web', decision: 'skip' },
    }), { status: 200 }));
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result).toEqual({ handled: true, result: 'Stack "web" failed: Remote automatic update did not complete.' });
  });

  it('retries exactly once after a stale observation, then skips truthfully', async () => {
    mocks.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 1, stack: 'web', result: 'stale_observation', applied: false, healthGateId: null }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 1, stack: 'web', result: 'applied', applied: true, healthGateId: 'health' }), { status: 200 }));
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(result.handled ? result.result : null).toBe('Stack "web": updated (nginx:1).');
  });

  it('re-prepares facts after a stale response and skips when the labels now suppress the trigger', async () => {
    mocks.inspect
      .mockResolvedValueOnce({
        facts: { ...FACTS },
        imageResults: new Map([['nginx:1', { hasUpdate: true, digestUpdate: true, checkStatus: 'ok' }]]),
      })
      .mockResolvedValueOnce({
        facts: {
          ...FACTS,
          services: [{ name: 'web', declaredImage: 'nginx:1', runtimeImages: [], hasBuild: false }],
          directives: [{ service: 'web', check: false, ignore: [], changelogUrl: null }],
        },
        imageResults: new Map([['nginx:1', { hasUpdate: true, digestUpdate: true, checkStatus: 'ok' }]]),
      });
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      contractVersion: 1, stack: 'web', result: 'stale_observation', applied: false, healthGateId: null,
    }), { status: 409 }));
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(mocks.inspect).toHaveBeenCalledTimes(2);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(result.handled ? result.result : null).toContain('update checks off');
  });

  it('reports a Docker endpoint refusal from the target as a failed stack with its reason', async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      contractVersion: 1, stack: 'web', result: 'rejected', applied: false, healthGateId: null,
      endpointRefusal: 'Service "socket-proxy" carries the\nDocker connection.',
    }), { status: 200 }));
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result).toEqual({ handled: true, result: 'Stack "web" failed: Service "socket-proxy" carries the Docker connection.' });
    expect(mocks.recheck).not.toHaveBeenCalled();
  });

  it('reports a data restore refusal from the target as a failed stack with its reason', async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      contractVersion: 1, stack: 'web', result: 'rejected', applied: false, healthGateId: null,
      code: 'data_restore', error: 'This location overlaps the directory "/srv/web/data",\nwhich a data restore is overwriting.',
    }), { status: 409 }));
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result).toEqual({
      handled: true,
      result: 'Stack "web" failed: This location overlaps the directory "/srv/web/data", which a data restore is overwriting.',
    });
    expect(mocks.recheck).not.toHaveBeenCalled();
  });

  it('ignores a data restore text on a result that is not a rejection', async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      contractVersion: 1, stack: 'web', result: 'policy_blocked', applied: false, healthGateId: null, code: 'data_restore', error: 'spoofed',
    }), { status: 200 }));
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result).toEqual({ handled: true, result: 'Stack "web": policy_blocked; skipped auto-update.' });
  });

  it('ignores a refusal text on a result that is not a rejection', async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      contractVersion: 1, stack: 'web', result: 'policy_blocked', applied: false, healthGateId: null, endpointRefusal: 'spoofed',
    }), { status: 200 }));
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result).toEqual({ handled: true, result: 'Stack "web": policy_blocked; skipped auto-update.' });
  });

  it('stops after the bounded second stale response without further mutation', async () => {
    mocks.fetch.mockImplementation(async () => new Response(JSON.stringify({ contractVersion: 1, stack: 'web', result: 'stale_observation', applied: false, healthGateId: null }), { status: 409 }));
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(result.handled ? result.result : null).toContain('observation changed twice');
  });

  it('refuses an unauthorized stack before any machine execution request', async () => {
    mocks.authorize.mockRejectedValue(new Error('denied'));
    await expect(new AutoUpdateRemoteCoordinator().execute(input())).rejects.toThrow('denied');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('does not treat a build-only registry image as a trigger', async () => {
    mocks.inspect.mockResolvedValue({
      facts: {
        ...FACTS,
        services: [{ name: 'builder', declaredImage: 'builder:1', runtimeImages: [], hasBuild: true }],
        images: [{ ...FACTS.images[0], ref: 'builder:1' }],
      },
      imageResults: new Map([['builder:1', { hasUpdate: true, digestUpdate: true, checkStatus: 'ok' }]]),
    });
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result.handled ? result.result : null).toContain('up to date');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('skips a mixed failed check rather than pulling an unverified sibling', async () => {
    mocks.inspect.mockResolvedValue({
      facts: { ...FACTS, images: [...FACTS.images, { ...FACTS.images[0], ref: 'redis:7' }] },
      imageResults: new Map([
        ['nginx:1', { hasUpdate: true, digestUpdate: true, checkStatus: 'ok' }],
        ['redis:7', { hasUpdate: false, error: 'unavailable', checkStatus: 'failed' }],
      ]),
    });
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result.handled ? result.result : null).toContain('skipped auto-update');
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it('does not recheck a policy-blocked response', async () => {
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ contractVersion: 1, stack: 'web', result: 'policy_blocked', applied: false, healthGateId: null }), { status: 200 }));
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result.handled ? result.result : null).toContain('policy_blocked');
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.recheck).not.toHaveBeenCalled();
  });

  it('bounds preparation separately and never sends a late mutation', async () => {
    vi.useFakeTimers();
    let finish!: (value: { facts: typeof FACTS; imageResults: Map<string, { hasUpdate: boolean; digestUpdate: boolean }> }) => void;
    mocks.inspect.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = new AutoUpdateRemoteCoordinator().execute(input());
    await vi.advanceTimersByTimeAsync(90_000);
    const result = await pending;
    expect(result.handled ? result.result : null).toContain('failed');
    finish({ facts: FACTS, imageResults: new Map([['nginx:1', { hasUpdate: true, digestUpdate: true }]]) });
    await Promise.resolve();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it('does not retry or verify an unconfirmed mutation transport outcome', async () => {
    mocks.fetch.mockRejectedValue(new Error('connection lost after send'));
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result).toEqual({ handled: true, result: 'Stack "web" failed: Remote automatic update did not complete.' });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.recheck).not.toHaveBeenCalled();
  });

  it('strips control characters from failure logs', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.fetch.mockRejectedValue(new Error('boom\n[INFO] forged\rline'));
    await new AutoUpdateRemoteCoordinator().execute(input());
    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.flat().map(String).join(' ');
    expect(logged).not.toMatch(/[\r\n]/);
    expect(logged).toContain('boom[INFO] forgedline');
    errorSpy.mockRestore();
  });
});

describe('remote automatic update with update detection labels', () => {
  const DETECTING = { kind: 'ok' as const, meta: { capabilities: [...CAPABLE.meta.capabilities, 'sencho-label-detection-v1'] } };
  const CANDIDATE = `sha256:${'c'.repeat(64)}`;
  const rebuild = {
    hasUpdate: true, digestUpdate: true, tagUpdate: false, checkStatus: 'ok' as const,
    detection: {
      hasUpdate: true, digestUpdate: true, tagUpdate: false, nextTag: '1', digestError: null,
      tagEnumKind: 'skipped' as const, tagEnumReason: null, checkStatus: 'ok' as const, reason: null,
      semverBump: 'patch' as const, candidateDigest: CANDIDATE,
    },
  };
  const labeledFacts = (stack: string) => ({
    ...FACTS, name: stack,
    services: [{ name: 'app', declaredImage: 'nginx:1', runtimeImages: [], hasBuild: false }],
    directives: [{ service: 'app', check: true, ignore: [CANDIDATE], changelogUrl: null }],
  });

  it('asks a detection-capable target for its labels while still probing every image', async () => {
    mocks.meta.mockResolvedValue(DETECTING);
    await new AutoUpdateRemoteCoordinator().execute(input());
    expect(mocks.inspect).toHaveBeenCalledWith(2, 'web', expect.any(AbortSignal), { detection: true, probeAll: true });
  });

  it('sends no detection keys to a target without the capability', async () => {
    await new AutoUpdateRemoteCoordinator().execute(input());
    expect(mocks.inspect).toHaveBeenCalledWith(2, 'web', expect.any(AbortSignal), undefined);
  });

  it('does not update a stack whose only update is skipped, and says so', async () => {
    mocks.meta.mockResolvedValue(DETECTING);
    mocks.inspect.mockImplementation(async (_node: number, stack: string) => ({
      facts: labeledFacts(stack), imageResults: new Map([['nginx:1', rebuild]]),
    }));
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result).toEqual({
      handled: true,
      result: 'Stack "web": the only available update is skipped by io.sencho.update.ignore (app); no update applied.',
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('names the skipped service a started update also pulls', async () => {
    mocks.meta.mockResolvedValue(DETECTING);
    mocks.inspect.mockImplementation(async (_node: number, stack: string) => ({
      facts: {
        ...labeledFacts(stack),
        services: [
          { name: 'app', declaredImage: 'nginx:1', runtimeImages: [], hasBuild: false },
          { name: 'worker', declaredImage: 'worker:1', runtimeImages: [], hasBuild: false },
        ],
        images: [...FACTS.images, { ...FACTS.images[0], ref: 'worker:1' }],
      },
      imageResults: new Map<string, ImageCheckResult>([['nginx:1', rebuild], ['worker:1', { hasUpdate: true, digestUpdate: true, checkStatus: 'ok' }]]),
    }));
    const result = await new AutoUpdateRemoteCoordinator().execute(input());
    expect(result).toEqual({ handled: true, result: 'Stack "web": updated (worker:1). Also pulled: app (update skipped).', applied: true });
    expect(JSON.parse(String(mocks.fetch.mock.calls[0][1].body)).digestUpdateImages).toEqual(['worker:1']);
  });
});
