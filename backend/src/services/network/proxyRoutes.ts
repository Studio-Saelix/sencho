/**
 * Reverse-proxy routes declared by Docker labels.
 *
 * A label-configured proxy (Traefik, caddy-docker-proxy, Pangolin, DockFlare)
 * names the hostname it publishes a service under. This module reads those
 * label values from the rendered Compose model and returns only what Sencho can
 * link safely: validated hostnames, http(s) origins built from them, and a
 * validated route name. A raw label value never leaves this module.
 *
 * It says nothing about the proxy itself: whether it runs, which network it
 * shares, or whether it routes here. A route is evidence that the labels ask a
 * proxy to route, and every consumer treats it as unverified.
 *
 * One module is the only reader of these values. Compose Doctor's label-key
 * hint (`isProxyLabelKey`) and exposure detection both come through here, so
 * they cannot disagree about which labels name a proxy.
 */
import { parseLabelEntries } from '../../helpers/senchoLabels';

export type ProxyProvider = 'traefik' | 'caddy' | 'pangolin' | 'dockflare';

/** How a provider is named in copy. */
export const PROXY_PROVIDER_LABEL: Record<ProxyProvider, string> = {
  traefik: 'Traefik',
  caddy: 'Caddy',
  pangolin: 'Pangolin',
  dockflare: 'DockFlare',
};

export interface ProxyRoute {
  provider: ProxyProvider;
  /** Traefik router / Pangolin resource name, DockFlare/Caddy index; null when none.
   *  Kept only when it matches [A-Za-z0-9_.-]{1,64}, else null. */
  name: string | null;
  /** Origins built from exact, validated hosts: scheme://host[:non-default port]. No path, no userinfo. At most 4. */
  urls: string[];
  /** Validated wildcard host patterns (`*.example.com`). Shown, never linked. At most 4. */
  wildcards: string[];
  /** The route matches hosts Sencho cannot name, or a cap truncated it. */
  unreadHosts: boolean;
}

/** Routes kept for one service. A ninth route is dropped, and the eighth is
 *  marked so the unknown stays visible rather than silently trimmed. */
const MAX_ROUTES = 8;
const MAX_URLS = 4;
const MAX_WILDCARDS = 4;
const MAX_HOSTNAME_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
/** A real Traefik rule is a short list of matchers. The cap keeps a hostile or
 *  corrupt label from turning the tokenizer and the recursive parser into
 *  unbounded work; a longer rule is kept as a route with unread hosts. */
const MAX_RULE_LENGTH = 4096;
/** Nesting depth (parentheses and negation) the parser accepts; deeper rules are unread. */
const MAX_RULE_DEPTH = 32;

const PROVIDER_ORDER: readonly ProxyProvider[] = ['traefik', 'caddy', 'pangolin', 'dockflare'];
const NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

type Scheme = 'http' | 'https';

function nameOrNull(raw: string | undefined): string | null {
  return raw !== undefined && NAME_PATTERN.test(raw) ? raw : null;
}

/** One host argument, normalized through `URL`, or a wildcard, or null. */
function normalizeHostArgument(raw: string): { host: string } | { wildcard: string } | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  // Userinfo, whitespace, a path, a query or a fragment is not a host we will
  // link: the label wrote something other than a bare hostname.
  if (/[\s/@\\?#%]/.test(trimmed)) return null;
  if (trimmed.startsWith('*.')) {
    const bare = trimmed.slice(2).replace(/\.$/, '').toLowerCase();
    return validDnsName(bare) ? { wildcard: `*.${bare}` } : null;
  }
  const bare = trimmed.replace(/\.$/, '');
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::(\d{1,5}))?$/.exec(bare);
  if (v4) {
    const octets = [v4[1], v4[2], v4[3], v4[4]].map(Number);
    if (octets.some(octet => octet > 255)) return null;
    if (v4[5] !== undefined && !validPort(v4[5])) return null;
    return { host: `${octets.join('.')}${v4[5] !== undefined ? `:${Number(v4[5])}` : ''}` };
  }
  const hostPort = /^([^:]+)(?::(\d{1,5}))?$/.exec(bare);
  if (!hostPort) return null;
  if (hostPort[2] !== undefined && !validPort(hostPort[2])) return null;
  const hostname = punycodeHostname(hostPort[1]);
  if (hostname === null) return null;
  return { host: `${hostname}${hostPort[2] !== undefined ? `:${Number(hostPort[2])}` : ''}` };
}

