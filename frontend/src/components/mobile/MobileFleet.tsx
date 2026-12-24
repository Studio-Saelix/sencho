import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, FlaskConical } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { useAuth } from '@/context/AuthContext';
import { useNodes } from '@/context/NodeContext';
import { cordonNode, uncordonNode } from '@/lib/nodesApi';
import { toast } from '@/components/ui/toast-store';
import { ConfirmModal } from '@/components/ui/modal';
import { Skeleton } from '@/components/ui/skeleton';
import { useVisualBusy } from '@/hooks/useVisualBusy';
import { BusyButton } from '@/components/ui/busy-button';
import { cn, formatBytes } from '@/lib/utils';
import { fleetSecondsToMs, getNodeCpuUsage, getNodeMemUsage, getNodeMemUsed, getNodeMemTotal, getNodeDisk, isCritical } from '@/components/FleetView/nodeUtils';
import { ShowUsageLink } from '@/components/ui/show-usage-link';
import { NodeDetailsSheet } from '@/components/FleetView/NodeDetailsSheet';
import { RemoteAdministrationSheet } from '@/components/FleetView/RemoteAdministrationSheet';
import { NodeDiagnosticsSheet } from '@/components/FleetView/NodeDiagnosticsSheet';
import { LocalUpdateConfirmDialog } from '@/components/FleetView/LocalUpdateConfirmDialog';
import { ReconnectingOverlay } from '@/components/FleetView/ReconnectingOverlay';
import { useFleetUpdateStatus } from '@/components/FleetView/hooks/useFleetUpdateStatus';
import { usePilotAttention } from '@/components/FleetView/hooks/usePilotAttention';
import { pilotConnectKey, trustReadKey } from '@/components/FleetView/pilotAttention';
import { PilotAttentionLine } from '@/components/FleetView/PilotAttentionLine';
import { PilotReenrollmentSheet } from '@/components/FleetView/PilotReenrollmentSheet';
import type { FleetNode, NodeUpdateStatus } from '@/components/FleetView/types';
import { NodeConnectionPin } from '@/components/FleetView/NodeConnectionPin';
import { OperatorTrustIndicator } from '@/components/FleetView/OperatorTrustIndicator';
import { nodeConnection } from '@/components/FleetView/nodeConnection';
import { NodeReadinessBadge } from '@/components/nodes/NodeReadinessBadge';
import { useExperimental } from '@/hooks/useExperimental';
import type { Node } from '@/context/NodeContext';
import { Bar, BackChip, Kicker, Masthead, MBtn, SectionHead, StateDot, StatePill } from './mobile-ui';
import type { Tone as UiTone } from './mobile-ui';
import { hitTarget } from '@/lib/hit-target';

interface MobileFleetProps {
  headerActions: ReactNode;
  /** Switch the active node and drop to its stack list. */
  onInspectNode: (nodeId: number) => void;
  /** Switch the active node and open a specific stack on it. */
  onInspectStack: (nodeId: number, stackName: string) => void;
}

// Node health is a strict subset of the primitive tones (never brand-colored).
// Deriving it keeps the subset compiler-enforced if mobile-ui's tones change.
type Tone = Exclude<UiTone, 'brand'>;

function nodeTone(node: FleetNode): Tone {
  if (node.status !== 'online') return 'destructive';
  if (isCritical(node)) return 'warning';
  return 'success';
}

function formatAgo(ms: number): string {
  const c = Math.max(0, ms);
  if (c < 60_000) return `${Math.round(c / 1000)}s`;
  if (c < 3_600_000) return `${Math.round(c / 60_000)}m`;
  return `${Math.round(c / 3_600_000)}h`;
}

// Fetch + poll the fleet overview (same endpoint the desktop fleet uses).
function useMobileFleet() {
  const [nodes, setNodes] = useState<FleetNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const fetchOverview = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await apiFetch('/fleet/overview', { localOnly: true, signal: controller.signal });
      if (res.ok) {
        setNodes(await res.json() as FleetNode[]);
        setLastSyncAt(Date.now());
      } else {
        // Leave the stale data and let the masthead "last sync" age visibly
        // rather than toast on every failed background poll, but log so a
        // wedged poll is traceable.
        console.error('Fleet overview poll failed:', res.status);
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      console.error('Failed to fetch fleet overview:', error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // fetchOverview sets state only after an await, in a later tick, so it does
    // not cause the synchronous cascading render this rule guards against; the
    // rule can't follow the call through the async boundary and flags it here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchOverview();
    const id = setInterval(() => void fetchOverview(), 30_000);
    return () => {
      clearInterval(id);
      abortRef.current?.abort();
    };
  }, [fetchOverview]);

  return { nodes, loading, lastSyncAt, refetch: fetchOverview };
}

