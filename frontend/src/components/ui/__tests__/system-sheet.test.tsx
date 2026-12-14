import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { RefreshCw } from 'lucide-react';
import { SystemSheet, type SystemSheetAction } from '../system-sheet';
import { DURATION_BASE_MS } from '@/hooks/useVisualBusy';

function sheetWith(action: SystemSheetAction) {
  return (
    <SystemSheet open onOpenChange={vi.fn()} crumb={['Stack', 'web']} name="web" secondaryActions={[action]}>
      body
    </SystemSheet>
  );
}

describe('SystemSheet toolbar busy feedback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('locks a pending action at once without spinning yet', () => {
    render(sheetWith({ label: 'Pulling', onClick: vi.fn(), icon: RefreshCw, pending: true }));
    const button = screen.getByRole('button', { name: 'Pulling' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button.querySelector('svg')).not.toHaveClass('animate-spin');
  });

  it('spins the action\'s own icon once the work outlasts the busy delay', () => {
    render(sheetWith({ label: 'Pulling', onClick: vi.fn(), icon: RefreshCw, pending: true }));
    act(() => {
      vi.advanceTimersByTime(DURATION_BASE_MS);
    });
    const icon = screen.getByRole('button', { name: 'Pulling' }).querySelector('svg');
    expect(icon).toHaveClass('animate-spin');
    expect(icon).toHaveClass('lucide-refresh-cw');
  });

  it('leaves an idle action enabled, unbusy, and still', () => {
    render(sheetWith({ label: 'Pull now', onClick: vi.fn(), icon: RefreshCw }));
    act(() => {
      vi.advanceTimersByTime(DURATION_BASE_MS);
    });
    const button = screen.getByRole('button', { name: 'Pull now' });
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute('aria-busy');
    expect(button.querySelector('svg')).not.toHaveClass('animate-spin');
  });
});

describe('SystemSheet header targets', () => {
  it('grows the toolbar action and close control to 44px on a phone', () => {
    render(
      <SystemSheet open onOpenChange={vi.fn()} crumb={['Stack', 'web']} name="web" secondaryActions={[{ label: 'Refresh', onClick: vi.fn() }]}>
        body
      </SystemSheet>,
    );

    expect(screen.getByRole('button', { name: 'Refresh' }).className).toContain('max-md:min-h-11');
    const close = screen.getByRole('button', { name: 'Close' });
    expect(close.className).toContain('max-md:min-h-11');
    expect(close.className).toContain('max-md:min-w-11');
  });

  it('reserves room below md for the larger close target and hides the ESC keycap', () => {
    render(
      <SystemSheet open onOpenChange={vi.fn()} crumb={['Stack', 'web']} name="web">
        body
      </SystemSheet>,
    );

    const band = screen.getByRole('navigation', { name: 'Sheet location' }).closest('div');
    expect(band?.className).toContain('max-md:pr-20');
    expect(screen.getByText('ESC').className).toContain('max-md:hidden');
  });
});

describe('SystemSheet breadcrumb', () => {
  it('wraps a long breadcrumb and keeps it clear of the ESC keycap instead of running under it', () => {
    render(
      <SystemSheet open onOpenChange={vi.fn()} crumb={['Networking', 'Public exposure', 'Cloudflare']} name="Connect an account">
        body
      </SystemSheet>,
    );
    const nav = screen.getByRole('navigation', { name: 'Sheet location' });
    // jsdom has no layout, so the guard is the classes that make the row wrap and reserve the keycap's room.
    expect(nav).toHaveClass('flex-wrap');
    expect(nav).toHaveClass('pr-7');
  });
});

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'logs', label: 'Logs', count: 3 },
  { id: 'events', label: 'Events' },
];

