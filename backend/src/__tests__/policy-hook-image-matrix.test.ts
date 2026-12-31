/**
 * The deploy gate on an image that a `pre_start` hook of one service and another
 * service run.
 *
 * Compose pulls a hook's image with the pull policy of the service that owns the
 * hook, so each case here crosses that policy with the one of the other service.
 * The registry, the node and the pull rules of Compose are simulated, and the
 * gate, the pull and the check after it run in the order the operation uses. The
 * outcome is compared with what the same operation starts without a policy.
 */
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScanPolicy, VulnerabilityScan } from '../services/DatabaseService';

const state = vi.hoisted(() => ({ settings: {} as Record<string, string> }));
const stubs = vi.hoisted(() => ({
  scan: vi.fn(), printed: vi.fn(), platforms: vi.fn(), model: vi.fn(), held: vi.fn(), exists: vi.fn(),
  localPlatform: vi.fn(), tagTime: vi.fn(), resolve: vi.fn(), taggedDigest: vi.fn(),
}));

vi.mock('../services/TrivyService', () => ({
  default: { getInstance: () => ({ isTrivyAvailable: () => true, scanImagePreflight: stubs.scan }) },
}));
// The image list is read as it ships, from what `docker compose config --images` prints.
vi.mock('../services/ComposeService', async () => {
  const { ComposeService } = await vi.importActual<typeof import('../services/ComposeService')>('../services/ComposeService');
  const compose = Object.assign(Object.create(ComposeService.prototype), {
    nodeId: 1, resolveValidatedStackDir: () => '/nonexistent/web', captureCompose: stubs.printed, projectPlatforms: stubs.platforms,
    buildComposeArgsWithRecoveryOverride: async () => ['compose'],
  });
  return { ComposeService: { getInstance: () => compose } };
});
vi.mock('../helpers/composeExpansionGuard', async () => ({
  ...await vi.importActual<typeof import('../helpers/composeExpansionGuard')>('../helpers/composeExpansionGuard'),
  assertComposeInputsWithinExpansionLimits: async () => undefined,
}));
vi.mock('../services/DatabaseService', () => ({
  DatabaseService: {
    getInstance: () => ({
      getMatchingPolicy: () => ({
        id: 1, name: 'prod-gate', node_id: 1, stack_pattern: null, max_severity: 'HIGH', block_on_severity: 1,
        block_on_kev: 0, block_on_fixable: 0, block_on_deploy: 1, enabled: 1, created_at: 0, fleet_node_id: null,
      } as unknown as ScanPolicy),
      insertAuditLog: () => undefined,
      getGlobalSettings: () => state.settings,
      getAllVulnerabilityDetails: () => [],
      getCveSuppressions: () => [],
      getCveIntel: () => new Map(),
      getGitSource: () => undefined,
      getStackProjectEnvFiles: () => [],
    }),
  },
}));
vi.mock('../services/NotificationService', () => ({ NotificationService: { getInstance: () => ({ dispatchAlert: () => undefined }) } }));
vi.mock('../services/FleetSyncService', () => ({ FleetSyncService: { getSelfIdentity: () => 'self-node' } }));
vi.mock('../services/effectiveServiceModel', () => ({ buildEffectiveServiceModel: stubs.model }));
vi.mock('../services/candidateImage', async () => ({
  ...await vi.importActual<typeof import('../services/candidateImage')>('../services/candidateImage'),
  nodePlatformFor: async () => ({ os: 'linux', architecture: 'amd64' }),
  heldImage: (_nodeId: number, ref: string) => stubs.held(ref),
  holdsVariant: async (_nodeId: number, held: { id: string; platform: string } | null, platform: string) => {
    if (!held || !keepsVariants || held.platform === platform) return held?.platform === platform;
    return listsVariants ? [...node.values()].find(({ index }) => index === held.id)?.variants.includes(platform) === true : null;
  },
  localImageExists: (_nodeId: number, ref: string, platform?: unknown) => stubs.exists(ref, platform),
  localImagePlatform: (_nodeId: number, ref: string) => stubs.localPlatform(ref),
  localImageLastTagTime: (_nodeId: number, ref: string) => stubs.tagTime(ref),
  resolveCandidateImage: (_nodeId: number, ref: string, platform: unknown) => stubs.resolve(ref, platform),
  daemonTagDigest: (_nodeId: number, ref: string) => stubs.taggedDigest(ref),
}));

import { enforcePolicyForImageRefs, enforcePolicyPreDeploy, type PolicyEnforcementResult } from '../services/PolicyEnforcement';
import { gitSecretsAreaBase } from '../services/gitops/managedPaths';
import { evaluatedDeployCandidateVerification, PulledCandidateBlockedError, verifyPulledCandidates } from '../helpers/policyGate';

const NODE = 'linux/amd64';
const OTHER = 'linux/386';
const WEB = 'registry.example.com/web:1';
const X = 'registry.example.com/tool:1';
/** A service beside the others, because one of several is what a single-service update needs. */
const BESIDE: Service = { name: 'beside', image: 'registry.example.com/beside:1', policy: 'never' };
const OLD = `sha256:${'1'.repeat(64)}`;
const NEW = `sha256:${'2'.repeat(64)}`;
const BUILT = `sha256:${'3'.repeat(64)}`;
const WEB_INDEX = `sha256:${'4'.repeat(64)}`;
const POLICIES = ['', 'always', 'missing', 'if_not_present', 'never', 'build', 'daily'];

/** `due` says whether an interval has passed since the image was tagged; without it, `intervalDue` does. */
interface Image { index: string; variants: string[]; due?: boolean }
interface Service { name: string; image: string; policy: string; platform?: string; build?: boolean; hook?: string; moreHooks?: string[] }
/** A scheduled job, which `up` pulls for and registers after the services start. */
interface Job { image: string; policy: string; platform?: string }
type Operation = 'deploy' | 'stack update' | 'update of web';
type Outcome = 'started' | 'failed' | 'refused before the pull' | 'refused after the pull';

let services: Service[];
let jobs: Job[];
let fallback: string | null;
let node: Map<string, Image>;
let registry: Map<string, Image>;
let refused: Set<string>;
let started: string[];
let keepsVariants: boolean;
let intervalDue: boolean;
/** Whether the daemon lists the variants it holds. */
let listsVariants: boolean;
/**
 * The variant that has the digest of an image, on a store that holds one variant
 * per tag: the one pulled first, also once another has the tag. Null when unused.
 */
let digestOwner: Map<string, string> | null;

const hooksOf = ({ hook, moreHooks }: Service) => [...(hook ? [hook] : []), ...moreHooks ?? []];
const picked = (image: Image | undefined) => (image?.variants.includes(NODE) ? NODE : image?.variants[0]);
/** A pull on the store that holds one variant records no tag time, so an interval is always due after it. */
const dueFor = (ref: string) => node.get(ref)?.due ?? intervalDue;
const losesDigest = (image: Image | undefined) => image !== undefined && digestOwner !== null && digestOwner.get(image.index) !== picked(image);
const contentOf = (image: Image, variant: string) => `${image.index} ${variant}`;

/** What Compose and Docker do, reduced to the pulls and the images that start. */
const compose = {
  absent: (ref: string) => !node.has(ref)
    || services.some((service) => service.image === ref && service.platform && !node.get(ref)?.variants.includes(service.platform)),
  pullImage(ref: string, platform: string | null | undefined) {
    const published = registry.get(ref);
    const variant = platform ?? NODE;
    if (!published?.variants.includes(variant)) throw new Error(`no ${variant} of ${ref}`);
    const held = node.get(ref);
    const kept = keepsVariants && held?.index === published.index ? held.variants : [];
    node.set(ref, { index: published.index, variants: [...new Set([...kept, variant])], due: !keepsVariants });
    if (digestOwner && !digestOwner.has(published.index)) digestOwner.set(published.index, variant);
  },
  pulls(policy: string, ref: string, explicit: boolean, absent: boolean) {
    if (policy === 'never') return false;
    if (policy === '') return explicit || absent;
    if (policy === 'missing' || policy === 'if_not_present' || policy === 'build') return absent;
    return policy === 'always' || policy === 'refresh' || explicit || absent || dueFor(ref);
  },
  /**
   * `tolerant` is the pull of `up`, which goes on without an image that a service
   * can build, and pulls for each service. `compose pull` pulls an image name once.
   */
  pullFor(selected: Service[], explicit: boolean, ignoreBuildable: boolean, tolerant = false) {
    const absent = new Set([...services.map(({ image }) => image), ...services.flatMap(hooksOf)].filter(compose.absent));
    const scheduled: Array<[string, string | null | undefined]> = [];
    const covered = (ref: string) => scheduled.some(([other]) => other === ref);
    for (const { image, policy, platform, build } of selected) {
      if (policy === 'build' || (build && ignoreBuildable) || (!tolerant && covered(image))) continue;
      if (compose.pulls(policy, image, explicit, absent.has(image))) scheduled.push([image, platform ?? fallback]);
    }
    for (const service of selected) for (const hook of hooksOf(service)) {
      const { image, policy } = service;
      if (hook === image || covered(hook)) continue;
      if (compose.pulls(policy, hook, explicit, absent.has(hook))) scheduled.push([hook, fallback]);
    }
    for (const [ref, platform] of scheduled) {
      try {
        compose.pullImage(ref, platform);
      } catch (error) {
        if (!tolerant || !services.some(({ image, build }) => build && image === ref)) throw error;
      }
    }
  },
  /** What `up` fetches and builds before it touches a container. Nothing is pulled for the services in `keep`. */
  images(pull: boolean, keep: readonly string[] = []) {
    if (pull) compose.pullFor(services.map((service) => (keep.includes(service.name) ? { ...service, policy: 'never' } : service)), false, false, true);
    compose.build(services.filter(({ image, policy }) => (pull && policy === 'build') || !node.has(image)));
  },
  build(selected: Service[]) {
    for (const { image, build, platform } of selected) if (build) node.set(image, { index: BUILT, variants: [platform ?? fallback ?? NODE], due: false });
  },
  up(selected: Service[]) {
    for (const service of selected) {
      const { image, platform } = service;
      for (const [ref, variant] of [...hooksOf(service).map((hook) => [hook, null] as const), [image, platform ?? fallback] as const]) {
        const held = node.get(ref);
        // Docker starts a 386 image for a service of amd64, but not the other way round.
        const runs = variant === NODE && digestOwner && picked(held) === OTHER ? OTHER : variant ?? picked(held);
        if (!held || !runs || !held.variants.includes(runs)) throw new Error(`no ${runs} of ${ref}`);
        started.push(contentOf(held, runs));
      }
    }
    // Every job runs the image its tag names after all pulls. The pulls run at once,
    // so the older store can end up with either of two platforms.
    const [held, owner] = [new Map(node), digestOwner && new Map(digestOwner)];
    const runs = new Set<string>();
    for (const order of [jobs, [...jobs].reverse()]) {
      node = new Map(held);
      digestOwner = owner && new Map(owner);
      for (const { image, policy, platform } of order) {
        const absent = !node.has(image) || (platform !== undefined && !node.get(image)?.variants.includes(platform));
        // The platform of a job is the one its pull asks for. Its container runs what Docker picks.
        if (policy !== 'build' && compose.pulls(policy, image, false, absent)) compose.pullImage(image, platform ?? fallback);
      }
      // `up` registers a job that has no image to run, and it then starts nothing.
      for (const { image } of jobs) {
        const picks = picked(node.get(image));
        if (picks) runs.add(contentOf(node.get(image)!, picks));
      }
    }
    started.push(...runs);
  },
};

