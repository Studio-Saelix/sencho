import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { hitTarget } from '@/lib/hit-target';
import { Button } from './ui/button';
import { Plus, Loader2, ChevronLeft, AlertCircle, RefreshCw } from 'lucide-react';
import { UserProfileDropdown } from './UserProfileDropdown';
import { NotificationPanel } from './NotificationPanel';
import { TopBar } from './TopBar';
import { WhatsNewTrigger } from './WhatsNewTrigger';
import { WhatsNewModal } from './WhatsNewModal';
import { ViewRouter } from './EditorLayout/ViewRouter';
import { CreateStackDialog, type CreateMode } from './EditorLayout/CreateStackDialog';
import { AdoptExistingDialog } from './EditorLayout/AdoptExistingDialog';
import { EditorView } from './EditorLayout/EditorView';
import { ShellOverlays } from './EditorLayout/ShellOverlays';
import type { VolumePreservationOnDelete } from './EditorLayout/DeleteStackDialog';
import { classifyFailedGate } from './EditorLayout/failed-gate-recovery';
import { useEditorViewState } from './EditorLayout/hooks/useEditorViewState';
import { useStackListState, type HydrationDisplayState } from './EditorLayout/hooks/useStackListState';
import { useViewNavigationState } from './EditorLayout/hooks/useViewNavigationState';
import { useUrlSync } from './EditorLayout/hooks/useUrlSync';
import { shouldClearPendingDetailStack } from './EditorLayout/mobile-pending-detail';
import { useOverlayState } from './EditorLayout/hooks/useOverlayState';
import { loadedEndpointRefusal, type PendingEndpointRefusal } from './EditorLayout/hooks/pendingEndpointRefusal';
import { useStackActions, NODE_SWITCH_PENDING_TOKEN } from './EditorLayout/hooks/useStackActions';
import { useSelectedStackLiveRefresh } from './EditorLayout/hooks/useSelectedStackLiveRefresh';
import { useTheme } from '@/hooks/use-theme';
import { useBuildInfo } from '@/hooks/useBuildInfo';
import { ThemeQuickSwitch } from './theme/ThemeQuickSwitch';
import { useNotifications } from './EditorLayout/hooks/useNotifications';
import { useContainerStats } from './EditorLayout/hooks/useContainerStats';
import { useSidebarContextMenu } from './EditorLayout/hooks/useSidebarContextMenu';
import { fetchServiceUrlEntry, useServiceUrls } from './EditorLayout/hooks/useServiceUrls';
import { ServiceUrlModal } from './EditorLayout/ServiceUrlModal';
import { patchServiceUrlLabel } from '@/lib/composeServiceUrl';
import { commitServiceUrlWrite, planRetiredUrlRename, runRetiredRename } from '@/lib/serviceUrlWrite';
import { serviceKeyGet, serviceUrlClearBlockedMessage, serviceUrlClearState, serviceUrlSaveBlockedMessage } from '@/lib/serviceUrlResolve';
import { sameServiceUrlTarget, type ServiceUrlDialogTarget } from '@/lib/serviceUrlTarget';
import { confirmComposeSourceReload } from '@/lib/composeSourceConflict';
import { useActiveNodeReapplyEligibility } from './EditorLayout/hooks/useActiveNodeReapplyEligibility';
import { useHomeNavigation } from './EditorLayout/hooks/useHomeNavigation';
import { resolveNodeSettleAction } from './EditorLayout/resolveNodeSettleAction';
import { resolveCanSaveAndReapply } from './EditorLayout/resolveCanSaveAndReapply';
import { useComposeReapplyAction, type ComposeReapplyTarget } from './FleetView/hooks/useComposeReapplyAction';
import { useEndpointProviderOption } from './FleetView/hooks/useEndpointProviderOption';
import { NodeSwitcher } from './NodeSwitcher';
import {
    GlobalCommandPalette,
    GlobalCommandPaletteProvider,
    GlobalCommandPaletteTrigger,
} from './GlobalCommandPalette';
import {
  SENCHO_OPEN_CREATE_STACK_EVENT,
  SENCHO_OPEN_LOGS_EVENT,
  SENCHO_OPEN_STACK_EVENT,
  type SenchoOpenCreateStackDetail,
} from '@/lib/events';
import type { SecurityTab, SenchoOpenLogsDetail, SenchoOpenStackDetail } from '@/lib/events';
import { useNodes, type Node } from '@/context/NodeContext';
import type { StackHealthNavTarget } from './dashboard/useStackHealthScope';
import { applyStackHealthNavigate } from './dashboard/planStackHealthNavigate';
import { STACK_DOWN_REMOVE_VOLUMES_CAPABILITY, STACK_DELETE_PRUNE_VOLUMES_CAPABILITY } from '@/lib/capabilities';
import { useAuth } from '@/context/AuthContext';
import { useDeployFeedback } from '@/context/DeployFeedbackContext';
import { useSupportCardVisibleForLayout } from './community-support/useSupportCardVisibleForLayout';
import { useTrivyStatus } from '@/hooks/useTrivyStatus';
import { StackSidebar } from '@/components/sidebar/StackSidebar';
import { SidebarResizePane } from '@/components/sidebar/SidebarResizePane';
import { useSidebarLayout } from '@/hooks/use-sidebar-layout';
import type { StackRowStatus } from '@/components/sidebar/stack-status-utils';
import { useSidebarActivitySummary } from '@/components/sidebar/useSidebarActivitySummary';
import { useNextAutoUpdateRun } from '@/components/sidebar/useNextAutoUpdateRun';
import { usePanelSessionStartedAt } from '@/components/sidebar/usePanelSessionStartedAt';
import type { SidebarActivityAction } from '@/components/sidebar/SidebarActivityTicker';
import { useComposeDiffPreviewEnabled } from '@/hooks/use-compose-diff-preview-enabled';
import { useTopNavLabels } from '@/hooks/use-top-nav-labels';
import { useTopNavAlign } from '@/hooks/use-top-nav-align';
import { useTopNavMode } from '@/hooks/use-top-nav-mode';
import { useTopNavQuickLinks } from '@/hooks/use-top-nav-quick-links';
import { getAppNavItem } from '@/lib/navigation/appNavRegistry';
import { useStackMuteActions } from '@/hooks/useMuteRuleActions';
import { useServiceUpdateStatus } from '@/hooks/useServiceUpdateStatus';
import { toast } from '@/components/ui/toast-store';
import { useIsMobile } from '@/hooks/use-is-mobile';
import { MobileTabBar } from './MobileTabBar';
import { MobileMoreMenu } from './MobileMoreMenu';
import { Masthead, type Tone } from './mobile/mobile-ui';
import { MobileDashboard } from './mobile/MobileDashboard';
import { MobileFleet } from './mobile/MobileFleet';
import { MobileGitOps } from './mobile/MobileGitOps';
import { MobileSchedules } from './mobile/MobileSchedules';
import { MobileSettings } from './mobile/MobileSettings';
import { deriveMobileSurface, type MobileView } from './EditorLayout/mobile-surface';
import { useNavigateEventSurface } from './EditorLayout/hooks/useNavigateEventSurface';
import { openPolicySettings } from './EditorLayout/openPolicySettings';
import { useNodeViewQueue } from './EditorLayout/hooks/useNodeViewQueue';
import { BESPOKE_MOBILE_VIEWS } from './EditorLayout/mobile-treatments';
import { CapabilityGate } from './CapabilityGate';
import { HubOnlyGate } from './HubOnlyGate';
import { HydrationTimingPanel } from './HydrationTimingPanel';
import { useDeveloperMode } from '@/hooks/useDeveloperMode';
import { markMilestone } from '@/lib/hydrationTiming';
import type { SectionId } from './settings/types';
import type { NotificationItem } from './dashboard/types';

// These bespoke phone screens reuse the desktop view's component (with a mobile
// branch), code-split exactly like the desktop content path so the heavy chunks
// stay out of the main shell bundle.
const SecurityView = lazy(() => import('./SecurityView').then(m => ({ default: m.SecurityView })));
const AutoUpdateReadinessView = lazy(() => import('./AutoUpdateReadinessView'));
const AppStoreView = lazy(() => import('./AppStoreView').then(m => ({ default: m.AppStoreView })));
const AuditLogView = lazy(() => import('./AuditLogView').then(m => ({ default: m.AuditLogView })));
const ResourcesView = lazy(() => import('./ResourcesView'));
const NetworkingView = lazy(() => import('./networking/NetworkingView').then(m => ({ default: m.NetworkingView })));
const GlobalObservabilityView = lazy(() => import('./GlobalObservabilityView').then(m => ({ default: m.GlobalObservabilityView })));

/**
 * NodeContext records an unfetched or failed /api/meta as an empty capability list, so an
 * empty list means "not confirmed either way", never "confirmed without the capability".
 * Reporting that as 'unsupported' would force the destructive delete default onto a node
 * that may well preserve volumes, so it maps to 'unknown' instead.
 */
/** Masthead labels for non-current hydration states. Keyed by the display
 *  projection so the copy can never drift from the state machine. */
const HYDRATION_MASTHEAD_LABEL: Record<Exclude<HydrationDisplayState, 'current'>, string> = {
  pending: 'Status loading',
  error: 'Status unavailable',
  stale: 'Status stale',
  incomplete: 'Partial status',
};

function resolveDeleteVolumePreservation(capabilities: string[] | undefined): VolumePreservationOnDelete {
  if (capabilities == null || capabilities.length === 0) return 'unknown';
  return capabilities.includes(STACK_DELETE_PRUNE_VOLUMES_CAPABILITY) ? 'supported' : 'unsupported';
}

