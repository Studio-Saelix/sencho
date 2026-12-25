/**
 * Pure Compose input declaration parser for the Git managed-project
 * materializer. Walks compose YAML (explicit files plus recursive include /
 * extends.file graphs) and emits every repository-local input that can affect
 * validation or deployment, WITHOUT touching the filesystem: file contents are
 * injected via the `read` callback so this module stays side-effect free and
 * testable.
 *
 * Every declaration is resolved in TWO coordinate systems:
 * - source: the repository path of the file (what the clone contains), and
 * - materialized: the stack-relative path the file occupies at runtime.
 * They diverge when the runtime layout relocates a file: the primary compose
 * file always lands at the stack root, so its entire include/extends graph
 * (and every project-relative path declared in it) shifts by the primary's
 * repository directory prefix. Merged (-f) files keep their own repository
 * paths, but their include/extends graph resolves against the base file's
 * directory at source and shifts to the stack root at runtime when no context
 * dir is configured; include/extends-reached files keep their own project
 * directory unless a relocation applies.
 *
 * Resolution rules (compose spec / compose-go loader):
 * - `include:`, `extends.file`, and include map-form `env_file` paths resolve
 *   against the current level's EFFECTIVE PROJECT base (the compose-go local
 *   resource loader's WorkingDir is the project directory): the context dir,
 *   or the base file's directory for merged (-f) files at the top level; the
 *   including include-entry's project directory for nested includes.
 * - An included project's interpolation env defaults to `.env` in its project
 *   directory; absence is tolerated.
 * - For a long-form include path LIST, the FIRST resolved path is the
 *   included project's main file and defines its directory; later paths are
 *   overrides of the same project. include map-form `project_directory`
 *   overrides the included project's directory.
 * - service `env_file`, top-level `configs`/`secrets` `file:`, `label_file`
 *   and `build.context` resolve against the effective project directory: the
 *   context dir, or the base file's directory for merged (-f) files; files
 *   reached via include/extends keep their own project directory. An omitted
 *   build context defaults to that project directory.
 * - Absolute (POSIX, Windows drive/UNC, drive-relative, root-relative) and
 *   home-relative (`~`) paths are HOST paths: emitted with baseDir 'host' so
 *   the classifier records them as unmanaged (data inputs) or refuses them
 *   (include/extends), never adopting a same-named repository file.
 *
 * Never throws: parse errors are collected into `parseErrors` and surface as
 * refusals at classification time.
 */
import path from 'path';
import YAML, { isAlias, isMap, isScalar, isSeq, Scalar } from 'yaml';
import type { Document, Node, YAMLMap } from 'yaml';
import type {
    DeclaredInput,
    DynamicInput,
    InputDependencyKind,
    InputRole,
    ParsedDeclaredInputs,
    RunInput,
} from '../types/gitProjectManifest';
import { namesNoOtherBuildInput, namesOutsideProfile, PRE_START_FILE_KEYS } from './composeRunKeys';
import { composeShapeError, foldLineBreaks, isBlankYaml, repositoryFileError, repositoryPathError, SEPARATOR_ERROR, withoutSeparators } from './composeFileShape';

// Refuse to parse anything beyond this bound so a malformed (or adversarial)
// compose file cannot exhaust heap while walking the project. Mirrors the cap
// in composeDependencyParse.ts / composePreview.ts.
const MAX_COMPOSE_PARSE_BYTES = 1_048_576; // 1 MiB

// Ordinary Compose files share configuration through YAML anchors, and the
// yaml package's default budget of 100 references refuses them long before
// they stop being ordinary. Keep a finite budget far above that reuse while
// retaining the library's nested-expansion accounting (an anchor's cost is
// multiplied by the aliases nested inside it, so this is not a raw
// document-wide reference quota and does not disable hostility checks).
// The capture parser (`parseComposeYaml` below), the services route
// (routes/stacks.ts imports this constant) and Stack Anatomy
// (frontend/src/lib/anatomy.ts mirrors the value; change both together) use
// this budget. Other Compose readers keep the library default.
export const MAX_COMPOSE_ALIAS_COUNT = 10_000;

// Compose expands YAML merge keys (`<<`), but the inventory parser does not:
// doing so through the yaml option copies an anchor once per merge reference,
// which the alias budget and the source-size cap do not bound, and a merge that
// hides a declaration the inventory must enumerate would write a generation
// that silently omits it. The inventory therefore inspects merges and fails
// such a file closed. The service-name projection may expand merges only after
// the expansion guard has bounded the source. Harmless merges (restart,
// logging, image and similar) stay accepted.
type MergeWalkRole = 'root' | 'service' | 'build' | 'include' | 'resource' | 'extends' | 'env-file' | 'volume';

const MERGE_HIDDEN_DECLARATION_KEYS: Record<MergeWalkRole, ReadonlySet<string>> = {
    root: new Set(['services', 'jobs', 'include', 'configs', 'secrets']),
    service: new Set(['env_file', 'label_file', 'build', 'volumes', 'extends', 'provider']),
    build: new Set(['context', 'dockerfile', 'additional_contexts', 'secrets']),
    include: new Set(['path', 'env_file', 'project_directory']),
    resource: new Set(['file']),
    extends: new Set(['file']),
    'env-file': new Set(['path']),
    volume: new Set(['source', 'type']),
};

// Declared only in a Git source; rollback capture reads neither.
const STRICT_ONLY_KEYS: ReadonlySet<string> = new Set(['jobs', 'provider']);

// Emitted-declaration bound. Alias resolution shares the anchor's value, but
// the walk re-reads it for every reference, so a file at the alias budget can
// otherwise multiply a large anchor into millions of input records. A real
// project is orders of magnitude below this; past it the file is refused like
// any other unbounded input.
const MAX_DECLARED_INPUTS = 100_000;

// Merge-key inspection bound. The detector re-reads an anchor's keys for every
// merge that references it, so a large anchor reused across many services
// costs keys x references. Past this many inspected keys the file is refused
// rather than spending unbounded time on a synchronous request.
const MAX_MERGE_KEY_SCANS = 100_000;
// Sentinel key; it is only compared against declaration names, which never
// contain NUL, so a YAML key cannot be mistaken for it.
const MERGE_KEY_SCAN_EXCEEDED = '\u0000merge-key-scan-exceeded';

// Collected diagnostics bound. A file can multiply invalid declarations through
// anchors inside the alias and size caps; the error list must stay finite even
// though the parse is refused.
const MAX_PARSE_ERRORS = 100;

// Include/extends recursion bound; deeper graphs are refused as unsupported.
const MAX_INCLUDE_DEPTH = 16;

// Compose files and Compose text walked per project, a file counted again for
// each project directory it is read under. The same bounds as the expansion
// guard, which refuses a larger project before Compose runs. They apply to a
// Git source only.
const MAX_WALKED_FILES = 512;
const MAX_WALKED_CHARS = 8 * 1024 * 1024;

export interface ParseOptions {
    /** Repo-relative project root (today's context_dir); null = repo root. */
    projectRoot: string | null;
    /** Fetches a repo-relative file's content for include/extends recursion; null when unreadable. */
    read: (repoPath: string) => string | null;
    /**
     * Report what cannot be enumerated instead of failing on it: an include or
     * extends path that holds a variable is listed as dynamic and not followed,
     * an include `project_directory` that holds a variable is listed as dynamic
     * and its project is not walked, and one outside the project root is
     * recorded as an outside input. Authored rollback capture sets this because
     * it accepts a partial generation. Git materialization leaves it unset: a
     * project it cannot enumerate completely must not be materialized.
     *
     * Unset also applies the shape rules of a Git source (composeFileShape.ts).
     */
    reportUnenumerable?: boolean;
    /** Whether a path of the stack folder stays in it once links are followed. Unset takes every path as written. */
    keeps?: (stackPath: string) => boolean;
}

