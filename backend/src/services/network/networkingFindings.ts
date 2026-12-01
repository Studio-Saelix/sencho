/**
 * Node-scoped networking findings derived from effective-model stack facts,
 * exposure intents, and the shared dependency snapshot.
 */
import type { DependencySnapshot } from '../DockerController';
import type { ExposureIntent, NetworkFactPort, NetworkFactService, StackNetworkFacts } from './types';
import { isHostNetwork } from './normalize';
import { getExposureContext, type ExposureContext } from './exposureContext';
import type { DetectedPath } from './exposureClassification';
import { dismissFields } from './networkingDismissals';
import { describeServiceTunnel, describeTunnelConnector, isCertainTunnelPath, tunnelExposureByService } from './tunnelDetection';
import { PROXY_PROVIDER_LABEL } from './proxyRoutes';
import type { NetworkingFinding, NetworkingFindingKind, NetworkingNetworkBase, NetworkingRecommendedAction } from './networkingTypes';

type FindingExtra = Pick<NetworkingFinding, 'stack' | 'network' | 'service'>;

/** What tells two findings with the same kind and target apart, and what a dismissal is judged against. */
interface FindingFacts {
  /** Separates findings that share kind, stack, service and network (a duplicated name, a container). */
  subject?: string;
  /** Structured targets the fingerprint hashes. Never message text. */
  targets?: readonly string[];
  /** How many targets the finding covers when that differs from `targets.length`. */
  count?: number;
}

function portTargets(ports: readonly NetworkFactPort[]): string[] {
  // Several auto-assigned ports of one protocol read the same, so a finding's
  // targets (and so its fingerprint) must not move when one is added.
  return [...new Set(ports.map(port => `${port.hostIp}:${port.dynamic ? 'auto' : `${port.startPort}-${port.endPort}`}/${port.protocol}`))];
}

function finding(
  kind: NetworkingFindingKind,
  severity: NetworkingFinding['severity'],
  title: string,
  message: string,
  extra: FindingExtra = {},
  recommendedActions: NetworkingRecommendedAction[] = [],
  facts: FindingFacts = {},
): NetworkingFinding {
  const dismiss = dismissFields(
    { kind, stack: extra.stack ?? '', service: extra.service ?? '', network: extra.network ?? '', subject: facts.subject ?? '' },
    severity,
    facts.targets ?? [],
  );
  return {
    ...dismiss,
    ...(facts.count === undefined ? {} : { count: Math.max(1, facts.count) }),
    kind,
    severity,
    title,
    message,
    ...extra,
    evidence: [
      ...(extra.stack ? [{ label: 'Stack', value: extra.stack }] : []),
      ...(extra.service ? [{ label: 'Service', value: extra.service }] : []),
      ...(extra.network ? [{ label: 'Network', value: extra.network }] : []),
    ],
    recommendedActions,
    sources: ['live'],
    doctorFindings: [],
  };
}

function stackActions(stack: string): NetworkingRecommendedAction[] {
  return [{ kind: 'open-stack-networking', label: 'Open stack networking', stack }];
}

/** Drift is fixed in the Compose file, so its first verb opens the editor. */
function editorAction(stack: string): NetworkingRecommendedAction {
  return { kind: 'open-stack-editor', label: 'Open stack editor', stack };
}

function effectiveIntent(service: string, stackIntent: ExposureIntent | null, byService: Record<string, ExposureIntent>): ExposureIntent | null {
  return Object.prototype.hasOwnProperty.call(byService, service) ? byService[service] : stackIntent ?? null;
}

/** The detected answer as one sentence, appended to the unclassified cards. A
 *  node that predates detection adds nothing rather than inventing a path. */
function detectedSentence(service: NetworkFactService | undefined): string {
  return service?.detected ? ` Detected exposure: ${service.detected.answer}.` : '';
}

/** Host-mode severity matrix, parameterized by documented Dossier access.
 *  Internal/same-node are a contradiction regardless of documentation: high. Unset
 *  and unknown are unclassified exposure under host networking (no network
 *  isolation): high.
 *  Everything else (lan/public/reverse-proxy/temporary) is medium undocumented,
 *  info when a Dossier access URL documents the exposure. */
