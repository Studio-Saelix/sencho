/**
 * Reverse-proxy routes read from a service's labels by the node, mirrored for
 * display. The node sends only validated hosts, origins and route names; this
 * module re-checks every URL before it becomes a link, and drops a route whose
 * provider this build does not know (an older hub meeting a newer node).
 */
export type ProxyProvider = 'traefik' | 'caddy' | 'pangolin' | 'dockflare';

export const PROXY_PROVIDER_LABEL: Record<ProxyProvider, string> = {
  traefik: 'Traefik',
  caddy: 'Caddy',
  pangolin: 'Pangolin',
  dockflare: 'DockFlare',
};

export interface ProxyRoute {
  provider: ProxyProvider;
  /** Traefik router / Pangolin resource / Caddy or DockFlare index; null when none. */
  name: string | null;
  /** Validated origins. Never a path, never userinfo. */
  urls: string[];
  /** Wildcard patterns the route matches. Shown, never linked. */
  wildcards: string[];
  /** The route matches hosts the node cannot name, or a cap truncated it. */
  unreadHosts: boolean;
}

const PROVIDERS: ReadonlySet<string> = new Set(['traefik', 'caddy', 'pangolin', 'dockflare']);

/** Mirrors the node's route-name validation, so a name read here is bounded. */
const NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

export function isProvider(value: unknown): value is ProxyProvider {
  return typeof value === 'string' && PROVIDERS.has(value);
}

function readStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** One service's routes, dropping malformed entries instead of failing the read. */
export function readProxyRouteList(value: unknown): ProxyRoute[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const routes: ProxyRoute[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    if (!isProvider(record.provider)) continue;
    routes.push({
      provider: record.provider,
      name: typeof record.name === 'string' && NAME_PATTERN.test(record.name) ? record.name : null,
      urls: readStrings(record.urls),
      wildcards: readStrings(record.wildcards),
      unreadHosts: record.unreadHosts === true,
    });
  }
  return routes;
}

/** A linkable origin, re-validated on read: http(s) only, and no userinfo. */
function validOrigin(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username !== '' || url.password !== '') return null;
    if (url.hostname === '') return null;
    return url.origin;
  } catch {
    return null;
  }
}

export interface ProxyLink {
  provider: ProxyProvider;
  name: string | null;
  /** The origin the link opens. A host root, never a path. */
  url: string;
}

/** Every linkable origin, deduplicated in route order. */
export function proxyLinksOf(routes: readonly ProxyRoute[]): ProxyLink[] {
  const links: ProxyLink[] = [];
  const seen = new Set<string>();
  for (const route of routes) {
    if (!isProvider(route.provider)) continue;
    for (const raw of route.urls) {
      const url = validOrigin(raw);
      if (url === null || seen.has(url)) continue;
      seen.add(url);
      links.push({ provider: route.provider, name: route.name, url });
    }
  }
  return links;
}
