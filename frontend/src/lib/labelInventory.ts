import {
  DEPLOYED_TRUSTED_LABEL_KEYS,
  MANAGED_LABEL_DECLARED_REASON,
  MANAGED_LABEL_DEPLOYED_REASON,
  MANAGED_LABEL_KEYS,
  DETECTION_LABEL_KEYS,
  POLICY_LABEL_KEYS,
  SENCHO_NOTIFY_ROUTE_LABEL,
  type SenchoLabelState,
} from './senchoLabels';
import { RETIRED_URL_LABEL } from './serviceUrlLabel';
import { isFileHash, isUsableAuthoredLocation, normalizeStackPath } from './authoredLocation';

export type LabelSource = 'compose' | 'runtime' | 'image' | 'compose-system' | 'unknown';

export type LabelBehaviorState = SenchoLabelState | 'inert';

/** Whether Sencho acts on an `io.sencho.*` label, or flags the retired link label. Absent for every other label and on older nodes. */
export interface LabelBehavior {
  state: LabelBehaviorState;
  reason?: string;
  summary?: string;
}

export interface LabelValue {
  key: string;
  value: string;
  source: LabelSource;
  redacted?: boolean;
  behavior?: LabelBehavior;
}

export interface ContainerLabelRow {
  id: string;
  name: string;
  stack: string | null;
  service: string | null;
  state: string;
  labels: LabelValue[];
  /** Labels were left out, because they can come from a file outside the repository. Absent on older nodes. */
  labelsLeftOut?: boolean;
}

export interface LabelIndexContainerRef {
  id: string;
  name: string;
  stack: string | null;
  service: string | null;
  nodeId?: number;
  nodeName?: string;
}

export interface LabelIndexRow {
  key: string;
  value: string;
  redacted?: boolean;
  source: LabelSource;
  behavior?: LabelBehavior;
  containers: LabelIndexContainerRef[];
}

export interface FleetLabelInventoryResponse {
  nodes: Array<{
    nodeId: number;
    nodeName: string;
    status: 'ok' | 'error';
    inventory: {
      nodeId: number;
      containers: ContainerLabelRow[];
      byLabel: LabelIndexRow[];
      partial: boolean;
      generatedAt: number;
    } | null;
    error: string | null;
  }>;
  aggregatedByLabel: LabelIndexRow[];
  nodeErrors: Record<number, string>;
  generatedAt: number;
}

export interface StackLabelReplica {
  id: string;
  name: string;
  state: string;
  runtimeLabels: LabelValue[];
  onlyInCompose: string[];
  onlyOnContainer: string[];
  inBoth: string[];
  // Optional so older nodes (pre-provenance) still typecheck during mixed-version operation.
  changed?: string[];
  inspectFailed?: boolean;
  labelsLeftOut?: boolean;
}

/**
 * The authored origin of one Compose-declared label. Values never appear here.
 * Optional so a node that predates the source model still renders.
 */
export interface LabelAuthoredOrigin {
  /** Omitted when only an ambiguity is known. */
  source?: 'inline' | 'label-file';
  file?: string;
  line?: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  /** sha256 of the file content the range was computed against. Required for
   *  an acting origin: navigation never applies a range without it. */
  fileHash?: string;
  shared?: boolean;
  overridden?: boolean;
  ambiguity?: 'duplicate-key' | 'unparsed-source' | 'interpolated' | 'outside-boundary' | 'multiple-sources' | 'compose-tag';
}

export interface StackServiceLabelRow {
  service: string;
  declaredLabels: LabelValue[];
  replicas: StackLabelReplica[];
  authored?: Record<string, LabelAuthoredOrigin>;
  /** The label files outside the repository that the service names. Absent on older nodes. */
  outsideLabelFiles?: string[];
}

export interface StackLabelInventory {
  stackName: string;
  renderable: boolean;
  services: StackServiceLabelRow[];
  // Optional so older nodes still typecheck during mixed-version operation.
  partial?: boolean;
  generatedAt: number;
}

export const BEHAVIOR_LABELS: Record<LabelBehaviorState, string> = {
  active: 'Active',
  invalid: 'Ignored',
  unsupported: 'Unsupported',
  inert: 'Inert',
};

