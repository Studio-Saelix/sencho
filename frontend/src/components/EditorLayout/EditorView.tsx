import { Suspense, useMemo, useRef, useEffect, useState } from 'react';
import { Editor } from '@/lib/monacoLoader';
import {
    Save,
    X,
    Rocket,
    ChevronDown,
    GitBranch,
    FolderOpen,
    Maximize2,
    Minimize2,
    Download,
    PlugZap,
} from 'lucide-react';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader } from '../ui/card';
import {
    Tabs,
    TabsList,
    TabsTrigger,
    TabsHighlight,
    TabsHighlightItem,
} from '../ui/tabs';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import { springs } from '@/lib/motion';
import ErrorBoundary from '../ErrorBoundary';
import type { StatsFailures } from './hooks/useContainerStats';
import StackAnatomyPanel from '../StackAnatomyPanel';
import { StackFileExplorer } from '@/components/files/StackFileExplorer';
import { useIsMobile } from '@/hooks/use-is-mobile';
import { useAnatomyLayout } from '@/hooks/use-anatomy-layout';
import { ScrollArea } from '../ui/scroll-area';
import { AnatomyResizePane } from '@/components/stack/AnatomyResizePane';
import { StackIdentityHeader, ContainersHealth, StackLogsSection } from './editor-view-blocks';
import { getStackRuntimeMode } from './stackRuntimeMode';
import { MobileStackDetail } from './MobileStackDetail';
import { ENV_READ_FAILED_NOTICE } from './envNotice';
import { RecoveryChip } from './RecoveryChip';
import { StackOperationBanner } from './StackOperationBanner';
import { retryHandlerFor } from './recovery-retry';
import type { NotificationItem } from '../dashboard/types';
import type { Node } from '@/context/NodeContext';
import type { useAuth } from '@/context/AuthContext';
import type { useStackMuteActions } from '@/hooks/useMuteRuleActions';
import type { EffectiveServiceSpec } from '@/types/effectiveServices';
import { composeServiceNames } from '@/lib/composeServiceUrl';
import { lockedServiceUrlReasons, type ServiceUrlEntry } from '@/lib/serviceUrlResolve';
import type { GitSourcePendingMap } from '@/lib/gitopsState';
import type { StackServiceUpdateStatus } from '@/types/imageUpdates';
import { revealLocation, type AuthoredLocation, type PendingAuthoredReveal } from '@/lib/authoredLocation';

export interface ContainerInfo {
    Id: string;
    Names: string[];
    Service?: string;
    State: string;
    Status?: string;
    Ports?: { PrivatePort: number; PublicPort: number; Type?: string }[];
    healthStatus?: 'healthy' | 'unhealthy' | 'starting' | 'none';
    Image?: string;
    ImageID?: string;
}

export type StackAction =
    | 'deploy'
    | 'stop'
    | 'restart'
    | 'update'
    | 'delete'
    | 'rollback'
    | 'pull'
    | 'down';

/**
 * Stack operations the recovery panel can offer safe next steps for. A failed
 * stop/start/delete is not "recoverable" through retry/restart/rollback, so it
 * never produces a record; narrowing the type keeps the panel's retry routing
 * exhaustive.
 */
export type RecoverableAction = Extract<StackAction, 'deploy' | 'update' | 'restart' | 'rollback'>;

/**
 * Server-side classification of a failed deploy/update: a cause headline and a
 * suggested next step. `reason` stays a plain string here; the backend owns the
 * category vocabulary and the UI only displays it.
 */
export interface FailureClassification {
    reason: string;
    label: string;
    suggestion: string;
}

/**
 * Terminal record of a failed stack operation, kept in memory per stack so the
 * recovery panel can offer safe next steps after an update/deploy fails or
 * stalls. Cleared when the same stack's next operation succeeds or is dismissed,
 * and on active-node change (the keyed stack filename can repeat across nodes).
 */
export interface StackActionResult {
    action: RecoverableAction;
    rolledBack: boolean;
    errorMessage?: string;
    startedAt: number;
    endedAt: number;
    // Last live output line captured only when a matching deploy-feedback
    // session was streaming this stack at failure time; omitted otherwise so a
    // line from another stack/session never leaks into diagnostics.
    lastOutputLine?: string;
    // Classified cause + suggested next action from the failed response body,
    // when the backend (or the unreachable-node fallback) provided one.
    failure?: FailureClassification;
}

export interface ContainerStatsEntry {
    cpu: string;
    ram: string;
    net: string;
    lastRx?: number;
    lastTx?: number;
    history: { cpu: number[]; mem: number[]; netIn: number[]; netOut: number[] };
}

export interface EditorViewProps {
    // Identity
    stackName: string;
    isDarkMode: boolean;

