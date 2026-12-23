// Shared building blocks for the stack detail view. Extracted from EditorView so
// the desktop two-pane layout and the mobile segmented layout render the exact
// same identity header, container health list, and logs pane from one source.
import {
    RotateCw,
    Play,
    Square,
    Terminal,
    MoreVertical,
    Trash2,
    ScrollText,
    Undo2,
    Loader2,
    ShieldCheck,
    CloudDownload,
    ArrowDownToLine,
    Layers,
    List,
    Maximize2,
    Minimize2,
    AlertCircle,
    RefreshCw,
    HeartPulse,
    Eye,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '../ui/button';
import { Skeleton } from '../ui/skeleton';
import { CardTitle } from '../ui/card';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { StackMuteSubmenu } from '@/components/mute/MuteMenuItems';
import type { useStackMuteActions } from '@/hooks/useMuteRuleActions';
import { Sparkline } from '../ui/sparkline';
import { ImageSourceMenu } from '../ImageSourceMenu';
import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { resolvePublishedPortClick, proxyRoutesOf, senchoLabelsOf, type ServiceUrlEditBlock, type ServiceUrlEntry } from '@/lib/serviceUrlResolve';
import { ServicePortLink } from './ServicePortLink';
import { ServiceSenchoLinks } from './ServiceSenchoLinks';
import { applicationLink, presentServices } from '@/lib/senchoLabels';
import ErrorBoundary from '../ErrorBoundary';
import TerminalComponent from '../Terminal';
import StructuredLogViewer from '../StructuredLogViewer';
import type { Node } from '@/context/NodeContext';
import type { useAuth } from '@/context/AuthContext';
import type { ContainerInfo, ContainerStatsEntry, StackAction } from './EditorView';
import type { StatsFailures } from './hooks/useContainerStats';
import type { EffectiveServiceSpec } from '@/types/effectiveServices';
import type { StackServiceUpdateStatus } from '@/types/imageUpdates';
import { isConfirmedServiceUpdate } from '@/types/imageUpdates';
import { serviceUpdateButtonState } from './serviceUpdatePolicy';
import { isServiceStoppable, type StackRuntimeMode } from './stackRuntimeMode';
import { hitTarget } from '@/lib/hit-target';
import { cardActionLabel } from '@/lib/a11yLabels';
import { CONTAINER_LOOKUP_MS } from '@/lib/logStream';

const extractUptime = (status: string | undefined): string | null => {
    if (!status) return null;
    const match = status.match(/^\s*Up\s+(.+?)(?:\s*\(.*\))?\s*$/i);
    if (!match) return null;
    return `up ${match[1].trim()}`;
};

const healthcheckLabel = (
    health?: 'healthy' | 'unhealthy' | 'starting' | 'none',
): string | null => {
    if (!health || health === 'none') return null;
    return health;
};

type StackPill = {
    label: string;
    dotClass: string;
    className: string;
    pulse: boolean;
};

const getStackStatePill = (
    containers: ContainerInfo[],
    runtimeMode: StackRuntimeMode,
): StackPill | null => {
    if (!containers || containers.length === 0) return null;
    // A restart loop is the louder fact: it outranks the health suffixes and is
    // never reported as plain running, because Start/Restart cannot break it.
    if (runtimeMode === 'looping') {
        return {
            label: 'restarting',
            dotClass: 'bg-destructive',
            className: 'border-destructive/40 bg-destructive/10 text-destructive',
            pulse: true,
        };
    }
    if (runtimeMode === 'stopped') {
        return {
            label: 'exited',
            dotClass: 'bg-destructive',
            className: 'border-destructive/40 bg-destructive/10 text-destructive',
            pulse: false,
        };
    }
    if (containers.some(c => c.State === 'restarting')) {
        return {
            label: 'running · restarting',
            dotClass: 'bg-warning',
            className: 'border-warning/40 bg-warning/10 text-warning',
            pulse: true,
        };
    }
    const anyUnhealthy = containers.some(c => c.healthStatus === 'unhealthy');
    const anyStarting = containers.some(c => c.healthStatus === 'starting');
    const anyHealthy = containers.some(c => c.healthStatus === 'healthy');
    if (anyUnhealthy) {
        return {
            label: 'running · unhealthy',
            dotClass: 'bg-destructive',
            className: 'border-destructive/40 bg-destructive/10 text-destructive',
            pulse: true,
        };
    }
    if (anyStarting) {
        return {
            label: 'running · starting',
            dotClass: 'bg-warning',
            className: 'border-warning/40 bg-warning/10 text-warning',
            pulse: true,
        };
    }
    if (anyHealthy) {
        return {
            label: 'running · healthy',
            dotClass: 'bg-success',
            className: 'border-success/40 bg-success/10 text-success',
            pulse: true,
        };
    }
    return {
        label: 'running',
        dotClass: 'bg-success',
        className: 'border-success/40 bg-success/10 text-success',
        pulse: true,
    };
};

export interface StackIdentityHeaderProps {
    stackName: string;
    activeNode: Node | null;
    safeContainers: ContainerInfo[];
    /** How the stack is spending its runtime; drives the button set and pill. */
    runtimeMode: StackRuntimeMode;
    can: ReturnType<typeof useAuth>['can'];
    trivy: { available: boolean };
    backupInfo: { exists: boolean; timestamp: number | null };
    loadingAction: StackAction | null;
    stackMisconfigScanning: boolean;
    deployStack: (e: React.MouseEvent) => Promise<void>;
    restartStack: (e: React.MouseEvent) => Promise<void>;
    stopStack: (e: React.MouseEvent) => Promise<void>;
    updateStack: (e?: React.MouseEvent) => Promise<void>;
    rollbackStack: () => Promise<void>;
    scanStackConfig: () => Promise<void>;
    requestDeleteStack: () => void;
    requestTakeDownStack: (stackName: string) => void;
    showTakeDown: boolean;
    /** True when this stack is the running Sencho instance on the active node. */
    isSelfStack?: boolean;
    /** False while status evidence is not authoritative; disables lifecycle
     *  buttons so the editor never mutates against unknown runtime state. */
    actionsReady?: boolean;
    stackMuteActions?: ReturnType<typeof useStackMuteActions>;
    /** Opens the stack Monitor sheet on the Alerts tab. */
    onOpenMonitor?: () => void;
}

// Breadcrumb + serif title + state pill + action bar. The action buttons grow
// to a 44px touch target below md without changing desktop.
export function StackIdentityHeader({
    stackName,
    activeNode,
    safeContainers,
    runtimeMode,
    can,
    trivy,
    backupInfo,
    loadingAction,
    stackMisconfigScanning,
    deployStack,
    restartStack,
    stopStack,
    updateStack,
    rollbackStack,
    scanStackConfig,
    requestDeleteStack,
    requestTakeDownStack,
    showTakeDown,
    isSelfStack = false,
    actionsReady = false,
    stackMuteActions,
    onOpenMonitor,
}: StackIdentityHeaderProps) {
    // Distinct from the self-stack protection: readiness loss (pending/error/
    // stale hydration) disables the same buttons without claiming self identity.
    const selfProtected = isSelfStack;
    const actionsDisabled = loadingAction !== null || selfProtected || !actionsReady;
    return (
        <div className="flex flex-col gap-3">
            {/* Identity block */}
            <div className="flex flex-col gap-1.5">
                <div className="font-mono text-[10px] uppercase tracking-[0.22em] text-stat-subtitle">
                    {(activeNode?.name || 'local')} <span className="text-muted-foreground/60">›</span> stacks <span className="text-muted-foreground/60">›</span> {stackName}
                </div>
                <div className="flex items-center gap-3 flex-wrap">
                    <CardTitle className="font-heading text-3xl leading-none tracking-tight">{stackName}</CardTitle>
                    {(() => {
                        const pill = getStackStatePill(safeContainers, runtimeMode);
                        if (!pill) return null;
                        return (
                            <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 ${pill.className}`}>
                                <span
                                    aria-hidden="true"
                                    className={`h-1.5 w-1.5 rounded-full ${pill.dotClass} ${pill.pulse ? 'animate-[pulse_2.4s_ease-in-out_infinite]' : ''}`}
                                />
                                <span className="font-mono text-[10px] uppercase tracking-[0.18em]">{pill.label}</span>
                            </span>
                        );
                    })()}
                </div>
            </div>
            {/* Action Bar: deploy and delete affordances render against their own
                backend permissions so a delete-only or deploy-only persona sees
                exactly what they can act on. */}
            {(() => {
                const canDeploy = can('stack:deploy', 'stack', stackName, activeNode?.id);
                const canDelete = can('stack:delete', 'stack', stackName, activeNode?.id);
                const canRollback = canDeploy && backupInfo.exists;
                const canScan = trivy.available && canDeploy;
                const canMute = stackMuteActions?.canMute ?? false;
                const hasOverflowExtras = canRollback || canScan;
                const hasOverflow = hasOverflowExtras || canDelete || canMute || onOpenMonitor;
                if (!canDeploy && !hasOverflow) return null;
                return (
                    <div className="flex items-center gap-2 flex-wrap">
                        {canDeploy && (
                            <>
                                {runtimeMode === 'looping' ? (
                                    // Primary verb in a crash loop: Stop cancels the
                                    // pending restart policy restart. Start and Restart
                                    // would only race the loop, so neither is offered.
                                    <Button type="button" size="sm" data-testid="stack-stop-button" className="rounded-lg max-md:h-11 bg-brand text-brand-foreground hover:bg-brand/90" onClick={stopStack} disabled={actionsDisabled}>
                                        <Square className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                        {loadingAction === 'stop' ? 'Stopping...' : 'Stop'}
                                    </Button>
                                ) : runtimeMode === 'running' ? (
                                    <Button type="button" size="sm" data-testid="stack-deploy-button" className="rounded-lg max-md:h-11 bg-brand text-brand-foreground hover:bg-brand/90" onClick={restartStack} disabled={loadingAction !== null || !actionsReady}>
                                        <RotateCw className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                        {loadingAction === 'restart' ? 'Restarting...' : 'Restart'}
                                    </Button>
                                ) : (
                                    <Button type="button" size="sm" data-testid="stack-deploy-button" className="rounded-lg max-md:h-11 bg-brand text-brand-foreground hover:bg-brand/90" onClick={deployStack} disabled={actionsDisabled}>
                                        <Play className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                        {loadingAction === 'deploy' ? 'Starting...' : 'Start'}
                                    </Button>
                                )}
                                {runtimeMode === 'running' && (
                                    <Button type="button" size="sm" variant="outline" className="rounded-lg max-md:h-11" onClick={stopStack} disabled={actionsDisabled}>
                                        <Square className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                        {loadingAction === 'stop' ? 'Stopping...' : 'Stop'}
                                    </Button>
                                )}
                                {runtimeMode !== 'stopped' && showTakeDown && (
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        data-testid="stack-take-down-button"
                                        className="rounded-lg max-md:h-11 border-warning/40 text-warning hover:bg-warning/10"
                                        onClick={() => requestTakeDownStack(stackName)}
                                        disabled={actionsDisabled}
                                    >
                                        <ArrowDownToLine className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                        {loadingAction === 'down' ? 'Taking down...' : 'Take down'}
                                    </Button>
                                )}
                                <Button type="button" size="sm" variant="outline" className="rounded-lg max-md:h-11" onClick={updateStack} disabled={actionsDisabled}>
                                    <CloudDownload className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                    {loadingAction === 'update' ? 'Updating...' : 'Update'}
                                </Button>
                            </>
                        )}
                        {hasOverflow && (
                            <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                    <Button type="button" size="sm" variant="ghost" className="rounded-lg h-8 w-8 p-0 max-md:h-11 max-md:w-11" disabled={loadingAction !== null} aria-label="More actions">
                                        <MoreVertical className="w-4 h-4" strokeWidth={1.5} />
                                    </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end" className="w-48">
                                    {canRollback && (
                                        <DropdownMenuItem onClick={rollbackStack} disabled={actionsDisabled}>
                                            <Undo2 className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                            <div className="flex flex-col gap-0.5">
                                                <span>{loadingAction === 'rollback' ? 'Rolling back...' : 'Rollback'}</span>
                                                {backupInfo.timestamp && (
                                                    <span className="text-[10px] text-stat-subtitle font-mono">{new Date(backupInfo.timestamp).toLocaleString()}</span>
                                                )}
                                            </div>
                                        </DropdownMenuItem>
                                    )}
                                    {canScan && (
                                        <DropdownMenuItem onClick={scanStackConfig} disabled={loadingAction !== null || stackMisconfigScanning}>
                                            {stackMisconfigScanning ? (
                                                <Loader2 className="w-4 h-4 mr-2 animate-spin" strokeWidth={1.5} />
                                            ) : (
                                                <ShieldCheck className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                            )}
                                            {stackMisconfigScanning ? 'Scanning...' : 'Scan config'}
                                        </DropdownMenuItem>
                                    )}
                                    {onOpenMonitor && (
                                        <DropdownMenuItem onClick={onOpenMonitor}>
                                            <HeartPulse className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                            Monitor
                                        </DropdownMenuItem>
                                    )}
                                    {stackMuteActions && <StackMuteSubmenu actions={stackMuteActions} />}
                                    {(canRollback || canScan || onOpenMonitor || stackMuteActions?.canMute) && canDelete && <DropdownMenuSeparator />}
                                    {canDelete && (
                                        <DropdownMenuItem
                                            className="text-destructive focus:text-destructive focus:bg-destructive/10"
                                            disabled={actionsDisabled}
                                            onClick={requestDeleteStack}
                                        >
                                            <Trash2 className="w-4 h-4 mr-2" strokeWidth={1.5} />
                                            {loadingAction === 'delete' ? 'Deleting...' : 'Delete'}
                                        </DropdownMenuItem>
                                    )}
                                </DropdownMenuContent>
                            </DropdownMenu>
                        )}
                    </div>
                );
            })()}
        </div>
    );
}

/** Optional per-card Update/Rebuild affordance for flattened single-container
 *  multi-service rows. Pass only from that call site; leave undefined on
 *  multi-replica nested children and the single-service flat path. */
export interface ServiceUpdateAffordance {
    hasUpdate: boolean;
    mode: 'update' | 'rebuild';
    showUpdateAction: boolean;
    busy: boolean;
    replicaCopy: string;
    /** Set when the service's io.sencho.update label rules an update out; the backend refuses it too. */
    policyBlocked?: { title: string };
    onRequest: () => void;
}

export interface ContainersHealthProps {
    safeContainers: ContainerInfo[];
    containerStats: Record<string, ContainerStatsEntry>;
    containerStatsError: string | null;
    /** Running containers whose stats stream is failing, with the cause of each. */
    containerStatsFailures?: StatsFailures;
    isAdmin: boolean;
    activeNode: Node | null;
    openLogViewer: (containerId: string, containerName: string) => void;
    openBashModal: (containerId: string, containerName: string) => void;
    onInspectImage?: (imageId: string, imageRef: string) => void;
    /** Opens Monitor (Alerts tab); preselects the Compose service in add forms when listed. */
    onOpenServiceMonitor?: (serviceName: string) => void;
    serviceAction: (action: 'start' | 'stop' | 'restart', serviceName: string) => Promise<void>;
    /**
     * Stack-and-node-scoped `stack:deploy`, resolved by the caller. Every
     * service lifecycle affordance (flat card kebab, multi-replica header,
     * empty-service row) lives behind it so a read-only user never sees an
     * action the backend would refuse with 403.
     */
    canDeploy: boolean;
    // Declared Compose services from the effective model. Multi-service
    // headers (owning Update/Rebuild + badge + Start/Stop/Restart) render only
    // when this has more than one entry; empty/single leaves the flat
    // container-card layout below untouched. Optional so callers that never
    // deal in services (and existing tests) can omit them.
    effectiveServices?: EffectiveServiceSpec[];
    serviceUpdateStatuses?: StackServiceUpdateStatus[];
    serviceUpdateInProgress?: { service: string; mode: 'update' | 'rebuild' } | null;
    onRequestServiceUpdate?: (serviceName: string, mode: 'update' | 'rebuild') => void;
    containersExpanded?: boolean;
    onToggleContainersExpand?: () => void;
    containersLoadStatus?: 'idle' | 'loading' | 'success' | 'error';
    containersLoadError?: string | null;
    onRetryContainersLoad?: () => void;
    /**
     * Soft live-refresh failures exhausted. Shown only when container cards are
     * visible (containersLoadStatus === 'success'). When status is 'error', the
     * existing error card Retry is sufficient and this chip is suppressed.
     */
    syncStale?: boolean;
    onRetrySync?: () => void;
    serviceUrlEntry?: ServiceUrlEntry | null;
    canEditServiceUrl?: boolean;
    sourceServices?: readonly string[] | null;
    lockedServices?: ReadonlyMap<string, ServiceUrlEditBlock>;
    onEditServiceUrl?: (serviceName: string) => void;
    /** Desktop only: the phone layout passes no handler, so the flag shows without the rename. */
    onRenameRetiredUrl?: (serviceName: string) => void;
    onRetryServiceUrls?: () => void;
}

const WEB_UI_PORTS = [32400, 8989, 7878, 9696, 5055, 8080, 80, 443, 3000, 9000];
const IGNORE_PORTS = [1900, 53, 22];

/** The published TCP port a card links, preferring well-known web UI ports. UDP is not browser-openable, so it never backs a link. */
function pickMainPort(container: ContainerInfo): { publicPort: number; privatePort: number } | null {
    const tcpPorts = (container.Ports ?? []).filter(p => p.Type !== 'udp');
    if (tcpPorts.length === 0) return null;
    let match = tcpPorts.find(p => WEB_UI_PORTS.includes(p.PrivatePort));
    if (!match) match = tcpPorts.find(p => WEB_UI_PORTS.includes(p.PublicPort));
    if (!match) match = tcpPorts.find(p => !IGNORE_PORTS.includes(p.PrivatePort) && !IGNORE_PORTS.includes(p.PublicPort));
    const chosen = match || tcpPorts[0];
    return { publicPort: chosen.PublicPort, privatePort: chosen.PrivatePort };
}

/** True when a published-port link on one of these containers already opens the service's `io.sencho.url`. */
function portLinkOpensApplication(
    containers: readonly ContainerInfo[],
    service: string | undefined,
    entry: ServiceUrlEntry | null,
    node: Node | null | undefined,
): boolean {
    const application = applicationLink(senchoLabelsOf(entry), service);
    if (!application) return false;
    return containers.some(container => {
        const port = pickMainPort(container);
        if (!port || !port.publicPort || !port.privatePort) return false;
        const click = resolvePublishedPortClick({
            entry,
            serviceName: container.Service,
            publicPort: port.publicPort,
            privatePort: port.privatePort,
            portLabel: '',
            node,
        });
        return click.kind === 'link' && click.href === application.url;
    });
}

/**
 * One container is worth a callout when it is unhealthy, when Docker is still
 * trying to run it (restarting, dead, or created and never started), or when the
 * stack is running and the container is down with a failure. A stop records a
 * non-zero exit on a helper that ignores SIGTERM (137 for SIGKILL, 143 for the
 * signal itself), so when every container is down the stack was stopped on
 * purpose and the exit code says how it stopped, not that it failed.
 */
function containerNeedsAttention(container: ContainerInfo, stackIsRunning: boolean): boolean {
    if (container.healthStatus === 'unhealthy') return true;
    if (container.State === 'running') return false;
    if (container.State === 'restarting' || container.State === 'dead' || container.State === 'created') return true;
    if (!stackIsRunning) return false;
    return !(container.State === 'exited' && /^exited \(0\)/i.test(container.Status ?? ''));
}

/**
 * A hidden helper needs attention when one of its containers is unhealthy,
 * restarting, dead, or created but never started, when only some of its replicas
 * exist while the rest of the stack runs, or when it has no container at all
 * while the rest of the stack is running. A helper that exited cleanly (a
 * finished one-shot job), a helper that declares no replicas, and every helper of
 * a stopped stack do not count, whatever exit code the stop produced. A stopped
 * stack still lists its exited containers, so "running" means a container is up,
 * not that the list is nonempty.
 */
function hiddenServiceNeedsAttention(
    group: readonly ContainerInfo[],
    expectedReplicas: number,
    stackIsRunning: boolean,
): boolean {
    if (group.some(container => containerNeedsAttention(container, stackIsRunning))) return true;
    if (!stackIsRunning) return false;
    return group.length < expectedReplicas;
}

const NO_STATS_FAILURES: StatsFailures = new Map();

const displayContainerName = (container: ContainerInfo): string =>
    container?.Names?.[0]?.replace(/^\//, '') || container?.Id?.slice(0, 12) || 'container';

// Per-container health strip: status badge, uptime, ports, and CPU/Mem/Net
// sparklines. Row action buttons grow to a 44px touch target below md.
export function ContainersHealth({
    safeContainers,
    containerStats,
    containerStatsError,
    containerStatsFailures = NO_STATS_FAILURES,
    isAdmin,
    activeNode,
    openLogViewer,
    openBashModal,
    onInspectImage,
    onOpenServiceMonitor,
    serviceAction,
    canDeploy,
    effectiveServices = [],
    serviceUpdateStatuses = [],
    serviceUpdateInProgress = null,
    onRequestServiceUpdate,
    containersExpanded,
    onToggleContainersExpand,
    containersLoadStatus = 'success',
    containersLoadError = null,
    onRetryContainersLoad,
    syncStale = false,
    onRetrySync,
    serviceUrlEntry = null,
    canEditServiceUrl = false,
    sourceServices,
    lockedServices,
    onEditServiceUrl,
    onRenameRetiredUrl,
    onRetryServiceUrls,
}: ContainersHealthProps) {
    // Multi-service only: a single-service stack keeps the existing flat layout
    // untouched, including its per-container Start/Stop/Restart kebab.
    const isMultiService = effectiveServices.length > 1;
    // Compact mode hides sparkline grids across all containers for a denser
    // list. Detailed mode (default) shows CPU / Mem / Net per container.
    const [density, setDensity] = useState<'compact' | 'detailed'>(
        safeContainers.length > 1 ? 'compact' : 'detailed',
    );
    // Helper services the stack marks hidden collapse behind one row; the row keeps
    // their health visible and reveals them in place.
    const [showHidden, setShowHidden] = useState(false);
    const sencho = senchoLabelsOf(serviceUrlEntry);
    const renameRetiredUrlFor = (service: string | undefined) =>
        canEditServiceUrl && onRenameRetiredUrl && service && sourceServices?.includes(service)
            ? () => onRenameRetiredUrl(service)
            : undefined;
    const presentation = presentServices(effectiveServices.map(spec => spec.name), sencho);
    const specByName = new Map(effectiveServices.map(spec => [spec.name, spec]));
    const orderedSpecs = presentation.order.flatMap(name => specByName.get(name) ?? []);
    const hiddenSpecs = orderedSpecs.filter(spec => presentation.hidden.has(spec.name));
    const visibleSpecs = showHidden ? orderedSpecs : orderedSpecs.filter(spec => !presentation.hidden.has(spec.name));
    // A stopped stack still lists its exited containers, so "running" means a container is up.
    const stackIsRunning = safeContainers.some(c => c.State === 'running');
    const hiddenNeedingAttention = hiddenSpecs.filter(spec =>
        hiddenServiceNeedsAttention(
            safeContainers.filter(c => c.Service === spec.name),
            spec.expectedReplicas,
            stackIsRunning,
        ),
    ).length;
    // Summary strip + density/expand toggles: multi-container stacks only,
    // whether the body is flat or grouped by declared service.
    const total = safeContainers.length;
    const running = safeContainers.filter(c => c.State === 'running').length;
    const unhealthy = safeContainers.filter(c => c.healthStatus === 'unhealthy').length;
    const paused = safeContainers.filter(c => c.State === 'paused').length;
    const densityToolbar = total > 1 ? (
        <div className="flex items-center justify-between mb-1 px-1">
            <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.14em] text-stat-subtitle">
                <span>{total} container{total !== 1 ? 's' : ''}</span>
                <span className="text-success/80">{running} up</span>
                {paused > 0 && <span className="text-warning/80">{paused} paused</span>}
                {unhealthy > 0 && <span className="text-destructive/80">{unhealthy} unhealthy</span>}
            </div>
            <div className="flex items-center gap-1">
                <div className="inline-flex rounded-md border border-muted bg-muted/30 p-0.5">
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            onClick={() => setDensity('compact')}
                            className={`rounded px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide transition-colors ${density === 'compact' ? 'bg-brand/15 text-brand' : 'text-stat-subtitle hover:text-foreground'}`}
                            aria-pressed={density === 'compact'}
                            aria-label="Compact view"
                          >
                            <List className="h-3 w-3" strokeWidth={1.5} />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>Compact view</TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            onClick={() => setDensity('detailed')}
                            className={`rounded px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide transition-colors ${density === 'detailed' ? 'bg-brand/15 text-brand' : 'text-stat-subtitle hover:text-foreground'}`}
                            aria-pressed={density === 'detailed'}
                            aria-label="Detailed view"
                          >
                            <Layers className="h-3 w-3" strokeWidth={1.5} />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>Detailed view</TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                    {onToggleContainersExpand && (
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <button
                                type="button"
                                onClick={onToggleContainersExpand}
                                className={`rounded px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide transition-colors ${containersExpanded ? 'bg-brand/15 text-brand' : 'text-stat-subtitle hover:text-foreground'}`}
                                aria-pressed={containersExpanded}
                                aria-label={containersExpanded ? 'Collapse containers' : 'Expand containers'}
                              >
                                {containersExpanded
                                  ? <Minimize2 className="h-3 w-3" strokeWidth={1.5} />
                                  : <Maximize2 className="h-3 w-3" strokeWidth={1.5} />}
                              </button>
                            </TooltipTrigger>
                            <TooltipContent>{containersExpanded ? 'Collapse containers' : 'Expand containers'}</TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                    )}
                </div>
            </div>
        </div>
    ) : null;

    // One container card. `hideServiceMenu` drops the per-container
    // Start/Stop/Restart kebab on multi-replica nested children; the
    // declared-service header above owns lifecycle actions there. Flattened
    // single-container multi-service rows pass updateAffordance and keep the
    // kebab (`hideServiceMenu=false`). Single-service flat rows leave
    // updateAffordance undefined.
    const renderServiceUpdateButton = (affordance: ServiceUpdateAffordance) => {
        if (!affordance.showUpdateAction) return null;
        return (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 rounded-md px-2 max-md:h-11"
                    onClick={affordance.onRequest}
                    disabled={affordance.busy || Boolean(affordance.policyBlocked)}
                  >
                    <CloudDownload className="h-3.5 w-3.5 mr-1.5" strokeWidth={1.5} />
                    {affordance.busy
                        ? (affordance.mode === 'rebuild' ? 'Rebuilding...' : 'Updating...')
                        : (affordance.mode === 'rebuild' ? 'Rebuild' : 'Update')}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{affordance.policyBlocked?.title ?? affordance.replicaCopy}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
        );
    };

    // Read-only users get no lifecycle kebab at all: it holds only Start/Stop/
    // Restart, and the backend refuses those without `stack:deploy`.
    const renderServiceLifecycleMenu = (serviceName: string, serviceIsActive: boolean, cardName = serviceName) => {
        if (!canDeploy) return null;
        return (
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button
                        size="icon"
                        variant="ghost"
                        className="h-7 w-7 rounded-md max-md:h-11 max-md:w-11"
                        aria-label={cardActionLabel('Service actions', cardName)}
                    >
                        <MoreVertical className="h-3.5 w-3.5" strokeWidth={1.5} />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    {serviceIsActive ? (
                        <>
                            <DropdownMenuItem onSelect={() => serviceAction('restart', serviceName)}>
                                Restart service
                            </DropdownMenuItem>
                            <DropdownMenuItem onSelect={() => serviceAction('stop', serviceName)}>
                                Stop service
                            </DropdownMenuItem>
                        </>
                    ) : (
                        <DropdownMenuItem onSelect={() => serviceAction('start', serviceName)}>
                            Start service
                        </DropdownMenuItem>
                    )}
                </DropdownMenuContent>
            </DropdownMenu>
        );
    };

    const renderContainerCard = (
        container: ContainerInfo,
        hideServiceMenu: boolean,
        updateAffordance?: ServiceUpdateAffordance,
        // False on replica cards of a multi-replica service: the service header carries its links once.
        showSenchoLinks = true,
    ) => {
                        const mainPortPick = pickMainPort(container);
                        const mainPort = mainPortPick?.publicPort;
                        const mainPortPrivate = mainPortPick?.privatePort;
                        const mainPortProto = mainPortPick ? 'tcp' : undefined;

                        const portLabel = mainPort && mainPortPrivate
                            ? `${mainPort} → ${mainPortPrivate}/${mainPortProto}`
                            : '';

                        const containerName = displayContainerName(container);
                        const composeService = container.Service;
                        // Icon buttons repeat on every card, so each name carries the card's
                        // service, or the container when the service has more than one card.
                        const cardName = composeService && safeContainers.filter(c => c.Service === composeService).length === 1
                            ? composeService
                            : containerName;
                        const isActive = container.State === 'running' || container.State === 'paused';
                        const health = container.healthStatus;
                        const uptime = isActive ? extractUptime(container.Status) : null;
                        const hcLabel = healthcheckLabel(health);
                        const stats = containerStats[container?.Id];
                        const history = stats?.history;
                        // This container's stream failed: any reading on its card is the
                        // last one received, not a live value.
                        const statsFailure = isActive ? containerStatsFailures.get(container?.Id) : undefined;

                        const badgeClass = health === 'unhealthy' || !isActive
                            ? 'bg-destructive text-destructive-foreground'
                            : health === 'starting'
                                ? 'bg-warning text-warning-foreground'
                                : 'bg-success text-success-foreground';
                        const badgeGlyph = health === 'unhealthy' || !isActive ? '✗' : health === 'starting' ? '…' : '✓';
                        const sparkStroke = health === 'unhealthy' ? 'var(--destructive)' : health === 'starting' ? 'var(--warning)' : 'var(--chart-1)';

                        return (
                            <div key={container?.Id || Math.random()} className="min-w-0 max-w-full rounded-lg border border-card-border border-t-card-border-top bg-card shadow-card-bevel px-3 py-2.5">
                                {/* The action cluster does not shrink. A 12rem floor wraps it
                                    under the name before a narrow pane can crush the port link. */}
                                <div className="flex min-w-0 max-w-full flex-wrap items-start justify-between gap-4">
                                    <div className="flex min-w-[12rem] max-w-full flex-1 items-start gap-3 max-md:min-w-0 max-md:basis-full">
                                        <div className={cn('mt-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold', badgeClass)}>
                                            {badgeGlyph}
                                        </div>
                                        <div className="flex min-w-0 max-w-full flex-col gap-0.5">
                                            <div className="flex min-w-0 items-center gap-2">
                                                <div className="truncate font-mono text-sm text-foreground">{containerName}</div>
                                                {statsFailure && (
                                                    <span
                                                        className="shrink-0 rounded-md border border-warning/30 bg-warning/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wide text-warning-foreground"
                                                        title={statsFailure === 'stream'
                                                            ? 'The node reported that this container\'s stats stream failed or ended.'
                                                            : 'Stats for this container are not arriving. The node may be unreachable.'}
                                                        data-testid="container-stats-failed"
                                                    >
                                                        Stats unavailable
                                                    </span>
                                                )}
                                                {updateAffordance?.hasUpdate && (
                                                    <span className="shrink-0 rounded-full border border-brand/30 bg-brand/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wide text-brand">
                                                        Update
                                                    </span>
                                                )}
                                            </div>
                                            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-stat-subtitle">
                                                {uptime ? <span>{uptime}</span> : <span>{(container.State || 'unknown').toLowerCase()}</span>}
                                                {hcLabel ? <><span>·</span><span>{hcLabel}</span></> : null}
                                                {mainPort && mainPortPrivate ? (
                                                    <>
                                                        <span>·</span>
                                                        <ServicePortLink
                                                            portLabel={portLabel}
                                                            publicPort={mainPort}
                                                            privatePort={mainPortPrivate}
                                                            serviceName={composeService}
                                                            cardName={cardName}
                                                            entry={serviceUrlEntry}
                                                            node={activeNode}
                                                            canEdit={canEditServiceUrl}
                                                            sourceServices={sourceServices}
                                                            lockedServices={lockedServices}
                                                            onEdit={onEditServiceUrl}
                                                            onRetry={onRetryServiceUrls}
                                                        />
                                                    </>
                                                ) : null}
                                            </div>
                                            {showSenchoLinks && (
                                                <ServiceSenchoLinks
                                                    resolution={sencho}
                                                    service={composeService}
                                                    applicationLinkShown={portLinkOpensApplication([container], composeService, serviceUrlEntry, activeNode)}
                                                    proxyRoutes={proxyRoutesOf(serviceUrlEntry, composeService)}
                                                    onRenameRetiredUrl={renameRetiredUrlFor(composeService)}
                                                    updateStatus={serviceUpdateStatuses.find(s => s.service === composeService)}
                                                />
                                            )}
                                        </div>
                                    </div>
                                    <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1">
                                        {updateAffordance ? renderServiceUpdateButton(updateAffordance) : null}
                                        <ImageSourceMenu
                                            imageRef={container.Image}
                                            imageId={container.ImageID}
                                            subject={cardName}
                                            className="h-7 w-7 rounded-md max-md:h-11 max-md:w-11"
                                        />
                                        <TooltipProvider>
                                          <Tooltip>
                                            <TooltipTrigger asChild>
                                              <Button
                                                size="icon"
                                                variant="ghost"
                                                className="h-7 w-7 rounded-md max-md:h-11 max-md:w-11"
                                                onClick={() => openLogViewer(container?.Id, containerName)}
                                                disabled={!isActive}
                                                aria-label={cardActionLabel('View logs', cardName)}
                                              >
                                                <ScrollText className="h-3.5 w-3.5" strokeWidth={1.5} />
                                              </Button>
                                            </TooltipTrigger>
                                            <TooltipContent>View logs</TooltipContent>
                                          </Tooltip>
                                        </TooltipProvider>
                                        {onInspectImage && (
                                          <TooltipProvider>
                                            <Tooltip>
                                              <TooltipTrigger asChild>
                                                <Button
                                                  size="icon"
                                                  variant="ghost"
                                                  className="h-7 w-7 rounded-md max-md:h-11 max-md:w-11"
                                                  onClick={() => {
                                                    if (!container.ImageID) return;
                                                    onInspectImage(container.ImageID, container.Image ?? '');
                                                  }}
                                                  disabled={!container.ImageID}
                                                  aria-label={cardActionLabel('Inspect image', cardName)}
                                                >
                                                  <Eye className="h-3.5 w-3.5" strokeWidth={1.5} />
                                                </Button>
                                              </TooltipTrigger>
                                              <TooltipContent>Inspect image</TooltipContent>
                                            </Tooltip>
                                          </TooltipProvider>
                                        )}
                                        {onOpenServiceMonitor && composeService && (
                                          <TooltipProvider>
                                            <Tooltip>
                                              <TooltipTrigger asChild>
                                                <Button
                                                  size="icon"
                                                  variant="ghost"
                                                  className="h-7 w-7 rounded-md max-md:h-11 max-md:w-11"
                                                  onClick={() => onOpenServiceMonitor(composeService)}
                                                  aria-label={cardName === composeService ? `Monitor ${composeService}` : cardActionLabel(`Monitor ${composeService}`, cardName)}
                                                >
                                                  <HeartPulse className="h-3.5 w-3.5" strokeWidth={1.5} />
                                                </Button>
                                              </TooltipTrigger>
                                              <TooltipContent>Monitor {composeService}</TooltipContent>
                                            </Tooltip>
                                          </TooltipProvider>
                                        )}
                                        {isAdmin && (
                                          <TooltipProvider>
                                            <Tooltip>
                                              <TooltipTrigger asChild>
                                                <Button
                                                  size="icon"
                                                  variant="ghost"
                                                  className="h-7 w-7 rounded-md max-md:h-11 max-md:w-11"
                                                  onClick={() => openBashModal(container?.Id, containerName)}
                                                  disabled={!isActive}
                                                  aria-label={cardActionLabel('Open bash shell', cardName)}
                                                >
                                                  <Terminal className="h-3.5 w-3.5" strokeWidth={1.5} />
                                                </Button>
                                              </TooltipTrigger>
                                              <TooltipContent>Open bash shell</TooltipContent>
                                            </Tooltip>
                                          </TooltipProvider>
                                        )}
                                        {!hideServiceMenu && container.Service && (
                                            renderServiceLifecycleMenu(
                                                container.Service,
                                                isServiceStoppable([container]),
                                                cardName,
                                            )
                                        )}
                                    </div>
                                </div>
                                {isActive && density === 'detailed' ? (
                                    <div className="mt-2 grid grid-cols-[minmax(0,0.85fr)_minmax(0,0.85fr)_minmax(0,1.3fr)] gap-2">
                                        {[
                                            { label: 'cpu', value: stats?.cpu ?? '-', points: history?.cpu ?? [] },
                                            { label: 'mem', value: stats?.ram ?? '-', points: history?.mem ?? [] },
                                            { label: 'net i/o', value: stats?.net ?? '-', points: history?.netIn ?? [] },
                                        ].map(({ label, value, points }) => (
                                            <div
                                                key={label}
                                                className="flex min-w-0 items-center gap-2 rounded-md bg-background/60 px-2 py-1.5"
                                            >
                                                <div className="min-w-0 flex flex-col">
                                                    <span className="font-mono text-[10px] leading-3 uppercase tracking-[0.18em] text-stat-subtitle">{label}</span>
                                                    <span
                                                        className={cn('font-mono text-xs tabular-nums truncate', statsFailure ? 'text-muted-foreground' : 'text-foreground')}
                                                        title={value === '-' ? undefined : statsFailure ? `Last reading, stats unavailable: ${value}` : value}
                                                        data-stale={statsFailure && value !== '-' ? 'true' : undefined}
                                                    >
                                                        {value}
                                                    </span>
                                                </div>
                                                <div className={cn('ml-auto h-5 w-16 shrink min-w-8', statsFailure && 'opacity-40')} data-stale-spark={statsFailure ? 'true' : undefined}>
                                                    <Sparkline points={points} stroke={sparkStroke} fill={sparkStroke} showPeak={false} />
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                ) : null}
                            </div>
                        );
    };

    const failedStatsNames = safeContainers
        .filter(c => c?.State === 'running' && containerStatsFailures.has(c.Id))
        .map(displayContainerName);

    const showConfirmedEmpty = containersLoadStatus === 'success' && safeContainers.length === 0;

    if (containersLoadStatus === 'idle' || containersLoadStatus === 'loading') {
        return (
            <div className="space-y-2">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-16 w-full" />
                <Skeleton className="h-16 w-full" />
            </div>
        );
    }

    if (containersLoadStatus === 'error') {
        return (
            <div className="rounded-lg border border-card-border bg-card/40 p-4 text-center">
                <AlertCircle className="mx-auto mb-2 h-8 w-8 text-muted-foreground" aria-hidden />
                <p className="mb-3 text-sm text-muted-foreground">
                    {containersLoadError ?? 'Could not load containers.'}
                </p>
                {onRetryContainersLoad && (
                    <Button type="button" variant="outline" size="sm" onClick={onRetryContainersLoad}>
                        <RefreshCw className="h-4 w-4" />
                        Retry
                    </Button>
                )}
            </div>
        );
    }

    return (
        <div>
            {containerStatsError && safeContainers.length > 0 && (
                <div className="mb-3 flex items-center justify-end">
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="text-[10px] uppercase tracking-wider font-mono text-warning-foreground bg-warning/10 border border-warning/30 rounded-md px-2 py-0.5">
                            Stats unavailable
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>
                          {containerStatsError}
                          {failedStatsNames.length > 0 && ` Affected: ${failedStatsNames.join(', ')}.`}
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                </div>
            )}
            {syncStale && onRetrySync && (
                <div className="mb-3 flex items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning/10 px-2 py-1.5">
                    <span className="text-[10px] uppercase tracking-wider font-mono text-warning-foreground">
                        Container state may be stale
                    </span>
                    <Button type="button" variant="outline" size="sm" className="h-7" onClick={onRetrySync}>
                        <RefreshCw className="h-3.5 w-3.5" />
                        Retry
                    </Button>
                </div>
            )}
            {densityToolbar}
            {isMultiService ? (
                <div className="flex flex-col gap-3">
                    {visibleSpecs.map(spec => {
                        const group = safeContainers.filter(c => c.Service === spec.name);
                        const status = serviceUpdateStatuses.find(s => s.service === spec.name);
                        const busy = serviceUpdateInProgress?.service === spec.name;
                        const hasUpdate = status ? isConfirmedServiceUpdate(status) : false;
                        const mode: 'update' | 'rebuild' = !hasUpdate && spec.hasBuild ? 'rebuild' : 'update';
                        // Registry Update only when a check confirmed a pending
                        // image update (clears after a successful recheck). Rebuild
                        // stays available for build-backed services without one.
                        // Stack-level Update in the identity header remains the
                        // always-on full-stack pull path.
                        const showUpdateAction = hasUpdate || spec.hasBuild;
                        // A restarting container is already under Docker's control,
                        // so the menu offers Restart/Stop rather than a Start that
                        // only races the restart policy.
                        const serviceIsActive = isServiceStoppable(group);
                        const runningCount = group.filter(c => c.State === 'running').length;
                        const replicaWord = spec.expectedReplicas === 1 ? 'replica' : 'replicas';
                        const replicaCopy = mode === 'rebuild'
                            ? `Rebuilds all ${spec.expectedReplicas} ${replicaWord}`
                            : `Updates all ${spec.expectedReplicas} ${replicaWord}`;
                        // A service whose label is `disabled` keeps its Update
                        // button off and says why; the route refuses it anyway.
                        const policyState = serviceUpdateButtonState(sencho, spec.name);
                        const updateAffordance: ServiceUpdateAffordance = {
                            hasUpdate,
                            mode,
                            showUpdateAction,
                            busy,
                            replicaCopy,
                            ...(policyState.disabled ? { policyBlocked: { title: policyState.title ?? '' } } : {}),
                            onRequest: () => onRequestServiceUpdate?.(spec.name, mode),
                        };

                        // Single-container declared service: one flat card with
                        // Update left of ImageSourceMenu and the lifecycle kebab.
                        if (group.length === 1) {
                            return (
                                <div key={spec.name}>
                                    {renderContainerCard(group[0], false, updateAffordance)}
                                </div>
                            );
                        }

                        // Zero containers: compact row (name + Update + kebab),
                        // not renderContainerCard (no ContainerInfo).
                        if (group.length === 0) {
                            return (
                                <div
                                    key={spec.name}
                                    className="flex items-center justify-between gap-3 rounded-lg border border-card-border bg-muted/40 px-3 py-2"
                                >
                                    <div className="flex min-w-0 flex-col gap-0.5">
                                        <div className="flex min-w-0 items-center gap-2">
                                            <span className="truncate font-mono text-sm font-medium text-foreground">{spec.name}</span>
                                            {hasUpdate && (
                                                <span className="rounded-full border border-brand/30 bg-brand/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wide text-brand">
                                                    Update
                                                </span>
                                            )}
                                        </div>
                                        <ServiceSenchoLinks resolution={sencho} service={spec.name} applicationLinkShown={false} proxyRoutes={proxyRoutesOf(serviceUrlEntry, spec.name)} onRenameRetiredUrl={renameRetiredUrlFor(spec.name)} updateStatus={status} />
                                    </div>
                                    <div className="flex shrink-0 items-center gap-1">
                                        {renderServiceUpdateButton(updateAffordance)}
                                        {renderServiceLifecycleMenu(spec.name, isServiceStoppable(group))}
                                    </div>
                                </div>
                            );
                        }

                        // Multi-replica: keep header + nested children (no
                        // updateAffordance on child cards).
                        return (
                            <div key={spec.name} className="flex flex-col gap-2">
                                <div className="flex items-center justify-between gap-3 rounded-lg border border-card-border bg-muted/40 px-3 py-2">
                                    <div className="flex min-w-0 flex-col gap-0.5">
                                        <div className="flex min-w-0 items-center gap-2">
                                            <span className="truncate font-mono text-sm font-medium text-foreground">{spec.name}</span>
                                            <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-stat-subtitle">
                                                {runningCount}/{spec.expectedReplicas} running
                                            </span>
                                            {hasUpdate && (
                                                <span className="rounded-full border border-brand/30 bg-brand/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wide text-brand">
                                                    Update
                                                </span>
                                            )}
                                        </div>
                                        <ServiceSenchoLinks
                                            resolution={sencho}
                                            service={spec.name}
                                            applicationLinkShown={portLinkOpensApplication(group, spec.name, serviceUrlEntry, activeNode)}
                                            proxyRoutes={proxyRoutesOf(serviceUrlEntry, spec.name)}
                                            onRenameRetiredUrl={renameRetiredUrlFor(spec.name)}
                                            updateStatus={status}
                                        />
                                    </div>
                                    <div className="flex shrink-0 items-center gap-1">
                                        {renderServiceUpdateButton(updateAffordance)}
                                        {renderServiceLifecycleMenu(spec.name, serviceIsActive)}
                                    </div>
                                </div>
                                <div className="ml-2 flex flex-col gap-2 border-l border-hairline pl-3">
                                    {group.map(container => renderContainerCard(container, true, undefined, false))}
                                </div>
                            </div>
                        );
                    })}
                    {hiddenSpecs.length > 0 && (
                        <div
                            className="flex items-center justify-between gap-3 rounded-lg border border-hairline px-3 py-2"
                            data-testid="hidden-services-row"
                        >
                            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] uppercase tracking-[0.14em] text-stat-subtitle">
                                <span>{hiddenSpecs.length} hidden helper service{hiddenSpecs.length === 1 ? '' : 's'}</span>
                                {hiddenNeedingAttention > 0 && (
                                    <span className="text-warning" data-testid="hidden-services-attention">
                                        {hiddenNeedingAttention} need{hiddenNeedingAttention === 1 ? 's' : ''} attention
                                    </span>
                                )}
                            </div>
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-7 shrink-0 max-md:h-11"
                                aria-pressed={showHidden}
                                onClick={() => setShowHidden(prev => !prev)}
                            >
                                {showHidden ? 'Hide' : 'Show'}
                            </Button>
                        </div>
                    )}
                </div>
            ) : showConfirmedEmpty ? (
                <div className="text-muted-foreground text-sm">No containers running for this stack.</div>
            ) : (
                <div className="flex flex-col gap-2">
                    {safeContainers.map((container, index) => renderContainerCard(
                        container,
                        false,
                        undefined,
                        // Replicas of one service share its labels; only the first card shows them.
                        safeContainers.findIndex(c => c.Service === container.Service) === index,
                    ))}
                </div>
            )}

        </div>
    );
}

export interface StackLogsSectionProps {
    stackName: string;
    logsMode: 'structured' | 'raw';
    setLogsMode: (mode: 'structured' | 'raw') => void;
    /** True when the stack has more than one service or container; gates log chips. */
    showServiceChips: boolean;
    /** Containers the stack has, or null while the list is loading or failed. */
    containerCount: number | null;
    /** True while a listed container has been created but not started yet. */
    containersStarting: boolean;
    /** Changes each time the user reloads the stack that is already open. */
    reloadKey: number;
    /** When set, the structured viewer shows an expand control that collapses
     *  the Command Center to give the logs more vertical room. */
    logsExpanded?: boolean;
    onToggleLogsExpand?: () => void;
}

interface LogStreamState {
    stackName: string;
    reloadKey: number;
    containerCount: number | null;
    key: number;
    /** A reopen is due, and waits until the node has found the containers. */
    reopen: boolean;
    node: 'new' | 'looking' | 'found';
    /** The longest wait has passed, so the reopen no longer waits for a container to start. */
    waited: boolean;
}

/**
 * A key that changes when the stream of the open stack has to reopen. The node
 * lists the containers once and does not look again while one of them logs, so
 * containers it missed appear only on a new stream. That is needed when the
 * stack grows to several containers from one or none, and when the user reloads
 * the open stack. The first list of a visit, or of a reload, changes nothing.
 *
 * The key changes only after the node has found the containers, which a line from
 * one of them proves, and after every listed container has started, because the
 * node does not follow one that has not. CONTAINER_LOOKUP_MS bounds both waits.
 * A reload reopens before its new list is known, so it waits only for the node.
 *
 * Closing a stream while the node looks leaves log followers behind on a 0.99.0
 * node, so nodeLooking tells the viewers to hold that close. It is true for a
 * stream that was reopened or whose stack has no containers, not for one a visit
 * has just opened on a stack that has some.
 */
function useLogStreamKey(stackName: string, containerCount: number | null, starting: boolean, reloadKey: number) {
    const first: LogStreamState = {
        stackName, reloadKey, containerCount, key: 0, reopen: false, node: containerCount === 0 ? 'looking' : 'new', waited: false,
    };
    const [seen, setSeen] = useState(first);
    if (seen.stackName !== stackName) {
        setSeen(first);
    } else if (seen.reloadKey !== reloadKey) {
        setSeen({ ...seen, reloadKey, containerCount: null, reopen: true });
    } else if (containerCount !== null && containerCount !== seen.containerCount) {
        const grew = seen.containerCount !== null && seen.containerCount <= 1 && containerCount > 1;
        setSeen({
            ...seen,
            containerCount,
            reopen: seen.reopen || grew,
            node: containerCount === 0 ? 'looking' : seen.node,
            waited: seen.waited && !grew && containerCount > 0,
        });
    } else if (seen.reopen && seen.node === 'found' && (!starting || seen.waited)) {
        setSeen({ ...seen, key: seen.key + 1, reopen: false, node: 'looking', waited: false });
    }

    const waiting = (seen.containerCount ?? 0) > 0 && (seen.node !== 'found' || (seen.reopen && starting));
    const markFound = useCallback(() => setSeen(prev => (prev.node === 'found' ? prev : { ...prev, node: 'found' })), []);
    useEffect(() => {
        if (!waiting) return;
        const timer = setTimeout(() => setSeen(prev => ({ ...prev, node: 'found', waited: true })), CONTAINER_LOOKUP_MS);
        return () => clearTimeout(timer);
    }, [waiting, stackName, seen.key]);
    return { streamKey: seen.key, nodeLooking: seen.node === 'looking', markFound };
}

// Logs pane: structured / raw-terminal toggle + the live viewer.
export function StackLogsSection({ stackName, logsMode, setLogsMode, showServiceChips, containerCount, containersStarting, reloadKey, logsExpanded, onToggleLogsExpand }: StackLogsSectionProps) {
    const { streamKey, nodeLooking, markFound } = useLogStreamKey(stackName, containerCount, containersStarting, reloadKey);
    return (
        <div className="flex-1 min-h-0 flex flex-col gap-2 overflow-hidden">
            <div className="flex items-center justify-between">
                <h3 className="text-sm font-medium text-stat-subtitle">Logs</h3>
                <div className="inline-flex rounded-md border border-muted bg-muted/30 p-0.5">
                    <button
                        type="button"
                        onClick={() => setLogsMode('structured')}
                        className={cn(
                            hitTarget('grow', 'rounded px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide transition-colors'),
                            logsMode === 'structured' ? 'bg-brand/15 text-brand' : 'text-stat-subtitle hover:text-foreground',
                        )}
                    >
                        Structured
                    </button>
                    <button
                        type="button"
                        onClick={() => setLogsMode('raw')}
                        className={cn(
                            hitTarget('grow', 'rounded px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide transition-colors'),
                            logsMode === 'raw' ? 'bg-brand/15 text-brand' : 'text-stat-subtitle hover:text-foreground',
                        )}
                    >
                        Raw terminal
                    </button>
                </div>
            </div>
            {logsMode === 'structured' ? (
                <ErrorBoundary>
                    <StructuredLogViewer streamKey={streamKey} nodeLooking={nodeLooking} onContainerLine={markFound} stackName={stackName} showServiceChips={showServiceChips} expanded={logsExpanded} onToggleExpand={onToggleLogsExpand} />
                </ErrorBoundary>
            ) : (
                <div className="flex-1 rounded-xl overflow-hidden border border-muted bg-black p-3 shadow-[inset_0_2px_4px_0_oklch(0_0_0/0.4)]">
                    <div className="h-full">
                        <ErrorBoundary>
                            <TerminalComponent key={streamKey} stackName={stackName} nodeLooking={nodeLooking} onContainerLine={markFound} />
                        </ErrorBoundary>
                    </div>
                </div>
            )}
        </div>
    );
}
