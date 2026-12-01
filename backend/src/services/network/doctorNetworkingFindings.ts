/**
 * Aggregates Compose Doctor's networking-relevant rules (cached runs ONLY, via
 * ComposeDoctorService.getLatest, never a fresh node-wide runPreflight/render)
 * into the unified Networking findings list. Doctor findings are either
 * structurally merged into a matching live finding (dedupe key match) or
 * surfaced as a standalone Doctor-only card. Cached data is never presented as
 * fresher than it is: Doctor-only cards carry their `ranAt` and are revalidated
 * against currently loaded facts where a structural check is cheap; otherwise
 * they are retained as cached rather than silently dropped or fabricated as
 * live.
 */
import { ComposeDoctorService } from '../ComposeDoctorService';
import type { PreflightFinding } from '../preflight/types';
import type { CanonicalRuleId } from '../assurance/types';
import type { DependencySnapshot } from '../DockerController';
import type { StackNetworkFacts } from './types';
import { describeServiceTunnel, describeTunnelConnector } from './tunnelDetection';
import { getErrorMessage } from '../../utils/errors';
import { sanitizeForLog } from '../../utils/safeLog';
import { NETWORKING_SEVERITY_RANK } from './networkingSeverity';
import { dismissFields } from './networkingDismissals';
import type {
  DoctorFindingMetadata,
  NetworkingFinding,
  NetworkingFindingKind,
  NetworkingFindingSeverity,
  NetworkingRecommendedAction,
} from './networkingTypes';

/**
 * The Compose Doctor rules with a networking-relevant interpretation, keyed by
 * canonical rule id. Typing the keys against the registry means a renamed rule
 * fails to compile here, instead of silently dropping networking findings.
 */
const DOCTOR_NETWORKING_RULE_KIND = {
  'port-conflict-node': 'port-conflict-node',
  'port-conflict-internal': 'port-conflict-internal',
  'external-network-missing': 'external-network-missing',
  'port-exposed-all-interfaces': 'exposure-all-interfaces',
  'network-mode-host': 'network-mode-host',
  'exposure-internal-published': 'exposure-intent-mismatch',
  'exposure-internal-tunneled': 'exposure-intent-mismatch',
  'exposure-internal-proxied': 'exposure-intent-mismatch',
  'tunnel-exposure': 'tunnel-exposure',
  'sensitive-service-broad-exposure': 'sensitive-service-broad-exposure',
  'exposure-unclassified': 'exposure-unclassified',
  'exposure-port-vs-dossier': 'exposure-port-vs-dossier',
  'reverse-proxy-undocumented': 'reverse-proxy-undocumented',
  'new-network': 'new-network',
} as const satisfies Partial<Record<CanonicalRuleId, NetworkingFindingKind>>;

/** Look up a Doctor rule's networking interpretation. */
export function doctorNetworkingKind(ruleId: string): NetworkingFindingKind | undefined {
  for (const [key, kind] of Object.entries(DOCTOR_NETWORKING_RULE_KIND)) {
    if (key === ruleId) return kind;
  }
  return undefined;
}

export const DOCTOR_NETWORKING_RULE_IDS = Object.keys(DOCTOR_NETWORKING_RULE_KIND);

const DOCTOR_SEVERITY_MAP: Record<string, NetworkingFindingSeverity> = {
  blocker: 'critical',
  high: 'high',
  warning: 'medium',
  info: 'info',
};

// Kinds the live engine can also produce; a dedupe-key match merges the Doctor
// occurrence into the live card instead of creating a Doctor-only duplicate.
const LIVE_OVERLAP_KINDS = new Set<NetworkingFindingKind>([
  'external-network-missing',
  'network-mode-host',
  'exposure-all-interfaces',
  'exposure-intent-mismatch',
  'exposure-unclassified',
  'tunnel-exposure',
  'network-missing', // new-network reconciles into this when the stack is running
]);

