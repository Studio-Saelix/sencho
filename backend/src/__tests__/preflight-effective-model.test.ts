/**
 * parseEffectiveModel: turns `docker compose config --format json` output into
 * the structural facts the preflight rules need. The critical property is that
 * it never retains an environment VALUE (only key names).
 */
import { describe, it, expect } from 'vitest';
import { parseEffectiveModel } from '../services/preflight/effectiveModel';

const SECRET = 'topsecret-9f3a-value';
const LABEL_SECRET = 'label-secret-7b21-value';

function render() {
  return {
    name: 'myapp',
    services: {
      web: {
        image: 'nginx:latest',
        ports: [
          { mode: 'ingress', target: 80, published: '8080', protocol: 'tcp' },
          { target: 53, published: '5300', protocol: 'udp', host_ip: '127.0.0.1' },
          { target: 90, published: '9000-9002', protocol: 'tcp' },
        ],
        volumes: [
          { type: 'bind', source: '/srv/data', target: '/data' },
          { type: 'volume', source: 'cache', target: '/var/cache' },
        ],
        privileged: true,
        network_mode: 'host',
        restart: 'unless-stopped',
        healthcheck: { test: ['CMD', 'true'] },
        deploy: { placement: { constraints: [] } },
        container_name: 'web1',
        user: '1000:1000',
        environment: { DB_PASSWORD: SECRET, PUID: '1000' },
        networks: { backend: { aliases: ['www', 'web'] }, shared: null },
        extra_hosts: ['host.docker.internal:host-gateway'],
        labels: { 'traefik.enable': 'true', 'secret.label': LABEL_SECRET },
      },
    },
    networks: {
      default: { name: 'myapp_default' },
      backend: { name: 'myapp_backend', internal: true },
      shared: { name: 'shared_net', external: true },
    },
    volumes: {
      cache: { name: 'myapp_cache' },
      ext: { name: 'shared_vol', external: true },
    },
  };
}

