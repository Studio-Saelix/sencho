import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FleetNode, NodeManagementActions } from '../FleetView/types';

const mocks = vi.hoisted(() => ({
  openCreate: vi.fn(),
  checkUpdates: vi.fn(),
  nodeManagement: null as NodeManagementActions | null,
  auth: { isAdmin: true, can: () => true as boolean },
  experimental: true,
  experimentalReady: true,
  apiFetch: vi.fn(),
  /** Fleet data from the mocked API through the real hooks, instead of the stubs below. */
  liveData: false,
  pilotAttention: {
    rows: [] as unknown[],
    needingAction: [] as Array<{ nodeId: number }>,
    count: 0,
    loading: false,
    refresh: vi.fn(),
  },
}));

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  apiFetch: mocks.apiFetch,
}));
vi.mock('@/hooks/useExperimental', () => ({
  useExperimental: () => ({ experimental: mocks.experimental, experimentalReady: mocks.experimentalReady }),
}));
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => mocks.auth,
}));
vi.mock('@/context/NodeContext', () => ({
  useNodes: () => ({ hasCapability: () => false, nodes: [], isLoading: false }),
}));
vi.mock('../FleetView/hooks/useFleetPreferences', () => ({
  useFleetPreferences: () => ({ prefs: { sortBy: 'name', sortDir: 'asc', filterStatus: 'all', filterType: 'all', filterCritical: false, filterNetworking: 'all' }, updatePrefs: vi.fn() }),
}));
vi.mock('../FleetView/hooks/useFleetUpdateStatus', () => ({
  useFleetUpdateStatus: () => ({
    updateStatuses: [],
    localUpdateConfirm: null,
    setShowUpdateModal: vi.fn(),
    fetchUpdateStatus: vi.fn(),
    showUpdateModal: false,
    checkingUpdates: false,
    updatingNodeId: null,
    reconnecting: false,
    preUpdateStartedAt: null,
    triggerNodeUpdate: vi.fn(),
    retryNodeUpdate: vi.fn(),
    reapplyConfirm: null,
    dismissNodeUpdate: vi.fn(),
    checkUpdates: mocks.checkUpdates,
    confirmLocalUpdate: vi.fn(),
    cancelLocalUpdate: vi.fn(),
    triggerNodeReapply: vi.fn(),
    triggerUpdateAll: vi.fn(),
  }),
}));
vi.mock('../FleetView/hooks/useFleetOverview', async (importOriginal) => {
  const real = await importOriginal<typeof import('../FleetView/hooks/useFleetOverview')>();
  const stubOverview = () => ({
    nodes: [],
    processedNodes: [],
    allNodes: [],
    topologyNodes: [],
    viewMode: 'grid',
    setViewMode: vi.fn(),
    searchQuery: '',
    setSearchQuery: vi.fn(),
    fleetPalette: [],
    labelFilters: new Set<string>(),
    setLabelFilters: vi.fn(),
    clearFilters: vi.fn(),
    fleetStackLabelMap: {},
    updateStatusMap: new Map(),
    networkingByNode: new Map(),
    gitopsAttentionByNode: new Map(),
    mastheadStats: { nodeCount: 0, onlineCount: 0, criticalCount: 0, avgCpuNum: 0, totalMemUsed: 0, totalContainers: 0, totalContainersAll: 0 },
    lastSyncAt: null,
    loading: false,
    refreshing: false,
    fetchOverview: vi.fn(),
  });
  return { useFleetOverview: (options: Parameters<typeof real.useFleetOverview>[0]) => (mocks.liveData ? real.useFleetOverview(options) : stubOverview()) };
});
vi.mock('../FleetView/hooks/useFleetPolling', () => ({ useFleetPolling: () => {} }));
vi.mock('../FleetView/hooks/usePilotAttention', async (importOriginal) => {
  const real = await importOriginal<typeof import('../FleetView/hooks/usePilotAttention')>();
  return {
    usePilotAttention: (...args: Parameters<typeof real.usePilotAttention>) =>
      (mocks.liveData ? real.usePilotAttention(...args) : mocks.pilotAttention),
  };
});
vi.mock('../FleetView/hooks/useFleetDossierExport', () => ({ useFleetDossierExport: () => ({ exporting: false, exportDossier: vi.fn() }) }));
vi.mock('@/hooks/useTopologyPreferences', () => ({ useTopologyPreferences: () => ({ prefs: { mode: 'hub', positions: {} }, setMode: vi.fn(), setPositions: vi.fn() }) }));
vi.mock('@/hooks/useFleetReadiness', () => ({}));
vi.mock('../nodes/useNodeActions', () => ({
  useNodeActions: () => ({ openCreate: mocks.openCreate, openEdit: vi.fn(), openDelete: vi.fn(), NodeActionModals: null }),
}));
vi.mock('../fleet/fleetTabs', () => ({ buildFleetTabs: () => [{ id: 'overview', label: 'Overview' }] }));
vi.mock('@/hooks/use-fleet-tab-layout', () => ({ useFleetTabLayout: () => ['full'] }));
vi.mock('../fleet/FleetMasthead', () => ({ FleetMasthead: () => <div data-testid="masthead" /> }));
vi.mock('../fleet/FleetTabStrip', () => ({ FleetTabStrip: () => <div /> }));
vi.mock('../fleet/FleetReadiness', () => ({ FleetReadiness: () => null }));
vi.mock('../fleet/readiness/useFleetReadiness', () => ({ useFleetReadiness: () => ({ data: null, error: null, checking: false, retry: vi.fn() }) }));
vi.mock('../fleet/readiness/canDismissFinding', () => ({ canDismissFinding: () => false }));
vi.mock('../fleet/readiness/readinessVerbs', () => ({ canRunVerb: () => false }));
vi.mock('../FleetView/OverviewTab', () => ({
  OverviewTab: ({ nodeManagement, processedNodes, onSearchQueryChange, onCordonChange }: {
    nodeManagement?: NodeManagementActions;
    processedNodes: FleetNode[];
    onSearchQueryChange: (query: string) => void;
    onCordonChange: () => void;
  }) => {
    mocks.nodeManagement = nodeManagement ?? null;
    if (!nodeManagement) return <div data-testid="overview-tab" />;
    return (
      <div data-testid="overview-tab">
        {nodeManagement.canConnectExisting && <button type="button" onClick={nodeManagement.onConnectExisting}>call-connect</button>}
        {nodeManagement.canBootstrapServer && <button type="button" onClick={nodeManagement.onBootstrapServer}>call-bootstrap</button>}
        {nodeManagement.canOpenPilotCredentials && <button type="button" onClick={nodeManagement.onOpenPilotCredentials}>call-credentials</button>}
        <button type="button" onClick={nodeManagement.onCheckUpdates}>call-updates</button>
        <input aria-label="Search nodes" onChange={(event) => onSearchQueryChange(event.target.value)} />
        <button type="button" onClick={onCordonChange}>reload-nodes</button>
        <ul aria-label="Listed nodes">{processedNodes.map((node) => <li key={node.id}>{node.name}</li>)}</ul>
      </div>
    );
  },
}));
vi.mock('../FleetView/ReconnectingOverlay', () => ({ ReconnectingOverlay: () => null }));
vi.mock('../FleetView/NodeUpdatesSheet', () => ({ NodeUpdatesSheet: () => null }));
vi.mock('../FleetView/PilotReenrollmentSheet', () => ({
  PilotReenrollmentSheet: ({ open, scopeNodeIds }: { open: boolean; scopeNodeIds?: readonly number[] | null }) =>
    open ? <div data-testid="pilot-credentials-sheet" data-scope={(scopeNodeIds ?? []).join(',')} /> : null,
}));
vi.mock('../FleetView/LocalUpdateConfirmDialog', () => ({ LocalUpdateConfirmDialog: () => null }));
vi.mock('../FleetView/NodeDetailsSheet', () => ({ NodeDetailsSheet: () => null }));
vi.mock('../FleetSnapshots', () => ({ default: () => null }));
vi.mock('../fleet/RoutingTab', () => ({ RoutingTab: () => null }));
vi.mock('../fleet/FederationTab', () => ({ FederationTab: () => null }));
vi.mock('../blueprints/DeploymentsTab', () => ({ DeploymentsTab: () => null }));
vi.mock('../fleet/FleetActions/FleetActionsTab', () => ({ FleetActionsTab: () => null }));
vi.mock('../fleet/secrets/SecretsTab', () => ({ SecretsTab: () => null }));
vi.mock('../fleet/DependencyMapTab', () => ({ DependencyMapTab: () => null }));
vi.mock('../fleet/useFleetMap', () => ({ useFleetMap: () => ({}) }));
vi.mock('../fleet/ContainerLabelsTab', () => ({ ContainerLabelsTab: () => null }));
vi.mock('../nodes/bootstrap/BootstrapServerDialog', () => ({
  BootstrapServerDialog: ({ open }: { open: boolean }) => open ? <div data-testid="bootstrap-dialog" /> : null,
}));

