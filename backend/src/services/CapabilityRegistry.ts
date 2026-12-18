import axios from 'axios';
import path from 'path';
import fs from 'fs';
import semver from 'semver';
import { SENCHO_VERSION } from '../generated/version';
import { isDebugEnabled } from '../utils/debug';
import { getErrorMessage } from '../utils/errors';
import type { ImagePinKind } from '../helpers/selfUpdateCompose';
import { parseSelfUpdateUnavailableCode, type SelfUpdateUnavailableCode } from '../helpers/selfUpdateEligibility';
import { assertSafeOutboundUrl, safeAxiosTransport } from '../utils/outboundTarget';
import { redactBridgeSecret } from '../utils/safeLog';

const IMAGE_PIN_KINDS: readonly ImagePinKind[] = ['floating', 'semver', 'digest', 'unknown'];

/** Coerce an untrusted /api/meta value to a known pin kind, or null. */
function parseImagePinKind(value: unknown): ImagePinKind | null {
  return typeof value === 'string' && (IMAGE_PIN_KINDS as readonly string[]).includes(value)
    ? (value as ImagePinKind)
    : null;
}

/**
 * Static registry of capabilities supported by THIS Sencho instance.
 * Append-only: when a new feature ships, add its capability string here.
 * The frontend uses these flags (not semver comparisons) to gate features
 * on nodes that may be running older versions.
 */
export const CAPABILITIES = [
  'stacks',
  'containers',
  'resources',
  'templates',
  'global-logs',
  'system-stats',
  'fleet',
  'auto-updates',
  'labels',
  'webhooks',
  'network-topology',
  'notifications',
  'notification-routing',
  'notification-suppression',
  'notification-suppression-schedule',
  'notification-suppression-replica-retraction',
  'host-console',
  'host-console-community',
  'container-exec',
  'audit-log',
  'scheduled-ops',
  'sso',
  'authentication-mode',
  'api-tokens',
  'users',
  'registries',
  'self-update',
  'endpoint-provider-replace',
  'endpoint-provider-only',
  'vulnerability-scanning',
  'compose-doctor',
  'update-guard',
  'compose-networking',
  'env-inventory',
  'container-label-inventory',
  'sencho-labels-v1',
  'sencho-label-policy-v1',
  'sencho-label-detection-v1',
  'sencho-checked-candidate-digest-v1',
  'project-env-files',
  'compose-storage',
  'cross-node-rbac',
  'stack-down-remove-volumes',
  'stack-delete-prune-volumes',
  'guided-external-network-preflight',
  'service-scoped-update',
  'service-scoped-stack-alert',
  'scoped-stack-auth-evidence',
  // A node that narrows an API token used as its credential by the actor role
  // relayed with a request. A node without it acts on the token's own reach.
  'api-token-actor-role',
  // A node that authorizes from a hub's bound evidence for a role assigned on
  // it. A hub refuses a request that depends on such a role to a node without it.
  'node-scope-auth-evidence',
  'remote-registry-credentials',
  'remote-registry-exact-ref-proof-v1',
  'remote-registry-sealed-envelope-v1',
  'remote-image-inspect-v1',
  'remote-image-stack-refusal-v1',
  'remote-auto-update-checked-v1',
  'gitops-source-controller',
  'fleet-readiness-v1',
  'blueprint-digest-pins-v1',
  // A node whose `/api/blueprints/apply-local` writes the environment files a
  // Git-managed rollout sends and echoes them back. A node without it ignores
  // the field, which is the silent drop the hub refuses to risk.
  'blueprint-env-inputs-v1',
  // A node that holds its own keys for a Blueprint stack, answers the key
  // readiness probe, and decrypts a rollout's SOPS .env with them.
  'blueprint-sops-target-v1',
  // A node that answers a drift repair's environment file presence check and
  // refuses, under its stack lease, a repair whose delivered files are gone.
  'blueprint-repair-env-check-v1',
  'health-gate-observation-v1',
  'candidate-image-gate-v1',
  // Advertised only by a build whose recovery engine can create and restore
  // volume points. A node without it is an older build, and the hub reads that
  // as `update_required` rather than as "this feature does not exist".
  'volume-protection-v1',
  'host-usage-unknown-v1',
  'agent-observation-v1',
  // A node that answers the read-only Docker socket inventory. A hub must treat
  // an older remote as "this node cannot report its socket access", not as a
  // clean inventory with nothing to show.
  'socket-inventory-v1',
  // A node that accepts a sealed long-lived secret from its hub and keeps it in
  // a labelled volume no Sencho reader opens. An older node is unsupported, and
  // the hub refuses to send rather than falling back to plaintext.
  'sealed-secret-delivery-v1',
  // A node that re-reads its own Compose image pin on request, so a hub's Recheck
  // can refresh the pin /api/meta reports without waiting for a restart. An older
  // node lacks it, and a pin only its helper container can read stays as it was
  // read until that node restarts or re-reads it itself.
  'image-pin-refresh-v1',
  // A node whose node-local administration routes require a genuine signed-in
  // user session. A hub forwards its own machine credential, so it refuses
  // those routes to a node that does not advertise this flag.
  'operator-sessions-v1',
  // A node that verifies hub-delegated operator assertions from a pinned
  // Ed25519 key. A hub refuses to mint for a node without it, so that node keeps
  // its own version's restriction instead of acting on a forwarded role header.
  'operator-assertion-v1',
  // A node that can parse the version 2 operator assertion claim set (v1 plus
  // `cred` and `token_id`) and verify a hub-delegated token on the session-gated
  // administrative routes. A hub never mints version 2 to a node without it.
  'operator-assertion-v2',
  // A node whose `POST /api/operator-trust/retirements` route accepts signed
  // retirement proofs for pinned hub keys over its node credential. Advertised
  // only because the route is installed with it.
  'operator-key-retirement-v1',
] as const;