/** Why the labels of a label file outside the repository are not listed. */
export function outsideLabelFilesCopy(files: readonly string[]): string {
  return files.length === 1
    ? `Labels from ${files[0]} are not shown, because the file is outside the repository.`
    : `Labels from ${files.join(', ')} are not shown, because the files are outside the repository.`;
}

export const LABELS_LEFT_OUT_COPY =
  'Some labels of this container are not shown, because they can come from a file outside the repository.';

export const SENCHO_LABELS_NODE_COPY =
  'This node does not apply io.sencho.* labels. Update the node to use them.';

export const SENCHO_LABEL_NOT_REPORTED_COPY =
  'This node does not report whether Sencho acts on this label.';

/** Shown on a policy label row when the node's version does not evaluate behavioral labels. */
export const POLICY_LABEL_NOT_EVALUATED_COPY =
  "This node's version does not evaluate this label. Update Sencho on the node.";

/** The one-line meaning of a declared `io.sencho.notify.route` label. */
export const NOTIFY_ROUTE_MATCH_COPY =
  'Matched by the routing rules of the instance that runs this stack.';

/** What the audit says about a policy label, independent of where the copy came from. */
export type PolicyLabelRowState = 'active' | 'ignored' | 'not-evaluated';

export const POLICY_LABEL_STATE_LABELS: Record<PolicyLabelRowState, string> = {
  active: 'Active',
  ignored: 'Ignored',
  'not-evaluated': 'Not evaluated',
};

/**
 * Which behavioral label families the active node evaluates, each from its own
 * capability: `io.sencho.update` and `io.sencho.notify.route` (policy), and the
 * update detection labels (detection).
 */
export interface NodeLabelEvaluation {
  policy: boolean;
  detection: boolean;
}

/**
 * The state of a behavioral label row. It comes from the row's own `behavior`
 * (which the node derives from the rendered Compose model) and the node's
 * capability, never from a container's `changed` list: a stale container can
 * list a key as changed while its declared value is still the one in force.
 */
export function policyLabelRowState(
  label: Pick<LabelValue, 'key' | 'behavior'>,
  evaluation: NodeLabelEvaluation,
): PolicyLabelRowState | null {
  const evaluated = POLICY_LABEL_KEYS.includes(label.key) ? evaluation.policy
    : DETECTION_LABEL_KEYS.includes(label.key) ? evaluation.detection
      : null;
  if (evaluated === null) return null;
  if (!evaluated) return 'not-evaluated';
  if (label.behavior?.state === 'active') return 'active';
  if (label.behavior?.state === 'invalid') return 'ignored';
  return null;
}

/** True when the declared `io.sencho.notify.route` copy is in force for this row. */
export function showsNotifyRouteMatch(label: Pick<LabelValue, 'key' | 'behavior'>, evaluation: NodeLabelEvaluation): boolean {
  return label.key === SENCHO_NOTIFY_ROUTE_LABEL
    && policyLabelRowState(label, evaluation) === 'active';
}

/**
 * Whether a stack's label inventory declares a key, read defensively: the
 * route is proxied to the node unchecked, and a malformed body never claims the
 * label is declared.
 */
export function inventoryDeclaresLabel(raw: unknown, key: string): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const services = (raw as { services?: unknown }).services;
  if (!Array.isArray(services)) return false;
  return services.some(svc => {
    if (!svc || typeof svc !== 'object') return false;
    const declared = (svc as { declaredLabels?: unknown }).declaredLabels;
    if (!Array.isArray(declared)) return false;
    return declared.some(entry => !!entry && typeof entry === 'object' && (entry as { key?: unknown }).key === key);
  });
}

const SENCHO_NAMESPACE = 'io.sencho.';
const UNREADABLE_BEHAVIOR_REASON = 'The node reported a label status this version of Sencho cannot read.';
const MAX_BEHAVIOR_TEXT = 240;

export function isSenchoLabelKey(key: string): boolean {
  return key.startsWith(SENCHO_NAMESPACE);
}

