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
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScanPolicy, VulnerabilityScan } from '../services/DatabaseService';

const state = vi.hoisted(() => ({ settings: {} as Record<string, string> }));
const stubs = vi.hoisted(() => ({
  scan: vi.fn(), printed: vi.fn(), platforms: vi.fn(), model: vi.fn(), held: vi.fn(), exists: vi.fn(),
  localPlatform: vi.fn(), tagTime: vi.fn(), resolve: vi.fn(),
}));

vi.mock('../services/TrivyService', () => ({
  default: { getInstance: () => ({ isTrivyAvailable: () => true, scanImagePreflight: stubs.scan }) },
}));
// The image list is read as it ships, from what `docker compose config --images` prints.
vi.mock('../services/ComposeService', async () => {
  const { ComposeService } = await vi.importActual<typeof import('../services/ComposeService')>('../services/ComposeService');
  const compose = Object.assign(Object.create(ComposeService.prototype), {
    nodeId: 1, resolveValidatedStackDir: () => '/nonexistent/web', captureCompose: stubs.printed, projectPlatforms: stubs.platforms,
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
  localImageExists: (_nodeId: number, ref: string, platform?: unknown) => stubs.exists(ref, platform),
  localImagePlatform: (_nodeId: number, ref: string) => stubs.localPlatform(ref),
  localImageLastTagTime: () => stubs.tagTime(),
  resolveCandidateImage: (_nodeId: number, ref: string, platform: unknown) => stubs.resolve(ref, platform),
}));

import { enforcePolicyForImageRefs, enforcePolicyPreDeploy, type PolicyEnforcementResult } from '../services/PolicyEnforcement';
import { evaluatedDeployCandidateVerification, PulledCandidateBlockedError, verifyPulledCandidates } from '../helpers/policyGate';

const NODE = 'linux/amd64';
const OTHER = 'linux/386';
const WEB = 'registry.example.com/web:1';
const X = 'registry.example.com/tool:1';
const OLD = `sha256:${'1'.repeat(64)}`;
const NEW = `sha256:${'2'.repeat(64)}`;
const BUILT = `sha256:${'3'.repeat(64)}`;
const WEB_INDEX = `sha256:${'4'.repeat(64)}`;
const POLICIES = ['', 'always', 'missing', 'if_not_present', 'never', 'build', 'daily'];

interface Image { index: string; variants: string[] }
interface Service { name: string; image: string; policy: string; platform?: string; build?: boolean; hook?: string }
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

const picked = (image: Image | undefined) => (image?.variants.includes(NODE) ? NODE : image?.variants[0]);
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
    node.set(ref, { index: published.index, variants: [...new Set([...kept, variant])] });
  },
  pulls(policy: string, ref: string, explicit: boolean, absent: boolean) {
    if (policy === 'never') return false;
    if (policy === '') return explicit || absent;
    if (policy === 'missing' || policy === 'if_not_present' || policy === 'build') return absent;
    return policy === 'always' || explicit || absent || intervalDue;
  },
  pullFor(selected: Service[], explicit: boolean, ignoreBuildable: boolean) {
    const absent = new Set([...services.map(({ image }) => image), ...services.flatMap(({ hook }) => hook ?? [])].filter(compose.absent));
    const scheduled = new Map<string, string | null | undefined>();
    for (const { image, policy, platform, build } of selected) {
      if (policy === 'build' || (build && ignoreBuildable) || scheduled.has(image)) continue;
      if (compose.pulls(policy, image, explicit, absent.has(image))) scheduled.set(image, platform ?? fallback);
    }
    for (const { hook, image, policy } of selected) {
      if (!hook || hook === image || scheduled.has(hook)) continue;
      if (compose.pulls(policy, hook, explicit, absent.has(hook))) scheduled.set(hook, fallback);
    }
    for (const [ref, platform] of scheduled) compose.pullImage(ref, platform);
  },
  build(selected: Service[]) {
    for (const { image, build, platform } of selected) if (build) node.set(image, { index: BUILT, variants: [platform ?? fallback ?? NODE] });
  },
  up(selected: Service[], pull: boolean) {
    if (pull) compose.pullFor(selected, false, false);
    for (const { image, platform, hook } of selected) {
      for (const [ref, variant] of [...(hook ? [[hook, null] as const] : []), [image, platform ?? fallback] as const]) {
        const held = node.get(ref);
        const runs = variant ?? picked(held);
        if (!held || !runs || !held.variants.includes(runs)) throw new Error(`no ${runs} of ${ref}`);
        started.push(contentOf(held, runs));
      }
    }
    for (const { image, policy, platform } of jobs) {
      const runs = platform ?? fallback ?? NODE;
      if (compose.pulls(policy, image, false, !node.get(image)?.variants.includes(runs))) compose.pullImage(image, runs);
      const held = node.get(image);
      if (!held?.variants.includes(runs)) throw new Error(`no ${runs} of ${image}`);
      started.push(contentOf(held, runs));
    }
  },
};