/**
 * Advertised by instances that enforce the proxied actor's role (instead of
 * treating every node-to-node request as admin) and honor the exact-stack
 * allowlist on stop-by-label. The control instance refuses to forward a
 * non-admin's request, or a confirmed stop, to a remote lacking this flag so a
 * mixed-version fleet cannot escalate or over-stop on an un-upgraded node.
 */
export const CROSS_NODE_RBAC_CAPABILITY = 'cross-node-rbac';

export type Capability = (typeof CAPABILITIES)[number];

/**
 * Advertised by a node whose node-local administration routes require a genuine
 * signed-in user session (`requireUserSession`): settings writes, users,
 * maintenance mutations, diagnostics and environment. A hub must not forward
 * those routes to a node that lacks this flag, because the hop carries a
 * machine credential and the older node would accept the relayed admin role.
 */
export const OPERATOR_SESSIONS_CAPABILITY = 'operator-sessions-v1' as const satisfies Capability;

/**
 * Advertised by a node that answers `POST /api/system/image-pin-refresh`. The hub
 * sends that request on a Fleet Recheck only to nodes that advertise this; an
 * older node is left alone instead of being sent a path it does not serve.
 */
export const IMAGE_PIN_REFRESH_CAPABILITY = 'image-pin-refresh-v1' as const satisfies Capability;

/**
 * Read-only observation projections for AI clients (`/api/stacks/platform/
 * observation` and the per-stack observation routes; the fleet observation
 * routes are hub-served and never reach a remote). A remote without it is
 * refused with `capability_unavailable` by the hub proxy rather than a
 * path-shaped 404, so the client can say "upgrade this node".
 */
export const AGENT_OBSERVATION_CAPABILITY = 'agent-observation-v1' as const satisfies Capability;

/** Legacy Host Console advertisement (Admiral hubs still accept this on remotes). */
export const HOST_CONSOLE_CAPABILITY = 'host-console' as const satisfies Capability;

/** Host Console works without a paid license on this node. */
export const HOST_CONSOLE_COMMUNITY_CAPABILITY = 'host-console-community' as const satisfies Capability;

/** Remotes that evaluate weekly maintenance windows on mute/suppression replicas. */
export const NOTIFICATION_SUPPRESSION_SCHEDULE_CAPABILITY =
  'notification-suppression-schedule' as const satisfies Capability;