/** An include or extends target that is reported but not read. */
const NOT_FOLLOWED: Readonly<{ source: null; materialized: null }> = { source: null, materialized: null };

const DYNAMIC_PATH_NOTE = 'Path contains a variable; resolved by Compose at deploy time, not enumerated.';

interface ComposeRefs {
    /** The files come from a Git source: its shape rules and read limits apply. */
    strict: boolean;
    inputs: DeclaredInput[];
    dynamic: DynamicInput[];
    parseErrors: string[];
    capReached: boolean;
    walkedChars: number;
    /** Set once the project reaches a read limit; no further file is read. */
    walkStopped: boolean;
    /** What the project opens outside itself only while Compose runs a command. */
    runInputs: Set<RunInput>;
    /** Services whose `build` says which Dockerfile they have. */
    dockerfileServices: Set<string>;
    /** `keeps` of the options. */
    keeps: (stackPath: string) => boolean;
    /** The runtime base of the main project, for paths that Compose never resolves from an included file. */
    mainProjectBase: string | null;
    /** The build folders and Dockerfiles of each service, across all files. */
    buildPaths: Map<string, BuildPaths>;
    /** Set once a service extends another, so a build can combine two services. */
    hasExtends: boolean;
    /** The `pre_start` lists that were read, because an anchor can give one to many services. */
    readHooks: WeakSet<object>;
}

/** One service's build folders, by their place in the stack folder, and its Dockerfiles as they are written. */
interface BuildPaths {
    contexts: Set<string>;
    dockerfiles: Set<string>;
}

/**
 * Walk context for one compose file: its repository path, its runtime
 * (materialized) path ('' = stack root), and the project bases used to
 * resolve project-relative declarations in both coordinate systems.
 */
interface FileContext {
    repoPath: string;
    runtimePath: string;
    projectBase: string | null;
    runtimeProjectBase: string | null;
}

function isMapping(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when the path contains a Compose `$VAR` / `${VAR}` interpolation form. */
export function isDynamicPath(p: string): boolean {
    if (p.includes('${')) return true;
    return /\$[A-Za-z_][A-Za-z0-9_]*/.test(p);
}

// A Compose variable name; case is ignored.
const COMPOSE_VARIABLE = /\$[_a-z]/iu;

/** Absolute (POSIX, Windows drive/UNC, drive-relative, root-relative) or home-relative host path. */
export function isHostAbsolutePath(p: string): boolean {
    return p.startsWith('/') || p.startsWith('~') || /^[A-Za-z]:/.test(p) || p.startsWith('\\');
}

export function isUrl(p: string): boolean {
    return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(p);
}

function dirOf(p: string): string | null {
    return p && p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : null;
}

/** Normalize a resolved path; null when it escapes its base (.. / absolute). */
function normalizeWithinBase(candidate: string): string | null {
    // Backslashes are normalized BEFORE collapse so `sub\..\x` (Windows-style
    // separators) collapses and escapes are detected, never emitted raw.
    const normalized = path.posix.normalize(candidate.replace(/\\/g, '/')).replace(/^\.\//, '');
    if (normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) return null;
    return normalized;
}

/** Resolve a path against a base; null when the result escapes the base. */
function resolveWithinBase(base: string | null, target: string): string | null {
    return normalizeWithinBase(base ? `${base}/${target}` : target);
}

/** Flatten a `<<` value (a map, a list of maps, or nested merges) into its maps. */
function mergeSourceMaps(value: unknown): Array<Record<string, unknown>> {
    const maps: Array<Record<string, unknown>> = [];
    const stack: unknown[] = [value];
    const seen = new WeakSet<object>();
    while (stack.length > 0) {
        const item = stack.pop();
        if (Array.isArray(item)) {
            for (const entry of item) stack.push(entry);
            continue;
        }
        if (!item || typeof item !== 'object') continue;
        if (seen.has(item)) continue;
        seen.add(item);
        const record = item as Record<string, unknown>;
        if (record['<<'] !== undefined) stack.push(record['<<']);
        maps.push(record);
    }
    return maps;
}

/**
 * Keys a mapping inherits through `<<` and does not override explicitly.
 * Null means the inspection budget ran out; the caller refuses the file.
 */
function inheritedMergeKeys(record: Record<string, unknown>, budget: { remaining: number }): string[] | null {
    const merged = new Set<string>();
    for (const source of mergeSourceMaps(record['<<'])) {
        for (const key of Object.keys(source)) {
            if (budget.remaining-- <= 0) return null;
            if (key !== '<<') merged.add(key);
        }
    }
    for (const key of Object.keys(record)) {
        if (budget.remaining-- <= 0) return null;
        if (key !== '<<') merged.delete(key);
    }
    return [...merged];
}

/**
 * True when the document carries an explicit `!!merge` tag. yaml expands those
 * even without the merge option, bypassing both the alias budget and the
 * fail-closed merge check, so they are refused before the document is
 * materialised.
 */
function hasTaggedMergeKey(node: unknown): boolean {
    const stack: unknown[] = [node];
    const seen = new WeakSet<object>();
    while (stack.length > 0) {
        const item = stack.pop();
        if (!item || typeof item !== 'object' || seen.has(item)) continue;
        seen.add(item);
        const record = item as Record<string, unknown>;
        if (record.tag === 'tag:yaml.org,2002:merge') return true;
        if (Array.isArray(record.items)) {
            for (const child of record.items) stack.push(child);
        }
        if (record.key !== undefined) stack.push(record.key);
        if (record.value !== undefined) stack.push(record.value);
    }
    return false;
}

/** Raised when a Compose document uses a merge form this parser will not expand. */
export class UnsupportedComposeMergeError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UnsupportedComposeMergeError';
    }
}

/**
 * Raised when a Compose document's service names cannot be listed. The reason
 * is a sentence the caller can prefix with the file's name.
 */
export class ComposeServiceListRefusal extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = 'ComposeServiceListRefusal';
    }
}

/**
 * Keep every mapping key's literal text on the syntax tree before the library
 * converts it to a JavaScript object.
 *
 * `toJS` stringifies a key's resolved value, so the plain keys `1e999` and
 * `Infinity` both become `"Infinity"` (one property is lost) and a long
 * hexadecimal or octal key is rewritten as its decimal value. Compose reads a
 * map key as the text it was written with, so a scalar key that resolves to a
 * non-string keeps its source text. Scalar values are untouched.
 */
function preserveLiteralMapKeys(node: unknown): void {
    const stack: unknown[] = [node];
    const seen = new WeakSet<object>();
    while (stack.length > 0) {
        const current = stack.pop();
        if (!current || typeof current !== 'object' || seen.has(current)) continue;
        seen.add(current);
        if (isMap(current)) {
            for (const pair of current.items) {
                const key = pair.key;
                if (isScalar(key) && typeof key.value !== 'string') {
                    key.value = typeof key.source === 'string' ? key.source : String(key.value);
                }
                stack.push(pair.value);
            }
            continue;
        }
        if (isSeq(current)) {
            for (const item of current.items) stack.push(item);
        }
    }
}

/**
 * Parse one Compose document under the parser's finite alias budget and keep
 * its mapping keys literal (see `preserveLiteralMapKeys`).
 *
 * Every document is read with the YAML 1.2 core schema, even when it carries an
 * explicit `%YAML 1.1` directive. Letting the directive select the library's
 * 1.1 schema would make its scalar typing (for example `on`, `yes` or a
 * timestamp) diverge from the 1.2 view the Compose inventory and the authored
 * source reader use. A 1.1 directive is accepted, so it alone never refuses the
 * file, and its `<<` keys are inspected exactly like a 1.2 document's.
 * Explicitly tagged merges are still refused because yaml expands them under
 * any schema, before materialisation.
 */
