import { createHash } from 'crypto';
import axios, { type AxiosRequestConfig } from 'axios';
import YAML from 'yaml';
import { DatabaseService } from './DatabaseService';
import { CacheService } from './CacheService';
import { normalizePortEntries } from '../helpers/portSpec';
import { isDebugEnabled } from '../utils/debug';
import { isValidStackName } from '../utils/validation';
import {
    assertSafeOutboundUrl,
    safeAxiosTransport,
    UnsafeOutboundTargetError,
} from '../utils/outboundTarget';


interface TemplateEnv {
    name: string;
    label?: string;
    default?: string;
}

interface TemplateVolume {
    container: string;
    bind?: string;
    readonly?: boolean;
}

export interface Template {
    type?: number;
    title: string;
    description: string;
    logo?: string;
    image?: string;
    ports?: string[];
    volumes?: TemplateVolume[] | string[];
    env?: TemplateEnv[];
    categories?: string[];
    platform?: string;
    github_url?: string;
    docs_url?: string;
    architectures?: string[];
    stars?: number;
    source?: string;
    repository?: {
        url: string;
        stackfile: string;
    };
}

interface TemplatesResponse {
    version: string;
    templates: Template[];
}

// Shape of a single compose service block emitted for a deployed template.
// restart is always set; the other fields appear only when the template
// supplies them.
interface ComposeServiceDefinition {
    image?: string;
    restart: string;
    ports?: string[];
    volumes?: string[];
    env_file?: string[];
}

// Typed shapes for the LinuxServer.io API response.
// Port entries are left as `unknown` on purpose: this API sends them as
// structured values whose field names and value types vary by app, and the
// protocol can be carried inside the container value with no separate field at
// all. `normalizePortEntries` owns interpreting them for every registry, so no
// shape is asserted here that the payload does not actually send.
interface LsioVolume {
    path: string;
    host_path?: string;
    desc?: string;
    optional?: boolean;
}
interface LsioEnvVar { name: string; desc?: string; default?: string }
interface LsioAppConfig { ports?: unknown[]; volumes?: LsioVolume[]; environment?: LsioEnvVar[] }
interface LsioApp {
    name: string;
    description?: string;
    logo?: string;
    github?: string;
    readme?: string;
    arch?: string[];
    stars?: number;
    config?: LsioAppConfig;
}
interface LsioApiResponse {
    data?: { repositories?: { linuxserver?: Record<string, LsioApp> } };
}