function validPort(raw: string): boolean {
  const port = Number(raw);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Lowercase and punycode a hostname the way a browser would, then require it to
 * be DNS labels or a single-label LAN name. No underscore: Docker DNS allows
 * one, but a URL host that browsers resolve does not need it, and a label that
 * wrote one is treated as unread rather than linked.
 */
function punycodeHostname(raw: string): string | null {
  try {
    const parsed = new URL(`http://${raw}`);
    if (parsed.username !== '' || parsed.password !== '') return null;
    const hostname = parsed.hostname.replace(/\.$/, '');
    return validDnsName(hostname) ? hostname : null;
  } catch {
    return null;
  }
}

function validDnsName(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > MAX_HOSTNAME_LENGTH) return false;
  return hostname.split('.').every(label =>
    label.length >= 1 && label.length <= MAX_LABEL_LENGTH
    && /^[a-z0-9-]+$/.test(label)
    && !label.startsWith('-') && !label.endsWith('-'));
}

/** scheme://host, refusing anything `URL` does not read back as a plain origin. */
function buildUrl(host: string, scheme: Scheme): string | null {
  try {
    const url = new URL(`${scheme}://${host}`);
    if (url.protocol !== `${scheme}:`) return null;
    if (url.username !== '' || url.password !== '') return null;
    if (url.hostname === '') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Turn host arguments into bounded, deduplicated origins and wildcards. */
function collectHosts(values: readonly string[], scheme: Scheme): { urls: string[]; wildcards: string[]; unread: boolean } {
  const urls: string[] = [];
  const wildcards: string[] = [];
  let unread = false;
  for (const value of values) {
    const normalized = normalizeHostArgument(value);
    if (normalized === null) {
      unread = true;
      continue;
    }
    if ('wildcard' in normalized) {
      if (wildcards.length >= MAX_WILDCARDS) unread = true;
      else if (!wildcards.includes(normalized.wildcard)) wildcards.push(normalized.wildcard);
      continue;
    }
    const url = buildUrl(normalized.host, scheme);
    if (url === null) {
      unread = true;
      continue;
    }
    if (urls.length >= MAX_URLS) unread = true;
    else if (!urls.includes(url)) urls.push(url);
  }
  return { urls, wildcards, unread };
}

// ----- Traefik -------------------------------------------------------------

interface TraefikRouter {
  name: string;
  rule?: string;
  tls?: string;
  hasTlsOption: boolean;
  entrypoints?: string;
}

type RuleToken =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'op'; value: '&&' | '||' | '!' | '(' | ')' | ',' };

function tokenizeRule(rule: string): RuleToken[] | null {
  const tokens: RuleToken[] = [];
  let index = 0;
  while (index < rule.length) {
    const char = rule[index];
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      index += 1;
      continue;
    }
    if (char === '&' || char === '|') {
      if (rule[index + 1] !== char) return null;
      tokens.push({ kind: 'op', value: char === '&' ? '&&' : '||' });
      index += 2;
      continue;
    }
    if (char === '!' || char === '(' || char === ')' || char === ',') {
      tokens.push({ kind: 'op', value: char });
      index += 1;
      continue;
    }
    if (char === '`' || char === '"') {
      const quote = char;
      let value = '';
      index += 1;
      let closed = false;
      while (index < rule.length) {
        const next = rule[index];
        if (next === '\\' && quote === '"' && index + 1 < rule.length) {
          value += rule[index + 1];
          index += 2;
          continue;
        }
        if (next === quote) {
          closed = true;
          index += 1;
          break;
        }
        value += next;
        index += 1;
      }
      if (!closed) return null;
      tokens.push({ kind: 'string', value });
      continue;
    }
    const ident = /^[A-Za-z][A-Za-z0-9]*/.exec(rule.slice(index));
    if (!ident) return null;
    tokens.push({ kind: 'ident', value: ident[0] });
    index += ident[0].length;
  }
  return tokens;
}

