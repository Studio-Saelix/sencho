/**
 * Mobile Fleet has no update capability at all before this change (it only
 * polled /fleet/overview). These tests confirm it now shows the persistent
 * "Integration image" marker for any role, exposes the dev-build update
 * action only to admins as a sibling of the card's own <button> (never
 * nested inside it), and routes through the same shared confirm dialog and
 * update trigger desktop uses (no parallel API implementation).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { FleetNode, NodeUpdateStatus } from '@/components/FleetView/types';

const apiFetchMock = vi.fn();
const useAuthMock = vi.fn();
const useNodesMock = vi.fn();
const experimentalState = vi.hoisted(() => ({ experimental: true, experimentalReady: true }));

vi.mock('@/lib/api', () => ({ apiFetch: (...args: unknown[]) => apiFetchMock(...args) }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => useAuthMock() }));
vi.mock('@/context/NodeContext', () => ({ useNodes: () => useNodesMock() }));
vi.mock('@/hooks/useExperimental', () => ({ useExperimental: () => experimentalState }));
vi.mock('@/lib/nodesApi', () => ({ cordonNode: vi.fn(), uncordonNode: vi.fn() }));
vi.mock('@/components/ui/toast-store', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import { MobileFleet } from '../MobileFleet';

function okJson(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function makeNode(overrides: Partial<FleetNode> = {}): FleetNode {
  return {
    id: 1, name: 'Local', type: 'local', status: 'online',
    stats: { active: 1, managed: 1, unmanaged: 0, exited: 0, total: 1 },
    systemStats: { cpu: { usage: '10.0', cores: 4 }, memory: { total: 100, used: 20, free: 80, usagePercent: '20.0' }, disk: { total: 100, used: 10, free: 90, usagePercent: '10.0' } },
    stacks: ['web'], cordoned: false, cordoned_at: null, cordoned_reason: null,
    ...overrides,
  } as FleetNode;
}

function makeUpdateStatus(overrides: Partial<NodeUpdateStatus> = {}): NodeUpdateStatus {
  return {
    nodeId: 1, name: 'Local', type: 'local', version: '1.0.0', latestVersion: '1.1.0',
    online: true,
    updateAvailable: false, updateStatus: null,
    ...overrides,
  };
}

function setupFetch(nodes: FleetNode[], statuses: NodeUpdateStatus[]) {
  apiFetchMock.mockImplementation(async (url: string) => {
    if (url === '/fleet/overview') return okJson(nodes);
    if (url === '/fleet/update-status') return okJson({ nodes: statuses });
    if (url.startsWith('/fleet/nodes/')) return okJson({ message: 'ok' });
    return okJson({});
  });
}

beforeEach(() => {
  apiFetchMock.mockReset();
  useAuthMock.mockReturnValue({ isAdmin: true, can: vi.fn(() => true) });
  useNodesMock.mockReturnValue({ nodes: [], activeNode: null, hasCapability: vi.fn(() => false) });
  experimentalState.experimental = true;
  experimentalState.experimentalReady = true;
});
afterEach(() => vi.clearAllMocks());

describe('MobileFleet dev-build capability', () => {
  it('shows the Integration image marker for a viewer (non-admin)', async () => {
    useAuthMock.mockReturnValue({ isAdmin: false, can: vi.fn(() => false) });
    setupFetch([makeNode()], [makeUpdateStatus({ isDevImage: true, devBuildUpdateAvailable: false })]);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    expect(await screen.findByText(/integration/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Update dev build/i })).not.toBeInTheDocument();
  });

  it('does not show the marker for a non-dev node', async () => {
    setupFetch([makeNode()], [makeUpdateStatus({ isDevImage: false })]);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    await screen.findByText('Local');
    expect(screen.queryByText(/integration/i)).not.toBeInTheDocument();
  });

  it('shows the dev-build update action as a sibling of the card, not nested inside its button, for an admin', async () => {
    setupFetch([makeNode()], [makeUpdateStatus({ isDevImage: true, devBuildUpdateAvailable: true })]);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    const updateButton = await screen.findByRole('button', { name: /Update dev build/i });
    const cardButton = screen.getByRole('button', { name: /Local/i });
    expect(updateButton).not.toBe(cardButton);
    // A <button> cannot legally contain another <button>; assert the update
    // action is not a DOM descendant of the card's own button.
    expect(cardButton.contains(updateButton)).toBe(false);
  });

  it('hides the dev-build update action for a non-admin while keeping the marker', async () => {
    useAuthMock.mockReturnValue({ isAdmin: false, can: vi.fn(() => false) });
    setupFetch([makeNode()], [makeUpdateStatus({ isDevImage: true, devBuildUpdateAvailable: true })]);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    await screen.findByText(/integration/i);
    expect(screen.queryByRole('button', { name: /Update dev build/i })).not.toBeInTheDocument();
  });

  it('hides the dev-build update action when no build is available', async () => {
    setupFetch([makeNode()], [makeUpdateStatus({ isDevImage: true, devBuildUpdateAvailable: false })]);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    await screen.findByText(/integration/i);
    expect(screen.queryByRole('button', { name: /Update dev build/i })).not.toBeInTheDocument();
  });

  it('hides the dev-build update action while an update is already in flight', async () => {
    setupFetch([makeNode()], [makeUpdateStatus({ isDevImage: true, devBuildUpdateAvailable: true, updateStatus: 'updating' })]);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    await screen.findByText(/integration/i);
    expect(screen.queryByRole('button', { name: /Update dev build/i })).not.toBeInTheDocument();
  });

  it('hides the dev-build update action for an offline node', async () => {
    setupFetch([makeNode({ status: 'offline' })], [makeUpdateStatus({ isDevImage: true, devBuildUpdateAvailable: true })]);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    await screen.findByText(/integration/i);
    expect(screen.queryByRole('button', { name: /Update dev build/i })).not.toBeInTheDocument();
  });

  it('tapping the update action opens the shared confirm dialog with dev copy', async () => {
    setupFetch([makeNode()], [makeUpdateStatus({ isDevImage: true, devBuildUpdateAvailable: true })]);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    const updateButton = await screen.findByRole('button', { name: /Update dev build/i });
    fireEvent.click(updateButton);

    expect(await screen.findByText('LOCAL · DEV UPDATE')).toBeInTheDocument();
    expect(screen.getByText(/image reference is not rewritten/i)).toBeInTheDocument();
  });

  it('confirming the dialog triggers the update with targetVersion omitted and shows the reconnect overlay', async () => {
    setupFetch([makeNode()], [makeUpdateStatus({ isDevImage: true, devBuildUpdateAvailable: true, latestVersion: '9.9.9' })]);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(
      new Response(JSON.stringify({ startedAt: 1000 }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )));

    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /Update dev build/i }));
    await screen.findByText('LOCAL · DEV UPDATE');

    apiFetchMock.mockClear();
    apiFetchMock.mockImplementation(async () => okJson({ message: 'ok' }));
    fireEvent.click(screen.getByRole('button', { name: /Update & restart/i }));

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        '/fleet/nodes/1/update',
        expect.objectContaining({ method: 'POST', localOnly: true }),
      );
    });
    const call = apiFetchMock.mock.calls.find(([url]) => url === '/fleet/nodes/1/update');
    expect(call![1]).not.toHaveProperty('body');
    expect(await screen.findByText(/restarting/i)).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});

describe('MobileFleet node identity', () => {
  const edge = (overrides: Partial<FleetNode> = {}) =>
    makeNode({ id: 2, name: 'Edge', type: 'remote', ...overrides });

  it('pins Local, Proxy and Pilot with the same labels as the desktop card', async () => {
    setupFetch(
      [makeNode(), edge({ mode: 'proxy' }), edge({ id: 3, name: 'Tunnel', mode: 'pilot_agent' })],
      [],
    );
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    expect(await screen.findByText('★ Local')).toBeInTheDocument();
    expect(screen.getByText('Proxy')).toBeInTheDocument();
    expect(screen.getByText('Pilot')).toBeInTheDocument();
  });

  it('shows no state word on a healthy node and no separate you-are-here chip', async () => {
    setupFetch([makeNode(), edge()], []);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    await screen.findByText('★ Local');
    expect(screen.queryByText(/^online$/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/you are here/i)).not.toBeInTheDocument();
  });

  it('prefers the registry connection mode over the fleet payload', async () => {
    useNodesMock.mockReturnValue({
      nodes: [{ id: 2, name: 'Edge', type: 'remote', mode: 'proxy' }],
      activeNode: null,
      hasCapability: vi.fn(() => false),
    });
    setupFetch([edge({ mode: 'pilot_agent' })], []);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    expect(await screen.findByText('Proxy')).toBeInTheDocument();
    expect(screen.queryByText('Pilot')).not.toBeInTheDocument();
  });

  it('makes the phone trust chip an interactive sibling that opens the same administration sheet', async () => {
    const proxy = edge({ id: 2, name: 'Edge', mode: 'proxy' });
    useNodesMock.mockReturnValue({
      nodes: [proxy],
      activeNode: null,
      nodeMeta: new Map([[2, {
        version: '0.98.7',
        capabilities: ['operator-sessions-v1', 'operator-assertion-v1'],
        fetchedAt: Date.now(),
      }]]),
      refreshNodeMeta: vi.fn(),
      hasCapability: vi.fn(() => false),
    });
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/fleet/overview') return okJson([proxy]);
      if (url === '/fleet/update-status') return okJson({ nodes: [] });
      if (url === '/nodes/2/operator-identity') {
        return okJson({
          bound: 'installation-1', boundAt: 1, pending: null, pendingAt: null,
          reportedKeyIds: [], reportedAt: null,
          activeKid: 'hk_0123456789abcdef0123456789abcdef',
          activeFingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          retiredKids: [], retiredKeys: [], state: 'unpinned',
        });
      }
      return okJson({});
    });
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    await screen.findByTestId('operator-trust-indicator');
    await waitFor(() => expect(screen.getByTestId('operator-trust-indicator')).toHaveAttribute('data-state', 'pinned'));
    const chip = screen.getByTestId('operator-trust-indicator');
    expect(chip.tagName).toBe('BUTTON');
    const cardButton = screen.getByRole('button', { name: /Edge/ });
    expect(cardButton.contains(chip)).toBe(false);

    fireEvent.click(chip);
    expect(await screen.findByText('Remote administration')).toBeInTheDocument();
  });

  it('shows the retired key status beside the trust chip of a Pilot that cannot enforce one, and opens the panel', async () => {
    const pilot = edge({ id: 2, name: 'Edge', mode: 'pilot_agent', pilot_last_seen: 100 });
    useNodesMock.mockReturnValue({
      nodes: [pilot], activeNode: null, nodeMeta: new Map(), refreshNodeMeta: vi.fn(), hasCapability: vi.fn(() => false),
    });
    const kid = 'hk_0123456789abcdef0123456789abcdef';
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/fleet/overview') return okJson([pilot]);
      if (url === '/fleet/update-status') return okJson({ nodes: [] });
      if (url === '/nodes/2/operator-identity') {
        return okJson({
          bound: 'installation-1', boundAt: 1, pending: null, pendingAt: null,
          reportedKeyIds: [kid], reportedAt: 1, activeKid: kid, activeFingerprint: 'SHA256:AAAA',
          retiredKids: [kid], retiredKeys: [{ kid, state: 'cannot_enforce' }], state: 'pinned',
        });
      }
      return okJson({});
    });
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    const status = await screen.findByTestId('retirement-unenforced-chip');
    expect(screen.getByTestId('mobile-trust-chip')).toContainElement(status);
    fireEvent.click(status);
    expect(await screen.findByText('Remote administration')).toBeInTheDocument();
  });

  it('shows the readiness badge for a bootstrapped node that has not passed its check', async () => {
    useNodesMock.mockReturnValue({
      nodes: [{
        id: 2, name: 'Edge', type: 'remote', mode: 'pilot_agent',
        readiness: { state: 'not_ready', checkedAt: 1, operationId: 'op-1', operationState: 'enrolled' },
      }],
      activeNode: null,
      hasCapability: vi.fn(() => false),
    });
    setupFetch([edge({ mode: 'pilot_agent' })], []);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    const badge = await screen.findByTestId('node-readiness-badge');
    expect(badge).toHaveTextContent('Unverified');
    expect(badge).toHaveAttribute('data-state', 'not_ready');
  });

  it('shows the badge only on the node that has not passed, not on a ready node or one with no readiness', async () => {
    useNodesMock.mockReturnValue({
      nodes: [
        { id: 1, name: 'Local', type: 'local', readiness: null },
        {
          id: 2, name: 'Edge', type: 'remote', mode: 'pilot_agent',
          readiness: { state: 'ready', checkedAt: 1, operationId: 'op-1', operationState: 'enrolled' },
        },
        {
          id: 3, name: 'Fresh', type: 'remote', mode: 'pilot_agent',
          readiness: { state: 'verifying', checkedAt: null, operationId: 'op-2', operationState: 'enrolled' },
        },
      ],
      activeNode: null,
      hasCapability: vi.fn(() => false),
    });
    setupFetch([makeNode(), edge({ mode: 'pilot_agent' }), makeNode({ id: 3, name: 'Fresh', type: 'remote', mode: 'pilot_agent' })], []);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    const badges = await screen.findAllByTestId('node-readiness-badge');
    expect(badges).toHaveLength(1);
    expect(badges[0]).toHaveTextContent('Verifying');
    expect(screen.getByRole('button', { name: /Fresh/ })).toContainElement(badges[0]);
  });

  it('says offline and cordoned together for an offline cordoned node, keeping its pin', async () => {
    setupFetch([edge({ mode: 'pilot_agent', status: 'offline', cordoned: true })], []);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    expect(await screen.findByText('offline · cordoned')).toHaveClass('text-destructive');
    expect(screen.getByText('Pilot')).toBeInTheDocument();
  });

  it('names the connection, not local or remote, in the node detail meta line', async () => {
    // The detail screen mounts NodeDetailsSheet, which reads nodeMeta from the node context.
    useNodesMock.mockReturnValue({ nodes: [], activeNode: null, nodeMeta: new Map(), hasCapability: vi.fn(() => false) });
    setupFetch([edge({ mode: 'pilot_agent' })], []);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: /Edge/ }));
    expect(await screen.findByText(/^pilot · 1 stacks/)).toBeInTheDocument();
  });

  it('prefers the registry connection mode in the node detail meta line', async () => {
    useNodesMock.mockReturnValue({
      nodes: [{ id: 2, name: 'Edge', type: 'remote', mode: 'proxy' }],
      activeNode: null,
      nodeMeta: new Map(),
      hasCapability: vi.fn(() => false),
    });
    setupFetch([edge({ mode: 'pilot_agent' })], []);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: /Edge/ }));
    expect(await screen.findByText(/^proxy · 1 stacks/)).toBeInTheDocument();
  });

  it('marks an online node over the threshold critical, and a cordoned healthy node cordoned', async () => {
    const hot = { cpu: { usage: '97.0', cores: 4 } };
    setupFetch(
      [
        makeNode({ systemStats: { ...makeNode().systemStats!, ...hot } }),
        edge({ mode: 'proxy', cordoned: true }),
      ],
      [],
    );
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    expect(await screen.findByText('critical')).toHaveClass('text-warning');
    expect(screen.getByText('cordoned')).toHaveClass('text-warning');
    expect(screen.queryByText(/offline/)).not.toBeInTheDocument();
    // Only the cordoned node is online and not critical, so only its dot announces Online.
    expect(screen.getAllByRole('img', { name: 'Online' })).toHaveLength(1);
  });

  it('gives a healthy node dot an accessible status, since it carries no state word', async () => {
    setupFetch([edge({ mode: 'proxy' })], []);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    expect(await screen.findByRole('img', { name: 'Online' })).toBeInTheDocument();
  });

  it('gives no accessible online status to an offline node', async () => {
    setupFetch([edge({ mode: 'proxy', status: 'offline' })], []);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    await screen.findByText('offline');
    expect(screen.queryByRole('img', { name: 'Online' })).not.toBeInTheDocument();
  });
});

describe('MobileFleet crowded node row', () => {
  const hot = { cpu: { usage: '97.0', cores: 4 } };

  // The row wraps its metadata instead of shrinking a name that would
  // otherwise fit, whatever adds width: the pin, an exception word, the active
  // or integration chip, or a name that already fills the card. jsdom has no
  // layout, so the contract is
  // asserted on the classes that decide it: the dot and the name share one
  // non-wrapping unit, and the name shrinks (min-w-0, truncate) only when that
  // unit alone is wider than the row, so it can never push the dot off the
  // line. The qualifier block is the only part that wraps.
  const cases: Array<{
    label: string;
    name: string;
    pin: string;
    node: Partial<FleetNode>;
    active?: boolean;
    devImage?: boolean;
  }> = [
    {
      label: 'the Local pin',
      name: 'sencho-test-01',
      pin: '★ Local',
      node: { type: 'local' },
    },
    {
      label: 'the Proxy pin',
      name: 'sencho-test-01',
      pin: 'Proxy',
      node: { type: 'remote', mode: 'proxy' },
    },
    {
      label: 'the Pilot pin and two exception words',
      name: 'sencho-test-01',
      pin: 'Pilot',
      node: { type: 'remote', mode: 'pilot_agent', status: 'offline', cordoned: true },
    },
    {
      label: 'a critical cordoned node',
      name: 'sencho-test-01',
      pin: 'Proxy',
      node: { type: 'remote', mode: 'proxy', cordoned: true, systemStats: { ...makeNode().systemStats!, ...hot } },
    },
    {
      label: 'the active and integration chips',
      name: 'sencho-test-01',
      pin: 'Proxy',
      node: { type: 'remote', mode: 'proxy' },
      active: true,
      devImage: true,
    },
    {
      label: 'a name that fills the card',
      name: 'sencho-test-01-primary-eu-west',
      pin: 'Pilot',
      node: { type: 'remote', mode: 'pilot_agent', status: 'offline', cordoned: true },
    },
    {
      // The only case that may ellipsize: the name alone is wider than the
      // row, so the identity unit shrinks it and truncate supplies the ellipsis.
      label: 'a name wider than the card',
      name: 'sencho-test-01-primary-europe-west-availability-zone-one',
      pin: 'Pilot',
      node: { type: 'remote', mode: 'pilot_agent', status: 'offline', cordoned: true },
    },
  ];

  it.each(cases)('keeps the name legible with $label', async ({ name, pin, node, active, devImage }) => {
    const fleetNode = makeNode({ id: 2, name, type: 'remote', ...node });
    if (active) {
      useNodesMock.mockReturnValue({
        nodes: [{ id: 2, name, type: 'remote', mode: 'proxy' }],
        activeNode: { id: 2, name },
        hasCapability: vi.fn(() => false),
      });
    }
    setupFetch([fleetNode], devImage ? [makeUpdateStatus({ nodeId: 2, isDevImage: true })] : []);

    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    const nodeName = await screen.findByText(name);
    expect(nodeName).toHaveClass('min-w-0', 'truncate');
    expect(nodeName).not.toHaveClass('shrink-0', 'max-w-full', 'grow', 'flex-1', 'min-w-24');
    // The dot and the name are one non-wrapping unit: a name as wide as the
    // row shrinks and ellipsizes inside that unit instead of pushing the dot
    // onto a line above it.
    const identity = nodeName.parentElement!;
    expect(identity).toHaveClass('flex', 'min-w-0', 'items-center');
    expect(identity).not.toHaveClass('flex-wrap');
    expect(identity).toContainElement(nodeName);
    // The status dot precedes the name inside the unit that cannot wrap.
    const dot = identity.firstElementChild!;
    expect(dot).not.toBe(nodeName);
    expect(dot.compareDocumentPosition(nodeName) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(identity.parentElement).toHaveClass('flex-wrap');
    // The pin and every qualifier wrap as one block below the name, so a
    // crowded row never strands the pin on a line of its own.
    const meta = identity.nextElementSibling;
    expect(meta).toHaveClass('flex-wrap', 'min-w-0');
    expect(meta).toContainElement(screen.getByText(pin));
  });
});

// A node inside an LXC with no cgroup mount reports capacity with null usage.
// It must read `--`, and it must be left out of the fleet aggregates rather
// than counted as an idle node.
describe('MobileFleet host usage unknown', () => {
  const known = makeNode({
    id: 1,
    name: 'Known',
    type: 'remote',
    systemStats: {
      cpu: { usage: '30.0', cores: 4 },
      memory: { total: 100, used: 25, free: 75, usagePercent: '25.0' },
      disk: { total: 100, used: 10, free: 90, usagePercent: '10.0' },
    },
  });
  const nested = makeNode({
    id: 2,
    name: 'Nested',
    type: 'remote',
    systemStats: {
      cpu: { usage: null, cores: 2 },
      memory: { total: 400, used: null, free: null, usagePercent: null },
      disk: null,
    },
  });

  /** The masthead band's own cell value for `cpu` / `mem` (first in the DOM). */
  function mastheadValue(label: 'cpu' | 'mem'): string {
    const cells = screen.getAllByText(label);
    return cells[0].parentElement?.parentElement?.textContent ?? '';
  }

  it('shows placeholders for the unknown node and excludes it from the aggregates', async () => {
    setupFetch([known, nested], [
      makeUpdateStatus({ nodeId: 1, name: 'Known', type: 'remote' }),
      makeUpdateStatus({ nodeId: 2, name: 'Nested', type: 'remote' }),
    ]);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    await screen.findByText('Nested');
    expect(screen.getAllByText('--')).toHaveLength(2);
    // Known-only averages: CPU 30%, memory 25 / 100. Counting the unknown node
    // as 0% would give 15% and 5%.
    expect(mastheadValue('cpu')).toContain('30%');
    expect(mastheadValue('mem')).toContain('25%');
  });

  it('marks the unknown dimensions in the node detail without a zero bar', async () => {
    // The detail screen mounts NodeDetailsSheet, which reads nodeMeta from the node context.
    useNodesMock.mockReturnValue({ nodes: [], activeNode: null, nodeMeta: new Map(), hasCapability: vi.fn(() => false) });
    setupFetch([known, nested], [
      makeUpdateStatus({ nodeId: 1, name: 'Known', type: 'remote' }),
      makeUpdateStatus({ nodeId: 2, name: 'Nested', type: 'remote' }),
    ]);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: /Nested/ }));
    expect(await screen.findByText('resources')).toBeInTheDocument();
    // CPU has no measurable value; memory keeps its known total.
    expect(screen.getByText('--')).toBeInTheDocument();
    expect(screen.getByText('400 B total')).toBeInTheDocument();
    expect(screen.getAllByText('Show usage…')).toHaveLength(2);
  });
});

