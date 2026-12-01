/**
 * Reverse-proxy route detection straight from label values: the providers'
 * schemes, which hosts are linkable, and what stays visible as unread. Fixtures
 * go through the same label reader the render paths use, and a credential
 * label's value must never appear in the result.
 */
import { describe, expect, it } from 'vitest';
import {
  isProxyLabelKey,
  proxyRoutesFromLabels,
  proxyRoutesOf,
  type ProxyRoute,
} from '../services/network/proxyRoutes';
import { parseLabelEntries } from '../helpers/senchoLabels';

function routes(labels: Record<string, string>): ProxyRoute[] {
  return proxyRoutesOf(new Map(Object.entries(labels)));
}

function one(labels: Record<string, string>): ProxyRoute {
  const found = routes(labels);
  expect(found).toHaveLength(1);
  return found[0];
}

describe('Traefik', () => {
  it('reads a single Host and takes https from tls', () => {
    const route = one({
      'traefik.enable': 'true',
      'traefik.http.routers.web.rule': 'Host(`app.example.com`)',
      'traefik.http.routers.web.tls': 'true',
    });
    expect(route).toEqual({
      provider: 'traefik',
      name: 'web',
      urls: ['https://app.example.com'],
      wildcards: [],
      unreadHosts: false,
    });
  });

  it('reads the v2 multi-argument Host form', () => {
    const route = one({ 'traefik.http.routers.web.rule': 'Host(`a.example.com`, `b.example.com`)' });
    expect(route.urls).toEqual(['http://a.example.com', 'http://b.example.com']);
  });

  it('reads both sides of a ||', () => {
    const route = one({ 'traefik.http.routers.web.rule': 'Host(`a.example.com`) || Host(`b.example.com`)' });
    expect(route.urls).toEqual(['http://a.example.com', 'http://b.example.com']);
  });

  it('reads Host alongside a path matcher and a group, and marks the unhosted branch unread', () => {
    const route = one({
      'traefik.http.routers.web.rule': '(PathPrefix(`/api`) && Host(`api.example.com`)) || PathPrefix(`/health`)',
    });
    expect(route.urls).toEqual(['http://api.example.com']);
    // The second branch matches every host the router serves, including ones
    // Sencho cannot name, so the route is not fully readable even with a link.
    expect(route.unreadHosts).toBe(true);
  });

  it('keeps a named host readable when every top-level branch names one', () => {
    const route = one({
      'traefik.http.routers.web.rule': 'Host(`a.example.com`) && (PathPrefix(`/api`) || PathPrefix(`/health`))',
    });
    expect(route.urls).toEqual(['http://a.example.com']);
    expect(route.unreadHosts).toBe(false);
  });

  it('marks an OR branch with no host unread', () => {
    const route = one({ 'traefik.http.routers.web.rule': 'Host(`a.example.com`) || PathPrefix(`/x`)' });
    expect(route.urls).toEqual(['http://a.example.com']);
    expect(route.unreadHosts).toBe(true);
  });

  it('marks a nested OR branch with no host unread', () => {
    for (const rule of [
      'Host(`a.example.com`) || (Host(`b.example.com`) || PathPrefix(`/x`))',
      '(Host(`a.example.com`) || PathPrefix(`/x`)) || Host(`b.example.com`)',
    ]) {
      const route = one({ 'traefik.http.routers.web.rule': rule });
      expect(route.urls, rule).toEqual(['http://a.example.com', 'http://b.example.com']);
      expect(route.unreadHosts, rule).toBe(true);
    }
  });

  it('marks a zero-argument Host unread', () => {
    const route = one({ 'traefik.http.routers.web.rule': 'Host()' });
    expect(route.urls).toEqual([]);
    expect(route.unreadHosts).toBe(true);
  });

  it('keeps a PathPrefix-only rule unread', () => {
    const route = one({ 'traefik.http.routers.web.rule': 'PathPrefix(`/api`)' });
    expect(route.urls).toEqual([]);
    expect(route.unreadHosts).toBe(true);
  });

  it('does not link a negated Host', () => {
    const route = one({ 'traefik.http.routers.web.rule': '!Host(`blocked.example.com`)' });
    expect(route.urls).toEqual([]);
    expect(route.unreadHosts).toBe(true);
  });

  it('keeps a HostRegexp route as unread', () => {
    const route = one({ 'traefik.http.routers.web.rule': 'HostRegexp(`{sub:[a-z]+}.example.com`)' });
    expect(route.urls).toEqual([]);
    expect(route.unreadHosts).toBe(true);
  });

  it('accepts double-quoted hosts', () => {
    const route = one({ 'traefik.http.routers.web.rule': 'Host("quoted.example.com")' });
    expect(route.urls).toEqual(['http://quoted.example.com']);
  });

  it('takes https from a tls option and from websecure entrypoints', () => {
    expect(one({
      'traefik.http.routers.web.rule': 'Host(`a.example.com`)',
      'traefik.http.routers.web.tls.certresolver': 'le',
    }).urls).toEqual(['https://a.example.com']);
    expect(one({
      'traefik.http.routers.web.rule': 'Host(`b.example.com`)',
      'traefik.http.routers.web.entrypoints': 'web,websecure',
    }).urls).toEqual(['https://b.example.com']);
  });

  it('stays http without a tls signal', () => {
    expect(one({ 'traefik.http.routers.web.rule': 'Host(`plain.example.com`)' }).urls)
      .toEqual(['http://plain.example.com']);
  });

  it('skips a disabled provider', () => {
    expect(routes({
      'traefik.enable': 'false',
      'traefik.http.routers.web.rule': 'Host(`app.example.com`)',
    })).toEqual([]);
  });

  it('keeps an enabled provider with no routers as unread', () => {
    expect(one({ 'traefik.enable': 'true' })).toMatchObject({ urls: [], unreadHosts: true });
  });

  it('keeps a router without a rule as unread', () => {
    const route = one({
      'traefik.http.routers.web.tls': 'true',
      'traefik.http.routers.web.entrypoints': 'websecure',
    });
    expect(route).toMatchObject({ name: 'web', urls: [], unreadHosts: true });
  });

  it('keeps a malformed rule as unread', () => {
    const route = one({ 'traefik.http.routers.web.rule': 'Host(`a.example.com`' });
    expect(route).toMatchObject({ urls: [], unreadHosts: true });
  });

  it('matches the fixed key segments case-insensitively', () => {
    const route = one({
      'Traefik.HTTP.Routers.Web.Rule': 'Host(`case.example.com`)',
      'TRAEFIK.HTTP.ROUTERS.Web.TLS': 'true',
    });
    expect(route.name).toBe('Web');
    expect(route.urls).toEqual(['https://case.example.com']);
  });
});

