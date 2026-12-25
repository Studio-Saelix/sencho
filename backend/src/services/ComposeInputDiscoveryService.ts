/**
 * Two-phase Compose input discovery for the Git managed-project materializer.
 *
 * Phase 1 (pure) lives in helpers/composeInputParse.ts; this service runs
 * phase 2 against the cloned tree: resolving every declared input against the
 * authorized repo/project boundary, classifying it managed / unmanaged /
 * refused, planning dockerignore-aware build contexts, and enforcing the
 * materialization bounds. The copy loop (walkAndCopy) is shared with the
 * manifest service's candidate builder so discovery and promotion cannot drift.
 *
 * Refusal policy: actionable refusals (out-of-bounds, url-include, submodule,
 * LFS, unbounded context, missing files, unsafe links) are returned with
 * actionable: true so the caller aborts the pull; tolerated classes (host
 * binds, external resources) become unmanaged entries with a documented-
 * limitation note. Dynamic \${VAR} paths are recorded as explicit unmanaged
 * entries (they resolve at deploy time from the environment) and are never
 * claimed as covered. Never claim coverage for anything else.
 */
import path from 'path';
import fs from 'fs';
import { createHash } from 'crypto';
import { decodeComposeText } from '../helpers/composeFileShape';
import {
    MAX_COMPOSE_ENV_COPIED,
    MAX_COMPOSE_ENV_RAW_VALUE,
    MAX_COMPOSE_ENV_STATEMENT_READS,
    MAX_COMPOSE_TEMPLATE_DEPTH,
} from '../helpers/composeExpansionGuard';
import { isHostAbsolutePath, isUrl, parseDeclaredInputs, PROJECT_DECLARATION } from '../helpers/composeInputParse';
import { RepoTree, type RepoEntry, type RepoLookup } from '../helpers/repoTree';
import { ComposeEnvFiles } from '../utils/composeDotenv';
import { COMPOSE_OVERRIDE_FILENAMES } from '../utils/composeFilenames';
import { isLfsPointer } from './GitSourceService';
import { compileDockerIgnore, type DockerIgnoreMatcher } from '../utils/dockerIgnoreMatch';
import { PRIMARY_COMPOSE_FILENAME } from '../utils/gitComposeFiles';
import type {
    BuildContextPlan,
    ComposeInputEntry,
    DeclaredInput,
    DynamicInput,
    InputDependencyKind,
    InputRole,
    InputSensitivity,
    InventoryResult,
    ManifestBounds,
    ParsedDeclaredInputs,
    RefusalInfo,
    RunInput,
} from '../types/gitProjectManifest';

// COMPOSE_OVERRIDE_FILENAMES holds the override filenames docker compose can
// auto-discover, in the order Compose itself resolves them. Only consulted when
// the invocation passes a single explicit -f (explicit multi-file lists
// suppress auto-discovery).

const LFS_POINTER_PREFIX_LEN = 48;

// Include/extends recursion reads stay under this bound (the clone download
// cap bounds the pack, not the decompressed tree).
const MAX_REPO_READ_BYTES = 10 * 1024 * 1024;
/** Compose files that are not UTF-8 stop being read once they add up to this. */
const MAX_UNDECODED_BYTES = 8 * 1024 * 1024;

export interface DiscoverFromCloneParams {
    /** Root of the cloned tree (immutable resolved revision). */
    cloneDir: string;
    /** Ordered explicit repo-relative compose paths. */
    composePaths: string[];
    /** Repo-relative project root (context_dir); null = repo root. */
    contextDir: string | null;
    /** True when a synced stack-root .env is deployed (owns that path). */
    syncEnv?: boolean;
    bounds: ManifestBounds;
}

export interface CopyEntry {
    srcRel: string;  // clone-relative source
    destRel: string; // candidate-relative destination
}

export interface ContextCopyPlan {
    context: BuildContextPlan;
    /** Clone-relative path of the context root. */
    srcRel: string;
    /** Candidate-relative destination (same layout as deploy). */
    destRel: string;
}

export interface CopyResult {
    copiedFiles: number;
    copiedBytes: number;
}