export function hostModeSeverity(intent: ExposureIntent | null, hasAccessUrls: boolean): NetworkingFinding['severity'] {
  if (intent === 'internal' || intent === 'same-node') return 'high';
  if (intent === null || intent === 'unknown') return 'high';
  return hasAccessUrls ? 'info' : 'medium';
}

function addExposureFindings(
  out: NetworkingFinding[],
  facts: StackNetworkFacts,
  context: ExposureContext,
): void {
  const stackIntent = context.available ? context.stackIntent : null;
  const byService = context.available ? context.serviceIntents : {};
  const hasAccessUrls = context.available && context.hasAccessUrls;

  for (const service of facts.services) {
    const hostMode = isHostNetwork(service.networkMode);
    const publishes = hostMode || service.publishedPorts.length > 0;
    if (!publishes) continue;
    const intent = effectiveIntent(service.name, stackIntent, byService);
    const intentAction: NetworkingRecommendedAction = {
      kind: 'set-exposure-intent', label: 'Set exposure intent', stack: facts.stack, service: service.name,
    };
    if (hostMode) {
      // Structural fact; stays visible even when exposure context is unavailable,
      // at the neutral fallback severity (no intent/Dossier interpretation).
      out.push(finding(
        'network-mode-host',
        context.available ? hostModeSeverity(intent, hasAccessUrls) : 'medium',
        'Host network mode',
        `Service "${service.name}" in stack "${facts.stack}" uses network_mode: host.`,
        { stack: facts.stack, service: service.name },
        [intentAction, ...stackActions(facts.stack)],
        { targets: [`intent:${intent ?? 'unset'}`], count: 1 },
      ));
      continue;
    }
    const broad = service.publishedPorts.some(port => port.allInterfaces);
    if (!context.available) {
      // Structural all-interface bind fact stays visible at fallback severity;
      // intent-dependent interpretation (unclassified/mismatch) is skipped.
      if (broad) {
        out.push(finding(
          'exposure-all-interfaces',
          'medium',
          'Port bound on all interfaces',
          `Service "${service.name}" in stack "${facts.stack}" publishes ports on all interfaces.`,
          { stack: facts.stack, service: service.name },
          [intentAction],
          { targets: portTargets(service.publishedPorts.filter(port => port.allInterfaces)) },
        ));
      }
      continue;
    }
    if (intent === null || intent === 'unknown') {
      out.push(finding(
        'exposure-unclassified',
        'info',
        'Publishing without exposure intent',
        `Stack "${facts.stack}" publishes ports from "${service.name}" without a classified exposure intent.${detectedSentence(service)}`,
        { stack: facts.stack, service: service.name },
        [intentAction],
        { targets: portTargets(service.publishedPorts) },
      ));
    }
    if ((intent === 'internal' || intent === 'same-node') && service.publishedPorts.some(port => !port.loopbackOnly)) {
      out.push(finding(
        'exposure-intent-mismatch',
        'high',
        intent === 'internal' ? 'Internal intent with host publish' : 'Same-node intent with host publish',
        `Service "${service.name}" is classified ${intent} but publishes ports to the host.`,
        { stack: facts.stack, service: service.name },
        [intentAction],
        { targets: [`intent:${intent}`, ...portTargets(service.publishedPorts.filter(port => !port.loopbackOnly))] },
      ));
    } else if (intent === 'temporary' && broad) {
      out.push(finding(
        'exposure-intent-mismatch',
        'medium',
        'Temporary exposure is broadly bound',
        `Service "${service.name}" is marked temporary and publishes on all interfaces.`,
        { stack: facts.stack, service: service.name },
        [intentAction],
        { targets: ['intent:temporary', ...portTargets(service.publishedPorts.filter(port => port.allInterfaces))] },
      ));
    } else if (broad && intent !== 'public' && intent !== 'reverse-proxy') {
      out.push(finding(
        'exposure-all-interfaces',
        'medium',
        'Port bound on all interfaces',
        `Service "${service.name}" in stack "${facts.stack}" publishes ports on all interfaces.`,
        { stack: facts.stack, service: service.name },
        [intentAction],
        { targets: portTargets(service.publishedPorts.filter(port => port.allInterfaces)) },
      ));
    }
  }
}

