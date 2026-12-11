import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const useNodesMock = vi.fn();
const cordonNode = vi.fn();
const uncordonNode = vi.fn();
vi.mock('@/context/NodeContext', () => ({ useNodes: () => useNodesMock() }));
vi.mock('@/lib/nodesApi', () => ({ cordonNode: (...a: unknown[]) => cordonNode(...a), uncordonNode: (...a: unknown[]) => uncordonNode(...a) }));
vi.mock('@/components/ui/toast-store', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// NodeLabelPicker is a fully self-fetching reused unit (its own tests cover its
// behavior); shallow-mock it here so this file stays focused on the sheet.
vi.mock('@/components/blueprints/NodeLabelPicker', () => ({
  NodeLabelPicker: ({ nodeId, canEdit }: { nodeId: number; canEdit: boolean }) => (
    <div data-testid="node-label-picker">labels for {nodeId} · editable={String(canEdit)}</div>
  ),
}));

import { NodeDetailsSheet } from '../NodeDetailsSheet';
import type { FleetNode, NodeUpdateStatus } from '../types';
import type { Node } from '@/context/NodeContext';

// FleetNode's last_successful_contact/pilot_last_seen come from the
// fleet-overview endpoint in Unix SECONDS (see fleetSecondsToMs's comment in
// nodeUtils) — these fixtures must use seconds, not milliseconds, or a
// bug in the component's unit handling would go undetected here.
function fleetNode(overrides: Partial<FleetNode> = {}): FleetNode {
  return {
    id: 2,
    name: 'Edge',
    type: 'remote',
    mode: 'proxy',
    status: 'online',
    stats: { active: 3, managed: 3, unmanaged: 0, exited: 1, total: 4 },
    systemStats: { cpu: { usage: '20.0', cores: 4 }, memory: { total: 100, used: 40, free: 60, usagePercent: '40.0' }, disk: { total: 100, used: 30, free: 70, usagePercent: '30.0' } },
    stacks: ['web'],
    cordoned: false,
    cordoned_at: null,
    cordoned_reason: null,
    latency_ms: 42,
    last_successful_contact: Math.floor(Date.now() / 1000) - 5,
    ...overrides,
  };
}

function registryNode(overrides: Partial<Node> = {}): Node {
  return {
    id: 2,
    name: 'Edge',
    type: 'remote',
    mode: 'proxy',
    compose_dir: '/srv/compose',
    is_default: false,
    status: 'online',
    created_at: Date.UTC(2026, 0, 1),
    api_url: 'https://edge.internal:1852',
    has_token: true,
    ...overrides,
  };
}

const UPDATE_STATUS: NodeUpdateStatus = {
  nodeId: 2, name: 'Edge', type: 'remote', version: '1.2.0', latestVersion: '1.2.0',
  online: true,
  updateAvailable: false, updateStatus: null, imageChannel: 'community', imagePinKind: 'semver',
};

function baseProps(overrides: Partial<React.ComponentProps<typeof NodeDetailsSheet>> = {}) {
  return {
    open: true,
    onOpenChange: vi.fn(),
    node: fleetNode(),
    registryNode: registryNode(),
    updateStatus: UPDATE_STATUS,
    networkingSignal: { exposed: false, unknown: false, drift: false },
    canManageNode: false,
    onOpenNetworking: vi.fn(),
    onEdit: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  useNodesMock.mockReturnValue({ nodes: [], nodeMeta: new Map(), refreshNodeMeta: vi.fn() });
});
afterEach(() => vi.clearAllMocks());

describe('NodeDetailsSheet', () => {
  it('renders all sections from the node, registry, and update-status data', () => {
    render(<NodeDetailsSheet {...baseProps()} />);
    expect(screen.getByRole('heading', { name: 'Edge' })).toBeInTheDocument();
    expect(screen.getByText('Connectivity')).toBeInTheDocument();
    expect(screen.getByText('Capacity')).toBeInTheDocument();
    expect(screen.getByText(/Compose workload/)).toBeInTheDocument();
    expect(screen.getByText('Compatibility')).toBeInTheDocument();
    expect(screen.getByText('Governance')).toBeInTheDocument();
    expect(screen.getByText('42 ms')).toBeInTheDocument();
    expect(screen.getByTestId('node-label-picker')).toHaveTextContent('labels for 2 · editable=false');
  });

  it('renders cordon reason and date as visible text, not tooltip-only', () => {
    render(
      <NodeDetailsSheet
        {...baseProps({
          node: fleetNode({ cordoned: true, cordoned_reason: 'Host maintenance', cordoned_at: Date.UTC(2026, 6, 1) }),
        })}
      />,
    );
    expect(screen.getByText('Host maintenance')).toBeInTheDocument();
    expect(screen.getByText(new Date(Date.UTC(2026, 6, 1)).toLocaleString())).toBeInTheDocument();
  });

  it('shows token-configured as a yes/no badge and never renders a raw token value', () => {
    render(<NodeDetailsSheet {...baseProps({ registryNode: registryNode({ has_token: true }) })} />);
    expect(screen.getByText('Token configured')).toBeInTheDocument();
    expect(screen.getByText('Yes')).toBeInTheDocument();
    expect(screen.queryByText(/eyJ|Bearer /)).not.toBeInTheDocument();
  });

  it('offers Node diagnostics for a remote node and opens the panel', async () => {
    const onOpenNodeDiagnostics = vi.fn();
    const user = userEvent.setup();
    render(<NodeDetailsSheet {...baseProps({ onOpenNodeDiagnostics })} />);

    const button = screen.getByRole('button', { name: /node diagnostics/i });
    expect(button.className).toContain('max-md:min-h-11');
    expect(button.className).toContain('max-md:min-w-11');
    await user.click(button);

    expect(onOpenNodeDiagnostics).toHaveBeenCalledWith(2);
  });

  it('does not offer Node diagnostics for the local hub node', () => {
    render(
      <NodeDetailsSheet
        {...baseProps({
          node: fleetNode({ type: 'local' }),
          registryNode: registryNode({ type: 'local' }),
          onOpenNodeDiagnostics: vi.fn(),
        })}
      />,
    );
    expect(screen.queryByRole('button', { name: /node diagnostics/i })).not.toBeInTheDocument();
  });

  it('reuses the existing networking handler instead of rendering networking detail inline', async () => {
    const onOpenNetworking = vi.fn();
    const user = userEvent.setup();
    render(
      <NodeDetailsSheet
        {...baseProps({
          onOpenNetworking,
          networkingSignal: { exposed: false, unknown: false, drift: true },
        })}
      />,
    );
    const badge = screen.getByText(/Networking/);
    await user.click(badge);
    expect(onOpenNetworking).toHaveBeenCalledWith(2);
    // No inline network detail (IPAM, subnet, etc.) is rendered by this sheet.
    expect(screen.queryByText(/subnet/i)).not.toBeInTheDocument();
  });

  it('shows a skeleton for capabilities until nodeMeta resolves, then renders the count', () => {
    useNodesMock.mockReturnValue({ nodes: [], nodeMeta: new Map(), refreshNodeMeta: vi.fn() });
    const { rerender } = render(<NodeDetailsSheet {...baseProps()} />);
    expect(screen.queryByText(/capabilities advertised/)).not.toBeInTheDocument();

    useNodesMock.mockReturnValue({
      nodes: [],
      nodeMeta: new Map([[2, { version: '1.2.0', capabilities: ['fleet', 'self-update'], fetchedAt: Date.now() }]]),
      refreshNodeMeta: vi.fn(),
    });
    rerender(<NodeDetailsSheet {...baseProps()} />);
    expect(screen.getByText('2 capabilities advertised (show)')).toBeInTheDocument();
  });

  it('returns null when no node is selected', () => {
    const { container } = render(<NodeDetailsSheet {...baseProps({ node: null })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('converts FleetNode seconds-based timestamps correctly, not decades off', () => {
    render(
      <NodeDetailsSheet
        {...baseProps({
          node: fleetNode({
            mode: 'pilot_agent',
            last_successful_contact: Math.floor(Date.now() / 1000) - 5,
            pilot_last_seen: Math.floor(Date.now() / 1000) - 5,
          }),
          registryNode: registryNode({ mode: 'pilot_agent', pilot_last_seen: Date.now() - 5_000, pilot_agent_version: '1.0.0' }),
        })}
      />,
    );
    // "just now" appears for both Last successful contact and Pilot heartbeat.
    // If the seconds value were passed straight to formatTimeAgo (which expects
    // ms), this would instead render something like "20647d ago".
    expect(screen.getAllByText('just now').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/d ago/)).not.toBeInTheDocument();
  });

  it('omits Last successful contact for the local node instead of showing Never', () => {
    render(<NodeDetailsSheet {...baseProps({ node: fleetNode({ type: 'local', last_successful_contact: null }) })} />);
    expect(screen.queryByText('Last successful contact')).not.toBeInTheDocument();
    expect(screen.queryByText('Never')).not.toBeInTheDocument();
  });

  it('renders Update status as Unknown, never a confident Up to date, when updateStatus is absent', () => {
    render(<NodeDetailsSheet {...baseProps({ updateStatus: undefined })} />);
    const updateStatusLabel = screen.getByText('Update status');
    const updateStatusField = updateStatusLabel.parentElement as HTMLElement;
    expect(within(updateStatusField).getByText('Unknown')).toBeInTheDocument();
    expect(screen.queryByText('Up to date')).not.toBeInTheDocument();
  });

  it('renders Update status as Unknown when the node could not be reached, even with an active skip', () => {
    render(<NodeDetailsSheet {...baseProps({ updateStatus: { ...UPDATE_STATUS, online: false, version: null, skipActive: true, skippedVersion: '1.1.0' } })} />);
    const updateStatusField = screen.getByText('Update status').parentElement as HTMLElement;
    expect(within(updateStatusField).getByText('Unknown')).toBeInTheDocument();
    expect(screen.queryByText('Up to date')).not.toBeInTheDocument();
    expect(screen.queryByText(/Skipped/)).not.toBeInTheDocument();
  });

  it('still renders Up to date when updateStatus confirms no update is available', () => {
    render(<NodeDetailsSheet {...baseProps({ updateStatus: { ...UPDATE_STATUS, updateAvailable: false } })} />);
    expect(screen.getByText('Up to date')).toBeInTheDocument();
  });

  it('renders the skipped version for a reachable node with an active skip, never Up to date', () => {
    render(
      <NodeDetailsSheet
        {...baseProps({
          updateStatus: {
            ...UPDATE_STATUS,
            updateAvailable: false,
            skipActive: true,
            skippedVersion: '1.1.0',
          },
        })}
      />,
    );
    const updateStatusField = screen.getByText('Update status').parentElement as HTMLElement;
    const skipped = within(updateStatusField).getByText(/Skipped\s*v?1\.1\.0/);
    expect(skipped.closest('div')).toHaveClass('bg-muted', 'text-muted-foreground');
    expect(within(updateStatusField).queryByText('Up to date')).not.toBeInTheDocument();
  });

  it('shows the Pinned status muted at the sheet height, not in the bright primary tone', () => {
    render(
      <NodeDetailsSheet
        {...baseProps({
          updateStatus: {
            ...UPDATE_STATUS,
            updateAvailable: true,
            updateBlocked: true,
            updateBlockedReason: 'Digest pin blocks automatic update.',
          },
        })}
      />,
    );
    const pinned = screen.getByText('Pinned').closest('div');
    expect(pinned).toHaveClass('h-5', 'bg-muted', 'text-muted-foreground', 'hover:bg-muted');
    expect(pinned).not.toHaveClass('bg-primary', 'hover:bg-primary/80');
    expect(pinned).toHaveAttribute('title', 'Digest pin blocks automatic update.');
  });

  describe('toolbar actions', () => {
    const ONLINE_NODES = [{ id: 1, type: 'local' }, { id: 2, type: 'remote' }];

    function manage(overrides: Partial<React.ComponentProps<typeof NodeDetailsSheet>> = {}) {
      useNodesMock.mockReturnValue({ nodes: ONLINE_NODES, nodeMeta: new Map(), refreshNodeMeta: vi.fn() });
      return baseProps({ canManageNode: true, onCordonChange: vi.fn(), onDelete: vi.fn(), ...overrides });
    }

    it('offers Edit node, Cordon node and Delete node to a node manager', () => {
      render(<NodeDetailsSheet {...manage()} />);
      expect(screen.getByRole('button', { name: 'Edit node' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Cordon node' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Delete node' })).toBeInTheDocument();
    });

    it('offers Remote administration to a node manager on a remote node', async () => {
      const onOpenRemoteAdministration = vi.fn();
      render(<NodeDetailsSheet {...manage({ onOpenRemoteAdministration })} />);
      await userEvent.click(screen.getByRole('button', { name: 'Remote administration' }));
      expect(onOpenRemoteAdministration).toHaveBeenCalledWith(2);
    });

    it('hides Remote administration without node:manage', () => {
      render(<NodeDetailsSheet {...manage({ canManageNode: false, onOpenRemoteAdministration: vi.fn() })} />);
      expect(screen.queryByRole('button', { name: 'Remote administration' })).not.toBeInTheDocument();
    });

    it('offers none of them to someone who cannot manage the node', () => {
      render(<NodeDetailsSheet {...manage({ canManageNode: false })} />);
      expect(screen.queryByRole('button', { name: 'Edit node' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Cordon node' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Delete node' })).not.toBeInTheDocument();
    });

    it('reads Uncordon node for a cordoned node', () => {
      render(<NodeDetailsSheet {...manage({ node: fleetNode({ cordoned: true, cordoned_reason: 'patching' }) })} />);
      expect(screen.getByRole('button', { name: 'Uncordon node' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Cordon node' })).not.toBeInTheDocument();
    });

    it('cordons through the shared confirmation, then refreshes the fleet', async () => {
      cordonNode.mockResolvedValue({});
      const props = manage();
      render(<NodeDetailsSheet {...props} />);
      await userEvent.click(screen.getByRole('button', { name: 'Cordon node' }));
      await userEvent.type(await screen.findByLabelText(/Reason/), 'draining');
      await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cordon node' }));
      await vi.waitFor(() => expect(props.onCordonChange).toHaveBeenCalledTimes(1));
      expect(cordonNode).toHaveBeenCalledWith(2, 'draining');
    });

    it('does not offer Cordon where the sheet has no refresh to run afterwards (the phone page)', () => {
      render(<NodeDetailsSheet {...manage({ onCordonChange: undefined, onDelete: undefined })} />);
      expect(screen.queryByRole('button', { name: 'Cordon node' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Delete node' })).not.toBeInTheDocument();
    });

    it('hands the registry node to the delete flow', async () => {
      const props = manage();
      render(<NodeDetailsSheet {...props} />);
      await userEvent.click(screen.getByRole('button', { name: 'Delete node' }));
      expect(props.onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }));
    });

    it('never offers Delete for the default node or the last local node', () => {
      render(<NodeDetailsSheet {...manage({ registryNode: registryNode({ is_default: true }) })} />);
      expect(screen.queryByRole('button', { name: 'Delete node' })).not.toBeInTheDocument();
    });

    it('never offers Delete for the last local node', () => {
      useNodesMock.mockReturnValue({ nodes: [{ id: 1, type: 'local' }], nodeMeta: new Map(), refreshNodeMeta: vi.fn() });
      render(<NodeDetailsSheet {...baseProps({
        canManageNode: true, onDelete: vi.fn(), onCordonChange: vi.fn(),
        node: fleetNode({ id: 1, type: 'local' }),
        registryNode: registryNode({ id: 1, type: 'local', is_default: false }),
      })} />);
      expect(screen.queryByRole('button', { name: 'Delete node' })).not.toBeInTheDocument();
    });

    it('keeps View networking next to the Cordon action when the node has a networking signal', () => {
      render(<NodeDetailsSheet {...manage({ networkingSignal: { exposed: false, unknown: false, drift: true } })} />);
      expect(screen.getByRole('button', { name: 'View networking' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Cordon node' })).toBeInTheDocument();
    });
  });
});

describe('NodeDetailsSheet host usage unknown', () => {
  const unknownNode = fleetNode({
    systemStats: {
      cpu: { usage: null, cores: 2 },
      memory: { total: 4 * 1024 ** 3, used: null, free: null, usagePercent: null },
      disk: { total: 100, used: 30, free: 70, usagePercent: '30.0' },
    },
  });

  it('shows the capacity, placeholders, and the docs link', () => {
    render(<NodeDetailsSheet {...baseProps({ node: unknownNode })} />);
    expect(screen.getByText('CPU · 2 cores')).toBeInTheDocument();
    expect(screen.getByText('4 GB total')).toBeInTheDocument();
    expect(screen.getAllByText('--')).toHaveLength(1);
    expect(screen.getAllByText('Show usage…')).toHaveLength(2);
  });

  it('does not invent a zero percentage', () => {
    render(<NodeDetailsSheet {...baseProps({ node: unknownNode })} />);
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
  });
});