/** The commands of an operation, with the check it runs between its pulls and its `up`. */
async function execute(operation: Operation, gate: PolicyEnforcementResult | null, check: boolean): Promise<Outcome> {
  const options = { bypass: false, actor: 'u' };
  const web = services.filter(({ name }) => name === 'web');
  try {
    if (operation === 'deploy') {
      const boundary = evaluatedDeployCandidateVerification('web', 1, gate?.evaluatedCandidates, options, gate?.pullServices, gate?.noPullOnUp);
      if (boundary) {
        compose.pullFor(services.filter(({ name }) => boundary.pullServices.includes(name)), true, false);
        for (const { ref, platform } of boundary.pullRefs) compose.pullImage(ref, platform);
        if (check) await boundary.verifyPulled?.();
      }
      compose.up(services, !boundary);
    } else {
      const selected = operation === 'stack update' ? services : web;
      if (operation === 'stack update') compose.build(services);
      compose.pullFor(selected, true, operation === 'stack update');
      if (check) await verifyPulledCandidates('web', 1, gate?.evaluatedCandidates, options);
      compose.up(selected, false);
    }
    return 'started';
  } catch (error) {
    return error instanceof PulledCandidateBlockedError ? 'refused after the pull' : 'failed';
  }
}

function describeProject() {
  const specs = services.map(({ name, image, policy, platform, build, hook }) => ({
    name, declaredImage: image, hasBuild: build === true, pullPolicy: policy || null, platform: platform ?? null,
    expectedReplicas: 1, dependsOn: [], hasHealthcheck: false, ...(hook && hook !== image ? { hookImages: [hook] } : {}),
  }));
  stubs.model.mockResolvedValue({ renderable: true, services: specs, projectName: 'my-stack' });
  stubs.platforms.mockResolvedValue({
    services: services.map(({ name, image, platform, hook }) => ({ name, image, platform: platform ?? fallback, hooks: hook ? [hook] : [] })),
    jobs: jobs.map(({ image, platform }) => ({ image, platform: platform ?? fallback })),
    fallback,
  });
  stubs.printed.mockResolvedValue([...services.flatMap(({ image, hook }) => [image, ...(hook ? [hook] : [])]), ...jobs.map(({ image }) => image)].join('\n'));
  return specs;
}

/** Runs an operation through the gate, and returns its outcome with what it started. */
async function run(operation: Operation): Promise<{ outcome: Outcome; gate: PolicyEnforcementResult }> {
  const specs = describeProject();
  const options = { bypass: false, actor: 'u', imageSource: operation === 'deploy' ? 'compose' as const : 'registry' as const };
  const gate = operation === 'update of web'
    ? await enforcePolicyForImageRefs(
        'web', 1, [WEB, ...(services[0].hook ? [services[0].hook] : [])], options, undefined, false,
        { renderable: true, services: [specs[0]] },
      )
    : await enforcePolicyPreDeploy('web', 1, options);
  started = [];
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

  stubs.held.mockImplementation(async (ref: string) => {
    const image = node.get(ref);
    if (!image) return null;
    const pulled = image.index !== BUILT && (keepsVariants || registry.get(ref)?.index === image.index || image.index === OLD);
    return {
      id: keepsVariants ? image.index : contentOf(image, picked(image) ?? ''), platform: picked(image) ?? null,
      digests: pulled ? [image.index] : [], keepsVariant: keepsVariants,
    };
  });
  stubs.exists.mockImplementation(async (ref: string, platform?: { os: string; architecture: string } | null) =>
    (platform ? node.get(ref)?.variants.includes(`${platform.os}/${platform.architecture}`) ?? false : node.has(ref)));
  stubs.localPlatform.mockImplementation(async (ref: string) => picked(node.get(ref)) ?? null);
  stubs.tagTime.mockImplementation(async () => (intervalDue ? 0 : Date.now()));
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
      const readable = image?.variants.includes(variant ?? '') || registry.get(ref)?.index === image?.index;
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
  }
  expect(outcome).not.toBe('failed');
  return outcome;
}