    // Stack data (raw; safe-wrapped locally for backwards-compat with prior idiom)
    containers: ContainerInfo[];
    containerStats: Record<string, ContainerStatsEntry>;
    containerStatsError: string | null;
    /** Which running containers' stats are failing and why; names them in the warning and marks their cards. */
    containerStatsFailures?: StatsFailures;
    content: string;
    envContent: string;
    envExists: boolean;
    /** The env inventory request failed; unknown is not the same as absent. */
    envInventoryFailed: boolean;
    envFiles: string[];
    selectedEnvFile: string;
    isFileLoading: boolean;
    containersLoadStatus?: 'idle' | 'loading' | 'success' | 'error';
    containersLoadError?: string | null;
    onRetryContainersLoad?: () => void;
    /** Live-refresh soft failures exhausted; advisory when container cards are shown. */
    containersSyncStale?: boolean;
    onRetrySync?: () => void;
    backupInfo: { exists: boolean; timestamp: number | null };
    gitSourcePendingMap: GitSourcePendingMap;
    notifications: NotificationItem[];

    // Editor mode
    activeTab: 'compose' | 'env' | 'files';
    isEditing: boolean;
    editingCompose: boolean;
    logsMode: 'structured' | 'raw';
    /** Changes each time the user reloads the stack that is already open. */
    logReloadKey: number;
    loadingAction: StackAction | null;
    stackMisconfigScanning: boolean;

    // Permissions / tier / context
    can: ReturnType<typeof useAuth>['can'];
    isAdmin: boolean;
    trivy: { available: boolean };
    activeNode: Node | null;

    // Stack actions
    deployStack: (e?: React.MouseEvent) => Promise<void>;
    restartStack: (e: React.MouseEvent) => Promise<void>;
    stopStack: (e: React.MouseEvent) => Promise<void>;
    updateStack: (e?: React.MouseEvent) => Promise<void>;
    rollbackStack: () => Promise<void>;
    scanStackConfig: () => Promise<void>;

    // Edit lifecycle
    openComposeEditor: () => void;
    /** Open an authored Compose location in this stack's editor or Files tab. */
    openAuthoredLocation?: (location: AuthoredLocation) => void;
    /** A location requested by the Doctor or Compose Labels panels, consumed once. */
    pendingReveal?: PendingAuthoredReveal | null;
    onRevealApplied?: () => void;
    closeComposeEditor: () => void;
    requestSave: () => void;
    requestSaveAndDeploy: (e: React.MouseEvent) => void;
    requestSaveAndPullImages: (e: React.MouseEvent) => void;
    discardChanges: () => void;
    setContent: (next: string) => void;
    setEnvContent: (next: string) => void;
    changeEnvFile: (file: string) => Promise<void>;

    // Container / service actions
    openLogViewer: (containerId: string, containerName: string) => void;
    openBashModal: (containerId: string, containerName: string) => void;
    onInspectImage?: (imageId: string, imageRef: string) => void;
    onOpenMonitor?: () => void;
    onOpenServiceMonitor?: (serviceName: string) => void;
    serviceAction: (
        action: 'start' | 'stop' | 'restart',
        serviceName: string,
    ) => Promise<void>;
    // Declared-service facts for the multi-service header layout. Empty on
    // single-service stacks and older remotes (capability-gated fetch), so
    // ContainersHealth falls back to the flat single-service layout. Optional
    // so callers/tests that never deal in services can omit them.
    effectiveServices?: EffectiveServiceSpec[];
    serviceUpdateStatuses?: StackServiceUpdateStatus[];
    serviceUpdateInProgress?: { service: string; mode: 'update' | 'rebuild' } | null;
    onRequestServiceUpdate?: (serviceName: string, mode: 'update' | 'rebuild') => void;
    serviceUrlEntry?: ServiceUrlEntry | null;
    onEditServiceUrl?: (serviceName: string) => void;
    onRenameRetiredUrl?: (serviceName: string) => void;
    onRetryServiceUrls?: () => void;

    // UI state setters
    setActiveTab: (tab: 'compose' | 'env' | 'files') => void;
    setLogsMode: (mode: 'structured' | 'raw') => void;
    setEditingCompose: (open: boolean) => void;
    setGitSourceOpen: (open: boolean) => void;

    // Composed action: wraps setStackToDelete + setDeleteDialogOpen
    requestDeleteStack: () => void;
    requestTakeDownStack: (stackName: string) => void;
    showTakeDown: boolean;
    /** True when this stack is the running Sencho instance on the active node. */
    isSelfStack?: boolean;
    /** False while status evidence is not authoritative for the active node. */
    actionsReady?: boolean;
    /** Admin + node reapply eligibility + self-stack: show Save & Reapply instead of Save & Deploy. */
    canSaveAndReapply?: boolean;
    /** Present when this stack's Docker endpoint can be recreated on its own (self stack, admin, provider found). */
    onRecreateDockerEndpoint?: () => void;

