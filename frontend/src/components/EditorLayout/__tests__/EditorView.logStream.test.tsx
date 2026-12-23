import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { EditorView } from '../EditorView';
import type { EditorViewProps } from '../EditorView';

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
  onmessage?: (e: { data: string }) => void;
  stack: string;
  constructor(url: string) {
    this.stack = /stacks\/([^/]+)\/logs/.exec(url)?.[1] ?? url;
    FakeSocket.all.push(this);
  }
  close() { this.closed = true; }
}

/** Stands in for the xterm view, which also holds one stream while mounted. */
function RawTerminal({ stackName }: { stackName: string }) {
  useEffect(() => {
    const socket = new FakeSocket(`/api/stacks/${stackName}/logs`);
    return () => socket.close();
  }, [stackName]);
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
    loadingAction: null, activeTab: 'compose', editingCompose: false, logsMode: 'structured',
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
    expect(FakeSocket.all).toHaveLength(1);

    rerender(view({ ...loading, logsMode }));
    rerender(view({ logsMode, containers: running('app', 'extra') }));
    rerender(view({ logsMode, containers: running('app', 'extra') }));
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.open()).toEqual(['duo']);
  });

  it('keeps the level filter and the paused state when the stream restarts', async () => {
    const send = (data: string) => act(() => { FakeSocket.all.at(-1)!.onmessage?.({ data }); });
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

  // With no container to follow, the node keeps looking until it finds some.
  it('keeps the stream when a stopped stack comes up with several containers', () => {
    const { rerender } = render(view(loading));
    rerender(view({ containers: [] }));
    rerender(view({ containers: running('app', 'proxy') }));
    expect(FakeSocket.all).toHaveLength(1);
    expect(FakeSocket.open()).toEqual(['duo']);
  });

  // Losing a container needs nothing. The one that comes back is new to the node.
  it('restarts the stream once when a container goes away and comes back', () => {
    const { rerender } = render(view({ containers: running('app', 'proxy') }));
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
