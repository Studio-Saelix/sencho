/**
 * Compose Network Inspector: renders the authored effective model and pairs it
 * with the live Docker snapshot to produce the per-stack networking facts a
 * Community user reads (network map, membership, published ports/bindings,
 * network_mode, extra_hosts, and runtime drift). Advisory and read-only; it
 * renders the AUTHORED model only (no Mesh overrides) and never returns or logs
 * raw docker stderr, env values, or label values. One caveat: a secret
 * interpolated into a structural field (a network name, published port, or
 * `extra_hosts` entry built from a `${VAR}`) is resolved by `docker compose
 * config` before this reads the model, so its value does appear; that value is
 * already readable at the same `stack:read` scope via the stack's files
 * (documented caveat, see docs/features/environment-guardrails).
 */
import DockerController, { type DependencyContainer, type DependencySnapshot } from '../DockerController';
import { ComposeService } from '../ComposeService';
import { shownModel } from '../shownModel';
import { FileSystemService } from '../FileSystemService';
import { parseEffectiveModel, type EffectiveModel } from '../preflight/effectiveModel';
import { parseMissingRequiredVars } from '../../helpers/envVarParse';
import { outsideLabelFiles, showProxyRoutes, type ShownModel } from '../../helpers/outsideServiceFiles';
import {
  compareStackNetworks, fromEffectiveModel, isAllInterfaces, isLoopback,
} from './normalize';
import type {
  NetworkDriftFacts, NetworkFactNetwork, NetworkFactService, NetworkRuntimeState, StackNetworkFacts,
} from './types';
import { classifyMissingExternalNetworks, type MissingExternalNetwork } from './missingExternalNetworks';
import { isStackMeshManaged, resolveManagedMeshAttachment } from './managedMeshAttachment';
import { detectTunnels, tunnelExposureByService } from './tunnelDetection';
import { classifyStackExposure, type ExposureRuntimeLookup } from './exposureClassification';
import type { ManagedNetworkAttachmentPredicate } from './normalize';

import { getErrorMessage } from '../../utils/errors';
import { redactSensitiveText, sanitizeForLog } from '../../utils/safeLog';

const MAX_RENDER_ERROR = 600;
const EMPTY_DRIFT: NetworkDriftFacts = {
  runtimeOnlyAttachments: [], declaredButUnused: [], missingFromRuntime: [], foreignNetworkAttachments: [],
};

/**
 * The container-to-service lookup the classifier reads: which running
 * containers belong to a service, and which service a container belongs to (for
 * a foreign network attachment, which arrives without one). Only this stack's
 * containers are indexed.
 */
function runtimeLookupOf(snapshot: DependencySnapshot, stackName: string): ExposureRuntimeLookup {
  const containersByService = new Map<string, DependencyContainer[]>();
  const serviceByContainer = new Map<string, string>();
  for (const container of snapshot.containers) {
    if (container.stack !== stackName || !container.service) continue;
    const list = containersByService.get(container.service);
    if (list) list.push(container);
    else containersByService.set(container.service, [container]);
    serviceByContainer.set(container.name, container.service);
  }
  return {
    containersByService,
    serviceOfContainer: (name: string) => serviceByContainer.get(name) ?? null,
  };
}

/**
 * Pure assembler: turns a rendered model plus an optional runtime snapshot into
 * the facts payload. A null model means the render failed (renderError carries a
 * redacted reason); a null snapshot means the runtime is unavailable, so drift
 * is left empty rather than computed against an empty snapshot.
 */