    // Recovery surface for a failed/stalled operation on this stack (undefined
    // when the last op succeeded or none has run). onRefreshState re-syncs
    // container state; onDismissRecovery drops the record.
    recoveryResult?: StackActionResult;
    onRefreshState: () => void;
    onDismissRecovery: () => void;

    // Session start (ms) of the active deploy-feedback op, or null when none, for
    // the inline progress banner's elapsed readout.
    panelStartedAt: number | null;

    // Mobile-only: back affordance in the detail header returns to the stack list.
    onMobileBack?: () => void;
    // Mobile-only (always supplied by renderEditor): close the full-screen
    // compose/.env editor, routed through the unsaved-changes guard so a dirty
    // close prompts before discarding. Required, not optional, because the
    // fallback would silently discard edits; the desktop EditorView ignores it.
    onCloseEditor: () => void;
    // Mobile-only (always supplied by renderEditor): true when the compose or env
    // buffer differs from disk; gates the env-file selector so switching files
    // cannot drop unsaved edits. Required so a wiring gap is a compile error
    // rather than a silently-disabled data-loss guard.
    hasUnsavedChanges: () => boolean;
    // Mobile-only: notifications + more-menu cluster for the detail header right
    // slot (the global TopBar is dropped on the full-screen detail surface).
    headerActions?: React.ReactNode;
    requestedAnatomyTab?: 'networking' | 'doctor' | 'dossier' | 'drift';

    stackMuteActions?: ReturnType<typeof useStackMuteActions>;
}

