import { redactSensitiveText } from '../utils/safeLog';

/**
 * Text-safe rendering of a reason that crossed (or may have crossed) a remote
 * node boundary.
 *
 * An older target can echo a resolved host path from a Compose input refusal,
 * and a credential can ride beside it. Strip both forms, keep the rest of the
 * sentence (including a missing variable name), and never replace a long but
 * otherwise safe message with a generic line: the operator needs the actionable
 * part, and the caller cannot tell a long diagnosis from a short one.
 */
const HOST_PATH_ROOTS =
  'home|root|srv|var|etc|opt|mnt|media|tmp|usr|run|data|compose|app|proc|dev|sys|Users|Library|private';
const POSIX_PATH_ROOTS = new RegExp(
  `(^|[\\s"'(=,;:\`])\\/(?:${HOST_PATH_ROOTS})(?:\\/[^\\s"'()<>:,;]*)?`,
  'g',
);
const QUOTED_POSIX_PATH = new RegExp(
  `(["'\`])\\/(?:${HOST_PATH_ROOTS})(?:\\/[^"'\\\`\\r\\n]*)?\\1`,
  'g',
);
/** A quoted absolute file path under a root this list does not name. */
const QUOTED_POSIX_FILE = /(["'`])\/(?:[^"'`\r\n]*\/)[^"'`\r\n]*\.[A-Za-z0-9]{1,8}\1/g;
/** A relative path that walks out of the stack, such as ../secrets/.env. */
const RELATIVE_ESCAPE_PATH = /(^|[\s"'(=,;:`])(?:\.\.\/)+[^\s"'`()<>:,;]+/g;
const QUOTED_UNC_PATH = /(["'`])\\\\[^"'`\r\n]*\\[^"'`\r\n]*\1/g;
const UNC_PATH = /(^|[\s"'(=,;:`])\\\\[^\s"'`()<>:,;]+/g;
const FILE_URL = /\bfile:\/\/[^\s"'`()<>:,;]+/gi;
const QUOTED_WINDOWS_PATH = /(["'`])[A-Za-z]:[\\/][^"'`\r\n]*\1/g;
const WINDOWS_PATH = /(^|[\s"'(=,;:`])[A-Za-z]:[\\/][^\s"'`()<>:,;]*/g;

const PATH_PLACEHOLDER = '[path]';
/** A standalone JWT is data a later hop may need, not a sentence to redact. */
const STANDALONE_JWT = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;

export function sanitizeReasonText(value: string): string {
  // The path pass runs first. The credential pass rewrites /home/alice to
  // /home/<user>; running it first would make the path rule stop at the `<`
  // marker and leave the rest of the host path in the message.
  const pathSafe = value
    .replace(QUOTED_POSIX_PATH, `$1${PATH_PLACEHOLDER}$1`)
    .replace(QUOTED_POSIX_FILE, `$1${PATH_PLACEHOLDER}$1`)
    .replace(QUOTED_UNC_PATH, `$1${PATH_PLACEHOLDER}$1`)
    .replace(QUOTED_WINDOWS_PATH, `$1${PATH_PLACEHOLDER}$1`)
    .replace(POSIX_PATH_ROOTS, `$1${PATH_PLACEHOLDER}`)
    .replace(RELATIVE_ESCAPE_PATH, `$1${PATH_PLACEHOLDER}`)
    .replace(UNC_PATH, `$1${PATH_PLACEHOLDER}`)
    .replace(FILE_URL, PATH_PLACEHOLDER)
    .replace(WINDOWS_PATH, `$1${PATH_PLACEHOLDER}`);
  return redactSensitiveText(pathSafe).trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Sanitize every string a remote reply carries. Called once where the reply
 * enters the hub, so no consumer has to re-filter the fields it happens to
 * know about, and a new field cannot silently bypass the rule.
 *
 * JSON replies are plain data, so the walk is in place and returns the same
 * value for callers that already hold it.
 */
export function sanitizeRemoteReply<T>(value: T): T {
  if (typeof value === 'string') {
    // A field that is exactly a signed token is the reply's own credential for
    // the next hop, not prose a viewer reads. Keep it intact; a token quoted
    // inside a reason is still caught by the text pass.
    if (STANDALONE_JWT.test(value)) return value as T;
    return sanitizeReasonText(value) as T;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = sanitizeRemoteReply(value[i]);
    return value;
  }
  if (isRecord(value)) {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) record[key] = sanitizeRemoteReply(record[key]);
    return value;
  }
  return value;
}