describe('Caddy', () => {
  it('reads list and comma separated addresses with their schemes', () => {
    const route = one({ caddy: 'https://a.example.com, http://b.example.com' });
    expect(route).toMatchObject({ provider: 'caddy', name: null });
    expect(route.urls).toEqual(['https://a.example.com', 'http://b.example.com']);
  });

  it('keeps a non-default port', () => {
    expect(one({ caddy: 'app.example.com:8443' }).urls).toEqual(['https://app.example.com:8443']);
  });

  it('keeps a port 80 address on http without the default port', () => {
    expect(one({ caddy: 'app.example.com:80' }).urls).toEqual(['http://app.example.com']);
  });

  it('keeps a port-only address as unread', () => {
    expect(one({ caddy: ':80' })).toMatchObject({ urls: [], unreadHosts: true });
  });

  it('skips a snippet definition', () => {
    expect(routes({ caddy_0: '(snippet) {' })).toEqual([]);
    expect(routes({ caddy_0: '(snippet) { respond "hi" }' })).toEqual([]);
    expect(routes({ caddy_0: '(snippet){ respond "hi" }' })).toEqual([]);
  });

  it('never links a block body as a site address', () => {
    const spaced = one({ caddy_0: 'example.com {\n  reverse_proxy app:8080\n}' });
    expect(spaced.urls).toEqual(['https://example.com']);
    expect(spaced.unreadHosts).toBe(true);
    // A brace glued to the address leaves that token incomplete.
    const attached = one({ caddy_0: 'example.com{reverse_proxy app:8080}' });
    expect(attached.urls).toEqual([]);
    expect(attached.unreadHosts).toBe(true);
  });

  it('keeps addresses and wildcards before a block', () => {
    const route = one({
      caddy_0: 'https://a.example.com, b.example.com:8443, *.wild.example.com {\n  reverse_proxy app:8080\n}',
    });
    expect(route.urls).toEqual(['https://a.example.com', 'https://b.example.com:8443']);
    expect(route.wildcards).toEqual(['*.wild.example.com']);
    expect(route.unreadHosts).toBe(true);
  });

  it('keeps a block with no site address as unread without linking its upstream', () => {
    for (const key of ['caddy', 'caddy_2']) {
      expect(one({ [key]: '{ reverse_proxy app:8080 }' }))
        .toMatchObject({ urls: [], wildcards: [], unreadHosts: true });
    }
  });

  it('keeps a placeholder inside a host unread without linking its prefix', () => {
    for (const value of [
      'sub.{$DOMAIN}',
      'sub.{$DOMAIN} {\n  reverse_proxy app:8080\n}',
      'example.com{$PORT}',
    ]) {
      const route = one({ caddy_0: value });
      expect(route.urls, value).toEqual([]);
      expect(route.unreadHosts, value).toBe(true);
    }
  });

  it('keeps an address before a glued placeholder', () => {
    const route = one({ caddy: 'a.example.com, sub.{$DOMAIN}' });
    expect(route.urls).toEqual(['https://a.example.com']);
    expect(route.unreadHosts).toBe(true);
  });

  it('does not read past a stray closing brace', () => {
    expect(one({ caddy: 'example.com } app:8080' })).toMatchObject({
      urls: ['https://example.com'],
      unreadHosts: true,
    });
    // A glued close makes that token incomplete, so even its prefix is unread.
    expect(one({ caddy: 'example.com} app:8080' })).toMatchObject({
      urls: [],
      unreadHosts: true,
    });
  });

  it('marks a snippet name mixed with a site unread', () => {
    expect(one({ caddy: '(snippet) example.com' })).toMatchObject({
      urls: ['https://example.com'],
      unreadHosts: true,
    });
  });

  it('marks a snippet and site in one label unread instead of dropping it', () => {
    expect(one({ caddy_1: '(snippet) {\n  respond "hi"\n}\nexample.com' }))
      .toMatchObject({ name: '1', urls: [], unreadHosts: true });
  });

  it('keeps a template as unread', () => {
    expect(one({ caddy_1: '{{ $host }}' })).toMatchObject({ name: '1', urls: [], unreadHosts: true });
  });

  it('reads one route per indexed key', () => {
    const found = routes({ caddy: 'a.example.com', caddy_2: 'b.example.com' });
    expect(found.map(route => [route.name, route.urls[0]])).toEqual([
      [null, 'https://a.example.com'],
      ['2', 'https://b.example.com'],
    ]);
  });
});