// One labeled metric cell in the masthead band / node card.
function StatCell({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 flex-1 px-3 py-2.5 text-center">
      <div className="font-mono tabular-nums text-[17px] leading-none text-stat-value truncate">{value}</div>
      <div className="mt-1"><Kicker>{label}</Kicker></div>
    </div>
  );
}

type NodeException = 'offline' | 'critical' | 'cordoned';

// Exception-only status: offline or critical (never both), plus cordoned on top.
// A healthy, uncordoned node returns [] and shows no state word.
function nodeExceptions(node: FleetNode): NodeException[] {
  const exceptions: NodeException[] = [];
  if (node.status !== 'online') exceptions.push('offline');
  else if (isCritical(node)) exceptions.push('critical');
  if (node.cordoned) exceptions.push('cordoned');
  return exceptions;
}

function NodeCard({ node, mode, readiness, isActive, isDevImage, onOpen, trustIndicator }: { node: FleetNode; mode: string | undefined; readiness: Node['readiness']; isActive: boolean; isDevImage: boolean; onOpen: () => void; trustIndicator?: ReactNode }) {
  const tone = nodeTone(node);
  const cardOnline = node.status === 'online';
  const cardCpu = cardOnline ? getNodeCpuUsage(node) : null;
  const cardMem = cardOnline ? getNodeMemUsage(node) : null;
  const local = node.type === 'local';
  const exceptions = nodeExceptions(node);
  return (
    <div
      className={`relative w-full overflow-hidden rounded-[12px] border border-card-border border-t-card-border-top bg-card text-left shadow-card-bevel ${node.status === 'online' ? '' : 'opacity-60'}`}
    >
      {local ? <span aria-hidden className="absolute inset-y-0 left-0 w-[2px] bg-brand" /> : null}
      <button type="button" onClick={onOpen} className={hitTarget('grow', 'block w-full text-left')}>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 px-[13px] pb-2.5 pt-3">
        {/* The dot and the name are one non-wrapping unit, so a name that fills
            the row ellipsizes beside its dot instead of pushing the dot onto a
            line of its own above the name. The name keeps its content width
            until the unit alone is wider than the row, then it shrinks. */}
        <span className="flex min-w-0 items-center gap-x-2.5">
          {tone === 'success' ? (
            // An online node that is not critical has no offline or critical word, so the dot
            // carries "Online" for assistive tech (a cordoned word, if any, is announced beside it).
            <span role="img" aria-label="Online" className="inline-flex shrink-0">
              <StateDot tone={tone} size={7} glow />
            </span>
          ) : (
            <StateDot tone={tone} size={7} glow />
          )}
          <span className="min-w-0 truncate font-mono text-[14px] text-stat-value">{node.name}</span>
        </span>
        {/* Everything that qualifies the name is one block: when the row is crowded
            the block wraps below the name as a unit, so the qualifiers never squeeze
            a name that would otherwise fit and the pin never strands itself on a line
            of its own. */}
        <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5">
          {isActive && !local ? (
            <span className="shrink-0 rounded-[5px] bg-brand/[0.09] px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.14em] text-brand">
              active
            </span>
          ) : null}
          {isDevImage ? (
            <span className="flex shrink-0 items-center gap-1 rounded-[5px] bg-warning/[0.12] px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.14em] text-warning">
              <FlaskConical className="h-2.5 w-2.5" strokeWidth={1.5} /> integration
            </span>
          ) : null}
          {exceptions.length > 0 ? (
            <Kicker className={cn('shrink-0 whitespace-nowrap', tone === 'destructive' ? 'text-destructive' : 'text-warning')}>
              {exceptions.join(' · ')}
            </Kicker>
          ) : null}
          <NodeReadinessBadge readiness={readiness} className="shrink-0" />
          <NodeConnectionPin type={node.type} mode={mode} className="shrink-0" />
        </span>
        </div>
      </button>
      {trustIndicator ? (
        <div className="flex flex-wrap gap-1.5 px-[13px] pb-2.5" data-testid="mobile-trust-chip">{trustIndicator}</div>
      ) : null}
      <button type="button" onClick={onOpen} className={hitTarget('grow', 'block w-full text-left')}>
        <div className="flex items-stretch divide-x divide-hairline border-t border-hairline">
          <StatCell label="stacks" value={`${node.stacks?.length ?? 0}`} />
          <StatCell label="cpu" value={cardCpu !== null ? `${cardCpu.toFixed(0)}%` : '--'} />
          <StatCell label="mem" value={cardMem !== null ? `${cardMem.toFixed(0)}%` : '--'} />
        </div>
      </button>
    </div>
  );
}

