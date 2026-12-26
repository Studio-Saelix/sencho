import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  endpoint: vi.fn(), policy: vi.fn(), execute: vi.fn(), beginStack: vi.fn(), link: vi.fn(),
  recheck: vi.fn(), invalidate: vi.fn(), broadcast: vi.fn(), alert: vi.fn(),
  render: vi.fn(), log: vi.fn(), fence: vi.fn(),
}));
vi.mock('../services/ComposeService', () => ({ ComposeService: { getInstance: () => ({ evaluateDockerEndpoint: mocks.endpoint, renderConfig: mocks.render }) } }));
vi.mock('../services/FileSystemService', () => ({ FileSystemService: { getInstance: () => ({ refuseIfComposeFenced: mocks.fence }) } }));
vi.mock('../services/PolicyEnforcement', () => ({ enforcePolicyPreDeploy: mocks.policy }));
vi.mock('../services/StackUpdateOrchestrator', () => ({ StackUpdateOrchestrator: { getInstance: () => ({ execute: mocks.execute }) } }));
vi.mock('../services/HealthGateService', () => ({ HealthGateService: { getInstance: () => ({ beginStack: mocks.beginStack }) } }));
vi.mock('../services/StackUpdateRecoveryService', () => ({ StackUpdateRecoveryService: { getInstance: () => ({ linkGateOrRetain: mocks.link }) } }));
vi.mock('../services/ImageUpdateService', () => ({ ImageUpdateService: { getInstance: () => ({ recheckStack: mocks.recheck }) }, UPDATE_VERIFICATION_INCOMPLETE_WARNING: 'Verification incomplete' }));
vi.mock('../services/NotificationService', () => ({ NotificationService: { getInstance: () => ({ broadcastEvent: mocks.broadcast, dispatchAlert: mocks.alert }) } }));
vi.mock('../helpers/cacheInvalidation', () => ({ invalidateNodeCaches: mocks.invalidate }));
vi.mock('../services/DatabaseService', () => ({ DatabaseService: { getInstance: () => ({ addNotificationHistory: mocks.log }) } }));

import { applyAutomaticStackUpdate } from '../services/automaticStackUpdate';
import { StackOpLockService } from '../services/StackOpLockService';
import type { ScanPolicy } from '../services/DatabaseService';
import { DataRestoreFenceError } from '../helpers/dataRestoreFenceError';

beforeEach(() => {
  vi.clearAllMocks();
  StackOpLockService.resetForTests();
  mocks.endpoint.mockResolvedValue(null);
  mocks.fence.mockResolvedValue(undefined);
  mocks.policy.mockResolvedValue({ ok: true, violations: [] });
  mocks.execute.mockResolvedValue({ kind: 'stack_compose_done', deployedGenerationId: 'generation', recoveryId: 'recovery' });
  mocks.beginStack.mockReturnValue('health');
  mocks.recheck.mockResolvedValue({});
  mocks.render.mockResolvedValue({
    rendered: JSON.stringify({ services: { web: { image: 'nginx:1' } } }),
    stderr: '',
    code: 0,
    timedOut: false,
  });
  mocks.log.mockReturnValue({ id: 1, is_read: true });
});

const input = { nodeId: 1, stackName: 'web', updatedImages: ['nginx:1'], policyOptions: { bypass: false, actor: 'automatic:test' } };