describe('Pangolin', () => {
  it('reads mode=http with https by default', () => {
    expect(one({
      'pangolin.public-resources.app.full-domain': 'app.example.com',
      'pangolin.public-resources.app.mode': 'http',
    }).urls).toEqual(['https://app.example.com']);
  });

  it('falls back to the deprecated protocol field', () => {
    expect(one({
      'pangolin.public-resources.app.full-domain': 'app.example.com',
      'pangolin.public-resources.app.protocol': 'http',
    }).urls).toEqual(['https://app.example.com']);
  });

  it('falls back to the proxy-resources prefix', () => {
    expect(one({
      'pangolin.proxy-resources.app.full-domain': 'app.example.com',
    }).urls).toEqual(['https://app.example.com']);
  });

  it.each(['tcp', 'udp', 'ssh', 'rdp', 'vnc', 'inference'])('keeps a %s resource as unread', (mode) => {
    const route = one({
      'pangolin.public-resources.app.full-domain': 'app.example.com',
      'pangolin.public-resources.app.mode': mode,
    });
    expect(route).toMatchObject({ urls: [], wildcards: [], unreadHosts: true });
  });

  it('skips a disabled resource', () => {
    expect(routes({
      'pangolin.public-resources.app.full-domain': 'app.example.com',
      'pangolin.public-resources.app.enabled': 'false',
    })).toEqual([]);
  });

  it('uses http when ssl is false', () => {
    expect(one({
      'pangolin.public-resources.app.full-domain': 'app.example.com',
      'pangolin.public-resources.app.ssl': 'false',
    }).urls).toEqual(['http://app.example.com']);
  });

  it('keeps a wildcard without linking it', () => {
    expect(one({
      'pangolin.public-resources.app.full-domain': '*.example.com',
    })).toMatchObject({ urls: [], wildcards: ['*.example.com'], unreadHosts: false });
  });
});

