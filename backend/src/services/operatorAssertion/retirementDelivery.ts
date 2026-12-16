/**
 * Deliver signed hub key retirements to proxy nodes.
 *
 * A Pilot agent learns a retirement from the keyring frame on its tunnel. A
 * proxy node has no tunnel, so the hub pushes each retirement notice to the
 * node's own retirement route instead. A notice is the proof the hub signed
 * with the key it retires and keeps for good, so delivery can be repeated any
 * time: a node that was offline, or upgraded later, still gets it.
 *
 * Delivery here is evidence only. It never decides whether the hub mints or
 * whether a node trusts a key: the node verifies every notice itself and can
 * only narrow its own trust. A node is recorded as enforcing only when it
 * answered that it marked the key retired (or already had); a failed push,
 * an invalid proof or an unreachable node stays pending and is tried again.
 */
import axios from 'axios';
import { DatabaseService, type Node } from '../DatabaseService';
import { NodeRegistry, type ProxyTarget } from '../NodeRegistry';
import { CacheService } from '../CacheService';
import { probeTargetCapability } from '../../helpers/remoteCapabilities';
import { safeAxiosTransport } from '../../utils/outboundTarget';
import { getErrorMessage } from '../../utils/errors';
import { sanitizeForLog } from '../../utils/safeLog';
import { HubOperatorKeyService, type HubKeyRetirementNotice } from './hubKey';
import { OP_KEY_RETIREMENT_CAPABILITY } from './capability';
import { retirementTargetFingerprint, type RetirementDeliveryEvidence } from './pinStatus';

/** How long a capability answer is reused, the same window as the other capability probes. */
export const RETIREMENT_CAPABILITY_CACHE_TTL_MS = 3 * 60 * 1000;
const CACHE_NAMESPACE = 'operator-key-retirement-capability';
const SWEEP_INTERVAL_MS = 3 * 60 * 1000;
const SWEEP_INITIAL_DELAY_MS = 20_000;
const PUSH_TIMEOUT_MS = 15_000;
/**
 * An answered node is asked again after this long. The notice is idempotent, so
 * a repeat costs one small request, and it catches a node whose pin came back
 * after the answer: a restored data directory, or an administrator who pinned
 * the retired key again on purpose.
 */
export const RETIREMENT_REFRESH_INTERVAL_MS = 60 * 60 * 1000;

export type RetirementPushResult = 'marked' | 'already_retired' | 'unknown_pin' | 'invalid_proof' | 'other_instance';

const KNOWN_RESULTS: ReadonlySet<string> = new Set<RetirementPushResult>([
  'marked', 'already_retired', 'unknown_pin', 'invalid_proof', 'other_instance',
]);

/**
 * `unknown_pin` means the node holds no pin for the key, so it does not accept
 * it: that is a refusal, the same reading as a Pilot agent whose trusted set
 * omits the key. `invalid_proof` is not one, and neither is `other_instance`:
 * the node holds a pin under that id that is bound to another hub instance, so
 * this hub's notice could not apply to it and nothing shows the key is refused.
 * Both are stored and stay pending. Any result not listed fails closed too.
 */
const ENFORCING_RESULTS: ReadonlySet<string> = new Set<RetirementPushResult>([
  'marked', 'already_retired', 'unknown_pin',
]);

export type CapabilityAnswer = 'supported' | 'unsupported' | 'unreachable';

export type PushOutcome =
  | { kind: 'answered'; results: Array<{ kid: string; result: string }> }
  | { kind: 'failed' };

/** The two network calls delivery makes, replaceable so a test needs no remote node. */
export interface RetirementTransport {
  probeCapability(node: Node, target: ProxyTarget): Promise<CapabilityAnswer>;
  push(
    target: ProxyTarget,
    body: { instanceId: string; notices: HubKeyRetirementNotice[] },
  ): Promise<PushOutcome>;
}

const httpTransport: RetirementTransport = {
  async probeCapability(_node, target) {
    const probe = await probeTargetCapability(target, OP_KEY_RETIREMENT_CAPABILITY);
    return probe.kind === 'supported' ? 'supported' : probe.kind === 'unsupported' ? 'unsupported' : 'unreachable';
  },
  async push(target, body) {
    const base = target.apiUrl.replace(/\/$/, '');
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (target.apiToken) headers.Authorization = `Bearer ${target.apiToken}`;
    try {
      const res = await axios.post(`${base}/api/operator-trust/retirements`, body, {
        ...safeAxiosTransport(target.trustedLoopback),
        headers,
        timeout: PUSH_TIMEOUT_MS,
        validateStatus: () => true,
      });
      if (res.status !== 200 || !Array.isArray(res.data?.results)) return { kind: 'failed' };
      const results: Array<{ kid: string; result: string }> = [];
      for (const entry of res.data.results as unknown[]) {
        const item = entry as { kid?: unknown; result?: unknown };
        if (typeof item?.kid === 'string' && typeof item?.result === 'string') {
          results.push({ kid: item.kid, result: item.result });
        }
      }
      return { kind: 'answered', results };
    } catch {
      return { kind: 'failed' };
    }
  },
};