function parseComposeDocument(content: string): Document.Parsed {
    const document = YAML.parseDocument(content, { schema: 'core', resolveKnownTags: true });
    if (document.errors.length > 0) throw document.errors[0];
    if (hasTaggedMergeKey(document.contents)) {
        throw new UnsupportedComposeMergeError('tagged YAML merge keys are not supported');
    }
    preserveLiteralMapKeys(document.contents);
    return document;
}

/**
 * Parse a Compose document under the parser's finite alias budget.
 *
 * Merges stay unexpanded so the inventory can inspect them for hidden
 * declarations; the service-name projection expands them itself.
 */
export function parseComposeYaml(content: string): unknown {
    return parseComposeDocument(content).toJS({ maxAliasCount: MAX_COMPOSE_ALIAS_COUNT });
}

/** Bound on keys inspected while expanding merges for the service list. */
const MAX_SERVICE_KEY_SCANS = 100_000;

interface ProjectedMapEntry {
    key: string;
    value: Node | null;
}

/** Literal key text for a scalar or alias key; null for a collection key. */
function literalKeyText(key: Node | null, document: Document.Parsed): string | null {
    let node = key;
    if (isAlias(node)) node = node.resolve(document) ?? null;
    if (!isScalar(node)) return null;
    if (typeof node.value === 'string') return node.value;
    return typeof node.source === 'string' ? node.source : String(node.value);
}

/** True only for the YAML merge key: an untagged plain `<<` scalar. */
function isMergeKey(key: Node | null): boolean {
    return isScalar(key)
        && key.tag === undefined
        && (key.type === undefined || key.type === Scalar.PLAIN)
        && key.value === '<<';
}

/** The mapping nodes an ordinary merge key contributes, through aliases. */
function projectedMergeSourceMaps(value: Node | null, document: Document.Parsed): YAMLMap[] {
    const resolved = isAlias(value) ? value.resolve(document) ?? null : value;
    if (isSeq(resolved)) {
        const maps: YAMLMap[] = [];
        for (const item of resolved.items) {
            const target = isAlias(item) ? item.resolve(document) ?? null : item;
            if (isMap(target)) maps.push(target);
        }
        return maps;
    }
    if (isMap(resolved)) return [resolved];
    throw new ComposeServiceListRefusal(
        'uses a YAML merge key whose value is not a mapping. Replace it with a mapping or remove it, then try again.',
    );
}

/**
 * Entries of a mapping after ordinary `<<` merges, with explicit keys winning
 * and an earlier map in a merge sequence winning over a later one.
 */
function effectiveMapEntries(
    map: YAMLMap,
    document: Document.Parsed,
    budget: { remaining: number },
    active: Set<object>,
): ProjectedMapEntry[] {
    if (active.has(map)) return [];
    active.add(map);
    const entries: ProjectedMapEntry[] = [];
    const byKey = new Map<string, ProjectedMapEntry>();
    for (const pair of map.items) {
        const keyNode = pair.key as Node | null;
        const valueNode = pair.value as Node | null;
        if (budget.remaining-- <= 0) throw serviceKeyBudgetRefusal();
        if (isMergeKey(keyNode)) {
            for (const source of projectedMergeSourceMaps(valueNode, document)) {
                for (const entry of effectiveMapEntries(source, document, budget, active)) {
                    if (budget.remaining-- <= 0) throw serviceKeyBudgetRefusal();
                    if (byKey.has(entry.key)) continue;
                    byKey.set(entry.key, entry);
                    entries.push(entry);
                }
            }
            continue;
        }
        const key = literalKeyText(keyNode, document);
        if (key === null) continue;
        const existing = byKey.get(key);
        if (existing) existing.value = valueNode;
        else {
            const entry = { key, value: valueNode };
            byKey.set(key, entry);
            entries.push(entry);
        }
    }
    return entries;
}

function serviceKeyBudgetRefusal(): ComposeServiceListRefusal {
    return new ComposeServiceListRefusal(
        `expands YAML merges beyond the ${MAX_SERVICE_KEY_SCANS.toLocaleString('en-US')}-key listing budget, ` +
        'so Sencho refused to list its services. Remove some merge reuse or list the services directly, then try again.',
    );
}

/**
 * Project a Compose document to the service names the Compose model reports.
 *
 * Names stay literal: the keys are read from the syntax tree, so a resolved
 * number such as `1e999` keeps its source spelling and stays distinct from
 * `Infinity`, and a `%YAML 1.1` directive cannot turn the service `on` into a
 * boolean. Ordinary merge keys are expanded, so a `<<` on the `services` map or
 * the document root contributes the names Compose lists; a merge inside one
 * service definition only contributes attributes and does not add a name. An
 * explicitly tagged `!!str <<` is a literal key, not a merge; an explicit
 * `!!merge` tag is refused because Compose expands it before this parser can
 * inspect it. The caller must have bounded the source with the expansion guard
 * first: merge expansion copies a source map once per reference, and the key
 * scan has its own bound. Throws `ComposeServiceListRefusal` for an explicit
 * merge tag or an unlistable merge; parser errors and the alias budget error
 * from the shared parser are rethrown for the caller to map.
 */
export function listComposeServiceNames(content: string): string[] {
    let document: Document.Parsed;
    try {
        document = parseComposeDocument(content);
    } catch (error) {
        if (error instanceof UnsupportedComposeMergeError) {
            throw new ComposeServiceListRefusal(
                'uses an explicit YAML merge tag, which Sencho does not expand when listing services. ' +
                'Replace it with an ordinary merge or list the services directly, then try again.',
            );
        }
        throw error;
    }
    // Materialise once under the shared alias budget, exactly as the inventory
    // parser does, so this path keeps the same finite alias accounting.
    document.toJS({ maxAliasCount: MAX_COMPOSE_ALIAS_COUNT });
    if (!isMap(document.contents)) return [];
    const budget = { remaining: MAX_SERVICE_KEY_SCANS };
    const rootEntries = effectiveMapEntries(document.contents, document, budget, new Set());
    const servicesEntry = rootEntries.find((entry) => entry.key === 'services');
    let services = servicesEntry?.value ?? null;
    if (isAlias(services)) services = services.resolve(document) ?? null;
    if (!isMap(services)) return [];
    return effectiveMapEntries(services, document, budget, new Set()).map((entry) => entry.key);
}

/**
 * Name the first declaration a merge key could hide from the inventory, walking
 * only the parts of the document this parser enumerates. Unused anchors and
 * harmless merges do not match. Every `<<` key counts here, including a quoted
 * or string-tagged one: the inventory fails closed when such a key could hide a
 * declaration, while the service-name projection keeps the literal forms
 * distinct. The walk is iterative and the visited set is keyed by role, because
 * the same anchor can be reached as a service, a build, an env_file entry and
 * so on, and each role protects different keys.
 */
