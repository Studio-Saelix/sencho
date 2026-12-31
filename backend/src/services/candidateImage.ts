/**
 * What image an operation will actually run.
 *
 * Every update path claimed a policy check but evaluated the image already on the
 * node: `trivy image <tag>` and the 24 hour digest cache both read the local
 * daemon first, so for a floating tag the gate proved the old image safe and the
 * pull then replaced it. This module answers the other question, "which image will
 * this operation install", before anything is pulled, tagged, or scanned.
 *
 * A candidate is identified by digest for a specific platform: the index digest
 * is what the tag currently resolves to, and the platform digest is the one
 * manifest this node would run. Scanning the platform child is what makes the
 * findings apply to this node rather than to an architecture it does not run.
 *
 * Reuse, not a second engine: resolution goes through the same registry client,
 * credentials, and platform reader the GitOps artifact resolver uses, and the
 * failure classes are that resolver's own vocabulary.
 */
import { classifyReferenceKind } from './imageReferenceKind';
import DockerController from './DockerController';
import { RegistryService } from './RegistryService';
import {
  configIdForLocalBuild, parseImageRef, resolveRegistryImageDigestForPlatform, selectLocalRepoDigests, type RegistryCredentials,
} from './registry-api';
import { mapRegistryFailure } from './gitops/registryFailure';
import { evidenceStateForFailureClass } from './securityEvidence';
import { readNodePlatform, type NodePlatform } from './gitops/effectiveArtifactContext';
import { canonicalNodePlatform, DEFAULT_ARCHITECTURE_VARIANT, imagePlatformLabel, toOciArchitecture } from './gitops/platformNames';
import type { ArtifactServiceFailureClass } from './gitops/json';
import { validateImageRef } from '../utils/image-ref';
import type { CapturedProject } from '../helpers/capturedProject';
import type { RollbackInvocationRecord } from '../types/rollbackGeneration';

/**
 * Which image an operation will run.
 *
 * `installed` is what the node holds now: a rollback, a restore, a digest pin, or
 * a deploy Compose will not pull. `registry` is an update that runs an explicit
 * `docker compose pull`; `compose` is a plain `up`. Both fetch only what each
 * service's own `pull_policy` (or a missing local image) makes them fetch, so
 * both use the same per-service decision.
 */
export type ImageSource = 'installed' | 'registry' | 'compose';

export type CandidateWhy = 'digest_pinned' | 'not_pulled' | 'build';

export type CandidateResolution =
  | { kind: 'installed'; ref: string; why: CandidateWhy }
  | {
      kind: 'candidate';
      ref: string;
      /** `repo@sha256:<platformDigest>`, the exact manifest to scan. */
      scanRef: string;
      /** The digest the tag resolves to on the registry (the index, for multi-arch). */
      indexDigest: string;
      platformDigest: string;
      platform: string;
      /** `exact` for a single manifest, `qualified` for one child of an index. */
      qualification: 'exact' | 'qualified';
    }
  | {
      kind: 'unresolved';
      ref: string;
      state: 'unavailable' | 'unknown' | 'unsupported' | 'failed';
      failureClass: ArtifactServiceFailureClass;
      reason: string;
    };

/** What Compose runs for a project, one entry per service. Null leaves the platform to the daemon. */
export interface ProjectPlatforms {
  services: Array<{
    name: string;
    image: string;
    platform: string | null;
    /** Set when the service names no image: `image` is then the name Compose gives the one it builds. */
    generated?: true;
    /** Set when `scale` or `deploy.replicas` is 0: an up starts no container of the service. */
    zeroReplicas?: true;
    /** The images its `pre_start` hooks run, its own `image` included when a hook names none. */
    hooks: string[];
  }>;
  /** Its jobs. `up` pulls the image of a scheduled one for the job itself, whatever the services declare. */
  jobs?: ProjectJob[];
  /**
   * The platform an image that belongs to no service is pulled for. A hook's
   * container does not run as it: Compose names no platform there, so Docker
   * starts the variant it picks from those the node holds.
   */
  fallback: string | null;
}

export interface ProjectJob {
  image: string;
  /** The platform a pull for it asks for: its own, or the default of the project. */
  platform: string | null;
  /** Whether the job names that platform itself. */
  ownPlatform: boolean;
  pullPolicy: string | null;
}