function posixRel(p: string): string {
    return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** Parent directory of a POSIX relative path; empty string at repo root. */
function posixDir(p: string): string {
    const rel = posixRel(p);
    const idx = rel.lastIndexOf('/');
    return idx === -1 ? '' : rel.slice(0, idx);
}

function caseKey(s: string): string {
    return s.toLowerCase();
}

/** Map a dynamic declaration's dependency kind to its manifest role. */
function roleForDynamicKind(kind: DynamicInput['kind']): InputRole {
    switch (kind) {
        case 'env_file':
        case 'include-env':
        case 'interpolation-env':
            return 'env';
        case 'config':
            return 'config';
        case 'secret':
            return 'secret';
        case 'build-context':
            return 'build-context';
        case 'build-additional-context':
            return 'build-additional-context';
        case 'dockerfile':
            return 'dockerfile';
        case 'build-secret':
            return 'build-secret';
        case 'label_file':
            return 'label-file';
        case 'bind-mount':
            return 'bind-mount';
        case 'include':
        case 'extends':
            return 'compose-additional';
        default:
            return 'other';
    }
}

function hasGitMetaSegment(relPath: string): boolean {
    return posixRel(relPath)
        .split('/')
        .filter(Boolean)
        .some((seg) => seg.toLowerCase() === '.git');
}

/** The submodule whose directory contains the path, or undefined. */
function submoduleOwner(relPath: string, submodules: string[]): string | undefined {
    return submodules.find((s) => relPath === s || relPath.startsWith(`${s}/`));
}

/** The service keys that name a file Compose reads while it validates a project. */
export type ServiceFileKey = 'env_file' | 'label_file';

function isServiceFileKey(kind: InputDependencyKind): kind is ServiceFileKey {
    return kind === 'env_file' || kind === 'label_file';
}

/** What a check of a staged project found. */
export interface StagedProjectCheck {
    /** Why the project is refused, or null. */
    refusal: string | null;
    /** The service keys that name a file, inside the project or not. */
    fileKeys: ServiceFileKey[];
    /** Those that name one outside it: a host path, a path that a link leads out, or one that holds a variable. */
    hostFileKeys: ServiceFileKey[];
    /** What it can open outside the project only while Compose runs a command. */
    runInputs: RunInput[];
}

/** Kinds whose declared paths must be treated as sensitive. */
function isSensitiveKind(kind: InputDependencyKind): boolean {
    return kind === 'config' || kind === 'secret' || kind === 'env_file' || kind === 'include-env'
        || kind === 'interpolation-env' || kind === 'label_file' || kind === 'build-secret';
}

function sensitivityFor(kind: InputDependencyKind, fallback: InputSensitivity): InputSensitivity {
    return isSensitiveKind(kind) ? 'high' : fallback;
}

/** User-facing note for an unmanaged host entry. */
function hostEntryNote(hostAbsolute: boolean, kind: InputDependencyKind, baseDir: DeclaredInput['baseDir']): string {
    if (hostAbsolute) return 'Host path; provided by the node, not materialized from the repository';
    if (baseDir === 'host') {
        return kind === 'bind-mount'
            ? 'Host bind mount; provided by the node, not materialized from the repository'
            : 'External resource supplied by Docker or the node; not materialized from the repository';
    }
    return 'Declared without a resolvable file path';
}

interface LookupRefusal {
    kind: string;
    reason: string;
}

/** Refusal kind and wording for a lookup that found something it cannot use. */
function lookupRefusal(kind: Exclude<RepoLookup['kind'], 'found' | 'missing'>, label: string): LookupRefusal {
    switch (kind) {
        case 'link':
            return { kind: 'unsafe-symlink', reason: `${label} is a symbolic link` };
        case 'outside':
            return { kind: 'unsafe-symlink', reason: `${label} goes through a symbolic link that leaves the repository` };
        case 'git-meta':
            return { kind: 'git-meta', reason: `${label} targets the .git metadata directory` };
        case 'unreadable':
            return { kind: 'unreadable', reason: `${label} cannot be read` };
    }
}

/** Read a file of the clone, or null when that fails. The OS message embeds the absolute path, so only its code is logged. */
async function readEntry(tree: RepoTree, entry: RepoEntry): Promise<Buffer | null> {
    try {
        return await tree.read(entry);
    } catch (e) {
        const { code, message } = e as NodeJS.ErrnoException;
        console.error('[ComposeInputDiscovery] Could not read a file of the clone:', code ?? message);
        return null;
    }
}

/** Text of a file the repository may leave out (null when it does), or why the one it has cannot be used. */
async function readOptionalText(
    tree: RepoTree,
    relPath: string,
    label: string,
): Promise<{ text: string | null } | { refused: LookupRefusal }> {
    const found = tree.lookup(relPath, { followLast: true });
    if (found.kind === 'missing') return { text: null };
    if (found.kind !== 'found') return { refused: lookupRefusal(found.kind, label) };
    const content = await readEntry(tree, found);
    return content === null ? { refused: lookupRefusal('unreadable', label) } : { text: content.toString('utf8') };
}

/** Whether a build context can hold a copy of the entry. */
function isStageable(stat: fs.Stats, bounds: ManifestBounds): boolean {
    return stat.isDirectory() || (stat.isFile() && stat.size <= bounds.maxFileBytes);
}

/** An ignore file of a build context, with its repository path. */
interface ContextIgnore {
    path: string;
    matcher: DockerIgnoreMatcher;
}

/**
 * Which of the ignore files that apply to a build context leave an entry out.
 * `above` is the answer for its folder: what is below a folder that one of them
 * leaves out is left out by that one as well. A file the context lacks (null)
 * leaves nothing out.
 */
function leftOutBy(ignores: ReadonlyArray<ContextIgnore | null>, rel: string, isDir: boolean, above: readonly boolean[]): boolean[] {
    return ignores.map((ignore, i) => above[i] || (ignore?.matcher.matches(rel, isDir) ?? false));
}

function parseSubmodulePaths(gitmodules: string): string[] {
    const paths: string[] = [];
    for (const line of gitmodules.split(/\r?\n/)) {
        const m = /^\s*path\s*=\s*(.+)$/.exec(line);
        if (m) paths.push(posixRel(m[1].trim()));
    }
    return paths;
}

/** Where a declaration is written, for a refusal whose path is redacted. */
function declarationLabel(input: DeclaredInput): string {
    if (input.kind === 'include-env') return `include env_file in ${input.fromFile}`;
    if (input.kind !== 'interpolation-env') return `${input.kind} in ${input.fromFile}`;
    return input.fromFile === PROJECT_DECLARATION ? 'project .env' : `project .env of an include in ${input.fromFile}`;
}

export class ComposeInputDiscoveryService {
    private constructor() {
        // Stateless service; instantiate via getInstance().
    }

    private static instance: ComposeInputDiscoveryService | null = null;

    static getInstance(): ComposeInputDiscoveryService {
        if (!this.instance) this.instance = new ComposeInputDiscoveryService();
        return this.instance;
    }

    private refusal(sourcePath: string | null, kind: string, reason: string, actionable: boolean, sensitivity: InputSensitivity = 'medium'): RefusalInfo {
        return { sourcePath, kind, reason, actionable, sensitivity };
    }

    /** Unmanaged entry for an optional env_file compose skips at deploy time. */
    private optionalEnvUnmanaged(input: DeclaredInput, sourcePath: string, note: string): ComposeInputEntry {
        return {
            sourcePath,
            materializedPath: null,
            role: input.role,
            dependencyKind: input.kind,
            ownership: 'unmanaged',
            provenance: 'fetch',
            sensitivity: sensitivityFor(input.kind, 'medium'),
            contentSha256: null,
            sizeBytes: null,
            state: 'present',
            deletionAuthority: 'none',
            note,
        };
    }

    /**
     * Classify one resolved clone-relative path. Returns the refusal on
     * failure; callers record actionable refusals.
     */
    private async classifyPath(
        tree: RepoTree,
        relPath: string,
        bounds: ManifestBounds,
    ): Promise<{ ok: true; sizeBytes: number; contentSha256: string; content: Buffer } | { ok: false; refusal: RefusalInfo }> {
        if (!tree.contains(relPath)) {
            return { ok: false, refusal: this.refusal(relPath, 'out-of-bounds', `${relPath} resolves outside the repository`, true) };
        }
        if (hasGitMetaSegment(relPath)) {
            return { ok: false, refusal: this.refusal(relPath, 'git-meta', `${relPath} targets the .git metadata directory`, true) };
        }
        const depth = relPath.split('/').filter(Boolean).length;
        if (depth > bounds.maxPathDepth) {
            return { ok: false, refusal: this.refusal(relPath, 'path-too-deep', `${relPath} exceeds the path depth limit of ${bounds.maxPathDepth}`, true) };
        }

        const found = tree.lookup(relPath, { followLast: false });
        if (found.kind === 'missing') {
            return { ok: false, refusal: this.refusal(relPath, 'missing-file', `File not found in repository: ${relPath}`, true) };
        }
        if (found.kind !== 'found') {
            const { kind, reason } = lookupRefusal(found.kind, relPath);
            return { ok: false, refusal: this.refusal(relPath, kind, reason, true) };
        }
        const { stat } = found;
        if (stat.isDirectory()) {
            return { ok: false, refusal: this.refusal(relPath, 'not-a-file', `${relPath} is a directory; a file is required`, true) };
        }
        if (stat.isCharacterDevice() || stat.isBlockDevice() || stat.isSocket() || stat.isFIFO()) {
            return { ok: false, refusal: this.refusal(relPath, 'special-file', `${relPath} is a device, socket or pipe`, true) };
        }
        if (stat.size > bounds.maxFileBytes) {
            return { ok: false, refusal: this.refusal(relPath, 'file-too-large', `${relPath} is too large (${stat.size} bytes; maximum ${bounds.maxFileBytes})`, true) };
        }
        const content = await readEntry(tree, found);
        if (content === null) {
            const { kind, reason } = lookupRefusal('unreadable', relPath);
            return { ok: false, refusal: this.refusal(relPath, kind, reason, true) };
        }
        if (isLfsPointer(content.toString('utf8', 0, LFS_POINTER_PREFIX_LEN + 64))) {
            return { ok: false, refusal: this.refusal(relPath, 'lfs-pointer', `${relPath} is a Git LFS pointer; LFS content is not fetched`, true) };
        }
        return { ok: true, sizeBytes: stat.size, contentSha256: createHash('sha256').update(content).digest('hex'), content };
    }

    /** An ignore file of a build context, null when there is none, or why the one there is cannot be used. */
    private async readContextIgnore(tree: RepoTree, relPath: string): Promise<ContextIgnore | null | { refusal: RefusalInfo }> {
        const ignoreFile = await readOptionalText(tree, relPath, `Docker ignore file ${relPath}`);
        if ('refused' in ignoreFile) return { refusal: this.refusal(relPath, ignoreFile.refused.kind, ignoreFile.refused.reason, true) };
        if (ignoreFile.text === null) return null;
        try {
            return { path: relPath, matcher: compileDockerIgnore(ignoreFile.text.split(/\r?\n/)) };
        } catch (e) {
            console.error('[ComposeInputDiscovery] Could not compile a Docker ignore file:', (e as Error).message);
            return { refusal: this.refusal(relPath, 'invalid-ignore-file', `Docker ignore file ${relPath} has a pattern that is not valid`, true) };
        }
    }

    /**
     * Stage a file that a build reads and the walk of its context did not stage:
     * the Dockerfile and the ignore files, which Docker reads whatever they leave
     * out. Returns null for a Dockerfile that is not there or not a file, which
     * the build reports. A copy of a link's target is staged at the place of the link.
     */
    private async buildFileEntry(
        tree: RepoTree,
        relPath: string,
        materializedPath: string,
        note: string,
        bounds: ManifestBounds,
    ): Promise<ComposeInputEntry | null | { refusal: RefusalInfo }> {
        const found = tree.lookup(relPath, { followLast: true });
        if (found.kind === 'missing' || (found.kind === 'found' && !found.stat.isFile())) return null;
        const isLink = tree.lookup(relPath, { followLast: false }).kind === 'link';
        const sourcePath = isLink && found.kind === 'found' ? found.path : relPath;
        const classified = await this.classifyPath(tree, sourcePath, bounds);
        if (!classified.ok) return { refusal: classified.refusal };
        return this.dockerfileEntry(sourcePath, materializedPath, classified, note);
    }

    private dockerfileEntry(
        sourcePath: string,
        materializedPath: string,
        { contentSha256, sizeBytes }: { contentSha256: string; sizeBytes: number },
        note: string,
    ): ComposeInputEntry {
        return {
            sourcePath,
            materializedPath,
            role: 'dockerfile',
            dependencyKind: 'dockerfile',
            ownership: 'managed',
            provenance: 'fetch',
            sensitivity: 'medium',
            contentSha256,
            sizeBytes,
            state: 'present',
            deletionAuthority: 'sencho',
            note,
        };
    }

    /**
     * Plan build contexts with dockerignore semantics and byte accounting.
     * Context inputs arrive parser-resolved: sourcePath = the repository
     * context root, materializedPath = the stack-relative context root.
     */
    private async planBuildContexts(
        params: DiscoverFromCloneParams,
        tree: RepoTree,
        submodules: string[],
        contextInputs: DeclaredInput[],
        dockerfileInputs: DeclaredInput[],
        dockerfileServices: ReadonlySet<string>,
        refusals: RefusalInfo[],
    ): Promise<{ plans: ContextCopyPlan[]; entries: ComposeInputEntry[] }> {
        const { bounds, syncEnv } = params;
        const plans: ContextCopyPlan[] = [];
        const entries: ComposeInputEntry[] = [];

        for (const input of contextInputs) {
            const sourceResolved = input.sourcePath;
            const materializedResolved = input.materializedPath;
            if (sourceResolved === null || materializedResolved === null) {
                // Non-host context inputs always carry both coordinates; a
                // missing side means the parser could not reproduce the path
                // in the stack layout and must never be guessed.
                refusals.push(this.refusal(input.sourcePath, 'out-of-bounds', `Build context ${input.sourcePath ?? '(unnamed)'} cannot be reproduced in the stack layout`, true));
                continue;
            }
            // A repo-root context (`build: .`) is canonicalized to the empty
            // relative path: materializedPath '' is valid per the manifest
            // path rules, promotes the candidate root, and never collides
            // with '.'-rejection in manifest validation.
            const sourceRoot = sourceResolved === '.' || sourceResolved === '' ? '' : sourceResolved;
            const materializedRoot = materializedResolved === '.' || materializedResolved === '' ? '' : materializedResolved;

            const contextDir = tree.lookup(sourceRoot, { followLast: false });
            if (contextDir.kind === 'missing') {
                refusals.push(this.refusal(sourceRoot, 'missing-file', `Build context ${sourceRoot} does not exist in the repository`, true));
                continue;
            }
            if (contextDir.kind !== 'found') {
                const { kind, reason } = lookupRefusal(contextDir.kind, `Build context ${sourceRoot}`);
                refusals.push(this.refusal(sourceRoot, kind, reason, true));
                continue;
            }
            if (!contextDir.stat.isDirectory()) {
                refusals.push(this.refusal(sourceRoot, 'not-a-directory', `Build context ${sourceRoot} is not a directory`, true));
                continue;
            }

            // An explicit dockerfile resolves RELATIVE TO THE BUILD CONTEXT
            // (docker compose build spec); the parser emits it with
            // compose-file-dir provenance, so it is rebased here against the
            // context root and validated for containment.
            const dockerfileDecl = dockerfileInputs.find(
                (i) =>
                    i.kind === 'dockerfile' &&
                    i.fromFile === input.fromFile &&
                    i.service === input.service,
            );
            let dockerfileRel: string | null = null;
            let dockerfileOutsideContext = false;
            // Additional contexts are not the primary build context and never
            // inherit the service's dockerfile.
            const isPrimaryContext = input.kind === 'build-context';
            if (isPrimaryContext && dockerfileDecl && typeof dockerfileDecl.sourcePath === 'string') {
                const rebased = path.posix.normalize(path.posix.join(sourceRoot, dockerfileDecl.sourcePath));
                if (rebased === '..' || rebased.startsWith('../') || path.posix.isAbsolute(rebased)) {
                    refusals.push(this.refusal(dockerfileDecl.sourcePath, 'out-of-bounds', `Dockerfile ${dockerfileDecl.sourcePath} resolves outside the repository`, true));
                    continue;
                }
                dockerfileRel = rebased;
                // Compose resolves the dockerfile relative to the context. A
                // `../` form that stays inside the repository is allowed: the
                // dockerfile lands outside the context subtree, so it is
                // materialized as its own managed input below. Root contexts
                // (`''` or `'.'`) contain every repo-relative path.
                const inContext = sourceRoot === ''
                    ? !dockerfileRel.startsWith('../')
                    : dockerfileRel === sourceRoot || dockerfileRel.startsWith(`${sourceRoot}/`);
                dockerfileOutsideContext = !inContext;
            }
            // Docker's ignore selection: the context-root .dockerignore applies
            // by default; a Dockerfile-specific ignore file named
            // `<DockerfileName>.dockerignore` next to the dockerfile, in the
            // context or not, takes precedence when present. The one that
            // applies must be usable: a context planned without it would hold
            // files the author excludes.
            const inContextRoot = (rel: string): string => (sourceRoot ? `${sourceRoot}/${rel}` : rel);
            // Another compose file of the project can name the Dockerfile of
            // this service as well; the last one wins when they are merged.
            const namedElsewhere = !isPrimaryContext ? [] : dockerfileInputs
                .filter((i) => i !== dockerfileDecl && i.service === input.service && i.sourcePath !== null)
                .map((i) => path.posix.normalize(path.posix.join(sourceRoot, i.sourcePath!)))
                .filter((rel) => rel.startsWith(inContextRoot('')) && tree.lookup(rel, { followLast: true }).kind === 'found');
            let dockerfilePath = dockerfileRel ?? namedElsewhere.at(-1) ?? null;
            // Docker looks for these two names when no file of the project
            // says which Dockerfile the service has.
            if (isPrimaryContext && !dockerfileServices.has(input.service ?? '')) {
                const names = ['Dockerfile', 'dockerfile'].map(inContextRoot);
                dockerfilePath = names.find((rel) => tree.lookup(rel, { followLast: true }).kind !== 'missing') ?? names[0];
            }
            const specific = dockerfilePath === null ? null : await this.readContextIgnore(tree, `${dockerfilePath}.dockerignore`);
            if (specific !== null && 'refusal' in specific) {
                refusals.push(specific.refusal);
                continue;
            }
            // BuildKit reads the specific file and the classic builder only the
            // root one, and the node may have either. Unless this compose file
            // names a Dockerfile in the context, a file is left out only when
            // both leave it out, so that each builder finds what it sends.
            const ignores: Array<ContextIgnore | null> = [];
            if (specific !== null) ignores.push(specific);
            if (specific === null || dockerfileRel === null || dockerfileOutsideContext) {
                const root = await this.readContextIgnore(tree, inContextRoot('.dockerignore'));
                if (root === null || !('refusal' in root)) {
                    ignores.push(root);
                } else if (specific === null) {
                    refusals.push(root.refusal);
                    continue;
                } else {
                    ignores.push(null); // BuildKit does not read it here
                }
            }
            const nothingAbove = ignores.map(() => false);
            // Submodule containment (mirrors the ordinary-input check below):
            // a context rooted inside a submodule, or a submodule directory
            // inside the context, omits content the author's build would
            // include (submodule contents are never fetched). Refuse rather
            // than materialize a context that silently lacks it. A submodule
            // excluded by the context's dockerignore is excluded by the
            // author's build too, so it is not a refusal.
            // Folder links are followed first: a submodule is named by its own path.
            const contextPath = contextDir.path;
            const owner = submoduleOwner(contextPath, submodules);
            if (owner !== undefined) {
                refusals.push(this.refusal(sourceRoot, 'submodule', `Build context ${sourceRoot} is inside Git submodule ${owner}; submodule contents are not fetched`, true));
                continue;
            }
            const submoduleInContext = submodules.find((s) => {
                const rel = contextPath ? (s.startsWith(`${contextPath}/`) ? s.slice(contextPath.length + 1) : null) : s;
                if (rel === null) return false;
                // The walk prunes a directory subtree when any ancestor (or
                // the directory itself) matches; mirror that for the submodule
                // path so an ignored submodule is not a refusal.
                let prefix = '';
                for (const seg of rel.split('/')) {
                    prefix = prefix ? `${prefix}/${seg}` : seg;
                    if (leftOutBy(ignores, prefix, true, nothingAbove).some(Boolean)) return false;
                }
                return true;
            });
            if (submoduleInContext !== undefined) {
                refusals.push(this.refusal(sourceRoot, 'submodule', `Build context ${sourceRoot} contains Git submodule ${submoduleInContext}; submodule contents are not fetched`, true));
                continue;
            }

            if (dockerfileOutsideContext) {
                // Materialize the out-of-context dockerfile as its own managed
                // input (it is outside the context subtree the walk copies),
                // classified with the same lstat/symlink/containment/size/LFS
                // guards as every other repository input. Its materialized
                // path follows the same runtime base as the context itself
                // (compose resolves the dockerfile relative to the context at
                // its materialized location).
                const dfMaterialized = path.posix.normalize(path.posix.join(materializedRoot, dockerfileDecl!.sourcePath!));
                if (dfMaterialized === '..' || dfMaterialized.startsWith('../') || path.posix.isAbsolute(dfMaterialized)) {
                    refusals.push(this.refusal(dockerfileRel, 'out-of-bounds', `Dockerfile ${dockerfileRel} cannot be reproduced in the stack layout`, true));
                    continue;
                }
                const classified = await this.classifyPath(tree, dockerfileRel!, bounds);
                if (!classified.ok) {
                    refusals.push(classified.refusal);
                    continue;
                }
                entries.push(this.dockerfileEntry(dockerfileRel!, dfMaterialized, classified, 'Dockerfile outside the build context; materialized at its stack-relative path'));
            }

            // Walk the context subtree: filtered bytes, ignored count, LFS and
            // special-file detection, and the per-file hash inventory that
            // gives the context file-granular ownership.
            let contextBytes = 0;
            let ignoredCount = 0;
            let lfsInContext = false;
            let specialInContext: string | null = null;
            const contextFiles: Array<{ path: string; sha256: string; sizeBytes: number }> = [];
            // A name is only put in a message once the lookup confirms it.
            const unreadableInContext = `Build context ${sourceRoot || '.'} holds an entry that cannot be read`;
            const walk = async (rel: string, above: readonly boolean[]): Promise<void> => {
                const entriesList = await tree.list(inContextRoot(rel));
                if (entriesList === null) {
                    if (!above.some(Boolean)) specialInContext = unreadableInContext;
                    return;
                }
                for (const entry of entriesList) {
                    // Never counted or copied: `.git` is excluded from the
                    // materialized context by the copier, and counting it here
                    // would trip the size caps on repo-root contexts.
                    if (entry.name.toLowerCase() === '.git') continue;
                    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
                    if (materializedRoot === '' && childRel === '.env' && syncEnv) {
                        // The synced stack-root .env owns this path; the repo
                        // copy must not be hash-guarded against it.
                        continue;
                    }
                    const leftOut = leftOutBy(ignores, childRel, entry.isDirectory(), above);
                    if (leftOut.every(Boolean)) {
                        ignoredCount += 1;
                        continue;
                    }
                    const found = tree.lookup(inContextRoot(childRel), { followLast: false });
                    // An entry that cannot be staged is no refusal when one of
                    // the ignore files leaves it out.
                    if (leftOut.some(Boolean) && !(found.kind === 'found' && isStageable(found.stat, bounds))) {
                        ignoredCount += 1;
                        continue;
                    }
                    if (found.kind === 'link') {
                        specialInContext = `${childRel} is a symbolic link inside the build context`;
                        return;
                    }
                    if (found.kind !== 'found') {
                        specialInContext = unreadableInContext;
                        return;
                    }
                    const st = found.stat;
                    if (st.isDirectory()) {
                        await walk(childRel, leftOut);
                        if (specialInContext) return;
                        continue;
                    }
                    if (st.isCharacterDevice() || st.isBlockDevice() || st.isSocket() || st.isFIFO()) {
                        specialInContext = `${childRel} is a device, socket or pipe inside the build context`;
                        return;
                    }
                    if (st.size > bounds.maxFileBytes) {
                        specialInContext = `${childRel} is too large for the build context (${st.size} bytes)`;
                        return;
                    }
                    const content = await readEntry(tree, found);
                    const isPointer = content !== null && isLfsPointer(content.toString('utf8', 0, LFS_POINTER_PREFIX_LEN + 64));
                    if (leftOut.some(Boolean) && (content === null || isPointer)) {
                        ignoredCount += 1;
                        continue;
                    }
                    if (content === null) {
                        specialInContext = unreadableInContext;
                        return;
                    }
                    contextBytes += st.size;
                    contextFiles.push({ path: childRel, sha256: createHash('sha256').update(content).digest('hex'), sizeBytes: st.size });
                    if (isPointer) lfsInContext = true;
                }
            };
            await walk('', nothingAbove);

            // Docker reads these whatever the patterns leave out.
            const buildFiles = [...(dockerfileOutsideContext ? [] : [dockerfilePath]), ...namedElsewhere, ...ignores.map((ignore) => ignore?.path ?? null)]
                .filter((rel): rel is string => rel !== null);
            const stagedInContext = new Set(contextFiles.map((file) => inContextRoot(file.path)));
            let buildFileRefusal: RefusalInfo | null = null;
            for (const rel of buildFiles) {
                if (stagedInContext.has(rel)) continue;
                const place = path.posix.normalize(path.posix.join(materializedRoot, path.posix.relative(sourceRoot, rel)));
                const entry = await this.buildFileEntry(tree, rel, place, 'Read by the build; staged whatever the ignore files leave out', bounds);
                if (entry === null) continue;
                if ('refusal' in entry) {
                    buildFileRefusal = entry.refusal;
                    break;
                }
                entries.push(entry);
            }

            const isRepoRoot = sourceRoot === '';
            let note: string | null = null;
            if (specialInContext !== null) {
                refusals.push(this.refusal(sourceRoot, 'unsafe-context', specialInContext, true));
                continue;
            }
            if (lfsInContext) {
                refusals.push(this.refusal(sourceRoot, 'lfs-in-context', `Build context ${sourceRoot} contains Git LFS pointers`, true));
                continue;
            }
            if (buildFileRefusal !== null) {
                refusals.push(buildFileRefusal);
                continue;
            }
            if (isRepoRoot) {
                note = `Context is the repository root; bounded by GITSOURCE_MAX_BUILD_CONTEXT_BYTES (${bounds.maxContextBytes} bytes)`;
            }

            const plan: BuildContextPlan = {
                repoPath: materializedRoot,
                dockerfile: dockerfileRel,
                contextBytes,
                ignoredCount,
                dockerignoreApplied: ignores.some((ignore) => ignore !== null),
                excludedFromCopy: false,
                note,
                files: contextFiles,
            };
            plans.push({
                context: plan,
                srcRel: sourceRoot,
                destRel: materializedRoot,
            });
            // Contexts are tracked in buildContexts with per-file inventories;
            // a materializedPath entry in the input list is only emitted for
            // non-root contexts (a directory on disk). The root context (empty
            // path) must never become a stack-relative path for promotion or
            // stale cleanup to write/delete.
            if (materializedRoot !== '') {
                entries.push({
                    sourcePath: sourceRoot,
                    materializedPath: materializedRoot,
                    role: 'build-context',
                    dependencyKind: 'build-context',
                    ownership: 'managed',
                    provenance: 'fetch',
                    sensitivity: 'low',
                    contentSha256: null,
                    sizeBytes: contextBytes,
                    state: 'present',
                    deletionAuthority: 'sencho',
                    note,
                });
            }
        }
        // Merge context plans sharing the same root: multiple services in
        // one compose file referencing the same context with different
        // Dockerfiles produce one plan with the union of all file inventories
        // so no service loses required files.
        const mergedPlans: ContextCopyPlan[] = [];
        for (const plan of plans) {
            const existing = mergedPlans.find((mp) => caseKey(mp.context.repoPath) === caseKey(plan.context.repoPath));
            if (existing) {
                for (const f of plan.context.files) {
                    if (!existing.context.files.some((ef) => caseKey(ef.path) === caseKey(f.path))) {
                        existing.context.files.push(f);
                        existing.context.contextBytes += f.sizeBytes;
                    }
                }
            } else {
                mergedPlans.push(plan);
            }
        }
        return { plans: mergedPlans, entries };
    }

    /** The text of a compose file, or null after recording a refusal when it is not UTF-8. */
    private composeText(relPath: string, bytes: Buffer, refusals: RefusalInfo[]): string | null {
        const text = decodeComposeText(bytes);
        if (text === null) {
            refusals.push(this.refusal(relPath, 'unsupported-encoding', `Compose file ${relPath} is not UTF-8 text; save it as UTF-8`, true));
        }
        return text;
    }

    /** Parse the declarations of a project's compose files, recording what the parser refuses. */
    private parseProject(
        tree: RepoTree,
        ordered: Array<{ path: string; content: string }>,
        projectRoot: string | null,
        refusals: RefusalInfo[],
    ): ParsedDeclaredInputs {
        // The parser bounds the text it receives; this bounds the reads that
        // end without text.
        let undecodedBytes = 0;
        const parsed = parseDeclaredInputs(ordered, {
            projectRoot,
            keeps: (stackPath) => tree.keeps(stackPath),
            read: (repoPath) => {
                // Containment + size bound at the read boundary: include/extends
                // targets can carry `..` segments, and every read stays inside
                // the project and under the per-file limit.
                const found = tree.lookup(repoPath, { followLast: true });
                if (found.kind !== 'found' || !found.stat.isFile() || found.stat.size > MAX_REPO_READ_BYTES) return null;
                if (undecodedBytes > MAX_UNDECODED_BYTES) return null;
                try {
                    const text = this.composeText(repoPath, tree.readSync(found), refusals);
                    if (text !== null) return text;
                    undecodedBytes += found.stat.size;
                    return ''; // refused above; an empty file adds no second message
                } catch {
                    return null;
                }
            },
        });
        for (const err of parsed.parseErrors) refusals.push(this.refusal(null, 'parse-error', err, true));
        return parsed;
    }

    /**
     * Check the compose files of a staged project in the layout Compose runs
     * them from. A staged project can be applied long after it was fetched, so
     * the shape checks run on it too. `ownEnvFiles` are the env files directly
     * in the project that are the stack's own, whatever they link to.
     */
    async checkStagedProject(
        rootDir: string,
        composeFiles: string[],
        contextDir: string | null,
        ownEnvFiles: ReadonlySet<string>,
    ): Promise<StagedProjectCheck> {
        const refused = (refusal: string): StagedProjectCheck => ({ refusal, fileKeys: [], hostFileKeys: [], runInputs: [] });
        const refusals: RefusalInfo[] = [];
        const ordered: Array<{ path: string; content: string }> = [];
        const tree = new RepoTree(rootDir);
        const overrides = composeFiles.length === 1 && !contextDir ? COMPOSE_OVERRIDE_FILENAMES : [];
        for (const [index, file] of [...composeFiles, ...overrides].entries()) {
            if (!tree.contains(file)) return refused(`Compose path ${file} is outside the project`);
            const found = tree.lookup(file, { followLast: true });
            if (found.kind === 'missing') continue; // reported by the Compose validation that follows
            if (found.kind !== 'found') return refused(lookupRefusal(found.kind, `Compose path ${file}`).reason);
            if (found.stat.isDirectory()) return refused(`Compose path ${file} is a folder, not a file`);
            const bytes = await readEntry(tree, found);
            if (bytes === null) return refused(lookupRefusal('unreadable', `Compose path ${file}`).reason);
            const content = this.composeText(file, bytes, refusals);
            if (content !== null) ordered.push({ path: file, content });
            if (index >= composeFiles.length) break; // one override file applies
        }
        const parsed = this.parseProject(tree, ordered, contextDir, refusals);
        if (refusals.length > 0) return refused(refusals[0].reason);
        if (parsed.dynamic.some(({ kind }) => kind === 'include' || kind === 'extends')) {
            return refused('An include or extends path holds a variable; write the path out');
        }
        for (const input of parsed.inputs) {
            const { kind, sourcePath, baseDir, fromFile } = input;
            const isEnv = kind === 'include-env' || kind === 'interpolation-env';
            if (isEnv && sourcePath !== null && !ownEnvFiles.has(sourcePath) && !tree.keeps(sourcePath)) {
                return refused(`${declarationLabel(input)} is not a file of the repository`);
            }
            if (kind !== 'include' && kind !== 'extends') continue;
            if (sourcePath !== null && isUrl(sourcePath)) return refused(`An ${kind} path in ${fromFile} is a URL; remote files are not fetched`);
            if (sourcePath === null || baseDir === 'host') return refused(`${kind} path ${sourcePath} in ${fromFile} is not a file of the repository`);
        }
        const hostKinds = [
            ...parsed.inputs.filter(({ kind, materializedPath }) => materializedPath === null
                || (isServiceFileKey(kind) && !(kind === 'env_file' && ownEnvFiles.has(materializedPath)) && !tree.keeps(materializedPath))),
            ...parsed.dynamic,
        ].map((input) => input.kind);
        const kinds = [...parsed.inputs.map((input) => input.kind), ...hostKinds];
        return {
            refusal: null,
            fileKeys: [...new Set(kinds.filter(isServiceFileKey))],
            hostFileKeys: [...new Set(hostKinds.filter(isServiceFileKey))],
            runInputs: parsed.runInputs,
        };
    }

    /**
     * Why an env file of a staged single-file project is refused, or null. The
     * compose files are listed in the Git source, not in `COMPOSE_FILE`. The
     * reason names the env file and the variable, and holds no value.
     */
    async composeFileVariableRefusal(
        rootDir: string,
        composeFiles: string[],
        contextDir: string | null,
        envFiles: string[],
    ): Promise<string | null> {
        if (composeFiles.length !== 1 || contextDir) return null;
        // Env file arguments carry resolved paths, so both sides are resolved.
        const root = fs.realpathSync(path.resolve(rootDir));
        const shared = { remaining: MAX_COMPOSE_ENV_COPIED };
        for (const file of new Set(['.env', ...envFiles])) {
            // Read the way Compose reads it, also through a link: a pull writes
            // none, so one is the operator's own, and no value is reported.
            const abs = path.resolve(root, file);
            // Inline barrier at the read sink (CodeQL path-injection).
            if (!abs.startsWith(root + path.sep)) continue; // the operator's own file, not the repository's
            let text: string;
            try {
                text = await fs.promises.readFile(abs, 'utf8');
            } catch (e) {
                if (['ENOENT', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) continue; // no env file to read
                throw e;
            }
            if (!text.includes('COMPOSE_FILE')) continue;
            const name = path.relative(root, abs);
            const env = new ComposeEnvFiles(() => undefined, {
                maxRawValue: MAX_COMPOSE_ENV_RAW_VALUE,
                maxStatementReads: MAX_COMPOSE_ENV_STATEMENT_READS,
                maxTemplateDepth: MAX_COMPOSE_TEMPLATE_DEPTH,
                shared,
            });
            try {
                env.read(text);
            } catch {
                return `${name} mentions COMPOSE_FILE and cannot be read the way Compose reads it; remove COMPOSE_FILE from it`;
            }
            if (env.assigned('COMPOSE_FILE') !== undefined) {
                return `${name} sets COMPOSE_FILE; remove it and list the compose files in the Git source`;
            }
        }
        return null;
    }

    /**
     * Run full discovery against the clone. Returns the classified inventory
     * plus the copy plans (dockerignore matchers) the candidate builder needs;
     * actionable refusals are included and the caller decides abort vs
     * tolerate.
     */
    async discoverFromClone(
        params: DiscoverFromCloneParams,
    ): Promise<InventoryResult & { contextCopyPlans: ContextCopyPlan[] }> {
        const { cloneDir, composePaths, contextDir, bounds } = params;
        const projectRoot = contextDir ?? null;
        const refusals: RefusalInfo[] = [];
        const dynamic: DynamicInput[] = [];
        const tree = new RepoTree(cloneDir);
        // Without the submodule list, a path inside one would pass as missing.
        const gitmodules = await readOptionalText(tree, '.gitmodules', '.gitmodules');
        if ('refused' in gitmodules) {
            refusals.push(this.refusal('.gitmodules', gitmodules.refused.kind, gitmodules.refused.reason, true));
        }
        const submodules = 'text' in gitmodules ? parseSubmodulePaths(gitmodules.text ?? '') : [];

        // Read the ordered explicit compose files (non-throwing).
        const ordered: Array<{ path: string; content: string }> = [];
        for (const p of composePaths) {
            const result = await this.classifyPath(tree, p, bounds);
            if (!result.ok) {
                refusals.push(result.refusal);
                continue;
            }
            const content = this.composeText(p, result.content, refusals);
            if (content !== null) ordered.push({ path: p, content });
        }
        if (ordered.length === 0) {
            return { inputs: [], refusals, buildContexts: [], contextCopyPlans: [], dynamic, counts: { managed: 0, unmanaged: 0, refused: refusals.length } };
        }

        // Implicit override: only when the runtime invocation stays plain
        // `docker compose` auto-discovery. A single explicit -f with no project
        // directory keeps auto-discovery (deriveAppliedSpec returns null), but
        // a configured project directory forces explicit -f arguments, which
        // suppress auto-discovery (compose merge docs: explicit -f disables it).
        //
        // Search next to the primary compose file (Compose's effective project
        // directory), not at projectRoot / the repository root when those
        // differ. A monorepo subproject must not absorb a sibling project's
        // root-level override.
        let implicitOverridePath: string | null = null;
        if (composePaths.length === 1 && !contextDir) {
            const primaryDir = posixDir(composePaths[0]);
            for (const candidate of COMPOSE_OVERRIDE_FILENAMES) {
                const rel = primaryDir ? `${primaryDir}/${candidate}` : candidate;
                const result = await this.classifyPath(tree, rel, bounds);
                if (result.ok) {
                    implicitOverridePath = rel;
                    const content = this.composeText(rel, result.content, refusals);
                    if (content !== null) ordered.push({ path: rel, content });
                    break;
                }
                // Compose loads the first override present, so one that cannot
                // be used is refused rather than passed over.
                if (result.refusal.kind !== 'missing-file') {
                    refusals.push(result.refusal);
                    break;
                }
            }
        }

        const parsed = this.parseProject(tree, ordered, projectRoot, refusals);
        dynamic.push(...parsed.dynamic);

        // Track running aggregate counts against the bounds (explicit compose
        // files and the implicit override count toward the caps too).
        let managedCount = 0;
        let managedBytes = 0;
        const inputs: ComposeInputEntry[] = [];

        // Explicit compose files (ordered). The content is already in memory,
        // so the content hash is computed here: the apply-time divergence guard
        // needs a sha for every managed present file, compose.yaml included, or
        // a hand-edited compose file would be silently overwritten.
        composePaths.forEach((p, index) => {
            const local = index === 0 ? PRIMARY_COMPOSE_FILENAME : posixRel(p);
            const role: InputRole = index === 0 ? 'compose-primary' : 'compose-additional';
            const content = ordered.find((o) => o.path === p)?.content ?? null;
            inputs.push({
                sourcePath: p,
                materializedPath: local,
                role,
                dependencyKind: 'explicit',
                ownership: 'managed',
                provenance: 'fetch',
                sensitivity: 'medium',
                contentSha256: content !== null ? createHash('sha256').update(content).digest('hex') : null,
                sizeBytes: content !== null ? Buffer.byteLength(content, 'utf8') : 0,
                state: 'present',
                deletionAuthority: 'sencho',
                note: null,
            });
            managedCount += 1;
            managedBytes += content !== null ? Buffer.byteLength(content, 'utf8') : 0;
        });
        if (implicitOverridePath) {
            const content = ordered.find((o) => o.path === implicitOverridePath)?.content ?? '';
            // Primary compose relocates to stack-root compose.yaml; the override
            // must land beside it (basename only) so plain auto-discovery finds it.
            inputs.push({
                sourcePath: implicitOverridePath,
                materializedPath: path.posix.basename(posixRel(implicitOverridePath)),
                role: 'compose-override',
                dependencyKind: 'implicit-override',
                ownership: 'managed',
                provenance: 'fetch',
                sensitivity: 'medium',
                contentSha256: createHash('sha256').update(content).digest('hex'),
                sizeBytes: Buffer.byteLength(content, 'utf8'),
                state: 'present',
                deletionAuthority: 'sencho',
                note: 'Implicit compose override auto-discovered for single-file stacks',
            });
            managedCount += 1;
            managedBytes += Buffer.byteLength(content, 'utf8');
        }

        // Classify the parser's declarations. The parser resolved every path
        // in both coordinate systems (source = repo, materialized = runtime);
        // this loop only classifies against the clone and records entries.
        for (const input of parsed.inputs) {
            const kind = input.kind;
            // Host forms (absolute, home-relative, and out-of-repo paths,
            // external resources, name-only references): unmanaged, never
            // copied, never deleted. Include/extends cannot be enumerated
            // from a host path, so they are refused rather than silently
            // dropped from the model.
            if (input.sourcePath === null || input.baseDir === 'host') {
                if (kind === 'include' || kind === 'extends') {
                    refusals.push(this.refusal(input.sourcePath, 'out-of-bounds', `${input.sourcePath} is outside the repository and cannot be fetched`, true, sensitivityFor(kind, 'medium')));
                    continue;
                }
                const hostAbsolute = input.sourcePath !== null && isHostAbsolutePath(input.sourcePath);
                inputs.push({
                    sourcePath: null,
                    materializedPath: null,
                    ...(input.sourcePath !== null ? { hostSourcePath: input.sourcePath } : {}),
                    role: input.role,
                    dependencyKind: kind,
                    ownership: 'unmanaged',
                    provenance: 'fetch',
                    sensitivity: sensitivityFor(kind, 'low'),
                    contentSha256: null,
                    sizeBytes: null,
                    state: 'present',
                    deletionAuthority: 'none',
                    note: hostEntryNote(hostAbsolute, kind, input.baseDir),
                });
                continue;
            }
            if (isUrl(input.sourcePath)) {
                // URL includes can carry embedded credentials; treat them as
                // high sensitivity so the redaction covers them.
                refusals.push(this.refusal(input.sourcePath, 'url-include', `${input.sourcePath} is a URL; remote includes are not fetched`, true, 'high'));
                continue;
            }

            // Build contexts and their dockerfiles are planned separately
            // below (the dockerfile is rebased against its context there).
            if (kind === 'build-context' || kind === 'build-additional-context' || kind === 'dockerfile') continue;

            const sourcePath = input.sourcePath;
            const materializedPath = input.materializedPath;
            if (materializedPath === null) {
                // Non-host inputs always carry both coordinates; a missing
                // materialized side must never be guessed from the source.
                refusals.push(this.refusal(sourcePath, 'out-of-bounds', `${sourcePath} cannot be reproduced in the stack layout`, true));
                continue;
            }

            // Submodule containment check. An OPTIONAL env_file inside a
            // submodule is absent at deploy time and compose skips it, so it
            // is recorded as unmanaged like any other missing optional file.
            const located = tree.lookup(sourcePath, { followLast: false });
            const inSubmodule = submoduleOwner('path' in located ? located.path : sourcePath, submodules) ?? null;
            if (inSubmodule !== null) {
                if (input.required === false) {
                    inputs.push(this.optionalEnvUnmanaged(input, sourcePath, 'Optional env file inside a Git submodule; compose skips it at deploy time'));
                    continue;
                }
                refusals.push(this.refusal(sourcePath, 'submodule', `${sourcePath} is inside Git submodule ${inSubmodule}; submodule contents are not fetched`, true, sensitivityFor(kind, 'medium')));
                continue;
            }

            // When the synced stack-root .env owns the same path (no project
            // dir), the interpolation env must NOT be hash-guarded: the apply
            // stages the sync content over it, so a managed entry would record
            // the repo hash and the next apply would refuse .env as locally
            // modified forever. Record it unmanaged in that case.
            if (kind === 'interpolation-env' && params.syncEnv === true && sourcePath === '.env') {
                inputs.push({
                    sourcePath,
                    materializedPath: null,
                    role: 'env',
                    dependencyKind: 'interpolation-env',
                    ownership: 'unmanaged',
                    provenance: 'fetch',
                    sensitivity: 'high',
                    contentSha256: null,
                    sizeBytes: null,
                    state: 'present',
                    deletionAuthority: 'none',
                    note: 'Owned by the synced stack-root .env; not hash-guarded by the repository copy',
                });
                continue;
            }

            // A project .env that is missing is not a refusal: compose tolerates an
            // absent project env (variables resolve from the environment), and the
            // synced stack-root .env covers the common case. Record it unmanaged.
            // One that is there but cannot be used is classified, and refused, below.
            if (kind === 'interpolation-env' && tree.lookup(sourcePath, { followLast: true }).kind === 'missing') {
                inputs.push({
                    sourcePath,
                    materializedPath: null,
                    role: 'env',
                    dependencyKind: 'interpolation-env',
                    ownership: 'unmanaged',
                    provenance: 'fetch',
                    sensitivity: 'high',
                    contentSha256: null,
                    sizeBytes: null,
                    state: 'present',
                    deletionAuthority: 'none',
                    note: 'No project .env in the repository; interpolation falls back to the environment at deploy time',
                });
                continue;
            }

            const classified = await this.classifyPath(tree, sourcePath, bounds);
            if (!classified.ok) {
                if (classified.refusal.kind === 'missing-file' && input.required === false) {
                    // env_file map form with required: false: compose skips a
                    // missing optional file instead of failing. Record it as
                    // an unmanaged entry (never a refusal).
                    inputs.push(this.optionalEnvUnmanaged(input, sourcePath, 'Optional env file not present in the repository; compose skips it'));
                    continue;
                }
                refusals.push({
                    ...classified.refusal,
                    sensitivity: sensitivityFor(kind, 'medium'),
                    ...(isSensitiveKind(kind) ? { declaredBy: declarationLabel(input) } : {}),
                });
                continue;
            }
            if (managedCount + 1 > bounds.maxFiles) {
                refusals.push(this.refusal(sourcePath, 'too-many-files', `Materialization would exceed ${bounds.maxFiles} files`, true, sensitivityFor(kind, 'medium')));
                continue;
            }
            if (managedBytes + classified.sizeBytes > bounds.maxBytes) {
                refusals.push(this.refusal(sourcePath, 'too-many-bytes', `Materialization would exceed ${bounds.maxBytes} bytes (${managedBytes} so far)`, true, sensitivityFor(kind, 'medium')));
                continue;
            }
            managedCount += 1;
            managedBytes += classified.sizeBytes;
            const sensitivity: InputSensitivity = isSensitiveKind(kind) ? 'high' : 'medium';
            inputs.push({
                sourcePath,
                materializedPath,
                role: input.role,
                dependencyKind: kind,
                ownership: 'managed',
                provenance: 'fetch',
                sensitivity,
                contentSha256: classified.contentSha256,
                sizeBytes: classified.sizeBytes,
                state: 'present',
                deletionAuthority: 'sencho',
                note: null,
            });
        }

        // Dynamic ${VAR} paths resolve at deploy time from the environment and
        // can never be enumerated against the clone. Persist each as an
        // explicit unmanaged entry so the manifest inventory never silently
        // drops a declared input (create and pull both consume this inventory).
        // Dynamic include/extends cannot be materialized at all (the candidate
        // can never contain the variable-resolved file), so they are refused.
        for (const dyn of dynamic) {
            if (dyn.kind === 'include' || dyn.kind === 'extends') {
                refusals.push(this.refusal(dyn.sourcePath, 'dynamic-include', `${dyn.sourcePath} is a dynamic ${dyn.kind} path; the included file cannot be materialized`, true));
                continue;
            }
            inputs.push({
                sourcePath: dyn.sourcePath,
                materializedPath: null,
                role: roleForDynamicKind(dyn.kind),
                dependencyKind: dyn.kind,
                ownership: 'unmanaged',
                provenance: 'fetch',
                sensitivity: sensitivityFor(dyn.kind, 'medium'),
                contentSha256: null,
                sizeBytes: null,
                state: 'present',
                deletionAuthority: 'none',
                note: dyn.note,
            });
        }

        // Build contexts.
        const contextInputs = parsed.inputs.filter((i) => (i.kind === 'build-context' || i.kind === 'build-additional-context') && i.baseDir !== 'host');
        const dockerfileInputs = parsed.inputs.filter((i) => i.kind === 'dockerfile' && i.baseDir !== 'host');
        const { plans, entries: contextEntries } = await this.planBuildContexts(params, tree, submodules, contextInputs, dockerfileInputs, parsed.dockerfileServices, refusals);
        inputs.push(...contextEntries);

        // Sync env entry (stack-root .env) is recorded by the caller (it knows
        // sync_env + env_path); interpolation-env classification is covered above.

        // Root contexts share the stack root with managed inputs (compose.yaml,
        // .env, configs). Remove context files that already have a managed-input
        // owner so the manifest collision check and candidate copy never dupe.
        const managedPaths = new Set(inputs.filter((i) => i.materializedPath !== null).map((i) => caseKey(i.materializedPath!)));
        const reconciledBuildContexts = plans.map((p) => {
            const files = p.context.files.filter((f) => {
                    const key = caseKey(p.context.repoPath ? `${p.context.repoPath}/${f.path}` : f.path);
                    return !managedPaths.has(key);
                });
            return {
                ...p,
                context: {
                    ...p.context,
                    files,
                    contextBytes: files.reduce((total, file) => total + file.sizeBytes, 0),
                },
            };
        });
        for (const plan of reconciledBuildContexts) {
            if (plan.context.contextBytes > bounds.maxContextBytes) {
                refusals.push(
                    this.refusal(
                        plan.context.repoPath || '.',
                        'context-unbounded',
                        `Merged build context ${plan.context.repoPath || '.'} is ${plan.context.contextBytes} bytes after ownership reconciliation; the maximum is ${bounds.maxContextBytes}`,
                        true,
                    ),
                );
            }
        }

        // Deduplicate managed inputs by stack-relative path: two services
        // referencing the same file (shared env_file, config, or Dockerfile)
        // produce one entry so the candidate writer never rejects a duplicate.
        // Case-only collisions (Config.yml vs config.yml) are refused: silently
        // dropping one leaves compose config looking for a file that was never
        // staged, and leaks internal candidate paths into the validation error.
        const dedupedInputs: ComposeInputEntry[] = [];
        const seenByCase = new Map<string, ComposeInputEntry>();
        for (const entry of inputs) {
            if (entry.materializedPath !== null) {
                const key = caseKey(entry.materializedPath);
                const prior = seenByCase.get(key);
                if (prior) {
                    if (prior.materializedPath !== entry.materializedPath) {
                        refusals.push(
                            this.refusal(
                                entry.sourcePath ?? entry.materializedPath,
                                'case-collision',
                                `Case-only path collision between ${prior.materializedPath} and ${entry.materializedPath}; both cannot be materialized on a case-insensitive filesystem`,
                                true,
                            ),
                        );
                    }
                    continue;
                }
                seenByCase.set(key, entry);
            }
            dedupedInputs.push(entry);
        }

        return {
            inputs: dedupedInputs,
            refusals,
            buildContexts: reconciledBuildContexts.map((p) => p.context),
            contextCopyPlans: reconciledBuildContexts,
            dynamic,
            counts: {
                managed: dedupedInputs.filter((i) => i.ownership === 'managed').length,
                unmanaged: dedupedInputs.filter((i) => i.ownership === 'unmanaged').length,
                refused: refusals.length,
            },
        };
    }

    /**
     * Copy the materialized project into the candidate dir: managed files at
     * their stack-relative paths plus dockerignore-filtered build contexts.
     * Enforces aggregate bounds mid-copy and throws with running counts on
     * violation (callers convert to a refusal). Never copies `.git`.
     */
    async walkAndCopy(
        cloneDir: string,
        destDir: string,
        files: CopyEntry[],
        contexts: ContextCopyPlan[],
        bounds: ManifestBounds,
    ): Promise<CopyResult> {
        let copiedFiles = 0;
        let copiedBytes = 0;
        const seen = new Set<string>();
        const tree = new RepoTree(cloneDir);

        const writeOne = async (srcRel: string, destRel: string): Promise<void> => {
            const found = tree.lookup(srcRel, { followLast: false });
            if (found.kind !== 'found' || !found.stat.isFile()) throw new Error(`Not a regular file of the repository: ${destRel}`);
            const { stat } = found;
            if (stat.size > bounds.maxFileBytes) {
                throw new Error(`File too large to materialize: ${destRel} (${stat.size} bytes)`);
            }
            if (copiedFiles + 1 > bounds.maxFiles) {
                throw new Error(`Materialization exceeds ${bounds.maxFiles} files`);
            }
            if (copiedBytes + stat.size > bounds.maxBytes) {
                throw new Error(`Materialization exceeds ${bounds.maxBytes} bytes (${copiedBytes} so far)`);
            }
            // Inline barrier at the writeFile sink (CodeQL path-injection).
            const destRoot = path.resolve(destDir);
            const destAbs = path.resolve(destRoot, destRel);
            if (!destAbs.startsWith(destRoot + path.sep)) {
                throw new Error(`Destination escapes the candidate dir: ${destRel}`);
            }
            const key = caseKey(destRel);
            if (seen.has(key)) throw new Error(`Duplicate materialized path (case-insensitive): ${destRel}`);
            seen.add(key);
            await fs.promises.mkdir(path.dirname(destAbs), { recursive: true });
            // Keep the checked-out file mode (an executable script stays one).
            // Given at creation, since some filesystems reject a later chmod.
            await fs.promises.writeFile(destAbs, await tree.read(found), { mode: stat.mode & 0o777 });
            copiedFiles += 1;
            copiedBytes += stat.size;
        };

        for (const file of files) {
            await writeOne(file.srcRel, file.destRel);
        }

        for (const plan of contexts) {
            // Context files are copied from the INVENTORY (plan.context.files),
            // not from a re-walk of the directory with the first plan's matcher.
            // This means merged plans (multiple services sharing a context with
            // different Dockerfiles) copy the exact union their manifests record.
            for (const f of plan.context.files) {
                const srcRel = plan.srcRel ? `${plan.srcRel}/${f.path}` : f.path;
                const destRel = plan.destRel && plan.destRel !== '.' ? `${plan.destRel}/${f.path}` : f.path;
                // Sencho metadata must never reach the live stack.
                if (f.path === '.candidate-complete') continue;
                // A repo-root context overlaps the managed file set: paths
                // already copied as managed inputs must not be copied again.
                if (seen.has(caseKey(destRel))) continue;
                await writeOne(srcRel, destRel);
            }
        }

        return { copiedFiles, copiedBytes };
    }
}
