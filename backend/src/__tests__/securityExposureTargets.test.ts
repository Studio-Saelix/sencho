
import { describe, it, expect, vi } from 'vitest';
import {
  buildSecurityExposureTargets,
  buildImageExposureContextRows,
  packageImageExposureContexts,
  settleTunnelExposure,
  toPostureTarget,
  allTargetsIntentionallyClassified,
  allContextsAbsolutelyIntentional,
  partialIntentionalWithUnavailable,
  summarizeExposureContexts,
  IMAGE_EXPOSURE_CONTEXT_CAP,
  type ImageExposureContext,
} from '../services/securityExposureTargets';
import type { ExposureReason, StackExposure } from '../services/preflight/exposure';
import type { ExposureContext } from '../services/network/exposureContext';
import type { PostureTarget } from '../services/securityPosture';
import type { ServiceTunnelExposure } from '../services/network/tunnelDetection';
import type { ProxyProvider } from '../services/network/proxyRoutes';
import type { ExposureIntent } from '../services/network/types';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

interface SettlementCaseRow {
  name: string;
  exposureReason: ExposureReason;
  proxy: { provider: ProxyProvider } | null;
  tunnel: ServiceTunnelExposure | null;
  intent: ExposureIntent | null;
  settled: boolean;
}

const CASE_REASONS: ReadonlySet<string> = new Set(['published-port', 'host-network', 'tunnel', 'reverse-proxy']);
const CASE_INTENTS: ReadonlySet<string> = new Set(['internal', 'same-node', 'lan', 'reverse-proxy', 'public', 'temporary', 'unknown']);
const CASE_PROVIDERS: ReadonlySet<string> = new Set(['traefik', 'caddy', 'pangolin', 'dockflare']);

/** One row, checked so a malformed fixture fails here instead of testing nothing. */
function readSettlementCase(value: unknown): SettlementCaseRow {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('A shared exposure settlement case is not an object.');
  }
  const row = value as Record<string, unknown>;
  if (typeof row.name !== 'string' || typeof row.settled !== 'boolean') {
    throw new Error('A shared exposure settlement case is missing its name or expectation.');
  }
  if (typeof row.exposureReason !== 'string' || !CASE_REASONS.has(row.exposureReason)) {
    throw new Error(`Unknown exposure reason in the shared cases: ${String(row.exposureReason)}`);
  }
  if (row.intent !== null && (typeof row.intent !== 'string' || !CASE_INTENTS.has(row.intent))) {
    throw new Error(`Unknown intent in the shared cases: ${String(row.intent)}`);
  }
  const proxy = row.proxy === null ? null : row.proxy as { provider?: unknown };
  if (proxy !== null && (typeof proxy.provider !== 'string' || !CASE_PROVIDERS.has(proxy.provider))) {
    throw new Error(`Unknown provider in the shared cases: ${String(proxy.provider)}`);
  }
  return {
    name: row.name,
    exposureReason: row.exposureReason as ExposureReason,
    proxy: proxy === null ? null : { provider: proxy.provider as ProxyProvider },
    tunnel: row.tunnel as ServiceTunnelExposure | null,
    intent: row.intent as ExposureIntent | null,
    settled: row.settled,
  };
}

/**
 * The same rows the frontend test imports. Read from the repo at runtime rather
 * than imported: the frontend image build copies only `frontend/`, so a
 * cross-package module import would break it.
 */
function settlementCases(): SettlementCaseRow[] {
  const candidates = [
    path.resolve(process.cwd(), '../frontend/src/lib/__fixtures__/exposure-settlement-cases.json'),
    path.resolve(process.cwd(), 'frontend/src/lib/__fixtures__/exposure-settlement-cases.json'),
  ];
  const file = candidates.find(candidate => existsSync(candidate));
  if (file === undefined) throw new Error('Shared exposure settlement cases not found.');
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('Shared exposure settlement cases are not a non-empty list.');
  return parsed.map(readSettlementCase);
}

const EXPOSURE_SETTLEMENT_CASES = settlementCases();

function exposure(stack: string, services: StackExposure['services']): StackExposure {
  return { stack, services, computedAt: 1 };
}

function svc(
  name: string,
  image: string,
  publiclyExposed = true,
  reason: 'published-port' | 'host-network' | null = 'published-port',
): StackExposure['services'][number] {
  return { service: name, image, publiclyExposed, reason, bindings: publiclyExposed ? ['0.0.0.0:80/tcp'] : [] };
}