interface RuleMatcher {
  name: string;
  args: string[];
  negated: boolean;
}

interface ParsedRule {
  matchers: RuleMatcher[];
  /** True when every request the rule matches names a host Sencho could link:
   *  an AND is satisfied as soon as one operand names a host, while an OR needs
   *  every branch to name one. */
  namesHost: boolean;
}

interface ParseResult {
  ok: boolean;
  namesHost: boolean;
}

const PARSE_FAILED: ParseResult = { ok: false, namesHost: false };

/** Recursive-descent parse of Traefik's v2/v3 rule syntax. Returns null for a
 *  rule it does not accept, so the caller keeps the route as unread. */
function parseRuleMatchers(rule: string): ParsedRule | null {
  const tokens = tokenizeRule(rule);
  if (tokens === null) return null;
  const matchers: RuleMatcher[] = [];
  let position = 0;
  let depth = 0;

  const peek = (): RuleToken | undefined => tokens[position];
  const isOp = (value: RuleToken['value']): boolean => {
    const token = peek();
    return token?.kind === 'op' && token.value === value;
  };

  function parseOr(): ParseResult {
    if (depth >= MAX_RULE_DEPTH) return PARSE_FAILED;
    depth += 1;
    let result = parseAnd();
    while (result.ok && isOp('||')) {
      position += 1;
      const next = parseAnd();
      // An OR is fully named only when every branch names a host.
      result = { ok: next.ok, namesHost: result.namesHost && next.namesHost };
    }
    depth -= 1;
    return result;
  }

  function parseAnd(): ParseResult {
    let result = parseUnary();
    while (result.ok && isOp('&&')) {
      position += 1;
      const next = parseUnary();
      // An AND is fully named as soon as one operand names a host.
      result = { ok: next.ok, namesHost: result.namesHost || next.namesHost };
    }
    return result;
  }

  function parseUnary(): ParseResult {
    if (isOp('!')) {
      position += 1;
      if (depth >= MAX_RULE_DEPTH) return PARSE_FAILED;
      depth += 1;
      const before = matchers.length;
      const inner = parseUnary();
      depth -= 1;
      if (!inner.ok) return inner;
      for (let index = before; index < matchers.length; index += 1) {
        matchers[index] = { ...matchers[index], negated: !matchers[index].negated };
      }
      // A negated matcher never guarantees a host: it can match hosts Sencho
      // cannot name.
      return { ok: true, namesHost: false };
    }
    if (isOp('(')) {
      position += 1;
      const inner = parseOr();
      if (!inner.ok) return inner;
      if (!isOp(')')) return PARSE_FAILED;
      position += 1;
      return inner;
    }
    return parseMatcher();
  }

  function parseMatcher(): ParseResult {
    const token = peek();
    if (token?.kind !== 'ident') return PARSE_FAILED;
    position += 1;
    if (!isOp('(')) return PARSE_FAILED;
    position += 1;
    const args: string[] = [];
    if (!isOp(')')) {
      for (;;) {
        const arg = peek();
        if (arg?.kind !== 'string') return PARSE_FAILED;
        args.push(arg.value);
        position += 1;
        if (isOp(',')) {
          position += 1;
          continue;
        }
        break;
      }
    }
    if (!isOp(')')) return PARSE_FAILED;
    position += 1;
    const name = token.value.toLowerCase();
    matchers.push({ name, args, negated: false });
    return { ok: true, namesHost: name === 'host' && args.length > 0 };
  }

  const parsed = parseOr();
  if (!parsed.ok || position !== tokens.length) return null;
  return { matchers, namesHost: parsed.namesHost };
}

