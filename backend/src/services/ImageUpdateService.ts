import path from 'path';
import YAML from 'yaml';
import { CronExpressionParser } from 'cron-parser';
import DockerController from './DockerController';
import { DatabaseService, type StackCheckStatus, type StackServiceStatus, type StackUpdateUnattendedPolicy } from './DatabaseService';
import { evaluateUpdatePolicyPair, toUnattendedStatusPolicy } from './updatePolicy';
import { FileSystemService } from './FileSystemService';
import { RegistryService } from './RegistryService';
import { NodeRegistry } from './NodeRegistry';
import { NotificationService } from './NotificationService';
import { sanitizeNotificationMessage } from '../utils/notificationMessage';
import { hookImages } from './candidateImage';
import { configIdForLocalBuild, parseImageRef, selectLocalRepoDigests } from './registry-api';
import { isImageId } from './imageReferenceKind';
import { detectImageUpdate, type ImageUpdateDetectResult, type PreviewImageCheckStatus } from './imageUpdateDetect';
import { isDebugEnabled } from '../utils/debug';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import { sanitizeReasonText } from '../helpers/remoteReply';
import { isPreStartHookContainer } from '../helpers/preStartHook';
import { readEffectiveStackFacts, type EffectiveStackFacts } from './effectiveServiceModel';
import {
    applyIgnoreToCheck,
    checkResultFromDetection,
    directiveFor,
    directivesFromFacts,
    directivesFromResolution,
    uncheckedRefs,
    type DetectionDirectives,
    type ServiceDetectionDirective,
} from './updateDetectionDirectives';
import { invalidateFleetUpdateCache } from '../helpers/fleetUpdateCache';
import type { ImageUpdateStackFacts } from './imageUpdateFacts';

const BACKFILL_KEY = 'image_update_notifications_backfilled';

/** Operator-facing reason when a stack's Compose file could not be read during an image check. */
const COMPOSE_READ_FAILED_ERROR =
    'Sencho could not read the Compose file, so the image update check is incomplete. Check that the file exists and is readable, then re-run the check.';
/** Operator-facing reason when a stack's Compose file could not be parsed during an image check. */
const COMPOSE_PARSE_FAILED_ERROR =
    'Sencho could not parse the Compose file, so the image update check is incomplete. Fix the Compose file and re-run the check.';
/** Client-safe reason for a failed effective render; the detail stays in the log. */
const COMPOSE_RENDER_FAILED_ERROR =
    "Sencho could not render the stack's effective Compose model, so the image update check is incomplete. Check the Compose files and env values, then re-run the check.";
const EFFECTIVE_RENDER_FAILURE_REASONS: Record<string, string> = {
    effective_model_render_failed: COMPOSE_RENDER_FAILED_ERROR,
};

/** Post-update scanner reconciliation outcome for a single stack. */
export type StackRecheckOutcome =
    | 'cleared'
    | 'still_present'
    | 'verification_incomplete'
    | 'verification_failed';

export interface StackRecheckResult {
    outcome: StackRecheckOutcome;
    /** Present when the update condition remains or could not be verified. */
    warning: string | null;
}

export const UPDATE_STILL_PRESENT_WARNING =
    'The update command completed, but Sencho still detects an available image update.';

export const UPDATE_VERIFICATION_INCOMPLETE_WARNING =
    'The update command completed, but Sencho could not fully verify whether an image update remains.';

// Mirrored verbatim in GENERIC_POST_UPDATE_WARNINGS in
// frontend/src/components/EditorLayout/hooks/useStackActions.ts; keep the copy in sync.
export const UPDATE_DIGEST_UNCHANGED_WARNING =
    'The update command completed, but the image digest was not updated. Your Docker daemon may cache older content through a registry mirror, or the container may still be pinned to the previous image. Check your daemon configuration or recreate the container with --force-recreate.';

/** Warning when a service-scoped update cleared the target but siblings still need updates. */
export function otherServicesStillPresentWarning(updatedService: string, otherServices: string[]): string {
    return `The update for "${updatedService}" completed, but Sencho still detects an available image update on ${formatServiceList(otherServices)}.`;
}

function formatServiceList(names: string[]): string {
    if (names.length <= 1) return names[0] ?? '';
    if (names.length === 2) return `${names[0]} and ${names[1]}`;
    return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

export interface RecheckStackOptions {
    /** When set after a service-scoped update, attribution prefers siblings over daemon blame. */
    updatedService?: string;
    /**
     * Post-operation verification: derive the outcome from the raw registry
     * evidence the operation pulled, not from the label-filtered reporting
     * state. A skipped candidate that did not move still fails verification.
     */
    verification?: boolean;
}

export interface ImageCheckResult {
    hasUpdate: boolean;
    /** Same-tag registry digest drift; Compose pull can apply without pin change. */
    digestUpdate?: boolean;
    /** Higher semver tag exists; UI may show it but Compose auto-apply cannot pin it. */
    tagUpdate?: boolean;
    /** Detector authority; consumed by reduceServiceStatus / writeStackUpdateStatus. */
    checkStatus?: PreviewImageCheckStatus;
    error?: string;
    /**
     * The image is not registry-backed (locally built, or a bare digest ref
     * with no resolvable tag), so update status is not applicable. Distinct
     * from `error`: such an image must be excluded from a stack's pass/fail
     * tally rather than counted as a failed or up-to-date check.
     */
    notCheckable?: boolean;
    /**
     * The detection behind this result, when it came from the registry. The
     * update detection labels read the pending candidates from it.
     */
    detection?: ImageUpdateDetectResult;
}

/**
 * Normalize check authority for reduction. Test stubs / older callers may omit
 * checkStatus: error means failed, else ok.
 */
export function normalizeImageCheckStatus(r: ImageCheckResult): PreviewImageCheckStatus {
    if (r.notCheckable) return 'not_checkable';
    if (r.checkStatus) return r.checkStatus;
    if (r.error) return 'failed';
    return 'ok';
}

/**
 * Snapshot of the scanner returned by GET /api/image-updates/status.
 * Units differ by field: `intervalMinutes` / `manualCooldownMinutes` are
 * minutes, `manualCooldownRemainingMs` is milliseconds. `manualCooldownMinutes`
 * is the fixed cooldown ceiling; `manualCooldownRemainingMs` is the live
 * remaining time (0 when a manual refresh is allowed). `lastCheckedAt` /
 * `nextCheckAt` are epoch-ms or null ("never checked" / "not scheduled");
 * `nextCheckAt` is meaningless while `checking` is true.
 * `mode` is the active scheduling mode; `cronExpression` is the 5-field
 * expression when mode is 'cron', null otherwise or when unconfigured.
 * `enabled` is whether background image-update detection is armed; always
 * present on current nodes, optional on the wire for older remotes.
 */
export interface ImageUpdateStatus {
    checking: boolean;
    intervalMinutes: number;
    lastCheckedAt: number | null;
    nextCheckAt: number | null;
    manualCooldownMinutes: number;
    manualCooldownRemainingMs: number;
    mode: 'interval' | 'cron';
    cronExpression: string | null;
    sidebarIndicators: boolean;
    enabled: boolean;
    /**
     * Why the most recent scan attempt could not finish, null when it did.
     * Present so a node-level discovery failure cannot look like a fresh,
     * successful check. Optional on the wire for older remotes.
     */
    lastCheckError?: string | null;
    /** Epoch-ms of that aborted attempt, null when none. Optional for older remotes. */
    lastCheckErrorAt?: number | null;
}

// ─── Compose file helpers ────────────────────────────────────────────────────

export function loadDotEnv(content: string): Record<string, string> {
    const vars: Record<string, string> = {};
    for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx < 1) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        let val = trimmed.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        vars[key] = val;
    }
    return vars;
}

export interface ComposeServiceImage {
    service: string;
    image: string;
}

export interface ComposeImageParseResult {
    images: ComposeServiceImage[];
    /**
     * Why the document could not be read as a Compose file, or null. Callers
     * that report check status distinguish an unreadable file from one that
     * legitimately declares no pullable image.
     */
    error: string | null;
}

/**
 * Parse a Compose file into its service/image pairs, keeping the failure rather
 * than swallowing it. `extractServiceImagesFromCompose` keeps the historical
 * empty-list behavior for callers that only need best-effort references; image
 * update checks use this result so an unparseable file cannot look empty-clean.
 * The images of `pre_start` hooks are read with `hooks`. An image given by its
 * ID has no tag that can move, so it is left out unless the caller asks for
 * `imageIds`.
 */
export function parseComposeServiceImages(
    yamlContent: string,
    envVars: Record<string, string>,
    { hooks = false, imageIds = false }: { hooks?: boolean; imageIds?: boolean } = {},
): ComposeImageParseResult {
    let parsed: unknown;
    try {
        parsed = YAML.parse(yamlContent);
    } catch {
        return { images: [], error: COMPOSE_PARSE_FAILED_ERROR };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { images: [], error: COMPOSE_PARSE_FAILED_ERROR };
    }
    const services = (parsed as Record<string, unknown>).services;
    if (!services || typeof services !== 'object' || Array.isArray(services)) {
        return { images: [], error: COMPOSE_PARSE_FAILED_ERROR };
    }

    const out: ComposeServiceImage[] = [];
    for (const [service, svc] of Object.entries(services as Record<string, unknown>)) {
        if (!svc || typeof svc !== 'object') continue;
        const { image, pre_start } = svc as Record<string, unknown>;
        for (const raw of hooks ? [image, ...hookImages(pre_start, '')] : [image]) {
            if (!raw || typeof raw !== 'string') continue;

            let ref = raw.replace(
                /\$\{([^}]+)\}/g,
                (_: string, expr: string) => {
                    const defaultMatch = expr.match(/^([^:-]+)(?::?-)(.+)$/);
                    if (defaultMatch) {
                        return envVars[defaultMatch[1]] ?? defaultMatch[2];
                    }
                    return envVars[expr] ?? '';
                }
            );

            ref = ref.trim();
            if (!ref || ref.includes('${') || (!imageIds && isImageId(ref))) continue;
            out.push({ service, image: ref });
        }
    }
    return { images: out, error: null };
}

export function extractServiceImagesFromCompose(
    yamlContent: string,
    envVars: Record<string, string>,
): ComposeServiceImage[] {
    return parseComposeServiceImages(yamlContent, envVars).images;
}

export function extractImagesFromCompose(
    yamlContent: string,
    envVars: Record<string, string>,
): string[] {
    return extractServiceImagesFromCompose(yamlContent, envVars).map(e => e.image);
}

/**
 * Extract service images from a `docker compose config --format json` render.
 * The render is already merged + interpolated, so no env substitution is needed.
 */
export function extractServiceImagesFromRenderedConfig(renderedJson: string): ComposeServiceImage[] {
    let parsed: { services?: Record<string, { image?: unknown }> };
    try {
        parsed = JSON.parse(renderedJson);
    } catch {
        return [];
    }
    if (!parsed?.services || typeof parsed.services !== 'object') return [];
    const out: ComposeServiceImage[] = [];
    for (const [service, svc] of Object.entries(parsed.services)) {
        const raw = svc?.image;
        if (!raw || typeof raw !== 'string') continue;
        const ref = raw.trim();
        if (!ref || ref.startsWith('sha256:')) continue;
        out.push({ service, image: ref });
    }
    return out;
}

