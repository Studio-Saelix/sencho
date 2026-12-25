/**
 * Shape rules for the Compose files of a Git source. Each rule names what is
 * accepted and refuses the rest.
 */
import { isAlias, isMap, isNode, isScalar, isSeq, Scalar, visit } from 'yaml';
import type { Alias, Document, Node, YAMLMap } from 'yaml';

const CORE_TAG = 'tag:yaml.org,2002:';
const coreTags = (...names: string[]): string[] => names.map((name) => CORE_TAG + name);

/** The tags a Compose file may write out, by their resolved name. */
const ACCEPTED_TAGS: ReadonlySet<string> = new Set([
    ...coreTags('str', 'int', 'float', 'bool', 'null', 'map', 'seq'),
    '!reset',
    '!override',
]);

/** The tags accepted inside `include`. */
const ACCEPTED_INCLUDE_TAGS: ReadonlySet<string> = new Set(coreTags('str', 'map', 'seq'));

/** The keys accepted in an `include` entry, spelled exactly; `<<` is checked with the other merges. */
const ACCEPTED_INCLUDE_KEYS: ReadonlySet<unknown> = new Set(['path', 'project_directory', 'env_file', 'interpolation', '<<']);

/** An unquoted `project_directory`: a name that starts with a letter or `_`, or a path that starts with `.`, `/`, `~`, `$` or `\`. */
const UNQUOTED_DIRECTORY = /^(?:\.{0,2}\/|\.{1,2}$|\.?[\p{L}_]|[~$\\])/u;

/** A tag as a Compose file usually writes it, cut to a readable length. */
function writtenTag(tag: string): string {
    return tag.replace(CORE_TAG, '!!').slice(0, 80);
}

const SEPARATOR = /[\u2028\u2029]/;
export const SEPARATOR_ERROR = 'has a line separator (U+2028 or U+2029) inside a key or value';

// `ignoreBOM` keeps a leading byte order mark in the text, so the text hashes
// and measures the same as the file.
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A Compose file's bytes as text, or null when they are not UTF-8. */
export function decodeComposeText(bytes: Uint8Array): string | null {
    try {
        return strictUtf8.decode(bytes);
    } catch {
        return null; // the decoder throws only on bytes that are not UTF-8
    }
}

/** Turn every YAML 1.1 line break (CR, CRLF, U+0085, U+2028 and U+2029) into LF. */
export function foldLineBreaks(text: string): string {
    return text.replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n');
}

/** The text with its line and paragraph separators as spaces, or null when it has none. */
export function withoutSeparators(text: string): string | null {
    return SEPARATOR.test(text) ? text.replace(/[\u2028\u2029]/g, ' ') : null;
}

