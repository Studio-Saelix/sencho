/**
 * One case table for unverified-exposure settlement, shared by the server test
 * (`settleTunnelExposure`) and the client test (`settledAwayByIntent`), so the
 * two cannot drift. The JSON beside this file is the single source; the backend
 * test reads the same rows at runtime (a cross-package import would break the
 * frontend image build, which copies only `frontend/`).
 */
import type { ExposureIntent, ServiceTunnelExposure } from '@/types/networking';
import type { ExposureReason } from '@/types/security';
import type { ProxyProvider } from '@/lib/proxyRoutes';
import rows from './exposure-settlement-cases.json';

export interface SettlementCase {
  name: string;
  exposureReason: ExposureReason;
  proxy: { provider: ProxyProvider } | null;
  tunnel: ServiceTunnelExposure | null;
  intent: ExposureIntent | null;
  /** What both implementations must answer: is the service no longer counted as exposed? */
  settled: boolean;
}

const REASONS: ReadonlySet<string> = new Set(['published-port', 'host-network', 'tunnel', 'reverse-proxy']);
const INTENTS: ReadonlySet<string> = new Set(['internal', 'same-node', 'lan', 'reverse-proxy', 'public', 'temporary', 'unknown']);
const PROVIDERS: ReadonlySet<string> = new Set(['traefik', 'caddy', 'pangolin', 'dockflare']);
const TUNNEL_PROVIDERS: ReadonlySet<string> = new Set(['cloudflared', 'tailscale', 'wireguard']);
const TUNNEL_SCOPES: ReadonlySet<string> = new Set(['public-edge', 'private-overlay']);
const TUNNEL_PATHS: ReadonlySet<string> = new Set(['shared-network', 'shared-namespace', 'host-network']);

/** Fail the test on a row this build cannot represent, rather than testing nothing. */
function readRow(row: (typeof rows)[number]): SettlementCase {
  if (!REASONS.has(row.exposureReason)) throw new Error(`Unknown exposure reason: ${row.exposureReason}`);
  if (row.intent !== null && !INTENTS.has(row.intent)) throw new Error(`Unknown intent: ${row.intent}`);
  if (row.proxy !== null && !PROVIDERS.has(row.proxy.provider)) throw new Error(`Unknown provider: ${row.proxy.provider}`);
  if (row.tunnel !== null) {
    const tunnel = row.tunnel;
    if (!TUNNEL_PROVIDERS.has(tunnel.provider) || !TUNNEL_SCOPES.has(tunnel.scope) || !TUNNEL_PATHS.has(tunnel.path)) {
      throw new Error(`Unknown tunnel in the settlement cases: ${tunnel.connector}`);
    }
  }
  return {
    name: row.name,
    exposureReason: row.exposureReason as ExposureReason,
    proxy: row.proxy === null ? null : { provider: row.proxy.provider as ProxyProvider },
    tunnel: row.tunnel === null ? null : (row.tunnel as ServiceTunnelExposure),
    intent: row.intent as ExposureIntent | null,
    settled: row.settled,
  };
}

export const EXPOSURE_SETTLEMENT_CASES: readonly SettlementCase[] = rows.map(readRow);