describe('DockFlare', () => {
  it('reads nothing without enable=true', () => {
    expect(routes({ 'dockflare.hostname': 'app.example.com' })).toEqual([]);
    expect(routes({ 'dockflare.enable': 'false', 'dockflare.hostname': 'app.example.com' })).toEqual([]);
  });

  it('reads root and indexed hostnames over https', () => {
    const found = routes({
      'dockflare.enable': 'true',
      'dockflare.hostname': 'app.example.com',
      'dockflare.1.hostname': 'api.example.com',
    });
    expect(found.map(route => [route.name, route.urls[0]])).toEqual([
      [null, 'https://app.example.com'],
      ['1', 'https://api.example.com'],
    ]);
  });
});

describe('host validation', () => {
  it('drops a URL with userinfo', () => {
    expect(one({ 'traefik.http.routers.web.rule': 'Host(`user:pass@app.example.com`)' }))
      .toMatchObject({ urls: [], unreadHosts: true });
  });

  it('drops whitespace, a path and a query', () => {
    for (const value of ['app.example.com /x', 'app.example.com/x', 'app.example.com?x=1']) {
      expect(one({ 'traefik.http.routers.web.rule': `Host(\`${value}\`)` }))
        .toMatchObject({ urls: [], unreadHosts: true });
    }
  });

  it('drops an over-long DNS label', () => {
    const long = `${'a'.repeat(64)}.example.com`;
    expect(one({ 'traefik.http.routers.web.rule': `Host(\`${long}\`)` }))
      .toMatchObject({ urls: [], unreadHosts: true });
  });

  it('normalizes a Unicode host to punycode', () => {
    expect(one({ 'traefik.http.routers.web.rule': 'Host(`bücher.example`)' }).urls)
      .toEqual(['http://xn--bcher-kva.example']);
  });

  it('keeps a valid wildcard as a wildcard', () => {
    expect(one({ 'traefik.http.routers.web.rule': 'Host(`*.example.com`)' })).toMatchObject({
      urls: [], wildcards: ['*.example.com'], unreadHosts: false,
    });
  });

  it('allows a single-label LAN name', () => {
    expect(one({ 'traefik.http.routers.web.rule': 'Host(`nas`)' }).urls).toEqual(['http://nas']);
  });
});

describe('bounds and ordering', () => {
  it('marks the 8th of more than 8 routes and drops the rest', () => {
    const labels: Record<string, string> = {};
    for (let index = 0; index < 10; index += 1) {
      labels[`traefik.http.routers.r${index}.rule`] = `Host(\`r${index}.example.com\`)`;
    }
    const found = routes(labels);
    expect(found).toHaveLength(8);
    expect(found[7].name).toBe('r7');
    expect(found[7].unreadHosts).toBe(true);
  });

  it('orders by provider then name', () => {
    const found = routes({
      'dockflare.enable': 'true',
      'dockflare.hostname': 'd.example.com',
      caddy: 'c.example.com',
      'traefik.http.routers.z.rule': 'Host(`z.example.com`)',
      'pangolin.public-resources.a.full-domain': 'p.example.com',
    });
    expect(found.map(route => route.provider)).toEqual(['traefik', 'caddy', 'pangolin', 'dockflare']);
  });

  it('keeps an over-long rule as a route without hosts instead of parsing it', () => {
    const rule = `Host(\`ok.example.com\`)${' && PathPrefix(`/x`)'.repeat(400)}`;
    const route = one({ 'traefik.http.routers.long.rule': rule });
    expect(route.urls).toEqual([]);
    expect(route.unreadHosts).toBe(true);
  });

  it('survives deep parenthesis nesting from a hostile rule', () => {
    const rule = `${'('.repeat(5000)}Host(\`deep.example.com\`)${')'.repeat(5000)}`;
    const route = one({ 'traefik.http.routers.deep.rule': rule });
    expect(route.urls).toEqual([]);
    expect(route.unreadHosts).toBe(true);
  });
});