/**
 * Service-name -> image refs for a stack. For a Git stack with an applied
 * multi-file / context-dir spec, this comes from the effective merged model
 * (docker compose config), so a service/image declared only in an override file
 * is included. Returns null for single-file / non-git stacks (and on a render
 * failure) so the caller falls back to its existing single-file compose parse.
 */
export async function loadEffectiveServiceImages(nodeId: number, stackName: string): Promise<ComposeServiceImage[] | null> {
    const spec = DatabaseService.getInstance().getGitSource(stackName)?.applied_deploy_spec;
    if (!spec || spec.files.length === 0) return null;
    // Lazy import to avoid a static module cycle (ComposeService is a heavy hub).
    const { ComposeService } = await import('./ComposeService');
    const rendered = await ComposeService.getInstance(nodeId).renderConfig(stackName);
    if (!rendered.rendered) {
        // The effective render failed (unset var, bad include, timeout, output cap).
        // Falling back to the root-compose parse misses override-only images, so log
        // the reason; without this the degradation is invisible to the operator.
        console.warn(
            `[ImageUpdateService] effective image render failed for "${sanitizeForLog(stackName)}" (code=${rendered.code} timedOut=${rendered.timedOut}); falling back to root-compose parse: ${sanitizeForLog(rendered.stderr)}`,
        );
        return null;
    }
    return extractServiceImagesFromRenderedConfig(rendered.rendered);
}

/** True when a service declares a non-empty `build:` section (string path or object). */
function serviceHasBuild(build: unknown): boolean {
    if (build === undefined || build === null) return false;
    if (typeof build === 'string') return build.trim().length > 0;
    if (typeof build === 'object') return Object.keys(build as Record<string, unknown>).length > 0;
    return false;
}

/** Service names that declare `build:` in raw compose YAML (single-file path). */
export function extractBuildServicesFromCompose(yamlContent: string): string[] {
    let parsed: Record<string, unknown>;
    try {
        parsed = YAML.parse(yamlContent) as Record<string, unknown>;
    } catch {
        return [];
    }
    if (!parsed?.services || typeof parsed.services !== 'object') return [];

    const out: string[] = [];
    for (const [service, svc] of Object.entries(parsed.services as Record<string, unknown>)) {
        if (!svc || typeof svc !== 'object') continue;
        if (serviceHasBuild((svc as Record<string, unknown>).build)) {
            out.push(service);
        }
    }
    return out;
}

/**
 * Service names with a `build:` section from a `docker compose config --format json`
 * render (merged + interpolated; no env substitution needed).
 */
export function extractBuildServicesFromRenderedConfig(renderedJson: string): string[] {
    let parsed: { services?: Record<string, { build?: unknown }> };
    try {
        parsed = JSON.parse(renderedJson);
    } catch {
        return [];
    }
    if (!parsed?.services || typeof parsed.services !== 'object') return [];
    const out: string[] = [];
    for (const [service, svc] of Object.entries(parsed.services)) {
        if (serviceHasBuild(svc?.build)) out.push(service);
    }
    return out;
}

/**
 * Resolved build-service names for any stack. The effective model is the one
 * source, so a build declared by an include, override, or extends entry is
 * built (and its registry image skipped) on every stack, not only a Git one.
 * An unrenderable model still falls back to the root compose file.
 */
export async function loadStackBuildServices(nodeId: number, stackName: string): Promise<string[]> {
    const facts = await readEffectiveStackFacts(nodeId, stackName);
    if (facts.model.renderable) {
        return facts.model.services.filter(service => service.hasBuild).map(service => service.name);
    }

    const fs = FileSystemService.getInstance(nodeId);
    const composeContent = await fs.getStackContent(stackName);
    return extractBuildServicesFromCompose(composeContent);
}

/** True for a Git stack deployed from a multi-file / context-dir spec, whose images come from the effective model. */
function hasAppliedMultiFileSpec(stackName: string): boolean {
    const spec = DatabaseService.getInstance().getGitSource(stackName)?.applied_deploy_spec;
    return !!spec && spec.files.length > 0;
}

/**
 * The effective render is the authoritative Compose evidence, including
 * included files, overrides and render-time validation. When it fails the check
 * is incomplete even if the root file still parses, and the reason must say so
 * instead of looking like a clean stack.
 *
 * The detail is kept in the server log, and the reason carries only what is safe
 * and actionable: the structured required-variable names when the render
 * reported them, otherwise the detail with host paths and credentials stripped.
 * A long but safe diagnosis is never replaced by a generic line.
 */
const COMPOSE_RENDER_FAILED_PREFIX =
    "Sencho could not render the stack's effective Compose model, so the image update check is incomplete.";

function renderFailureVariables(detail: string | undefined): string[] {
    if (!detail) return [];
    const names = new Set<string>();
    const listed = /required variables?\s+(.+?)\s+(?:has|have)\s+no value/i.exec(detail);
    if (listed) {
        for (const raw of listed[1].split(/\s*,\s*|\s+and\s+/)) {
            const name = raw.replace(/["'`]/g, '').trim();
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) names.add(name);
        }
    }
    for (const match of detail.matchAll(/required variable\s+\\?"?([A-Za-z_][A-Za-z0-9_]*)\\?"?\s+is missing/gi)) {
        names.add(match[1]);
    }
    return [...names];
}

function composeRenderFailedError(
    where: string,
    code: string,
    detail: string | undefined,
    variables?: string[],
): string {
    if (detail) {
        console.warn(
            '[ImageUpdateService] Effective render failed for %s (%s): %s',
            sanitizeForLog(where), sanitizeForLog(code), sanitizeForLog(detail),
        );
    }
    const names = variables && variables.length > 0
        ? [...new Set(variables.filter(name => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)))]
        : renderFailureVariables(detail);
    if (names.length > 0) {
        const list = names.length > 1 ? `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}` : names[0];
        return `${COMPOSE_RENDER_FAILED_PREFIX} Required variable${names.length > 1 ? 's' : ''} ${list} ${names.length > 1 ? 'have' : 'has'} no value. Check the Compose files and env values, then re-run the check.`;
    }
    const safeDetail = detail ? sanitizeReasonText(detail) : '';
    if (safeDetail) {
        return safeDetail.startsWith(COMPOSE_RENDER_FAILED_PREFIX)
            ? safeDetail
            : `${COMPOSE_RENDER_FAILED_PREFIX} ${safeDetail}`;
    }
    return EFFECTIVE_RENDER_FAILURE_REASONS[code] ?? COMPOSE_RENDER_FAILED_ERROR;
}

// ─── Per-service reduction (model-based status) ─────────────────────────────

export interface ServiceReduction {
    status: StackServiceStatus;
    confirmedUpdateThisRun: boolean;
}

export function reduceServiceStatus(
    service: string,
    declaredImage: string | null,
    runtimeImages: string[],
    imageUpdateMap: Map<string, ImageCheckResult>,
    prior: StackServiceStatus | undefined,
    directive?: ServiceDetectionDirective,
): ServiceReduction {
    const dedupedRuntime = [...new Set(runtimeImages)].sort();
    const refs = new Set<string>();
    if (declaredImage) refs.add(declaredImage);
    for (const ref of dedupedRuntime) refs.add(ref);

    // Checks off: nothing is reported for this service, whatever the image
    // shows for another service that shares it.
    if (directive && !directive.check) {
        return {
            status: {
                service,
                image: declaredImage,
                ...(dedupedRuntime.length > 0 ? { runtimeImages: dedupedRuntime } : {}),
                hasUpdate: false,
                checkStatus: 'not_checkable',
                lastError: null,
                detection: 'off',
            },
            confirmedUpdateThisRun: false,
        };
    }

    if (refs.size === 0) {
        return {
            status: { service, image: declaredImage, hasUpdate: false, checkStatus: 'not_checkable', lastError: null },
            confirmedUpdateThisRun: false,
        };
    }

    const ignore = directive?.ignore ?? [];
    let skipped = false;
    // The refs whose pending candidates this check skipped, so a confirmed
    // Security finding on a different runtime ref is not attributed to them.
    const ignoredRefs: string[] = [];
    const checkableResults: ImageCheckResult[] = [];
    for (const ref of refs) {
        const raw = imageUpdateMap.get(ref);
        if (!raw) continue;
        if (normalizeImageCheckStatus(raw) === 'not_checkable') continue;
        const applied = applyIgnoreToCheck(ref, raw, ignore);
        if (applied.ignored) {
            skipped = true;
            if (!applied.result.hasUpdate) ignoredRefs.push(ref);
        }
        checkableResults.push(applied.result);
    }

    if (checkableResults.length === 0) {
        return {
            status: { service, image: declaredImage, hasUpdate: false, checkStatus: 'not_checkable', lastError: null },
            confirmedUpdateThisRun: false,
        };
    }

    const statuses = checkableResults.map(normalizeImageCheckStatus);
    const failed = checkableResults.filter((_, i) => statuses[i] === 'failed');
    const partial = checkableResults.filter((_, i) => statuses[i] === 'partial');
    const confirmedUpdateThisRun = checkableResults.some(
        (r, i) => statuses[i] === 'ok' && r.hasUpdate === true,
    );
    // A skipped update is never carried over from an earlier check, but another
    // ref's uncertainty is: dropping the positive because a distinct runtime
    // ref timed out would report a failed check as a clean skip.
    const priorHasUpdate = skipped && statuses.every(status => status === 'ok')
        ? false
        : (prior?.hasUpdate ?? false);

    if (failed.length === checkableResults.length) {
        return {
            status: {
                service,
                image: declaredImage,
                ...(dedupedRuntime.length > 0 ? { runtimeImages: dedupedRuntime } : {}),
                hasUpdate: priorHasUpdate,
                checkStatus: 'failed',
                lastError: failed[0].error ?? 'Update check failed',
            },
            confirmedUpdateThisRun: false,
        };
    }

    const checkStatus: StackServiceStatus['checkStatus'] =
        failed.length > 0 || partial.length > 0 ? 'partial' : 'ok';
    const uncertain = [...partial, ...failed];
    const lastError = uncertain.length > 0 ? (uncertain[0].error ?? null) : null;
    const hasUpdate = checkStatus === 'partial'
        ? (confirmedUpdateThisRun || priorHasUpdate)
        : confirmedUpdateThisRun;

    return {
        status: {
            service,
            image: declaredImage,
            ...(dedupedRuntime.length > 0 ? { runtimeImages: dedupedRuntime } : {}),
            hasUpdate,
            checkStatus,
            lastError,
            ...(ignoredRefs.length > 0 ? { ignoredRefs: [...ignoredRefs].sort() } : {}),
            // `ignored` is a clean reporting state. A partial check stays
            // partial even when one candidate was skipped, so Security never
            // reads a timeout as a confirmed skip.
            ...(skipped && !hasUpdate && ignoredRefs.length > 0 && checkStatus === 'ok'
                ? { detection: 'ignored' as const }
                : {}),
        },
        confirmedUpdateThisRun,
    };
}

