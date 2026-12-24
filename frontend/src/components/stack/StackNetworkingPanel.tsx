import { useEffect, useRef, useState, useCallback } from 'react';
import { Network, Globe, Lock, ShieldQuestion, RefreshCw, ArrowRight, Plus, Check, Info } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { cn } from '@/lib/utils';
import { IconBusyButton } from '@/components/ui/icon-busy-button';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { StatusPath } from '@/components/ui/status-path';
import { useVisualBusy } from '@/hooks/useVisualBusy';
import { toast } from '@/components/ui/toast-store';
import { useNodes } from '@/context/NodeContext';
import { CreateNetworkDialog } from '@/components/resources/CreateNetworkDialog';
import { SENCHO_NAVIGATE_EVENT, type SenchoNavigateDetail } from '@/components/NodeManager';
import { ExposureIntentPicker } from '@/components/networking/ExposureIntentPicker';
import { asIntents, saveExposureIntent, type IntentEntry } from '@/hooks/useExposureIntent';
import { conflictChip, exposureAnswer, proofLine, runtimeUnchecked, runtimeUncheckedMixed, type ExposureAnswer } from '@/lib/detectedExposure';
import { isRoutingUnverified, tunnelProviderLabel, tunnelScopeLabel } from '@/lib/tunnelExposure';
import { isProvider, PROXY_PROVIDER_LABEL } from '@/lib/proxyRoutes';
import { outsideLabelFilesCopy } from '@/lib/labelInventory';
import { hitTarget } from '@/lib/hit-target';
import type {
  DetectedPath, DetectedServiceExposure, ExposureIntent, ServiceTunnelExposure, TunnelConnector,
} from '@/types/networking';

// Mirrors the backend networking payload shapes (the frontend never imports
// backend).

interface NetworkFactNetwork { key: string; name: string; external: boolean; internal: boolean; createdByStack: boolean }
interface NetworkFactPort { hostIp: string; startPort: number; endPort: number; protocol: string; dynamic?: true; allInterfaces: boolean; loopbackOnly: boolean }
interface NetworkFactService {
  name: string;
  networks: { key: string; aliases: string[] }[];
  publishedPorts: NetworkFactPort[];
  networkMode?: string;
  extraHosts: string[];
  /** The label files outside the repository that the service names. Absent on older nodes. */
  outsideLabelFiles?: string[];
  tunnel?: ServiceTunnelExposure;
  /** Absent from nodes that predate detected exposure. */
  detected?: DetectedServiceExposure;
}
interface NetworkDriftFacts {
  runtimeOnlyAttachments: { container: string; service: string | null; network: string }[];
  declaredButUnused: string[];
  missingFromRuntime: string[];
  foreignNetworkAttachments: { container: string; network: string }[];
}
interface StackNetworkFacts {
  stack: string;
  renderable: boolean;
  renderError: string | null;
  runtime: 'available' | 'unavailable';
  networks: NetworkFactNetwork[];
  services: NetworkFactService[];
  drift: NetworkDriftFacts;
  missingExternalNetworks?: Array<{
    name: string;
    keys: string[];
    safe: boolean;
    blockReason?: string;
    unsupportedFeatures: string[];
  }>;
  /** Absent from nodes that predate tunnel detection. */
  tunnels?: TunnelConnector[];
}

const LABEL_CLASS = 'font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle';
const ACTION_CLASS = hitTarget(
  'grow',
  'inline-flex items-center gap-1 font-mono text-[10px] uppercase tracking-wide text-stat-subtitle hover:text-brand transition-colors disabled:opacity-40',
);
const ACTION_BUTTON_CLASS = cn(ACTION_CLASS, 'h-auto rounded-none p-0 font-normal hover:bg-transparent [&_svg]:size-3');
const CARD_CLASS = 'rounded-lg border px-3 py-2.5';

function portLabel(p: NetworkFactPort): string {
  // Docker assigns the host port at start, so no number exists to show.
  if (p.dynamic) return `auto-assigned/${p.protocol}`;
  const range = p.startPort === p.endPort ? `${p.startPort}` : `${p.startPort}-${p.endPort}`;
  return `${range}/${p.protocol}`;
}