/** The images the `pre_start` hooks of a rendered service run. A hook without one runs `ownImage`. */
export function hookImages(preStart: unknown, ownImage: string): string[] {
  if (!Array.isArray(preStart)) return [];
  return [...new Set(preStart.map((hook: { image?: unknown } | null) =>
    (typeof hook?.image === 'string' && hook.image ? hook.image : ownImage)))];
}

/** A project to read the platforms of, when it is not the one in the stack folder. */
export type ProjectPlatformSource =
  /** A captured project, through the invocation it was captured with. */
  | { project: CapturedProject; invocation: RollbackInvocationRecord | null }
  /** The decrypted copy a deploy from Git runs. */
  | { overlayDir: string }
  /** A prepared `docker compose` invocation, without its action. */
  | { cwd: string; args: string[] };

/** Everything the resolver reads from the outside, injected so it stays testable. */
export interface CandidateDeps {
  readPlatform?: (nodeId: number) => Promise<NodePlatform | null>;
  getAuth?: (registry: string) => Promise<RegistryCredentials | null>;
  resolveDigest?: typeof resolveRegistryImageDigestForPlatform;
}

/**
 * Resolve the image a tag currently points at on the registry, for this node's
 * platform. Never pulls or tags anything: the installed tag is untouched until
 * the operation's own pull, so a refused candidate leaves the node exactly as it
 * was.
 */
