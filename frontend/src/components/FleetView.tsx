import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { RefreshCw, FileDown } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { FleetMasthead } from './fleet/FleetMasthead';
import { FleetTabStrip } from './fleet/FleetTabStrip';
import { buildFleetTabs } from './fleet/fleetTabs';
import { useFleetTabLayout } from '@/hooks/use-fleet-tab-layout';
import { ReconnectingOverlay } from './FleetView/ReconnectingOverlay';
import { NodeUpdatesSheet } from './FleetView/NodeUpdatesSheet';
import { NodeDetailsSheet } from './FleetView/NodeDetailsSheet';
import { RemoteAdministrationSheet } from './FleetView/RemoteAdministrationSheet';
import { NodeDiagnosticsSheet } from './FleetView/NodeDiagnosticsSheet';
import { LocalUpdateConfirmDialog } from './FleetView/LocalUpdateConfirmDialog';
import { PilotReenrollmentSheet } from './FleetView/PilotReenrollmentSheet';
import { PilotAttentionLine } from './FleetView/PilotAttentionLine';
import { usePilotAttention } from './FleetView/hooks/usePilotAttention';
import { pilotConnectKey } from './FleetView/pilotAttention';
import { OverviewTab } from './FleetView/OverviewTab';
import { useFleetPreferences } from './FleetView/hooks/useFleetPreferences';
import { useFleetUpdateStatus } from './FleetView/hooks/useFleetUpdateStatus';
import { useFleetPolling } from './FleetView/hooks/useFleetPolling';
import { useFleetOverview } from './FleetView/hooks/useFleetOverview';
import { useFleetDossierExport } from './FleetView/hooks/useFleetDossierExport';
import { useTopologyPreferences } from '@/hooks/useTopologyPreferences';
import { Button } from '@/components/ui/button';
import { IconBusyButton } from '@/components/ui/icon-busy-button';
import { Tabs, TabsContent } from '@/components/ui/tabs';
import { useAuth } from '@/context/AuthContext';
import { useNodes } from '@/context/NodeContext';
import { useExperimental } from '@/hooks/useExperimental';
import FleetSnapshots from './FleetSnapshots';
import { FleetReadiness } from './fleet/FleetReadiness';
import { useFleetReadiness } from './fleet/readiness/useFleetReadiness';
import { canDismissFinding } from './fleet/readiness/canDismissFinding';
import { canRunVerb, type ReadinessVerb } from './fleet/readiness/readinessVerbs';
import type { ReadinessFinding } from '@/types/readiness';
import { RoutingTab } from './fleet/RoutingTab';
import { FederationTab } from './fleet/FederationTab';
import { DeploymentsTab } from './blueprints/DeploymentsTab';
import { FleetActionsTab } from './fleet/FleetActions/FleetActionsTab';
import { SecretsTab } from './fleet/secrets/SecretsTab';
import { DependencyMapTab } from './fleet/DependencyMapTab';
import { useFleetMap } from './fleet/useFleetMap';
import { ContainerLabelsTab } from './fleet/ContainerLabelsTab';
import { useNodeActions } from './nodes/useNodeActions';
import { BootstrapServerDialog } from './nodes/bootstrap/BootstrapServerDialog';
import type { FleetTab, SecurityTab } from '@/lib/events';
import type { SectionId } from '@/components/settings/types';
import type { MuteRuleDraft } from '@/lib/muteRules';

/** A readiness result older than this is re-checked when the tab is reopened. */
const READINESS_STALE_MS = 60_000;

interface FleetViewProps {
    onNavigateToNode: (nodeId: number, stackName: string) => void;
    /** Switches to a node and opens its Networking page (Fleet networking signal). */
    onOpenNodeNetworking: (nodeId: number) => void;
    /** Switches to a node and opens its Security view (Readiness security findings). */
    onOpenNodeSecurity?: (nodeId: number, tab: SecurityTab | null) => void;
    /** Opens a Settings section (Readiness findings link to Settings). */
    onOpenSettingsSection?: (section: SectionId) => void;
    onOpenMuteRulesWithPrefill?: (draft: MuteRuleDraft) => void;
    fleetUpdatesIntent?: { tab: 'nodes' | 'changelog' } | null;
    onFleetUpdatesIntentConsumed?: () => void;
    /** One-shot deep link that opens one node's details sheet. */
    fleetNodeIntent?: number | null;
    onFleetNodeIntentConsumed?: () => void;
    /** Controlled fleet sub-tab (shell-owned for URL sync). */
    fleetActiveTab?: FleetTab;
    onFleetActiveTabChange?: (tab: FleetTab) => void;
}