/** Tunnel connectors and the services they reach. A connector card is a
 *  structural fact and stays visible when the exposure context is unavailable;
 *  the intent interpretation of a reached service needs that context. A service
 *  the host-port pass already flagged for the same kind is not flagged twice. */
function addTunnelExposureFindings(
  out: NetworkingFinding[],
  facts: StackNetworkFacts,
  context: ExposureContext,
): void {
  for (const connector of facts.tunnels) {
    const { title, message } = describeTunnelConnector(connector);
    out.push(finding(
      'tunnel-exposure',
      'info',
      title,
      message,
      { stack: facts.stack, service: connector.service },
      stackActions(facts.stack),
      { targets: connector.reaches.map(r => `${r.path}:${r.service}`) },
    ));
  }
  if (!context.available) return;

  const flagged = (kind: NetworkingFindingKind, service: string) =>
    out.some(f => f.kind === kind && f.stack === facts.stack && f.service === service);
  const byServiceName = new Map(facts.services.map(service => [service.name, service]));
  for (const [service, tunnel] of tunnelExposureByService(facts.tunnels)) {
    const intent = effectiveIntent(service, context.stackIntent, context.serviceIntents);
    const via = describeServiceTunnel(tunnel);
    const intentAction: NetworkingRecommendedAction = {
      kind: 'set-exposure-intent', label: 'Set exposure intent', stack: facts.stack, service,
    };
    const targets = [`tunnel:${tunnel.provider}:${tunnel.connector}:${tunnel.path}`];
    if ((intent === null || intent === 'unknown') && !flagged('exposure-unclassified', service)) {
      out.push(finding(
        'exposure-unclassified',
        'info',
        'Reachable through a tunnel without exposure intent',
        `Service "${service}" in stack "${facts.stack}" has no classified exposure intent. ${via}${detectedSentence(byServiceName.get(service))}`,
        { stack: facts.stack, service },
        [intentAction],
        { targets },
      ));
    } else if ((intent === 'internal' || intent === 'same-node') && !flagged('exposure-intent-mismatch', service)) {
      out.push(finding(
        'exposure-intent-mismatch',
        isCertainTunnelPath(tunnel) ? 'high' : 'medium',
        intent === 'internal' ? 'Internal intent with tunnel access' : 'Same-node intent with tunnel access',
        `Service "${service}" is classified ${intent}. ${via}`,
        { stack: facts.stack, service },
        [intentAction],
        { targets: [`intent:${intent}`, ...targets] },
      ));
    }
  }
}

type DetectedProxyPath = Extract<DetectedPath, { kind: 'proxy-route' }>;

function isProxyPath(path: DetectedPath): path is DetectedProxyPath {
  return path.kind === 'proxy-route';
}

function addProxyExposureFindings(
  out: NetworkingFinding[],
  facts: StackNetworkFacts,
  context: ExposureContext,
): void {
  if (!context.available) return;

  const flagged = (kind: NetworkingFindingKind, service: string) =>
    out.some(f => f.kind === kind && f.stack === facts.stack && f.service === service);
  const byServiceName = new Map(facts.services.map(service => [service.name, service]));
  for (const service of facts.services) {
    const detectedPaths: DetectedPath[] = service.detected ? [...service.detected.paths] : [];
    const paths = detectedPaths.filter(isProxyPath);
    if (paths.length === 0) continue;
    const intent = effectiveIntent(service.name, context.stackIntent, context.serviceIntents);
    const route = paths[0];
    const where = route.name === null
      ? `${PROXY_PROVIDER_LABEL[route.provider]} route`
      : `${PROXY_PROVIDER_LABEL[route.provider]} route "${route.name}"`;
    const intentAction: NetworkingRecommendedAction = {
      kind: 'set-exposure-intent', label: 'Set exposure intent', stack: facts.stack, service: service.name,
    };
    const targets = paths.map(path => `proxy:${path.provider}:${path.name ?? ''}`);
    if ((intent === null || intent === 'unknown') && !flagged('exposure-unclassified', service.name)) {
      out.push(finding(
        'exposure-unclassified',
        'info',
        'Reverse-proxy route without exposure intent',
        `Service "${service.name}" in stack "${facts.stack}" has a ${where} but no classified exposure intent.${detectedSentence(byServiceName.get(service.name))}`,
        { stack: facts.stack, service: service.name },
        [intentAction],
        { targets },
      ));
    } else if ((intent === 'internal' || intent === 'same-node') && !flagged('exposure-intent-mismatch', service.name)) {
      out.push(finding(
        'exposure-intent-mismatch',
        'medium',
        intent === 'internal' ? 'Internal intent with reverse-proxy route' : 'Same-node intent with reverse-proxy route',
        `Service "${service.name}" is classified ${intent}, but its ${where} is declared. Sencho cannot verify that the proxy routes here.`,
        { stack: facts.stack, service: service.name },
        [intentAction],
        { targets: [`intent:${intent}`, ...targets] },
      ));
    }
  }
}