// Sibling to NodeCard's outer <button>, never nested inside it (a nested
// <button> is invalid HTML and breaks touch semantics). Only ever rendered
// for an online, admin, dev-build-available node with no update in flight
// (same conditions as the desktop Fleet card).
function DevBuildUpdateAction({ nodeId, onUpdate, updating }: { nodeId: number; onUpdate: (nodeId: number) => void; updating: boolean }) {
  return (
    <BusyButton
      pending={updating}
      busyLabel="Triggering..."
      onClick={() => onUpdate(nodeId)}
      // ghost has no background/shadow of its own, so the brand classes below
      // are the only visual styling; the hover: overrides null out ghost's hover tint.
      variant="ghost"
      className="min-h-11 w-full rounded-[12px] bg-brand font-mono text-[12px] uppercase tracking-[0.14em] text-brand-foreground hover:bg-brand hover:text-brand-foreground disabled:opacity-60"
    >
      <FlaskConical strokeWidth={1.5} /> Update dev build
    </BusyButton>
  );
}

// One labeled resource bar in the node detail. A null percent is an unknown
// reading (a nested host with no cgroup mount): no bar and no threshold tone.
function ResourceRow({ label, pct, detail }: { label: string; pct: number | null; detail: string }) {
  return (
    <div className="py-2">
      <div className="flex items-baseline justify-between">
        <Kicker>{label}</Kicker>
        <span className="font-mono tabular-nums text-[12px] text-stat-subtitle">{detail}</span>
      </div>
      {pct !== null ? <Bar pct={pct} /> : <div className="mt-1.5"><ShowUsageLink /></div>}
    </div>
  );
}