/** The commands of an operation, with the check it runs between its pulls and its `up`. */
async function execute(operation: Operation, gate: PolicyEnforcementResult | null, check: boolean, bypass = false): Promise<Outcome> {
  const options = { bypass, actor: 'u' };
  const web = services.filter(({ name }) => name === 'web');
  try {
    if (operation === 'deploy') {
      const boundary = evaluatedDeployCandidateVerification('web', 1, gate?.evaluatedCandidates, options, gate?.pullServices, gate?.noPullOnUp);
      if (boundary) {
        compose.pullFor(services.filter(({ name }) => boundary.pullServices.includes(name)), true, false);
        for (const { ref, platform } of boundary.pullRefs) compose.pullImage(ref, platform);
      }
      compose.images(!boundary || boundary.imagesFirst === 'pull', boundary?.keepImages);
      if (check) await boundary?.verifyPulled?.();
      compose.up(services);
    } else {
      const selected = operation === 'stack update' ? services : web;
      if (operation === 'stack update') compose.build(services);
      compose.pullFor(selected, true, operation === 'stack update');
      if (check) await verifyPulledCandidates('web', 1, gate?.evaluatedCandidates, options);
      compose.up(selected);
    }
    return 'started';
  } catch (error) {
    return error instanceof PulledCandidateBlockedError ? 'refused after the pull' : 'failed';
  }
}

function describeProject() {
  const specs = services.map((service) => {
    const { name, image, policy, platform, build } = service;
    const others = hooksOf(service).filter((hook) => hook !== image);
    return {
      name, declaredImage: image, hasBuild: build === true, pullPolicy: policy || null, platform: platform ?? null,
      expectedReplicas: 1, dependsOn: [], hasHealthcheck: false, ...(others.length > 0 ? { hookImages: others } : {}),
    };
  });
  stubs.model.mockResolvedValue({ renderable: true, services: specs, projectName: 'my-stack' });
  stubs.platforms.mockResolvedValue({
    services: services.map((service) => ({ name: service.name, image: service.image, platform: service.platform ?? fallback, hooks: hooksOf(service) })),
    jobs: jobs.map(({ image, platform, policy }) => ({ image, platform: platform ?? fallback, ownPlatform: platform !== undefined, pullPolicy: policy || null })),
    fallback,
  });
  stubs.printed.mockResolvedValue([...services.flatMap((service) => [service.image, ...hooksOf(service)]), ...jobs.map(({ image }) => image)].join('\n'));
  return specs;
}

/** Runs an operation through the gate, and returns its outcome with what it started. `between` happens after the gate. */
async function run(operation: Operation, between: () => void = () => undefined): Promise<{ outcome: Outcome; gate: PolicyEnforcementResult }> {
  const specs = describeProject();
  const options = { bypass: false, actor: 'u', imageSource: operation === 'deploy' ? 'compose' as const : 'registry' as const };
  const gate = operation === 'update of web'
    ? await enforcePolicyForImageRefs(
        'web', 1, [services[0].image, ...(services[0].hook ? [services[0].hook] : [])], options, undefined, false,
        { renderable: true, services: [specs[0]] },
      )
    : await enforcePolicyPreDeploy('web', 1, options);
  started = [];
  between();
  return { outcome: gate.ok ? await execute(operation, gate, true) : 'refused before the pull', gate };
}

/** What the operation starts when nothing checks it: as Compose alone, and with the pulls the gate asks for. */
async function unchecked(operation: Operation, gate: PolicyEnforcementResult, before: Map<string, Image>): Promise<string[]> {
  const all: string[] = [];
  for (const pulls of [null, gate]) {
    node = new Map(before);
    started = [];
    await execute(operation, pulls, false);
    all.push(...started);
  }
  return all;
}

/** Whether the operation completes and starts no refused image, with and without the pulls the gate asks for. */
async function startsClean(operation: Operation, gate: PolicyEnforcementResult, before: Map<string, Image>): Promise<boolean> {
  for (const pulls of [null, gate]) {
    node = new Map(before);
    started = [];
    if (await execute(operation, pulls, false) !== 'started' || started.some((content) => refused.has(content))) return false;
  }
  return true;
}

/**
 * Whether the operation completes with clean images when each reference is
 * decided once, before the pulls: the image of a service by the policy of that
 * service, and the image only a hook runs as the registry has it for the node.
 * The checks for hooks must not stop such an operation.
 */
async function completesWithoutHookChecks(operation: Operation, before: Map<string, Image>): Promise<boolean> {
  node = new Map(before);
  started = [];
  const explicit = operation !== 'deploy';
  const selected = operation === 'update of web' ? services.filter(({ name }) => name === 'web') : services;
  const pulled: Service[] = [];
  const allowed = (image: Image | undefined, variant: string | undefined) =>
    image !== undefined && variant !== undefined && image.variants.includes(variant) && !refused.has(contentOf(image, variant));
  for (const service of selected) {
    const { image, policy, platform } = service;
    const present = platform ? picked(node.get(image)) === platform : node.get(image)?.variants.includes(fallback ?? NODE) === true;
    const pulls = compose.pulls(policy, image, explicit, !present);
    if (pulls) pulled.push(service);
    if (!(pulls ? allowed(registry.get(image), platform ?? fallback ?? NODE) : allowed(node.get(image), platform ?? fallback ?? picked(node.get(image))))) return false;
  }
  const hookOnly = operation === 'update of web' ? [] : services.flatMap(({ hook }) => (hook && !services.some(({ image }) => image === hook) ? [hook] : []));
  if (!hookOnly.every((ref) => allowed(registry.get(ref), NODE))) return false;
  try {
    if (operation === 'deploy') {
      compose.pullFor(pulled, true, false);
      for (const ref of hookOnly) compose.pullImage(ref, null);
      compose.images(pulled.length + hookOnly.length === 0);
    } else {
      compose.pullFor(selected, true, operation === 'stack update');
    }
    compose.up(selected);
  } catch {
    return false;
  }
  return started.every((content) => !refused.has(content));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  state.settings = {};
  services = [{ name: 'web', image: WEB, policy: '', hook: X }, { name: 'api', image: X, policy: '' }];
  jobs = [];
  fallback = null;
  node = new Map([[WEB, { index: WEB_INDEX, variants: [NODE] }], [X, { index: OLD, variants: [NODE] }]]);
  registry = new Map([[WEB, { index: WEB_INDEX, variants: [NODE, OTHER] }], [X, { index: NEW, variants: [NODE, OTHER] }]]);
  refused = new Set();
  started = [];
  keepsVariants = true;
  intervalDue = false;
  listsVariants = true;
  digestOwner = null;

  stubs.held.mockImplementation(async (ref: string) => {
    const image = node.get(ref);
    if (!image) return null;
    const pulled = image.index !== BUILT && (keepsVariants || registry.get(ref)?.index === image.index || image.index === OLD);
    return {
      id: keepsVariants ? image.index : contentOf(image, picked(image) ?? ''), platform: picked(image) ?? null,
      digests: pulled && !losesDigest(image) ? [image.index] : [], severalVariants: keepsVariants,
    };
  });
  // Docker describes one variant of an image, so another one it holds is not seen.
  stubs.exists.mockImplementation(async (ref: string, platform?: { os: string; architecture: string } | null) =>
    (platform ? picked(node.get(ref)) === `${platform.os}/${platform.architecture}` : node.has(ref)));
  stubs.localPlatform.mockImplementation(async (ref: string) => picked(node.get(ref)) ?? null);
  stubs.taggedDigest.mockImplementation(async (ref: string) => registry.get(ref)?.index ?? null);
  stubs.tagTime.mockImplementation(async (ref: string) => (dueFor(ref) ? 0 : Date.now()));
  stubs.resolve.mockImplementation(async (ref: string, platform: { os: string; architecture: string }) => {
    if (ref.includes('@')) return { kind: 'installed', ref, why: 'digest_pinned' };
    const variant = `${platform.os}/${platform.architecture}`;
    const published = registry.get(ref);
    if (!published?.variants.includes(variant)) {
      return { kind: 'unresolved', ref, state: 'unavailable', failureClass: 'not_found', reason: 'The image is not in the registry' };
    }
    return {
      kind: 'candidate', ref, scanRef: contentOf(published, variant), indexDigest: published.index,
      platformDigest: contentOf(published, variant), platform: variant, qualification: 'qualified',
    };
  });
  stubs.scan.mockImplementation(async (ref: string, _nodeId: number, _stack: string, options?: { scanRef?: string; platform?: string }) => {
    let content = options?.scanRef;
    if (!content) {
      const image = node.get(ref) ?? (ref.includes('@') ? registry.get(ref) : undefined);
      const variant = options?.platform ?? picked(image);
      // The scanner reads a variant the node lacks from the registry, by the digest of the held image.
      const readable = image?.variants.includes(variant ?? '') || (registry.get(ref)?.index === image?.index && !losesDigest(image));
      if (!image || !variant || !readable) throw new Error(`no ${variant} of ${ref} to scan`);
      content = contentOf(image, variant);
    }
    const bad = refused.has(content);
    return {
      id: 1, image_digest: OLD, scanned_at: Date.now(), total_vulnerabilities: 0, critical_count: bad ? 1 : 0, high_count: 0, medium_count: 0,
      low_count: 0, unknown_count: 0, fixable_count: 0, highest_severity: bad ? 'CRITICAL' : 'LOW', status: 'completed', scanners_used: 'vuln',
    } as unknown as VulnerabilityScan;
  });
});

const OPERATIONS: Operation[] = ['deploy', 'stack update', 'update of web'];
const cells = OPERATIONS.flatMap((operation) => POLICIES.flatMap((web) => POLICIES.map((api) => ({ operation, web, api }))));

/** Each case is refused exactly when it would start an image the policy refuses. */
async function expectDecision(operation: Operation): Promise<Outcome> {
  const before = new Map(node);
  const { outcome, gate } = await run(operation);
  const ran = started;
  if (outcome === 'started') expect(ran.filter((content) => refused.has(content))).toEqual([]);
  if (outcome.startsWith('refused')) {
    expect((await unchecked(operation, gate, before)).filter((content) => refused.has(content))).not.toEqual([]);
    // An image no pull and no build changes is refused before either.
    if (outcome === 'refused after the pull' && operation !== 'update of web') expect(node.get(services[1].image)).not.toEqual(before.get(services[1].image));
  }
  expect(outcome).not.toBe('failed');
  return outcome;
}

/** The outcome of a deploy, and whether a dry run asked from the same state accepts it. */
async function deployAndDryRun(): Promise<{ outcome: Outcome; dry: boolean }> {
  const before = new Map(node);
  const { outcome } = await run('deploy');
  node = before;
  const { ok } = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose', recordAllowedEvidence: false });
  return { outcome, dry: ok };
}

const PINNED = `registry.example.com/tool@${OLD}`;
const PINNED_WEB = `registry.example.com/web@${WEB_INDEX}`;

/** The service and the hook name the image they share by digest. */
function sharePinned(): void {
  services[0].hook = PINNED;
  services[1].image = PINNED;
  registry.set(PINNED, { index: OLD, variants: [NODE, OTHER] });
  node.set(PINNED, { index: OLD, variants: [NODE] });
}

/** The service that owns the hook names its own image by a digest the node does not hold. */
function pinWeb(): void {
  services[0].image = PINNED_WEB;
  registry.set(PINNED_WEB, { index: WEB_INDEX, variants: [NODE] });
}

function failLookupOf(image: string): void {
  const resolve = stubs.resolve.getMockImplementation()!;
  stubs.resolve.mockImplementation(async (ref: string, platform: unknown) => (ref === image
    ? { kind: 'unresolved', ref, state: 'unavailable', failureClass: 'network', reason: 'The registry did not answer' }
    : resolve(ref, platform)));
}

