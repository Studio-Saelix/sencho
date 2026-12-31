/**
 * Effective Service Model: per-service facts that service-scoped update and
 * restore key off of (declared image, build presence, expected replica
 * count, dependencies, healthcheck presence), derived from the
 * FULLY-MERGED effective model (`docker compose config --format json`)
 * instead of a single compose file, so a multi-file Git source's overrides
 * are always reflected.
 *
 * Fail closed: unlike the read-only facts readers in this module family
 * (effectiveAnatomy, storage inventory, etc.), this model backs mutation and
 * readiness decisions, so a render failure must never fall back to a
 * root-file parse. A caller that mutates or gates on `renderable: false`
 * would risk pulling the wrong image or under/over-recreating replicas
 * against a stale guess.
 *
 * Reads only the structural fields a mutation needs; it never reads
 * `environment`, `command`, `entrypoint`, `labels`, `secrets`, or `configs`.
 * `readEffectiveStackFacts` hands the same render to the Sencho label resolver,
 * which stays the only reader of `labels`.
 */
import { ComposeService } from './ComposeService';
import { hookImages } from './candidateImage';
import { DeploySpecRefusedError } from '../utils/authoredComposeArgs';
import { parseMissingRequiredVars } from '../helpers/envVarParse';
import { isComposeHealthcheckActive } from '../helpers/healthcheckPresence';
import { getErrorMessage } from '../utils/errors';
import { redactSensitiveText, sanitizeForLog } from '../utils/safeLog';
import { resolveSenchoLabels, type SenchoLabelResolution } from '../helpers/senchoLabels';

const MAX_RENDER_ERROR = 600;

export interface EffectiveServiceSpec {
  name: string;
  declaredImage: string | null;
  hasBuild: boolean;
  /**
   * Compose's own `pull_policy` for this service, or null when the service does
   * not declare one. A plain `up` fetches the image for `always`, `daily`,
   * `weekly` and `every_*`, which is why the deploy gate reads it: those services
   * run the registry image, not the one on the node. Absent means the Compose
   * default (`missing`), which pulls only when the image is not on the node.
   */
  pullPolicy?: string | null;
  /**
   * The service-level `platform` override, when declared. Compose resolves the
   * registry image and runs the container for this platform, which can differ
   * from the node's own, so the gate must resolve the same variant Compose will.
   */
  platform?: string | null;
  /** The images of its `pre_start` hooks, other than its own. Set only when it has one. */
  hookImages?: string[];
  /** May be 0 (explicit `scale: 0` or `deploy.replicas: 0`); defaults to 1 when neither is set, matching Compose's own default. */
  expectedReplicas: number;
  dependsOn: string[];
  hasHealthcheck: boolean;
}

export type EffectiveServiceModelResult =
  | {
      renderable: true;
      services: EffectiveServiceSpec[];
      /**
       * Compose's project name from the rendered model. A build-only service
       * runs an image Compose generates as `<project>-<service>`, which is what
       * `config --images` names without any service declaring it.
       */
      projectName?: string | null;
      /** The images its jobs name. Set only when it has one. */
      jobImages?: string[];
    }
  | { renderable: false; code: 'effective_model_render_failed'; error: string; variables?: string[] };

function asString(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  return undefined;
}

function asNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return undefined;
}

/**
 * `depends_on` always renders as a map keyed by target service name (Compose
 * normalizes the short list form into the same map shape), so a plain key
 * extraction covers both authoring styles; the list branch is a defensive
 * fallback for a hand-built fixture.
 */
function dependsOnNames(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(asString).filter((s): s is string => s !== undefined);
  }
  if (value && typeof value === 'object') return Object.keys(value as Record<string, unknown>);
  return [];
}

/**
 * Expected replica count mirrors Compose's own `ServiceConfig.GetScale()`:
 * the top-level `scale` field wins when set (Compose keeps it in sync with
 * `deploy.replicas`), else `deploy.replicas`, else the Compose default of 1.
 */