function findMergeHiddenDeclaration(node: unknown, rootRole: MergeWalkRole, strict: boolean): string | null {
    const seen = new WeakMap<object, Set<MergeWalkRole>>();
    const budget = { remaining: MAX_MERGE_KEY_SCANS };
    const stack: Array<{ node: unknown; role: MergeWalkRole }> = [{ node, role: rootRole }];
    while (stack.length > 0) {
        const current = stack.pop()!;
        const value = current.node;
        const role = current.role;
        if (!value || typeof value !== 'object') continue;
        let roles = seen.get(value);
        if (roles === undefined) {
            roles = new Set<MergeWalkRole>();
            seen.set(value, roles);
        }
        if (roles.has(role)) continue;
        roles.add(role);

        if (Array.isArray(value)) {
            for (const item of value) stack.push({ node: item, role });
            continue;
        }

        const record = value as Record<string, unknown>;
        if (record['<<'] !== undefined) {
            const declared = MERGE_HIDDEN_DECLARATION_KEYS[role];
            const merged = inheritedMergeKeys(record, budget);
            if (merged === null) return MERGE_KEY_SCAN_EXCEEDED;
            for (const key of merged) {
                if (declared.has(key) && (strict || !STRICT_ONLY_KEYS.has(key))) return key;
            }
        }

        if (role === 'root') {
            const services = record.services;
            if (services && typeof services === 'object' && !Array.isArray(services)) {
                // Every inherited key here is a service definition, so a
                // non-empty merge on the container can hide declarations.
                const serviceMap = services as Record<string, unknown>;
                if (serviceMap['<<'] !== undefined) {
                    const merged = inheritedMergeKeys(serviceMap, budget);
                    if (merged === null) return MERGE_KEY_SCAN_EXCEEDED;
                    if (merged.length > 0) return 'services';
                }
                for (const service of Object.values(serviceMap)) {
                    stack.push({ node: service, role: 'service' });
                }
            }
            if (record.include !== undefined) stack.push({ node: record.include, role: 'include' });
            for (const [key, childRole] of [
                ['jobs', 'service'],
                ['configs', 'resource'],
                ['secrets', 'resource'],
            ] as const) {
                const resources = key === 'jobs' && !strict ? undefined : record[key];
                if (!resources || typeof resources !== 'object' || Array.isArray(resources)) continue;
                const resourceMap = resources as Record<string, unknown>;
                if (resourceMap['<<'] !== undefined) {
                    const merged = inheritedMergeKeys(resourceMap, budget);
                    if (merged === null) return MERGE_KEY_SCAN_EXCEEDED;
                    if (merged.length > 0) return key;
                }
                for (const definition of Object.values(resourceMap)) {
                    stack.push({ node: definition, role: childRole });
                }
            }
        } else if (role === 'service') {
            for (const [key, childRole] of [
                ['build', 'build'],
                ['extends', 'extends'],
                ['env_file', 'env-file'],
                ['volumes', 'volume'],
            ] as const) {
                if (record[key] === undefined) continue;
                stack.push({ node: record[key], role: childRole });
            }
        } else if (role === 'build') {
            // Every additional_contexts entry is a path, so any non-empty
            // merge there hides one regardless of the inherited names.
            const additional = record.additional_contexts;
            if (additional && typeof additional === 'object' && !Array.isArray(additional)) {
                const additionalMap = additional as Record<string, unknown>;
                if (additionalMap['<<'] !== undefined) {
                    const merged = inheritedMergeKeys(additionalMap, budget);
                    if (merged === null) return MERGE_KEY_SCAN_EXCEEDED;
                    if (merged.length > 0) return 'additional_contexts';
                }
            }
        }
    }
    return null;
}

function pushParseError(refs: ComposeRefs, message: string): void {
    if (refs.parseErrors.length >= MAX_PARSE_ERRORS) return;
    refs.parseErrors.push(message);
}

/** Record why a Git source's file is not accepted. Rollback capture has no such rule. */
function pushShapeError(refs: ComposeRefs, message: string): void {
    if (refs.strict) pushParseError(refs, message);
}

/**
 * True once the shared declaration list reaches its finite budget. The error is
 * emitted once and names the file whose walk reached the bound, so both callers
 * still turn it into a refusal rather than a truncated inventory.
 */
function atDeclaredInputCap(refs: ComposeRefs, fromFile: string): boolean {
    if (refs.inputs.length + refs.dynamic.length < MAX_DECLARED_INPUTS) return false;
    if (!refs.capReached) {
        refs.capReached = true;
        pushParseError(
            refs,
            `Cannot enumerate compose file ${fromFile}: exceeds the ${MAX_DECLARED_INPUTS}-entry declared-input cap`,
        );
    }
    return true;
}

function emitInput(
    refs: ComposeRefs,
    rawPath: string | null,
    sourcePath: string | null,
    materializedPath: string | null,
    kind: InputDependencyKind,
    role: InputRole,
    fromFile: string,
    baseDir: DeclaredInput['baseDir'],
    service: string | null = null,
    required = true,
): void {
    if (atDeclaredInputCap(refs, fromFile)) return;
    if (rawPath !== null && (isDynamicPath(rawPath) || (refs.strict && COMPOSE_VARIABLE.test(rawPath)))) {
        refs.dynamic.push({ sourcePath: rawPath, kind, note: DYNAMIC_PATH_NOTE });
        return;
    }
    refs.inputs.push({ sourcePath, materializedPath, baseDir, kind, role, fromFile, service, required });
}

/**
 * Emit a project-relative declaration resolved in both coordinate systems.
 * Host/absolute paths and paths that escape either base are emitted as host
 * inputs (the classifier records them unmanaged or refuses include/extends).
 */
function emitProjectRelative(
    refs: ComposeRefs,
    raw: string,
    kind: InputDependencyKind,
    role: InputRole,
    fromFile: string,
    ctx: FileContext,
    baseDir: DeclaredInput['baseDir'],
    service: string | null = null,
    required = true,
): void {
    // Compose on Linux reads a backslash as part of a name, and the two paths
    // resolved below read it as a separator, so such a path is a host path.
    const readByCompose = kind === 'env_file' || kind === 'label_file';
    if (isHostAbsolutePath(raw) || (refs.strict && readByCompose && raw.includes('\\'))) {
        emitInput(refs, raw, raw, null, kind, role, fromFile, 'host', service, required);
        return;
    }
    const source = resolveWithinBase(ctx.projectBase, raw);
    const materialized = resolveWithinBase(ctx.runtimeProjectBase, raw);
    if (source === null || materialized === null) {
        emitInput(refs, raw, raw, null, kind, role, fromFile, 'host', service, required);
        return;
    }
    emitInput(refs, raw, source, materialized, kind, role, fromFile, baseDir, service, required);
}

function asString(value: unknown): string | undefined {
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    return undefined;
}

/**
 * The text of a declared path, or undefined when the key is absent or null.
 * A Git source with any other value is refused, so its inventory is complete.
 */
function pathText(refs: ComposeRefs, value: unknown, what: string, fromFile: string): string | undefined {
    const text = asString(value);
    if (text === undefined && value !== undefined && value !== null) {
        pushShapeError(refs, `${what} in ${fromFile} must be text`);
    }
    return text;
}

/** `pathText` for a key where rollback capture reads a number as no path. */
function stringText(refs: ComposeRefs, value: unknown, what: string, fromFile: string): string | undefined {
    return refs.strict || typeof value === 'string' ? pathText(refs, value, what, fromFile) : undefined;
}

/** The paths of a string-or-list-of-strings value, each read by `pathText`. */
function pathTextList(refs: ComposeRefs, value: unknown, what: string, fromFile: string): string[] {
    return (Array.isArray(value) ? value : [value])
        .map((item) => pathText(refs, item, what, fromFile))
        .filter((item): item is string => item !== undefined);
}

/** Normalize an env_file entry (string, list item, or map {path, required}) to its path and optionality. */
function envFilePath(value: unknown): { path: string; required: boolean } | undefined {
    if (typeof value === 'string') return { path: value, required: true };
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const p = (value as Record<string, unknown>).path;
        const path = asString(p);
        if (path === undefined) return undefined;
        const required = (value as Record<string, unknown>).required;
        return { path, required: required !== false };
    }
    return undefined;
}


/** Normalize a configs/secrets entry to a file path, or null for external/env forms. */
function resourceFilePath(refs: ComposeRefs, value: unknown, what: string, fromFile: string): string | null {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        if (record.external === true) return null; // docker supplies it; only an explicit true applies
        if ('env' in record || 'environment' in record) return null; // env-injected
        // Undefined for a plain {} or a name-only reference.
        return pathText(refs, record.file, what, fromFile) ?? null;
    }
    return null;
}