function TabbedSheet({ noScroll = false }: { noScroll?: boolean }) {
  const [active, setActive] = useState('overview');
  return (
    <SystemSheet
      open
      onOpenChange={vi.fn()}
      crumb={['Stack', 'web']}
      name="web"
      tabs={TABS}
      activeTab={active}
      onTabChange={setActive}
      noScroll={noScroll}
    >
      <p>body for {active}</p>
    </SystemSheet>
  );
}

describe.each([false, true])('SystemSheet tabs semantics (noScroll=%s)', (noScroll) => {
  it('exposes tablist, tabs and a tabpanel linked by id', () => {
    render(<TabbedSheet noScroll={noScroll} />);
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(3);
    const panel = screen.getByRole('tabpanel');
    expect(panel.id).toBeTruthy();
    expect(panel).toHaveTextContent('body for overview');
    for (const tab of tabs) {
      expect(tab.id).toBeTruthy();
      expect(tab.getAttribute('aria-controls')).toBeTruthy();
      }
    expect(panel).toHaveAttribute('aria-labelledby', screen.getByRole('tab', { name: 'Overview' }).id);
    expect(new Set(tabs.map((t) => t.id)).size).toBe(3);
  });

  it('follows the active tab with aria-labelledby and aria-selected', () => {
    render(<TabbedSheet noScroll={noScroll} />);
    const logs = screen.getByRole('tab', { name: /Logs/ });
    fireEvent.click(logs);
    expect(logs).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', logs.id);
  });

  it('uses a roving tabindex', () => {
    render(<TabbedSheet noScroll={noScroll} />);
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('tab', { name: /Logs/ })).toHaveAttribute('tabindex', '-1');
    expect(screen.getByRole('tab', { name: 'Events' })).toHaveAttribute('tabindex', '-1');
    fireEvent.click(screen.getByRole('tab', { name: 'Events' }));
    expect(screen.getByRole('tab', { name: 'Events' })).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('tabindex', '-1');
  });

  it('moves with ArrowRight and ArrowLeft, wrapping, and focuses the new tab', () => {
    render(<TabbedSheet noScroll={noScroll} />);
    const overview = screen.getByRole('tab', { name: 'Overview' });
    const logs = screen.getByRole('tab', { name: /Logs/ });
    const events = screen.getByRole('tab', { name: 'Events' });
    overview.focus();

    fireEvent.keyDown(overview, { key: 'ArrowRight' });
    expect(logs).toHaveAttribute('aria-selected', 'true');
    expect(logs).toHaveFocus();

    fireEvent.keyDown(logs, { key: 'ArrowRight' });
    expect(events).toHaveFocus();

    fireEvent.keyDown(events, { key: 'ArrowRight' });
    expect(overview).toHaveAttribute('aria-selected', 'true');
    expect(overview).toHaveFocus();

    fireEvent.keyDown(overview, { key: 'ArrowLeft' });
    expect(events).toHaveAttribute('aria-selected', 'true');
    expect(events).toHaveFocus();

    fireEvent.keyDown(events, { key: 'ArrowLeft' });
    expect(logs).toHaveFocus();
  });

  it('jumps to the first and last tab with Home and End', () => {
    render(<TabbedSheet noScroll={noScroll} />);
    const overview = screen.getByRole('tab', { name: 'Overview' });
    const events = screen.getByRole('tab', { name: 'Events' });
    overview.focus();
    fireEvent.keyDown(overview, { key: 'End' });
    expect(events).toHaveAttribute('aria-selected', 'true');
    expect(events).toHaveFocus();
    fireEvent.keyDown(events, { key: 'Home' });
    expect(overview).toHaveAttribute('aria-selected', 'true');
    expect(overview).toHaveFocus();
  });

  it('ignores unrelated keys', () => {
    render(<TabbedSheet noScroll={noScroll} />);
    const overview = screen.getByRole('tab', { name: 'Overview' });
    overview.focus();
    fireEvent.keyDown(overview, { key: 'a' });
    expect(overview).toHaveAttribute('aria-selected', 'true');
  });
});