/**
 * The reason for a copy the client does not honor, mirroring the backend's inert
 * reasons so both layers say the same thing about the same copy.
 */
function unhonoredInertReason(source: LabelSource): string {
  if (source === 'image') return 'Set by the image, so Sencho does not act on it. Declare it in the Compose file instead.';
  if (source === 'runtime') return 'Present only on the running container, so Sencho does not act on it. Declare it in the Compose file instead.';
  return 'Its origin is unknown, so Sencho does not act on it.';
}

/**
 * Rebuild a node's `behavior` field by field before it reaches the screen. Absent
 * stays absent (an older node), and a label outside the namespace never carries
 * one, except the declared Compose copy of the retired link label. Anything
 * unreadable becomes `unsupported` with a fixed reason. Only the declared
 * Compose copy of a presentation label, or a deployed copy of the
 * protective infrastructure label, keeps the reported state; everything else is
 * inert, so one wrong answer neither crashes a row nor shows an unearned Active.
 * A claim the client drops carries the client's own reason, so a node's text
 * cannot describe a state the screen does not show; a node that already reports
 * inert keeps its reason, which names the origin.
 */
export function readLabelBehavior(source: LabelSource, key: string, raw: unknown): LabelBehavior | undefined {
  if (raw === undefined || !(isSenchoLabelKey(key) || (key === RETIRED_URL_LABEL && source === 'compose'))) return undefined;
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  const state = o && typeof o.state === 'string' && Object.prototype.hasOwnProperty.call(BEHAVIOR_LABELS, o.state)
    ? o.state as LabelBehaviorState
    : null;
  if (!o || !state || (o.reason !== undefined && typeof o.reason !== 'string') || (o.summary !== undefined && typeof o.summary !== 'string')) {
    return { state: 'unsupported', reason: UNREADABLE_BEHAVIOR_REASON };
  }
  const reason = typeof o.reason === 'string' ? o.reason.slice(0, MAX_BEHAVIOR_TEXT) : undefined;
  const summary = typeof o.summary === 'string' ? o.summary.slice(0, MAX_BEHAVIOR_TEXT) : undefined;
  // The keys Sencho stamps on its own containers are never configuration, whatever a node reports.
  if (MANAGED_LABEL_KEYS.includes(key)) {
    return source === 'compose'
      ? { state: 'invalid', reason: MANAGED_LABEL_DECLARED_REASON }
      : { state: 'inert', reason: MANAGED_LABEL_DEPLOYED_REASON };
  }
  const honored = source === 'compose' || DEPLOYED_TRUSTED_LABEL_KEYS.includes(key);
  if (!honored && state !== 'inert') return { state: 'inert', reason: unhonoredInertReason(source) };
  return {
    state: honored ? state : 'inert',
    ...(reason ? { reason } : {}),
    ...(summary ? { summary } : {}),
  };
}

const AUTHORED_AMBIGUITIES: ReadonlySet<string> = new Set([
  'duplicate-key', 'unparsed-source', 'interpolated', 'outside-boundary', 'multiple-sources', 'compose-tag',
]);

/**
 * Read the optional authored map from a proxied payload. An entry is dropped
 * unless its source and (for an acting origin) its file and range are valid, so
 * a malformed body cannot render a link that opens nothing.
 */