describe.each([['keeps every variant', true], ['holds one variant', false]])('an image store that %s', (_store, keeps) => {
  beforeEach(() => { keepsVariants = keeps; });

  describe.each([
    ['the tag moved to a refused image', () => { refused.add(`${NEW} ${NODE}`); }],
    ['the tag moved away from a refused image', () => { refused.add(`${OLD} ${NODE}`); }],
    ['the tag moved and an interval is due', () => { refused.add(`${NEW} ${NODE}`); intervalDue = true; }],
    ['the tag did not move', () => { registry.set(X, { index: OLD, variants: [NODE, OTHER] }); }],
    ['the tag did not move and the image is refused', () => { registry.set(X, { index: OLD, variants: [NODE, OTHER] }); refused.add(`${OLD} ${NODE}`); }],
    ['web is not on the node', () => { refused.add(`${NEW} ${NODE}`); node.delete(WEB); }],
    ['the other service also builds the image', () => { refused.add(`${NEW} ${NODE}`); services[1].build = true; }],
    ['the other service names its own platform', () => {
      refused.add(`${NEW} ${NODE}`);
      services[1].platform = OTHER;
      node.set(X, { index: OLD, variants: keepsVariants ? [NODE, OTHER] : [OTHER] });
    }],
  ])('when %s', (_name, arrange) => {
    it.each(cells)('decides a $operation with web "$web" and api "$api"', async ({ operation, web, api }) => {
      services[0].policy = web;
      services[1].policy = api;
      arrange();
      // Compose cannot start an image that no pull is allowed to fetch.
      const before = new Map(node);
      await execute(operation, null, false);
      const composeFails = started.length < (operation === 'update of web' ? 2 : 3);
      node = new Map(before);
      if (composeFails) {
        // Compose alone fails here. The pull of the services the gate resolved can still bring what they need.
        const { outcome } = await run(operation);
        if (outcome === 'started') expect(started).toHaveLength(operation === 'update of web' ? 2 : 3);
        expect(started.filter((content) => refused.has(content))).toEqual([]);
        return;
      }
      await expectDecision(operation);
    });

    it.each(cells.filter(({ operation }) => operation === 'deploy'))('answers a dry run as the deploy with web "$web" and api "$api"', async ({ web, api }) => {
      services[0].policy = web;
      services[1].policy = api;
      arrange();
      const { outcome, dry } = await deployAndDryRun();
      // Whether an image that is built now is refused is not known before the build.
      if (outcome === 'failed' || (services[1].build && api === 'build')) return;
      expect(dry).toBe(outcome === 'started');
    });
  });

  describe.each<[string, string, () => void]>([
    ['the shared image is named by digest', OLD, sharePinned],
    ['the shared image is named by digest and web is not on the node', OLD, () => { sharePinned(); node.delete(WEB); }],
    ['the shared image is named by digest and is not on the node', OLD, () => { sharePinned(); node.delete(PINNED); }],
    ['web is named by digest and not on the node, and the node holds the refused image', OLD, pinWeb],
    ['web is named by digest and not on the node, and the registry holds the refused image', NEW, pinWeb],
    ['the shared image is not on the node', NEW, () => { node.delete(X); }],
    ['the shared image is not on the node beside a service that is pulled', NEW, () => { node.delete(X); services.push({ ...BESIDE, policy: 'always' }); registry.set(BESIDE.image, { index: WEB_INDEX, variants: [NODE] }); }],
    ['the lookup of the shared image fails', OLD, () => { registry.set(X, { index: OLD, variants: [NODE] }); failLookupOf(X); }],
  ])('when %s', (_name, index, arrange) => {
    it.each(POLICIES.flatMap((web) => POLICIES.flatMap((api) => [true, false].map((bad) => ({ web, api, bad, image: bad ? 'refused' : 'clean' })))))(
      'answers a dry run as the deploy of a $image image with web "$web" and api "$api"', async ({ web, api, bad }) => {
        services[0].policy = web;
        services[1].policy = api;
        arrange();
        if (bad) refused.add(`${index} ${NODE}`);
        const { outcome, dry } = await deployAndDryRun();
        if (outcome !== 'failed') expect(dry).toBe(outcome === 'started');
        // No pull changes an image named by digest.
        if (services[1].image === PINNED) expect(outcome).not.toBe('refused after the pull');
      },
    );
  });

  it.each<[string, string, () => void]>([
    ['the node lacks an image whose lookup fails', 'never', () => failLookupOf(X)],
    ['the node lacks an image the deploy builds', 'build', () => { services[1].build = true; }],
  ])('does not accept a dry run without evidence when %s', async (_name, api, arrange) => {
    services[0].policy = 'missing';
    services[1].policy = api;
    node.delete(X);
    arrange();
    expect(await deployAndDryRun()).toEqual({ outcome: 'started', dry: false });
    state.settings = { security_scan_failure: 'allow' };
    expect(await deployAndDryRun()).toEqual({ outcome: 'started', dry: true });
  });

  it.each([true, false])('answers a dry run for the image the node holds when the deploy builds a new one (clean: %s)', async (clean) => {
    services[1] = { ...services[1], policy: 'build', build: true };
    if (!clean) refused.add(`${OLD} ${NODE}`);
    expect(await deployAndDryRun()).toEqual({ outcome: 'started', dry: clean });
  });

  it('starts an image named by digest when the pull brings another variant than the refused one the node holds', async () => {
    services = [{ name: 'web', image: WEB, policy: 'always', hook: PINNED }, { name: 'api', image: PINNED, policy: 'missing', platform: NODE }];
    registry.set(PINNED, { index: OLD, variants: [NODE, OTHER] });
    node = new Map([[WEB, { index: WEB_INDEX, variants: [NODE] }], [PINNED, { index: OLD, variants: [OTHER] }]]);
    refused.add(`${OLD} ${OTHER}`);
    expect(await deployAndDryRun()).toEqual({ outcome: 'started', dry: true });
  });

  // `compose pull` cannot pull the hook of api, so the image of api is pulled by reference, also beside an interval policy.
  describe.each([['a local image ID', BUILT], ['an image another service builds', 'myapp:local']])('the other service has a hook that runs %s', (_name, hook) => {
    it.each([['missing', OTHER], ['always', null], ['daily', null]])('replaces a refused image the node holds with pull policy "%s" (own platform: %s)', async (policy, platform) => {
      services[1] = { ...services[1], policy, ...(platform ? { platform } : {}), hook };
      services.push({ ...BESIDE, policy: 'daily' }, ...(hook === BUILT ? [] : [{ name: 'maker', image: hook, policy: '', build: true }]));
      registry.set(BESIDE.image, { index: WEB_INDEX, variants: [NODE] });
      node.set(BESIDE.image, { index: WEB_INDEX, variants: [NODE] });
      node.set(hook, { index: BUILT, variants: [NODE] });
      intervalDue = policy === 'daily';
      refused.add(`${OLD} ${NODE}`);
      expect(await deployAndDryRun()).toEqual({ outcome: 'started', dry: true });
      refused.add(`${NEW} ${platform ?? NODE}`);
      expect(await deployAndDryRun()).toEqual({ outcome: 'refused before the pull', dry: false });
    });
  });

  // The service of another platform replaces the refused variant, and the pull of the job brings it back after the check.
  describe.each<[string, Partial<Service>[]]>([
    ['the other platform has a hook on a local image ID', [{ policy: 'missing' }, { policy: 'missing', hook: BUILT }]],
    ['the other platform has no such hook', [{ policy: 'missing' }, { policy: 'missing' }]],
    ['no service has a pull policy', [{}, {}]],
    ['the hook belongs to a service that never pulls', [{}, {}, { policy: 'never' }]],
    ['no hook runs the image', [{}, {}, { hook: undefined }]],
  ])('a job uses the image of a service on two platforms, and %s', (_name, [api, third, web]) => {
    beforeEach(() => {
      services = [{ ...services[0], ...web }, { ...services[1], ...api }, { name: 'third', image: X, policy: '', platform: OTHER, ...third }];
      node.set(BUILT, { index: BUILT, variants: [NODE] });
      registry.set(X, { index: OLD, variants: [NODE, OTHER] });
    });

    it.each([
      ['always', undefined], ['always', NODE], ['refresh', undefined], ['missing', NODE],
      ['daily', undefined], ['daily', NODE], ['weekly', undefined], ['every_12h', undefined],
    ])('refuses the image the job brings back with pull policy "%s" (own platform: %s)', async (policy, platform) => {
      jobs = [{ image: X, policy, platform }];
      expect(await deployAndDryRun()).toEqual({ outcome: 'started', dry: true });
      refused.add(`${OLD} ${NODE}`);
      expect(await deployAndDryRun()).toEqual({ outcome: 'refused before the pull', dry: false });
      expect((await run('deploy')).gate.violations).toHaveLength(1);
    });

    // This store loses the refused variant to the service of another platform. The deploy pulls it once more before that
    // unless the tag moved, so it keeps its verdict.
    if (!keeps && web === undefined) it.each<[string, Job[], boolean]>([
      ['there is no job', [], false],
      ['the job runs the other platform', [{ image: X, policy: 'always', platform: OTHER }], false],
      ['the job never pulls', [{ image: X, policy: 'never', platform: NODE }], false],
      ['the tag moved', [{ image: X, policy: 'always' }], true],
    ])('judges the refused image the deploy pulls again when %s', async (_reason, project, moved) => {
      jobs = project;
      if (moved) registry.set(X, { index: NEW, variants: [NODE, OTHER] });
      expect(await deployAndDryRun()).toEqual({ outcome: 'started', dry: true });
      refused.add(`${OLD} ${NODE}`);
      node.set(X, { index: OLD, variants: [NODE] });
      expect(await deployAndDryRun()).toEqual(moved ? { outcome: 'started', dry: true } : { outcome: 'refused before the pull', dry: false });
    });
  });

  it('refuses the image a job of the node brings back in a project of another default platform', async () => {
    fallback = OTHER;
    jobs = [{ image: X, policy: 'always', platform: NODE }];
    node.set(WEB, { index: WEB_INDEX, variants: [OTHER] });
    registry.set(X, { index: OLD, variants: [NODE, OTHER] });
    expect(await deployAndDryRun()).toEqual({ outcome: 'started', dry: true });
    refused.add(`${OLD} ${NODE}`);
    expect(await deployAndDryRun()).toEqual({ outcome: 'refused before the pull', dry: false });
  });

  it.each(cells)('starts clean images in a $operation with web "$web" and api "$api"', async ({ operation, web, api }) => {
    services[0].policy = web;
    services[1].policy = api;
    expect(await expectDecision(operation)).toBe('started');
  });
});

/**
 * A job starts the image the node holds when `up` runs, or the one its pull brings. Each case is refused exactly
 * when the job, a service or a hook would start an image the policy refuses.
 */