describe('parseEffectiveModel', () => {
  it('extracts structural facts from the rendered model', () => {
    const m = parseEffectiveModel(render(), 'fallback');
    expect(m.projectName).toBe('myapp');
    const web = m.services[0];
    expect(web.name).toBe('web');
    expect(web.image).toBe('nginx:latest');
    expect(web.privileged).toBe(true);
    expect(web.networkMode).toBe('host');
    expect(web.restart).toBe('unless-stopped');
    expect(web.hasHealthcheck).toBe(true);
    expect(web.deploy).toBeDefined();
    expect(web.containerName).toBe('web1');
    expect(web.user).toBe('1000:1000');
    expect(web.binds).toEqual([{ source: '/srv/data', target: '/data' }]);
    expect(web.namedVolumes).toEqual(['cache']);
  });

  it('parses ports with host IP, protocol, and ranges', () => {
    const web = parseEffectiveModel(render(), 'fallback').services[0];
    expect(web.ports).toEqual([
      { startPort: 8080, endPort: 8080, hostIp: '', protocol: 'tcp' },
      { startPort: 5300, endPort: 5300, hostIp: '127.0.0.1', protocol: 'udp' },
      { startPort: 9000, endPort: 9002, hostIp: '', protocol: 'tcp' },
    ]);
  });

  it('resolves top-level networks and volumes with external and internal flags', () => {
    const m = parseEffectiveModel(render(), 'fallback');
    const emptyResourceExtras = {
      driverKind: 'default',
      hasDriverOpts: false,
      hasCustomIpam: false,
      attachable: false,
      ipv4Enabled: true,
      ipv6Enabled: false,
      hasLabels: false,
    } as const;
    expect(m.networks.shared).toEqual({ name: 'shared_net', external: true, internal: false, ...emptyResourceExtras });
    expect(m.networks.default).toEqual({ name: 'myapp_default', external: false, internal: false, ...emptyResourceExtras });
    expect(m.networks.backend).toEqual({ name: 'myapp_backend', external: false, internal: true, ...emptyResourceExtras });
    expect(m.volumes.ext).toEqual({ name: 'shared_vol', external: true, internal: false, ...emptyResourceExtras });
    expect(m.volumes.cache).toEqual({ name: 'myapp_cache', external: false, internal: false, ...emptyResourceExtras });
  });

  it('keeps the host path of a volume declared with o=bind, and of no other volume', () => {
    const volume = (driver_opts: Record<string, string>, driver?: string) => ({ driver_opts, driver });
    const { volumes } = parseEffectiveModel({ volumes: {
      media: volume({ type: 'none', o: 'bind', device: '/srv/media/' }),
      flags: volume({ type: 'none', o: 'ro, rbind', device: '/srv/media' }, 'local'),
      nfs: volume({ type: 'nfs', o: 'addr=10.0.0.5,rw', device: ':/srv/media' }),
      plugin: volume({ o: 'bind', device: '/srv/media' }, 'other'),
    } }, 'fallback');
    expect(Object.values(volumes).map((v) => v.bindDevice)).toEqual(['/srv/media/', '/srv/media', undefined, undefined]);
  });

  it('parses service network membership (key-space) with aliases', () => {
    const web = parseEffectiveModel(render(), 'fallback').services[0];
    expect(web.networks).toEqual([
      { key: 'backend', aliases: ['www', 'web'] },
      { key: 'shared', aliases: [] },
    ]);
  });

  it('parses service network membership from the list form', () => {
    const m = parseEffectiveModel({ services: { s: { networks: ['frontend', 'backend'] } } }, 'p');
    expect(m.services[0].networks).toEqual([
      { key: 'frontend', aliases: [] },
      { key: 'backend', aliases: [] },
    ]);
  });

  it('parses extra_hosts in list and map form', () => {
    const web = parseEffectiveModel(render(), 'fallback').services[0];
    expect(web.extraHosts).toEqual(['host.docker.internal:host-gateway']);
    const mapForm = parseEffectiveModel({ services: { s: { extra_hosts: { 'db.local': '10.0.0.5' } } } }, 'p');
    expect(mapForm.services[0].extraHosts).toEqual(['db.local:10.0.0.5']);
  });

  it('reads label KEY names only, never label values', () => {
    const web = parseEffectiveModel(render(), 'fallback').services[0];
    expect(web.labelKeys).toEqual(['traefik.enable', 'secret.label']);
    // A label value can carry a secret; it must not survive into the model.
    expect(JSON.stringify(parseEffectiveModel(render(), 'fallback'))).not.toContain(LABEL_SECRET);
  });

  it('reads label key names from the list form without keeping the value', () => {
    const m = parseEffectiveModel({ services: { s: { labels: [`secret.label=${LABEL_SECRET}`, 'plain'] } } }, 'p');
    expect(m.services[0].labelKeys).toEqual(['secret.label', 'plain']);
    expect(JSON.stringify(m)).not.toContain(LABEL_SECRET);
  });

  it('keeps validated reverse-proxy routes only for a service whose labels declare one', () => {
    const m = parseEffectiveModel({
      name: 'proxy',
      services: {
        web: {
          labels: {
            'traefik.http.routers.web.rule': 'Host(`app.example.com`) && Headers(`X-Token`, `MODEL-HEADER-MUST-NOT-LEAK`)',
            'traefik.http.routers.web.tls': 'true',
            'traefik.http.middlewares.auth.basicauth.users': 'admin:BASIC-AUTH-MUST-NOT-LEAK',
          },
        },
        plain: { labels: { 'io.sencho.url': 'https://plain.example.com' } },
      },
    }, 'proxy');
    const web = m.services.find(service => service.name === 'web');
    const plain = m.services.find(service => service.name === 'plain');
    expect(web?.proxyRoutes).toEqual([{
      provider: 'traefik',
      name: 'web',
      urls: ['https://app.example.com'],
      wildcards: [],
      unreadHosts: false,
    }]);
    // Absent, not empty, for a service without a route.
    expect(plain && 'proxyRoutes' in plain).toBe(false);
    // No value from the rule, nor the credential label's value, reaches the model.
    const serialized = JSON.stringify(m);
    expect(serialized).not.toContain('BASIC-AUTH-MUST-NOT-LEAK');
    expect(serialized).not.toContain('MODEL-HEADER-MUST-NOT-LEAK');
  });

  it('does not carry a caddy block body into the effective model', () => {
    const m = parseEffectiveModel({
      name: 'proxy',
      services: {
        web: { labels: { caddy_1: 'app.example.com {\n  reverse_proxy app:8080\n}' } },
      },
    }, 'proxy');
    expect(m.services[0].proxyRoutes).toEqual([{
      provider: 'caddy',
      name: '1',
      urls: ['https://app.example.com'],
      wildcards: [],
      unreadHosts: true,
    }]);
    expect(JSON.stringify(m)).not.toContain('app:8080');
  });

  it('reads environment KEY names only, never values', () => {
    const m = parseEffectiveModel(render(), 'fallback');
    expect(m.services[0].envKeys).toEqual(['DB_PASSWORD', 'PUID']);
    // The secret value must not survive anywhere in the parsed model.
    expect(JSON.stringify(m)).not.toContain(SECRET);
  });

  it('reads env key names from the array form without keeping the value', () => {
    const m = parseEffectiveModel(
      { services: { api: { environment: [`TOKEN=${SECRET}`, 'MODE=prod'] } } },
      'fallback',
    );
    expect(m.services[0].envKeys).toEqual(['TOKEN', 'MODE']);
    expect(JSON.stringify(m)).not.toContain(SECRET);
  });

  it('records enabled socket-proxy API flags when the value is exactly 1', () => {
    const mapForm = parseEffectiveModel({
      services: {
        proxy: {
          environment: {
            CONTAINERS: '1',
            POST: '1',
            DELETE: '0',
            IMAGES: '1',
            DB_PASSWORD: SECRET,
          },
        },
      },
    }, 'p');
    expect(mapForm.services[0].enabledProxyApiFlags.sort()).toEqual(['CONTAINERS', 'IMAGES', 'POST']);
    expect(mapForm.services[0].envKeys).toContain('DB_PASSWORD');
    expect(JSON.stringify(mapForm)).not.toContain(SECRET);

    const arrayForm = parseEffectiveModel({
      services: {
        proxy: {
          environment: ['POST=1', 'DELETE=0', 'EVENTS=1', `TOKEN=${SECRET}`],
        },
      },
    }, 'p');
    expect(arrayForm.services[0].enabledProxyApiFlags.sort()).toEqual(['EVENTS', 'POST']);
    expect(JSON.stringify(arrayForm)).not.toContain(SECRET);

    const absent = parseEffectiveModel({
      services: { proxy: { environment: { CONTAINERS: '1' } } },
    }, 'p');
    expect(absent.services[0].enabledProxyApiFlags).toEqual(['CONTAINERS']);
    expect(absent.services[0].enabledProxyApiFlags).not.toContain('POST');

    // Only the literal value `1` enables a group. Upstream proxy images 403
    // every other value (true/yes/banana/on), so truthy-word semantics would
    // false-positive a locked-down config as mutating.
    const nonExact = parseEffectiveModel({
      services: {
        proxy: {
          environment: {
            POST: 'true', DELETE: ' YES ', IMAGES: 'false', INFO: 'on',
            EVENTS: 'off', NETWORKS: '', VOLUMES: 'enabled', CONTAINERS: '1',
          },
        },
      },
    }, 'p');
    expect(nonExact.services[0].enabledProxyApiFlags).toEqual(['CONTAINERS']);
  });

  it('keeps only the host of a tcp:// Docker endpoint from command, entrypoint, and DOCKER_HOST', () => {
    const m = parseEffectiveModel({
      services: {
        traefik: {
          command: ['--providers.docker.endpoint=tcp://dockerproxy:2375', `--certificatesresolvers.le.acme.email=${SECRET}`],
          entrypoint: '/entrypoint.sh --host tcp://other-proxy',
        },
        plain: { command: 'serve' },
      },
    }, 'p');
    expect(m.services[0].dockerEndpointHosts.sort()).toEqual(['dockerproxy', 'other-proxy']);
    expect(m.services[1].dockerEndpointHosts).toEqual([]);
    expect(JSON.stringify(m)).not.toContain(SECRET);

    const withUserInfo = parseEffectiveModel({
      services: { app: { command: [`-H tcp://admin:${SECRET}@dockerproxy:2375`] } },
    }, 'p');
    expect(withUserInfo.services[0].dockerEndpointHosts).toEqual(['dockerproxy']);
    expect(JSON.stringify(withUserInfo)).not.toContain(SECRET);
    expect(JSON.stringify(withUserInfo)).not.toContain('admin');

    // DOCKER_HOST contributes its tcp host; unix:// and empty values do not.
    const fromEnv = parseEffectiveModel({
      services: {
        app: { environment: { DOCKER_HOST: `tcp://admin:${SECRET}@proxy:2375` } },
        unix: { environment: { DOCKER_HOST: 'unix:///var/run/docker.sock' } },
        empty: { environment: { DOCKER_HOST: '' } },
        arrayForm: { environment: [`DOCKER_HOST=tcp://socket-proxy:2375`] },
      },
    }, 'p');
    expect(fromEnv.services.find(s => s.name === 'app')!.dockerEndpointHosts).toEqual(['proxy']);
    expect(fromEnv.services.find(s => s.name === 'unix')!.dockerEndpointHosts).toEqual([]);
    expect(fromEnv.services.find(s => s.name === 'empty')!.dockerEndpointHosts).toEqual([]);
    expect(fromEnv.services.find(s => s.name === 'arrayForm')!.dockerEndpointHosts).toEqual(['socket-proxy']);
    expect(JSON.stringify(fromEnv)).not.toContain(SECRET);
    expect(JSON.stringify(fromEnv)).not.toContain('admin');
  });

  it('parses the short-string port form, keeping a container-only entry as dynamic', () => {
    const m = parseEffectiveModel({ services: { s: { ports: ['127.0.0.1:8080:80/udp', '8443:443', '90'] } } }, 'p');
    expect(m.services[0].ports).toEqual([
      { startPort: 8080, endPort: 8080, hostIp: '127.0.0.1', protocol: 'udp' },
      { startPort: 8443, endPort: 8443, hostIp: '', protocol: 'tcp' },
      { startPort: 0, endPort: 0, hostIp: '', protocol: 'tcp', dynamic: true, targetStartPort: 90, targetEndPort: 90 },
    ]);
  });

  it('folds a long-form protocol Compose rendered as written to the lower case Docker reports', () => {
    const m = parseEffectiveModel({ services: { s: { ports: [{ target: 80, published: '8080', protocol: 'TCP' }] } } }, 'p');
    expect(m.services[0].ports).toEqual([{ startPort: 8080, endPort: 8080, hostIp: '', protocol: 'tcp' }]);
  });

  it.each<[string, unknown, { hostIp: string; protocol: string; target: number }]>([
    ['no published key', { target: 51820, protocol: 'udp' }, { hostIp: '', protocol: 'udp', target: 51820 }],
    ['no published key on an interface', { target: 51820, host_ip: '127.0.0.1', protocol: 'udp' }, { hostIp: '127.0.0.1', protocol: 'udp', target: 51820 }],
    ['published "0"', { target: 51820, published: '0', protocol: 'udp' }, { hostIp: '', protocol: 'udp', target: 51820 }],
    ['published 0 as a number', { target: 51820, published: 0, host_ip: '127.0.0.1' }, { hostIp: '127.0.0.1', protocol: 'tcp', target: 51820 }],
    ['an empty published value', { target: 80, published: '' }, { hostIp: '', protocol: 'tcp', target: 80 }],
    ['a short entry with an empty host port', '127.0.0.1::51820/udp', { hostIp: '127.0.0.1', protocol: 'udp', target: 51820 }],
    ['a short entry with host port 0', '0:80', { hostIp: '', protocol: 'tcp', target: 80 }],
    ['a short IPv6 entry with an empty host port', '[::1]::51820/udp', { hostIp: '::1', protocol: 'udp', target: 51820 }],
  ])('keeps %s as a dynamic publication', (_label, entry, expected) => {
    const m = parseEffectiveModel({ services: { s: { ports: [entry] } } }, 'p');
    expect(m.services[0].ports).toEqual([{
      hostIp: expected.hostIp,
      protocol: expected.protocol,
      startPort: 0,
      endPort: 0,
      dynamic: true,
      targetStartPort: expected.target,
      targetEndPort: expected.target,
    }]);
  });

  it('keeps a bracketed IPv6 short entry with a fixed host port, and drops entries with no target or a bad port', () => {
    const m = parseEffectiveModel({ services: { s: { ports: ['[::1]:51820:51820/udp', { published: '' }, { target: 'x', published: 0 }, { target: 80, published: 'abc' }, '[::1]:80', '8080x', { target: '80-', published: 0 }, { target: 0 }, '8080:8080x', '8080:0', { target: 'x', published: 8080 }] } } }, 'p');
    expect(m.services[0].ports).toEqual([{ startPort: 51820, endPort: 51820, hostIp: '::1', protocol: 'udp' }]);
  });

  it('keeps a range whose host port starts at 0 as dynamic, as Compose does', () => {
    const m = parseEffectiveModel({ services: { s: { ports: ['0-80:80'] } } }, 'p');
    expect(m.services[0].ports).toEqual([{ startPort: 0, endPort: 0, hostIp: '', protocol: 'tcp', dynamic: true, targetStartPort: 80, targetEndPort: 80 }]);
  });

  it('reads the numeric spellings Compose accepts, and drops the ports it refuses', () => {
    const m = parseEffectiveModel({ services: { s: { ports: ['+80:80', '00080-081:80', '+0:80', { target: '+80', published: '+8080' }, '65536:80', '80-65536:80', '8002-8000:80', ' 80:80'] } } }, 'p');
    expect(m.services[0].ports).toEqual([
      { startPort: 80, endPort: 80, hostIp: '', protocol: 'tcp' },
      { startPort: 80, endPort: 81, hostIp: '', protocol: 'tcp' },
      { startPort: 0, endPort: 0, hostIp: '', protocol: 'tcp', dynamic: true, targetStartPort: 80, targetEndPort: 80 },
      { startPort: 8080, endPort: 8080, hostIp: '', protocol: 'tcp' },
    ]);
  });

  it('treats a disabled healthcheck as none', () => {
    const m = parseEffectiveModel({ services: { web: { healthcheck: { disable: true } } } }, 'fallback');
    expect(m.services[0].hasHealthcheck).toBe(false);
    expect(m.services[0].composeHealthcheck).toBe('disabled');
  });

  it('treats test NONE as a disabled healthcheck', () => {
    const m = parseEffectiveModel({ services: { web: { healthcheck: { test: ['NONE'] } } } }, 'fallback');
    expect(m.services[0].hasHealthcheck).toBe(false);
    expect(m.services[0].composeHealthcheck).toBe('disabled');
  });

  it('treats empty or disable:false healthcheck objects as absent', () => {
    expect(parseEffectiveModel({ services: { web: { healthcheck: {} } } }, 'fallback').services[0]).toMatchObject({
      hasHealthcheck: false,
      composeHealthcheck: 'absent',
    });
    expect(parseEffectiveModel({ services: { web: { healthcheck: { disable: false } } } }, 'fallback').services[0]).toMatchObject({
      hasHealthcheck: false,
      composeHealthcheck: 'absent',
    });
  });

  it('falls back to the provided project name and yields an empty model for garbage', () => {
    const m = parseEffectiveModel({ services: {} }, 'mystack');
    expect(m.projectName).toBe('mystack');
    expect(m.services).toEqual([]);
    const empty = parseEffectiveModel(null, 'mystack');
    expect(empty.services).toEqual([]);
    expect(empty.networks).toEqual({});
  });
});

