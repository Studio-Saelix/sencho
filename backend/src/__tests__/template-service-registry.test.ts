/**
 * Registry-fetch tests for TemplateService.getTemplates: the response-size cap
 * surfaces a clean error instead of letting an oversized body propagate, the
 * fetch is issued with the size-limit axios options, and both registry formats
 * reach `compose.yaml` with renderable port specs.
 *
 * Port fixtures are verbatim LinuxServer.io payloads. That API sends port values
 * as strings, never sends a `protocol` key, and for some apps carries the
 * protocol inside the container value, so a fixture invented to match the
 * mapper's assumption would pass while real catalogues failed to render.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { promises as dnsPromises } from 'dns';
import axios from 'axios';
import YAML from 'yaml';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { withLoopbackTargetProtection } from './helpers/allowLoopbackTargets';
import { DatabaseService } from '../services/DatabaseService';
import {
  safeHttpAgent,
  safeHttpsAgent,
  UnsafeOutboundTargetError,
} from '../utils/outboundTarget';

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
    isAxiosError: (e: unknown): boolean => !!(e as { isAxiosError?: boolean })?.isAxiosError,
  },
}));

const mockedGet = vi.mocked(axios.get);

let tmpDir: string;
let TemplateService: typeof import('../services/TemplateService').TemplateService;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ TemplateService } = await import('../services/TemplateService'));
});

afterAll(() => {
  vi.restoreAllMocks();
  cleanupTestDb(tmpDir);
});

const FIXTURE_DNS: Record<string, Array<{ address: string; family: 4 | 6 }>> = {
  'api.linuxserver.io': [{ address: '93.184.216.34', family: 4 }],
  'mirror.internal': [{ address: '10.0.0.50', family: 4 }],
  'cdn.github-releases.example': [{ address: '93.184.216.34', family: 4 }],
  'dns-to-metadata.test': [{ address: '169.254.169.254', family: 4 }],
  'dns-to-loopback.test': [{ address: '127.0.0.1', family: 4 }],
};

beforeEach(() => {
  mockedGet.mockReset();
  DatabaseService.getInstance().updateGlobalSetting('template_registry_url', '');
  const realLookup = dnsPromises.lookup.bind(dnsPromises);
  vi.spyOn(dnsPromises, 'lookup').mockImplementation(((hostname: string, options?: unknown) => {
    const key = hostname.toLowerCase();
    if (key in FIXTURE_DNS) {
      return Promise.resolve(FIXTURE_DNS[key]);
    }
    if (key.endsWith('.unresolved.test')) {
      return Promise.reject(Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }));
    }
    return (realLookup as (h: string, o?: unknown) => Promise<unknown>)(hostname, options);
  }) as typeof dnsPromises.lookup);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/**
 * The LinuxServer.io HTTP body the mapper reads. Returned as the axios `data`,
 * so it is the body itself: `{ data: { repositories: { linuxserver } } }`.
 */
function lsioPayload(apps: Record<string, unknown>): unknown {
  return { data: { repositories: { linuxserver: apps } } };
}

/** The single service block of a generated compose file. */
function serviceOf(yaml: string, name: string): Record<string, unknown> {
  const parsed = YAML.parse(yaml) as { services: Record<string, Record<string, unknown>> };
  return parsed.services[name];
}