function resolveNetworkName(sourcePath: string | undefined, facts: StackNetworkFacts | undefined): string | undefined {
  if (!sourcePath || !facts) return undefined;
  const key = sourcePath.replace(/^networks\./, '');
  return facts.networks.find((n) => n.key === key)?.name ?? key;
}

/** Structural dedupe key (never derived from title/message). Returns null when
 *  the finding has no live counterpart to merge into (a Doctor-only kind, or an
 *  interpretable kind missing the structural fields needed to key it). */
function liveDedupeKey(
  kind: NetworkingFindingKind,
  stack: string,
  f: PreflightFinding,
  facts: StackNetworkFacts | undefined,
): { key: string; mergeKind: NetworkingFindingKind; network?: string } | null {
  switch (kind) {
    case 'external-network-missing': {
      const network = resolveNetworkName(f.sourcePath, facts);
      return network ? { key: `${kind}\0${stack}\0${network}`, mergeKind: kind, network } : null;
    }
    case 'network-mode-host':
    case 'exposure-all-interfaces':
    case 'exposure-intent-mismatch':
    case 'exposure-unclassified':
    case 'tunnel-exposure':
      return f.service ? { key: `${kind}\0${stack}\0${f.service}`, mergeKind: kind } : null;
    case 'new-network': {
      const network = resolveNetworkName(f.sourcePath, facts);
      // Reconciles against the live "declared network missing at runtime" finding.
      return network ? { key: `network-missing\0${stack}\0${network}`, mergeKind: 'network-missing', network } : null;
    }
    default:
      return null;
  }
}

function toMetadata(ruleId: string, ranAt: number | null, f: PreflightFinding): DoctorFindingMetadata {
  return {
    ruleId,
    ranAt: ranAt ? new Date(ranAt).toISOString() : new Date(0).toISOString(),
    title: f.title,
    message: f.message,
    service: f.service,
    sourcePath: f.sourcePath,
    remediation: f.remediation,
    severity: DOCTOR_SEVERITY_MAP[f.severity] ?? 'info',
    ...(f.acknowledged === true && typeof f.acknowledgementId === 'number'
      ? { acknowledgement: { id: f.acknowledgementId, ...(f.acknowledgementReason ? { reason: f.acknowledgementReason } : {}) } }
      : {}),
  };
}

/** Rule-specific recommended actions for a Doctor-only finding card. Each rule
 *  keeps its Doctor link and adds the destination most useful for that rule. */
function doctorOnlyActions(kind: NetworkingFindingKind, stack: string): NetworkingRecommendedAction[] {
  const doctorAction: NetworkingRecommendedAction = { kind: 'open-stack-doctor', label: 'Open Doctor', stack };
  switch (kind) {
    case 'port-conflict-node':
    case 'port-conflict-internal':
      return [doctorAction, { kind: 'open-stack-editor', label: 'Open stack editor', stack }];
    case 'exposure-port-vs-dossier':
    case 'reverse-proxy-undocumented':
      return [doctorAction, { kind: 'open-stack-dossier', label: 'Open Dossier', stack }];
    default:
      return [doctorAction, { kind: 'open-stack-networking', label: 'Open stack networking', stack }];
  }
}

/** Revalidates a Doctor occurrence against already-loaded facts, never an extra
 *  render/snapshot call. Returns false when current data conclusively proves
 *  the finding resolved (it should be discarded), true when it should be kept
 *  (either confirmed current, or simply not cheaply checkable so kept cached). */
