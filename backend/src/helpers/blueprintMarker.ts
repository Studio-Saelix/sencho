/**
 * Dependency-neutral blueprint marker parse helpers.
 * Used by BlueprintService and DeployedStackDeletionService without a service import cycle.
 */

export const BLUEPRINT_MARKER_FILENAME = '.blueprint.json';

export interface BlueprintMarker {
  blueprintId: number;
  revision: number;
  lastApplied: number;
  applicationId?: string;
  bindingRevision?: string;
  /**
   * The GitOps generation whose materialization was deployed to this node.
   *
   * This is the only on-node evidence of which generation is actually running.
   * Without it a drift repair cannot prove what it is about to overwrite, so a
   * repair treats its absence as incomplete evidence rather than assuming the
   * target still runs what it acknowledged.
   */
  generationId?: string;
  /** The rollout generation that authorized this deployment, when there was one. */
  rolloutGenerationId?: string;
  /** The artifact set the deployed generation was qualified under. */
  artifactSetId?: string;
  /**
   * The environment files this Blueprint delivered with the deployment. A later
   * apply may remove only these paths, and only while each file still matches
   * the recorded digest, so a file an operator edited is never deleted.
   */
  envInputs?: BlueprintMarkerEnvInput[];
}

export interface BlueprintMarkerEnvInput {
  path: string;
  sha256: string;
}

export function buildBlueprintMarker(input: {
  blueprintId: number;
  revision: number;
  lastApplied: number;
  applicationId?: string;
  bindingRevision?: string;
  generationId?: string;
  rolloutGenerationId?: string;
  artifactSetId?: string;
  envInputs?: BlueprintMarkerEnvInput[];
}): BlueprintMarker {
  const marker: BlueprintMarker = {
    blueprintId: input.blueprintId,
    revision: input.revision,
    lastApplied: input.lastApplied,
  };
  if (input.applicationId !== undefined) marker.applicationId = input.applicationId;
  if (input.bindingRevision !== undefined) marker.bindingRevision = input.bindingRevision;
  if (input.generationId !== undefined) marker.generationId = input.generationId;
  if (input.rolloutGenerationId !== undefined) marker.rolloutGenerationId = input.rolloutGenerationId;
  if (input.artifactSetId !== undefined) marker.artifactSetId = input.artifactSetId;
  if (input.envInputs !== undefined) marker.envInputs = input.envInputs.map((e) => ({ path: e.path, sha256: e.sha256 }));
  return marker;
}

export function parseBlueprintMarker(content: string): BlueprintMarker | null {
  try {
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.blueprintId !== 'number' || typeof obj.revision !== 'number') return null;
    const marker: BlueprintMarker = {
      blueprintId: obj.blueprintId,
      revision: obj.revision,
      lastApplied: typeof obj.lastApplied === 'number' ? obj.lastApplied : 0,
    };
    if (typeof obj.applicationId === 'string') marker.applicationId = obj.applicationId;
    if (typeof obj.bindingRevision === 'string') marker.bindingRevision = obj.bindingRevision;
    // Absent generation fields are tolerated so markers written before the
    // fields existed still parse. A repair reads their absence as incomplete
    // evidence rather than as a match.
    if (typeof obj.generationId === 'string') marker.generationId = obj.generationId;
    if (typeof obj.rolloutGenerationId === 'string') marker.rolloutGenerationId = obj.rolloutGenerationId;
    if (typeof obj.artifactSetId === 'string') marker.artifactSetId = obj.artifactSetId;
    const envInputs = parseMarkerEnvInputs(obj.envInputs);
    if (envInputs) marker.envInputs = envInputs;
    return marker;
  } catch {
    return null;
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Mistyped entries make the whole field absent: a partial list would grant removal authority it never recorded. */
function parseMarkerEnvInputs(raw: unknown): BlueprintMarkerEnvInput[] | null {
  if (!Array.isArray(raw)) return null;
  const out: BlueprintMarkerEnvInput[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return null;
    const { path, sha256 } = entry as Record<string, unknown>;
    if (typeof path !== 'string' || path.length === 0 || typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) return null;
    out.push({ path, sha256 });
  }
  return out;
}
