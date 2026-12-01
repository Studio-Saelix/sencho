/**
 * Unit tests for parseEffectiveAnatomy: the secret-safe structural extractor that
 * maps `docker compose config --format json` (the fully-merged effective model)
 * to the same anatomy facts the frontend derives from a single compose file, so a
 * multi-file Git source's dossier and doc-drift reflect every override file.
 *
 * The extractor must read ONLY structural fields (service keys, ports, volumes,
 * restart, network keys) and never an environment, label, or command value.
 */
import { describe, it, expect } from 'vitest';
import { parseEffectiveAnatomy } from '../services/effectiveAnatomy';

describe('parseEffectiveAnatomy', () => {
  it('returns an empty model for null / non-object input', () => {
    const empty = { services: [], ports: {}, volumes: {}, restart: null, networks: [], serviceUrls: {}, proxyRoutes: {},
      senchoLabels: { renderable: false } };
    expect(parseEffectiveAnatomy(null)).toEqual(empty);
    expect(parseEffectiveAnatomy('nope')).toEqual(empty);
    expect(parseEffectiveAnatomy(42)).toEqual(empty);
  });

  it('extracts services, published ports, and volumes from the long-form render', () => {
    const rendered = {
      name: 'demo',
      services: {
        web: {
          image: 'nginx',
          restart: 'always',
          ports: [
            { mode: 'ingress', host_ip: '0.0.0.0', target: 80, published: '8080', protocol: 'tcp' },
          ],
          volumes: [
            { type: 'bind', source: '/srv/web', target: '/usr/share/nginx/html' },
            { type: 'volume', source: 'webdata', target: '/var/cache' },
          ],
          networks: { default: null },
        },
      },
      networks: { default: { name: 'demo_default' } },
    };
    const anatomy = parseEffectiveAnatomy(rendered);
    expect(anatomy.services).toEqual(['web']);
    expect(anatomy.ports).toEqual({
      web: [{ host: '8080', container: '80', proto: 'tcp', published: true }],
    });
    expect(anatomy.volumes).toEqual({
      web: [
        { host: '/srv/web', container: '/usr/share/nginx/html' },
        { host: 'webdata', container: '/var/cache' },
      ],
    });
    expect(anatomy.restart).toBe('always');
    expect(anatomy.networks).toEqual(['default']);
  });

  it('merges ports that only an override file publishes (the blocker case)', () => {
    // The root file declared `app` with no ports; an override published 9000.
    // The rendered model is the merge, so the published port must appear here.
    const rendered = {
      services: {
        app: {
          ports: [{ target: 9000, published: '9000', protocol: 'tcp' }],
        },
      },
    };
    const anatomy = parseEffectiveAnatomy(rendered);
    expect(anatomy.ports.app).toEqual([{ host: '9000', container: '9000', proto: 'tcp', published: true }]);
  });

  it('marks a container-only port as unpublished and preserves UDP', () => {
    const rendered = {
      services: {
        svc: {
          ports: [
            { target: 53, published: '53', protocol: 'udp' },
            { target: 9090, published: '', protocol: 'tcp' },
          ],
        },
      },
    };
    const anatomy = parseEffectiveAnatomy(rendered);
    expect(anatomy.ports.svc).toEqual([
      { host: '53', container: '53', proto: 'udp', published: true },
      { host: '', container: '9090', proto: 'tcp', published: false },
    ]);
  });

  it('folds a long-form protocol Compose rendered as written', () => {
    const rendered = {
      services: {
        svc: { ports: [{ target: 80, published: '8080', protocol: 'TCP' }] },
      },
    };
    const anatomy = parseEffectiveAnatomy(rendered);
    expect(anatomy.ports.svc).toEqual([{ host: '8080', container: '80', proto: 'tcp', published: true }]);
  });

  it('audit F02: keeps both published-zero syntaxes as an automatic host allocation', () => {
    // `ports: ["0:80"]` and `ports: [{ target: 90, published: 0 }]` both render
    // as `published: "0"`; Docker assigns the host port at run time, and the
    // ownership resolution treats that host value as dynamic.
    const anatomy = parseEffectiveAnatomy({
      services: {
        short: { ports: [{ mode: 'ingress', target: 80, published: '0', protocol: 'tcp' }] },
        long: { ports: [{ mode: 'ingress', target: 90, published: 0, protocol: 'tcp' }] },
      },
    });
    expect(anatomy.ports.short).toEqual([{ host: '0', container: '80', proto: 'tcp', published: true }]);
    expect(anatomy.ports.long).toEqual([{ host: '0', container: '90', proto: 'tcp', published: true }]);
  });

  it('collects network keys from services and the top level, deduped', () => {
    const rendered = {
      services: {
        a: { networks: { frontend: null, backend: null } },
        b: { networks: ['backend'] },
      },
      networks: { frontend: {}, backend: {}, default: {} },
    };
    const anatomy = parseEffectiveAnatomy(rendered);
    expect(anatomy.networks).toEqual(['frontend', 'backend', 'default']);
  });

  it('never surfaces environment, label, or command values', () => {
    const rendered = {
      services: {
        web: {
          environment: { DB_PASSWORD: 'super-secret', API_KEY: 'leak-me' },
          labels: { 'com.example.secret': 'host(`secret.example.com`)' },
          command: ['--token', 'do-not-leak'],
          ports: [{ target: 80, published: '80', protocol: 'tcp' }],
        },
      },
    };
    const serialized = JSON.stringify(parseEffectiveAnatomy(rendered));
    expect(serialized).not.toContain('super-secret');
    expect(serialized).not.toContain('leak-me');
    expect(serialized).not.toContain('do-not-leak');
    expect(serialized).not.toContain('secret.example.com');
  });

  it('returns only a validated io.sencho.url and drops every other label value', () => {
    const anatomy = parseEffectiveAnatomy({
      services: {
        web: {
          labels: {
            'io.sencho.url': 'https://app.example.com',
            'com.example.secret': 'secret.example.com',
          },
        },
        api: { labels: { 'io.sencho.url': 'https://user:secret@api.example.com' } },
      },
    });
    expect(anatomy.serviceUrls).toEqual({ web: 'https://app.example.com' });
    expect(JSON.stringify(anatomy)).not.toContain('secret.example.com');
    expect(JSON.stringify(anatomy)).not.toContain('user:secret');
  });

  it('carries the resolved io.sencho.* metadata beside the application link', () => {
    const anatomy = parseEffectiveAnatomy({
      services: {
        web: {
          labels: {
            'io.sencho.url': 'https://app.example.com',
            'io.sencho.url.docs': 'https://docs.example.com',
            'io.sencho.order': '5',
          },
        },
        worker: { labels: { 'io.sencho.hidden': 'true', 'io.sencho.url': 'javascript:alert(1)' } },
      },
    });
    const labels = anatomy.senchoLabels;
    if (!labels.renderable) throw new Error('expected a rendered model');
    expect(labels.services.web.order).toBe(5);
    expect(labels.services.web.links.map(l => l.name)).toEqual([null, 'docs']);
    expect(labels.services.worker.hidden).toBe(true);
    // An invalid application link is reported, never promoted to the service URL.
    expect(anatomy.serviceUrls).toEqual({ web: 'https://app.example.com' });
    expect(labels.entries.find(e => e.service === 'worker' && e.key === 'io.sencho.url')?.state).toBe('invalid');
  });

  it('turns a rendered $$ back into one literal dollar', () => {
    const anatomy = parseEffectiveAnatomy({
      services: {
        web: { labels: { 'io.sencho.url': 'https://app.example.com/?b=$$x' } },
      },
    });
    expect(anatomy.serviceUrls.web).toBe('https://app.example.com/?b=$x');
  });

  it('carries validated reverse-proxy routes per service', () => {
    const anatomy = parseEffectiveAnatomy({
      services: {
        web: {
          labels: {
            'traefik.http.routers.web.rule': 'Host(`app.example.com`) && Headers(`X-Token`, `ANATOMY-HEADER-MUST-NOT-LEAK`)',
            'traefik.http.routers.web.tls': 'true',
            'traefik.http.middlewares.auth.basicauth.users': 'admin:BASIC-AUTH-MUST-NOT-LEAK',
          },
        },
        worker: { labels: { 'io.sencho.url': 'https://worker.example.com' } },
      },
    });
    expect(anatomy.proxyRoutes).toEqual({
      web: [{
        provider: 'traefik',
        name: 'web',
        urls: ['https://app.example.com'],
        wildcards: [],
        unreadHosts: false,
      }],
    });
    // A service without routing labels has no entry, and no raw label value
    // leaks, including an argument of a matcher read from the same rule.
    expect('worker' in anatomy.proxyRoutes).toBe(false);
    const serialized = JSON.stringify(anatomy);
    expect(serialized).not.toContain('BASIC-AUTH-MUST-NOT-LEAK');
    expect(serialized).not.toContain('ANATOMY-HEADER-MUST-NOT-LEAK');
  });

  it('does not link a caddy block body from the rendered routes', () => {
    const anatomy = parseEffectiveAnatomy({
      services: {
        web: {
          labels: { caddy_0: 'app.example.com {\n  reverse_proxy app:8080\n}' },
        },
      },
    });
    expect(anatomy.proxyRoutes.web).toEqual([{
      provider: 'caddy',
      name: '0',
      urls: ['https://app.example.com'],
      wildcards: [],
      unreadHosts: true,
    }]);
  });

  it('keeps legal service names that shadow Object properties out of the prototype chain', () => {
    // JSON.parse, like the docker compose render, defines `__proto__` as an own key.
    const rendered = JSON.parse([
      '{"services":{',
      '"constructor":{"labels":{"io.sencho.url":"https://c.example.com"}},',
      '"toString":{},',
      '"hasOwnProperty":{},',
      '"__proto__":{"labels":{"io.sencho.url":"https://p.example.com"}}',
      '}}',
    ].join('')) as unknown;
    const anatomy = parseEffectiveAnatomy(rendered);
    // Each name is an own key with its own value, never an inherited function.
    expect(Object.prototype.hasOwnProperty.call(anatomy.serviceUrls, 'constructor')).toBe(true);
    expect(anatomy.serviceUrls.constructor).toBe('https://c.example.com');
    expect(Object.prototype.hasOwnProperty.call(anatomy.serviceUrls, '__proto__')).toBe(true);
    expect(anatomy.serviceUrls.__proto__).toBe('https://p.example.com');
    expect(Object.prototype.hasOwnProperty.call(anatomy.serviceUrls, 'toString')).toBe(false);
    expect(anatomy.serviceUrls.toString).toBeUndefined();
    expect(anatomy.serviceUrls.hasOwnProperty).toBeUndefined();
    // The same names survive serialization as own JSON keys.
    const serialized = JSON.parse(JSON.stringify(anatomy)) as { serviceUrls: Record<string, string> };
    expect(Object.keys(serialized.serviceUrls).sort()).toEqual(['__proto__', 'constructor']);
  });
});