describe('automatic stack apply pipeline', () => {
  it('refuses a compose file a data restore is overwriting before the gate runs or the observation is verified or spent', async () => {
    mocks.fence.mockRejectedValue(new DataRestoreFenceError('/srv/web/data', 'browse', 'directory'));
    const verify = vi.fn();
    const consume = vi.fn();
    await expect(applyAutomaticStackUpdate({ ...input, verificationOwner: 'hub_authority', observation: { verify, consume } }))
      .rejects.toMatchObject({ code: 'data_restore' });
    expect(mocks.fence).toHaveBeenCalledWith('web');
    expect(verify).not.toHaveBeenCalled();
    expect(mocks.policy).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(StackOpLockService.getInstance().get(1, 'web')).toBeUndefined();
  });

  it('alerts with the same prefixed wording the scheduler uses', async () => {
    // Two senders of the same sentence. The scheduler prefixes the action and the
    // stack; dispatching the bare sentence here made one operator-visible message
    // have two shapes depending on which path blocked, so an alert filter written
    // against one silently missed the other.
    mocks.policy.mockResolvedValue({
      ok: false,
      policy: { name: 'prod-gate' },
      violations: [{
        imageRef: 'nginx:1', severity: 'CRITICAL', criticalCount: 1, highCount: 0,
        kevCount: 0, fixableCount: 0, reasons: ['severity'], scanId: 1,
      }],
    });
    const result = await applyAutomaticStackUpdate({ ...input, verificationOwner: 'hub_authority' });

    expect(result.result).toBe('policy_blocked');
    const alert = mocks.alert.mock.calls.find((c) => c[1] === 'scan_finding');
    expect(alert).toBeDefined();
    expect(alert![2]).toBe(
      'Auto-update blocked for "web": Policy "prod-gate" blocked update: 1 image(s) matched severity threshold images=[nginx:1]',
    );
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('answers and alerts a refusal of the images the update fetched as any other policy refusal', async () => {
    const { PulledCandidateBlockedError } = await import('../helpers/policyGate');
    mocks.execute.mockRejectedValue(new PulledCandidateBlockedError({
      policy: { name: 'prod-gate' } as ScanPolicy,
      violations: [{
        imageRef: 'nginx:1', severity: 'CRITICAL', criticalCount: 1, highCount: 0,
        kevCount: 0, fixableCount: 0, reasons: ['severity'], scanId: 1,
      }],
    }));
    const result = await applyAutomaticStackUpdate({ ...input, verificationOwner: 'hub_authority' });

    const block = 'Policy "prod-gate" blocked update: 1 image(s) matched severity threshold images=[nginx:1]';
    expect(result).toEqual({ result: 'policy_blocked', applied: false, healthGateId: null, message: `Stack "web": ${block}` });
    expect(mocks.alert.mock.calls).toEqual([
      ['warning', 'scan_finding', `Auto-update blocked for "web": ${block}`, { stackName: 'web', actor: 'system:image-update' }],
    ]);
    expect(mocks.beginStack).not.toHaveBeenCalled();
    expect(StackOpLockService.getInstance().get(1, 'web')).toBeUndefined();
  });

  it('still fails, with no policy alert, when the update itself fails', async () => {
    mocks.execute.mockRejectedValue(new Error('registry unavailable'));
    await expect(applyAutomaticStackUpdate({ ...input, verificationOwner: 'hub_authority' })).rejects.toThrow('registry unavailable');
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it('verifies before policy and consumes immediately before mutation without target recheck', async () => {
    const order: string[] = [];
    mocks.policy.mockImplementation(async () => { order.push('policy'); return { ok: true, violations: [] }; });
    mocks.execute.mockImplementation(async () => { order.push('mutate'); return { kind: 'stack_compose_done', deployedGenerationId: 'generation', recoveryId: 'recovery' }; });
    const result = await applyAutomaticStackUpdate({ ...input, verificationOwner: 'hub_authority', observation: {
      verify: async () => { expect(StackOpLockService.getInstance().get(1, 'web')).toBeDefined(); order.push('verify'); },
      consume: async () => { order.push('consume'); },
    } });
    expect(order).toEqual(['verify', 'policy', 'consume', 'mutate']);
    expect(result).toMatchObject({ applied: true, healthGateId: 'health', result: 'applied' });
    expect(mocks.recheck).not.toHaveBeenCalled();
    // The candidate verifier rides along: the update proves it installed the
    // image the gate evaluated before recreating anything.
    expect(mocks.execute).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: 'automatic' }),
      expect.objectContaining({ atomic: true, terminalWs: null, verifyPulled: expect.any(Function) }),
    );
    expect(mocks.link).toHaveBeenCalledWith('recovery', 'health');
  });

  it('hands the caller\'s decision callback to the gate, so an allowed update can report what it rested on', async () => {
    const onAllowed = vi.fn();
    await applyAutomaticStackUpdate({
      ...input, policyOptions: { ...input.policyOptions, onAllowed }, verificationOwner: 'hub_authority',
    });
    expect(mocks.policy).toHaveBeenCalledWith('web', 1, expect.objectContaining({
      onAllowed,
      bypass: false,
      // An automatic update pulls, and nobody is there to answer: the gate
      // evaluates the registry image and holds it under Candidate not evaluated.
      imageSource: 'registry',
      unattended: true,
    }));
  });

  it('retains local verification and keeps successful mutation on recheck failure', async () => {
    mocks.recheck.mockRejectedValue(new Error('registry unavailable'));
    const result = await applyAutomaticStackUpdate({ ...input, verificationOwner: 'target_local' });
    expect(mocks.recheck).toHaveBeenCalledWith(1, 'web', { verification: true });
    expect(result).toMatchObject({ applied: true, recheckWarning: 'Verification incomplete' });
  });

  it('does not consume or mutate a policy-blocked observation', async () => {
    mocks.policy.mockResolvedValue({ ok: false, violations: [], policy: { name: 'gate' } });
    const consume = vi.fn();
    const result = await applyAutomaticStackUpdate({ ...input, verificationOwner: 'hub_authority', observation: { verify: vi.fn(), consume } });
    expect(result).toMatchObject({ applied: false, result: 'policy_blocked' });
    expect(consume).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.beginStack).not.toHaveBeenCalled();
    expect(mocks.recheck).not.toHaveBeenCalled();
  });

  it('leaves Compose uncalled and the observation unspent when the trigger is suppressed under the lock', async () => {
    const consume = vi.fn();
    const revalidateTrigger = vi.fn().mockResolvedValue('Stack "web": the only available update is skipped; no update applied');
    const result = await applyAutomaticStackUpdate({
      ...input, verificationOwner: 'hub_authority', observation: { verify: vi.fn(), consume }, revalidateTrigger,
    });
    expect(result).toMatchObject({ result: 'rejected', applied: false, healthGateId: null });
    expect(result.message).toContain('skipped');
    expect(revalidateTrigger).toHaveBeenCalledTimes(1);
    expect(consume).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.beginStack).not.toHaveBeenCalled();
  });

  it('reports the reason and keeps the observation unspent when the Docker endpoint guard refuses', async () => {
    mocks.endpoint.mockResolvedValue({ reason: 'provider', service: 'socket-proxy', message: 'Service "socket-proxy" carries the Docker connection Sencho is using.' });
    const consume = vi.fn();
    const result = await applyAutomaticStackUpdate({ ...input, verificationOwner: 'hub_authority', observation: { verify: vi.fn(), consume } });
    expect(mocks.endpoint).toHaveBeenCalledWith('web', { kind: 'update' });
    expect(result).toMatchObject({ result: 'rejected', applied: false, healthGateId: null });
    expect(result.message).toContain('carries the Docker connection');
    expect(result.endpointRefusal).toBe('Service "socket-proxy" carries the Docker connection Sencho is using.');
    expect(consume).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.beginStack).not.toHaveBeenCalled();
  });

  it('fails the apply, spending nothing, when the Docker endpoint check itself fails', async () => {
    mocks.endpoint.mockRejectedValue(new Error('list denied'));
    const consume = vi.fn();
    await expect(applyAutomaticStackUpdate({ ...input, verificationOwner: 'hub_authority', observation: { verify: vi.fn(), consume } })).rejects.toThrow('list denied');
    expect(consume).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('rejects stale facts before policy or any mutation side effect', async () => {
    const verify = vi.fn().mockRejectedValue(new Error('stale'));
    await expect(applyAutomaticStackUpdate({ ...input, verificationOwner: 'hub_authority', observation: { verify, consume: vi.fn() } })).rejects.toThrow('stale');
    expect(mocks.policy).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.alert).not.toHaveBeenCalled();
  });
});