/** Every service of a rendered model reduced under its detection directive. */
function reduceModelServices(
    services: readonly { name: string; declaredImage: string | null }[],
    runtimeByService: Map<string, string[]>,
    imageUpdateMap: Map<string, ImageCheckResult>,
    priorByService: Map<string, StackServiceStatus>,
    directives: DetectionDirectives,
): StackServiceStatus[] {
    return services.map((spec) => reduceServiceStatus(
        spec.name,
        spec.declaredImage,
        runtimeByService.get(spec.name) ?? [],
        imageUpdateMap,
        priorByService.get(spec.name),
        directiveFor(directives, spec.name),
    ).status);
}

/** The refs a rendered stack uses, by service, with the refs only checks-off services use. */
function stackRefs(
    services: readonly { name: string; declaredImage: string | null }[],
    runtimeByService: Map<string, string[]>,
    directives: DetectionDirectives,
): { all: Set<string>; unchecked: Set<string> } {
    const owned = services.map(spec => ({
        name: spec.name,
        refs: [...(spec.declaredImage ? [spec.declaredImage] : []), ...(runtimeByService.get(spec.name) ?? [])],
    }));
    return {
        all: new Set(owned.flatMap(entry => entry.refs)),
        unchecked: uncheckedRefs(owned, directives),
    };
}

export function aggregateServiceCheckStatus(services: StackServiceStatus[]): StackCheckStatus {
    if (services.length === 0) return 'ok';
    const checkable = services.filter((s) => s.checkStatus !== 'not_checkable');
    if (checkable.length === 0) return 'ok';
    const failedCount = checkable.filter((s) => s.checkStatus === 'failed').length;
    if (failedCount === checkable.length) return 'failed';
    if (checkable.some((s) => s.checkStatus === 'partial')
        || checkable.some((s) => s.checkStatus === 'failed')) {
        return 'partial';
    }
    return 'ok';
}

export function buildAvailabilityNotifyMessage(stackName: string, services: StackServiceStatus[]): string {
    const named = services.filter((s) => s.hasUpdate).map((s) => s.service).sort();
    if (named.length === 0 || services.length <= 1) {
        return `Stack "${stackName}" has image updates available.`;
    }
    if (named.length === 1) {
        return `Stack "${stackName}" has image updates available for service: ${named[0]}.`;
    }
    return `Stack "${stackName}" has image updates available for services: ${named.join(', ')}.`;
}

function stackStatusLastError(services: StackServiceStatus[]): string | null {
    for (const svc of services) {
        if (svc.checkStatus !== 'not_checkable' && svc.lastError) return svc.lastError;
    }
    return null;
}

// ─── Service ──────────────────────────────────────────────────────────────────

export class ImageUpdateService {
    private static instance: ImageUpdateService;

    /** Per-stack write serialization and generation for stale-writer discard. */
    private stackWriteState = new Map<string, { chain: Promise<void>; generation: number }>();

    private static readonly MIN_INTERVAL_MINUTES = 15;
    private static readonly MAX_INTERVAL_MINUTES = 1440;          // 24 hours
    private static readonly DEFAULT_INTERVAL_MINUTES = 120;       // 2 hours
    private static readonly INTERVAL_SETTING_KEY = 'image_update_check_interval_minutes';
    private static readonly MODE_SETTING_KEY = 'image_update_check_mode';
    private static readonly CRON_SETTING_KEY = 'image_update_check_cron';
    private static readonly ENABLED_SETTING_KEY = 'image_update_checks_enabled';
    /** Bound on the policy render during a check, so one slow render cannot stall a pass. */
    private static readonly JITTER_FRACTION = 0.1;                // ±10% so a fleet does not poll in lockstep
    private static readonly STARTUP_DELAY_MS = 2 * 60 * 1000;    // 2 min after boot

    // A single self-rescheduling timer (replacing the old setInterval): it lets
    // us know nextCheckAt precisely, apply per-run jitter, and reschedule on a
    // settings change without ever leaving two timers running.
    private timer: NodeJS.Timeout | null = null;
    private polling = false;
    // Bumped by stop()/restartPolling(); a tick whose captured generation no
    // longer matches must not re-arm. This is what stops a settings save that
    // lands mid-scan from racing the in-flight tick into a duplicate timer.
    private scheduleGeneration = 0;
    private isRunning = false;
    private remoteRuns = new Map<number, {
        checking: boolean;
        lastManualRefreshAt: number | null;
        lastCheckedAt: number | null;
        lastCheckError: string | null;
        lastCheckErrorAt: number | null;
    }>();
    private checkStartedAt = 0;
    private lastManualRefreshAt = 0;
    // Per-stack recheck cooldown (key: `${nodeId}:${stackName}`). Enforces the
    // same MANUAL_COOLDOWN_MS as the node-wide triggerManualRefresh, and also
    // acts as an in-flight gate: the mark writes before the first await, so a
    // second synchronous check-and-mark on the same event-loop tick sees the
    // first entry and is denied.
    private perStackRecheckAt = new Map<string, number>();
    private lastCheckedAt: number | null = null;   // when the last scan completed
    // A scan that aborts on a node-level failure is not a completed check, so
    // its reason and time are kept apart from lastCheckedAt.
    private lastCheckError: string | null = null;
    private lastCheckErrorAt: number | null = null;
    private nextCheckAt: number | null = null;
    // Initialized at declaration so getStatus() never reports NaN before start()
    // or configureFromSettings() has run (e.g. route tests that skip startServer).
    private intervalMs = ImageUpdateService.DEFAULT_INTERVAL_MINUTES * 60 * 1000;
    private mode: 'interval' | 'cron' = 'interval';
    private cronExpression: string | null = null;
    private static readonly MANUAL_COOLDOWN_MS = 2 * 60 * 1000;  // 2 min between manual triggers
    private static readonly INTER_IMAGE_DELAY_MS = 300;           // be polite to registries
    private static readonly CHECK_TIMEOUT_MS = 5 * 60 * 1000;     // threshold for the "running long" skip warning
    private static readonly SOCKET_TIMEOUT_MS = 30 * 1000;        // per-call cap on Docker socket / filesystem reads

    public static get manualCooldownMinutes(): number {
        return ImageUpdateService.MANUAL_COOLDOWN_MS / (60 * 1000);
    }

    private constructor() { }

    public static getInstance(): ImageUpdateService {
        if (!ImageUpdateService.instance) {
            ImageUpdateService.instance = new ImageUpdateService();
        }
        return ImageUpdateService.instance;
    }

    public start() {
        if (this.timer) return;
        this.configureFromSettings();
        if (!ImageUpdateService.isChecksEnabled()) {
            // Detection opted out: stay stopped across restarts so a boot does
            // not re-arm registry polling until the setting is turned back on.
            this.polling = false;
            this.nextCheckAt = null;
            return;
        }
        this.polling = true;
        // Interval mode keeps the 2-minute post-boot delay before the first check.
        // Cron mode honors its schedule: arm at the next cron fire time so a restart
        // never triggers an out-of-cadence check (e.g. a weekly cron must not run on
        // every boot).
        this.armNext(this.mode === 'cron' ? this.nextDelayMs() : ImageUpdateService.STARTUP_DELAY_MS);
    }

    public stop() {
        this.scheduleGeneration++;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.polling = false;
        this.nextCheckAt = null;
    }

    /**
     * Re-read the configured interval and reschedule the next check at the new
     * cadence without restarting Sencho. Safe to call repeatedly: it always
     * clears the existing timer first and only arms a new one while polling, so
     * it never stacks timers and is a no-op (beyond reconfiguring intervalMs)
     * when the service is stopped or was never started. When checks are
     * disabled, clears nextCheckAt and does not arm.
     */
    public restartPolling(): void {
        this.scheduleGeneration++;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.configureFromSettings();
        if (this.polling && ImageUpdateService.isChecksEnabled()) {
            this.armNext(this.nextDelayMs());
        } else {
            this.nextCheckAt = null;
        }
    }

    /**
     * Whether background image-update detection is enabled. Missing or blank
     * keys default to enabled so upgrades and pre-seed races keep polling.
     */
    public static isChecksEnabled(): boolean {
        try {
            const raw = DatabaseService.getInstance().getGlobalSettings()[ImageUpdateService.ENABLED_SETTING_KEY];
            if (raw == null || String(raw).trim() === '') return true;
            return raw === '1';
        } catch (e) {
            console.warn('[ImageUpdateService] Could not read checks-enabled setting; treating as enabled:', getErrorMessage(e, String(e)));
            return true;
        }
    }

    /**
     * Persist the checks-enabled setting and apply the live transition: stop
     * + clear findings when turning off; start (or re-arm) when turning on.
     * Safe under repeated toggles (scheduleGeneration bump via stop/start).
     */
    public applyChecksEnabled(enabled: boolean): ImageUpdateStatus {
        const db = DatabaseService.getInstance();
        db.updateGlobalSetting(ImageUpdateService.ENABLED_SETTING_KEY, enabled ? '1' : '0');

        if (!enabled) {
            this.stop();
            // Scanner only writes rows for local nodes. Use the local default
            // node ID, not req.nodeId (which may be a remote active node).
            const localNodeId = NodeRegistry.getInstance().getDefaultNodeId();
            db.clearAllStackUpdateStatus(localNodeId);
            invalidateFleetUpdateCache();
            NotificationService.getInstance().broadcastEvent({
                type: 'state-invalidate',
                scope: 'image-updates',
                nodeId: localNodeId,
                action: 'checks-disabled',
                ts: Date.now(),
            });
            return this.getStatus();
        }

        // Re-enable: arm a fresh schedule. start() is a no-op if a timer already
        // exists; when we were fully stopped, start() arms. When somehow still
        // marked polling without a timer, restartPolling re-arms.
        if (!this.timer) {
            this.start();
        } else {
            this.restartPolling();
        }
        return this.getStatus();
    }

    /**
     * Reads image_update_check_interval_minutes into intervalMs, clamped to
     * [15, 1440], falling back to the 2-hour default on a missing, blank,
     * malformed, or unreadable value. Also reads mode and cron expression
     * from global_settings; falls back to interval mode when cron is
     * unconfigured or unparseable.
     */
    public configureFromSettings(): void {
        this.intervalMs = ImageUpdateService.resolveIntervalMinutes() * 60 * 1000;

        const settings = DatabaseService.getInstance().getGlobalSettings();
        const rawMode = settings[ImageUpdateService.MODE_SETTING_KEY];
        this.mode = (rawMode === 'cron') ? 'cron' : 'interval';

        if (this.mode === 'cron') {
            const rawCron = settings[ImageUpdateService.CRON_SETTING_KEY];
            if (typeof rawCron === 'string' && rawCron.trim()) {
                try {
                    const expr = CronExpressionParser.parse(rawCron);
                    expr.next(); // prove the expression can produce a next fire time
                    this.cronExpression = rawCron.trim();
                } catch {
                    console.warn(`[ImageUpdateService] Cron expression is invalid; falling back to interval mode. Expression: "${rawCron}"`);
                    this.mode = 'interval';
                    this.cronExpression = null;
                }
            } else {
                console.warn('[ImageUpdateService] Cron mode is active but no expression is set; falling back to interval mode.');
                this.mode = 'interval';
                this.cronExpression = null;
            }
        } else {
            this.cronExpression = null;
        }
    }

