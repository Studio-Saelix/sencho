/**
 * Display-side validation of the reverse-proxy routes a node sends: the read
 * drops what it cannot trust and the link builder re-checks every origin, so a
 * newer or compromised node cannot make the card open a non-http URL or carry
 * credentials.
 */
import { describe, expect, it } from 'vitest';
import { PROXY_PROVIDER_LABEL, proxyLinksOf, readProxyRouteList, type ProxyRoute } from './proxyRoutes';

const route = (over: Partial<ProxyRoute> = {}): ProxyRoute => ({
  provider: 'traefik',
  name: 'web',
  urls: ['https://app.example.com'],
  wildcards: [],
  unreadHosts: false,
  ...over,
});

describe('readProxyRouteList', () => {
  it('keeps a well-formed route', () => {
    expect(readProxyRouteList([route()])).toEqual([route()]);
  });

  it('drops an unknown provider and a non-object entry', () => {
    expect(readProxyRouteList([
      { provider: 'nginx', name: null, urls: ['https://unknown.example.com'], wildcards: [], unreadHosts: false },
      'not-a-route',
      null,
      route(),
    ])).toEqual([route()]);
  });

  it('degrades malformed fields instead of failing the read', () => {
    expect(readProxyRouteList([{
      provider: 'caddy', name: 7, urls: ['https://a.example.com', 5], wildcards: 'nope', unreadHosts: 'yes',
    }])).toEqual([{
      provider: 'caddy', name: null, urls: ['https://a.example.com'], wildcards: [], unreadHosts: false,
    }]);
  });

  it('returns undefined for a field that is not a list', () => {
    expect(readProxyRouteList(undefined)).toBeUndefined();
    expect(readProxyRouteList({ web: [] })).toBeUndefined();
  });
});

describe('proxyLinksOf', () => {
  it('deduplicates origins in route order', () => {
    expect(proxyLinksOf([
      route({ urls: ['https://app.example.com', 'https://app.example.com'] }),
      route({ provider: 'dockflare', name: null, urls: ['https://app.example.com'] }),
    ])).toEqual([{ provider: 'traefik', name: 'web', url: 'https://app.example.com' }]);
  });

  it('drops a non-http scheme, userinfo and an unparseable URL', () => {
    expect(proxyLinksOf([route({
      urls: ['javascript:alert(1)', 'https://user:pass@secret.example.com', 'mailto:a@b.example.com', 'not a url', 'ftp://files.example.com'],
    })])).toEqual([]);
  });

  it('keeps a non-default port and a wildcard never becomes a link', () => {
    expect(proxyLinksOf([
      route({ urls: ['https://app.example.com:8443'], wildcards: ['*.example.com'] }),
    ])).toEqual([{ provider: 'traefik', name: 'web', url: 'https://app.example.com:8443' }]);
  });

  it('drops a route whose provider this build does not know', () => {
    const unknown = { ...route(), provider: 'nginx' } as unknown as ProxyRoute;
    expect(proxyLinksOf([unknown, route()])).toEqual([{ provider: 'traefik', name: 'web', url: 'https://app.example.com' }]);
  });

  it('names every provider', () => {
    expect(PROXY_PROVIDER_LABEL).toEqual({
      traefik: 'Traefik', caddy: 'Caddy', pangolin: 'Pangolin', dockflare: 'DockFlare',
    });
  });
});
