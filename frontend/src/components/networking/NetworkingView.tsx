import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  LayoutDashboard, Network, GraphStar, AlertTriangle, RefreshCw, Plus, Unplug, Cloud,
} from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger, TabsHighlight, TabsHighlightItem } from '@/components/ui/tabs';
import { PageMasthead, type MastheadMetadataItem } from '@/components/ui/PageMasthead';
import { Button } from '@/components/ui/button';
import { IconBusyButton } from '@/components/ui/icon-busy-button';
import { Card, CardContent } from '@/components/ui/card';
import { LockCard } from '@/components/ui/LockCard';
import { DismissedCountButton, DismissedSheet } from '@/components/ui/dismissed-sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { apiFetch } from '@/lib/api';
import { classifyRemoteReadError, classifyRemoteReadFailure, remoteReadFailureMessage, type RemoteReadFailure } from '@/lib/remoteReadFailure';
import { toast } from '@/components/ui/toast-store';
import { useAuth } from '@/context/AuthContext';
import { useNodes } from '@/context/NodeContext';
import { useIsMobile } from '@/hooks/use-is-mobile';
import { useDeveloperMode } from '@/hooks/useDeveloperMode';
import { Masthead, MobileSubTabs, type Tone } from '@/components/mobile/mobile-ui';
import { springs } from '@/lib/motion';
import { CreateNetworkDialog } from '@/components/resources/CreateNetworkDialog';
import { ConfirmModal } from '@/components/ui/modal';
import { NetworkDetailDrawer } from './NetworkDetailDrawer';
import { NetworkInventoryTable } from './NetworkInventoryTable';
import { NetworkingFindingsList, type NetworkingDismissedList } from './NetworkingFindingsList';
import { networkingDismissedItems } from './networkingDismissedItems';
import { NetworkingFindingActions, type NetworkingFindingControls } from './NetworkingFindingActions';
import { NetworkingFindingText } from './NetworkingFindingText';
import { AcknowledgeInDoctorDialog } from './AcknowledgeInDoctorDialog';
import { NetworkingTopologyPanel } from './NetworkingTopologyPanel';
import { CloudflareAccountCard } from './CloudflareAccountCard';
import { usePublicExposureAccount, useShowCloudflareAccountCard } from '@/hooks/usePublicExposureAccount';
import { accountAttentionTone } from '@/lib/cloudflareAccountStatus';
import { STATUS_DOT_CLASS } from '@/lib/statusTone';
import { SENCHO_OPEN_STACK_EVENT, type SenchoOpenStackDetail } from '@/lib/events';
import {
  adaptNetworkingOverview, buildExternalNetworkSnippet, canUseNetworkName, getNetworkingPosture,
} from '@/lib/networking';
import { rankFindings, SEVERITY_TEXT_CLASS } from '@/lib/networkingSeverity';
import { countedFindings, networkingDismissalKey, partitionNetworkingFindings, type DismissedNetworkingFinding } from '@/lib/networkingDismissals';
import { useNetworkingDismissals } from '@/hooks/useNetworkingDismissals';
import type { DismissalMode } from '@/types/findingDismissal';
import { isNetworkDriftFindingKind } from '@/types/networking';
import type {
  NetworkingFinding, NetworkingOverviewEnvelope, NetworkingRecommendedAction,
  NetworkingNetworkRow, NodeNetworkingOverview,
} from '@/types/networking';
import { hitTarget } from '@/lib/hit-target';

export type NetworkingTab = 'overview' | 'topology' | 'networks' | 'findings' | 'cloudflare';

interface NetworkingViewProps {
  headerActions?: ReactNode;
}

const TABS: { value: NetworkingTab; label: string; icon: typeof LayoutDashboard }[] = [
  { value: 'overview', label: 'Overview', icon: LayoutDashboard },
  { value: 'networks', label: 'Networks', icon: Network },
  { value: 'topology', label: 'Topology', icon: GraphStar },
  { value: 'findings', label: 'Findings', icon: AlertTriangle },
];

const CLOUDFLARE_TAB = { value: 'cloudflare' as const, label: 'Cloudflare', icon: Cloud };

const POSTURE_TONE: Record<ReturnType<typeof getNetworkingPosture>['tone'], 'error' | 'warn' | 'idle' | 'live'> = {
  critical: 'error',
  warning: 'warn',
  neutral: 'idle',
  live: 'live',
};