function shortFormBindSource(volume: string): string | null {
    // A drive-letter prefix (C:\ or C:) keeps its colon as part of the
    // source; the source/target separator is the NEXT colon. UNC sources
    // (\\server\share) have no colon and split at the separator as usual.
    const separator = /^[A-Za-z]:/.test(volume) ? volume.indexOf(':', 2) : volume.indexOf(':');
    if (separator === -1) return null;
    const src = volume.slice(0, separator);
    // Named volumes have no path separators or leading dot/slash/tilde.
    if (/^[A-Za-z0-9_.-]+$/.test(src) && !src.startsWith('.') && !src.startsWith('~')) return null;
    return src;
}

/** Collect bind-mount host sources from a service volumes list. */
function collectBindMounts(volumes: unknown, fromFile: string, refs: ComposeRefs, ctx: FileContext): void {
    const emitBindSource = (src: string): void => {
        if (isHostAbsolutePath(src)) {
            // Keep the raw host spelling so a caller that knows the stack root
            // can tell an absolute path inside the stack from one outside it.
            emitInput(refs, src, src, null, 'bind-mount', 'bind-mount', fromFile, 'host');
        } else {
            emitProjectRelative(refs, src, 'bind-mount', 'bind-mount', fromFile, ctx, 'project-root');
        }
    };
    if (!Array.isArray(volumes)) return;
    for (const entry of volumes) {
        if (typeof entry === 'string') {
            const src = shortFormBindSource(entry);
            if (src !== null) emitBindSource(src);
            continue;
        }
        if (!isMapping(entry)) {
            pathText(refs, entry, 'volumes entry', fromFile);
            continue;
        }
        const type = stringText(refs, entry.type, 'volume type', fromFile);
        const source = stringText(refs, entry.source, 'volume source', fromFile);
        if (type === 'bind' && source !== undefined) emitBindSource(source);
    }
}

/** The schemes of a build folder that is fetched or is an image. Another one, such as `oci-layout://`, can name a folder of the host. */
const FETCHED = /^(?:https?|git|ssh|docker-image):\/\//;
/** A text that can be more than a path: a URL, an image, a service or a repository. */
const NAMED = /:|^git@|^github\.com\//;

/**
 * Where in the stack folder the file or folder is that Compose opens while it
 * runs a command, or null when it can be outside. What is fetched has no place
 * and counts as the stack folder itself.
 *
 * A plain relative path starts in `base`, and is outside once it climbs above
 * the stack folder. A URL or a name is also a path when the repository holds a
 * folder of that name, so no prefix makes up for a `..` in it. A variable can
 * hold any path, and Compose on Linux reads a backslash as part of a name.
 * `roots` are the absolute forms of the stack folder, where they are known.
 */
export function placeInStack(text: string, base: string | null = null, roots: readonly string[] = []): string | null {
    const root = roots.find((dir) => text === dir || text.startsWith(`${dir}/`));
    const rest = root === undefined ? text : `.${text.slice(root.length)}`;
    if (/[$\\]/.test(rest) || isHostAbsolutePath(rest)) return null;
    if (NAMED.test(rest)) return rest.includes('..') || (rest.includes('://') && !FETCHED.test(rest)) ? null : '';
    const placed = resolveWithinBase(root === undefined ? base : null, rest);
    return placed === '.' ? '' : placed?.replace(/\/$/, '') ?? null;
}

/** Note what a build can read outside the stack folder. The builder prints lines of it. */
function noteBuildInputs(build: Record<string, unknown>, service: string, refs: ComposeRefs, ctx: FileContext): void {
    const context = placeInStack(asString(build.context) ?? '.', ctx.runtimeProjectBase);
    const merged = [build, ...mergeSourceMaps(build['<<'])];
    if (context === null || !refs.keeps(context) || !merged.every(namesNoOtherBuildInput)) refs.runInputs.add('build');

    const paths = refs.buildPaths.get(service) ?? { contexts: new Set(), dockerfiles: new Set() };
    refs.buildPaths.set(service, paths);
    paths.contexts.add(context ?? '');
    const dockerfile = asString(build.dockerfile);
    if (dockerfile === undefined) return;
    paths.dockerfiles.add(dockerfile);
    const place = placeInStack(dockerfile, context);
    if (place !== null && !refs.keeps(place)) refs.runInputs.add('build');
}

/**
 * Whether a Dockerfile can be outside the stack folder. It starts in the build
 * folder, which can come from another file of the project, or from the service
 * that this one extends.
 */
function hasOutsideDockerfile({ buildPaths, hasExtends }: ComposeRefs): boolean {
    const services = [...buildPaths.values()];
    const groups: BuildPaths[] = hasExtends
        ? [{
            contexts: new Set(services.flatMap(({ contexts }) => [...contexts])),
            dockerfiles: new Set(services.flatMap(({ dockerfiles }) => [...dockerfiles])),
        }]
        : services;
    return groups.some(({ contexts, dockerfiles }) => {
        // The folder with the fewest levels is the first one a path climbs out of.
        const levels = (folder: string): number => (folder === '' ? 0 : folder.split('/').length);
        const shallowest = [...contexts].reduce((a, b) => (levels(b) < levels(a) ? b : a), [...contexts][0] ?? '');
        return [...dockerfiles].some((dockerfile) => placeInStack(dockerfile, shallowest) === null);
    });
}

/** Collect build declarations (context, dockerfile, secrets, additional contexts). */
function collectBuild(build: unknown, fromFile: string, refs: ComposeRefs, ctx: FileContext, service: string): void {
    if (!isMapping(build)) {
        const shortContext = stringText(refs, build, 'build', fromFile);
        if (shortContext !== undefined) {
            emitProjectRelative(refs, shortContext, 'build-context', 'build-context', fromFile, ctx, 'compose-file-dir', service);
            noteBuildInputs({ context: shortContext }, service, refs, ctx);
        }
        return;
    }
    const record = build;
    // An omitted context defaults to the declaring file's project directory
    // (compose spec); resolved by emitProjectRelative.
    const context = stringText(refs, record.context, 'build.context', fromFile) ?? '.';
    emitProjectRelative(refs, context, 'build-context', 'build-context', fromFile, ctx, 'compose-file-dir', service);
    if ([record, ...mergeSourceMaps(record['<<'])].some((map) => (map.dockerfile ?? map.dockerfile_inline ?? null) !== null)) {
        refs.dockerfileServices.add(service);
    }
    const dockerfile = stringText(refs, record.dockerfile, 'build.dockerfile', fromFile);
    if (dockerfile !== undefined) {
        // A relative Dockerfile is relative to the context; the classifier rebases it.
        const baseDir = isHostAbsolutePath(dockerfile) ? 'host' : 'compose-file-dir';
        emitInput(refs, dockerfile, dockerfile, null, 'dockerfile', 'dockerfile', fromFile, baseDir, service);
    }
    if (record.secrets && Array.isArray(record.secrets)) {
        // Long syntax carries only source/target/uid/gid/mode; `source` names
        // a TOP-LEVEL SECRET (compose errors if it is not defined in the
        // top-level secrets section), never a file path. The referenced
        // secret's file, when file-backed, is emitted by the top-level
        // secrets walk; the reference itself is recorded as unmanaged, the
        // same as the string form.
        record.secrets.forEach(() => {
            emitInput(refs, null, null, null, 'build-secret', 'build-secret', fromFile, 'host', service);
        });
    }
    // additional_contexts: mapping (name -> value) or list of NAME=VALUE
    // strings (compose build spec). Path values are project-relative inputs;
    // type:// and service: values are supplied by the image builder at build
    // time and recorded unmanaged.
    let additional: Array<[string, unknown]> = [];
    if (record.additional_contexts && typeof record.additional_contexts === 'object' && !Array.isArray(record.additional_contexts)) {
        additional = Object.entries(record.additional_contexts as Record<string, unknown>);
    } else if (Array.isArray(record.additional_contexts)) {
        for (const item of record.additional_contexts) {
            const text = pathText(refs, item, 'build.additional_contexts', fromFile);
            if (text !== undefined) {
                const eq = text.indexOf('=');
                if (eq > 0) additional.push([text.slice(0, eq), text.slice(eq + 1)]);
            }
        }
    }
    noteBuildInputs(build, service, refs, ctx);
    for (const [, value] of additional) {
        const p = pathText(refs, value, 'build.additional_contexts', fromFile);
        if (p === undefined) continue;
        if (isUrl(p) || p.startsWith('service:')) {
            emitInput(refs, p, p, null, 'build-additional-context', 'build-additional-context', fromFile, 'host', service);
        } else {
            emitProjectRelative(refs, p, 'build-additional-context', 'build-additional-context', fromFile, ctx, 'compose-file-dir', service);
        }
    }
}

