import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/lib/clipboard', () => ({ copyToClipboard: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../Terminal', () => ({ default: () => null }));
vi.mock('../../StructuredLogViewer', () => ({ default: () => null }));
vi.mock('../../ImageSourceMenu', () => ({
  ImageSourceMenu: ({ subject }: { subject?: string }) => <button type="button" aria-label={`Image source links: ${subject}`} />,
}));

import { ContainersHealth, type ContainersHealthProps } from '../editor-view-blocks';
import { copyToClipboard } from '@/lib/clipboard';
import type { ContainerInfo } from '../EditorView';
import type { Node } from '@/context/NodeContext';
import type { EffectiveServiceSpec } from '@/types/effectiveServices';
import type { StackServiceUpdateStatus } from '@/types/imageUpdates';
import { parseServiceUrlResponse, type ServiceUrlEntry } from '@/lib/serviceUrlResolve';

const LOCAL_NODE = { id: 1, type: 'local' } as Node;

function container(ports: { PrivatePort: number; PublicPort: number; Type?: string }[]): ContainerInfo {
  return {
    Id: 'abc123def456',
    Names: ['/web'],
    State: 'running',
    Status: 'Up 2 hours',
    Image: 'nginx',
    Ports: ports,
  } as unknown as ContainerInfo;
}

function renderHealth(c: ContainerInfo, activeNode: Node | null = LOCAL_NODE) {
  return render(
    <ContainersHealth
      safeContainers={[c]}
      containerStats={{}}
      containerStatsError={null}
      isAdmin
      canDeploy
      activeNode={activeNode}
      openLogViewer={vi.fn()}
      openBashModal={vi.fn()}
      serviceAction={vi.fn()}
    />,
  );
}