describe('buildSecurityExposureTargets', () => {
  it('emits public intent when stack intent is public', () => {
    const getContext = vi.fn((): ExposureContext => ({
      available: true,
      stackIntent: 'public',
      serviceIntents: {},
      accessUrlPorts: new Set(),
      hasAccessUrls: false,
    }));
    const targets = buildSecurityExposureTargets({
      nodeId: 1,
      exposures: [exposure('web', [svc('api', 'nginx:1')])],
      qualifyingImageRefs: new Set(['nginx:1']),
      getContext,
    });
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(targets).toEqual([{
      imageRef: 'nginx:1',
      stackName: 'web',
      serviceName: 'api',
      exposureReason: 'published-port',
      intentStatus: 'set',
      exposureIntent: 'public',
    }]);
  });

  it('flags internal conflict when published beyond loopback', () => {
    const targets = buildSecurityExposureTargets({
      nodeId: 1,
      exposures: [exposure('web', [svc('api', 'app:1')])],
      qualifyingImageRefs: new Set(['app:1']),
      getContext: () => ({
        available: true,
        stackIntent: 'internal',
        serviceIntents: {},
        accessUrlPorts: new Set(),
        hasAccessUrls: false,
      }),
    });
    expect(targets[0]).toMatchObject({
      exposureIntent: 'internal',
      intentStatus: 'set',
      intentConflict: true,
    });
  });

  it('treats null intent as unset', () => {
    const targets = buildSecurityExposureTargets({
      nodeId: 1,
      exposures: [exposure('web', [svc('api', 'app:1')])],
      qualifyingImageRefs: new Set(['app:1']),
      getContext: () => ({
        available: true,
        stackIntent: null,
        serviceIntents: {},
        accessUrlPorts: new Set(),
        hasAccessUrls: false,
      }),
    });
    expect(targets[0].intentStatus).toBe('unset');
  });

  it('marks unavailable when context is unavailable', () => {
    const targets = buildSecurityExposureTargets({
      nodeId: 1,
      exposures: [exposure('web', [svc('api', 'app:1')])],
      qualifyingImageRefs: new Set(['app:1']),
      getContext: () => ({ available: false }),
    });
    expect(targets[0].intentStatus).toBe('unavailable');
  });

  it('prefers service override over stack intent', () => {
    const targets = buildSecurityExposureTargets({
      nodeId: 1,
      exposures: [exposure('web', [svc('api', 'app:1'), svc('worker', 'app:1')])],
      qualifyingImageRefs: new Set(['app:1']),
      getContext: () => ({
        available: true,
        stackIntent: 'public',
        serviceIntents: { worker: 'internal' },
        accessUrlPorts: new Set(),
        hasAccessUrls: false,
      }),
    });
    expect(targets.find((t) => t.serviceName === 'api')?.exposureIntent).toBe('public');
    expect(targets.find((t) => t.serviceName === 'worker')?.intentConflict).toBe(true);
  });
});

describe('intentional helpers and packaging', () => {
  it('absolute intentional requires every context complete', () => {
    const intentional: ImageExposureContext[] = [
      { stackName: 'a', serviceName: 's', exposureReason: 'published-port', intentStatus: 'set', exposureIntent: 'public' },
    ];
    expect(allContextsAbsolutelyIntentional(intentional)).toBe(true);

    const withUnavailable: ImageExposureContext[] = [
      ...intentional,
      { stackName: 'b', serviceName: 's', exposureReason: 'published-port', intentStatus: 'unavailable' },
    ];
    expect(allContextsAbsolutelyIntentional(withUnavailable)).toBe(false);
    expect(partialIntentionalWithUnavailable(withUnavailable)).toEqual({
      partial: true,
      unavailableCount: 1,
    });
  });

  it('allTargetsIntentionallyClassified is false when any unavailable', () => {
    const targets: PostureTarget[] = [
      { imageRef: 'a', stackName: 's', serviceName: 'a', intentStatus: 'set', exposureIntent: 'public' },
      { imageRef: 'a', stackName: 's', serviceName: 'b', intentStatus: 'unavailable' },
    ];
    expect(allTargetsIntentionallyClassified(targets)).toBe(false);
  });

  it('allTargetsIntentionallyClassified is true for a complete public posture target', () => {
    expect(allTargetsIntentionallyClassified([{
      imageRef: 'a:1',
      stackName: 'web',
      serviceName: 'api',
      intentStatus: 'set',
      exposureIntent: 'public',
    }])).toBe(true);
  });

  it('packageImageExposureContexts aggregates before cap and prefers conflict in display', () => {
    const contexts: ImageExposureContext[] = [];
    for (let i = 0; i < IMAGE_EXPOSURE_CONTEXT_CAP; i += 1) {
      contexts.push({
        stackName: `s${i}`,
        serviceName: 'svc',
        exposureReason: 'published-port',
        intentStatus: 'set',
        exposureIntent: 'public',
      });
    }
    contexts.push({
      stackName: 'hidden',
      serviceName: 'svc',
      exposureReason: 'published-port',
      intentStatus: 'set',
      exposureIntent: 'internal',
      intentConflict: true,
    });
    const packaged = packageImageExposureContexts(contexts);
    expect(packaged.exposure_contexts_truncated).toBe(true);
    expect(packaged.exposure_context_count).toBe(IMAGE_EXPOSURE_CONTEXT_CAP + 1);
    expect(packaged.exposure_context_summary.hasConflict).toBe(true);
    expect(packaged.exposure_context_summary.allKnownIntentional).toBe(false);
    expect(packaged.exposure_contexts[0].intentConflict).toBe(true);
    expect(allContextsAbsolutelyIntentional(contexts, packaged.exposure_contexts_truncated)).toBe(false);
  });

  it('summarizeExposureContexts sets allKnownIntentional when only intentional set contexts exist among available', () => {
    const summary = summarizeExposureContexts([
      { stackName: 'a', serviceName: 's', exposureReason: null, intentStatus: 'set', exposureIntent: 'lan' },
      { stackName: 'b', serviceName: 's', exposureReason: null, intentStatus: 'unavailable' },
    ]);
    expect(summary).toMatchObject({
      hasUnavailable: true,
      allKnownIntentional: true,
      hasConflict: false,
      hasUnclassified: false,
    });
  });
});