describe.each([['keeps every variant', true], ['holds one variant', false]])('an image store that %s', (_store, keeps) => {
  beforeEach(() => { keepsVariants = keeps; });

  describe.each([
    ['the tag moved to a refused image', () => { refused.add(`${NEW} ${NODE}`); }],
    ['the tag moved away from a refused image', () => { refused.add(`${OLD} ${NODE}`); }],
    ['the tag moved and an interval is due', () => { refused.add(`${NEW} ${NODE}`); intervalDue = true; }],
    ['the tag did not move', () => { registry.set(X, { index: OLD, variants: [NODE, OTHER] }); }],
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
        const { outcome } = await run(operation);
        expect(outcome).not.toBe('started');
        expect(started.filter((content) => refused.has(content))).toEqual([]);
        return;
      }
      await expectDecision(operation);
    });
  });

  it.each(cells)('starts clean images in a $operation with web "$web" and api "$api"', async ({ operation, web, api }) => {
    services[0].policy = web;
    services[1].policy = api;
    expect(await expectDecision(operation)).toBe('started');
  });
});

/** Every variant the node can hold, with each image refused in turn: none starts, and no operation that starts only others is refused. */
describe.each([['keeps every variant', true], ['holds one variant', false]])('the variants on an image store that %s', (_store, keeps) => {
  const held = keeps ? [[], [NODE], [OTHER], [NODE, OTHER]] : [[], [NODE], [OTHER]];
  const variantCells = OPERATIONS.flatMap((operation) => ['', 'always', 'never'].flatMap((web) => ['', 'always', 'never'].map((api) => ({ operation, web, api }))));

  it.each(variantCells)('decide a $operation with web "$web" and api "$api"', async ({ operation, web, api }) => {
    const wrong: string[] = [];
    for (const projectPlatform of [null, OTHER]) for (const platform of [undefined, NODE, OTHER]) for (const variants of held) {
      for (const moved of [false, true]) for (const webHeld of [false, true]) for (const bad of [OLD, NEW].flatMap((index) => [NODE, OTHER].map((variant) => `${index} ${variant}`))) {
        keepsVariants = keeps;
        fallback = projectPlatform;
        services = [{ name: 'web', image: WEB, policy: web, hook: X }, { name: 'api', image: X, policy: api, platform }];
        node = new Map<string, Image>(webHeld ? [[WEB, { index: WEB_INDEX, variants: [fallback ?? NODE] }]] : []);
        if (variants.length > 0) node.set(X, { index: OLD, variants });
        registry.set(X, { index: moved ? NEW : OLD, variants: [NODE, OTHER] });
        refused = new Set([bad]);
        const before = new Map(node);
        const { outcome, gate } = await run(operation);
        const ran = started;
        if (ran.some((content) => refused.has(content)) || (outcome.startsWith('refused') && await startsClean(operation, gate, before))) {
          wrong.push(JSON.stringify({ projectPlatform, platform, variants, moved, webHeld, bad: bad.slice(7, 9) + bad.slice(-6), outcome }));
        }
      }
    }
    expect(wrong).toEqual([]);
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
      services = [{ name: 'web', image: WEB, policy: web, hook: X }];
      jobs = [{ image: X, policy: job, platform }];
      node = new Map([[WEB, { index: WEB_INDEX, variants: [fallback ?? NODE] }], ...(variants.length > 0 ? [[X, { index: OLD, variants }] as const] : [])]);
      registry.set(X, { index: moved ? NEW : OLD, variants: [NODE, OTHER] });
      refused = new Set([bad]);
      const before = new Map(node);
      const composeStarts = await execute(operation, null, false) === 'started';
      node = before;
      const { outcome } = await run(operation);
      if (started.some((content) => refused.has(content)) || (bad === 'none' && composeStarts && outcome !== 'started')) wrong.push(JSON.stringify({ projectPlatform, variants, moved, bad: bad.slice(7, 9) + bad.slice(-6), outcome }));
    }
    expect(wrong).toEqual([]);
  });
});

describe('single cases', () => {
  it.each([
    ['the deploy pulls the service of the hook only', NODE, 'refused before the pull'],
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
    services = [{ name: 'web', image: WEB, policy: 'never', hook: X }];
    registry.delete(X);
    expect((await run(operation)).outcome).toBe('started');
    refused.add(`${OLD} ${NODE}`);
    expect((await run(operation)).outcome).toBe('refused before the pull');
  });

  it.each(['deploy', 'stack update'] as const)('starts an image the hook brings for a service that never pulls it (%s)', async (operation) => {
    services[0].policy = 'always';
    services[1].policy = 'never';
    node.delete(X);
    expect((await run(operation)).outcome).toBe('started');
    node.delete(X);
    refused.add(`${NEW} ${NODE}`);
    expect((await run(operation)).outcome).toBe('refused before the pull');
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
});