let transport: RetirementTransport = httpTransport;

/** Test-only: replace the network calls, or restore them with no argument. */
export function setRetirementTransportForTest(next?: RetirementTransport): void {
  transport = next ?? httpTransport;
  CacheService.getInstance().invalidateNamespace(CACHE_NAMESPACE);
}

/** Every proxy node: remote, no tunnel. A Pilot agent is served by the keyring frame. */
function proxyNodes(): Node[] {
  return DatabaseService.getInstance().getNodes().filter((node) => node.type === 'remote' && node.mode !== 'pilot_agent');
}

function capabilityCacheKey(node: Node): string {
  return `${CACHE_NAMESPACE}:${node.id}:${retirementTargetFingerprint(node.api_url)}`;
}

/**
 * Whether the node advertises retirement delivery, remembered for the cache
 * window. An unreachable answer is never cached and never overwrites what the
 * hub already knows: an outage is not a capability verdict. Returns the stored
 * knowledge when the node cannot be reached.
 */
async function nodeCapability(node: Node, now: number): Promise<boolean | undefined> {
  const db = DatabaseService.getInstance();
  const cache = CacheService.getInstance();
  const cached = cache.get<boolean>(capabilityCacheKey(node));
  if (cached !== undefined && cached !== null) return cached;

  const target = NodeRegistry.getInstance().getProxyTarget(node.id!);
  if (target) {
    const answer: CapabilityAnswer = await transport.probeCapability(node, target).catch(() => 'unreachable' as const);
    if (answer !== 'unreachable') {
      const capable = answer === 'supported';
      db.setOperatorKeyRetirementCapability(node.id!, capable, now, retirementTargetFingerprint(node.api_url));
      cache.set(capabilityCacheKey(node), capable, RETIREMENT_CAPABILITY_CACHE_TTL_MS);
      return capable;
    }
  }
  const stored = db.getOperatorKeyRetirementCapabilities().find((row) => row.node_id === node.id);
  return stored && stored.target === retirementTargetFingerprint(node.api_url) ? stored.capable : undefined;
}

/** What the hub knows about delivery to proxy nodes, read from the store. */
export function readRetirementDeliveryEvidence(): RetirementDeliveryEvidence {
  const db = DatabaseService.getInstance();
  return {
    capable: new Map(db.getOperatorKeyRetirementCapabilities().map((row) => [row.node_id, { capable: row.capable, target: row.target }])),
    acks: db.getOperatorKeyRetirementAcks().map((row) => ({
      nodeId: row.node_id,
      kid: row.kid,
      ackedAt: row.acked_at,
      installationId: row.installation_id,
      target: row.target,
    })),
  };
}

/**
 * Read the capability of every proxy node, in parallel and bounded by the same
 * cache as delivery, so a retire request reads each node's current answer
 * instead of a stale or missing one.
 */
export async function refreshProxyRetirementCapabilities(now = Date.now()): Promise<void> {
  await Promise.all(proxyNodes().map(async (node) => {
    try {
      await nodeCapability(node, now);
    } catch (error) {
      console.warn('[OperatorKeyRetirement] Capability read failed:', sanitizeForLog(getErrorMessage(error, 'unknown')));
    }
  }));
}

/**
 * Notices this node has no fresh enforcing answer for, under its current
 * identity and target. With `force` every notice counts, so a node that was
 * just added or edited is asked again whatever it answered before.
 */
function pendingNotices(
  node: Node,
  notices: readonly HubKeyRetirementNotice[],
  now: number,
  force: boolean,
): HubKeyRetirementNotice[] {
  if (force) return [...notices];
  const acks = DatabaseService.getInstance().getOperatorKeyRetirementAcks().filter((row) => row.node_id === node.id);
  const identity = node.operator_installation_id ?? null;
  const target = retirementTargetFingerprint(node.api_url);
  return notices.filter((notice) => {
    const ack = acks.find((row) => row.kid === notice.kid);
    return !(ack
      && ack.acked_at !== null
      && now - ack.acked_at < RETIREMENT_REFRESH_INTERVAL_MS
      && ack.installation_id === identity
      && ack.target === target);
  });
}

