import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const useAuthMock = vi.fn();
const useNodesMock = vi.fn();

vi.mock('@/context/AuthContext', () => ({ useAuth: () => useAuthMock() }));
vi.mock('@/context/NodeContext', () => ({ useNodes: () => useNodesMock() }));
vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
vi.mock('@/lib/nodesApi', () => ({ cordonNode: vi.fn(), uncordonNode: vi.fn() }));
vi.mock('@/components/ui/toast-store', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { NodeCard } from '../NodeCard';
import { apiFetch } from '@/lib/api';
import { GITOPS_PORTFOLIO_SCOPE_EVENT } from '@/components/gitops/portfolio/portfolioNavigation';
import type { FleetNode } from '../types';

function onlineNode(): FleetNode {
  return {
    id: 2, name: 'Edge', type: 'remote', status: 'online',
    stats: { active: 3, managed: 3, unmanaged: 0, exited: 1, total: 4 },
    systemStats: { cpu: { usage: '20.0', cores: 4 }, memory: { total: 100, used: 40, free: 60, usagePercent: '40.0' }, disk: { total: 100, used: 30, free: 70, usagePercent: '30.0' } },
    stacks: ['web'], cordoned: false, cordoned_at: null, cordoned_reason: null,
  };
}

function offlineNode(): FleetNode {
  return { ...onlineNode(), status: 'offline', stats: null, systemStats: null, stacks: null };
}

function baseProps(node: FleetNode) {
  return { node, onNavigate: vi.fn(), onOpenDetails: vi.fn() };
}

beforeEach(() => {
  useNodesMock.mockReturnValue({ nodes: [], hasCapability: vi.fn(() => false) });
  useAuthMock.mockReturnValue({ isAdmin: true, can: vi.fn(() => true) });
});
afterEach(() => vi.clearAllMocks());

describe('NodeCard', () => {
  it('renders stats and no status or type badge for an online node', () => {
    render(<NodeCard {...baseProps(onlineNode())} />);
    expect(screen.queryByText('Online')).not.toBeInTheDocument();
    expect(screen.queryByText('Offline')).not.toBeInTheDocument();
    expect(screen.queryByText('remote')).not.toBeInTheDocument();
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.queryByText('Node unreachable')).not.toBeInTheDocument();
  });

  it('opens the GitOps applications needing attention on this node, without opening the card', () => {
    const props = baseProps(onlineNode());
    const scopes: unknown[] = [];
    const onScope = (e: Event) => scopes.push((e as CustomEvent).detail);
    window.addEventListener(GITOPS_PORTFOLIO_SCOPE_EVENT, onScope);
    try {
      render(<NodeCard {...props} gitopsAttention={2} />);
      fireEvent.click(screen.getByText('GitOps · 2 attention'));
    } finally {
      window.removeEventListener(GITOPS_PORTFOLIO_SCOPE_EVENT, onScope);
    }
    expect(scopes).toEqual([{ nodeId: 2, attention: true }]);
    expect(props.onOpenDetails).not.toHaveBeenCalled();
  });

  it('shows no GitOps chip when nothing on the node needs attention', () => {
    render(<NodeCard {...baseProps(onlineNode())} gitopsAttention={0} />);
    expect(screen.queryByText(/GitOps ·/)).not.toBeInTheDocument();
  });

  it('shows the unreachable placeholder and hides stats for an offline node', () => {
    render(<NodeCard {...baseProps(offlineNode())} />);
    expect(screen.getByText('Offline')).toBeInTheDocument();
    expect(screen.getByText('Node unreachable')).toBeInTheDocument();
    expect(screen.queryByText('Running')).not.toBeInTheDocument();
  });

  it('exposes the actions menu and Cordon node for a user with node:manage', async () => {
    const can = vi.fn((action: string) => action === 'node:manage');
    useAuthMock.mockReturnValue({ isAdmin: false, can });
    render(<NodeCard {...baseProps(onlineNode())} />);

    await userEvent.click(screen.getByRole('button', { name: /^Node actions: / }));
    expect(await screen.findByText('Cordon node')).toBeInTheDocument();
    expect(can).toHaveBeenCalledWith('node:manage', 'node', '2');
  });

  it('shows edit and delete controls to a scoped node manager who is not an admin', async () => {
    const node = onlineNode();
    const registryNode = { id: 2, name: 'Edge', type: 'remote', is_default: false };
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    useNodesMock.mockReturnValue({ nodes: [registryNode, { id: 1, type: 'local' }], hasCapability: vi.fn(() => false) });
    useAuthMock.mockReturnValue({ isAdmin: false, can: vi.fn((action: string) => action === 'node:manage') });
    render(<NodeCard {...baseProps(node)} onEdit={onEdit} onDelete={onDelete} />);

    await userEvent.click(screen.getByRole('button', { name: /^Node actions: / }));
    expect(await screen.findByText('Edit node')).toBeInTheDocument();
    expect(screen.getByText('Delete node')).toBeInTheDocument();
  });

  it('shows only Node details to a user lacking node:manage', async () => {
    useAuthMock.mockReturnValue({ isAdmin: false, can: vi.fn(() => false) });
    render(<NodeCard {...baseProps(onlineNode())} />);

    await userEvent.click(screen.getByRole('button', { name: /^Node actions: / }));
    expect(await screen.findByText('Node details')).toBeInTheDocument();
    expect(screen.queryByText('Cordon node')).not.toBeInTheDocument();
    expect(screen.queryByText('Edit node')).not.toBeInTheDocument();
    expect(screen.queryByText('Delete node')).not.toBeInTheDocument();
  });

  it('calls onOpenDetails with the node id when Node details is clicked', async () => {
    const onOpenDetails = vi.fn();
    useAuthMock.mockReturnValue({ isAdmin: false, can: vi.fn(() => false) });
    render(<NodeCard {...baseProps(onlineNode())} onOpenDetails={onOpenDetails} />);

    await userEvent.click(screen.getByRole('button', { name: /^Node actions: / }));
    await userEvent.click(await screen.findByText('Node details'));
    expect(onOpenDetails).toHaveBeenCalledWith(2);
  });

  it('offers Remote administration from the node actions for a remote node:manage user', async () => {
    const can = vi.fn((action: string) => action === 'node:manage');
    const onOpenRemoteAdministration = vi.fn();
    useAuthMock.mockReturnValue({ isAdmin: false, can });
    render(<NodeCard {...baseProps(onlineNode())} onOpenRemoteAdministration={onOpenRemoteAdministration} />);

    await userEvent.click(screen.getByRole('button', { name: /^Node actions: / }));
    await userEvent.click(await screen.findByText('Remote administration'));
    expect(onOpenRemoteAdministration).toHaveBeenCalledWith(2);
  });

  it('reads the trust state again when the Pilot reconnects or a refresh is asked for', async () => {
    const pilot = (seen: number): FleetNode => ({ ...onlineNode(), mode: 'pilot_agent', pilot_last_seen: seen });
    const props = { onOpenRemoteAdministration: vi.fn() };
    const { rerender } = render(<NodeCard {...baseProps(pilot(100))} {...props} />);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    rerender(<NodeCard {...baseProps(pilot(100))} {...props} />);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    rerender(<NodeCard {...baseProps(pilot(160))} {...props} />);
    expect(apiFetch).toHaveBeenCalledTimes(2);
    rerender(<NodeCard {...baseProps(pilot(160))} {...props} trustRefreshKey={1} />);
    expect(apiFetch).toHaveBeenCalledTimes(3);
  });

  it('hides Remote administration from a user lacking node:manage', async () => {
    useAuthMock.mockReturnValue({ isAdmin: false, can: vi.fn(() => false) });
    render(<NodeCard {...baseProps(onlineNode())} onOpenRemoteAdministration={vi.fn()} />);

    await userEvent.click(screen.getByRole('button', { name: /^Node actions: / }));
    expect(await screen.findByText('Node details')).toBeInTheDocument();
    expect(screen.queryByText('Remote administration')).not.toBeInTheDocument();
  });

  it('shows Node details ahead of the manage items for a node:manage user', async () => {
    const can = vi.fn((action: string) => action === 'node:manage');
    useAuthMock.mockReturnValue({ isAdmin: false, can });
    render(<NodeCard {...baseProps(onlineNode())} />);

    await userEvent.click(screen.getByRole('button', { name: /^Node actions: / }));
    const menuItems = await screen.findAllByRole('menuitem');
    const labels = menuItems.map(item => item.textContent);
    expect(labels[0]).toBe('Node details');
    expect(labels).toContain('Cordon node');
  });

  it('shows Uncordon when the node is already cordoned', async () => {
    const can = vi.fn((action: string) => action === 'node:manage');
    useAuthMock.mockReturnValue({ isAdmin: false, can });
    render(<NodeCard {...baseProps({ ...onlineNode(), cordoned: true, cordoned_reason: 'patching' })} />);

    await userEvent.click(screen.getByRole('button', { name: /^Node actions: / }));
    expect(await screen.findByText('Uncordon node')).toBeInTheDocument();
  });

  const updateAvailableStatus = {
    nodeId: 2, name: 'Edge', type: 'remote' as const, version: '1.0.0', latestVersion: '1.1.0',
    online: true,
    updateAvailable: true, updateStatus: null,
  };

  it('renders the update button for an admin when an update is available', () => {
    useAuthMock.mockReturnValue({ isAdmin: true, can: vi.fn(() => true) });
    render(<NodeCard {...baseProps(onlineNode())} updateStatus={updateAvailableStatus} onUpdate={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Update/ })).toBeInTheDocument();
  });

  it('shows no Update available pill on an unreachable node', () => {
    render(<NodeCard {...baseProps(offlineNode())} updateStatus={{ ...updateAvailableStatus, online: false }} onUpdate={vi.fn()} />);
    expect(screen.getByText('Offline')).toBeInTheDocument();
    expect(screen.queryByText('Update available')).not.toBeInTheDocument();
  });

  it('shows no Pinned pill on an unreachable node', () => {
    render(
      <NodeCard
        {...baseProps(offlineNode())}
        updateStatus={{ ...updateAvailableStatus, online: false, updateBlocked: true, updateBlockedReason: 'Digest pin.' }}
        onUpdate={vi.fn()}
      />,
    );
    expect(screen.queryByText('Pinned')).not.toBeInTheDocument();
  });

  it('keeps the Skipped pill beside Offline on an unreachable node with a skipped version', () => {
    render(
      <NodeCard
        {...baseProps(offlineNode())}
        updateStatus={{ ...updateAvailableStatus, online: false, updateAvailable: false, skipActive: true, skippedVersion: '1.1.0' }}
        onUpdate={vi.fn()}
      />,
    );
    expect(screen.getByText('Offline')).toBeInTheDocument();
    const skipped = screen.getByText('Skipped').closest('div');
    expect(skipped).toHaveClass('bg-muted', 'text-muted-foreground', 'hover:bg-muted');
    expect(skipped).not.toHaveClass('bg-primary', 'hover:bg-primary/80');
    expect(screen.queryByText('Update available')).not.toBeInTheDocument();
  });

  it('keeps Update available on a reachable node', () => {
    render(<NodeCard {...baseProps(onlineNode())} updateStatus={updateAvailableStatus} onUpdate={vi.fn()} />);
    expect(screen.getByText('Update available')).toBeInTheDocument();
  });

  it('keeps the warning tone on the Update available pill instead of the primary hover', () => {
    render(<NodeCard {...baseProps(onlineNode())} updateStatus={updateAvailableStatus} onUpdate={vi.fn()} />);
    const pill = screen.getByText('Update available').closest('div');
    expect(pill).toHaveClass('bg-warning/15', 'text-warning', 'shadow', 'hover:bg-warning/15');
    expect(pill).not.toHaveClass('bg-primary', 'hover:bg-primary/80', 'shadow-none');
  });

  it('hides the update button and shows Pinned when updateBlocked', () => {
    useAuthMock.mockReturnValue({ isAdmin: true, can: vi.fn(() => true) });
    render(
      <NodeCard
        {...baseProps(onlineNode())}
        updateStatus={{ ...updateAvailableStatus, updateBlocked: true, updateBlockedReason: 'Digest pin.' }}
        onUpdate={vi.fn()}
      />,
    );
    const pinned = screen.getByText('Pinned').closest('div');
    expect(pinned).toHaveClass('bg-muted', 'text-muted-foreground', 'hover:bg-muted');
    expect(pinned).not.toHaveClass('bg-primary', 'hover:bg-primary/80');
    expect(screen.queryByRole('button', { name: /Update/ })).not.toBeInTheDocument();
  });

  it('shows the Integration image badge regardless of update availability', () => {
    render(
      <NodeCard
        {...baseProps(onlineNode())}
        updateStatus={{ ...updateAvailableStatus, updateAvailable: false, isDevImage: true, devBuildUpdateAvailable: false }}
      />,
    );
    expect(screen.getByText('Integration image')).toBeInTheDocument();
  });

  it('does not show the Integration image badge for a non-dev node', () => {
    render(<NodeCard {...baseProps(onlineNode())} updateStatus={updateAvailableStatus} onUpdate={vi.fn()} />);
    expect(screen.queryByText('Integration image')).not.toBeInTheDocument();
  });

  it('shows the dev-build update button for an admin when a dev build is available', async () => {
    const onUpdate = vi.fn();
    const user = userEvent.setup();
    render(
      <NodeCard
        {...baseProps(onlineNode())}
        updateStatus={{ ...updateAvailableStatus, updateAvailable: false, isDevImage: true, devBuildUpdateAvailable: true }}
        onUpdate={onUpdate}
      />,
    );
    const button = screen.getByRole('button', { name: /Update dev build/ });
    expect(button).toBeInTheDocument();
    expect(screen.getByText('Integration image')).toBeInTheDocument();
    await user.click(button);
    expect(onUpdate).toHaveBeenCalledWith(2);
  });

  it('hides the dev-build update button for a non-admin', () => {
    useAuthMock.mockReturnValue({ isAdmin: false, can: vi.fn(() => false) });
    render(
      <NodeCard
        {...baseProps(onlineNode())}
        updateStatus={{ ...updateAvailableStatus, updateAvailable: false, isDevImage: true, devBuildUpdateAvailable: true }}
        onUpdate={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: /Update dev build/ })).not.toBeInTheDocument();
    expect(screen.getByText('Integration image')).toBeInTheDocument();
  });

  it('hides the dev-build update button when no dev build is available', () => {
    render(
      <NodeCard
        {...baseProps(onlineNode())}
        updateStatus={{ ...updateAvailableStatus, updateAvailable: false, isDevImage: true, devBuildUpdateAvailable: false }}
        onUpdate={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: /Update dev build/ })).not.toBeInTheDocument();
  });

  it('never shows both update buttons for a well-formed dev row (mutual exclusion by construction)', () => {
    // The backend (fleet.ts) guarantees updateAvailable=false whenever isDevImage
    // is true, so the two buttons' gating conditions can never both be satisfied
    // for real data; the component intentionally adds no redundant isDevImage
    // check to the stable button. This fixture reflects what the backend can
    // actually send, not an artificial one.
    render(
      <NodeCard
        {...baseProps(onlineNode())}
        updateStatus={{ ...updateAvailableStatus, updateAvailable: false, isDevImage: true, devBuildUpdateAvailable: true }}
        onUpdate={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: /Update dev build/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Update to/ })).not.toBeInTheDocument();
  });

  it('pins a Proxy marker on a proxy remote node', () => {
    render(<NodeCard {...baseProps(onlineNode())} />);
    expect(screen.getByText('Proxy')).toBeInTheDocument();
    expect(screen.queryByText('Pilot')).not.toBeInTheDocument();
    expect(screen.queryByText('★ Local')).not.toBeInTheDocument();
  });

  it('pins a Pilot marker on a pilot agent node', () => {
    render(<NodeCard {...baseProps({ ...onlineNode(), mode: 'pilot_agent' })} />);
    expect(screen.getByText('Pilot')).toBeInTheDocument();
    expect(screen.queryByText('Proxy')).not.toBeInTheDocument();
  });

  it('prefers the registry connection mode over the fleet payload', () => {
    useNodesMock.mockReturnValue({
      nodes: [{ id: 2, name: 'Edge', type: 'remote', mode: 'proxy' }],
      hasCapability: vi.fn(() => false),
    });
    render(<NodeCard {...baseProps({ ...onlineNode(), mode: 'pilot_agent' })} />);
    expect(screen.getByText('Proxy')).toBeInTheDocument();
    expect(screen.queryByText('Pilot')).not.toBeInTheDocument();
  });

  it('uses the registry mode when the fleet payload carries none', () => {
    useNodesMock.mockReturnValue({
      nodes: [{ id: 2, name: 'Edge', type: 'remote', mode: 'pilot_agent' }],
      hasCapability: vi.fn(() => false),
    });
    render(<NodeCard {...baseProps(onlineNode())} />);
    expect(screen.getByText('Pilot')).toBeInTheDocument();
  });

  it('keeps the connection pin on an offline remote node', () => {
    render(<NodeCard {...baseProps({ ...offlineNode(), mode: 'pilot_agent' })} />);
    expect(screen.getByText('Offline')).toBeInTheDocument();
    expect(screen.getByText('Pilot')).toBeInTheDocument();
  });

  it('pins only the Local marker on the local node', () => {
    render(<NodeCard {...baseProps({ ...onlineNode(), type: 'local' })} />);
    expect(screen.getByText('★ Local')).toBeInTheDocument();
    expect(screen.queryByText('Proxy')).not.toBeInTheDocument();
    expect(screen.queryByText('Pilot')).not.toBeInTheDocument();
  });
});

