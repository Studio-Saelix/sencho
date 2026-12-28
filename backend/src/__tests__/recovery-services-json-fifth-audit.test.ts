/**
 * Fifth-audit regressions: structural services_json validation.
 */
import { describe, expect, it } from 'vitest';
import {
  parseServicesJsonStrict,
  recordedNoContainers,
  recordedNothingRunning,
  stoppedServicesOf,
  recordedServicesNotInFiles,
  scrapeRollbackTagsLenient,
  type StackRecoveryServiceCapture,
} from '../services/recoveryServicesJson';

function validService(over: Partial<StackRecoveryServiceCapture> = {}): StackRecoveryServiceCapture {
  return {
    serviceName: 'web',
    scale: 1,
    hasBuild: false,
    declaredImageRef: 'nginx:latest',
    referenceKind: 'moving_tag',
    replicas: [{
      containerId: 'c1',
      imageId: 'sha256:aaa',
      repoDigest: null,
      state: 'running',
      rollbackTag: 'sencho-rb/aaaaaaaaaaaa/web:hold',
    }],
    ...over,
  };
}

describe('parseServicesJsonStrict', () => {
  it('accepts a well-formed services array', () => {
    const parsed = parseServicesJsonStrict(JSON.stringify([validService()]));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.services[0].serviceName).toBe('web');
  });

  it('rejects empty object elements like [{}]', () => {
    expect(parseServicesJsonStrict('[{}]').ok).toBe(false);
  });

  it('rejects malformed replica arrays', () => {
    expect(parseServicesJsonStrict(JSON.stringify([{
      ...validService(),
      replicas: [{ state: 'running' }],
    }])).ok).toBe(false);

    expect(parseServicesJsonStrict(JSON.stringify([{
      ...validService(),
      replicas: 'nope',
    }])).ok).toBe(false);
  });

  it('scrapeRollbackTagsLenient recovers tags from near-valid JSON', () => {
    expect(scrapeRollbackTagsLenient(JSON.stringify([{
      serviceName: 'web',
      replicas: [{ rollbackTag: 'sencho-rb/aaaaaaaaaaaa/web:hold' }],
    }]))).toEqual(['sencho-rb/aaaaaaaaaaaa/web:hold']);
  });

  it('rejects invalid referenceKind or scale', () => {
    expect(parseServicesJsonStrict(JSON.stringify([{
      ...validService(),
      referenceKind: 'mystery',
    }])).ok).toBe(false);

    expect(parseServicesJsonStrict(JSON.stringify([{
      ...validService(),
      scale: -1,
    }])).ok).toBe(false);
  });

  describe('services that ran without being in the captured files', () => {
    const missing = validService({ serviceName: 'web', referenceKind: 'none', declaredImageRef: null, replicas: [], notInFiles: true });
    const ran = validService({ serviceName: 'worker' });
    const stopped = { ...ran, scale: 0, replicas: ran.replicas.map((replica) => ({ ...replica, state: 'stopped' as const })) };
    const never = validService({ serviceName: 'site', scale: 0, replicas: [] });
    const zero = validService({ serviceName: 'spare', scale: 0, replicas: [], zeroReplicas: true });

    it.each([
      ['the only service was renamed', [never, missing], { names: ['web'], noneLeft: true, looksRenamed: true }],
      ['one of two was renamed', [never, ran, missing], { names: ['web'], noneLeft: false, looksRenamed: true }],
      ['one was removed', [ran, missing], { names: ['web'], noneLeft: false, looksRenamed: false }],
      ['one was removed beside a stopped one', [ran, stopped, missing], { names: ['web'], noneLeft: false, looksRenamed: false }],
      ['one was removed and the other had stopped', [stopped, missing], { names: ['web'], noneLeft: true, looksRenamed: false }],
      ['one was removed beside one set to zero', [ran, zero, missing], { names: ['web'], noneLeft: false, looksRenamed: false }],
      ['one was renamed beside one set to zero', [ran, zero, never, missing], { names: ['web'], noneLeft: false, looksRenamed: true }],
      ['one was added and none removed', [ran, never], { names: [], noneLeft: false, looksRenamed: false }],
    ])('are told apart when %s', (_what, services, expected) => {
      const json = JSON.stringify(services);
      expect(recordedServicesNotInFiles(json)).toEqual(expected);
      expect(recordedNothingRunning(json)).toBe(false);
    });

    it('is not the same as a capture that found only stopped containers, or none', () => {
      const answers = (...services: unknown[]) => {
        const json = JSON.stringify(services);
        return [recordedNothingRunning(json), recordedNoContainers(json), stoppedServicesOf(json)];
      };
      expect(answers(ran, stopped)).toEqual([false, false, ['worker']]);
      expect(answers(stopped, never)).toEqual([true, false, ['worker', 'site']]);
      expect(answers(never)).toEqual([true, true, ['site']]);
      // Its files say so, so nothing was left stopped.
      expect(answers(ran, zero)).toEqual([false, false, []]);
    });
  });
});
