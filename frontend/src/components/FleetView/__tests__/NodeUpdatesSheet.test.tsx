import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react';

const apiFetchMock = vi.fn();
vi.mock('@/lib/api', () => ({ apiFetch: (...a: unknown[]) => apiFetchMock(...a) }));
vi.mock('@/components/ui/toast-store', () => ({
  toast: { info: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import { NodeUpdatesSheet } from '../NodeUpdatesSheet';
import { toast } from '@/components/ui/toast-store';
import type { NodeUpdateStatus } from '../types';

const STATUSES: NodeUpdateStatus[] = [
  { nodeId: 1, name: 'Local', type: 'local', version: '1.0.0', latestVersion: '1.1.0', online: true, updateAvailable: false, updateStatus: 'completed' },
  { nodeId: 2, name: 'Edge', type: 'remote', version: '1.0.0', latestVersion: '1.1.0', online: true, updateAvailable: true, updateStatus: null },
  { nodeId: 3, name: 'Db', type: 'remote', version: '1.0.0', latestVersion: '1.1.0', online: true, updateAvailable: false, updateStatus: 'failed', error: 'pull failed' },
];

function baseProps(overrides: Partial<React.ComponentProps<typeof NodeUpdatesSheet>> = {}) {
  return {
    open: true,
    onOpenChange: vi.fn(),
    checkingUpdates: false,
    updateStatuses: STATUSES,
    updatingNodeId: null,
    isAdmin: true,
    fetchUpdateStatus: vi.fn(async () => {}),
    triggerNodeUpdate: vi.fn(),
    triggerNodeReapply: vi.fn(),
    retryNodeUpdate: vi.fn(),
    dismissNodeUpdate: vi.fn(),
    triggerUpdateAll: vi.fn(async () => {}),
    ...overrides,
  };
}

beforeEach(() => {
  apiFetchMock.mockReset();
  // Default: release-notes fetch returns empty notes (called by useEffect on mount).
  // Tests that need specific apiFetch responses override this.
  apiFetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ releaseNotes: null, htmlUrl: null }) });
});
afterEach(() => vi.clearAllMocks());

