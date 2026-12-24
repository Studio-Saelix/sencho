import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ComposeLabelsPanel from '../ComposeLabelsPanel';
import { LABEL_DISAMBIGUATION_COPY } from '@/lib/labelInventory';

vi.mock('@/lib/api', () => ({
  apiFetch: vi.fn(),
}));

vi.mock('@/components/ui/toast-store', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ isAdmin: true }),
}));

let senchoLabelsSupported = true;
let policySupported = true;
let activeNodeId = 1;
// `null` models a node info fetch that failed or has not resolved: no version, no capabilities.
let nodeMeta: { version: string | null } | null = { version: '0.99.0' };
vi.mock('@/context/NodeContext', () => ({
  useNodes: () => ({
    activeNodeMeta: nodeMeta,
    activeNode: { id: activeNodeId },
    hasCapability: (cap: string) => {
      if (cap === 'sencho-labels-v1') return senchoLabelsSupported;
      if (cap === 'sencho-label-policy-v1') return policySupported;
      return true;
    },
  }),
}));

import { apiFetch } from '@/lib/api';
import { toast } from '@/components/ui/toast-store';

const FILE_HASH = 'a'.repeat(64);

const mockInventory = {
  stackName: 'demo',
  renderable: true,
  generatedAt: Date.now(),
  services: [
    {
      service: 'web',
      declaredLabels: [{ key: 'traefik.enable', value: 'true', source: 'compose' as const }],
      replicas: [
        {
          id: 'c1',
          name: 'demo-web-1',
          state: 'running',
          runtimeLabels: [
            { key: 'traefik.enable', value: 'true', source: 'runtime' as const },
            { key: 'runtime.only', value: '1', source: 'runtime' as const },
          ],
          onlyInCompose: [],
          onlyOnContainer: ['runtime.only'],
          inBoth: ['traefik.enable'],
        },
      ],
    },
  ],
};

