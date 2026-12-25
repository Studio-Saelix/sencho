import { useState, useCallback, useEffect } from 'react';
import { SENCHO_OPEN_LOGS_EVENT } from '@/lib/events';
import type { SenchoOpenLogsDetail } from '@/lib/events';
import type { PolicyBlockPayload, PolicyBlockableAction } from '../../stack/PolicyBlockDialog';
import type { PreDeployScanImage } from '@/types/security';
import type { Node } from '@/context/NodeContext';
import type { TakeDownContainer } from '@/lib/stackUpdate';

type DiffPreview = {
  mode: 'save' | 'save-and-deploy' | 'save-and-pull-images';
  language: 'yaml' | 'ini';
  original: string;
  modified: string;
  fileName: string;
  /** When set, confirm runs this instead of the editor's active-tab save. */
  onConfirm?: () => Promise<void>;
};

type PolicyBlock = {
  stackName: string;
  stackFile: string;
  action: PolicyBlockableAction;
  payload: PolicyBlockPayload;
  // Node captured when the block was raised, so a bypass retry (deploy, update,
  // or rollback) targets that node even if the active node changes while the
  // dialog is open.
  nodeId: number | null;
  // Set when the block came from a single-service update, so the bypass retries
  // that service rather than the whole stack.
  serviceName?: string;
};
type Container = { id: string; name: string };

type InspectImageSelection = {
  Id: string;
  RepoTags: string[];
  usedByStacks: string[];
  nodeId: number;
};

type StackMonitorState = {
  stackName: string;
  tab: 'alerts' | 'auto-heal';
  serviceName?: string;
};

// Kept here (not in useStackActions) so overlay state can hold load options
// without a circular type import between the two hooks.
export type LoadFileOptions = {
  startInComposeEdit?: boolean;
  // Skip the unsaved-changes deferral. Used by discardAndLoadPending after
  // buffers have been reverted via setters that have not re-rendered yet, so
  // hasUnsavedChanges() would still see the pre-discard values.
  skipUnsavedCheck?: boolean;
  // Pin the whole load chain (compose, env, backup, containers, services) to
  // this node. A number targets that node; null targets the local node;
  // undefined follows the active node. loadFileOnNode always sets it so a load
  // started for node N cannot retarget to whatever node another tab made
  // active mid-request.
  nodeId?: number | null;
  // The name of the node `nodeId` targets, known by the caller that holds the
  // node object. The node list can be stale or still loading, so the load can
  // fail to resolve a pinned id; the failure copy then uses this name instead
  // of falling back to "this node" even though the exact target was in hand.
  nodeName?: string;
};

/** The stack the take down dialog is bound to, and the containers it asks about, if any. */
export interface TakeDownTarget {
  name: string;
  nodeId: number | null;
  confirmContainers?: TakeDownContainer[];
}

