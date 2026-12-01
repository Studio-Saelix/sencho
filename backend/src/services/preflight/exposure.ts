/**
 * Per-stack/per-service Compose exposure descriptor. Reuses the existing
 * effective-model parser and the normalize helpers; does not reimplement
 * port/bind detection.
 *
 * Exposure represents CONFIGURED reachability as declared in the Compose
 * model, refreshed on deploy/update. It is NOT live topology: down/stop
 * do not clear the cache, just as vulnerability scan data persists after
 * containers stop. The descriptor reflects what the compose file declares,
 * not what is currently running.
 *
 * The signal is tri-state per image: true (publicly exposed), false
 * (internal only in every cached stack containing the image), or absent
 * (no cached descriptor). It is an escalation input for the Security
 * posture, never an auto-suppression.
 */
import type { EffectiveModel, EffPortSpec } from './effectiveModel';
import { isLoopback, isHostNetwork } from '../network/normalize';
import { detectTunnels, tunnelExposureByService, type ServiceTunnelExposure } from '../network/tunnelDetection';
import type { ProxyProvider, ProxyRoute } from '../network/proxyRoutes';

/** Why a service counts as network exposed. */
export type ExposureReason = 'published-port' | 'host-network' | 'tunnel' | 'reverse-proxy';

export interface ServiceExposure {
  service: string;
  /** Join key to vulnerability_scans.image_ref. Absent for build-only services. */
  image: string | null;
  publiclyExposed: boolean;
  /** Host network wins, then a non-loopback published port, then a tunnel
   *  connector that reaches the service, then a reverse-proxy route. */
  reason: ExposureReason | null;
  /** Host-side binding strings, e.g. "0.0.0.0:8080/tcp". */
  bindings: string[];
  /** The strongest tunnel path reaching the service, when one does (whatever the reason). */
  tunnel?: ServiceTunnelExposure;
  /** The provider whose labels route here, when that is why the service is
   *  exposed. Deliberately no hostname: Security payloads are not stack-scoped. */
  proxy?: { provider: ProxyProvider };
}

export interface StackExposure {
  stack: string;
  services: ServiceExposure[];
  computedAt: number;
}

/** Build a port label: "8080" for a single port, "8080-8090" for a range, "auto" for a port Docker assigns. */
function portLabel(port: EffPortSpec): string {
  if (port.dynamic) return 'auto';
  return port.startPort === port.endPort ? `${port.startPort}` : `${port.startPort}-${port.endPort}`;
}

/** The provider an exposed service's route comes from. A route that names a
 *  host is named before one that only says it exists, so the badge points at
 *  the proxy that publishes something. */
function proxyProviderOf(routes: readonly ProxyRoute[]): ProxyProvider | undefined {
  return (routes.find(route => route.urls.length > 0) ?? routes[0])?.provider;
}

/**
 * Derive a per-stack exposure descriptor from the rendered effective model.
 * Pure function with no side effects; callers own caching and persistence.
 */
export function deriveStackExposure(
  model: EffectiveModel,
  stackName: string,
  now: number,
): StackExposure {
  const tunnels = tunnelExposureByService(detectTunnels(model));
  const services: ServiceExposure[] = model.services.map((svc) => {
    // Publicly exposed when any published port binds to a non-loopback address,
    // when network_mode is host (every container port is published on the host),
    // when a tunnel connector reaches it (even with its routing unverified), or
    // when a reverse-proxy label routes to it (unverified in the same way).
    const nonLoopbackPorts = svc.ports.filter((p) => !isLoopback(p.hostIp));
    const hostNetwork = isHostNetwork(svc.networkMode);
    const tunnel = tunnels.get(svc.name);
    const proxyProvider = proxyProviderOf(svc.proxyRoutes ?? []);

    const publiclyExposed = nonLoopbackPorts.length > 0 || hostNetwork || tunnel !== undefined || proxyProvider !== undefined;

    // Several auto-assigned ports of one protocol read the same, so list each binding once.
    const bindings = [...new Set(nonLoopbackPorts.map(
      (p) => `${p.hostIp || '0.0.0.0'}:${portLabel(p)}/${p.protocol}`,
    ))];
    const reason: ExposureReason | null = hostNetwork
      ? 'host-network'
      : nonLoopbackPorts.length > 0
        ? 'published-port'
        : tunnel
          ? 'tunnel'
          : proxyProvider !== undefined
            ? 'reverse-proxy'
            : null;

    return {
      service: svc.name,
      image: svc.image ?? null,
      publiclyExposed,
      reason,
      bindings,
      ...(tunnel ? { tunnel } : {}),
      ...(reason === 'reverse-proxy' && proxyProvider !== undefined ? { proxy: { provider: proxyProvider } } : {}),
    };
  });

  return { stack: stackName, services, computedAt: now };
}

/**
 * Build a per-node image->exposed tri-state map from all cached stack
 * descriptors. The map answers:
 *   true  = at least one service using this image is publicly exposed
 *   false = every cached descriptor containing this image marks it internal-only
 *   absent = no cached descriptor contains this image (null)
 *
 * When multiple stacks contain the same image, one public exposure wins over
 * any number of internal-only classifications (conservative escalation).
 */
export function buildExposedImageMap(
  exposures: StackExposure[],
): Map<string, boolean> {
  const map = new Map<string, boolean>();
  for (const exp of exposures) {
    for (const svc of exp.services) {
      if (!svc.image) continue; // build-only services have no join key
      const current = map.get(svc.image);
      // true wins: once an image is known to be publicly exposed anywhere,
      // it stays true regardless of other stacks classifying it internal.
      if (current === true) continue;
      map.set(svc.image, svc.publiclyExposed);
    }
  }
  return map;
}
