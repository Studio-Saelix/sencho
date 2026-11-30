/**
 * One case table for unverified-exposure settlement, shared by the server test
 * (`settleTunnelExposure`) and the client test (`settledAwayByIntent`), so the
 * two cannot drift. The unions are declared here on purpose: if the app drops a
 * reason or an intent, the mapping in each test stops compiling.
 */
export type SettlementCaseReason = 'published-port' | 'host-network' | 'tunnel' | 'reverse-proxy';

export interface SettlementCaseTunnel {
  connector: string;
  provider: 'cloudflared' | 'tailscale' | 'wireguard';
  scope: 'public-edge' | 'private-overlay';
  path: 'shared-network' | 'shared-namespace' | 'host-network';
}

export interface SettlementCase {
  name: string;
  exposureReason: SettlementCaseReason;
  proxy: { provider: 'traefik' | 'caddy' | 'pangolin' | 'dockflare' } | null;
  tunnel: SettlementCaseTunnel | null;
  intent: 'internal' | 'same-node' | 'lan' | 'reverse-proxy' | 'public' | 'temporary' | 'unknown' | null;
  /** What both implementations must answer: is the service no longer counted as exposed? */
  settled: boolean;
}

export const EXPOSURE_SETTLEMENT_CASES: readonly SettlementCase[] = [
  { name: 'proxy under internal', exposureReason: 'reverse-proxy', proxy: { provider: 'traefik' }, tunnel: null, intent: 'internal', settled: true },
  { name: 'proxy under same-node', exposureReason: 'reverse-proxy', proxy: { provider: 'traefik' }, tunnel: null, intent: 'same-node', settled: true },
  { name: 'proxy under public', exposureReason: 'reverse-proxy', proxy: { provider: 'traefik' }, tunnel: null, intent: 'public', settled: false },
  { name: 'proxy under lan', exposureReason: 'reverse-proxy', proxy: { provider: 'traefik' }, tunnel: null, intent: 'lan', settled: false },
  { name: 'proxy under reverse-proxy', exposureReason: 'reverse-proxy', proxy: { provider: 'traefik' }, tunnel: null, intent: 'reverse-proxy', settled: false },
  { name: 'proxy under temporary', exposureReason: 'reverse-proxy', proxy: { provider: 'traefik' }, tunnel: null, intent: 'temporary', settled: false },
  { name: 'proxy with no intent', exposureReason: 'reverse-proxy', proxy: { provider: 'traefik' }, tunnel: null, intent: null, settled: false },
  {
    name: 'an unverified tunnel under internal',
    exposureReason: 'tunnel',
    proxy: null,
    tunnel: { connector: 'cf', provider: 'cloudflared', scope: 'public-edge', path: 'shared-network' },
    intent: 'internal',
    settled: true,
  },
  {
    name: 'a certain tunnel under internal',
    exposureReason: 'tunnel',
    proxy: null,
    tunnel: { connector: 'ts', provider: 'tailscale', scope: 'private-overlay', path: 'shared-namespace' },
    intent: 'internal',
    settled: false,
  },
  { name: 'a published port under internal', exposureReason: 'published-port', proxy: null, tunnel: null, intent: 'internal', settled: false },
  { name: 'host networking under internal', exposureReason: 'host-network', proxy: null, tunnel: null, intent: 'internal', settled: false },
];