describe('TemplateService.getTemplates registry size cap', () => {
  it('issues the fetch with content/body size limits', async () => {
    const service = new TemplateService();
    service.clearCache();
    mockedGet.mockResolvedValueOnce({ data: { data: { repositories: { linuxserver: {} } } } });

    await service.getTemplates();

    expect(mockedGet).toHaveBeenCalledTimes(1);
    const [, options] = mockedGet.mock.calls[0];
    expect(options?.maxContentLength).toBe(25 * 1024 * 1024);
    expect(options?.maxBodyLength).toBe(25 * 1024 * 1024);
    expect(options?.maxRedirects).toBe(0);
    expect(options?.proxy).toBe(false);
    expect(options?.httpAgent).toBe(safeHttpAgent);
    expect(options?.httpsAgent).toBe(safeHttpsAgent);
  });

  it('maps an oversized-response error to a clean size-limit message', async () => {
    const service = new TemplateService();
    service.clearCache();
    mockedGet.mockRejectedValueOnce({
      isAxiosError: true,
      message: 'maxContentLength size of 26214400 exceeded',
    });

    await expect(service.getTemplates()).rejects.toThrow(/response exceeded the size limit/i);
  });

  it('maps other registry failures to the generic fetch error', async () => {
    const service = new TemplateService();
    service.clearCache();
    mockedGet.mockRejectedValueOnce({ isAxiosError: true, message: 'ECONNREFUSED' });

    await expect(service.getTemplates()).rejects.toThrow(/Could not fetch templates from registry$/);
  });

  it('maps the default LinuxServer.io response shape into templates', async () => {
    const service = new TemplateService();
    service.clearCache();
    // Real plex payload: it declares no ports at all.
    mockedGet.mockResolvedValueOnce({
      data: lsioPayload({
        plex: {
          name: 'plex',
          description: 'Media server',
          stars: 100,
          arch: ['x86-64'],
          github: 'https://github.com/linuxserver/docker-plex',
          readme: 'https://docs.example/plex',
          config: {
            volumes: [{ path: '/config' }],
            environment: [{ name: 'PUID', desc: 'User ID', default: '1000' }],
          },
        },
      }),
    });

    const templates = await service.getTemplates();
    const plex = templates.find(t => t.title === 'plex');
    expect(plex).toBeDefined();
    expect(plex!.image).toBe('lscr.io/linuxserver/plex:latest');
    expect(plex!.source).toBe('linuxserver');
    expect(plex!.ports).toEqual([]);
    expect(plex!.volumes).toEqual([{ container: '/config', bind: './config' }]);
    expect(plex!.env).toEqual([{ name: 'PUID', label: 'User ID', default: '1000' }]);
    expect(plex!.categories).toEqual(['Media']);
  });

  it('gives a port one protocol when LinuxServer.io embeds it in the container value', async () => {
    const service = new TemplateService();
    service.clearCache();
    // Verbatim swag payload. The third entry carries /udp in `internal` and
    // sends no `protocol` key, which is what produced '443:443/udp/tcp'.
    mockedGet.mockResolvedValueOnce({
      data: lsioPayload({
        swag: {
          name: 'swag',
          description: 'An nginx reverse proxy with automatic ACME certs',
          config: {
            ports: [
              { external: '443', internal: '443', desc: 'HTTPS port', optional: false },
              { external: '80', internal: '80', desc: 'HTTP port', optional: true },
              { external: '443', internal: '443/udp', desc: 'QUIC (HTTP/3) port', optional: true },
            ],
          },
        },
      }),
    });

    const templates = await service.getTemplates();
    const swag = templates.find(t => t.title === 'swag')!;
    expect(swag.ports).toEqual(['443:443/tcp', '80:80/tcp', '443:443/udp']);
    // The generated compose is what Docker Compose will be asked to render.
    const svc = serviceOf(service.generateComposeFromTemplate(swag, 'swag'), 'swag');
    expect(svc.ports).toEqual(['443:443/tcp', '80:80/tcp', '443:443/udp']);
  });

  it('gives a udp-only LinuxServer.io app a single protocol (wireguard)', async () => {
    const service = new TemplateService();
    service.clearCache();
    mockedGet.mockResolvedValueOnce({
      data: lsioPayload({
        wireguard: {
          name: 'wireguard',
          description: 'A blazingly fast, modern, lightweight VPN',
          config: { ports: [{ external: '51820', internal: '51820/udp', desc: 'wireguard port' }] },
        },
      }),
    });

    const templates = await service.getTemplates();
    const wireguard = templates.find(t => t.title === 'wireguard')!;
    expect(wireguard.ports).toEqual(['51820:51820/udp']);
  });

  it('normalizes structured ports from a custom registry too', async () => {
    const service = new TemplateService();
    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'https://templates.example/catalogue.json',
    );
    service.clearCache();
    // A custom registry publishing structured ports, plus a Portainer-style
    // string. Both must reach compose.yaml as renderable specs.
    mockedGet.mockResolvedValueOnce({
      data: {
        version: '3',
        templates: [
          {
            type: 1,
            title: 'structured',
            image: 'example/structured:latest',
            ports: [{ external: '8443', internal: '443/udp' }],
          },
          {
            type: 1,
            title: 'stringform',
            image: 'example/stringform:latest',
            ports: ['8080:80/udp'],
          },
        ],
      },
    });

    const templates = await service.getTemplates();
    expect(templates.map(t => t.title)).toEqual(['structured', 'stringform']);
    expect(templates.find(t => t.title === 'structured')!.ports).toEqual(['8443:443/udp']);
    expect(templates.find(t => t.title === 'stringform')!.ports).toEqual(['8080:80/udp']);
  });

  it('drops a custom-registry port entry it cannot represent and keeps the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const service = new TemplateService();
    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'https://templates.example/catalogue.json',
    );
    service.clearCache();
    mockedGet.mockResolvedValueOnce({
      data: {
        version: '3',
        templates: [{
          type: 1,
          title: 'mixed',
          image: 'example/mixed:latest',
          ports: [{ note: 'no port here' }, '8080:80'],
        }],
      },
    });

    const templates = await service.getTemplates();
    expect(templates[0].ports).toEqual(['8080:80']);
    expect(warn.mock.calls.some(c => c.join(' ').includes('templates.example'))).toBe(true);
    warn.mockRestore();
  });

  it('maps an LSIO payload served from a non-LSIO host', async () => {
    const service = new TemplateService();
    // A mirror or caching proxy in front of the LinuxServer.io API serves the
    // same body from a different hostname. Choosing the mapper by hostname sent
    // this body to the Portainer mapper, which found no templates and returned
    // an empty App Store with no error.
    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'https://mirror.internal/catalogue.json',
    );
    service.clearCache();
    mockedGet.mockResolvedValueOnce({
      data: lsioPayload({
        wireguard: {
          name: 'wireguard',
          description: 'A lightweight VPN',
          config: { ports: [{ external: '51820', internal: '51820/udp' }] },
        },
      }),
    });

    const templates = await service.getTemplates();
    const wireguard = templates.find(t => t.title === 'wireguard');
    expect(wireguard).toBeDefined();
    expect(wireguard!.source).toBe('linuxserver');
    expect(wireguard!.ports).toEqual(['51820:51820/udp']);
  });

  it.each([
    ['a Portainer v1 top-level array', [{ type: 1, title: 'x', image: 'x:1' }]],
    ['an unrelated object', { hello: 'world' }],
    ['an empty body', {}],
    ['a string body', 'not a catalogue'],
    ['a null catalogue under the LinuxServer key', { data: { repositories: { linuxserver: null } } }],
    ['null', null],
  ])('errors instead of returning an empty catalogue for %s', async (_label, body) => {
    const service = new TemplateService();
    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'https://templates.example/catalogue.json',
    );
    service.clearCache();
    mockedGet.mockResolvedValueOnce({ data: body });

    await expect(service.getTemplates()).rejects.toThrow(/not in a format Sencho reads/);
  });

  it('names both supported shapes and the unsupported v1 format in that error', async () => {
    const service = new TemplateService();
    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'https://templates.example/catalogue.json',
    );
    service.clearCache();
    mockedGet.mockResolvedValueOnce({ data: { unexpected: true } });

    await expect(service.getTemplates()).rejects.toThrow(
      /data\.repositories\.linuxserver[\s\S]*templates array[\s\S]*v1/,
    );
  });

  it('accepts an empty Portainer catalogue without erroring', async () => {
    const service = new TemplateService();
    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'https://templates.example/catalogue.json',
    );
    service.clearCache();
    // A registry with nothing in it is a valid answer, not an unreadable one.
    mockedGet.mockResolvedValueOnce({ data: { version: '3', templates: [] } });

    await expect(service.getTemplates()).resolves.toEqual([]);
  });

  it('accepts an empty LSIO catalogue without erroring', async () => {
    const service = new TemplateService();
    service.clearCache();
    mockedGet.mockResolvedValueOnce({ data: lsioPayload({}) });

    await expect(service.getTemplates()).resolves.toEqual([]);
  });

  it('caches per registry URL, so a changed URL is never served a stale catalogue', async () => {
    const service = new TemplateService();
    service.clearCache();

    mockedGet.mockResolvedValueOnce({ data: lsioPayload({ plex: { name: 'plex', description: 'p' } }) });
    const first = await service.getTemplates();
    expect(first.map(t => t.title)).toEqual(['plex']);

    // Same registry: served from cache, no second fetch.
    const cached = await service.getTemplates();
    expect(mockedGet).toHaveBeenCalledTimes(1);
    expect(cached.map(t => t.title)).toEqual(['plex']);

    // Operator points at a different registry. A shared key would keep serving
    // the previous catalogue until its 24h TTL expired.
    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'https://templates.example/catalogue.json',
    );
    mockedGet.mockResolvedValueOnce({
      data: { version: '3', templates: [{ type: 1, title: 'other', image: 'example/other:latest' }] },
    });
    const switched = await service.getTemplates();
    expect(mockedGet).toHaveBeenCalledTimes(2);
    expect(switched.map(t => t.title)).toEqual(['other']);

    // Switching back finds the original entry still cached, not refetched.
    DatabaseService.getInstance().updateGlobalSetting('template_registry_url', '');
    const back = await service.getTemplates();
    expect(mockedGet).toHaveBeenCalledTimes(2);
    expect(back.map(t => t.title)).toEqual(['plex']);
  });

  it('clearCache drops every registry, including one that is no longer configured', async () => {
    const service = new TemplateService();
    service.clearCache();
    mockedGet.mockResolvedValueOnce({ data: lsioPayload({ plex: { name: 'plex', description: 'p' } }) });
    await service.getTemplates();

    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'https://templates.example/catalogue.json',
    );
    service.clearCache();
    mockedGet.mockResolvedValueOnce({
      data: { version: '3', templates: [{ type: 1, title: 'other', image: 'example/other:latest' }] },
    });
    const afterClear = await service.getTemplates();
    expect(mockedGet).toHaveBeenCalledTimes(2);
    expect(afterClear.map(t => t.title)).toEqual(['other']);
  });

  it('maps LSIO :ro volume paths and skips optional volumes (fail2ban)', async () => {
    const service = new TemplateService();
    service.clearCache();
    mockedGet.mockResolvedValueOnce({
      data: {
        data: {
          repositories: {
            linuxserver: {
              fail2ban: {
                name: 'fail2ban',
                description: 'Ban IPs',
                config: {
                  volumes: [
                    { path: '/config', host_path: '/path/to/fail2ban/config', optional: false },
                    { path: '/var/log:ro', host_path: '/var/log', optional: false },
                    {
                      path: '/remotelogs/nginx:ro',
                      host_path: '/path/to/nginx/log',
                      optional: true,
                    },
                  ],
                },
              },
            },
          },
        },
      },
    });

    const templates = await service.getTemplates();
    const fail2ban = templates.find(t => t.title === 'fail2ban')!;
    expect(fail2ban.volumes).toEqual([
      { container: '/config', bind: './config' },
      { container: '/var/log', bind: '/var/log', readonly: true },
    ]);

    const yaml = service.generateComposeFromTemplate(fail2ban, 'fail2ban');
    const parsed = YAML.parse(yaml) as { services: { fail2ban: { volumes: string[] } } };
    expect(parsed.services.fail2ban.volumes).toEqual([
      './config:/config',
      '/var/log:/var/log:ro',
    ]);
  });

  it('maps LSIO :ro volume with placeholder host_path (mame)', async () => {
    const service = new TemplateService();
    service.clearCache();
    mockedGet.mockResolvedValueOnce({
      data: {
        data: {
          repositories: {
            linuxserver: {
              mame: {
                name: 'mame',
                description: 'MAME',
                config: {
                  volumes: [
                    { path: '/config', host_path: '/path/to/config', optional: false },
                    { path: '/mame:ro', host_path: '/path/to/mame/assets', optional: false },
                  ],
                },
              },
            },
          },
        },
      },
    });

    const templates = await service.getTemplates();
    const mame = templates.find(t => t.title === 'mame');
    expect(mame!.volumes).toEqual([
      { container: '/config', bind: './config' },
      { container: '/mame', bind: './mame', readonly: true },
    ]);
  });
});