function addCrossStackDnsFindings(out: NetworkingFinding[], stackFacts: StackNetworkFacts[], baseNetworks: NetworkingNetworkBase[]): void {
  const runtimeNetworks = new Map(baseNetworks.map(network => [network.name, network]));
  const entriesByNetwork = new Map<string, Array<{ stack: string; service: string; names: string[] }>>();
  for (const facts of stackFacts.filter(facts => facts.renderable)) {
    for (const service of facts.services) {
      for (const membership of service.networks) {
        const declared = facts.networks.find(network => network.key === membership.key);
        const networkName = declared?.name ?? membership.key;
        const network = runtimeNetworks.get(networkName);
        if (network?.isSystem || network?.ingress) continue;
        const shared = declared?.external === true || (network?.connectedCount ?? 0) > 1;
        if (!shared) continue;
        const entries = entriesByNetwork.get(networkName) ?? [];
        entries.push({ stack: facts.stack, service: service.name, names: [service.name, ...membership.aliases] });
        entriesByNetwork.set(networkName, entries);
      }
    }
  }
  for (const [networkName, entries] of entriesByNetwork) {
    const names = new Map<string, Array<{ stack: string; service: string; isAlias: boolean }>>();
    for (const entry of entries) {
      entry.names.forEach((name, index) => {
        const values = names.get(name) ?? [];
        values.push({ stack: entry.stack, service: entry.service, isAlias: index > 0 });
        names.set(name, values);
      });
    }
    for (const [name, owners] of names) {
      const distinct = new Set(owners.map(owner => `${owner.stack}\0${owner.service}`));
      if (distinct.size < 2) continue;
      const allServices = owners.every(owner => !owner.isAlias);
      out.push(finding(
        allServices ? 'service-name-collision' : 'alias-collision',
        allServices ? 'medium' : 'high',
        allServices ? 'Duplicate service name on shared network' : 'Duplicate DNS name on shared network',
        `Name "${name}" resolves to multiple services on shared network "${networkName}".`,
        { network: networkName },
        [{ kind: 'filter-topology', label: 'View network topology', networkName }],
        { subject: name, targets: [...distinct] },
      ));
    }
  }
}