// Static category map for LSIO apps (the LSIO API does not expose category metadata).
// Apps can belong to multiple categories. Unmapped apps fall back to ['Other'].
const LSIO_CATEGORY_MAP: Record<string, string[]> = {
    // Media Servers
    'plex': ['Media'],
    'jellyfin': ['Media'],
    'emby': ['Media'],
    'navidrome': ['Media'],
    'airsonic-advanced': ['Media'],
    'airsonic': ['Media'],
    'beets': ['Media'],
    'calibre': ['Media', 'Books'],
    'calibre-web': ['Media', 'Books'],
    'kavita': ['Media', 'Books'],
    'komga': ['Media', 'Books'],
    'mylar3': ['Media', 'Books'],
    'ubooquity': ['Media', 'Books'],
    'lazylibrarian': ['Media', 'Books'],
    'cops': ['Media', 'Books'],
    'photoprism': ['Media', 'Productivity'],
    'immich': ['Media', 'Productivity'],
    'piwigo': ['Media'],
    'lychee': ['Media'],
    'davos': ['Media'],
    'mstream': ['Media'],
    'koel': ['Media'],
    'grocy': ['Productivity'],
    // *arr Automation suite
    'sonarr': ['Automation', 'Media'],
    'radarr': ['Automation', 'Media'],
    'lidarr': ['Automation', 'Media'],
    'readarr': ['Automation', 'Media'],
    'bazarr': ['Automation', 'Media'],
    'whisparr': ['Automation', 'Media'],
    'prowlarr': ['Automation'],
    'jackett': ['Automation'],
    'nzbhydra2': ['Automation'],
    'overseerr': ['Automation', 'Media'],
    'ombi': ['Automation', 'Media'],
    'requestrr': ['Automation'],
    'tautulli': ['Monitoring', 'Media'],
    'organizr': ['Automation'],
    'recyclarr': ['Automation'],
    'notifiarr': ['Automation'],
    'unpackerr': ['Automation'],
    // Dashboards / Homepages
    'heimdall': ['Utilities'],
    'homer': ['Utilities'],
    'dasherr': ['Utilities'],
    'flame': ['Utilities'],
    'homarr': ['Utilities'],
    'dashdot': ['Monitoring'],
    // Downloaders
    'qbittorrent': ['Downloaders'],
    'transmission': ['Downloaders'],
    'deluge': ['Downloaders'],
    'sabnzbd': ['Downloaders'],
    'nzbget': ['Downloaders'],
    'aria2': ['Downloaders'],
    'jdownloader-2': ['Downloaders'],
    'pyload-ng': ['Downloaders'],
    'rutorrent': ['Downloaders'],
    'flood': ['Downloaders'],
    'medusa': ['Automation', 'Downloaders'],
    'sickchill': ['Automation', 'Downloaders'],
    // Monitoring
    'grafana': ['Monitoring'],
    'netdata': ['Monitoring'],
    'uptime-kuma': ['Monitoring'],
    'statping-ng': ['Monitoring'],
    'healthchecks': ['Monitoring'],
    'smokeping': ['Monitoring'],
    'librespeed': ['Monitoring'],
    'speedtest-tracker': ['Monitoring'],
    'scrutiny': ['Monitoring'],
    'prometheus': ['Monitoring'],
    'loki': ['Monitoring'],
    'influxdb': ['Monitoring'],
    // Networking / Reverse Proxy
    'nginx': ['Networking'],
    'swag': ['Networking'],
    'letsencrypt': ['Networking'],
    'ddclient': ['Networking'],
    'duckdns': ['Networking'],
    'wireguard': ['Networking', 'Security'],
    'openvpn-as': ['Networking', 'Security'],
    'netbootxyz': ['Networking'],
    'pihole': ['Networking'],
    'unbound': ['Networking'],
    'adguardhome': ['Networking'],
    'cloudflared': ['Networking'],
    'haproxy': ['Networking'],
    'traefik': ['Networking'],
    'nginx-proxy-manager': ['Networking'],
    'fail2ban': ['Networking', 'Security'],
    // Security / Auth
    'vaultwarden': ['Security'],
    'authelia': ['Security'],
    'lldap': ['Security'],
    'endlessh': ['Security'],
    'sshwifty': ['Security'],
    // Development / CI
    'gitea': ['Development'],
    'code-server': ['Development'],
    'drone': ['Development'],
    'drone-runner-docker': ['Development'],
    'registry': ['Development'],
    'jenkins': ['Development'],
    'gogs': ['Development'],
    'woodpecker-ci': ['Development'],
    'gitlab': ['Development'],
    'fleet': ['Development'],
    // Productivity / Self-hosted SaaS
    'nextcloud': ['Productivity'],
    'bookstack': ['Productivity', 'Documentation'],
    'dokuwiki': ['Productivity', 'Documentation'],
    'wikijs': ['Productivity', 'Documentation'],
    'paperless-ngx': ['Productivity'],
    'mealie': ['Productivity'],
    'freshrss': ['Productivity'],
    'miniflux': ['Productivity'],
    'wallabag': ['Productivity'],
    'trilium': ['Productivity'],
    'hedgedoc': ['Productivity'],
    'etherpad': ['Productivity'],
    'monica': ['Productivity'],
    'firefly-iii': ['Productivity'],
    'shlink': ['Productivity'],
    'yourls': ['Productivity'],
    'stirling-pdf': ['Productivity'],
    'syncthing': ['Productivity'],
    'tandoor': ['Productivity'],
    'linkwarden': ['Productivity'],
    'vikunja': ['Productivity'],
    // Utilities / Backup
    'duplicati': ['Utilities'],
    'restic': ['Utilities'],
    'rsnapshot': ['Utilities'],
    'mysql-workbench': ['Utilities'],
    'sqlitebrowser': ['Utilities'],
    'filezilla': ['Utilities'],
    'rdesktop': ['Utilities'],
    'webtop': ['Utilities'],
};

