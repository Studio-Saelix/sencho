import crypto from 'crypto';

/**
 * Per-boot secret for the Pilot bridge loopback listener.
 *
 * The listener sits on loopback, which every process on the host can reach.
 * Loopback is a location, not a credential, so a request must present this
 * secret to be framed onto the tunnel. The value is generated once in this
 * process and shared only in memory: the bridge requires it, and the hub's
 * outbound code receives it in the loopback base URL. It is never written to
 * disk, the environment, a command line, or a log.
 *
 * One secret covers every Pilot bridge in this process. A bridge is only
 * reachable from the hub's own outbound code, so a per-bridge value would add
 * rotation and lookup without changing who can present it. This process is the
 * only holder, and a restart, the "per boot" boundary, replaces it for all
 * bridges at once.
 */
let bridgeSecret: string | undefined;

/** Return this boot's bridge secret, generating it on first use. */
export function getPilotBridgeSecret(): string {
    if (bridgeSecret === undefined) {
        bridgeSecret = crypto.randomBytes(32).toString('hex');
    }
    return bridgeSecret;
}

/**
 * The loopback base URL carries the secret as its first path segment, so every
 * caller of `getPilotBridgeSecret`'s owner passes it without a second channel.
 * Return the request target with that segment removed, or null when the
 * segment is absent or wrong. The query string is carried through untouched.
 */
export function bridgePathFromRequest(rawUrl: string | undefined): string | null {
    if (!rawUrl || !rawUrl.startsWith('/')) return null;
    const queryAt = rawUrl.indexOf('?');
    const path = queryAt === -1 ? rawUrl : rawUrl.slice(0, queryAt);
    const query = queryAt === -1 ? '' : rawUrl.slice(queryAt);
    const nextSlash = path.indexOf('/', 1);
    const presented = path.slice(1, nextSlash === -1 ? path.length : nextSlash);
    if (!matchesBridgeSecret(presented)) return null;
    // The rest is returned verbatim. A caller that joins its base URL with a
    // path that already starts with `/` produces `/<secret>//api/...`; the
    // bridge keeps that spelling rather than normalizing it, because slice 2's
    // request binding compares the forwarded path byte for byte.
    return (nextSlash === -1 ? '/' : path.slice(nextSlash)) + query;
}

function matchesBridgeSecret(presented: string): boolean {
    const expected = Buffer.from(getPilotBridgeSecret(), 'utf8');
    const actual = Buffer.from(presented, 'utf8');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