describe('ContainersHealth published port link', () => {
  beforeEach(() => {
    vi.mocked(copyToClipboard).mockClear();
  });

  it('renders the port mapping as a real anchor with safe new-tab attributes', () => {
    renderHealth(container([{ PrivatePort: 80, PublicPort: 8080 }]));
    const link = screen.getByRole('link', { name: /8080/ });
    expect(link).toHaveAttribute('href', 'http://localhost:8080');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('gives the name a floor so the action icons wrap instead of crushing the port link', () => {
    renderHealth(container([{ PrivatePort: 80, PublicPort: 8080 }]));
    const identity = screen.getByText('web').closest('[class*="min-w-[12rem]"]');
    expect(identity).toBeTruthy();
    expect(identity?.parentElement?.className).toContain('flex-wrap');
    expect(identity?.parentElement?.className).not.toContain('max-md:flex-wrap');
    expect(identity?.className).toContain('max-md:basis-full');
    expect(identity?.className).toContain('max-md:min-w-0');
    expect(identity?.contains(screen.getByRole('link', { name: /8080/ }))).toBe(true);
  });

  it('uses https when the container port is 443', () => {
    renderHealth(container([{ PrivatePort: 443, PublicPort: 8443 }]));
    expect(screen.getByRole('link', { name: /8443/ })).toHaveAttribute('href', 'https://localhost:8443');
  });

  it('appends the known service path for a recognised app, keyed by the container port', () => {
    renderHealth(container([{ PrivatePort: 32400, PublicPort: 12345 }]));
    expect(screen.getByRole('link', { name: /12345/ })).toHaveAttribute('href', 'http://localhost:12345/web');
  });

  it('copies the service URL from the row', async () => {
    renderHealth(container([{ PrivatePort: 80, PublicPort: 8080 }]));
    fireEvent.click(screen.getByRole('button', { name: /^Copy service URL/ }));
    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith('http://localhost:8080'));
  });

  it('does not render a link for a UDP-only published port', () => {
    renderHealth(container([{ PrivatePort: 53, PublicPort: 5353, Type: 'udp' }]));
    expect(screen.queryByRole('link', { name: /5353/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Copy service URL/ })).toBeNull();
  });

  it('shows the port as plain text (no link) for a remote node with no reachable host', () => {
    renderHealth(container([{ PrivatePort: 80, PublicPort: 8080 }]), { id: 2, type: 'remote', api_url: '' } as Node);
    expect(screen.queryByRole('link', { name: /8080/ })).toBeNull();
    expect(screen.getByText(/8080 → 80\/tcp/)).toBeInTheDocument();
  });
});

describe('density toggle and summary strip', () => {
  function makeContainer(overrides: Partial<ContainerInfo> = {}): ContainerInfo {
    return {
      Id: overrides.Id || 'abc',
      Names: overrides.Names || ['/app'],
      State: overrides.State || 'running',
      Status: overrides.Status || 'Up 1 hour',
      Image: overrides.Image || 'nginx',
      ...overrides,
    } as unknown as ContainerInfo;
  }

  function renderMany(
    containers: ContainerInfo[],
    containerStats: ContainersHealthProps['containerStats'] = {},
  ) {
    return render(
      <ContainersHealth
        safeContainers={containers}
        containerStats={containerStats}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
      />,
    );
  }

  it('does not render summary strip or density toggle for a single container', () => {
    renderMany([makeContainer()]);
    expect(screen.queryByText(/container/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Compact view' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Detailed view' })).toBeNull();
  });

  it('renders summary counts for multiple containers', () => {
    renderMany([
      makeContainer({ Id: 'a', State: 'running' }),
      makeContainer({ Id: 'b', State: 'running' }),
      makeContainer({ Id: 'c', State: 'paused' }),
    ]);
    expect(screen.getByText(/3 containers/i)).toBeInTheDocument();
    expect(screen.getByText(/2 up/i)).toBeInTheDocument();
    expect(screen.getByText(/1 paused/i)).toBeInTheDocument();
  });

  it('shows unhealthy count in summary', () => {
    renderMany([
      makeContainer({ Id: 'a', State: 'running', healthStatus: 'healthy' }),
      makeContainer({ Id: 'b', State: 'running', healthStatus: 'unhealthy' }),
    ]);
    expect(screen.getByText(/1 unhealthy/i)).toBeInTheDocument();
  });

  it('renders density toggle buttons for multiple containers', () => {
    renderMany([makeContainer({ Id: 'a' }), makeContainer({ Id: 'b' })]);
    expect(screen.getByRole('button', { name: 'Compact view' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Detailed view' })).toBeInTheDocument();
  });

  it('compact mode is the default', () => {
    renderMany([makeContainer({ Id: 'a' }), makeContainer({ Id: 'b' })]);
    const compact = screen.getByRole('button', { name: 'Compact view' });
    expect(compact).toHaveAttribute('aria-pressed', 'true');
  });

  it('hides sparkline grids in compact mode', () => {
    renderMany([makeContainer({ Id: 'a' }), makeContainer({ Id: 'b' })]);
    // Sparklines hidden by default (compact is the default)
    expect(screen.queryByText('cpu')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Detailed view' }));
    // Sparklines visible after switching to detailed
    expect(screen.getAllByText('cpu')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Compact view' }));
    // Sparkline labels hidden again in compact mode
    expect(screen.queryByText('cpu')).toBeNull();
  });

  it('shows sparkline grids again when switching back to detailed', () => {
    renderMany([makeContainer({ Id: 'a' }), makeContainer({ Id: 'b' })]);
    fireEvent.click(screen.getByRole('button', { name: 'Compact view' }));
    expect(screen.queryByText('cpu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Detailed view' }));
    expect(screen.getAllByText('cpu')).toHaveLength(2);
  });

  it('gives NET I/O more column share and keeps the value on one line', () => {
    renderMany([makeContainer({ Id: 'abc123def456' })], {
      abc123def456: {
        cpu: '0.12%',
        ram: '12.3 MB',
        net: '132 B/s ↓ / 168 B/s ↑',
        history: { cpu: [], mem: [], netIn: [], netOut: [] },
      },
    });

    const netValue = screen.getByText('132 B/s ↓ / 168 B/s ↑');
    expect(netValue).toHaveClass('truncate');
    expect(netValue).toHaveAttribute('title', '132 B/s ↓ / 168 B/s ↑');
    const metricsGrid = netValue.closest('.grid');
    expect(metricsGrid?.className).toContain('0.85fr');
    expect(metricsGrid?.className).toContain('1.3fr');
  });

  it('keeps header row actions visible in compact mode', () => {
    renderMany([
      makeContainer({ Id: 'a', State: 'running', Service: 'web' }),
      makeContainer({ Id: 'b', State: 'running' }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Compact view' }));
    // View logs button still present
    expect(screen.getAllByRole('button', { name: /^View logs/ })).toHaveLength(2);
  });

  it('renders empty state for zero containers without summary strip', () => {
    renderMany([]);
    expect(screen.getByText(/no containers running/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Compact view' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Detailed view' })).toBeNull();
  });

  it('resets density to detailed on remount (key change)', () => {
    const { unmount } = render(
      <ContainersHealth
        safeContainers={[makeContainer({ Id: 'a' }), makeContainer({ Id: 'b' })]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
      />,
    );
    // Switch to detailed
    fireEvent.click(screen.getByRole('button', { name: 'Detailed view' }));
    expect(screen.getAllByText('cpu')).toHaveLength(2);

    // Simulate navigating to a single-container stack (new key)
    unmount();
    render(
      <ContainersHealth
        safeContainers={[makeContainer({ Id: 'x' })]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
      />,
    );
    // Density reset; single container shows sparklines
    expect(screen.getByText('cpu')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Compact view' })).toBeNull();
  });
});

describe('declared-service headers (multi-service only)', () => {
  function makeContainer(overrides: Partial<ContainerInfo> = {}): ContainerInfo {
    return {
      Id: overrides.Id || 'abc',
      Names: overrides.Names || ['/app'],
      State: overrides.State || 'running',
      Status: overrides.Status || 'Up 1 hour',
      Image: overrides.Image || 'nginx',
      ...overrides,
    } as unknown as ContainerInfo;
  }

  function spec(overrides: Partial<EffectiveServiceSpec> = {}): EffectiveServiceSpec {
    return {
      name: 'web',
      declaredImage: 'nginx:latest',
      hasBuild: false,
      expectedReplicas: 1,
      dependsOn: [],
      hasHealthcheck: false,
      ...overrides,
    };
  }

  function status(overrides: Partial<StackServiceUpdateStatus> = {}): StackServiceUpdateStatus {
    return {
      service: 'web',
      image: 'nginx:latest',
      hasUpdate: false,
      checkStatus: 'ok',
      lastError: null,
      ...overrides,
    };
  }

  it('renders no declared-service header for a single effective service (unchanged single-service UX)', () => {
    render(
      <ContainersHealth
        safeContainers={[makeContainer({ Service: 'web' })]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        effectiveServices={[spec()]}
      />,
    );
    // No grouped "X/Y running" service header; the flat per-container card
    // layout (with its own pre-existing "Service actions" menu) is unchanged.
    expect(screen.queryByText(/running$/)).toBeNull();
    expect(screen.getByLabelText(/^Service actions/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^View logs/ })).toBeInTheDocument();
  });

  it('flattens single-container multi-service rows without a declared-service header', () => {
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({ Id: 'w1', Names: ['/web'], Service: 'web', State: 'running' }),
          makeContainer({ Id: 'd1', Names: ['/db'], Service: 'db', State: 'running' }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        effectiveServices={[spec({ name: 'web' }), spec({ name: 'db', declaredImage: 'postgres:16' })]}
      />,
    );
    expect(screen.queryByText(/running$/)).toBeNull();
    expect(screen.getByText('web')).toBeInTheDocument();
    expect(screen.getByText('db')).toBeInTheDocument();
    // Flattened rows restore the per-container Service actions kebab.
    expect(screen.getAllByLabelText(/^Service actions/)).toHaveLength(2);
    expect(screen.getAllByLabelText(/^Open bash shell/)).toHaveLength(2);
    // Registry services without a confirmed update hide the Update button.
    expect(screen.queryByRole('button', { name: /^Update$/ })).toBeNull();
  });

  it('hides Update for registry services without a confirmed pending update', () => {
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({ Id: 'w1', Names: ['/web'], Service: 'web' }),
          makeContainer({ Id: 'd1', Names: ['/db'], Service: 'db' }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        effectiveServices={[spec({ name: 'web' }), spec({ name: 'db', declaredImage: 'postgres:16' })]}
        serviceUpdateStatuses={[
          status({ service: 'web', hasUpdate: false }),
          status({ service: 'db', hasUpdate: false }),
        ]}
      />,
    );
    expect(screen.queryByRole('button', { name: /^Update$/ })).toBeNull();
    expect(screen.queryByText('Update', { selector: 'span' })).toBeNull();
  });

  it('shows the Update badge and button on the flattened container card', () => {
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({ Id: 'w1', Names: ['/web'], Service: 'web' }),
          makeContainer({ Id: 'd1', Names: ['/db'], Service: 'db' }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        // db is not update-eligible (no image, no build) so it renders no
        // Update button/badge at all, keeping the "web" button unambiguous.
        effectiveServices={[spec({ name: 'web' }), spec({ name: 'db', declaredImage: null })]}
        serviceUpdateStatuses={[status({ service: 'web', hasUpdate: true })]}
      />,
    );
    expect(screen.getByText('Update', { selector: 'span' })).toBeInTheDocument();
    const updateBtn = screen.getByRole('button', { name: /^Update$/ });
    expect(updateBtn).toBeInTheDocument();
    const imageSource = screen.getAllByLabelText(/^Image source links/)[0];
    // Update sits left of ImageSourceMenu in the action row.
    expect(
      updateBtn.compareDocumentPosition(imageSource) & globalThis.Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('uses Rebuild wording with no badge for a build-backed service without a detected update', () => {
    const onRequestServiceUpdate = vi.fn();
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({ Id: 'w1', Names: ['/web'], Service: 'web' }),
          makeContainer({ Id: 'd1', Names: ['/db'], Service: 'db' }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        effectiveServices={[spec({ name: 'web', hasBuild: true, declaredImage: null }), spec({ name: 'db' })]}
        onRequestServiceUpdate={onRequestServiceUpdate}
      />,
    );
    expect(screen.queryByText('Update', { selector: 'span' })).toBeNull();
    const rebuildBtn = screen.getByRole('button', { name: /^Rebuild$/ });
    expect(rebuildBtn).toBeInTheDocument();
    fireEvent.click(rebuildBtn);
    expect(onRequestServiceUpdate).toHaveBeenCalledWith('web', 'rebuild');
  });

  it('keeps Start/Stop/Restart on the multi-replica service header menu', async () => {
    const user = userEvent.setup();
    const serviceAction = vi.fn();
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({ Id: 'w1', Names: ['/web-1'], Service: 'web', State: 'running' }),
          makeContainer({ Id: 'w2', Names: ['/web-2'], Service: 'web', State: 'running' }),
          makeContainer({ Id: 'd1', Names: ['/db'], Service: 'db', State: 'running' }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={serviceAction}
        effectiveServices={[
          spec({ name: 'web', expectedReplicas: 2 }),
          spec({ name: 'db' }),
        ]}
      />,
    );
    // web keeps a header (2 containers); db is flattened (1 container).
    expect(screen.getByText(/2\/2 running/i)).toBeInTheDocument();
    // Only the web header kebab + the flattened db card kebab.
    expect(screen.getAllByLabelText(/^Service actions/)).toHaveLength(2);
    await user.click(screen.getAllByLabelText(/^Service actions/)[0]);
    await user.click(await screen.findByRole('menuitem', { name: 'Restart service' }));
    expect(serviceAction).toHaveBeenCalledWith('restart', 'web');
  });

  it('offers Restart and Stop, not Start, for a flattened service that is only restarting', async () => {
    const user = userEvent.setup();
    const serviceAction = vi.fn();
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({
            Id: 'loop1',
            Names: ['/looper'],
            Service: 'looper',
            State: 'restarting',
            Status: 'Restarting (1) 5 seconds ago',
          }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={serviceAction}
        effectiveServices={[spec({ name: 'looper' })]}
      />,
    );

    await user.click(screen.getByLabelText(/^Service actions/));
    expect(screen.queryByRole('menuitem', { name: 'Start service' })).toBeNull();
    await user.click(await screen.findByRole('menuitem', { name: 'Stop service' }));
    expect(serviceAction).toHaveBeenCalledWith('stop', 'looper');
  });

  it('offers Stop on a multi-replica header whose replicas are all restarting', async () => {
    const user = userEvent.setup();
    const serviceAction = vi.fn();
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({ Id: 'w1', Names: ['/web-1'], Service: 'web', State: 'restarting', Status: 'Restarting (1) 5 seconds ago' }),
          makeContainer({ Id: 'w2', Names: ['/web-2'], Service: 'web', State: 'restarting', Status: 'Restarting (1) 5 seconds ago' }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={serviceAction}
        effectiveServices={[spec({ name: 'web', expectedReplicas: 2 })]}
      />,
    );

    // The declared-service header owns the menu; nested replica cards hide it.
    await user.click(screen.getAllByLabelText(/^Service actions/)[0]);
    expect(screen.getByRole('menuitem', { name: 'Restart service' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Start service' })).toBeNull();
  });

  it('hides every service lifecycle menu from a user without stack:deploy', () => {
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({ Id: 'w1', Names: ['/web-1'], Service: 'web', State: 'running' }),
          makeContainer({ Id: 'w2', Names: ['/web-2'], Service: 'web', State: 'restarting', Status: 'Restarting (1) 5 seconds ago' }),
          makeContainer({ Id: 'd1', Names: ['/db'], Service: 'db', State: 'running' }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy={false}
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        // web keeps a grouped header (2 replicas); db is flattened; cache has
        // no container at all, so all three shared placements are covered.
        effectiveServices={[
          spec({ name: 'web', expectedReplicas: 2 }),
          spec({ name: 'db' }),
          spec({ name: 'cache', declaredImage: null }),
        ]}
      />,
    );

    expect(screen.getByText(/1\/2 running/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Service actions/)).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /service$/ })).toBeNull();
  });

  it('hides the flat per-container lifecycle menu from a user without stack:deploy', () => {
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({
            Id: 'loop1',
            Names: ['/looper'],
            Service: 'looper',
            State: 'restarting',
            Status: 'Restarting (1) 5 seconds ago',
          }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy={false}
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        effectiveServices={[spec({ name: 'looper' })]}
      />,
    );

    // The newly exposed restarting controls must not reach a read-only user.
    expect(screen.queryByLabelText(/^Service actions/)).toBeNull();
  });

  it('retains multi-replica header Update without leaking onto nested children', () => {
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({ Id: 'w1', Names: ['/web-1'], Service: 'web', State: 'running' }),
          makeContainer({ Id: 'w2', Names: ['/web-2'], Service: 'web', State: 'running' }),
          makeContainer({ Id: 'd1', Names: ['/db'], Service: 'db', State: 'running' }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        effectiveServices={[
          spec({ name: 'web', expectedReplicas: 2 }),
          spec({ name: 'db', declaredImage: null }),
        ]}
        serviceUpdateStatuses={[status({ service: 'web', hasUpdate: true })]}
      />,
    );
    expect(screen.getByText(/2\/2 running/i)).toBeInTheDocument();
    // One Update badge + one Update button on the web header only (db ineligible).
    expect(screen.getAllByText('Update', { selector: 'span' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /^Update$/ })).toHaveLength(1);
    // Nested web children hide the Service actions kebab (header owns it).
    // web header kebab + db flattened kebab = 2.
    expect(screen.getAllByLabelText(/^Service actions/)).toHaveLength(2);
    expect(screen.getAllByLabelText(/^Open bash shell/)).toHaveLength(3);
  });

  it('renders a compact Update row for a declared service with zero containers', () => {
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({ Id: 'd1', Names: ['/db'], Service: 'db', State: 'running' }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        // db is flattened but not update-eligible so only the empty web row
        // owns the Update button under test.
        effectiveServices={[spec({ name: 'web' }), spec({ name: 'db', declaredImage: null })]}
        serviceUpdateStatuses={[status({ service: 'web', hasUpdate: true })]}
      />,
    );
    expect(screen.queryByText(/No containers running for this service/i)).toBeNull();
    expect(screen.queryByText(/running$/)).toBeNull();
    expect(screen.getByText('web')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Update$/ })).toBeInTheDocument();
    // Compact empty row + flattened db card each have a Service actions kebab.
    expect(screen.getAllByLabelText(/^Service actions/)).toHaveLength(2);
  });

  it('still surfaces summary strip and density toggle on multi-service stacks', () => {
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({ Id: 'w1', Service: 'web', State: 'running' }),
          makeContainer({ Id: 'd1', Service: 'db', State: 'running' }),
          makeContainer({ Id: 'd2', Service: 'db', State: 'paused' }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        effectiveServices={[spec({ name: 'web' }), spec({ name: 'db' })]}
      />,
    );
    expect(screen.getByText(/3 containers/i)).toBeInTheDocument();
    expect(screen.getByText(/2 up/i)).toBeInTheDocument();
    expect(screen.getByText(/1 paused/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Compact view' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Detailed view' })).toBeInTheDocument();
  });

  it('toggles detailed sparklines on the multi-service path', () => {
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({ Id: 'w1', Service: 'web', State: 'running' }),
          makeContainer({ Id: 'd1', Service: 'db', State: 'running' }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        effectiveServices={[spec({ name: 'web' }), spec({ name: 'db' })]}
      />,
    );
    expect(screen.queryByText('cpu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Detailed view' }));
    expect(screen.getAllByText('cpu')).toHaveLength(2);
  });

  it('surfaces expand control on multi-service stacks when wired', () => {
    const onToggle = vi.fn();
    render(
      <ContainersHealth
        safeContainers={[
          makeContainer({ Id: 'w1', Service: 'web', State: 'running' }),
          makeContainer({ Id: 'd1', Service: 'db', State: 'running' }),
        ]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        effectiveServices={[spec({ name: 'web' }), spec({ name: 'db' })]}
        containersExpanded={false}
        onToggleContainersExpand={onToggle}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Expand containers' }));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

describe('containers load states', () => {
  it('does not show empty copy while loading', () => {
    render(
      <ContainersHealth
        safeContainers={[]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        containersLoadStatus="loading"
      />,
    );
    expect(screen.queryByText(/No containers running for this stack/i)).toBeNull();
    expect(screen.queryByText(/No containers running for this service/i)).toBeNull();
  });

  it('shows confirmed empty only after success', () => {
    render(
      <ContainersHealth
        safeContainers={[]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        containersLoadStatus="success"
      />,
    );
    expect(screen.getByText(/No containers running for this stack/i)).toBeInTheDocument();
  });

  it('shows error and invokes retry once', async () => {
    const onRetry = vi.fn();
    const user = userEvent.setup();
    render(
      <ContainersHealth
        safeContainers={[]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        containersLoadStatus="error"
        containersLoadError="Could not load containers."
        onRetryContainersLoad={onRetry}
      />,
    );
    expect(screen.queryByText(/No containers running for this stack/i)).toBeNull();
    await user.click(screen.getByRole('button', { name: /retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows Monitor when Service is set and calls onOpenServiceMonitor', async () => {
    const onOpenServiceMonitor = vi.fn();
    const user = userEvent.setup();
    const c = { ...container([{ PrivatePort: 80, PublicPort: 8080 }]), Service: 'web' } as ContainerInfo;
    render(
      <ContainersHealth
        safeContainers={[c]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        onOpenServiceMonitor={onOpenServiceMonitor}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Monitor web' }));
    expect(onOpenServiceMonitor).toHaveBeenCalledWith('web');
  });

  it('hides Monitor when the container has no Service label', () => {
    render(
      <ContainersHealth
        safeContainers={[container([{ PrivatePort: 80, PublicPort: 8080 }])]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        onOpenServiceMonitor={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: /Monitor / })).toBeNull();
  });
});

describe('ContainersHealth inspect image icon', () => {
  function inspectable(overrides: Partial<ContainerInfo> = {}): ContainerInfo {
    return {
      ...container([{ PrivatePort: 80, PublicPort: 8080 }]),
      ImageID: 'sha256:abc123',
      Image: 'nginx:latest',
      Service: 'web',
      ...overrides,
    };
  }

  function renderInspect(containers: ContainerInfo[], props: Partial<ContainersHealthProps> = {}) {
    return render(
      <ContainersHealth
        safeContainers={containers}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        onInspectImage={vi.fn()}
        {...props}
      />,
    );
  }

  it('places Inspect image between View logs and Monitor', () => {
    renderInspect([inspectable()], { onOpenServiceMonitor: vi.fn() });
    const logs = screen.getByRole('button', { name: /^View logs/ });
    const inspect = screen.getByRole('button', { name: /^Inspect image/ });
    const monitor = screen.getByRole('button', { name: 'Monitor web' });
    expect(
      logs.compareDocumentPosition(inspect) & globalThis.Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      inspect.compareDocumentPosition(monitor) & globalThis.Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('calls onInspectImage with ImageID and Image', async () => {
    const onInspectImage = vi.fn();
    const user = userEvent.setup();
    renderInspect([inspectable()], { onInspectImage });
    await user.click(screen.getByRole('button', { name: /^Inspect image/ }));
    expect(onInspectImage).toHaveBeenCalledWith('sha256:abc123', 'nginx:latest');
  });

  it('hides Inspect image when onInspectImage is omitted', () => {
    renderInspect([inspectable()], { onInspectImage: undefined });
    expect(screen.queryByRole('button', { name: /^Inspect image/ })).toBeNull();
  });

  it('disables Inspect image when ImageID is missing', () => {
    renderInspect([inspectable({ ImageID: undefined })]);
    expect(screen.getByRole('button', { name: /^Inspect image/ })).toBeDisabled();
  });

  it('keeps Inspect image enabled for a stopped container', async () => {
    const onInspectImage = vi.fn();
    const user = userEvent.setup();
    renderInspect([inspectable({ State: 'exited', Status: 'Exited (0)' })], { onInspectImage });
    const button = screen.getByRole('button', { name: /^Inspect image/ });
    expect(button).toBeEnabled();
    await user.click(button);
    expect(onInspectImage).toHaveBeenCalledWith('sha256:abc123', 'nginx:latest');
  });

  it('keeps Inspect image visible in compact mode', () => {
    renderInspect([
      inspectable({ Id: 'a', Names: ['/web'] }),
      inspectable({ Id: 'b', Names: ['/db'], Service: 'db', ImageID: 'sha256:def' }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Compact view' }));
    expect(screen.getAllByRole('button', { name: /^Inspect image/ })).toHaveLength(2);
  });
});

describe('ContainersHealth Docker health status labels', () => {
  const OLD_PHRASES = ['healthcheck passing', 'healthcheck failing', 'healthcheck starting'] as const;
  const HEALTH_TOKENS = ['healthy', 'unhealthy', 'starting'] as const;

  function metaLine(): HTMLElement {
    const parent = screen.getByText('up 2 hours').parentElement;
    if (!parent) throw new Error('expected meta line parent');
    return parent;
  }

  function metaSpanTexts(meta: HTMLElement = metaLine()): Array<string | null> {
    return Array.from(meta.querySelectorAll('span')).map((el) => el.textContent);
  }

  function renderWithHealth(healthStatus?: ContainerInfo['healthStatus']) {
    const base = container([{ PrivatePort: 80, PublicPort: 8080 }]);
    return renderHealth(
      healthStatus === undefined ? base : ({ ...base, healthStatus } as ContainerInfo),
    );
  }

  function expectNoLegacyPhrases(meta: HTMLElement) {
    for (const phrase of OLD_PHRASES) {
      expect(meta.textContent).not.toContain(phrase);
    }
  }

  it.each(HEALTH_TOKENS)('renders exact meta-line token for healthStatus %s', (token) => {
    renderWithHealth(token);
    const meta = metaLine();
    const labels = metaSpanTexts(meta);
    expect(labels[0]).toBe('up 2 hours');
    expect(labels).toContain(token);
    expect(labels.filter((t) => t === token)).toHaveLength(1);
    expectNoLegacyPhrases(meta);
    expect(screen.getByRole('link', { name: /8080/ })).toBeInTheDocument();
  });

  it.each([
    ['none', 'none'],
    ['omitted', undefined],
  ] as const)('omits a health token when healthStatus is %s', (_case, healthStatus) => {
    renderWithHealth(healthStatus);
    const meta = metaLine();
    const labels = metaSpanTexts(meta);
    expect(labels).toContain('up 2 hours');
    for (const token of HEALTH_TOKENS) {
      expect(labels).not.toContain(token);
    }
    expect(labels.filter((t) => t === '·')).toHaveLength(1);
    expectNoLegacyPhrases(meta);
    expect(screen.getByRole('link', { name: /8080/ })).toBeInTheDocument();
  });
});

describe('live-refresh stale chip', () => {
  it('shows stale chip with Retry when syncStale and cards are visible', () => {
    const onRetrySync = vi.fn();
    render(
      <ContainersHealth
        safeContainers={[{
          Id: 'a',
          Names: ['/web'],
          State: 'running',
          Status: 'Up 1 hour',
          healthStatus: 'healthy',
        }]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        containersLoadStatus="success"
        syncStale
        onRetrySync={onRetrySync}
      />,
    );
    expect(screen.getByText(/Container state may be stale/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(onRetrySync).toHaveBeenCalledTimes(1);
  });

  it('suppresses stale chip when containersLoadStatus is error', () => {
    render(
      <ContainersHealth
        safeContainers={[]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        containersLoadStatus="error"
        containersLoadError="Could not load containers."
        onRetryContainersLoad={vi.fn()}
        syncStale
        onRetrySync={vi.fn()}
      />,
    );
    expect(screen.queryByText(/Container state may be stale/i)).toBeNull();
    expect(screen.getByText(/Could not load containers/i)).toBeInTheDocument();
  });
});

describe('io.sencho.* labels on the container list', () => {
  function svc(name: string, overrides: Partial<EffectiveServiceSpec> = {}): EffectiveServiceSpec {
    return { name, declaredImage: `${name}:latest`, hasBuild: false, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false, ...overrides };
  }

  function box(name: string, overrides: Partial<ContainerInfo> = {}): ContainerInfo {
    return {
      Id: `id-${name}`, Names: [`/${name}-1`], Service: name, State: 'running', Status: 'Up 1 hour', Image: name, ...overrides,
    } as unknown as ContainerInfo;
  }

  /** An answer from a current node; `resolution` undefined models one that predates the contract. */
  function entryFor(resolution: unknown, serviceUrls: Record<string, string> = {}, proxyRoutes?: Record<string, unknown>): ServiceUrlEntry {
    return parseServiceUrlResponse(1, 'demo', true, {
      renderable: true, services: [], ports: {}, volumes: {}, networks: [], restart: null,
      serviceUrls, serviceUrlEdit: {}, serviceUrlClear: {},
      ...(resolution === undefined ? {} : { senchoLabels: resolution }),
      ...(proxyRoutes === undefined ? {} : { proxyRoutes }),
    });
  }

  const resolution = {
    renderable: true,
    services: {
      web: { links: [{ name: null, url: 'https://app.example.com' }, { name: 'docs', url: 'https://docs.example.com' }], order: 20, hidden: false },
      api: { links: [], order: 10, hidden: false },
      redis: { links: [], order: null, hidden: true },
    },
    entries: [{ service: 'api', key: 'io.sencho.hidden', state: 'invalid', reason: 'Use true or false.' }],
  };

  function renderStack(
    entry: ServiceUrlEntry | null,
    containers: ContainerInfo[],
    services: EffectiveServiceSpec[],
    extra: Partial<ContainersHealthProps> = {},
  ) {
    return render(
      <ContainersHealth
        safeContainers={containers}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        effectiveServices={services}
        serviceUrlEntry={entry}
        {...extra}
      />,
    );
  }

  const stack = () => [box('web'), box('api'), box('redis')];
  const specs = () => [svc('api'), svc('redis'), svc('web')];
  const hiddenOnly = (containers: ContainerInfo[], services = specs()) =>
    renderStack(entryFor(resolution), [box('web'), box('api'), ...containers], services);

  it('lists services in the node order and collapses hidden helpers into one row', () => {
    renderStack(entryFor(resolution), stack(), specs());
    const names = screen.getAllByText(/^(api|web|redis)-1$/).map(el => el.textContent);
    expect(names).toEqual(['api-1', 'web-1']);
    expect(screen.getByTestId('hidden-services-row')).toHaveTextContent('1 hidden helper service');
    expect(screen.queryByText('redis-1')).toBeNull();
    // The summary still counts every container, hidden or not.
    expect(screen.getByText('3 containers')).toBeInTheDocument();
  });

  describe('rename of the retired link label', () => {
    const retiredResolution = {
      renderable: true,
      services: { web: { links: [], order: null, hidden: false }, api: { links: [], order: null, hidden: false } },
      entries: [
        { service: 'web', key: 'sencho.service.url', state: 'unsupported', reason: 'Rename or remove this label.' },
        { service: 'api', key: 'sencho.service.url', state: 'unsupported', reason: 'Rename or remove this label.' },
      ],
    };
    const containers = () => [box('web'), box('api')];
    const services = () => [svc('api'), svc('web')];
    const renderRename = (extra: Partial<ContainersHealthProps>) =>
      renderStack(entryFor(retiredResolution), containers(), services(), extra);

    it('offers the rename on a service in the open file to an editor, and passes the service name', async () => {
      const user = userEvent.setup();
      const onRename = vi.fn();
      renderRename({ canEditServiceUrl: true, sourceServices: ['web'], onRenameRetiredUrl: onRename });
      const buttons = screen.getAllByRole('button', { name: 'Rename to io.sencho.url' });
      expect(buttons).toHaveLength(1);
      await user.click(buttons[0]);
      expect(onRename).toHaveBeenCalledWith('web');
    });

    it.each([
      ['a viewer without edit rights', { canEditServiceUrl: false, sourceServices: ['web', 'api'] }],
      ['a service defined only in another file', { canEditServiceUrl: true, sourceServices: ['other'] }],
      ['a file whose services are not known', { canEditServiceUrl: true, sourceServices: null }],
    ])('shows the flag but no rename for %s', (_name, extra) => {
      renderRename({ ...extra, onRenameRetiredUrl: vi.fn() });
      expect(screen.getAllByTestId('service-sencho-ignored')).toHaveLength(2);
      expect(screen.queryByRole('button', { name: 'Rename to io.sencho.url' })).toBeNull();
    });

    it('shows the flag but no rename when no handler is passed, as on the phone layout', () => {
      renderRename({ canEditServiceUrl: true, sourceServices: ['web', 'api'] });
      expect(screen.getAllByTestId('service-sencho-ignored')).toHaveLength(2);
      expect(screen.queryByRole('button', { name: 'Rename to io.sencho.url' })).toBeNull();
    });
  });

  it('reveals hidden services in place and collapses them again', async () => {
    const user = userEvent.setup();
    renderStack(entryFor(resolution), stack(), specs());
    await user.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getByText('redis-1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'Hide' }));
    expect(screen.queryByText('redis-1')).toBeNull();
  });

  describe('hidden helper health', () => {
    it.each([
      ['stopped with a failure', { State: 'exited', Status: 'Exited (1) 2 minutes ago' }],
      ['killed with SIGKILL while the stack runs', { State: 'exited', Status: 'Exited (137) 2 minutes ago' }],
      ['terminated with SIGTERM while the stack runs', { State: 'exited', Status: 'Exited (143) 2 minutes ago' }],
      ['stopped without a recorded exit code', { State: 'exited', Status: '' }],
      ['unhealthy', { healthStatus: 'unhealthy' as const }],
      ['restarting', { State: 'restarting', Status: 'Restarting (1) 5 seconds ago' }],
      ['dead', { State: 'dead', Status: '' }],
      ['created but never started', { State: 'created', Status: 'Created' }],
    ])('flags a hidden helper that is %s', (_label, over) => {
      hiddenOnly([box('redis', over)]);
      expect(screen.getByTestId('hidden-services-attention')).toHaveTextContent('1 needs attention');
    });

    it('does not flag a one-shot helper that finished cleanly, a running one, a helper with no declared replicas, or a stopped stack', () => {
      hiddenOnly([box('redis', { State: 'exited', Status: 'Exited (0) 3 hours ago' })]);
      expect(screen.queryByTestId('hidden-services-attention')).toBeNull();
      cleanup();
      hiddenOnly([box('redis')]);
      expect(screen.queryByTestId('hidden-services-attention')).toBeNull();
      cleanup();
      hiddenOnly([], [svc('api'), svc('redis', { expectedReplicas: 0 }), svc('web')]);
      expect(screen.queryByTestId('hidden-services-attention')).toBeNull();
      cleanup();
      // Every container is down, so the stack is stopped: a missing helper is not news.
      renderStack(entryFor(resolution), [box('web', { State: 'exited', Status: 'Exited (0)' }), box('api', { State: 'exited', Status: 'Exited (0)' })], specs());
      expect(screen.queryByTestId('hidden-services-attention')).toBeNull();
    });

    it('flags a hidden helper that has no container while the rest of the stack runs', () => {
      hiddenOnly([]);
      expect(screen.getByTestId('hidden-services-row')).toBeInTheDocument();
      expect(screen.getByTestId('hidden-services-attention')).toHaveTextContent('1 needs attention');
    });

    it('stays quiet for every hidden helper when the whole stack was stopped', () => {
      for (const status of ['Exited (137) 2 minutes ago', 'Exited (143) 2 minutes ago', 'Exited (1) 2 minutes ago']) {
        renderStack(entryFor(resolution), [
          box('web', { State: 'exited', Status: 'Exited (0)' }),
          box('api', { State: 'exited', Status: 'Exited (0)' }),
          box('redis', { State: 'exited', Status: status }),
        ], specs());
        expect(screen.queryByTestId('hidden-services-attention')).toBeNull();
        cleanup();
      }
      // A stopped stack also keeps quiet about a replica that is no longer there.
      renderStack(entryFor(resolution), [
        box('web', { State: 'exited', Status: 'Exited (0)' }),
        box('api', { State: 'exited', Status: 'Exited (0)' }),
      ], [svc('api'), svc('redis', { expectedReplicas: 2 }), svc('web')]);
      expect(screen.queryByTestId('hidden-services-attention')).toBeNull();
    });

    it('still flags an unhealthy or crash-looping helper while the rest of the stack is stopped', () => {
      renderStack(entryFor(resolution), [
        box('web', { State: 'exited', Status: 'Exited (0)' }),
        box('api', { State: 'exited', Status: 'Exited (0)' }),
        box('redis', { State: 'restarting', Status: 'Restarting (1) 5 seconds ago' }),
      ], specs());
      expect(screen.getByTestId('hidden-services-attention')).toHaveTextContent('1 needs attention');
      cleanup();
      renderStack(entryFor(resolution), [
        box('web', { State: 'exited', Status: 'Exited (0)' }),
        box('api', { State: 'exited', Status: 'Exited (0)' }),
        box('redis', { healthStatus: 'unhealthy' as const }),
      ], specs());
      expect(screen.getByTestId('hidden-services-attention')).toHaveTextContent('1 needs attention');
    });

    it('flags a replicated helper when only some replicas exist or one of them is unhealthy', () => {
      const two = [svc('api'), svc('redis', { expectedReplicas: 2 }), svc('web')];
      hiddenOnly([box('redis')], two);
      expect(screen.getByTestId('hidden-services-attention')).toBeInTheDocument();
      cleanup();
      hiddenOnly([box('redis'), box('redis', { Id: 'id-redis-2', Names: ['/redis-2'], healthStatus: 'unhealthy' })], two);
      expect(screen.getByTestId('hidden-services-attention')).toBeInTheDocument();
      cleanup();
      hiddenOnly([box('redis'), box('redis', { Id: 'id-redis-2', Names: ['/redis-2'] })], two);
      expect(screen.queryByTestId('hidden-services-attention')).toBeNull();
    });

    it('renders no hidden-helper row until the container list has loaded', () => {
      const failed = [box('web'), box('api'), box('redis', { State: 'exited', Status: 'Exited (1) 2 minutes ago' })];
      renderStack(entryFor(resolution), failed, specs(), { containersLoadStatus: 'loading' });
      expect(screen.queryByTestId('hidden-services-row')).toBeNull();
      cleanup();
      renderStack(entryFor(resolution), failed, specs(), { containersLoadStatus: 'success' });
      expect(screen.getByTestId('hidden-services-attention')).toBeInTheDocument();
    });

    it('counts every helper that needs attention, not only the first', () => {
      const resolutionTwo = { ...resolution, services: { ...resolution.services, api: { links: [], order: 10, hidden: true } } };
      renderStack(entryFor(resolutionTwo), [
        box('web'),
        box('api', { State: 'exited', Status: 'Exited (2)' }),
        box('redis', { healthStatus: 'unhealthy' }),
      ], specs());
      expect(screen.getByTestId('hidden-services-attention')).toHaveTextContent('2 need attention');
    });
  });

  it('never hides every service', () => {
    const allHidden = {
      ...resolution,
      services: {
        web: { links: [], order: null, hidden: true },
        api: { links: [], order: null, hidden: true },
        redis: { links: [], order: null, hidden: true },
      },
    };
    renderStack(entryFor(allHidden), stack(), specs());
    expect(screen.queryByTestId('hidden-services-row')).toBeNull();
    expect(screen.getByText('redis-1')).toBeInTheDocument();
  });

  it('shows named links and an application link for a service that publishes no port', () => {
    renderStack(entryFor(resolution), stack(), specs());
    const row = screen.getAllByTestId('service-sencho-links')[0];
    expect(row).toBeTruthy();
    const docs = screen.getByRole('link', { name: 'docs' });
    expect(docs).toHaveAttribute('href', 'https://docs.example.com');
    expect(docs).toHaveAttribute('target', '_blank');
    expect(docs).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByRole('link', { name: 'app.example.com' })).toHaveAttribute('href', 'https://app.example.com');
  });

  describe('application link and the published port', () => {
    const published = () => box('web', { Ports: [{ PrivatePort: 80, PublicPort: 8080 }] } as Partial<ContainerInfo>);
    const servicePorts = { web: [{ host: '8080', proto: 'tcp', published: true }] };
    const entryWithPorts = (urls: Record<string, string>) => {
      const entry = entryFor(resolution, urls);
      return { ...entry, ports: servicePorts };
    };

    it('does not repeat the application link when the published port already opens it', () => {
      renderStack(entryWithPorts({ web: 'https://app.example.com' }), [published(), box('api'), box('redis')], specs());
      // The port link is the configured address, so exactly one link opens it.
      expect(screen.getAllByRole('link').filter(a => a.getAttribute('href') === 'https://app.example.com')).toHaveLength(1);
      expect(screen.getByRole('link', { name: 'docs' })).toBeInTheDocument();
    });

    it('still shows the application link when the port link opens a different address', () => {
      renderStack(entryWithPorts({}), [published(), box('api'), box('redis')], specs());
      expect(screen.getByRole('link', { name: 'app.example.com' })).toHaveAttribute('href', 'https://app.example.com');
    });
  });

  describe('reverse-proxy links', () => {
    const routes = (over: Record<string, unknown> = {}) => ({
      web: [{ provider: 'traefik', name: 'web', urls: ['https://proxy.example.com'], wildcards: [], unreadHosts: false, ...over }],
    });

    it('shows a proxy route link on the container card', () => {
      renderStack(entryFor(resolution, {}, routes()), stack(), specs());
      const link = screen.getByRole('link', { name: 'proxy.example.com' });
      expect(link).toHaveAttribute('href', 'https://proxy.example.com');
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      expect(link).toHaveAttribute('title', 'Traefik route web: https://proxy.example.com');
    });

    it('shows it on the zero-container row and once on a multi-replica header', () => {
      renderStack(entryFor(resolution, {}, routes()), [box('api'), box('redis')], [svc('api'), svc('redis'), svc('web', { expectedReplicas: 2 })]);
      expect(screen.getByRole('link', { name: 'proxy.example.com' })).toBeInTheDocument();
      cleanup();
      renderStack(
        entryFor(resolution, {}, routes()),
        [box('web', { Id: 'id-web-1', Names: ['/web-1'] }), box('web', { Id: 'id-web-2', Names: ['/web-2'] }), box('api'), box('redis')],
        [svc('api'), svc('redis'), svc('web', { expectedReplicas: 2 })],
      );
      expect(screen.getAllByRole('link', { name: 'proxy.example.com' })).toHaveLength(1);
    });

    it('does not repeat the application origin, whether or not the port link shows it', () => {
      const sameOrigin = routes({ urls: ['https://app.example.com'] });
      renderStack(entryFor(resolution, {}, sameOrigin), stack(), specs());
      expect(screen.getAllByRole('link').filter(a => a.getAttribute('href') === 'https://app.example.com')).toHaveLength(1);
      cleanup();
      const published = box('web', { Ports: [{ PrivatePort: 80, PublicPort: 8080 }] } as Partial<ContainerInfo>);
      const entry = { ...entryFor(resolution, { web: 'https://app.example.com' }, sameOrigin), ports: { web: [{ host: '8080', proto: 'tcp', published: true }] } };
      renderStack(entry, [published, box('api'), box('redis')], specs());
      expect(screen.getAllByRole('link').filter(a => a.getAttribute('href') === 'https://app.example.com')).toHaveLength(1);
      // The published-port link still opens the configured address, unchanged.
      expect(screen.getByRole('link', { name: /8080/ })).toHaveAttribute('href', 'https://app.example.com');
    });

    it('renders nothing when the entry has no proxy routes', () => {
      renderStack(entryFor(resolution), stack(), specs());
      expect(screen.queryByTestId('service-proxy-link')).toBeNull();
    });
  });

  describe('replicated services', () => {
    const twoReplicas = () => [
      box('web', { Id: 'id-web-1', Names: ['/web-1'] }),
      box('web', { Id: 'id-web-2', Names: ['/web-2'] }),
      box('api'),
      box('redis'),
    ];
    const replicaSpecs = () => [svc('api'), svc('redis'), svc('web', { expectedReplicas: 2 })];
    const ignoredResolution = {
      ...resolution,
      entries: [{ service: 'web', key: 'io.sencho.order', state: 'invalid', reason: 'Use a whole number such as 10.' }],
    };

    it('shows a service\'s links and ignored count once on its header, not on every replica', () => {
      renderStack(entryFor(ignoredResolution), twoReplicas(), replicaSpecs());
      expect(screen.getAllByRole('link', { name: 'docs' })).toHaveLength(1);
      expect(screen.getAllByTestId('service-sencho-ignored')).toHaveLength(1);
    });

    it('shows the links of a service that has no container, with its ignored count', () => {
      renderStack(entryFor(ignoredResolution), [box('api'), box('redis')], replicaSpecs());
      expect(screen.getByRole('link', { name: 'docs' })).toHaveAttribute('href', 'https://docs.example.com');
      expect(screen.getByRole('link', { name: 'app.example.com' })).toBeInTheDocument();
      expect(screen.getByTestId('service-sencho-ignored')).toHaveTextContent('1 Sencho label ignored');
    });

    it('shows a flat single-service stack\'s links once even with several replicas', () => {
      renderStack(entryFor(ignoredResolution), twoReplicas().slice(0, 2), [svc('web', { expectedReplicas: 2 })]);
      expect(screen.getAllByRole('link', { name: 'docs' })).toHaveLength(1);
    });
  });

  it('reports ignored labels quietly with the reason on hover', () => {
    renderStack(entryFor(resolution), stack(), specs());
    const note = screen.getByTestId('service-sencho-ignored');
    expect(note).toHaveTextContent('1 Sencho label ignored');
    expect(note).toHaveAttribute('title', 'io.sencho.hidden: Use true or false.');
  });

  it('counts a link this version refuses to show as ignored instead of showing Active with no link', () => {
    const unsafe = {
      ...resolution,
      services: { ...resolution.services, api: { links: [{ name: 'admin', url: 'javascript:alert(1)' }], order: 10, hidden: false } },
      entries: [],
    };
    renderStack(entryFor(unsafe), stack(), specs());
    expect(screen.getByTestId('service-sencho-ignored')).toHaveTextContent('1 Sencho label ignored');
    expect(screen.queryByRole('link', { name: 'admin' })).toBeNull();
  });

  it('applies nothing from a node that reports no resolution, and the generated order stays', () => {
    renderStack(entryFor(undefined), stack(), specs());
    expect(screen.queryByTestId('hidden-services-row')).toBeNull();
    expect(screen.queryByTestId('service-sencho-links')).toBeNull();
    expect(screen.getAllByText(/^(api|web|redis)-1$/).map(el => el.textContent)).toEqual(['api-1', 'redis-1', 'web-1']);
  });

  it('applies nothing while the model is unrenderable', () => {
    const entry: ServiceUrlEntry = { ...entryFor(resolution), renderable: false };
    renderStack(entry, stack(), specs());
    expect(screen.queryByTestId('hidden-services-row')).toBeNull();
    expect(screen.queryByTestId('service-sencho-links')).toBeNull();
  });

  it('keeps the previous order and hidden set while a refresh is in flight or failed', () => {
    const refreshed: ServiceUrlEntry = { ...entryFor(resolution), refreshFailed: true };
    renderStack(refreshed, stack(), specs());
    expect(screen.getAllByText(/^(api|web|redis)-1$/).map(el => el.textContent)).toEqual(['api-1', 'web-1']);
    expect(screen.getByTestId('hidden-services-row')).toBeInTheDocument();
  });
});

describe('stats failure warning', () => {
  const reading = {
    cpu: '0.00%',
    ram: '70.00 MB',
    net: '0 B/s ↓ / 0 B/s ↑',
    history: { cpu: [0], mem: [70], netIn: [0], netOut: [0] },
  };
  const alpha = { Id: 'alpha-id', Names: ['/alpha'], State: 'running', Status: 'Up 1 hour', Image: 'busybox' } as unknown as ContainerInfo;
  const beta = { Id: 'beta-id', Names: ['/beta'], State: 'running', Status: 'Up 1 hour', Image: 'busybox' } as unknown as ContainerInfo;

  function renderFailing(
    failures: ContainersHealthProps['containerStatsFailures'],
    containers: ContainerInfo[] = [alpha, beta],
  ) {
    return render(
      <ContainersHealth
        safeContainers={containers}
        containerStats={{ 'alpha-id': reading, 'beta-id': reading }}
        containerStatsError="Container stats unavailable. The node is reachable but reported that a container's stats stream failed or ended."
        containerStatsFailures={failures}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
      />,
    );
  }

  it('names the failed container in the chip tooltip and not the healthy one', async () => {
    const user = userEvent.setup();
    renderFailing(new Map([['alpha-id', 'stream']]));

    await user.hover(screen.getByText('Stats unavailable', { selector: 'span.font-mono.uppercase.tracking-wider' }));

    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('Affected: alpha.');
    expect(tooltip).not.toHaveTextContent('beta');
    expect(tooltip).toHaveTextContent(/node is reachable/);
  });

  it('marks only the failed container card, in compact view too', () => {
    renderFailing(new Map([['alpha-id', 'stream']]));

    const marks = screen.getAllByTestId('container-stats-failed');
    expect(marks).toHaveLength(1);
    expect(marks[0].closest('[class*="rounded-lg"]')).toHaveTextContent('alpha');
    expect(marks[0].closest('[class*="rounded-lg"]')).not.toHaveTextContent('beta');
  });

  it('shows the failed card\'s last reading as stale and leaves the healthy card live', () => {
    renderFailing(new Map([['alpha-id', 'stream']]));
    fireEvent.click(screen.getByRole('button', { name: 'Detailed view' }));

    const stale = document.querySelectorAll('[data-stale="true"]');
    expect(stale).toHaveLength(3);
    expect(document.querySelectorAll('[data-stale-spark="true"]')).toHaveLength(3);
    expect(stale[1]).toHaveAttribute('title', 'Last reading, stats unavailable: 70.00 MB');
    const live = screen.getAllByTitle('70.00 MB');
    expect(live).toHaveLength(1);
    expect(live[0]).not.toHaveAttribute('data-stale');
  });

  it('marks every failed container when several fail, each with its own cause', () => {
    renderFailing(new Map([['alpha-id', 'stream'], ['beta-id', 'transport']]));

    const marks = screen.getAllByTestId('container-stats-failed');
    expect(marks).toHaveLength(2);
    expect(marks[0]).toHaveAttribute('title', expect.stringMatching(/node reported/));
    expect(marks[1]).toHaveAttribute('title', expect.stringMatching(/may be unreachable/));
  });

  it('marks a failed single-container service card, as the multi-service layout renders it', () => {
    render(
      <ContainersHealth
        safeContainers={[{ ...alpha, Service: 'alpha' } as ContainerInfo, { ...beta, Service: 'beta' } as ContainerInfo]}
        containerStats={{ 'alpha-id': reading, 'beta-id': reading }}
        containerStatsError="Container stats unavailable."
        containerStatsFailures={new Map([['beta-id', 'stream']])}
        effectiveServices={[
          { name: 'alpha', expectedReplicas: 1, hasBuild: false } as unknown as EffectiveServiceSpec,
          { name: 'beta', expectedReplicas: 1, hasBuild: false } as unknown as EffectiveServiceSpec,
        ]}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
      />,
    );

    const marks = screen.getAllByTestId('container-stats-failed');
    expect(marks).toHaveLength(1);
    expect(marks[0].closest('[class*="rounded-lg"]')).toHaveTextContent('beta');
  });

  it('marks only the failed replica card of a multi-replica service', () => {
    render(
      <ContainersHealth
        safeContainers={[
          { ...alpha, Id: 'web-1-id', Names: ['/web-1'], Service: 'web' } as ContainerInfo,
          { ...alpha, Id: 'web-2-id', Names: ['/web-2'], Service: 'web' } as ContainerInfo,
        ]}
        containerStats={{ 'web-1-id': reading, 'web-2-id': reading }}
        containerStatsError="Container stats unavailable."
        containerStatsFailures={new Map([['web-2-id', 'stream']])}
        effectiveServices={[{ name: 'web', expectedReplicas: 2, hasBuild: false } as unknown as EffectiveServiceSpec]}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
      />,
    );

    const marks = screen.getAllByTestId('container-stats-failed');
    expect(marks).toHaveLength(1);
    expect(marks[0].closest('[class*="rounded-lg"]')).toHaveTextContent('web-2');
    expect(marks[0].closest('[class*="rounded-lg"]')).not.toHaveTextContent('web-1');
  });

  it('marks no card and names nobody when nothing is failing', () => {
    renderFailing(new Map(), [alpha, beta]);
    expect(screen.queryAllByTestId('container-stats-failed')).toHaveLength(0);
  });

  it('does not mark a container that is not running', () => {
    renderFailing(new Map([['alpha-id', 'stream']]), [{ ...alpha, State: 'exited' } as ContainerInfo, beta]);
    expect(screen.queryAllByTestId('container-stats-failed')).toHaveLength(0);
  });

  it('does not name a container that is not running in the chip tooltip', async () => {
    const user = userEvent.setup();
    renderFailing(new Map([['alpha-id', 'stream'], ['beta-id', 'stream']]), [{ ...alpha, State: 'exited' } as ContainerInfo, beta]);

    await user.hover(screen.getByText('Stats unavailable', { selector: 'span.font-mono.uppercase.tracking-wider' }));

    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('Affected: beta.');
    expect(tooltip).not.toHaveTextContent('alpha');
  });
});

describe('ContainersHealth icon button names', () => {
  const card = (service: string, name: string, port: number): ContainerInfo => ({
    Id: `id-${name}`,
    Names: [`/${name}`],
    Service: service,
    State: 'running',
    Status: 'Up 2 hours',
    Image: 'nginx',
    ImageID: `sha256:${name}`,
    Ports: [{ PrivatePort: 80, PublicPort: port }],
  } as unknown as ContainerInfo);

  const iconButtonNames = () => screen.getAllByRole('button')
    .filter(button => button.textContent === '')
    .map(button => button.getAttribute('aria-label'));

  function renderCards(sourceServices: string[]) {
    render(
      <ContainersHealth
        safeContainers={[card('web', 'shop-web-1', 8081), card('web', 'shop-web-2', 8082), card('db', 'shop-db-1', 8083), card('cache', 'shop-cache-1', 8084)]}
        containerStats={{}}
        containerStatsError={null}
        isAdmin
        canDeploy
        activeNode={LOCAL_NODE}
        openLogViewer={vi.fn()}
        openBashModal={vi.fn()}
        serviceAction={vi.fn()}
        onInspectImage={vi.fn()}
        onOpenServiceMonitor={vi.fn()}
        effectiveServices={['web', 'db', 'cache'].map(name => ({ name, expectedReplicas: name === 'web' ? 2 : 1, declaredImage: 'nginx', hasBuild: false } as EffectiveServiceSpec))}
        serviceUrlEntry={parseServiceUrlResponse(1, 'shop', true, {
          renderable: true, services: [], ports: {}, volumes: {}, networks: [], restart: null,
          serviceUrls: {}, serviceUrlEdit: {}, serviceUrlClear: {}, senchoLabels: { renderable: true, services: {}, entries: [] },
        })}
        canEditServiceUrl
        sourceServices={sourceServices}
        onEditServiceUrl={vi.fn()}
      />,
    );
  }

  it('gives every icon button its own name, by service and by container for replicas', () => {
    renderCards(['web', 'db', 'cache']);
    const names = iconButtonNames();
    expect(new Set(names).size).toBe(names.length);
    for (const action of ['Copy service URL', 'Edit service URL', 'Image source links', 'View logs', 'Inspect image', 'Open bash shell']) {
      expect(names).toEqual(expect.arrayContaining([`${action}: db`, `${action}: cache`, `${action}: shop-web-1`, `${action}: shop-web-2`]));
    }
    // The replica header owns web's menu; single-card services carry their own.
    expect(names).toEqual(expect.arrayContaining(['Service actions: web', 'Service actions: db', 'Service actions: cache']));
    expect(names).toEqual(expect.arrayContaining(['Monitor web: shop-web-1', 'Monitor web: shop-web-2', 'Monitor db', 'Monitor cache']));
  });

  it('names a disabled URL pencil with its card too', () => {
    renderCards([]);
    const names = iconButtonNames();
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain('This service is not in the open compose file: db');
  });
});
