import DockerController from './DockerController';
import { FileSystemService } from './FileSystemService';
import { RegistryService } from './RegistryService';
import {
    configIdForLocalBuild,
    parseImageRef,
    selectLocalRepoDigests,
    compareLocalToRemoteTagDetailed,
    listRegistryTagsResult,
    type ParsedRef,
    type RegistryCredentials,
} from './registry-api';
import {
    detectImageUpdate,
    type ImageUpdateDetectResult,
    type ListRegistryTagsResultFn,
    type PreviewImageCheckStatus,
    type SemverBump,
    computeSemverBump,
    findNextTag,
    isMovingTag,
    listAllRegistryTagsBounded,
    parseSemverTag,
    PREVIEW_TAG_LIST_MAX_PAGES,
    PREVIEW_TAG_LIST_MAX_TAGS,
    PREVIEW_TAG_LIST_PAGE_SIZE,
    type TagEnumOutcome,
} from './imageUpdateDetect';
import { readEffectiveStackFacts } from './effectiveServiceModel';
import { ComposeExpansionRefusal } from '../helpers/composeExpansionGuard';
import { DeploySpecRefusedError } from '../utils/authoredComposeArgs';
import {
    applyIgnore,
    directiveFor,
    directivesFromResolution,
    ignoreEntryText,
    type ServiceDetectionDirective,
    type ServiceDetectionState,
} from './updateDetectionDirectives';
import { decodeDockerImagePath, errorMessageForLog, redactImageReference, sanitizeForLog } from '../utils/safeLog';

const REDACTED_IMAGE_PREFIX = '[redacted]@';
const INVALID_IMAGE_REFERENCE = '[invalid image reference]';

