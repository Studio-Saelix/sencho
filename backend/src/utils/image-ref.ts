const MAX_LENGTH = 255;

const IMAGE_REF_PATTERN = /^[a-zA-Z0-9]([a-zA-Z0-9._\-/:@+]*[a-zA-Z0-9])?$/;

/** The tag as Docker accepts it. */
const TAG_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/;
const FORBIDDEN_CHARS = /[\s;|&`$(){}[\]<>'"\\!*?#~]/;

export function validateImageRef(ref: unknown): ref is string {
    if (typeof ref !== 'string') return false;
    const trimmed = ref.trim();
    if (FORBIDDEN_CHARS.test(trimmed)) return false;
    const { rest, tag } = splitTag(trimmed);
    if (tag !== null && !TAG_PATTERN.test(tag)) return false;
    if (rest.length === 0 || rest.length > MAX_LENGTH) return false;
    if (rest.includes('..')) return false;
    if (!IMAGE_REF_PATTERN.test(rest)) return false;
    return true;
}

/**
 * The tag of a reference, and the reference without it. A tag has rules of its
 * own: `1-` and `1..2` are tags Docker runs, and neither is part of a name.
 */
function splitTag(ref: string): { rest: string; tag: string | null } {
    const at = ref.indexOf('@');
    const named = at === -1 ? ref : ref.slice(0, at);
    const colon = named.lastIndexOf(':');
    // A colon before the last slash is the port of the registry.
    if (colon <= named.lastIndexOf('/')) return { rest: ref, tag: null };
    return { rest: named.slice(0, colon) + (at === -1 ? '' : ref.slice(at)), tag: named.slice(colon + 1) };
}

export function assertImageRef(ref: unknown): string {
    if (!validateImageRef(ref)) {
        throw new Error('Invalid image reference');
    }
    return ref;
}