export async function resolveCandidateImage(
  nodeId: number,
  ref: string,
  platform: NodePlatform | null,
  deps: CandidateDeps = {},
): Promise<CandidateResolution> {
  if (classifyReferenceKind(ref) === 'digest_pinned') {
    // The pinned digest is the candidate, so there is nothing to resolve and no
    // registry call to make.
    return { kind: 'installed', ref, why: 'digest_pinned' };
  }
  const parsed = parseImageRef(ref);
  if (!parsed) {
    return {
      kind: 'unresolved',
      ref,
      state: 'unsupported',
      failureClass: 'unsupported_registry',
      reason: 'The image reference could not be parsed, so the registry image could not be resolved',
    };
  }
  if (!platform) {
    return {
      kind: 'unresolved',
      ref,
      state: 'unknown',
      failureClass: 'platform_ambiguity',
      reason: 'This node did not report its platform, so the registry image for it could not be chosen',
    };
  }
  const auth = deps.getAuth ?? ((registry: string) => RegistryService.getInstance().getAuthForRegistry(registry));
  const resolveDigest = deps.resolveDigest ?? resolveRegistryImageDigestForPlatform;
  let credentials: RegistryCredentials | null;
  try {
    credentials = await auth(parsed.registry);
  } catch (err) {
    return {
      kind: 'unresolved',
      ref,
      state: 'unavailable',
      failureClass: 'credential_failure',
      reason: `Sencho could not read its registry credentials: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const remote = await resolveDigest(parsed.registry, parsed.repo, parsed.tag, platform, credentials);
  if (!remote.ok) {
    const failureClass = mapRegistryFailure(remote.reason);
    return {
      kind: 'unresolved',
      ref,
      // The shared vocabulary decides the evidence state, so a class the gate
      // treats as indeterminate here cannot read as merely unavailable there.
      state: evidenceStateForFailureClass(failureClass) as 'unavailable' | 'unknown' | 'unsupported' | 'failed',
      failureClass,
      reason: `The registry image could not be resolved: ${remote.reason}`,
    };
  }
  return {
    kind: 'candidate',
    ref,
    // Repository form, not the authored tag: a moving tag would resolve to the
    // index here, and an index is not a scannable image.
    scanRef: `${parsed.registry}/${parsed.repo}@${remote.platformDigest}`,
    indexDigest: remote.indexDigest,
    platformDigest: remote.platformDigest,
    // The resolver names the OS and architecture it matched; an explicit
    // variant belongs in the label the evidence and the block dialog show.
    platform: platform.variant ? `${remote.platformLabel}/${platform.variant}` : remote.platformLabel,
    qualification: remote.qualification,
  };
}

const DAEMON_LOOKUP_TIMEOUT_MS = 10_000;

/**
 * The digest a tag names on its registry, asked by the daemon that pulls it and
 * without a pull. Null when the daemon gets no answer or does not serve the call.
 */
export async function daemonTagDigest(nodeId: number, ref: string): Promise<string | null> {
  const parsed = validateImageRef(ref) ? parseImageRef(ref) : null;
  if (!parsed) return null;
  try {
    const credentials = await RegistryService.getInstance().getAuthForRegistry(parsed.registry);
    // The client's `distribution()` takes no abort signal, so the call is made directly.
    const { modem } = DockerController.getInstance(nodeId).getDocker();
    const answer = await new Promise<unknown>((resolve, reject) => {
      modem.dial({
        path: `/distribution/${ref}/json`,
        method: 'GET',
        statusCodes: { 200: true, 401: 'no access to the image', 403: 'not served', 500: 'server error' },
        abortSignal: AbortSignal.timeout(DAEMON_LOOKUP_TIMEOUT_MS),
        ...(credentials ? { authconfig: credentials } : {}),
      }, (error, data) => (error ? reject(error) : resolve(data)));
    });
    const digest = (answer as { Descriptor?: { digest?: unknown } } | null)?.Descriptor?.digest;
    return typeof digest === 'string' ? digest : null;
  } catch (error) {
    // The message can repeat an image name that comes from a decrypted file.
    console.warn('[Policy] The daemon could not say what a tag names (status %s)', (error as { statusCode?: number }).statusCode ?? 'none');
    return null;
  }
}

/** The platform this node runs, or null when its daemon did not answer. */
export async function nodePlatformFor(nodeId: number): Promise<NodePlatform | null> {
  return readNodePlatform(nodeId);
}

const PLATFORM_OS_NAMES: ReadonlySet<string> = new Set(['linux', 'windows', 'darwin', 'freebsd', 'wasi']);

const PLATFORM_ARCHITECTURES: ReadonlySet<string> = new Set([
  'amd64', '386', 'arm', 'arm64', 'loong64', 'mips', 'mipsle', 'mips64', 'mips64le', 'ppc64', 'ppc64le', 'riscv64', 's390x', 'wasm',
]);

/** Stands for a platform that must not be shown. No platform is written like this. */
export const HIDDEN_PLATFORM = '(hidden)';

/**
 * Whether every part of a platform is a name Sencho knows, so that showing it
 * says nothing else. A decrypted value can stand where a platform belongs.
 */
export function isKnownPlatform(value: string): boolean {
  const parts = value.trim().toLowerCase().split('/');
  if (PLATFORM_OS_NAMES.has(parts[0])) parts.shift();
  const [architecture, variant, ...rest] = parts;
  return rest.length === 0
    && (architecture === undefined || PLATFORM_ARCHITECTURES.has(toOciArchitecture(architecture)))
    && (variant === undefined || /^v?\d$/.test(variant));
}

/**
 * The platform Compose will run a service as.
 *
 * A service-level `platform` override wins over the node's own platform: Compose
 * resolves the registry index and pulls the child for the service platform, so
 * evaluating the node's child would prove a different image than the one that
 * runs. An absent or empty override falls back to the node platform. An override
 * this build cannot read is reported as invalid rather than silently falling
 * back, because the fallback is exactly the mismatch this exists to prevent.
 *
 * A third `variant` segment is kept rather than dropped: `linux/arm/v6` and
 * `linux/arm/v7` are different children of one index, and treating them as the
 * same platform would let the wrong local child read as installed.
 */
export function effectiveServicePlatform(
  raw: string | null | undefined,
  nodePlatform: NodePlatform | null,
): { ok: true; platform: NodePlatform | null } | { ok: false; reason: string } {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '') return { ok: true, platform: nodePlatform };
  if (value === HIDDEN_PLATFORM) return { ok: false, reason: 'the project names a platform Sencho does not know' };
  const parts = value.split('/').filter((part) => part !== '');
  if (parts.length === 0 || parts.length > 3) {
    return { ok: false, reason: `the service platform "${value}" is not a valid os/architecture label` };
  }
  // Compose accepts both `os[/arch[/variant]]` and a bare architecture. A lone
  // segment that names an operating system is the former with the node's
  // architecture, not an architecture called "linux".
  const [os, architecture, variant] = parts.length === 1
    ? (PLATFORM_OS_NAMES.has(parts[0].toLowerCase())
      ? [parts[0], nodePlatform?.architecture ?? '']
      : [nodePlatform?.os ?? 'linux', parts[0]])
    : [parts[0], parts[1], parts[2]];
  if (!os || !architecture) {
    return { ok: false, reason: `the service platform "${value}" has no operating system or architecture` };
  }
  const platform = canonicalNodePlatform({ os, architecture, ...(variant ? { variant: variant.replace(/^(?=\d$)/, 'v') } : {}) });
  if (!platform.os || !platform.architecture) {
    return { ok: false, reason: `the service platform "${value}" has no operating system or architecture` };
  }
  return { ok: true, platform };
}

/**
 * Whether the node already holds this reference for `platform`, so `compose up`
 * will not pull it.
 *
 * The ref alone is not enough: a multi-arch ref can be present as another
 * platform's child, and Compose still fetches the child the service asks for.
 * Comparing the local image's own OS, architecture and variant is what makes a
 * present foreign child count as absent. A bare architecture that has variants
 * is compared against the default variant Compose selects (`arm` is v7, `arm64`
 * is v8, `amd64` is v1). An image whose platform the daemon did not report
 * counts as absent too, the fail-closed reading, because the gate cannot prove
 * it is the child Compose will run. With no platform argument the older
 * ref-level question is answered: whether any local copy exists.
 */
export async function localImageExists(
  nodeId: number,
  ref: string,
  platform: NodePlatform | null = null,
): Promise<boolean> {
  try {
    const info = await DockerController.getInstance(nodeId).getDocker().getImage(ref).inspect() as {
      Os?: string;
      Architecture?: string;
      Variant?: string;
    };
    if (!platform) return true;
    const local = canonicalNodePlatform({
      os: typeof info.Os === 'string' ? info.Os : '',
      architecture: typeof info.Architecture === 'string' ? info.Architecture : '',
      variant: typeof info.Variant === 'string' ? info.Variant : '',
    });
    if (!local.os || !local.architecture) return false;
    if (local.os !== platform.os || local.architecture !== platform.architecture) return false;
    const requestedVariant = platform.variant ?? DEFAULT_ARCHITECTURE_VARIANT[platform.architecture];
    if (local.variant) {
      // A bare architecture asks for Compose's default variant; an explicit one
      // asks for exactly that child.
      return requestedVariant === undefined || local.variant === requestedVariant;
    }
    // A local image that reports no variant cannot prove it is the child an
    // explicit variant asks for. A bare architecture is the default child.
    return platform.variant === undefined;
  } catch {
    return false;
  }
}

/** What the daemon reports about an image it holds. */
export interface LocalImage {
  Id?: string;
  RepoDigests?: string[];
  Os?: string;
  Architecture?: string;
  Variant?: string;
  Descriptor?: { mediaType?: string };
}

const INDEX_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
]);

/**
 * Whether one ID can stand for several platform variants. A classic store's ID
 * names one image config. A multi-platform store's names whatever was pulled:
 * an index, whose digest is then the ID itself.
 */
export function coversSeveralPlatforms(image: LocalImage): boolean {
  if (image.Descriptor?.mediaType) return INDEX_MEDIA_TYPES.has(image.Descriptor.mediaType);
  return (image.RepoDigests ?? []).some((digest) => digest.endsWith(`@${image.Id}`));
}

/** What a node holds under a reference. */
export interface HeldImage {
  id: string | null;
  /** The variant Docker starts when no platform is named. */
  platform: string | null;
  /** The registry digests of the image. */
  digests: string[];
  /** The node can hold other variants of the image too. */
  severalVariants: boolean;
}

/**
 * What the node holds under `ref`; null when it holds none. A daemon that does
 * not answer leaves all of it empty, which proves nothing.
 */
export async function heldImage(nodeId: number, ref: string): Promise<HeldImage | null> {
  try {
    const info = await DockerController.getInstance(nodeId).getDocker().getImage(ref).inspect();
    const parsed = parseImageRef(ref);
    return {
      id: info.Id ?? null,
      platform: imagePlatformLabel(info),
      digests: parsed ? selectLocalRepoDigests(info.RepoDigests ?? [], parsed, configIdForLocalBuild(info)) : [],
      severalVariants: coversSeveralPlatforms(info),
    };
  } catch (error) {
    return (error as { statusCode?: number }).statusCode === 404 ? null : { id: null, platform: null, digests: [], severalVariants: true };
  }
}

/** Where a platform stands among those one processor family runs: a higher one also runs the images of the lower ones. */
function platformRank(platform: string): { family: string; rank: number } {
  const [os, architecture, variant] = platform.split('/');
  const level = Number(variant?.replace(/^v/, '')) || null;
  switch (architecture) {
    case '386': return { family: `${os}/x86`, rank: 0 };
    case 'amd64': return { family: `${os}/x86`, rank: level ?? 1 };
    case 'arm': return { family: `${os}/arm`, rank: level ?? 7 };
    case 'arm64': return { family: `${os}/arm`, rank: level ?? 8 };
    default: return { family: platform, rank: 0 };
  }
}

/**
 * The variant Docker starts from `held` for `platform`. A store that holds one
 * variant per tag can have a lower one there, such as 386 for amd64 or arm/v6
 * for arm/v7, which Docker also starts. The variant asked for is returned otherwise.
 */
export function startedVariant(held: HeldImage | null, platform: string): string {
  if (!held?.platform || held.severalVariants) return platform;
  const [asked, there] = [platformRank(platform), platformRank(held.platform)];
  return asked.family === there.family && there.rank < asked.rank ? held.platform : platform;
}

interface LocalManifest {
  Kind?: string;
  Available?: boolean;
  ImageData?: { Platform?: { os?: string; architecture?: string; variant?: string } };
}

/** The variants of an index this node really holds, or null when the daemon cannot list them. */
export async function heldVariants(nodeId: number, imageId: string): Promise<string[] | null> {
  try {
    // The client's `inspect()` drops query options, so the call is made directly.
    const { modem } = DockerController.getInstance(nodeId).getDocker();
    const detail = await new Promise<unknown>((resolve, reject) => {
      modem.dial({
        path: `/images/${imageId}/json?`,
        method: 'GET',
        options: { manifests: true },
        statusCodes: { 200: true, 404: 'no such image', 500: 'server error' },
      }, (error, data) => (error ? reject(error) : resolve(data)));
    });
    const manifests = (detail as { Manifests?: LocalManifest[] } | null)?.Manifests;
    if (!Array.isArray(manifests)) return null;
    const labels: string[] = [];
    for (const manifest of manifests) {
      if (manifest.Kind !== 'image' || manifest.Available !== true) continue;
      const platform = manifest.ImageData?.Platform;
      const label = imagePlatformLabel({
        Os: platform?.os, Architecture: platform?.architecture, Variant: platform?.variant,
      });
      if (!label) return null;
      labels.push(label);
    }
    return labels.sort();
  } catch {
    // An older daemon has no such list; the caller then proves the variant another way.
    return null;
  }
}

/** Whether the node holds the variant `platform` of an image; null when the daemon does not say. */
export async function holdsVariant(nodeId: number, held: HeldImage | null, platform: string | null): Promise<boolean | null> {
  if (!held) return false;
  const listed = held.id ? await heldVariants(nodeId, held.id) : null;
  if (listed) return platform !== null && listed.includes(platform);
  if (held.platform !== null && held.platform === platform) return true;
  return held.severalVariants || held.platform === null ? null : false;
}

/**
 * The platform of the image the node holds for `ref`, in the scanner's
 * cache-key vocabulary, or null when the image is absent or the daemon did not
 * report a platform.
 *
 * This is the child an implicit service (one with no `platform:` override)
 * runs: Compose starts whatever child the daemon holds. A non-pulling group
 * that also names a platform uses this to decide whether the named and
 * implicit entries are the same child, so the gate plans and reports it once.
 */
export async function localImagePlatform(nodeId: number, ref: string): Promise<string | null> {
  try {
    const info = await DockerController.getInstance(nodeId).getDocker().getImage(ref).inspect() as {
      Os?: string;
      Architecture?: string;
      Variant?: string;
    };
    return imagePlatformLabel(info);
  } catch {
    return null;
  }
}

/**
 * When Docker last tagged this reference locally, in epoch ms, or null when the
 * image is absent or the daemon did not report it. Compose's interval policies
 * compare this against `now` to decide whether `up` refreshes the image, so the
 * gate uses the same fact rather than assuming every interval is due.
 */
export async function localImageLastTagTime(nodeId: number, ref: string): Promise<number | null> {
  try {
    const info = await DockerController.getInstance(nodeId).getDocker().getImage(ref).inspect() as {
      Metadata?: { LastTagTime?: string };
    };
    const raw = info.Metadata?.LastTagTime;
    if (typeof raw !== 'string') return null;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Compose pull policies that fetch on every `up` or `pull`. `missing` and
 * `build` are excluded: `missing` pulls only when the image is absent (checked
 * separately) and `build` builds from a Dockerfile, so neither turns an
 * already-present image into a candidate.
 *
 * Duration policies are matched by prefix rather than enumerated: Compose accepts
 * `every_<number><unit>` for any unit it understands, and an unrecognised policy
 * is treated as pulling. Reading an unknown policy as "will not pull" would let a
 * Compose version that fetches slip past the gate.
 */
const PULLING_POLICIES: ReadonlySet<string> = new Set(['always', 'refresh', 'daily', 'weekly']);

/**
 * Whether a Compose policy can fetch a present image. Interval policies are
 * included; a caller that needs the exact `up` decision must also compare
 * `pullPolicyRefreshDue` against the local last tag time.
 */
export function pullPolicyPullsOnUp(pullPolicy: string | null | undefined): boolean {
  if (typeof pullPolicy !== 'string') return false;
  const value = pullPolicy.trim().toLowerCase();
  if (value === '') return false;
  if (PULLING_POLICIES.has(value)) return true;
  if (value.startsWith('every_')) return value.length > 'every_'.length;
  // `never`, `missing` and `build` are the three that do not fetch a present
  // image; anything else is unknown, and unknown is treated as pulling.
  return value !== 'never' && value !== 'missing' && value !== 'build';
}

/**
 * Whether Compose skips this service even when the image is absent. `pull` and
 * `up` honour `never`, so a missing image under it fails the operation instead
 * of fetching one the gate would have to treat as a candidate.
 */
export function pullPolicyNever(pullPolicy: string | null | undefined): boolean {
  return typeof pullPolicy === 'string' && pullPolicy.trim().toLowerCase() === 'never';
}

/** Normalised policy text, empty when the service declares none. */
export function normalizedPullPolicy(pullPolicy: string | null | undefined): string {
  return typeof pullPolicy === 'string' ? pullPolicy.trim().toLowerCase() : '';
}

/**
 * How long an interval policy waits before `up` refreshes the image, in ms.
 * Null means this is not an interval policy (or is an `every_` value this build
 * cannot parse, which callers treat as due: an unknown interval must not let a
 * stale image through).
 */
export function pullPolicyRefreshAfterMs(pullPolicy: string | null | undefined): number | null {
  const value = normalizedPullPolicy(pullPolicy);
  if (value === 'refresh') return 0;
  if (value === 'daily') return 24 * 60 * 60 * 1000;
  if (value === 'weekly') return 7 * 24 * 60 * 60 * 1000;
  if (!value.startsWith('every_')) return null;
  const body = value.slice('every_'.length);
  if (body === '') return null;
  const units: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
    w: 7 * 24 * 60 * 60 * 1000,
  };
  let total = 0;
  let consumed = 0;
  const part = /(\d+(?:\.\d+)?)(ms|s|m|h|d|w)/g;
  for (let match = part.exec(body); match !== null; match = part.exec(body)) {
    if (match.index !== consumed) return null;
    total += Number(match[1]) * units[match[2]];
    consumed = match.index + match[0].length;
  }
  return consumed === body.length && total > 0 ? total : null;
}

/**
 * Whether an interval policy is due to refresh at `now`. A missing or
 * unreadable tag time is due, matching Compose's zero LastTagTime. An interval
 * value this build cannot parse is also due, the fail-closed reading.
 */
export function pullPolicyRefreshDue(
  pullPolicy: string | null | undefined,
  lastTagTimeMs: number | null,
  now = Date.now(),
): boolean {
  const interval = pullPolicyRefreshAfterMs(pullPolicy);
  if (interval === null) return true;
  if (lastTagTimeMs === null) return true;
  return now >= lastTagTimeMs + interval;
}

/**
 * Whether a reference names the floating `latest` tag. Compose's explicit
 * `pull` refreshes a present `latest` even under `pull_policy: missing`, because
 * the tag is expected to move.
 */
export function isLatestImageTag(ref: string): boolean {
  const parsed = parseImageRef(ref);
  return parsed !== null && parsed.tag === 'latest';
}