/**
 * Remotes that accept hub-authored `{ kind, source_updated_at }` on replica DELETE
 * and persist versioned tombstones. Without this, hubs must not send recoverable
 * soft-cleanup DELETEs (pre-tombstone remotes would bare-delete with no guard).
 */
export const NOTIFICATION_SUPPRESSION_REPLICA_RETRACTION_CAPABILITY =
  'notification-suppression-replica-retraction' as const satisfies Capability;

/** Capability for optional `?removeVolumes=true` on POST /stacks/:name/down. */
export const STACK_DOWN_REMOVE_VOLUMES_CAPABILITY = 'stack-down-remove-volumes' as const satisfies Capability;

/** Capability for honoring `?pruneVolumes` on DELETE /stacks/:name. Nodes without this
 *  capability always destroy volumes on delete (pre-existing behavior); nodes with it
 *  honor the operator's checkbox choice. */
export const STACK_DELETE_PRUNE_VOLUMES_CAPABILITY = 'stack-delete-prune-volumes' as const satisfies Capability;

/** Capability for the nested per-service update/restore routes and the `effective-services` model they read. */
export const SERVICE_SCOPED_UPDATE_CAPABILITY = 'service-scoped-update' as const satisfies Capability;

/**
 * The node evaluates the image an update would pull (resolved by digest for its
 * own platform) instead of the image it already holds. A hub-driven unattended
 * update to a node without this capability is decided by the Candidate not
 * evaluated rule, because that node cannot see the candidate at all.
 */
export const CANDIDATE_IMAGE_GATE_CAPABILITY = 'candidate-image-gate-v1' as const satisfies Capability;

/** Capability for nullable `service_name` on stack alert rules and per-service cooldown evaluation. */
export const SERVICE_SCOPED_STACK_ALERT_CAPABILITY =
  'service-scoped-stack-alert' as const satisfies Capability;

/**
 * Remotes that consume hub-bound scoped stack auth evidence headers
 * (`x-sencho-scoped-stack-name` / `x-sencho-scoped-stack-actions`) under
 * machine auth. Hubs fail closed when scoped elevation is needed and the
 * remote lacks this flag.
 */
export const SCOPED_STACK_AUTH_EVIDENCE_CAPABILITY =
  'scoped-stack-auth-evidence' as const satisfies Capability;

/**
 * Remotes that narrow an API token node credential by the relayed actor role.
 * A hub whose credential for a node is such a token relays a non-admin only to
 * a node that advertises this.
 */
export const API_TOKEN_ACTOR_ROLE_CAPABILITY = 'api-token-actor-role' as const satisfies Capability;

/**
 * Remotes that authorize from hub-bound node evidence
 * (`x-sencho-scoped-node-actions`) under machine auth.
 */
export const NODE_SCOPE_AUTH_EVIDENCE_CAPABILITY = 'node-scope-auth-evidence' as const satisfies Capability;

/** Remotes that accept hub-delivered registry credentials for Compose operations. */
export const REMOTE_REGISTRY_CREDENTIALS_CAPABILITY =
  'remote-registry-credentials' as const satisfies Capability;

/**
 * Remotes that participate in the exact-ref registry delivery contract
 * (`contractVersion: 1`): the target reports the exact pull references the
 * project uses and the hosts it already covers with its own credentials, the
 * hub probes the uncovered hosts and delivers credentials only for the
 * challenged ones it can cover, and the attestation carries a hash of the
 * exact reference list. When the target also advertises a sealing public key
 * (and the hub pins it), the hub delivers a sealed envelope over any transport.
 * Otherwise the hub still refuses plaintext delivery over a non-confidential
 * transport (409). Absent this flag, the hub never augments and never refuses
 * (legacy silent passthrough).
 */
export const REMOTE_REGISTRY_EXACT_REF_PROOF_V1_CAPABILITY =
  'remote-registry-exact-ref-proof-v1' as const satisfies Capability;

/**
 * Remotes that advertise an X25519 sealing public key on discover and can open
 * sealedAuths envelopes. Operational sealed delivery is gated by a valid
 * sealingKey on the discover response; this capability is the /api/meta flag
 * for fleet visibility and mixed-version diagnostics.
 */
export const REMOTE_REGISTRY_SEALED_ENVELOPE_V1_CAPABILITY =
  'remote-registry-sealed-envelope-v1' as const satisfies Capability;