export function FleetView({
    onNavigateToNode,
    onOpenNodeNetworking,
    onOpenNodeSecurity,
    onOpenSettingsSection,
    onOpenMuteRulesWithPrefill,
    fleetUpdatesIntent,
    onFleetUpdatesIntentConsumed,
    fleetNodeIntent,
    onFleetNodeIntentConsumed,
    fleetActiveTab: controlledTab,
    onFleetActiveTabChange,
}: FleetViewProps) {
    const { isAdmin, can } = useAuth();
    const canManageFleet = can('node:manage');
    const canDismissReadinessFinding = useCallback(
        (finding: Pick<ReadinessFinding, 'domain' | 'stack' | 'nodeId'>) => canDismissFinding(can, isAdmin, finding),
        [can, isAdmin],
    );
    const canRunReadinessVerb = useCallback(
        (verb: ReadinessVerb, finding: ReadinessFinding) => canRunVerb(can, isAdmin, verb, finding),
        [can, isAdmin],
    );
    const canExportDossier = can('node:read') && can('stack:read');
    const { hasCapability, nodes: registryNodes, isLoading: registryLoading, refreshNodes, nodeMeta, refreshNodeMeta } = useNodes();
    const { experimental, experimentalReady } = useExperimental();
    const containerLabelsEnabled = hasCapability('container-label-inventory');
    // Visual fail-closed while /meta loads; permission gates still apply when on.
    const canDiscoverRouting = experimentalReady && experimental;
    // Bootstrap is experimental too: hidden until /meta confirms the flag.
    const canBootstrapServer = isAdmin && experimentalReady && experimental;
    const [tabLayout] = useFleetTabLayout();
    const fleetTabs = useMemo(
        () => buildFleetTabs({ isAdmin, containerLabels: containerLabelsEnabled, routing: canDiscoverRouting }),
        [isAdmin, containerLabelsEnabled, canDiscoverRouting],
    );

    const { prefs, updatePrefs } = useFleetPreferences();
    const updateStatus = useFleetUpdateStatus();
    const overview = useFleetOverview({ prefs, updatePrefs, updateStatuses: updateStatus.updateStatuses });
    // Confirm dialogs: local update uses pin/target copy; reapply covers local
    // and remote nodes with mode-specific wording. Prefer reapply when both set.
    const confirmMode = updateStatus.reapplyConfirm !== null ? 'reapply' as const : 'update' as const;
    const confirmNodeId = updateStatus.reapplyConfirm ?? updateStatus.localUpdateConfirm;
    const confirmOpen = confirmNodeId !== null;
    const confirmStatus = confirmNodeId !== null
        ? updateStatus.updateStatuses.find(s => s.nodeId === confirmNodeId)
        : undefined;
    const topology = useTopologyPreferences();
    const { exporting, exportDossier } = useFleetDossierExport();

    useFleetPolling({
        fetchOverview: overview.fetchOverview,
        fetchUpdateStatus: updateStatus.fetchUpdateStatus,
        updateStatuses: updateStatus.updateStatuses,
    });

    const [initialUpdatesTab, setInitialUpdatesTab] = useState<'nodes' | 'changelog'>('nodes');
    const [detailsNodeId, setDetailsNodeId] = useState<number | null>(null);
    const [remoteAdmin, setRemoteAdmin] = useState<{ nodeId: number; focusPin: boolean } | null>(null);
    const remoteAdminNodeId = remoteAdmin?.nodeId ?? null;
    const openRemoteAdministration = useCallback((nodeId: number, intent?: 'pin') => {
        setDetailsNodeId(null);
        setRemoteAdmin({ nodeId, focusPin: intent === 'pin' });
    }, []);
    const [diagnosticsNodeId, setDiagnosticsNodeId] = useState<number | null>(null);
    const openNodeDiagnostics = useCallback((nodeId: number) => {
        setDetailsNodeId(null);
        setDiagnosticsNodeId(nodeId);
    }, []);
    const [pilotReenrollmentOpen, setPilotReenrollmentOpen] = useState(false);
    // Null is the ordinary menu entry: the sheet lists every node. A count
    // from the Overview line opens it narrowed to the nodes that need action.
    const [pilotReenrollmentScope, setPilotReenrollmentScope] = useState<number[] | null>(null);
    // The unfiltered list: a search or filter must neither trigger a read nor hide a reconnect.
    const pilotAttention = usePilotAttention(isAdmin, pilotConnectKey(overview.nodes));
    const [trustRefreshKey, setTrustRefreshKey] = useState(0);
    // Everything Fleet shows about Pilot trust, after something may have changed it.
    const refreshPilotTrust = () => {
        setTrustRefreshKey((key) => key + 1);
        void pilotAttention.refresh();
    };
    // Bumped by the toolbar Refresh so the Readiness tab re-checks alongside the overview.
    const [readinessRefreshKey, setReadinessRefreshKey] = useState(0);
    // Owned here, not by the tab, so the check runs while Fleet opens and a
    // return to the tab shows the last result instead of a fresh skeleton.
    const readiness = useFleetReadiness(readinessRefreshKey);

    const [internalTab, setInternalTab] = useState<FleetTab>('overview');
    const activeTab = controlledTab ?? internalTab;
    // Owned here so returning to Map shows the last result while it revalidates.
    const nodeRefs = useMemo(() => registryNodes.map(n => ({ id: n.id, name: n.name })), [registryNodes]);
    const fleetMap = useFleetMap(activeTab === 'dependencies', nodeRefs);

    // Coming back to Readiness re-checks a failed or stale result. A ref keeps
    // the live state out of the dependency array so only a tab change fires it.
    const readinessRef = useRef(readiness);
    useEffect(() => { readinessRef.current = readiness; });
    useEffect(() => {
        if (activeTab !== 'readiness') return;
        const { data, error, checking, retry } = readinessRef.current;
        if (checking) return;
        const stale = data !== null && Date.now() - data.generatedAt > READINESS_STALE_MS;
        if (error !== null || stale) retry();
    }, [activeTab]);
    const setActiveTab = (tab: FleetTab) => {
        onFleetActiveTabChange?.(tab);
        if (controlledTab === undefined) setInternalTab(tab);
    };

    // Fall back Routing deep links when the experimental gate resolves false.
    useEffect(() => {
        if (!experimentalReady) return;
        if (activeTab === 'routing' && !experimental) setActiveTab('overview');
    // setActiveTab closes over onFleetActiveTabChange; listing deps explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [experimentalReady, experimental, activeTab]);

    useEffect(() => {
        if (fleetUpdatesIntent) {
            setInitialUpdatesTab(fleetUpdatesIntent.tab);
            updateStatus.setShowUpdateModal(true);
            updateStatus.fetchUpdateStatus();
            onFleetUpdatesIntentConsumed?.();
        }
    }, [fleetUpdatesIntent, updateStatus, onFleetUpdatesIntentConsumed]);

    // Home heartbeat deep link: opens the clicked node's details sheet. One-shot,
    // so closing the sheet and returning to Fleet later does not re-open it.
    useEffect(() => {
        if (fleetNodeIntent != null) {
            setDetailsNodeId(fleetNodeIntent);
            onFleetNodeIntentConsumed?.();
        }
    }, [fleetNodeIntent, onFleetNodeIntentConsumed]);

    const { mastheadStats, lastSyncAt, loading, refreshing } = overview;

    const { openCreate, openEdit, openDelete, NodeActionModals } = useNodeActions({
        onNodeChange: () => { void overview.fetchOverview(true); },
    });
    const [bootstrapOpen, setBootstrapOpen] = useState(false);
    const nodeManagement = useMemo(() => ({
        canConnectExisting: isAdmin || canManageFleet,
        canBootstrapServer,
        canOpenPilotCredentials: isAdmin,
        checkingUpdates: updateStatus.checkingUpdates,
        onConnectExisting: openCreate,
        onBootstrapServer: () => setBootstrapOpen(true),
        onOpenPilotCredentials: () => {
            setPilotReenrollmentScope(null);
            setPilotReenrollmentOpen(true);
        },
        onCheckUpdates: updateStatus.checkUpdates,
    }), [isAdmin, canManageFleet, canBootstrapServer, updateStatus.checkingUpdates, openCreate, updateStatus.checkUpdates]);

    return (
        <div className="h-full overflow-auto p-6">
            <FleetMasthead
                nodeCount={mastheadStats.nodeCount}
                onlineCount={mastheadStats.onlineCount}
                criticalCount={mastheadStats.criticalCount}
                totalCpuPercent={mastheadStats.avgCpuNum}
                totalMemUsed={mastheadStats.totalMemUsed}
                activeContainers={mastheadStats.totalContainers}
                totalContainers={mastheadStats.totalContainersAll}
                lastSyncAt={lastSyncAt}
                loading={loading}
            />

            <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as FleetTab)}>
                <div className="flex items-center justify-between gap-3 mb-4 flex-wrap rounded-lg border border-card-border bg-card/40 px-2.5 py-1.5">
                    {/* Flatten the list's own pill band so the tabs sit directly in
                        the single full-width band, not a nested second band. */}
                    <FleetTabStrip layout={tabLayout} tabs={fleetTabs} active={activeTab} onChange={setActiveTab} />
                    <div className="flex items-center gap-2 shrink-0">
                        <TooltipProvider>
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <IconBusyButton
                                        variant="outline"
                                        size="sm"
                                        icon={RefreshCw}
                                        onClick={() => {
                                            void overview.fetchOverview(true);
                                            refreshPilotTrust();
                                            // Overview refreshes skip the fleet-wide readiness fan-out;
                                            // returning to the tab re-checks a stale result instead.
                                            if (activeTab === 'readiness') setReadinessRefreshKey(key => key + 1);
                                        }}
                                        pending={refreshing}
                                        className="h-9 w-9 p-0"
                                        aria-label="Refresh"
                                    />
                                </TooltipTrigger>
                                <TooltipContent>Refresh</TooltipContent>
                            </Tooltip>
                        </TooltipProvider>
                        {canExportDossier && (
                            <TooltipProvider>
                                <Tooltip>
                                    <TooltipTrigger asChild>
                                        <Button
                                            variant="outline"
                                            size="sm"
                                            onClick={() => { void exportDossier(); }}
                                            disabled={exporting}
                                            className="h-9 w-9 p-0"
                                            aria-label="Export Dossier"
                                        >
                                            <FileDown className={`w-4 h-4 ${exporting ? 'animate-pulse' : ''}`} />
                                        </Button>
                                    </TooltipTrigger>
                                    <TooltipContent>Export Dossier</TooltipContent>
                                </Tooltip>
                            </TooltipProvider>
                        )}
                    </div>
                </div>

                <TabsContent value="overview">
                    <PilotAttentionLine
                        count={pilotAttention.count}
                        onOpen={() => {
                            setPilotReenrollmentScope(pilotAttention.needingAction.map((row) => row.nodeId));
                            setPilotReenrollmentOpen(true);
                        }}
                    />
                    <OverviewTab
                        loading={loading}
                        nodes={overview.nodes}
                        processedNodes={overview.processedNodes}
                        allNodes={overview.allNodes}
                        topologyNodes={overview.topologyNodes}
                        viewMode={overview.viewMode}
                        onViewModeChange={overview.setViewMode}
                        searchQuery={overview.searchQuery}
                        onSearchQueryChange={overview.setSearchQuery}
                        prefs={prefs}
                        onPrefsChange={updatePrefs}
                        fleetPalette={overview.fleetPalette}
                        labelFilters={overview.labelFilters}
                        onLabelFiltersChange={overview.setLabelFilters}
                        onClearFilters={overview.clearFilters}
                        fleetStackLabelMap={overview.fleetStackLabelMap}
                        updateStatusMap={overview.updateStatusMap}
                        onNavigateToNode={onNavigateToNode}
                        gitopsAttentionByNode={overview.gitopsAttentionByNode}
                        onUpdate={updateStatus.triggerNodeUpdate}
                        updatingNodeId={updateStatus.updatingNodeId}
                        onRetryUpdate={updateStatus.retryNodeUpdate}
                        onDismissUpdate={updateStatus.dismissNodeUpdate}
                        onCordonChange={() => { void overview.fetchOverview(true); }}
                        onEditNode={openEdit}
                        onDeleteNode={openDelete}
                        onOpenMuteRulesWithPrefill={onOpenMuteRulesWithPrefill}
                        onOpenNodeDetails={setDetailsNodeId}
                        onOpenRemoteAdministration={openRemoteAdministration}
                        trustRefreshKey={trustRefreshKey}
                        nodeManagement={nodeManagement}
                        topologyMode={topology.prefs.mode}
                        onTopologyModeChange={topology.setMode}
                        topologyPositions={topology.prefs.positions}
                        onTopologyPositionsChange={topology.setPositions}
                    />
                </TabsContent>

                {isAdmin && (
                    <TabsContent value="snapshots">
                        <FleetSnapshots />
                    </TabsContent>
                )}
                <TabsContent value="readiness">
                    <FleetReadiness
                        readiness={readiness}
                        onOpenNodeDetails={setDetailsNodeId}
                        onOpenNodeSecurity={onOpenNodeSecurity}
                        onOpenSettingsSection={onOpenSettingsSection}
                        isAdmin={isAdmin}
                        canDismiss={canDismissReadinessFinding}
                        canRun={canRunReadinessVerb}
                    />
                </TabsContent>
                <TabsContent value="dependencies">
                    <DependencyMapTab map={fleetMap} />
                </TabsContent>
                {containerLabelsEnabled && (
                    <TabsContent value="container-labels">
                        <ContainerLabelsTab onNavigateToNode={onNavigateToNode} nodes={nodeRefs} nodesLoading={registryLoading} />
                    </TabsContent>
                )}
                <TabsContent value="deployments">
                        <DeploymentsTab />
                    </TabsContent>
                {canDiscoverRouting && (
                    <TabsContent value="routing">
                        <RoutingTab
                            canManageNode={(nodeId) => can('node:manage', 'node', String(nodeId))}
                            canManageMembership={isAdmin}
                        />
                    </TabsContent>
                )}
                <TabsContent value="federation">
                    <FederationTab
                        canManage={canManageFleet}
                        canManageNode={(nodeId) => can('node:manage', 'node', String(nodeId))}
                    />
                </TabsContent>
                <TabsContent value="actions">
                    {/* Fleet Actions runs against the whole fleet, so it takes the
                        unfiltered node list rather than the overview-filtered view. */}
                    <FleetActionsTab nodes={overview.nodes} />
                </TabsContent>
                {isAdmin && (
                    <TabsContent value="secrets">
                        <SecretsTab />
                    </TabsContent>
                )}
            </Tabs>

            {updateStatus.reconnecting && (
                <ReconnectingOverlay
                    preUpdateStartedAt={updateStatus.preUpdateStartedAt}
                    mode={updateStatus.reconnectMode}
                />
            )}

            <NodeUpdatesSheet
                open={updateStatus.showUpdateModal}
                onOpenChange={updateStatus.setShowUpdateModal}
                checkingUpdates={updateStatus.checkingUpdates}
                updateStatuses={updateStatus.updateStatuses}
                updatingNodeId={updateStatus.updatingNodeId}
                isAdmin={isAdmin}
                initialTab={initialUpdatesTab}
                fetchUpdateStatus={updateStatus.fetchUpdateStatus}
                triggerNodeUpdate={updateStatus.triggerNodeUpdate}
                triggerNodeReapply={updateStatus.triggerNodeReapply}
                retryNodeUpdate={updateStatus.retryNodeUpdate}
                dismissNodeUpdate={updateStatus.dismissNodeUpdate}
                triggerUpdateAll={updateStatus.triggerUpdateAll}
            />

            <PilotReenrollmentSheet
                open={pilotReenrollmentOpen}
                onOpenChange={(open) => {
                    setPilotReenrollmentOpen(open);
                    if (!open) refreshPilotTrust();
                }}
                scopeNodeIds={pilotReenrollmentScope}
            />

            <NodeDetailsSheet
                open={detailsNodeId !== null}
                onOpenChange={(open) => { if (!open) setDetailsNodeId(null); }}
                node={detailsNodeId !== null ? (overview.allNodes.find(n => n.id === detailsNodeId) ?? null) : null}
                registryNode={detailsNodeId !== null ? (registryNodes.find(n => n.id === detailsNodeId) ?? null) : null}
                updateStatus={detailsNodeId !== null ? overview.updateStatusMap.get(detailsNodeId) : undefined}
                networkingSignal={detailsNodeId !== null ? overview.networkingByNode.get(detailsNodeId) : undefined}
                canManageNode={detailsNodeId !== null && can('node:manage', 'node', String(detailsNodeId))}
                onOpenNetworking={onOpenNodeNetworking}
                onEdit={openEdit}
                onDelete={openDelete}
                onCordonChange={() => { void overview.fetchOverview(true); }}
                onOpenRemoteAdministration={openRemoteAdministration}
                onOpenNodeDiagnostics={openNodeDiagnostics}
            />

            <RemoteAdministrationSheet
                open={remoteAdminNodeId !== null}
                onOpenChange={(open) => {
                    if (!open) {
                        setRemoteAdmin(null);
                        // A pin is installed on the node and confirmed here, so
                        // re-read the card and the count rather than wait for a reload.
                        refreshPilotTrust();
                    }
                }}
                node={remoteAdminNodeId !== null ? (overview.allNodes.find(n => n.id === remoteAdminNodeId) ?? null) : null}
                canManage={remoteAdminNodeId !== null && can('node:manage', 'node', String(remoteAdminNodeId))}
                version={remoteAdminNodeId !== null
                    ? (overview.updateStatusMap.get(remoteAdminNodeId)?.version
                        ?? registryNodes.find(n => n.id === remoteAdminNodeId)?.pilot_agent_version
                        ?? null)
                    : null}
                capabilities={remoteAdminNodeId !== null ? (nodeMeta.get(remoteAdminNodeId)?.capabilities ?? null) : null}
                onRefreshCapabilities={remoteAdminNodeId !== null
                    ? () => { void refreshNodeMeta(remoteAdminNodeId, true); }
                    : undefined}
                focusPinOnOpen={remoteAdmin?.focusPin ?? false}
                onUpdateNode={remoteAdminNodeId !== null
                    && isAdmin
                    && overview.updateStatusMap.get(remoteAdminNodeId)?.updateAvailable
                    && !overview.updateStatusMap.get(remoteAdminNodeId)?.updateStatus
                    ? () => updateStatus.triggerNodeUpdate(remoteAdminNodeId)
                    : undefined}
            />

            <NodeDiagnosticsSheet
                open={diagnosticsNodeId !== null}
                onOpenChange={(open) => { if (!open) setDiagnosticsNodeId(null); }}
                node={diagnosticsNodeId !== null ? (overview.allNodes.find(n => n.id === diagnosticsNodeId) ?? null) : null}
                isAdmin={isAdmin}
                version={diagnosticsNodeId !== null
                    ? (overview.updateStatusMap.get(diagnosticsNodeId)?.version
                        ?? registryNodes.find(n => n.id === diagnosticsNodeId)?.pilot_agent_version
                        ?? null)
                    : null}
                capabilities={diagnosticsNodeId !== null ? (nodeMeta.get(diagnosticsNodeId)?.capabilities ?? null) : null}
                onRetryCapabilities={() => {
                    if (diagnosticsNodeId !== null) void refreshNodeMeta(diagnosticsNodeId, true);
                }}
            />

            <LocalUpdateConfirmDialog
                open={confirmOpen}
                mode={confirmMode}
                nodeId={confirmNodeId}
                nodeName={confirmMode === 'reapply' ? (updateStatus.reapplyConfirmTarget?.name ?? null) : (confirmStatus?.name ?? null)}
                allowEndpointProviderOnly={confirmMode === 'reapply'}
                nodeType={
                    confirmMode === 'reapply'
                        ? (updateStatus.reapplyConfirmTarget?.type ?? 'local')
                        : (confirmStatus?.type ?? 'local')
                }
                onOpenChange={(open) => {
                    if (!open) {
                        updateStatus.setLocalUpdateConfirm(null);
                        updateStatus.setReapplyConfirm(null);
                    }
                }}
                onConfirm={confirmMode === 'reapply'
                    ? updateStatus.confirmReapply
                    : updateStatus.confirmLocalUpdate}
                imagePinKind={confirmStatus?.imagePinKind}
                composeImageRef={confirmStatus?.composeImageRef}
                targetImageRef={confirmStatus?.targetImageRef}
                targetVersion={confirmStatus?.latestVersion}
                isDevImage={confirmStatus?.isDevImage}
            />

            {NodeActionModals}
            <BootstrapServerDialog open={bootstrapOpen} onOpenChange={setBootstrapOpen} onNodesChanged={() => { void refreshNodes(); }} />
        </div>
    );
}