/** The first key in the `pre_start` entries of a service that names a file. A list that services share is read once. */
function preStartFileKey(definitions: Array<Record<string, unknown>>, refs: ComposeRefs): string | undefined {
    const hooks = definitions.flatMap(({ pre_start: entries }) => {
        if (typeof entries !== 'object' || entries === null || refs.readHooks.has(entries)) return [];
        refs.readHooks.add(entries);
        return mergeSourceMaps(entries);
    });
    return PRE_START_FILE_KEYS.find((key) => hooks.some((hook) => hook[key] !== undefined && hook[key] !== null));
}

/** Walk one service definition for file-backed inputs. */
function walkService(serviceName: string, service: unknown, fromFile: string, refs: ComposeRefs, ctx: FileContext): void {
    if (!service || typeof service !== 'object' || Array.isArray(service)) return;
    const record = service as Record<string, unknown>;

    // extends.file (map form) is emitted and recursed by parseFileInner, which
    // needs the resolved target for the recursion; the string form extends a
    // sibling service in the same file.

    const envFile = record.env_file;
    if (envFile !== undefined) {
        const entries = Array.isArray(envFile) ? envFile : [envFile];
        for (const entry of entries) {
            const p = envFilePath(entry);
            if (p !== undefined) {
                emitProjectRelative(refs, p.path, 'env_file', 'env', fromFile, ctx, 'compose-file-dir', null, p.required);
            } else {
                pushParseError(refs, `env_file entry in ${fromFile} has no resolvable path`);
            }
        }
    }

    for (const labelFile of pathTextList(refs, record.label_file, 'label_file', fromFile)) {
        emitProjectRelative(refs, labelFile, 'label_file', 'label-file', fromFile, ctx, 'compose-file-dir');
    }

    if (record.build !== undefined) collectBuild(record.build, fromFile, refs, ctx, serviceName);
    collectBindMounts(record.volumes, fromFile, refs, ctx);
    if (record.extends !== undefined) refs.hasExtends = true;
    // Compose reads the path of a profile from the main project directory, also when an included or extended file names it.
    const isInside = (profile: string): boolean => {
        const place = placeInStack(profile, refs.mainProjectBase);
        return place !== null && refs.keeps(place);
    };
    const definitions = [record, ...mergeSourceMaps(record['<<'])];
    if (definitions.some((source) => namesOutsideProfile(source.security_opt, isInside))) refs.runInputs.add('seccomp');
    if (record.provider !== undefined && record.provider !== null) {
        pushShapeError(refs, `Service "${serviceName}" in ${fromFile} uses "provider", which makes Docker Compose run a program on the host; a stack from Git cannot use it, so remove it`);
    }
    const hookKey = preStartFileKey(definitions, refs);
    if (hookKey !== undefined) {
        pushShapeError(refs, `Service "${serviceName}" in ${fromFile} sets "${hookKey}" in "pre_start", where a stack from Git cannot use it; set it on the service instead`);
    }

    // Per-service configs/secrets references are keys into the top-level
    // maps, which the top-level walk emits; nothing to record here.
}

/** A refused path for a message. A URL or a path with `@` can carry a user name or token, so it is left out. */
function shownPath(raw: string): string {
    return raw.includes('@') || isUrl(raw) ? '' : ` ${raw}`;
}

/**
 * Emit an include `env_file` of a Git source, which names a file inside the
 * project. The message leaves the path out, as for every env file.
 */
function emitIncludeEnv(
    refs: ComposeRefs,
    raw: string,
    fromFile: string,
    ctx: FileContext,
): { source: string | null; materialized: string | null } {
    const source = isHostAbsolutePath(raw) ? null : resolveWithinBase(ctx.projectBase, raw);
    const materialized = isHostAbsolutePath(raw) ? null : resolveWithinBase(ctx.runtimeProjectBase, raw);
    const isOutside = source === null || materialized === null;
    const error = repositoryFileError(raw) ?? (isOutside ? 'is outside the project; use a file inside it' : null);
    if (error !== null) {
        pushParseError(refs, `include env_file in ${fromFile} ${error}`);
        return NOT_FOLLOWED;
    }
    emitInput(refs, raw, source, materialized, 'include-env', 'env', fromFile, 'repo-root');
    return { source, materialized };
}

/**
 * Emit a file-relative declaration (include/extends/include-env), returning
 * the resolved source/materialized pair; the caller recurses via
 * readAndRecurse when the target is a repository file.
 */
function emitFileRelative(
    refs: ComposeRefs,
    raw: string,
    kind: InputDependencyKind,
    role: InputRole,
    fromFile: string,
    ctx: FileContext,
    baseDir: DeclaredInput['baseDir'] = 'repo-root',
): { source: string | null; materialized: string | null } {
    if (refs.strict && kind === 'include-env') return emitIncludeEnv(refs, raw, fromFile, ctx);
    const isRemoteOrHost = isHostAbsolutePath(raw) || isUrl(raw);
    const checksPath = refs.strict && (!isRemoteOrHost || raw.includes('$'));
    const pathError = checksPath ? repositoryFileError(raw) : null;
    if (pathError !== null) {
        pushParseError(refs, `${kind} path${shownPath(raw)} in ${fromFile} ${pathError}`);
        // Listed as dynamic too, unless the entry would repeat a path the message leaves out.
        if (isDynamicPath(raw) && shownPath(raw) !== '') emitInput(refs, raw, raw, null, kind, role, fromFile, baseDir);
        return NOT_FOLLOWED;
    }
    if (isHostAbsolutePath(raw)) {
        emitInput(refs, raw, raw, null, kind, role, fromFile, 'host');
        return { source: null, materialized: null };
    }
    if (isUrl(raw)) {
        emitInput(refs, raw, raw.trim(), null, kind, role, fromFile, baseDir);
        return { source: null, materialized: null };
    }
    // Include, include-env, and extends paths resolve against the current
    // level's EFFECTIVE PROJECT base (compose-go: the local resource
    // loader's WorkingDir is the project directory), not the declaring
    // file's own directory.
    const source = resolveWithinBase(ctx.projectBase, raw);
    const materialized = resolveWithinBase(ctx.runtimeProjectBase, raw);
    if (source === null || materialized === null) {
        emitInput(refs, raw, raw, null, kind, role, fromFile, 'host');
        return { source: null, materialized: null };
    }
    emitInput(refs, raw, source, materialized, kind, role, fromFile, baseDir);
    return { source, materialized };
}

/**
 * Parse one compose file into declarations, recursing into include/extends.
 * Cycle detection uses the RECURSION STACK (a file re-entered while still
 * being walked is a real cycle); a file reached again after completion is a
 * shared base (diamond / repeated include) and dedupes silently.
 */