describe.each([['keeps every variant', true], ['holds one variant', false]])('a scheduled job on an image store that %s', (_store, keeps) => {
  const jobCells = ['', 'always', 'missing', 'never', 'build', 'refresh', 'daily', 'weekly', 'every_12h']
    .flatMap((policy) => [undefined, NODE, OTHER].map((platform) => ({ policy, platform })));
  const stacks: Array<[string, () => Service[]]> = [
    ['a service and a hook', () => [{ name: 'web', image: WEB, policy: '', hook: X }, { name: 'api', image: X, policy: '' }]],
    ['a service', () => [{ name: 'web', image: WEB, policy: '' }, { name: 'api', image: X, policy: 'missing' }]],
    ['a service of another platform', () => [{ name: 'web', image: WEB, policy: '' }, { name: 'api', image: X, policy: '', platform: OTHER }]],
    ['a service that builds it', () => [{ name: 'web', image: WEB, policy: '', hook: X }, { name: 'api', image: X, policy: 'build', build: true }]],
    ['nothing', () => [{ name: 'web', image: WEB, policy: '' }, { ...BESIDE }]],
  ];

  it.each(jobCells.flatMap((cell) => stacks.map(([other, project]) => ({ ...cell, other, project }))))(
    'decides pull policy "$policy" (own platform: $platform) beside $other', async ({ policy, platform, other, project }) => {
      const wrong: string[] = [];
      for (const operation of ['deploy', 'stack update'] as const) for (const projectPlatform of [null, OTHER]) for (const moved of [false, true]) {
        for (const due of [false, true]) for (const variants of [[], [NODE], [OTHER], ...(keeps ? [[NODE, OTHER]] : [])]) {
          // No hook asks for the variant a service then runs, which is not what this decides.
          if (other === 'a service' && variants.length === 1 && variants[0] !== (projectPlatform ?? NODE)) continue;
          for (const bad of [null, ...[OLD, NEW].flatMap((index) => [NODE, OTHER].map((variant) => `${index} ${variant}`))]) {
            keepsVariants = keeps;
            intervalDue = due;
            fallback = projectPlatform;
            services = project();
            jobs = [{ image: X, policy, platform }];
            node = new Map<string, Image>([
              [WEB, { index: WEB_INDEX, variants: [fallback ?? NODE] }], [BESIDE.image, { index: WEB_INDEX, variants: [fallback ?? NODE] }],
              ...(variants.length > 0 ? [[X, { index: OLD, variants }] as const] : []),
            ]);
            registry.set(X, { index: moved ? NEW : OLD, variants: [NODE, OTHER] });
            refused = new Set(bad ? [bad] : []);
            const before = new Map(node);
            const { outcome, gate } = await run(operation);
            const ran = started;
            const startsRefused = ran.some((content) => refused.has(content));
            // A deploy pulls an image that only jobs run by reference first, and that one is judged as well.
            const byReference = other === 'nothing' && operation === 'deploy' && bad === `${moved ? NEW : OLD} ${projectPlatform ?? NODE}`;
            if (startsRefused || (outcome.startsWith('refused') && !byReference && await startsClean(operation, gate, before))) {
              wrong.push(JSON.stringify({ operation, projectPlatform, moved, due, variants, bad: bad && bad.slice(7, 9) + bad.slice(-6), outcome }));
            }
          }
        }
      }
      expect(wrong).toEqual([]);
    },
  );

  it.each(['deploy', 'stack update'] as const)('refuses the image a job brings back after a %s built another one under its tag', async (operation) => {
    keepsVariants = keeps;
    services = [{ name: 'web', image: WEB, policy: 'build', hook: X }, { name: 'api', image: X, policy: 'daily', build: true }];
    services[1].policy = operation === 'deploy' ? 'build' : 'daily';
    jobs = [{ image: X, policy: 'always' }];
    registry.set(X, { index: OLD, variants: [NODE, OTHER] });
    expect((await run(operation)).outcome).toBe('started');
    node.set(X, { index: OLD, variants: [NODE] });
    refused.add(`${OLD} ${NODE}`);
    expect((await run(operation)).outcome).toBe('refused before the pull');
  });
});

/** A third service that runs the image of the hook on another platform than the node. */
describe.each([['keeps every variant', true], ['holds one variant', false]])('a service of another platform, on an image store that %s', (_store, keeps) => {
  const policies = ['', 'always', 'missing', 'never', 'daily'];
  const arrange = (image: string, web: string, side: string | null, third: string, variants: string[], moved: boolean, bad: string | null) => {
    keepsVariants = keeps;
    services = [
      { name: 'web', image: WEB, policy: web, hook: image }, ...(side === null ? [] : [{ name: 'side', image, policy: side }]),
      { name: 'third', image, policy: third, platform: OTHER },
    ];
    node = new Map([[WEB, { index: WEB_INDEX, variants: [NODE] }], ...(variants.length > 0 ? [[image, { index: OLD, variants }] as const] : [])]);
    registry.set(image, { index: moved ? NEW : OLD, variants: [NODE, OTHER] });
    refused = new Set(bad ? [bad] : []);
  };

  it.each(policies.flatMap((web) => policies.map((third) => ({ web, third }))))(
    'answers a dry run as the deploy with web "$web" and the service "$third"', async ({ web, third }) => {
      const wrong: string[] = [];
      for (const image of [X, PINNED]) for (const side of [...policies, null]) for (const variants of [[NODE], [OTHER], ...(keeps ? [[NODE, OTHER]] : []), ...(image === X ? [[]] : [])]) {
        for (const moved of image === X ? [false, true] : [false]) for (const bad of [null, ...[OLD, NEW].flatMap((index) => [NODE, OTHER].map((variant) => `${index} ${variant}`))]) {
          arrange(image, web, side, third, variants, moved, bad);
          const { outcome, dry } = await deployAndDryRun();
          if (started.some((content) => refused.has(content)) || (outcome !== 'failed' && dry !== (outcome === 'started'))) {
            wrong.push(JSON.stringify({ image, side, variants, moved, bad, outcome, dry }));
          }
        }
      }
      expect(wrong).toEqual([]);
    },
  );

  // The pull of the third service only adds its variant to the image here.
  it.skipIf(!keeps).each([['', X, ''], ['always', X, ''], ['', X, null], ['always', X, null], ['', PINNED, null], ['always', PINNED, null]])(
    'refuses a held variant before the pull of the service "%s" of %s (beside another service: %s)', async (third, image, side) => {
      arrange(image, '', side, third, [NODE], false, `${OLD} ${NODE}`);
      expect(await deployAndDryRun()).toEqual({ outcome: 'refused before the pull', dry: false });
      arrange(image, '', side, third, [NODE], false, null);
      expect(await deployAndDryRun()).toEqual({ outcome: 'started', dry: true });
    },
  );
});