// Docker's reference grammar for the parts this preview parses. The name
// components are lowercase with `.`, `_`, `__` or `-` separators; the tag and
// digest follow the distribution reference rules.
const IMAGE_NAME_COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*$/;
const IMAGE_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const IMAGE_DIGEST = /^[A-Za-z0-9]+(?:[+._-][A-Za-z0-9]+)*:[0-9A-Fa-f]{32,}$/;
// A registry port is any decimal digit sequence; the URL parser normalizes
// padded spellings, so the boundary must not impose a written width.
const IMAGE_REGISTRY = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\])(?::[0-9]+)?$/;
const IMAGE_REFERENCE_FORBIDDEN = /[?#\s\x00-\x1F\x7F]/;
const IMAGE_DIGEST_TAIL = /@[A-Za-z0-9]+(?:[+._-][A-Za-z0-9]+)*:[0-9A-Fa-f]{32,}$/;

interface SafeImageReference {
    valid: boolean;
    /** Credential-free reference for parsing; empty when invalid. */
    reference: string;
    /** What the log and the response may carry; the sentinel when invalid. */
    display: string;
}

/**
 * Whether the credential-free remainder is a strict Docker image reference:
 * an optional registry with a domain or port, lowercase repository path
 * components, an optional tag, and an optional digest. Anything else is
 * ambiguous and is rejected instead of being repaired piecemeal.
 */
function isValidImageReference(reference: string): boolean {
    if (reference.length === 0) return false;
    let body = reference;
    const digestAt = body.lastIndexOf('@');
    if (digestAt !== -1) {
        if (!IMAGE_DIGEST.test(body.slice(digestAt + 1))) return false;
        body = body.slice(0, digestAt);
        if (body.includes('@')) return false;
    }
    const slash = body.lastIndexOf('/');
    const colon = body.lastIndexOf(':');
    if (colon > slash) {
        if (!IMAGE_TAG.test(body.slice(colon + 1))) return false;
        body = body.slice(0, colon);
    }
    if (body.length === 0) return false;
    const parts = body.split('/');
    if (parts.some(part => part.length === 0)) return false;
    const first = parts[0];
    // A single component is a Docker Hub repository name even when it has a
    // dot or is `localhost`. Only a following path makes the first component
    // a registry.
    const registryLike = parts.length > 1
        && (first === 'localhost' || first.includes('.') || first.includes(':'));
    if (registryLike) {
        if (!IMAGE_REGISTRY.test(first)) return false;
        parts.shift();
    }
    return parts.length > 0 && parts.every(part => IMAGE_NAME_COMPONENT.test(part));
}

/**
 * Reject a raw value whose encoding can turn a path delimiter into a userinfo
 * separator. A credential needs one literal `@` before its remainder, so any
 * percent sign outside an existing literal separator is ambiguous. Encoded
 * characters before the separator stay allowed, since a real password can
 * carry them.
 */
function hasAmbiguousRawSeparator(image: string): boolean {
    const digest = IMAGE_DIGEST_TAIL.exec(image);
    const head = digest === null ? image : image.slice(0, digest.index);
    const at = head.indexOf('@');
    const atCount = (head.match(/@/g) ?? []).length;
    if (atCount > 1) return true;
    if (atCount === 0) return image.includes('%');
    return head.slice(at + 1).includes('%');
}

/**
 * A value-level image reference boundary. Reject a raw value whose encoded
 * delimiters can move the userinfo split, then validate the decoded spelling
 * the splitter reads, so an encoded question mark, hash or whitespace cannot
 * change the meaning. Reject a query, fragment, whitespace, control character
 * or ambiguous credential separator before any userinfo handling. A valid
 * credential has only its userinfo removed; a valid credential-free value
 * passes through byte-identical. Everything ambiguous becomes the fixed
 * sentinel with no reference identity.
 */
function safeImageReference(image: string): SafeImageReference {
    const decoded = decodeDockerImagePath(image);
    if (hasAmbiguousRawSeparator(image) || IMAGE_REFERENCE_FORBIDDEN.test(decoded)) {
        return { valid: false, reference: '', display: INVALID_IMAGE_REFERENCE };
    }
    const digest = IMAGE_DIGEST_TAIL.exec(decoded);
    const head = digest === null ? decoded : decoded.slice(0, digest.index);
    if (head.lastIndexOf('@') === 0) {
        return { valid: false, reference: '', display: INVALID_IMAGE_REFERENCE };
    }
    const redacted = redactImageReference(image);
    const hadCredential = redacted.startsWith(REDACTED_IMAGE_PREFIX);
    const reference = hadCredential
        ? redacted.slice(REDACTED_IMAGE_PREFIX.length)
        : redacted;
    if (!isValidImageReference(reference)) {
        return { valid: false, reference: '', display: INVALID_IMAGE_REFERENCE };
    }
    return {
        valid: true,
        reference,
        display: hadCredential ? `${REDACTED_IMAGE_PREFIX}${reference}` : reference,
    };
}

export type { SemverBump, PreviewImageCheckStatus, TagEnumOutcome, ListRegistryTagsResultFn };
export {
    computeSemverBump,
    findNextTag,
    isMovingTag,
    listAllRegistryTagsBounded,
    parseSemverTag,
    PREVIEW_TAG_LIST_MAX_PAGES,
    PREVIEW_TAG_LIST_MAX_TAGS,
    PREVIEW_TAG_LIST_PAGE_SIZE,
};

/** Stack-level preview authority; absent on older remotes. */
export type PreviewCheckStatus = 'ok' | 'partial' | 'failed';

export interface UpdatePreviewImage {
    service: string;
    image: string;
    current_tag: string;
    next_tag: string | null;
    has_update: boolean;
    /** Same-tag content drift; Compose pull can apply without pin change. */
    digest_update: boolean;
    /** Higher pinned semver exists; advisory until Compose is edited. */
    tag_update: boolean;
    semver_bump: SemverBump;
    /** Authority of this image's checks; not_checkable for invalid refs. */
    check_status: PreviewImageCheckStatus;
    /**
     * Best operator-facing reason when check_status is not 'ok'/'not_checkable'.
     * Never paired with a digest-based has_update claim: callers must treat
     * this as verification-failed / unknown, not as "up to date" or rebuild.
     */
    check_error: string | null;
    /**
     * This image's own digest-comparison failure reason, independent of
     * check_status. A confirmed tag-based update on the SAME image resolves
     * check_status to 'ok' and nulls check_error even when the digest compare
     * itself errored (the tag confirmation is authoritative for that image),
     * but a full-stack apply still pulls/recreates this image's CURRENT tag
     * content, which was never verified. Callers gating collateral risk to a
     * full-stack apply must read this field, not check_error, so that
     * masking never hides an unverified image from the mixed-state gate.
     */
    digest_error: string | null;
    /**
     * What the service's update detection labels did: `off` when its checks
     * are off (the image was not checked for it), `ignored` when every pending
     * update was skipped. Absent when no label changed the result.
     */
    detection?: ServiceDetectionState;
    /**
     * The registry's current digest for the tag when this is a same-tag
     * rebuild: the entry that skips it in `io.sencho.update.ignore`.
     */
    candidate_digest?: string | null;
    /** The service's `io.sencho.update.changelog` link, on a pending update only. */
    changelog_url?: string | null;
    /** The entries already saved in the service's `io.sencho.update.ignore` label. */
    ignore_entries?: string[];
}

export type UpdateKind = 'tag' | 'digest' | 'none';

export interface UpdatePreviewSummary {
    has_update: boolean;
    primary_image: string | null;
    current_tag: string | null;
    next_tag: string | null;
    semver_bump: SemverBump;
    /**
     * Distinguishes a "new tag is available" update from a "same tag, new
     * digest" rebuild. The UI renders the rebuild case differently because
     * showing "10.11 -> 10.11" reads as a bug even though it is technically
     * accurate (the tag did not change, only the immutable digest behind it).
     */
    update_kind: UpdateKind;
    blocked: boolean;
    blocked_reason: string | null;
    /** True when one or more services declare `build:` in the effective model. */
    has_build_services: boolean;
    /** True when a manual update can rebuild local build services (always when has_build_services). */
    rebuild_available: boolean;
    /**
     * Whether every checkable image was verified authoritatively.
     * Authoritative-negative reconcile requires check_status === 'ok' and !has_update.
     * Older remotes omit this field; treat absence as non-authoritative.
     */
    check_status: PreviewCheckStatus;
    /** True when any image's check_status is not 'ok' (excluding not_checkable). */
    verification_failed: boolean;
    /** First image check_error when verification_failed; otherwise null. */
    verification_error: string | null;
    /**
     * When true, background detection is disabled on this node and the preview
     * was not fetched from registries. Optional for older remotes.
     */
    detection_disabled?: boolean;
}

export interface UpdatePreview {
    stack_name: string;
    images: UpdatePreviewImage[];
    build_services: string[];
    summary: UpdatePreviewSummary;
    rollback_target: string | null;
    changelog: string | null;
}

function maxBump(a: SemverBump, b: SemverBump): SemverBump {
    // Ranking: none < unknown < patch < minor < major.
    // unknown ranks below real semver bumps so a single unparseable tag never masks
    // a genuine major bump elsewhere in the stack.
    const order: SemverBump[] = ['none', 'unknown', 'patch', 'minor', 'major'];
    const rank = (x: SemverBump) => order.indexOf(x);
    return rank(a) >= rank(b) ? a : b;
}

export type LocalDigestEmptyReason = 'not_checkable' | 'inspect_failed' | 'unresolved';

export interface LocalDigestInfo {
    /** All usable RepoDigests for the image ref; compared as a set against the remote tag. */
    digests: string[];
    platform: { os: string; architecture: string };
    /**
     * Why digests is empty. `not_checkable` mirrors the scanner (no RepoDigests /
     * locally built) and must not surface as verification-failed. Inspect failure
     * and unresolved selection do.
     */
    emptyReason: LocalDigestEmptyReason | null;
}

export interface ComputePreviewDeps {
    /** `authoredRef` is the original value, used only to redact an error echo. */
    getLocalDigest: (imageRef: string, parsed: ParsedRef, authoredRef?: string) => Promise<LocalDigestInfo>;
    compareDigest: typeof compareLocalToRemoteTagDetailed;
    listRegistryTagsResult: ListRegistryTagsResultFn;
    getCredentials: (registry: string) => Promise<RegistryCredentials | null>;
}

function imageFromDetect(
    service: string,
    imageRef: string,
    currentTag: string,
    detected: ImageUpdateDetectResult,
): UpdatePreviewImage {
    return {
        service,
        image: imageRef,
        current_tag: currentTag,
        next_tag: detected.nextTag,
        has_update: detected.hasUpdate,
        digest_update: detected.digestUpdate,
        tag_update: detected.tagUpdate,
        semver_bump: detected.semverBump,
        check_status: detected.checkStatus,
        check_error: detected.reason,
        digest_error: detected.digestError,
        candidate_digest: detected.digestUpdate ? detected.candidateDigest : null,
    };
}

/**
 * The image a checks-off service shows: not checked and never "up to date",
 * but carrying the raw verification of the image in the pull roster. A failed
 * digest lookup must stay visible to the full-stack gates even though the
 * service reports nothing.
 */
function uncheckedServiceImage(
    service: string,
    base: UpdatePreviewImage,
    detected: ImageUpdateDetectResult | null,
): UpdatePreviewImage {
    return {
        ...(detected
            ? imageFromDetect(service, base.image, base.current_tag, detected)
            : { ...base }),
        service,
        has_update: false,
        digest_update: false,
        tag_update: false,
        next_tag: null,
        semver_bump: 'none',
        candidate_digest: null,
        changelog_url: null,
        detection: 'off',
    };
}

/**
 * One service's view of an image's detection, under its detection directive:
 * checks off show the image as not checked, skipped candidates are cleared,
 * and the changelog link rides on a pending update. `detected` is null when
 * the image never reached the registry, so there is nothing to skip.
 */
export function servicePreviewImage(
    service: string,
    base: UpdatePreviewImage,
    detected: ImageUpdateDetectResult | null,
    directive: ServiceDetectionDirective,
): UpdatePreviewImage {
    if (!directive.check) return uncheckedServiceImage(service, base, detected);
    let image: UpdatePreviewImage = { ...base, service };
    if (detected && directive.ignore.length > 0) {
        const applied = applyIgnore(detected, directive.ignore, base.current_tag);
        if (applied.ignored) {
            image = {
                ...imageFromDetect(service, base.image, base.current_tag, applied.result),
                ...(applied.result.hasUpdate ? {} : { detection: 'ignored' as const }),
            };
        }
    }
    // The saved entries ride along so the Copy skip verb can keep them instead
    // of replacing the label with only the newest candidate.
    if (directive.ignore.length > 0) {
        image = { ...image, ignore_entries: directive.ignore.map(ignoreEntryText) };
    }
    return image.has_update && directive.changelogUrl
        ? { ...image, changelog_url: directive.changelogUrl }
        : image;
}

function notCheckableImage(service: string, imageRef: string): UpdatePreviewImage {
    return {
        service,
        image: imageRef,
        current_tag: 'unknown',
        next_tag: null,
        has_update: false,
        digest_update: false,
        tag_update: false,
        semver_bump: 'none',
        check_status: 'not_checkable',
        check_error: null,
        digest_error: null,
    };
}

/** Local digest could not be established at all; never reaches the registry. */
function failedLocalDigestImage(service: string, imageRef: string, currentTag: string, reason: string): UpdatePreviewImage {
    return {
        service,
        image: imageRef,
        current_tag: currentTag,
        next_tag: null,
        has_update: false,
        digest_update: false,
        tag_update: false,
        semver_bump: 'none',
        check_status: 'failed',
        check_error: reason,
        digest_error: reason,
    };
}

export async function computeImagePreview(
    service: string,
    imageRef: string,
    deps: ComputePreviewDeps,
): Promise<UpdatePreviewImage> {
    return (await computeImageDetection(service, imageRef, deps)).preview;
}

/** The preview of one image plus the detection behind it, or null when it never reached the registry. */
async function computeImageDetection(
    service: string,
    imageRef: string,
    deps: ComputePreviewDeps,
): Promise<{ preview: UpdatePreviewImage; detected: ImageUpdateDetectResult | null }> {
    // Reject before parsing, inspecting or logging anything from the authored
    // value: a malformed reference can carry a query or fragment credential
    // that no piecemeal cleanup can safely separate.
    const safe = safeImageReference(imageRef);
    if (!safe.valid) {
        console.warn('[UpdatePreview] local image inspect failed: image reference is not valid');
        return { preview: notCheckableImage(service, INVALID_IMAGE_REFERENCE), detected: null };
    }
    // A valid credential has already lost its userinfo, so nothing here can
    // decide the registry, the repository, or the tag.
    const parsed = parseImageRef(safe.reference);
    if (!parsed) {
        return { preview: notCheckableImage(service, safe.display), detected: null };
    }

    const credentials = await deps.getCredentials(parsed.registry);
    const localInfo = await deps.getLocalDigest(safe.reference, parsed, imageRef);
    // A locally-built / non-registry-backed image (no RepoDigests at all) is
    // not_checkable, matching ImageUpdateService.checkImage: it must never be
    // funneled into detectImageUpdate's "no local digest" error path, which
    // would misreport it as a verification failure instead of not applicable.
    if (localInfo.emptyReason === 'not_checkable') {
        return { preview: notCheckableImage(service, safe.display), detected: null };
    }
    // Inspect failure and unresolved RepoDigests never reach the registry, and
    // detectImageUpdate's generic "no local digest" reason would blur these two
    // distinct causes together; keep the specific reason, matching what
    // ImageUpdateService.checkImage reports for the same two cases.
    if (localInfo.emptyReason === 'inspect_failed') {
        return { preview: failedLocalDigestImage(service, safe.display, parsed.tag, 'Failed to inspect local image'), detected: null };
    }
    if (localInfo.emptyReason === 'unresolved') {
        return {
            preview: failedLocalDigestImage(service, safe.display, parsed.tag, 'Could not resolve a local registry digest'),
            detected: null,
        };
    }
    const detected = await detectImageUpdate({
        localDigests: localInfo.digests,
        platform: localInfo.platform,
        registry: parsed.registry,
        repo: parsed.repo,
        tag: parsed.tag,
        credentials,
        deps: {
            compareDigest: deps.compareDigest,
            listRegistryTagsResult: deps.listRegistryTagsResult,
        },
    });
    return { preview: imageFromDetect(service, safe.display, parsed.tag, detected), detected };
}

/**
 * One image as the response carries it. A malformed reference becomes the
 * sentinel and is not checkable. A valid credential is displayed with the
 * marker, and the tag is read from the credential-free identity.
 */
function responseImage(image: UpdatePreviewImage): UpdatePreviewImage {
    const safe = safeImageReference(image.image);
    if (!safe.valid) {
        return {
            ...image,
            image: INVALID_IMAGE_REFERENCE,
            current_tag: 'unknown',
            next_tag: null,
            has_update: false,
            digest_update: false,
            tag_update: false,
            semver_bump: 'none',
            candidate_digest: null,
            check_status: 'not_checkable',
            check_error: null,
            digest_error: null,
        };
    }
    if (safe.display === image.image) return image;
    const parsed = parseImageRef(safe.reference);
    return { ...image, image: safe.display, current_tag: parsed?.tag ?? image.current_tag };
}

function buildRollbackTarget(image: string, currentTag: string): string | null {
    // A malformed value has no reference to roll back to. A valid credential
    // is parsed from its credential-free identity; the caller's tag is only
    // trusted when nothing had to be removed.
    const safe = safeImageReference(image);
    if (!safe.valid) return null;
    const parsed = parseImageRef(safe.reference);
    if (!parsed) return null;
    const tag = safe.reference === image ? currentTag : parsed.tag;
    // Reconstruct without the library/ prefix Docker Hub uses internally,
    // so "library/nginx" renders as "nginx:1.0.0" not "registry-1.docker.io/library/nginx:1.0.0".
    const isDockerHub = parsed.registry === 'registry-1.docker.io';
    const repo = isDockerHub && parsed.repo.startsWith('library/')
        ? parsed.repo.slice('library/'.length)
        : parsed.repo;
    const base = isDockerHub ? repo : `${parsed.registry}/${repo}`;
    return `${base}:${tag}`;
}

export function rollupPreviewCheckStatus(images: UpdatePreviewImage[]): PreviewCheckStatus {
    const checkable = images.filter((i) => i.check_status !== 'not_checkable');
    if (checkable.length === 0) return 'ok';
    const allFailed = checkable.every((i) => i.check_status === 'failed');
    if (allFailed) return 'failed';
    const allOk = checkable.every((i) => i.check_status === 'ok');
    if (allOk) return 'ok';
    return 'partial';
}

export function buildSummary(
    stackName: string,
    images: UpdatePreviewImage[],
    buildServices: string[] = [],
): UpdatePreview {
    // The preview is the response surface, so sanitize before any summary field
    // is derived. A malformed reference contributes no update and no tag.
    const responseImages = images.map(responseImage);
    const updated = responseImages.filter(i => i.has_update);
    const hasUpdate = updated.length > 0;
    const primary = updated[0] ?? responseImages[0] ?? null;
    const overallBump = updated.reduce<SemverBump>(
        (acc, img) => maxBump(acc, img.semver_bump),
        'none',
    );
    const blocked = overallBump === 'major';
    const hasBuildServices = buildServices.length > 0;
    // 'tag' means at least one image has a strictly newer tag; 'digest' means
    // the only updates available are same-tag rebuilds (digest changed); 'none'
    // means there is nothing to apply.
    const updateKind: UpdateKind = !hasUpdate
        ? 'none'
        : updated.some(i => i.next_tag !== null && i.next_tag !== i.current_tag)
            ? 'tag'
            : 'digest';
    const verificationError = responseImages.find(i => i.check_error)?.check_error ?? null;
    return {
        stack_name: stackName,
        images: responseImages,
        build_services: buildServices,
        summary: {
            has_update: hasUpdate,
            primary_image: primary ? primary.image : null,
            current_tag: primary ? primary.current_tag : null,
            next_tag: primary ? primary.next_tag : null,
            semver_bump: overallBump,
            update_kind: updateKind,
            blocked,
            blocked_reason: blocked ? 'Major version jumps require human review before applying.' : null,
            has_build_services: hasBuildServices,
            rebuild_available: hasBuildServices,
            check_status: rollupPreviewCheckStatus(responseImages),
            verification_failed: verificationError !== null,
            verification_error: verificationError,
        },
        rollback_target: primary ? buildRollbackTarget(primary.image, primary.current_tag) : null,
        changelog: null,
    };
}

/** True when a preview is safe to clear sticky scanner state. */
export function isAuthoritativeNegativePreview(preview: UpdatePreview): boolean {
    // Every declared image must be explicitly ok. Mixed ok + not_checkable must
    // not clear sticky rows that may still track unresolved services. A label
    // that hides or clears an update is not a negative either: deleting its row
    // would erase the evidence Security reads for a skipped candidate.
    return preview.images.length > 0
        && preview.images.every((i) => i.check_status === 'ok' && i.detection === undefined)
        && preview.summary.has_update === false;
}

/** Filter a full-stack preview down to one service's images and recompute the summary from that subset. */
export function filterPreviewForService(preview: UpdatePreview, serviceName: string): UpdatePreview {
    const images = preview.images.filter(i => i.service === serviceName);
    const buildServices = preview.build_services.filter(s => s === serviceName);
    return buildSummary(preview.stack_name, images, buildServices);
}

/** Minimal preview when node-scoped image update detection is disabled. */
export function buildDetectionDisabledPreview(stackName: string): UpdatePreview {
    return {
        stack_name: stackName,
        images: [],
        build_services: [],
        summary: {
            has_update: false,
            primary_image: null,
            current_tag: null,
            next_tag: null,
            semver_bump: 'none',
            update_kind: 'none',
            blocked: false,
            blocked_reason: null,
            has_build_services: false,
            rebuild_available: false,
            check_status: 'ok',
            verification_failed: false,
            verification_error: null,
            detection_disabled: true,
        },
        rollback_target: null,
        changelog: null,
    };
}

export class UpdatePreviewService {
    private static instance: UpdatePreviewService;

    public static getInstance(): UpdatePreviewService {
        if (!UpdatePreviewService.instance) {
            UpdatePreviewService.instance = new UpdatePreviewService();
        }
        return UpdatePreviewService.instance;
    }

    public async getPreview(nodeId: number, stackName: string): Promise<UpdatePreview> {
        const { NodeRegistry } = await import('./NodeRegistry');
        if (NodeRegistry.getInstance().getNode(nodeId)?.type === 'remote') {
            const { RemoteImageUpdateService } = await import('./RemoteImageUpdateService');
            return RemoteImageUpdateService.getInstance().getPreview(nodeId, stackName, AbortSignal.timeout(90_000));
        }
        // A compose file the preview's render opens is asked against a data
        // restore's directory fences first, so a fence recorded before the
        // request answers as its own refusal (the route's 409) instead of as a
        // render failure. The render is admitted at its own spawn too, but a
        // refusal there is read as an unrenderable model by the effective-facts
        // reader, so the ask above is what keeps the fence's answer typed.
        await FileSystemService.getInstance(nodeId).refuseIfComposeFenced(stackName);
        // One effective snapshot for the image roster, the build services and
        // the labels, so the preview describes exactly what a whole-stack
        // Compose update would pull and rebuild (includes and overrides alike).
        const facts = await readEffectiveStackFacts(nodeId, stackName);
        if (!facts.model.renderable) {
            // A fence recorded while the render ran is answered as the fence, as
            // an update or a deploy does, rather than as a model that did not
            // render.
            await FileSystemService.getInstance(nodeId).refuseIfComposeFenced(stackName);
            // Sencho's own refusals keep their type so the route answers a clear
            // 4xx instead of a generic render failure. An invalid stored deploy
            // spec is a stack property, not a server fault.
            if (facts.stackInputRefusal) throw new DeploySpecRefusedError(facts.model.error);
            throw facts.refusal
                ? new ComposeExpansionRefusal(facts.model.error)
                : new Error(facts.model.error);
        }
        // A build-backed service is built, not pulled, so its registry image is
        // not part of the update operation and must not hold or drive it.
        const stackImages = facts.model.services.flatMap(service =>
            service.declaredImage && !service.hasBuild
                ? [{ service: service.name, image: service.declaredImage }]
                : []);
        const buildServices = facts.model.services.filter(service => service.hasBuild).map(service => service.name);
        const directives = directivesFromResolution(facts.labels);
        if (stackImages.length === 0) {
            return buildSummary(stackName, [], buildServices);
        }

        const docker = DockerController.getInstance(nodeId);
        const deps: ComputePreviewDeps = {
            getCredentials: (registry) => RegistryService.getInstance().getAuthForRegistry(registry),
            compareDigest: compareLocalToRemoteTagDetailed,
            listRegistryTagsResult,
            getLocalDigest: async (imageRef: string, parsed: ParsedRef, authoredRef = imageRef): Promise<LocalDigestInfo> => {
                try {
                    const inspect = await docker.getDocker().getImage(imageRef).inspect();
                    const repoDigests: string[] = inspect.RepoDigests ?? [];
                    if (repoDigests.length === 0) {
                        return {
                            digests: [],
                            platform: { os: inspect.Os, architecture: inspect.Architecture },
                            emptyReason: 'not_checkable',
                        };
                    }
                    const digests = selectLocalRepoDigests(repoDigests, parsed, configIdForLocalBuild(inspect));
                    return {
                        digests,
                        platform: { os: inspect.Os, architecture: inspect.Architecture },
                        emptyReason: digests.length === 0 ? 'unresolved' : null,
                    };
                } catch (err) {
                    // A malformed value never reaches inspect. For a valid one
                    // the authored value is used only so the error echo can be
                    // redacted alongside the reference the log shows.
                    console.warn(
                        '[UpdatePreview] local image inspect failed for %s:',
                        sanitizeForLog(safeImageReference(authoredRef).display),
                        errorMessageForLog(err, { imageRef: authoredRef }),
                    );
                    return { digests: [], platform: { os: '', architecture: '' }, emptyReason: 'inspect_failed' };
                }
            },
        };

        // Every image in the pull roster is verified, including one only
        // checks-off services use: a whole-stack apply pulls it as collateral.
        // The service's directive hides the result from reporting, never from
        // the pre-flight. Memoize detection by ref so shared images hit the
        // registry once, then apply each service's directive separately.
        const detectByRef = new Map<string, ReturnType<typeof computeImageDetection>>();
        const results = await Promise.all(
            stackImages.map(async ({ service, image }) => {
                const directive = directiveFor(directives, service);
                let shared = detectByRef.get(image);
                if (!shared) {
                    shared = computeImageDetection('_shared_', image, deps);
                    detectByRef.set(image, shared);
                }
                const { preview, detected } = await shared;
                return servicePreviewImage(service, preview, detected, directive);
            }),
        );
        return buildSummary(stackName, results, buildServices);
    }
}
