/**
 * Global Logs must classify and paint rows by their parsed level, not by the
 * stream they arrived on. PruneMate writes a per-minute heartbeat to stderr;
 * that line is informational and must not inflate the ERRORS tile or render
 * in the destructive palette, while real stderr errors keep the error styling.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as NodeContext from '@/context/NodeContext';

vi.mock('@/context/NodeContext');
vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));

import { apiFetch } from '@/lib/api';
import { GlobalObservabilityView } from '../GlobalObservabilityView';

const mockedFetch = apiFetch as unknown as ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

type Fixture = {
  stackName: string;
  containerName: string;
  source: 'STDOUT' | 'STDERR';
  level: 'INFO' | 'WARN' | 'ERROR';
  message: string;
  timestampMs: number;
};

const heartbeat: Fixture = {
  stackName: 'prunemate',
  containerName: 'prunemate',
  source: 'STDERR',
  level: 'INFO',
  message: '[2026-12-06T21:00:00+01:00] Heartbeat: scheduler is alive.',
  timestampMs: Date.now() - 2_000,
};

const explicitInfo: Fixture = {
  stackName: 'prunemate',
  containerName: 'prunemate',
  source: 'STDERR',
  level: 'INFO',
  message: '[INFO] Background sync complete',
  timestampMs: Date.now() - 1_500,
};

const realError: Fixture = {
  stackName: 'prunemate',
  containerName: 'prunemate',
  source: 'STDERR',
  level: 'ERROR',
  message: 'Traceback (most recent call last):',
  timestampMs: Date.now() - 1_000,
};

function messageElement(text: string): HTMLElement {
  return screen.getByText(text);
}

function rowOf(text: string): HTMLElement {
  const row = messageElement(text).parentElement;
  if (!row) throw new Error('log row not found');
  return row;
}

function tileValue(kicker: string): string {
  const tile = screen.getByText(kicker).parentElement;
  if (!tile) throw new Error(`tile ${kicker} not found`);
  return within(tile).getAllByText(/\d+/)[0]?.textContent ?? '';
}

function infoDotOf(text: string): HTMLElement {
  const dot = rowOf(text).querySelector('span[aria-hidden="true"]');
  if (!dot) throw new Error('level dot not found');
  return dot as HTMLElement;
}

beforeEach(() => {
  vi.mocked(NodeContext.useNodes).mockReturnValue({
    activeNode: { id: 1, type: 'local', name: 'hub' },
  } as unknown as ReturnType<typeof NodeContext.useNodes>);
  // Force the polling fallback: the component catches a failed EventSource
  // construction and starts fetching the snapshot endpoint.
  vi.stubGlobal('EventSource', class {
    constructor() {
      throw new Error('EventSource unavailable in tests');
    }
  });
  mockedFetch.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function renderWith(entries: Fixture[]) {
  mockedFetch.mockImplementation(async (url: string) => {
    if (url === '/stacks') return jsonResponse(['prunemate']);
    if (url === '/logs/global') return jsonResponse(entries);
    throw new Error(`unexpected fetch ${url}`);
  });
  const view = render(<GlobalObservabilityView />);
  await waitFor(() => expect(messageElement(entries[0].message)).toBeInTheDocument(), { timeout: 3000 });
  return view;
}

describe('GlobalObservabilityView log rows', () => {
  it('renders an un-prefixed STDERR INFO heartbeat neutrally with the INFO dot and no error count', async () => {
    await renderWith([heartbeat]);

    const text = messageElement(heartbeat.message);
    expect(text.className).toContain('text-stat-value/90');
    expect(text.className).not.toContain('text-destructive');

    expect(infoDotOf(heartbeat.message).className).toContain('bg-success/80');
    expect(rowOf(heartbeat.message).className).not.toContain('bg-destructive');
    expect(tileValue('ERRORS')).toBe('0');
  });

  it('renders an explicit [INFO] STDERR line neutrally rather than destructive', async () => {
    await renderWith([explicitInfo]);

    const text = messageElement(explicitInfo.message);
    expect(text.className).toContain('text-stat-value/90');
    expect(text.className).not.toContain('text-destructive');
    expect(tileValue('ERRORS')).toBe('0');
  });

  it('keeps ERROR styling and the error count for a real STDERR traceback', async () => {
    await renderWith([realError]);

    const text = messageElement(realError.message);
    expect(text.className).toContain('text-destructive/90');
    expect(infoDotOf(realError.message).className).toContain('bg-destructive');
    expect(tileValue('ERRORS')).toBe('1');
  });

  it('counts only real errors when INFO and ERROR lines share the STDERR stream', async () => {
    await renderWith([heartbeat, realError]);

    expect(tileValue('ERRORS')).toBe('1');
    expect(messageElement(heartbeat.message).className).not.toContain('text-destructive');
    expect(messageElement(realError.message).className).toContain('text-destructive/90');
  });

  it('keeps the stream filter accurate for STDERR INFO lines', async () => {
    const user = userEvent.setup();
    await renderWith([heartbeat, realError]);

    // Err keeps both stderr rows; Out hides them until All is restored.
    await user.click(screen.getByRole('radio', { name: 'Err' }));
    expect(screen.getByText(heartbeat.message)).toBeInTheDocument();
    expect(screen.getByText(realError.message)).toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'Out' }));
    expect(screen.queryByText(heartbeat.message)).not.toBeInTheDocument();
    expect(screen.queryByText(realError.message)).not.toBeInTheDocument();

    const streamGroup = screen.getByRole('radiogroup', { name: 'Stream filter' });
    await user.click(within(streamGroup).getByRole('radio', { name: 'All' }));
    expect(screen.getByText(heartbeat.message)).toBeInTheDocument();
    expect(screen.getByText(realError.message)).toBeInTheDocument();
  });

  it('filters by parsed level, so an INFO stderr row appears under Info and not Error', async () => {
    const user = userEvent.setup();
    await renderWith([heartbeat, realError]);

    await user.click(screen.getByRole('radio', { name: 'Info' }));
    expect(screen.getByText(heartbeat.message)).toBeInTheDocument();
    expect(screen.queryByText(realError.message)).not.toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'Error' }));
    expect(screen.queryByText(heartbeat.message)).not.toBeInTheDocument();
    expect(screen.getByText(realError.message)).toBeInTheDocument();
  });
});