function parseFile(
    ctx: FileContext,
    content: string,
    opts: ParseOptions,
    refs: ComposeRefs,
    visited: Set<string>,
    stack: Set<string>,
    depth: number,
): void {
    const normalized = normalizeRepoPath(ctx.repoPath);
    if (stack.has(normalized)) {
        pushParseError(refs, `Include/extends cycle detected at ${normalized}`);
        return;
    }
    const visitKey = visitKeyOf(refs, ctx);
    if (visited.has(visitKey)) {
        return; // shared base file, not a cycle
    }
    refs.walkedChars += content.length;
    if (refs.strict && (visited.size + stack.size >= MAX_WALKED_FILES || refs.walkedChars > MAX_WALKED_CHARS)) {
        refs.walkStopped = true;
        pushParseError(
            refs,
            `Cannot enumerate compose file ${normalized}: the project reads more than ${MAX_WALKED_FILES} compose files or ${MAX_WALKED_CHARS / (1024 * 1024)} MiB of compose text`,
        );
        return;
    }
    stack.add(normalized);
    try {
        parseFileInner(ctx, content, opts, refs, visited, stack, depth);
    } finally {
        stack.delete(normalized);
        visited.add(visitKey);
    }
}

/**
 * Identity of one read of a file: once per project directory for a Git source,
 * once in all for rollback capture.
 */
function visitKeyOf(refs: ComposeRefs, ctx: FileContext): string {
    if (!refs.strict) return normalizeRepoPath(ctx.repoPath);
    return [normalizeRepoPath(ctx.repoPath), ctx.projectBase ?? '', ctx.runtimeProjectBase ?? ''].join('\0');
}

function normalizeRepoPath(p: string): string {
    return path.posix.normalize(p.replace(/\\/g, '/')).replace(/^\/+/, '');
}

/** True when a file parses once its line separators are replaced. */
function parsesWithoutSeparators(content: string): boolean {
    const text = withoutSeparators(content);
    if (text === null) return false;
    try {
        parseComposeDocument(foldLineBreaks(text));
        return true;
    } catch {
        return false; // the file has another error, which the caller reports
    }
}

function parseFileInner(
    ctx: FileContext,
    content: string,
    opts: ParseOptions,
    refs: ComposeRefs,
    visited: Set<string>,
    stack: Set<string>,
    depth: number,
): void {
    const normalized = normalizeRepoPath(ctx.repoPath);
    if (depth > MAX_INCLUDE_DEPTH) {
        pushParseError(refs, `Include/extends graph exceeds depth ${MAX_INCLUDE_DEPTH} at ${normalized}`);
        return;
    }
    if (content.length > MAX_COMPOSE_PARSE_BYTES) {
        pushParseError(refs, `Compose file ${normalized} exceeds the ${MAX_COMPOSE_PARSE_BYTES}-byte parse cap`);
        return;
    }

    const text = refs.strict ? foldLineBreaks(content) : content;
    let root: unknown;
    try {
        const document = parseComposeDocument(text);
        const shapeError = refs.strict ? composeShapeError(document, content) : null;
        if (shapeError !== null) {
            pushParseError(refs, `Compose file ${normalized} ${shapeError}`);
            return;
        }
        root = document.toJS({ maxAliasCount: MAX_COMPOSE_ALIAS_COUNT });
    } catch (e) {
        if (refs.strict && parsesWithoutSeparators(content)) {
            pushParseError(refs, `Compose file ${normalized} ${SEPARATOR_ERROR}`);
            return;
        }
        pushParseError(refs, `Cannot parse compose file ${normalized}: ${e instanceof Error ? e.message : String(e)}`);
        return;
    }
    // An override or included file may be empty or hold only comments.
    if (refs.strict && isBlankYaml(text)) return;
    if (!isMapping(root)) {
        pushShapeError(refs, `Compose file ${normalized} must contain a YAML mapping at its top level`);
        return;
    }
    const hiddenMerge = findMergeHiddenDeclaration(root, 'root', refs.strict);
    if (hiddenMerge === MERGE_KEY_SCAN_EXCEEDED) {
        pushParseError(
            refs,
            `Cannot enumerate compose file ${normalized}: merge keys exceed the ${MAX_MERGE_KEY_SCANS}-key inspection budget`,
        );
        return;
    }
    if (hiddenMerge !== null) {
        pushParseError(
            refs,
            `Cannot enumerate compose file ${normalized}: YAML merge key hides declaration "${hiddenMerge}"`,
        );
        return;
    }

    // Top-level include: list of paths or maps {path, env_file, project_directory}.
    const include = root.include;
    if (include !== undefined) {
        const items = Array.isArray(include) ? include : [include];
        for (const item of items) {
            if (typeof item === 'string') {
                processIncludeEntry(refs, [item], undefined, normalized, ctx, opts, visited, stack, depth);
            } else if (isMapping(item)) {
                // path accepts a string or a list of strings (merged in order).
                const paths = pathTextList(refs, item.path, 'include path', normalized);
                if (paths.length === 0) {
                    pushParseError(refs, `Include entry in ${normalized} has no resolvable path`);
                    continue;
                }
                processIncludeEntry(refs, paths, item, normalized, ctx, opts, visited, stack, depth);
            } else if (item !== null && item !== undefined) {
                pushShapeError(refs, `Include entry in ${normalized} must be text or a mapping`);
            }
        }
    }

    // Per-file service walk (keeps declaring-file provenance for relative refs).
    // A job is declared like a service.
    for (const section of refs.strict ? ['services', 'jobs'] as const : ['services'] as const) {
        const definitions = root[section];
        if (!isMapping(definitions)) continue;
        for (const [name, service] of Object.entries(definitions)) {
            walkService(section === 'jobs' ? `job ${name}` : name, service, normalized, refs, ctx);
            // extends.file recursion after recording the declaration.
            if (!isMapping(service) || !isMapping(service.extends)) continue;
            const fileTarget = pathText(refs, service.extends.file, 'extends.file', normalized);
            if (fileTarget === undefined) continue;
            const resolved = emitFileRelative(refs, fileTarget, 'extends', 'compose-additional', normalized, ctx);
            const followed = opts.reportUnenumerable && isDynamicPath(fileTarget) ? NOT_FOLLOWED : resolved;
            readAndRecurse(followed, ctx, opts, refs, visited, stack, depth, 'extends.file target');
        }
    }

    // Top-level configs / secrets file forms.
    for (const [key, kind, role] of [
        ['configs', 'config', 'config'],
        ['secrets', 'secret', 'secret'],
    ] as const) {
        const resources = root[key];
        if (!resources || typeof resources !== 'object' || Array.isArray(resources)) continue;
        for (const def of Object.values(resources as Record<string, unknown>)) {
            const file = resourceFilePath(refs, def, `${kind} file`, normalized);
            if (file !== null) {
                emitProjectRelative(refs, file, kind, role, normalized, ctx, 'compose-file-dir');
            } else if (def !== null && def !== undefined) {
                // external / env / name-only forms are docker-supplied or
                // unresolvable; record an unmanaged placeholder.
                emitInput(refs, null, null, null, kind, role, normalized, 'host');
            }
        }
    }
}

/**
 * Process one include entry (string path, or map with a path list): resolve
 * each path against the current level's project base, derive the included
 * project's bases (project_directory, or the FIRST resolved path's directory
 * per the compose-go "main file" rule), emit the included project's default
 * interpolation .env, and recurse.
 */