/** Hosts a Traefik rule names positively, and whether anything it matches has
 *  no name Sencho can link. */
function hostsFromTraefikRule(rule: string): { hosts: string[]; unread: boolean } {
  if (rule.length > MAX_RULE_LENGTH) return { hosts: [], unread: true };
  const parsed = parseRuleMatchers(rule);
  if (parsed === null) return { hosts: [], unread: true };
  const hosts: string[] = [];
  let unread = false;
  for (const matcher of parsed.matchers) {
    if (matcher.negated) continue;
    if (matcher.name === 'hostregexp') unread = true;
    if (matcher.name !== 'host') continue;
    hosts.push(...matcher.args);
  }
  return { hosts, unread: unread || !parsed.namesHost };
}

function traefikScheme(router: TraefikRouter): Scheme {
  if (router.tls !== undefined && router.tls.trim().toLowerCase() !== 'false') return 'https';
  if (router.hasTlsOption) return 'https';
  const entrypoints = (router.entrypoints ?? '').toLowerCase().split(',');
  if (entrypoints.some(entrypoint => entrypoint.trim() === 'websecure' || entrypoint.trim() === 'https')) return 'https';
  return 'http';
}

function traefikRoutes(labels: ReadonlyMap<string, string>): ProxyRoute[] {
  let enable: string | undefined;
  const routers = new Map<string, TraefikRouter>();
  for (const [key, value] of labels) {
    const lower = key.toLowerCase();
    if (lower === 'traefik.enable') {
      enable = value.trim().toLowerCase();
      continue;
    }
    const match = /^traefik\.http\.routers\.([^.]+)\.(.+)$/i.exec(key);
    if (!match) continue;
    const router = routers.get(match[1]) ?? { name: match[1], hasTlsOption: false };
    const option = match[2].toLowerCase();
    if (option === 'rule') router.rule = value;
    else if (option === 'tls') router.tls = value;
    else if (option.startsWith('tls.')) router.hasTlsOption = true;
    else if (option === 'entrypoints') router.entrypoints = value;
    routers.set(match[1], router);
  }
  if (enable === 'false') return [];
  if (routers.size === 0) {
    return enable === 'true'
      ? [{ provider: 'traefik', name: null, urls: [], wildcards: [], unreadHosts: true }]
      : [];
  }
  const routes: ProxyRoute[] = [];
  for (const router of routers.values()) {
    const name = nameOrNull(router.name);
    const scheme = traefikScheme(router);
    if (router.rule === undefined) {
      routes.push({ provider: 'traefik', name, urls: [], wildcards: [], unreadHosts: true });
      continue;
    }
    const parsed = hostsFromTraefikRule(router.rule);
    const hosts = collectHosts(parsed.hosts, scheme);
    routes.push({
      provider: 'traefik',
      name,
      urls: hosts.urls,
      wildcards: hosts.wildcards,
      unreadHosts: parsed.unread || hosts.unread,
    });
  }
  return routes;
}

// ----- Caddy ---------------------------------------------------------------

/** A Caddy site address: an optional scheme, a host, an optional port, and an
 *  optional path that is dropped (links open the host root). */
type SiteAddressResult =
  | { kind: 'address'; host: string; scheme: Scheme }
  | { kind: 'wildcard'; wildcard: string }
  | { kind: 'unread' };