export function EditorView(props: EditorViewProps) {
    const {
        stackName,
        isDarkMode,
        containers,
        containerStats,
        containerStatsError,
        containerStatsFailures,
        content,
        envContent,
        envExists,
        envInventoryFailed,
        envFiles,
        selectedEnvFile,
        isFileLoading,
        containersLoadStatus = 'success',
        containersLoadError = null,
        onRetryContainersLoad,
        containersSyncStale = false,
        onRetrySync,
        backupInfo,
        gitSourcePendingMap,
        notifications,
        activeTab,
        editingCompose,
        logsMode,
        logReloadKey,
        loadingAction,
        stackMisconfigScanning,
        can,
        isAdmin,
        trivy,
        activeNode,
        deployStack,
        restartStack,
        stopStack,
        updateStack,
        rollbackStack,
        scanStackConfig,
        openComposeEditor,
        openAuthoredLocation,
        pendingReveal = null,
        onRevealApplied,
        closeComposeEditor,
        requestSave,
        requestSaveAndDeploy,
        requestSaveAndPullImages,
        discardChanges,
        setContent,
        setEnvContent,
        changeEnvFile,
        openLogViewer,
        openBashModal,
        onInspectImage,
        onOpenMonitor,
        onOpenServiceMonitor,
        serviceAction,
        effectiveServices = [],
        serviceUpdateStatuses = [],
        serviceUpdateInProgress = null,
        onRequestServiceUpdate,
        serviceUrlEntry = null,
        onEditServiceUrl,
        onRenameRetiredUrl,
        onRetryServiceUrls,
        setActiveTab,
        setLogsMode,
        setEditingCompose,
        setGitSourceOpen,
        requestDeleteStack,
        requestTakeDownStack,
        showTakeDown,
        isSelfStack,
        actionsReady,
        canSaveAndReapply = false,
        onRecreateDockerEndpoint,
        recoveryResult,
        onRefreshState,
        onDismissRecovery,
        panelStartedAt,
        stackMuteActions,
        hasUnsavedChanges,
    } = props;
    const sourceServices = useMemo(() => composeServiceNames(content || ''), [content]);
    const lockedServices = useMemo(() => lockedServiceUrlReasons(serviceUrlEntry), [serviceUrlEntry]);
    const safeContent = content || '';
    const safeEnvContent = envContent || '';
    const monacoEditorRef = useRef<import('monaco-editor').editor.IStandaloneCodeEditor | null>(null);
    const canEditCompose = can('stack:edit', 'stack', stackName, activeNode?.id);
    // Pulling stages images for a deploy, so it takes the edit authority for the
    // authored state it resolves against plus the deploy authority that consumes
    // the images. A caller holding only one half would collect a 403, so the
    // item stays hidden rather than shown dead. The self stack is excluded: the
    // backend refuses a pull there and its image updates have their own channel.
    const canPullImages =
        canEditCompose && !isSelfStack && can('stack:deploy', 'stack', stackName, activeNode?.id);

    // An image pull takes the same per-stack operation lock a deploy does, so the
    // save surfaces have to disable for it as well. Without this they stay
    // clickable mid-pull and dispatch a second save against a busy stack.
    const lifecycleBusy = loadingAction === 'deploy' || loadingAction === 'pull';

    // Dispose the underlying Monaco model when EditorView unmounts. The
    // @monaco-editor/react wrapper reuses a single model per editor instance
    // (we do not pass a `path`), so this catches the unmount case rather than
    // a per-stack-switch leak.
    useEffect(() => {
        return () => {
            const editor = monacoEditorRef.current;
            if (!editor) return;
            try {
                editor.getModel()?.dispose();
            } catch {
                // Editor already torn down by Monaco; nothing to do.
            }
        };
    }, []);

    // Apply a requested authored location once the compose editor is on screen
    // and showing the content revision the request is bound to, then clear it.
    // A clean stale buffer is refreshed by the caller before the request is
    // set; an edited buffer does not match the revision and is never
    // re-selected.
    useEffect(() => {
        if (!pendingReveal || pendingReveal.target.surface !== 'compose' || activeTab !== 'compose' || !editingCompose) return;
        if (pendingReveal.revision !== undefined && safeContent !== pendingReveal.revision) return;
        const editor = monacoEditorRef.current;
        if (!editor) return;
        revealLocation(editor, pendingReveal.location);
        onRevealApplied?.();
    }, [pendingReveal, activeTab, editingCompose, onRevealApplied, safeContent]);

    // Force Monaco to re-measure its container after the tab switch DOM settles.
    // Monaco's internal child is position:static with an explicit pixel height that
    // creates a circular CSS dependency (Monaco drives card height -> grid height -> Monaco).
    // Fix: reset Monaco to 0x0 first (breaks the cycle), then trigger a forced synchronous
    // reflow so the container has its CSS-correct size before Monaco re-measures.
    useEffect(() => {
        const id = requestAnimationFrame(() => {
            const editor = monacoEditorRef.current;
            if (!editor) return;
            editor.layout({ width: 0, height: 0 }); // collapse -> breaks CSS circular dependency
            editor.layout();                          // forced reflow -> measures correct container size
        });
        return () => cancelAnimationFrame(id);
    }, [activeTab]);

    // Focus Monaco when entering the editable compose workspace. Lazy Monaco
    // can mount after this effect, so onMount also focuses (dual strategy).
    useEffect(() => {
        if (!editingCompose || activeTab !== 'compose' || !canEditCompose) return;
        const id = requestAnimationFrame(() => {
            monacoEditorRef.current?.focus();
        });
        return () => cancelAnimationFrame(id);
    }, [editingCompose, activeTab, canEditCompose]);

    const safeContainers = containers || [];
    const runtimeMode = getStackRuntimeMode(safeContainers);
    const canRead = can('stack:read', 'stack', stackName, activeNode?.id);

    useEffect(() => {
        if (activeTab === 'files' && !canRead) {
            setActiveTab('compose');
        }
    }, [activeTab, canRead, setActiveTab]);

    // Fullscreen the editor card (compose, env or files) by collapsing the left
    // column. Reset when the editor closes so it can never strand the stack
    // detail in a single-column layout.
    const [editorFullscreen, setEditorFullscreen] = useState(false);
    useEffect(() => {
        if (!editingCompose) setEditorFullscreen(false);
    }, [editingCompose]);

    // Expand the logs by collapsing the Command Center card so the logs pane
    // fills the left column. Toggled from the structured log viewer header.
    const [logsExpanded, setLogsExpanded] = useState(false);
    // The expand control lives only in the structured viewer; reset when the
    // raw terminal is selected so the Command Center can't be stranded hidden.
    useEffect(() => {
        if (logsMode === 'raw') setLogsExpanded(false);
    }, [logsMode]);

    // Expand containers to fill the column, hiding logs. Toggled from the
    // density toggle row in ContainersHealth (multi-container stacks only).
    const [containersExpanded, setContainersExpanded] = useState(false);
    // Mutually exclusive: expanding one collapses the other.
    const toggleContainersExpand = () => {
        setContainersExpanded((prev) => {
            if (!prev) setLogsExpanded(false);
            return !prev;
        });
    };
    const toggleLogsExpand = () => {
        setLogsExpanded((prev) => {
            if (!prev) setContainersExpanded(false);
            return !prev;
        });
    };

    // Multi-service stacks need the same expandable, scroll-wrapped layout as a
    // multi-container stack even when only one container is currently running.
    const isMultiContainerLayout = safeContainers.length > 1 || effectiveServices.length > 1;

    // Below md, render the segmented full-screen mobile detail instead of the
    // desktop two-pane grid. All hooks above run unconditionally before this
    // branch so hook order stays stable across breakpoints.
    const { anatomyMode, anatomyWidth, setAnatomyWidth } = useAnatomyLayout();
    const isMobile = useIsMobile();
    if (isMobile) {
        return <MobileStackDetail {...props} />;
    }

    const stackLogsSection = (
        <StackLogsSection
            stackName={stackName}
            logsMode={logsMode}
            setLogsMode={setLogsMode}
            showServiceChips={isMultiContainerLayout}
            containerCount={containersLoadStatus === 'success' ? safeContainers.length : null}
            containersStarting={safeContainers.some(c => c.State === 'created')}
            reloadKey={logReloadKey}
            logsExpanded={logsExpanded}
            onToggleLogsExpand={toggleLogsExpand}
        />
    );

    const anatomyPanel = (
        <StackAnatomyPanel
            stackName={stackName}
            content={content}
            envContent={envContent}
            selectedEnvFile={selectedEnvFile}
            gitSourcePending={gitSourcePendingMap[stackName] ?? null}
            onEditCompose={openComposeEditor}
            onOpenFiles={canRead ? () => { setEditingCompose(true); setActiveTab('files'); } : undefined}
            onOpenLocation={openAuthoredLocation}
            onOpenGitSource={() => setGitSourceOpen(true)}
            onApplyUpdate={() => { void updateStack(); }}
            onRedeploy={() => deployStack()}
            applying={loadingAction === 'update'}
            canEdit={can('stack:edit', 'stack', stackName, activeNode?.id)}
            notifications={notifications}
            requestedTab={props.requestedAnatomyTab}
            serviceUrlEntry={serviceUrlEntry}
            onRetryServiceUrls={onRetryServiceUrls}
        />
    );

    const saveLabel = canSaveAndReapply ? 'Save & Reapply' : 'Save & Deploy';
    const anatomyResizable = anatomyMode === 'resizable' && !editingCompose && !editorFullscreen;

    return (
        <ErrorBoundary>
            <div className={`grid min-w-0 gap-6 ${editorFullscreen ? 'grid-cols-1' : anatomyResizable ? 'grid-cols-1 lg:grid-cols-[minmax(0,1fr)_24px_auto] lg:gap-0' : 'grid-cols-1 lg:grid-cols-2'} min-h-[600px] h-[calc(100vh-160px)] max-h-[1040px]`}>
                {/* Left column: identity + health strip + logs, stacked. Hidden in
                    editor fullscreen so the editor card fills the width. */}
                {!editorFullscreen && (
                <div className="flex min-h-0 min-w-0 flex-col gap-6" data-testid="stack-detail-primary-pane">
                    {/* Command Center Card (identity + health strip). Hidden when
                        the logs are expanded so the logs pane fills the column. */}
                    {!logsExpanded && (
                    <Card className={`rounded-xl border-muted bg-card ${isMultiContainerLayout && !containersExpanded ? 'flex flex-col min-h-0 max-h-[42%]' : isMultiContainerLayout && containersExpanded ? 'flex flex-col flex-1 min-h-0' : 'shrink-0'}`}>
                        <CardHeader className="p-4 pb-2">
                            <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0 flex-1">
                                    <StackIdentityHeader
                                        stackName={stackName}
                                        activeNode={activeNode}
                                        safeContainers={safeContainers}
                                        runtimeMode={runtimeMode}
                                        can={can}
                                        trivy={trivy}
                                        backupInfo={backupInfo}
                                        loadingAction={loadingAction}
                                        stackMisconfigScanning={stackMisconfigScanning}
                                        deployStack={deployStack}
                                        restartStack={restartStack}
                                        stopStack={stopStack}
                                        updateStack={updateStack}
                                        rollbackStack={rollbackStack}
                                        scanStackConfig={scanStackConfig}
                                        requestDeleteStack={requestDeleteStack}
                                        requestTakeDownStack={requestTakeDownStack}
                                        showTakeDown={showTakeDown}
                                        isSelfStack={isSelfStack}
                                        actionsReady={actionsReady}
                                        stackMuteActions={stackMuteActions}
                                        onOpenMonitor={onOpenMonitor}
                                    />
                                </div>
                                {recoveryResult && loadingAction == null && (
                                    <div className="shrink-0">
                                        <RecoveryChip
                                            stackName={stackName}
                                            result={recoveryResult}
                                            activeNode={activeNode}
                                            backupInfo={backupInfo}
                                            canDeploy={can('stack:deploy', 'stack', stackName, activeNode?.id)}
                                            onRetry={retryHandlerFor(recoveryResult.action, { deployStack, restartStack, updateStack, rollbackStack })}
                                            onRestart={restartStack}
                                            onRollback={rollbackStack}
                                            onRefreshState={onRefreshState}
                                            onDismiss={onDismissRecovery}
                                        />
                                    </div>
                                )}
                            </div>
                        </CardHeader>
                        <StackOperationBanner
                            stackName={stackName}
                            activeNode={activeNode}
                            panelStartedAt={panelStartedAt}
                            variant="band"
                        />
                        {isMultiContainerLayout ? (
                        <CardContent className="p-4 pt-2 flex-1 min-h-0">
                            {/* `block` keeps every card inside the pane width: the default
                                table wrapper sizes a card to its widest row, which pushes
                                the port link past the pane edge. The card wraps its action
                                icons so that clamp does not crush the port line. */}
                            <ScrollArea className="h-full" block>
                                <ContainersHealth
                                    safeContainers={safeContainers}
                                    containerStats={containerStats}
                                    containerStatsError={containerStatsError}
                                    containerStatsFailures={containerStatsFailures}
                                    isAdmin={isAdmin}
                                    activeNode={activeNode}
                                    openLogViewer={openLogViewer}
                                    openBashModal={openBashModal}
                                    onInspectImage={onInspectImage}
                                    onOpenServiceMonitor={onOpenServiceMonitor}
                                    serviceAction={serviceAction}
                                    canDeploy={can('stack:deploy', 'stack', stackName, activeNode?.id)}
                                    effectiveServices={effectiveServices}
                                    serviceUpdateStatuses={serviceUpdateStatuses}
                                    serviceUpdateInProgress={serviceUpdateInProgress}
                                    onRequestServiceUpdate={onRequestServiceUpdate}
                                    serviceUrlEntry={serviceUrlEntry}
                                    canEditServiceUrl={can('stack:edit', 'stack', stackName, activeNode?.id)}
                                    sourceServices={sourceServices}
                                    lockedServices={lockedServices}
                                    onEditServiceUrl={onEditServiceUrl}
                                    onRenameRetiredUrl={onRenameRetiredUrl}
                                    onRetryServiceUrls={onRetryServiceUrls}
                                    containersExpanded={containersExpanded}
                                    onToggleContainersExpand={toggleContainersExpand}
                                    containersLoadStatus={containersLoadStatus}
                                    containersLoadError={containersLoadError}
                                    onRetryContainersLoad={onRetryContainersLoad}
                                    syncStale={containersSyncStale}
                                    onRetrySync={onRetrySync}
                                    key={`${activeNode?.id ?? 'local'}:${stackName}`}
                                />
                            </ScrollArea>
                        </CardContent>
                        ) : (
                        <CardContent className="p-4 pt-2">
                            <ContainersHealth
                                safeContainers={safeContainers}
                                containerStats={containerStats}
                                containerStatsError={containerStatsError}
                                containerStatsFailures={containerStatsFailures}
                                isAdmin={isAdmin}
                                activeNode={activeNode}
                                openLogViewer={openLogViewer}
                                openBashModal={openBashModal}
                                onInspectImage={onInspectImage}
                                onOpenServiceMonitor={onOpenServiceMonitor}
                                serviceAction={serviceAction}
                                canDeploy={can('stack:deploy', 'stack', stackName, activeNode?.id)}
                                effectiveServices={effectiveServices}
                                serviceUpdateStatuses={serviceUpdateStatuses}
                                serviceUpdateInProgress={serviceUpdateInProgress}
                                onRequestServiceUpdate={onRequestServiceUpdate}
                                serviceUrlEntry={serviceUrlEntry}
                                canEditServiceUrl={can('stack:edit', 'stack', stackName, activeNode?.id)}
                                sourceServices={sourceServices}
                                lockedServices={lockedServices}
                                onEditServiceUrl={onEditServiceUrl}
                                onRenameRetiredUrl={onRenameRetiredUrl}
                                onRetryServiceUrls={onRetryServiceUrls}
                                containersLoadStatus={containersLoadStatus}
                                containersLoadError={containersLoadError}
                                onRetryContainersLoad={onRetryContainersLoad}
                                syncStale={containersSyncStale}
                                onRetrySync={onRetrySync}
                                key={`${activeNode?.id ?? 'local'}:${stackName}`}
                            />
                        </CardContent>
                        )}
                    </Card>
                    )}

                    {/* Logs Section (fills remaining left-column height). On multi-
                        container stacks a min-h guarantees logs are never hidden.
                        Hidden when containers are expanded to fill the column.
                        Both layouts share one wrapper element: the container list
                        arrives after the pane is on screen, and a different element
                        would remount it and open a second log stream on the node. */}
                    {!containersExpanded && (
                    <div className={`flex-1 flex flex-col ${isMultiContainerLayout ? 'min-h-[180px]' : 'min-h-0'}`}>
                        {stackLogsSection}
                    </div>
                    )}
                </div>
                )}

                {/* Right column: anatomy panel by default, Monaco editor when editing */}
                {editingCompose ? (
                    <Card className="rounded-xl border-muted overflow-hidden flex flex-col h-full min-h-0 min-w-0 bg-card">
                        {/* One line at every width: the actions collapse to icons in a
                            narrow pane instead of wrapping. The split save control
                            never shrinks, or its chevron gets clipped. The tab group scrolls
                            sideways when even the icon-only actions leave it too little room.
                            The 40rem breakpoint is the content width the labelled row needs (three
                            tabs, labelled Git Source and Save & Deploy, the split chevron, full
                            screen and close), so a standard desktop pane keeps its labels. Save &
                            Reapply is a little wider; the tab group absorbs the difference. */}
                        <div className="@container p-4 border-b border-muted flex flex-nowrap items-center gap-x-4 shrink-0 min-w-0">
                            <div className="flex flex-1 flex-nowrap items-center gap-4 min-w-0 overflow-x-auto py-1 -my-1 [scrollbar-width:none]">
                                <Tabs className="shrink-0" value={activeTab} onValueChange={(value) => setActiveTab(value as 'compose' | 'env' | 'files')}>
                                    <TabsList>
                                        <TabsHighlight className="rounded-md bg-brand/20" transition={springs.snappy}>
                                            <TabsHighlightItem value="compose">
                                                <TabsTrigger value="compose">compose.yaml</TabsTrigger>
                                            </TabsHighlightItem>
                                            <TabsHighlightItem value="env">
                                                <TabsTrigger value="env">.env</TabsTrigger>
                                            </TabsHighlightItem>
                                            {canRead && (
                                                <TabsHighlightItem value="files">
                                                    <TabsTrigger value="files">
                                                        <FolderOpen className="w-3.5 h-3.5 mr-1" strokeWidth={1.5} />
                                                        Files
                                                    </TabsTrigger>
                                                </TabsHighlightItem>
                                            )}
                                        </TabsHighlight>
                                    </TabsList>
                                </Tabs>

                                {activeTab === 'env' && envFiles.length > 1 && (
                                    <Select value={selectedEnvFile} onValueChange={changeEnvFile} disabled={hasUnsavedChanges() || isFileLoading}>
                                        <SelectTrigger className="h-9 text-xs bg-muted border-none w-[200px] shrink-0">
                                            <SelectValue placeholder="Select environment file" />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {envFiles.map((file) => (
                                                <SelectItem key={file} value={file} className="text-xs">
                                                    {file.split('/').pop()}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                )}
                            </div>
                            <div className="ml-auto flex shrink-0 flex-nowrap items-center justify-end gap-2">
                                {activeTab !== 'files' && canEditCompose && (
                                    <>
                                        <Button
                                            size="sm"
                                            variant="outline"
                                            className="rounded-lg relative"
                                            onClick={() => setGitSourceOpen(true)}
                                            aria-label="Git Source"
                                            title="Git Source"
                                        >
                                            <GitBranch className="w-4 h-4 @[40rem]:mr-2" strokeWidth={1.5} />
                                            <span className="hidden @[40rem]:inline">Git Source</span>
                                            {gitSourcePendingMap[stackName] && (
                                                <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-brand animate-pulse" />
                                            )}
                                        </Button>
                                        <div className="flex shrink-0 items-center">
                                            <Button size="sm" variant="default" className="rounded-l-lg rounded-r-none" onClick={(e) => { setEditorFullscreen(false); requestSaveAndDeploy(e); }} disabled={lifecycleBusy || !actionsReady} aria-label={saveLabel} title={saveLabel}>
                                                <Rocket className="w-4 h-4 @[40rem]:mr-2" strokeWidth={1.5} />
                                                <span className="hidden @[40rem]:inline">{saveLabel}</span>
                                            </Button>
                                            <DropdownMenu modal={false}>
                                                <DropdownMenuTrigger asChild>
                                                    <Button size="sm" variant="default" className="rounded-r-lg rounded-l-none border-l border-primary-foreground/20 px-1.5" disabled={lifecycleBusy} aria-label="More save actions">
                                                        <ChevronDown className="w-3.5 h-3.5" />
                                                    </Button>
                                                </DropdownMenuTrigger>
                                                <DropdownMenuContent align="end">
                                                    <DropdownMenuItem onClick={requestSave}>
                                                        <Save className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                                        Save Only
                                                    </DropdownMenuItem>
                                                    {canPullImages && (
                                                        <DropdownMenuItem
                                                            onClick={(e) => { setEditorFullscreen(false); requestSaveAndPullImages(e); }}
                                                            disabled={lifecycleBusy || !actionsReady}
                                                        >
                                                            <Download className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                                            Save &amp; Pull Images
                                                        </DropdownMenuItem>
                                                    )}
                                                    {onRecreateDockerEndpoint && (
                                                        <DropdownMenuItem
                                                            onClick={onRecreateDockerEndpoint}
                                                            disabled={lifecycleBusy || !actionsReady || hasUnsavedChanges()}
                                                            title={hasUnsavedChanges()
                                                                ? 'Save your changes first. To apply them with the endpoint, use Save & Reapply and choose the endpoint-only scope.'
                                                                : 'Recreates the saved Docker endpoint configuration without saving the editor.'}
                                                        >
                                                            <PlugZap className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                                            Recreate Docker endpoint
                                                        </DropdownMenuItem>
                                                    )}
                                                    <DropdownMenuItem onClick={discardChanges} className="text-destructive/80 focus:text-destructive">
                                                        <X className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                                        Discard Changes
                                                    </DropdownMenuItem>
                                                </DropdownMenuContent>
                                            </DropdownMenu>
                                        </div>
                                    </>
                                )}
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    className="rounded-lg h-8 w-8 p-0"
                                    onClick={() => setEditorFullscreen((v) => !v)}
                                    aria-label={editorFullscreen ? 'Exit full screen' : 'Full screen'}
                                    title={editorFullscreen ? 'Exit full screen' : 'Full screen'}
                                >
                                    {editorFullscreen
                                        ? <Minimize2 className="w-4 h-4" strokeWidth={1.5} />
                                        : <Maximize2 className="w-4 h-4" strokeWidth={1.5} />}
                                </Button>
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    className="rounded-lg h-8 w-8 p-0"
                                    onClick={closeComposeEditor}
                                    aria-label="Close editor"
                                >
                                    <X className="w-4 h-4" strokeWidth={1.5} />
                                </Button>
                            </div>
                        </div>
                        <div className="flex-1 min-h-0 flex flex-col">
                            {activeTab === 'files' && canRead ? (
                                <StackFileExplorer
                                    stackName={stackName}
                                    canEdit={can('stack:edit', 'stack', stackName, activeNode?.id)}
                                    isAdmin={isAdmin}
                                    isDarkMode={isDarkMode}
                                    onNavigateToCompose={() => setActiveTab('compose')}
                                    onNavigateToEnv={() => setActiveTab('env')}
                                    reveal={pendingReveal?.target.surface === 'files' ? pendingReveal : null}
                                    onRevealApplied={onRevealApplied}
                                />
                            ) : (
                                <>
                                    {activeTab === 'env' && (
                                        <div className="bg-brand/8 border-b border-brand/20 px-4 py-2 space-y-1 text-xs text-brand">
                                            <div className="flex items-center gap-2">
                                                <span>
                                                    Variables defined in the project environment file are available for substitution in your compose.yaml (e.g., <code className="bg-background px-1 rounded text-[10px]">${'{}'}VAR</code>). To pass them directly into your container, add <code className="bg-background px-1 rounded text-[10px]">env_file: - .env</code> to your service definition.
                                                </span>
                                            </div>
                                            {!envExists && (
                                                <div className="flex items-center gap-2">
                                                    <span>
                                                        {envInventoryFailed
                                                            ? ENV_READ_FAILED_NOTICE
                                                            : canEditCompose
                                                                ? 'This stack has no environment file yet. One will be created in the stack directory when you save.'
                                                                : 'This stack has no environment file yet.'}
                                                    </span>
                                                </div>
                                            )}
                                        </div>
                                    )}
                                    <div className="flex-1 min-h-0 overflow-hidden">
                                        {!isFileLoading && (
                                            <Suspense fallback={<div className="w-full h-full" aria-busy="true" />}>
                                                <Editor
                                                    height="100%"
                                                    language={activeTab === 'compose' ? 'yaml' : 'ini'}
                                                    theme={isDarkMode ? 'vs-dark' : 'vs'}
                                                    value={activeTab === 'compose' ? safeContent : safeEnvContent}
                                                    onMount={(editor) => {
                                                        monacoEditorRef.current = editor;
                                                        if (pendingReveal?.target.surface === 'compose'
                                                            && activeTab === 'compose'
                                                            && (pendingReveal.revision === undefined || safeContent === pendingReveal.revision)) {
                                                            revealLocation(editor, pendingReveal.location);
                                                            onRevealApplied?.();
                                                        } else if (editingCompose && activeTab === 'compose' && canEditCompose) {
                                                            editor.focus();
                                                        }
                                                    }}
                                                    onChange={(value) => {
                                                        if (!canEditCompose) return;
                                                        if (activeTab === 'compose') {
                                                            setContent(value || '');
                                                        } else {
                                                            setEnvContent(value || '');
                                                        }
                                                    }}
                                                    options={{
                                                        minimap: { enabled: false },
                                                        fontFamily: "'Geist Mono', monospace",
                                                        fontSize: 14,
                                                        padding: { top: 10 },
                                                        scrollBeyondLastLine: false,
                                                        readOnly: !canEditCompose || (activeTab === 'env' && !envExists && envInventoryFailed),
                                                    }}
                                                />
                                            </Suspense>
                                        )}
                                        {isFileLoading && (
                                            <div className="flex items-center justify-center h-full text-muted-foreground">
                                                Loading...
                                            </div>
                                        )}
                                    </div>
                                </>
                            )}
                        </div>
                    </Card>
                ) : anatomyResizable ? (
                    <AnatomyResizePane anatomyWidth={anatomyWidth} onCommitWidth={setAnatomyWidth}>
                        {anatomyPanel}
                    </AnatomyResizePane>
                ) : anatomyPanel}
            </div>
        </ErrorBoundary>
    );
}
