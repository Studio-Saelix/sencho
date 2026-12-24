import { useState } from 'react';
import { NodeReadinessBadge } from '../nodes/NodeReadinessBadge';
import {
    Server, Cpu, MemoryStick, HardDrive, ChevronDown, ChevronRight,
    Layers, WifiOff, AlertTriangle, Download, Loader2,
    MoreVertical, Ban, Pencil, Trash2, Info, FlaskConical, ShieldCheck,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge, badgeVariants } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { NodeMuteSubmenu } from '@/components/mute/MuteMenuItems';
import { useNodeMuteActions } from '@/hooks/useMuteRuleActions';
import type { MuteRuleDraft } from '@/lib/muteRules';
import { cn, formatBytes } from '@/lib/utils';
import { apiFetch } from '@/lib/api';
import { toast } from '@/components/ui/toast-store';
import { formatVersion } from '@/lib/version';
import { useAuth } from '@/context/AuthContext';
import { useNodes, type Node } from '@/context/NodeContext';
import { NodeCordonModal } from './NodeCordonModal';
import { UpdateStatusBadge } from './UpdateStatusBadge';
import { PinnedUpdateBadge } from './PinnedUpdateBadge';
import { NodeConnectionPin } from './NodeConnectionPin';
import { OperatorTrustIndicator } from './OperatorTrustIndicator';
import { trustReadKey } from './pilotAttention';
import { StackSection } from './NodeCardStackList';
import { openGitOpsWorkplace } from '@/components/gitops/portfolio/portfolioNavigation';
import type { Label as StackLabel } from '../label-types';
import type { FleetNode, NodeUpdateStatus } from './types';
import { getNodeCpuUsage, getNodeMemUsage, getNodeMemUsed, getNodeMemTotal, getNodeDisk, isCritical } from './nodeUtils';
import { ShowUsageLink } from '@/components/ui/show-usage-link';
import { cardActionLabel } from '@/lib/a11yLabels';

// --- Types ---

export interface NodeCardProps {
    node: FleetNode;
    onNavigate: (nodeId: number, stackName: string) => void;
    /** GitOps applications needing attention that involve this node, if loaded. */
    gitopsAttention?: number;
    labelMap?: Record<string, StackLabel[]>;
    updateStatus?: NodeUpdateStatus;
    onUpdate?: (nodeId: number) => void;
    updatingNodeId?: number | null;
    onRetryUpdate?: (nodeId: number) => void;
    onDismissUpdate?: (nodeId: number) => void;
    onCordonChange?: () => void;
    onEdit?: (node: Node) => void;
    onDelete?: (node: Node) => void;
    onOpenMuteRulesWithPrefill?: (draft: MuteRuleDraft) => void;
    /** Opens the read-only Node details sheet. Available to any role that can see the card. */
    onOpenDetails?: (nodeId: number) => void;
    /** Opens the remote-administration trust panel. Only supplied where node:manage can use it. */
    onOpenRemoteAdministration?: (nodeId: number) => void;
    /** Bumped when the operator refreshes Fleet or closes a panel that can change trust. */
    trustRefreshKey?: number;
}

// --- Sub-Components ---

function UsageBar({ percent, color }: { percent: number; color: string }) {
    return (
        <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
            <div
                className={`h-full rounded-full transition-[width] duration-[var(--duration-slow)] ${color}`}
                style={{ width: `${Math.min(100, percent)}%` }}
            />
        </div>
    );
}

// --- Main Export ---