/** True for text that holds only blank lines and comments (line breaks already folded). */
export function isBlankYaml(text: string): boolean {
    return text.split('\n').every((line) => /^\s*(?:#|$)/.test(line));
}

/** The node an alias stands for, by alias; every other node stands for itself. */
type AliasTargets = ReadonlyMap<Alias, Node>;

function targetOf(node: unknown, targets: AliasTargets): unknown {
    return isAlias(node) ? targets.get(node) : node;
}

/** True when a mapping has a `!reset` value beside a merge key or an alias used as a key. */
function resetsBesideMerge(map: YAMLMap, targets: AliasTargets): boolean {
    const merges = map.items.some(({ key }) => isAlias(key) || (isScalar(key) && key.value === '<<'));
    return merges && map.items.some(({ value }) => {
        const target = targetOf(value, targets);
        return isNode(target) && !isAlias(target) && target.tag === '!reset';
    });
}

/** True for a `project_directory` that is empty, written as text, or an unquoted directory name. */
function isDirectoryText(value: unknown): boolean {
    if (!isScalar(value) || value.value === null || value.tag !== undefined) return true;
    if (value.type !== undefined && value.type !== Scalar.PLAIN) return true;
    return typeof value.value !== 'number' && UNQUOTED_DIRECTORY.test(String(value.value));
}

/** Why the `include` section is not accepted, or null. Aliases are followed. */
function includeShapeError(root: unknown, targets: AliasTargets): string | null {
    if (!isMap(root)) return null;
    const keyText = (key: unknown): unknown => {
        const target = targetOf(key, targets);
        return isScalar(target) ? target.value : undefined;
    };
    const stack: unknown[] = root.items.filter(({ key }) => keyText(key) === 'include').map(({ value }) => value);
    const seen = new Set<unknown>();
    while (stack.length > 0) {
        const node = targetOf(stack.pop(), targets);
        if (!isNode(node) || isAlias(node) || seen.has(node)) continue;
        seen.add(node);
        if (node.tag !== undefined && !ACCEPTED_INCLUDE_TAGS.has(node.tag)) {
            return `uses the YAML tag ${writtenTag(node.tag)} inside include, which a Git source does not accept`;
        }
        if (isSeq(node)) stack.push(...node.items);
        if (!isMap(node)) continue;
        for (const { key, value } of node.items) {
            if (isAlias(key)) return 'has an alias as a key inside include';
            if (!ACCEPTED_INCLUDE_KEYS.has(keyText(key))) {
                return 'has a key inside include other than path, project_directory, env_file and interpolation';
            }
            if (keyText(key) === 'project_directory' && !isDirectoryText(targetOf(value, targets))) {
                return 'has an include project_directory that must be in quotes';
            }
            stack.push(key, value);
        }
    }
    return null;
}

/**
 * Why a parsed Compose file is not accepted, or null. `content` is the text
 * before its line breaks were folded for the parse.
 */
export function composeShapeError(document: Document.Parsed, content: string): string | null {
    if (content.indexOf('\ufeff', 1) !== -1) return 'has a byte order mark after its start';
    // Same length as the parsed text, so the node ranges apply to it.
    const source = SEPARATOR.test(content) ? content.replace(/\r\n?/g, '\n') : null;
    const maps: YAMLMap[] = [];
    const anchors = new Map<string, Node>();
    const targets = new Map<Alias, Node>();
    let error: string | null = null;
    visit(document, (_position, node) => {
        if (isAlias(node)) {
            const target = anchors.get(node.source);
            if (target) targets.set(node, target);
            return undefined;
        }
        if (!isNode(node)) return undefined;
        if (node.tag !== undefined && !ACCEPTED_TAGS.has(node.tag)) {
            error = `uses the YAML tag ${writtenTag(node.tag)}, which a Git source does not accept`;
            return visit.BREAK;
        }
        if (source !== null && isScalar(node) && node.range && SEPARATOR.test(source.slice(node.range[0], node.range[1]))) {
            error = SEPARATOR_ERROR;
            return visit.BREAK;
        }
        if (node.anchor) anchors.set(node.anchor, node);
        if (isMap(node)) maps.push(node);
        return undefined;
    });
    if (error !== null) return error;
    if (maps.some((map) => resetsBesideMerge(map, targets))) {
        return 'uses !reset in a mapping that also has a merge key or an alias as a key';
    }
    return includeShapeError(document.contents, targets);
}

/**
 * Why an include, extends or project_directory path is not a plain path inside
 * the repository, or null.
 */
export function repositoryPathError(value: string): string | null {
    if (value.includes('$')) return 'holds a $; write the path out';
    if (value.includes('\\')) return 'holds a backslash; use / between folders';
    if (value.includes(':') || value.startsWith('github.com/')) return 'names a remote location or holds a colon; use a path in the repository';
    return null;
}

/** `repositoryPathError` for a path that names a file: it also ends in a file name. */
export function repositoryFileError(value: string): string | null {
    return repositoryPathError(value) ?? (/(?:^|\/)\.{0,2}$/.test(value) ? 'does not end in a file name' : null);
}