/** Direct GitOps source-controller routes and source-policy representation. Not Blueprint source evaluation. */
export const GITOPS_SOURCE_CONTROLLER_CAPABILITY =
  'gitops-source-controller' as const satisfies Capability;

/**
 * Per-node readiness evidence and the live per-stack readiness rollup. These
 * are the node-local half of fleet readiness, and the flag says a node serves
 * them.
 *
 * The hub does not gate on it. It reads the answer instead: a node without the
 * routes replies 404, which reports the route as actually absent rather than
 * reporting a cached flag that can be stale across an upgrade. The flag is
 * advertised for consumers that read it from `/api/meta`, and the discovery
 * surface it feeds.
 */
export const FLEET_READINESS_V1_CAPABILITY = 'fleet-readiness-v1' as const satisfies Capability;

/**
 * A node that serves `GET /api/stacks/:stackName/health-observation`: the
 * runtime facts a hub-driven health gate reads for a rollout target on it.
 *
 * The gate runs on the instance that owns the rollout, so for a target on
 * another node it cannot read that node's Docker. A node advertising this key
 * answers for its own containers, which is what lets a rollout to it be
 * health-gated.
 *
 * A hub probes this key before sending a non-observe policy to a remote target
 * and refuses, before any deploy, when the target does not advertise it.
 * `gitops-health-rollout-policy` was the placeholder for this switch and is
 * deliberately never advertised by any build: a hub old enough to probe that
 * key would run its own hub-local gate against the remote node, which can only
 * end unknown, so only a hub that speaks this protocol may see it as supported.
 */
export const HEALTH_GATE_OBSERVATION_CAPABILITY =
  'health-gate-observation-v1' as const satisfies Capability;

/**
 * A node whose `/api/system/stats` and fleet row can report CPU and memory
 * usage as `null` (a nested container with no trusted cgroup reading) and
 * whose UI renders that as unknown.
 *
 * A hub that advertises this capability sends the request header below on a
 * read only when that read's end caller can render unknown usage: a browser
 * session always can, and an API token or upstream hub must send the header
 * itself. A remote that sees the header answers with `null`; a caller that does
 * not advertise it gets the pre-nested-support numeric shape instead of a null
 * that would render as `NaN%` and a Critical fleet card. The flag is also
 * advertised on `/api/meta` for mixed-version diagnostics.
 */
export const HOST_USAGE_UNKNOWN_CAPABILITY = 'host-usage-unknown-v1' as const satisfies Capability;

/** Request header a hub sets when it advertises `host-usage-unknown-v1`. */
export const HOST_USAGE_UNKNOWN_HEADER = 'x-sencho-host-usage-unknown';

/** Header value a capable hub sends. Any other value means "cannot render unknown". */
export const HOST_USAGE_UNKNOWN_HEADER_VALUE = '1';

/**
 * Leaves whose `/api/blueprints/apply-local` honors `digestPins` (deploys each
 * service at the pinned digest with `--pull never` instead of its authored
 * tag). A leaf without this flag ignores the field and redeploys by tag, so the
 * hub refuses to send a digest-pinned apply to one rather than let a repair
 * silently lose its pin.
 */
export const BLUEPRINT_DIGEST_PINS_V1_CAPABILITY =
  'blueprint-digest-pins-v1' as const satisfies Capability;

/**
 * Leaves whose `/api/blueprints/apply-local` accepts `envInputs`, writes the
 * delivered environment files, and echoes what it wrote, removed and kept.
 */
export const BLUEPRINT_ENV_INPUTS_V1_CAPABILITY =
  'blueprint-env-inputs-v1' as const satisfies Capability;

/**
 * Leaves that hold their own age keys for a Blueprint stack
 * (`/api/stacks/:stackName/blueprint-target-keys`), answer
 * `/api/blueprints/sops-readiness`, and decrypt a rollout's age-encrypted
 * environment files on `apply-local`.
 */
export const BLUEPRINT_SOPS_TARGET_V1_CAPABILITY =
  'blueprint-sops-target-v1' as const satisfies Capability;