export function NodeCard({ node, onNavigate, gitopsAttention, labelMap, updateStatus, onUpdate, updatingNodeId, onRetryUpdate, onDismissUpdate, onCordonChange, onEdit, onDelete, onOpenMuteRulesWithPrefill, onOpenDetails, onOpenRemoteAdministration, trustRefreshKey = 0 }: NodeCardProps) {
    const [expanded, setExpanded] = useState(false);
    const [stacks, setStacks] = useState<string[] | null>(node.stacks);
    const [loadingStacks, setLoadingStacks] = useState(false);
    const [cordonModalOpen, setCordonModalOpen] = useState(false);

    const { isAdmin, can } = useAuth();
    const { nodes: registryNodes, nodeMeta, refreshNodeMeta } = useNodes();
    const registryNode = registryNodes.find(n => n.id === node.id);
    const isLastLocal = registryNode?.type === 'local' && registryNodes.filter(n => n.type === 'local').length <= 1;
    const canManageNode = can('node:manage', 'node', String(node.id));
    const canEdit = Boolean(canManageNode && onEdit && registryNode);
    const canDelete = Boolean(canManageNode && onDelete && registryNode && !registryNode.is_default && !isLastLocal);
    // Cordon is permission-gated only (node:manage), matching the backend route guard.
    const canCordon = canManageNode;
    const canOpenRemoteAdministration = Boolean(canManageNode && node.type === 'remote' && onOpenRemoteAdministration);
    const nodeMuteActions = useNodeMuteActions(
        node.id,
        node.name,
        onOpenMuteRulesWithPrefill ?? (() => {}),
    );
    // "Node details" is always available to anyone who can see the card (same
    // node:read gate that already governs Fleet card visibility), so the kebab
    // itself is no longer conditional. This flag now only decides whether the
    // manage items (which stay node:manage-gated) render below the separator.
    const hasManageMenuItems = canEdit || canDelete || canCordon || canOpenRemoteAdministration || (nodeMuteActions.canMute && Boolean(onOpenMuteRulesWithPrefill));

    const isOnline = node.status === 'online';
    const readiness = registryNode?.readiness ?? null;
    const isLocal = node.type === 'local';
    const formattedVersion = formatVersion(updateStatus?.version);
    const formattedLatest = formatVersion(updateStatus?.latestVersion);
    const cpuPercent = getNodeCpuUsage(node);
    const memPercent = getNodeMemUsage(node);
    const memUsed = getNodeMemUsed(node);
    const memTotal = getNodeMemTotal(node);
    const diskPercent = getNodeDisk(node);

    const handleExpand = async () => {
        const next = !expanded;
        setExpanded(next);

        if (next && stacks === null) {
            setLoadingStacks(true);
            try {
                const res = await apiFetch(`/fleet/node/${node.id}/stacks`, { localOnly: true });
                if (res.ok) {
                    setStacks(await res.json());
                } else {
                    toast.error('Failed to load stacks for ' + node.name);
                }
            } catch (error) {
                console.error('Failed to load stacks for', node.name, error);
                toast.error('Failed to load stacks for ' + node.name);
                setExpanded(false);
            } finally {
                setLoadingStacks(false);
            }
        }
    };

    const localRailClasses = isLocal
        ? 'relative overflow-hidden ring-1 ring-brand/30 before:absolute before:inset-y-0 before:left-0 before:w-[2px] before:bg-brand before:rounded-l-xl after:pointer-events-none after:absolute after:inset-0 after:bg-gradient-to-r after:from-brand/[0.06] after:via-transparent after:to-transparent'
        : '';

    return (
        <div className={`rounded-xl border border-card-border border-t-card-border-top bg-card text-card-foreground shadow-card-bevel transition-colors hover:border-t-card-border-hover ${localRailClasses} ${isOnline ? '' : 'opacity-60'}`}>
            {/* Card Header */}
            <div className="relative p-4 pb-3">
                <NodeConnectionPin type={node.type} mode={registryNode?.mode ?? node.mode} className="absolute top-3 right-9" />
                <div className="absolute top-2 right-2">
                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <button
                                type="button"
                                aria-label={cardActionLabel('Node actions', node.name)}
                                className="inline-flex items-center justify-center w-6 h-6 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors"
                            >
                                <MoreVertical className="w-4 h-4" />
                            </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-48">
                            {onOpenDetails && (
                                <DropdownMenuItem onSelect={() => onOpenDetails(node.id)}>
                                    <Info className="w-3.5 h-3.5 mr-2" />
                                    Node details
                                </DropdownMenuItem>
                            )}
                            {onOpenDetails && hasManageMenuItems && <DropdownMenuSeparator />}
                            {canOpenRemoteAdministration && onOpenRemoteAdministration && (
                                <DropdownMenuItem onSelect={() => onOpenRemoteAdministration(node.id)}>
                                    <ShieldCheck className="w-3.5 h-3.5 mr-2" strokeWidth={1.5} />
                                    Remote administration
                                </DropdownMenuItem>
                            )}
                            {canEdit && registryNode && (
                                <DropdownMenuItem onSelect={() => onEdit!(registryNode)}>
                                    <Pencil className="w-3.5 h-3.5 mr-2" />
                                    Edit node
                                </DropdownMenuItem>
                            )}
                            {canDelete && registryNode && (
                                <DropdownMenuItem
                                    onSelect={() => onDelete!(registryNode)}
                                    className="text-destructive focus:text-destructive"
                                >
                                    <Trash2 className="w-3.5 h-3.5 mr-2" />
                                    Delete node
                                </DropdownMenuItem>
                            )}
                            {canCordon && (
                                <DropdownMenuItem onSelect={() => setCordonModalOpen(true)}>
                                    <Ban className="w-3.5 h-3.5 mr-2" />
                                    {node.cordoned ? 'Uncordon node' : 'Cordon node'}
                                </DropdownMenuItem>
                            )}
                            {onOpenMuteRulesWithPrefill && <NodeMuteSubmenu actions={nodeMuteActions} />}
                        </DropdownMenuContent>
                    </DropdownMenu>
                </div>
                <div className="flex items-center justify-between mb-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                        <div className={`flex shrink-0 items-center justify-center w-8 h-8 rounded-lg ${isOnline ? 'bg-success-muted' : 'bg-muted'}`}>
                            <Server className={`w-4 h-4 ${isOnline ? 'text-success' : 'text-muted-foreground'}`} />
                        </div>
                        <div className="min-w-0">
                            <h3 className="text-sm font-medium truncate pr-16">{node.name}</h3>
                            <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                                <NodeReadinessBadge readiness={readiness} />
                                {!isOnline && (
                                    <Badge variant="secondary" size="compact">
                                        <WifiOff className="w-2.5 h-2.5 mr-0.5" /> Offline
                                    </Badge>
                                )}
                                {formattedVersion && (
                                    <Badge variant="outline" size="compact" className="font-mono tabular-nums">
                                        {formattedVersion}
                                    </Badge>
                                )}
                                {canOpenRemoteAdministration && onOpenRemoteAdministration && (
                                    <OperatorTrustIndicator
                                        nodeId={node.id}
                                        enabled
                                        version={updateStatus?.version ?? registryNode?.pilot_agent_version ?? null}
                                        capabilities={nodeMeta?.get(node.id)?.capabilities ?? null}
                                        mode={registryNode?.mode ?? node.mode ?? null}
                                        onLoadCapabilities={refreshNodeMeta
                                            ? () => { void refreshNodeMeta(node.id); }
                                            : undefined}
                                        onOpen={onOpenRemoteAdministration}
                                        refreshKey={trustReadKey(node, trustRefreshKey)}
                                    />
                                )}
                                {updateStatus?.updateStatus && (
                                    <UpdateStatusBadge
                                        status={updateStatus.updateStatus}
                                        nodeName={node.name}
                                        error={updateStatus.error}
                                        onRetry={isAdmin && onRetryUpdate ? () => onRetryUpdate(node.id) : undefined}
                                        onDismiss={isAdmin && onDismissUpdate ? () => onDismissUpdate(node.id) : undefined}
                                    />
                                )}
                                {isOnline && updateStatus?.updateAvailable && !updateStatus.updateStatus && !updateStatus?.skipActive && !(updateStatus?.updateBlocked && updateStatus?.imageChannel !== 'hardened') && (
                                    <Badge variant="warning" size="compact">
                                        Update available
                                    </Badge>
                                )}
                                {isOnline && (updateStatus?.updateBlocked && updateStatus?.imageChannel !== 'hardened') && updateStatus?.updateAvailable && !updateStatus.updateStatus && !updateStatus?.skipActive && (
                                    <PinnedUpdateBadge reason={updateStatus.updateBlockedReason} />
                                )}
                                {updateStatus?.skipActive && (
                                    <Badge variant="muted" size="compact">
                                        Skipped
                                    </Badge>
                                )}
                                {updateStatus?.isDevImage && (
                                    <Badge variant="warning" size="compact">
                                        <FlaskConical className="w-2.5 h-2.5 mr-0.5" strokeWidth={1.5} /> Integration image
                                    </Badge>
                                )}
                                {isOnline && isCritical(node) && (
                                    <Badge variant="destructive" size="compact">
                                        <AlertTriangle className="w-2.5 h-2.5 mr-0.5" /> Critical
                                    </Badge>
                                )}
                                {node.cordoned && (
                                    <Badge
                                        variant="outline"
                                        size="compact"
                                        className="bg-warning/15 text-warning border-warning/30"
                                        title={node.cordoned_reason ?? 'Unschedulable: new blueprint deployments skip this node'}
                                    >
                                        <Ban className="w-2.5 h-2.5 mr-0.5" /> Cordoned
                                    </Badge>
                                )}
                                {gitopsAttention !== undefined && gitopsAttention > 0 && (
                                    <button
                                        type="button"
                                        className={cn(
                                            badgeVariants({ variant: 'outline', size: 'compact' }),
                                            'cursor-pointer bg-warning/10 text-warning border-warning/30 hover:bg-warning/20',
                                        )}
                                        onClick={(event) => { event.stopPropagation(); openGitOpsWorkplace({ nodeId: node.id, attention: true }); }}
                                        title="Open the GitOps applications needing attention on this node"
                                    >
                                        GitOps · {gitopsAttention} attention
                                    </button>
                                )}
                            </div>
                        </div>
                    </div>
                </div>

                {/* Container Stats */}
                {isOnline && node.stats && (
                    <div className="grid grid-cols-3 mb-3 rounded-md border border-card-border overflow-hidden">
                        <div className="border-r border-card-border bg-card px-2.5 py-2 text-center">
                            <div className="text-lg font-medium leading-none tabular-nums text-stat-value">{node.stats.active}</div>
                            <div className="text-[10px] leading-3 font-mono uppercase tracking-[0.18em] text-stat-subtitle mt-1">Running</div>
                        </div>
                        <div className="border-r border-card-border bg-card px-2.5 py-2 text-center">
                            <div className="text-lg font-medium leading-none tabular-nums text-stat-value">{node.stats.exited}</div>
                            <div className="text-[10px] leading-3 font-mono uppercase tracking-[0.18em] text-stat-subtitle mt-1">Stopped</div>
                        </div>
                        <div className="bg-card px-2.5 py-2 text-center">
                            <div className="text-lg font-medium leading-none tabular-nums text-stat-value">{node.stacks?.length ?? '-'}</div>
                            <div className="text-[10px] leading-3 font-mono uppercase tracking-[0.18em] text-stat-subtitle mt-1">Stacks</div>
                        </div>
                    </div>
                )}

                {/* Resource Usage Bars */}
                {isOnline && node.systemStats && (
                    <div className="space-y-2">
                        <div>
                            <div className="flex items-center justify-between text-xs mb-1">
                                <span className="flex items-center gap-1 text-muted-foreground">
                                    <Cpu className="w-3 h-3" /> CPU
                                </span>
                                <span className="font-medium">{node.systemStats.cpu.usage !== null ? `${node.systemStats.cpu.usage}%` : '--'}</span>
                            </div>
                            {cpuPercent !== null ? (
                                <UsageBar percent={cpuPercent} color={cpuPercent > 80 ? 'bg-destructive/80' : cpuPercent > 60 ? 'bg-warning' : 'bg-success'} />
                            ) : (
                                <div className="mt-1"><ShowUsageLink /></div>
                            )}
                        </div>
                        <div>
                            <div className="flex items-center justify-between text-xs mb-1">
                                <span className="flex items-center gap-1 text-muted-foreground">
                                    <MemoryStick className="w-3 h-3" /> RAM
                                </span>
                                <span className="font-medium">
                                    {memUsed !== null && memTotal !== null
                                        ? `${formatBytes(memUsed, 1)} / ${formatBytes(memTotal, 1)}`
                                        : '--'}
                                </span>
                            </div>
                            {memPercent !== null ? (
                                <UsageBar percent={memPercent} color={memPercent > 80 ? 'bg-destructive/80' : memPercent > 60 ? 'bg-warning' : 'bg-brand/60'} />
                            ) : (
                                <div className="mt-1"><ShowUsageLink /></div>
                            )}
                        </div>
                        {node.systemStats.disk && (
                            <div>
                                <div className="flex items-center justify-between text-xs mb-1">
                                    <span className="flex items-center gap-1 text-muted-foreground">
                                        <HardDrive className="w-3 h-3" /> Disk
                                    </span>
                                    <span className="font-medium">{formatBytes(node.systemStats.disk.used, 1)} / {formatBytes(node.systemStats.disk.total, 1)}</span>
                                </div>
                                <UsageBar percent={diskPercent} color={diskPercent > 90 ? 'bg-destructive/80' : diskPercent > 75 ? 'bg-warning' : 'bg-brand'} />
                            </div>
                        )}
                    </div>
                )}

                {/* Update button (mutating action: admin only, matches the requireAdmin route guard) */}
                {isOnline && updateStatus?.updateAvailable && !updateStatus.updateStatus && !updateStatus?.skipActive && !(updateStatus?.updateBlocked && updateStatus?.imageChannel !== 'hardened') && onUpdate && isAdmin && (
                    <div className="mt-3 pt-3 border-t border-border/50">
                        <Button
                            variant="outline"
                            size="sm"
                            className="w-full h-7 text-xs"
                            onClick={() => onUpdate(node.id)}
                            disabled={updatingNodeId === node.id}
                        >
                            {updatingNodeId === node.id ? (
                                <><Loader2 className="w-3 h-3 mr-1.5 animate-spin" />Triggering...</>
                            ) : (
                                <><Download className="w-3 h-3 mr-1.5" strokeWidth={1.5} />{formattedLatest ? `Update to ${formattedLatest}` : 'Update'}</>
                            )}
                        </Button>
                    </div>
                )}

                {/* Dev-build update button: mutating action, admin only, same requireAdmin
                    route as the stable update above. No skipActive term: the backend
                    already clears skipActive for a dev row (fleet.ts), so adding it here
                    would reintroduce that stale-skip leak. */}
                {isOnline && updateStatus?.devBuildUpdateAvailable && !updateStatus.updateStatus && onUpdate && isAdmin && (
                    <div className="mt-3 pt-3 border-t border-border/50">
                        <Button
                            size="sm"
                            className="w-full h-7 text-xs bg-brand text-brand-foreground hover:bg-brand/90 border-0"
                            onClick={() => onUpdate(node.id)}
                            disabled={updatingNodeId === node.id}
                        >
                            {updatingNodeId === node.id ? (
                                <><Loader2 className="w-3 h-3 mr-1.5 animate-spin" />Triggering...</>
                            ) : (
                                <><FlaskConical className="w-3 h-3 mr-1.5" strokeWidth={1.5} />Update dev build</>
                            )}
                        </Button>
                    </div>
                )}

                {/* Offline placeholder */}
                {!isOnline && (
                    <div className="flex items-center justify-center py-6 text-muted-foreground text-sm">
                        Node unreachable
                    </div>
                )}
            </div>

            <NodeCordonModal
                node={node}
                open={cordonModalOpen}
                onOpenChange={setCordonModalOpen}
                onChanged={onCordonChange}
            />

            {/* Expandable Stack List with Container Drill-Down */}
            {isOnline && (
                <div className="border-t">
                    <button
                        onClick={handleExpand}
                        className="flex items-center gap-2 w-full px-4 py-2.5 text-xs text-muted-foreground hover:bg-muted/50 transition-colors"
                    >
                        {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                        <Layers className="w-3.5 h-3.5" />
                        Stack details
                        {stacks !== null && (
                            <span className="ml-auto text-[10px]">{stacks.length} stacks</span>
                        )}
                    </button>
                    {expanded && (
                        <div className="px-2 pb-3">
                            {loadingStacks ? (
                                <div className="space-y-2 px-2">
                                    <Skeleton className="h-6 w-full" />
                                    <Skeleton className="h-6 w-3/4" />
                                </div>
                            ) : stacks && stacks.length > 0 ? (
                                <div className="space-y-0.5">
                                    {stacks.map(stack => (
                                        <StackSection
                                            key={stack}
                                            stackName={stack}
                                            nodeId={node.id}
                                            onNavigate={onNavigate}
                                            labelMap={labelMap}
                                        />
                                    ))}
                                </div>
                            ) : (
                                <p className="text-xs text-muted-foreground py-1 px-2">No stacks found</p>
                            )}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
