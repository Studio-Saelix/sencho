import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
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
vi.mock('@/hooks/use-is-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../../files/StackFileExplorer', () => ({ StackFileExplorer: () => null }));

class FakeSocket {
  static all: FakeSocket[] = [];
  static open = () => FakeSocket.all.filter((s) => !s.closed).map((s) => s.stack);
  closed = false;
  stack: string;
  constructor(url: string) {
    this.stack = /stacks\/([^/]+)\/logs/.exec(url)?.[1] ?? url;
    FakeSocket.all.push(this);
  }
  close() { this.closed = true; }
}

const running = (...ids: string[]) => ids.map((id) => ({
  Id: id, Names: [`/${id}`], Service: id, State: 'running', Status: 'Up', Image: 'img',
})) as unknown as EditorViewProps['containers'];

const view = (over: Partial<EditorViewProps>) => {
  const props = {
    stackName: 'duo', activeNode: null, containers: [], containerStats: {}, containerStatsError: null,
    content: '', envContent: '', envFiles: [], selectedEnvFile: '',
    backupInfo: { exists: false, timestamp: null }, gitSourcePendingMap: {}, notifications: [],
    loadingAction: null, activeTab: 'compose', editingCompose: false, logsMode: 'structured',
    can: () => true, trivy: { available: false }, setEditingCompose: vi.fn(), hasUnsavedChanges: () => false,
    ...over,
  } as unknown as EditorViewProps;
  return <EditorView {...props} />;
};

describe('EditorView log stream', () => {
  beforeEach(() => {
    FakeSocket.all = [];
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
    const { rerender, unmount } = render(view({}));
    rerender(view(loaded));
    expect(FakeSocket.all.map((s) => s.stack)).toEqual(['duo']);
    expect(FakeSocket.open()).toEqual(['duo']);

    unmount();
    expect(FakeSocket.open()).toEqual([]);
  });

  it('keeps the stream while a container of the stack goes away and comes back', () => {
    const { rerender } = render(view({ containers: running('app', 'proxy') }));
    rerender(view({ containers: running('app') }));
    rerender(view({ containers: running('app', 'proxy') }));
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('opens one stream per stack when switching between multi-container stacks', () => {
    const { rerender } = render(view({ containers: running('app', 'proxy') }));
    // The list clears before the next stack is shown, then fills again.
    rerender(view({ containers: [] }));
    rerender(view({ stackName: 'quad', containers: [] }));
    rerender(view({ stackName: 'quad', containers: running('a', 'b', 'c', 'd') }));
    expect(FakeSocket.all.map((s) => s.stack)).toEqual(['duo', 'quad']);
    expect(FakeSocket.open()).toEqual(['quad']);
  });
});