/** A small chip that states the binding scope of a published port. */
function BindingBadge({ port }: { port: NetworkFactPort }) {
  if (port.allInterfaces) {
    return <span className="rounded border border-warning/40 bg-warning/[0.08] px-1 py-0.5 font-mono text-[10px] text-warning">all interfaces</span>;
  }
  if (port.loopbackOnly) {
    return <span className="rounded border border-success/30 bg-success/[0.06] px-1 py-0.5 font-mono text-[10px] text-success">loopback</span>;
  }
  return <span className="rounded border border-muted bg-card/40 px-1 py-0.5 font-mono text-[10px] text-stat-subtitle">{port.hostIp}</span>;
}

const CHIP_CLASS = 'rounded border px-1 py-0.5 font-mono text-[10px]';
const CHIP_TONE: Record<'conflict' | 'possible' | 'note', string> = {
  conflict: 'border-warning/40 bg-warning/[0.08] text-warning',
  possible: 'border-warning/30 bg-warning/[0.05] text-warning/90',
  note: 'border-muted bg-card/40 text-stat-subtitle',
};

/** Every tunnel path that reaches a service. A node that predates detected
 *  exposure only reports its strongest one. */
type DetectedTunnelPath = Extract<DetectedPath, { kind: 'tunnel' }>;

function isTunnelPath(path: DetectedPath): path is DetectedTunnelPath {
  return path.kind === 'tunnel';
}

function tunnelPathsOf(service: NetworkFactService): ServiceTunnelExposure[] {
  const detected = service.detected;
  if (!detected) return service.tunnel ? [service.tunnel] : [];
  const paths: DetectedPath[] = detected.paths;
  return paths.filter(isTunnelPath)
    .map(path => ({ connector: path.connector, provider: path.provider, scope: path.scope, path: path.path }));
}

/** Every reverse-proxy route the node read for a service. Older nodes report none. */
function proxyPathsOf(service: NetworkFactService): DetectedProxyPath[] {
  const paths: DetectedPath[] = service.detected?.paths ?? [];
  return paths.filter(isProxyPath);
}

/** Pairs every tunnel with a key built from the four facts that identify one
 *  tunnel path (provider, connector, path, scope), so two paths that share a
 *  connector and a path value stay apart. A payload that repeats the whole
 *  identity still gets distinct keys from the occurrence. */
function keyedTunnels(tunnels: ServiceTunnelExposure[]): Array<{ key: string; tunnel: ServiceTunnelExposure }> {
  const seen = new Map<string, number>();
  return tunnels.map(tunnel => {
    const identity = `${tunnel.provider}:${tunnel.connector}:${tunnel.path}:${tunnel.scope}`;
    const occurrence = seen.get(identity) ?? 0;
    seen.set(identity, occurrence + 1);
    return { key: `${identity}#${occurrence}`, tunnel };
  });
}

/** Tunnel facts for one service: the connector it runs, or every tunnel that reaches it.
 *  A public edge reads as a warning; a private overlay stays neutral. */
function TunnelBadges({ connector, tunnels }: { connector?: TunnelConnector; tunnels: ServiceTunnelExposure[] }) {
  if (!connector && tunnels.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {connector && (
        <span className={cn(CHIP_CLASS, 'border-brand/40 bg-brand/[0.08] text-brand')}>
          {tunnelProviderLabel(connector.provider)} connector · {tunnelScopeLabel(connector.scope)}
        </span>
      )}
      {keyedTunnels(tunnels).map(({ key, tunnel }) => (
        <span key={key} className="flex flex-wrap items-center gap-2">
          <span className={cn(CHIP_CLASS, tunnel.scope === 'public-edge'
            ? 'border-warning/40 bg-warning/[0.08] text-warning'
            : 'border-muted bg-card/40 text-foreground/80')}
          >
            via {tunnelProviderLabel(tunnel.provider)} ({tunnel.connector}) · {tunnelScopeLabel(tunnel.scope)}
          </span>
          {isRoutingUnverified(tunnel) && (
            <span className={cn(CHIP_CLASS, 'border-muted bg-card/40 text-stat-subtitle')}>routing unverified</span>
          )}
        </span>
      ))}
    </div>
  );
}

