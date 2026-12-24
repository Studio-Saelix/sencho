/**
 * Per-node and per-stack Docker/Compose label inventory with provenance and
 * optional value redaction for secret-like keys.
 */

import { ComposeService } from './ComposeService';
import DockerController from './DockerController';
import { buildAuthoredProject, correlateLabel, isActingReason, type AuthoredProject } from './composeSource';
import { redactLabelValue } from '../helpers/labelValueRedaction';
import { outsideLabelFiles, type ShownModel } from '../helpers/outsideServiceFiles';
import { shownModel as readShownModel } from './shownModel';
import { runtimeLabelReader, type ShownLabels } from './shownRuntimeLabels';
import { DeploySpecRefusedError, ProjectEnvFileRefusedError } from '../utils/authoredComposeArgs';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import {
  declaredLabelBehavior,
  deployedCopyBehavior,
  inertOriginOf,
  parseLabelEntries,
  resolveSenchoLabels,
  unescapeRenderedDollar,
  unrenderableSenchoLabels,
  type LabelBehavior,
  type LabelSource,
  type SenchoLabelResolution,
} from '../helpers/senchoLabels';

export type { LabelSource };

/**
 * Every valid label source, typed as a set of strings so the wire validator can test an
 * untrusted `string` without a cast. The literals are `LabelSource` members, so the union
 * still documents the valid values.
 */
export const VALID_LABEL_SOURCES: ReadonlySet<string> = new Set<LabelSource>([
  'compose', 'runtime', 'image', 'compose-system', 'unknown',
]);

export interface LabelValue {
  key: string;
  value: string;
  source: LabelSource;
  redacted?: boolean;
  /** Whether Sencho acts on this `io.sencho.*` label, or flags the retired link label (declared Compose copy only). Absent for every other label. */
  behavior?: LabelBehavior;
}