function parseSiteAddress(raw: string): SiteAddressResult | null {
  const trimmed = raw.trim().replace(/\{$/, '').trim();
  if (trimmed === '') return null;
  if (trimmed.includes('{{')) return { kind: 'unread' };
  let rest = trimmed;
  let scheme: Scheme | undefined;
  const schemeMatch = /^(https?):\/\//i.exec(rest);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase() as Scheme;
    rest = rest.slice(schemeMatch[0].length);
  }
  const hostPart = rest.split('/')[0];
  if (hostPart === '' || hostPart.startsWith(':') || hostPart.includes('@')) return { kind: 'unread' };
  const portMatch = /:(\d{1,5})$/.exec(hostPart);
  const port = portMatch ? portMatch[1] : undefined;
  if (port !== undefined && !validPort(port)) return { kind: 'unread' };
  const effective = scheme ?? (port !== undefined && Number(port) === 80 ? 'http' : 'https');
  const normalized = normalizeHostArgument(hostPart);
  if (normalized === null) return { kind: 'unread' };
  if ('wildcard' in normalized) return { kind: 'wildcard', wildcard: normalized.wildcard };
  return { kind: 'address', host: normalized.host, scheme: effective };
}

/** A snippet definition's name token, `(name)`, never a site address. */
const CADDY_SNIPPET_NAME = /^\([^()\s]+\)$/;

/**
 * Split a caddy site-address label into the part before its first brace and
 * whether the label has brace content or text after it.
 *
 * Sencho reads `caddy`/`caddy_<n>` as site-address keys; caddy-docker-proxy
 * puts directives in separate `caddy.<directive>` labels. A `{ ... }` block in
 * one of those values is outside that form: its body is directive text, never a
 * list of site addresses, and text after the block is not read either. A brace
 * glued to the preceding token can be a placeholder (`api.{$DOMAIN}`) or an
 * incomplete address, so that token is left out too. Keeping all of these out
 * of the address list stops an upstream such as `app:8080` from becoming a
 * link.
 */
function caddyLabelContent(value: string): { header: string; block: boolean; trailing: boolean } {
  const open = value.indexOf('{');
  const close = value.indexOf('}');
  // The first brace of either kind ends the address list. A stray `}` starts
  // the unread tail, and an unclosed `{` leaves everything after it unread.
  if (open === -1 && close === -1) return { header: value, block: false, trailing: false };
  const boundary = open === -1 ? close : close === -1 ? open : Math.min(open, close);
  let header = value.slice(0, boundary);
  // Keep only earlier, separated addresses when the brace is glued to a token.
  // A snippet name stays, so a pure glued snippet definition is still skipped.
  if (header !== '' && !/[\s,]$/.test(header)) {
    const partial = /[^\s,]*$/.exec(header)?.[0] ?? '';
    if (!CADDY_SNIPPET_NAME.test(partial)) {
      header = header.replace(/[^\s,]*$/, '');
    }
  }
  let depth = 0;
  for (let index = boundary; index < value.length; index += 1) {
    const char = value[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth <= 0) {
        return { header, block: true, trailing: value.slice(index + 1).trim() !== '' };
      }
    }
  }
  return { header, block: true, trailing: false };
}