function expectedReplicasOf(svc: Record<string, unknown>, deploy: Record<string, unknown> | undefined): number {
  return asNumber(svc.scale) ?? asNumber(deploy?.replicas) ?? 1;
}

function parseServiceSpec(name: string, raw: unknown): EffectiveServiceSpec {
  const svc = (raw ?? {}) as Record<string, unknown>;
  const deploy = (svc.deploy && typeof svc.deploy === 'object') ? svc.deploy as Record<string, unknown> : undefined;
  const healthcheck = svc.healthcheck;
  const hasHealthcheck = isComposeHealthcheckActive(healthcheck);
  const hooks = hookImages(svc.pre_start, '').filter((image) => image !== '' && image !== svc.image);
  return {
    name,
    declaredImage: asString(svc.image) ?? null,
    hasBuild: !!svc.build && typeof svc.build === 'object',
    pullPolicy: asString(svc.pull_policy) ?? null,
    platform: asString(svc.platform) ?? null,
    ...(hooks.length > 0 ? { hookImages: hooks } : {}),
    expectedReplicas: expectedReplicasOf(svc, deploy),
    dependsOn: dependsOnNames(svc.depends_on),
    hasHealthcheck,
  };
}

/** Parse the raw `docker compose config --format json` output into the per-service specs. Tolerant of missing/garbage fields: an empty or malformed `services` map yields an empty list rather than throwing. */
function parseEffectiveServices(parsed: unknown): EffectiveServiceSpec[] {
  const root = (parsed && typeof parsed === 'object') ? parsed as Record<string, unknown> : {};
  const rawServices = (root.services && typeof root.services === 'object' && !Array.isArray(root.services))
    ? root.services as Record<string, unknown>
    : {};
  return Object.entries(rawServices).map(([name, svc]) => parseServiceSpec(name, svc));
}

/** The images the jobs of the rendered model name. */
function parseJobImages(parsed: unknown): string[] {
  const jobs = (parsed as { jobs?: unknown } | null)?.jobs;
  if (!jobs || typeof jobs !== 'object') return [];
  return Object.values(jobs).flatMap((job: { image?: unknown } | null) => asString(job?.image) ?? []);
}

/** Compose's project name from the rendered model, when it states one. */
function parseProjectName(parsed: unknown): string | null {
  const root = (parsed && typeof parsed === 'object') ? parsed as Record<string, unknown> : {};
  return typeof root.name === 'string' && root.name !== '' ? root.name : null;
}

/**
 * Render the fully-merged effective Compose model for a stack and extract the
 * per-service specs service-scoped update/restore key off of. Mirrors the
 * render-error handling of the other effective-facts readers (redacted,
 * never raw stderr or an exception), but never falls back to a root-file
 * parse: a render failure leaves `renderable: false` with no services, so a
 * caller that skips the `renderable` check cannot silently mutate against a
 * stale or partial model.
 */
export async function buildEffectiveServiceModel(
  nodeId: number,
  stackName: string,
  source?: EffectiveModelSource,
): Promise<EffectiveServiceModelResult> {
  return (await readEffectiveStackFacts(nodeId, stackName, source)).model;
}

/** What to render when it is not the project in the stack folder with its active profiles. */
export interface EffectiveModelSource {
  /** The decrypted copy a deploy from Git runs. */
  stackDirOverride?: string;
  /** Every service, whatever its profile. */
  allProfiles?: boolean;
}

/** The services the stack's files declare, one behind a profile that is off included; empty when they do not render. */
export async function readServiceNamesOfAllProfiles(nodeId: number, stackName: string): Promise<string[]> {
  const { rendered } = await ComposeService.getInstance(nodeId).renderConfig(stackName, { allProfiles: true });
  return rendered === null ? [] : parseEffectiveServices(JSON.parse(rendered)).map((service) => service.name);
}