/** What to log for an unconfirmed notice: the node's own answer string, bounded, or why there is none. */
function describeAnswer(outcome: PushOutcome, answer: string | undefined, known: boolean): string {
  if (outcome.kind !== 'answered') return 'the request failed';
  if (answer === undefined) return 'the answer did not name the key';
  return known ? answer : `unrecognised result "${sanitizeForLog(answer.slice(0, 64))}"`;
}

const inFlight = new Map<number, Promise<void>>();

/**
 * Push every pending retirement notice to one proxy node and store its answer.
 * Safe to call at any time and from any trigger: concurrent calls for a node
 * share one push, a node whose answer is fresh is not contacted beyond the
 * cached capability answer, and a node without the capability is left alone.
 */
export function deliverRetirementsToNode(nodeId: number, options: { force?: boolean } = {}): Promise<void> {
  const existing = inFlight.get(nodeId);
  if (existing) return existing;
  const run = deliverNow(nodeId, options.force === true).finally(() => inFlight.delete(nodeId));
  inFlight.set(nodeId, run);
  return run;
}

async function deliverNow(nodeId: number, force: boolean): Promise<void> {
  const node = DatabaseService.getInstance().getNode(nodeId);
  if (!node || node.type !== 'remote' || node.mode === 'pilot_agent') return;

  const service = HubOperatorKeyService.getInstance();
  const notices = service.getRetirementNotices();
  if (notices.length === 0) return;
  const now = Date.now();
  const pending = pendingNotices(node, notices, now, force);
  if (pending.length === 0) return;

  if ((await nodeCapability(node, now)) !== true) return;
  const target = NodeRegistry.getInstance().getProxyTarget(nodeId);
  if (!target) return;

  const db = DatabaseService.getInstance();
  const identity = node.operator_installation_id ?? null;
  const outcome = await transport.push(target, { instanceId: service.getInstanceId(), notices: pending });
  const attemptedAt = Date.now();

  for (const notice of pending) {
    const answer = outcome.kind === 'answered'
      ? outcome.results.find((entry) => entry.kid === notice.kid)?.result
      : undefined;
    const known = answer !== undefined && KNOWN_RESULTS.has(answer);
    const enforcing = known && ENFORCING_RESULTS.has(answer);
    db.recordOperatorKeyRetirementAttempt({
      node_id: nodeId,
      kid: notice.kid,
      result: known ? answer : 'failed',
      attempted_at: attemptedAt,
      acked_at: enforcing ? attemptedAt : null,
      installation_id: identity,
      target: retirementTargetFingerprint(node.api_url),
    });
    if (!enforcing) {
      console.warn(
        `[OperatorKeyRetirement] Retirement of ${sanitizeForLog(notice.kid)} is not confirmed on node ${nodeId}: ${describeAnswer(outcome, answer, known)}`,
      );
    }
  }
}

/** Deliver to every proxy node. One node's failure never stops the others. */
export async function deliverRetirementsToAllProxyNodes(): Promise<void> {
  if (HubOperatorKeyService.getInstance().getRetirementNotices().length === 0) return;
  await Promise.all(proxyNodes().map(async (node) => {
    try {
      await deliverRetirementsToNode(node.id!);
    } catch (error) {
      console.warn(
        `[OperatorKeyRetirement] Delivery to node ${node.id} failed:`,
        sanitizeForLog(getErrorMessage(error, 'unknown')),
      );
    }
  }));
}

/**
 * Retry on a timer, from the stored state, so a pending retirement survives a
 * restart and an offline node gets it on the first contact after it returns.
 */
export class RetirementDeliverySweep {
  private static instance: RetirementDeliverySweep | null = null;
  private initial: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;

  static getInstance(): RetirementDeliverySweep {
    if (!this.instance) this.instance = new RetirementDeliverySweep();
    return this.instance;
  }

  start(): void {
    if (this.initial || this.interval) return;
    const tick = () => void deliverRetirementsToAllProxyNodes().catch(() => undefined);
    this.initial = setTimeout(() => {
      this.initial = null;
      tick();
      this.interval = setInterval(tick, SWEEP_INTERVAL_MS);
      this.interval.unref?.();
    }, SWEEP_INITIAL_DELAY_MS);
    this.initial.unref?.();
  }

  stop(): void {
    if (this.initial) clearTimeout(this.initial);
    if (this.interval) clearInterval(this.interval);
    this.initial = null;
    this.interval = null;
  }
}
