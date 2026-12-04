import path from 'path';

/** The response fields the static header callback needs. */
interface StaticHeaderResponse {
  setHeader(name: string, value: string): void;
}

/**
 * Normalize a request path before deciding whether it names a PWA static file.
 * Percent-encoding, repeated slashes and dot segments all resolve to the same
 * path, so a missing worker or manifest cannot slip through to the SPA shell.
 * Returns null for a malformed path or one containing a null byte.
 */
export function normalizeStaticRequestPath(rawPath: string): string | null {
  if (rawPath.includes('\0')) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;

  const normalized = path.posix.normalize(`/${decoded.replace(/^\/+/, '')}`);
  return normalized.replace(/\/+$/, '').toLowerCase();
}

/** Headers that express.static cannot infer reliably for these two files. */
export function applyPwaStaticHeaders(res: StaticHeaderResponse, filePath: string): void {
  const name = path.basename(filePath);
  // A stale worker keeps an old shell alive across deploys.
  if (name === 'sw.js') {
    res.setHeader('Cache-Control', 'no-store');
  }
  // express.static already maps .webmanifest to application/manifest+json
  // through mime-types; keep the header explicit so a future MIME change
  // cannot turn the manifest into a download or a parse error.
  if (name === 'manifest.webmanifest') {
    res.setHeader('Content-Type', 'application/manifest+json');
  }
}