// Maps the shared posture tone onto the mobile masthead's dot tone, state-word
// color, and pulse, mirroring SecurityView's MOBILE_MASTHEAD_TONE table.
type StateWordClass = 'text-destructive' | 'text-warning' | 'text-stat-value' | 'text-stat-title';
const MOBILE_MASTHEAD_TONE: Record<'error' | 'warn' | 'idle' | 'live', { dot: Tone; word: StateWordClass; pulse: boolean }> = {
  error: { dot: 'destructive', word: 'text-destructive', pulse: true },
  warn: { dot: 'warning', word: 'text-warning', pulse: true },
  live: { dot: 'brand', word: 'text-stat-value', pulse: false },
  idle: { dot: 'warning', word: 'text-stat-title', pulse: false },
};

function destinationForAction(kind: NetworkingRecommendedAction['kind']): SenchoOpenStackDetail['destination'] {
  switch (kind) {
    case 'open-stack-networking':
    case 'set-exposure-intent':
      return 'anatomy-networking';
    case 'open-stack-doctor':
      return 'doctor';
    case 'open-stack-editor':
      return 'editor';
    case 'open-stack-dossier':
      return 'dossier';
    case 'open-stack-drift':
      return 'drift';
    default:
      return 'stack';
  }
}

export function NetworkingView({ headerActions }: NetworkingViewProps) {
  const { isAdmin, can } = useAuth();
  const { activeNode } = useNodes();
  const showAccountCard = useShowCloudflareAccountCard();
  const account = usePublicExposureAccount(showAccountCard);
  const accountTone = showAccountCard ? accountAttentionTone(account.view, account.loadError !== null) : null;
  const tabs = showAccountCard ? [...TABS, CLOUDFLARE_TAB] : TABS;
  // One mark for both tab renderers: the desktop tab strip and the phone's tab row.
  const attentionDot = accountTone ? (
    <span
      data-testid="cloudflare-tab-attention"
      role="img"
      aria-label="Needs attention"
      className={`ml-1.5 inline-block h-1.5 w-1.5 rounded-full ${STATUS_DOT_CLASS[accountTone]}`}
    />
  ) : null;
  const isMobile = useIsMobile();
  const developerMode = useDeveloperMode(activeNode?.id);
  // Read the flag through a ref inside the load effect so flipping it does not
  // retrigger the overview fetch (the flag only gates debug logging).
  const developerModeRef = useRef(developerMode);
  developerModeRef.current = developerMode;
  const nodeId = activeNode?.id;

  const [selectedTab, setTab] = useState<NetworkingTab>('overview');
  // The Cloudflare tab exists only while its gate holds; without it the page reads as Overview.
  const tab = selectedTab === 'cloudflare' && !showAccountCard ? 'overview' : selectedTab;
  const [dismissedOpen, setDismissedOpen] = useState(false);
  // The count that opened the sheet, plus a surviving tab region: closing returns
  // focus to the exact count, or to the tab panel when restoring the last item
  // removes that count.
  const dismissedOpenerRef = useRef<HTMLButtonElement>(null);
  const overviewFocusRef = useRef<HTMLDivElement>(null);
  const findingsFocusRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [unsupported, setUnsupported] = useState(false);
  const [loadFailure, setLoadFailure] = useState<RemoteReadFailure | null>(null);
  const [overview, setOverview] = useState<NodeNetworkingOverview | null>(null);
  const [networks, setNetworks] = useState<NetworkingNetworkRow[]>([]);
  const [findings, setFindings] = useState<NetworkingFinding[]>([]);
  const [recentActivity, setRecentActivity] = useState<NetworkingOverviewEnvelope['recentActivity']>([]);
  const [runtimeAvailable, setRuntimeAvailable] = useState(true);
  const [isLegacy, setIsLegacy] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [acknowledging, setAcknowledging] = useState<NetworkingFinding | null>(null);
  const [clearingAck, setClearingAck] = useState<ReadonlySet<string>>(() => new Set());
  const reload = useCallback(() => setReloadKey(value => value + 1), []);
  const { dismissals, dismiss, restore, isPending } = useNetworkingDismissals(nodeId, reloadKey, reload);
  const [showCreateNetwork, setShowCreateNetwork] = useState(false);
  const [initialNetworkName, setInitialNetworkName] = useState<string | undefined>();
  const [selectedNetworkId, setSelectedNetworkId] = useState<string | null>(null);
  const [pendingTopologyFilter, setPendingTopologyFilter] = useState<string | undefined>();
  const [confirmDeleteNetwork, setConfirmDeleteNetwork] = useState<{ id: string; name: string } | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const handleDeleteNetwork = useCallback(async () => {
    if (!confirmDeleteNetwork) return;
    setIsDeleting(true);
    const loadingId = toast.loading('Deleting network...');
    try {
      const res = await apiFetch('/system/networks/delete', {
        method: 'POST',
        body: JSON.stringify({ id: confirmDeleteNetwork.id }),
      });
      const data = await res.json().catch(() => null) as { error?: string } | null;
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to delete network');
      }
      toast.success('Network deleted');
      setReloadKey(k => k + 1);
    } catch (error) {
      const err = error as Record<string, unknown>;
      toast.error(String(err?.message || 'Failed to delete network'));
    } finally {
      toast.dismiss(loadingId);
      setIsDeleting(false);
      setConfirmDeleteNetwork(null);
    }
  }, [confirmDeleteNetwork]);

  // The sheet lists this node's findings, so a node change closes it. A failure
  // card replaces the page, and the sheet with it, and Retry can bring the page
  // back: close it there too, or a stale open flag would pop it back open. The
  // lock card has no retry, so only a node change leaves it, and that closes it.
  const sheetNodeRef = useRef(nodeId);

  useEffect(() => {
    const controller = new AbortController();
    let stale = false;
    if (sheetNodeRef.current !== nodeId) {
      sheetNodeRef.current = nodeId;
      setDismissedOpen(false);
    }
    setLoading(true);
    setUnsupported(false);
    setLoadFailure(null);
    setOverview(null);
    setNetworks([]);
    setFindings([]);
    setRecentActivity([]);
    setIsLegacy(false);
    const startedAt = Date.now();
    const load = async () => {
      try {
        const response = await apiFetch('/networking/overview', { nodeId, signal: controller.signal });
        if (response.status === 404) {
          if (!stale) setUnsupported(true);
          return;
        }
        if (!response.ok) {
          // An unreachable or timed-out node is a state, not a thrown error: the
          // page names it and offers a retry instead of drawing zeroed cards.
          if (!stale) {
            setLoadFailure(classifyRemoteReadFailure(response) ?? 'http');
            setDismissedOpen(false);
          }
          return;
        }
        const body = await response.json() as Partial<NetworkingOverviewEnvelope>;
        if (stale) return;
        if (developerModeRef.current) {
          console.debug('[Networking:debug] overview loaded', {
            nodeId,
            ms: Date.now() - startedAt,
            schemaVersion: body.schemaVersion ?? null,
          });
        }
        const adapted = adaptNetworkingOverview(body);
        setIsLegacy(adapted.isLegacy);
        setRuntimeAvailable(adapted.runtimeAvailable);
        setOverview(adapted.overview);
        setNetworks(adapted.networks);
        setFindings(adapted.findings);
        setRecentActivity(adapted.recentActivity);
        setNow(Date.now());
      } catch (error) {
        if (!stale && !(error instanceof DOMException && error.name === 'AbortError')) {
          console.error('[Networking] Failed to load overview:', error);
          // A thrown error can still carry an answer: apiFetch throws on 401
          // before the caller sees the response. Classify it so the page names
          // the cause instead of generic transport copy.
          setLoadFailure(classifyRemoteReadError(error));
          setDismissedOpen(false);
        }
      } finally {
        if (!stale) setLoading(false);
      }
    };
    void load();
    return () => {
      stale = true;
      controller.abort();
    };
  }, [nodeId, reloadKey]);

  const openStack = useCallback((stackName: string, destination: SenchoOpenStackDetail['destination'] = 'stack') => {
    if (nodeId === undefined) return;
    window.dispatchEvent(new CustomEvent<SenchoOpenStackDetail>(SENCHO_OPEN_STACK_EVENT, {
      detail: { nodeId, stackName, destination },
    }));
  }, [nodeId]);

  const dispatchAction = useCallback(async (action: NetworkingRecommendedAction) => {
    switch (action.kind) {
      case 'open-stack':
      case 'open-stack-networking':
      case 'open-stack-doctor':
      case 'open-stack-editor':
      case 'open-stack-dossier':
      case 'open-stack-drift':
      case 'set-exposure-intent':
        openStack(action.stack, destinationForAction(action.kind));
        return;
      case 'create-network':
        if (!isAdmin) {
          toast.error('Creating networks requires admin access.');
          return;
        }
        setInitialNetworkName(action.networkName);
        setShowCreateNetwork(true);
        return;
      case 'inspect-network':
        setSelectedNetworkId(action.networkId);
        return;
      case 'filter-topology':
        setPendingTopologyFilter(action.networkName);
        setTab('topology');
        return;
      case 'refresh':
        setReloadKey((value) => value + 1);
        return;
      case 'open-docs':
        if (action.docsPath.startsWith('/features/') || action.docsPath.startsWith('/operations/')) {
          window.open(action.docsPath, '_blank', 'noopener,noreferrer');
        }
        return;
      case 'copy-compose-snippet':
      case 'copy-docker-command': {
        if (!canUseNetworkName(action.networkName)) {
          toast.error('Network name is not safe to copy.');
          return;
        }
        const text = action.kind === 'copy-compose-snippet'
          ? `networks:\n  ${action.networkName}:\n    external: true`
          : `docker network create ${action.networkName}`;
        try {
          await navigator.clipboard.writeText(text);
          toast.success('Copied to clipboard');
        } catch {
          toast.error('Failed to copy to clipboard.');
        }
        return;
      }
      default:
        return;
    }
  }, [isAdmin, openStack]);

  const partition = useMemo(
    () => (nodeId === undefined ? { active: findings, dismissed: [] } : partitionNetworkingFindings(findings, dismissals, nodeId, now)),
    [findings, dismissals, nodeId, now],
  );

  const canDismiss = useCallback((finding: NetworkingFinding): boolean => {
    if (nodeId === undefined) return false;
    return finding.stack !== undefined
      ? can('stack:deploy', 'stack', finding.stack, nodeId)
      : can('node:manage', 'node', String(nodeId));
  }, [can, nodeId]);

  const findingControls = useMemo<NetworkingFindingControls>(() => ({
    nodeId,
    isAdmin,
    canEditStack: (stack: string) => can('stack:edit', 'stack', stack, nodeId),
    onAction: dispatchAction,
    onAcknowledge: setAcknowledging,
    onResolved: reload,
    canDismiss,
    isDismissing: (finding: NetworkingFinding) => nodeId !== undefined && isPending(networkingDismissalKey(nodeId, finding.id)),
    onDismiss: (finding: NetworkingFinding, mode: DismissalMode, days?: number) => {
      if (nodeId === undefined) return;
      void dismiss({
        id: networkingDismissalKey(nodeId, finding.id),
        fingerprint: finding.fingerprint,
        count: finding.count,
        severity: finding.severity,
      }, mode, days);
    },
  }), [nodeId, isAdmin, can, dispatchAction, reload, canDismiss, isPending, dismiss]);

  // A Doctor acknowledgement is cleared in Doctor's own store, one occurrence at a time.
  const clearAcknowledgement = useCallback(async (finding: NetworkingFinding) => {
    if (finding.stack === undefined) return;
    setClearingAck(current => new Set(current).add(finding.id));
    let cleared = 0;
    try {
      for (const entry of finding.doctorFindings) {
        if (entry.acknowledgement === undefined) continue;
        const res = await apiFetch(`/stacks/${encodeURIComponent(finding.stack)}/preflight/acknowledgements/${entry.acknowledgement.id}`, {
          method: 'DELETE',
          nodeId,
        });
        if (!res.ok && res.status !== 404) {
          console.error('[Networking] clearing an acknowledgement was refused:', res.status);
          toast.error(cleared > 0 ? `Cleared ${cleared}, then the next one failed.` : 'Failed to clear the acknowledgement.');
          return;
        }
        cleared += 1;
      }
      toast.success('Restored. It is back in the list.');
    } catch (error) {
      console.error('[Networking] clearing an acknowledgement failed:', error);
      toast.error('Failed to clear the acknowledgement.');
    } finally {
      setClearingAck(current => {
        const next = new Set(current);
        next.delete(finding.id);
        return next;
      });
      // A partial clear still changed the server, so the list is re-read either way.
      if (cleared > 0) reload();
    }
  }, [nodeId, reload]);

  const dismissedList = useMemo<NetworkingDismissedList>(() => ({
    items: partition.dismissed,
    now,
    canRestore: (item: DismissedNetworkingFinding) => (item.dismissal === null
      ? item.finding.stack !== undefined && can('stack:edit', 'stack', item.finding.stack, nodeId)
      : canDismiss(item.finding)),
    onRestore: (item: DismissedNetworkingFinding) => {
      if (item.dismissal === null) void clearAcknowledgement(item.finding);
      else void restore(item.dismissal.id);
    },
    isRestoring: (item: DismissedNetworkingFinding) => (item.dismissal === null ? clearingAck.has(item.finding.id) : isPending(item.dismissal.id)),
  }), [partition.dismissed, now, can, nodeId, canDismiss, clearAcknowledgement, restore, isPending, clearingAck]);

  // The Cloudflare account belongs to the control instance, not this node, so
  // it stays reachable, above the unavailable state (there is no tab
  // strip then), when the active node cannot serve Networking.
  const withAccountCard = (content: ReactNode) => (showAccountCard ? (
    <div className="flex h-full flex-col overflow-auto p-4 md:p-6">
      <CloudflareAccountCard account={account} className="mb-4" />
      {content}
    </div>
  ) : content);

  if (unsupported) {
    return withAccountCard(
      <LockCard
        icon={Unplug}
        title="Networking is not available on this node"
        body="Upgrade the node to use the Networking page."
      />,
    );
  }

  // Nothing on this page was read, so nothing on it may be shown: an empty
  // network list would read as a clean node.
  if (loadFailure) {
    return withAccountCard(
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8 min-h-[280px]">
        <div className="flex max-w-md flex-col items-center gap-4 rounded-xl border border-card-border bg-card px-10 py-8 text-center">
          <Unplug className="h-8 w-8 text-warning" strokeWidth={1.5} aria-hidden />
          <div className="flex flex-col gap-1">
            <p className="text-sm font-semibold text-stat-value">Networking did not load</p>
            <p className="text-sm text-stat-subtitle">
              {remoteReadFailureMessage(loadFailure, { nodeName: activeNode?.name })}
            </p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => setReloadKey(k => k + 1)}>
            <RefreshCw className="h-4 w-4" />
            Retry
          </Button>
        </div>
      </div>,
    );
  }

  // A dismissal moves a finding out of the attention list; the posture word and the
  // masthead still count it. Only findings acknowledged in Doctor are left out.
  const counted = countedFindings(findings);
  const posture = getNetworkingPosture(counted, runtimeAvailable, isLegacy);
  const mobileTone = MOBILE_MASTHEAD_TONE[POSTURE_TONE[posture.tone]];
  const needsActionCount = counted.filter((f) => f.severity === 'critical' || f.severity === 'high').length;
  const reviewCount = counted.filter((f) => f.severity === 'medium').length;
  const driftCount = counted.filter((f) => isNetworkDriftFindingKind(f.kind)).length;

  const mastheadMetadata: MastheadMetadataItem[] | undefined = overview ? [
    { label: 'NEEDS ACTION', value: String(needsActionCount), tone: needsActionCount > 0 ? 'error' : 'value' },
    { label: 'REVIEW', value: String(reviewCount), tone: reviewCount > 0 ? 'warn' : 'value' },
    { label: 'DRIFT', value: overview.networkCount === null ? '—' : String(driftCount) },
  ] : undefined;

  const masthead = isMobile ? (
    <Masthead
      kicker="networking"
      state={posture.label}
      meta={activeNode?.name}
      right={headerActions}
      stateTone={mobileTone.dot}
      stateClassName={mobileTone.word}
      live={mobileTone.pulse}
    />
  ) : (
    <PageMasthead
      kicker="networking"
      state={posture.label}
      tone={POSTURE_TONE[posture.tone]}
      subtitle={isLegacy ? 'Update this node to unlock findings and attention.' : 'Compose-first network inventory, topology, and findings for this node.'}
      metadata={mastheadMetadata}
      size="hero"
      className="rounded-lg"
    />
  );

  const externalDependencies = networks.filter((n) => n.isExternalDependency);
  const sharedNetworks = networks.filter((n) => n.sharedStackCount >= 2);
  const unclassifiedExposureNetworks = networks.filter((n) => (n.exposureSummary?.unclassifiedStackCount ?? 0) > 0);
  const topFindings = rankFindings(partition.active).slice(0, 5);

  const overviewCards = overview ? (
    <div className="space-y-4">
      {!runtimeAvailable && !isLegacy && (
        <Card className="border-warning/40 bg-warning/5">
          <CardContent className="p-3 text-sm text-warning">Docker runtime is unavailable. Compose-model signals remain available.</CardContent>
        </Card>
      )}
      {overview.degradedCache && (
        <Card className="border-warning/40 bg-warning/5">
          <CardContent className="p-3 text-sm text-warning">Showing cached results from the last successful refresh; a live refresh failed.</CardContent>
        </Card>
      )}
      <div className="grid overflow-hidden rounded-lg border border-card-border bg-card shadow-card-bevel sm:grid-cols-2 xl:grid-cols-4">
        {[
          { label: 'Networks', value: overview.networkCount ?? '—', tab: 'networks' as const },
          { label: 'Managed', value: overview.senchoManagedNetworkCount ?? '—', tab: 'networks' as const },
          { label: 'External deps.', value: overview.externalDependencyNetworkCount ?? '—', tab: 'networks' as const },
          { label: 'System', value: overview.systemNetworkCount ?? '—', tab: 'networks' as const },
          { label: 'Exposed stacks', value: overview.exposedStackCount, tab: 'networks' as const },
          { label: 'Unknown exposure', value: overview.unknownExposureStackCount, tab: 'findings' as const },
          { label: 'Missing externals', value: overview.missingExternalCount, tab: 'findings' as const },
          { label: 'Collisions', value: overview.networkCollisionCount, tab: 'findings' as const },
        ].map((item) => (
          <button
            key={item.label}
            type="button"
            onClick={() => setTab(item.tab)}
            className="border-r border-b border-card-border p-4 text-left hover:bg-muted/20 sm:[&:nth-child(2n)]:border-r-0 xl:[&:nth-child(4n)]:border-r-0 xl:[&:nth-child(n+5)]:border-b-0"
          >
            <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle">{item.label}</p>
            <p className="mt-1 text-2xl font-semibold tabular-nums text-stat-value">{item.value}</p>
          </button>
        ))}
      </div>

      <Card>
        <CardContent className="p-4">
          <div className="mb-2 flex items-center justify-between">
            <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle">Operator attention</p>
            <div className="flex items-center gap-3">
              {!isLegacy && (
                <span className="font-mono text-[11px] text-stat-subtitle">
                  <DismissedCountButton ref={dismissedOpenerRef} count={partition.dismissed.length} onClick={() => setDismissedOpen(true)} />
                </span>
              )}
              {partition.active.length > 5 && (
                <button type="button" className={hitTarget('grow', 'text-xs text-brand hover:underline')} onClick={() => setTab('findings')}>
                  View all findings
                </button>
              )}
            </div>
          </div>
          {isLegacy ? (
            <p className="text-sm text-stat-value">This node provides a partial networking response. Update it to review enriched findings.</p>
          ) : topFindings.length === 0 ? (
            <p className="text-sm text-stat-value">
              {partition.dismissed.length > 0 ? 'Nothing needs attention right now.' : 'No networking issues detected.'}
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-20">Severity</TableHead>
                  <TableHead>Finding</TableHead>
                  <TableHead>Stack</TableHead>
                  <TableHead className="w-64 text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {topFindings.map((finding) => (
                  <TableRow key={finding.id}>
                    <TableCell className="w-20">
                      <span className={`font-mono text-[10px] uppercase tracking-wide ${SEVERITY_TEXT_CLASS[finding.severity]}`}>
                        {finding.severity}
                      </span>
                    </TableCell>
                    <TableCell><NetworkingFindingText finding={finding} showMessage={false} /></TableCell>
                    <TableCell className="font-mono text-xs text-stat-subtitle">{finding.stack ?? finding.network ?? ''}</TableCell>
                    <TableCell className="w-64 text-right">
                      <NetworkingFindingActions finding={finding} controls={findingControls} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {!isLegacy && (
        <div className="grid gap-4 md:grid-cols-3">
          <Card>
            <CardContent className="p-4">
              <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle">External network dependencies</p>
              {externalDependencies.length === 0 ? (
                <p className="mt-2 text-sm text-stat-subtitle">No stack depends on an external network.</p>
              ) : (
                <ul className="mt-2 space-y-1 text-sm">
                  {externalDependencies.slice(0, 5).map((n) => (
                    <li key={n.id} className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-xs">{n.name}</span>
                      <span className="text-xs text-stat-subtitle">{n.declaredExternalByStacks.join(', ')}</span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4">
              <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle">Shared networks</p>
              {sharedNetworks.length === 0 ? (
                <p className="mt-2 text-sm text-stat-subtitle">No network is shared across stacks.</p>
              ) : (
                <ul className="mt-2 space-y-1 text-sm">
                  {sharedNetworks.slice(0, 5).map((n) => (
                    <li key={n.id} className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-xs">{n.name}</span>
                      <span className="text-xs text-stat-subtitle">{n.sharedStackCount} stacks</span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4">
              <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle">Exposure without intent</p>
              {unclassifiedExposureNetworks.length === 0 ? (
                <p className="mt-2 text-sm text-stat-subtitle">Every exposed service has a classified intent.</p>
              ) : (
                <ul className="mt-2 space-y-1 text-sm">
                  {unclassifiedExposureNetworks.slice(0, 5).map((n) => (
                    <li key={n.id} className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-xs">{n.name}</span>
                      <span className="text-xs text-stat-subtitle">{n.exposureSummary?.unclassifiedStackCount ?? 0}</span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {recentActivity.length > 0 && (
        <Card>
          <CardContent className="p-4">
            <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle">Recent activity</p>
            <ul className="mt-2 space-y-1 text-sm text-stat-subtitle">
              {recentActivity.slice(0, 5).map((activity) => (
                <li key={activity.id}>
                  {activity.stack_name ? (
                    <button type="button" className={hitTarget('grow', 'max-md:text-left hover:underline')} onClick={() => openStack(activity.stack_name!)}>
                      {activity.message}
                    </button>
                  ) : activity.message}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  ) : null;

  const tabControls = (
    <TabsList className="border-transparent bg-transparent max-md:w-full max-md:overflow-x-auto max-md:[scrollbar-width:none]">
      <TabsHighlight className="rounded-md bg-brand/20" transition={springs.snappy}>
        {tabs.map(t => (
          <TabsHighlightItem key={t.value} value={t.value}>
            <TabsTrigger value={t.value}>
              <t.icon className="mr-1.5 h-4 w-4" strokeWidth={1.5} />
              {t.label}
              {t.value === 'cloudflare' && attentionDot}
            </TabsTrigger>
          </TabsHighlightItem>
        ))}
      </TabsHighlight>
    </TabsList>
  );

  return (
    <div className="h-full overflow-auto p-4 md:p-6">
      {masthead}

      <Tabs value={tab} onValueChange={(v) => setTab(v as NetworkingTab)}>
        {isMobile ? (
          <>
          {accountTone && tab !== 'cloudflare' && (
            // The tab row scrolls sideways and the Cloudflare tab is its last, so the dot on it can sit off screen.
            <button
              type="button"
              data-testid="cloudflare-attention-notice"
              className="mt-3 flex min-h-11 w-full items-center gap-2 rounded-lg border border-card-border bg-card/40 px-3 text-left font-mono text-[12px] text-stat-value"
              onClick={() => setTab('cloudflare')}
            >
              <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT_CLASS[accountTone]}`} />
              Cloudflare needs attention
            </button>
          )}
          <MobileSubTabs
            ariaLabel="Networking sections"
            active={tab}
            onSelect={(v) => setTab(v as NetworkingTab)}
            tabs={tabs.map(t => ({ value: t.value, label: t.label, indicator: t.value === 'cloudflare' ? attentionDot : undefined }))}
          />
          </>
        ) : (
          <div className="flex items-center justify-between gap-3 mb-4 mt-4 flex-wrap rounded-lg border border-card-border bg-card/40 px-2.5 py-1.5">
            {tabControls}
            {tab !== 'cloudflare' && <div className="flex items-center gap-2">
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <IconBusyButton
                      variant="outline"
                      size="sm"
                      icon={RefreshCw}
                      onClick={() => setReloadKey(k => k + 1)}
                      pending={loading}
                      className="h-9 w-9 p-0"
                      aria-label="Refresh"
                    />
                  </TooltipTrigger>
                  <TooltipContent>Refresh</TooltipContent>
                </Tooltip>
              </TooltipProvider>
              {isAdmin && (
                <Button size="sm" className="gap-1.5" onClick={() => setShowCreateNetwork(true)}>
                  <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                  Create network
                </Button>
              )}
            </div>}
          </div>
        )}

        <TabsContent ref={overviewFocusRef} value="overview" className="mt-4">
          {loading ? <p className="text-sm text-muted-foreground">Loading overview…</p> : overviewCards}
          {overview && overview.renderFailedStacks.length > 0 && (
            <p className="mt-3 text-sm text-warning">
              {overview.renderFailedStacks.length} stack(s) could not render for full findings.
            </p>
          )}
        </TabsContent>

        <TabsContent value="networks" className="mt-4">
          <NetworkInventoryTable
            rows={networks}
            findings={findings}
            loading={loading}
            isAdmin={isAdmin}
            onInspect={(id) => setSelectedNetworkId(id)}
            onDelete={(id, name) => setConfirmDeleteNetwork({ id, name })}
            onOpenStack={openStack}
            onFilterTopology={(networkName) => {
              setPendingTopologyFilter(networkName);
              setTab('topology');
            }}
            renderVerificationUnavailable={(overview?.renderFailedStacks.length ?? 0) > 0 || !runtimeAvailable}
          />
        </TabsContent>

        <TabsContent value="topology" className="mt-4">
          {isLegacy ? (
            <Card>
              <CardContent className="p-4 text-sm text-stat-subtitle">
                Topology enrichment requires the complete networking response. Update this node to view it.
              </CardContent>
            </Card>
          ) : (
            <NetworkingTopologyPanel
              reloadKey={reloadKey}
              pendingNetworkFilter={pendingTopologyFilter}
              onPendingNetworkFilterApplied={() => setPendingTopologyFilter(undefined)}
              onOpenStack={openStack}
            />
          )}
        </TabsContent>

        <TabsContent ref={findingsFocusRef} value="findings" className="mt-4">
          <NetworkingFindingsList
            findings={partition.active}
            dismissed={dismissedList}
            onOpenDismissed={() => setDismissedOpen(true)}
            dismissedOpenerRef={dismissedOpenerRef}
            loading={loading}
            controls={findingControls}
            disabled={isLegacy}
          />
        </TabsContent>

        {showAccountCard && (
          <TabsContent value="cloudflare" className="mt-4">
            <CloudflareAccountCard account={account} />
          </TabsContent>
        )}
      </Tabs>

      <DismissedSheet
        open={dismissedOpen}
        onOpenChange={setDismissedOpen}
        openerRef={dismissedOpenerRef}
        fallbackFocusRef={tab === 'findings' ? findingsFocusRef : overviewFocusRef}
        crumb={['Networking', tab === 'overview' ? 'Overview' : 'Findings']}
        items={networkingDismissedItems(dismissedList)}
        loading={loading}
      />

      <CreateNetworkDialog
        open={showCreateNetwork}
        onOpenChange={setShowCreateNetwork}
        initialName={initialNetworkName}
        onCreated={({ name }) => {
          if (initialNetworkName) {
            const snippet = buildExternalNetworkSnippet(name);
            if (snippet) {
              toast.success(`Network "${name}" created`, {
                action: {
                  label: 'Copy Compose YAML',
                  onClick: () => {
                    void navigator.clipboard.writeText(snippet)
                      .then(() => toast.success('Compose YAML copied'))
                      .catch(() => toast.error('Failed to copy Compose YAML.'));
                  },
                },
              });
            }
          }
          setInitialNetworkName(undefined);
          setReloadKey(k => k + 1);
        }}
      />

      <AcknowledgeInDoctorDialog
        finding={acknowledging}
        nodeId={nodeId}
        onClose={() => setAcknowledging(null)}
        onDone={reload}
      />

      <NetworkDetailDrawer
        networkId={selectedNetworkId}
        onClose={() => setSelectedNetworkId(null)}
      />

      <ConfirmModal
        open={confirmDeleteNetwork !== null}
        onOpenChange={(open) => { if (!open) setConfirmDeleteNetwork(null); }}
        variant="destructive"
        kicker="NETWORKING · DELETE · IRREVERSIBLE"
        title="Delete network"
        confirmLabel={isDeleting ? 'Deleting...' : 'Delete'}
        confirming={isDeleting}
        onConfirm={handleDeleteNetwork}
      >
        <p className="text-sm text-stat-subtitle">
          Permanently deletes{' '}
          <span className="font-mono font-medium text-stat-value">
            {confirmDeleteNetwork?.name ?? confirmDeleteNetwork?.id.substring(0, 12)}
          </span>.
        </p>
      </ConfirmModal>
    </div>
  );
}