describe('MobileFleet bootstrap hint', () => {
  it('shows the hint only when the experimental flag is on', async () => {
    setupFetch([makeNode()], [makeUpdateStatus()]);
    const { unmount } = render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);
    expect(await screen.findByText('Bootstrap a new server from a desktop browser.')).toBeInTheDocument();

    unmount();
    experimentalState.experimental = false;
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);
    expect(await screen.findByText('Local')).toBeInTheDocument();
    expect(screen.queryByText('Bootstrap a new server from a desktop browser.')).toBeNull();
  });
});

// The phone's FleetNode comes from /fleet/overview, which sends
// last_successful_contact and pilot_last_seen in Unix SECONDS. The detail row
// and the footer kicker must convert to milliseconds before subtracting them
// from `now`; subtracting the raw seconds rendered an age in the hundreds of
// thousands of hours.
describe('MobileFleet node last seen', () => {
  const recent = () => Math.floor(Date.now() / 1000) - 30;

  const cases: Array<{ label: string; overrides: () => Partial<FleetNode> }> = [
    { label: 'last_successful_contact', overrides: () => ({ mode: 'proxy', last_successful_contact: recent() }) },
    { label: 'pilot_last_seen', overrides: () => ({ mode: 'pilot_agent', pilot_last_seen: recent() }) },
  ];

  it.each(cases)('reads a recent $label in seconds as a short age on both detail lines', async ({ overrides }) => {
    // The detail screen mounts NodeDetailsSheet, which reads nodeMeta from the node context.
    useNodesMock.mockReturnValue({ nodes: [], activeNode: null, nodeMeta: new Map(), hasCapability: vi.fn(() => false) });
    setupFetch([makeNode({ id: 2, name: 'Edge', type: 'remote', status: 'offline', ...overrides() })], []);
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: /Edge/ }));

    // Row subtitle and footer kicker, both recent (30s, or 31s if the test
    // straddled a second boundary between the fixture and the render).
    expect(await screen.findByText(/· last seen 3[01]s$/)).toBeInTheDocument();
    expect(screen.getByText(/^last seen 3[01]s ago · auto-refreshes every 30s$/)).toBeInTheDocument();
    expect(screen.queryByText(/last seen \d{3,}h/)).not.toBeInTheDocument();
  });
});

describe('MobileFleet first load', () => {
  it('holds node-card skeletons behind the delay gate instead of a bare spinner', async () => {
    apiFetchMock.mockReturnValue(new Promise(() => {}));
    render(<MobileFleet headerActions={null} onInspectNode={vi.fn()} onInspectStack={vi.fn()} />);

    expect(screen.queryByTestId('mobile-fleet-node-skeleton')).toBeNull();
    expect((await screen.findAllByTestId('mobile-fleet-node-skeleton')).length).toBeGreaterThan(0);
    expect(screen.getByTestId('mobile-fleet-loading')).toHaveAttribute('aria-busy', 'true');
  });
});