describe('parseStorageMounts (storage inventory field)', () => {
  it('captures every long-form mount type with the read-only flag', () => {
    const m = parseEffectiveModel({
      services: {
        app: {
          volumes: [
            { type: 'bind', source: '/srv/data', target: '/data', read_only: true },
            { type: 'volume', source: 'cache', target: '/var/cache' },
            { type: 'volume', target: '/anon' }, // anonymous: a volume with no source
            { type: 'tmpfs', target: '/run' },
          ],
        },
      },
    }, 'p');
    expect(m.services[0].storageMounts).toEqual([
      { type: 'bind', source: '/srv/data', target: '/data', readOnly: true },
      { type: 'named', source: 'cache', target: '/var/cache', readOnly: false },
      { type: 'anonymous', target: '/anon', readOnly: false },
      { type: 'tmpfs', target: '/run', readOnly: false },
    ]);
  });

  it('captures the service-level tmpfs field in string and array form', () => {
    const single = parseEffectiveModel({ services: { s: { tmpfs: '/tmp' } } }, 'p');
    expect(single.services[0].storageMounts).toEqual([{ type: 'tmpfs', target: '/tmp', readOnly: false }]);
    const many = parseEffectiveModel({ services: { s: { tmpfs: ['/tmp', '/run'] } } }, 'p');
    expect(many.services[0].storageMounts).toEqual([
      { type: 'tmpfs', target: '/tmp', readOnly: false },
      { type: 'tmpfs', target: '/run', readOnly: false },
    ]);
  });

  it('parses short-form binds, named volumes, and read-only / comma options', () => {
    const m = parseEffectiveModel({
      services: { s: { volumes: ['/host:/data:ro', './rel:/rel', 'vol:/v:rw,Z'] } },
    }, 'p');
    expect(m.services[0].storageMounts).toEqual([
      { type: 'bind', source: '/host', target: '/data', readOnly: true },
      { type: 'bind', source: './rel', target: '/rel', readOnly: false },
      { type: 'named', source: 'vol', target: '/v', readOnly: false },
    ]);
  });

  it('treats a single-token short volume as an anonymous mount at that container path', () => {
    const m = parseEffectiveModel({ services: { s: { volumes: ['/data'] } } }, 'p');
    expect(m.services[0].storageMounts).toEqual([{ type: 'anonymous', target: '/data', readOnly: false }]);
  });

  it('drops an unparseable single-token short volume rather than inventing a mount', () => {
    const m = parseEffectiveModel({ services: { s: { volumes: ['notapath'] } } }, 'p');
    expect(m.services[0].storageMounts).toEqual([]);
  });

  it('splits a Windows-drive short-form source without the drive colon breaking it', () => {
    const m = parseEffectiveModel({ services: { s: { volumes: ['C:\\data:/data:ro'] } } }, 'p');
    expect(m.services[0].storageMounts).toEqual([{ type: 'bind', source: 'C:\\data', target: '/data', readOnly: true }]);
  });

  it('records a named volume by its compose key even when the top-level name differs', () => {
    const m = parseEffectiveModel({
      services: { s: { volumes: [{ type: 'volume', source: 'cache', target: '/c' }] } },
      volumes: { cache: { name: 'myapp_cache' } },
    }, 'p');
    expect(m.services[0].storageMounts).toEqual([{ type: 'named', source: 'cache', target: '/c', readOnly: false }]);
    expect(m.volumes.cache).toEqual({
      name: 'myapp_cache',
      external: false,
      internal: false,
      driverKind: 'default',
      hasDriverOpts: false,
      hasCustomIpam: false,
      attachable: false,
      ipv4Enabled: true,
      ipv6Enabled: false,
      hasLabels: false,
    });
  });

  it('leaves the rule-facing binds and namedVolumes byte-identical', () => {
    const m = parseEffectiveModel(render(), 'fallback');
    expect(m.services[0].binds).toEqual([{ source: '/srv/data', target: '/data' }]);
    expect(m.services[0].namedVolumes).toEqual(['cache']);
  });
});