    private static resolveIntervalMinutes(): number {
        const fallback = ImageUpdateService.DEFAULT_INTERVAL_MINUTES;
        try {
            const raw = DatabaseService.getInstance().getGlobalSettings()[ImageUpdateService.INTERVAL_SETTING_KEY];
            // Treat missing/blank as unset; Number('') is 0, which would clamp to
            // the minimum rather than fall back to the default.
            if (raw == null || String(raw).trim() === '') return fallback;
            // Number() (not parseInt) so a malformed value like "15abc" is
            // rejected to the default rather than silently accepted as 15.
            const parsed = Number(raw);
            if (!Number.isInteger(parsed)) return fallback;
            return Math.min(
                ImageUpdateService.MAX_INTERVAL_MINUTES,
                Math.max(ImageUpdateService.MIN_INTERVAL_MINUTES, parsed),
            );
        } catch (e) {
            console.warn('[ImageUpdateService] Could not read interval setting; using default:', getErrorMessage(e, String(e)));
            return fallback;
        }
    }

    private armNext(delayMs: number): void {
        this.nextCheckAt = Date.now() + delayMs;
        const gen = this.scheduleGeneration;
        this.timer = setTimeout(() => { void this.tick(gen); }, delayMs);
    }

    private async tick(gen: number): Promise<void> {
        if (!this.polling || gen !== this.scheduleGeneration) return;
        try {
            await this.check();
        } finally {
            // Only the tick whose generation is still current re-arms. A
            // restartPolling()/stop() that landed during the await bumped the
            // generation and already rescheduled or cleared, so a stale tick
            // bailing here is what keeps exactly one timer alive.
            if (this.polling && gen === this.scheduleGeneration) {
                this.armNext(this.nextDelayMs());
            }
        }
    }

    /**
     * Compute the next check delay. In interval mode this is intervalMs with
     * ±10% jitter. In cron mode the delay is the gap between now and the next
     * cron fire time, with no jitter (the user chose a specific time). Falls
     * back to interval mode if the cron expression cannot be parsed at runtime.
     */
    private nextDelayMs(): number {
        if (this.mode === 'cron' && this.cronExpression) {
            try {
                const expr = CronExpressionParser.parse(this.cronExpression);
                const nextFire = expr.next().toDate().getTime();
                const delay = nextFire - Date.now();
                if (delay <= 0) {
                    // We just passed the fire time; retry in 30 s so the next
                    // .next() call moves to the following occurrence.
                    return 30_000;
                }
                return delay;
            } catch (e) {
                console.warn('[ImageUpdateService] Cron expression became invalid at runtime; falling back to interval mode:', getErrorMessage(e, String(e)));
                this.mode = 'interval';
                this.cronExpression = null;
                // Fall through to interval-based delay below.
            }
        }
        const jitter = this.intervalMs * ImageUpdateService.JITTER_FRACTION;
        return Math.round(this.intervalMs - jitter + Math.random() * 2 * jitter);
    }

    /**
     * Triggers a check immediately, unless detection is disabled, one is already
     * running, or the manual cooldown (MANUAL_COOLDOWN_MS) has not elapsed.
     * Returns false if rate-limited or disabled, true if a check was started.
     * Callers that need to distinguish disabled from rate-limited must check
     * isChecksEnabled() first.
     */
    public triggerManualRefresh(): boolean {
        if (!ImageUpdateService.isChecksEnabled()) {
            return false;
        }
        const now = Date.now();
        if (now - this.lastManualRefreshAt < ImageUpdateService.MANUAL_COOLDOWN_MS) {
            return false;
        }
        this.lastManualRefreshAt = now;
        this.check().catch(e => console.error('[ImageUpdateService] Manual refresh error:', e));
        return true;
    }

    public isChecking(): boolean {
        return this.isRunning;
    }

    public async runRemoteScan(nodeId: number, manual: boolean, scan: () => Promise<void>): Promise<boolean> {
        if (!ImageUpdateService.isChecksEnabled()) return false;
        let state = this.remoteRuns.get(nodeId);
        if (!state) {
            state = {
                checking: false,
                lastManualRefreshAt: null,
                lastCheckedAt: null,
                lastCheckError: null,
                lastCheckErrorAt: null,
            };
            this.remoteRuns.set(nodeId, state);
        }
        const now = Date.now();
        if (state.checking || (manual && state.lastManualRefreshAt !== null
            && now - state.lastManualRefreshAt < ImageUpdateService.MANUAL_COOLDOWN_MS)) return false;
        state.checking = true;
        if (manual) state.lastManualRefreshAt = now;
        try {
            await scan();
            // Only a settled scan is a completed check.
            state.lastCheckedAt = Date.now();
            state.lastCheckError = null;
            state.lastCheckErrorAt = null;
            return true;
        } catch (e) {
            // Keep the prior completed timestamp and saved rows; surface why
            // this attempt could not be presented as a successful check.
            state.lastCheckError = this.scanFailureReason(null, e);
            state.lastCheckErrorAt = Date.now();
            throw e;
        } finally {
            state.checking = false;
        }
    }

    public getRemoteScanStatus(nodeId: number) {
        const status = this.getStatus();
        const state = this.remoteRuns.get(nodeId);
        return {
            enabled: status.enabled, checking: state?.checking ?? false,
            cooldownEndsAt: state?.lastManualRefreshAt == null ? null
                : state.lastManualRefreshAt + ImageUpdateService.MANUAL_COOLDOWN_MS,
            lastCheckedAt: state?.lastCheckedAt ?? null,
            lastCheckError: state?.lastCheckError ?? null,
            lastCheckErrorAt: state?.lastCheckErrorAt ?? null,
            nextRunAt: status.nextCheckAt,
            mode: status.mode, cronExpression: status.cronExpression,
            intervalMinutes: status.intervalMinutes, intervalUnit: 'minutes' as const,
            scannerOwner: 'hub' as const, capability: 'supported' as const,
            sidebarIndicators: status.sidebarIndicators,
        };
    }

    public clearNodeRuntimeMaps(nodeId: number): void {
        this.remoteRuns.delete(nodeId);
        const prefix = `${nodeId}:`;
        for (const key of this.stackWriteState.keys()) {
            if (key.startsWith(prefix)) this.stackWriteState.delete(key);
        }
        for (const key of this.perStackRecheckAt.keys()) {
            if (key.startsWith(prefix)) this.perStackRecheckAt.delete(key);
        }
    }

    /** Milliseconds left on the manual-refresh cooldown; 0 when a refresh is allowed. */
    public getManualCooldownRemainingMs(): number {
        return Math.max(0, this.lastManualRefreshAt + ImageUpdateService.MANUAL_COOLDOWN_MS - Date.now());
    }

    /**
     * Per-stack rate gate for explicit rechecks (idiomatic API calls and the
     * sidebar "Check updates" action). Reuses the same MANUAL_COOLDOWN_MS as the
     * node-wide manual trigger so both surfaces share one cooldown policy without
     * a new knob.
     *
     * Returns true when the recheck is allowed and atomically marks in-flight;
     * returns false when a recheck for this (nodeId, stackName) was started
     * within the cooldown window (including one that is still in-flight, whose
     * mark was written synchronously on the previous event-loop tick before the
     * first await).
     */
    public tryMarkStackRecheck(nodeId: number, stackName: string): boolean {
        const key = `${nodeId}:${stackName}`;
        const now = Date.now();
        const lastAt = this.perStackRecheckAt.get(key) ?? 0;
        if (now - lastAt < ImageUpdateService.MANUAL_COOLDOWN_MS) {
            return false;
        }
        this.perStackRecheckAt.set(key, now);
        return true;
    }

    /** Milliseconds left on the per-stack recheck cooldown; 0 when allowed. */
    public getStackRecheckCooldownRemainingMs(nodeId: number, stackName: string): number {
        const key = `${nodeId}:${stackName}`;
        const lastAt = this.perStackRecheckAt.get(key) ?? 0;
        return Math.max(0, lastAt + ImageUpdateService.MANUAL_COOLDOWN_MS - Date.now());
    }

    /** Clear every per-stack recheck cooldown (test-only). */
    public resetStackRecheckCooldowns(): void {
        this.perStackRecheckAt.clear();
    }

    public getStatus(): ImageUpdateStatus {
        const enabled = ImageUpdateService.isChecksEnabled();
        let sidebarIndicators = false;
        try {
            const settings = DatabaseService.getInstance().getGlobalSettings();
            sidebarIndicators = settings.image_update_sidebar_indicators === '1';
        } catch (e) {
            console.warn('[ImageUpdateService] Failed to read sidebar indicator setting:', e);
        }
        return {
            checking: enabled ? this.isRunning : false,
            intervalMinutes: Math.round(this.intervalMs / (60 * 1000)),
            lastCheckedAt: this.lastCheckedAt,
            lastCheckError: this.lastCheckError,
            lastCheckErrorAt: this.lastCheckErrorAt,
            nextCheckAt: enabled ? this.nextCheckAt : null,
            manualCooldownMinutes: ImageUpdateService.manualCooldownMinutes,
            manualCooldownRemainingMs: this.getManualCooldownRemainingMs(),
            mode: this.mode,
            cronExpression: this.cronExpression,
            sidebarIndicators,
            enabled,
        };
    }

    private static readonly MIN_REMEDIATION_FRESHNESS_MS = 30 * 60 * 1000;
    private static readonly MAX_REMEDIATION_FRESHNESS_MS = 48 * 60 * 60 * 1000;
    private static readonly CRON_CADENCE_FALLBACK_MS = 24 * 60 * 60 * 1000;

    /**
     * Freshness window for Security remediation classification: 2× the
     * expected check cadence. Interval mode uses the live intervalMs. Cron
     * mode uses the gap between two successive fire times (not the unused
     * interval setting). Missing/unparseable cron falls back to 24h. Clamped
     * to [30m, 48h].
     */
    public getRemediationFreshnessWindowMs(): number {
        let cadenceMs = this.intervalMs;
        if (this.mode === 'cron') {
            // Default to 24h; override only when two successive fire times yield a positive gap.
            cadenceMs = ImageUpdateService.CRON_CADENCE_FALLBACK_MS;
            if (this.cronExpression) {
                try {
                    const expr = CronExpressionParser.parse(this.cronExpression);
                    const first = expr.next().toDate().getTime();
                    const second = expr.next().toDate().getTime();
                    const gap = second - first;
                    if (gap > 0) cadenceMs = gap;
                } catch (e) {
                    console.warn(
                        '[ImageUpdateService] Could not derive cron cadence for remediation freshness; using 24h fallback:',
                        getErrorMessage(e, String(e)),
                    );
                }
            }
        }
        const windowMs = 2 * cadenceMs;
        return Math.min(
            ImageUpdateService.MAX_REMEDIATION_FRESHNESS_MS,
            Math.max(ImageUpdateService.MIN_REMEDIATION_FRESHNESS_MS, windowMs),
        );
    }

    // ─── Core check ──────────────────────────────────────────────────────────