function getCategoriesForApp(name: string): string[] {
    return LSIO_CATEGORY_MAP[name.toLowerCase()] ?? ['Other'];
}

function lastPathSegment(path: string): string {
    return path.split('/').filter(Boolean).pop() || 'data';
}

function parseLsioVolumePath(path: string): { container: string; readonly: boolean } {
    const match = path.match(/:(ro|rw)$/);
    if (match) {
        return { container: path.slice(0, -match[0].length), readonly: match[1] === 'ro' };
    }
    return { container: path, readonly: false };
}

function defaultBindForLsioVolume(containerPath: string, hostPath?: string): string {
    if (hostPath && !hostPath.startsWith('/path/to/')) {
        return hostPath;
    }
    return `./${lastPathSegment(containerPath)}`;
}

function stripErroneousBindMode(bind: string): string {
    if (/^[a-zA-Z]:/.test(bind)) {
        return bind;
    }
    const match = bind.match(/^(.*):(ro|rw)$/);
    return match ? match[1] : bind;
}

function mapLsioVolume(v: LsioVolume): TemplateVolume | null {
    if (v.optional) {
        return null;
    }
    const { container, readonly } = parseLsioVolumePath(v.path);
    return {
        container,
        bind: defaultBindForLsioVolume(container, v.host_path),
        ...(readonly ? { readonly: true } : {}),
    };
}

/**
 * Map the LinuxServer.io catalogue. Its port entries vary by app (string
 * values, protocol carried inside the container value, no `protocol` field), so
 * the shared normalizer interprets them rather than this mapper.
 */
function mapLsioCatalog(data: LsioApiResponse | undefined): Template[] {
    const lsioApps = data?.data?.repositories?.linuxserver ?? {};
    return Object.values(lsioApps).map((app: LsioApp) => ({
        type: 1,
        title: app.name,
        description: app.description || '',
        logo: app.logo || `https://raw.githubusercontent.com/linuxserver/docker-templates/master/linuxserver.io/img/${app.name}-logo.png`,
        image: `lscr.io/linuxserver/${app.name}:latest`,
        github_url: app.github,
        docs_url: app.readme,
        architectures: app.arch,
        stars: app.stars,
        categories: getCategoriesForApp(app.name),
        source: 'linuxserver',
        ports: normalizePortEntries(app.config?.ports, 'linuxserver'),
        volumes: (app.config?.volumes ?? [])
            .map((v: LsioVolume) => mapLsioVolume(v))
            .filter((v): v is TemplateVolume => v !== null),
        env: (app.config?.environment ?? []).map((e: LsioEnvVar) => ({
            name: e.name,
            label: e.desc || e.name,
            default: e.default || ''
        }))
    }));
}

/**
 * Map a Portainer v2 catalogue, the format any custom registry is expected to
 * serve. The spec includes a native `categories` field; it passes through. Port
 * entries go through the same normalizer as the bundled registry, so switching
 * registries cannot reintroduce a spec Compose would reject.
 */
function mapPortainerCatalog(data: TemplatesResponse, source: string): Template[] {
    return (data.templates || [])
        .filter((t: Template) => !!t.image && t.type === 1)
        .map((t: Template) => ({ ...t, source: 'custom', ports: normalizePortEntries(t.ports, source) }));
}

/**
 * A registry answered, but not with a catalogue Sencho can read. Distinct from
 * a transport failure so the message reaches the operator instead of being
 * folded into the generic fetch error.
 */
class UnsupportedCatalogueError extends Error {
    constructor() {
        super(
            'The template registry answered, but not in a format Sencho reads. '
            + 'Expected the LinuxServer.io shape (data.repositories.linuxserver) or the Portainer v2 shape (a templates array). '
            + 'A top-level array is the older Portainer v1 format and is not supported. '
            + 'Check the Registry URL in Settings.',
        );
        this.name = 'UnsupportedCatalogueError';
    }
}