describe('NodeUpdatesSheet', () => {
  it('renders the per-node table rows', () => {
    render(<NodeUpdatesSheet {...baseProps()} />);
    expect(screen.getByText('Local')).toBeInTheDocument();
    expect(screen.getByText('Edge')).toBeInTheDocument();
    expect(screen.getByText('Db')).toBeInTheDocument();
  });

  it('renders the changelog release notes as formatted markdown, not raw text', async () => {
    apiFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        version: '1.1.0',
        releaseNotes: '## [0.92.0](https://example.com/compare) (2026-06-19)\n\n### Added\n\n* add a toggle ([#1363](https://example.com/issues/1363))\n',
        htmlUrl: 'https://example.com/releases/v0.92.0',
      }),
    });
    render(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog' })} />);
    // The "### Added" section becomes a real heading element, not literal text.
    const heading = await screen.findByRole('heading', { name: 'Added' });
    expect(heading.tagName).toBe('H3');
    // The issue reference becomes a link to GitHub, not raw "[#1363](...)".
    const link = screen.getByRole('link', { name: '#1363' });
    expect(link).toHaveAttribute('href', 'https://example.com/issues/1363');
    expect(link).toHaveAttribute('target', '_blank');
    // No markdown markers leak through as visible text.
    expect(screen.queryByText(/### Added/)).not.toBeInTheDocument();
    // Both external changelog links render.
    expect(screen.getByRole('link', { name: /View on GitHub/ })).toHaveAttribute('href', 'https://example.com/releases/v0.92.0');
    expect(screen.getByRole('link', { name: /View on Sencho/ })).toHaveAttribute('href', 'https://sencho.io/changelog');
  });

  it('settles on a graceful empty state with a Sencho link when no notes are returned', async () => {
    apiFetchMock.mockResolvedValue({ ok: true, json: async () => ({ releaseNotes: null, htmlUrl: null }) });
    render(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog' })} />);
    // The fetch settles (no perpetual spinner) and shows the empty message.
    expect(await screen.findByText('No release notes to show')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /View on Sencho/ })).toHaveAttribute('href', 'https://sencho.io/changelog');
  });

  it('fetches release notes once and does not refetch on re-render when notes are null', async () => {
    apiFetchMock.mockResolvedValue({ ok: true, json: async () => ({ releaseNotes: null, htmlUrl: null }) });
    const releaseCalls = () => apiFetchMock.mock.calls.filter(c => String(c[0]).includes('release-notes')).length;
    const { rerender } = render(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog' })} />);
    await screen.findByText('No release notes to show');
    expect(releaseCalls()).toBe(1);
    rerender(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog' })} />);
    // The loadedForVersion latch keeps a null result from re-triggering the fetch.
    await waitFor(() => expect(releaseCalls()).toBe(1));
  });

  it('binds the changelog to the release version and shows it', async () => {
    apiFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ version: '1.1.0', releaseNotes: '## What changed', htmlUrl: null }),
    });
    render(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog' })} />);
    await screen.findByRole('heading', { name: 'What changed' });
    // The notes are labelled with the version they belong to.
    expect(screen.getByText('Release v1.1.0')).toBeInTheDocument();
  });

  it('does not show the generator\'s hash comment in the rendered release notes', async () => {
    apiFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        version: '1.1.0',
        releaseNotes: '### Highlights\n\n<!-- highlights-hash: 0123456789abcdef -->\n\nCordon is here.',
        htmlUrl: null,
      }),
    });
    render(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog' })} />);
    expect(await screen.findByText('Cordon is here.')).toBeInTheDocument();
    expect(screen.queryByText(/highlights-hash/)).not.toBeInTheDocument();
  });

  it('refetches release notes when the advertised latest version changes', async () => {
    apiFetchMock.mockImplementation((url: string) =>
      String(url).includes('release-notes')
        ? Promise.resolve({ ok: true, json: async () => ({ version: '1.1.0', releaseNotes: '## v1.1.0 notes', htmlUrl: null }) })
        : Promise.resolve({ ok: true, json: async () => ({}) }),
    );
    const releaseCalls = () => apiFetchMock.mock.calls.filter(c => String(c[0]).includes('release-notes')).length;
    const { rerender } = render(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog' })} />);
    await screen.findByRole('heading', { name: 'v1.1.0 notes' });
    expect(releaseCalls()).toBe(1);

    // A newer release surfaces while the sheet is open: the advertised latest
    // moves to 1.2.0 and the endpoint now returns its notes. The changelog must
    // refetch and show the new version, not the stale 1.1.0 notes.
    apiFetchMock.mockImplementation((url: string) =>
      String(url).includes('release-notes')
        ? Promise.resolve({ ok: true, json: async () => ({ version: '1.2.0', releaseNotes: '## v1.2.0 notes', htmlUrl: null }) })
        : Promise.resolve({ ok: true, json: async () => ({}) }),
    );
    const bumped = STATUSES.map(s => ({ ...s, latestVersion: '1.2.0' }));
    rerender(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog', updateStatuses: bumped })} />);

    await screen.findByRole('heading', { name: 'v1.2.0 notes' });
    expect(screen.getByText('Release v1.2.0')).toBeInTheDocument();
    // The stale notes are replaced, not appended alongside the new ones.
    expect(screen.queryByRole('heading', { name: 'v1.1.0 notes' })).not.toBeInTheDocument();
    await waitFor(() => expect(releaseCalls()).toBe(2));
  });

  it('clears stale notes when the refetch after a version change returns a non-OK response', async () => {
    apiFetchMock.mockResolvedValue({ ok: true, json: async () => ({ version: '1.1.0', releaseNotes: '## v1.1.0 notes', htmlUrl: 'https://example.com/v1.1.0' }) });
    const releaseCalls = () => apiFetchMock.mock.calls.filter(c => String(c[0]).includes('release-notes')).length;
    const { rerender } = render(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog' })} />);
    await screen.findByRole('heading', { name: 'v1.1.0 notes' });
    expect(releaseCalls()).toBe(1);

    // Advertised version moves to 1.2.0 but the refetch fails (HTTP 500). The
    // previously loaded 1.1.0 notes must not linger as the 1.2.0 changelog.
    apiFetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    const bumped = STATUSES.map(s => ({ ...s, latestVersion: '1.2.0' }));
    rerender(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog', updateStatuses: bumped })} />);

    expect(await screen.findByText('No release notes to show')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'v1.1.0 notes' })).not.toBeInTheDocument();
    expect(screen.queryByText('Release v1.1.0')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /View on GitHub/ })).not.toBeInTheDocument();
    // The failed refetch settles without looping.
    await waitFor(() => expect(releaseCalls()).toBe(2));
  });

  it('clears stale notes when the refetch after a version change rejects', async () => {
    let calls = 0;
    apiFetchMock.mockImplementation(() => {
      calls += 1;
      return calls === 1
        ? Promise.resolve({ ok: true, json: async () => ({ version: '1.1.0', releaseNotes: '## v1.1.0 notes', htmlUrl: null }) })
        : Promise.reject(new Error('network down'));
    });
    const releaseCalls = () => apiFetchMock.mock.calls.filter(c => String(c[0]).includes('release-notes')).length;
    const { rerender } = render(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog' })} />);
    await screen.findByRole('heading', { name: 'v1.1.0 notes' });

    // A rejected (network/JSON) refetch after the version change must also clear
    // the stale notes rather than leave them mislabelled as the new version.
    const bumped = STATUSES.map(s => ({ ...s, latestVersion: '1.2.0' }));
    rerender(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog', updateStatuses: bumped })} />);

    expect(await screen.findByText('No release notes to show')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'v1.1.0 notes' })).not.toBeInTheDocument();
    await waitFor(() => expect(releaseCalls()).toBe(2));
  });

  it('does not refetch loaded notes on re-render when the version is unchanged', async () => {
    apiFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ version: '1.1.0', releaseNotes: '## v1.1.0 notes', htmlUrl: null }),
    });
    const releaseCalls = () => apiFetchMock.mock.calls.filter(c => String(c[0]).includes('release-notes')).length;
    const { rerender } = render(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog' })} />);
    await screen.findByRole('heading', { name: 'v1.1.0 notes' });
    expect(releaseCalls()).toBe(1);
    // Re-rendering with the same advertised latest version must not refetch: the
    // version-keyed guard short-circuits for an already-loaded changelog.
    rerender(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog' })} />);
    await waitFor(() => expect(releaseCalls()).toBe(1));
  });

  it('does not render notes whose version differs from the advertised update', async () => {
    // Realistic cache offset: the advertised latest is 1.2.0 but the release-notes
    // endpoint still returns 1.1.0 (the version lookup and notes lookup use
    // independent caches; version can come from Docker Hub while notes are
    // GitHub-only). The 1.1.0 notes must never render as the 1.2.0 changelog.
    apiFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ version: '1.1.0', releaseNotes: '## v1.1.0 notes', htmlUrl: 'https://example.com/v1.1.0' }),
    });
    const releaseCalls = () => apiFetchMock.mock.calls.filter(c => String(c[0]).includes('release-notes')).length;
    const advertised120 = STATUSES.map(s => ({ ...s, latestVersion: '1.2.0' }));
    render(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog', updateStatuses: advertised120 })} />);

    // The mismatched notes fall through to the empty state with the online link.
    expect(await screen.findByText('No release notes to show')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'v1.1.0 notes' })).not.toBeInTheDocument();
    expect(screen.queryByText('Release v1.1.0')).not.toBeInTheDocument();
    // The whole mismatched payload is discarded, including its GitHub link.
    expect(screen.queryByRole('link', { name: /View on GitHub/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /View on Sencho/ })).toHaveAttribute('href', 'https://sencho.io/changelog');
    // The settled mismatch does not loop the fetch.
    await waitFor(() => expect(releaseCalls()).toBe(1));
  });

  it('recovers via Recheck when the endpoint catches up to the advertised version', async () => {
    // Start mismatched (advertised 1.2.0, endpoint still 1.1.0): empty state.
    const advertised120 = STATUSES.map(s => ({ ...s, latestVersion: '1.2.0' }));
    apiFetchMock.mockImplementation((url: string) =>
      String(url).includes('release-notes')
        ? Promise.resolve({ ok: true, json: async () => ({ version: '1.1.0', releaseNotes: '## v1.1.0 notes', htmlUrl: null }) })
        : Promise.resolve({ ok: true, json: async () => ({ rechecked: true }) }),
    );
    render(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog', updateStatuses: advertised120 })} />);
    expect(await screen.findByText('No release notes to show')).toBeInTheDocument();

    // The recheck surfaces the matching 1.2.0 notes; clicking Recheck must
    // recover the previously-mismatched changelog rather than stay empty.
    apiFetchMock.mockImplementation((url: string) =>
      String(url).includes('release-notes')
        ? Promise.resolve({ ok: true, json: async () => ({ version: '1.2.0', releaseNotes: '## v1.2.0 notes', htmlUrl: null }) })
        : Promise.resolve({ ok: true, json: async () => ({ rechecked: true }) }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Recheck' }));
    expect(await screen.findByRole('heading', { name: 'v1.2.0 notes' })).toBeInTheDocument();
    expect(screen.getByText('Release v1.2.0')).toBeInTheDocument();
  });

  it('shows the empty state without looping when the advertised version is unknown', async () => {
    // Local node has no resolved latestVersion: advertisedLatest is null, so a
    // non-null endpoint version cannot match and the notes must not render. The
    // settle must still record null and not loop the fetch.
    const noLatest = STATUSES.map(s => ({ ...s, latestVersion: null }));
    apiFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ version: '1.1.0', releaseNotes: '## v1.1.0 notes', htmlUrl: null }),
    });
    const releaseCalls = () => apiFetchMock.mock.calls.filter(c => String(c[0]).includes('release-notes')).length;
    render(<NodeUpdatesSheet {...baseProps({ initialTab: 'changelog', updateStatuses: noLatest })} />);
    expect(await screen.findByText('No release notes to show')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'v1.1.0 notes' })).not.toBeInTheDocument();
    await waitFor(() => expect(releaseCalls()).toBe(1));
  });

  it('Recheck resets and refetches release notes with the recheck flag', async () => {
    apiFetchMock.mockImplementation((url: string) =>
      String(url).includes('release-notes')
        ? Promise.resolve({ ok: true, json: async () => ({ version: '1.1.0', releaseNotes: '## v1', htmlUrl: null }) })
        : Promise.resolve({ ok: true, json: async () => ({ rechecked: true }) }),
    );
    render(<NodeUpdatesSheet {...baseProps({ isAdmin: true, initialTab: 'changelog' })} />);
    await screen.findByRole('heading', { name: 'v1' });
    apiFetchMock.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Recheck' }));
    await waitFor(() => {
      const call = apiFetchMock.mock.calls.find(c => String(c[0]).includes('release-notes'));
      expect(call?.[0]).toBe('/fleet/update-status/release-notes?recheck=true');
    });
  });

  it('shows a checking spinner state', () => {
    render(<NodeUpdatesSheet {...baseProps({ checkingUpdates: true })} />);
    expect(screen.getByText('Checking for updates...')).toBeInTheDocument();
  });

  it('shows the empty state with no nodes', () => {
    render(<NodeUpdatesSheet {...baseProps({ updateStatuses: [] })} />);
    expect(screen.getByText('No nodes found.')).toBeInTheDocument();
  });

  it('triggers a per-node update from the Update button', () => {
    const triggerNodeUpdate = vi.fn();
    render(<NodeUpdatesSheet {...baseProps({ triggerNodeUpdate })} />);
    fireEvent.click(screen.getByRole('button', { name: /Update$/ }));
    expect(triggerNodeUpdate).toHaveBeenCalledWith(2);
  });

  it('filters the node table by the search box', () => {
    render(<NodeUpdatesSheet {...baseProps()} />);
    fireEvent.change(screen.getByPlaceholderText('Filter nodes...'), { target: { value: 'edge' } });
    expect(screen.getByText('Edge')).toBeInTheDocument();
    expect(screen.queryByText('Local')).not.toBeInTheDocument();
  });

  it('renders every mutating affordance for an admin', () => {
    render(<NodeUpdatesSheet {...baseProps({ isAdmin: true })} />);
    expect(screen.getByRole('button', { name: 'Recheck' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Update all/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Update$/ })).toBeInTheDocument();
    expect(screen.getByLabelText('Retry update')).toBeInTheDocument();
  });

  const DEV_STATUSES: NodeUpdateStatus[] = [
    { nodeId: 1, name: 'Local', type: 'local', version: '1.0.0', latestVersion: '1.1.0', online: true, updateAvailable: false, updateStatus: null, isDevImage: true, devBuildUpdateAvailable: true },
    { nodeId: 2, name: 'Edge', type: 'remote', version: '1.0.0', latestVersion: '1.1.0', online: true, updateAvailable: true, updateStatus: null },
  ];

  it('counts stable and dev availability separately in the summary and meta text', () => {
    render(<NodeUpdatesSheet {...baseProps({ updateStatuses: DEV_STATUSES })} />);
    // 2 total available (1 stable + 1 dev).
    expect(screen.getByText('2')).toBeInTheDocument();
  });

  it('does not light the changelog dot from a dev-only update', () => {
    const devOnly: NodeUpdateStatus[] = [
      { nodeId: 1, name: 'Local', type: 'local', version: '1.0.0', latestVersion: '1.1.0', online: true, updateAvailable: false, updateStatus: null, isDevImage: true, devBuildUpdateAvailable: true },
    ];
    render(<NodeUpdatesSheet {...baseProps({ updateStatuses: devOnly })} />);
    const changelogTab = screen.getByRole('tab', { name: /Changelog/ });
    expect(changelogTab.querySelector('.animate-ping')).toBeNull();
  });

  describe('unreachable nodes', () => {
    const DARK: NodeUpdateStatus = {
      nodeId: 4, name: 'Dark', type: 'remote', version: null, latestVersion: '1.1.0',
      online: false, updateAvailable: false, updateStatus: null,
    };

    // The Summary tile is the count above its label; scope to the summary grid
    // because a row badge can share the "Up to date" text with the tile.
    function summaryCount(label: string): string {
      const grid = document.querySelector('.grid-cols-4') as HTMLElement;
      const tile = within(grid).getByText(label).parentElement as HTMLElement;
      return tile.firstElementChild?.textContent ?? '';
    }

    it('shows an unreachable node as Offline instead of Up to date', () => {
      render(<NodeUpdatesSheet {...baseProps({ updateStatuses: [STATUSES[0], DARK] })} />);
      const row = screen.getByText('Dark').closest('.grid') as HTMLElement;
      expect(within(row).getByText('Offline')).toBeInTheDocument();
      expect(within(row).queryByText('Up to date')).not.toBeInTheDocument();
    });

    it('leaves an unreachable node out of every summary count', () => {
      render(<NodeUpdatesSheet {...baseProps({ updateStatuses: [STATUSES[0], DARK] })} />);
      expect(summaryCount('Up to date')).toBe('1');
      expect(summaryCount('Available')).toBe('0');
      expect(summaryCount('Updating')).toBe('0');
      expect(summaryCount('Failed')).toBe('0');
    });

    it('shows Offline beside Skipped, and leaves the node out of the counts, when an unreachable node has a skipped version', () => {
      const skipped: NodeUpdateStatus = { ...DARK, skipActive: true, skippedVersion: '1.1.0' };
      render(<NodeUpdatesSheet {...baseProps({ updateStatuses: [STATUSES[0], skipped] })} />);
      const row = screen.getByText('Dark').closest('.grid') as HTMLElement;
      expect(within(row).getByText('Offline')).toBeInTheDocument();
      const skippedPill = within(row).getByText(/Skipped\s*v?1\.1\.0/).closest('div');
      expect(skippedPill).toHaveClass('bg-muted', 'text-muted-foreground', 'hover:bg-muted');
      expect(skippedPill).not.toHaveClass('bg-primary', 'hover:bg-primary/80');
      expect(row).toHaveTextContent(/Skipped\s*v?1\.1\.0/);
      expect(within(row).queryByText('Up to date')).not.toBeInTheDocument();
      expect(summaryCount('Up to date')).toBe('1');
      expect(summaryCount('Available')).toBe('0');
      expect(summaryCount('Updating')).toBe('0');
      expect(summaryCount('Failed')).toBe('0');
    });

    // The status column is a fixed 160px, so a cell that cannot wrap overflows to
    // the left over the Latest column and clips it (v0.98.1 read as v0.98). jsdom
    // has no layout, so pin `flex-wrap` on representative rows that stack several
    // controls, plus the hint's `basis-0` that keeps the common one-line row one line.
    it.each([
      ['offline, skipped, Compose reapply unavailable', { ...DARK, skipActive: true, skippedVersion: '1.1.0', canReapplyCompose: false }, ['Offline', /Skipped\s*v?1\.1\.0/, 'Unskip', 'Reapply unavailable']],
      ['offline, skipped', { ...DARK, skipActive: true, skippedVersion: '1.1.0' }, ['Offline', /Skipped\s*v?1\.1\.0/, 'Unskip']],
      ['online, skipped, Compose reapply unavailable', { ...DARK, online: true, version: '1.0.0', skipActive: true, skippedVersion: '1.1.0', canReapplyCompose: false }, [/Skipped\s*v?1\.1\.0/, 'Unskip', 'Reapply unavailable']],
      ['update available, Compose reapply unavailable', { ...DARK, online: true, version: '1.0.0', updateAvailable: true, canReapplyCompose: false }, ['Update', 'Reapply unavailable', 'Skip']],
      ['up to date, Compose reapply unavailable', { ...DARK, online: true, version: '1.1.0', canReapplyCompose: false }, ['Up to date', 'Reapply unavailable']],
    ] as const)('lets the status cell wrap instead of covering the Latest column: %s', (_label, status, stacked) => {
      render(<NodeUpdatesSheet {...baseProps({ updateStatuses: [STATUSES[0], status as NodeUpdateStatus] })} />);
      const row = screen.getByText('Dark').closest('.grid') as HTMLElement;
      const cell = row.lastElementChild as HTMLElement;
      expect(cell).toHaveClass('flex-wrap');
      for (const part of stacked) {
        expect(within(cell).getByText(part)).toBeInTheDocument();
      }
      const hint = within(cell).queryByText('Reapply unavailable');
      if (hint) expect(hint).toHaveClass('basis-0');
    });

    it('explains an unavailable Reapply with the bounded reason', () => {
      render(<NodeUpdatesSheet {...baseProps({
        updateStatuses: [{
          ...DARK,
          online: true,
          version: '1.1.0',
          canReapplyCompose: false,
          reapplyUnavailableReason: 'not_compose_managed',
        }],
      })} />);
      expect(screen.getByText('Reapply unavailable')).toHaveAttribute(
        'title',
        'Dark is not managed by Docker Compose, so it cannot recreate itself from a Compose file. Deploy Sencho from a Docker Compose project so its container carries the Compose labels.',
      );
    });

    it('falls back to a generic sentence when the hub reported no reason', () => {
      render(<NodeUpdatesSheet {...baseProps({
        updateStatuses: [{
          ...DARK,
          online: true,
          version: '1.1.0',
          canReapplyCompose: false,
          reapplyUnavailableReason: null,
        }],
      })} />);
      expect(screen.getByText('Reapply unavailable')).toHaveAttribute(
        'title',
        'Sencho could not confirm that this node can recreate its own Compose configuration.',
      );
    });

    it.each([
      ['updating', 'Updating'],
      ['failed', 'Failed'],
    ] as const)('keeps the %s badge and its summary count, not Offline, on an unreachable node', (updateStatus, badge) => {
      render(<NodeUpdatesSheet {...baseProps({ updateStatuses: [{ ...DARK, updateStatus }] })} />);
      const row = screen.getByText('Dark').closest('.grid') as HTMLElement;
      expect(within(row).getByText(badge)).toBeInTheDocument();
      expect(within(row).queryByText('Offline')).not.toBeInTheDocument();
      expect(summaryCount(badge)).toBe('1');
    });
  });

  it('lights the changelog dot from a stable-only update', () => {
    render(<NodeUpdatesSheet {...baseProps()} />);
    const changelogTab = screen.getByRole('tab', { name: /Changelog/ });
    expect(changelogTab.querySelector('.animate-ping')).not.toBeNull();
  });

  it('does not show the per-row Up to date badge for a dev row with a build available', () => {
    render(<NodeUpdatesSheet {...baseProps({ updateStatuses: DEV_STATUSES })} />);
    const row = screen.getByText('Local').closest('.grid') as HTMLElement;
    // The summary section always renders a static "Up to date" category
    // label regardless of count, so this must be scoped to the row itself.
    expect(within(row).queryByText('Up to date')).not.toBeInTheDocument();
  });

  it('shows Integration build instead of a stable version in the Latest column for a dev row', () => {
    render(<NodeUpdatesSheet {...baseProps({ updateStatuses: DEV_STATUSES })} />);
    expect(screen.getByText('Integration build')).toBeInTheDocument();
  });

  it('shows the Update action for an admin on a dev-available row', () => {
    const triggerNodeUpdate = vi.fn();
    render(<NodeUpdatesSheet {...baseProps({ updateStatuses: DEV_STATUSES, triggerNodeUpdate })} />);
    const buttons = screen.getAllByRole('button', { name: /Update$/ });
    // One for the dev row (nodeId 1), one for the stable row (nodeId 2).
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]);
    expect(triggerNodeUpdate).toHaveBeenCalledWith(1);
  });

  it('shows the read-only Available badge for a non-admin on a dev-available row', () => {
    render(<NodeUpdatesSheet {...baseProps({ updateStatuses: DEV_STATUSES, isAdmin: false })} />);
    expect(screen.getAllByText('Available').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /Update$/ })).not.toBeInTheDocument();
  });

  it('excludes a dev row from Update all and Skip (both remain stable-only)', () => {
    render(<NodeUpdatesSheet {...baseProps({ updateStatuses: DEV_STATUSES })} />);
    // Only the remote stable row (nodeId 2) counts toward Update all.
    expect(screen.getByRole('button', { name: 'Update all (1)' })).toBeInTheDocument();
    // Skip requires updateAvailable (stable), which is false for the dev row,
    // so it never renders one, even though the stable "Edge" row legitimately
    // gets one in this same fixture.
    const devRow = screen.getByText('Local').closest('.grid') as HTMLElement;
    expect(within(devRow).queryByRole('button', { name: 'Skip' })).not.toBeInTheDocument();
    const stableRow = screen.getByText('Edge').closest('.grid') as HTMLElement;
    expect(within(stableRow).getByRole('button', { name: 'Skip' })).toBeInTheDocument();
  });

  it('toasts when a recheck is throttled by the server (rechecked:false)', async () => {
    apiFetchMock.mockResolvedValue({ ok: true, json: async () => ({ rechecked: false }) });
    render(<NodeUpdatesSheet {...baseProps({ isAdmin: true })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Recheck' }));
    await waitFor(() => expect(toast.info).toHaveBeenCalled());
    expect(apiFetchMock).toHaveBeenCalledWith(
      '/fleet/update-status?recheck=true',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('surfaces an error when the recheck fails (non-ok response, and by symmetry a thrown failure)', async () => {
    // apiFetch only throws on 401/network; HTTP errors land as res.ok === false.
    // Both the else branch (this case) and the catch branch raise the same
    // toast.error, so this exercises the user-facing failure toast. The thrown
    // path is not driven through the click here because this repo's test harness
    // re-surfaces a rejected Error flowing through a React event handler as a
    // test failure even when the handler catches it.
    apiFetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    render(<NodeUpdatesSheet {...baseProps({ isAdmin: true })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Recheck' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('does not toast when a recheck actually refreshed (rechecked:true)', async () => {
    const fetchUpdateStatus = vi.fn(async () => {});
    apiFetchMock.mockResolvedValue({ ok: true, json: async () => ({ rechecked: true }) });
    render(<NodeUpdatesSheet {...baseProps({ isAdmin: true, fetchUpdateStatus })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Recheck' }));
    await waitFor(() => expect(fetchUpdateStatus).toHaveBeenCalled());
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('hides the Update button and shows a Pinned badge when updateBlocked', () => {
    const blocked: NodeUpdateStatus = {
      ...STATUSES[1],
      updateBlocked: true,
      updateBlockedReason: 'Digest pin blocks automatic update.',
    };
    render(<NodeUpdatesSheet {...baseProps({ updateStatuses: [STATUSES[0], blocked, STATUSES[2]] })} />);
    const pinned = screen.getByText('Pinned').closest('div');
    expect(pinned).toHaveClass('h-5', 'bg-muted', 'text-muted-foreground', 'hover:bg-muted');
    expect(pinned).not.toHaveClass('bg-primary', 'hover:bg-primary/80');
    expect(screen.queryByRole('button', { name: /Update$/ })).not.toBeInTheDocument();
  });

  it('hides every mutating affordance for a non-admin but keeps the read-only table', () => {
    render(<NodeUpdatesSheet {...baseProps({ isAdmin: false })} />);
    // Read-only status remains visible
    expect(screen.getByText('Local')).toBeInTheDocument();
    expect(screen.getByText('Edge')).toBeInTheDocument();
    expect(screen.getByText('Db')).toBeInTheDocument();
    // 'Available' appears once as the summary stat label; for a non-admin the
    // per-row read-only badge adds a second occurrence in place of the button.
    expect(screen.getAllByText('Available')).toHaveLength(2);
    // No mutate controls
    expect(screen.queryByRole('button', { name: 'Recheck' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Update all/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Update$/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Retry update')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^Dismiss: /)).not.toBeInTheDocument();
  });

  it('shows an icon-only Reapply control on an up-to-date Compose-managed node', () => {
    const triggerNodeReapply = vi.fn();
    const statuses: NodeUpdateStatus[] = [
      {
        nodeId: 1,
        name: 'Local',
        type: 'local',
        version: '1.1.0',
        latestVersion: '1.1.0',
        online: true,
        updateAvailable: false,
        updateStatus: null,
        canReapplyCompose: true,
      },
    ];
    render(<NodeUpdatesSheet {...baseProps({ updateStatuses: statuses, triggerNodeReapply })} />);
    expect(screen.queryByRole('button', { name: /Update$/ })).not.toBeInTheDocument();
    const reapply = screen.getByRole('button', { name: /^Reapply configuration: / });
    expect(reapply).not.toHaveTextContent(/Reapply configuration/);
    fireEvent.click(reapply);
    expect(triggerNodeReapply).toHaveBeenCalledWith(1);
  });
});