type DetectedProxyPath = Extract<DetectedPath, { kind: 'proxy-route' }>;

function isProxyPath(path: DetectedPath): path is DetectedProxyPath {
  return path.kind === 'proxy-route';
}

/** Path kinds this build renders. A newer node may report another one. */
const KNOWN_PATH_KINDS: ReadonlySet<string> = new Set(['tunnel', 'connector', 'proxy-route', 'host-port', 'host-network']);

/** Path kinds this build does not render, so the unknown stays visible. */
function unknownPathKindsOf(service: NetworkFactService): string[] {
  const paths: DetectedPath[] = service.detected?.paths ?? [];
  return paths
    .map(path => path.kind as string)
    .filter(kind => !KNOWN_PATH_KINDS.has(kind));
}

/** Proxy facts for one service: which proxy's labels declare a route, and the
 *  hosts they name. A route is never claimed as verified or reachable. */
function ProxyRouteBadges({ routes }: { routes: DetectedProxyPath[] }) {
  if (routes.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {routes.map((route, index) => {
        const provider = isProvider(route.provider) ? PROXY_PROVIDER_LABEL[route.provider] : 'Unknown proxy';
        const name = route.name === null ? '' : ` ${route.name}`;
        const named = [...route.hosts, ...route.wildcards];
        return (
          <span
            key={`${route.provider}:${route.name ?? ''}#${index}`}
            className={cn(CHIP_CLASS, 'border-muted bg-card/40 text-foreground/80')}
            data-testid="proxy-route-badge"
          >
            {provider} route{name} → {named.length === 0 ? 'host not readable' : `${named.join(', ')} (unverified)`}
          </span>
        );
      })}
    </div>
  );
}

/** A quiet marker for a path kind a newer node sends and this build cannot read. */
function UnknownPathBadges({ kinds }: { kinds: string[] }) {
  if (kinds.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {kinds.map((kind, index) => (
        <span
          key={`${kind}#${index}`}
          className={cn(CHIP_CLASS, 'border-muted bg-card/40 text-stat-subtitle')}
          data-testid="unknown-path-badge"
        >
          an exposure path this version of Sencho does not recognize
        </span>
      ))}
    </div>
  );
}

const ANSWER_ICON = { warning: Globe, success: Check, neutral: Info } as const;

const RUNTIME_DETAIL = 'A running container may reach more than the file says.';

/** One Answer for the tab. An unreadable intent list is said before any
 *  conflict, since no intent can be judged without it. The runtime marker is
 *  carried in both cases, so a missing runtime is never shown as a clean result. */
function ExposureAnswerBlock({ state, runtimeUnread, refreshing, onRetry }: {
  state: ExposureAnswer | 'intent-unavailable' | null;
  runtimeUnread: boolean;
  refreshing: boolean;
  onRetry: () => void;
}) {
  if (state === null) return null;
  const runtime = runtimeUnread ? { marker: 'runtime not checked', detail: RUNTIME_DETAIL } : { marker: undefined, detail: null };
  if (state === 'intent-unavailable') {
    return (
      <StatusPath
        stages={[]}
        data-testid="networking-answer"
        answer={{
          tone: 'warning',
          icon: ShieldQuestion,
          title: 'intent unavailable',
          line: 'The exposure intent could not be read, so no conflict can be judged.',
          ...runtime,
          action: (
            <Button type="button" size="sm" variant="outline" disabled={refreshing} className="h-7 rounded-lg max-md:h-11" onClick={onRetry}>
              Retry
            </Button>
          ),
        }}
      />
    );
  }
  return (
    <StatusPath
      stages={[]}
      data-testid="networking-answer"
      answer={{ tone: state.tone, icon: ANSWER_ICON[state.tone], title: state.title, line: state.line, ...runtime }}
    />
  );
}

