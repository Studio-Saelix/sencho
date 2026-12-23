/**
 * Unit tests for TerminalComponent's WebSocket URL construction, specifically
 * that a captured `nodeId` prop binds the socket to that node (number, or null
 * for local) and that an absent prop falls back to the active node. This is the
 * progress-stream half of keeping a deploy bound to the node it started on.
 */
import { render, waitFor, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The real loader pulls the ~660 KB xterm chunk; stub it so init resolves
// synchronously with no-op terminal/addons and the socket is built immediately.
vi.mock('@/lib/xtermLoader', () => {
  class FakeTerminal {
    loadAddon() {}
    open() {}
    attachCustomKeyEventHandler() {}
    write() {}
    dispose() {}
  }
  class FakeFit { fit() {} }
  class FakeSearch { findNext() {} findPrevious() {} }
  class FakeSerialize { serialize() { return ''; } }
  return {
    loadXtermModules: vi.fn().mockResolvedValue({
      Terminal: FakeTerminal,
      FitAddon: FakeFit,
      SearchAddon: FakeSearch,
      SerializeAddon: FakeSerialize,
    }),
  };
});
vi.mock('@/lib/terminalTheme', () => ({ buildXtermTheme: () => ({}) }));

import TerminalComponent from '../Terminal';
import { CONTAINER_LOOKUP_MS } from '@/lib/logStream';

class MockWS {
  static instances: MockWS[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((e?: unknown) => void) | null = null;
  send = vi.fn();
  close = vi.fn();
  addEventListener = vi.fn();
  constructor(url: string) { this.url = url; MockWS.instances.push(this); }
  static reset() { MockWS.instances = []; }
}

beforeEach(() => {
  MockWS.reset();
  vi.stubGlobal('WebSocket', MockWS);
  localStorage.setItem('sencho-active-node', '9');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.removeItem('sencho-active-node');
  vi.clearAllMocks();
});

// Mount and resolve the socket URL. Init runs after a 50ms timer + the async
// loader, so poll until the socket is constructed rather than racing it.
async function urlFor(props: { nodeId?: number | null; stackName?: string }): Promise<string> {
  render(<TerminalComponent deploySessionId="sess-1" {...props} />);
  await waitFor(() => expect(MockWS.instances.length).toBeGreaterThan(0));
  return MockWS.instances[0].url;
}

describe('TerminalComponent WebSocket URL', () => {
  it('binds the generic stream to an explicit numeric nodeId, overriding the active node', async () => {
    const url = await urlFor({ nodeId: 7 });
    expect(url).toContain('/ws?nodeId=7');
  });

  it('omits the nodeId query when nodeId is null (local), even with an active node set', async () => {
    const url = await urlFor({ nodeId: null });
    expect(url).toMatch(/\/ws$/);
    expect(url).not.toContain('nodeId=');
  });

  it('falls back to the active node when no nodeId prop is given', async () => {
    const url = await urlFor({});
    expect(url).toContain('/ws?nodeId=9');
  });

  it('binds the stack-logs stream to the captured nodeId', async () => {
    const url = await urlFor({ nodeId: 7, stackName: 'web' });
    expect(url).toContain('/api/stacks/web/logs?nodeId=7');
  });

  it('omits the nodeId query on the stack-logs stream when nodeId is null', async () => {
    const url = await urlFor({ nodeId: null, stackName: 'web' });
    expect(url).toMatch(/\/api\/stacks\/web\/logs$/);
    expect(url).not.toContain('nodeId=');
  });

  it('falls back to the active node on the stack-logs stream when no nodeId prop is given', async () => {
    const url = await urlFor({ stackName: 'web' });
    expect(url).toContain('/api/stacks/web/logs?nodeId=9');
  });
});

describe('TerminalComponent leaving a stack log stream', () => {
  const LINE = '\x1b[36mweb\x1b[0m | 2026-01-01T10:00:00.000000000Z up\r\n';
  const NOTICE = '\r\n\x1b[33m[Sencho] No containers found. Waiting for activity...\x1b[0m\r\n';

  it.each([
    ['at once on a first stream', false, [], true],
    ['once the node has found the containers of a restarted stream', true, [], false],
    ['at once when a restarted stream shows a line', true, [LINE], true],
    ['once the node has found the containers after a notice', false, [LINE, NOTICE], false],
  ])('closes it %s', async (_label, nodeLooking, messages, closedAtOnce) => {
    const onContainerLine = vi.fn();
    const { unmount } = render(<TerminalComponent stackName="web" nodeLooking={nodeLooking} onContainerLine={onContainerLine} />);
    await waitFor(() => expect(MockWS.instances.length).toBeGreaterThan(0));
    const [socket] = MockWS.instances;
    messages.forEach((data) => socket.onmessage?.({ data }));
    expect(onContainerLine).toHaveBeenCalledTimes(messages.filter((data) => data === LINE).length);

    unmount();
    expect(socket.close).toHaveBeenCalledTimes(closedAtOnce ? 1 : 0);
    if (closedAtOnce) return;
    const [, onMessage] = socket.addEventListener.mock.calls[0];
    onMessage({ data: LINE });
    expect(socket.close).toHaveBeenCalled();
  });
});

describe('TerminalComponent leaving after the longest look', () => {
  it.each([
    ['closes a silent stream at once', false],
    ['holds a stream whose node began to look again', true],
  ])('%s', async (_label, looksAgain) => {
    const { rerender, unmount } = render(<TerminalComponent stackName="web" nodeLooking />);
    await waitFor(() => expect(MockWS.instances.length).toBeGreaterThan(0));
    const [socket] = MockWS.instances;
    const later = Date.now() + CONTAINER_LOOKUP_MS;
    const now = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      if (looksAgain) socket.onmessage?.({ data: '\x1b[33m[Sencho] Log stream ended. Waiting for container activity...\x1b[0m\r\n' });
      rerender(<TerminalComponent stackName="web" nodeLooking={false} />);
      unmount();
      expect(socket.close).toHaveBeenCalledTimes(looksAgain ? 0 : 1);
    } finally {
      now.mockRestore();
    }
  });
});

describe('TerminalComponent WebSocket error logging', () => {
  it('logs a fixed diagnostic message without the raw event object and still calls onError', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onError = vi.fn();

    render(<TerminalComponent deploySessionId="sess-1" nodeId={7} onError={onError} />);
    await waitFor(() => expect(MockWS.instances.length).toBeGreaterThan(0));

    const rawEvent = {
      type: 'error',
      target: { url: 'wss://example.test/ws?nodeId=7&token=secret-value' },
    };
    MockWS.instances[0].onerror?.(rawEvent);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    const callArgs = errorSpy.mock.calls[0];
    expect(callArgs).toHaveLength(1);
    expect(typeof callArgs[0]).toBe('string');
    expect(callArgs[0]).toMatch(/live progress/i);
    expect(callArgs[0]).toMatch(/operation status/i);
    expect(callArgs[0]).not.toContain('wss://');
    expect(callArgs[0]).not.toContain('nodeId=');
    expect(callArgs[0]).not.toContain('secret-value');

    errorSpy.mockRestore();
  });
});
