import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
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