    private async check() {
        if (!ImageUpdateService.isChecksEnabled()) {
            if (isDebugEnabled()) {
                console.log('[ImageUpdateService:debug] Checks disabled; skipping scan.');
            }
            return;
        }
        // The finally block is the sole owner of isRunning, so a scan that
        // overruns can never have its lock released out from under it. A
        // previous fixed timer cleared the lock after CHECK_TIMEOUT_MS, which
        // let a manual refresh start a second concurrent check on a healthy but
        // slow scan, duplicating notifications and racing the status writes.
        // Registry calls are bounded (10s) and the Docker/filesystem reads are
        // wrapped in withTimeout, so the scan body always settles and the
        // finally releases the lock; the only thing the guard below protects
        // against is a concurrent trigger arriving mid-scan.
        if (this.isRunning) {
            const elapsedMs = Date.now() - this.checkStartedAt;
            if (elapsedMs >= ImageUpdateService.CHECK_TIMEOUT_MS) {
                console.warn(`[ImageUpdateService] A check has been running for ${Math.round(elapsedMs / 60_000)} minute(s); skipping this trigger. The Docker socket may be unresponsive.`);
            } else if (isDebugEnabled()) {
                console.log('[ImageUpdateService:debug] Check already in progress; skipping this trigger.');
            }
            return;
        }
        this.isRunning = true;
        this.checkStartedAt = Date.now();
        // lastCheckedAt is stamped only after the scan settles, in the shared
        // path, so a manual Recheck and a scheduled tick agree. A skipped
        // concurrent trigger returns above this line and never reaches it.
        console.log('[ImageUpdateService] Starting image update check...');

        const failures: string[] = [];
        try {
            const db = DatabaseService.getInstance();
            await Promise.all(db.getNodes().map(async node => {
                if (!node.id) return;
                try {
                    if (node.type === 'local') {
                        await this.checkNode(node.id, db);
                    } else {
                        const { probeRemoteCapability } = await import('../helpers/remoteCapabilities');
                        if ((await probeRemoteCapability(node.id, 'remote-image-inspect-v1')).kind === 'supported') {
                            const { RemoteImageUpdateService } = await import('./RemoteImageUpdateService');
                            await RemoteImageUpdateService.getInstance().checkRemoteNode(node.id);
                        }
                    }
                } catch (e) {
                    console.error(`[ImageUpdateService] Error on node ${node.name}:`, e);
                    failures.push(this.scanFailureReason(node.name, e));
                }
            }));
            if (failures.length > 0) {
                // Saved rows and the last completed timestamp stay as they were.
                // The failed attempt is reported separately so the UI cannot
                // present it as a fresh, successfully checked node.
                this.lastCheckError = [...new Set(failures)].join(' ');
                this.lastCheckErrorAt = Date.now();
                console.warn('[ImageUpdateService] Image update check did not finish on every node.');
            } else {
                this.lastCheckedAt = Date.now();
                this.lastCheckError = null;
                this.lastCheckErrorAt = null;
                console.log('[ImageUpdateService] Image update check complete.');
            }
        } catch (e) {
            console.error('[ImageUpdateService] Check failed:', e);
            this.lastCheckError = this.scanFailureReason(null, e);
            this.lastCheckErrorAt = Date.now();
        } finally {
            this.isRunning = false;
        }
    }

    /**
     * Operator-facing reason for a node-level scan abort. Selected from the
     * error code only: the raw message and the filesystem cause can carry host
     * paths, so they stay in the server log that captured the throw. The text
     * names only the node and the action available before the next attempt.
     */
    private scanFailureReason(nodeName: string | null, error: unknown): string {
        const where = nodeName ? ` on ${nodeName}` : '';
        const code = (error as { code?: unknown } | null)?.code;
        if (code === 'STACK_UNREADABLE') {
            return `Sencho could not read a stack directory${where}, so the image update check did not finish. Check that the stack directory and its Compose files are readable, then re-run the check.`;
        }
        return `The image update check${where} did not finish. Check that the node is reachable and its stack files are readable, then re-run the check.`;
    }