function NetworkingSkeleton() {
  return (
    <div data-testid="networking-skeleton" role="status" className="flex flex-1 min-h-0 flex-col gap-4 px-3 py-3">
      <span className="sr-only">Loading networking</span>
      <Skeleton className="h-14 w-full" />
      <div className="flex flex-col gap-1.5">
        <Skeleton className="h-3 w-24" />
        <Skeleton className="h-28 w-full" />
      </div>
      <div className="flex flex-col gap-1.5">
        <Skeleton className="h-3 w-16" />
        <Skeleton className="h-20 w-full" />
      </div>
    </div>
  );
}

export default function StackNetworkingPanel({ stackName, canEdit, doctorEnabled }: {
  stackName: string;
  canEdit: boolean;
  doctorEnabled: boolean;
}) {
  const { activeNode } = useNodes();
  const nodeId = activeNode?.id;
  const [facts, setFacts] = useState<StackNetworkFacts | null>(null);
  const [intents, setIntents] = useState<IntentEntry[]>([]);
  const [intentsUnavailable, setIntentsUnavailable] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [showCreateNetwork, setShowCreateNetwork] = useState(false);

  // Which stack on which node the panel is showing. A load or a write that
  // resolves after a switch belongs to the previous view and is dropped; a
  // refresh of the same view keeps its result.
  const viewKey = `${nodeId ?? ''}::${stackName}`;
  const viewKeyRef = useRef(viewKey);
  useEffect(() => {
    viewKeyRef.current = viewKey;
    setFacts(null);
    setIntents([]);
    setIntentsUnavailable(false);
    setLoadError(false);
  }, [viewKey]);

  useEffect(() => {
    let cancelled = false;
    const requestedKey = viewKey;
    const run = async () => {
      setLoadError(false);
      setRefreshing(true);
      try {
        const [factsRes, exposureRes] = await Promise.all([
          apiFetch(`/stacks/${stackName}/networking`),
          apiFetch(`/stacks/${stackName}/exposure`),
        ]);
        if (cancelled || viewKeyRef.current !== requestedKey) return;
        if (!factsRes.ok) {
          setLoadError(true);
          toast.error('Failed to load the networking view.');
          return;
        }
        setFacts((await factsRes.json()) as StackNetworkFacts);
        // The exposure overlay is secondary: a bad exposure body must not tear
        // down a working facts view, so its parse is tolerated on its own. An
        // unreadable intent list is said out loud, never shown as "unset".
        if (exposureRes.ok) {
          try {
            setIntents(asIntents(await exposureRes.json()) ?? []);
            setIntentsUnavailable(false);
          } catch {
            setIntents([]);
            setIntentsUnavailable(true);
          }
        } else {
          setIntents([]);
          setIntentsUnavailable(true);
        }
      } catch {
        if (!cancelled && viewKeyRef.current === requestedKey) {
          setLoadError(true);
          toast.error('Failed to load the networking view.');
        }
      } finally {
        if (!cancelled) setRefreshing(false);
      }
    };
    void run();
    return () => { cancelled = true; };
  }, [stackName, nodeId, reloadKey, viewKey]);

  const { showBusy: showSkeleton } = useVisualBusy(!facts && !loadError);
  const stackIntent = intents.find(i => i.service === '')?.intent ?? null;
  const intentFor = (service: string): ExposureIntent | null => intents.find(i => i.service === service)?.intent ?? null;

  const saveIntent = useCallback(async (service: string, intent: ExposureIntent | null) => {
    const requestedKey = `${nodeId ?? ''}::${stackName}`;
    const next = await saveExposureIntent(stackName, service, intent, nodeId);
    if (next !== null && viewKeyRef.current === requestedKey) {
      setIntents(next);
      setIntentsUnavailable(false);
    }
  }, [stackName, nodeId]);

  if (loadError) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto px-3 py-3">
        <StatusPath
          stages={[]}
          answer={{
            tone: 'destructive',
            icon: Network,
            title: 'could not load',
            line: 'Could not load the networking view.',
            action: (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="networking-retry-btn"
                disabled={refreshing}
                className="h-7 rounded-lg max-md:h-11"
                onClick={() => setReloadKey(k => k + 1)}
              >
                Retry
              </Button>
            ),
          }}
        />
      </div>
    );
  }
  if (!facts) {
    return showSkeleton ? <NetworkingSkeleton /> : <div className="flex-1 min-h-0" />;
  }
  if (!facts.renderable) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto px-3 py-3">
        <StatusPath
          stages={[]}
          answer={{
            tone: 'destructive',
            icon: Network,
            title: 'cannot render',
            line: facts.renderError ?? 'Sencho could not render the effective Compose model.',
          }}
        />
      </div>
    );
  }

  const answerInputs = facts.services.map(svc => ({
    detected: svc.detected,
    effectiveIntent: intentFor(svc.name) ?? stackIntent,
  }));
  // Unread-runtime services are counted by the Answer, so when not every service is unread each row must say so.
  const nameUnreadRuntime = runtimeUncheckedMixed(answerInputs);
  const drift = facts.drift;
  const hasDrift = drift.runtimeOnlyAttachments.length > 0 || drift.foreignNetworkAttachments.length > 0
    || drift.declaredButUnused.length > 0 || drift.missingFromRuntime.length > 0;

  return (
    <div data-testid="networking-panel" className="flex-1 min-h-0 overflow-y-auto px-3 py-3 flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <span className={LABEL_CLASS}>networking</span>
        <div className="flex items-center gap-3">
          {canEdit && (
            <button type="button" onClick={() => setShowCreateNetwork(true)} className={ACTION_CLASS}>
              <Plus className="h-3 w-3" strokeWidth={1.5} /> create network
            </button>
          )}
          <IconBusyButton
            variant="ghost"
            icon={RefreshCw}
            label="refresh"
            pending={refreshing}
            onClick={() => setReloadKey(k => k + 1)}
            className={ACTION_BUTTON_CLASS}
          />
        </div>
      </div>

      <ExposureAnswerBlock
        state={intentsUnavailable ? 'intent-unavailable' : exposureAnswer(answerInputs)}
        runtimeUnread={runtimeUnchecked(answerInputs)}
        refreshing={refreshing}
        onRetry={() => setReloadKey(k => k + 1)}
      />

      <CreateNetworkDialog
        open={showCreateNetwork}
        onOpenChange={setShowCreateNetwork}
        onCreated={() => setReloadKey(k => k + 1)}
      />

      {/* Exposure intent */}
      <section className="flex flex-col gap-2">
        <div className={LABEL_CLASS}>exposure intent</div>
        <div className={cn(CARD_CLASS, 'border-muted bg-card/40 flex flex-col gap-2')}>
          <div className="flex flex-col gap-1">
            <span className="font-mono text-[11px] text-foreground/80">stack</span>
            <ExposureIntentPicker
              value={stackIntent}
              canEdit={canEdit}
              autoLabel={!intentsUnavailable && facts.services.some(s => s.detected) ? 'auto (detected)' : undefined}
              onChange={intent => saveIntent('', intent)}
            />
          </div>
          {facts.services.map(svc => {
            const detected = svc.detected;
            const effectiveIntent = intentFor(svc.name) ?? stackIntent;
            const chip = !intentsUnavailable && detected && effectiveIntent ? conflictChip(detected, effectiveIntent) : null;
            const offerAdoption = !intentsUnavailable && effectiveIntent === null && canEdit && detected?.suggestedIntent === 'same-node';
            return (
              <div key={svc.name} data-testid={`service-intent-${svc.name}`} className="flex flex-col gap-1 border-t border-muted pt-2">
                <span className="font-mono text-[11px] text-foreground/80">{svc.name}</span>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[10px] text-stat-subtitle">
                    {detected ? `detected: ${detected.answer}` : 'detected exposure is not reported by this node'}
                  </span>
                  {chip && <span className={cn(CHIP_CLASS, CHIP_TONE[chip.level])}>{chip.text}</span>}
                  {offerAdoption && (
                    <button type="button" onClick={() => saveIntent(svc.name, 'same-node')} className={ACTION_CLASS}>
                      <ArrowRight className="h-3 w-3" strokeWidth={1.5} /> use same-node
                    </button>
                  )}
                </div>
                <ExposureIntentPicker
                  value={intentFor(svc.name)}
                  inherited={stackIntent}
                  autoLabel={!intentsUnavailable && detected ? 'auto (detected)' : undefined}
                  canEdit={canEdit}
                  onChange={intent => saveIntent(svc.name, intent)}
                />
              </div>
            );
          })}
        </div>
      </section>

      {/* Networks */}
      <section className="flex flex-col gap-2">
        <div className={LABEL_CLASS}>networks</div>
        <div className="rounded-lg border border-muted bg-card/40">
          {facts.networks.length === 0 && <div className="px-3 py-2 font-mono text-[11px] text-stat-subtitle">default network only</div>}
          {facts.networks.map(net => (
            <div key={net.key} className="flex flex-wrap items-center gap-2 border-t border-muted px-3 py-2 first:border-t-0">
              <span className="font-mono text-[12px] text-foreground/90">{net.name}</span>
              {net.key !== net.name && <span className="font-mono text-[10px] text-stat-subtitle">({net.key})</span>}
              {net.external && <span className="rounded border border-info/40 bg-info/[0.06] px-1 py-0.5 font-mono text-[10px] text-info">external</span>}
              {net.internal && <span className="rounded border border-muted px-1 py-0.5 font-mono text-[10px] text-stat-subtitle"><Lock className="inline h-2.5 w-2.5" /> internal</span>}
              {net.createdByStack && <span className="rounded border border-muted px-1 py-0.5 font-mono text-[10px] text-stat-subtitle">created by stack</span>}
            </div>
          ))}
        </div>
      </section>

      {/* Services */}
      <section className="flex flex-col gap-2">
        <div className={LABEL_CLASS}>services</div>
        <div className="flex flex-col gap-2">
          {facts.services.map(svc => {
            const proof = svc.detected
              ? proofLine(svc.detected, { includeRuntimeNote: nameUnreadRuntime })
              : answerInputs.some(input => input.detected) ? 'exposure not reported for this service.' : null;
            return (
              <div key={svc.name} data-testid={`networking-service-${svc.name}`} className={cn(CARD_CLASS, 'border-muted bg-card/40 flex flex-col gap-1.5')}>
              <div className="flex items-center gap-2">
                <span className="font-mono text-[12px] text-foreground/90">{svc.name}</span>
                {svc.networkMode && <span className="rounded border border-warning/40 bg-warning/[0.08] px-1 py-0.5 font-mono text-[10px] text-warning">network_mode: {svc.networkMode}</span>}
              </div>
              {svc.networks.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {svc.networks.map(n => (
                    <span key={n.key} className="font-mono text-[11px] text-foreground/80">
                      {n.key}{n.aliases.length > 0 && <span className="text-stat-subtitle"> ({n.aliases.join(', ')})</span>}
                    </span>
                  ))}
                </div>
              )}
              <TunnelBadges connector={facts.tunnels?.find(c => c.service === svc.name)} tunnels={tunnelPathsOf(svc)} />
              <ProxyRouteBadges routes={proxyPathsOf(svc)} />
              {svc.outsideLabelFiles && svc.outsideLabelFiles.length > 0 && (
                <div className="text-xs text-stat-subtitle break-words">{outsideLabelFilesCopy(svc.outsideLabelFiles)}</div>
              )}
              <UnknownPathBadges kinds={unknownPathKindsOf(svc)} />
              {svc.networkMode === 'host' && (
                // Host networking publishes every container port on the host, so
                // the service is host-exposed even with no published-port rows.
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[11px] text-foreground/80">all container ports</span>
                  <span className="rounded border border-warning/40 bg-warning/[0.08] px-1 py-0.5 font-mono text-[10px] text-warning">host-exposed</span>
                </div>
              )}
              {svc.publishedPorts.length > 0 && (
                <div className="flex flex-col gap-1">
                  {svc.publishedPorts.map((p, i) => (
                    <div key={i} className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[11px] text-foreground/80">{portLabel(p)}</span>
                      <BindingBadge port={p} />
                    </div>
                  ))}
                </div>
              )}
              {svc.extraHosts.length > 0 && (
                <div className="font-mono text-[10px] text-stat-subtitle">extra_hosts: {svc.extraHosts.join(', ')}</div>
              )}
              {proof && (
                <div className="font-mono text-[10px] leading-relaxed text-stat-subtitle/80">{proof}</div>
              )}
            </div>
            );
          })}
        </div>
      </section>

      {/* Runtime drift */}
      <section className="flex flex-col gap-2">
        <div className={LABEL_CLASS}>runtime drift</div>
        {facts.runtime === 'unavailable' ? (
          <div className={cn(CARD_CLASS, 'border-muted bg-card/40 flex items-center gap-2 text-stat-subtitle')}>
            <ShieldQuestion className="h-4 w-4" strokeWidth={1.5} />
            <span className="font-mono text-[11px]">runtime unavailable, showing the declared model only</span>
          </div>
        ) : !hasDrift ? (
          <div className={cn(CARD_CLASS, 'border-muted bg-card/40 flex items-center gap-2 text-stat-subtitle')}>
            <Globe className="h-4 w-4" strokeWidth={1.5} />
            <span className="font-mono text-[11px] uppercase tracking-wide">runtime matches compose</span>
          </div>
        ) : (
          <div className="rounded-lg border border-muted bg-card/40 flex flex-col">
            {drift.runtimeOnlyAttachments.map((d, i) => (
              <div key={`ro-${i}`} className="border-t border-muted px-3 py-2 first:border-t-0 text-[12px] text-foreground/80">
                <span className="rounded bg-brand/15 px-1.5 py-0.5 font-mono text-[11px] text-brand">{d.service ?? d.container}</span> attached to undeclared network <span className="font-mono">{d.network}</span>
              </div>
            ))}
            {drift.foreignNetworkAttachments.map((d, i) => (
              <div key={`fn-${i}`} className="border-t border-muted px-3 py-2 first:border-t-0 text-[12px] text-foreground/80">
                <span className="font-mono">{d.container}</span> attached to a network owned by another stack: <span className="font-mono">{d.network}</span>
              </div>
            ))}
            {drift.declaredButUnused.length > 0 && (
              <div className="border-t border-muted px-3 py-2 first:border-t-0 text-[12px] text-foreground/80">declared but unused by any running service: <span className="font-mono">{drift.declaredButUnused.join(', ')}</span></div>
            )}
            {drift.missingFromRuntime.length > 0 && (
              <div className="border-t border-muted px-3 py-2 first:border-t-0 text-[12px] text-foreground/80">declared but missing from the runtime: <span className="font-mono">{drift.missingFromRuntime.join(', ')}</span></div>
            )}
          </div>
        )}
      </section>

      {doctorEnabled && (
        <div className="flex items-center gap-1 font-mono text-[10px] text-stat-subtitle">
          <ArrowRight className="h-3 w-3" strokeWidth={1.5} /> deploy and security findings are in the Doctor tab
        </div>
      )}
      <button
        type="button"
        onClick={() => {
          window.dispatchEvent(new CustomEvent<SenchoNavigateDetail>(SENCHO_NAVIGATE_EVENT, {
            detail: { view: 'networking' },
          }));
        }}
        className={hitTarget('grow', 'flex items-center gap-1 font-mono text-[10px] text-stat-subtitle hover:text-stat-value transition-colors')}
      >
        <ArrowRight className="h-3 w-3" strokeWidth={1.5} /> view node networking
      </button>
    </div>
  );
}