export interface ContainerLabelRow {
  id: string;
  name: string;
  stack: string | null;
  service: string | null;
  state: string;
  labels: LabelValue[];
  /** Labels were left out, because they can come from a label file outside the repository. */
  labelsLeftOut?: true;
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

export interface NodeLabelInventory {
  nodeId: number;
  containers: ContainerLabelRow[];
  byLabel: LabelIndexRow[];
  partial: boolean;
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
  /** Keys declared in Compose and present at runtime but with a different value. */
  changed: string[];
  /** Runtime labels could not be read for this replica; reconciliation is skipped. */
  inspectFailed?: boolean;
  /** Labels were left out, because they can come from a label file outside the repository. */
  labelsLeftOut?: true;
}

/**
 * The authored origin of one Compose-declared label. Never carries a value.
 * Absent for runtime, image, and system labels.
 */
export interface LabelAuthoredOrigin {
  /** Omitted when only an ambiguity is known; present on every acting origin. */
  source?: 'inline' | 'label-file';
  /** Present only for an acting origin; an ambiguous one has no link. */
  file?: string;
  line?: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  /** sha256 of the file content the range was computed against. Present only
   *  for an acting origin; the client refuses to apply a range to any other
   *  content revision. */
  fileHash?: string;
  shared?: boolean;
  /** The inline `labels:` map overrides a label-file entry for this key. */
  overridden?: boolean;
  ambiguity?: 'duplicate-key' | 'unparsed-source' | 'interpolated' | 'outside-boundary' | 'multiple-sources' | 'compose-tag';
}

export interface StackServiceLabelRow {
  service: string;
  declaredLabels: LabelValue[];
  replicas: StackLabelReplica[];
  /** Authored origin by label key, for labels declared in Compose. */
  authored?: Record<string, LabelAuthoredOrigin>;
  /** The label files outside the repository that the service names. Their labels are not listed. */
  outsideLabelFiles?: string[];
}

export interface StackLabelInventory {
  stackName: string;
  renderable: boolean;
  services: StackServiceLabelRow[];
  /** A replica or its image could not be fully inspected; some provenance is unknown. */
  partial: boolean;
  generatedAt: number;
}

export interface LabelInventoryOptions {
  revealSecrets?: boolean;
}

const INSPECT_CONCURRENCY = 8;
const COMPOSE_SYSTEM_PREFIX = 'com.docker.compose.';

/**
 * Truthful provenance for a runtime label. Precedence: compose-system prefix, then
 * (stack path only) a Compose-declared key with the same value, then an exact image
 * label match, then plain runtime. When the image could not be inspected
 * (`imageLabels === null`) an otherwise-unattributable label is `unknown`, not `runtime`.
 */
function resolveLabelSource(
  key: string,
  value: string,
  imageLabels: Record<string, string> | null,
  declared?: Record<string, string>,
): LabelSource {
  if (key.startsWith(COMPOSE_SYSTEM_PREFIX)) return 'compose-system';
  // Rendered config writes a literal `$` as `$$`; the container carries the single `$`.
  if (declared && Object.hasOwn(declared, key)
    && (declared[key] === value || unescapeRenderedDollar(declared[key]) === value)) return 'compose';
  if (imageLabels) return imageLabels[key] === value ? 'image' : 'runtime';
  return 'unknown';
}

/**
 * Inspect each unique, non-empty image id once (deduped, bounded concurrency). Returns a
 * map from image id to its label map, or `null` for an image that could not be inspected,
 * and whether any inspection failed (so callers can mark the inventory partial).
 */
async function buildImageLabelMap(
  docker: DockerController,
  imageIds: string[],
): Promise<{ map: Map<string, Record<string, string> | null>; partial: boolean }> {
  const unique = [...new Set(imageIds.filter(id => id.length > 0))];
  const inspected = await mapWithConcurrency(unique, INSPECT_CONCURRENCY, async (imageId) => {
    const result = await docker.inspectImageLabels(imageId);
    return { imageId, labels: result ? result.labels : null };
  });
  const map = new Map<string, Record<string, string> | null>();
  let partial = false;
  for (const { imageId, labels } of inspected) {
    map.set(imageId, labels);
    if (labels === null) partial = true;
  }
  return { map, partial };
}

function parseLabelsMap(labels: unknown): Record<string, string> {
  return Object.fromEntries(parseLabelEntries(labels));
}

function toLabelValue(
  key: string,
  value: string,
  source: LabelSource,
  revealSecrets: boolean,
  behavior?: LabelBehavior,
): LabelValue {
  const redacted = redactLabelValue(key, value, revealSecrets);
  return {
    key,
    value: redacted.value,
    source,
    ...(redacted.redacted ? { redacted: true } : {}),
    ...(behavior ? { behavior } : {}),
  };
}

function stripContainerName(names: string[] | undefined): string {
  const first = names?.[0];
  if (!first) return '';
  return first.replace(/^\//, '');
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

function buildByLabelIndex(
  containers: ContainerLabelRow[],
  nodeId?: number,
  nodeName?: string,
): LabelIndexRow[] {
  const map = new Map<string, LabelIndexRow>();
  for (const container of containers) {
    for (const label of container.labels) {
      const mapKey = `${label.key}\0${label.value}\0${label.source}`;
      let row = map.get(mapKey);
      if (!row) {
        row = {
          key: label.key,
          value: label.value,
          source: label.source,
          ...(label.redacted ? { redacted: true } : {}),
          ...(label.behavior ? { behavior: label.behavior } : {}),
          containers: [],
        };
        map.set(mapKey, row);
      }
      row.containers.push({
        id: container.id,
        name: container.name,
        stack: container.stack,
        service: container.service,
        ...(nodeId !== undefined ? { nodeId } : {}),
        ...(nodeName !== undefined ? { nodeName } : {}),
      });
    }
  }
  return [...map.values()].sort((a, b) =>
    a.key.localeCompare(b.key) || a.value.localeCompare(b.value) || a.source.localeCompare(b.source));
}

function reconcileKeys(
  declared: Record<string, string>,
  runtime: Record<string, string>,
): { onlyInCompose: string[]; onlyOnContainer: string[]; inBoth: string[]; changed: string[] } {
  // Declared values come from rendered config, which writes a literal `$` as `$$`.
  // Undo that before comparing with the container's own label value.
  const runtimeKeys = new Set(Object.keys(runtime));
  const onlyInCompose: string[] = [];
  const onlyOnContainer: string[] = [];
  const inBoth: string[] = [];
  const changed: string[] = [];
  for (const k of Object.keys(declared)) {
    if (!runtimeKeys.has(k)) onlyInCompose.push(k);
    else if (unescapeRenderedDollar(declared[k]) === runtime[k]) inBoth.push(k);
    else changed.push(k);
  }
  for (const k of runtimeKeys) {
    if (!(k in declared)) onlyOnContainer.push(k);
  }
  onlyInCompose.sort();
  onlyOnContainer.sort();
  inBoth.sort();
  changed.sort();
  return { onlyInCompose, onlyOnContainer, inBoth, changed };
}

/** Node-wide Docker label inventory for fleet and system routes. */
export async function buildNodeLabelInventory(
  nodeId: number,
  options: LabelInventoryOptions = {},
): Promise<NodeLabelInventory> {
  const revealSecrets = options.revealSecrets === true;
  const docker = DockerController.getInstance(nodeId);
  const rows = await docker.listContainersForLabelInventory();
  const { map: imageLabelMap, partial: imagePartial } = await buildImageLabelMap(docker, rows.map(r => r.imageId));

  let missingImage = false;
  const readShownLabels = runtimeLabelReader(nodeId);
  const containers: ContainerLabelRow[] = await Promise.all(rows.map(async (row) => {
    const imageLabels = row.imageId ? (imageLabelMap.get(row.imageId) ?? null) : null;
    if (!row.imageId) missingImage = true;
    const shown = await readShownLabels({ name: row.name, labels: row.labels, imageLabels });
    return {
      id: row.id,
      name: row.name,
      stack: row.stack,
      service: row.service,
      state: row.state,
      // Nothing here comes from a rendered Compose model, so a presentation label is inert; the protective
      // infrastructure label is reported as the guard reads it, because the guard acts across projects.
      labels: Object.entries(shown.labels).map(([key, value]) =>
        toLabelValue(key, value, resolveLabelSource(key, value, imageLabels), revealSecrets, deployedCopyBehavior(key, value, 'node-wide')),
      ).sort((a, b) => a.key.localeCompare(b.key)),
      ...(shown.leftOut ? { labelsLeftOut: true } : {}),
    };
  }));

  return {
    nodeId,
    containers,
    byLabel: buildByLabelIndex(containers),
    partial: rows.some(r => r.inspectFailed) || imagePartial || missingImage,
    generatedAt: Date.now(),
  };
}

// An aliased declaration is unresolved; the wire reason stays the stable
// `unparsed-source` value the client already renders as "unreadable". Every
// value-matching refusal (two identical declarations, or a later one that
// contradicts the effective value) is the same wire state: ambiguous. A
// `!reset`/`!override` marker is its own state so the row states why no source
// was claimed instead of silently showing none.
const WIRE_AMBIGUITY: ReadonlyMap<string, NonNullable<LabelAuthoredOrigin['ambiguity']>> = new Map([
  ['duplicate-key', 'duplicate-key'],
  ['unparsed-source', 'unparsed-source'],
  ['unresolved-alias', 'unparsed-source'],
  ['interpolated', 'interpolated'],
  ['outside-boundary', 'outside-boundary'],
  ['compose-tag', 'compose-tag'],
  ['multiple-matches', 'multiple-sources'],
  ['multiple-candidates', 'multiple-sources'],
  ['later-candidate', 'multiple-sources'],
]);

/**
 * The authored origin of each declared key. Exported so the large-input
 * regression test can prove a per-key lookup never scans the flat
 * contribution list; callers use it only through the stack inventory.
 */
export function authoredOriginsFor(
  project: AuthoredProject | null,
  service: string,
  keys: string[],
  values?: Record<string, string>,
): Record<string, LabelAuthoredOrigin> | undefined {
  if (!project) return undefined;
  const serviceLabels = project.labels.get(service);
  const out: Record<string, LabelAuthoredOrigin> = Object.create(null) as Record<string, LabelAuthoredOrigin>;
  const contentHashes = new Map(project.files.map(file => [file.file, file.contentHash]));
  for (const key of keys) {
    // The rendered value is the only thing that can tell two equally declared
    // labels apart, so it is passed when the caller has it.
    const result = correlateLabel(project, service, key, values?.[key]);
    if (serviceLabels && isActingReason(result.reason) && result.origin) {
      const winner = serviceLabels.winners[key];
      if (!winner) continue;
      // A range is only actionable together with the content revision it was
      // computed against. Every parsed file records its digest; a location
      // without one cannot be verified by the reader and is not offered.
      const fileHash = contentHashes.get(result.origin.file);
      if (fileHash === undefined) {
        out[key] = { source: winner.source, ambiguity: 'unparsed-source' };
        continue;
      }
      const overridden = winner.source === 'inline'
        && (serviceLabels.contributionsByKey.get(key)?.some(contribution => contribution.source === 'label-file') ?? false);
      out[key] = {
        source: winner.source,
        file: result.origin.file,
        line: result.origin.range.line,
        column: result.origin.range.column,
        endLine: result.origin.range.endLine,
        endColumn: result.origin.range.endColumn,
        fileHash,
        ...(winner.shared ? { shared: true } : {}),
        ...(overridden ? { overridden: true } : {}),
      };
      continue;
    }
    const kind = result.ambiguity?.kind;
    const wireKind = kind === undefined ? undefined : WIRE_AMBIGUITY.get(kind);
    if (wireKind) {
      const winner = serviceLabels?.winners[key];
      out[key] = {
        ...(winner ? { source: winner.source } : {}),
        ambiguity: wireKind,
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Per-stack declared vs runtime label reconciliation for Stack Anatomy. */
export async function buildStackLabelInventory(
  nodeId: number,
  stackName: string,
  options: LabelInventoryOptions = {},
): Promise<StackLabelInventory> {
  const revealSecrets = options.revealSecrets === true;
  let renderable = false;
  // A failed render leaves the declared map empty. Without the declared model we cannot
  // tell a Compose-declared label from a runtime one, so non-system runtime labels are
  // resolved to `unknown` and reconciliation is skipped rather than shown as false drift.
  // `renderable === false` (not `partial`) signals this to the UI; `partial` is reserved
  // for inspection failures so the two banners stay distinct.
  let renderFailed = false;
  const declaredByService = new Map<string, Record<string, string>>();
  let sencho: SenchoLabelResolution = unrenderableSenchoLabels();
  let shownModel: ShownModel | null = null;

  const compose = ComposeService.getInstance(nodeId);
  let result: Awaited<ReturnType<typeof compose.renderConfig>>;
  try {
    result = await compose.renderConfig(stackName);
  } catch (error) {
    // A stored deploy spec that is invalid or names a file or context directory outside
    // the stack, or a project env-file selection that no longer names a usable file, is
    // refused before `docker compose` runs. That refusal is a property of the stack, not
    // a server fault, so degrade the inventory exactly like a failed render instead of
    // letting the throw reach the route as a 500. Every other render error still does.
    if (!(error instanceof DeploySpecRefusedError || error instanceof ProjectEnvFileRefusedError)) throw error;
    console.warn('[LabelInventory] Compose render refused for stack %s: %s',
      sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
    result = { rendered: null, stderr: '', code: null, timedOut: false };
    renderFailed = true;
  }

  if (result.rendered !== null) {
    try {
      shownModel = await readShownModel(nodeId, stackName, result.rendered);
      const parsed = shownModel.parsed as { services?: Record<string, { labels?: unknown }> };
      for (const [serviceName, svc] of Object.entries(parsed.services ?? {})) {
        declaredByService.set(serviceName, parseLabelsMap(svc.labels));
      }
      sencho = resolveSenchoLabels(parsed);
      renderable = true;
    } catch (err) {
      console.error('[LabelInventory] Failed to parse rendered compose for stack %s:', sanitizeForLog(stackName), err);
      renderFailed = true;
    }
  } else if (!renderFailed) {
    console.error('[LabelInventory] Compose render failed for stack %s (code %s): %s',
      sanitizeForLog(stackName), result.code, sanitizeForLog(result.stderr));
    renderFailed = true;
  }

  let authoredProject: AuthoredProject | null = null;
  try {
    authoredProject = await buildAuthoredProject(nodeId, stackName);
  } catch (error) {
    // Authored origins are additive: a model failure leaves provenance and
    // reconciliation exactly as they were.
    console.warn('[LabelInventory] Authored source model unavailable for stack %s:', sanitizeForLog(stackName), error);
  }

  const docker = DockerController.getInstance(nodeId);
  const stackContainers = await docker.getContainersByStack(stackName) as Array<{ Id?: string; Names?: string[]; State?: string; Service?: string }>;
  const inspected = await mapWithConcurrency(stackContainers, INSPECT_CONCURRENCY, async (c) => {
    const id = c.Id ?? '';
    const name = stripContainerName(c.Names);
    const state = c.State ?? 'unknown';
    const service = c.Service ?? null;
    const result = id ? await docker.inspectContainerLabelsAndImage(id) : null;
    return { id, name, state, service, labels: result?.labels ?? {}, imageId: result?.imageId ?? '', inspectFailed: result === null };
  });

  const { map: imageLabelMap, partial: imagePartial } = await buildImageLabelMap(docker, inspected.map(r => r.imageId));
  let partial = imagePartial;

  const replicasByService = new Map<string, typeof inspected>();
  for (const replica of inspected) {
    const svc = replica.service ?? '_unknown';
    const list = replicasByService.get(svc) ?? [];
    list.push(replica);
    replicasByService.set(svc, list);
  }

  const readShownLabels = runtimeLabelReader(nodeId);
  const shownById = new Map<string, ShownLabels>(await Promise.all(inspected.map(async (replica) => [
    replica.id,
    await readShownLabels({ name: replica.name, labels: replica.labels, imageLabels: imageLabelMap.get(replica.imageId) ?? null }),
  ] as const)));

  const serviceNames = new Set<string>([
    ...declaredByService.keys(),
    ...replicasByService.keys(),
  ]);
  serviceNames.delete('_unknown');

  const services: StackServiceLabelRow[] = [...serviceNames].sort().map((service) => {
    const declared = declaredByService.get(service) ?? {};
    const declaredLabels = Object.entries(declared)
      .map(([key, value]) => toLabelValue(key, value, 'compose', revealSecrets, declaredLabelBehavior(sencho, service, key)))
      .sort((a, b) => a.key.localeCompare(b.key));
    const authored = authoredOriginsFor(authoredProject, service, Object.keys(declared), declared);

    const replicas: StackLabelReplica[] = (replicasByService.get(service) ?? []).map((rep) => {
      // A failed inspect has no runtime labels; reconciling against {} would falsely
      // report every declared label as Compose-only, so skip reconciliation and flag it.
      if (rep.inspectFailed) {
        partial = true;
        return {
          id: rep.id, name: rep.name, state: rep.state,
          runtimeLabels: [], onlyInCompose: [], onlyOnContainer: [], inBoth: [], changed: [],
          inspectFailed: true,
        };
      }
      const imageLabels = rep.imageId ? (imageLabelMap.get(rep.imageId) ?? null) : null;
      if (!rep.imageId) partial = true;
      // Without a declared model, only compose-system keys can be attributed with
      // confidence; everything else is unknown, and reconciliation is skipped.
      const shown = shownById.get(rep.id) ?? { labels: {} };
      const runtimeLabels = Object.entries(shown.labels)
        .map(([key, value]) => {
          const source: LabelSource = renderFailed && !key.startsWith(COMPOSE_SYSTEM_PREFIX)
            ? 'unknown'
            : resolveLabelSource(key, value, imageLabels, declared);
          // A runtime label equal to the declared one is that same declaration; any other
          // origin drives no presentation behavior, and only the protective label counts from a container.
          const behavior = source === 'compose'
            ? declaredLabelBehavior(sencho, service, key)
            : deployedCopyBehavior(key, value, sencho.renderable ? inertOriginOf(source, Object.hasOwn(declared, key)) : 'unrendered');
          return toLabelValue(key, value, source, revealSecrets, behavior);
        })
        .sort((a, b) => a.key.localeCompare(b.key));
      const runtimeMap = Object.fromEntries(Object.entries(rep.labels));
      const { onlyInCompose, onlyOnContainer, inBoth, changed } = renderFailed
        ? { onlyInCompose: [], onlyOnContainer: [], inBoth: [], changed: [] }
        : reconcileKeys(declared, runtimeMap);
      // A key the project declares is its own; any other one can be left out.
      const onlyOnContainerShown = onlyOnContainer.filter((key) => Object.hasOwn(shown.labels, key));
      return {
        id: rep.id,
        name: rep.name,
        state: rep.state,
        runtimeLabels,
        onlyInCompose,
        onlyOnContainer: onlyOnContainerShown,
        inBoth,
        changed,
        ...(shown.leftOut ? { labelsLeftOut: true as const } : {}),
      };
    });
    const outsideFiles = shownModel ? outsideLabelFiles(shownModel, service) : [];

    return { service, declaredLabels, replicas, ...(authored ? { authored } : {}), ...(outsideFiles.length > 0 ? { outsideLabelFiles: outsideFiles } : {}) };
  });

  return {
    stackName,
    renderable,
    services,
    partial,
    generatedAt: Date.now(),
  };
}