describe('NodeCard host usage unknown', () => {
  function unknownNode(): FleetNode {
    return {
      ...onlineNode(),
      systemStats: {
        cpu: { usage: null, cores: 2 },
        memory: { total: 4 * 1024 ** 3, used: null, free: null, usagePercent: null },
        disk: { total: 100, used: 30, free: 70, usagePercent: '30.0' },
      },
    };
  }

  it('renders unknown CPU and memory as placeholders with the docs link', () => {
    const { container } = render(<NodeCard {...baseProps(unknownNode())} />);
    // Capacity is still shown; usage is not invented.
    expect(screen.getAllByText('--')).toHaveLength(2);
    expect(screen.getAllByText('Show usage…')).toHaveLength(2);
    // Only the disk bar is drawn: no threshold tone for an unknown dimension.
    expect(container.querySelectorAll('.h-1\\.5')).toHaveLength(1);
    expect(screen.queryByText('20.0%')).not.toBeInTheDocument();
    expect(screen.queryByText('40.0%')).not.toBeInTheDocument();
  });

  it('still reports the disk bar, which is measured locally', () => {
    render(<NodeCard {...baseProps(unknownNode())} />);
    expect(screen.getByText('30 B / 100 B')).toBeInTheDocument();
  });
});

describe('NodeCard button names in a list', () => {
  it('names each card\'s menu and update Dismiss with its node', () => {
    const failed = { updateStatus: 'failed' as const };
    render(
      <>
        {['Edge', 'Core'].map((name, i) => (
          <NodeCard
            key={name}
            {...baseProps({ ...onlineNode(), id: i + 2, name })}
            updateStatus={{ ...failed, nodeId: i + 2, name } as never}
            onDismissUpdate={vi.fn()}
          />
        ))}
      </>,
    );
    for (const name of ['Edge', 'Core']) {
      expect(screen.getByRole('button', { name: `Node actions: ${name}` })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: `Dismiss: ${name}` })).toBeInTheDocument();
    }
  });
});