describe('SystemSheet without tabs', () => {
  it('renders no tablist or tabpanel', () => {
    render(
      <SystemSheet open onOpenChange={vi.fn()} crumb={['Stack', 'web']} name="web">
        body
      </SystemSheet>,
    );
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('tabpanel')).toBeNull();
  });
});

describe('SystemSheet tabs linkage and keyboard entry', () => {
  it('names the tablist, defaulting to "Sheet sections"', () => {
    const { unmount } = render(<TabbedSheet />);
    expect(screen.getByRole('tablist', { name: 'Sheet sections' })).toBeInTheDocument();
    unmount();
    render(
      <SystemSheet open onOpenChange={vi.fn()} crumb={['a']} name="n" tabs={TABS} tabsLabel="Route details">
        x
      </SystemSheet>,
    );
    expect(screen.getByRole('tablist', { name: 'Route details' })).toBeInTheDocument();
  });

  it('gives each tab its own panel id, resolving in the document', () => {
    render(<TabbedSheet />);
    const ids = screen.getAllByRole('tab').map((tab) => tab.getAttribute('aria-controls'));
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) {
      const panel = document.getElementById(id as string);
      expect(panel).not.toBeNull();
      expect(panel).toHaveAttribute('role', 'tabpanel');
    }
    const active = document.getElementById(ids[0] as string) as HTMLElement;
    expect(active).not.toHaveAttribute('hidden');
    expect(active).toHaveTextContent('body for overview');
    const inactive = document.getElementById(ids[1] as string) as HTMLElement;
    expect(inactive).toHaveAttribute('hidden');
    expect(inactive).toBeEmptyDOMElement();
  });

  it('makes the active read-only panel a Tab stop', () => {
    render(<TabbedSheet />);
    expect(screen.getByRole('tabpanel')).toHaveAttribute('tabindex', '0');
  });

  it('keeps focus on the selected tab when the caller refuses the change', async () => {
    const onTabChange = vi.fn();
    render(
      <SystemSheet open onOpenChange={vi.fn()} crumb={['a']} name="n" tabs={TABS} activeTab="overview" onTabChange={onTabChange}>
        x
      </SystemSheet>,
    );
    const overview = screen.getByRole('tab', { name: 'Overview' });
    overview.focus();
    fireEvent.keyDown(overview, { key: 'ArrowRight' });
    expect(onTabChange).toHaveBeenCalledWith('logs');
    await act(async () => {
      await Promise.resolve();
    });
    expect(overview).toHaveFocus();
    expect(screen.getByRole('tab', { name: /Logs/ })).not.toHaveFocus();
    expect(overview).toHaveAttribute('aria-selected', 'true');
  });
});

describe('SystemSheet shared body across tab switches', () => {
  it('keeps stateful body UI mounted when the active tab changes', () => {
    function Body() {
      const [text, setText] = useState('');
      return <input aria-label="note" value={text} onChange={(e) => setText(e.target.value)} />;
    }
    function Host() {
      const [active, setActive] = useState('overview');
      return (
        <SystemSheet open onOpenChange={vi.fn()} crumb={['a']} name="n" tabs={TABS} activeTab={active} onTabChange={setActive}>
          <Body />
        </SystemSheet>
      );
    }
    render(<Host />);
    const input = screen.getByLabelText('note') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'draft' } });
    fireEvent.click(screen.getByRole('tab', { name: /Logs/ }));
    expect(screen.getByLabelText('note')).toBe(input);
    expect(input.value).toBe('draft');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', screen.getByRole('tab', { name: /Logs/ }).id);
    fireEvent.click(screen.getByRole('tab', { name: 'Events' }));
    expect(screen.getByLabelText('note')).toBe(input);
    for (const tab of screen.getAllByRole('tab')) {
      expect(document.getElementById(tab.getAttribute('aria-controls') as string)).not.toBeNull();
    }
  });
});
