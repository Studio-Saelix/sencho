/**
 * Doctor networking findings adapter: reads ONLY cached Compose Doctor reports
 * (never triggers a fresh preflight run), merges overlapping findings into the
 * matching live card, and surfaces Doctor-only rules as standalone findings.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ComposeDoctorService } from '../services/ComposeDoctorService';
import { applyDoctorNetworkingFindings } from '../services/network/doctorNetworkingFindings';
import type { NetworkingFinding } from '../services/network/networkingTypes';
import type { StackNetworkFacts } from '../services/network/types';
import type { PreflightReport } from '../services/preflight/types';

function stubReport(overrides: Partial<PreflightReport> & { findings: PreflightReport['findings'] }): PreflightReport {
  return {
    stack: 'stack1',
    ranAt: Date.now(),
    ranBy: 'admin',
    renderable: true,
    renderError: null,
    status: 'high',
    highestSeverity: 'high',
    sourceHash: 'h', renderedHash: 'h',
    coverage: { state: 'complete', evaluated: 0, notApplicable: 0, skipped: [] },
    activeStatus: 'high', activeHighestSeverity: 'high', activeCount: overrides.findings.length, acknowledgedCount: 0,
    ...overrides,
  };
}

function stubFacts(overrides: Partial<StackNetworkFacts> = {}): StackNetworkFacts {
  return {
    stack: 'stack1',
    renderable: true,
    renderError: null,
    runtime: 'available',
    networks: [],
    services: [{ name: 'web', networks: [], publishedPorts: [], extraHosts: [] }],
    drift: { runtimeOnlyAttachments: [], declaredButUnused: [], missingFromRuntime: [], foreignNetworkAttachments: [] },
    missingExternalNetworks: [],
    tunnels: [],
    ...overrides,
  };
}

function liveHostFinding(stack: string, service: string): NetworkingFinding {
  return {
    id: 'live-host-1',
    kind: 'network-mode-host',
    severity: 'medium',
    title: 'Host network mode',
    message: `Service "${service}" uses network_mode: host.`,
    stack,
    service,
    evidence: [],
    recommendedActions: [{ kind: 'open-stack-networking', label: 'Open stack networking', stack }],
    sources: ['live'],
    doctorFindings: [],
    fingerprint: 'fp',
    count: 1,
    dismissPolicy: 'any',
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('reverse-proxy intent cards', () => {
  function proxyDetected(): NonNullable<StackNetworkFacts['services'][number]['detected']> {
    const conflicts: Record<import('../services/network/types').ExposureIntent, []> = {
      internal: [], 'same-node': [], lan: [], 'reverse-proxy': [], public: [], temporary: [], unknown: [],
    };
    return {
      status: 'paths',
      paths: [{
        kind: 'proxy-route', scope: 'reverse-proxy', provider: 'traefik', name: 'web',
        hosts: ['app.example.com'], wildcards: [], unreadHosts: false,
      }],
      incomplete: [],
      answer: 'reverse proxy (unverified)',
      externalNetworks: [],
      runtimeChecked: false,
      conflicts,
      suggestedIntent: null,
    };
  }

  const proxiedReport = stubReport({
    stack: 'stack1',
    findings: [{
      ruleId: 'exposure-internal-proxied', severity: 'warning',
      title: '"web" is classified internal but has a reverse-proxy route',
      message: 'Service "web" is classified as internal exposure, but its Traefik labels declare a route to app.example.com.',
      service: 'web', sourcePath: 'web',
    }],
  });

  it('retires a cached proxied-intent card once the service has no route', async () => {
    vi.spyOn(ComposeDoctorService, 'getInstance').mockReturnValue({
      getLatest: vi.fn().mockReturnValue(proxiedReport),
    } as unknown as ComposeDoctorService);

    const withRoute = stubFacts({
      services: [{ name: 'web', networks: [], publishedPorts: [], extraHosts: [], detected: proxyDetected() }],
    });
    const kept = await applyDoctorNetworkingFindings([], {
      nodeId: 1, stackNames: ['stack1'], stackFacts: [withRoute], snapshot: null,
    });
    expect(kept.map(f => f.kind)).toEqual(['exposure-intent-mismatch']);

    const withoutRoute = stubFacts({
      services: [{
        name: 'web', networks: [], publishedPorts: [], extraHosts: [],
        detected: { ...proxyDetected(), status: 'none-known', paths: [] },
      }],
    });
    const retired = await applyDoctorNetworkingFindings([], {
      nodeId: 1, stackNames: ['stack1'], stackFacts: [withoutRoute], snapshot: null,
    });
    expect(retired).toEqual([]);
  });

  it('merges a cached proxied-intent card into an unrelated live mismatch card for the service', async () => {
    vi.spyOn(ComposeDoctorService, 'getInstance').mockReturnValue({
      getLatest: vi.fn().mockReturnValue(proxiedReport),
    } as unknown as ComposeDoctorService);
    const live: NetworkingFinding = {
      ...liveHostFinding('stack1', 'web'),
      kind: 'exposure-intent-mismatch',
      sources: ['live'],
    };
    const facts = stubFacts({
      services: [{ name: 'web', networks: [], publishedPorts: [], extraHosts: [], detected: proxyDetected() }],
    });
    const merged = await applyDoctorNetworkingFindings([live], {
      nodeId: 1, stackNames: ['stack1'], stackFacts: [facts], snapshot: null,
    });
    expect(merged).toHaveLength(1);
    expect(merged[0].sources).toContain('doctor');
    expect(merged[0].doctorFindings.map(f => f.ruleId)).toEqual(['exposure-internal-proxied']);
  });
});

describe('applyDoctorNetworkingFindings', () => {
  it('never calls runPreflight; reads only getLatest', async () => {
    const getLatest = vi.spyOn(ComposeDoctorService, 'getInstance').mockReturnValue({
      getLatest: vi.fn().mockReturnValue(stubReport({ stack: 'stack1', findings: [] })),
    } as unknown as ComposeDoctorService);

    await applyDoctorNetworkingFindings([], { nodeId: 1, stackNames: ['stack1'], stackFacts: [stubFacts()], snapshot: null });

    expect(getLatest).toHaveBeenCalled();
    const instance = getLatest.mock.results[0].value as { getLatest: unknown; runPreflight?: unknown };
    expect(instance.runPreflight).toBeUndefined();
  });

  it('merges a Doctor host-mode finding into the matching live card instead of duplicating it', async () => {
    vi.spyOn(ComposeDoctorService, 'getInstance').mockReturnValue({
      getLatest: vi.fn().mockReturnValue(stubReport({
        stack: 'stack1',
        findings: [{
          ruleId: 'network-mode-host', severity: 'high', title: 'Host mode', message: 'uses host networking',
          service: 'web', sourcePath: 'services.web.network_mode',
        }],
      })),
    } as unknown as ComposeDoctorService);

    const live = [liveHostFinding('stack1', 'web')];
    const result = await applyDoctorNetworkingFindings(live, {
      nodeId: 1, stackNames: ['stack1'], stackFacts: [stubFacts()], snapshot: null,
    });

    expect(result).toHaveLength(1);
    expect(result[0].sources).toEqual(['live', 'doctor']);
    expect(result[0].doctorFindings).toHaveLength(1);
    expect(result[0].severity).toBe('medium'); // canonical severity stays the live one
    expect(result[0].doctorFindings[0].severity).toBe('high'); // Doctor's own severity is preserved
    expect(result[0].recommendedActions.some((a) => a.kind === 'open-stack-doctor')).toBe(true);
  });

  it('surfaces a Doctor-only rule (no live counterpart) as a standalone finding', async () => {
    vi.spyOn(ComposeDoctorService, 'getInstance').mockReturnValue({
      getLatest: vi.fn().mockReturnValue(stubReport({
        stack: 'stack1',
        findings: [{
          ruleId: 'sensitive-service-broad-exposure', severity: 'high',
          title: 'Sensitive service broadly exposed', message: 'db is broadly exposed', service: 'db',
        }],
      })),
    } as unknown as ComposeDoctorService);

    const result = await applyDoctorNetworkingFindings([], {
      nodeId: 1, stackNames: ['stack1'],
      stackFacts: [stubFacts({ services: [{ name: 'db', networks: [], publishedPorts: [], extraHosts: [] }] })],
      snapshot: null,
    });

    expect(result).toHaveLength(1);
    expect(result[0].sources).toEqual(['doctor']);
    expect(result[0].kind).toBe('sensitive-service-broad-exposure');
    expect(result[0].recommendedActions.some((a) => a.kind === 'open-stack-doctor')).toBe(true);
    expect(result[0].recommendedActions.some((a) => a.kind === 'open-stack-networking')).toBe(true);
  });

  it('collapses two occurrences on the SAME service into one merged card (one-to-many)', async () => {
    vi.spyOn(ComposeDoctorService, 'getInstance').mockReturnValue({
      getLatest: vi.fn().mockReturnValue(stubReport({
        stack: 'stack1',
        findings: [
          { ruleId: 'port-conflict-internal', severity: 'warning', title: 'Port conflict', message: 'port 80 conflicts', service: 'web' },
          { ruleId: 'port-conflict-internal', severity: 'blocker', title: 'Port conflict', message: 'port 443 conflicts', service: 'web' },
        ],
      })),
    } as unknown as ComposeDoctorService);

    const result = await applyDoctorNetworkingFindings([], {
      nodeId: 1, stackNames: ['stack1'], stackFacts: [stubFacts()], snapshot: null,
    });

    expect(result).toHaveLength(1);
    expect(result[0].doctorFindings).toHaveLength(2);
    // Mixed severities: the merged card takes the worst (blocker -> critical).
    expect(result[0].severity).toBe('critical');
  });

  it('gives distinct services distinct cards, never collapsing them together', async () => {
    vi.spyOn(ComposeDoctorService, 'getInstance').mockReturnValue({
      getLatest: vi.fn().mockReturnValue(stubReport({
        stack: 'stack1',
        findings: [
          { ruleId: 'port-conflict-internal', severity: 'blocker', title: 'Port conflict', message: 'port 80 conflicts', service: 'web' },
          { ruleId: 'port-conflict-internal', severity: 'blocker', title: 'Port conflict', message: 'port 90 conflicts', service: 'api' },
        ],
      })),
    } as unknown as ComposeDoctorService);

    const result = await applyDoctorNetworkingFindings([], {
      nodeId: 1, stackNames: ['stack1'],
      stackFacts: [stubFacts({ services: [
        { name: 'web', networks: [], publishedPorts: [], extraHosts: [] },
        { name: 'api', networks: [], publishedPorts: [], extraHosts: [] },
      ] })],
      snapshot: null,
    });

    expect(result).toHaveLength(2);
    expect(new Set(result.map((f) => f.id)).size).toBe(2);
  });

  it('keeps two service-less port conflicts as two cards with different ids', async () => {
    vi.spyOn(ComposeDoctorService, 'getInstance').mockReturnValue({
      getLatest: vi.fn().mockReturnValue(stubReport({
        stack: 'stack1',
        findings: [
          { ruleId: 'port-conflict-internal', severity: 'warning', title: 'Port conflict', message: '8080 conflicts' },
          { ruleId: 'port-conflict-internal', severity: 'warning', title: 'Port conflict', message: '9090 conflicts' },
        ],
      })),
    } as unknown as ComposeDoctorService);
    const result = await applyDoctorNetworkingFindings([], { nodeId: 1, stackNames: ['stack1'], stackFacts: [stubFacts()], snapshot: null });
    expect(result).toHaveLength(2);
    expect(new Set(result.map((f) => f.id)).size).toBe(2);
  });

  describe('acknowledged findings', () => {
    const dbFacts = () => stubFacts({ services: [{ name: 'db', networks: [], publishedPorts: [], extraHosts: [] }] });
    const reportWith = (findings: PreflightReport['findings']) => {
      vi.spyOn(ComposeDoctorService, 'getInstance').mockReturnValue({
        getLatest: vi.fn().mockReturnValue(stubReport({ stack: 'stack1', findings })),
      } as unknown as ComposeDoctorService);
    };
    const run = (live: NetworkingFinding[] = []) =>
      applyDoctorNetworkingFindings(live, { nodeId: 1, stackNames: ['stack1'], stackFacts: [dbFacts()], snapshot: null });

    it('keeps an acknowledged Doctor-only finding, marked acknowledged, so it can be listed as dismissed', async () => {
      reportWith([{
        ruleId: 'sensitive-service-broad-exposure', severity: 'high', title: 't', message: 'm',
        service: 'db', acknowledged: true, acknowledgementId: 7, acknowledgementReason: 'fronted by a proxy',
      }]);
      const [card] = await run();
      expect(card.acknowledged).toBe(true);
      expect(card.sources).toEqual(['doctor']);
      expect(card.dismissPolicy).toBe('none');
      expect(card.doctorFindings[0].acknowledgement).toEqual({ id: 7, reason: 'fronted by a proxy' });
    });

    it('stays an active card while any occurrence is still open, and follows the open one', async () => {
      reportWith([
        { ruleId: 'sensitive-service-broad-exposure', severity: 'blocker', title: 'old', message: 'm', service: 'db', acknowledged: true, acknowledgementId: 7 },
        { ruleId: 'sensitive-service-broad-exposure', severity: 'warning', title: 'open', message: 'm', service: 'db' },
      ]);
      const [card] = await run();
      expect(card.acknowledged).toBeUndefined();
      expect(card.title).toBe('open');
      expect(card.severity).toBe('medium');
    });

    it('does not decorate a live card with an acknowledged occurrence', async () => {
      reportWith([{
        ruleId: 'network-mode-host', severity: 'high', title: 't', message: 'm', service: 'web',
        sourcePath: 'services.web.network_mode', acknowledged: true, acknowledgementId: 3,
      }]);
      const result = await applyDoctorNetworkingFindings([liveHostFinding('stack1', 'web')], {
        nodeId: 1, stackNames: ['stack1'], stackFacts: [stubFacts()], snapshot: null,
      });
      expect(result).toHaveLength(1);
      expect(result[0].doctorFindings).toEqual([]);
    });

    it('gives the card the same id whether or not it is acknowledged', async () => {
      reportWith([{ ruleId: 'sensitive-service-broad-exposure', severity: 'high', title: 't', message: 'm', service: 'db' }]);
      const open = (await run())[0];
      reportWith([{ ruleId: 'sensitive-service-broad-exposure', severity: 'high', title: 't', message: 'reworded', service: 'db', acknowledged: true, acknowledgementId: 1 }]);
      const acked = (await run())[0];
      expect(acked.id).toBe(open.id);
      expect(acked.id).toBe('sensitive-service-broad-exposure|stack1|db||sensitive-service-broad-exposure');
    });

    it('keeps an internal loopback publication a Doctor-only high card, open or acknowledged', async () => {
      // The live engine deliberately leaves this to Doctor, so the card never
      // gains a live source, and an acknowledgement lists it as dismissed.
      for (const acknowledged of [false, true]) {
        reportWith([{
          ruleId: 'exposure-internal-published',
          severity: 'high',
          title: '"db" is classified internal but publishes a host port',
          message: 'Service "db" is classified as internal exposure, but it publishes 127.0.0.1:5432/tcp to the host.',
          service: 'db',
          ...(acknowledged ? { acknowledged: true, acknowledgementId: 4 } : {}),
        }]);
        const [card] = await run();
        expect(card.sources).toEqual(['doctor']);
        expect(card.severity).toBe('high');
        expect(card.dismissPolicy).toBe('none');
        expect(card.acknowledged).toBe(acknowledged ? true : undefined);
      }
    });
  });

  it('discards a stale finding when the referenced service no longer exists', async () => {
    vi.spyOn(ComposeDoctorService, 'getInstance').mockReturnValue({
      getLatest: vi.fn().mockReturnValue(stubReport({
        stack: 'stack1',
        findings: [{
          ruleId: 'sensitive-service-broad-exposure', severity: 'high', title: 't', message: 'm', service: 'removed-service',
        }],
      })),
    } as unknown as ComposeDoctorService);

    const result = await applyDoctorNetworkingFindings([], {
      nodeId: 1, stackNames: ['stack1'], stackFacts: [stubFacts()], snapshot: null,
    });
    expect(result).toHaveLength(0);
  });

  it('is fail-soft: a getLatest() failure for one stack does not throw and other stacks still contribute', async () => {
    vi.spyOn(ComposeDoctorService, 'getInstance').mockReturnValue({
      getLatest: vi.fn().mockImplementation((_nodeId: number, stack: string) => {
        if (stack === 'broken') throw new Error('db unavailable');
        return stubReport({
          stack,
          findings: [{ ruleId: 'sensitive-service-broad-exposure', severity: 'high', title: 't', message: 'm', service: 'web' }],
        });
      }),
    } as unknown as ComposeDoctorService);

    await expect(applyDoctorNetworkingFindings([], {
      nodeId: 1, stackNames: ['broken', 'stack1'], stackFacts: [stubFacts({ stack: 'stack1' })], snapshot: null,
    })).resolves.toBeDefined();

    const result = await applyDoctorNetworkingFindings([], {
      nodeId: 1, stackNames: ['broken', 'stack1'], stackFacts: [stubFacts({ stack: 'stack1' })], snapshot: null,
    });
    expect(result).toHaveLength(1);
    expect(result[0].stack).toBe('stack1');
  });

  it('never-run stacks are absent (no "never ran" nagging finding)', async () => {
    vi.spyOn(ComposeDoctorService, 'getInstance').mockReturnValue({
      getLatest: vi.fn().mockReturnValue(stubReport({ stack: 'stack1', status: 'never-run', findings: [] })),
    } as unknown as ComposeDoctorService);

    const result = await applyDoctorNetworkingFindings([], {
      nodeId: 1, stackNames: ['stack1'], stackFacts: [stubFacts()], snapshot: null,
    });
    expect(result).toHaveLength(0);
  });
});