/**
 * Leaves that answer `/api/blueprints/env-inputs-presence` and honor
 * `requireEnvInputs` on `apply-local`, refusing a repair under the stack lease
 * when a delivered environment file is missing.
 */
export const BLUEPRINT_REPAIR_ENV_CHECK_V1_CAPABILITY =
  'blueprint-repair-env-check-v1' as const satisfies Capability;

/** Sealed long-lived secret delivery to one node (`/api/sealed-secrets/*`). */
export const SEALED_SECRET_DELIVERY_V1_CAPABILITY =
  'sealed-secret-delivery-v1' as const satisfies Capability;

/** Contract version the hub and target negotiate for exact-ref proof. */
export const REMOTE_REGISTRY_EXACT_REF_CONTRACT_VERSION = 1;

/** Returns true when the string is a usable semver version. */
export function isValidVersion(v: string | null | undefined): v is string {
  return !!v && v !== 'unknown' && v !== '0.0.0-dev' && !!semver.valid(v);
}

// Resolved once per process at import time, then cached.
function resolveVersion(): string | null {
  // Primary: walk up to find the root package.json (always authoritative).
  // The generated SENCHO_VERSION constant can be stale when a branch falls
  // behind a release-please version bump, so we prefer the live value.
  let dir = __dirname;
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(dir, 'package.json');
    try {
      const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (pkg.name === 'sencho') return pkg.version;
    } catch { /* not found, keep walking */ }
    dir = path.dirname(dir);
  }
  // Fallback: build-time constant (may be stale in dev, but correct in Docker)
  if (SENCHO_VERSION !== '0.0.0-dev') return SENCHO_VERSION;
  console.warn('[CapabilityRegistry] Could not resolve Sencho version from any source');
  return null;
}

const cachedVersion = resolveVersion();

export function getSenchoVersion(): string | null {
  return cachedVersion;
}

export interface RemoteMeta {
  version: string | null;
  capabilities: string[];
  startedAt: number | null;
  /** Error message from a failed self-update attempt on the remote node. */
  updateError: string | null;
  /** True when the /api/meta request succeeded (node is reachable). */
  online: boolean;
  /**
   * How the remote pins its Sencho image, when it advertises it. Null for an
   * older remote that predates this field or one that could not classify its
   * pin. The hub uses only this safe subset (no full image ref) for remote rows.
   */
  imagePinKind: ImagePinKind | null;
  /** True when the remote reports its update is blocked (digest/unknown pin). */
  updateBlocked: boolean;
  /**
   * Coarse image channel from the remote public meta. Null when the remote is
   * older than this field or offline. Safe to expose (no private repository path).
   */
  imageChannel: 'community' | 'hardened' | 'unknown' | null;
  /**
   * Bounded reason the remote cannot recreate its own Compose configuration.
   * Null/absent when the remote advertises `self-update`, is offline, predates
   * the field, or sent a value outside the enum.
   */
  selfUpdateUnavailable?: SelfUpdateUnavailableCode | null;
  /** True while the remote is still verifying a Docker endpoint replacement it ran during an update. */
  endpointProviderPending?: boolean;
  /**
   * When the remote last verified a Docker endpoint replacement. A provider-only
   * Reapply leaves the process running, so this is what changes on success.
   */
  endpointProviderCompletedAt?: number | null;
  /**
   * The node's own per-installation identity, returned by `/api/meta` so a hub
   * can bind it at registration. Opaque and not a credential: an assertion's
   * audience is public to anyone who can read the node's meta, and the
   * signature is what authorizes. Absent on a node without the feature.
   */
  operatorInstallationId?: string | null;
}

export type RemoteMetaTransportFailure =
  | 'timeout'
  | 'disconnect'
  | 'refused'
  | 'other';

/**
 * Raw outcome of a remote /api/meta probe, BEFORE normalization. Carries the
 * reason a probe did not yield meta so capability checks can distinguish a
 * reachable remote that does not advertise a flag from one that is simply
 * unreachable. `no_target` is produced by the node-scoped probe when no proxy
 * target exists; the transport-level fetch (which always has a base URL) never
 * returns it.
 */