function caddyRoutes(labels: ReadonlyMap<string, string>): ProxyRoute[] {
  const routes: ProxyRoute[] = [];
  for (const [key, value] of labels) {
    const lower = key.toLowerCase();
    let name: string | null;
    if (lower === 'caddy') name = null;
    else {
      const match = /^caddy_(\d+)$/.exec(lower);
      if (!match) continue;
      name = nameOrNull(match[1]);
    }
    const trimmed = value.trim();
    if (trimmed === '') continue;
    const { header, block, trailing } = caddyLabelContent(trimmed);
    const pieces = header.split(/[\s,]+/).filter(piece => piece !== '');
    const hasSnippetName = pieces.some(piece => CADDY_SNIPPET_NAME.test(piece));
    // A pure snippet definition (`(name) { ... }`) carries no site address. One
    // with any content after its block is out of grammar; keep the route as
    // unread rather than dropping it silently.
    if (pieces.length > 0 && pieces.every(piece => CADDY_SNIPPET_NAME.test(piece))) {
      if (trailing) {
        routes.push({ provider: 'caddy', name, urls: [], wildcards: [], unreadHosts: true });
      }
      continue;
    }
    const urls: string[] = [];
    const wildcards: string[] = [];
    // A block body, text after a block, a glued placeholder, a mixed snippet
    // name, and a header with no address are unread; none is an address.
    let unread = block || pieces.length === 0 || hasSnippetName;
    for (const piece of pieces) {
      if (CADDY_SNIPPET_NAME.test(piece)) continue;
      const parsed = parseSiteAddress(piece);
      if (parsed === null) continue;
      if (parsed.kind === 'unread') {
        unread = true;
        continue;
      }
      if (parsed.kind === 'wildcard') {
        if (wildcards.length >= MAX_WILDCARDS) unread = true;
        else if (!wildcards.includes(parsed.wildcard)) wildcards.push(parsed.wildcard);
        continue;
      }
      const url = buildUrl(parsed.host, parsed.scheme);
      if (url === null) unread = true;
      else if (urls.length >= MAX_URLS) unread = true;
      else if (!urls.includes(url)) urls.push(url);
    }
    routes.push({
      provider: 'caddy',
      name,
      urls,
      wildcards,
      unreadHosts: unread || (urls.length === 0 && wildcards.length === 0),
    });
  }
  return routes;
}

// ----- Pangolin ------------------------------------------------------------

interface PangolinResource {
  name: string;
  fullDomain?: string;
  mode?: string;
  protocol?: string;
  ssl?: string;
  enabled?: string;
}

function pangolinRoutes(labels: ReadonlyMap<string, string>): ProxyRoute[] {
  const resources = new Map<string, PangolinResource>();
  for (const [key, value] of labels) {
    const match = /^pangolin\.(?:public-resources|proxy-resources)\.([^.]+)\.(.+)$/i.exec(key);
    if (!match) continue;
    const resource = resources.get(match[1]) ?? { name: match[1] };
    const field = match[2].toLowerCase();
    if (field === 'full-domain') resource.fullDomain = value;
    else if (field === 'mode') resource.mode = value;
    else if (field === 'protocol') resource.protocol = value;
    else if (field === 'ssl') resource.ssl = value;
    else if (field === 'enabled') resource.enabled = value;
    resources.set(match[1], resource);
  }
  const routes: ProxyRoute[] = [];
  for (const resource of resources.values()) {
    if (resource.enabled !== undefined && resource.enabled.trim().toLowerCase() === 'false') continue;
    const name = nameOrNull(resource.name);
    const mode = (resource.mode ?? resource.protocol ?? '').trim().toLowerCase();
    if (mode !== '' && mode !== 'http') {
      routes.push({ provider: 'pangolin', name, urls: [], wildcards: [], unreadHosts: true });
      continue;
    }
    const scheme: Scheme = resource.ssl !== undefined && resource.ssl.trim().toLowerCase() === 'false' ? 'http' : 'https';
    const domain = (resource.fullDomain ?? '').trim();
    const normalized = domain === '' ? null : normalizeHostArgument(domain);
    if (normalized === null) {
      routes.push({ provider: 'pangolin', name, urls: [], wildcards: [], unreadHosts: true });
      continue;
    }
    if ('wildcard' in normalized) {
      routes.push({ provider: 'pangolin', name, urls: [], wildcards: [normalized.wildcard], unreadHosts: false });
      continue;
    }
    const url = buildUrl(normalized.host, scheme);
    routes.push({
      provider: 'pangolin',
      name,
      urls: url === null ? [] : [url],
      wildcards: [],
      unreadHosts: url === null,
    });
  }
  return routes;
}

// ----- DockFlare -----------------------------------------------------------