function addComposeDriftFindings(
  out: NetworkingFinding[],
  facts: StackNetworkFacts,
  baseNetworks: NetworkingNetworkBase[],
): void {
  const networkIds = new Map(baseNetworks.map((network) => [network.name, network.id]));
  for (const network of facts.networks) {
    if (!network.external && network.createdByStack && facts.drift.missingFromRuntime.includes(network.name)) {
      out.push(finding(
        'network-missing',
        'high',
        'Declared network missing',
        `Stack "${facts.stack}" declares network "${network.name}" but it does not exist in the runtime.`,
        { stack: facts.stack, network: network.name },
        [editorAction(facts.stack), { kind: 'copy-docker-command', label: 'Copy Docker command', commandKind: 'network-create', networkName: network.name }],
      ));
    }
    if (!network.external && network.createdByStack && facts.drift.declaredButUnused.includes(network.key)) {
      out.push(finding(
        'declared-network-unused',
        'medium',
        'Declared network unused',
        `Stack "${facts.stack}" declares network "${network.name}" but no running service is attached.`,
        { stack: facts.stack, network: network.name },
        [editorAction(facts.stack)],
      ));
    }
  }
  for (const attachment of facts.drift.runtimeOnlyAttachments) {
    out.push(finding(
      'network-undeclared',
      'high',
      'Undeclared network attachment',
      `Container "${attachment.container}" (${attachment.service ?? 'unknown service'}) is attached to undeclared network "${attachment.network}".`,
      { stack: facts.stack, network: attachment.network, service: attachment.service ?? undefined },
      [editorAction(facts.stack), ...(networkIds.has(attachment.network) ? [{ kind: 'inspect-network', label: 'Inspect network', networkId: networkIds.get(attachment.network)! } satisfies NetworkingRecommendedAction] : [])],
      { subject: attachment.container },
    ));
  }
  for (const attachment of facts.drift.foreignNetworkAttachments) {
    out.push(finding(
      'foreign-network-attachment',
      'high',
      'Foreign network attachment',
      `Container "${attachment.container}" in stack "${facts.stack}" is attached to network "${attachment.network}" owned elsewhere.`,
      { stack: facts.stack, network: attachment.network },
      [...(networkIds.has(attachment.network) ? [{ kind: 'inspect-network', label: 'Inspect network', networkId: networkIds.get(attachment.network)! } satisfies NetworkingRecommendedAction] : []), ...stackActions(facts.stack)],
      { subject: attachment.container },
    ));
  }
}

function addSharedNetworkFindings(
  out: NetworkingFinding[],
  snapshot: DependencySnapshot,
  stackFacts: StackNetworkFacts[],
): void {
  const stacksByNetwork = new Map<string, Set<string>>();
  for (const container of snapshot.containers) {
    if (!container.stack) continue;
    for (const attached of container.networks) {
      const stacks = stacksByNetwork.get(attached.name) ?? new Set<string>();
      stacks.add(container.stack);
      stacksByNetwork.set(attached.name, stacks);
    }
  }
  for (const [networkName, stacks] of stacksByNetwork) {
    if (stacks.size < 2) continue;
    out.push(finding(
      'shared-network',
      'info',
      'Shared network',
      `Network "${networkName}" connects containers from ${stacks.size} stacks: ${[...stacks].sort().join(', ')}.`,
      { network: networkName },
      [{ kind: 'filter-topology', label: 'View network topology', networkName }],
      { targets: [...stacks] },
    ));
  }

  // Only genuinely unsafe name collisions are worth a warning: two or more stacks
  // declaring a NON-external network that happens to resolve to the same literal
  // name (a forced `name:` override colliding by accident). Two or more stacks
  // that all declare the SAME network as `external: true` is the ordinary
  // shared-external-network pattern, already covered above as an info-level
  // "shared network" finding, not a collision.
  const declaredNames = new Map<string, { stack: string; external: boolean }[]>();
  for (const facts of stackFacts) {
    if (!facts.renderable) continue;
    for (const network of facts.networks) {
      const entries = declaredNames.get(network.name) ?? [];
      entries.push({ stack: facts.stack, external: network.external === true });
      declaredNames.set(network.name, entries);
    }
  }
  for (const [networkName, entries] of declaredNames) {
    const uniqueStacks = [...new Set(entries.map((e) => e.stack))];
    if (uniqueStacks.length < 2) continue;
    const allExternal = entries.every((e) => e.external);
    if (allExternal) continue;
    out.push(finding(
      'network-name-collision',
      'medium',
      'Network name collision',
      `Multiple stacks resolve to the same network name "${networkName}": ${uniqueStacks.join(', ')}.`,
      { network: networkName },
      [{ kind: 'filter-topology', label: 'View network topology', networkName }],
      { targets: uniqueStacks },
    ));
  }
}

function largeFlatSeverity(connectedCount: number): NetworkingFinding['severity'] {
  if (connectedCount >= 1000) return 'high';
  if (connectedCount >= 500) return 'medium';
  return 'info';
}

