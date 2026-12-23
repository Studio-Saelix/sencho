/**
 * Shape rules for the Compose files of a Git source. Sencho lists a project's
 * files from its own reading of the YAML, so a file is accepted only when
 * Docker Compose reads it the same way. Each rule names what is accepted and
 * refuses the rest.
 */
import { isAlias, isMap, isNode, isScalar, visit } from 'yaml';
import type { Document, YAMLMap } from 'yaml';

/** The tags a Compose file may write out, by their resolved name. */
const ACCEPTED_TAGS: ReadonlySet<string> = new Set([
    ...['str', 'int', 'float', 'bool', 'null', 'map', 'seq'].map((name) => `tag:yaml.org,2002:${name}`),
    '!reset',
    '!override',
]);

const SEPARATOR = /[\u2028\u2029]/;
export const SEPARATOR_ERROR = 'has a line separator (U+2028 or U+2029) inside a key or value';

// `ignoreBOM` keeps a leading byte order mark in the text, so the text hashes
// and measures the same as the file. The YAML parser skips it.
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A Compose file's bytes as text, or null when they are not UTF-8. */
export function decodeComposeText(bytes: Uint8Array): string | null {
    try {
        return strictUtf8.decode(bytes);
    } catch {
        return null; // the decoder throws only on bytes that are not UTF-8
    }
}

/**
 * Turn every YAML 1.1 line break (CR, CRLF, U+0085, U+2028 and U+2029) into
 * LF. Compose files are YAML 1.1; the `yaml` package splits lines on LF only.
 */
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

/**
 * True when a mapping resets one of its keys beside a merge key or an alias
 * used as a key. Compose removes the reset key before it reads the merge, which
 * gives the mapping other values than the ones written in it.
 */
function resetsBesideMerge(map: YAMLMap, resetAnchors: ReadonlySet<string>): boolean {
    const merges = map.items.some(({ key }) => isAlias(key) || (isScalar(key) && key.value === '<<'));
    return merges && map.items.some(({ value }) =>
        isAlias(value) ? resetAnchors.has(value.source) : isNode(value) && value.tag === '!reset');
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
    const resetAnchors = new Set<string>();
    let error: string | null = null;
    visit(document, (_position, node) => {
        if (!isNode(node) || isAlias(node)) return undefined;
        if (node.tag !== undefined && !ACCEPTED_TAGS.has(node.tag)) {
            const written = node.tag.replace('tag:yaml.org,2002:', '!!').slice(0, 80);
            error = `uses the YAML tag ${written}, which a Git source does not accept`;
            return visit.BREAK;
        }
        if (source !== null && isScalar(node) && node.range && SEPARATOR.test(source.slice(node.range[0], node.range[1]))) {
            error = SEPARATOR_ERROR;
            return visit.BREAK;
        }
        if (node.tag === '!reset' && node.anchor) resetAnchors.add(node.anchor);
        if (isMap(node)) maps.push(node);
        return undefined;
    });
    if (error === null && maps.some((map) => resetsBesideMerge(map, resetAnchors))) {
        return 'uses !reset in a mapping that also has a merge key or an alias as a key';
    }
    return error;
}

/**
 * Why an include, extends or project_directory path is not a plain path inside
 * the repository, or null. Compose expands `$`, keeps `\` as part of a file
 * name, and fetches `github.com/...` and `user@host:...` with Git.
 */
export function repositoryPathError(value: string): string | null {
    if (value.includes('$')) return 'holds a $; write the path out';
    if (value.includes('\\')) return 'holds a backslash; use / between folders';
    if (value.includes(':') || value.startsWith('github.com/')) return 'names a remote location or holds a colon; use a path in the repository';
    return null;
}