/** The service model and the Sencho label resolution of one stack, both from the same render. */
export interface EffectiveStackFacts {
  model: EffectiveServiceModelResult;
  /**
   * The label resolution of that render, or null when the render failed, timed
   * out, or did not parse. Null applies no label, exactly as an unrenderable
   * model does for every other label reader.
   */
  labels: SenchoLabelResolution | null;
  /** Sencho refused to hand the inputs to Compose; the refusal keeps its type. */
  refusal?: true;
  /**
   * The render never started because the stored deploy spec is invalid or names a
   * file or context directory outside the stack. Kept apart from `model.error`
   * so callers can answer a stack-property 4xx instead of a render 500.
   */
  stackInputRefusal?: true;
}

function unreadableLabels(result: Awaited<ReturnType<ComposeService['renderConfig']>>): boolean {
  return result.timedOut || result.code !== 0 || !result.rendered;
}

/**
 * One `docker compose config` render for a stack, read twice: into the service
 * model and through the Sencho label resolver. Update scans, rechecks, facts,
 * previews and unattended triggers read both from here, so the services, the
 * image refs, the detection labels and the update policy describe one model.
 */
export async function readEffectiveStackFacts(
  nodeId: number,
  stackName: string,
  source?: EffectiveModelSource,
): Promise<EffectiveStackFacts> {
  try {
    const compose = ComposeService.getInstance(nodeId);
    const result = await (source ? compose.renderConfig(stackName, source) : compose.renderConfig(stackName));
    if (result.rendered !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(result.rendered);
      } catch (parseErr) {
        // A JSON.parse error can quote the start of the text, which can hold a decrypted value here.
        console.warn('[EffectiveServiceModel] Effective model parse failed for %s:',
          sanitizeForLog(stackName),
          source?.stackDirOverride ? 'the render is not JSON' : sanitizeForLog(getErrorMessage(parseErr, 'unknown')));
        return {
          model: {
            renderable: false,
            code: 'effective_model_render_failed',
            error: 'Sencho could not parse the rendered Compose model.',
          },
          labels: null,
        };
      }
      const jobImages = parseJobImages(parsed);
      return {
        model: {
          renderable: true,
          services: parseEffectiveServices(parsed),
          projectName: parseProjectName(parsed),
          ...(jobImages.length > 0 ? { jobImages } : {}),
        },
        labels: unreadableLabels(result) ? null : resolveSenchoLabels(parsed),
      };
    }

    if (result.refusal) {
      return {
        model: { renderable: false, code: 'effective_model_render_failed', error: result.refusal },
        labels: null,
        refusal: true,
      };
    }

    // Raw stderr can echo file content/secrets and is never surfaced; only the
    // names of any missing required variables, otherwise a generic nudge.
    const missing = parseMissingRequiredVars(result.stderr);
    const error = missing.length
      ? `Required variable${missing.length > 1 ? 's' : ''} ${missing.join(', ')} ${missing.length > 1 ? 'have' : 'has'} no value, so the effective model cannot be rendered.`
      : 'Sencho could not render the effective Compose model. Check the compose and env files for a YAML syntax error, an unresolved include or merge, or a required variable with no value.';
    return {
      model: {
        renderable: false,
        code: 'effective_model_render_failed',
        error,
        ...(missing.length > 0 ? { variables: missing } : {}),
      },
      labels: null,
    };
  } catch (err) {
    // Spawn failure (docker unavailable), or an unexpected throw before/inside the
    // render. Leave a sanitized breadcrumb so a non-spawn bug is not invisible, then
    // redact the surfaced message defensively.
    console.warn('[EffectiveServiceModel] Render failed for %s:',
      sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(err, 'unknown')));
    if (err instanceof DeploySpecRefusedError) {
      // The refusal happens before `docker compose` runs and carries only the
      // stack name and the offending path, so its own text is safe to surface.
      return {
        model: { renderable: false, code: 'effective_model_render_failed', error: err.message },
        labels: null,
        stackInputRefusal: true,
      };
    }
    const error = redactSensitiveText(getErrorMessage(err, 'docker compose could not be started.')).slice(0, MAX_RENDER_ERROR).trim()
      || 'Sencho could not run docker compose on this node.';
    return { model: { renderable: false, code: 'effective_model_render_failed', error }, labels: null };
  }
}