/**
 * Which catalogue a response carries, decided by its shape rather than by the
 * host it came from. A mirror or caching proxy in front of the LinuxServer.io
 * API serves the same body from a different hostname, and choosing the mapper
 * by hostname sent that body to the Portainer mapper, which found no templates
 * and reported an empty App Store with no error.
 */
function detectCatalogueFormat(data: unknown): 'linuxserver' | 'portainer' {
    const body = data as {
        data?: { repositories?: { linuxserver?: unknown } };
        templates?: unknown;
    } | null;
    // Null is not an empty catalogue, it is a malformed one, so it falls through
    // to the error rather than being read as a registry with nothing in it.
    if (body?.data?.repositories?.linuxserver != null) return 'linuxserver';
    if (Array.isArray(body?.templates)) return 'portainer';
    throw new UnsupportedCatalogueError();
}

/** Fallback catalogue when no registry URL is configured. */
const DEFAULT_REGISTRY_URL = 'https://api.linuxserver.io/api/v1/images?include_config=true';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REGISTRY_REDIRECTS = 5;

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NEEDS_ENV_QUOTING = /[\r\n"'\\]|^[\s\p{White_Space}]|[\s\p{White_Space}]$|[\s\p{White_Space}]#/u;

/** Raised when template deploy environment variables fail key or value validation. */
export class InvalidTemplateEnvError extends Error {
    public readonly status = 400;

    constructor(message: string) {
        super(message);
        this.name = 'InvalidTemplateEnvError';
    }
}

class RegistryRedirectLimitError extends Error {
    constructor() {
        super('Could not fetch templates from registry (too many redirects)');
        this.name = 'RegistryRedirectLimitError';
    }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * Validate template deploy environment variables. Keys must be standard POSIX
 * variable identifiers and values must be strings; returns validated `[key, value]`
 * pairs without re-indexing into a prototype-bearing object.
 */
export function validateTemplateEnvEntries(envVars: unknown): Array<[string, string]> {
    if (!isPlainRecord(envVars)) {
        throw new InvalidTemplateEnvError(
            'envVars must be a plain object mapping environment variable names to string values',
        );
    }
    const entries: Array<[string, string]> = [];
    for (const [key, value] of Object.entries(envVars)) {
        if (!ENV_KEY_PATTERN.test(key)) {
            throw new InvalidTemplateEnvError('Invalid environment variable name in envVars');
        }
        if (typeof value !== 'string') {
            throw new InvalidTemplateEnvError(`Environment variable "${key}" must have a string value`);
        }
        entries.push([key, value]);
    }
    return entries;
}

function formatEnvValue(value: string): string {
    // Docker Compose interpolates `$VAR` / `${VAR}` in both unquoted and
    // double-quoted `.env` values; doubling `$` keeps operator-supplied
    // literals intact instead of expanding host/backend environment secrets.
    const dollarEscaped = value.replace(/\$/g, () => '$$');
    if (!NEEDS_ENV_QUOTING.test(value)) {
        return dollarEscaped;
    }
    const escaped = dollarEscaped
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n');
    return `"${escaped}"`;
}

function readLocationHeader(headers: unknown): string | undefined {
    if (!headers || typeof headers !== 'object') return undefined;
    const record = headers as Record<string, unknown>;
    const raw = record.location ?? record.Location;
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
    return undefined;
}

async function assertSafeRegistryUrl(rawUrl: string): Promise<URL> {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new UnsafeOutboundTargetError('blocked');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new UnsafeOutboundTargetError('blocked');
    }
    return assertSafeOutboundUrl(parsed.toString());
}

function extractUnsafeOutboundTargetError(error: unknown): UnsafeOutboundTargetError | null {
    if (error instanceof UnsafeOutboundTargetError) return error;
    const cause = (error as { cause?: unknown } | null)?.cause;
    if (cause instanceof UnsafeOutboundTargetError) return cause;
    return null;
}

export class TemplateService {
    /**
     * Cache namespace for the catalogue. The per-registry key is derived from
     * the registry URL, so a registry change yields a different key instead of
     * serving the previous registry's catalogue until its TTL expires. Callers
     * that change the URL outside the Settings UI (an API token, a script) get
     * the same correctness without having to remember to bust the cache.
     */
    private static readonly CACHE_NAMESPACE = 'templates';
    private readonly CACHE_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours
    // Cap the registry response so a large or compromised custom registry
    // cannot exhaust backend memory by streaming an unbounded body.
    private static readonly MAX_REGISTRY_RESPONSE_BYTES = 25 * 1024 * 1024;
    private static readonly REGISTRY_FETCH_OPTIONS = {
        timeout: 20_000,
        maxContentLength: TemplateService.MAX_REGISTRY_RESPONSE_BYTES,
        maxBodyLength: TemplateService.MAX_REGISTRY_RESPONSE_BYTES,
    } satisfies AxiosRequestConfig;

    /**
     * Cache key for one registry URL. Hashing keeps the key bounded and avoids
     * putting operator-supplied URL text into a cache identifier.
     */
    private static cacheKey(registryUrl: string): string {
        const digest = createHash('sha256').update(registryUrl).digest('hex').slice(0, 16);
        return `${TemplateService.CACHE_NAMESPACE}:${digest}`;
    }

    /**
     * The configured registry, or the bundled default. Read outside the cache
     * fetcher so the key can be derived from it.
     */
    private resolveRegistryUrl(): string {
        const settings = DatabaseService.getInstance().getGlobalSettings();
        return settings.template_registry_url || DEFAULT_REGISTRY_URL;
    }

    public clearCache(): void {
        // Namespace-wide: the key is per-registry, so a single invalidate()
        // would miss whichever registry is currently configured.
        CacheService.getInstance().invalidateNamespace(TemplateService.CACHE_NAMESPACE);
        console.log('[Templates] Cache invalidated');
    }

    public async getTemplates(): Promise<Template[]> {
        try {
            const registryUrl = this.resolveRegistryUrl();
            // getOrFetch serves the last-known-good catalogue when the fetcher
            // rejects and a (now-expired) cache entry exists, so the mapped
            // errors below surface only on a cold or freshly cleared cache.
            // That is deliberate: a transient registry failure keeps the
            // catalogue usable. The response size cap still protects memory in
            // every case, since axios aborts before buffering the full body.
            return await CacheService.getInstance().getOrFetch<Template[]>(
                TemplateService.cacheKey(registryUrl),
                this.CACHE_DURATION_MS,
                async () => this.fetchTemplates(registryUrl),
            );
        } catch (error) {
            // A readable response Sencho cannot map is not a transport failure.
            // Its own message names both supported shapes, which the generic
            // wrapper below would discard. Logged here because this path skips
            // the wrapper's own log line.
            if (error instanceof UnsupportedCatalogueError || error instanceof RegistryRedirectLimitError) {
                console.error('[Templates] Registry fetch rejected:', error.message);
                throw error;
            }
            const unsafeTarget = extractUnsafeOutboundTargetError(error);
            if (unsafeTarget) {
                console.error('[Templates] Blocked unsafe registry target:', unsafeTarget.message);
                const message = unsafeTarget.reason === 'blocked'
                    ? 'Template registry URL target is not allowed'
                    : 'Template registry URL host could not be resolved';
                throw new Error(message, { cause: error });
            }
            console.error('[Templates] Failed to fetch from registry:', error);
            // Match the stable axios error code first; fall back to the
            // message text in case a transport reports the cap differently.
            const oversized = axios.isAxiosError(error)
                && (error.code === 'ERR_FR_MAX_CONTENT_LENGTH_EXCEEDED'
                    || /maxContentLength|maxBodyLength/i.test(error.message ?? ''));
            if (oversized) {
                throw new Error('Could not fetch templates from registry (response exceeded the size limit)', { cause: error });
            }
            throw new Error('Could not fetch templates from registry', { cause: error });
        }
    }

    /**
     * Fetch and map one registry's catalogue. Runs only on a cache miss for the
     * configured registry, so a stale catalogue can never be attributed to a
     * registry the operator is no longer pointing at.
     */
    private async fetchTemplates(registryUrl: string): Promise<Template[]> {
        console.log(`[Templates] Fetching from registry: ${registryUrl}`);

        const initialUrl = await assertSafeRegistryUrl(registryUrl);
        const source = initialUrl.hostname.toLowerCase() || 'custom';
        let currentUrl = initialUrl.toString();

        const requestOptions: AxiosRequestConfig = {
            ...TemplateService.REGISTRY_FETCH_OPTIONS,
            ...safeAxiosTransport(false),
            validateStatus: (status) => (status >= 200 && status < 300) || REDIRECT_STATUSES.has(status),
        };

        let response: { status?: number; headers?: unknown; data: unknown };
        for (let redirects = 0; ; redirects++) {
            response = await axios.get(currentUrl, requestOptions);
            const isRedirect = typeof response.status === 'number' && REDIRECT_STATUSES.has(response.status);
            if (!isRedirect) {
                break;
            }
            const location = readLocationHeader(response.headers);
            if (!location) {
                throw new Error(`Registry returned redirect status ${response.status} without a Location header`);
            }
            if (redirects >= MAX_REGISTRY_REDIRECTS) {
                throw new RegistryRedirectLimitError();
            }
            let nextUrl: URL;
            try {
                nextUrl = new URL(location, currentUrl);
            } catch {
                throw new UnsafeOutboundTargetError('blocked');
            }
            const validatedNext = await assertSafeRegistryUrl(nextUrl.toString());
            currentUrl = validatedNext.toString();
        }

        const format = detectCatalogueFormat(response.data);

        if (format === 'linuxserver') {
            const templates = mapLsioCatalog(response.data as LsioApiResponse);
            console.log(`[Templates] Fetched ${templates.length} templates from LSIO`);
            if (isDebugEnabled()) console.debug('[Templates:debug] LSIO sample:', templates.slice(0, 5).map(t => t.title));
            return templates;
        }

        const templates = mapPortainerCatalog(response.data as TemplatesResponse, source);
        console.log(`[Templates] Fetched ${templates.length} templates from custom registry`);
        return templates;
    }

    public generateComposeFromTemplate(template: Template, serviceName: string): string {
        if (!isValidStackName(serviceName)) {
            throw new Error('Invalid service name');
        }
        const service: ComposeServiceDefinition = { restart: 'unless-stopped' };

        if (template.image) {
            service.image = template.image;
        }

        if (template.ports && template.ports.length > 0) {
            service.ports = [...template.ports];
        }

        if (template.volumes && template.volumes.length > 0) {
            const volumes: string[] = [];
            for (const vol of template.volumes) {
                if (typeof vol === 'string') {
                    // Pass string volumes through verbatim; the YAML emitter
                    // handles any escaping the raw value needs.
                    volumes.push(vol);
                } else if (vol.container) {
                    const { container: containerPath, readonly: pathReadonly } = parseLsioVolumePath(vol.container);
                    const hostPath = stripErroneousBindMode(vol.bind ?? defaultBindForLsioVolume(containerPath));
                    const options = (vol.readonly === true || pathReadonly) ? ':ro' : '';
                    volumes.push(`${hostPath}:${containerPath}${options}`);
                }
            }
            if (volumes.length > 0) {
                service.volumes = volumes;
            }
        }

        if (template.env && template.env.length > 0) {
            service.env_file = ['.env'];
        }

        // Serialize through the YAML emitter so registry-supplied values are
        // escaped correctly instead of interpolated raw into hand-built lines.
        return YAML.stringify({ services: { [serviceName]: service } }, { lineWidth: 0 });
    }

    public generateEnvString(envVars: Record<string, string>): string {
        return validateTemplateEnvEntries(envVars)
            .map(([key, value]) => `${key}=${formatEnvValue(value)}`)
            .join('\n');
    }
}

export const templateService = new TemplateService();