describe('buildImageExposureContextRows', () => {
  it('batches getContext once per stack', () => {
    const getContext = vi.fn((): ExposureContext => ({
      available: true,
      stackIntent: 'public',
      serviceIntents: {},
      accessUrlPorts: new Set(),
      hasAccessUrls: false,
    }));
    buildImageExposureContextRows({
      nodeId: 1,
      exposures: [exposure('web', [svc('a', 'i:1'), svc('b', 'i:2')])],
      qualifyingImageRefs: new Set(['i:1', 'i:2']),
      getContext,
    });
    expect(getContext).toHaveBeenCalledTimes(1);
  });
});

describe('reverse-proxy exposure settlement', () => {
  const routed: StackExposure['services'][number] = {
    service: 'app',
    image: 'nginx:1',
    publiclyExposed: true,
    reason: 'reverse-proxy',
    bindings: [],
    proxy: { provider: 'traefik' },
  };

  function context(intent: ImageExposureContext['exposureIntent'] | null): ExposureContext {
    return {
      available: true,
      stackIntent: intent ?? null,
      serviceIntents: {},
      accessUrlPorts: new Set(),
      hasAccessUrls: false,
    };
  }

  // One case table, shared with the frontend's `settledAwayByIntent` test, so
  // the server settlement and the post-save client projection cannot drift.
  for (const item of EXPOSURE_SETTLEMENT_CASES) {
    it(`${item.settled ? 'settles' : 'keeps'} ${item.name}`, () => {
      const service: StackExposure['services'][number] = {
        service: 'app',
        image: 'nginx:1',
        publiclyExposed: true,
        reason: item.exposureReason,
        bindings: [],
        ...(item.proxy ? { proxy: item.proxy } : {}),
        ...(item.tunnel ? { tunnel: item.tunnel } : {}),
      };
      const settled = settleTunnelExposure(1, [exposure('web', [service])], () => context(item.intent));
      expect(settled[0].services[0].publiclyExposed).toBe(!item.settled);
    });
  }

  it('carries the provider through the context row, the posture target and back', () => {
    const [row] = buildImageExposureContextRows({
      nodeId: 1,
      exposures: [exposure('web', [routed])],
      qualifyingImageRefs: new Set(['nginx:1']),
      getContext: () => context('public'),
    });
    expect(row.proxy).toEqual({ provider: 'traefik' });
    const target = toPostureTarget(row);
    expect(target.proxy).toEqual({ provider: 'traefik' });
    // The posture reason is persisted and read again, so the target must survive JSON.
    expect(JSON.parse(JSON.stringify(target)).proxy).toEqual({ provider: 'traefik' });
    // And it must not carry a hostname.
    expect(JSON.stringify(target)).not.toContain('example.com');
    expect(allTargetsIntentionallyClassified([target])).toBe(true);
  });

  it('names the provider only when the route is why the service is exposed', () => {
    const [row] = buildImageExposureContextRows({
      nodeId: 1,
      exposures: [exposure('web', [{ ...routed, reason: 'published-port' }])],
      getContext: () => context('public'),
    });
    expect(row.proxy).toBeUndefined();
    expect(toPostureTarget(row).proxy).toBeUndefined();
  });
});