describe('label forms and safety', () => {
  it('reads the key=value list form', () => {
    expect(proxyRoutesFromLabels([
      'traefik.http.routers.web.rule=Host(`list.example.com`)',
      'traefik.enable=true',
    ]).map(route => route.urls)).toEqual([['http://list.example.com']]);
  });

  it('reads the map form', () => {
    expect(proxyRoutesFromLabels({
      'dockflare.enable': 'true',
      'dockflare.hostname': 'map.example.com',
    }).map(route => route.urls)).toEqual([['https://map.example.com']]);
  });

  it('ignores a __proto__ router name', () => {
    const found = proxyRoutesFromLabels({
      'traefik.http.routers.__proto__.rule': 'Host(`proto.example.com`)',
    });
    expect(found).toHaveLength(1);
    expect(found[0].name).toBe('__proto__');
  });

  it('keeps the first four origins and marks the overflow', () => {
    const hosts = Array.from({ length: 6 }, (_, index) => `h${index}.example.com`).map(host => `\`${host}\``).join(', ');
    const route = one({ 'traefik.http.routers.many.rule': `Host(${hosts})` });
    expect(route.urls).toHaveLength(4);
    expect(route.urls[3]).toBe('http://h3.example.com');
    expect(route.unreadHosts).toBe(true);
  });

  it('keeps the first four wildcards and marks the overflow', () => {
    const wildcards = Array.from({ length: 6 }, (_, index) => `\`*.w${index}.example.com\``).join(', ');
    const route = one({ 'traefik.http.routers.wild.rule': `Host(${wildcards})` });
    expect(route.wildcards).toHaveLength(4);
    expect(route.unreadHosts).toBe(true);
  });

  it('never returns a credential label value', () => {
    const secret = 'BASIC-AUTH-MUST-NOT-LEAK';
    const serialized = JSON.stringify(routes({
      'traefik.http.routers.web.rule': 'Host(`app.example.com`) && Headers(`X-Api-Key`, `BASIC-AUTH-MUST-NOT-LEAK`)',
      'traefik.http.middlewares.auth.basicauth.users': `admin:${secret}`,
    }));
    expect(serialized).not.toContain(secret);
  });

  it('never returns a secret written into a host position', () => {
    const secret = 'hunter2';
    const found = routes({
      'traefik.http.routers.web.rule': `Host(\`admin:${secret}@app.example.com\`)`,
      'pangolin.public-resources.app.full-domain': `user:${secret}@app.example.com`,
      'dockflare.enable': 'true',
      'dockflare.hostname': `app.example.com/?token=${secret}`,
    });
    expect(JSON.stringify(found)).not.toContain(secret);
    expect(found.flatMap(route => route.urls)).not.toContain('http://app.example.com');
  });
});

describe('isProxyLabelKey', () => {
  it.each([
    'traefik.enable',
    'TRAEFIK.HTTP.ROUTERS.web.RULE',
    'caddy',
    'caddy_0',
    'caddy_2.reverse_proxy',
    'pangolin.public-resources.app.full-domain',
    'dockflare.hostname',
    'virtual.host',
  ])('counts %s', (key) => {
    expect(isProxyLabelKey(key)).toBe(true);
  });

  it.each(['io.sencho.url', 'com.example.label', 'caddyfile', ''])('does not count %s', (key) => {
    expect(isProxyLabelKey(key)).toBe(false);
  });
});

describe('parseLabelEntries contract', () => {
  it('agrees with the shared reader for list duplicates', () => {
    const parsed = parseLabelEntries([
      'dockflare.enable=true',
      'dockflare.hostname=first.example.com',
      'dockflare.hostname=second.example.com',
    ]);
    expect(proxyRoutesOf(parsed).map(route => route.urls)).toEqual([['https://second.example.com']]);
  });
});