describe('ComposeLabelsPanel', () => {
  beforeEach(() => {
    senchoLabelsSupported = true;
    policySupported = true;
    activeNodeId = 1;
    nodeMeta = { version: '0.99.0' };
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => mockInventory,
    } as Response);
  });

  it('shows disambiguation copy and service labels', async () => {
    render(<ComposeLabelsPanel stackName="demo" />);
    expect(await screen.findByText(LABEL_DISAMBIGUATION_COPY)).toBeInTheDocument();
    expect(await screen.findByText('web')).toBeInTheDocument();
    expect(screen.getAllByText('traefik.enable')).toHaveLength(2);
    expect(screen.getByTestId('mismatch-only-container')).toBeInTheDocument();
    expect(screen.getByTestId('mismatch-both')).toBeInTheDocument();
  });

  it('keeps the node\'s Active on a deployed protective label and Inert on a deployed presentation label', async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
        services: [{
          service: 'proxy',
          declaredLabels: [{ key: 'io.sencho.infrastructure', value: 'true', source: 'compose' as const, behavior: { state: 'active' } }],
          replicas: [{
            id: 'c1', name: 'demo-proxy-1', state: 'running',
            runtimeLabels: [
              { key: 'io.sencho.infrastructure', value: 'true', source: 'runtime' as const, behavior: { state: 'active', reason: 'Read from the deployed container.' } },
              { key: 'io.sencho.url', value: 'https://x.example.com', source: 'runtime' as const, behavior: { state: 'active', reason: 'A remote claim.' } },
            ],
            onlyInCompose: [], onlyOnContainer: ['io.sencho.url'], inBoth: ['io.sencho.infrastructure'],
          }],
        }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    const badges = await screen.findAllByTestId('label-behavior');
    const states = badges.map(badge => badge.dataset.state);
    // The declared copy and the honored deployed copy are Active; the presentation label cannot become Active from a container.
    expect(states.filter(state => state === 'active')).toHaveLength(2);
    expect(states).toContain('inert');
  });

  it('ignores a node claim on a key Sencho stamps on its own containers', async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
        services: [{
          service: 'web',
          declaredLabels: [{ key: 'io.sencho.mesh', value: 'true', source: 'compose' as const, behavior: { state: 'active', reason: 'Set by the mesh.' } }],
          replicas: [],
        }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    const badge = await screen.findByTestId('label-behavior');
    expect(badge).toHaveTextContent('Ignored');
    expect(await screen.findByText('Reserved for containers Sencho creates; it has no effect in a Compose file.')).toBeInTheDocument();
  });

  it('renders a value-changed badge when a label value drifted', async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
        services: [{
          service: 'web',
          declaredLabels: [{ key: 'watchtower.enable', value: 'true', source: 'compose' as const }],
          replicas: [{
            id: 'c1', name: 'demo-web-1', state: 'running',
            runtimeLabels: [{ key: 'watchtower.enable', value: 'false', source: 'runtime' as const }],
            onlyInCompose: [], onlyOnContainer: [], inBoth: [], changed: ['watchtower.enable'],
          }],
        }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    expect(await screen.findByTestId('mismatch-changed')).toBeInTheDocument();
  });

  it('shows "Runtime labels unavailable" for a replica whose inspect failed', async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        stackName: 'demo', renderable: true, partial: true, generatedAt: Date.now(),
        services: [{
          service: 'web',
          declaredLabels: [{ key: 'traefik.enable', value: 'true', source: 'compose' as const }],
          replicas: [{
            id: 'c1', name: 'demo-web-1', state: 'running',
            runtimeLabels: [], onlyInCompose: [], onlyOnContainer: [], inBoth: [], changed: [],
            inspectFailed: true,
          }],
        }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    expect(await screen.findByText('Runtime labels unavailable for this container.')).toBeInTheDocument();
    expect(screen.getByText(/could not be inspected/i)).toBeInTheDocument();
  });

  // A service whose declared/runtime labels have distinctive keys so name-search can be isolated.
  const searchMock = {
    stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
    services: [{
      service: 'web',
      declaredLabels: [{ key: 'aaa.declared', value: '1', source: 'compose' as const }],
      replicas: [{
        id: 'w1', name: 'demo-web-1', state: 'running',
        runtimeLabels: [{ key: 'zzz.runtime', value: 'q', source: 'runtime' as const }],
        onlyInCompose: ['aaa.declared'], onlyOnContainer: ['zzz.runtime'], inBoth: [], changed: [],
      }],
    }],
  };

  it('service-name search exposes that service\'s declared and runtime labels', async () => {
    const user = userEvent.setup();
    vi.mocked(apiFetch).mockResolvedValue({ ok: true, json: async () => searchMock } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    await user.type(await screen.findByTestId('compose-label-search'), 'web');
    expect(screen.getByText('aaa.declared')).toBeInTheDocument();
    expect(screen.getByText('zzz.runtime')).toBeInTheDocument();
  });

  it('replica-name search exposes runtime labels only, not service-level declared labels', async () => {
    const user = userEvent.setup();
    vi.mocked(apiFetch).mockResolvedValue({ ok: true, json: async () => searchMock } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    await user.type(await screen.findByTestId('compose-label-search'), 'demo-web-1');
    expect(screen.getByText('zzz.runtime')).toBeInTheDocument();
    expect(screen.queryByText('aaa.declared')).toBeNull();
  });

  it('hides inBoth and changed badges when Compose File is filtered out', async () => {
    const user = userEvent.setup();
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
        services: [{
          service: 'web',
          declaredLabels: [{ key: 'watchtower.enable', value: 'true', source: 'compose' as const }],
          replicas: [{
            id: 'c1', name: 'demo-web-1', state: 'running',
            runtimeLabels: [{ key: 'watchtower.enable', value: 'false', source: 'runtime' as const }],
            onlyInCompose: [], onlyOnContainer: [], inBoth: [], changed: ['watchtower.enable'],
          }],
        }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    expect(await screen.findByTestId('mismatch-changed')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Filters/ }));
    await user.click(screen.getByRole('button', { name: 'Compose File' }));
    expect(screen.queryByTestId('mismatch-changed')).toBeNull();
  });

  it('shows a load error, not an empty inventory, when the body cannot be read', async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ stackName: 'demo', services: 'not-an-array' }),
    } as unknown as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    expect(await screen.findByText('Could not load Compose labels for this stack.')).toBeInTheDocument();
    expect(screen.queryByText('No Compose or runtime labels found for this stack.')).toBeNull();
  });

  it('a source facet hides that source; turning off Compose File hides declared labels', async () => {
    const user = userEvent.setup();
    vi.mocked(apiFetch).mockResolvedValue({ ok: true, json: async () => searchMock } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    expect(await screen.findByText('aaa.declared')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Filters/ }));
    await user.click(screen.getByRole('button', { name: 'Compose File' }));
    expect(screen.queryByText('aaa.declared')).toBeNull();
    expect(screen.getByText('zzz.runtime')).toBeInTheDocument();
  });

  it('recomputes badge counts from the visible set', async () => {
    const user = userEvent.setup();
    vi.mocked(apiFetch).mockResolvedValue({ ok: true, json: async () => searchMock } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    // Search only the runtime key: onlyOnContainer stays 1, onlyInCompose drops to 0.
    await user.type(await screen.findByTestId('compose-label-search'), 'zzz.runtime');
    expect(screen.getByTestId('mismatch-only-container')).toBeInTheDocument();
    expect(screen.queryByTestId('mismatch-only-compose')).toBeNull();
  });

  it('shows the genuine "No runtime labels" for an empty replica when no filters are active', async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true, json: async () => ({
        stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
        services: [{
          service: 'web', declaredLabels: [{ key: 'a', value: '1', source: 'compose' as const }],
          replicas: [{ id: 'w1', name: 'demo-web-1', state: 'running', runtimeLabels: [], onlyInCompose: ['a'], onlyOnContainer: [], inBoth: [], changed: [] }],
        }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    expect(await screen.findByText('No runtime labels on this container.')).toBeInTheDocument();
  });

  it('keeps the inspectFailed warning under an active filter but hides it when the service is unchecked', async () => {
    const user = userEvent.setup();
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true, json: async () => ({
        stackName: 'demo', renderable: true, partial: true, generatedAt: Date.now(),
        services: [
          { service: 'web', declaredLabels: [], replicas: [{ id: 'w1', name: 'demo-web-1', state: 'running', runtimeLabels: [], onlyInCompose: [], onlyOnContainer: [], inBoth: [], changed: [], inspectFailed: true }] },
          { service: 'db', declaredLabels: [{ key: 'x', value: '1', source: 'compose' as const }], replicas: [] },
        ],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    // Active text filter that matches nothing: the inspectFailed warning must still show.
    await user.type(await screen.findByTestId('compose-label-search'), 'nomatchxyz');
    expect(screen.getByText('Runtime labels unavailable for this container.')).toBeInTheDocument();
    // Hiding the web service (via the Filters popover) removes its card and the warning.
    await user.click(screen.getByRole('button', { name: /Filters/ }));
    await user.click(screen.getByRole('button', { name: 'web' }));
    expect(screen.queryByText('Runtime labels unavailable for this container.')).toBeNull();
  });

  it('distinguishes genuine-empty inventory from filtered-empty (no duplicate messages)', async () => {
    const user = userEvent.setup();
    // Genuine empty inventory.
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true, json: async () => ({ stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(), services: [] }),
    } as Response);
    const { unmount } = render(<ComposeLabelsPanel stackName="demo" />);
    expect(await screen.findByText('No Compose or runtime labels found for this stack.')).toBeInTheDocument();
    unmount();

    // Filtered-empty: one per-card message, no panel-level duplicate.
    vi.mocked(apiFetch).mockResolvedValue({ ok: true, json: async () => searchMock } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    await user.type(await screen.findByTestId('compose-label-search'), 'nomatchxyz');
    expect(screen.getByTestId('compose-label-service-no-match')).toBeInTheDocument();
    expect(screen.queryByText('No Compose or runtime labels found for this stack.')).toBeNull();
  });

  it('shows "No services selected" when every service checkbox is unchecked', async () => {
    const user = userEvent.setup();
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true, json: async () => ({
        stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
        services: [
          { service: 'web', declaredLabels: [{ key: 'a', value: '1', source: 'compose' as const }], replicas: [] },
          { service: 'db', declaredLabels: [{ key: 'b', value: '2', source: 'compose' as const }], replicas: [] },
        ],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    await user.click(await screen.findByRole('button', { name: /Filters/ }));
    await user.click(screen.getByRole('button', { name: 'web' }));
    await user.click(screen.getByRole('button', { name: 'db' }));
    expect(screen.getByTestId('compose-labels-no-services')).toBeInTheDocument();
  });

  it('preserves filters across a reveal on the same stack', async () => {
    const user = userEvent.setup();
    const revealMock = {
      stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
      services: [{
        service: 'web', declaredLabels: [],
        replicas: [{
          id: 'w1', name: 'demo-web-1', state: 'running',
          runtimeLabels: [
            { key: 'api.token', value: '[redacted]', source: 'runtime' as const, redacted: true },
            { key: 'plain.label', value: 'v', source: 'runtime' as const },
          ],
          onlyInCompose: [], onlyOnContainer: ['api.token', 'plain.label'], inBoth: [], changed: [],
        }],
      }],
    };
    vi.mocked(apiFetch).mockResolvedValue({ ok: true, json: async () => revealMock } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    await user.type(await screen.findByTestId('compose-label-search'), 'api.token');
    expect(screen.getByText('api.token')).toBeInTheDocument();
    expect(screen.queryByText('plain.label')).toBeNull();

    await user.click(screen.getByRole('button', { name: /reveal/i }));
    // The reset effect is keyed on stackName only, so the reveal-driven refetch keeps the filter.
    expect((screen.getByTestId('compose-label-search') as HTMLInputElement).value).toBe('api.token');
    expect(screen.queryByText('plain.label')).toBeNull();
  });

  it('resets search, source, and service filters when the stack changes', async () => {
    const user = userEvent.setup();
    const twoServiceMock = {
      stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
      services: [
        { service: 'web', declaredLabels: [{ key: 'web.owner', value: '1', source: 'compose' as const }], replicas: [] },
        { service: 'db', declaredLabels: [{ key: 'db.owner', value: '2', source: 'compose' as const }], replicas: [] },
      ],
    };
    vi.mocked(apiFetch).mockResolvedValue({ ok: true, json: async () => twoServiceMock } as Response);
    const { rerender } = render(<ComposeLabelsPanel stackName="demo" />);
    const input = await screen.findByTestId('compose-label-search') as HTMLInputElement;
    await user.type(input, 'zzz');
    // Hide the db service and exclude the Compose File source via the Filters popover.
    await user.click(screen.getByRole('button', { name: /Filters/ }));
    await user.click(screen.getByRole('button', { name: 'db' }));
    await user.click(screen.getByRole('button', { name: 'Compose File' }));
    expect(input.value).toBe('zzz');
    expect(screen.queryByText('web.owner')).toBeNull();
    expect(screen.queryByText('db.owner')).toBeNull();

    rerender(<ComposeLabelsPanel stackName="other" />);
    // Filters reset: search cleared, both services and the source shown again.
    expect((await screen.findByTestId('compose-label-search') as HTMLInputElement).value).toBe('');
    expect(await screen.findByText('web.owner')).toBeInTheDocument();
    expect(screen.getByText('db.owner')).toBeInTheDocument();
  });
});

describe('ComposeLabelsPanel io.sencho.* status', () => {
  const senchoInventory = {
    stackName: 'demo',
    renderable: true,
    generatedAt: Date.now(),
    services: [
      {
        service: 'web',
        declaredLabels: [
          { key: 'io.sencho.url', value: 'https://app.example.com', source: 'compose' as const, behavior: { state: 'active' as const, summary: 'Application link for the service.' } },
          { key: 'io.sencho.order', value: 'soon', source: 'compose' as const, behavior: { state: 'invalid' as const, reason: 'Use a whole number such as 10.' } },
          { key: 'io.sencho.future', value: '1', source: 'compose' as const, behavior: { state: 'unsupported' as const, reason: 'Sencho does not recognize this label.' } },
        ],
        replicas: [
          {
            id: 'c1',
            name: 'demo-web-1',
            state: 'running',
            runtimeLabels: [
              { key: 'io.sencho.hidden', value: 'true', source: 'runtime' as const, behavior: { state: 'inert' as const, reason: 'Present only on the running container, so Sencho does not act on it. Declare it in the Compose file instead.' } },
            ],
            onlyInCompose: ['io.sencho.order', 'io.sencho.future'],
            onlyOnContainer: ['io.sencho.hidden'],
            inBoth: ['io.sencho.url'],
          },
        ],
      },
    ],
  };

  beforeEach(() => {
    senchoLabelsSupported = true;
    policySupported = true;
    activeNodeId = 1;
    nodeMeta = { version: '0.99.0' };
    vi.mocked(toast.info).mockClear();
    vi.mocked(toast.error).mockClear();
    vi.mocked(apiFetch).mockResolvedValue({ ok: true, json: async () => senchoInventory } as Response);
  });

  it('distinguishes active, ignored, unsupported, and inert Sencho labels', async () => {
    const user = userEvent.setup();
    render(<ComposeLabelsPanel stackName="demo" />);
    await screen.findByText('io.sencho.url');
    const states = screen.getAllByTestId('label-behavior').map(el => [el.getAttribute('data-state'), el.textContent]);
    expect(states).toEqual([
      ['active', 'Active'],
      ['invalid', 'Ignored'],
      ['unsupported', 'Unsupported'],
      ['inert', 'Inert'],
    ]);
    expect(screen.getByText('Use a whole number such as 10.')).toBeInTheDocument();
    expect(screen.getByText('Sencho does not recognize this label.')).toBeInTheDocument();
    // An inert label stays quiet inline and explains itself on click, which also works from the keyboard and a touch screen.
    expect(screen.queryByTestId('label-behavior-reason')).toBeNull();
    await user.click(screen.getByRole('button', { name: /Inert: why/ }));
    expect(await screen.findByTestId('label-behavior-reason')).toHaveTextContent('Declare it in the Compose file');
    expect(screen.queryByTestId('sencho-labels-unsupported')).toBeNull();
  });

  it('never shows an unreadable or unearned status from a node as Active', async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        ...senchoInventory,
        services: [{
          ...senchoInventory.services[0],
          declaredLabels: [
            { key: 'io.sencho.url', value: 'v', source: 'compose', behavior: { state: 'trusted' } },
            { key: 'io.sencho.order', value: 'v', source: 'compose', behavior: { state: 'invalid', reason: { nested: true } } },
          ],
          replicas: [{
            ...senchoInventory.services[0].replicas[0],
            runtimeLabels: [{ key: 'io.sencho.hidden', value: 'true', source: 'runtime', behavior: { state: 'active' } }],
          }],
        }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    await screen.findByText('io.sencho.url');
    expect(screen.getAllByTestId('label-behavior').map(el => el.getAttribute('data-state'))).toEqual(['unsupported', 'unsupported', 'inert']);
    expect(screen.getAllByText(/cannot read/).length).toBeGreaterThan(0);
  });

  it('marks an io.sencho.* label from a node that reports no status, and leaves other labels alone', async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        ...senchoInventory,
        services: [{
          ...senchoInventory.services[0],
          declaredLabels: [
            { key: 'io.sencho.url', value: 'https://app.example.com', source: 'compose' },
            { key: 'traefik.enable', value: 'true', source: 'compose' },
          ],
          replicas: [],
        }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    await screen.findByText('io.sencho.url');
    expect(screen.getAllByTestId('label-behavior-not-reported')).toHaveLength(1);
    expect(screen.queryByTestId('label-behavior')).toBeNull();
  });

  it('says so when the node does not apply io.sencho.* labels', async () => {
    senchoLabelsSupported = false;
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        ...senchoInventory,
        services: [{
          ...senchoInventory.services[0],
          declaredLabels: [{ key: 'io.sencho.url', value: 'https://app.example.com', source: 'compose' as const }],
          replicas: [],
        }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    expect(await screen.findByTestId('sencho-labels-unsupported')).toHaveTextContent('does not apply io.sencho.* labels');
    expect(screen.queryByTestId('label-behavior')).toBeNull();
  });

  it('does not tell the operator to update a current node whose info fetch failed', async () => {
    senchoLabelsSupported = false;
    nodeMeta = { version: null };
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        ...senchoInventory,
        services: [{ ...senchoInventory.services[0], declaredLabels: [{ key: 'io.sencho.url', value: 'v', source: 'compose' as const }], replicas: [] }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    await screen.findByText('io.sencho.url');
    expect(screen.queryByTestId('sencho-labels-unsupported')).toBeNull();
  });

  it('does not warn about an old node when the stack declares no Sencho labels', async () => {
    senchoLabelsSupported = false;
    vi.mocked(apiFetch).mockResolvedValue({ ok: true, json: async () => mockInventory } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    await screen.findByText('web');
    expect(screen.queryByTestId('sencho-labels-unsupported')).toBeNull();
  });

  it('shows the behavior state for a policy label even when a stale container lists it as changed', async () => {
    // The audit's changed list describes the container; the declared value is
    // what Sencho acts on, so the row reads the behavior, not the mismatch.
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
        services: [{
          service: 'web',
          declaredLabels: [
            { key: 'io.sencho.update', value: 'manual', source: 'compose' as const, behavior: { state: 'active' as const } },
            { key: 'io.sencho.notify.route', value: 'staging', source: 'compose' as const, behavior: { state: 'active' as const } },
          ],
          replicas: [{
            id: 'c1', name: 'demo-web-1', state: 'running',
            runtimeLabels: [
              { key: 'io.sencho.update', value: 'auto', source: 'runtime' as const, behavior: { state: 'inert' as const } },
            ],
            onlyInCompose: [], onlyOnContainer: [], inBoth: [],
            changed: ['io.sencho.update'],
          }],
        }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    const updateRow = (await screen.findAllByText('io.sencho.update'))[0].closest('[data-testid="compose-label-row"]');
    expect(updateRow).toHaveAttribute('data-policy-state', 'active');
    expect(screen.getByText('Matched by the routing rules of the instance that runs this stack.')).toBeInTheDocument();
  });

  it('marks a policy label on a node without the capability as not evaluated, with the reason', async () => {
    policySupported = false;
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
        services: [{
          service: 'web',
          declaredLabels: [
            { key: 'io.sencho.update', value: 'disabled', source: 'compose' as const, behavior: { state: 'active' as const } },
          ],
          replicas: [],
        }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    const row = (await screen.findAllByText('io.sencho.update'))[0].closest('[data-testid="compose-label-row"]');
    expect(row).toHaveAttribute('data-policy-state', 'not-evaluated');
    expect(screen.getByText("This node's version does not evaluate this label. Update Sencho on the node.")).toBeInTheDocument();
  });

  it('keeps an invalid policy value as Ignored rather than dropping the row', async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
        services: [{
          service: 'web',
          declaredLabels: [
            { key: 'io.sencho.update', value: 'sometimes', source: 'compose' as const, behavior: { state: 'invalid' as const, reason: 'Use auto, manual, or disabled.' } },
          ],
          replicas: [],
        }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    const row = (await screen.findAllByText('io.sencho.update'))[0].closest('[data-testid="compose-label-row"]');
    expect(row).toHaveAttribute('data-policy-state', 'ignored');
    expect(screen.getByText('Use auto, manual, or disabled.')).toBeInTheDocument();
  });

  it('renders authored origins, shared and override words, and one reason for an ambiguity', async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
        services: [{
          service: 'web',
          declaredLabels: [
            { key: 'from.file', value: '1', source: 'compose' as const },
            { key: 'inline.key', value: '2', source: 'compose' as const },
            { key: 'unknown.origin', value: '3', source: 'compose' as const },
            { key: 'tagged.origin', value: '4', source: 'compose' as const },
          ],
          replicas: [],
          authored: {
            'from.file': { source: 'label-file', file: 'app.labels', fileHash: FILE_HASH, line: 2, column: 1, endLine: 2, endColumn: 12, shared: true },
            'inline.key': { source: 'inline', file: 'compose.yaml', fileHash: FILE_HASH, line: 6, column: 7, endLine: 6, endColumn: 14, overridden: true },
            'unknown.origin': { source: 'inline', ambiguity: 'unparsed-source' },
            'tagged.origin': { source: 'inline', ambiguity: 'compose-tag' },
          },
        }],
      }),
    } as Response);
    const onOpenLocation = vi.fn();
    render(<ComposeLabelsPanel stackName="demo" onOpenLocation={onOpenLocation} />);
    const card = await screen.findByTestId('compose-label-service');
    expect(within(card).getByText('label file')).toBeInTheDocument();
    expect(within(card).getByText('shared')).toBeInTheDocument();
    expect(within(card).getByText('inline overrides label file')).toBeInTheDocument();
    expect(within(card).getByText('unreadable')).toBeInTheDocument();
    expect(within(card).getByText('compose tag')).toBeInTheDocument();
    const fileLink = within(card).getByRole('button', { name: 'Open app.labels at line 2' });
    const inlineLink = within(card).getByRole('button', { name: 'Open compose.yaml at line 6' });
    fileLink.click();
    await waitFor(() => {
      expect(onOpenLocation).toHaveBeenCalledWith(expect.objectContaining({ file: 'app.labels', fileHash: FILE_HASH, line: 2 }));
    });
    inlineLink.click();
    await waitFor(() => {
      expect(onOpenLocation).toHaveBeenCalledWith(expect.objectContaining({ file: 'compose.yaml', fileHash: FILE_HASH, line: 6 }));
    });
    // One link per acting origin: the ambiguous row has a reason word only.
    expect(within(card).getAllByTestId('source-location-link')).toHaveLength(2);
  });

  it('re-reads the inventory before opening a label location and opens nothing when the origin moved away', async () => {
    const located = {
      stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
      services: [{
        service: 'web',
        declaredLabels: [{ key: 'from.file', value: '1', source: 'compose' as const }],
        replicas: [],
        authored: {
          'from.file': { source: 'label-file', file: 'app.labels', fileHash: FILE_HASH, line: 2, column: 1, endLine: 2, endColumn: 12 },
        },
      }],
    };
    const dropped = {
      stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
      services: [{
        service: 'web',
        declaredLabels: [{ key: 'from.file', value: '1', source: 'compose' as const }],
        replicas: [],
        authored: {},
      }],
    };
    vi.mocked(apiFetch)
      .mockResolvedValueOnce({ ok: true, json: async () => located } as Response)
      .mockResolvedValueOnce({ ok: true, json: async () => dropped } as Response);
    const onOpenLocation = vi.fn();
    render(<ComposeLabelsPanel stackName="demo" onOpenLocation={onOpenLocation} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open app.labels at line 2' }));
    await waitFor(() => {
      expect(screen.queryByTestId('source-location-link')).toBeNull();
    });
    expect(onOpenLocation).not.toHaveBeenCalled();
    // The panel refreshed its own list before the toast, so the toast states
    // that fact and never asks for a refresh the panel already did.
    expect(toast.info).toHaveBeenCalledWith(
      'This location is no longer current. The label list was refreshed and no longer shows a link for this label on this service.',
    );
  });

  it('opens the refreshed label range when the file moved it', async () => {
    const before = {
      stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
      services: [{
        service: 'web',
        declaredLabels: [{ key: 'inline.key', value: '2', source: 'compose' as const }],
        replicas: [],
        authored: {
          'inline.key': { source: 'inline', file: 'compose.yaml', fileHash: FILE_HASH, line: 6, column: 7, endLine: 6, endColumn: 14 },
        },
      }],
    };
    const after = {
      stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
      services: [{
        service: 'web',
        declaredLabels: [{ key: 'inline.key', value: '2', source: 'compose' as const }],
        replicas: [],
        authored: {
          'inline.key': { source: 'inline', file: 'compose.yaml', fileHash: FILE_HASH, line: 9, column: 7, endLine: 9, endColumn: 14 },
        },
      }],
    };
    vi.mocked(apiFetch)
      .mockResolvedValueOnce({ ok: true, json: async () => before } as Response)
      .mockResolvedValueOnce({ ok: true, json: async () => after } as Response);
    const onOpenLocation = vi.fn();
    render(<ComposeLabelsPanel stackName="demo" onOpenLocation={onOpenLocation} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open compose.yaml at line 6' }));
    await waitFor(() => {
      expect(onOpenLocation).toHaveBeenCalledWith(expect.objectContaining({ file: 'compose.yaml', fileHash: FILE_HASH, line: 9 }));
    });
    expect(onOpenLocation).not.toHaveBeenCalledWith(expect.objectContaining({ line: 6 }));
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('ignores a superseded label click response that arrives after a later one', async () => {
    const inventory = (labelFileLine: number, inlineLine: number) => ({
      stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
      services: [{
        service: 'web',
        declaredLabels: [
          { key: 'from.file', value: '1', source: 'compose' as const },
          { key: 'inline.key', value: '2', source: 'compose' as const },
        ],
        replicas: [],
        authored: {
          'from.file': { source: 'label-file', file: 'app.labels', fileHash: FILE_HASH, line: labelFileLine, column: 1, endLine: labelFileLine, endColumn: 12 },
          'inline.key': { source: 'inline', file: 'compose.yaml', fileHash: FILE_HASH, line: inlineLine, column: 7, endLine: inlineLine, endColumn: 14 },
        },
      }],
    });
    let resolveFirst!: (value: Response) => void;
    let resolveSecond!: (value: Response) => void;
    const firstPending = new Promise<Response>((resolve) => { resolveFirst = resolve; });
    const secondPending = new Promise<Response>((resolve) => { resolveSecond = resolve; });
    vi.mocked(apiFetch)
      .mockResolvedValueOnce({ ok: true, json: async () => inventory(2, 6) } as Response)
      .mockReturnValueOnce(firstPending)
      .mockReturnValueOnce(secondPending);
    const onOpenLocation = vi.fn();
    render(<ComposeLabelsPanel stackName="demo" onOpenLocation={onOpenLocation} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open app.labels at line 2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open compose.yaml at line 6' }));
    resolveSecond({ ok: true, json: async () => inventory(2, 9) } as Response);
    await waitFor(() => {
      expect(onOpenLocation).toHaveBeenCalledWith(expect.objectContaining({ file: 'compose.yaml', fileHash: FILE_HASH, line: 9 }));
    });
    resolveFirst({ ok: true, json: async () => inventory(3, 6) } as Response);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onOpenLocation).toHaveBeenCalledTimes(1);
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('drops a label click response from a stack the panel no longer shows', async () => {
    const demo = {
      stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
      services: [{
        service: 'web',
        declaredLabels: [{ key: 'from.file', value: '1', source: 'compose' as const }],
        replicas: [],
        authored: {
          'from.file': { source: 'label-file', file: 'app.labels', fileHash: FILE_HASH, line: 2, column: 1, endLine: 2, endColumn: 12 },
        },
      }],
    };
    const other = {
      stackName: 'other', renderable: true, partial: false, generatedAt: Date.now(),
      services: [],
    };
    let resolvePending!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { resolvePending = resolve; });
    vi.mocked(apiFetch)
      .mockResolvedValueOnce({ ok: true, json: async () => demo } as Response)
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce({ ok: true, json: async () => other } as Response);
    const onOpenLocation = vi.fn();
    const { rerender } = render(<ComposeLabelsPanel stackName="demo" onOpenLocation={onOpenLocation} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open app.labels at line 2' }));
    rerender(<ComposeLabelsPanel stackName="other" onOpenLocation={onOpenLocation} />);
    expect(await screen.findByText('No Compose or runtime labels found for this stack.')).toBeInTheDocument();
    resolvePending({ ok: true, json: async () => demo } as Response);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onOpenLocation).not.toHaveBeenCalled();
    expect(screen.queryByTestId('source-location-link')).toBeNull();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('drops a label click response from a node the panel no longer shows', async () => {
    const located = {
      stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
      services: [{
        service: 'web',
        declaredLabels: [{ key: 'from.file', value: '1', source: 'compose' as const }],
        replicas: [],
        authored: {
          'from.file': { source: 'label-file', file: 'app.labels', fileHash: FILE_HASH, line: 2, column: 1, endLine: 2, endColumn: 12 },
        },
      }],
    };
    let resolvePending!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { resolvePending = resolve; });
    vi.mocked(apiFetch)
      .mockResolvedValueOnce({ ok: true, json: async () => located } as Response)
      .mockReturnValueOnce(pending);
    const onOpenLocation = vi.fn();
    const { rerender } = render(<ComposeLabelsPanel stackName="demo" onOpenLocation={onOpenLocation} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open app.labels at line 2' }));
    activeNodeId = 2;
    rerender(<ComposeLabelsPanel stackName="demo" onOpenLocation={onOpenLocation} />);
    resolvePending({ ok: true, json: async () => located } as Response);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onOpenLocation).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('opens nothing when the panel unmounts before a label read returns', async () => {
    const located = {
      stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
      services: [{
        service: 'web',
        declaredLabels: [{ key: 'from.file', value: '1', source: 'compose' as const }],
        replicas: [],
        authored: {
          'from.file': { source: 'label-file', file: 'app.labels', fileHash: FILE_HASH, line: 2, column: 1, endLine: 2, endColumn: 12 },
        },
      }],
    };
    let resolvePending!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { resolvePending = resolve; });
    vi.mocked(apiFetch)
      .mockResolvedValueOnce({ ok: true, json: async () => located } as Response)
      .mockReturnValueOnce(pending);
    const onOpenLocation = vi.fn();
    const { unmount } = render(<ComposeLabelsPanel stackName="demo" onOpenLocation={onOpenLocation} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open app.labels at line 2' }));
    unmount();
    resolvePending({ ok: true, json: async () => located } as Response);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onOpenLocation).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('opens nothing when a label location cannot be confirmed', async () => {
    const located = {
      stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
      services: [{
        service: 'web',
        declaredLabels: [{ key: 'from.file', value: '1', source: 'compose' as const }],
        replicas: [],
        authored: {
          'from.file': { source: 'label-file', file: 'app.labels', fileHash: FILE_HASH, line: 2, column: 1, endLine: 2, endColumn: 12 },
        },
      }],
    };
    vi.mocked(apiFetch)
      .mockResolvedValueOnce({ ok: true, json: async () => located } as Response)
      .mockResolvedValueOnce({ ok: false, json: async () => ({}) } as Response);
    const onOpenLocation = vi.fn();
    render(<ComposeLabelsPanel stackName="demo" onOpenLocation={onOpenLocation} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open app.labels at line 2' }));
    await waitFor(() => {
      expect(vi.mocked(apiFetch)).toHaveBeenCalledTimes(2);
    });
    expect(onOpenLocation).not.toHaveBeenCalled();
  });

  it('renders no authored control when every authored entry is rejected', async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        stackName: 'demo', renderable: true, partial: false, generatedAt: Date.now(),
        services: [{
          service: 'web',
          declaredLabels: [{ key: 'from.file', value: '1', source: 'compose' as const }],
          replicas: [],
          authored: {
            'from.file': { source: 'inline', file: '../../escape', line: -2, column: 0, endLine: 1, endColumn: 1 },
          },
        }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" onOpenLocation={vi.fn()} />);
    const card = await screen.findByTestId('compose-label-service');
    expect(within(card).getByText('from.file')).toBeInTheDocument();
    expect(within(card).queryByTestId('source-location-link')).toBeNull();
    expect(within(card).queryByTestId('label-authored-ambiguity')).toBeNull();
    expect(within(card).queryByText('label file')).toBeNull();
  });

  it('renders exactly as today when the payload carries no authored map', async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => mockInventory,
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" onOpenLocation={vi.fn()} />);
    await screen.findByTestId('compose-label-service');
    expect(screen.queryByTestId('source-location-link')).toBeNull();
    expect(screen.queryByText('label file')).toBeNull();
    expect(screen.getAllByText('Declared in Compose').length).toBeGreaterThan(0);
  });

  it('shows a delayed row skeleton, not loading text, while the inventory loads', async () => {
    vi.mocked(apiFetch).mockReturnValue(new Promise(() => {}));
    render(<ComposeLabelsPanel stackName="demo" />);

    expect(screen.queryByText(/Loading Compose labels/i)).toBeNull();
    expect(screen.queryByTestId('compose-labels-skeleton')).toBeNull();
    expect((await screen.findAllByTestId('compose-labels-skeleton-row')).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Loading Compose labels/i)).toBeNull();
  });

  it('states Declared in Compose once, on the section heading, not on each row', async () => {
    render(<ComposeLabelsPanel stackName="demo" />);
    await screen.findAllByTestId('compose-label-service');
    const services = screen.getAllByTestId('compose-label-service');
    for (const card of services) {
      const declared = within(card).queryAllByText('Declared in Compose');
      expect(declared.length).toBeLessThanOrEqual(1);
    }
    expect(screen.getAllByText('Declared in Compose').length).toBe(services.length);
  });

  it('names a label file outside the repository and says that labels are left out', async () => {
    const [service] = mockInventory.services;
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        ...mockInventory,
        services: [{ ...service, outsideLabelFiles: ['/srv/app/web.labels'], replicas: [{ ...service.replicas[0], runtimeLabels: [], labelsLeftOut: true }] }],
      }),
    } as Response);
    render(<ComposeLabelsPanel stackName="demo" />);
    expect(await screen.findByText('Labels from /srv/app/web.labels are not shown, because the file is outside the repository.')).toBeInTheDocument();
    expect(screen.getByText('Some labels of this container are not shown, because they can come from a file outside the repository.')).toBeInTheDocument();
    expect(screen.queryByText('No runtime labels on this container.')).not.toBeInTheDocument();
  });
});
