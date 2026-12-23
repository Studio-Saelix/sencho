import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { EditorView } from '../EditorView';
import type { EditorViewProps } from '../EditorView';
import { CONTAINER_LOOKUP_MS } from '@/lib/logStream';

/**
 * The log pane opens a live stream on the node for as long as it is mounted, and
 * the node runs one `docker logs -f` per container for it. The container list
 * arrives after the pane is on screen, so these tests render the real pane and
 * count its connections while the list loads, changes and clears.
 */
vi.mock('@/lib/monacoLoader', () => ({ Editor: () => null }));
vi.mock('../editor-view-blocks', async (importOriginal) => ({
  ...await importOriginal<typeof import('../editor-view-blocks')>(),
  StackIdentityHeader: () => null,
  ContainersHealth: () => null,
}));
vi.mock('../../StackAnatomyPanel', () => ({ default: () => null }));
vi.mock('@/components/stack/AnatomyResizePane', () => ({
  AnatomyResizePane: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../StackOperationBanner', () => ({ StackOperationBanner: () => null }));
const { layout } = vi.hoisted(() => ({ layout: { mobile: false } }));
vi.mock('@/hooks/use-is-mobile', () => ({ useIsMobile: () => layout.mobile }));
vi.mock('../../Terminal', () => ({ default: RawTerminal }));
vi.mock('../../files/StackFileExplorer', () => ({ StackFileExplorer: () => null }));

class FakeSocket {
  static all: FakeSocket[] = [];
  static open = () => FakeSocket.all.filter((s) => !s.closed).map((s) => s.stack);
  closed = false;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (e: { data: string }) => void;
  private listeners: ((e: { data: string }) => void)[] = [];
  stack: string;
  constructor(url: string) {
    this.stack = /stacks\/([^/]+)\/logs/.exec(url)?.[1] ?? url;
    FakeSocket.all.push(this);
  }
  close() { this.closed = true; }
  addEventListener(_type: 'message', listener: (e: { data: string }) => void) { this.listeners.push(listener); }
  send(data: string) {
    act(() => {
      this.onmessage?.({ data });
      this.listeners.forEach((listener) => listener({ data }));
    });
  }
}

// The node prints the coloured container name in front of each line.
const LINE = '\x1b[36mapp\x1b[37m\x1b[0m | 2026-01-01T10:00:00.000000000Z INFO up\r\n';
/** The node has found the containers and streams the first of their lines. */
const nodeFindsContainers = () => FakeSocket.all.at(-1)!.send(LINE);

/** Stands in for the xterm view, which also holds one stream while mounted. */
function RawTerminal({ stackName, onContainerLine }: { stackName: string; onContainerLine?: () => void }) {
  useEffect(() => {
    const socket = new FakeSocket(`/api/stacks/${stackName}/logs`);
    socket.onmessage = () => onContainerLine?.();
    return () => socket.close();
  }, [stackName, onContainerLine]);
  return null;
}

const running = (...ids: string[]) => ids.map((id) => ({
  Id: id, Names: [`/${id}`], Service: id, State: 'running', Status: 'Up', Image: 'img',
})) as unknown as EditorViewProps['containers'];

const view = (over: Partial<EditorViewProps>) => {
  const props = {
    containersLoadStatus: 'success', stackName: 'duo', activeNode: null, containers: [], containerStats: {}, containerStatsError: null,
    content: '', envContent: '', envFiles: [], selectedEnvFile: '',
    backupInfo: { exists: false, timestamp: null }, gitSourcePendingMap: {}, notifications: [],
    loadingAction: null, activeTab: 'compose', editingCompose: false, logsMode: 'structured', logReloadKey: 0,
    can: () => true, trivy: { available: false }, setEditingCompose: vi.fn(), hasUnsavedChanges: () => false,
    ...over,
  } as unknown as EditorViewProps;
  return <EditorView {...props} />;
};

// A stack opens with an empty list that is still loading, not a known-empty one.
const loading: Partial<EditorViewProps> = { containers: [], containersLoadStatus: 'loading' };

describe('EditorView log stream', () => {
  beforeEach(() => {
    FakeSocket.all = [];
    layout.mobile = false;
    vi.stubGlobal('WebSocket', FakeSocket);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ['one container', { containers: running('app') }],
    ['several containers', { containers: running('app', 'proxy') }],
    ['one container of several declared services', {
      containers: running('app'),
      effectiveServices: [{ service: 'app' }, { service: 'proxy' }] as unknown as EditorViewProps['effectiveServices'],
    }],
  ])('opens one stream per visit when the list arrives with %s', (_label, loaded) => {
    const { rerender, unmount } = render(view(loading));
    rerender(view(loaded));
    expect(FakeSocket.all.map((s) => s.stack)).toEqual(['duo']);
    expect(FakeSocket.open()).toEqual(['duo']);

    unmount();
    expect(FakeSocket.open()).toEqual([]);
  });

  it('keeps the stream while the containers of a stack are reloaded', () => {
    const { rerender } = render(view({ containers: running('app', 'proxy') }));
    rerender(view(loading));
    rerender(view({ containers: running('app', 'proxy') }));
    rerender(view({ containers: running('app', 'proxy', 'db') }));
    expect(FakeSocket.all).toHaveLength(1);
  });

  // The node lists the containers when the stream starts and does not look again
  // while one of them is still logging.
  it.each([
    ['structured', false], ['raw', false], ['structured', true],
  ] as const)('restarts the stream once when an open stack gains a second container (%s, phone: %s)', (logsMode, mobile) => {
    layout.mobile = mobile;
    const { rerender } = render(view({ ...loading, logsMode }));
    rerender(view({ logsMode, containers: running('app') }));
    nodeFindsContainers();
    expect(FakeSocket.all).toHaveLength(1);

    rerender(view({ ...loading, logsMode }));
    rerender(view({ logsMode, containers: running('app', 'extra') }));
    rerender(view({ logsMode, containers: running('app', 'extra') }));
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.open()).toEqual(['duo']);
  });

  it('keeps the level filter and the paused state when the stream restarts', async () => {
    const send = (data: string) => FakeSocket.all.at(-1)!.send(data);
    const { rerender } = render(view({ containers: running('app') }));
    fireEvent.click(screen.getByRole('button', { name: 'warn' }));
    send('app | 2026-01-01T10:00:01.000000000Z WARN first');
    await screen.findByText('WARN first');
    const pane = screen.getByRole('region', { name: 'logs · duo' });
    pane.scrollTop = 100;
    fireEvent.wheel(pane, { deltaY: -100 });

    rerender(view({ containers: running('app', 'extra') }));
    expect(FakeSocket.all).toHaveLength(2);
    send('extra | 2026-01-01T10:00:02.000000000Z INFO second\nextra | 2026-01-01T10:00:02.000000000Z WARN third');
    await screen.findByText('WARN third');
    expect(screen.getByText('WARN first')).toBeInTheDocument();
    expect(screen.queryByText('INFO second')).toBeNull();
    expect(screen.getByRole('button', { name: 'resume follow' })).toBeInTheDocument();
  });

  // The node may look while only some of the containers run, and then follows
  // only those. Closing the stream before it has looked leaks on a 0.99.0 node.
  it.each([
    ['structured', false], ['raw', false], ['structured', true],
  ] as const)('restarts the stream once a stack taken down and up shows a line (%s, phone: %s)', (logsMode, mobile) => {
    layout.mobile = mobile;
    const { rerender } = render(view({ ...loading, logsMode }));
    rerender(view({ logsMode, containers: running('app', 'proxy') }));
    nodeFindsContainers();
    rerender(view({ logsMode, containers: [] }));
    rerender(view({ logsMode, containers: running('app') }));
    rerender(view({ logsMode, containers: running('app', 'proxy') }));
    expect(FakeSocket.all).toHaveLength(1);

    nodeFindsContainers();
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.open()).toEqual(['duo']);
    nodeFindsContainers();
    expect(FakeSocket.all).toHaveLength(2);
  });

  // A node on a slow disk lists containers it has not started, and follows only
  // those that run when it looks.
  it.each([false, true])('waits until every listed container has started, but not forever (phone: %s)', (mobile) => {
    layout.mobile = mobile;
    vi.useFakeTimers();
    const partly = [...running('app'), { ...running('proxy')[0], State: 'created' }] as EditorViewProps['containers'];
    const { rerender } = render(view({ containers: [] }));
    rerender(view({ containers: partly }));
    nodeFindsContainers();
    expect(FakeSocket.all).toHaveLength(1);
    rerender(view({ containers: running('app', 'proxy') }));
    expect(FakeSocket.all).toHaveLength(2);
    nodeFindsContainers();

    rerender(view({ containers: [] }));
    rerender(view({ containers: partly }));
    nodeFindsContainers();
    act(() => { vi.advanceTimersByTime(CONTAINER_LOOKUP_MS - 1); });
    expect(FakeSocket.all).toHaveLength(2);
    act(() => { vi.advanceTimersByTime(1); });
    expect(FakeSocket.all).toHaveLength(3);
    expect(FakeSocket.open()).toEqual(['duo']);
  });

  it('restarts the stream of a stack that logs nothing after the longest look', () => {
    vi.useFakeTimers();
    const { rerender } = render(view({ containers: [] }));
    FakeSocket.all[0].send('\x1b[33m[Sencho] No containers found. Waiting for activity...\x1b[0m\r\n');
    rerender(view({ containers: running('app', 'proxy') }));
    act(() => { vi.advanceTimersByTime(CONTAINER_LOOKUP_MS - 1); });
    expect(FakeSocket.all).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(1); });
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.open()).toEqual(['duo']);
  });

  it('restarts the stream of a stack that logs nothing each time it grows', () => {
    vi.useFakeTimers();
    const { rerender } = render(view({ containers: running('app') }));
    for (const streams of [2, 3]) {
      rerender(view({ containers: running('app') }));
      rerender(view({ containers: running('app', 'proxy') }));
      act(() => { vi.advanceTimersByTime(CONTAINER_LOOKUP_MS); });
      expect(FakeSocket.all).toHaveLength(streams);
      expect(FakeSocket.open()).toEqual(['duo']);
    }
  });

  it('restarts the stream each time such a stack grows while one of its containers never starts', () => {
    vi.useFakeTimers();
    const partly = [...running('app'), { ...running('proxy')[0], State: 'created' }] as EditorViewProps['containers'];
    const { rerender } = render(view({ containers: running('app') }));
    for (const streams of [2, 3]) {
      rerender(view({ containers: running('app') }));
      rerender(view({ containers: partly }));
      act(() => { vi.advanceTimersByTime(CONTAINER_LOOKUP_MS); });
      expect(FakeSocket.all).toHaveLength(streams);
      expect(FakeSocket.open()).toEqual(['duo']);
    }
  });

  it.each([
    ['the same containers', false, running('app', 'proxy'), running('app', 'proxy')],
    ['more containers', false, running('app'), running('app', 'proxy', 'db')],
    ['one container', false, running('app'), running('app')],
    ['the same containers', true, running('app', 'proxy'), running('app', 'proxy')],
  ])('restarts the stream once when the user reloads the open stack with %s (phone: %s)', (_label, mobile, before, after) => {
    layout.mobile = mobile;
    const { rerender } = render(view({ containers: before, logReloadKey: 3 }));
    nodeFindsContainers();
    expect(FakeSocket.all).toHaveLength(1);

    rerender(view({ ...loading, logReloadKey: 4 }));
    rerender(view({ containers: after, logReloadKey: 4 }));
    nodeFindsContainers();
    rerender(view({ containers: after, logReloadKey: 4 }));
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.open()).toEqual(['duo']);
  });

  it('opens one stream when a reload and another stack arrive together', () => {
    const { rerender } = render(view({ containers: running('app'), logReloadKey: 1 }));
    nodeFindsContainers();
    rerender(view({ ...loading, stackName: 'quad', logReloadKey: 2 }));
    nodeFindsContainers();
    expect(FakeSocket.all.map((s) => s.stack)).toEqual(['duo', 'quad']);
  });

  it('opens one stream for the next stack after the log of the last one was restarted', () => {
    const { rerender } = render(view({ containers: running('app'), logReloadKey: 1 }));
    nodeFindsContainers();
    rerender(view({ containers: running('app'), logReloadKey: 2 }));
    rerender(view({ ...loading, stackName: 'quad', logReloadKey: 2 }));
    rerender(view({ containers: running('app', 'proxy'), stackName: 'quad', logReloadKey: 2 }));
    nodeFindsContainers();
    expect(FakeSocket.all.map((s) => s.stack)).toEqual(['duo', 'duo', 'quad']);
  });

  it('does not carry a restart that is due over to the next stack', () => {
    const { rerender } = render(view({ containers: running('app') }));
    rerender(view({ containers: running('app', 'proxy') }));
    rerender(view({ ...loading, stackName: 'quad' }));
    rerender(view({ containers: running('app', 'proxy'), stackName: 'quad' }));
    nodeFindsContainers();
    expect(FakeSocket.all.map((s) => s.stack)).toEqual(['duo', 'quad']);
  });

  it('gives a container that was just added the whole wait to start', () => {
    vi.useFakeTimers();
    const partly = [...running('app'), { ...running('proxy')[0], State: 'created' }] as EditorViewProps['containers'];
    const { rerender } = render(view({ containers: running('app') }));
    act(() => { vi.advanceTimersByTime(CONTAINER_LOOKUP_MS - 1); });
    rerender(view({ containers: partly }));
    act(() => { vi.advanceTimersByTime(CONTAINER_LOOKUP_MS - 1); });
    expect(FakeSocket.all).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(1); });
    expect(FakeSocket.all).toHaveLength(2);
  });

  describe('leaving while the node looks for containers', () => {
    const leave = () => {
      const { rerender, unmount } = render(view({ containers: running('app') }));
      nodeFindsContainers();
      rerender(view({ containers: running('app', 'proxy') }));
      expect(FakeSocket.all).toHaveLength(2);
      unmount();
    };

    it('closes the stream as soon as the node has found the containers', () => {
      leave();
      const [, restarted] = FakeSocket.all;
      // The page may leave before the connection is up.
      restarted.onopen?.();
      expect(restarted.closed).toBe(false);
      restarted.send('\x1b[33m[Sencho] No containers found. Waiting for activity...\x1b[0m\r\n');
      expect(restarted.closed).toBe(false);
      restarted.send(LINE);
      expect(FakeSocket.open()).toEqual([]);
    });

    // The node reports the lost containers late, the container list at once.
    it.each([
      ['the node says it is waiting', (stream: FakeSocket) => {
        stream.send('\r\n\x1b[33m[Sencho] Log stream ended. Waiting for container activity...\x1b[0m\r\n');
      }],
      ['the container list is empty', (_stream: FakeSocket, rerender: (ui: ReactElement) => void) => {
        rerender(view({ containers: [] }));
        rerender(view({ containers: running('app') }));
      }],
    ])('holds a first stream after a take-down once %s', (_label, takeDown) => {
      const { rerender, unmount } = render(view({ containers: running('app') }));
      const [stream] = FakeSocket.all;
      stream.send(LINE);
      takeDown(stream, rerender);
      unmount();
      expect(stream.closed).toBe(false);
      stream.send(LINE);
      expect(stream.closed).toBe(true);
    });

    it('holds a stream that reconnected by itself', () => {
      vi.useFakeTimers();
      const { unmount } = render(view({ containers: running('app') }));
      nodeFindsContainers();
      act(() => { FakeSocket.all[0].onclose?.(); });
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(FakeSocket.all).toHaveLength(2);
      unmount();
      expect(FakeSocket.all[1].closed).toBe(false);
      nodeFindsContainers();
      expect(FakeSocket.all[1].closed).toBe(true);
    });

    it('holds a stream that reconnected just before the longest look had passed', () => {
      vi.useFakeTimers();
      const { rerender, unmount } = render(view({ containers: [] }));
      rerender(view({ containers: running('app') }));
      act(() => { vi.advanceTimersByTime(CONTAINER_LOOKUP_MS - 1_001); });
      act(() => { FakeSocket.all[0].onclose?.(); });
      act(() => { vi.advanceTimersByTime(1_000); });
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(FakeSocket.all).toHaveLength(2);
      unmount();
      expect(FakeSocket.all[1].closed).toBe(false);
      nodeFindsContainers();
      expect(FakeSocket.all[1].closed).toBe(true);
    });

    it('closes the stream after a while when nothing is logged', () => {
      vi.useFakeTimers();
      leave();
      expect(FakeSocket.open()).toEqual(['duo']);
      vi.advanceTimersByTime(CONTAINER_LOOKUP_MS);
      expect(FakeSocket.open()).toEqual([]);
    });
  });

  // Losing a container needs nothing. The one that comes back is new to the node.
  it('restarts the stream once when a container goes away and comes back', () => {
    const { rerender } = render(view({ containers: running('app', 'proxy') }));
    nodeFindsContainers();
    rerender(view({ containers: running('app') }));
    expect(FakeSocket.all).toHaveLength(1);
    rerender(view({ containers: running('app', 'proxy') }));
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.open()).toEqual(['duo']);
  });

  it.each([
    ['single', running('app')],
    ['multi', running('app', 'proxy')],
  ])('opens one stream per stack when switching from a %s-container stack', (_label, first) => {
    const { rerender } = render(view({ containers: first }));
    // The list clears before the next stack is shown, then fills again.
    rerender(view(loading));
    rerender(view({ ...loading, stackName: 'quad' }));
    rerender(view({ stackName: 'quad', containers: running('a', 'b', 'c', 'd') }));
    expect(FakeSocket.all.map((s) => s.stack)).toEqual(['duo', 'quad']);
    expect(FakeSocket.open()).toEqual(['quad']);
  });
});