function processIncludeEntry(
    refs: ComposeRefs,
    paths: string[],
    map: Record<string, unknown> | undefined,
    fromFile: string,
    ctx: FileContext,
    opts: ParseOptions,
    visited: Set<string>,
    stack: Set<string>,
    depth: number,
): void {
    const resolvedPaths = paths.map((p) => {
        const resolved = emitFileRelative(refs, p, 'include', 'compose-additional', fromFile, ctx);
        return opts.reportUnenumerable && isDynamicPath(p) ? NOT_FOLLOWED : resolved;
    });
    const first = resolvedPaths[0];
    // Explicit env_file accepts a string or a list of strings; resolves
    // against the current level's project base (compose-go include env), so it
    // does not depend on where the included project lives.
    const emitIncludeEnvFiles = (): void => {
        for (const env of pathTextList(refs, map?.env_file, 'include env_file', fromFile)) {
            emitFileRelative(refs, env, 'include-env', 'env', fromFile, ctx);
        }
    };
    // interpolation: false disables interpolation for the included project,
    // so its default .env is never probed. A Git source always lists it.
    const interpolate = refs.strict || map?.interpolation !== false;
    const projectDirText = pathText(refs, map?.project_directory, 'include project_directory', fromFile);
    // An empty project_directory counts as not set.
    const projectDir = refs.strict ? projectDirText || undefined : projectDirText;
    let childProjectBase: string | null;
    let childRuntimeProjectBase: string | null;
    if (projectDir !== undefined) {
        const isHostPath = refs.strict && isHostAbsolutePath(projectDir);
        const pathError = refs.strict && !isHostPath ? repositoryPathError(projectDir) : null;
        if (pathError !== null) {
            pushParseError(refs, `Include project_directory${shownPath(projectDir)} in ${fromFile} ${pathError}`);
            return;
        }
        if (opts.reportUnenumerable && isDynamicPath(projectDir)) {
            if (!atDeclaredInputCap(refs, fromFile)) {
                refs.dynamic.push({ sourcePath: projectDir, kind: 'include', note: DYNAMIC_PATH_NOTE });
            }
            emitIncludeEnvFiles();
            return;
        }
        childProjectBase = isHostPath ? null : resolveWithinBase(ctx.projectBase, projectDir);
        childRuntimeProjectBase = isHostPath ? null : resolveWithinBase(ctx.runtimeProjectBase, projectDir);
        if (childProjectBase === null || childRuntimeProjectBase === null) {
            if (!opts.reportUnenumerable) {
                pushParseError(refs, `Include project_directory${shownPath(projectDir)} in ${fromFile} escapes its base`);
            } else {
                if (first?.source != null) {
                    // The main included file was followed (it is inside the base) but its
                    // project lives outside it: that directory is what a rollback cannot
                    // restore. A main file that was not followed was already reported.
                    emitInput(refs, projectDir, projectDir, null, 'include', 'compose-additional', fromFile, 'host');
                }
                emitIncludeEnvFiles();
            }
            return;
        }
    } else if (first !== undefined && first.source !== null && first.materialized !== null) {
        // Without project_directory, the FIRST resolved path is the included
        // project's main file and defines its directory; later paths are
        // overrides of the same project.
        childProjectBase = dirOf(first.source);
        childRuntimeProjectBase = dirOf(first.materialized);
    } else {
        // host/URL/escape: emitted, the classifier decides
        if (opts.reportUnenumerable) emitIncludeEnvFiles();
        return;
    }

    // The included project's interpolation env defaults to .env in its
    // project directory (compose include spec); absence is tolerated.
    // interpolation: false disables it (handled above). When the included
    // project's bases equal the parent's (a same-directory include), the
    // entry would duplicate the parent's interpolation env, so it is skipped.
    if (interpolate && !(childProjectBase === ctx.projectBase && childRuntimeProjectBase === ctx.runtimeProjectBase)) {
        emitInput(refs, '.env', resolveWithinBase(childProjectBase, '.env')!, resolveWithinBase(childRuntimeProjectBase, '.env')!, 'interpolation-env', 'env', fromFile, 'repo-root');
    }

    const childOverride = { projectBase: childProjectBase, runtimeProjectBase: childRuntimeProjectBase };
    for (const resolved of resolvedPaths) {
        readAndRecurse(resolved, ctx, opts, refs, visited, stack, depth, 'Included compose file', childOverride);
    }

    emitIncludeEnvFiles();
}

/** Read a resolved include/extends target and recurse when it is a repository file. */
function readAndRecurse(
    resolved: { source: string | null; materialized: string | null },
    ctx: FileContext,
    opts: ParseOptions,
    refs: ComposeRefs,
    visited: Set<string>,
    stack: Set<string>,
    depth: number,
    errorLabel: string,
    childOverride?: { projectBase: string | null; runtimeProjectBase: string | null },
): void {
    // Host/URL/escape paths emit with both sides null; the classifier decides.
    if (resolved.source === null || resolved.materialized === null) return;
    // A null base in the override is the project root for a Git source.
    const childBase = (base: 'projectBase' | 'runtimeProjectBase', file: string): string | null =>
        childOverride && (refs.strict || childOverride[base] !== null) ? childOverride[base] : dirOf(file);
    const childCtx: FileContext = {
        repoPath: resolved.source,
        runtimePath: resolved.materialized,
        projectBase: childBase('projectBase', resolved.source),
        runtimeProjectBase: childBase('runtimeProjectBase', resolved.materialized),
    };
    if (refs.walkStopped) return;
    // Already read and not part of a cycle: nothing new to declare.
    if (visited.has(visitKeyOf(refs, childCtx)) && !stack.has(normalizeRepoPath(resolved.source))) return;
    const nested = opts.read(resolved.source);
    if (nested === null) {
        if (refs.strict) visited.add(visitKeyOf(refs, childCtx)); // one failed read and one error per file
        pushParseError(refs, `${errorLabel} ${resolved.source} is unreadable`);
        return;
    }
    parseFile(
        childCtx,
        nested,
        opts,
        refs,
        visited,
        stack,
        depth + 1,
    );
}

/** `fromFile` of the project's own .env, which no Compose file declares. */
export const PROJECT_DECLARATION = '<project>';

export function parseDeclaredInputs(
    orderedContents: Array<{ path: string; content: string }>,
    opts: ParseOptions,
): ParsedDeclaredInputs {
    const refs: ComposeRefs = { strict: !opts.reportUnenumerable, inputs: [], dynamic: [], parseErrors: [], capReached: false, walkedChars: 0, walkStopped: false, runInputs: new Set(), dockerfileServices: new Set(), keeps: opts.keeps ?? (() => true), mainProjectBase: opts.projectRoot ?? null, buildPaths: new Map(), hasExtends: false, readHooks: new WeakSet() };
    const visited = new Set<string>();
    const stack = new Set<string>();
    // Merged (-f) files share the TOP project's bases: the context dir, or
    // the base (first) file's directory. The primary file lands at the stack
    // root at runtime, so its runtime path is '' while additional files keep
    // their repository paths.
    const orderedProjectBase = opts.projectRoot ?? dirOf(orderedContents[0]?.path ?? '');
    const orderedRuntimeProjectBase = refs.mainProjectBase;
    for (const [index, file] of orderedContents.entries()) {
        parseFile(
            {
                repoPath: file.path,
                runtimePath: index === 0 ? '' : file.path,
                projectBase: orderedProjectBase,
                runtimeProjectBase: orderedRuntimeProjectBase,
            },
            file.content,
            opts,
            refs,
            visited,
            stack,
            0,
        );
    }

    // Interpolation env at the project root (compose loads it for variable
    // substitution). Always declared; classification decides managed vs absent.
    const interpRoot = opts.projectRoot ?? '';
    const interpPath = interpRoot ? `${interpRoot}/.env` : '.env';
    emitInput(refs, interpPath, interpPath, interpPath, 'interpolation-env', 'env', PROJECT_DECLARATION, 'project-root');

    if (hasOutsideDockerfile(refs)) refs.runInputs.add('build');
    return { inputs: refs.inputs, dynamic: refs.dynamic, parseErrors: refs.parseErrors, runInputs: [...refs.runInputs], dockerfileServices: refs.dockerfileServices };
}