export type RemoteMetaProbe =
  | { kind: 'ok'; meta: RemoteMeta }
  | { kind: 'no_target' }
  | { kind: 'transport_failure'; detail: RemoteMetaTransportFailure }
  | { kind: 'http_failure'; status: number }
  | { kind: 'malformed' };

// Runtime capability overrides; services call disableCapability() during init.
const disabledCapabilities = new Set<Capability>();

export function disableCapability(c: Capability): void {
  disabledCapabilities.add(c);
}

export function enableCapability(c: Capability): void {
  disabledCapabilities.delete(c);
}

/** Returns capabilities this instance actually supports at runtime. */
export function getActiveCapabilities(): readonly string[] {
  if (disabledCapabilities.size === 0) return CAPABILITIES;
  return CAPABILITIES.filter(c => !disabledCapabilities.has(c));
}

/**
 * Capabilities a pilot-agent process should hide from its own /api/meta because
 * the central->pilot path for them is not yet wired through the reverse tunnel.
 * Surfacing them would let the frontend offer a tab whose click silently falls
 * through to central's local handler.
 *
 * `self-update` is intentionally NOT here: a pilot deployed via Docker Compose
 * picks up the compose labels SelfUpdateService.initialize() needs and toggles
 * the capability on locally; the Fleet Update flow then routes through
 * NodeRegistry.getProxyTarget() so the tunnel carries the trigger.
 */
const PILOT_DISABLED_CAPABILITIES: readonly Capability[] = [
  'host-console',
  'host-console-community',
];

/** Disable capabilities that require a central->pilot path that is not yet wired. */
export function applyPilotModeCapabilityFilter(): void {
  for (const cap of PILOT_DISABLED_CAPABILITIES) disableCapability(cap);
}

/** Shared offline shape returned when a remote node is unreachable. */
export const OFFLINE_META: RemoteMeta = {
  version: null,
  capabilities: [],
  startedAt: null,
  updateError: null,
  online: false,
  imagePinKind: null,
  updateBlocked: false,
  imageChannel: null,
  selfUpdateUnavailable: null,
  operatorInstallationId: null,
};

/** A bounded, opaque installation identity. Anything else is treated as absent. */
function isValidInstallationId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9-]{8,128}$/.test(value);
}

function parseImageChannel(value: unknown): RemoteMeta['imageChannel'] {
  if (value === 'community' || value === 'hardened' || value === 'unknown') return value;
  return null;
}

/** Strip any `user:pass@` userinfo from a URL so credentials never reach the logs. */
function redactUrlCredentials(url: string): string {
  return url.replace(/(\/\/)[^/@]*@/, '$1');
}

/**
 * Classify the raw shape of a 2xx /api/meta response body. Only a JSON object
 * carrying a genuine capabilities array is a usable meta document; anything
 * else (non-object JSON, a missing or non-array capabilities field) means the
 * remote did not answer with Sencho metadata, so callers must treat the node
 * as unreachable rather than as an online remote that advertises nothing.
 */
function classifyRemoteMetaBody(
  data: unknown,
): 'meta' | 'not-object' | 'capabilities-missing' | 'capabilities-not-array' | 'capabilities-not-strings' {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return 'not-object';
  const capabilities = (data as Record<string, unknown>).capabilities;
  if (capabilities === undefined) return 'capabilities-missing';
  if (!Array.isArray(capabilities)) return 'capabilities-not-array';
  if (!capabilities.every((entry): entry is string => typeof entry === 'string')) {
    return 'capabilities-not-strings';
  }
  return 'meta';
}

/** Classify a failed /api/meta request into a raw probe kind, logging the reason. */
function classifyMetaFetchError(err: unknown, safeUrl: string): RemoteMetaProbe {
  const maybeResponse = (err as { response?: { status?: unknown } }).response;
  if (maybeResponse && typeof maybeResponse.status === 'number') {
    console.warn(`[CapabilityRegistry] Failed to fetch meta from ${safeUrl}: HTTP ${maybeResponse.status}`);
    return { kind: 'http_failure', status: maybeResponse.status };
  }
  const code = (err as { code?: string }).code;
  let detail: RemoteMetaTransportFailure = 'other';
  if (code === 'ECONNABORTED') detail = 'timeout';
  else if (code === 'ECONNRESET') detail = 'disconnect';
  else if (code === 'ECONNREFUSED') detail = 'refused';
  console.warn(`[CapabilityRegistry] Failed to fetch meta from ${safeUrl}:`, redactBridgeSecret(getErrorMessage(err, 'unknown')));
  return { kind: 'transport_failure', detail };
}