function dockflareRoutes(labels: ReadonlyMap<string, string>): ProxyRoute[] {
  let enabled = false;
  const hostnames = new Map<string | null, string[]>();
  for (const [key, value] of labels) {
    const lower = key.toLowerCase();
    if (lower === 'dockflare.enable') {
      enabled = value.trim().toLowerCase() === 'true';
      continue;
    }
    if (lower === 'dockflare.hostname') {
      hostnames.set(null, [...(hostnames.get(null) ?? []), value]);
      continue;
    }
    const match = /^dockflare\.([^.]+)\.hostname$/.exec(lower);
    if (!match || !/^\d+$/.test(match[1])) continue;
    hostnames.set(match[1], [...(hostnames.get(match[1]) ?? []), value]);
  }
  if (!enabled) return [];
  const routes: ProxyRoute[] = [];
  for (const [name, values] of hostnames) {
    const hosts = collectHosts(values.flatMap(value => value.split(/[\s,]+/)).filter(Boolean), 'https');
    routes.push({
      provider: 'dockflare',
      name: nameOrNull(name ?? undefined),
      urls: hosts.urls,
      wildcards: hosts.wildcards,
      unreadHosts: hosts.unread || (hosts.urls.length === 0 && hosts.wildcards.length === 0),
    });
  }
  return routes;
}

// ----- Public API ----------------------------------------------------------

function compareRoutes(a: ProxyRoute, b: ProxyRoute): number {
  const byProvider = PROVIDER_ORDER.indexOf(a.provider) - PROVIDER_ORDER.indexOf(b.provider);
  if (byProvider !== 0) return byProvider;
  return (a.name ?? '').localeCompare(b.name ?? '');
}

/**
 * Routes for one service's labels, at most 8, ordered by provider then name.
 * When more exist, the 8th route is marked unreadHosts.
 */
export function proxyRoutesOf(labels: ReadonlyMap<string, string>): ProxyRoute[] {
  const routes = [
    ...traefikRoutes(labels),
    ...caddyRoutes(labels),
    ...pangolinRoutes(labels),
    ...dockflareRoutes(labels),
  ].sort(compareRoutes);
  if (routes.length <= MAX_ROUTES) return routes;
  const kept = routes.slice(0, MAX_ROUTES);
  kept[MAX_ROUTES - 1] = { ...kept[MAX_ROUTES - 1], unreadHosts: true };
  return kept;
}

/** The same read from a rendered service's raw `labels` field (map or `key=value` list). */
export function proxyRoutesFromLabels(labels: unknown): ProxyRoute[] {
  return proxyRoutesOf(parseLabelEntries(labels));
}

/**
 * The global enable switches these labels set, per provider, in the reader's
 * own semantics: Traefik is on unless the value is `false`, DockFlare is on
 * only for `true`. The node summary merges authored layers without a render, so
 * it needs the switch value itself: a later `enable=false` cancels a route an
 * earlier layer declared, and a later `enable=true` cancels an earlier off.
 */
export function proxyEnableSwitches(labels: ReadonlyMap<string, string>): Partial<Record<ProxyProvider, boolean>> {
  // Last value wins, as it does inside the readers.
  const switches: Partial<Record<ProxyProvider, boolean>> = {};
  for (const [key, value] of labels) {
    const lower = key.toLowerCase();
    const text = value.trim().toLowerCase();
    if (lower === 'traefik.enable') switches.traefik = text !== 'false';
    else if (lower === 'dockflare.enable') switches.dockflare = text === 'true';
  }
  return switches;
}

/** True when a label key names a reverse proxy's routing or enable setting.
 *  Case-insensitive, because Traefik's own keys are. `virtual.host` is kept as
 *  the nginx-proxy hint: Sencho does not read its value (it is an environment
 *  variable in that proxy), but the key still means a proxy is configured. */
export function isProxyLabelKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  if (lower === '') return false;
  if (lower === 'traefik' || lower.startsWith('traefik.')) return true;
  if (lower === 'caddy' || lower.startsWith('caddy.') || lower.startsWith('caddy_')) return true;
  if (lower.startsWith('pangolin.')) return true;
  if (lower.startsWith('dockflare.')) return true;
  if (lower === 'virtual.host' || lower.startsWith('virtual.host.')) return true;
  return false;
}