/** Every variant the node can hold, with each image refused in turn: none starts, and no operation that starts only others is refused. */
describe.each([['keeps every variant', true], ['holds one variant', false]])('the variants on an image store that %s', (_store, keeps) => {
  const held = keeps ? [[], [NODE], [OTHER], [NODE, OTHER]] : [[], [NODE], [OTHER]];
  const variantCells = OPERATIONS.flatMap((operation) => ['', 'always', 'never'].flatMap((web) => ['', 'always', 'never', null].map((api) => ({ operation, web, api }))));

  it.each(variantCells)('decide a $operation with web "$web" and api "$api"', async ({ operation, web, api }) => {
    const wrong: string[] = [];
    for (const projectPlatform of [null, OTHER]) for (const platform of api === null ? [undefined] : [undefined, NODE, OTHER]) for (const variants of held) {
      for (const moved of [false, true]) for (const webHeld of [false, true]) for (const bad of [OLD, NEW].flatMap((index) => [NODE, OTHER].map((variant) => `${index} ${variant}`))) {
        keepsVariants = keeps;
        fallback = projectPlatform;
        services = [{ name: 'web', image: WEB, policy: web, hook: X }, ...(api === null ? [BESIDE] : [{ name: 'api', image: X, policy: api, platform }])];
        node = new Map<string, Image>([[BESIDE.image, { index: WEB_INDEX, variants: [NODE, OTHER] }], ...(webHeld ? [[WEB, { index: WEB_INDEX, variants: [fallback ?? NODE] }] as [string, Image]] : [])]);
        if (variants.length > 0) node.set(X, { index: OLD, variants });
        registry.set(X, { index: moved ? NEW : OLD, variants: [NODE, OTHER] });
        refused = new Set([bad]);
        const before = new Map(node);
        const { outcome, gate } = await run(operation);
        const ran = started;
        if (ran.some((content) => refused.has(content))
          || (outcome.startsWith('refused') && api !== null && await startsClean(operation, gate, before))
          || (outcome !== 'started' && await completesWithoutHookChecks(operation, before))) {
          wrong.push(JSON.stringify({ projectPlatform, platform, variants, moved, webHeld, bad: bad.slice(7, 9) + bad.slice(-6), outcome }));
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

/** No hook runs the image, so nothing but the plan makes the variants of both services arrive. */
describe('two services that run one image on two platforms', () => {
  const policies = ['', 'always', 'missing', 'daily'];
  const held: Array<[string, Image | null]> = [
    ['nothing', null], ['an older image for one', { index: OLD, variants: [NODE] }], ['an older image for the other', { index: OLD, variants: [OTHER] }],
    ['the image for one', { index: NEW, variants: [NODE] }], ['the image for the other', { index: NEW, variants: [OTHER] }],
  ];
  const cases = policies.flatMap((first) => policies.flatMap((second) => [undefined, NODE].map((platform) => ({ first, second, platform }))));

  const arrange = (image: string, first: string, second: string, platform: string | undefined, holds: Image | null) => {
    keepsVariants = true;
    intervalDue = true;
    services = [
      { name: 'first', image, policy: first, ...(platform ? { platform } : {}) }, { name: 'second', image, policy: second, platform: OTHER },
      { name: 'web', image: WEB, policy: 'always' },
    ];
    registry.set(image, { index: NEW, variants: [NODE, OTHER] });
    node = new Map([[WEB, { index: WEB_INDEX, variants: [NODE] }], ...(holds ? [[image, holds] as const] : [])]);
  };

  it.each(held.flatMap(([name, holds]) => cases.map((entry) => ({ ...entry, name, holds }))))(
    'starts both variants when the node holds $name, with "$first" (own platform: $platform) and "$second"',
    async ({ first, second, platform, holds }) => {
      arrange(X, first, second, platform, holds);
      expect((await run('deploy')).outcome).toBe('started');
      expect(started).toEqual(expect.arrayContaining([`${NEW} ${NODE}`, `${NEW} ${OTHER}`]));
      for (const variant of [NODE, OTHER]) {
        arrange(X, first, second, platform, holds);
        refused = new Set([`${NEW} ${variant}`]);
        expect((await run('deploy')).outcome).toBe('refused before the pull');
      }
    },
  );

  it.each([[true, 'beside an image that is pulled'], [false, 'on its own']])('starts both variants of an image named by digest (%s: %s)', async (beside) => {
    const image = `registry.example.com/tool@${NEW}`;
    arrange(image, '', '', NODE, null);
    if (!beside) services.pop();
    expect((await run('deploy')).outcome).toBe('started');
    expect(started).toEqual(expect.arrayContaining([`${NEW} ${NODE}`, `${NEW} ${OTHER}`]));
  });

  /** This store keeps the variant of the last pull, and a service that names no platform starts whichever that is. */
  describe.each([['before', false], ['after', true]])('on a store that holds one variant, the service that names a platform %s the one that names none', (_order, reverse) => {
    const localHook = 'sha256:' + '5'.repeat(64);
    // A hook named by a local ID makes the deploy pull the image of its service by reference.
    const hooks: Array<[string, string[]]> = [['no hook', []], ['a hook on both', ['first', 'second']], ['a hook on the one without a platform', ['first']], ['a hook on the one with a platform', ['second']]];
    const arrangeOne = (withHook: string[], first: string, second: string, holds: Image | null) => {
      arrange(X, first, second, undefined, holds);
      keepsVariants = false;
      node.set(localHook, { index: localHook, variants: [NODE] });
      for (const service of services) if (withHook.includes(service.name)) service.hook = localHook;
      if (!reverse) services = [services[1], services[0], services[2]];
    };
    // `up` pulls again by itself beside such a hook, in no fixed order, so the image is only missing there.
    const oneVariant = hooks.flatMap(([name, withHook]) => (withHook.length > 0 ? ['', 'missing'] : policies).flatMap((first) =>
      (withHook.length > 0 ? ['', 'missing'] : policies).flatMap((second) => held.map(([holding, holds]) => ({ name, withHook, first, second, holding, holds })))));

    it.each(oneVariant)('starts both with $name, "$first" and "$second" when the node holds $holding', async ({ withHook, first, second, holds }) => {
      arrangeOne(withHook, first, second, holds);
      expect((await run('deploy')).outcome).toBe('started');
      expect(started).toContain(`${NEW} ${OTHER}`);
    });

    // Docker runs a 386 image for a service of amd64, but not the other way round.
    it('pulls the variant of the node first when both services name a platform', async () => {
      arrangeOne([], '', '', null);
      for (const service of services) if (service.name === 'first') service.platform = NODE;
      const { gate } = await run('deploy');
      const boundary = evaluatedDeployCandidateVerification('web', 1, gate.evaluatedCandidates, { bypass: false, actor: 'u' }, gate.pullServices, gate.noPullOnUp);
      expect(boundary?.pullRefs).toEqual([{ ref: X, platform: NODE }, { ref: X, platform: OTHER }]);
    });

    describe.each([['nothing', null], ['the variant of the node', NODE], ['the other variant', OTHER]])('when both name a platform and the node holds %s', (_holding, variant) => {
      const named = ['', 'always'].flatMap((first) => ['', 'always'].map((second) => ({ first, second })));
      const arrangeNamed = (first: string, second: string) => {
        arrangeOne([], first, second, variant ? { index: NEW, variants: [variant] } : null);
        for (const service of services) if (service.name === 'first') service.platform = NODE;
        digestOwner = new Map(variant ? [[NEW, variant]] : []);
      };

      it.each(named)('starts with "$first" and "$second", and again', async ({ first, second }) => {
        arrangeNamed(first, second);
        for (let attempt = 0; attempt < 3; attempt++) {
          expect((await run('deploy')).outcome).toBe('started');
          expect(started).toContain(`${NEW} ${OTHER}`);
        }
      });

      it.each(named)('starts with "$first" and "$second" when a hook runs the image too', async ({ first, second }) => {
        arrangeNamed(first, second);
        services[2].hook = X;
        expect((await run('deploy')).outcome).toBe('started');
      });

      it.each(named)('starts no refused variant with "$first" and "$second"', async ({ first, second }) => {
        for (const bad of [NODE, OTHER]) {
          arrangeNamed(first, second);
          refused = new Set([`${NEW} ${bad}`]);
          expect((await run('deploy')).outcome).toBe('refused before the pull');
          expect(started).toEqual([]);
        }
      });
    });

    it.each(hooks)('starts no refused variant with %s', async (_name, withHook) => {
      for (const variant of [NODE, OTHER]) {
        arrangeOne(withHook, '', '', null);
        refused = new Set([`${NEW} ${variant}`]);
        expect((await run('deploy')).outcome).toBe('refused before the pull');
        expect(started).toEqual([]);
      }
    });
  });

  it('pulls an image once when both services run the same variant', async () => {
    arrange(X, '', '', OTHER, null);
    const { gate } = await run('deploy');
    const boundary = evaluatedDeployCandidateVerification('web', 1, gate.evaluatedCandidates, { bypass: false, actor: 'u' }, gate.pullServices, gate.noPullOnUp);
    expect(boundary).toMatchObject({ pullServices: ['first', 'second', 'web'], pullRefs: [] });
    expect(started).toContain(`${NEW} ${OTHER}`);
  });
});

/** A scheduled job pulls with its own policy, in `up`, after the services start. */
describe.each([['keeps every variant', true], ['holds one variant', false]])('a job with the image of a hook, on an image store that %s', (_store, keeps) => {
  const jobCells = OPERATIONS.flatMap((operation) => ['', 'always', 'never'].flatMap((web) => ['', 'always', 'never'].flatMap((job) =>
    [undefined, OTHER].map((platform) => ({ operation, web, job, platform })))));
  beforeEach(() => { keepsVariants = keeps; });

  it.each(jobCells)('is decided for a $operation with web "$web" and job "$job" on $platform', async ({ operation, web, job, platform }) => {
    const wrong: string[] = [];
    for (const projectPlatform of [null, OTHER]) for (const variants of [[], [NODE], [OTHER], ...(keeps ? [[NODE, OTHER]] : [])]) for (const moved of [false, true]) for (const bad of ['none', ...[OLD, NEW].flatMap((index) => [NODE, OTHER].map((variant) => `${index} ${variant}`))]) {
      fallback = projectPlatform;
      services = [{ name: 'web', image: WEB, policy: web, hook: X }, BESIDE];
      jobs = [{ image: X, policy: job, platform }];
      node = new Map([[BESIDE.image, { index: WEB_INDEX, variants: [NODE, OTHER] }], [WEB, { index: WEB_INDEX, variants: [fallback ?? NODE] }], ...(variants.length > 0 ? [[X, { index: OLD, variants }] as const] : [])]);
      registry.set(X, { index: moved ? NEW : OLD, variants: [NODE, OTHER] });
      refused = new Set([bad]);
      const before = new Map(node);
      const composeStarts = await execute(operation, null, false) === 'started';
      node = new Map(before);
      const { outcome } = await run(operation);
      const ran = started;
      if (ran.some((content) => refused.has(content)) || (bad === 'none' && composeStarts && outcome !== 'started')
        || (outcome !== 'started' && await completesWithoutHookChecks(operation, before))) wrong.push(JSON.stringify({ projectPlatform, variants, moved, bad: bad.slice(7, 9) + bad.slice(-6), outcome }));
    }
    expect(wrong).toEqual([]);
  });
});

describe('a job that pulls the variant of the node after the check, on an image store that holds one variant', () => {
  it.each(OPERATIONS.filter((operation) => operation !== 'update of web').flatMap((operation) => ['', 'missing', 'daily'].map((policy) =>
    ({ operation, policy }))))('is judged for that variant in a $operation with policy "$policy"', async ({ operation, policy }) => {
    keepsVariants = false;
    const arrange = () => {
      services = [{ name: 'web', image: WEB, policy: '', hook: X }, { name: 'api', image: X, policy: 'always', platform: OTHER }];
      jobs = [{ image: X, policy, platform: NODE }];
      node = new Map([[WEB, { index: WEB_INDEX, variants: [NODE] }], [X, { index: OLD, variants: [NODE] }]]);
    };
    arrange();
    expect((await run(operation)).outcome).toBe('started');
    expect(started).toContain(`${NEW} ${NODE}`);
    arrange();
    refused = new Set([`${NEW} ${NODE}`]);
    expect((await run(operation)).outcome).toMatch(/^refused/);
    expect(started).toEqual([]);
  });
});

/** Every job of an image runs what its tag names once all of them have pulled. */
describe('two jobs that run one image', () => {
  const BEFORE = { index: OLD, variants: [NODE] };
  it.each<[string, boolean, string | null, Image, Array<Omit<Job, 'image'>>, string[], string[]]>([
    ['one never pulls and the other replaces the image', true, null, { index: OLD, variants: [OTHER] },
      [{ policy: 'never', platform: NODE }, { policy: 'always', platform: OTHER }], [`${OLD} ${OTHER}`], [`${NEW} ${OTHER}`]],
    ['both pull and the store holds one variant', false, null, BEFORE,
      [{ policy: 'always', platform: NODE }, { policy: 'always', platform: OTHER }], [`${OLD} ${NODE}`], [`${NEW} ${NODE}`, `${NEW} ${OTHER}`]],
    ['both pull and the store keeps every variant', true, null, BEFORE,
      [{ policy: 'always', platform: NODE }, { policy: 'always', platform: OTHER }], [`${OLD} ${NODE}`, `${NEW} ${OTHER}`], [`${NEW} ${NODE}`]],
    ['one finds the image of the other platform and pulls its own', false, null, BEFORE,
      [{ policy: 'missing', platform: NODE }, { policy: 'always', platform: OTHER }], [`${OLD} ${NODE}`], [`${NEW} ${NODE}`, `${NEW} ${OTHER}`]],
    ['one names no platform and finds any image', false, OTHER, BEFORE,
      [{ policy: 'missing' }, { policy: 'always', platform: NODE }], [`${OLD} ${NODE}`, `${NEW} ${OTHER}`], [`${NEW} ${NODE}`]],
  ])('starts only what the policy allows when %s', async (_name, keeps, projectPlatform, held, project, clean, bad) => {
    for (const content of [...clean, ...bad]) {
      keepsVariants = keeps;
      fallback = projectPlatform;
      services = [{ name: 'web', image: WEB, policy: '' }];
      jobs = project.map((job) => ({ image: X, ...job }));
      node = new Map([[WEB, { index: WEB_INDEX, variants: [NODE, OTHER] }], [X, held]]);
      refused = new Set([content]);
      const { outcome } = await run('stack update');
      expect([content, outcome]).toEqual([content, bad.includes(content) ? expect.stringMatching(/^refused/) : 'started']);
      if (bad.includes(content)) expect(started).toEqual([]);
    }
  });
});

it.each([['missing', undefined], ['never', undefined], ['always', undefined], ['missing', NODE]])(
  'judges the variant a job starts in a deploy that only adds another one to it (pull policy "%s", own platform: %s)', async (policy, platform) => {
    for (const [bad, outcome] of [[OTHER, 'started'], [NODE, 'refused before the pull']] as const) {
      keepsVariants = true;
      fallback = OTHER;
      services = [{ name: 'web', image: WEB, policy: '' }];
      jobs = [{ image: X, policy, platform }];
      node = new Map([[WEB, { index: WEB_INDEX, variants: [NODE, OTHER] }], [X, { index: OLD, variants: [NODE] }]]);
      registry.set(X, { index: OLD, variants: [NODE, OTHER] });
      refused = new Set([`${OLD} ${bad}`]);
      expect((await run('deploy')).outcome).toBe(outcome);
    }
  },
);

it.each([true, false])('pulls the platform of the node in a deploy when the job names it and the project has another default (keeps variants: %s)', async (keeps) => {
  for (const [bad, outcome] of [[OTHER, 'started'], [NODE, 'refused before the pull']] as const) {
    keepsVariants = keeps;
    fallback = OTHER;
    services = [{ name: 'web', image: WEB, policy: '' }];
    jobs = [{ image: X, policy: 'daily', platform: NODE }];
    node = new Map([[WEB, { index: WEB_INDEX, variants: [OTHER] }]]);
    refused = new Set([`${NEW} ${bad}`]);
    expect((await run('deploy')).outcome).toBe(outcome);
  }
});

// `compose pull` finds the tag of the other platform there and pulls nothing.
it.each([true, false].flatMap((keeps) => ['missing', 'if_not_present'].flatMap((policy) => [X, undefined].map((hook) => ({ keeps, policy, hook })))))(
  'pulls the variant of the default platform when the node holds another one (keeps variants: $keeps, pull policy "$policy", hook: $hook)', async ({ keeps, policy, hook }) => {
    for (const bad of [null, OTHER]) {
      keepsVariants = keeps;
      fallback = OTHER;
      services = [{ name: 'web', image: WEB, policy: '', hook }, { name: 'api', image: X, policy }];
      node = new Map([[WEB, { index: WEB_INDEX, variants: [OTHER] }], [X, { index: OLD, variants: [NODE] }]]);
      refused = new Set(bad ? [`${NEW} ${bad}`] : []);
      expect((await run('deploy')).outcome).toBe(bad ? 'refused before the pull' : 'started');
      if (!bad) expect(started).toContain(`${NEW} ${OTHER}`);
    }
  },
);

// The registry does not answer the check, but the pull for the job still reaches it.
it.each((['deploy', 'stack update'] as const).flatMap((operation) => ['missing', 'daily', 'always'].map((policy) => ({ operation, policy }))))(
  'judges the held image a job pulls again in a $operation when its lookup fails and failed scans are accepted (pull policy "$policy")', async ({ operation, policy }) => {
    for (const [bad, outcome] of [[NODE, 'refused before the pull'], [OTHER, 'started']] as const) {
      keepsVariants = false;
      state.settings = { security_scan_failure: 'allow' };
      failLookupOf(X);
      services = [
        { name: 'web', image: WEB, policy: '', hook: X }, { name: 'api', image: X, policy: 'never' },
        { name: 'third', image: X, policy: 'missing', platform: OTHER },
      ];
      jobs = [{ image: X, policy, platform: NODE }];
      node = new Map([[WEB, { index: WEB_INDEX, variants: [NODE] }], [X, { index: OLD, variants: [NODE] }]]);
      registry.set(X, { index: OLD, variants: [NODE, OTHER] });
      refused = new Set([`${bad === NODE ? OLD : NEW} ${bad}`]);
      const { outcome: result } = await run(operation);
      expect([bad, result]).toEqual([bad, outcome]);
    }
  },
);

// The registry does not answer the check, but it does answer the pull `up` does for the job.
describe.each([['keeps every variant', true], ['holds one variant', false]])('a job whose image the registry does not answer for, on an image store that %s', (_store, keeps) => {
  const arrange = (withHook: boolean, clean: boolean, policy = 'always') => {
    keepsVariants = keeps;
    failLookupOf(X);
    services = withHook
      ? [{ name: 'web', image: WEB, policy: 'missing', hook: X }, { name: 'api', image: X, policy: 'never' }]
      : [{ name: 'web', image: WEB, policy: '' }];
    jobs = [{ image: X, policy }];
    node = new Map([[WEB, { index: WEB_INDEX, variants: [NODE] }], [X, { index: OLD, variants: [NODE] }]]);
    refused = new Set(clean ? [] : [`${NEW} ${NODE}`]);
  };
  const cases = (['deploy', 'stack update'] as const).flatMap((operation) => ['always', 'daily'].flatMap((policy) =>
    [true, false].map((clean) => ({ operation, policy, image: clean ? 'clean' : 'refused', clean }))));

  it.each(cases)('is refused before the pull in a $operation when only the job runs it (pull policy "$policy", $image)', async ({ operation, policy, clean }) => {
    intervalDue = true;
    arrange(false, clean, policy);
    expect((await run(operation)).outcome).toBe('refused before the pull');
  });

  it.each(cases)('is refused in a $operation when a hook and a service run it too (pull policy "$policy", $image)', async ({ operation, policy, clean }) => {
    intervalDue = true;
    arrange(true, clean, policy);
    expect((await run(operation)).outcome).toMatch(/^refused/);
    expect(started).toEqual([]);
  });

  it('is refused in an update of one service that runs it', async () => {
    arrange(true, false);
    services = [{ name: 'web', image: WEB, policy: 'never', hook: X }, BESIDE];
    node.set(BESIDE.image, { index: WEB_INDEX, variants: [NODE] });
    expect((await run('update of web')).outcome).toMatch(/^refused/);
    expect(started).toEqual([]);
  });

  it.each([true, false])('is refused by a dry run as by the deploy (a hook runs it too: %s)', async (withHook) => {
    arrange(withHook, true);
    expect(await deployAndDryRun()).toEqual({ outcome: expect.stringMatching(/^refused/), dry: false });
  });

  it.each(['deploy', 'stack update'] as const)('starts in a %s when the pull policy leaves the held image', async (operation) => {
    for (const policy of ['never', 'missing', '']) {
      arrange(false, true, policy);
      if (operation === 'stack update') expect([policy, (await run(operation)).outcome]).toEqual([policy, 'started']);
      arrange(true, true, policy);
      expect([policy, (await run(operation)).outcome]).toEqual([policy, 'started']);
    }
  });

  it.each([true, false])('starts in a stack update when failed scans are accepted (a hook runs it too: %s)', async (withHook) => {
    arrange(withHook, true);
    state.settings = { security_scan_failure: 'allow' };
    expect((await run('stack update')).outcome).toBe('started');
  });

  // The gate read the image from the registry, which misses the question asked again just before `up`.
  describe('and did answer before the pull', () => {
    const MOVED = `sha256:${'5'.repeat(64)}`;
    const answered = (withHook: boolean) => {
      const resolve = stubs.resolve.getMockImplementation()!;
      arrange(withHook, true);
      if (withHook) services = [{ name: 'web', image: WEB, policy: '', hook: X }, { name: 'api', image: X, policy: 'always' }];
      stubs.resolve.mockImplementation(resolve);
    };
    const shapes = (['deploy', 'stack update'] as const).flatMap((operation) => [true, false].map((withHook) => ({ operation, withHook })));

    it.each(shapes)('starts in a $operation when the tag still names the image the gate read (a hook runs it too: $withHook)', async ({ operation, withHook }) => {
      answered(withHook);
      expect((await run(operation, () => failLookupOf(X))).outcome).toBe('started');
      expect(started).toContain(`${NEW} ${NODE}`);
    });

    it.each(shapes.flatMap((shape) => [
      { ...shape, when: 'the tag moved since', change: () => { registry.set(X, { index: MOVED, variants: [NODE] }); } },
      { ...shape, when: 'the daemon gets no answer either', change: () => { stubs.taggedDigest.mockResolvedValue(null); } },
    ]))('is refused in a $operation when $when (a hook runs it too: $withHook)', async ({ operation, withHook, change }) => {
      answered(withHook);
      expect((await run(operation, () => { failLookupOf(X); change(); })).outcome).toBe('refused after the pull');
      expect(started).toEqual([]);
    });

    it.each(shapes)('is refused in a $operation when the gate read another platform of that image (a hook runs it too: $withHook)', async ({ operation, withHook }) => {
      answered(withHook);
      jobs = [{ image: X, policy: 'always' }, { image: X, policy: 'always', platform: OTHER }];
      const resolve = stubs.resolve.getMockImplementation()!;
      stubs.resolve.mockImplementation(async (ref: string, platform: { architecture: string }) => (ref === X && platform.architecture === '386'
        ? { kind: 'unresolved', ref, state: 'unavailable', failureClass: 'network', reason: 'The registry did not answer' }
        : resolve(ref, platform)));
      expect((await run(operation, () => failLookupOf(X))).outcome).toMatch(/^refused/);
      expect(started).toEqual([]);
    });
  });

  // Nobody can answer for an automatic, scheduled or webhook update, so another setting decides there.
  it.each([true, false].flatMap((withHook) => (['block', 'allow'] as const).map((setting) => ({ withHook, setting }))))(
    'follows the setting for unattended updates when it is "$setting" (a hook runs it too: $withHook)', async ({ withHook, setting }) => {
      arrange(withHook, true);
      state.settings = { security_scan_failure: setting === 'block' ? 'allow' : 'block', security_candidate_unproven: setting };
      describeProject();
      const options = { bypass: false, actor: 'system:auto-update', imageSource: 'registry' as const, unattended: true };
      const gate = await enforcePolicyPreDeploy('web', 1, options);
      expect(gate.ok).toBe(setting === 'allow' || withHook);
      if (!gate.ok) return;
      const later = verifyPulledCandidates('web', 1, gate.evaluatedCandidates, options);
      await (setting === 'allow' ? expect(later).resolves.toBeUndefined() : expect(later).rejects.toBeInstanceOf(PulledCandidateBlockedError));
    },
  );
});

// Only the job asks the registry for the image: the hook pulls it by its own rules, or a build replaces it.
it.each([
  { operation: 'deploy' as const, by: 'a hook', policy: 'missing' }, { operation: 'stack update' as const, by: 'a build', policy: 'daily' },
])('judges the held image a job pulls again after $by replaced it in a $operation when its lookup fails', async ({ operation, by, policy }) => {
  for (const [bad, outcome] of [[OTHER, 'refused before the pull'], [NODE, 'started']] as const) {
    keepsVariants = false;
    state.settings = { security_scan_failure: 'allow' };
    failLookupOf(X);
    services = [
      { name: 'web', image: WEB, policy: '', hook: X }, by === 'a hook' ? { name: 'api', image: X, policy: 'never' } : { name: 'api', image: X, policy: 'missing', build: true },
    ];
    jobs = [{ image: X, policy, platform: OTHER }];
    node = new Map([[X, { index: OLD, variants: [OTHER] }]]);
    digestOwner = new Map();
    registry.set(X, { index: NEW, variants: [NODE, OTHER] });
    refused = new Set([`${OLD} ${bad}`]);
    const { outcome: result } = await run(operation);
    expect([bad, result]).toEqual([bad, outcome]);
  }
});

it.each(['deploy', 'stack update'] as const)('judges the 386 image Docker starts for a service of amd64 that never pulls (%s)', async (operation) => {
  for (const [bad, outcome] of [[OTHER, 'refused before the pull'], [NODE, 'started']] as const) {
    keepsVariants = false;
    digestOwner = new Map();
    services = [{ name: 'web', image: X, policy: 'never', platform: NODE }];
    node = new Map([[X, { index: OLD, variants: [OTHER] }]]);
    refused = new Set([`${OLD} ${bad}`]);
    expect((await run(operation)).outcome).toBe(outcome);
  }
});

// A deploy that pulls another image runs `up --pull never`, so an image whose lookup failed stays the held one. A plain `up` and an update still pull it.
it.each([undefined, NODE].flatMap((platform) => [
  { platform, operation: 'deploy' as const, pullsWeb: true, outcome: 'refused before the pull' },
  { platform, operation: 'deploy' as const, pullsWeb: false, outcome: 'started' },
  { platform, operation: 'stack update' as const, pullsWeb: true, outcome: 'started' },
]))(
  'judges the held 386 image a service of amd64 starts when its lookup fails: $outcome in a $operation (own platform: $platform, pulls another image: $pullsWeb)', async ({ platform, operation, pullsWeb, outcome }) => {
    for (const bad of [OTHER, NODE]) {
      keepsVariants = false;
      fallback = NODE;
      state.settings = { security_scan_failure: 'allow' };
      failLookupOf(X);
      services = [
        { name: 'web', image: WEB, policy: '', platform: NODE }, { name: 'api', image: X, policy: 'never', platform },
        { name: 'third', image: X, policy: '', platform: NODE },
      ];
      node = new Map([[WEB, { index: WEB_INDEX, variants: [pullsWeb ? OTHER : NODE] }], [X, { index: OLD, variants: [OTHER] }]]);
      digestOwner = new Map();
      registry.set(X, { index: NEW, variants: [NODE, OTHER] });
      refused = new Set([`${OLD} ${bad}`]);
      const { outcome: result } = await run(operation);
      expect([bad, result]).toEqual([bad, bad === OTHER ? outcome : 'started']);
    }
  },
);

// The node lacks the variant of another service, whose lookup fails. The one it holds is still what this service starts.
it.each(['', 'missing', 'daily'])(
  'judges the held image of a service in a deploy when the lookup for another platform fails (pull policy "%s")', async (policy) => {
    for (const [bad, outcome] of [[OTHER, 'refused before the pull'], [NODE, 'started']] as const) {
      keepsVariants = false;
      state.settings = { security_scan_failure: 'allow' };
      failLookupOf(X);
      services = [{ name: 'api', image: X, policy: 'missing' }, { name: 'third', image: X, policy, platform: OTHER }];
      node = new Map([[X, { index: OLD, variants: [OTHER] }]]);
      digestOwner = new Map();
      registry.set(X, { index: OLD, variants: [NODE, OTHER] });
      refused = new Set([`${OLD} ${bad}`]);
      const { outcome: result } = await run('deploy');
      expect([bad, result]).toEqual([bad, outcome]);
    }
  },
);

// `docker compose pull` fails for a hook image no registry has, except a held one that is not `latest`.
it.each([['sha256:' + '5'.repeat(64), true, true], ['sha256:' + '5'.repeat(64), false, false], ['myapp:local', true, true], ['myapp:latest', true, false], ['myapp', true, false]])(
  'pulls for a service with pull policy "missing" and the local hook image %s (held: %s) by its own name: %s', async (localHook, holds, byName) => {
    services = [{ name: 'web', image: X, policy: 'missing', hook: localHook }, { name: 'maker', image: localHook, policy: 'never', build: true }];
    node = new Map(holds ? [[localHook, { index: localHook.startsWith('sha256:') ? localHook : BUILT, variants: [NODE] }]] : []);
    describeProject();
    const gate = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });
    const boundary = evaluatedDeployCandidateVerification('web', 1, gate.evaluatedCandidates, { bypass: false, actor: 'u' }, gate.pullServices, gate.noPullOnUp);
    expect(boundary).toMatchObject(byName ? { pullServices: ['web'], pullRefs: [] } : { pullServices: [], pullRefs: [{ ref: X }] });
  },
);

/** A first deploy, where Compose builds what it cannot pull. */
describe.each([
  ['a failed scan is accepted', { security_scan_failure: 'allow' }, false],
  ['an admin bypasses the policy', {}, true],
] as const)('an image that is built, when %s', (_name, settings, bypass) => {
  const LOCAL = 'myapp:local';
  beforeEach(() => {
    state.settings = settings;
    node.clear();
  });
  const deploy = async () => {
    describeProject();
    const gate = await enforcePolicyPreDeploy('web', 1, { bypass, actor: 'u', imageSource: 'compose' });
    return gate.ok ? execute('deploy', gate, true, bypass) : 'refused before the pull';
  };

  it.each([
    ['a service with a hook builds it', [{ name: 'web', image: LOCAL, policy: '', build: true, hook: X }]],
    ['a hook runs the image its own service builds', [{ name: 'web', image: LOCAL, policy: '', build: true, hook: LOCAL }]],
    ['a hook runs the image another service builds', [{ name: 'web', image: WEB, policy: '', hook: LOCAL }, { name: 'api', image: LOCAL, policy: 'build', build: true }]],
    ['a hook runs it and the node holds no image', [{ name: 'web', image: WEB, policy: '', hook: LOCAL }, { name: 'api', image: LOCAL, policy: '', build: true }]],
  ])('is built by the first deploy when %s', async (name, project) => {
    services = project;
    if (project.length > 1 && !name.endsWith('no image')) node.set(WEB, { index: WEB_INDEX, variants: [NODE] });
    expect(await deploy()).toBe('started');
    expect(node.get(LOCAL)?.index).toBe(BUILT);
  });

  it('is evaluated once it is built when a hook runs it', async () => {
    services = [{ name: 'web', image: WEB, policy: '', hook: LOCAL }, { name: 'api', image: LOCAL, policy: '', build: true }];
    node.set(WEB, { index: WEB_INDEX, variants: [NODE] });
    refused.add(`${BUILT} ${NODE}`);
    expect(await deploy()).toBe(bypass ? 'started' : 'refused after the pull');
  });
});

describe('single cases', () => {
  it.each([
    ['none', 'started'],
    [`${NEW} ${NODE}`, 'started'],
    [`${OLD} ${NODE}`, 'refused before the pull'],
    [`${OLD} ${OTHER}`, 'refused before the pull'],
  ])('pulls nothing when the node holds the variant of a service that never pulls and the one of the hook (%s refused)', async (bad, outcome) => {
    services[1] = { name: 'api', image: X, policy: 'never', platform: OTHER };
    node.set(X, { index: OLD, variants: [NODE, OTHER] });
    refused.add(bad);
    const before = new Map(node);
    if (bad.endsWith(OTHER)) services[0].policy = 'never';
    expect((await run('deploy')).outcome).toBe(outcome);
    expect(node).toEqual(before);
  });

  it('starts the image of a hook whose service never pulls when the node does not hold it', async () => {
    services = [{ name: 'web', image: WEB, policy: 'never', hook: X }];
    node.delete(X);
    expect((await run('deploy')).outcome).toBe('started');
    node.delete(X);
    refused.add(`${NEW} ${NODE}`);
    expect((await run('deploy')).outcome).toBe('refused before the pull');
  });

  it.each(['never', 'daily'])('fetches an image named by digest for a service with another hook that names a local ID, beside a service with "%s"', async (beside) => {
    const pinned = `registry.example.com/tool@${NEW}`;
    services = [
      { name: 'web', image: WEB, policy: '', hook: OLD, moreHooks: [pinned] },
      { name: 'api', image: X, policy: 'always' },
      { ...BESIDE, policy: beside },
    ];
    node.set(BESIDE.image, { index: WEB_INDEX, variants: [NODE] });
    node.set(OLD, { index: OLD, variants: [NODE] });
    registry.set(pinned, { index: NEW, variants: [NODE] });
    const before = new Map(node);
    expect((await run('deploy')).outcome).toBe('started');
    node = before;
    refused.add(`${NEW} ${NODE}`);
    services[1].image = WEB;
    expect((await run('deploy')).outcome).toMatch(/^refused/);
  });

  describe.each([
    ['names a local image ID', OLD],
    ['runs an image another service builds', 'myapp:local'],
  ])('a service whose image is named by digest and whose hook %s', (_name, hook) => {
    const pinned = `registry.example.com/web@${WEB_INDEX}`;
    const beside = ['daily', 'weekly', 'missing', 'never'];
    beforeEach(() => {
      services = [{ name: 'web', image: pinned, policy: '', hook }, BESIDE, ...(hook === OLD ? [] : [{ name: 'api', image: hook, policy: '', build: true }])];
      node = new Map([[BESIDE.image, { index: WEB_INDEX, variants: [NODE] }], [hook, { index: hook === OLD ? OLD : BUILT, variants: [NODE] }]]);
      registry.set(pinned, { index: WEB_INDEX, variants: [NODE, OTHER] });
    });

    it.each(beside)('starts when the node lacks the image and another service has the pull policy "%s"', async (policy) => {
      services[1] = { ...BESIDE, policy };
      expect((await run('deploy')).outcome).toBe('started');
    });

    it.each(beside)('starts it on the platform it names beside "%s"', async (policy) => {
      services[1] = { ...BESIDE, policy };
      services[0].platform = OTHER;
      expect((await run('deploy')).outcome).toBe('started');
      expect(started).toContain(`${WEB_INDEX} ${OTHER}`);
    });

    it.each(beside)('starts after a failed scan is accepted beside "%s"', async (policy) => {
      services[1] = { ...BESIDE, policy };
      state.settings = { security_scan_failure: 'allow' };
      const scan = stubs.scan.getMockImplementation();
      stubs.scan.mockImplementation(async (ref: string, ...rest: unknown[]) => {
        if (ref === pinned) throw new Error('the scan failed');
        return scan?.(ref, ...rest);
      });
      expect((await run('deploy')).outcome).toBe('started');
    });

    it.each([[`${WEB_INDEX} ${NODE}`], ['hook']])('is still refused beside "daily" (%s refused)', async (bad) => {
      services[1] = { ...BESIDE, policy: 'daily' };
      if (bad === 'hook') node.set(BESIDE.image, { index: NEW, variants: [NODE] });
      refused.add(bad === 'hook' ? `${hook === OLD ? OLD : BUILT} ${NODE}` : bad);
      if (bad !== 'hook') node.set(BESIDE.image, { index: NEW, variants: [NODE] });
      expect((await run('deploy')).outcome).toBe('refused before the pull');
    });
  });

  it.each([
    ['the deploy pulls the service of the hook only', NODE, 'refused after the pull'],
    ['the variant of the other service is the refused one', OTHER, 'refused before the pull'],
    ['both are clean', 'none', 'started'],
  ] as const)('judges what the pull of a service leaves for its hook: %s', async (_name, variant, outcome) => {
    services[1].platform = OTHER;
    node = new Map([[X, { index: OLD, variants: [OTHER] }]]);
    registry.set(X, { index: OLD, variants: [NODE, OTHER] });
    refused.add(`${OLD} ${variant}`);
    expect((await run('deploy')).outcome).toBe(outcome);
  });

  it.each(OPERATIONS)('judges an image named by digest the hook pulls (%s)', async (operation) => {
    const pinned = `registry.example.com/tool@${OLD}`;
    services = [{ name: 'web', image: WEB, policy: 'always', hook: pinned }, { name: 'api', image: pinned, policy: 'never', platform: OTHER }];
    node.set(pinned, { index: OLD, variants: [OTHER] });
    registry.set(pinned, { index: OLD, variants: [NODE, OTHER] });
    expect((await run(operation)).outcome).toBe('started');
    node.set(pinned, { index: OLD, variants: [OTHER] });
    refused.add(`${OLD} ${NODE}`);
    expect((await run(operation)).outcome).toBe('refused after the pull');
  });

  it.each([
    ['its service is on the node', () => undefined],
    ['its service is not on the node', () => { node.delete(WEB); }],
    ['its service names it too', () => { services[0] = { name: 'web', image: OLD, policy: '', hook: OLD }; }],
    ['a job names it too', () => { jobs = [{ image: OLD, policy: '' }]; }],
  ])('judges a hook image named by its local ID in a deploy when %s', async (_name, arrange) => {
    services = [{ name: 'web', image: WEB, policy: '', hook: OLD }];
    node.set(OLD, { index: OLD, variants: [NODE] });
    arrange();
    const before = new Map(node);
    expect((await run('deploy')).outcome).toBe('started');
    node = before;
    refused.add(`${OLD} ${NODE}`);
    expect((await run('deploy')).outcome).toBe('refused before the pull');
  });

  it.each([
    ['deploy', '', 'refused before the pull'],
    ['deploy', 'never', 'refused before the pull'],
    ['stack update', 'never', 'refused before the pull'],
    ['update of web', 'never', 'refused before the pull'],
  ] as const)('judges a local ID that a hook and another service run (%s, web "%s")', async (operation, policy, outcome) => {
    services = [{ name: 'web', image: WEB, policy, hook: OLD }, { name: 'api', image: OLD, policy: 'never' }];
    node.set(OLD, { index: OLD, variants: [NODE] });
    const before = new Map(node);
    expect((await run(operation)).outcome).toBe('started');
    node = before;
    refused.add(`${OLD} ${NODE}`);
    expect((await run(operation)).outcome).toBe(outcome);
  });

  const short = OLD.slice(0, 'sha256:'.length + 12);

  // A mirror can answer for the ID as a tag, and Docker reads that tag before a shortened ID.
  describe.each(['a service', 'a hook'])('a shortened ID that a registry mirror answers for, run by %s', (runBy) => {
    const arrange = (policy: string) => {
      services = [runBy === 'a hook' ? { name: 'web', image: WEB, policy, hook: short } : { name: 'web', image: short, policy }, BESIDE];
      node.set(BESIDE.image, { index: WEB_INDEX, variants: [NODE] });
      node.set(short, { index: OLD, variants: [NODE] });
      registry.set(short, { index: NEW, variants: [NODE] });
      // The evidence settings do not decide this: the image is not the one the project names.
      state.settings = { security_scan_failure: 'allow', security_candidate_unproven: 'allow' };
    };

    it.each([
      ['deploy', ''], ['deploy', 'missing'], ['deploy', 'never'], ['deploy', 'always'], ['deploy', 'daily'],
      ['stack update', ''], ['stack update', 'always'], ['stack update', 'never'],
    ] as const)('never starts the image of the mirror (%s, "%s")', async (operation, policy) => {
      arrange(policy);
      intervalDue = true;
      const { outcome, gate } = await run(operation);
      expect(gate.ok).toBe(true);
      expect(started).not.toContain(`${NEW} ${NODE}`);
      expect(outcome).toBe(node.get(short)?.index === OLD ? 'started' : 'refused after the pull');
      if (operation === 'stack update') expect(outcome).toBe(policy === 'never' ? 'started' : 'refused after the pull');
    });

    it.each(['deploy', 'stack update', 'update of web'] as const)('refuses every later %s too, until the tag the pull left is gone', async (retry) => {
      for (const first of ['stack update', 'update of web'] as const) {
        arrange('');
        expect((await run(first)).outcome).toBe('refused after the pull');
        for (let attempt = 0; attempt < 2; attempt++) {
          stubs.scan.mockClear();
          const { outcome, gate } = await run(retry);
          expect(outcome).toBe('refused before the pull');
          expect(gate.violations).toEqual([expect.objectContaining({ imageRef: short, error: expect.stringContaining('docker rmi') })]);
          expect(stubs.scan.mock.calls.map(([ref]) => ref)).not.toContain(short);
        }
        node.set(short, { index: OLD, variants: [NODE] });
        registry.delete(short);
        expect((await run('deploy')).outcome).toBe('started');
        expect(started).toContain(`${OLD} ${NODE}`);
      }
    });
  });

  it.each(['deploy', 'stack update'] as const)('refuses a job that names its image by an ID whose text is a tag of another image (%s)', async (operation) => {
    services = [BESIDE];
    jobs = [{ image: short, policy: 'never' }];
    node.set(BESIDE.image, { index: WEB_INDEX, variants: [NODE] }).set(short, { index: NEW, variants: [NODE] });
    state.settings = { security_scan_failure: 'allow', security_candidate_unproven: 'allow' };
    expect((await run(operation)).outcome).toBe('refused before the pull');
    node.set(short, { index: OLD, variants: [NODE] });
    expect((await run(operation)).outcome).toBe('started');
    expect(started).toContain(`${OLD} ${NODE}`);
  });

  // Docker can fetch what Sencho cannot read, for example through a mirror.
  describe.each(['', 'always', 'missing', 'never'])('beside a service that gives its image by an ID (pull policy "%s")', (policy) => {
    it.each<[string, string, Image | null]>([
      ['is not on the node', '', null],
      ['always pulls', 'always', { index: OLD, variants: [NODE] }],
    ])('still pulls the image of a service that %s when a failed scan is accepted', async (_name, other, held) => {
      services = [{ name: 'web', image: short, policy }, { name: 'api', image: X, policy: other }];
      node = new Map([[short, { index: OLD, variants: [NODE] }], ...(held ? [[X, held] as const] : [])]);
      registry.set(short, { index: BUILT, variants: [NODE] }).set(X, { index: NEW, variants: [NODE] });
      failLookupOf(X);
      state.settings = { security_scan_failure: 'allow' };
      expect((await run('deploy')).outcome).toBe('started');
      expect([...started].sort()).toEqual([`${OLD} ${NODE}`, `${NEW} ${NODE}`]);
    });
  });

  // The platform of a job is only the one its pull asks for: its container runs what Docker picks.
  it.each(['never', ''])('judges the variant Docker picks for a job with pull policy "%s" when the node does not list what it holds', async (policy) => {
    services = [{ name: 'web', image: WEB, policy: 'never', hook: X }, BESIDE];
    jobs = [{ image: X, policy, platform: OTHER }];
    registry.set(X, { index: OLD, variants: [NODE, OTHER] });
    node.set(X, { index: OLD, variants: [NODE, OTHER] }).set(BESIDE.image, { index: WEB_INDEX, variants: [NODE] });
    listsVariants = false;
    refused.add(`${OLD} ${OTHER}`);
    expect((await run('deploy')).outcome).toBe('started');
    refused = new Set([`${OLD} ${NODE}`]);
    expect((await run('deploy')).outcome).toMatch(/^refused/);
  });

  it.each([[X, OTHER, true], [X, NODE, false], [undefined, OTHER, true], [undefined, NODE, false]])(
    'judges what a job starts when the operation pulls nothing (hook: %s, refused: %s)', async (hook, bad, ok) => {
      services = [{ name: 'web', image: WEB, policy: '', hook }];
      jobs = [{ image: X, policy: 'always', platform: OTHER }];
      node.set(X, { index: OLD, variants: [NODE, OTHER] });
      refused.add(`${OLD} ${bad}`);
      describeProject();
      expect((await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'installed' })).ok).toBe(ok);
    },
  );

  it('still judges a hook image named by its local ID when the platforms cannot be read', async () => {
    services = [{ name: 'web', image: OLD, policy: '', hook: OLD }];
    node.set(OLD, { index: OLD, variants: [NODE] });
    describeProject();
    stubs.platforms.mockRejectedValue(new Error('unreadable'));
    expect((await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' })).ok).toBe(false);
  });

  it.each([[true], [false]])('updates one service whatever the variant only another one runs (keeps variants: %s)', async (keeps) => {
    keepsVariants = keeps;
    services[1].platform = OTHER;
    node.set(X, { index: OLD, variants: keeps ? [NODE, OTHER] : [OTHER] });
    registry.set(X, { index: OLD, variants: [NODE, OTHER] });
    refused.add(`${OLD} ${OTHER}`);
    expect((await run('update of web')).outcome).toBe('started');
    expect((await run('stack update')).outcome).toMatch(/^refused/);
  });

  it.each(OPERATIONS)('judges the held image when nothing pulls it (%s)', async (operation) => {
    services = [{ name: 'web', image: WEB, policy: 'never', hook: X }, BESIDE];
    node.set(BESIDE.image, { index: WEB_INDEX, variants: [NODE] });
    registry.delete(X);
    expect((await run(operation)).outcome).toBe('started');
    refused.add(`${OLD} ${NODE}`);
    // What a hook of one service runs is not in the list of its update, so only the check before `up` reads it.
    expect((await run(operation)).outcome).toBe(operation === 'update of web' ? 'refused after the pull' : 'refused before the pull');
  });

  it.each(['deploy', 'stack update'] as const)('starts an image the hook brings for a service that never pulls it (%s)', async (operation) => {
    services[0].policy = 'always';
    services[1].policy = 'never';
    node.delete(X);
    expect((await run(operation)).outcome).toBe('started');
    node.delete(X);
    refused.add(`${NEW} ${NODE}`);
    expect((await run(operation)).outcome).toBe('refused after the pull');
  });

  describe.each(OPERATIONS)('with a failed scan accepted (%s)', (operation) => {
    beforeEach(() => {
      state.settings = { security_scan_failure: 'allow' };
      services[0].policy = 'always';
      node.delete(X);
      const resolve = stubs.resolve.getMockImplementation();
      stubs.resolve.mockImplementation(async (ref: string, platform: unknown) => (ref === X
        ? { kind: 'unresolved', ref, state: 'unavailable', failureClass: 'timeout', reason: 'The registry did not answer' }
        : resolve?.(ref, platform)));
    });

    it('still judges the pulled image when its lookup failed', async () => {
      refused.add(`${NEW} ${NODE}`);
      expect((await run(operation)).outcome).toBe('refused after the pull');
    });

    it('starts it when it is clean', async () => {
      expect((await run(operation)).outcome).toBe('started');
    });
  });

  describe('named only in the files a Git deploy decrypts', () => {
    const SECRET = 'registry.example.com/decrypted-value:1';
    const COPY = path.join(gitSecretsAreaBase(), 'web');
    /**
     * The stack folder names the image of the service, and the decrypted copy also
     * names the hook. `moved` is the image the tag of the hook names by the time of the pull.
     */
    const deploy = async (hook = SECRET, moved?: string) => {
      services = [{ name: 'web', image: WEB, policy: '', hook }];
      const [web] = describeProject();
      stubs.model.mockImplementation(async (_nodeId: number, _stack: string, read?: { stackDirOverride?: string }) => ({
        renderable: true, projectName: 'my-stack',
        services: [read?.stackDirOverride === COPY || hook !== SECRET ? web : { ...web, hookImages: undefined }],
      }));
      const gate = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose', overlayDir: COPY });
      expect(stubs.platforms).toHaveBeenCalledWith('web', { overlayDir: COPY });
      if (!gate.ok) return JSON.stringify(gate.violations);
      const boundary = evaluatedDeployCandidateVerification('web', 1, gate.evaluatedCandidates, { bypass: false, actor: 'u' }, gate.pullServices, gate.noPullOnUp);
      if (moved) registry.set(hook, { index: moved, variants: [NODE] });
      for (const { ref, platform } of boundary?.pullRefs ?? []) compose.pullImage(ref, platform);
      compose.images(boundary?.imagesFirst === 'pull');
      return boundary?.verifyPulled?.().then(() => null, (error: unknown) => {
        expect(error).toBeInstanceOf(PulledCandidateBlockedError);
        return `${(error as Error).message} ${JSON.stringify((error as PulledCandidateBlockedError).gate)}`;
      });
    };
    const logged = () => JSON.stringify([...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.error).mock.calls]);

    beforeEach(() => { registry.set(SECRET, { index: NEW, variants: [NODE] }); });

    it('is checked, and the log of a clean deploy names its service', async () => {
      expect(await deploy(SECRET, OLD)).toBeNull();
      expect(logged()).toContain('(hook image of service web)');
      expect(logged()).not.toContain('decrypted-value');
      const scans = stubs.scan.mock.calls.filter(([ref]) => ref === SECRET);
      expect(scans).toHaveLength(2);
      for (const scan of scans) expect(scan[3]).toMatchObject({ shownAs: '(hook image of service web in stack web)' });
    });

    it.each([
      ['held before the deploy', true, undefined],
      ['not held before the deploy', false, undefined],
      ['replaced in the registry between the check and the pull', false, OLD],
    ])('is refused by the name of its service (%s)', async (_name, held, moved) => {
      if (held) node.set(SECRET, { index: NEW, variants: [NODE] });
      refused.add(`${moved ?? NEW} ${NODE}`);
      const refusal = await deploy(SECRET, moved);
      expect(refusal).toContain('(hook image of service web)');
      // Only an image that changed after the check is refused after the pull.
      if (moved) expect(refusal).toContain('blocked deploy');
      else expect(node.has(SECRET)).toBe(held);
      expect(`${refusal} ${logged()}`).not.toContain('decrypted-value');
    });

    it('leaves out the message of a scan that failed', async () => {
      node.set(SECRET, { index: NEW, variants: [NODE] });
      const scan = stubs.scan.getMockImplementation();
      stubs.scan.mockImplementation(async (ref: string, ...rest: unknown[]) => {
        if (ref === SECRET) throw new Error(`could not read ${ref}`);
        return scan?.(ref, ...rest);
      });
      const refusal = await deploy();
      expect(refusal).toContain('(hook image of service web)');
      expect(refusal).toContain('the message is left out');
      expect(`${refusal} ${logged()}`).not.toContain('decrypted-value');
    });

    it('keeps the name of an image the stack folder also names', async () => {
      refused.add(`${NEW} ${NODE}`);
      node.delete(X);
      expect(await deploy(X)).toContain(X);
      expect(logged()).not.toContain('hook image of service');
    });
  });
});
