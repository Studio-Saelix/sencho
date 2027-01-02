import { keptFilesNoteWithin, undoNoteIn, withNoteNames } from '../helpers/keptFilesNote';

const MAX_MESSAGE_CHARS = 1000;
// U+2026 ellipsis (one codepoint), not three ASCII dots; tests assert this exact suffix.
const TRUNCATION_SUFFIX = '… [truncated]';

// KEY=VALUE pairs whose KEY ends in a sensitive suffix. Values are stripped
// because compose-parse errors and docker run failures surface them verbatim.
// Case-insensitive: compose env names are conventionally uppercase but
// lowercase forms (db_password, jwt_secret, github_token) are valid and do
// leak through the same error paths. PASSWORD covers the bare-PASS case;
// standalone PASS would over-redact BYPASS, COMPASS, and similar non-secret
// keys.
const SENSITIVE_KEY_PATTERN = /\b([A-Za-z0-9_]*(?:TOKEN|KEY|PASSWORD|SECRET|CREDENTIALS?|AUTH))\s*=\s*("[^"]*"|'[^']*'|\S+)/gi;

const URL_BASIC_AUTH = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s:@]+)@/g;
const BEARER_TOKEN = /\b(Bearer)\s+([A-Za-z0-9._\-+/=]{8,})/g;

function redact(text: string, composeDir?: string): string {
    let s = text;

    s = s.replace(SENSITIVE_KEY_PATTERN, (_m, key) => `${key}=<redacted>`);
    s = s.replace(URL_BASIC_AUTH, (_m, scheme, user) => `${scheme}${user}:<redacted>@`);
    s = s.replace(BEARER_TOKEN, (_m, kw) => `${kw} <redacted>`);

    if (composeDir) {
        const escaped = composeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        s = s.replace(new RegExp(escaped, 'g'), '<compose-dir>');
    }
    return s;
}

/** A text up to this long before the note on kept files or on the undo is Sencho's own, and can be the only place that names the stack. */
const MAX_OPENING_CHARS = 160;
/** What stays of a longer one, however long the note is, as it can name the stack too. */
const MIN_OPENING_CHARS = 100;

export function sanitizeNotificationMessage(raw: string, opts: { composeDir?: string } = {}): string {
    if (!raw) return raw;
    // Where a rollback kept content is taken off first: a value with an open
    // quote in the text before it would take the start of it along.
    const found = undoNoteIn(raw);
    const at = found ? raw.lastIndexOf(found) : raw.length;
    const before = redact(raw.slice(0, at), opts.composeDir);
    const kept = withNoteNames(found, (name) => redact(name, opts.composeDir));
    const s = before + kept + redact(raw.slice(at + found.length), opts.composeDir);

    if (s.length > MAX_MESSAGE_CHARS) {
        const room = MAX_MESSAGE_CHARS - TRUNCATION_SUFFIX.length;
        // That note stands after all that Compose printed, and often in no other
        // alert, so the text before it is cut instead, or fewer files are named after a short one.
        if (kept && before.length <= MAX_OPENING_CHARS) {
            const note = keptFilesNoteWithin(kept, MAX_MESSAGE_CHARS - before.length);
            if (before.length + note.length <= MAX_MESSAGE_CHARS) return before + note;
        }
        const note = keptFilesNoteWithin(kept, room - 1 - MIN_OPENING_CHARS);
        return note
            ? `${before.slice(0, room - 1 - note.length).trimEnd()}${TRUNCATION_SUFFIX} ${note}`
            : s.slice(0, room) + TRUNCATION_SUFFIX;
    }

    return s;
}