describe('TemplateService.getTemplates outbound target and redirect safety', () => {
  it.each([
    ['loopback IPv4', 'http://127.0.0.1:8080/templates.json'],
    ['loopback IPv6', 'http://[::1]:8080/templates.json'],
    ['IPv4-mapped loopback IPv6', 'http://[::ffff:127.0.0.1]/templates.json'],
    ['AWS/GCP link-local metadata', 'http://169.254.169.254/latest/meta-data/'],
    ['Alibaba metadata', 'http://100.100.100.200/latest/meta-data/'],
    ['IPv6 link-local', 'http://[fe80::1]/templates.json'],
    ['AWS IPv6 metadata', 'http://[fd00:ec2::254]/latest/meta-data/'],
    ['DNS resolving to metadata', 'https://dns-to-metadata.test/templates.json'],
    ['DNS resolving to loopback', 'https://dns-to-loopback.test/templates.json'],
    ['non-HTTP protocol', 'file:///etc/passwd'],
  ])('blocks %s before issuing any HTTP request', async (_label, url) => {
    const service = new TemplateService();
    DatabaseService.getInstance().updateGlobalSetting('template_registry_url', url);
    service.clearCache();

    await expect(withLoopbackTargetProtection(() => service.getTemplates()))
      .rejects.toThrow('Template registry URL target is not allowed');
    expect(mockedGet).not.toHaveBeenCalled();
  });

  it('maps unresolvable registry hostnames to a clear error before fetching', async () => {
    const service = new TemplateService();
    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'https://missing.unresolved.test/templates.json',
    );
    service.clearCache();

    await expect(withLoopbackTargetProtection(() => service.getTemplates()))
      .rejects.toThrow('Template registry URL host could not be resolved');
    expect(mockedGet).not.toHaveBeenCalled();
  });

  it.each([
    ['10.0.0.0/8 LAN', 'http://10.0.0.10:8080/templates.json'],
    ['172.16.0.0/12 LAN', 'http://172.16.0.10:8080/templates.json'],
    ['192.168.0.0/16 LAN', 'http://192.168.1.50:8080/templates.json'],
  ])('allows private %s custom registries', async (_label, url) => {
    const service = new TemplateService();
    DatabaseService.getInstance().updateGlobalSetting('template_registry_url', url);
    service.clearCache();
    mockedGet.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: { version: '3', templates: [{ type: 1, title: 'lan-app', image: 'lan/app:latest' }] },
    });

    const templates = await withLoopbackTargetProtection(() => service.getTemplates());
    expect(templates.map(t => t.title)).toEqual(['lan-app']);
    expect(mockedGet).toHaveBeenCalledTimes(1);
    expect(mockedGet.mock.calls[0][0]).toBe(url);
  });

  it('respects SENCHO_E2E_ALLOW_LOOPBACK_OUTBOUND in test mode while still blocking metadata', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('SENCHO_E2E_ALLOW_LOOPBACK_OUTBOUND', 'true');
    const service = new TemplateService();

    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'http://127.0.0.1:9999/templates.json',
    );
    service.clearCache();
    mockedGet.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: { version: '3', templates: [{ type: 1, title: 'e2e-app', image: 'e2e/app:latest' }] },
    });

    const templates = await withLoopbackTargetProtection(() => service.getTemplates());
    expect(templates.map(t => t.title)).toEqual(['e2e-app']);

    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'http://169.254.169.254/latest/meta-data/',
    );
    service.clearCache();
    await expect(withLoopbackTargetProtection(() => service.getTemplates()))
      .rejects.toThrow('Template registry URL target is not allowed');
  });

  it.each([301, 302, 307, 308])('follows a %d redirect to a safe public destination', async (status) => {
    const service = new TemplateService();
    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'https://templates.example/catalogue.json',
    );
    service.clearCache();
    mockedGet
      .mockResolvedValueOnce({
        status,
        headers: { location: 'https://cdn.github-releases.example/v2/templates.json' },
        data: '',
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: { version: '3', templates: [{ type: 1, title: 'redirected-app', image: 'cdn/app:latest' }] },
      });

    const templates = await service.getTemplates();
    expect(templates.map(t => t.title)).toEqual(['redirected-app']);
    expect(mockedGet).toHaveBeenCalledTimes(2);
    expect(mockedGet.mock.calls[0][0]).toBe('https://templates.example/catalogue.json');
    expect(mockedGet.mock.calls[1][0]).toBe('https://cdn.github-releases.example/v2/templates.json');
  });

  it('follows a relative redirect hop safely', async () => {
    const service = new TemplateService();
    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'https://templates.example/latest.json',
    );
    service.clearCache();
    mockedGet
      .mockResolvedValueOnce({
        status: 302,
        headers: { location: '/v2/catalogue.json' },
        data: '',
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: { version: '3', templates: [{ type: 1, title: 'rel-app', image: 'rel/app:latest' }] },
      });

    const templates = await service.getTemplates();
    expect(templates.map(t => t.title)).toEqual(['rel-app']);
    expect(mockedGet.mock.calls[1][0]).toBe('https://templates.example/v2/catalogue.json');
  });

  it.each([
    ['metadata IP', 302, 'http://169.254.169.254/latest/meta-data/'],
    ['loopback IP', 301, 'http://127.0.0.1:1852/api/meta'],
    ['IPv6 metadata', 307, 'http://[fd00:ec2::254]/latest/meta-data/'],
    ['non-HTTP scheme', 308, 'file:///etc/passwd'],
  ])('blocks a redirect hop targeting %s without contacting it', async (_label, status, location) => {
    const service = new TemplateService();
    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'http://192.168.1.50:8080/templates.json',
    );
    service.clearCache();
    mockedGet.mockResolvedValueOnce({
      status,
      headers: { location },
      data: '',
    });

    await expect(withLoopbackTargetProtection(() => service.getTemplates()))
      .rejects.toThrow('Template registry URL target is not allowed');
    expect(mockedGet).toHaveBeenCalledTimes(1);
  });

  it('bounds redirect chains and fails cleanly on redirect loops', async () => {
    const service = new TemplateService();
    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'https://templates.example/loop.json',
    );
    service.clearCache();
    mockedGet.mockResolvedValue({
      status: 302,
      headers: { location: 'https://templates.example/loop.json' },
      data: '',
    });

    await expect(service.getTemplates()).rejects.toThrow(/too many redirects/i);
    expect(mockedGet).toHaveBeenCalledTimes(6);
  });

  it('maps a connect-time UnsafeOutboundTargetError wrapped as cause to an operator-facing message', async () => {
    const service = new TemplateService();
    DatabaseService.getInstance().updateGlobalSetting(
      'template_registry_url',
      'https://templates.example/rebind.json',
    );
    service.clearCache();
    const wrapped = Object.assign(new Error('Request failed'), {
      isAxiosError: true,
      cause: new UnsafeOutboundTargetError('blocked'),
    });
    mockedGet.mockRejectedValueOnce(wrapped);

    await expect(service.getTemplates())
      .rejects.toThrow('Template registry URL target is not allowed');
  });
});