export function readAuthoredOrigins(raw: unknown, declaredKeys: ReadonlySet<string>): Record<string, LabelAuthoredOrigin> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  // A null prototype keeps a document key such as `__proto__` as an own data
  // entry; assigning it on `{}` would change the prototype instead.
  const out: Record<string, LabelAuthoredOrigin> = Object.create(null) as Record<string, LabelAuthoredOrigin>;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!declaredKeys.has(key) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    const source = entry.source === 'inline' || entry.source === 'label-file' ? entry.source : undefined;
    const ambiguity = typeof entry.ambiguity === 'string' && AUTHORED_AMBIGUITIES.has(entry.ambiguity)
      ? entry.ambiguity as LabelAuthoredOrigin['ambiguity']
      : undefined;
    if (!ambiguity && !source) continue;
    const candidate = {
      file: entry.file,
      line: entry.line,
      column: entry.column,
      endLine: entry.endLine,
      endColumn: entry.endColumn,
      fileHash: entry.fileHash,
    };
    const acting = isUsableAuthoredLocation(candidate)
      && normalizeStackPath(candidate.file as string) !== null
      && isFileHash(candidate.fileHash);
    if (!acting && !ambiguity) continue;
    if (acting && !source) continue;
    out[key] = {
      ...(source ? { source } : {}),
      ...(acting ? {
        file: normalizeStackPath(candidate.file as string)!,
        line: candidate.line as number,
        column: candidate.column as number,
        endLine: candidate.endLine as number,
        endColumn: candidate.endColumn as number,
        fileHash: candidate.fileHash as string,
      } : {}),
      ...(entry.shared === true ? { shared: true } : {}),
      ...(entry.overridden === true ? { overridden: true } : {}),
      ...(ambiguity ? { ambiguity } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readLabelValues(labels: LabelValue[]): LabelValue[] {
  return labels.map(({ behavior, ...rest }) => {
    const read = readLabelBehavior(rest.source, rest.key, behavior);
    return read ? { ...rest, behavior: read } : rest;
  });
}

/** A stack inventory with every `behavior` read defensively. The stack route is proxied to the node unchecked. */
export function withReadBehaviors(inventory: StackLabelInventory): StackLabelInventory {
  // A proxied body that does not carry the inventory shape is a failed read, not an
  // empty inventory; the caller shows its error state for a thrown payload.
  if (!inventory || !Array.isArray(inventory.services)
    || typeof inventory.stackName !== 'string'
    || typeof inventory.renderable !== 'boolean'
    || typeof inventory.generatedAt !== 'number') {
    throw new Error('Unexpected label inventory payload');
  }
  return {
    ...inventory,
    services: inventory.services.map(svc => {
      const declaredLabels = readLabelValues(svc.declaredLabels);
      const authored = readAuthoredOrigins(svc.authored, new Set(declaredLabels.map(label => label.key)));
      // Build the row explicitly: spreading `svc` would carry a rejected
      // `authored` map through when every entry fails validation.
      return {
        service: svc.service,
        declaredLabels,
        replicas: svc.replicas.map(rep => ({ ...rep, runtimeLabels: readLabelValues(rep.runtimeLabels) })),
        ...(authored ? { authored } : {}),
        ...(Array.isArray(svc.outsideLabelFiles) ? { outsideLabelFiles: svc.outsideLabelFiles.map(String) } : {}),
      };
    }),
  };
}

export const LABEL_DISAMBIGUATION_COPY =
  'Docker labels are metadata declared on Compose services or attached to running containers. Labels in the io.sencho.* namespace, when declared in the Compose file, change how Sencho presents a service and, for io.sencho.update and io.sencho.notify.route, how it updates the service and routes its alerts. They are different from Sencho Stack Labels used for organizing stacks and Node Labels used for Blueprint placement.';

export const SOURCE_LABELS: Record<LabelSource, string> = {
  compose: 'Declared in Compose',
  runtime: 'Present at runtime',
  image: 'Image',
  'compose-system': 'Docker Compose system label',
  unknown: 'Unknown',
};

/** Concise facet-chip labels (concept-aligned with SOURCE_LABELS, not a rename of the badges). */
export const SOURCE_FACET_LABELS: Record<LabelSource, string> = {
  compose: 'Compose File',
  runtime: 'Runtime',
  image: 'Image',
  'compose-system': 'System',
  unknown: 'Unknown',
};

/** Stable display order for source facets. */
const SOURCE_ORDER: LabelSource[] = ['compose', 'image', 'runtime', 'compose-system', 'unknown'];

/** The distinct sources present, in stable display order, for building data-driven facet rows. */
export function sourcesPresent(sources: Iterable<LabelSource>): LabelSource[] {
  const present = new Set(sources);
  return SOURCE_ORDER.filter(s => present.has(s));
}

/** Case-insensitive substring match across a variable list of fields; empty query matches all. */
export function matchesSearch(query: string, ...parts: (string | null | undefined)[]): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return parts.some(p => (p ?? '').toLowerCase().includes(q));
}