export default function EditorLayout() {
  const { isAdmin, can, permissions, permissionsStatus } = useAuth();
  const { status: trivy } = useTrivyStatus();
  const { runWithLog, panelState, logRows, healthGate } = useDeployFeedback();
  // Every desktop view except Settings still reserves the card's height on the
  // workspace: this scroll container is the page for ordinary views, and for a
  // self-scrolling view such as Resources it shortens the page so its last
  // rows end above the card. Settings is excluded because it reserves inside
  // its own section scroll, which keeps the panel height SEN-1205 fixed.
  const supportCardVisible = useSupportCardVisibleForLayout();

  // The last live output line captured for a stack while its deploy-feedback
  // session is still streaming, used to enrich a failure record's diagnostics.
  // Guards on both the streaming status and an exact stack-name match, so
  // neither another stack's output nor a finished session's stale line leaks in.
  const getLastDeployOutputLine = useCallback(
    (forStack: string): string | undefined =>
      panelState.status === 'streaming' && panelState.stackName === forStack
        ? logRows.at(-1)?.message
        : undefined,
    [panelState.status, panelState.stackName, logRows],
  );

  const editorState = useEditorViewState();
  const {
    stackMisconfigScanning,
    content, setContent,
    envContent, setEnvContent,
    envExists,
    envInventoryFailed,
    envFiles,
    selectedEnvFile,
    containers,
    containersLoadStatus,
    containersLoadError,
    activeTab, setActiveTab,
    logsMode, setLogsMode,
    logReloadKey,
    gitSourceOpen, setGitSourceOpen,
    gitSourcePendingMap,
    isFileLoading,
    backupInfo,
    isEditing,
    editingCompose, setEditingCompose,
    effectiveServices,
    serviceUpdateInProgress,
  } = editorState;

  const stackListState = useStackListState();
  const {
    selectedFile,
    isLoading,
    stackActions: stackActionMap,
    isScanning,
    searchQuery, setSearchQuery,
    stackStatuses,
    stackSelfFlags,
    stackCounts,
    stackLabelMap,
    filterChip, setFilterChip,
    bulkMode,
    selectedFiles,
    filterCounts,
    chipFilteredFiles,
    remoteResults,
    isStackBusy,
    refreshStacks,
    handleScanStacks,
    scheduleStateInvalidateRefresh,
    toggleBulkMode, toggleSelect, clearSelection, handleBulkAction,
    stackUpdates,
    fetchImageUpdates,
    sidebarIndicators,
    sidebarStackUpdates,
    pinned,
    isCollapsed, toggleCollapse,
    remoteSearchLoading,
    remoteSearchFailedNodes,
    lastActionResult,
    clearActionRecords,
    dismissActionResult,
    files,
    filesNodeId,
    stacksLoadStatus,
    stacksLoadError,
    stacksLoadNodeId,
    hydrationStatus,
    hydrationDisplay,
    actionsReady,
    hydrationReady,
    filterStaleQualifier,
  } = stackListState;

  const { nodes, activeNode, setActiveNode, hasCapability, activeNodeMeta, isLoading: nodesLoading } = useNodes();
  const canOfferVolumeRemoval =
    activeNodeMeta?.capabilities.includes(STACK_DOWN_REMOVE_VOLUMES_CAPABILITY) === true;
  const deleteVolumePreservation = resolveDeleteVolumePreservation(activeNodeMeta?.capabilities);

  // One-shot boot milestone: the app shell has mounted. Developer mode gates the
  // hydration-timing overlay for the active node; it follows node switches.
  useEffect(() => {
    markMilestone('shell_committed');
  }, []);
  const developerMode = useDeveloperMode(activeNode?.id);
  const hydrationOverlay = developerMode ? <HydrationTimingPanel /> : null;

  // Mirror activeNode.id in a ref so async handlers (e.g. CreateStackDialog's
  // post-create handoff) can detect a node switch that happened mid-flight.
  // Closure capture of activeNode would always match the value at handler-creation
  // time and miss the switch.
  const activeNodeIdRef = useRef<number | null>(activeNode?.id ?? null);
  useEffect(() => {
    activeNodeIdRef.current = activeNode?.id ?? null;
  }, [activeNode?.id]);

  const overlayState = useOverlayState();
  const {
    createDialogOpen, setCreateDialogOpen,
  } = overlayState;

  const {
    canReapply: canReapplyCompose,
    reason: reapplyUnavailableReason,
    refresh: refreshReapplyEligibility,
  } = useActiveNodeReapplyEligibility(activeNode?.id);
  const composeReapply = useComposeReapplyAction();
  const isSelfStackSelected = selectedFile ? stackSelfFlags[selectedFile] === true : false;
  // Save & Reapply needs both the self identity AND current status evidence:
  // without authoritative evidence the reapply would run against unknown state.
  // Save Only stays available regardless.
  const canSaveAndReapply =
    actionsReady && resolveCanSaveAndReapply(isAdmin, canReapplyCompose, isSelfStackSelected);
  const reapplySelfTarget: ComposeReapplyTarget | null =
    isAdmin && canReapplyCompose && activeNode
      ? { nodeId: activeNode.id, type: activeNode.type === 'local' ? 'local' : 'remote', name: activeNode.name }
      : null;
  // The dedicated "recreate only the Docker endpoint" action needs a provider
  // this node can replace from here; the confirm itself re-reads the option and
  // explains any refusal.
  const selfEndpointProvider = useEndpointProviderOption(
    isSelfStackSelected && isAdmin ? activeNode?.id ?? null : null,
    isSelfStackSelected && isAdmin,
  );
  // Only the endpoint-only action, so it is offered only when the node can
  // actually leave Sencho running. A node with the older stack-scope answer
  // would otherwise open a "Recreate Docker endpoint" preview that restarts
  // Sencho.
  const canRecreateDockerEndpoint = canSaveAndReapply
    && selfEndpointProvider?.state === 'available'
    && selfEndpointProvider.providerOnly === true;

  // Which mode the create dialog opens on (always empty after import tab removal).
  const [createDialogInitialMode, setCreateDialogInitialMode] = useState<CreateMode>('empty');
  const [adoptDialogOpen, setAdoptDialogOpen] = useState(false);
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);
  const adoptOpenedFromSetupRef = useRef(false);

  const openCreateDialog = useCallback((mode: CreateMode = 'empty') => {
    setCreateDialogInitialMode(mode);
    setCreateDialogOpen(true);
  }, [setCreateDialogOpen]);

  // Other surfaces (the GitOps workplace's "Connect a stack to Git") open the
  // same dialog rather than a second create path. The grant is re-checked
  // here because the event can come from anywhere.
  const canCreateStackRef = useRef(false);
  useEffect(() => {
    canCreateStackRef.current = can('stack:create');
  });
  useEffect(() => {
    const handler = (e: Event) => {
      if (!canCreateStackRef.current) return;
      openCreateDialog((e as CustomEvent<SenchoOpenCreateStackDetail>).detail?.mode ?? 'empty');
    };
    window.addEventListener(SENCHO_OPEN_CREATE_STACK_EVENT, handler);
    return () => window.removeEventListener(SENCHO_OPEN_CREATE_STACK_EVENT, handler);
  }, [openCreateDialog]);

  const openAdoptDialog = useCallback(() => {
    setCreateDialogOpen(false);
    setAdoptDialogOpen(true);
  }, [setCreateDialogOpen]);

  const [diffPreviewEnabled] = useComposeDiffPreviewEnabled();
  const [topNavLabels] = useTopNavLabels();
  const [topNavAlign] = useTopNavAlign();
  const [topNavMode] = useTopNavMode();

  // Use a ref to break the circular dependency:
  // useViewNavigationState needs onNavigateToDashboard -> resetEditorState
  // but stackActions isn't created until after navState
  const resetEditorStateRef = useRef<() => void>(() => {});
  // Mobile state is declared after useStackActions; this ref is assigned once
  // pendingDetailStack / mobileView exist so delete-of-open-stack can flip to
  // the list surface without reordering the hook graph.
  const onDeletedOpenStackRef = useRef<() => void>(() => {});
  // openViewOnNode is declared further down; assigned once it exists.
  const hubOnlyFromRemoteRef = useRef<(apply: () => void) => void>(() => {});
  // A navigate event from any dispatcher brings a phone to its content surface
  // before the view changes; connected once the mobile surface helpers exist.
  const navigateEventSurface = useNavigateEventSurface();

  const navState = useViewNavigationState({
    onNavigateToDashboard: () => resetEditorStateRef.current(),
    onHubOnlyFromRemote: (apply) => hubOnlyFromRemoteRef.current(apply),
    onNavigateEvent: navigateEventSurface.onNavigateEvent,
    hasFleetCapability: hasCapability('fleet'),
    containerLabelsEnabled: hasCapability('container-label-inventory'),
  });
  const {
    activeView, setActiveView,
    settingsSection, setSettingsSection,
    securityTab, setSecurityTab,
    fleetActiveTab, setFleetActiveTab,
    filterNodeId, setFilterNodeId,
    schedulePrefill,
    muteRulePrefill,
    mobileNavOpen, setMobileNavOpen,
    handleOpenSettings,
    handlePrefillConsumed,
    handleMutePrefillConsumed,
    handleNavigate,
    navItems,
    navModel,
    openMuteRulesWithPrefill,
    reachCtx,
    defaultQuickLinkEligibility,
  } = navState;

  // Called after navState so it can be seeded from navState.defaultQuickLinkEligibility
  // (settled, role- and capability-aware defaults) rather than the raw recommended list.
  const { persistedIds: quickLinkIds, addQuickLink, removeQuickLink } = useTopNavQuickLinks(defaultQuickLinkEligibility);

  const visibleQuickLinks = useMemo(() => {
    const candidateSet = new Set(navModel.quickLinkCandidates.map((item) => item.value));
    return quickLinkIds
      .filter((id) => candidateSet.has(id))
      .map((id) => {
        const item = getAppNavItem(id);
        return item ? { value: item.value, label: item.label, icon: item.icon } : null;
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [quickLinkIds, navModel.quickLinkCandidates]);

  // Coalesce a burst of GitOps transitions into one refetch of the derived
  // state. One operation commits several transitions in a row, and a boot-time
  // migration commits a great many, so refetching per event would thrash the
  // API for a picture that only settles at the end. Same 250ms window the stack
  // refresh uses. The ref indirection is needed because stackActions is built
  // below this point.
  const refreshGitOpsRef = useRef<() => void>(() => {});
  const gitopsRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleGitOpsRefresh = useCallback(() => {
    if (gitopsRefreshTimerRef.current) clearTimeout(gitopsRefreshTimerRef.current);
    gitopsRefreshTimerRef.current = setTimeout(() => {
      gitopsRefreshTimerRef.current = null;
      refreshGitOpsRef.current();
    }, 250);
  }, []);
  useEffect(() => () => {
    if (gitopsRefreshTimerRef.current) clearTimeout(gitopsRefreshTimerRef.current);
  }, []);

  const {
    notifications,
    unreportedNodeIds,
    tickerConnected,
    markAllRead,
    markRead,
    deleteNotification,
    clearAllNotifications,
    removeNotificationsForStack,
  } = useNotifications({
    nodes,
    onStateInvalidate: scheduleStateInvalidateRefresh,
    onImageUpdatesChange: fetchImageUpdates,
    onGitOpsChange: scheduleGitOpsRefresh,
  });

  const { stats: containerStats, error: containerStatsError, failures: containerStatsFailures } = useContainerStats(
    containers,
    activeNode?.id ?? null,
  );

  const serviceUpdateStatuses = useServiceUpdateStatus(stackUpdates, selectedFile);
  const serviceUrlsRef = useRef<import('@/lib/serviceUrlResolve').ServiceUrlEntry | null>(null);
  const onStackFilesChangedRef = useRef<() => void>(() => {});
  const selectedFileRef = useRef(selectedFile);
  const canRef = useRef(can);

  const stackActions = useStackActions({
    editorState,
    stackListState,
    navState,
    overlayState,
    activeNode,
    setActiveNode,
    nodes,
    runWithLog,
    getLastDeployOutputLine,
    diffPreviewEnabled,
    hasUpdateGuard: hasCapability('update-guard'),
    hasGuidedExternalNetworkPreflight: hasCapability('guided-external-network-preflight'),
    hasServiceScopedUpdate: hasCapability('service-scoped-update'),
    canEditStack: (stackNameOrFilename) => {
      const stackName = stackNameOrFilename.replace(/\.(ya?ml)$/, '');
      return can('stack:edit', 'stack', stackName, activeNode?.id);
    },
    serviceUrlsRef,
    onStackFilesChanged: () => onStackFilesChangedRef.current(),
    canOfferVolumeRemoval,
    onDeletedOpenStack: () => onDeletedOpenStackRef.current(),
    removeNotificationsForStack,
    isAdmin,
    canReapplyCompose,
    reapplyUnavailableReason,
    refreshReapplyEligibility,
  });

  // Close the loop opened above: the debounced GitOps refresh now has something
  // to call. Assigned every render so it never holds a stale stackActions.
  refreshGitOpsRef.current = () => { void stackActions.refreshGitSourcePending(); };

  // Wire the ref now that stackActions is available
  resetEditorStateRef.current = stackActions.resetEditorState;

  const { entry: serviceUrlEntry, refresh: refreshServiceUrls } = useServiceUrls(activeNode?.id ?? null, selectedFile);
  useEffect(() => {
    selectedFileRef.current = selectedFile;
    activeNodeIdRef.current = activeNode?.id ?? null;
    canRef.current = can;
    serviceUrlsRef.current = serviceUrlEntry;
    onStackFilesChangedRef.current = () => { void refreshServiceUrls(); };
  }, [selectedFile, activeNode?.id, can, serviceUrlEntry, refreshServiceUrls]);

  const renameInFlightRef = useRef(false);
  const [serviceUrlTarget, setServiceUrlTarget] = useState<ServiceUrlDialogTarget | null>(null);
  const [serviceUrlDirty, setServiceUrlDirty] = useState(false);
  const [serviceUrlSaving, setServiceUrlSaving] = useState(false);
  const [serviceUrlVerify, setServiceUrlVerify] = useState<string | null>(null);
  const [serviceUrlEditBlock, setServiceUrlEditBlock] = useState<string | null>(null);
  const [serviceUrlEditBlockId, setServiceUrlEditBlockId] = useState(0);
  // An edit to the open compose buffer can make a refused save possible again.
  const serviceUrlContentSeen = useRef(content);
  if (serviceUrlContentSeen.current !== content) {
    serviceUrlContentSeen.current = content;
    if (serviceUrlEditBlock !== null) setServiceUrlEditBlock(null);
  }
  if (serviceUrlTarget && !sameServiceUrlTarget(serviceUrlTarget, {
    nodeId: activeNode?.id ?? null,
    stackName: selectedFile,
  })) {
    setServiceUrlTarget(null);
    setServiceUrlVerify(null);
    setServiceUrlEditBlock(null);
  }

  const serviceUrlVerifyTarget = useRef<{
    nodeId: number | null;
    stackName: string;
    service: string;
    url: string | null;
  } | null>(null);

  const { syncStale: containersSyncStale, retrySync: retryContainersSync } = useSelectedStackLiveRefresh({
    selectedFile,
    activeNodeId: activeNode?.id,
    isDetailVisible: activeView === 'editor',
    containers,
    composeContent: content,
    containersLoadStatus,
    refreshSelectedContainers: stackActions.refreshSelectedContainers,
  });

  // A failed health gate routes into the existing recovery affordance: record
  // a failure for the stack so RecoveryChip/RecoveryPanel offer the same
  // explicit, user-confirmed rollback as any failed operation. Keyed by gate
  // id so one verdict records exactly once.
  const handledGateRef = useRef<string | null>(null);
  useEffect(() => {
    if (!healthGate || handledGateRef.current === healthGate.gateId) return;
    // Record only on the node the gate ran on. A wrong node or a not-yet-loaded
    // stack file leaves it unhandled (not marked), so the effect retries when the
    // active node returns or the files refresh, recording exactly once.
    const outcome = classifyFailedGate(
      healthGate,
      activeNodeIdRef.current,
      stackListState.filesNodeId,
      stackListState.files,
    );
    if (outcome.kind === 'no-file') {
      console.warn('[HealthGate] no stack file matches failed gate for', healthGate.stackName);
      return;
    }
    if (outcome.kind === 'skip') return;
    handledGateRef.current = healthGate.gateId;
    stackListState.recordActionFailure(outcome.stackFile, {
      action: healthGate.trigger,
      rolledBack: false,
      errorMessage: `Health gate failed: ${healthGate.reason ?? 'containers did not stay healthy after the update'}`,
      startedAt: healthGate.startedAt ?? Date.now(),
      endedAt: Date.now(),
      failure: {
        reason: 'healthcheck_failed',
        label: 'Health gate failed',
        suggestion: 'Check the container logs; roll back if the previous version was healthy.',
      },
    });
  }, [healthGate, stackListState.files, stackListState.filesNodeId, stackListState.recordActionFailure]);

  const buildMenuCtx = useSidebarContextMenu({
    stackListState,
    navState,
    overlayState,
    stackActions,
    activeNode,
    isAdmin,
    can,
    serviceUrlEntry,
  });

  const {
    pendingStackLoadRef,
    pendingLogsRef,
  } = stackActions;
  // Cross-node "open this node's <view>" requests (a Fleet networking signal, a
  // Readiness security finding). Mirrors pendingStackLoadRef: setActiveNode
  // first, then the node-settled effect below opens the view once activeNode
  // actually reflects the target, so the view never briefly mounts and fetches
  // against the previous node.
  const {
    openViewOnNode, takeQueuedView, dropQueuedView, parkForConfirmation,
  } = useNodeViewQueue({ nodes, activeNode, setActiveNode });

  const panelStartedAt = usePanelSessionStartedAt(panelState);

  const nextAutoUpdateRunAt = useNextAutoUpdateRun();
  const activitySummary = useSidebarActivitySummary({
    notifications,
    tickerConnected,
    panelState,
    panelStartedAt,
    nextAutoUpdateRunAt,
  });

  const loadingAction = selectedFile ? (stackActionMap[selectedFile] ?? null) : null;
  const stackName = selectedFile || '';
  const stackDisplayName = selectedFile ? selectedFile.replace(/\.(yml|yaml)$/, '') : '';
  const stackMuteActions = useStackMuteActions(stackDisplayName, openMuteRulesWithPrefill);

  const { isDarkMode } = useTheme();
  const { buildInfo } = useBuildInfo();

  // ---- Mobile shell (below md) ---------------------------------------------
  // Desktop renders the persistent sidebar + workspace untouched. On a phone we
  // show exactly one surface at a time: the stack list, a top-level view, or a
  // full-screen stack detail. `mobileView` is explicit state, decoupled from
  // `activeView`, so 'dashboard' still maps to HomeDashboard everywhere.
  const isMobile = useIsMobile();
  const { sidebarMode, sidebarWidth, setSidebarWidth } = useSidebarLayout();
  const [mobileView, setMobileView] = useState<MobileView>('list');
  const [mobileSettingsSection, setMobileSettingsSection] = useState<SectionId | null>(null);
  // Optimistically flip to the detail surface the instant a row is tapped,
  // before loadFile's fetch resolves selectedFile; cleared once it settles.
  const [pendingDetailStack, setPendingDetailStack] = useState<string | null>(null);
  const [pendingAnatomyTab, setPendingAnatomyTab] = useState<'networking' | 'doctor' | 'dossier' | 'drift' | undefined>();
  // Set by the 'git' open-stack destination; the panel opens only once the
  // requested stack has actually loaded, so a cross-node hop (or a canceled
  // dirty-editor switch) never opens it against the stack that was selected
  // before the request.
  const [pendingGitPanelStack, setPendingGitPanelStack] = useState<string | null>(null);
  // The notification bell popover is shell-owned so the Home alert preview can
  // open the same canonical surface.
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  onDeletedOpenStackRef.current = () => {
    setPendingDetailStack(null);
    setMobileView('list');
  };

  const { surface: mobileSurface, detailReady, detailOpen } = deriveMobileSurface({
    activeView,
    selectedFile,
    mobileView,
    pendingDetailStack,
  });

  const { retryFrozenRoute, urlHydratingStack, routeDetailError } = useUrlSync({
    nodes,
    nodesLoaded: !nodesLoading,
    activeNode,
    setActiveNode,
    activeView,
    setActiveView,
    settingsSection,
    setSettingsSection,
    securityTab,
    setSecurityTab,
    fleetActiveTab,
    setFleetActiveTab,
    filterNodeId,
    setFilterNodeId,
    selectedFile,
    files,
    filesNodeId,
    stacksLoadStatus,
    stacksLoadNodeId,
    isFileLoading,
    activeTab,
    setActiveTab,
    editingCompose,
    setEditingCompose,
    selectedEnvFile,
    envFiles,
    loadFileForRoute: stackActions.loadFileForRoute,
    changeEnvFile: stackActions.changeEnvFile,
    applyEditorRouteState: stackActions.applyEditorRouteState,
    refreshStacks,
    reachCtx,
    isMobile,
    mobileSurface,
    setMobileSurface: (surface) => {
      if (surface === 'list') setMobileView('list');
      else if (surface === 'content') setMobileView('content');
    },
    mobileSettingsSection,
    setMobileSettingsSection,
    setPendingDetailStack,
    attemptPopstateNavigation: stackActions.attemptPopstateNavigation,
  });

  useEffect(() => {
    if (shouldClearPendingDetailStack({
      pendingDetailStack,
      detailReady,
      isFileLoading,
      stacksLoadStatus,
      urlHydratingStack,
      routeDetailError,
    })) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPendingDetailStack(null);
    }
  }, [pendingDetailStack, detailReady, isFileLoading, stacksLoadStatus, urlHydratingStack, routeDetailError]);

  useEffect(() => {
    if (pendingAnatomyTab && selectedFile && !isFileLoading) {
      const timer = window.setTimeout(() => setPendingAnatomyTab(undefined), 0);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [isFileLoading, pendingAnatomyTab, selectedFile]);

  useEffect(() => {
    if (pendingGitPanelStack === null || selectedFile !== pendingGitPanelStack || isFileLoading) return undefined;
    const timer = window.setTimeout(() => {
      setPendingGitPanelStack(null);
      setGitSourceOpen(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [pendingGitPanelStack, selectedFile, isFileLoading, setGitSourceOpen]);

  // A phone shows one surface at a time, so every mobile navigation tears down
  // the current detail and switches surfaces, guarding a dirty editor first.
  // `then` runs the destination-specific work (navigate to a view, open
  // settings) after the surface flips.
  const leaveToMobileSurface = (target: MobileView, then?: () => void) => {
    stackActions.attemptLeaveEditor(() => {
      stackActions.resetEditorState();
      setPendingDetailStack(null);
      setMobileView(target);
      then?.();
    });
  };

  navigateEventSurface.connect(isMobile, (then) => leaveToMobileSurface('content', then));

  const goToMobileList = () => leaveToMobileSurface('list');
  const navigateMobileAware = (view: string) => leaveToMobileSurface('content', () => handleNavigate(view));
  const openSettingsMobileAware = (section?: SectionId) =>
    leaveToMobileSurface('content', () => handleOpenSettings(section));

  // Settings navigation from outside the bottom bar (profile menu, node
  // switcher, dashboard config links). On mobile it flips to the content
  // surface so the section is actually shown instead of leaving the user on
  // the stack list; on desktop it is the plain open.
  const openSettings = (section?: SectionId) =>
    (isMobile ? openSettingsMobileAware(section) : handleOpenSettings(section));

  // Tapping a stack row on mobile flips to the detail surface immediately.
  const handleSelectStack = (file: string) => {
    if (isMobile) setPendingDetailStack(file);
    void stackActions.loadFile(file);
  };

  const handleStackHealthNavigate = (target: StackHealthNavTarget) => {
    const node: Node = nodes.find((n) => n.id === target.node.id) ?? target.node;
    if (isMobile) setPendingDetailStack(target.file);
    applyStackHealthNavigate({ node, file: target.file }, activeNode?.id, {
      loadFileOnNode: (targetNode, file) => {
        void stackActions.loadFileOnNode(targetNode, file);
      },
      pendingStackLoadRef,
      setActiveNode,
    });
  };

  // Open a specific stack on a node (from Fleet): load it directly if that node
  // is already active, else stash it and switch nodes (the node-switch effect
  // loads the pending stack once the registry settles). Mobile shows the
  // optimistic detail surface immediately.
  const [pendingEndpointRefusal, setPendingEndpointRefusal] = useState<PendingEndpointRefusal | null>(null);

  const handleFleetNavigateToNode = (
    nodeId: number,
    stackName: string,
    destination: SenchoOpenStackDetail['destination'] = 'stack',
    endpointRefusal?: SenchoOpenStackDetail['endpointRefusal'],
  ) => {
    const node = nodes.find(n => n.id === nodeId);
    if (!node) {
      setPendingEndpointRefusal(null);
      return;
    }
    // A refusal is bound to the node and stack it named. It is opened only once
    // that stack is actually the active selection (see the effect below), so a
    // node-switch or a canceled dirty-editor prompt cannot retarget it.
    setPendingEndpointRefusal(endpointRefusal ? { nodeId, stackName, refusal: endpointRefusal } : null);
    setPendingAnatomyTab(
      destination === 'anatomy-networking' ? 'networking'
        : destination === 'doctor' ? 'doctor'
        : destination === 'dossier' ? 'dossier'
        : destination === 'drift' ? 'drift'
        : undefined,
    );
    if (destination === 'git') setPendingGitPanelStack(stackName);
    if (isMobile) setPendingDetailStack(stackName);
    if (activeNode?.id === nodeId) {
      void stackActions.loadFile(stackName);
    } else {
      pendingStackLoadRef.current = stackName;
      setActiveNode(node);
    }
  };

  // Open a stack from another surface (e.g. a Resources network card). Reuses
  // the Fleet navigation, which loads the stack on its node (switching nodes if
  // needed) and flips to the editor view. A latest-ref keeps the window handler
  // current without re-subscribing every render.
  const openStackFromEventRef = useRef(handleFleetNavigateToNode);
  useEffect(() => { openStackFromEventRef.current = handleFleetNavigateToNode; });
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<SenchoOpenStackDetail>).detail;
      if (detail) openStackFromEventRef.current(detail.nodeId, detail.stackName, detail.destination, detail.endpointRefusal);
    };
    window.addEventListener(SENCHO_OPEN_STACK_EVENT, handler);
    return () => window.removeEventListener(SENCHO_OPEN_STACK_EVENT, handler);
  }, []);

  // Open the Docker endpoint handoff only for the stack the refusal named and
  // only after it has loaded, so an eligible refusal reaches the same preview
  // without being applied to another stack or node.
  useEffect(() => {
    const loaded = loadedEndpointRefusal(
      pendingEndpointRefusal,
      activeNode?.id ?? null,
      files,
      selectedFile,
      isFileLoading,
    );
    if (!loaded || !pendingEndpointRefusal) return;
    const refusal = pendingEndpointRefusal.refusal;
    const nodeName = activeNode?.name ?? null;
    const nodeType = activeNode?.type === 'local' ? 'local' : 'remote';
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the handoff is consumed once its target has loaded
    setPendingEndpointRefusal(null);
    overlayState.openDockerEndpointProtected({
      ...refusal,
      nodeId: loaded.nodeId,
      nodeName,
      nodeType,
      stackFile: loaded.stackFile,
    });
  }, [pendingEndpointRefusal, activeNode, files, selectedFile, isFileLoading, overlayState.openDockerEndpointProtected]);

  // A hub-only destination (GitOps, Fleet, ...) asked for from a remote node,
  // e.g. a stack's Git indicator: switch to the hub, then open it there, the
  // same way Home reaches Fleet from a remote node.
  useEffect(() => {
    hubOnlyFromRemoteRef.current = (apply) => {
      const hub = nodes.find(n => n.type === 'local');
      if (!hub) {
        toast.error('This view lives on the hub, which is not available yet.');
        return;
      }
      // Announced once the switch lands: an unsaved-changes guard can revert it.
      openViewOnNode(hub.id, () => {
        apply();
        toast.info(`Switched to ${hub.name}: this view lives on the hub.`);
      });
    };
  });
  const handleOpenNodeNetworking = (nodeId: number) => {
    openViewOnNode(nodeId, () => setActiveView('networking'));
  };
  const handleOpenPolicySettings = (nodeId: number | null) => openPolicySettings({
    nodeId,
    nodes,
    openViewOnNode,
    onNodeMissing: () => toast.error('That node is no longer registered.'),
  });
  const handleOpenNodeSecurity = (nodeId: number, tab: SecurityTab | null) => {
    openViewOnNode(nodeId, () => {
      setSecurityTab(tab ?? 'overview');
      setActiveView('security');
    });
  };

  // "Inspect" a node from the mobile Fleet screen: switch to it and land on its
  // stack list.
  const handleInspectNode = (nodeId: number) => {
    const node = nodes.find(n => n.id === nodeId);
    if (!node) return;
    if (activeNode?.id !== nodeId) setActiveNode(node);
    goToMobileList();
  };

  // Hamburger / command-palette navigation is mobile-aware so it collapses the
  // current surface and honors the unsaved-changes guard; desktop is untouched.
  const navHandler = isMobile ? navigateMobileAware : handleNavigate;

  // Sidebar activity actions navigate to top-level views. On mobile they must
  // flip the surface to content (otherwise the user stays on the stack list);
  // on desktop they set the view directly as before.
  const handleActivityAction = useCallback((action: SidebarActivityAction) => {
    switch (action.kind) {
      case 'open-stack-notification':
        stackActions.navigateToNotification(action.summary.notif);
        return;
      case 'open-auto-updates':
        if (isMobile) navigateMobileAware('auto-updates');
        else setActiveView('auto-updates');
        return;
      case 'open-activity':
        if (isMobile) navigateMobileAware('global-observability');
        else setActiveView('global-observability');
        return;
      case 'noop':
        return;
    }
  }, [stackActions, setActiveView, isMobile, navigateMobileAware]);

  // Every hand-off out of Home (stack, alert, heartbeat, restart, and
  // configuration rows) plus the Fleet update sheet, which the bell and the
  // stack view also open. Fleet and Security hops to another node arm a pending
  // intent that the node-settled effect runs; stack rows use the pending stack load.
  const {
    homeNavigation,
    openFleetUpdates,
    fleetNodeIntent,
    onFleetNodeIntentConsumed,
    fleetUpdatesIntent,
    onFleetUpdatesIntentConsumed,
    takePendingNodeIntent,
  } = useHomeNavigation({
    nodes,
    activeNode,
    setActiveNode,
    reachCtx,
    can,
    isMobile,
    navigateMobileAware,
    handleNavigate,
    setActiveView,
    setSecurityTab,
    openSettings,
    toStack: handleStackHealthNavigate,
    openStackOnNode: handleFleetNavigateToNode,
    pendingLogsRef,
    openNotifications: () => setNotificationsOpen(true),
  });

  // Notification navigation: node_update_available notifications route to the
  // Fleet view (switching to the hub first when a remote node is active) and
  // open the Node Updates sheet on desktop.
  const handleNotificationNavigate = useCallback((notif: NotificationItem) => {
    if (notif.category === 'node_update_available') {
      openFleetUpdates('nodes');
      return;
    }
    stackActions.navigateToNotification(notif);
  }, [openFleetUpdates, stackActions]);

  const handleNotificationNavigateChangelog = useCallback(
    () => openFleetUpdates('changelog'),
    [openFleetUpdates],
  );

  const verifySavedUrl = useCallback(async (captured: {
    nodeId: number | null;
    stackName: string;
    service: string;
    url: string | null;
  }) => {
    const stillHere = () => selectedFileRef.current === captured.stackName && activeNodeIdRef.current === captured.nodeId;
    let next;
    try {
      next = await refreshServiceUrls();
    } catch (error) {
      console.error('Failed to verify service URL:', error);
      if (stillHere()) setServiceUrlVerify('The file was saved, but the URL could not be verified.');
      return;
    }
    if (!stillHere()) return;
    const effective = next?.status === 'ready' ? (serviceKeyGet(next.serviceUrls, captured.service) ?? null) : undefined;
    if (next?.status === 'ready' && effective === captured.url) {
      toast.success(captured.url ? 'Service URL saved.' : 'Service URL cleared.');
      setServiceUrlTarget(null);
      setServiceUrlVerify(null);
      return;
    }
    const detail = typeof effective === 'string' ? ` Effective URL: ${effective}.` : '';
    setServiceUrlVerify(`The file was saved, but the URL could not be verified.${detail}`);
  }, [refreshServiceUrls]);

  const commitServiceUrl = useCallback(async (url: string | null) => {
    const opened = serviceUrlTarget;
    if (!opened) return;
    const current = { nodeId: activeNode?.id ?? null, stackName: selectedFile };
    if (!sameServiceUrlTarget(opened, current)) {
      setServiceUrlTarget(null);
      toast.error('This stack is no longer open, so the URL was not saved.');
      return;
    }
    const stackKey = opened.stackName.replace(/\.(ya?ml)$/, '');
    if (!can('stack:edit', 'stack', stackKey, opened.nodeId)) {
      toast.error('You cannot edit this stack.');
      return;
    }
    // Clearing has its own authority: an earlier file, the open file's include,
    // or an inherited service can still supply the label after the direct one is
    // removed, so only the matching guard for the requested operation applies.
    const refuseEdit = (message: string) => {
      setServiceUrlEditBlock(message);
      setServiceUrlEditBlockId((id) => id + 1);
    };
    const blocked = serviceUrlSaveBlockedMessage(serviceUrlEntry, opened.serviceName, url);
    if (blocked) {
      refuseEdit(blocked);
      return;
    }
    let patched: ReturnType<typeof patchServiceUrlLabel>;
    try {
      patched = patchServiceUrlLabel(content, opened.serviceName, url);
    } catch (error) {
      console.error('Failed to update the service URL label:', error);
      toast.error('The compose file could not be updated.');
      return;
    }
    if (!patched.ok) {
      refuseEdit(patched.reason === 'missing-service'
        ? 'That service is defined in another compose file.'
        : patched.reason === 'unsupported'
          ? 'The URL cannot be changed here without changing other parts of this compose file. Edit the label in the editor instead.'
          : 'The compose file could not be updated.');
      return;
    }
    const captured = {
      stackName: opened.stackName,
      nodeId: opened.nodeId,
      etag: editorState.composeEtag,
      filename: editorState.composeFilename,
      service: opened.serviceName,
      url,
      content: patched.yaml,
    };
    const write = async () => {
      if (!canRef.current('stack:edit', 'stack', stackKey, captured.nodeId)) {
        toast.error('You cannot edit this stack.');
        return;
      }
      if (selectedFileRef.current !== captured.stackName || activeNodeIdRef.current !== captured.nodeId) {
        toast.error('This stack is no longer open, so the URL was not saved.');
        return;
      }
      setServiceUrlSaving(true);
      try {
        // Re-read the source authority from disk before writing: the anatomy
        // entry held in state may be older than the compose files themselves.
        // This orders the check, it does not lock the files; a later chain file
        // changed mid-write is caught by the post-save verification instead.
        const fresh = await refreshServiceUrls();
        const freshBlocked = serviceUrlSaveBlockedMessage(fresh, opened.serviceName, url);
        if (freshBlocked) {
          refuseEdit(freshBlocked);
          return;
        }
        const result = await commitServiceUrlWrite(
          captured.content,
          () => stackActions.saveComposeContent({
            content: captured.content,
            stackName: captured.stackName,
            nodeId: captured.nodeId,
            etag: captured.etag,
            filename: captured.filename,
          }),
          (next) => {
            if (selectedFileRef.current !== captured.stackName || activeNodeIdRef.current !== captured.nodeId) return;
            setContent(next);
          },
        );
        if (!result.ok) {
          if (result.conflict && result.code === 'compose_source_changed'
            && selectedFileRef.current === captured.stackName
            && activeNodeIdRef.current === captured.nodeId) {
            const reload = confirmComposeSourceReload(message => window.confirm(message));
            if (reload) {
              setContent(result.currentContent);
              editorState.setOriginalContent(result.currentContent);
              editorState.setComposeEtag(result.etag);
              editorState.setComposeFilename(result.filename);
              setServiceUrlTarget(null);
              toast.info('Reloaded the current compose file.');
              void refreshServiceUrls();
            } else {
              toast.error('The compose file on disk changed, so the URL was not saved.');
            }
            return;
          }
          toast.error(result.conflict
            ? 'The compose file changed before it could be saved.'
            : result.error);
          return;
        }
        if (selectedFileRef.current !== captured.stackName || activeNodeIdRef.current !== captured.nodeId) return;
        await verifySavedUrl(captured);
        serviceUrlVerifyTarget.current = captured;
      } finally {
        setServiceUrlSaving(false);
      }
    };
    if (diffPreviewEnabled && patched.yaml !== editorState.originalContent) {
      overlayState.setDiffPreview({
        mode: 'save',
        language: 'yaml',
        original: editorState.originalContent,
        modified: patched.yaml,
        fileName: editorState.composeFilename || 'compose.yaml',
        onConfirm: write,
      });
      return;
    }
    await write();
  }, [
    activeNode?.id,
    can,
    content,
    serviceUrlEntry,
    diffPreviewEnabled,
    editorState.composeEtag,
    editorState.composeFilename,
    editorState.originalContent,
    overlayState,
    refreshServiceUrls,
    selectedFile,
    serviceUrlTarget,
    setContent,
    stackActions,
    verifySavedUrl,
  ]);

  /**
   * Rename the retired link label on one service to `io.sencho.url` in the open
   * compose file. Same write path as the link editor (etag, source-changed reload,
   * optional diff preview); success means the node no longer reports the old label.
   */
  const renameRetiredServiceUrl = useCallback(async (serviceName: string) => {
    if (!selectedFile) return;
    const captured = { stackName: selectedFile, nodeId: activeNode?.id ?? null };
    const stackKey = captured.stackName.replace(/\.(ya?ml)$/, '');
    const plan = planRetiredUrlRename({
      content,
      originalContent: editorState.originalContent,
      canEdit: can('stack:edit', 'stack', stackKey, captured.nodeId),
      service: serviceName,
    });
    if (!plan.ok) {
      toast.error(plan.message);
      return;
    }
    const nextContent = plan.next;
    const etag = editorState.composeEtag;
    const filename = editorState.composeFilename;
    const stillOpen = () => selectedFileRef.current === captured.stackName && activeNodeIdRef.current === captured.nodeId;
    const write = async () => {
      if (!canRef.current('stack:edit', 'stack', stackKey, captured.nodeId)) {
        toast.error('You cannot edit this stack.');
        return;
      }
      if (!stillOpen()) {
        toast.error('This stack is no longer open, so the label was not renamed.');
        return;
      }
      const run = await runRetiredRename({
        inFlight: renameInFlightRef,
        nextContent,
        service: serviceName,
        save: () => stackActions.saveComposeContent({
          content: nextContent,
          stackName: captured.stackName,
          nodeId: captured.nodeId,
          etag,
          filename,
        }),
        applyContent: (next) => { if (stillOpen()) setContent(next); },
        isCurrent: stillOpen,
        refresh: refreshServiceUrls,
        refetch: () => fetchServiceUrlEntry(captured.nodeId, captured.stackName),
      });
      if (run.status === 'busy') {
        toast.info('A rename is already in progress.');
      } else if (run.status === 'save-threw') {
        toast.error('The label could not be renamed.');
      } else if (run.status === 'save-refused') {
        const { result } = run;
        if (result.conflict && result.code === 'compose_source_changed' && stillOpen()) {
          if (confirmComposeSourceReload(message => window.confirm(message))) {
            setContent(result.currentContent);
            editorState.setOriginalContent(result.currentContent);
            editorState.setComposeEtag(result.etag);
            editorState.setComposeFilename(result.filename);
            toast.info('Reloaded the current compose file.');
            void refreshServiceUrls();
          } else {
            toast.error('The compose file on disk changed, so the label was not renamed.');
          }
          return;
        }
        toast.error(result.conflict ? 'The compose file changed before it could be saved.' : result.error);
      } else if (run.current) {
        if (run.verified) toast.success('The link now comes from io.sencho.url.');
        else toast.error('The file was saved, but the rename could not be verified.');
      }
    };
    if (diffPreviewEnabled) {
      overlayState.setDiffPreview({
        mode: 'save',
        language: 'yaml',
        original: editorState.originalContent,
        modified: nextContent,
        fileName: filename || 'compose.yaml',
        onConfirm: write,
      });
      return;
    }
    await write();
  }, [
    activeNode?.id,
    can,
    content,
    diffPreviewEnabled,
    editorState,
    overlayState,
    refreshServiceUrls,
    selectedFile,
    setContent,
    stackActions,
  ]);

  const renderEditor = (headerActions?: ReactNode) => (
    <>
    <EditorView
      headerActions={headerActions}
      requestedAnatomyTab={pendingAnatomyTab}
      stackName={stackName}
      isDarkMode={isDarkMode}
      containers={containers}
      containersLoadStatus={containersLoadStatus}
      containersLoadError={containersLoadError}
      onRetryContainersLoad={() => { void stackActions.retryContainersLoad(); }}
      containersSyncStale={containersSyncStale}
      onRetrySync={retryContainersSync}
      containerStats={containerStats}
      containerStatsError={containerStatsError}
      containerStatsFailures={containerStatsFailures}
      content={content}
      envContent={envContent}
      envExists={envExists}
      envInventoryFailed={envInventoryFailed}
      envFiles={envFiles}
      selectedEnvFile={selectedEnvFile}
      isFileLoading={isFileLoading}
      backupInfo={backupInfo}
      gitSourcePendingMap={gitSourcePendingMap}
      notifications={notifications}
      activeTab={activeTab}
      isEditing={isEditing}
      editingCompose={editingCompose}
      logsMode={logsMode}
      logReloadKey={logReloadKey}
      loadingAction={loadingAction}
      stackMisconfigScanning={stackMisconfigScanning}
      can={can}
      isAdmin={isAdmin}
      trivy={trivy}
      activeNode={activeNode}
      deployStack={stackActions.deployStack}
      restartStack={stackActions.restartStack}
      stopStack={stackActions.stopStack}
      updateStack={stackActions.updateStack}
      rollbackStack={stackActions.rollbackStack}
      scanStackConfig={stackActions.scanStackConfig}
      openComposeEditor={stackActions.openComposeEditor}
      openAuthoredLocation={stackActions.openAuthoredLocation}
      pendingReveal={editorState.pendingReveal}
      onRevealApplied={() => editorState.setPendingReveal(null)}
      closeComposeEditor={stackActions.closeComposeEditor}
      requestSave={stackActions.requestSave}
      requestSaveAndDeploy={stackActions.requestSaveAndDeploy}
      requestSaveAndPullImages={stackActions.requestSaveAndPullImages}
      discardChanges={stackActions.discardChanges}
      setContent={setContent}
      setEnvContent={setEnvContent}
      changeEnvFile={stackActions.changeEnvFile}
      openLogViewer={stackActions.openLogViewer}
      openBashModal={stackActions.openBashModal}
      onInspectImage={selectedFile && activeNode?.id != null ? stackActions.openInspectImage : undefined}
      onOpenMonitor={stackName ? () => overlayState.openAlertSheet(stackName) : undefined}
      onOpenServiceMonitor={stackName
        ? (serviceName) => overlayState.openAlertSheet(stackName, { serviceName })
        : undefined}
      serviceAction={stackActions.serviceAction}
      effectiveServices={effectiveServices}
      serviceUpdateStatuses={serviceUpdateStatuses}
      serviceUpdateInProgress={serviceUpdateInProgress}
      onRequestServiceUpdate={(serviceName, mode) => {
        if (!selectedFile) return;
        void stackActions.requestServiceUpdate(selectedFile, serviceName, mode);
      }}
      serviceUrlEntry={serviceUrlEntry}
      onEditServiceUrl={(serviceName) => {
        if (!selectedFile) return;
        setServiceUrlDirty(content !== editorState.originalContent);
        setServiceUrlVerify(null);
        setServiceUrlEditBlock(null);
        setServiceUrlTarget({
          nodeId: activeNode?.id ?? null,
          stackName: selectedFile,
          serviceName,
        });
      }}
      onRenameRetiredUrl={(serviceName) => { void renameRetiredServiceUrl(serviceName); }}
      onRetryServiceUrls={() => { void refreshServiceUrls(); }}
      setActiveTab={setActiveTab}
      setLogsMode={setLogsMode}
      setEditingCompose={setEditingCompose}
      setGitSourceOpen={setGitSourceOpen}
      requestDeleteStack={stackActions.requestDeleteStack}
      requestTakeDownStack={stackActions.requestTakeDownStack}
      showTakeDown={selectedFile ? stackActions.getStackMenuVisibility(selectedFile).showTakeDown : false}
      isSelfStack={isSelfStackSelected}
      actionsReady={actionsReady}
      canSaveAndReapply={canSaveAndReapply}
      onRecreateDockerEndpoint={canRecreateDockerEndpoint && selectedFile && reapplySelfTarget ? async () => {
        // The offer was computed from a cached answer; confirm it at the click.
        if (!(await stackActions.verifyReapplyEligibility())) return;
        overlayState.setComposeReapplyCapture({
          nodeId: reapplySelfTarget.nodeId,
          nodeType: reapplySelfTarget.type,
          nodeName: reapplySelfTarget.name,
          stackFile: selectedFile,
          initialScope: 'only',
        });
      } : undefined}
      recoveryResult={selectedFile ? lastActionResult[selectedFile] : undefined}
      onRefreshState={async () => {
        if (!selectedFile) return;
        const name = selectedFile.replace(/\.(yml|yaml)$/, '');
        const outcome = await stackActions.refreshSelectedContainers(name, selectedFile);
        await refreshStacks(true);
        if (outcome === 'ok') toast.success('Refreshed container state.');
        else if (outcome === 'failed') toast.error('Could not refresh container state.');
      }}
      onDismissRecovery={() => { if (selectedFile) dismissActionResult(selectedFile); }}
      panelStartedAt={panelStartedAt}
      onMobileBack={goToMobileList}
      onCloseEditor={() => stackActions.attemptLeaveEditor(() => stackActions.closeComposeEditor())}
      hasUnsavedChanges={stackActions.hasUnsavedChanges}
      stackMuteActions={selectedFile ? stackMuteActions : undefined}
    />
    <ServiceUrlModal
      key={serviceUrlTarget ? `${serviceUrlTarget.nodeId}:${serviceUrlTarget.stackName}:${serviceUrlTarget.serviceName}` : 'closed'}
      open={serviceUrlTarget !== null}
      serviceName={serviceUrlTarget?.serviceName ?? ''}
      initialUrl={serviceUrlTarget && serviceUrlEntry?.status === 'ready'
        ? (serviceKeyGet(serviceUrlEntry.serviceUrls, serviceUrlTarget.serviceName) ?? '')
        : ''}
      dirty={serviceUrlDirty}
      saving={serviceUrlSaving}
      verifyMessage={serviceUrlVerify}
      clearBlockedMessage={serviceUrlTarget
        ? serviceUrlClearBlockedMessage(serviceUrlClearState(serviceUrlEntry, serviceUrlTarget.serviceName))
        : null}
      editBlockedMessage={serviceUrlEditBlock}
      editBlockId={serviceUrlEditBlockId}
      onOpenChange={(open) => {
        if (!open && !serviceUrlSaving) {
          setServiceUrlTarget(null);
          setServiceUrlVerify(null);
          setServiceUrlEditBlock(null);
        }
      }}
      onSave={(url) => { void commitServiceUrl(url); }}
      onRetryVerify={() => {
        const captured = serviceUrlVerifyTarget.current;
        if (captured) void verifySavedUrl(captured);
      }}
    />
    </>
  );

  // Track the last "committed" node id so the node-switch dirty guard can
  // detect an actual switch (vs the initial mount or an internal revert).
  const lastSeenNodeIdRef = useRef<number | null>(activeNode?.id ?? null);
  // Set true when we revert activeNode after stashing a pending switch, so the
  // re-fire of this effect on the reverted id is a no-op.
  const revertingNodeSwitchRef = useRef(false);

  // Re-fetch stacks whenever the active node changes (or becomes available on mount).
  // Also clears any stale editor/container state that belonged to the previous node.
  useEffect(() => {
    if (revertingNodeSwitchRef.current) {
      revertingNodeSwitchRef.current = false;
      return;
    }
    if (!activeNode) return;

    const previousId = lastSeenNodeIdRef.current;
    const isRealSwitch = previousId !== null && previousId !== activeNode.id;

    const previousNode = nodes.find(n => n.id === previousId);

    // An unsaved-changes prompt is already open (a parked node switch, a stack
    // load, or a stashed leave or back navigation). Ignore any further activeNode
    // change until the user resolves it: revert, leaving the prompt with the
    // navigation it was opened for. A view queued for the ignored switch is
    // dropped, and if there was one the operator is told it was not followed.
    // With no previous node to revert to, the switch lands and falls through to
    // the discard path below.
    if (isRealSwitch && previousNode
      && (overlayState.pendingUnsavedLoad !== null || overlayState.pendingLeaveAction !== null)) {
      if (dropQueuedView()) {
        toast.info('Answer the unsaved-changes prompt first; the link was not followed.');
      }
      revertingNodeSwitchRef.current = true;
      setActiveNode(previousNode);
      return;
    }

    if (isRealSwitch && stackActions.hasUnsavedChanges()) {
      if (previousNode) {
        // Stash the attempted node + open the unsaved-changes dialog via the
        // existing pendingUnsavedLoad/Node fields. Revert activeNode back to
        // the previous node; the revertingNodeSwitchRef makes the resulting
        // effect fire a no-op so dirty content survives.
        overlayState.setPendingUnsavedNode(activeNode);
        overlayState.setPendingUnsavedLoad(NODE_SWITCH_PENDING_TOKEN);
        overlayState.setPendingLoadOptions(null);
        // A view queued for this switch waits with the confirmation: accepting
        // it re-queues the view and finishes the switch, cancelling drops it.
        const resumeSwitch = parkForConfirmation(activeNode);
        if (resumeSwitch) overlayState.setPendingLeaveAction({ run: resumeSwitch });
        revertingNodeSwitchRef.current = true;
        setActiveNode(previousNode);
        return;
      }
      // Previous node is no longer reachable from the nodes list (deleted or
      // dropped from the registry). We cannot revert, so the unsaved edits
      // will be lost. Warn the operator before the wipe so the loss is at
      // least visible.
      toast.warning('Unsaved changes were discarded: the previous node is no longer available.');
    }

    lastSeenNodeIdRef.current = activeNode.id;

    const pendingStack = pendingStackLoadRef.current;
    pendingStackLoadRef.current = null;
    const pendingNodeView = takeQueuedView();

    stackActions.resetEditorState();
    // Stack filenames can repeat across nodes; drop the previous node's failure
    // records so a stale recovery panel cannot surface on the new node.
    clearActionRecords();

    const settle = resolveNodeSettleAction({
      settledNodeId: activeNode.id,
      isRealSwitch,
      pendingStack,
      pendingNodeIntent: takePendingNodeIntent(activeNode.id),
      pendingNodeView,
    });
    switch (settle.kind) {
      case 'load-stack': void stackActions.loadFile(settle.stackName); break;
      case 'run-intent': settle.run(); break;
      case 'open-node-view': settle.open(); break;
      case 'go-home': setActiveView('dashboard'); break;
      case 'none': break;
    }

    refreshStacks();
    void stackActions.refreshGitSourcePending();
  }, [activeNode?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Resolve a pending container name (from notification click) to a live
  // container id once the target stack's container list loads, then dispatch
  // the logs event. Only consume when the current stack matches the pending
  // target — prevents a canceled unsaved-load from leaking the pending name
  // into an unrelated container refresh. Container ids churn across
  // recreations, so we store the name and resolve here instead of storing an
  // id at dispatch time.
  useEffect(() => {
    const pending = pendingLogsRef.current;
    if (!pending || selectedFile !== pending.stackName || containers.length === 0) return;
    pendingLogsRef.current = null;
    const match = containers.find(c =>
      (c.Names ?? []).some(n => n.replace(/^\//, '') === pending.containerName),
    );
    if (match) {
      window.dispatchEvent(new CustomEvent<SenchoOpenLogsDetail>(SENCHO_OPEN_LOGS_EVENT, {
        detail: { containerId: match.Id, containerName: pending.containerName },
      }));
    }
  }, [containers, selectedFile]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (permissions === null) return;
    if (adoptOpenedFromSetupRef.current) return;
    try {
      const raw = sessionStorage.getItem('sencho:post-setup');
      if (!raw) return;
      sessionStorage.removeItem('sencho:post-setup');
      const parsed = JSON.parse(raw) as { openAdopt?: boolean };
      if (parsed.openAdopt && can('stack:create')) {
        adoptOpenedFromSetupRef.current = true;
        setAdoptDialogOpen(true);
      }
    } catch {
      // ignore malformed session flag
    }
  }, [permissions, can]);

  const canCreateStack = can('stack:create');
  const createStackSlot = (canCreateStack || permissionsStatus === 'loading') ? (
    <Button
      variant="outline"
      className={hitTarget('grow', 'rounded-lg w-full')}
      onClick={() => openCreateDialog('empty')}
      disabled={!canCreateStack}
    >
      <Plus className="w-4 h-4" />
      Create Stack
    </Button>
  ) : null;

  // Rendered at the shell, not inside the sidebar slot: other surfaces (the
  // GitOps workplace, phone screens without the sidebar) open the same dialog.
  const createDialogEl = canCreateStack ? (
    <CreateStackDialog
      open={createDialogOpen}
      onOpenChange={setCreateDialogOpen}
      initialMode={createDialogInitialMode}
      onStackCreated={async (sName, sourceNodeId, meta) => {
        await refreshStacks();
        // loadFile keeps its own unsaved-changes overlay (intentional safety,
        // shared with every other "switch to a different stack" code path).
        // Skip the load if the user switched nodes mid-create so we do not
        // 404 against a stack name that lives on the previous node.
        if (sourceNodeId != null && activeNodeIdRef.current !== sourceNodeId) {
          toast.info(`Stack "${sName}" created on the previous node.`);
          return;
        }
        // Empty creates land in an editable compose workspace. Other modes
        // (git, docker-run, import) stay browse-first on Anatomy.
        await stackActions.loadFile(
          sName,
          meta?.mode === 'empty' ? { startInComposeEdit: true } : undefined,
        );
      }}
      onStacksChanged={async () => { await refreshStacks(); }}
      onOpenAdopt={openAdoptDialog}
    />
  ) : null;

  const adoptDialogEl = (
    <AdoptExistingDialog
      open={adoptDialogOpen}
      onOpenChange={setAdoptDialogOpen}
      onStacksChanged={async () => { await refreshStacks(); }}
    />
  );

  // Desktop only: the trigger lives in the TopBar, which the bespoke mobile
  // screens drop, so this is rendered in the desktop branch alone.
  const whatsNewModalEl = (
    <WhatsNewModal
      open={whatsNewOpen}
      onOpenChange={setWhatsNewOpen}
      onViewChangelog={() => {
        setWhatsNewOpen(false);
        handleNotificationNavigateChangelog();
      }}
    />
  );

  return (
    <GlobalCommandPaletteProvider>
    {(() => {
      const commandPaletteEl = (
        <GlobalCommandPalette
          navItems={navItems}
          onNavigate={navHandler}
          onSelectStack={stackActions.loadFileOnNode}
        />
      );

      const sidebarEl = (
        <StackSidebar
          isDarkMode={isDarkMode}
          buildInfo={buildInfo}
          nodeSwitcherSlot={
            <NodeSwitcher
              onManageNodes={() => openSettings('nodes')}
            />
          }
          createStackSlot={createStackSlot}
          onScan={handleScanStacks}
          isScanning={isScanning}
          canCreate={canCreateStack}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          filterChip={filterChip}
          filterCounts={filterCounts}
          onFilterChipChange={setFilterChip}
          list={{
            files: chipFilteredFiles,
            isLoading,
            selectedFile,
            searchQuery,
            stackLabelMap,
            stackStatuses: stackStatuses as Record<string, StackRowStatus | undefined>,
            stackCounts,
            stackUpdates: sidebarStackUpdates,
            gitSourcePendingMap,
            pinnedFiles: pinned,
            isCollapsed,
            toggleCollapse,
            isBusy: isStackBusy,
            getDisplayName: stackActions.getDisplayName,
            onSelectFile: handleSelectStack,
            buildMenuCtx,
            remoteResults,
            remoteLoading: remoteSearchLoading,
            remoteFailedNodes: remoteSearchFailedNodes,
            onSelectRemoteFile: (nodeId, file) => {
              const node = nodes.find(n => n.id === nodeId);
              if (node) void stackActions.loadFileOnNode(node, file);
            },
            filterChip,
            onOpenCreate: canCreateStack ? () => openCreateDialog('empty') : undefined,
            onOpenAdopt: can('stack:read') ? openAdoptDialog : undefined,
            onScan: handleScanStacks,
            canCreate: canCreateStack,
            activeNodeId: activeNode?.id ?? null,
            openMuteRulesWithPrefill,
            stacksLoadStatus,
            stacksLoadError,
            onRetryStacksLoad: () => { void retryFrozenRoute(); },
            hydrationDisplay,
            hydrationStatus,
          }}
          filterStale={filterStaleQualifier}
          actionsReady={actionsReady}
          activitySummary={activitySummary}
          onActivityAction={handleActivityAction}
          bulkMode={bulkMode}
          selectedFiles={selectedFiles}
          onToggleBulkMode={toggleBulkMode}
          onToggleSelect={toggleSelect}
          onClearSelection={clearSelection}
          onBulkAction={handleBulkAction}
          showUpdatesChip={sidebarIndicators}
          fluid={sidebarMode === 'resizable'}
        />
      );

      // Desktop resizable branch: the pane owns the width and adds the
      // separator; Fixed keeps the original shell DOM untouched.
      const sidebarSlotEl = !isMobile && sidebarMode === 'resizable' ? (
        <SidebarResizePane
          sidebarWidth={sidebarWidth}
          onCommitWidth={setSidebarWidth}
        >
          {sidebarEl}
        </SidebarResizePane>
      ) : sidebarEl;

      const notificationsEl = (
        <NotificationPanel
          notifications={notifications}
          nodes={nodes}
          onMarkAllRead={markAllRead}
          onMarkRead={markRead}
          onClearAll={clearAllNotifications}
          onDelete={deleteNotification}
          onNavigate={handleNotificationNavigate}
          onNavigateChangelog={handleNotificationNavigateChangelog}
          open={notificationsOpen}
          onOpenChange={setNotificationsOpen}
        />
      );
      const themeSwitchEl = <ThemeQuickSwitch onOpenAppearance={() => openSettings('appearance')} />;
      const userMenuEl = <UserProfileDropdown onOpenSettings={() => openSettings('account')} />;

      const topBarEl = (
        <TopBar
          activeView={activeView}
          navItems={navItems}
          onNavigate={navHandler}
          mobileNavOpen={mobileNavOpen}
          onMobileNavOpenChange={setMobileNavOpen}
          whatsNew={<WhatsNewTrigger onClick={() => setWhatsNewOpen(true)} />}
          search={<GlobalCommandPaletteTrigger />}
          themeSwitch={themeSwitchEl}
          notifications={notificationsEl}
          userMenu={userMenuEl}
          showLabels={topNavLabels}
          navAlign={topNavAlign}
          navMode={topNavMode}
          navModel={navModel}
          quickLinks={visibleQuickLinks}
          persistedQuickLinkIds={quickLinkIds}
          onAddQuickLink={(value) => addQuickLink(value as typeof quickLinkIds[number])}
          onRemoveQuickLink={(value) => removeQuickLink(value as typeof quickLinkIds[number])}
          onOpenSettings={() => openSettings()}
        />
      );

      // On the bespoke mobile screens the TopBar is dropped, so notifications and
      // the secondary-destinations menu are rehomed into each screen's masthead
      // right slot.
      const mobileMastheadActions = (
        <div className="flex items-center gap-0.5">
          {notificationsEl}
          <MobileMoreMenu
            navItems={navItems}
            activeView={activeView}
            onNavigate={navigateMobileAware}
            footer={<>{themeSwitchEl}{userMenuEl}</>}
          />
        </div>
      );

      const workspaceEl = (
        <div
          key={activeView}
          className="flex-1 overflow-y-auto p-6 max-md:p-4 animate-fade-up"
          style={supportCardVisible && activeView !== 'settings'
            ? { paddingBottom: 'calc(1.5rem + 17rem)' }
            : undefined}
        >
          <ViewRouter
            activeView={activeView}
            selectedFile={selectedFile}
            isLoading={isLoading}
            settingsSection={settingsSection}
            onSettingsSectionChange={setSettingsSection}
            onTemplateDeploySuccess={(sName) => {
              refreshStacks();
              void stackActions.loadFile(sName);
            }}
            onHostConsoleClose={() => setActiveView(selectedFile ? 'editor' : 'dashboard')}
            onFleetNavigateToNode={handleFleetNavigateToNode}
            onOpenNodeNetworking={handleOpenNodeNetworking}
            onOpenNodeSecurity={handleOpenNodeSecurity}
            filterNodeId={filterNodeId}
            onClearScheduledOpsFilter={() => setFilterNodeId(null)}
            schedulePrefill={schedulePrefill}
            onPrefillConsumed={handlePrefillConsumed}
            muteRulePrefill={muteRulePrefill}
            onMutePrefillConsumed={handleMutePrefillConsumed}
            notifications={notifications}
            onOpenSettingsSection={(section) => openSettings(section)}
            onOpenMuteRulesWithPrefill={openMuteRulesWithPrefill}
            fleetUpdatesIntent={fleetUpdatesIntent}
            onFleetUpdatesIntentConsumed={onFleetUpdatesIntentConsumed}
            homeNavigation={homeNavigation}
            unreportedNotificationNodeIds={unreportedNodeIds}
            onMarkNotificationRead={markRead}
            fleetNodeIntent={fleetNodeIntent}
            onFleetNodeIntentConsumed={onFleetNodeIntentConsumed}
            securityTab={securityTab}
            onSecurityTabChange={setSecurityTab}
            fleetActiveTab={fleetActiveTab}
            onFleetActiveTabChange={setFleetActiveTab}
            renderEditor={renderEditor}
            stackUpdates={stackUpdates}
            urlHydratingStack={urlHydratingStack}
            isFileLoading={isFileLoading}
            stacksLoadStatus={stacksLoadStatus}
            stacksLoadError={stacksLoadError}
            stacksLoadNodeId={stacksLoadNodeId}
            routeDetailError={routeDetailError}
            retryFrozenRoute={() => { void retryFrozenRoute(); }}
            quickLinkCandidates={navModel.quickLinkCandidates}
            defaultQuickLinkEligibility={defaultQuickLinkEligibility}
          />
        </div>
      );

      const shellOverlaysEl = (
        <ShellOverlays
          overlayState={overlayState}
          stackActions={stackActions}
          stackActionMap={stackActionMap}
          stackFiles={files}
          isDarkMode={isDarkMode}
          isAdmin={isAdmin}
          can={can}
          selectedFile={selectedFile}
          stackName={stackName}
          activeNodeId={activeNode?.id ?? null}
          gitSourceOpen={gitSourceOpen}
          setGitSourceOpen={setGitSourceOpen}
          canSelfUpdate={hasCapability('self-update')}
          reapplySelfTarget={reapplySelfTarget}
          activeStackFile={selectedFile}
          isSelfStackSelected={isSelfStackSelected}
          composeReapply={composeReapply}
          canSaveAndReapply={canSaveAndReapply}
          canOfferVolumeRemoval={canOfferVolumeRemoval}
          deleteVolumePreservation={deleteVolumePreservation}
          onOpenFleetNodeUpdates={() => openFleetUpdates('nodes')}
          onOpenPolicySettings={handleOpenPolicySettings}
          hydrationReady={hydrationReady}
        />
      );

      // Bespoke, masthead-led mobile screens. When showing one, the TopBar is
      // dropped and the screen renders its own masthead (with notifications +
      // more-menu rehomed into the right slot).
      const bespokeContent = mobileSurface === 'content' && BESPOKE_MOBILE_VIEWS.has(activeView);
      // Shared lazy-chunk fallback for the code-split bespoke phone screens.
      const lazyFallback = (
        <div className="flex h-full items-center justify-center">
          <Loader2 className="h-5 w-5 animate-spin text-stat-subtitle" strokeWidth={1.5} />
        </div>
      );
      const renderMobileBespoke = () => {
        switch (activeView) {
          case 'dashboard':
            return (
              <MobileDashboard
                notifications={notifications}
                headerActions={mobileMastheadActions}
                onNavigateToStack={handleStackHealthNavigate}
                onManageNodes={() => openSettings('nodes')}
              />
            );
          case 'fleet':
            // Never mount the mobile fleet view without node:read: the redirect
            // effect bounces the deep-link to the dashboard, but MobileFleet is a
            // static (non-lazy) render, so without this guard it would fire one
            // /fleet/overview (now 403) before the redirect unmounts it.
            if (!can('node:read')) return null;
            return (
              <MobileFleet
                headerActions={mobileMastheadActions}
                onInspectNode={handleInspectNode}
                onInspectStack={handleFleetNavigateToNode}
              />
            );
          case 'scheduled-ops':
            return <MobileSchedules headerActions={mobileMastheadActions} />;
          case 'settings':
            return (
              <MobileSettings
                headerActions={mobileMastheadActions}
                selectedSection={mobileSettingsSection}
                onSelectedSectionChange={setMobileSettingsSection}
                quickLinkCandidates={navModel.quickLinkCandidates}
                defaultQuickLinkEligibility={defaultQuickLinkEligibility}
              />
            );
          case 'security':
            return (
              <Suspense
                fallback={(
                  <div className="flex h-full items-center justify-center">
                    <Loader2 className="h-5 w-5 animate-spin text-stat-subtitle" strokeWidth={1.5} />
                  </div>
                )}
              >
                <SecurityView
                  activeTab={securityTab}
                  onTabChange={setSecurityTab}
                  headerActions={mobileMastheadActions}
                />
              </Suspense>
            );
          case 'auto-updates':
            // Same gates as the desktop content path (ViewRouter): hub-only +
            // the auto-updates capability, preserved on the phone surface.
            return (
              <HubOnlyGate>
                <CapabilityGate capability="auto-updates" featureName="Auto-Update Readiness">
                  <Suspense fallback={lazyFallback}>
                    <AutoUpdateReadinessView headerActions={mobileMastheadActions} />
                  </Suspense>
                </CapabilityGate>
              </HubOnlyGate>
            );
          case 'templates':
            return (
              <Suspense fallback={lazyFallback}>
                <AppStoreView
                  onDeploySuccess={(sName) => { refreshStacks(); void stackActions.loadFile(sName); }}
                  headerActions={mobileMastheadActions}
                />
              </Suspense>
            );
          case 'audit-log':
            return (
              <HubOnlyGate>
                <CapabilityGate capability="audit-log" featureName="Audit Log">
                  <Suspense fallback={lazyFallback}>
                    <AuditLogView headerActions={mobileMastheadActions} />
                  </Suspense>
                </CapabilityGate>
              </HubOnlyGate>
            );
          case 'gitops':
            // Hub-only like the desktop path (ViewRouter); Community surface,
            // reuses the desktop hook through the bespoke phone screen.
            return (
              <HubOnlyGate>
                <MobileGitOps headerActions={mobileMastheadActions} />
              </HubOnlyGate>
            );
          case 'resources':
            return (
              <Suspense fallback={lazyFallback}>
                <ResourcesView headerActions={mobileMastheadActions} />
              </Suspense>
            );
          case 'networking':
            return (
              <Suspense fallback={lazyFallback}>
                <NetworkingView headerActions={mobileMastheadActions} />
              </Suspense>
            );
          case 'global-observability':
            // Hub-only, like the desktop content path (ViewRouter); no capability gate.
            return (
              <HubOnlyGate>
                <Suspense fallback={lazyFallback}>
                  <GlobalObservabilityView headerActions={mobileMastheadActions} />
                </Suspense>
              </HubOnlyGate>
            );
          default:
            return workspaceEl;
        }
      };

      // The mobile Stacks list leads with the status masthead (no TopBar): the
      // node switcher is its kicker chip, the serif word summarizes stack
      // health, and notifications + the more-menu sit in the right slot.
      // up counts 'running' and down counts 'exited'; any other status (or the
      // window before statuses load) is neither, so "All running" must require
      // every stack to be up rather than just no stack being down.
      const { all: stacksAll, up: stacksUp, down: stacksDown, updates: stacksUpdates } = filterCounts;
      let stacksState = 'All running';
      let stacksTone: Tone = 'success';
      if (hydrationDisplay !== 'current' && stacksAll > 0) {
        // Without authoritative status evidence the masthead must never claim
        // current health: pending shows a neutral summary, a terminal error is
        // not "loading" (it needs a refresh), and stale/incomplete evidence is
        // qualified rather than presented as live.
        stacksState = HYDRATION_MASTHEAD_LABEL[hydrationDisplay];
        stacksTone = 'brand';
      } else if (stacksAll === 0) {
        stacksState = 'No stacks';
      } else if (stacksDown > 0) {
        stacksState = `${stacksDown} down`;
        stacksTone = 'destructive';
      } else if (stacksUpdates > 0) {
        stacksState = `${stacksUpdates} update${stacksUpdates === 1 ? '' : 's'}`;
        stacksTone = 'warning';
      } else if (stacksUp !== stacksAll) {
        stacksState = `${stacksUp}/${stacksAll} up`;
        stacksTone = 'brand';
      }
      const stacksMasthead = (
        <Masthead
          kickerSlot={<NodeSwitcher compact onManageNodes={() => openSettings('nodes')} />}
          state={stacksState}
          stateTone={stacksTone}
          live={hydrationDisplay === 'current' && stacksDown > 0}
          meta={`${stacksAll} ${stacksAll === 1 ? 'stack' : 'stacks'} · ${stacksUp} up · ${stacksDown} down`}
          right={mobileMastheadActions}
        />
      );

      if (isMobile) {
        return (
          // h-dvh tracks the visible viewport as the address bar shows and hides, so
          // the bottom tab bar stays on screen (100vh would push it behind the bar).
          <div
            className="flex h-dvh w-screen flex-col overflow-hidden app-canvas text-foreground"
            data-sn-permissions={permissionsStatus}
          >
            {commandPaletteEl}
            {mobileSurface === 'content' && !bespokeContent && topBarEl}
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
              {mobileSurface === 'list' && (
                <>
                  {stacksMasthead}
                  {sidebarEl}
                </>
              )}
              {mobileSurface === 'content' && (bespokeContent ? renderMobileBespoke() : workspaceEl)}
              {mobileSurface === 'detail' && (
                detailReady ? (
                  <div className="flex-1 min-h-0 overflow-hidden flex flex-col">{renderEditor(mobileMastheadActions)}</div>
                ) : (
                  (stacksLoadStatus === 'error' && stacksLoadNodeId === activeNode?.id && pendingDetailStack)
                  || (routeDetailError && pendingDetailStack)
                ) ? (
                  <MobileDetailError
                    name={pendingDetailStack}
                    message={routeDetailError ?? stacksLoadError ?? 'Could not load stacks for this node.'}
                    onBack={goToMobileList}
                    onRetry={() => { void retryFrozenRoute(); }}
                    headerActions={mobileMastheadActions}
                  />
                ) : (
                  <MobileDetailLoading name={pendingDetailStack ?? ''} onBack={goToMobileList} headerActions={mobileMastheadActions} />
                )
              )}
            </div>
            <MobileTabBar
              navItems={navItems}
              activeView={activeView}
              mobileView={mobileView}
              detailOpen={detailOpen}
              onHome={() => navigateMobileAware('dashboard')}
              onStacks={goToMobileList}
              onNavigate={navigateMobileAware}
              onSettings={openSettingsMobileAware}
            />
            {createDialogEl}
            {adoptDialogEl}
            {shellOverlaysEl}
            {hydrationOverlay}
          </div>
        );
      }

      return (
        <div
          className="flex h-screen w-screen overflow-hidden app-canvas text-foreground"
          data-sn-permissions={permissionsStatus}
        >
          {commandPaletteEl}
          {/* Left Sidebar (Stacks) */}
          {sidebarSlotEl}
          {/* Main Content Area */}
          <div className={`${sidebarMode === 'resizable' ? 'min-w-0 ' : ''}flex-1 flex flex-col overflow-hidden`}>
            {topBarEl}
            {/* Main Workspace */}
            {workspaceEl}
          </div>
          {createDialogEl}
          {adoptDialogEl}
          {whatsNewModalEl}
          {shellOverlaysEl}
          {hydrationOverlay}
        </div>
      );
    })()}
    </GlobalCommandPaletteProvider>
  );
}

// Optimistic stack-detail placeholder shown on mobile the instant a row is
// tapped, until loadFile resolves and the real EditorView mounts. Keeps the tap
// feeling immediate on slow networks.
function MobileDetailLoading({ name, onBack, headerActions }: { name: string; onBack: () => void; headerActions?: ReactNode }) {
  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="flex items-center gap-1 border-b border-hairline px-3 py-2">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to stacks"
          className="inline-flex min-h-11 items-center gap-1 pr-3 font-mono text-xs text-brand"
        >
          <ChevronLeft className="h-4 w-4" strokeWidth={1.6} />
          Stacks
        </button>
        <span className="min-w-0 flex-1 truncate font-heading text-2xl text-stat-value">
          {name.replace(/\.(ya?ml)$/, '')}
        </span>
        {headerActions ? <div className="shrink-0">{headerActions}</div> : null}
      </div>
      <div className="flex flex-1 items-center justify-center text-stat-subtitle">
        <Loader2 className="h-5 w-5 animate-spin" strokeWidth={1.5} />
      </div>
    </div>
  );
}

function MobileDetailError({
  name,
  message,
  onBack,
  onRetry,
  headerActions,
}: {
  name: string;
  message: string;
  onBack: () => void;
  onRetry: () => void;
  headerActions?: ReactNode;
}) {
  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="flex items-center gap-1 border-b border-hairline px-3 py-2">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to stacks"
          className="inline-flex min-h-11 items-center gap-1 pr-3 font-mono text-xs text-brand"
        >
          <ChevronLeft className="h-4 w-4" strokeWidth={1.6} />
          Stacks
        </button>
        <span className="min-w-0 flex-1 truncate font-heading text-2xl text-stat-value">
          {name.replace(/\.(ya?ml)$/, '')}
        </span>
        {headerActions ? <div className="shrink-0">{headerActions}</div> : null}
      </div>
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-stat-subtitle">
        <AlertCircle className="h-8 w-8 text-muted-foreground" aria-hidden />
        <p className="text-sm">{message}</p>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          <RefreshCw className="w-4 h-4" />
          Retry
        </Button>
      </div>
    </div>
  );
}