    private async checkNode(nodeId: number, db: DatabaseService) {
        const docker = DockerController.getInstance(nodeId);
        const fs = FileSystemService.getInstance(nodeId);
        const composeDir = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId));

        // Phase 1: Filesystem discovery (all stacks with compose files). Strict
        // listing matters here: this scan prunes rows for stacks it did not see,
        // so a collapsed read failure must stop the scan instead of looking like
        // every stack was deleted.
        const stacks = await withTimeout(fs.getStacksStrict(), ImageUpdateService.SOCKET_TIMEOUT_MS, 'getStacksStrict');
        const stackImages = new Map<string, Set<string>>();
        for (const name of stacks) stackImages.set(name, new Set());

        if (isDebugEnabled()) {
            console.log(`[ImageUpdateService:debug] Node ${nodeId}: Phase 1 complete - ${stacks.length} stack(s) found`);
        }

        // Reserve write generations before the first observation (the label
        // render below), so a recheck that commits while this scan is still
        // gathering inputs always owns a newer generation and the older scan
        // cannot restore its labels afterwards.
        const writeGenerations = new Map<string, number>();
        for (const stackName of stacks) {
            writeGenerations.set(stackName, this.reserveStackWriteGeneration(nodeId, stackName));
        }

        // Phase 2: one effective-model render per stack (services, image refs,
        // detection labels and update policy all come from it). A successful
        // render is the authoritative image roster: it includes root services,
        // includes, overrides and interpolated names. Only a failed render falls
        // back to the root file, and that fallback cannot make the check clean.
        const stackFacts = new Map<string, EffectiveStackFacts>();
        /** Compose read/parse/render failures by stack, carried into the check status as partial. */
        const stackComposeErrors = new Map<string, string>();
        for (const stackName of stacks) {
            const facts = await readEffectiveStackFacts(nodeId, stackName);
            stackFacts.set(stackName, facts);
            if (facts.model.renderable) {
                this.addDeclaredModelImages(stackName, facts.model.services, stackImages);
                continue;
            }
            const renderError = composeRenderFailedError(
                stackName, facts.model.code, facts.model.error, facts.model.variables,
            );
            if (hasAppliedMultiFileSpec(stackName)) {
                // A stored multi-file spec has no safe root-file fallback:
                // the render failure is the only evidence this check has.
                stackComposeErrors.set(stackName, renderError);
                continue;
            }
            try {
                const content = await withTimeout(fs.getStackContent(stackName), ImageUpdateService.SOCKET_TIMEOUT_MS, 'getStackContent');

                // Load .env for variable resolution (best-effort)
                let envVars: Record<string, string> = {};
                try {
                    const hasEnv = await withTimeout(fs.envExists(stackName), ImageUpdateService.SOCKET_TIMEOUT_MS, 'envExists');
                    if (hasEnv) {
                        const envContent = await withTimeout(fs.getEnvContent(stackName), ImageUpdateService.SOCKET_TIMEOUT_MS, 'getEnvContent');
                        envVars = loadDotEnv(envContent);
                    }
                } catch {
                    // .env file exists but unreadable; continue with process.env only
                }
                // Docker Compose precedence: host env overrides .env
                const merged: Record<string, string> = { ...envVars };
                for (const [k, v] of Object.entries(process.env)) {
                    if (v !== undefined) merged[k] = v;
                }

                const parsed = parseComposeServiceImages(content, merged);
                if (parsed.error) {
                    stackComposeErrors.set(stackName, parsed.error);
                    continue;
                }
                for (const entry of parsed.images) {
                    stackImages.get(stackName)?.add(entry.image);
                }
                // A parseable root does not prove Compose can render it: a
                // missing env_file, include or semantic error still makes this
                // check incomplete. Any images that did resolve are checked, so
                // a confirmed update is preserved, but the row cannot be ok.
                stackComposeErrors.set(stackName, renderError);
            } catch (e) {
                stackComposeErrors.set(stackName, COMPOSE_READ_FAILED_ERROR);
                console.warn(`[ImageUpdateService] Could not read compose for "${stackName}":`, e);
            }
        }

        if (isDebugEnabled()) {
            const composeImageCount = [...stackImages.values()].reduce((sum, s) => sum + s.size, 0);
            console.log(`[ImageUpdateService:debug] Node ${nodeId}: Phase 2 complete - ${composeImageCount} image(s) extracted from compose files`);
        }

        // Phase 3: Container augmentation (captures actual deployed image tags)
        let allContainers: Awaited<ReturnType<DockerController['getAllContainers']>> = [];
        try {
            allContainers = await withTimeout(docker.getAllContainers(), ImageUpdateService.SOCKET_TIMEOUT_MS, 'getAllContainers');
            for (const c of allContainers) {
                // The image of a hook is not one that the stack's services run.
                if (isPreStartHookContainer(c.Labels)) continue;
                // Prefer the pinned project label (== stackName for Sencho-deployed
                // stacks, including multi-file / context-dir ones where
                // --project-directory would otherwise change the working-dir
                // basename). Fall back to the working-dir basename for legacy /
                // non-Sencho containers.
                const project: string | undefined = c.Labels?.['com.docker.compose.project'];
                let stackName: string | null = null;
                if (project && stackImages.has(project)) {
                    stackName = project;
                } else {
                    const workingDir: string | undefined = c.Labels?.['com.docker.compose.project.working_dir'];
                    if (workingDir) {
                        const resolved = path.resolve(workingDir);
                        if (resolved === composeDir || resolved.startsWith(composeDir + path.sep)) {
                            stackName = path.basename(resolved);
                        }
                    }
                }
                if (!stackName) continue;

                const imageRef: string = c.Image ?? '';
                if (!imageRef || imageRef.startsWith('sha256:')) continue;

                // Only augment stacks found on the filesystem
                if (stackImages.has(stackName)) {
                    stackImages.get(stackName)?.add(imageRef);
                }
            }
        } catch (e) {
            console.warn('[ImageUpdateService] Container augmentation failed:', e);
        }

        if (isDebugEnabled()) {
            const totalBeforeDedup = [...stackImages.values()].reduce((sum, s) => sum + s.size, 0);
            console.log(`[ImageUpdateService:debug] Node ${nodeId}: Phase 3 complete - ${totalBeforeDedup} image(s) across all stacks (pre-dedup)`);
        }

        // Phase 4: Deduplicate and check all unique images. The write
        // generations were reserved before the first observation above.
        // A ref that only checks-off services use is not sent to the registry,
        // unless another stack's service still checks it.
        const stackDirectives = new Map<string, DetectionDirectives>();
        const allImages = new Set<string>();
        for (const [stackName, imgs] of stackImages) {
            const facts = stackFacts.get(stackName);
            const directives = directivesFromResolution(facts?.model.renderable ? facts.labels : null);
            stackDirectives.set(stackName, directives);
            const unchecked = facts?.model.renderable && directives.size > 0
                ? stackRefs(facts.model.services, this.runtimeImagesByService(stackName, allContainers), directives).unchecked
                : new Set<string>();
            for (const img of imgs) if (!unchecked.has(img)) allImages.add(img);
            if (isDebugEnabled() && unchecked.size > 0) {
                console.log(`[ImageUpdateService:debug] Stack "${sanitizeForLog(stackName)}": update checks off for ${unchecked.size} image(s); not checked for this stack`);
            }
        }

        const imageUpdateMap = new Map<string, ImageCheckResult>();

        for (const imageRef of allImages) {
            try {
                imageUpdateMap.set(imageRef, await this.checkImage(docker, imageRef));
            } catch (e) {
                console.error(`[ImageUpdateService] Error checking ${sanitizeForLog(imageRef)}:`, sanitizeForLog((e as Error)?.message ?? String(e)));
                // getErrorMessage (not raw String(e)) because this value can surface
                // verbatim in the sidebar tooltip / readiness advisory as lastError.
                imageUpdateMap.set(imageRef, {
                    hasUpdate: false,
                    checkStatus: 'failed',
                    error: getErrorMessage(e, 'Update check failed'),
                });
            }
            await sleep(ImageUpdateService.INTER_IMAGE_DELAY_MS);
        }

        // Read previous state to detect new updates for notifications
        const previousState = db.getStackUpdateStatus(nodeId);

        // One-time backfill: pre-existing has_update rows predate the notification pipeline;
        // treat them as unnotified on first run so users get a catch-up entry per affected stack.
        const isBackfilled = db.getSystemState(BACKFILL_KEY) === '1';

        // Write status for ALL stacks (including those with no pullable images)
        const now = Date.now();
        let updatesFound = 0;
        const newlyUpdated: Array<{ stackName: string; message: string }> = [];
        for (const [stackName] of stackImages) {
            const outcome = await this.writeStackUpdateStatus(
                nodeId,
                stackName,
                stackFacts.get(stackName) ?? null,
                stackComposeErrors.get(stackName) ?? null,
                stackDirectives.get(stackName) ?? directivesFromResolution(null),
                stackImages.get(stackName) ?? new Set(),
                imageUpdateMap,
                previousState,
                now,
                allContainers,
                db,
                writeGenerations.get(stackName) ?? this.reserveStackWriteGeneration(nodeId, stackName),
            );
            if (outcome.committed && outcome.hasUpdate) {
                updatesFound++;
                if (!isBackfilled || !previousState[stackName]) {
                    newlyUpdated.push({ stackName, message: outcome.notifyMessage });
                }
            }
        }

        // Dispatch notifications for stacks that newly have updates
        if (newlyUpdated.length > 0) {
            const notifier = NotificationService.getInstance();
            for (const { stackName, message } of newlyUpdated) {
                try {
                    await notifier.dispatchAlert(
                        'info',
                        'image_update_available',
                        message,
                        { stackName, actor: 'system:image-update' },
                    );
                } catch (e) {
                    console.error(`[ImageUpdateService] Failed to dispatch update notification for "${stackName}":`, e);
                    // Direct DB write to avoid recursing through dispatchAlert if it is what failed.
                    // Key on this instance's own node: the iterated `nodeId` may be a remote's id in the
                    // control plane's DB, and the UI never queries that row (it proxies instead).
                    try {
                        const localNodeId = NodeRegistry.getInstance().getOwnRecordsNodeId();
                        db.addNotificationHistory(localNodeId, {
                            level: 'error',
                            category: 'system',
                            message: sanitizeNotificationMessage(
                                `Failed to notify about image updates for stack "${stackName}": ${getErrorMessage(e, String(e))}`,
                                { composeDir: NodeRegistry.getInstance().getComposeDir(localNodeId) },
                            ),
                            timestamp: Date.now(),
                            actor_username: 'system:image-update',
                        });
                    } catch (dbErr) {
                        console.error('[ImageUpdateService] Failed to record dispatch error:', dbErr);
                    }
                }
            }
        }

        // Mark the backfill flag after the first run so future checks use strict transitions.
        if (!isBackfilled) {
            db.setSystemState(BACKFILL_KEY, '1');
        }

        console.log(`[ImageUpdateService] Node ${nodeId}: checked ${allImages.size} image(s), ${updatesFound} stack(s) with updates`);

        // Prune stale entries for stacks no longer on disk (reuse previousState to avoid extra DB read)
        for (const staleStack of Object.keys(previousState)) {
            if (!stackImages.has(staleStack)) {
                db.clearStackUpdateStatus(nodeId, staleStack);
            }
        }
    }

    /**
     * Re-check a single stack after a service-scoped update or restore, or
     * after a manual full-stack update. On a render failure the prior update
     * fields and the write generation are left untouched, only the fail-closed
     * unattended policy is rewritten, and a verification_failed result is
     * returned.
     */
    public async recheckStack(
        nodeId: number,
        stackName: string,
        options?: RecheckStackOptions,
    ): Promise<StackRecheckResult> {
        // While detection is off, skip registry probes and do not write
        // stack_update_status (avoids stale findings after re-enable).
        if (!ImageUpdateService.isChecksEnabled()) {
            return { outcome: 'cleared', warning: null };
        }
        const generation = this.reserveStackWriteGeneration(nodeId, stackName);
        const db = DatabaseService.getInstance();
        const docker = DockerController.getInstance(nodeId);
        const facts = await readEffectiveStackFacts(nodeId, stackName);
        const model = facts.model;
        if (!model.renderable) {
            // The update result is unknown, but an unattended run fails closed
            // on this same unreadable model. Record that skip without touching
            // the prior update evidence, so the row cannot read "allow".
            await this.withStackWriteLock(nodeId, stackName, generation, () => {
                db.recordUnattendedPolicy(nodeId, stackName, { decision: 'skip', ineligible: [] });
            });
            return {
                outcome: 'verification_failed',
                warning: composeRenderFailedError(stackName, model.code, model.error, model.variables),
            };
        }

        let containers: Array<{ Image?: string; Labels?: Record<string, string> }>;
        try {
            containers = await withTimeout(docker.getAllContainers(), ImageUpdateService.SOCKET_TIMEOUT_MS, 'getAllContainers');
        } catch (e) {
            console.warn(
                '[ImageUpdateService] recheckStack container read failed for %s: %s',
                sanitizeForLog(stackName),
                sanitizeForLog(getErrorMessage(e, 'unknown')),
            );
            // Do not clear or upsert from declared-image-only checks: runtime
            // digests were never observed, so "cleared" would be a false negative.
            // Record the failed observation at this generation so a scan that
            // reserved earlier cannot overwrite it with staler evidence.
            await this.withStackWriteLock(nodeId, stackName, generation, gen => {
                db.recordStackCheckFailure(
                    nodeId, stackName, UPDATE_VERIFICATION_INCOMPLETE_WARNING, Date.now(), undefined, gen,
                );
            }).catch(error => {
                console.warn('[ImageUpdateService] Could not record failed recheck for %s:',
                    sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
            });
            return {
                outcome: 'verification_incomplete',
                warning: UPDATE_VERIFICATION_INCOMPLETE_WARNING,
            };
        }

        const runtimeByService = this.runtimeImagesByService(stackName, containers);
        const directives = directivesFromResolution(facts.labels);
        const { all: refs, unchecked } = stackRefs(model.services, runtimeByService, directives);

        const imageUpdateMap = new Map<string, ImageCheckResult>();
        for (const imageRef of refs) {
            // Verification probes every image the operation would pull, even a
            // ref only checks-off services use; reporting suppression is not
            // evidence that the pull was safe.
            if (!options?.verification && unchecked.has(imageRef)) continue;
            try {
                imageUpdateMap.set(imageRef, await this.checkImage(docker, imageRef));
            } catch (e) {
                imageUpdateMap.set(imageRef, {
                    hasUpdate: false,
                    checkStatus: 'failed',
                    error: getErrorMessage(e, 'Update check failed'),
                });
            }
            await sleep(ImageUpdateService.INTER_IMAGE_DELAY_MS);
        }

        const priorByService = new Map(db.getStackServicesJson(nodeId, stackName).map((s) => [s.service, s]));
        const services = reduceModelServices(model.services, runtimeByService, imageUpdateMap, priorByService, directives);
        const checkStatus = aggregateServiceCheckStatus(services);
        // A build-backed service is built, not pulled, so its registry check
        // cannot decide whether the operation took effect.
        const buildServices = new Set(model.services.filter(spec => spec.hasBuild).map(spec => spec.name));
        const verifiedServices = options?.verification
            ? services.filter(service => !buildServices.has(service.service))
            : services;
        const verificationCheckStatus = options?.verification
            ? aggregateServiceCheckStatus(verifiedServices)
            : checkStatus;
        const verificationHasUpdate = verifiedServices.some(service => service.hasUpdate);
        const hasUpdate = services.some((s) => s.hasUpdate);
        // Every still-present update being a same-tag digest rebuild (no higher
        // semver tag) signals the local content for that image did not move: the
        // daemon may serve a cached/mirrored manifest, or the container may still
        // run the previous image. After a service-scoped update, prefer naming
        // sibling services that still need work over blaming the daemon for the
        // service that was just updated.
        const reportingRefs = new Set(services.filter(s => s.hasUpdate).flatMap(s => [
            ...(s.image ? [s.image] : []), ...(s.runtimeImages ?? []),
        ]));
        const updatingEntries = [...imageUpdateMap.entries()]
            .filter(([ref, r]) => reportingRefs.has(ref) && r.hasUpdate && normalizeImageCheckStatus(r) !== 'not_checkable')
            .map(([, r]) => r);
        const allDigestOnly = hasUpdate && updatingEntries.length > 0
            && updatingEntries.every((r) => r.digestUpdate === true && r.tagUpdate !== true);
        const lastError = stackStatusLastError(services);
        const now = Date.now();

        // The same observation answers "would an unattended update touch this
        // stack", so the Updates view never has to guess.
        const unattendedPolicy = this.unattendedPolicyForStatus(nodeId, stackName, facts);

        const committed = await this.withStackWriteLock(nodeId, stackName, generation, async (gen) => {
            if (checkStatus === 'failed') {
                db.recordStackCheckFailure(nodeId, stackName, lastError ?? 'Update check failed', now, services, gen, unattendedPolicy);
            } else {
                db.upsertStackUpdateStatus(nodeId, stackName, hasUpdate, now, checkStatus, lastError, services, gen, unattendedPolicy);
            }
        });
        // A newer scanner reservation dropped this write; do not report cleared.
        if (!committed) {
            return {
                outcome: 'verification_incomplete',
                warning: UPDATE_VERIFICATION_INCOMPLETE_WARNING,
            };
        }

        if (verificationCheckStatus === 'partial' || verificationCheckStatus === 'failed') {
            return {
                outcome: 'verification_incomplete',
                warning: UPDATE_VERIFICATION_INCOMPLETE_WARNING,
            };
        }
        // Post-operation verification reads the raw comparison, before any skip
        // label cleared the report: a refresh that left the same digest in place
        // is a failed update, not a clean one.
        if (options?.verification) {
            const targetServices = options.updatedService
                ? model.services.filter(spec => spec.name === options.updatedService)
                : model.services;
            const targetRefs = new Set<string>();
            for (const spec of targetServices) {
                // A build-backed service is built instead of pulled, so its
                // registry digest is not expected to move.
                if (spec.hasBuild) continue;
                if (spec.declaredImage) targetRefs.add(spec.declaredImage);
                for (const ref of runtimeByService.get(spec.name) ?? []) targetRefs.add(ref);
            }
            let evidenceUnavailable = false;
            let digestRemains = false;
            for (const ref of targetRefs) {
                const raw = imageUpdateMap.get(ref);
                if (!raw) {
                    evidenceUnavailable = true;
                    continue;
                }
                const rawStatus = normalizeImageCheckStatus(raw);
                if (rawStatus === 'not_checkable') continue;
                if (rawStatus !== 'ok' || raw.detection?.digestError) {
                    evidenceUnavailable = true;
                    continue;
                }
                if (raw.digestUpdate) digestRemains = true;
            }
            if (evidenceUnavailable) {
                return { outcome: 'verification_incomplete', warning: UPDATE_VERIFICATION_INCOMPLETE_WARNING };
            }
            if (digestRemains) {
                return { outcome: 'still_present', warning: UPDATE_DIGEST_UNCHANGED_WARNING };
            }
        }
        if (verificationHasUpdate) {
            const updatedService = options?.updatedService;
            if (updatedService) {
                const staleNames = verifiedServices.filter((s) => s.hasUpdate).map((s) => s.service);
                const siblings = staleNames.filter((name) => name !== updatedService).sort();
                if (!staleNames.includes(updatedService) && siblings.length > 0) {
                    return {
                        outcome: 'still_present',
                        warning: otherServicesStillPresentWarning(updatedService, siblings),
                    };
                }
            }
            return {
                outcome: 'still_present',
                warning: allDigestOnly ? UPDATE_DIGEST_UNCHANGED_WARNING : UPDATE_STILL_PRESENT_WARNING,
            };
        }
        return { outcome: 'cleared', warning: null };
    }

    /**
     * The unattended decision a local status write records, so the Updates view
     * can report a policy skip without guessing. It comes from the render the
     * check already read; a model or label resolution that could not be read
     * records skip, because the unattended run fails closed the same way.
     * `undefined` is only for a non-local target, whose decision is evaluated
     * on its own node and arrives with the facts; this instance must not guess
     * one from its own filesystem.
     */
    private unattendedPolicyForStatus(
        nodeId: number,
        stackName: string,
        facts: EffectiveStackFacts,
    ): StackUpdateUnattendedPolicy | undefined {
        try {
            const node = NodeRegistry.getInstance().getNode(nodeId);
            if (node && node.type !== 'local') return undefined;
        } catch {
            // A registry that cannot answer still leaves the evaluation below
            // free to fail closed; do not turn it into "not evaluated".
        }
        const labels = facts.model.renderable ? facts.labels : null;
        return toUnattendedStatusPolicy(evaluateUpdatePolicyPair(labels, stackName, { scope: 'stack' }));
    }

    public async recordRemoteCheckFailure(nodeId: number, stack: string, generation: number): Promise<void> {
        const db = DatabaseService.getInstance();
        await this.withStackWriteLock(nodeId, stack, generation, gen => {
            const previous = db.getStackUpdateDetail(nodeId)[stack];
            if (!previous) return;
            const services = previous.services?.map(service => ({
                ...service, checkStatus: 'failed' as const, lastError: 'Target update check unavailable',
            }));
            db.recordStackCheckFailure(nodeId, stack, 'Target update check unavailable', Date.now(), services, gen);
        });
    }

    public async commitRemoteObservation(
        nodeId: number,
        facts: ImageUpdateStackFacts,
        imageResults: Map<string, ImageCheckResult>,
        generation: number,
        options?: { verification?: boolean },
    ): Promise<StackRecheckResult> {
        const db = DatabaseService.getInstance();
        const model = facts.model;
        if (!model.renderable) {
            // A render failure is a real observation, not silence: the target
            // could not produce an effective model, so any prior update row is
            // untrustworthy. Record the failure through the same generation
            // chain a normal commit uses, then report verification failure.
            // The target's refusal detail can name a host path on that node, so
            // sanitize it at this boundary and keep only the safe, actionable
            // part (including a missing variable name).
            const reason = composeRenderFailedError(
                `remote node ${nodeId} stack ${facts.name}`, model.code, model.error, model.variables,
            );
            const committed = await this.withStackWriteLock(nodeId, facts.name, generation, gen => {
                db.recordStackCheckFailure(
                    nodeId, facts.name,
                    `Update check failed: ${reason}`,
                    Date.now(), db.getStackServicesJson(nodeId, facts.name).map(service => ({
                        ...service, checkStatus: 'failed' as const, lastError: reason,
                    })), gen,
                    facts.unattendedPolicy,
                );
            });
            if (!committed) return { outcome: 'verification_incomplete', warning: UPDATE_VERIFICATION_INCOMPLETE_WARNING };
            return { outcome: 'verification_failed', warning: UPDATE_VERIFICATION_INCOMPLETE_WARNING };
        }
        const prior = new Map(db.getStackServicesJson(nodeId, facts.name).map(service => [service.service, service]));
        const directives = directivesFromFacts(facts);
        const services = facts.services.map(service => reduceServiceStatus(
            service.name, service.declaredImage, service.runtimeImages, imageResults, prior.get(service.name),
            directiveFor(directives, service.name),
        ).status);
        const checkStatus = aggregateServiceCheckStatus(services);
        const remoteBuildServices = new Set(facts.services.filter(spec => spec.hasBuild).map(spec => spec.name));
        const verifiedServices = options?.verification
            ? services.filter(service => !remoteBuildServices.has(service.service))
            : services;
        const verificationCheckStatus = options?.verification
            ? aggregateServiceCheckStatus(verifiedServices)
            : checkStatus;
        const verificationHasUpdate = verifiedServices.some(service => service.hasUpdate);
        const hasUpdate = services.some(service => service.hasUpdate);
        const lastError = stackStatusLastError(services);
        const committed = await this.withStackWriteLock(nodeId, facts.name, generation, gen => {
            if (checkStatus === 'failed') {
                db.recordStackCheckFailure(
                    nodeId, facts.name, lastError ?? 'Update check failed', Date.now(), services, gen,
                    facts.unattendedPolicy,
                );
            } else {
                db.upsertStackUpdateStatus(
                    nodeId, facts.name, hasUpdate, Date.now(), checkStatus, lastError, services, gen,
                    facts.unattendedPolicy,
                );
            }
        });
        if (!committed || verificationCheckStatus !== 'ok') {
            return { outcome: 'verification_incomplete', warning: UPDATE_VERIFICATION_INCOMPLETE_WARNING };
        }
        // Hub-owned verification also reads the raw evidence: the target's
        // label filter decides what is reported, never whether the pull moved.
        if (options?.verification) {
            const pulledRefs = new Set(facts.services
                .filter(service => !service.hasBuild)
                .flatMap(service => [
                    ...(service.declaredImage ? [service.declaredImage] : []), ...service.runtimeImages,
                ]));
            let evidenceUnavailable = false;
            let digestRemains = false;
            for (const image of facts.images) {
                if (!pulledRefs.has(image.ref)) continue;
                if (image.ref.includes('@') || image.emptyReason === 'not_checkable') continue;
                const raw = imageResults.get(image.ref);
                if (!raw) {
                    evidenceUnavailable = true;
                    continue;
                }
                const rawStatus = normalizeImageCheckStatus(raw);
                if (rawStatus === 'not_checkable') continue;
                if (rawStatus !== 'ok' || raw.detection?.digestError) {
                    evidenceUnavailable = true;
                    continue;
                }
                if (raw.digestUpdate) digestRemains = true;
            }
            if (evidenceUnavailable) {
                return { outcome: 'verification_incomplete', warning: UPDATE_VERIFICATION_INCOMPLETE_WARNING };
            }
            if (digestRemains) {
                return { outcome: 'still_present', warning: UPDATE_DIGEST_UNCHANGED_WARNING };
            }
        }
        return verificationHasUpdate
            ? { outcome: 'still_present', warning: UPDATE_STILL_PRESENT_WARNING }
            : { outcome: 'cleared', warning: null };
    }

    private stackWriteKey(nodeId: number, stackName: string): string {
        return `${nodeId}:${stackName}`;
    }

    /** Bump the per-stack write generation before async registry work so a later
     *  slower scan cannot commit after a newer recheck reserved a higher gen. */
    public reserveStackWriteGeneration(nodeId: number, stackName: string): number {
        const key = this.stackWriteKey(nodeId, stackName);
        let state = this.stackWriteState.get(key);
        if (!state) {
            state = { chain: Promise.resolve(), generation: 0 };
            this.stackWriteState.set(key, state);
        }
        state.generation += 1;
        return state.generation;
    }

    private async withStackWriteLock(
        nodeId: number,
        stackName: string,
        generation: number,
        write: (generation: number) => void | Promise<void>,
    ): Promise<boolean> {
        const key = this.stackWriteKey(nodeId, stackName);
        let state = this.stackWriteState.get(key);
        if (!state) {
            state = { chain: Promise.resolve(), generation };
            this.stackWriteState.set(key, state);
        }
        let committed = false;
        state.chain = state.chain.then(async () => {
            const current = this.stackWriteState.get(key);
            // A newer reservation supersedes this writer; drop the stale commit.
            if (!current || generation < current.generation) return;
            await write(generation);
            committed = true;
        });
        await state.chain;
        return committed;
    }

    /**
     * Current per-stack write-generation high-water mark (0 if never reserved).
     * Snapshot before a read-only update-preview so commitPreviewClear can
     * compare against writes that reserved or committed after observation.
     */
    public peekStackWriteGeneration(nodeId: number, stackName: string): number {
        return this.stackWriteState.get(this.stackWriteKey(nodeId, stackName))?.generation ?? 0;
    }

    /**
     * Clear persisted scanner update state after an authoritative-negative
     * update preview. `observedMemoryGeneration` and `observedRowGeneration`
     * are snapshotted before the preview.
     *
     * Ordering:
     * - If memory generation advanced after observation, abort (stale).
     * - If memory generation still equals the observation watermark, advance
     *   (tombstone) so an equal-generation writer reserved before observation
     *   cannot commit after the clear.
     * - If the persisted row generation advanced after observation, keep the row.
     * - If the row is already ok with no update, keep it. Deleting that row
     *   would make Security treat a confirmed no-update as unknown.
     * - Otherwise delete partial, failed, and ok+true rows.
     *
     * Returns cleared (row deleted), stale (memory generation raced), or
     * absent (no row, generation advanced, or the row is already ok+false).
     */
    public async commitPreviewClear(
        nodeId: number,
        stackName: string,
        observedMemoryGeneration: number,
        observedRowGeneration: number,
    ): Promise<'cleared' | 'stale' | 'absent'> {
        const key = this.stackWriteKey(nodeId, stackName);
        let state = this.stackWriteState.get(key);
        if (!state) {
            state = { chain: Promise.resolve(), generation: observedMemoryGeneration };
            this.stackWriteState.set(key, state);
        }

        // A reservation after observation already owns a higher generation.
        if (state.generation > observedMemoryGeneration) {
            return 'stale';
        }

        // Tombstone the equal watermark so pre-observation writers reserved at
        // this generation become stale when they later try to commit.
        if (state.generation === observedMemoryGeneration) {
            state.generation += 1;
        }
        const clearGeneration = state.generation;

        let deleted = 0;
        const committed = await this.withStackWriteLock(nodeId, stackName, clearGeneration, () => {
            const db = DatabaseService.getInstance();
            const detail = db.getStackUpdateDetail(nodeId)[stackName];
            if (!detail) return;
            // Compare DB-embedded generations only (same dimension as the
            // pre-preview snapshot). Memory peek resets on restart; SQLite does not.
            const rowGeneration = db.getStackUpdateWriteGeneration(nodeId, stackName);
            if (rowGeneration > observedRowGeneration) return;
            if (detail.checkStatus === 'ok' && !detail.hasUpdate) return;
            deleted = db.clearStackUpdateStatus(nodeId, stackName);
        });
        if (!committed) return 'stale';
        return deleted > 0 ? 'cleared' : 'absent';
    }

    private runtimeImagesByService(
        stackName: string,
        containers: Array<{ Image?: string; Labels?: Record<string, string> }>,
    ): Map<string, string[]> {
        const out = new Map<string, string[]>();
        for (const c of containers) {
            if (c.Labels?.['com.docker.compose.project'] !== stackName) continue;
            // A hook can run another image than its service.
            if (isPreStartHookContainer(c.Labels)) continue;
            const service = c.Labels?.['com.docker.compose.service'];
            if (!service) continue;
            const imageRef = c.Image ?? '';
            if (!imageRef || imageRef.startsWith('sha256:')) continue;
            const list = out.get(service) ?? [];
            list.push(imageRef);
            out.set(service, list);
        }
        return out;
    }

    /** Add the image refs a rendered model declares, when the root-file parse cannot. */
    private addDeclaredModelImages(
        stackName: string,
        services: readonly { declaredImage: string | null }[],
        stackImages: Map<string, Set<string>>,
    ): void {
        for (const spec of services) {
            const ref = spec.declaredImage?.trim();
            if (ref && !ref.startsWith('sha256:')) stackImages.get(stackName)?.add(ref);
        }
    }

    private async writeStackUpdateStatus(
        nodeId: number,
        stackName: string,
        facts: EffectiveStackFacts | null,
        composeError: string | null,
        directives: DetectionDirectives,
        images: Set<string>,
        imageUpdateMap: Map<string, ImageCheckResult>,
        previousState: Record<string, boolean>,
        checkedAt: number,
        containers: Array<{ Image?: string; Labels?: Record<string, string> }>,
        db: DatabaseService,
        generation: number,
    ): Promise<{ hasUpdate: boolean; notifyMessage: string; committed: boolean }> {
        const model = facts?.model;
        if (facts && model?.renderable) {
            const priorByService = new Map(
                DatabaseService.getInstance().getStackServicesJson(nodeId, stackName).map((s) => [s.service, s]),
            );
            const runtimeByService = this.runtimeImagesByService(stackName, containers);
            const services = reduceModelServices(
                model.services, runtimeByService, imageUpdateMap, priorByService, directives,
            );
            const checkStatus = aggregateServiceCheckStatus(services);
            const hasUpdate = services.some((s) => s.hasUpdate);
            const lastError = stackStatusLastError(services);
            const notifyMessage = buildAvailabilityNotifyMessage(stackName, services);
            // A node-wide check answers the same question a single-stack recheck
            // does, so it records the same unattended decision, from the same
            // render. Without this a full refresh left the Updates view with no
            // policy note.
            const unattendedPolicy = this.unattendedPolicyForStatus(nodeId, stackName, facts);

            const committed = await this.withStackWriteLock(nodeId, stackName, generation, async (gen) => {
                if (checkStatus === 'failed') {
                    db.recordStackCheckFailure(
                        nodeId, stackName, lastError ?? 'Update check failed', checkedAt, services, gen,
                        unattendedPolicy,
                    );
                } else {
                    db.upsertStackUpdateStatus(
                        nodeId, stackName, hasUpdate, checkedAt, checkStatus, lastError, services, gen,
                        unattendedPolicy,
                    );
                }
            });

            return { hasUpdate, notifyMessage, committed };
        }

        const checkable = Array.from(images)
            .map((img) => imageUpdateMap.get(img))
            .filter((r): r is ImageCheckResult => !!r && normalizeImageCheckStatus(r) !== 'not_checkable');
        const statuses = checkable.map(normalizeImageCheckStatus);
        const failed = checkable.filter((_, i) => statuses[i] === 'failed');
        const partial = checkable.filter((_, i) => statuses[i] === 'partial');
        const confirmedHasUpdate = checkable.some((r, i) => statuses[i] === 'ok' && r.hasUpdate === true);
        // The effective model could not be rendered, which is exactly the state
        // in which an unattended run fails closed. Record that skip rather than
        // leaving a prior allow in place; re-rendering for the policy could race
        // a file change and disagree with the model this check observed.
        const unattendedPolicy: StackUpdateUnattendedPolicy = { decision: 'skip', ineligible: [] };

        // All registry probes failing is a failed check only when the Compose
        // evidence itself was readable. A detected Compose failure keeps the
        // issue's partial contract even when every fallback probe also fails,
        // and carries both reasons below.
        if (!composeError && checkable.length > 0 && failed.length === checkable.length) {
            const failure = [failed[0].error ?? 'Update check failed', composeError]
                .filter((reason): reason is string => !!reason)
                .join(' ');
            const committed = await this.withStackWriteLock(nodeId, stackName, generation, async () => {
                db.recordStackCheckFailure(nodeId, stackName, failure, checkedAt);
                db.recordUnattendedPolicy(nodeId, stackName, unattendedPolicy);
            });
            return {
                hasUpdate: previousState[stackName] === true,
                notifyMessage: buildAvailabilityNotifyMessage(stackName, []),
                committed,
            };
        }

        let checkStatus: StackCheckStatus =
            failed.length > 0 || partial.length > 0 ? 'partial' : 'ok';
        const uncertain = [...partial, ...failed];
        let lastError = uncertain.length > 0 ? (uncertain[0].error ?? null) : null;
        // A failed effective render is incomplete even when the root file parsed
        // and every image it named resolved. Keep the image reason when there is
        // one, and always carry the render reason that made the check partial.
        if (composeError) {
            if (checkStatus === 'ok') {
                checkStatus = 'partial';
                lastError = composeError;
            } else if (lastError !== composeError) {
                lastError = lastError ? `${composeError} ${lastError}` : composeError;
            }
        }
        const hasUpdate = checkStatus === 'partial'
            ? (confirmedHasUpdate || previousState[stackName] === true)
            : confirmedHasUpdate;
        // Prior per-service evidence is retained for display, but a render
        // failure means this scan did not confirm it; keep it from reading as a
        // clean service result that readiness or Security could act on.
        const priorServices = composeError
            ? DatabaseService.getInstance().getStackServicesJson(nodeId, stackName)
            : [];
        const services = composeError && priorServices.length > 0
            ? priorServices.map(service => ({
                ...service, checkStatus: 'partial' as const, lastError: composeError,
            }))
            : undefined;

        const committed = await this.withStackWriteLock(nodeId, stackName, generation, async (gen) => {
            db.upsertStackUpdateStatus(
                nodeId, stackName, hasUpdate, checkedAt, checkStatus, lastError, services, gen,
            );
            db.recordUnattendedPolicy(nodeId, stackName, unattendedPolicy);
        });

        return {
            hasUpdate,
            notifyMessage: buildAvailabilityNotifyMessage(stackName, []),
            committed,
        };
    }

    public async checkImage(docker: DockerController, imageRef: string): Promise<ImageCheckResult> {
        const parsed = parseImageRef(imageRef);
        // A bare digest ref (sha256:...) has no tag to track upstream; not applicable.
        if (!parsed) {
            return { hasUpdate: false, checkStatus: 'not_checkable', notCheckable: true };
        }

        if (isDebugEnabled()) {
            console.log(`[ImageUpdateService] Checking ${imageRef}: registry=${parsed.registry} repo=${parsed.repo} tag=${parsed.tag}`);
        }

        const credentials = await RegistryService.getInstance().getAuthForRegistry(parsed.registry);
        if (isDebugEnabled()) {
            console.log(`[ImageUpdateService] ${imageRef}: credentials ${credentials ? 'found' : 'none'}`);
        }

        // Get local digests and platform from RepoDigests / Os+Architecture
        let localDigests: string[];
        let platform: { os: string; architecture: string };
        let repoDigests: string[];
        let configId: string | null = null;
        try {
            const inspect = await withTimeout(docker.getDocker().getImage(imageRef).inspect(), ImageUpdateService.SOCKET_TIMEOUT_MS, 'inspect');
            repoDigests = inspect.RepoDigests ?? [];

            // No RepoDigests at all: locally built / not registry-backed, so update
            // status does not apply.
            if (repoDigests.length === 0) {
                return { hasUpdate: false, checkStatus: 'not_checkable', notCheckable: true };
            }

            configId = configIdForLocalBuild(inspect);
            localDigests = selectLocalRepoDigests(repoDigests, parsed, configId);
            platform = { os: inspect.Os, architecture: inspect.Architecture };
        } catch {
            return {
                hasUpdate: false,
                checkStatus: 'failed',
                error: `Failed to inspect local image "${imageRef}"`,
            };
        }

        // RepoDigests were present but none resolved a usable digest. A
        // self-referential digest means the image is a local build, so update
        // status does not apply; anything else is genuinely ambiguous.
        if (localDigests.length === 0) {
            const selfReferential = configId !== null && repoDigests.some((entry) => {
                const at = entry.indexOf('@');
                return at !== -1 && entry.slice(at + 1).toLowerCase() === configId.toLowerCase();
            });
            if (selfReferential) {
                return { hasUpdate: false, checkStatus: 'not_checkable', notCheckable: true };
            }
            return {
                hasUpdate: false,
                checkStatus: 'failed',
                error: `Could not resolve a local registry digest for "${imageRef}"`,
            };
        }

        const detection = await detectImageUpdate({
            localDigests,
            platform,
            registry: parsed.registry,
            repo: parsed.repo,
            tag: parsed.tag,
            credentials,
        });

        const digestLabel = localDigests[0] ? `${localDigests[0].slice(0, 27)}...` : 'none';
        const nextSuffix = detection.nextTag ? ` next=${detection.nextTag}` : '';
        console.log(
            `[ImageUpdateService] ${imageRef}: local=${digestLabel} update=${detection.hasUpdate}`
            + ` digest=${detection.digestUpdate} tag=${detection.tagUpdate}`
            + ` status=${detection.checkStatus}${nextSuffix}`,
        );

        return checkResultFromDetection(detection);
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Reject after `ms` if `p` has not settled. Docker socket and filesystem reads
 * have no built-in timeout, so without this a wedged daemon would hang a scan
 * forever and hold the run lock until the process restarts. The rejecting await
 * lets the scan body unwind so the `finally` releases the lock and the next
 * interval can retry. Handlers are attached to `p` so a late settle does not
 * surface as an unhandled rejection.
 */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        p.then(
            (value) => { clearTimeout(timer); resolve(value); },
            (err) => { clearTimeout(timer); reject(err); },
        );
    });
}