/**
 * Probe /api/meta from a remote Sencho instance and return a typed outcome:
 * failure causes stay raw (malformed, transport/HTTP failure kinds), while a
 * successful meta document is normalized into a RemoteMeta. Normalization
 * consumers that only need a flattened RemoteMeta should call
 * {@link fetchRemoteMeta}.
 */
export async function probeRemoteMeta(
  baseUrl: string,
  apiToken: string,
  trustedLoopback = false,
  abortSignal?: AbortSignal,
  timeoutMs = 5000,
): Promise<RemoteMetaProbe> {
  // A Pilot loopback URL carries this boot's bridge secret as a path segment,
  // and every log line below echoes the URL. Strip both the userinfo and the
  // exact secret before any of them runs.
  const safeUrl = redactBridgeSecret(redactUrlCredentials(baseUrl));
  try {
    if (!trustedLoopback) await assertSafeOutboundUrl(baseUrl);
    const res = await axios.get(`${baseUrl.replace(/\/$/, '')}/api/meta`, {
      ...safeAxiosTransport(trustedLoopback),
      headers: apiToken ? { Authorization: `Bearer ${apiToken}` } : {},
      timeout: timeoutMs,
      signal: abortSignal,
    });
    // A 2xx body that is not a JSON object with a genuine capabilities array is
    // not Sencho metadata (an intercepting proxy, an error page, a truncated
    // body). Classify it as malformed so capability probes report unreachable
    // instead of mistaking garbage for an online remote that advertises
    // nothing.
    const bodyClass = classifyRemoteMetaBody(res.data);
    if (bodyClass !== 'meta') {
      console.warn(
        `[CapabilityRegistry] Remote meta from ${safeUrl} is malformed (${bodyClass}); reporting node as unreachable`,
      );
      return { kind: 'malformed' };
    }
    const rawVersion: string | undefined = res.data.version;
    const meta: RemoteMeta = {
      version: isValidVersion(rawVersion) ? rawVersion : null,
      capabilities: res.data.capabilities as string[],
      startedAt: typeof res.data.startedAt === 'number' ? res.data.startedAt : null,
      updateError: typeof res.data.updateError === 'string' ? res.data.updateError : null,
      online: true,
      imagePinKind: parseImagePinKind(res.data.imagePinKind),
      updateBlocked: res.data.updateBlocked === true,
      imageChannel: parseImageChannel(res.data.imageChannel),
      selfUpdateUnavailable: parseSelfUpdateUnavailableCode(res.data.selfUpdateUnavailable),
      endpointProviderPending: res.data.endpointProviderPending === true,
      endpointProviderCompletedAt: typeof res.data.endpointProviderCompletedAt === 'number'
        ? res.data.endpointProviderCompletedAt
        : null,
      operatorInstallationId: isValidInstallationId(res.data.operatorInstallationId)
        ? res.data.operatorInstallationId
        : null,
    };
    if (isDebugEnabled()) {
      // Diagnostic aid for "why is this feature gated?": log the resolved version
      // and capability count (not the full list) at the one boundary that decides
      // gating. The URL is logged with any userinfo credentials stripped.
      console.log(
        `[CapabilityRegistry:diag] meta ok from ${safeUrl}: version=${meta.version ?? 'null'} capabilities=${meta.capabilities.length}`,
      );
    }
    return { kind: 'ok', meta };
  } catch (err) {
    return classifyMetaFetchError(err, safeUrl);
  }
}

/** Fetch /api/meta from a remote Sencho instance. Returns empty data on failure. */
export async function fetchRemoteMeta(
  baseUrl: string,
  apiToken: string,
  trustedLoopback = false,
): Promise<RemoteMeta> {
  const probe = await probeRemoteMeta(baseUrl, apiToken, trustedLoopback);
  return probe.kind === 'ok' ? probe.meta : { ...OFFLINE_META };
}