describe('update policy in the automatic pipeline', () => {
  const disabledModel = () => ({
    rendered: JSON.stringify({
      services: {
        web: { image: 'nginx:1', labels: { 'io.sencho.update': 'manual' } },
      },
    }),
    stderr: '',
    code: 0,
    timedOut: false,
  });

  it('skips before the observation is verified or spent, and before the security gate', async () => {
    mocks.render.mockResolvedValue(disabledModel());
    const verify = vi.fn();
    const consume = vi.fn();

    const result = await applyAutomaticStackUpdate({
      ...input, verificationOwner: 'hub_authority', observation: { verify, consume },
    });

    expect(result).toMatchObject({ result: 'update_policy_skipped', applied: false, healthGateId: null });
    expect(result.message).toBe('Stack "web": skipped by update policy (web: manual).');
    expect(result.updatePolicy).toMatchObject({ decision: 'skip', trigger: 'automatic' });
    expect(verify).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    expect(mocks.policy).not.toHaveBeenCalled();
    expect(mocks.endpoint).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('records one activity row for the skip, without a label value', async () => {
    mocks.render.mockResolvedValue(disabledModel());

    await applyAutomaticStackUpdate({ ...input, verificationOwner: 'hub_authority' });

    expect(mocks.log).toHaveBeenCalledTimes(1);
    const row = mocks.log.mock.calls[0][1];
    expect(row).toMatchObject({ category: 'update_policy', read: true, stack_name: 'web' });
    expect(row.message).toContain('web (manual)');
  });

  it('passes the trigger it was asked for through to the executor', async () => {
    await applyAutomaticStackUpdate({ ...input, verificationOwner: 'hub_authority', trigger: 'scheduled' });

    expect(mocks.execute).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: 'scheduled', actor: 'automatic:test' }),
      expect.objectContaining({ atomic: true, terminalWs: null }),
    );
  });

  it('fails closed when the model cannot be rendered', async () => {
    mocks.render.mockResolvedValue({ rendered: null, stderr: 'boom', code: 1, timedOut: false });

    const result = await applyAutomaticStackUpdate({ ...input, verificationOwner: 'hub_authority' });

    expect(result).toMatchObject({ result: 'update_policy_skipped', applied: false });
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