function NodeDetail({
  node,
  now,
  onBack,
  onInspectNode,
  onInspectStack,
  onCordonChange,
  onTrustChange,
  onUpdateNode,
}: {
  node: FleetNode;
  now: number;
  onBack: () => void;
  onInspectNode: (nodeId: number) => void;
  onInspectStack: (nodeId: number, stackName: string) => void;
  onCordonChange: () => void;
  /** A pin was installed or verified while this node's panel was open. */
  onTrustChange?: () => void;
  /** Start the fleet update for this node, offered only when it has one available. */
  onUpdateNode?: () => void;
}) {
  const { can, isAdmin } = useAuth();
  const { nodes: registryNodes, nodeMeta, refreshNodeMeta } = useNodes();
  const registryNode = registryNodes.find(n => n.id === node.id) ?? null;
  const canCordon = can('node:manage', 'node', String(node.id));
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [remoteAdminOpen, setRemoteAdminOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);

  const tone = nodeTone(node);
  const online = node.status === 'online';
  const lastSeen = node.last_successful_contact ?? node.pilot_last_seen ?? null;
  const stacks = node.stacks ?? [];
  const cpuUsage = getNodeCpuUsage(node);
  const cpuDetail = cpuUsage !== null ? `${cpuUsage.toFixed(0)}%` : '--';
  const memUsed = getNodeMemUsed(node);
  const memTotal = getNodeMemTotal(node);
  const memDetail = memUsed !== null && memTotal !== null
    ? `${formatBytes(memUsed, 1)} / ${formatBytes(memTotal, 1)}`
    : memTotal !== null ? `${formatBytes(memTotal, 1)} total` : '--';

  const handleCordon = async () => {
    setSubmitting(true);
    try {
      if (node.cordoned) {
        await uncordonNode(node.id);
        toast.success(`Uncordoned ${node.name}`);
      } else {
        await cordonNode(node.id, null);
        toast.success(`Cordoned ${node.name}`);
      }
      setConfirmOpen(false);
      onCordonChange();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to update cordon state');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="px-2 pt-1">
        <BackChip label="Fleet" onClick={onBack} />
      </div>
      <div className="relative border-b border-hairline px-4 pb-[15px] pt-1">
        <span aria-hidden className={`absolute left-0 top-1 bottom-[15px] w-[3px] ${tone === 'destructive' ? 'bg-destructive' : tone === 'warning' ? 'bg-warning' : 'bg-brand'}`} />
        <div className="mb-1"><Kicker>{`fleet › node › ${node.name}`}</Kicker></div>
        <div className="flex items-center gap-2.5">
          <span className="min-w-0 truncate font-heading text-[30px] leading-[34px] text-stat-value">{node.name}</span>
          <StatePill tone={tone} live={!online}>{node.cordoned ? 'cordoned' : online ? (isCritical(node) ? 'degraded' : 'online') : 'offline'}</StatePill>
        </div>
        <div className="mt-[7px] font-mono text-[12px] text-stat-subtitle">
          {`${nodeConnection(node.type, registryNode?.mode ?? node.mode)} · ${stacks.length} stacks${lastSeen ? ` · last seen ${formatAgo(now - fleetSecondsToMs(lastSeen))}` : ''}`}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden p-[14px]">
        <div className="flex gap-2">
          <MBtn kind="primary" full onClick={() => onInspectNode(node.id)}>Inspect</MBtn>
          <MBtn kind="outline" full onClick={() => setDetailsOpen(true)}>Details</MBtn>
          {canCordon ? (
            <MBtn kind="outline" full onClick={() => setConfirmOpen(true)}>
              {node.cordoned ? 'Uncordon' : 'Drain'}
            </MBtn>
          ) : null}
        </div>

        {online && node.systemStats ? (
          <div className="mt-[14px]">
            <SectionHead right="cpu · mem · disk">resources</SectionHead>
            <ResourceRow label="cpu" pct={cpuUsage} detail={cpuDetail} />
            <ResourceRow
              label="mem"
              pct={getNodeMemUsage(node)}
              detail={memDetail}
            />
            {node.systemStats.disk ? (
              <ResourceRow
                label="disk"
                pct={getNodeDisk(node)}
                detail={`${formatBytes(node.systemStats.disk.used, 1)} / ${formatBytes(node.systemStats.disk.total, 1)}`}
              />
            ) : null}
          </div>
        ) : null}

        <div className="mt-[14px]">
          <SectionHead right={`${stacks.length}`}>stacks on node</SectionHead>
          {stacks.length === 0 ? (
            <p className="px-1 py-3 font-mono text-[12px] text-stat-subtitle">{online ? 'No stacks on this node.' : 'Node unreachable.'}</p>
          ) : (
            <div className="flex flex-col">
              {stacks.map(stack => (
                <button
                  key={stack}
                  type="button"
                  onClick={() => onInspectStack(node.id, stack)}
                  className="flex min-h-11 items-center gap-2 border-b border-hairline py-2 text-left last:border-b-0"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-stat-value">{stack.replace(/\.(ya?ml)$/, '')}</span>
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-stat-icon" strokeWidth={1.6} />
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="border-t border-hairline bg-band px-4 py-2.5">
        <Kicker>{`${lastSeen ? `last seen ${formatAgo(now - fleetSecondsToMs(lastSeen))} ago · ` : ''}auto-refreshes every 30s`}</Kicker>
      </div>

      <ConfirmModal
        open={confirmOpen}
        onOpenChange={(open) => { if (!submitting) setConfirmOpen(open); }}
        kicker="Federation"
        title={node.cordoned ? `Uncordon ${node.name}` : `Cordon ${node.name}`}
        description={node.cordoned
          ? 'Re-enable this node for new blueprint placements. Existing deployments are unchanged.'
          : 'Mark this node as unschedulable. New blueprint deployments will skip it. Existing deployments remain in place.'}
        confirmLabel={node.cordoned ? 'Uncordon node' : 'Cordon node'}
        confirming={submitting}
        onConfirm={handleCordon}
      />

      <NodeDetailsSheet
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        node={node}
        registryNode={registryNode}
        canManageNode={canCordon}
        onOpenRemoteAdministration={() => {
          setDetailsOpen(false);
          setRemoteAdminOpen(true);
        }}
        onOpenNodeDiagnostics={() => {
          setDetailsOpen(false);
          setDiagnosticsOpen(true);
        }}
      />

      <NodeDiagnosticsSheet
        open={diagnosticsOpen}
        onOpenChange={setDiagnosticsOpen}
        node={node}
        isAdmin={isAdmin}
        version={registryNode?.pilot_agent_version ?? null}
        capabilities={nodeMeta.get(node.id)?.capabilities ?? null}
        onRetryCapabilities={() => { void refreshNodeMeta(node.id, true); }}
      />

      <RemoteAdministrationSheet
        open={remoteAdminOpen}
        onOpenChange={(open) => {
          setRemoteAdminOpen(open);
          if (!open) onTrustChange?.();
        }}
        node={node}
        canManage={canCordon}
        version={registryNode?.pilot_agent_version ?? null}
        capabilities={nodeMeta?.get(node.id)?.capabilities ?? null}
        onRefreshCapabilities={() => { void refreshNodeMeta(node.id, true); }}
        onUpdateNode={onUpdateNode}
      />
    </div>
  );
}

export function MobileFleet({ headerActions, onInspectNode, onInspectStack }: MobileFleetProps) {
  const { nodes, loading, lastSyncAt, refetch } = useMobileFleet();
  const { showBusy: showNodeSkeletons } = useVisualBusy(loading && nodes.length === 0);
  const { activeNode, nodes: registryNodes, nodeMeta, refreshNodeMeta } = useNodes();
  const { isAdmin, can } = useAuth();
  const { experimental, experimentalReady } = useExperimental();
  // Bootstrap is experimental: the desktop entry and this pointer share the gate.
  const showBootstrapHint = experimentalReady && experimental;
  const updateStatus = useFleetUpdateStatus();
  const pilotAttention = usePilotAttention(isAdmin, pilotConnectKey(nodes));
  const [trustRefreshKey, setTrustRefreshKey] = useState(0);
  // Everything this view shows about Pilot trust, after something may have changed it.
  const refreshPilotTrust = () => {
    setTrustRefreshKey((key) => key + 1);
    void pilotAttention.refresh();
  };
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [pilotReenrollmentOpen, setPilotReenrollmentOpen] = useState(false);
  const [pilotReenrollmentScope, setPilotReenrollmentScope] = useState<number[] | null>(null);
  const [remoteAdmin, setRemoteAdmin] = useState<{ nodeId: number; focusPin: boolean } | null>(null);
  const remoteAdminNodeId = remoteAdmin?.nodeId ?? null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    // Mirrors useMobileFleet's own polling style above; mobile has no
    // reapply trigger, so only the update-trigger/dev-build path needs
    // this data.
    void updateStatus.fetchUpdateStatus();
    const id = setInterval(() => void updateStatus.fetchUpdateStatus(), 30_000);
    return () => clearInterval(id);
    // Depend on the memoized fetchUpdateStatus callback alone, not the whole
    // updateStatus object (a new reference every render): per this repo's
    // React dependency-trap rule, adding the object would re-run this effect
    // on every render and thrash the interval.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updateStatus.fetchUpdateStatus]);

  const updateStatusByNodeId = new Map<number, NodeUpdateStatus>(
    updateStatus.updateStatuses.map(s => [s.nodeId, s]),
  );

  const confirmStatus = updateStatus.localUpdateConfirm !== null
    ? updateStatusByNodeId.get(updateStatus.localUpdateConfirm)
    : undefined;

  const overlays = (
    <>
      {updateStatus.reconnecting && (
        <ReconnectingOverlay
          preUpdateStartedAt={updateStatus.preUpdateStartedAt}
          mode={updateStatus.reconnectMode}
        />
      )}
      <LocalUpdateConfirmDialog
        open={updateStatus.localUpdateConfirm !== null}
        nodeId={updateStatus.localUpdateConfirm}
        nodeName={confirmStatus?.name ?? null}
        nodeType={confirmStatus?.type ?? 'local'}
        onOpenChange={(open) => { if (!open) updateStatus.setLocalUpdateConfirm(null); }}
        onConfirm={updateStatus.confirmLocalUpdate}
        imagePinKind={confirmStatus?.imagePinKind}
        composeImageRef={confirmStatus?.composeImageRef}
        targetImageRef={confirmStatus?.targetImageRef}
        targetVersion={confirmStatus?.latestVersion}
        isDevImage={confirmStatus?.isDevImage}
      />
      <PilotReenrollmentSheet
        open={pilotReenrollmentOpen}
        onOpenChange={(open) => {
          setPilotReenrollmentOpen(open);
          if (!open) refreshPilotTrust();
        }}
        scopeNodeIds={pilotReenrollmentScope}
      />
    </>
  );

  const selected = selectedId !== null ? nodes.find(n => n.id === selectedId) ?? null : null;
  if (selected) {
    return (
      <>
        <NodeDetail
          node={selected}
          now={now}
          onBack={() => {
            setSelectedId(null);
            void pilotAttention.refresh();
          }}
          onInspectNode={onInspectNode}
          onInspectStack={onInspectStack}
          onCordonChange={() => void refetch()}
          onTrustChange={() => void pilotAttention.refresh()}
          onUpdateNode={isAdmin
            && updateStatusByNodeId.get(selected.id)?.updateAvailable
            && !updateStatusByNodeId.get(selected.id)?.updateStatus
            ? () => updateStatus.triggerNodeUpdate(selected.id)
            : undefined}
        />
        {overlays}
      </>
    );
  }

  const onlineNodes = nodes.filter(n => n.status === 'online');
  const criticalCount = onlineNodes.filter(isCritical).length;
  const offlineCount = nodes.length - onlineNodes.length;
  const level = criticalCount > 0 ? 'critical' : offlineCount > 0 ? 'degraded' : 'healthy';
  const label = level === 'critical' ? 'Critical' : level === 'degraded' ? 'Degraded' : 'Healthy';
  const tone: Tone = level === 'critical' ? 'destructive' : level === 'degraded' ? 'warning' : 'success';

  const totalStacks = nodes.reduce((sum, n) => sum + (n.stacks?.length ?? 0), 0);
  const running = nodes.reduce((sum, n) => sum + (n.stats?.active ?? 0), 0);
  // A node whose usage is unknown is left out of both the numerator and the
  // denominator: counting it as 0% would report a fleet load nobody measured.
  const cpuReadings = onlineNodes.map(getNodeCpuUsage).filter((v): v is number => v !== null);
  const avgCpu = cpuReadings.length > 0 ? cpuReadings.reduce((s, v) => s + v, 0) / cpuReadings.length : null;
  // Used and total come from the same nodes: dividing measured bytes by a
  // total that includes an unmeasured node would understate the fleet percent.
  const memReadings = onlineNodes
    .map((n) => ({ used: getNodeMemUsed(n), total: getNodeMemTotal(n) }))
    .filter((r): r is { used: number; total: number } => r.used !== null && r.total !== null);
  const memUsed = memReadings.reduce((s, r) => s + r.used, 0);
  const memTotal = memReadings.reduce((s, r) => s + r.total, 0);
  const memPct = memTotal > 0 ? (memUsed / memTotal) * 100 : null;
  const syncLabel = lastSyncAt ? `last sync ${formatAgo(now - lastSyncAt)}` : 'connecting…';

  return (
    <>
      <div className="flex h-full min-h-0 flex-col">
        <Masthead
          kicker="fleet · overview"
          state={label}
          stateTone={tone}
          live={level !== 'healthy'}
          meta={`${nodes.length} ${nodes.length === 1 ? 'node' : 'nodes'} · ${totalStacks} stacks · ${syncLabel}`}
          right={headerActions}
        />

        <div className="flex-1 min-h-0 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden p-[14px] [&>*+*]:mt-[14px]">
          <PilotAttentionLine
            count={pilotAttention.count}
            onOpen={() => {
              setPilotReenrollmentScope(pilotAttention.needingAction.map((row) => row.nodeId));
              setPilotReenrollmentOpen(true);
            }}
          />
          <div className="flex items-stretch divide-x divide-hairline overflow-hidden rounded-[12px] border border-card-border border-t-card-border-top bg-card shadow-card-bevel">
            <StatCell label="running" value={`${running}`} />
            <StatCell label="cpu" value={avgCpu !== null ? `${avgCpu.toFixed(0)}%` : '--'} />
            <StatCell label="mem" value={memPct !== null ? `${memPct.toFixed(0)}%` : '--'} />
          </div>

          {loading && nodes.length === 0 ? (
            <div className="flex flex-col gap-2.5" aria-busy="true" data-testid="mobile-fleet-loading">
              {showNodeSkeletons && [0, 1].map(i => (
                <div
                  key={i}
                  className="flex min-h-[88px] flex-col gap-2.5 rounded-[12px] border border-card-border border-t-card-border-top bg-card px-[13px] py-3 shadow-card-bevel"
                  data-testid="mobile-fleet-node-skeleton"
                >
                  <Skeleton className="h-4 w-32" />
                  <Skeleton className="h-3 w-full" />
                  <Skeleton className="h-3 w-2/3" />
                </div>
              ))}
            </div>
          ) : nodes.length === 0 ? (
            <p className="px-1 py-4 font-mono text-[12px] text-stat-subtitle">No nodes configured.</p>
          ) : (
            <div className="flex flex-col gap-2.5">
              {nodes.map(node => {
                const nodeUpdateStatus = updateStatusByNodeId.get(node.id);
                const registryNode = registryNodes.find(n => n.id === node.id);
                const canManageTrust = node.type === 'remote' && can('node:manage', 'node', String(node.id));
                return (
                  <div key={node.id} className="flex flex-col gap-2.5">
                    <NodeCard
                      node={node}
                      mode={registryNode?.mode ?? node.mode}
                      readiness={registryNode?.readiness ?? null}
                      isActive={activeNode?.id === node.id}
                      isDevImage={Boolean(nodeUpdateStatus?.isDevImage)}
                      onOpen={() => setSelectedId(node.id)}
                      trustIndicator={canManageTrust ? (
                        <OperatorTrustIndicator
                          nodeId={node.id}
                          enabled
                          mode={registryNode?.mode ?? node.mode ?? null}
                          version={nodeUpdateStatus?.version ?? registryNode?.pilot_agent_version ?? null}
                          capabilities={nodeMeta?.get(node.id)?.capabilities ?? null}
                          onLoadCapabilities={refreshNodeMeta
                            ? () => { void refreshNodeMeta(node.id); }
                            : undefined}
                          onOpen={(id, intent) => setRemoteAdmin({ nodeId: id, focusPin: intent === 'pin' })}
                          refreshKey={trustReadKey(node, trustRefreshKey)}
                        />
                      ) : null}
                    />
                    {node.status === 'online' && nodeUpdateStatus?.devBuildUpdateAvailable && !nodeUpdateStatus.updateStatus && isAdmin && (
                      <DevBuildUpdateAction
                        nodeId={node.id}
                        onUpdate={updateStatus.triggerNodeUpdate}
                        updating={updateStatus.updatingNodeId === node.id}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {showBootstrapHint && (
            <p className="px-1 py-2 font-mono text-[10px] text-stat-subtitle">
              Bootstrap a new server from a desktop browser.
            </p>
          )}
        </div>
      </div>
      <RemoteAdministrationSheet
        open={remoteAdminNodeId !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRemoteAdmin(null);
            refreshPilotTrust();
          }
        }}
        node={remoteAdminNodeId !== null ? (nodes.find(n => n.id === remoteAdminNodeId) ?? null) : null}
        canManage={remoteAdminNodeId !== null && can('node:manage', 'node', String(remoteAdminNodeId))}
        version={remoteAdminNodeId !== null
          ? (updateStatusByNodeId.get(remoteAdminNodeId)?.version
              ?? registryNodes.find(n => n.id === remoteAdminNodeId)?.pilot_agent_version
              ?? null)
          : null}
        capabilities={remoteAdminNodeId !== null ? (nodeMeta?.get(remoteAdminNodeId)?.capabilities ?? null) : null}
        onRefreshCapabilities={remoteAdminNodeId !== null
          ? () => { void refreshNodeMeta(remoteAdminNodeId, true); }
          : undefined}
        focusPinOnOpen={remoteAdmin?.focusPin ?? false}
        onUpdateNode={remoteAdminNodeId !== null
          && isAdmin
          && updateStatusByNodeId.get(remoteAdminNodeId)?.updateAvailable
          && !updateStatusByNodeId.get(remoteAdminNodeId)?.updateStatus
          ? () => updateStatus.triggerNodeUpdate(remoteAdminNodeId)
          : undefined}
      />
      {overlays}
    </>
  );
}