import { FleetView } from '../FleetView';

function renderFleet(onOpenSettingsSection = vi.fn()) {
  return render(
    <FleetView
      onNavigateToNode={vi.fn()}
      onOpenNodeNetworking={vi.fn()}
      onOpenSettingsSection={onOpenSettingsSection}
    />,
  );
}

describe('FleetView node management', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.nodeManagement = null;
    mocks.auth = { isAdmin: true, can: () => true };
    mocks.experimental = true;
    mocks.experimentalReady = true;
    mocks.liveData = false;
    mocks.pilotAttention = { rows: [], needingAction: [], count: 0, loading: false, refresh: vi.fn() };
  });

  it('opens the existing Add node modal in place instead of navigating to Settings', async () => {
    const user = userEvent.setup();
    const onOpenSettingsSection = vi.fn();
    renderFleet(onOpenSettingsSection);
    await user.click(screen.getByRole('button', { name: 'call-connect' }));
    expect(mocks.openCreate).toHaveBeenCalledTimes(1);
    expect(onOpenSettingsSection).not.toHaveBeenCalled();
  });

  it('opens the bootstrap wizard from the menu action', async () => {
    const user = userEvent.setup();
    renderFleet();
    expect(screen.queryByTestId('bootstrap-dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'call-bootstrap' }));
    expect(screen.getByTestId('bootstrap-dialog')).toBeInTheDocument();
  });

  it('routes the update item to the existing update check', async () => {
    const user = userEvent.setup();
    renderFleet();
    await user.click(screen.getByRole('button', { name: 'call-updates' }));
    expect(mocks.checkUpdates).toHaveBeenCalledTimes(1);
  });

  it('hides Connect from a session without node:manage and Bootstrap from a non-admin', () => {
    mocks.auth = { isAdmin: false, can: () => false };
    renderFleet();
    expect(mocks.nodeManagement?.canConnectExisting).toBe(false);
    expect(mocks.nodeManagement?.canBootstrapServer).toBe(false);
    expect(screen.queryByRole('button', { name: 'call-connect' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'call-bootstrap' })).toBeNull();
  });

  it('hides Bootstrap from a node-admin but keeps Connect', () => {
    mocks.auth = { isAdmin: false, can: (action?: string) => action === 'node:manage' };
    renderFleet();
    expect(mocks.nodeManagement?.canConnectExisting).toBe(true);
    expect(mocks.nodeManagement?.canBootstrapServer).toBe(false);
  });

  it('hides Bootstrap from an admin unless the experimental flag is on', () => {
    mocks.experimental = false;
    renderFleet();
    expect(mocks.nodeManagement?.canBootstrapServer).toBe(false);
    expect(screen.queryByRole('button', { name: 'call-bootstrap' })).toBeNull();
  });

  it('hides Bootstrap until the experimental flag resolves', () => {
    mocks.experimentalReady = false;
    renderFleet();
    expect(mocks.nodeManagement?.canBootstrapServer).toBe(false);
    expect(screen.queryByRole('button', { name: 'call-bootstrap' })).toBeNull();
  });

  it('moves Pilot credentials out of the header band and opens the existing sheet', async () => {
    const user = userEvent.setup();
    renderFleet();
    expect(screen.queryByRole('button', { name: 'Pilot credentials' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export Dossier' })).toBeInTheDocument();
    expect(mocks.nodeManagement?.canOpenPilotCredentials).toBe(true);
    expect(screen.queryByTestId('pilot-credentials-sheet')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'call-credentials' }));
    expect(screen.getByTestId('pilot-credentials-sheet')).toBeInTheDocument();
  });

  it('hides Pilot credentials from a node-admin who is not an admin but keeps the menu actions intact', () => {
    mocks.auth = { isAdmin: false, can: (action?: string) => action === 'node:manage' };
    renderFleet();
    expect(mocks.nodeManagement?.canOpenPilotCredentials).toBe(false);
    expect(screen.queryByRole('button', { name: 'Pilot credentials' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'call-credentials' })).toBeNull();
    expect(mocks.nodeManagement?.canConnectExisting).toBe(true);
    expect(screen.getByRole('button', { name: 'call-connect' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'call-updates' })).toBeInTheDocument();
  });

  it('renders no Pilot attention line when the count is zero', () => {
    renderFleet();
    expect(screen.queryByTestId('pilot-attention-line')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Re-enrol or pin' })).toBeNull();
  });

  it('opens Pilot credentials scoped to the nodes named on the Overview line', async () => {
    const user = userEvent.setup();
    mocks.pilotAttention = {
      rows: [],
      needingAction: [{ nodeId: 4 }, { nodeId: 9 }],
      count: 2,
      loading: false,
      refresh: vi.fn(),
    };
    renderFleet();
    expect(screen.getByRole('status')).toHaveTextContent('2 Pilot nodes need re-enrolment or a key pin.');
    await user.click(screen.getByRole('button', { name: 'Re-enrol or pin' }));
    expect(screen.getByTestId('pilot-credentials-sheet')).toHaveAttribute('data-scope', '4,9');
  });

  it('opens the whole Pilot credentials sheet from the node management menu', async () => {
    const user = userEvent.setup();
    renderFleet();
    await user.click(screen.getByRole('button', { name: 'call-credentials' }));
    expect(screen.getByTestId('pilot-credentials-sheet')).toHaveAttribute('data-scope', '');
  });

  it('reads the Pilot count again when a Pilot reconnects, whatever the search shows, and not when the search changes', async () => {
    const user = userEvent.setup();
    mocks.liveData = true;
    const pilot = (id: number, name: string, lastSeen: number) => ({
      id, name, type: 'remote', mode: 'pilot_agent', status: 'online',
      stats: null, systemStats: null, stacks: [], pilot_last_seen: lastSeen,
    });
    let nodes = [pilot(2, 'edge-east', 100), pilot(3, 'edge-north', 100)];
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/fleet/overview') return new Response(JSON.stringify(nodes));
      if (path === '/nodes/pilot/credentials') return new Response('[]');
      return new Response('{}', { status: 503 });
    });
    const countReads = () => mocks.apiFetch.mock.calls.filter(([path]) => path === '/nodes/pilot/credentials').length;
    const listed = () => screen.queryAllByRole('listitem').map((item) => item.textContent);

    renderFleet();
    await user.click(screen.getByRole('button', { name: 'reload-nodes' }));
    await waitFor(() => expect(listed()).toEqual(['edge-east', 'edge-north']));
    expect(countReads()).toBe(1);

    await user.type(screen.getByRole('textbox', { name: 'Search nodes' }), 'east');
    expect(listed()).toEqual(['edge-east']);
    await user.type(screen.getByRole('textbox', { name: 'Search nodes' }), '-none');
    expect(listed()).toEqual([]);
    expect(countReads()).toBe(1);

    nodes = [pilot(2, 'edge-east', 100), pilot(3, 'edge-north', 200)];
    await user.click(screen.getByRole('button', { name: 'reload-nodes' }));
    await waitFor(() => expect(countReads()).toBe(2));
    expect(listed()).toEqual([]);
  });
});
