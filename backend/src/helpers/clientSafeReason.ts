/**
 * Client-safe rendering for a stored or proxied image-update reason.
 *
 * Reasons written by older builds, or returned by an older target, can quote a
 * resolved host path from a Compose input refusal. A value that looks like an
 * absolute host path, a UNC share, a file URL or an overlong diagnostic is
 * replaced with fixed text. Ordinary request text such as a registry path
 * (`GET /v2/...`) is left alone.
 */
export const CLIENT_SAFE_LAST_ERROR =
    'The image update check did not finish. Check the Compose files and node logs, then re-run the check.';

const MAX_CLIENT_LAST_ERROR_LENGTH = 400;

/**
 * A POSIX host path: either a known absolute root, or a quoted absolute path
 * that names a file. The quoted form keeps plain request text such as
 * `GET /v2/library/nginx/manifests/latest failed` out of the match.
 */
const POSIX_HOST_PATH = /(^|[\s"'(=,;:`])\/(?:home|root|srv|var|etc|opt|mnt|media|tmp|usr|run|data|app|compose|proc|dev|sys|Users)\/[^\s"'()<>]+/;
const QUOTED_POSIX_FILE = /["'`]\/[^\s"'()<>]*\/[^\s"'()<>]*\.[A-Za-z0-9]{1,8}["'`]/;
/** A UNC share path. */
const UNC_PATH = /(^|[\s"'(=,;:`])\\\\[^\s"'()<>]+\\[^\s"'()<>]+/;
/** A file URL, which names a host path even when its scheme hides the root. */
const FILE_URL = /\bfile:\/\/[^\s"'()<>]+/i;
/** A Windows drive path. */
const WINDOWS_ABSOLUTE_PATH = /(^|[\s"'(=,;:])[A-Za-z]:[\\/][^\s"'()<>]*/;

export function clientSafeLastError(value: string | null | undefined): string | null {
    if (value == null) return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.length > MAX_CLIENT_LAST_ERROR_LENGTH
        || POSIX_HOST_PATH.test(trimmed)
        || QUOTED_POSIX_FILE.test(trimmed)
        || UNC_PATH.test(trimmed)
        || FILE_URL.test(trimmed)
        || WINDOWS_ABSOLUTE_PATH.test(trimmed)) {
        return CLIENT_SAFE_LAST_ERROR;
    }
    return trimmed;
}

/**
 * The same rule for an arbitrary client-visible string, such as a warning
 * embedded in a message field. Safe text is returned trimmed; empty text is
 * kept as it was.
 */
export function clientSafeText(value: string): string {
    if (value.trim() === '') return value;
    return clientSafeLastError(value) ?? value;
}