export function buildNodeNetworkingFindings(
  nodeId: number,
  snapshot: DependencySnapshot | null,
  stackFacts: StackNetworkFacts[],
  baseNetworks: NetworkingNetworkBase[],
): NetworkingFinding[] {
  const out: NetworkingFinding[] = [];
  if (!snapshot) {
    out.push(finding(
      'runtime-unavailable', 'info', 'Runtime networking unavailable',
      'Sencho could not read Docker networking state on this node.',
      {},
      [
        { kind: 'refresh', label: 'Refresh runtime data' },
        { kind: 'open-docs', label: 'Open troubleshooting guide', docsPath: '/operations/troubleshooting' },
      ],
    ));
  }

  for (const facts of stackFacts) {
    if (!facts.renderable) continue;
    const context = getExposureContext(nodeId, facts.stack);
    addExposureFindings(out, facts, context);
    addTunnelExposureFindings(out, facts, context);
    addProxyExposureFindings(out, facts, context);

    if (!snapshot) continue;
    addComposeDriftFindings(out, facts, baseNetworks);
    for (const missing of facts.missingExternalNetworks) {
      const isRunning = snapshot.containers.some(container => container.stack === facts.stack && ['running', 'restarting'].includes(container.state));
      const actions: NetworkingRecommendedAction[] = [
        { kind: 'open-stack-editor', label: 'Open stack editor', stack: facts.stack },
      ];
      if (missing.safe) {
        actions.unshift(
          { kind: 'create-network', label: 'Create network', networkName: missing.name, requiresAdmin: true },
          { kind: 'copy-compose-snippet', label: 'Copy Compose snippet', snippetKind: 'external-network', networkName: missing.name },
          { kind: 'copy-docker-command', label: 'Copy Docker command', commandKind: 'network-create', networkName: missing.name },
        );
      }
      const reasonSuffix = missing.safe
        ? ''
        : ` Sencho cannot create it automatically (${[
          missing.blockReason === 'unsupported_driver'
            ? `unsupported driver kind(s): ${[...new Set(missing.declarations.map((d) => d.driverKind))].join(', ')}`
            : null,
          missing.unsupportedFeatures.length > 0
            ? `unsupported options: ${missing.unsupportedFeatures.join(', ')}`
            : null,
          missing.blockReason === 'invalid_name' ? 'invalid Docker network name' : null,
          missing.blockReason === 'reserved_system' ? 'reserved system network name' : null,
        ].filter(Boolean).join('; ')}).`;
      out.push(finding(
        'external-network-missing', isRunning ? 'critical' : 'high', 'External network not found',
        `Stack "${facts.stack}" requires the external network "${missing.name}" (Compose keys: ${missing.keys.join(', ')}), which is not present on this node.${reasonSuffix}`,
        { stack: facts.stack, network: missing.name },
        actions,
        { targets: [...missing.keys.map(key => `key:${key}`), `safe:${missing.safe}`] },
      ));
    }
  }

  if (!snapshot) return out;
  addSharedNetworkFindings(out, snapshot, stackFacts);
  addCrossStackDnsFindings(out, stackFacts, baseNetworks);
  for (const network of baseNetworks) {
    if (network.isSystem || network.ingress || ['host', 'none'].includes(network.driver)) continue;
    if (network.connectedCount >= 100) {
      out.push(finding(
        'large-flat-network', largeFlatSeverity(network.connectedCount), 'Large flat network',
        `Network "${network.name}" has ${network.connectedCount} connected endpoints.`,
        { network: network.name },
        [{ kind: 'filter-topology', label: 'View network topology', networkName: network.name }],
      ));
    }
    if (['overlay', 'macvlan', 'ipvlan'].includes(network.driver) || network.enableIPv6) {
      out.push(finding(
        'advanced-driver-caveat', 'info', 'Advanced network configuration',
        `Network "${network.name}" uses ${network.enableIPv6 ? 'IPv6 or ' : ''}${network.driver} networking.`,
        { network: network.name },
        [{ kind: 'inspect-network', label: 'Inspect network', networkId: network.id }],
        { targets: [`driver:${network.driver}`, `ipv6:${network.enableIPv6 === true}`] },
      ));
    }
  }
  return out;
}