export function useOverlayState() {
  const [createDialogOpen, setCreateDialogOpen] = useState(false);

  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ name: string; nodeId: number | null } | null>(null);
  const openDeleteDialog = useCallback((target: { name: string; nodeId: number | null }) => {
    setDeleteTarget(target);
    setDeleteDialogOpen(true);
  }, []);
  const closeDeleteDialog = useCallback(() => {
    setDeleteDialogOpen(false);
    setDeleteTarget(null);
  }, []);

  const [takeDownDialogOpen, setTakeDownDialogOpen] = useState(false);
  const [takeDownTarget, setTakeDownTarget] = useState<TakeDownTarget | null>(null);
  const openTakeDownDialog = useCallback((target: { name: string; nodeId: number | null }) => {
    setTakeDownTarget(target);
    setTakeDownDialogOpen(true);
  }, []);
  // Only the dialog that asked gets the answer: another one may be open by now.
  const askTakeDownConfirmation = useCallback((target: TakeDownTarget, confirmContainers: TakeDownContainer[]) => {
    setTakeDownTarget((current) => (
      current?.name === target.name && current.nodeId === target.nodeId ? { ...current, confirmContainers } : current
    ));
  }, []);
  const closeTakeDownDialog = useCallback(() => {
    setTakeDownDialogOpen(false);
    setTakeDownTarget(null);
  }, []);

  const [pendingUnsavedLoad, setPendingUnsavedLoad] = useState<string | null>(null);
  // Parallel to pendingUnsavedLoad: options for the deferred stack load after
  // the unsaved-changes dialog. Cleared on cancel and on node-switch paths
  // (which use NODE_SWITCH_PENDING_TOKEN and never carry load options; a
  // destination queued for the switch rides on pendingLeaveAction instead).
  const [pendingLoadOptions, setPendingLoadOptions] = useState<LoadFileOptions | null>(null);
  const [pendingUnsavedNode, setPendingUnsavedNode] = useState<Node | null>(null);
  // A deferred "leave the dirty editor" navigation (back to the list, Home, a
  // bottom-tab / hamburger destination, browser back or forward) or the resume
  // step of a node switch parked with its destination (see useNodeViewQueue).
  // Wrapped in an object so the state setter is not mistaken for a functional
  // update. Runs after the user confirms the unsaved-changes dialog. See
  // useStackActions.attemptLeaveEditor and attemptPopstateNavigation.
  const [pendingLeaveAction, setPendingLeaveAction] = useState<{
    run: () => void;
    onCancel?: () => void;
  } | null>(null);

  const [bashModalOpen, setBashModalOpen] = useState(false);
  const [selectedContainer, setSelectedContainer] = useState<Container | null>(null);
  const openBashModal = useCallback((container: Container) => {
    setSelectedContainer(container);
    setBashModalOpen(true);
  }, []);
  const closeBashModal = useCallback(() => {
    setBashModalOpen(false);
    setSelectedContainer(null);
  }, []);

  const [logViewerOpen, setLogViewerOpen] = useState(false);
  const [logContainer, setLogContainer] = useState<Container | null>(null);
  const openLogViewer = useCallback((container: Container) => {
    setLogContainer(container);
    setLogViewerOpen(true);
  }, []);
  const closeLogViewer = useCallback(() => {
    setLogViewerOpen(false);
    setLogContainer(null);
  }, []);

  const [inspectImage, setInspectImage] = useState<InspectImageSelection | null>(null);
  const openInspectImage = useCallback((image: InspectImageSelection) => setInspectImage(image), []);
  const closeInspectImage = useCallback(() => setInspectImage(null), []);

  // Listen for topology click-to-logs events and open the log viewer.
  // openLogViewer is stable (useCallback with empty deps), so this effect
  // mounts/unmounts once and never re-registers.
  useEffect(() => {
    const handler = (e: Event) => {
      const { containerId, containerName } = (e as CustomEvent<SenchoOpenLogsDetail>).detail;
      openLogViewer({ id: containerId, name: containerName });
    };
    window.addEventListener(SENCHO_OPEN_LOGS_EVENT, handler);
    return () => window.removeEventListener(SENCHO_OPEN_LOGS_EVENT, handler);
  }, [openLogViewer]); // openLogViewer is stable (useCallback with empty deps)

  const [stackMonitor, setStackMonitor] = useState<StackMonitorState | null>(null);
  const openAlertSheet = useCallback((stackName: string, opts?: { serviceName?: string }) => {
    setStackMonitor({ stackName, tab: 'alerts', serviceName: opts?.serviceName });
  }, []);
  const openAutoHeal = useCallback((stackName: string, opts?: { serviceName?: string }) => {
    setStackMonitor({ stackName, tab: 'auto-heal', serviceName: opts?.serviceName });
  }, []);
  const closeStackMonitor = useCallback(() => setStackMonitor(null), []);

  const [policyBlock, setPolicyBlock] = useState<PolicyBlock | null>(null);
  const [policyBypassing, setPolicyBypassing] = useState(false);

  // Pre-update readiness dialog. `proceed` runs the actual update when the
  // user confirms; opened by useStackActions.requestStackUpdate (full stack)
  // or requestServiceUpdate (a single declared service). `nodeId` is captured
  // at open time so both the readiness fetch and the update run against the
  // same node even if the active node changes while the dialog is open.
  // `serviceName`/`mode` are set only for a service-scoped update; absent
  // means the full-stack readiness check, unchanged from before.
  const [updateReadiness, setUpdateReadiness] = useState<{
    stackName: string;
    stackFile: string;
    nodeId: number | null;
    serviceName?: string;
    mode?: 'update' | 'rebuild';
    proceed: () => void;
  } | null>(null);

  // Pre-deploy scan advisory dialog. `proceed` runs the actual deploy when the
  // user confirms; opened by useStackActions.deployStack when the advisory
  // setting is on. Callback continuation (like updateReadiness), so cancel /
  // close / unmount simply discards it with no pending action to leak.
  const [preDeployAdvisory, setPreDeployAdvisory] = useState<{
    stackName: string;
    images: PreDeployScanImage[];
    proceed: () => void;
    cancel: () => void;
  } | null>(null);

  const [missingExternalNetworks, setMissingExternalNetworks] = useState<{
    payload: import('../../stack/MissingExternalNetworksDialog').MissingExternalNetworksPayload;
    creating: boolean;
    cancel: () => void;
    openNetworking: () => void;
    createAndContinue: () => void;
  } | null>(null);

  const [selfStackProtectedOpen, setSelfStackProtectedOpen] = useState(false);
  /**
   * Present when the dialog opened because Reapply is unavailable on the node,
   * carrying the node and the bounded reason so the dialog can name both.
   * Null for a guard refusal (the generic protection copy stays correct there).
   */
  const [selfStackProtectedContext, setSelfStackProtectedContext] = useState<{
    nodeName: string | null;
    reason: import('@/components/FleetView/types').ReapplyUnavailableReason | null;
  } | null>(null);
  const openSelfStackProtected = useCallback((context?: {
    nodeName: string | null;
    reason: import('@/components/FleetView/types').ReapplyUnavailableReason | null;
  }) => {
    setSelfStackProtectedContext(context ?? null);
    setSelfStackProtectedOpen(true);
  }, []);
  const closeSelfStackProtected = useCallback(() => {
    setSelfStackProtectedOpen(false);
    setSelfStackProtectedContext(null);
  }, []);

  /** The Docker endpoint guard's refusal: its text and which target it refused. */
  const [dockerEndpointProtected, setDockerEndpointProtected] = useState<{
    message: string;
    reason: import('@/lib/stackUpdate').DockerEndpointRefusalReason | null;
    service: string | null;
    /** The node and stack the refused operation targeted, so the handoff never retargets another one. */
    nodeId: number | null;
    nodeName: string | null;
    nodeType: 'local' | 'remote' | null;
    stackFile: string | null;
  } | null>(null);
  const openDockerEndpointProtected = useCallback((refusal: {
    message: string;
    reason: import('@/lib/stackUpdate').DockerEndpointRefusalReason | null;
    service: string | null;
    nodeId: number | null;
    nodeName: string | null;
    nodeType: 'local' | 'remote' | null;
    stackFile: string | null;
  }) => {
    setDockerEndpointProtected(refusal);
  }, []);

  /** Captured when Save & Reapply opens confirm; cleared on cancel, confirm, or ownership drift. */
  const [composeReapplyCapture, setComposeReapplyCapture] = useState<{
    nodeId: number;
    nodeType: 'local' | 'remote';
    nodeName: string;
    stackFile: string;
    /** Preselected recreate scope (a handoff or the dedicated endpoint action). */
    initialScope?: import('../../FleetView/LocalUpdateConfirmDialog').EndpointProviderScope;
  } | null>(null);

  const [stackMisconfigScanId, setStackMisconfigScanId] = useState<number | null>(null);

  const [diffPreview, setDiffPreview] = useState<DiffPreview | null>(null);
  const [diffPreviewConfirming, setDiffPreviewConfirming] = useState(false);

  return {
    createDialogOpen, setCreateDialogOpen,
    deleteDialogOpen, deleteTarget, openDeleteDialog, closeDeleteDialog,
    takeDownDialogOpen, takeDownTarget, openTakeDownDialog, askTakeDownConfirmation, closeTakeDownDialog,
    pendingUnsavedLoad, setPendingUnsavedLoad,
    pendingLoadOptions, setPendingLoadOptions,
    pendingUnsavedNode, setPendingUnsavedNode,
    pendingLeaveAction, setPendingLeaveAction,
    bashModalOpen, selectedContainer, openBashModal, closeBashModal,
    logViewerOpen, logContainer, openLogViewer, closeLogViewer,
    inspectImage, openInspectImage, closeInspectImage,
    stackMonitor, openAlertSheet, openAutoHeal, closeStackMonitor,
    policyBlock, setPolicyBlock, policyBypassing, setPolicyBypassing,
    updateReadiness, setUpdateReadiness,
    preDeployAdvisory, setPreDeployAdvisory,
    missingExternalNetworks, setMissingExternalNetworks,
    selfStackProtectedOpen, setSelfStackProtectedOpen, openSelfStackProtected, closeSelfStackProtected,
    selfStackProtectedContext,
    dockerEndpointProtected, setDockerEndpointProtected, openDockerEndpointProtected,
    composeReapplyCapture, setComposeReapplyCapture,
    stackMisconfigScanId, setStackMisconfigScanId,
    diffPreview, setDiffPreview, diffPreviewConfirming, setDiffPreviewConfirming,
  } as const;
}

export type OverlayState = ReturnType<typeof useOverlayState>;