function isStillPlausible(
  kind: NetworkingFindingKind,
  f: PreflightFinding,
  facts: StackNetworkFacts | undefined,
  snapshot: DependencySnapshot | null,
): boolean {
  if (!facts?.renderable) return true; // can't check; keep cached
  // The tunnel rules are retired as soon as the current facts read differently
  // from the tunnel they described: a connector card once the live connector
  // does (removed, its reach changed, or its Mesh opt-in toggled), and a
  // reached service once its strongest tunnel path does (gone, or a different
  // connector or path). Both compare the shared message builders' text, so a
  // copy change retires cached cards too; that is safe because the live
  // findings always carry the current connector card and path.
  if (f.ruleId === 'tunnel-exposure') {
    return facts.tunnels.some((c) => c.service === f.service && describeTunnelConnector(c).message === f.message);
  }
  if (f.ruleId === 'exposure-internal-tunneled') {
    return facts.services.some((svc) => svc.name === f.service && svc.tunnel !== undefined && f.message.endsWith(describeServiceTunnel(svc.tunnel)));
  }
  // A proxied-intent card is retired once the service's labels no longer yield
  // a route, so removing the labels clears the cached card on the next load.
  if (f.ruleId === 'exposure-internal-proxied') {
    return facts.services.some((svc) => svc.name === f.service
      && (svc.detected?.paths ?? []).some((path) => path.kind === 'proxy-route'));
  }
  switch (kind) {
    case 'network-mode-host':
    case 'exposure-all-interfaces':
    case 'exposure-intent-mismatch':
    case 'exposure-unclassified':
    case 'sensitive-service-broad-exposure':
    case 'port-conflict-node':
    case 'port-conflict-internal': {
      // These are all service-scoped: if the service no longer exists in the
      // current effective model, the finding is stale.
      if (!f.service) return true;
      return facts.services.some((svc) => svc.name === f.service);
    }
    case 'external-network-missing':
    case 'new-network': {
      const network = resolveNetworkName(f.sourcePath, facts);
      if (!network || !snapshot) return true;
      return !snapshot.networks.some((n) => n.name === network);
    }
    default:
      return true;
  }
}

interface DoctorAggregationOptions {
  nodeId: number;
  stackNames: string[];
  stackFacts: StackNetworkFacts[];
  snapshot: DependencySnapshot | null;
}

/** Merges cached Doctor findings into the live findings list. Returns the full
 *  unified list (live findings enriched in place, plus new Doctor-only cards
 *  appended). Fail-soft per stack: a getLatest() failure is logged and skipped,
 *  never fails the whole aggregate. */