export function assembleStackNetworkFacts(
  stackName: string,
  model: EffectiveModel | null,
  renderError: string | null,
  snapshot: DependencySnapshot | null,
  managedNetworkAttachment?: ManagedNetworkAttachmentPredicate,
  meshManaged = false,
): StackNetworkFacts {
  const runtime: NetworkRuntimeState = snapshot ? 'available' : 'unavailable';

  if (!model) {
    return {
      stack: stackName,
      renderable: false,
      renderError,
      runtime,
      networks: [],
      services: [],
      drift: EMPTY_DRIFT,
      missingExternalNetworks: [],
      tunnels: [],
    };
  }

  const networks: NetworkFactNetwork[] = Object.entries(model.networks).map(([key, res]) => ({
    key,
    name: res.name,
    external: res.external,
    internal: res.internal,
    createdByStack: !res.external && key !== 'default',
  }));

  const tunnels = detectTunnels(model, { meshManaged });
  const tunnelByService = tunnelExposureByService(tunnels);
  const drift = snapshot
    ? compareStackNetworks(fromEffectiveModel(model), snapshot, stackName, managedNetworkAttachment)
    : EMPTY_DRIFT;
  const detected = classifyStackExposure({
    model,
    connectors: tunnels,
    drift,
    runtime: snapshot ? runtimeLookupOf(snapshot, stackName) : null,
  });
  const services: NetworkFactService[] = model.services.map(s => ({
    name: s.name,
    networks: s.networks.map(n => ({ key: n.key, aliases: n.aliases })),
    publishedPorts: s.ports.map(p => ({
      hostIp: p.hostIp,
      startPort: p.startPort,
      endPort: p.endPort,
      protocol: p.protocol,
      ...(p.dynamic ? { dynamic: true as const } : {}),
      allInterfaces: isAllInterfaces(p.hostIp),
      loopbackOnly: isLoopback(p.hostIp),
    })),
    networkMode: s.networkMode,
    extraHosts: s.extraHosts,
    ...(tunnelByService.get(s.name) ? { tunnel: tunnelByService.get(s.name) } : {}),
    ...(detected.get(s.name) ? { detected: detected.get(s.name) } : {}),
  }));

  const missingExternalNetworks: MissingExternalNetwork[] = snapshot
    ? classifyMissingExternalNetworks(
      model,
      new Set(snapshot.networks.map((n) => n.name)),
    )
    : [];

  return {
    stack: stackName,
    renderable: true,
    renderError: null,
    runtime,
    networks,
    services,
    drift,
    missingExternalNetworks,
    tunnels,
  };
}

/** Render the effective model and assemble facts, optionally reusing a snapshot. */
export async function buildStackNetworkFacts(
  nodeId: number,
  stackName: string,
  sharedSnapshot?: DependencySnapshot | null,
): Promise<StackNetworkFacts> {
  const fsSvc = FileSystemService.getInstance(nodeId);

  let model: EffectiveModel | null = null;
  let renderError: string | null = null;
  let shown: ShownModel | null = null;
  try {
    const result = await ComposeService.getInstance(nodeId).renderConfig(stackName);
    if (result.rendered !== null) {
      try {
        shown = await shownModel(nodeId, stackName, result.rendered);
        model = parseEffectiveModel(shown.full, stackName);
        showProxyRoutes(model, shown);
      } catch (parseErr) {
        console.warn('[NetworkInspector] Effective model parse failed for %s:',
          sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(parseErr, 'unknown')));
        renderError = 'Sencho could not parse the rendered Compose model.';
      }
    } else if (result.refusal) {
      renderError = result.refusal;
    } else {
      const missing = parseMissingRequiredVars(result.stderr);
      renderError = missing.length
        ? `Required variable${missing.length > 1 ? 's' : ''} ${missing.join(', ')} ${missing.length > 1 ? 'have' : 'has'} no value, so the effective model cannot be rendered.`
        : 'Sencho could not render the effective Compose model. Check the compose and env files for a YAML syntax error, an unresolved include or merge, or a required variable with no value.';
    }
  } catch (err) {
    renderError = redactSensitiveText(getErrorMessage(err, 'docker compose could not be started.')).slice(0, MAX_RENDER_ERROR).trim()
      || 'Sencho could not run docker compose on this node.';
  }

  let snapshot: DependencySnapshot | null;
  if (sharedSnapshot !== undefined) {
    snapshot = sharedSnapshot;
  } else {
    try {
      const knownStacks = await fsSvc.getStacks();
      snapshot = await DockerController.getInstance(nodeId).getDependencySnapshot(knownStacks);
    } catch (error) {
      console.warn('[NetworkInspector] Node snapshot unavailable for %s; runtime facts skipped:',
        sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
      snapshot = null;
    }
  }

  const meshManaged = model ? await isStackMeshManaged(nodeId, stackName) : false;
  const managedNetworkAttachment = snapshot && model
    ? await resolveManagedMeshAttachment(nodeId, stackName, meshManaged)
    : undefined;
  const facts = assembleStackNetworkFacts(stackName, model, renderError, snapshot, managedNetworkAttachment, meshManaged);
  for (const service of facts.services) {
    const files = shown ? outsideLabelFiles(shown, service.name) : [];
    if (files.length > 0) service.outsideLabelFiles = files;
  }
  return facts;
}