export async function applyDoctorNetworkingFindings(
  live: NetworkingFinding[],
  options: DoctorAggregationOptions,
): Promise<NetworkingFinding[]> {
  const { nodeId, stackNames, stackFacts, snapshot } = options;
  const factsByStack = new Map(stackFacts.map((f) => [f.stack, f]));

  // Index live findings by their own structural key for O(1) merge lookup.
  const liveByKey = new Map<string, NetworkingFinding>();
  for (const f of live) {
    if (!LIVE_OVERLAP_KINDS.has(f.kind)) continue;
    const keyParts = f.service
      ? [f.kind, f.stack ?? '', f.service]
      : f.network
        ? [f.kind, f.stack ?? '', f.network]
        : null;
    if (keyParts) liveByKey.set(keyParts.join('\0'), f);
  }

  // Doctor-only groups: same (mergeKind, stack, service-or-network) collapse
  // into ONE card carrying every matched occurrence; distinct
  // services/networks/stacks always get distinct cards.
  const doctorOnlyGroups = new Map<string, { kind: NetworkingFindingKind; stack: string; service?: string; network?: string; ordinal: number; entries: DoctorFindingMetadata[] }>();
  let ordinal = 0;

  for (const stack of stackNames) {
    let report;
    try {
      report = await ComposeDoctorService.getInstance().getLatest(nodeId, stack);
    } catch (error) {
      console.warn('[Networking] Doctor lookup failed for stack %s; skipped:',
        sanitizeForLog(stack), sanitizeForLog(getErrorMessage(error, 'unknown')));
      continue;
    }
    if (report.status === 'never-run' || report.findings.length === 0) continue;
    const facts = factsByStack.get(stack);

    for (const f of report.findings) {
      const kind = doctorNetworkingKind(f.ruleId);
      if (!kind) continue;
      if (!isStillPlausible(kind, f, facts, snapshot)) continue;

      const dedupe = liveDedupeKey(kind, stack, f, facts);
      const metadata = toMetadata(f.ruleId, report.ranAt, f);

      if (dedupe) {
        const liveMatch = liveByKey.get(dedupe.key);
        if (liveMatch && f.acknowledged === true) continue;
        if (liveMatch) {
          if (!liveMatch.sources.includes('doctor')) liveMatch.sources.push('doctor');
          liveMatch.doctorFindings.push(metadata);
          if (!liveMatch.recommendedActions.some((a) => a.kind === 'open-stack-doctor')) {
            liveMatch.recommendedActions.push({ kind: 'open-stack-doctor', label: 'Open Doctor', stack });
          }
          continue;
        }
        // new-network with no live network-missing counterpart: the network is
        // either present (already filtered by isStillPlausible) or the stack is
        // stopped/not-yet-deployed, so show the Doctor informational read
        // instead of a misleading live drift interpretation. Falls through to
        // the Doctor-only group below, keyed on the reconciled mergeKind so a
        // network-missing counterpart appearing later still collapses.
      }

      const groupKey = dedupe
        ? dedupe.key
        : f.service
          ? `${kind}\0${stack}\0${f.service}`
          : f.sourcePath
            ? `${kind}\0${stack}\0src-${f.sourcePath}`
            // Nothing structural tells these apart (e.g. port conflicts), so each stays its own card.
            : `${kind}\0${stack}\0ordinal-${ordinal++}`;
      const group = doctorOnlyGroups.get(groupKey) ?? { kind, stack, service: f.service, network: dedupe?.network, ordinal: ordinal - 1, entries: [] };
      group.entries.push(metadata);
      doctorOnlyGroups.set(groupKey, group);
    }
  }

  const doctorOnlyFindings: NetworkingFinding[] = [];
  for (const group of doctorOnlyGroups.values()) {
    // An acknowledged occurrence no longer drives the card: severity and wording follow the
    // occurrences still open, and the card is listed as dismissed once none are.
    const open = group.entries.filter((entry) => entry.acknowledgement === undefined);
    const acknowledged = open.length === 0;
    const driving = acknowledged ? group.entries : open;
    const worstSeverity = driving.reduce<NetworkingFindingSeverity>(
      (worst, entry) => (NETWORKING_SEVERITY_RANK[entry.severity] > NETWORKING_SEVERITY_RANK[worst] ? entry.severity : worst),
      'info',
    );
    // The id comes from the rule ids the card holds; the fingerprint also covers their source
    // paths, so the card is the same card when an occurrence is acknowledged or cleared.
    // Doctor owns it: no silent dismissal.
    const targets = group.entries.map((entry) => `${entry.ruleId}@${entry.sourcePath ?? ''}`);
    const rules = [...new Set(group.entries.map((entry) => entry.ruleId))].sort().join(',');
    // A card with no service, network or source path is told apart by its position in the report.
    const unkeyed = group.service === undefined && group.network === undefined && group.entries.every((entry) => !entry.sourcePath);
    const subject = unkeyed ? `${rules}#${group.ordinal}` : rules;
    doctorOnlyFindings.push({
      ...dismissFields(
        { kind: group.kind, stack: group.stack, service: group.service ?? '', network: group.network ?? '', subject },
        worstSeverity,
        targets,
      ),
      dismissPolicy: 'none',
      ...(acknowledged ? { acknowledged: true } : {}),
      kind: group.kind,
      severity: worstSeverity,
      title: driving[0].title,
      message: driving[0].message,
      stack: group.stack,
      service: group.service,
      ...(group.network ? { network: group.network } : {}),
      evidence: [
        { label: 'Stack', value: group.stack },
        ...(group.service ? [{ label: 'Service', value: group.service }] : []),
      ],
      recommendedActions: doctorOnlyActions(group.kind, group.stack),
      sources: ['doctor'],
      doctorFindings: group.entries,
    });
  }

  return [...live, ...doctorOnlyFindings];
}
