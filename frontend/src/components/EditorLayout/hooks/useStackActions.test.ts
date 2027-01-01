import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createElement } from 'react';
import { renderHook, act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useStackActions } from './useStackActions';
import { useActiveNodeReapplyEligibility } from './useActiveNodeReapplyEligibility';
import type { useEditorViewState } from './useEditorViewState';
import type { useStackListState } from './useStackListState';
import type { useViewNavigationState } from './useViewNavigationState';
import type { OverlayState } from './useOverlayState';

vi.mock('@/lib/api', () => ({
  apiFetch: vi.fn(),
  DEPLOY_SESSION_HEADER: 'x-deploy-session-id',
  withDeploySession: (deploySessionId: string, options: RequestInit = {}) => ({
    ...options,
    headers: { ...(options.headers as Record<string, string> | undefined), 'x-deploy-session-id': deploySessionId },
  }),
}));
vi.mock('@/components/ui/toast-store', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), loading: vi.fn(() => 'loading-id'), dismiss: vi.fn() },
}));
vi.mock('../../Terminal', () => ({ default: () => null }));
vi.mock('../../StructuredLogViewer', () => ({ default: () => null }));

import { StackIdentityHeader } from '../editor-view-blocks';
import { apiFetch } from '@/lib/api';
import type { ServiceUrlEntry } from '@/lib/serviceUrlResolve';
import { sha256Hex } from '@/lib/sha256';
import { ENV_READ_FAILED_NOTICE } from '../envNotice';
import {
  absentRevision,
  missingApplicationLimitation,
  sourceRevision,
} from '@/__tests__/gitopsFixtures';
import { toast } from '@/components/ui/toast-store';

/** A current node's io.sencho.* answer for a stack with no labels. Nodes without one are unsupported as a whole. */
const CONTRACT = { renderable: true, services: {}, entries: [] };

type EditorState = ReturnType<typeof useEditorViewState>;
type StackListState = ReturnType<typeof useStackListState>;
type NavState = ReturnType<typeof useViewNavigationState>;
type ActiveNode = Parameters<typeof useStackActions>[0]['activeNode'];
const DEFAULT_ACTIVE_NODE = { id: 1, name: 'Local', type: 'local' } as ActiveNode;

function okJson(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeEditorState(over: Partial<EditorState> = {}): EditorState {
  const base = {
    content: 'services: {}',
    originalContent: 'services: {}\n',
    envContent: '',
    originalEnvContent: '',
    activeTab: 'compose' as const,
    selectedEnvFile: '',
    composeEtag: null as string | null,
    envEtag: null as string | null,
    setContent: vi.fn(),
    setOriginalContent: vi.fn(),
    setEnvContent: vi.fn(),
    setOriginalEnvContent: vi.fn(),
    setIsEditing: vi.fn(),
    setEditingCompose: vi.fn(),
    setActiveTab: vi.fn(),
    setContainers: vi.fn(),
    containers: [],
    containersLoadStatus: 'idle' as const,
    containersLoadError: null as string | null,
    setContainersLoadStatus: vi.fn(),
    setContainersLoadError: vi.fn(),
    setEnvFiles: vi.fn(),
    setSelectedEnvFile: vi.fn(),
    setEnvExists: vi.fn(),
    envExists: true,
    setEnvInventoryFailed: vi.fn(),
    envInventoryFailed: false,
    setBackupInfo: vi.fn(),
    setIsFileLoading: vi.fn(),
    setGitSourcePendingMap: vi.fn(),
    setComposeEtag: vi.fn(),
    composeFilename: 'compose.yaml',
    setComposeFilename: vi.fn(),
    setEnvEtag: vi.fn(),
    effectiveServices: [],
    setEffectiveServices: vi.fn(),
    serviceUpdateInProgress: null,
    setServiceUpdateInProgress: vi.fn(),
    setPendingReveal: vi.fn(),
    pendingReveal: null,
  };
  return { ...base, ...over } as unknown as EditorState;
}

function makeStackListState(over: Partial<StackListState> = {}): StackListState {
  const base = {
    selectedFile: 'web.yml',
    files: ['web.yml'],
    stackStatuses: { 'web.yml': 'running' },
    stackCounts: {},
    stackPorts: {},
    stackPortServices: {},
    stackSelfFlags: {},
    setSelectedFile: vi.fn(),
    setOptimisticStatus: vi.fn(),
    setStackAction: vi.fn(),
    clearStackAction: vi.fn(),
    isStackBusy: vi.fn().mockReturnValue(false),
    refreshStacks: vi.fn(),
    setSearchQuery: vi.fn(),
    fetchImageUpdates: vi.fn(),
    lastActionResult: {},
    recordActionFailure: vi.fn(),
    recordActionSuccess: vi.fn(),
    clearActionRecords: vi.fn(),
    dismissActionResult: vi.fn(),
    hydrationReady: vi.fn().mockReturnValue(true),
  };
  return { ...base, ...over } as unknown as StackListState;
}

function makeOverlay(over: Partial<OverlayState> = {}): OverlayState {
  return {
    setPendingUnsavedLoad: vi.fn(),
    setPendingLoadOptions: vi.fn(),
    setPendingUnsavedNode: vi.fn(),
    setPendingLeaveAction: vi.fn(),
    pendingUnsavedLoad: null,
    pendingLoadOptions: null,
    pendingUnsavedNode: null,
    pendingLeaveAction: null,
    policyBlock: null,
    setPolicyBlock: vi.fn(),
    setPolicyBypassing: vi.fn(),
    updateReadiness: null,
    setUpdateReadiness: vi.fn(),
    preDeployAdvisory: null,
    setPreDeployAdvisory: vi.fn(),
    openSelfStackProtected: vi.fn(),
    openDockerEndpointProtected: vi.fn(),
    setComposeReapplyCapture: vi.fn(),
    composeReapplyCapture: null,
    setDiffPreview: vi.fn(),
    setMissingExternalNetworks: vi.fn(),
    deleteTarget: null,
    closeDeleteDialog: vi.fn(),
    closeTakeDownDialog: vi.fn(),
    askTakeDownConfirmation: vi.fn(),
    ...over,
  } as unknown as OverlayState;
}

let lastRunWithLogParams: Parameters<Parameters<typeof useStackActions>[0]['runWithLog']>[0] | null = null;
const runWithLog: Parameters<typeof useStackActions>[0]['runWithLog'] = async (params, run) => {
  lastRunWithLogParams = params;
  return run(Promise.resolve(), 'test-session');
};

function setup(over: {
  editorState?: Partial<EditorState>;
  overlay?: Partial<OverlayState>;
  stackList?: Partial<StackListState>;
  navState?: Partial<NavState>;
  getLastDeployOutputLine?: (stackName: string) => string | undefined;
  hasUpdateGuard?: boolean;
  hasGuidedExternalNetworkPreflight?: boolean;
  canEditStack?: (stackNameOrFilename: string) => boolean;
  activeNode?: Parameters<typeof useStackActions>[0]['activeNode'];
  nodes?: Parameters<typeof useStackActions>[0]['nodes'];
  setActiveNode?: Parameters<typeof useStackActions>[0]['setActiveNode'];
  onDeletedOpenStack?: () => void;
  removeNotificationsForStack?: (nodeId: number, stackName: string) => void;
  isAdmin?: boolean;
  canReapplyCompose?: boolean;
  reapplyUnavailableReason?: Parameters<typeof useStackActions>[0]['reapplyUnavailableReason'];
  refreshReapplyEligibility?: Parameters<typeof useStackActions>[0]['refreshReapplyEligibility'];
  hasServiceScopedUpdate?: boolean;
  diffPreviewEnabled?: boolean;
  onStackFilesChanged?: () => void;
  serviceUrlsRef?: { current: ServiceUrlEntry | null };
} = {}) {
  const editorState = makeEditorState(over.editorState);
  const stackListState = makeStackListState(over.stackList);
  const navState = {
    activeView: 'editor',
    setActiveView: vi.fn(),
    ...over.navState,
  } as unknown as NavState;
  const overlayState = makeOverlay(over.overlay);
  const setActiveNode = over.setActiveNode ?? vi.fn();
  const onDeletedOpenStack = over.onDeletedOpenStack ?? vi.fn();
  const removeNotificationsForStack = over.removeNotificationsForStack ?? vi.fn();

  // Live node holder so a test can re-render the hook with a different active
  // node (e.g. to prove a deferred continuation captured for node A is blocked
  // after the operator switches to node B).
  const activeNodeHolder: { current: ActiveNode | null } = {
    current: over.activeNode === undefined ? DEFAULT_ACTIVE_NODE : over.activeNode,
  };
  const { result, rerender } = renderHook(() =>
    useStackActions({
      editorState,
      stackListState,
      navState,
      overlayState,
      activeNode: activeNodeHolder.current,
      setActiveNode,
      nodes: over.nodes ?? [],
      runWithLog,
      getLastDeployOutputLine: over.getLastDeployOutputLine ?? (() => undefined),
      hasUpdateGuard: over.hasUpdateGuard ?? false,
      hasGuidedExternalNetworkPreflight: over.hasGuidedExternalNetworkPreflight ?? false,
      hasServiceScopedUpdate: over.hasServiceScopedUpdate ?? false,
      diffPreviewEnabled: over.diffPreviewEnabled ?? false,
      canEditStack: over.canEditStack ?? (() => true),
      onStackFilesChanged: over.onStackFilesChanged,
      onDeletedOpenStack,
      removeNotificationsForStack,
      isAdmin: over.isAdmin ?? false,
      canReapplyCompose: over.canReapplyCompose ?? false,
      reapplyUnavailableReason: over.reapplyUnavailableReason ?? null,
      refreshReapplyEligibility: over.refreshReapplyEligibility,
      serviceUrlsRef: over.serviceUrlsRef,
    }),
  );
  return { result, rerender, activeNodeHolder, editorState, stackListState, overlayState, navState, setActiveNode, onDeletedOpenStack, removeNotificationsForStack };
}

describe('useStackActions.saveFile', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  it('returns true and stores originalContent when the PUT succeeds', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }));
    const { result, editorState } = setup({
      editorState: { content: 'new', originalContent: 'old' },
    });
    const ok = await result.current.saveFile();
    expect(ok).toBe(true);
    expect(editorState.setOriginalContent).toHaveBeenCalledWith('new');
    // Stay editable after save (no re-gate into read-only Monaco).
    expect(editorState.setIsEditing).not.toHaveBeenCalledWith(false);
  });

  it('returns false and leaves dirty state intact when the PUT fails', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response('boom', { status: 500 }));
    const { result, editorState } = setup({
      editorState: { content: 'new', originalContent: 'old' },
    });
    const ok = await result.current.saveFile();
    expect(ok).toBe(false);
    expect(editorState.setOriginalContent).not.toHaveBeenCalled();
  });

  it('keeps a dirty compose draft when the opened file is no longer the source', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({
      code: 'compose_source_changed',
      currentContent: '',
      filename: null,
    }), { status: 412 }));
    const { result, editorState } = setup({
      editorState: { content: 'local draft', originalContent: 'old', composeFilename: 'docker-compose.yml' },
    });
    try {
      const ok = await result.current.saveFile();
      expect(ok).toBe(false);
      expect(editorState.setContent).not.toHaveBeenCalled();
      expect(editorState.setOriginalContent).not.toHaveBeenCalled();
      expect(editorState.setComposeFilename).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });

  it('reloads a changed compose source only after the operator discards the draft', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({
      code: 'compose_source_changed',
      currentContent: 'remote file',
      filename: 'compose.yaml',
    }), {
      status: 412,
      headers: { etag: 'W/"9"', 'x-compose-file': 'compose.yaml' },
    }));
    const { result, editorState } = setup({
      editorState: { content: 'local draft', originalContent: 'old', composeFilename: 'docker-compose.yml' },
    });
    try {
      const ok = await result.current.saveFile();
      expect(ok).toBe(false);
      expect(editorState.setContent).toHaveBeenCalledWith('remote file');
      expect(editorState.setOriginalContent).toHaveBeenCalledWith('remote file');
      expect(editorState.setComposeFilename).toHaveBeenCalledWith('compose.yaml');
    } finally {
      confirm.mockRestore();
    }
  });

  it('returns false when no stack is selected', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }));
    const editorState = makeEditorState();
    const stackListState = makeStackListState({ selectedFile: null });
    const { result } = renderHook(() =>
      useStackActions({
        editorState,
        stackListState,
        navState: { activeView: 'editor', setActiveView: vi.fn() } as unknown as NavState,
        overlayState: makeOverlay(),
        activeNode: { id: 1, type: 'local' } as Parameters<typeof useStackActions>[0]['activeNode'],
        setActiveNode: vi.fn(),
        nodes: [],
        runWithLog,
        getLastDeployOutputLine: () => undefined,
        diffPreviewEnabled: false,
        canEditStack: () => true,
        onDeletedOpenStack: vi.fn(),
      }),
    );
    const ok = await result.current.saveFile();
    expect(ok).toBe(false);
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('asks the backend to create the default .env when the env tab has no file', async () => {
    vi.mocked(apiFetch).mockResolvedValue(
      okJson({ message: 'Env file saved successfully', mtimeMs: 123, created: true, envPath: '/compose/web/.env' }),
    );
    const { result, editorState } = setup({
      editorState: {
        activeTab: 'env',
        envExists: false,
        selectedEnvFile: '',
        envContent: 'FOO=1',
        originalEnvContent: '',
      },
    });

    const ok = await result.current.saveFile();

    expect(ok).toBe(true);
    const call = vi.mocked(apiFetch).mock.calls.find(
      c => String(c[0]).includes('/stacks/web.yml/env') && (c[1] as RequestInit | undefined)?.method === 'PUT',
    );
    expect(String(call?.[0])).toBe('/stacks/web.yml/env?create=1');
    // The precondition this build ignores but a pre-create=1 node honors: an
    // existing file answers 412 there instead of being overwritten.
    expect((call?.[1] as RequestInit | undefined)?.headers).toMatchObject({ 'If-Match': 'W/"0"' });
    expect(editorState.setOriginalEnvContent).toHaveBeenCalledWith('FOO=1');
    expect(editorState.setEnvExists).toHaveBeenCalledWith(true);
    expect(editorState.setSelectedEnvFile).toHaveBeenCalledWith('/compose/web/.env');
    expect(editorState.setEnvFiles).toHaveBeenCalledWith(['/compose/web/.env']);
  });

  it('skips the create when the env buffer is empty and unchanged', async () => {
    // Save & Deploy / Save & Pull on an untouched env tab must not plant an
    // empty .env: no PUT, and the caller still proceeds.
    const { result } = setup({
      editorState: {
        activeTab: 'env',
        envExists: false,
        selectedEnvFile: '',
        envContent: '',
        originalEnvContent: '',
      },
    });

    const ok = await result.current.saveFile();

    expect(ok).toBe(true);
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('refuses to create when the env inventory failed to load', async () => {
    const { result } = setup({
      editorState: {
        activeTab: 'env',
        envExists: false,
        envInventoryFailed: true,
        selectedEnvFile: '',
        envContent: 'FOO=1',
        originalEnvContent: '',
      },
    });

    const ok = await result.current.saveFile();

    expect(ok).toBe(false);
    expect(apiFetch).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(ENV_READ_FAILED_NOTICE);
  });

  it('records a failed env inventory load as failed instead of empty', async () => {
    vi.mocked(apiFetch).mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u === '/stacks/web.yml' && method === 'GET') return Promise.resolve(new Response('services: {}', { status: 200 }));
      if (u === '/stacks/web.yml/envs') return Promise.resolve(new Response('boom', { status: 500 }));
      if (u.includes('/containers')) return Promise.resolve(new Response('[]', { status: 200 }));
      if (u.endsWith('/backup')) return Promise.resolve(new Response(JSON.stringify({ exists: false }), { status: 200 }));
      if (u.endsWith('/effective-services')) {
        return Promise.resolve(new Response(JSON.stringify({ renderable: false, services: [] }), { status: 200 }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    });
    const { result, editorState } = setup({
      editorState: { content: 'same', originalContent: 'same' },
    });

    await result.current.loadFile('web.yml');

    expect(editorState.setEnvInventoryFailed).toHaveBeenCalledWith(true);
  });

  it('names a refused compose path instead of a connection problem', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(
      JSON.stringify({ error: 'The compose file does not resolve inside the stack directory' }),
      { status: 409, headers: { 'Content-Type': 'application/json' } },
    ));
    const { result } = setup({ stackList: { selectedFile: null } });
    let loaded: { ok: boolean; error?: string } = { ok: true };
    await act(async () => {
      loaded = await result.current.loadFileForRoute('linked.yml');
    });
    expect(loaded).toEqual({ ok: false, error: 'Could not open "linked". The compose file does not resolve inside the stack directory' });
    expect(toast.error).toHaveBeenCalledWith('Could not open "linked". The compose file does not resolve inside the stack directory');
    expect(vi.mocked(toast.error).mock.calls.some(([message]) => String(message).includes('connection'))).toBe(false);
  });

  it('names the read cause when opening a stack on a node the hub cannot read', async () => {
    // The stack list can succeed and the file read fail a moment later when the
    // node goes silent. The card must name the cause the gateway marked, not
    // tell the operator to check their own connection.
    vi.mocked(apiFetch).mockResolvedValue(new Response(
      JSON.stringify({ error: 'Pilot tunnel disconnected.' }),
      { status: 503, headers: { 'x-sencho-read-failure': 'pilot-disconnected' } },
    ));
    const { result } = setup({ stackList: { selectedFile: null } });
    let loaded: { ok: boolean; error?: string } = { ok: true };
    await act(async () => {
      loaded = await result.current.loadFileForRoute('linked.yml');
    });
    expect(loaded.ok).toBe(false);
    expect(loaded.error).toMatch(/Pilot tunnel to "Local" is disconnected/i);
    expect(vi.mocked(toast.error).mock.calls.some(([message]) => String(message).includes('connection'))).toBe(false);
  });

  it('classifies a thrown proxied 401 as a rejected node credential, not a connection problem', async () => {
    // apiFetch throws on 401 before the caller sees the response, attaching it
    // to the error. Opening a stack must classify that response: the operator
    // needs to update the stored token, not check their own connection.
    vi.mocked(apiFetch).mockRejectedValue(Object.assign(new Error('Unauthorized'), {
      response: new Response('Unauthorized', {
        status: 401,
        headers: { 'x-sencho-proxy': '1' },
      }),
    }));
    const { result } = setup({ stackList: { selectedFile: null } });
    let loaded: { ok: boolean; error?: string } = { ok: true };
    await act(async () => {
      loaded = await result.current.loadFileForRoute('linked.yml');
    });
    expect(loaded.ok).toBe(false);
    expect(loaded.error).toMatch(/stored credential/i);
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/stored credential/i));
    expect(vi.mocked(toast.error).mock.calls.some(([message]) => String(message).includes('connection'))).toBe(false);
  });

  it('keeps a thrown local 401 an access denial, not a connection problem', async () => {
    vi.mocked(apiFetch).mockRejectedValue(Object.assign(new Error('Unauthorized'), {
      response: new Response('Unauthorized', { status: 401 }),
    }));
    const { result } = setup({ stackList: { selectedFile: null } });
    let loaded: { ok: boolean; error?: string } = { ok: true };
    await act(async () => {
      loaded = await result.current.loadFileForRoute('linked.yml');
    });
    expect(loaded.ok).toBe(false);
    expect(loaded.error).toMatch(/do not have access/i);
    expect(vi.mocked(toast.error).mock.calls.some(([message]) => String(message).includes('connection'))).toBe(false);
  });

  it('names the node the load targeted, not the previously active node', async () => {
    const target = { id: 9, name: 'edge-1', type: 'remote' } as Parameters<typeof useStackActions>[0]['nodes'][number];
    vi.mocked(apiFetch).mockRejectedValue(Object.assign(new Error('Unauthorized'), {
      response: new Response('Unauthorized', {
        status: 401,
        headers: { 'x-sencho-proxy': '1' },
      }),
    }));
    const { result } = setup({ activeNode: DEFAULT_ACTIVE_NODE, nodes: [target] });
    await act(async () => {
      await result.current.loadFileOnNode(target, 'linked.yml', { skipUnsavedCheck: true });
    });
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/edge-1/));
    expect(vi.mocked(toast.error).mock.calls.some(([message]) => /"Local"/.test(String(message)))).toBe(false);
  });

  it('names the target node when loadFileOnNode has its object but the list cannot resolve it', async () => {
    // loadFileOnNode holds the exact target Node, so the pinned id missing from
    // the stale or still-loading list must not discard the name. The active
    // node is a different host and must never be named instead.
    vi.mocked(toast.error).mockClear();
    vi.mocked(apiFetch).mockRejectedValue(Object.assign(new Error('Unauthorized'), {
      response: new Response('Unauthorized', {
        status: 401,
        headers: { 'x-sencho-proxy': '1' },
      }),
    }));
    const other = { id: 2, name: 'edge-2', type: 'remote' } as Parameters<typeof useStackActions>[0]['nodes'][number];
    const pinned = { id: 9, name: 'edge-9', type: 'remote' } as Parameters<typeof useStackActions>[0]['nodes'][number];
    const { result } = setup({ activeNode: DEFAULT_ACTIVE_NODE, nodes: [other] });
    await act(async () => {
      await result.current.loadFileOnNode(pinned, 'linked.yml', { skipUnsavedCheck: true });
    });
    const messages = vi.mocked(toast.error).mock.calls.map(([message]) => String(message));
    expect(messages.some((message) => /stored credential for "edge-9"/i.test(message))).toBe(true);
    expect(messages.some((message) => /"Local"|"edge-2"/.test(message))).toBe(false);
  });

  it('names the target node on a returned failure when loadFileOnNode outruns the node list', async () => {
    vi.mocked(toast.error).mockClear();
    vi.mocked(apiFetch).mockResolvedValue(new Response(
      JSON.stringify({ error: 'Pilot tunnel disconnected.' }),
      { status: 503, headers: { 'x-sencho-read-failure': 'pilot-disconnected' } },
    ));
    const pinned = { id: 9, name: 'edge-9', type: 'remote' } as Parameters<typeof useStackActions>[0]['nodes'][number];
    const { result } = setup({ activeNode: DEFAULT_ACTIVE_NODE, nodes: [] });
    await act(async () => {
      await result.current.loadFileOnNode(pinned, 'linked.yml', { skipUnsavedCheck: true });
    });
    const messages = vi.mocked(toast.error).mock.calls.map(([message]) => String(message));
    expect(messages.some((message) => /Pilot tunnel to "edge-9" is disconnected/i.test(message))).toBe(true);
    expect(messages.some((message) => /"Local"/.test(message))).toBe(false);
  });

  it('leaves the node unnamed on a returned failure when the pinned node is absent from the node list', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(
      JSON.stringify({ error: 'Pilot tunnel disconnected.' }),
      { status: 503, headers: { 'x-sencho-read-failure': 'pilot-disconnected' } },
    ));
    const { result } = setup({ activeNode: DEFAULT_ACTIVE_NODE, nodes: [] });
    await act(async () => {
      await result.current.loadFile('linked.yml', { nodeId: 9, skipUnsavedCheck: true });
    });
    const messages = vi.mocked(toast.error).mock.calls.map(([message]) => String(message));
    expect(messages.some((message) => /Pilot tunnel to this node is disconnected/i.test(message))).toBe(true);
    expect(messages.some((message) => /"Local"/.test(message))).toBe(false);
  });

  it('does not name the active remote node when a load is pinned to the local node', async () => {
    // An explicit null node id targets the hub's own host, so naming an active
    // remote node would point the operator at the wrong host.
    const remote = { id: 9, name: 'edge-1', type: 'remote' } as Parameters<typeof useStackActions>[0]['nodes'][number];
    vi.mocked(apiFetch).mockRejectedValue(Object.assign(new Error('Unauthorized'), {
      response: new Response('Unauthorized', {
        status: 401,
        headers: { 'x-sencho-proxy': '1' },
      }),
    }));
    const { result } = setup({ activeNode: remote, nodes: [remote] });
    await act(async () => {
      await result.current.loadFile('linked.yml', { nodeId: null, skipUnsavedCheck: true });
    });
    const messages = vi.mocked(toast.error).mock.calls.map(([message]) => String(message));
    expect(messages.some((message) => /stored credential for this node/i.test(message))).toBe(true);
    expect(messages.some((message) => /"edge-1"/.test(message))).toBe(false);
  });

  it('names the local node when loadFileOnNode targets it while a remote node is active', async () => {
    // loadFileOnNode sets the active node but the hook has not re-rendered, so
    // the resolution still sees the remote node. The caller holds the local
    // node, and the copy must name it rather than stay neutral.
    vi.mocked(toast.error).mockClear();
    const remote = { id: 9, name: 'edge-1', type: 'remote' } as Parameters<typeof useStackActions>[0]['nodes'][number];
    const local = { id: 1, name: 'Local', type: 'local' } as Parameters<typeof useStackActions>[0]['nodes'][number];
    vi.mocked(apiFetch).mockRejectedValue(Object.assign(new Error('Unauthorized'), {
      response: new Response('Unauthorized', { status: 401 }),
    }));
    const { result } = setup({ activeNode: remote, nodes: [] });
    await act(async () => {
      await result.current.loadFileOnNode(local, 'linked.yml', { skipUnsavedCheck: true });
    });
    const messages = vi.mocked(toast.error).mock.calls.map(([message]) => String(message));
    expect(messages.some((message) => /do not have access to this data on "Local"/i.test(message))).toBe(true);
    expect(messages.some((message) => /"edge-1"/.test(message))).toBe(false);
  });

  it('shows the gateway sentence for a scoped-evidence upgrade refusal', async () => {
    // The RBAC probe passed; the follow-up scoped-evidence probe answered
    // without the capability. Naming the permission model would send the
    // operator to fix per-user permissions instead of the node version.
    vi.mocked(apiFetch).mockResolvedValue(new Response(
      JSON.stringify({ error: 'Remote node "Local" does not support scoped stack authorization. Upgrade it before scoped users can act on it.' }),
      { status: 403, headers: { 'x-sencho-read-failure': 'upgrade-required' } },
    ));
    const { result } = setup({ stackList: { selectedFile: null } });
    let loaded: { ok: boolean; error?: string } = { ok: true };
    await act(async () => {
      loaded = await result.current.loadFileForRoute('linked.yml');
    });
    expect(loaded.error).toMatch(/scoped stack authorization/i);
    expect(loaded.error).not.toMatch(/per-user permissions/i);
  });

  it('shows the gateway sentence when the scoped-evidence probe fails', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(
      JSON.stringify({ error: 'Remote node "Local" answered with an error, so its support for scoped stack authorization could not be verified. Try again once the node is healthy.' }),
      { status: 503, headers: { 'x-sencho-read-failure': 'unverified' } },
    ));
    const { result } = setup({ stackList: { selectedFile: null } });
    let loaded: { ok: boolean; error?: string } = { ok: true };
    await act(async () => {
      loaded = await result.current.loadFileForRoute('linked.yml');
    });
    expect(loaded.error).toMatch(/scoped stack authorization/i);
    expect(loaded.error).not.toMatch(/permission model/i);
  });

  it('keeps a real permission denial the access sentence', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(
      JSON.stringify({ error: 'Permission denied.', code: 'PERMISSION_DENIED' }),
      { status: 403 },
    ));
    const { result } = setup({ stackList: { selectedFile: null } });
    let loaded: { ok: boolean; error?: string } = { ok: true };
    await act(async () => {
      loaded = await result.current.loadFileForRoute('linked.yml');
    });
    expect(loaded.error).toMatch(/do not have access/i);
    expect(loaded.error).not.toMatch(/upgrade|permission model/i);
  });

  it('keeps a missing stack a plain failure instead of telling the operator to update the node', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ error: 'not found' }), { status: 404 }));
    const { result } = setup({ stackList: { selectedFile: null } });
    let loaded: { ok: boolean; error?: string } = { ok: true };
    await act(async () => {
      loaded = await result.current.loadFileForRoute('gone.yml');
    });
    expect(loaded.ok).toBe(false);
    expect(loaded.error ?? '').not.toMatch(/does not serve this data/i);
    expect(vi.mocked(toast.error).mock.calls.some(([message]) => /does not serve this data/i.test(String(message)))).toBe(false);
  });

  it('refreshes service URLs only when the open stack is reloaded', async () => {
    const onStackFilesChanged = vi.fn();
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      const u = String(url);
      if (u === '/stacks/web.yml' || u === '/stacks/other.yml') return Promise.resolve(new Response('services: {}', { status: 200 }));
      if (u.endsWith('/envs')) return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }));
      if (u.includes('/containers')) return Promise.resolve(new Response('[]', { status: 200 }));
      if (u.endsWith('/backup')) return Promise.resolve(new Response(JSON.stringify({ exists: false }), { status: 200 }));
      if (u.endsWith('/effective-services')) {
        return Promise.resolve(new Response(JSON.stringify({ renderable: false, services: [] }), { status: 200 }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    });
    const same = setup({
      editorState: { content: 'same', originalContent: 'same' },
      onStackFilesChanged,
    });
    await same.result.current.loadFile('web.yml');
    expect(onStackFilesChanged).toHaveBeenCalledTimes(1);

    onStackFilesChanged.mockClear();
    const next = setup({
      editorState: { content: 'same', originalContent: 'same' },
      stackList: { selectedFile: 'web.yml' },
      onStackFilesChanged,
    });
    await next.result.current.loadFile('other.yml');
    expect(onStackFilesChanged).not.toHaveBeenCalled();
  });

  it('treats an unreadable env file content as unknown, not empty', async () => {
    vi.mocked(apiFetch).mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u === '/stacks/web.yml' && method === 'GET') return Promise.resolve(new Response('services: {}', { status: 200 }));
      if (u === '/stacks/web.yml/envs') {
        return Promise.resolve(new Response(JSON.stringify({ envFiles: ['/compose/web/.env'] }), { status: 200 }));
      }
      if (u.startsWith('/stacks/web.yml/env?file=')) return Promise.resolve(new Response('boom', { status: 500 }));
      if (u.includes('/containers')) return Promise.resolve(new Response('[]', { status: 200 }));
      if (u.endsWith('/backup')) return Promise.resolve(new Response(JSON.stringify({ exists: false }), { status: 200 }));
      if (u.endsWith('/effective-services')) {
        return Promise.resolve(new Response(JSON.stringify({ renderable: false, services: [] }), { status: 200 }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    });
    const { result, editorState } = setup({
      editorState: { content: 'same', originalContent: 'same' },
    });

    await result.current.loadFile('web.yml');

    // The file exists but could not be read: the editor must not present an
    // empty buffer for it and must refuse to save over it.
    expect(editorState.setEnvInventoryFailed).toHaveBeenCalledWith(true);
    expect(editorState.setEnvExists).toHaveBeenCalledWith(false);
  });

  it('clears the previous env state when a stack fails to load', async () => {
    vi.mocked(apiFetch).mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u === '/stacks/web.yml' && method === 'GET') return Promise.resolve(new Response('offline', { status: 500 }));
      return Promise.resolve(new Response('', { status: 404 }));
    });
    const { result, editorState } = setup({
      editorState: {
        content: 'same',
        originalContent: 'same',
        envExists: true,
        envFiles: ['/compose/old/.env'],
        selectedEnvFile: '/compose/old/.env',
      },
    });

    await result.current.loadFile('web.yml');

    expect(editorState.setEnvExists).toHaveBeenCalledWith(false);
    expect(editorState.setEnvFiles).toHaveBeenCalledWith([]);
    expect(editorState.setSelectedEnvFile).toHaveBeenCalledWith('');
    expect(editorState.setEnvInventoryFailed).toHaveBeenCalledWith(false);
  });

  it('saves an existing env file through its selected path without the create flag', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }));
    const { result } = setup({
      editorState: {
        activeTab: 'env',
        envExists: true,
        selectedEnvFile: '/compose/web/.env',
        envContent: 'FOO=2',
        originalEnvContent: 'FOO=1',
      },
    });

    const ok = await result.current.saveFile();

    expect(ok).toBe(true);
    const call = vi.mocked(apiFetch).mock.calls.find(
      c => String(c[0]).includes('/stacks/web.yml/env') && (c[1] as RequestInit | undefined)?.method === 'PUT',
    );
    expect(String(call?.[0])).toBe(`/stacks/web.yml/env?file=${encodeURIComponent('/compose/web/.env')}`);
    expect(String(call?.[0])).not.toContain('create=1');
  });

  it('shows the server error text when a save fails instead of the raw JSON envelope', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Requested env file not allowed' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const { result } = setup({
      editorState: {
        activeTab: 'env',
        envExists: true,
        selectedEnvFile: '/compose/web/.env',
        envContent: 'FOO=2',
        originalEnvContent: 'FOO=1',
      },
    });

    const ok = await result.current.saveFile();

    expect(ok).toBe(false);
    expect(toast.error).toHaveBeenCalledWith('Failed to save file: Requested env file not allowed');
    expect(
      vi.mocked(toast.error).mock.calls.some(c => String(c[0]).includes('HTTP 400')),
    ).toBe(false);
  });

  it('adopts the existing file and retries with force when the create save conflicts', async () => {
    const conflict = new Response(
      JSON.stringify({
        error: "web's env file already exists.",
        code: 'stack_file_changed',
        currentContent: 'SECRET=keepme',
        envPath: '/compose/web/.env',
      }),
      { status: 412, headers: { 'Content-Type': 'application/json', ETag: 'W/"111"' } },
    );
    const saved = okJson({ message: 'Env file saved successfully', mtimeMs: 222, envPath: '/compose/web/.env' });
    vi.mocked(apiFetch).mockResolvedValueOnce(conflict).mockResolvedValueOnce(saved);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const { result, editorState } = setup({
        editorState: {
          activeTab: 'env',
          envExists: false,
          selectedEnvFile: '',
          envContent: 'FOO=1',
          originalEnvContent: '',
        },
      });

      const ok = await result.current.saveFile();

      expect(ok).toBe(true);
      const puts = vi.mocked(apiFetch).mock.calls.filter(
        c => String(c[0]).includes('/stacks/web.yml/env') && (c[1] as RequestInit | undefined)?.method === 'PUT',
      );
      expect(String(puts[0]?.[0])).toBe('/stacks/web.yml/env?create=1');
      expect((puts[0]?.[1] as RequestInit | undefined)?.headers).toMatchObject({ 'If-Match': 'W/"0"' });
      expect(String(puts[1]?.[0])).toBe(
        `/stacks/web.yml/env?create=1&force=1&file=${encodeURIComponent('/compose/web/.env')}`,
      );
      // The forced retry is unconditional: the user just confirmed the write.
      expect((puts[1]?.[1] as RequestInit | undefined)?.headers).not.toHaveProperty('If-Match');
      // The create-conflict copy names the existing file and points at reload.
      expect(confirmSpy).toHaveBeenCalledWith(
        expect.stringContaining('already exists for this stack and you have not loaded its contents'),
      );
      // The conflict response adopts the real file and its ETag so the notice
      // clears and a failed forced retry leaves later saves guarded.
      expect(editorState.setEnvExists).toHaveBeenCalledWith(true);
      expect(editorState.setSelectedEnvFile).toHaveBeenCalledWith('/compose/web/.env');
      expect(editorState.setEnvFiles).toHaveBeenCalledWith(['/compose/web/.env']);
      expect(editorState.setEnvEtag).toHaveBeenCalledWith('W/"111"');
      expect(editorState.setOriginalEnvContent).toHaveBeenCalledWith('FOO=1');
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('reloads and adopts the existing file when the create conflict is declined', async () => {
    const conflict = new Response(
      JSON.stringify({ currentContent: 'SECRET=keepme', envPath: '/compose/web/.env' }),
      { status: 412, headers: { 'Content-Type': 'application/json', ETag: 'W/"111"' } },
    );
    // Declining reloads the env state instead of trusting the payload, so the
    // editor adopts whatever is on disk now.
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce(okJson({ envFiles: ['/compose/web/.env'] }))
      .mockResolvedValueOnce(new Response('SECRET=keepme', { status: 200, headers: { ETag: 'W/"111"' } }));
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const { result, editorState } = setup({
        editorState: {
          activeTab: 'env',
          envExists: false,
          selectedEnvFile: '',
          envContent: 'FOO=1',
          originalEnvContent: '',
        },
      });

      const ok = await result.current.saveFile();

      expect(ok).toBe(false);
      expect(editorState.setEnvContent).toHaveBeenCalledWith('SECRET=keepme');
      expect(editorState.setOriginalEnvContent).toHaveBeenCalledWith('SECRET=keepme');
      expect(editorState.setEnvEtag).toHaveBeenCalledWith('W/"111"');
      expect(editorState.setEnvExists).toHaveBeenCalledWith(true);
      expect(editorState.setSelectedEnvFile).toHaveBeenCalledWith('/compose/web/.env');
      expect(editorState.setEnvFiles).toHaveBeenCalledWith(['/compose/web/.env']);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('returns to create mode when the conflicted file is gone by the time the decline reloads', async () => {
    // The file was deleted while the dialog was open and the operator chose
    // Cancel. Adopting the vanished path would make every later save fail the
    // allowed-file check; the reload must leave the editor in create mode.
    const conflict = new Response(
      JSON.stringify({ currentContent: 'SECRET=keepme', envPath: '/compose/web/.env' }),
      { status: 412, headers: { 'Content-Type': 'application/json', ETag: 'W/"111"' } },
    );
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce(okJson({ envFiles: [] }));
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const { result, editorState } = setup({
        editorState: {
          activeTab: 'env',
          envExists: false,
          selectedEnvFile: '',
          envContent: 'FOO=1',
          originalEnvContent: '',
        },
      });

      const ok = await result.current.saveFile();

      expect(ok).toBe(false);
      // clearEnvState leaves no adopted path and no buffer.
      expect(editorState.setEnvExists).toHaveBeenLastCalledWith(false);
      expect(editorState.setSelectedEnvFile).toHaveBeenLastCalledWith('');
      expect(editorState.setEnvFiles).toHaveBeenLastCalledWith([]);
      expect(
        vi.mocked(toast.info).mock.calls.some(c => String(c[0]).includes('no longer exists')),
      ).toBe(true);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('refreshes the inventory when an older node conflicts without naming the file', async () => {
    // A pre-create=1 node's 412 has content and an ETag but no envPath, so the
    // client cannot adopt the file directly; it must refresh the inventory so
    // the tab stops offering to create one.
    const conflict = new Response(
      JSON.stringify({ currentContent: 'SECRET=keepme', code: 'stack_file_changed' }),
      { status: 412, headers: { 'Content-Type': 'application/json', ETag: 'W/"111"' } },
    );
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce(okJson({ envFiles: ['/compose/web/.env'] }))
      .mockResolvedValueOnce(new Response('SECRET=keepme', { status: 200, headers: { etag: 'W/"111"' } }));
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const { result, editorState } = setup({
        editorState: {
          activeTab: 'env',
          envExists: false,
          selectedEnvFile: '',
          envContent: 'FOO=1',
          originalEnvContent: '',
        },
      });

      const ok = await result.current.saveFile();

      expect(ok).toBe(false);
      expect(editorState.setEnvExists).toHaveBeenCalledWith(true);
      expect(editorState.setSelectedEnvFile).toHaveBeenCalledWith('/compose/web/.env');
      expect(editorState.setEnvFiles).toHaveBeenCalledWith(['/compose/web/.env']);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('keeps the conflicted content when the older-node inventory refresh fails', async () => {
    const conflict = new Response(
      JSON.stringify({ currentContent: 'SECRET=keepme', code: 'stack_file_changed' }),
      { status: 412, headers: { 'Content-Type': 'application/json', ETag: 'W/"111"' } },
    );
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce(new Response('boom', { status: 500 }));
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const { result, editorState } = setup({
        editorState: {
          activeTab: 'env',
          envExists: false,
          selectedEnvFile: '',
          envContent: 'FOO=1',
          originalEnvContent: '',
        },
      });

      const ok = await result.current.saveFile();

      expect(ok).toBe(false);
      // The failed refresh cleared the buffer; the restored content is the
      // conflicted file's, guarded by its ETag, and the toast says so.
      expect(editorState.setEnvContent).toHaveBeenLastCalledWith('SECRET=keepme');
      expect(editorState.setOriginalEnvContent).toHaveBeenLastCalledWith('SECRET=keepme');
      expect(editorState.setEnvEtag).toHaveBeenLastCalledWith('W/"111"');
      expect(
        vi.mocked(toast.error).mock.calls.some(c => String(c[0]).includes('Could not reload the environment files')),
      ).toBe(true);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('keeps the conflicted content when the refresh loads the list but not the file', async () => {
    const conflict = new Response(
      JSON.stringify({ currentContent: 'SECRET=keepme', code: 'stack_file_changed' }),
      { status: 412, headers: { 'Content-Type': 'application/json', ETag: 'W/"111"' } },
    );
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce(okJson({ envFiles: ['/compose/web/.env'] }))
      .mockResolvedValueOnce(new Response('boom', { status: 500 }));
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const { result, editorState } = setup({
        editorState: {
          activeTab: 'env',
          envExists: false,
          selectedEnvFile: '',
          envContent: 'FOO=1',
          originalEnvContent: '',
        },
      });

      const ok = await result.current.saveFile();

      expect(ok).toBe(false);
      expect(editorState.setEnvContent).toHaveBeenLastCalledWith('SECRET=keepme');
      expect(
        vi.mocked(toast.error).mock.calls.some(c => String(c[0]).includes('Could not reload the environment files')),
      ).toBe(true);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('honors an explicit create retry even when state already reports a file', async () => {
    // The conflict retry passes create explicitly so the mode cannot depend on
    // state-update ordering; pin that contract here.
    vi.mocked(apiFetch).mockResolvedValue(
      okJson({ message: 'Env file saved successfully', mtimeMs: 123, envPath: '/compose/web/.env' }),
    );
    const { result } = setup({
      editorState: {
        activeTab: 'env',
        envExists: true,
        selectedEnvFile: '/compose/web/.env',
        envContent: 'FOO=1',
        originalEnvContent: '',
      },
    });

    const ok = await result.current.saveFile({ create: true, force: true });

    expect(ok).toBe(true);
    const call = vi.mocked(apiFetch).mock.calls.find(
      c => String(c[0]).includes('/stacks/web.yml/env') && (c[1] as RequestInit | undefined)?.method === 'PUT',
    );
    expect(String(call?.[0])).toBe('/stacks/web.yml/env?create=1&force=1');
  });

  it('leaves create mode after an older node accepts the overwrite without naming the path', async () => {
    // Sequence on a node that predates the envPath response: create -> 412
    // without a path -> confirm -> forced retry -> 200 without a path. The
    // editor must refresh the inventory so later saves are normal conditional
    // writes instead of prompting for an overwrite every time.
    const conflict = new Response(
      JSON.stringify({ currentContent: 'SECRET=keepme', code: 'stack_file_changed' }),
      { status: 412, headers: { 'Content-Type': 'application/json', ETag: 'W/"111"' } },
    );
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce(okJson({ message: 'Env file saved successfully', mtimeMs: 222 }))
      .mockResolvedValueOnce(okJson({ envFiles: ['/compose/web/.env'] }))
      .mockResolvedValueOnce(new Response('SECRET=keepme', { status: 200, headers: { ETag: 'W/"222"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 200, headers: { ETag: 'W/"333"' } }));
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const { result, editorState } = setup({
        editorState: {
          activeTab: 'env',
          envExists: false,
          selectedEnvFile: '',
          envContent: 'FOO=1',
          originalEnvContent: '',
        },
      });
      // Mirror the real state for the follow-up save: these setters mutate the
      // stub so the next saveFile call observes the adopted file.
      const mutable = editorState as unknown as Record<string, unknown>;
      mutable.setEnvExists = vi.fn((v: unknown) => { mutable.envExists = v; });
      mutable.setSelectedEnvFile = vi.fn((v: unknown) => { mutable.selectedEnvFile = v; });
      mutable.setEnvEtag = vi.fn((v: unknown) => { mutable.envEtag = v; });

      const first = await result.current.saveFile();

      expect(first).toBe(true);
      const envsCalls = vi.mocked(apiFetch).mock.calls.filter(c => String(c[0]) === '/stacks/web.yml/envs');
      expect(envsCalls).toHaveLength(1);
      expect(editorState.setEnvExists).toHaveBeenCalledWith(true);
      expect(editorState.setSelectedEnvFile).toHaveBeenCalledWith('/compose/web/.env');

      // The next save is a normal conditional write with the refreshed ETag.
      const second = await result.current.saveFile();

      expect(second).toBe(true);
      const puts = vi.mocked(apiFetch).mock.calls.filter(
        c => String(c[0]).includes('/stacks/web.yml/env') && (c[1] as RequestInit | undefined)?.method === 'PUT',
      );
      expect(String(puts[2]?.[0])).toBe(`/stacks/web.yml/env?file=${encodeURIComponent('/compose/web/.env')}`);
      expect((puts[2]?.[1] as RequestInit | undefined)?.headers).toMatchObject({ 'If-Match': 'W/"222"' });
      expect(String(puts[2]?.[0])).not.toContain('create=1');
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('does not adopt a create response that lands after a stack switch', async () => {
    // Stack A's load owns the controller the save captures; switching to B
    // aborts it while A's PUT is still in flight, so the late success response
    // must not paint A's file state into B's editor.
    let resolveComposeA!: (r: Response) => void;
    const composeA = new Promise<Response>((resolve) => { resolveComposeA = resolve; });
    let resolvePut!: (r: Response) => void;
    const put = new Promise<Response>((resolve) => { resolvePut = resolve; });
    vi.mocked(apiFetch).mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u === '/stacks/a.yml' && method === 'GET') return composeA;
      if (u === '/stacks/a.yml/env?create=1' && method === 'PUT') return put;
      if (u === '/stacks/b.yml' && method === 'GET') return Promise.resolve(new Response('services: {}', { status: 200 }));
      if (u.endsWith('/envs')) return Promise.resolve(new Response(JSON.stringify({ envFiles: [] }), { status: 200 }));
      if (u.includes('/containers')) return Promise.resolve(new Response('[]', { status: 200 }));
      if (u.endsWith('/backup')) return Promise.resolve(new Response(JSON.stringify({ exists: false }), { status: 200 }));
      if (u.endsWith('/effective-services')) {
        return Promise.resolve(new Response(JSON.stringify({ renderable: false, services: [] }), { status: 200 }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    });
    const { result, editorState } = setup({
      editorState: {
        content: 'same',
        originalContent: 'same',
        activeTab: 'env',
        envExists: false,
        selectedEnvFile: '',
        envContent: 'FOO=1',
        originalEnvContent: '',
      },
      stackList: { selectedFile: 'a.yml' },
    });

    const loadA = result.current.loadFile('a.yml');
    const savePromise = result.current.saveFile();
    await result.current.loadFile('b.yml', { skipUnsavedCheck: true });

    resolvePut(okJson({ message: 'Env file saved successfully', mtimeMs: 1, created: true, envPath: '/compose/a/.env' }));
    const saved = await savePromise;

    expect(saved).toBe(true);
    expect(editorState.setEnvExists).not.toHaveBeenCalledWith(true);
    expect(editorState.setSelectedEnvFile).not.toHaveBeenCalledWith('/compose/a/.env');
    expect(editorState.setEnvFiles).not.toHaveBeenCalledWith(['/compose/a/.env']);
    resolveComposeA(new Response('services: {}', { status: 200 }));
    await loadA;
  });

  it('does not prompt for a create conflict that lands after a stack switch', async () => {
    let resolveComposeA!: (r: Response) => void;
    const composeA = new Promise<Response>((resolve) => { resolveComposeA = resolve; });
    let resolvePut!: (r: Response) => void;
    const put = new Promise<Response>((resolve) => { resolvePut = resolve; });
    vi.mocked(apiFetch).mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u === '/stacks/a.yml' && method === 'GET') return composeA;
      if (u === '/stacks/a.yml/env?create=1' && method === 'PUT') return put;
      if (u === '/stacks/b.yml' && method === 'GET') return Promise.resolve(new Response('services: {}', { status: 200 }));
      if (u.endsWith('/envs')) return Promise.resolve(new Response(JSON.stringify({ envFiles: [] }), { status: 200 }));
      if (u.includes('/containers')) return Promise.resolve(new Response('[]', { status: 200 }));
      if (u.endsWith('/backup')) return Promise.resolve(new Response(JSON.stringify({ exists: false }), { status: 200 }));
      if (u.endsWith('/effective-services')) {
        return Promise.resolve(new Response(JSON.stringify({ renderable: false, services: [] }), { status: 200 }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    });
    const { result, editorState } = setup({
      editorState: {
        content: 'same',
        originalContent: 'same',
        activeTab: 'env',
        envExists: false,
        selectedEnvFile: '',
        envContent: 'FOO=1',
        originalEnvContent: '',
      },
      stackList: { selectedFile: 'a.yml' },
    });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const loadA = result.current.loadFile('a.yml');
      const savePromise = result.current.saveFile();
      await result.current.loadFile('b.yml', { skipUnsavedCheck: true });

      resolvePut(
        new Response(
          JSON.stringify({ currentContent: 'SECRET=keepme', code: 'stack_file_changed', envPath: '/compose/a/.env' }),
          { status: 412, headers: { 'Content-Type': 'application/json', ETag: 'W/"111"' } },
        ),
      );
      const saved = await savePromise;

      expect(saved).toBe(false);
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(editorState.setEnvExists).not.toHaveBeenCalledWith(true);
      expect(editorState.setSelectedEnvFile).not.toHaveBeenCalledWith('/compose/a/.env');
      resolveComposeA(new Response('services: {}', { status: 200 }));
      await loadA;
    } finally {
      confirmSpy.mockRestore();
    }
  });
});

// Shared by the save-then-deploy and save-then-pull blocks: both assert on the
// toast text, and both need it at module scope so neither block re-declares it.
const errorTexts = () => vi.mocked(toast.error).mock.calls.map(c => String(c[0]));

describe('useStackActions.handleSaveAndDeploy', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  it('does NOT call /deploy when saveFile fails', async () => {
    // PUT returns 500 → saveFile resolves false → deploy must not be attempted.
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response('save broke', { status: 500 }));
    const { result } = setup();
    await result.current.handleSaveAndDeploy({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    const calls = vi.mocked(apiFetch).mock.calls.map(c => c[0]);
    expect(calls.some(c => String(c).includes('/deploy'))).toBe(false);
  });

  it('calls /deploy when saveFile succeeds', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 200 })); // save OK
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 200 })); // deploy OK
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response('[]', { status: 200 })); // containers refresh
    const { result } = setup();
    await result.current.handleSaveAndDeploy({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    const calls = vi.mocked(apiFetch).mock.calls.map(c => c[0]);
    expect(calls.some(c => String(c).includes('/deploy'))).toBe(true);
  });

  it('proceeds to deploy without an env PUT on an untouched empty env tab', async () => {
    // Save & Deploy on the still-empty env tab must not plant an empty
    // .env; the deploy still runs.
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 200 })); // deploy OK
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response('[]', { status: 200 })); // containers refresh
    const { result } = setup({
      editorState: { activeTab: 'env', envExists: false, envContent: '', originalEnvContent: '' },
    });
    await result.current.handleSaveAndDeploy({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    const calls = vi.mocked(apiFetch).mock.calls.map(c => String(c[0]));
    expect(calls.some(c => c.includes('/env'))).toBe(false);
    expect(calls.some(c => c.includes('/deploy'))).toBe(true);
  });

  // Same split outcome the image-pull path reports: the save's own success toast
  // must not be the last word when the deploy it was chained onto never started.
  it('says the deploy did not start when the stack is already busy after the save', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }));
    const { result } = setup({ stackList: { isStackBusy: vi.fn().mockReturnValue(true) } });
    await result.current.handleSaveAndDeploy({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    expect(errorTexts()).toContain(
      'Saved; deploy not started: another operation is already running on this stack.',
    );
    const calls = vi.mocked(apiFetch).mock.calls.map(c => c[0]);
    expect(calls.some(c => String(c).includes('/deploy'))).toBe(false);
  });

  it('stays silent when a bare deploy is skipped on a busy stack', async () => {
    const { result } = setup({ stackList: { isStackBusy: vi.fn().mockReturnValue(true) } });
    await result.current.deployStack();
    // No save happened, so there is no split outcome to report, and the busy
    // state is already carried by the disabled affordance. A second click landing
    // while the first deploy is still starting must not read as an error either.
    expect(errorTexts()).toEqual([]);
  });
});

describe('useStackActions.handleSaveAndPullImages', () => {
  const pullEvent = () =>
    ({ preventDefault: vi.fn(), stopPropagation: vi.fn() }) as unknown as React.MouseEvent;

  // URL-keyed dispatcher, like the editor chain below: the save PUT and the pull
  // POST are addressed independently, so neither a Once-chain nor an extra
  // incidental request can desynchronize the pair.
  function mockPullChain(options: { save?: Response; pull?: Response } = {}) {
    vi.mocked(apiFetch).mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u === '/stacks/web.yml' && method === 'PUT') {
        return Promise.resolve(options.save ?? new Response(null, { status: 200 }));
      }
      if (u === '/stacks/web/pull-images' && method === 'POST') {
        return Promise.resolve(
          options.pull ?? okJson({ message: 'Pulled registry images', skippedBuildBacked: [] }),
        );
      }
      return Promise.resolve(new Response('', { status: 404 }));
    });
  }

  function initFor(fragment: string, method: string) {
    const call = vi.mocked(apiFetch).mock.calls.find(
      c => String(c[0]).includes(fragment) && ((c[1] as RequestInit | undefined)?.method ?? 'GET') === method,
    );
    expect(call, `expected a ${method} call matching ${fragment}`).toBeDefined();
    return (call![1] ?? {}) as RequestInit & { nodeId?: number | null };
  }

  const pullFailure = (error: string) =>
    new Response(JSON.stringify({ error }), { status: 500, headers: { 'Content-Type': 'application/json' } });

  const successTexts = () => vi.mocked(toast.success).mock.calls.map(c => String(c[0]));

  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    lastRunWithLogParams = null;
  });

  it('does NOT pull when saveFile fails', async () => {
    mockPullChain({ save: new Response('save broke', { status: 500 }) });
    const { result } = setup();
    await result.current.handleSaveAndPullImages(pullEvent());
    const calls = vi.mocked(apiFetch).mock.calls.map(c => c[0]);
    expect(calls.some(c => String(c).includes('/pull-images'))).toBe(false);
  });

  it('publishes the pull as an in-flight stack action, then clears it', async () => {
    mockPullChain();
    const { result, stackListState } = setup();
    await result.current.handleSaveAndPullImages(pullEvent());
    expect(vi.mocked(stackListState.setStackAction)).toHaveBeenCalledWith('web.yml', 'pull');
    expect(vi.mocked(stackListState.clearStackAction)).toHaveBeenCalledWith('web.yml');

    // Ordering is the point, not just the calls: an action published after the
    // request leaves the stack looking idle while it is locked, and one cleared
    // before the response leaves it looking busy after it settled.
    const pullCallIndex = vi.mocked(apiFetch).mock.calls.findIndex(
      c => String(c[0]).includes('/pull-images') && (c[1] as RequestInit | undefined)?.method === 'POST',
    );
    expect(pullCallIndex).toBeGreaterThanOrEqual(0);
    const postOrder = vi.mocked(apiFetch).mock.invocationCallOrder[pullCallIndex];
    expect(vi.mocked(stackListState.setStackAction).mock.invocationCallOrder[0]).toBeLessThan(postOrder);
    expect(postOrder).toBeLessThan(vi.mocked(stackListState.clearStackAction).mock.invocationCallOrder[0]);
  });

  it('clears the published action even when the pull fails', async () => {
    mockPullChain({ pull: new Response('registry unreachable', { status: 500 }) });
    const { result, stackListState } = setup();
    await result.current.handleSaveAndPullImages(pullEvent());
    // A stuck action would leave every other affordance for this stack disabled
    // until a reload, so the clear belongs in the finally, not the success path.
    expect(vi.mocked(stackListState.clearStackAction)).toHaveBeenCalledWith('web.yml');
  });

  it('opens the diff preview in the pull mode instead of pulling, when that setting is on', async () => {
    mockPullChain();
    const { result, overlayState } = setup({ diffPreviewEnabled: true });
    result.current.requestSaveAndPullImages(pullEvent());
    expect(vi.mocked(overlayState.setDiffPreview)).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'save-and-pull-images' }),
    );
    // Confirming the preview is what saves and pulls; a wrong mode literal here
    // would silently downgrade the confirm button, to a plain Save or a deploy
    // depending on which one.
    expect(vi.mocked(apiFetch)).not.toHaveBeenCalled();
  });

  it('pulls on the same captured node as the save, under the pull verb', async () => {
    mockPullChain();
    const { result } = setup();
    await result.current.handleSaveAndPullImages(pullEvent());
    expect(initFor('/stacks/web.yml', 'PUT').nodeId).toBe(1);
    expect(initFor('/pull-images', 'POST').nodeId).toBe(1);
    // The feedback panel labels the run from this verb; 'deploy' here would
    // announce a reconciliation that never happens.
    expect(lastRunWithLogParams).toEqual({ stackName: 'web', action: 'pull', nodeId: 1 });
  });

  it('reports a save that succeeded and a pull that failed, with no second save confirmation', async () => {
    mockPullChain({ pull: new Response('registry unreachable', { status: 500 }) });
    const { result } = setup();
    await result.current.handleSaveAndPullImages(pullEvent());
    expect(successTexts()).toEqual(['File saved successfully!']);
    expect(errorTexts()).toHaveLength(1);
    expect(errorTexts()[0]).toContain('Image pull failed');
  });

  // The mixed-version-fleet shape: the save half lands, then the node that has no
  // copy of this action answers 404 with its own unmatched-/api body. That body is
  // the only thing carrying the reason, so the toast has to keep it verbatim rather
  // than substituting a generic sentence, and the save half must still be reported
  // separately. The Compose Editor page states this exact outcome.
  it('names the missing endpoint when the node has no copy of the action', async () => {
    mockPullChain({
      pull: new Response(JSON.stringify({ error: 'API endpoint not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    const { result } = setup();
    await result.current.handleSaveAndPullImages(pullEvent());
    expect(successTexts()).toEqual(['File saved successfully!']);
    expect(errorTexts()).toEqual(['Image pull failed: API endpoint not found']);
  });

  it('condenses a multi-line compose failure to its error lines in the toast', async () => {
    const output = [
      ' db Pulling',
      ' web Pulling',
      ' 4f4fb700ef54 Pulling fs layer',
      ' 4f4fb700ef54 Download complete',
      ' db Pulled',
      ' web Error manifest for nginx:nope not found: manifest unknown',
      'Error response from daemon: manifest for nginx:nope not found: manifest unknown',
    ].join('\n');
    mockPullChain({
      pull: pullFailure(output),
    });
    const { result } = setup();
    await result.current.handleSaveAndPullImages(pullEvent());
    expect(errorTexts()).toEqual([
      'Image pull failed: web Error manifest for nginx:nope not found: manifest unknown; ' +
        'Error response from daemon: manifest for nginx:nope not found: manifest unknown',
    ]);
  });

  it('keeps the last three distinct error lines and counts the rest', async () => {
    const output = ['a Error x', 'a Error x', 'b Error y', 'c Error z', 'd Error w', 'd Error w'].join('\n');
    mockPullChain({
      pull: pullFailure(output),
    });
    const { result } = setup();
    await result.current.handleSaveAndPullImages(pullEvent());
    expect(errorTexts()).toEqual([
      'Image pull failed: b Error y; c Error z; d Error w (+1 more in the progress output)',
    ]);
  });

  it('ignores progress lines that merely contain the word error', async () => {
    mockPullChain({
      pull: pullFailure(' error-reporter Pulling\n error-reporter Pulled\n pull access denied for private/app'),
    });
    const { result } = setup();
    await result.current.handleSaveAndPullImages(pullEvent());
    expect(errorTexts()).toEqual(['Image pull failed: pull access denied for private/app']);
  });

  it('falls back to the last output line when no line names an error', async () => {
    mockPullChain({
      pull: pullFailure(' web Pulling\n\n denied: access forbidden\n'),
    });
    const { result } = setup();
    await result.current.handleSaveAndPullImages(pullEvent());
    expect(errorTexts()).toEqual(['Image pull failed: denied: access forbidden']);
  });

  it('names the build-backed services the pull skipped', async () => {
    mockPullChain({
      pull: okJson({ message: 'Pulled registry images', skippedBuildBacked: ['web', 'api'] }),
    });
    const { result } = setup();
    await result.current.handleSaveAndPullImages(pullEvent());
    expect(successTexts()).toContain(
      'Pulled registry images. Skipped 2 build-backed services: web, api.',
    );
  });

  it('renders a 409 from a concurrent pull as the in-progress sentence, not a raw error', async () => {
    mockPullChain({
      pull: new Response(
        JSON.stringify({
          code: 'stack_op_in_progress',
          inProgress: { action: 'image_pull', startedAt: 1, user: 'system' },
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      ),
    });
    const { result } = setup();
    await result.current.handleSaveAndPullImages(pullEvent());
    // The pull half names itself: the save's own toast already claimed success,
    // so the reader must be able to tell which half this reports.
    expect(errorTexts()).toContain('Image pull failed: web is already pulling images.');
  });

  it('renders a 409 from a concurrent deploy with the deploy sentence', async () => {
    mockPullChain({
      pull: new Response(
        JSON.stringify({
          code: 'stack_op_in_progress',
          inProgress: { action: 'deploy', startedAt: 1, user: 'system' },
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      ),
    });
    const { result } = setup();
    await result.current.handleSaveAndPullImages(pullEvent());
    expect(errorTexts()).toContain('Image pull failed: web is already deploying.');
  });

  // A pull that never starts is the split outcome the save's own success toast
  // would otherwise hide: one green toast, no images, no explanation.
  it('says the pull did not start when the stack is already busy after the save', async () => {
    mockPullChain();
    const { result } = setup({ stackList: { isStackBusy: vi.fn().mockReturnValue(true) } });
    await result.current.handleSaveAndPullImages(pullEvent());
    // The save half still reports itself; the pull half must add its own.
    expect(successTexts()).toEqual(['File saved successfully!']);
    expect(errorTexts()).toEqual([
      'Saved; image pull not started: another operation is already running on this stack.',
    ]);
    const calls = vi.mocked(apiFetch).mock.calls.map(c => c[0]);
    expect(calls.some(c => String(c).includes('/pull-images'))).toBe(false);
  });

  it('stays silent when a bare pull finds status evidence unavailable', async () => {
    mockPullChain();
    const { result } = setup({ stackList: { hydrationReady: vi.fn().mockReturnValue(false) } });
    await result.current.pullStackImages();
    // Both production entry points check readiness before they get here and report
    // it themselves, so this guard is defensive only. With no save toast
    // outstanding it must not add one of its own.
    expect(errorTexts()).toEqual([]);
    expect(successTexts()).toEqual([]);
  });

  it('refuses before the save when status evidence is unavailable, like the diff-preview path', async () => {
    mockPullChain();
    const { result } = setup({ stackList: { hydrationReady: vi.fn().mockReturnValue(false) } });
    await result.current.handleSaveAndPullImages(pullEvent());
    // One action, one refusal sentence: the diff-preview sibling in ShellOverlays
    // already answers this condition, and a silent path here would be a dead click.
    expect(errorTexts()).toEqual(['Status data unavailable. Refresh and try again.']);
    expect(vi.mocked(apiFetch)).not.toHaveBeenCalled();
  });

  it('stays silent when a bare pull is skipped on a busy stack', async () => {
    mockPullChain();
    const { result } = setup({ stackList: { isStackBusy: vi.fn().mockReturnValue(true) } });
    await result.current.pullStackImages();
    // Same rule as the post-save case: with no save toast outstanding there is no
    // split outcome to explain, and the busy state is already on the disabled UI.
    expect(errorTexts()).toEqual([]);
  });
});

describe('useStackActions.checkUpdatesForStack', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiFetch).mockReset();
  });

  it('hits the per-stack refresh endpoint and shows success when the stack is cleared', async () => {
    vi.mocked(apiFetch).mockResolvedValue(
      new Response(JSON.stringify({ outcome: 'cleared', warning: null }), { status: 200 }),
    );
    const { result, stackListState } = setup();
    await result.current.checkUpdatesForStack('web');
    expect(apiFetch).toHaveBeenCalledWith('/image-updates/refresh/web', { method: 'POST' });
    expect(stackListState.fetchImageUpdates).toHaveBeenCalled();
    expect(toast.dismiss).toHaveBeenCalledWith('loading-id');
    expect(toast.success).toHaveBeenCalledWith('Image update check complete.');
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('shows the warning via toast.info instead of success when verification did not cleanly complete', async () => {
    vi.mocked(apiFetch).mockResolvedValue(
      new Response(
        JSON.stringify({ outcome: 'verification_failed', warning: 'Could not verify the update.' }),
        { status: 200 },
      ),
    );
    const { result } = setup();
    await result.current.checkUpdatesForStack('web');
    expect(toast.dismiss).toHaveBeenCalledWith('loading-id');
    expect(toast.info).toHaveBeenCalledWith('Could not verify the update.');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('replaces the generic post-update warning copy for an incomplete verification too', async () => {
    vi.mocked(apiFetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          outcome: 'verification_incomplete',
          warning: 'The update command completed, but Sencho could not fully verify whether an image update remains.',
        }),
        { status: 200 },
      ),
    );
    const { result } = setup();
    await result.current.checkUpdatesForStack('web');
    expect(toast.info).toHaveBeenCalledWith('Could not fully verify update status for web.');
    expect(toast.info).not.toHaveBeenCalledWith(expect.stringContaining('update command completed'));
  });

  it('uses stack-scoped copy instead of the backend post-update warning when an update is still present', async () => {
    // The backend reuses its post-update reconciliation result for this
    // manual pre-update check, so its "still_present" warning text ("The
    // update command completed...") does not apply here; the frontend must
    // not forward it verbatim.
    vi.mocked(apiFetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          outcome: 'still_present',
          warning: 'The update command completed, but Sencho still detects an available image update.',
        }),
        { status: 200 },
      ),
    );
    const { result } = setup();
    await result.current.checkUpdatesForStack('web');
    expect(toast.dismiss).toHaveBeenCalledWith('loading-id');
    expect(toast.info).toHaveBeenCalledWith('web still has an update available.');
    expect(toast.info).not.toHaveBeenCalledWith(expect.stringContaining('update command completed'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('shows a loading toast immediately and dismisses it on error', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ error: 'nope' }), { status: 500 }));
    const { result } = setup();
    await result.current.checkUpdatesForStack('web');
    expect(toast.loading).toHaveBeenCalledWith('Checking web for image updates...');
    expect(toast.dismiss).toHaveBeenCalledWith('loading-id');
    expect(toast.error).toHaveBeenCalledWith('nope');
  });
});

describe('useStackActions node binding', () => {
  const mouseEvent = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent;

  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }));
    lastRunWithLogParams = null;
  });

  function postCallFor(fragment: string): RequestInit | undefined {
    const call = vi.mocked(apiFetch).mock.calls.find(
      c => String(c[0]).includes(fragment) && (c[1] as RequestInit | undefined)?.method === 'POST',
    );
    return call?.[1] as RequestInit | undefined;
  }

  it('binds the deploy POST and the runWithLog session to the captured node', async () => {
    const { result } = setup(); // activeNode.id = 1
    await result.current.deployStack(mouseEvent);
    expect(postCallFor('/deploy')).toEqual(expect.objectContaining({ nodeId: 1 }));
    expect(lastRunWithLogParams).toEqual(expect.objectContaining({ nodeId: 1 }));
  });

  it('binds the update POST and the runWithLog session to the captured node', async () => {
    const { result } = setup();
    await result.current.updateStack(mouseEvent);
    expect(postCallFor('/update')).toEqual(expect.objectContaining({ nodeId: 1 }));
    expect(lastRunWithLogParams).toEqual(expect.objectContaining({ nodeId: 1 }));
  });

  it('binds a non-update action (restart) POST and session to the captured node', async () => {
    const { result } = setup();
    await result.current.restartStack(mouseEvent);
    expect(postCallFor('/restart')).toEqual(expect.objectContaining({ nodeId: 1 }));
    expect(lastRunWithLogParams).toEqual(expect.objectContaining({ nodeId: 1 }));
  });
});

// Node-pin regression for the compose/env editor chain (#1854): every request a
// loadFile -> edit -> saveFile operation issues must target the node the tab
// captured, never the localStorage value some other tab rewrote mid-session.
// The suite mocks apiFetch, so these assert the explicit nodeId CALL OPTION;
// the option-to-header mapping is proven in src/lib/__tests__/api.test.ts
// ("apiFetch nodeId override"), and browser-level integration by the two-tab
// e2e in e2e/editor-save-deploy.spec.ts.
describe('useStackActions editor request node pinning', () => {
  // URL-keyed dispatcher: order-independent, unlike mockResolvedValueOnce
  // chains that silently desynchronize when the chain changes.
  function mockEditorChain(overrides: { put?: Response } = {}) {
    vi.mocked(apiFetch).mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u === '/stacks/web.yml' && method === 'GET') {
        return Promise.resolve(new Response('services: {}', { status: 200 }));
      }
      if ((u === '/stacks/web.yml' || u.includes('/stacks/web.yml/env?file=')) && method === 'PUT') {
        // A forced retry (no If-Match) always succeeds; the server never
        // answers a forced PUT with 412, and an unconditional 412 here would
        // recurse saveFile forever.
        const hasIfMatch = !!(init?.headers as Record<string, string> | undefined)?.['If-Match'];
        if (overrides.put && hasIfMatch) return Promise.resolve(overrides.put);
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      if (u === '/stacks/web.yml/envs') {
        return Promise.resolve(new Response(JSON.stringify({ envFiles: ['.env'] }), { status: 200 }));
      }
      if (u.startsWith('/stacks/web.yml/env?file=')) {
        return Promise.resolve(new Response('KEY=value', { status: 200 }));
      }
      if (u === '/stacks/web/containers') {
        return Promise.resolve(new Response('[]', { status: 200 }));
      }
      if (u === '/stacks/web.yml/backup') {
        return Promise.resolve(new Response(JSON.stringify({ exists: false }), { status: 200 }));
      }
      if (u === '/stacks/web/effective-services') {
        return Promise.resolve(new Response(JSON.stringify({ renderable: false, services: [] }), { status: 200 }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    });
  }

  function callFor(fragment: string, method = 'GET') {
    const call = vi.mocked(apiFetch).mock.calls.find(
      c => String(c[0]).includes(fragment) && ((c[1] as RequestInit | undefined)?.method ?? 'GET') === method,
    );
    expect(call, `expected a ${method} call matching ${fragment}`).toBeDefined();
    return (call![1] ?? {}) as RequestInit & { nodeId?: number | null };
  }

  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
    lastRunWithLogParams = null;
  });

  it('saveFile PUT carries the captured active node id', async () => {
    mockEditorChain();
    const { result } = setup();
    const ok = await result.current.saveFile();
    expect(ok).toBe(true);
    expect(callFor('/stacks/web.yml', 'PUT')).toEqual(expect.objectContaining({ nodeId: 1 }));
  });

  it('loadFile pins every hydration GET to the captured node', async () => {
    mockEditorChain();
    // Equal content/originalContent buffers make the fixture a pure load with
    // no dirty-state interaction.
    const { result } = setup({
      hasServiceScopedUpdate: true,
      editorState: { content: 'same', originalContent: 'same' },
    });
    await result.current.loadFile('web.yml');
    const expected = [
      '/stacks/web.yml',            // compose GET
      '/stacks/web.yml/envs',       // env list
      '/stacks/web.yml/env?file=',  // env content
      '/stacks/web/containers',     // container list
      '/stacks/web.yml/backup',     // backup info
      '/stacks/web/effective-services',
    ];
    for (const fragment of expected) {
      expect(callFor(fragment)).toEqual(expect.objectContaining({ nodeId: 1 }));
    }
    const other = vi.mocked(apiFetch).mock.calls.filter(
      c => ((c[1] as RequestInit & { nodeId?: number | null } | undefined)?.nodeId ?? null) !== 1,
    );
    expect(other, 'no request in the load chain may carry a different node').toHaveLength(0);
  });

  it('changeEnvFile GET carries the captured node id', async () => {
    mockEditorChain();
    const { result } = setup();
    await result.current.changeEnvFile('.env');
    expect(callFor('/stacks/web.yml/env?file=', 'GET')).toEqual(
      expect.objectContaining({ nodeId: 1 }),
    );
  });

  it('env saveFile PUT carries the captured node id', async () => {
    mockEditorChain();
    const { result } = setup({
      editorState: { activeTab: 'env', selectedEnvFile: '.env', envContent: 'K=v', originalEnvContent: 'K=v' },
    });
    const ok = await result.current.saveFile();
    expect(ok).toBe(true);
    expect(callFor('/stacks/web.yml/env?file=', 'PUT')).toEqual(expect.objectContaining({ nodeId: 1 }));
  });

  it('the 412 overwrite retry reuses the same captured node id on both PUTs', async () => {
    mockEditorChain({
      put: new Response(
        JSON.stringify({ currentContent: 'remote edit' }),
        { status: 412, headers: { 'Content-Type': 'application/json' } },
      ),
    });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      // composeEtag gives the initial PUT an If-Match header, which is what the
      // server answers 412 to; the forced retry sends no If-Match and succeeds.
      const { result } = setup({ editorState: { composeEtag: '"etag-1"' } });
      const ok = await result.current.saveFile();
      expect(ok).toBe(true);
      const puts = vi.mocked(apiFetch).mock.calls.filter(
        c => String(c[0]) === '/stacks/web.yml' && (c[1] as RequestInit | undefined)?.method === 'PUT',
      );
      expect(puts).toHaveLength(2); // initial + force retry
      const nodeIds = puts.map(
        c => (c[1] as RequestInit & { nodeId?: number | null }).nodeId,
      );
      expect(nodeIds).toEqual([1, 1]);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('loadFileOnNode pins the whole chain to the target node and survives a rerender mid-load', async () => {
    // The env-chain GETs are held until the component has re-rendered with the
    // new node active, so the containers fetch is already armed with the load
    // target when the operator's context settles. A live-ref expectation (the
    // pre-fix behavior) would then mark the target node's response stale; the
    // pin must keep it accepted.
    let releaseChain: ((r: Response) => void) | null = null;
    const held = (): Promise<Response> =>
      new Promise<Response>((resolve) => { releaseChain = resolve; });
    vi.mocked(apiFetch).mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u === '/stacks/webapp.yml' && method === 'GET') {
        return Promise.resolve(new Response('services: {}', { status: 200 }));
      }
      if (u === '/stacks/webapp.yml/envs' || u === '/stacks/webapp/containers') {
        return held();
      }
      if (u === '/stacks/webapp.yml/backup') {
        return Promise.resolve(new Response(JSON.stringify({ exists: false }), { status: 200 }));
      }
      if (u === '/stacks/webapp/effective-services') {
        return Promise.resolve(new Response(JSON.stringify({ renderable: false, services: [] }), { status: 200 }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    });

    const targetNode = { id: 2, type: 'remote' } as Parameters<typeof useStackActions>[0]['activeNode'];
    // Equal content buffers keep the fixture a pure load with no dirty-state
    // interaction (the stackList mock starts with no file selected, so the
    // unsaved-changes gate is not even reached).
    // The stackList mock must track setSelectedFile so the ownership ref
    // (synced from stackListState.selectedFile each render) sees the file the
    // load claimed; a frozen null would mark every mid-flight fetch stale.
    const live = setup({
      hasServiceScopedUpdate: true,
      editorState: { content: 'same', originalContent: 'same' },
      stackList: { selectedFile: null },
    });
    (live.stackListState.setSelectedFile as unknown as { mockImplementation: (fn: (f: string | null) => void) => void })
      .mockImplementation((f: string | null) => {
        (live.stackListState as unknown as { selectedFile: string | null }).selectedFile = f;
      });
    const { result, rerender, activeNodeHolder, editorState } = live;

    let loadPromise!: Promise<void>;
    act(() => {
      loadPromise = result.current.loadFileOnNode(targetNode!, 'webapp.yml');
    });
    // loadFileOnNode captured the target before any re-render.
    expect(callFor('/stacks/webapp.yml')).toEqual(expect.objectContaining({ nodeId: 2 }));

    // The operator's context settles on the new node (rerender) while the
    // envs GET is still in flight, so the containers expectation is built
    // BEFORE the flip (from the captured pin), not after it.
    activeNodeHolder.current = targetNode;
    rerender();
    // Drain the microtask queue so the held envs GET is observed as in-flight.
    await act(async () => { await Promise.resolve(); });
    expect(releaseChain).not.toBeNull();

    await act(async () => {
      releaseChain?.(new Response(JSON.stringify({ envFiles: [] }), { status: 200 }));
      // Let the env chain settle (empty list) so the containers GET fires
      // while the flipped context is live; its response is released next.
      // Bounded drain instead of a fixed tick count: it exits as soon as the
      // containers GET is observed and fails loudly if it never appears.
      for (let i = 0; i < 100; i++) {
        await Promise.resolve();
        if (vi.mocked(apiFetch).mock.calls.some(
          c => String(c[0]) === '/stacks/webapp/containers',
        )) break;
      }
    });
    expect(callFor('/stacks/webapp/containers')).toEqual(expect.objectContaining({ nodeId: 2 }));

    await act(async () => {
      releaseChain?.(new Response(JSON.stringify([{ Id: 'c1', Names: ['/webapp'], State: 'running' }]), { status: 200 }));
      await loadPromise;
    });
    // Target-node containers were ACCEPTED (not rejected as stale).
    expect(editorState.setContainers).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ Id: 'c1' })]),
    );
    expect(editorState.setContainersLoadStatus).toHaveBeenCalledWith('success');

    // Every request in the chain targeted node 2, and none targeted node 1.
    const calls = vi.mocked(apiFetch).mock.calls;
    const wrong = calls.filter(
      c => ((c[1] as RequestInit & { nodeId?: number | null } | undefined)?.nodeId ?? null) !== 2,
    );
    expect(wrong, 'every chained request must carry nodeId: 2').toHaveLength(0);
  });

  it('absent active node and absent expected node are the same local identity (no false stale)', async () => {
    const setContainers = vi.fn();
    const setContainersLoadStatus = vi.fn();
    vi.mocked(apiFetch).mockResolvedValue(
      new Response(JSON.stringify([{ Id: 'c1', Names: ['/web'], State: 'running' }]), { status: 200 }),
    );
    const { result } = setup({
      activeNode: null,
      editorState: {
        containers: [],
        containersLoadStatus: 'success',
        containersLoadError: null,
        setContainers,
        setContainersLoadStatus,
        setContainersLoadError: vi.fn(),
      } as never,
    });
    await act(async () => {
      await result.current.refreshSelectedContainers('web', 'web.yml');
      // The Retry affordance derives its expectation the same way; a regression
      // in either one-line normalization would false-stale on a local load.
      await result.current.retryContainersLoad();
    });
    expect(apiFetch).toHaveBeenCalledWith(
      '/stacks/web/containers',
      expect.objectContaining({ nodeId: null }),
    );
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(setContainers).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ Id: 'c1' })]),
    );
    expect(setContainersLoadStatus).toHaveBeenCalledWith('success');
  });
});

describe('useStackActions policy-block dialog wiring', () => {
  const policyPayload = {
    error: 'Policy "block-high" blocked deploy: 1 image(s) exceed HIGH',
    policy: { id: 1, name: 'block-high', maxSeverity: 'HIGH' },
    violations: [{ imageRef: 'nginx:1.14', severity: 'CRITICAL', criticalCount: 2, highCount: 5, scanId: 9 }],
  };
  const mouseEvent = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent;

  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  it('opens the dialog with action "deploy" when an editor deploy is blocked', async () => {
    // deployStack first fetches the pre-deploy advisory summary; keep it off so
    // the flow reaches the deploy POST that returns the policy block.
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ enabled: false }), { status: 200 }));
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify(policyPayload), { status: 409 }));
    const { result, overlayState } = setup();
    await result.current.deployStack(mouseEvent);
    expect(overlayState.setPolicyBlock).toHaveBeenCalledWith(
      expect.objectContaining({ stackName: 'web', stackFile: 'web.yml', action: 'deploy', nodeId: 1 }),
    );
  });

  it('opens the dialog with action "update" when an update is blocked', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify(policyPayload), { status: 409 }));
    const { result, overlayState } = setup();
    await result.current.updateStack(mouseEvent);
    expect(overlayState.setPolicyBlock).toHaveBeenCalledWith(
      expect.objectContaining({ stackName: 'web', stackFile: 'web.yml', action: 'update', nodeId: 1 }),
    );
  });

  it('opens the dialog with action "deploy" when a sidebar deploy is blocked', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify(policyPayload), { status: 409 }));
    const { result, overlayState } = setup();
    await result.current.executeStackActionByFile('web.yml', 'deploy', 'deploy');
    expect(overlayState.setPolicyBlock).toHaveBeenCalledWith(
      expect.objectContaining({ stackName: 'web', stackFile: 'web.yml', action: 'deploy', nodeId: 1 }),
    );
  });

  it('does not open the dialog for a stack-op-in-progress 409', async () => {
    const inProgress = JSON.stringify({
      code: 'stack_op_in_progress',
      inProgress: { action: 'deploy', startedAt: Date.now(), user: 'someone' },
    });
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(inProgress, { status: 409 }));
    const { result, overlayState } = setup();
    await result.current.updateStack(mouseEvent);
    expect(overlayState.setPolicyBlock).not.toHaveBeenCalled();
  });

  it('toasts a deletion-in-progress message when the conflict action is delete', async () => {
    const inProgress = JSON.stringify({
      code: 'stack_op_in_progress',
      inProgress: { action: 'delete', startedAt: Date.now(), user: 'admin' },
    });
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(inProgress, { status: 409 }));
    const { result, overlayState } = setup();
    await act(async () => { await result.current.updateStack(mouseEvent); });
    expect(overlayState.setPolicyBlock).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/already deleting/i));
  });

  it('opens the dialog with action "update" via the sidebar update entry point', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify(policyPayload), { status: 409 }));
    const { result, overlayState } = setup();
    await result.current.executeStackActionByFile('web.yml', 'update', 'update');
    expect(overlayState.setPolicyBlock).toHaveBeenCalledWith(
      expect.objectContaining({ stackName: 'web', stackFile: 'web.yml', action: 'update', nodeId: 1 }),
    );
  });

  it('opens the dialog with action "rollback" when a rollback is blocked', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify(policyPayload), { status: 409 }));
    const { result, overlayState } = setup();
    await result.current.rollbackStack();
    expect(overlayState.setPolicyBlock).toHaveBeenCalledWith(
      expect.objectContaining({ stackName: 'web', stackFile: 'web.yml', action: 'rollback', nodeId: 1 }),
    );
  });
});

describe('useStackActions pre-deploy advisory', () => {
  const mouseEvent = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent;

  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
    lastRunWithLogParams = null;
  });

  it('opens the advisory before deploying and defers the deploy until the user proceeds', async () => {
    const setPreDeployAdvisory = vi.fn();
    vi.mocked(apiFetch).mockImplementation(async (url: string) => {
      if (String(url).includes('/pre-deploy-summary')) {
        return new Response(JSON.stringify({ enabled: true, images: [{ imageRef: 'nginx:1.14', scan: null }] }), { status: 200 });
      }
      return new Response(null, { status: 200 });
    });
    const { result } = setup({ overlay: { setPreDeployAdvisory } });

    await result.current.deployStack(mouseEvent);

    // The advisory opened and the deploy has NOT started (no progress log, no POST).
    expect(setPreDeployAdvisory).toHaveBeenCalledWith(
      expect.objectContaining({ stackName: 'web', images: [{ imageRef: 'nginx:1.14', scan: null }] }),
    );
    expect(lastRunWithLogParams).toBeNull();
    expect(vi.mocked(apiFetch).mock.calls.filter(c => String(c[0]).includes('/deploy'))).toHaveLength(0);

    // Proceeding runs the actual deploy.
    const arg = setPreDeployAdvisory.mock.calls[0][0] as { proceed: () => void };
    arg.proceed();
    await vi.waitFor(() => expect(lastRunWithLogParams).not.toBeNull());
  });

  it('deploys directly, with no advisory, when the summary is disabled', async () => {
    const setPreDeployAdvisory = vi.fn();
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ enabled: false }), { status: 200 }));
    const { result } = setup({ overlay: { setPreDeployAdvisory } });

    await result.current.deployStack(mouseEvent);

    expect(setPreDeployAdvisory).not.toHaveBeenCalled();
    expect(lastRunWithLogParams).not.toBeNull();
  });

  it('deploys directly when the advisory is enabled but no images are returned', async () => {
    const setPreDeployAdvisory = vi.fn();
    vi.mocked(apiFetch).mockImplementation(async (url: string) => {
      if (String(url).includes('/pre-deploy-summary')) {
        return new Response(JSON.stringify({ enabled: true, images: [] }), { status: 200 });
      }
      return new Response(null, { status: 200 });
    });
    const { result } = setup({ overlay: { setPreDeployAdvisory } });

    await result.current.deployStack(mouseEvent);

    expect(setPreDeployAdvisory).not.toHaveBeenCalled();
    expect(lastRunWithLogParams).not.toBeNull();
  });

  it('binds the advisory fetch and the deferred deploy to the captured node', async () => {
    const setPreDeployAdvisory = vi.fn();
    vi.mocked(apiFetch).mockImplementation(async (url: string) => {
      if (String(url).includes('/pre-deploy-summary')) {
        return new Response(JSON.stringify({ enabled: true, images: [{ imageRef: 'nginx:1.14', scan: null }] }), { status: 200 });
      }
      return new Response(null, { status: 200 });
    });
    const { result } = setup({
      overlay: { setPreDeployAdvisory },
      activeNode: { id: 42, type: 'local' } as Parameters<typeof useStackActions>[0]['activeNode'],
    });

    await result.current.deployStack(mouseEvent);

    expect(apiFetch).toHaveBeenCalledWith(
      expect.stringContaining('/pre-deploy-summary'),
      expect.objectContaining({ nodeId: 42 }),
    );
    const arg = (setPreDeployAdvisory.mock.calls[0][0]) as { proceed: () => void };
    arg.proceed();
    await vi.waitFor(() => expect(lastRunWithLogParams?.nodeId).toBe(42));
  });

  it('runs the deploy at most once even if proceed fires twice', async () => {
    const setPreDeployAdvisory = vi.fn();
    vi.mocked(apiFetch).mockImplementation(async (url: string) => {
      if (String(url).includes('/pre-deploy-summary')) {
        return new Response(JSON.stringify({ enabled: true, images: [{ imageRef: 'nginx:1.14', scan: null }] }), { status: 200 });
      }
      return new Response(null, { status: 200 });
    });
    const { result } = setup({ overlay: { setPreDeployAdvisory } });

    await result.current.deployStack(mouseEvent);
    const arg = (setPreDeployAdvisory.mock.calls[0][0]) as { proceed: () => void };
    arg.proceed();
    await vi.waitFor(() => expect(lastRunWithLogParams).not.toBeNull());

    lastRunWithLogParams = null;
    arg.proceed();
    await Promise.resolve();
    expect(lastRunWithLogParams).toBeNull();
  });

  it('blocks a second deploy click while the advisory fetch is still pending', async () => {
    const setPreDeployAdvisory = vi.fn();
    const summaryGate: { release: () => void } = { release: () => {} };
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      if (String(url).includes('/pre-deploy-summary')) {
        return new Promise<Response>((resolve) => {
          summaryGate.release = () => resolve(new Response(JSON.stringify({ enabled: false }), { status: 200 }));
        });
      }
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    const { result } = setup({ overlay: { setPreDeployAdvisory } });

    const first = result.current.deployStack(mouseEvent);
    const second = result.current.deployStack(mouseEvent); // double-click while the summary is in flight
    summaryGate.release();
    await Promise.all([first, second]);
    await vi.waitFor(() => expect(lastRunWithLogParams).not.toBeNull());

    // The second click is blocked before it ever issues a request, so exactly
    // one summary fetch and one deploy occur.
    const summaryCalls = vi.mocked(apiFetch).mock.calls.filter(c => String(c[0]).includes('/pre-deploy-summary'));
    expect(summaryCalls).toHaveLength(1);
  });

  it('clears the pending guard on cancel so a later deploy is allowed', async () => {
    const setPreDeployAdvisory = vi.fn();
    vi.mocked(apiFetch).mockImplementation(async (url: string) => {
      if (String(url).includes('/pre-deploy-summary')) {
        return new Response(JSON.stringify({ enabled: true, images: [{ imageRef: 'nginx:1.14', scan: null }] }), { status: 200 });
      }
      return new Response(null, { status: 200 });
    });
    const { result } = setup({ overlay: { setPreDeployAdvisory } });

    await result.current.deployStack(mouseEvent);
    const arg = (setPreDeployAdvisory.mock.calls[0][0]) as { cancel: () => void };
    arg.cancel(); // dismiss the advisory; the guard must release

    await result.current.deployStack(mouseEvent); // a fresh deploy must not be blocked
    // Calls: open, null (cancel), open again. The third proves the guard cleared
    // and the later deploy opened a fresh advisory rather than being blocked.
    expect(setPreDeployAdvisory).toHaveBeenCalledTimes(3);
    expect(setPreDeployAdvisory.mock.calls[2][0]).toMatchObject({ stackName: 'web' });
  });
});

describe('useStackActions.bypassPolicyAndRetry', () => {
  const payload = {
    error: 'blocked',
    policy: { id: 1, name: 'block-high', maxSeverity: 'HIGH' },
    violations: [{ imageRef: 'nginx:1.14', severity: 'CRITICAL', criticalCount: 1, highCount: 0, scanId: 1 }],
  };

  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  it('retries an update bypass against the update endpoint with ?ignorePolicy=true', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 200 })); // update OK
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response('[]', { status: 200 })); // containers refresh
    const { result } = setup({
      overlay: { policyBlock: { stackName: 'web', stackFile: 'web.yml', action: 'update', payload, nodeId: 1 } as never },
    });
    await result.current.bypassPolicyAndRetry();
    const urls = vi.mocked(apiFetch).mock.calls.map(c => String(c[0]));
    expect(urls).toContain('/stacks/web/update?ignorePolicy=true');
    expect(urls.some(u => u.includes('/deploy'))).toBe(false);
  });

  it('retries a deploy bypass against the deploy endpoint with ?ignorePolicy=true', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 200 })); // deploy OK
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response('[]', { status: 200 })); // containers refresh
    const { result } = setup({
      overlay: { policyBlock: { stackName: 'web', stackFile: 'web.yml', action: 'deploy', payload, nodeId: 1 } as never },
    });
    await result.current.bypassPolicyAndRetry();
    const urls = vi.mocked(apiFetch).mock.calls.map(c => String(c[0]));
    expect(urls).toContain('/stacks/web/deploy?ignorePolicy=true');
    expect(urls.some(u => u.includes('/update'))).toBe(false);
  });

  it('retries a rollback bypass against the rollback endpoint with ?ignorePolicy=true', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 200 })); // rollback OK
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response('content', { status: 200 })); // content reload
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ exists: true }), { status: 200 })); // backup info
    const { result } = setup({
      overlay: { policyBlock: { stackName: 'web', stackFile: 'web.yml', action: 'rollback', payload, nodeId: 1 } as never },
    });
    await result.current.bypassPolicyAndRetry();
    const urls = vi.mocked(apiFetch).mock.calls.map(c => String(c[0]));
    expect(urls).toContain('/stacks/web.yml/rollback?ignorePolicy=true');
  });

  it('blocks the bypass when the policy block was captured for another node, even once it is fully hydrated', async () => {
    vi.mocked(apiFetch).mockReset();
    const { result, stackListState, rerender, activeNodeHolder } = setup({
      overlay: { policyBlock: { stackName: 'web', stackFile: 'web.yml', action: 'update', payload, nodeId: 1 } as never },
    });
    // The block was raised on node 1; the operator switches to node 2, which
    // finishes hydrating (readiness true for node 2).
    activeNodeHolder.current = { id: 2, type: 'remote' } as ActiveNode;
    rerender();
    vi.mocked(stackListState.hydrationReady).mockReturnValue(true);
    await result.current.bypassPolicyAndRetry();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('retries on the policy block node when it is still the active node', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 200 })); // update OK
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response('[]', { status: 200 })); // containers refresh
    const { result } = setup({
      overlay: { policyBlock: { stackName: 'web', stackFile: 'web.yml', action: 'update', payload, nodeId: 1 } as never },
    });
    await result.current.bypassPolicyAndRetry();
    const updateCall = vi.mocked(apiFetch).mock.calls.find(c => String(c[0]).includes('/update?ignorePolicy=true'));
    expect(updateCall).toBeDefined();
    expect((updateCall![1] as { nodeId?: number | null }).nodeId).toBe(1);
  });

  it('does nothing when no policy block is stored', async () => {
    const { result } = setup({ overlay: { policyBlock: null as never } });
    await result.current.bypassPolicyAndRetry();
    expect(apiFetch).not.toHaveBeenCalled();
  });
});

describe('Rollback from the stack menu', () => {
  const blockBody = {
    error: 'Policy "block-high" blocked rollback: 1 image(s)',
    code: 'ROLLBACK_PROHIBITED',
    policy: { id: 1, name: 'block-high', maxSeverity: 'HIGH' },
    violations: [{ imageRef: 'nginx:1.14', severity: 'CRITICAL', criticalCount: 1, highCount: 0, scanId: 1 }],
  };

  // The real menu wired to the real handler, so what is asserted is the request
  // a click produces and not how the two are connected.
  async function clickMenuRollback(rollbackStack: () => Promise<void>) {
    const noop = vi.fn();
    render(createElement(StackIdentityHeader, {
      stackName: 'web',
      activeNode: DEFAULT_ACTIVE_NODE as never,
      safeContainers: [],
      runtimeMode: 'running',
      can: () => true,
      trivy: { available: false },
      backupInfo: { exists: true, timestamp: null },
      loadingAction: null,
      stackMisconfigScanning: false,
      deployStack: noop,
      restartStack: noop,
      stopStack: noop,
      updateStack: noop,
      rollbackStack,
      scanStackConfig: noop,
      requestDeleteStack: noop,
      requestTakeDownStack: noop,
      showTakeDown: false,
      actionsReady: true,
    }));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(screen.getByRole('menuitem', { name: /Rollback/ }));
  }

  const rollbackCalls = () => vi.mocked(apiFetch).mock.calls
    .filter(([url]) => String(url).includes('/rollback'))
    .map(([url, options]) => ({ url: String(url), nodeId: (options as { nodeId?: number | null }).nodeId }));

  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  it('requests a plain rollback', async () => {
    vi.mocked(apiFetch).mockImplementation(async () => new Response('[]', { status: 200 }));
    const { result } = setup();
    await clickMenuRollback(result.current.rollbackStack);
    await waitFor(() => expect(rollbackCalls()).toEqual([{ url: '/stacks/web.yml/rollback', nodeId: 1 }]));
  });

  it.each([
    ['a warning that stays 30 seconds when it names containers or what is not back', { notRestored: 'Sencho kept 1 container.' }, 'warning', [{ duration: 30_000 }]],
    ['a success that stays 30 seconds when it says where content was kept', { keptFiles: ['rollback-kept/20260102T030405Z/state.db'] }, 'success', [{ duration: 30_000 }]],
    ['a success otherwise', { note: 'Images were pinned.' }, 'success', []],
  ] as const)('shows the answer of a rollback as %s', async (_what, fields, kind, options) => {
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.warning).mockClear();
    vi.mocked(apiFetch).mockImplementation(async (url) => new Response(
      String(url).includes('/rollback') ? JSON.stringify({ message: 'Stack rolled back. Details.', ...fields }) : '[]', { status: 200 },
    ));
    const { result } = setup();
    await clickMenuRollback(result.current.rollbackStack);
    await waitFor(() => expect(toast[kind]).toHaveBeenCalledWith('Stack rolled back. Details.', ...options));
    expect(toast[kind === 'warning' ? 'success' : 'warning']).not.toHaveBeenCalled();
  });

  it('asks for confirmation when a policy blocks it, then retries the rollback on the same node', async () => {
    vi.mocked(apiFetch).mockImplementation(async (url: string) => (
      String(url) === '/stacks/web.yml/rollback'
        ? new Response(JSON.stringify(blockBody), { status: 409 })
        : new Response('[]', { status: 200 })
    ));
    const { result, overlayState } = setup();
    vi.mocked(overlayState.setPolicyBlock).mockImplementation((next) => {
      Object.assign(overlayState, { policyBlock: next });
    });

    await clickMenuRollback(result.current.rollbackStack);
    await waitFor(() => expect(overlayState.policyBlock).toMatchObject({
      stackName: 'web', stackFile: 'web.yml', action: 'rollback', nodeId: 1,
    }));
    expect(rollbackCalls()).toHaveLength(1);

    await act(async () => { await result.current.bypassPolicyAndRetry(); });
    expect(rollbackCalls()).toEqual([
      { url: '/stacks/web.yml/rollback', nodeId: 1 },
      { url: '/stacks/web.yml/rollback?ignorePolicy=true', nodeId: 1 },
    ]);
    const urls = vi.mocked(apiFetch).mock.calls.map(([url]) => String(url));
    expect(urls.some(url => /\/(deploy|update)\b/.test(url))).toBe(false);
    expect(overlayState.policyBlock).toBeNull();
  });

  it.each([
    ['says so when the blocked rollback could not put every file back', { failureClass: 'post_mutation', error: 'Blocked. Some stack files could not be put back as they were; check them before deploying again.' }, 'Blocked. Some stack files could not be put back as they were; check them before deploying again.'],
    ['names the policy when every file is back', {}, 'Rollback blocked by policy "block-high"'],
  ])('%s', async (_name, extra, message) => {
    vi.mocked(toast.error).mockClear();
    vi.mocked(apiFetch).mockImplementation(async (url: string) => (
      String(url) === '/stacks/web.yml/rollback'
        ? new Response(JSON.stringify({ ...blockBody, ...extra }), { status: 409 })
        : new Response('[]', { status: 200 })
    ));
    const { result, overlayState } = setup();
    await clickMenuRollback(result.current.rollbackStack);
    await waitFor(() => expect(overlayState.setPolicyBlock).toHaveBeenCalled());
    expect(vi.mocked(toast.error).mock.calls.map(([text]) => text)).toEqual([message]);
  });

  it('retries the stack named in the confirmation after another stack was opened', async () => {
    vi.mocked(apiFetch).mockImplementation(async () => new Response('restored: true', { status: 200 }));
    const { result, editorState } = setup({
      stackList: { selectedFile: 'api.yml', files: ['api.yml', 'web.yml'] },
      overlay: {
        policyBlock: { stackName: 'web', stackFile: 'web.yml', action: 'rollback', payload: blockBody, nodeId: 1 } as never,
      },
    });
    await act(async () => { await result.current.bypassPolicyAndRetry(); });
    expect(rollbackCalls()).toEqual([{ url: '/stacks/web.yml/rollback?ignorePolicy=true', nodeId: 1 }]);
    // The open editor belongs to the other stack, so its buffers stay as they are.
    expect(editorState.setContent).not.toHaveBeenCalled();
    expect(editorState.setOriginalContent).not.toHaveBeenCalled();
    expect(editorState.setBackupInfo).not.toHaveBeenCalled();
  });

  const restoredContent = 'services:\n  web:\n    image: nginx:1.27\n';
  const restoredBackup = { exists: true, timestamp: 1700000000000 };

  function restoredStackResponse(url: string): Response {
    if (url.endsWith('/backup')) return okJson(restoredBackup);
    if (url === '/stacks/web.yml') return new Response(restoredContent, { status: 200 });
    return okJson([]);
  }

  it('shows the restored content and backup details when the stack is still open', async () => {
    vi.mocked(apiFetch).mockImplementation(async (url: string) => restoredStackResponse(String(url)));
    const { result, editorState } = setup({ activeNode: { id: 7, name: 'Remote', type: 'remote' } as ActiveNode });
    await act(async () => { await result.current.rollbackStack(); });

    expect(editorState.setContent).toHaveBeenCalledWith(restoredContent);
    expect(editorState.setOriginalContent).toHaveBeenCalledWith(restoredContent);
    expect(editorState.setBackupInfo).toHaveBeenCalledWith(restoredBackup);
    expect(apiFetch).toHaveBeenCalledWith('/stacks/web.yml', expect.objectContaining({ nodeId: 7 }));
    expect(apiFetch).toHaveBeenCalledWith('/stacks/web.yml/backup', expect.objectContaining({ nodeId: 7 }));
  });

  it('leaves the editor alone when a stack of the same name is open on another node', async () => {
    let finishRollback: () => void = () => {};
    vi.mocked(apiFetch).mockImplementation((url: string) => (
      String(url).includes('/rollback')
        ? new Promise<Response>((resolve) => { finishRollback = () => resolve(okJson({})); })
        : Promise.resolve(restoredStackResponse(String(url)))
    ));
    const { result, rerender, activeNodeHolder, editorState, stackListState } = setup();
    const rollback = result.current.rollbackStack();
    expect(rollbackCalls()).toEqual([{ url: '/stacks/web.yml/rollback', nodeId: 1 }]);

    activeNodeHolder.current = { id: 2, name: 'Remote', type: 'remote' } as ActiveNode;
    rerender();
    await act(async () => {
      finishRollback();
      await rollback;
    });

    expect(stackListState.recordActionSuccess).toHaveBeenCalledWith('web.yml');
    expect(editorState.setContent).not.toHaveBeenCalled();
    expect(editorState.setOriginalContent).not.toHaveBeenCalled();
    expect(editorState.setBackupInfo).not.toHaveBeenCalled();
  });
});

describe('useStackActions.attemptLeaveEditor (mobile back / nav guard)', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  it('stashes the navigation when the editor is dirty instead of running it', () => {
    const perform = vi.fn();
    // Default fixture: content !== originalContent and a stack is selected → dirty.
    const { result, overlayState } = setup();
    result.current.attemptLeaveEditor(perform);
    expect(perform).not.toHaveBeenCalled();
    expect(overlayState.setPendingLeaveAction).toHaveBeenCalledWith({ run: perform });
  });

  it.each([
    ['a stashed navigation', { pendingLeaveAction: { run: vi.fn() } }],
    ['a stack load', { pendingUnsavedLoad: 'other.yml' }],
  ])('refuses the navigation and says so when %s already owns the dialog', (_owner, overlay) => {
    const perform = vi.fn();
    const { result, overlayState } = setup({ overlay });
    result.current.attemptLeaveEditor(perform);
    expect(perform).not.toHaveBeenCalled();
    // The open prompt keeps its own navigation; nothing replaces it.
    expect(overlayState.setPendingLeaveAction).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/unsaved-changes prompt first/));
  });

  it('runs the navigation immediately when the editor is clean', () => {
    const perform = vi.fn();
    const { result, overlayState } = setup({
      editorState: { content: 'same', originalContent: 'same' },
    });
    result.current.attemptLeaveEditor(perform);
    expect(perform).toHaveBeenCalledTimes(1);
    expect(overlayState.setPendingLeaveAction).not.toHaveBeenCalled();
  });

  it('runs the stashed leave action and clears it on discardAndLoadPending', () => {
    const run = vi.fn();
    const { result, overlayState, editorState } = setup({ overlay: { pendingLeaveAction: { run } } });
    result.current.discardAndLoadPending();
    expect(run).toHaveBeenCalledTimes(1);
    expect(overlayState.setPendingLeaveAction).toHaveBeenCalledWith(null);
    expect(editorState.setContent).toHaveBeenCalledWith(editorState.originalContent);
  });

  it('gives a stashed leave action precedence over a coexisting pending load', () => {
    const run = vi.fn();
    const { result } = setup({ overlay: { pendingLeaveAction: { run }, pendingUnsavedLoad: 'other.yml' } });
    result.current.discardAndLoadPending();
    expect(run).toHaveBeenCalledTimes(1);
    // The leave branch returns before the load branch, so no stack fetch fires.
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('lets a node switch carry its own resume step: the stashed action runs and discard does not switch on its own', () => {
    // The shell parks a queued destination on the leave action when a node
    // switch waits on this dialog; the action finishes the switch itself.
    const run = vi.fn();
    const setActiveNode = vi.fn();
    const targetNode = { id: 1, type: 'local' } as Parameters<typeof useStackActions>[0]['activeNode'];
    const { result } = setup({
      overlay: {
        pendingLeaveAction: { run },
        pendingUnsavedLoad: '__node-switch-pending__',
        pendingUnsavedNode: targetNode as never,
      },
      setActiveNode,
    });
    result.current.discardAndLoadPending();
    expect(run).toHaveBeenCalledTimes(1);
    expect(setActiveNode).not.toHaveBeenCalled();
  });

  it('clears a stashed leave action on cancel', () => {
    const { result, overlayState } = setup({ overlay: { pendingLeaveAction: { run: vi.fn() } } });
    result.current.cancelPendingUnsavedLoad();
    expect(overlayState.setPendingLeaveAction).toHaveBeenCalledWith(null);
    expect(overlayState.setPendingLoadOptions).toHaveBeenCalledWith(null);
  });
});

describe('useStackActions open/close compose editor', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  it('openComposeEditor sets editingCompose, compose tab, and isEditing when permitted', () => {
    const { result, editorState } = setup();
    result.current.openComposeEditor();
    expect(editorState.setEditingCompose).toHaveBeenCalledWith(true);
    expect(editorState.setActiveTab).toHaveBeenCalledWith('compose');
    expect(editorState.setIsEditing).toHaveBeenCalledWith(true);
  });

  it('openComposeEditor is a no-op when canEditStack returns false', () => {
    const { result, editorState } = setup({ canEditStack: () => false });
    result.current.openComposeEditor();
    expect(editorState.setEditingCompose).not.toHaveBeenCalled();
  });

  it('closeComposeEditor reverts both buffers when .env is dirty and compose tab is active', () => {
    const { result, editorState } = setup({
      editorState: {
        activeTab: 'compose',
        content: 'compose-clean',
        originalContent: 'compose-clean',
        envContent: 'env-dirty',
        originalEnvContent: 'env-clean',
      },
    });
    result.current.closeComposeEditor();
    expect(editorState.setContent).toHaveBeenCalledWith('compose-clean');
    expect(editorState.setEnvContent).toHaveBeenCalledWith('env-clean');
    expect(editorState.setEditingCompose).toHaveBeenCalledWith(false);
  });

  it('closeComposeEditor reverts both buffers when compose is dirty and files tab is active', () => {
    const { result, editorState } = setup({
      editorState: {
        activeTab: 'files',
        content: 'compose-dirty',
        originalContent: 'compose-clean',
        envContent: 'env-clean',
        originalEnvContent: 'env-clean',
      },
    });
    result.current.closeComposeEditor();
    expect(editorState.setContent).toHaveBeenCalledWith('compose-clean');
    expect(editorState.setEnvContent).toHaveBeenCalledWith('env-clean');
    expect(editorState.setEditingCompose).toHaveBeenCalledWith(false);
  });
});

describe('useStackActions loadFile startInComposeEdit + pending options', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  it('defers a dirty load and stores pendingLoadOptions', async () => {
    const { result, overlayState } = setup({
      editorState: { content: 'dirty', originalContent: 'clean' },
      stackList: { selectedFile: 'web.yml' },
    });
    await result.current.loadFile('new.yml', { startInComposeEdit: true });
    expect(overlayState.setPendingUnsavedLoad).toHaveBeenCalledWith('new.yml');
    expect(overlayState.setPendingLoadOptions).toHaveBeenCalledWith({ startInComposeEdit: true });
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('opens compose edit after load when startInComposeEdit and canEditStack(target) both pass', async () => {
    const canEditStack = vi.fn((id: string) => id === 'target.yml' || id === 'target');
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      const u = String(url);
      if (u === '/stacks/target.yml') return Promise.resolve(new Response('services: {}', { status: 200 }));
      if (u.includes('/envs')) return Promise.resolve(new Response(JSON.stringify({ envFiles: [] }), { status: 200 }));
      if (u.includes('/containers')) return Promise.resolve(new Response('[]', { status: 200 }));
      if (u.includes('/backup')) return Promise.resolve(new Response(JSON.stringify({ exists: false }), { status: 200 }));
      return Promise.resolve(new Response('', { status: 404 }));
    });
    const { result, editorState } = setup({
      editorState: { content: 'same', originalContent: 'same' },
      stackList: { selectedFile: null },
      canEditStack,
    });
    await result.current.loadFile('target.yml', { startInComposeEdit: true });
    expect(canEditStack).toHaveBeenCalledWith('target.yml');
    expect(editorState.setEditingCompose).toHaveBeenCalledWith(true);
    expect(editorState.setIsEditing).toHaveBeenCalledWith(true);
  });

  it('does not auto-edit when canEditStack rejects the loaded target', async () => {
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      const u = String(url);
      if (u === '/stacks/target.yml') return Promise.resolve(new Response('services: {}', { status: 200 }));
      if (u.includes('/envs')) return Promise.resolve(new Response(JSON.stringify({ envFiles: [] }), { status: 200 }));
      if (u.includes('/containers')) return Promise.resolve(new Response('[]', { status: 200 }));
      if (u.includes('/backup')) return Promise.resolve(new Response(JSON.stringify({ exists: false }), { status: 200 }));
      return Promise.resolve(new Response('', { status: 404 }));
    });
    const { result, editorState } = setup({
      editorState: { content: 'same', originalContent: 'same' },
      stackList: { selectedFile: null },
      canEditStack: () => false,
    });
    await result.current.loadFile('target.yml', { startInComposeEdit: true });
    // loadFile always clears editingCompose at start; never re-opens.
    expect(editorState.setEditingCompose).toHaveBeenCalledWith(false);
    expect(editorState.setEditingCompose).not.toHaveBeenCalledWith(true);
  });

  it('forwards pendingLoadOptions through discardAndLoadPending for a dirty stack', async () => {
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      const u = String(url);
      if (u === '/stacks/other.yml') return Promise.resolve(new Response('services: {}', { status: 200 }));
      if (u.includes('/envs')) return Promise.resolve(new Response(JSON.stringify({ envFiles: [] }), { status: 200 }));
      if (u.includes('/containers')) return Promise.resolve(new Response('[]', { status: 200 }));
      if (u.includes('/backup')) return Promise.resolve(new Response(JSON.stringify({ exists: false }), { status: 200 }));
      return Promise.resolve(new Response('', { status: 404 }));
    });
    // Buffers stay dirty in the mock (setContent does not update content), so
    // discardAndLoadPending must resume with skipUnsavedCheck or loadFile
    // would re-defer.
    const { result, editorState, overlayState } = setup({
      editorState: { content: 'dirty', originalContent: 'clean', envContent: '', originalEnvContent: '' },
      overlay: {
        pendingUnsavedLoad: 'other.yml',
        pendingLoadOptions: { startInComposeEdit: true },
      },
      stackList: { selectedFile: 'web.yml' },
    });
    result.current.discardAndLoadPending();
    await vi.waitFor(() => {
      expect(editorState.setEditingCompose).toHaveBeenCalledWith(true);
    });
    // Must not re-stash the pending load.
    expect(overlayState.setPendingUnsavedLoad).toHaveBeenCalledWith(null);
    expect(overlayState.setPendingUnsavedLoad).not.toHaveBeenCalledWith('other.yml');
  });

  it('node-switch pending load sets active node and never calls loadFile with the token', async () => {
    const setActiveNode = vi.fn();
    const targetNode = { id: 9, type: 'remote' } as Parameters<typeof useStackActions>[0]['activeNode'];
    const { result } = setup({
      overlay: {
        pendingUnsavedLoad: '__node-switch-pending__',
        pendingUnsavedNode: targetNode as never,
        pendingLoadOptions: { startInComposeEdit: true },
      },
      setActiveNode,
    });
    result.current.discardAndLoadPending();
    expect(setActiveNode).toHaveBeenCalledWith(targetNode);
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('loadFileOnNode defers with options when dirty', async () => {
    const node = { id: 2, type: 'remote' } as Parameters<typeof useStackActions>[0]['activeNode'];
    const { result, overlayState } = setup({
      editorState: { content: 'dirty', originalContent: 'clean' },
      stackList: { selectedFile: 'web.yml' },
    });
    await result.current.loadFileOnNode(node!, 'other.yml', { startInComposeEdit: true });
    expect(overlayState.setPendingUnsavedNode).toHaveBeenCalledWith(node);
    expect(overlayState.setPendingUnsavedLoad).toHaveBeenCalledWith('other.yml');
    expect(overlayState.setPendingLoadOptions).toHaveBeenCalledWith({ startInComposeEdit: true });
  });

  it('loadFileOnNode defers same-filename navigation to a different node when dirty', async () => {
    const node = { id: 2, type: 'remote' } as Parameters<typeof useStackActions>[0]['activeNode'];
    const { result, overlayState } = setup({
      editorState: { content: 'dirty', originalContent: 'clean' },
      stackList: { selectedFile: 'web.yml' },
    });
    await result.current.loadFileOnNode(node!, 'web.yml');
    expect(overlayState.setPendingUnsavedNode).toHaveBeenCalledWith(node);
    expect(overlayState.setPendingUnsavedLoad).toHaveBeenCalledWith('web.yml');
    expect(overlayState.setPendingLoadOptions).toHaveBeenCalledWith(null);
  });
});

describe('useStackActions update readiness routing', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  function routeUpdateOk() {
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/update')) return Promise.resolve(new Response('', { status: 200 }));
      return Promise.resolve(new Response('[]', { status: 200 }));
    });
  }

  it('opens the readiness dialog instead of posting when the node has update-guard', async () => {
    routeUpdateOk();
    const { result, overlayState } = setup({ hasUpdateGuard: true });
    await act(async () => { await result.current.updateStack(); });
    expect(overlayState.setUpdateReadiness).toHaveBeenCalledWith(
      expect.objectContaining({ stackName: 'web', stackFile: 'web.yml' }),
    );
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('routes a sidebar/context-menu update through the readiness dialog too', async () => {
    routeUpdateOk();
    const { result, overlayState } = setup({ hasUpdateGuard: true });
    await act(async () => { await result.current.executeStackActionByFile('web.yml', 'update', 'update'); });
    expect(overlayState.setUpdateReadiness).toHaveBeenCalledWith(
      expect.objectContaining({ stackName: 'web', stackFile: 'web.yml' }),
    );
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('runs the shared update executor when the dialog proceeds', async () => {
    routeUpdateOk();
    const { result, overlayState, stackListState } = setup({ hasUpdateGuard: true });
    await act(async () => { await result.current.updateStack(); });
    const pending = vi.mocked(overlayState.setUpdateReadiness).mock.calls[0][0] as
      { stackName: string; stackFile: string; proceed: () => void };
    expect(pending).not.toBeNull();
    await act(async () => { pending.proceed(); });
    expect(overlayState.setUpdateReadiness).toHaveBeenLastCalledWith(null);
    const urls = vi.mocked(apiFetch).mock.calls.map(c => String(c[0]));
    expect(urls).toContain('/stacks/web/update');
    expect(stackListState.recordActionSuccess).toHaveBeenCalledWith('web.yml');
  });

  it('does nothing while the stack is busy, with or without the dialog', async () => {
    routeUpdateOk();
    const { result, overlayState } = setup({
      hasUpdateGuard: true,
      stackList: { isStackBusy: vi.fn().mockReturnValue(true) as never },
    });
    await act(async () => { await result.current.updateStack(); });
    expect(overlayState.setUpdateReadiness).not.toHaveBeenCalled();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('updates directly without the capability, from both entry points', async () => {
    routeUpdateOk();
    const { result, overlayState } = setup();
    await act(async () => { await result.current.updateStack(); });
    await act(async () => { await result.current.executeStackActionByFile('web.yml', 'update', 'update'); });
    expect(overlayState.setUpdateReadiness).not.toHaveBeenCalled();
    const updatePosts = vi.mocked(apiFetch).mock.calls.filter(c => String(c[0]) === '/stacks/web/update');
    expect(updatePosts).toHaveLength(2);
  });
});

describe('useStackActions recovery records', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  // Route every apiFetch by URL so the failure paths (which also refetch
  // /containers) get sensible responses.
  function routeApi(updateStatus: number, body = '{"error":"boom"}') {
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/update') || u.includes('/deploy') || u.includes('/restart')) {
        return Promise.resolve(new Response(body, { status: updateStatus }));
      }
      if (u.includes('/containers')) return Promise.resolve(new Response('[]', { status: 200 }));
      if (u.includes('/backup')) return Promise.resolve(new Response('{"exists":false,"timestamp":null}', { status: 200 }));
      return Promise.resolve(new Response('[]', { status: 200 }));
    });
  }

  it('records a failure and refetches containers when an update fails', async () => {
    routeApi(500);
    const { result, stackListState, editorState } = setup();
    await act(async () => { await result.current.updateStack(); });
    expect(stackListState.recordActionFailure).toHaveBeenCalledWith(
      'web.yml',
      expect.objectContaining({ action: 'update', errorMessage: 'boom', rolledBack: false }),
    );
    expect(editorState.setContainers).toHaveBeenCalled();
    expect(stackListState.recordActionSuccess).not.toHaveBeenCalled();
  });

  it('clears the record on a successful update', async () => {
    routeApi(200, '');
    const { result, stackListState } = setup();
    await act(async () => { await result.current.updateStack(); });
    expect(stackListState.recordActionSuccess).toHaveBeenCalledWith('web.yml');
    expect(stackListState.recordActionFailure).not.toHaveBeenCalled();
  });

  it('toasts recheckWarning from a successful update response body', async () => {
    const warning = 'Digest still detected after update.';
    routeApi(200, JSON.stringify({ status: 'Update completed', healthGateId: 'gate-1', recheckWarning: warning }));
    const { result } = setup();
    await act(async () => { await result.current.updateStack(); });
    expect(toast.info).toHaveBeenCalledWith('Stack updated. Verifying health...');
    expect(toast.info).toHaveBeenCalledWith(warning);
  });

  it('does not record a failure for a stack-op-in-progress 409', async () => {
    const inProgress = JSON.stringify({
      code: 'stack_op_in_progress',
      inProgress: { action: 'update', startedAt: 1, user: 'someone' },
    });
    vi.mocked(apiFetch).mockResolvedValue(new Response(inProgress, { status: 409 }));
    const { result, stackListState } = setup();
    await act(async () => { await result.current.updateStack(); });
    expect(stackListState.recordActionFailure).not.toHaveBeenCalled();
  });

  it('stores the deploy-feedback last line only for the matching stack', async () => {
    routeApi(500);
    const getLastDeployOutputLine = (stackName: string) =>
      stackName === 'web' ? 'pulling app ...' : undefined;
    const { result, stackListState } = setup({ getLastDeployOutputLine });
    await act(async () => { await result.current.updateStack(); });
    expect(stackListState.recordActionFailure).toHaveBeenCalledWith(
      'web.yml',
      expect.objectContaining({ lastOutputLine: 'pulling app ...' }),
    );
  });

  it('does not record a recovery panel for a failed stop (not recoverable)', async () => {
    routeApi(500);
    const { result, stackListState } = setup();
    await act(async () => { await result.current.stopStack(); });
    expect(stackListState.recordActionFailure).not.toHaveBeenCalled();
  });

  it('records a deploy failure and carries the rolledBack flag', async () => {
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/deploy')) {
        return Promise.resolve(new Response('{"error":"crash","rolledBack":true}', { status: 500 }));
      }
      if (u.includes('/containers')) return Promise.resolve(new Response('[]', { status: 200 }));
      return Promise.resolve(new Response('[]', { status: 200 }));
    });
    const { result, stackListState } = setup();
    await act(async () => {
      await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    });
    expect(stackListState.recordActionFailure).toHaveBeenCalledWith(
      'web.yml',
      expect.objectContaining({ action: 'deploy', rolledBack: true, errorMessage: 'crash' }),
    );
  });

  it('carries the server failure classification into the recovery record', async () => {
    const body = JSON.stringify({
      error: 'port is already allocated',
      rolledBack: false,
      failure: { reason: 'port_conflict', label: 'Host port conflict', suggestion: 'Free the port, then retry.' },
    });
    routeApi(500, body);
    const { result, stackListState } = setup();
    await act(async () => { await result.current.updateStack(); });
    expect(stackListState.recordActionFailure).toHaveBeenCalledWith(
      'web.yml',
      expect.objectContaining({
        failure: { reason: 'port_conflict', label: 'Host port conflict', suggestion: 'Free the port, then retry.' },
      }),
    );
  });

  it('ignores a malformed failure field in the response body', async () => {
    routeApi(500, JSON.stringify({ error: 'boom', failure: { reason: 42 } }));
    const { result, stackListState } = setup();
    await act(async () => { await result.current.updateStack(); });
    expect(stackListState.recordActionFailure).toHaveBeenCalledWith(
      'web.yml',
      expect.objectContaining({ failure: undefined }),
    );
  });

  it('synthesizes a node_unreachable classification for a gateway 502 with no body', async () => {
    routeApi(502, 'Bad Gateway');
    const { result, stackListState } = setup();
    await act(async () => { await result.current.updateStack(); });
    expect(stackListState.recordActionFailure).toHaveBeenCalledWith(
      'web.yml',
      expect.objectContaining({
        failure: expect.objectContaining({ reason: 'node_unreachable' }),
      }),
    );
  });

  it('does not mislabel an unrelated JSON 503 as node_unreachable', async () => {
    routeApi(503, JSON.stringify({ error: 'maintenance window' }));
    const { result, stackListState } = setup();
    await act(async () => { await result.current.updateStack(); });
    expect(stackListState.recordActionFailure).toHaveBeenCalledWith(
      'web.yml',
      expect.objectContaining({ failure: undefined }),
    );
  });

  it('synthesizes node_unreachable for a docker_unavailable 503 without a classified body', async () => {
    routeApi(503, JSON.stringify({ error: 'daemon gone', code: 'docker_unavailable' }));
    const { result, stackListState } = setup();
    await act(async () => { await result.current.updateStack(); });
    expect(stackListState.recordActionFailure).toHaveBeenCalledWith(
      'web.yml',
      expect.objectContaining({
        failure: expect.objectContaining({ reason: 'node_unreachable' }),
      }),
    );
  });

  it('records a rollback failure', async () => {
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/rollback')) return Promise.resolve(new Response('{"error":"no backup"}', { status: 500 }));
      if (u.includes('/containers')) return Promise.resolve(new Response('[]', { status: 200 }));
      return Promise.resolve(new Response('[]', { status: 200 }));
    });
    const { result, stackListState } = setup();
    await act(async () => { await result.current.rollbackStack(); });
    expect(stackListState.recordActionFailure).toHaveBeenCalledWith(
      'web.yml',
      expect.objectContaining({ action: 'rollback', rolledBack: false, errorMessage: 'no backup' }),
    );
  });

  it('does not record a failure when only the post-rollback refetch fails', async () => {
    let rolledBack = false;
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/rollback')) { rolledBack = true; return Promise.resolve(new Response(null, { status: 200 })); }
      // After a successful rollback, the cosmetic content refetch throws.
      if (rolledBack && u.endsWith('/stacks/web.yml')) return Promise.reject(new Error('network blip'));
      return Promise.resolve(new Response('[]', { status: 200 }));
    });
    const { result, stackListState } = setup();
    await act(async () => { await result.current.rollbackStack(); });
    expect(stackListState.recordActionSuccess).toHaveBeenCalledWith('web.yml');
    expect(stackListState.recordActionFailure).not.toHaveBeenCalled();
  });

  it('refreshes containers after a successful rollback (rollback redeploys)', async () => {
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/rollback')) return Promise.resolve(new Response(null, { status: 200 }));
      if (u.includes('/containers')) {
        return Promise.resolve(new Response('[{"Id":"c1","Names":["/web"],"State":"running"}]', { status: 200 }));
      }
      return Promise.resolve(new Response('', { status: 200 }));
    });
    const { result, stackListState, editorState } = setup();
    await act(async () => { await result.current.rollbackStack(); });
    expect(stackListState.recordActionSuccess).toHaveBeenCalledWith('web.yml');
    expect(editorState.setContainers).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ Id: 'c1' })]),
    );
    expect(stackListState.recordActionFailure).not.toHaveBeenCalled();
  });

  it('does not record a rollback failure when the post-rollback container refresh fails', async () => {
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/rollback')) return Promise.resolve(new Response(null, { status: 200 }));
      if (u.includes('/containers')) return Promise.reject(new Error('network blip'));
      return Promise.resolve(new Response('', { status: 200 }));
    });
    const { result, stackListState } = setup();
    await act(async () => { await result.current.rollbackStack(); });
    expect(stackListState.recordActionSuccess).toHaveBeenCalledWith('web.yml');
    expect(stackListState.recordActionFailure).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Stack rolled back from recovery generation.');
  });

  it('toasts the backend generation rollback message', async () => {
    vi.mocked(apiFetch).mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/rollback')) {
        return Promise.resolve(new Response(
          JSON.stringify({ message: 'Restored generation gen-1.', recoveryId: 'gen-1' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ));
      }
      return Promise.resolve(new Response('[]', { status: 200 }));
    });
    const { result } = setup();
    await act(async () => { await result.current.rollbackStack(); });
    expect(toast.success).toHaveBeenCalledWith('Restored generation gen-1.');
  });
});

describe('useStackActions refusal target binding', () => {
  const refusalBody = JSON.stringify({
    error: 'This operation would stop socket-proxy, which carries Sencho\'s Docker connection.',
    code: 'docker_endpoint_protected',
    reason: 'provider',
    service: 'socket-proxy',
  });

  it('binds a Delete refusal to the dialog target, not the selected file', async () => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch).mockResolvedValue(new Response(refusalBody, { status: 409 }));
    const { result, overlayState } = setup({
      overlay: { deleteTarget: { name: 'other.yml', nodeId: 1 } },
      stackList: {
        selectedFile: 'selected.yml',
        files: ['selected.yml', 'other.yml'],
        stackStatuses: { 'other.yml': 'running' } as never,
      },
    });
    await act(async () => { await result.current.deleteStack(false); });
    expect(overlayState.openDockerEndpointProtected).toHaveBeenCalledWith(expect.objectContaining({
      service: 'socket-proxy',
      stackFile: 'other.yml',
    }));
    expect(overlayState.closeDeleteDialog).toHaveBeenCalled();
  });

  it('does not retarget a refused operation to the node active when the answer arrives', async () => {
    vi.mocked(apiFetch).mockReset();
    let resolveResponse!: (response: Response) => void;
    vi.mocked(apiFetch).mockReturnValue(new Promise<Response>(resolve => { resolveResponse = resolve; }));
    const { result, overlayState, rerender, activeNodeHolder } = setup({
      overlay: { deleteTarget: { name: 'other.yml', nodeId: 1 } },
      stackList: {
        selectedFile: 'selected.yml',
        files: ['selected.yml', 'other.yml'],
        stackStatuses: { 'other.yml': 'running' } as never,
      },
    });
    const pending = result.current.deleteStack(false);
    // The operator moves to another node while the DELETE is in flight.
    activeNodeHolder.current = { id: 2, name: 'Other', type: 'remote' } as ActiveNode;
    rerender();
    await act(async () => {
      resolveResponse(new Response(refusalBody, { status: 409 }));
      await pending;
    });
    expect(overlayState.openDockerEndpointProtected).toHaveBeenCalledWith(expect.objectContaining({
      nodeId: 1,
      nodeName: 'Local',
      nodeType: 'local',
      stackFile: 'other.yml',
    }));
  });

  it('binds a Take down refusal to the dialog target, not the selected file', async () => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch).mockResolvedValue(new Response(refusalBody, { status: 409 }));
    const { result, overlayState } = setup({
      overlay: { takeDownTarget: { name: 'other.yml', nodeId: 1 } },
      stackList: {
        selectedFile: 'selected.yml',
        files: ['selected.yml', 'other.yml'],
        stackStatuses: { 'other.yml': 'running' } as never,
      },
    });
    await act(async () => { await result.current.takeDownStack(false); });
    expect(overlayState.openDockerEndpointProtected).toHaveBeenCalledWith(expect.objectContaining({
      service: 'socket-proxy',
      stackFile: 'other.yml',
    }));
    expect(overlayState.closeTakeDownDialog).toHaveBeenCalled();
  });

  describe('take down of containers the node asks about', () => {
    const id = 'c'.repeat(64);
    const container = { id, name: 'web-app-1', service: 'app', folder: '/srv/old/web', oneOff: false };
    const refusal = (confirmContainers: unknown) => new Response(
      JSON.stringify({ error: 'claimed', code: 'project_claim_conflict', confirmContainers }), { status: 409 },
    );
    const target = { name: 'web.yml', nodeId: 1 };
    const setupTakeDown = (takeDownTarget: object = target) => setup({
      overlay: { takeDownTarget: takeDownTarget as never },
      stackList: { selectedFile: 'web.yml', files: ['web.yml'] },
    });

    it('puts them in the open dialog and removes nothing yet', async () => {
      vi.mocked(apiFetch).mockReset();
      vi.mocked(apiFetch).mockResolvedValue(refusal([container]));
      const { result, overlayState } = setupTakeDown();

      await act(async () => { await result.current.takeDownStack(false); });

      const [, init] = vi.mocked(apiFetch).mock.calls.find(([url]) => url === '/stacks/web.yml/down')!;
      expect(init?.body).toBeUndefined();
      expect(overlayState.askTakeDownConfirmation).toHaveBeenCalledWith(target, [container]);
      expect(overlayState.closeTakeDownDialog).not.toHaveBeenCalled();
    });

    it('sends exactly the ids the dialog showed', async () => {
      vi.mocked(apiFetch).mockReset();
      vi.mocked(apiFetch).mockImplementation(async () => new Response('{}', { status: 200 }));
      const { result, overlayState } = setupTakeDown({ ...target, confirmContainers: [container] });

      await act(async () => { await result.current.takeDownStack(false); });

      const [, init] = vi.mocked(apiFetch).mock.calls.find(([url]) => url === '/stacks/web.yml/down')!;
      expect(JSON.parse(String(init?.body))).toEqual({ confirmContainers: [id] });
      expect(overlayState.closeTakeDownDialog).toHaveBeenCalled();
    });

    it.each([['no list', undefined], ['an entry it cannot show', [container, { name: 'x' }]]])(
      'asks nothing and says why when the refusal carries %s', async (_label, list) => {
        vi.mocked(apiFetch).mockReset();
        vi.mocked(apiFetch).mockImplementation(async () => refusal(list));
        const { result, overlayState } = setupTakeDown();

        await act(async () => { await result.current.takeDownStack(false); });

        expect(overlayState.askTakeDownConfirmation).not.toHaveBeenCalled();
        expect(overlayState.closeTakeDownDialog).not.toHaveBeenCalled();
        expect(toast.error).toHaveBeenCalledWith('claimed');
      });
  });

  it.each([
    ['pull', () => 'pullStackImages'],
    ['rollback', () => 'rollbackStack'],
    ['service stop', () => 'serviceAction'],
  ])('keeps the refused %s bound to the stack it ran on', async (_label, pick) => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch).mockResolvedValue(new Response(refusalBody, { status: 409 }));
    const { result, overlayState } = setup({
      stackList: { selectedFile: 'web.yml', files: ['web.yml'], stackStatuses: { 'web.yml': 'running' } as never },
    });
    await act(async () => {
      if (pick() === 'pullStackImages') await result.current.pullStackImages();
      else if (pick() === 'rollbackStack') await result.current.rollbackStack();
      else await result.current.serviceAction('stop', 'socket-proxy');
    });
    expect(overlayState.openDockerEndpointProtected).toHaveBeenCalledWith(expect.objectContaining({
      stackFile: 'web.yml',
    }));
  });
});

describe('useStackActions.getStackMenuVisibility', () => {
  it('gives a partial stack the running-stack lifecycle actions', () => {
    const { result } = setup({ stackList: { stackStatuses: { 'web.yml': 'partial' } as never } });
    expect(result.current.getStackMenuVisibility('web.yml')).toEqual({
      showDeploy: false, showStop: true, showRestart: true, showUpdate: true, showTakeDown: true,
    });
  });

  it('offers Take down for a running non-self stack', () => {
    const { result } = setup({ stackList: { stackStatuses: { 'web.yml': 'running' } as never } });
    expect(result.current.getStackMenuVisibility('web.yml')).toEqual({
      showDeploy: false, showStop: true, showRestart: true, showUpdate: true, showTakeDown: true,
    });
  });

  it('shows deploy (not stop/restart/update) for an exited stack', () => {
    const { result } = setup({ stackList: { stackStatuses: { 'web.yml': 'exited' } as never } });
    expect(result.current.getStackMenuVisibility('web.yml')).toEqual({
      showDeploy: true, showStop: false, showRestart: false, showUpdate: false, showTakeDown: true,
    });
  });

  it('offers Stop but not Deploy for an exited stack whose containers are restart-looping', () => {
    const { result } = setup({
      stackList: {
        stackStatuses: { 'web.yml': 'exited' } as never,
        stackCounts: { 'web.yml': { running: 0, total: 1, restarting: 1 } } as never,
      },
    });
    expect(result.current.getStackMenuVisibility('web.yml')).toEqual({
      showDeploy: false, showStop: true, showRestart: false, showUpdate: false, showTakeDown: true,
    });
  });

  it('keeps the exited-stack flags when the node does not report a restarting count', () => {
    const { result } = setup({ stackList: { stackStatuses: { 'web.yml': 'exited' } as never } });
    expect(result.current.getStackMenuVisibility('web.yml')).toEqual({
      showDeploy: true, showStop: false, showRestart: false, showUpdate: false, showTakeDown: true,
    });
  });

  it('keeps Stop hidden for a restarting self stack', () => {
    const { result } = setup({
      stackList: {
        stackStatuses: { 'sencho.yml': 'exited' } as never,
        stackSelfFlags: { 'sencho.yml': true },
        stackCounts: { 'sencho.yml': { running: 0, total: 1, restarting: 1 } } as never,
      },
    });
    expect(result.current.getStackMenuVisibility('sencho.yml')).toEqual({
      showDeploy: false, showStop: false, showRestart: false, showUpdate: false, showTakeDown: false,
    });
  });

  it('hides guarded lifecycle actions for the self stack but keeps restart', () => {
    const { result } = setup({
      stackList: {
        stackStatuses: { 'sencho.yml': 'running' } as never,
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    expect(result.current.getStackMenuVisibility('sencho.yml')).toEqual({
      showDeploy: false, showStop: false, showRestart: true, showUpdate: false, showTakeDown: false,
    });
  });

  it('opens the self-stack modal instead of calling update on a protected stack', async () => {
    const { result, overlayState, stackListState } = setup({
      stackList: {
        selectedFile: 'sencho.yml',
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    await act(async () => { await result.current.updateStack(); });
    expect(overlayState.openSelfStackProtected).toHaveBeenCalled();
    expect(stackListState.setStackAction).not.toHaveBeenCalled();
  });

  it('opens the Docker endpoint handoff instead of a plain error when the guard refuses a deploy', async () => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({
      error: 'This deploy would recreate socket-proxy, which carries Sencho\'s Docker connection.',
      code: 'docker_endpoint_protected',
      reason: 'provider',
    }), { status: 409 }));
    const { result, overlayState } = setup({
      stackList: { selectedFile: 'shared.yml', stackSelfFlags: { 'shared.yml': false } },
    });
    await act(async () => {
      await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    });
    expect(overlayState.openDockerEndpointProtected).toHaveBeenCalledWith({
      message: 'This deploy would recreate socket-proxy, which carries Sencho\'s Docker connection.',
      reason: 'provider',
      service: null,
      nodeId: 1,
      nodeName: 'Local',
      nodeType: 'local',
      stackFile: 'shared.yml',
    });
    expect(overlayState.openSelfStackProtected).not.toHaveBeenCalled();
  });

  it('opens the Docker endpoint handoff when a stack Update is refused', async () => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({
      error: 'This update would recreate socket-proxy, which carries Sencho\'s Docker connection.',
      code: 'docker_endpoint_protected',
      reason: 'provider',
      service: 'socket-proxy',
    }), { status: 409 }));
    const { result, overlayState } = setup({ stackList: { selectedFile: 'web.yml' } });
    await act(async () => {
      await result.current.updateStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    });
    expect(overlayState.openDockerEndpointProtected).toHaveBeenCalledWith({
      message: 'This update would recreate socket-proxy, which carries Sencho\'s Docker connection.',
      reason: 'provider',
      service: 'socket-proxy',
      nodeId: 1,
      nodeName: 'Local',
      nodeType: 'local',
      stackFile: 'web.yml',
    });
  });

  it.each([
    ['update', () => 'requestServiceUpdate'],
    ['restore', () => 'requestServiceRestore'],
  ])('opens the Docker endpoint handoff when a service %s is refused', async (_label, pick) => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({
      error: 'Service "socket-proxy" carries the Docker connection Sencho is using.',
      code: 'docker_endpoint_protected',
      reason: 'provider',
      service: 'socket-proxy',
    }), { status: 409 }));
    const { result, overlayState } = setup({ stackList: { selectedFile: 'web.yml' } });
    await act(async () => {
      if (pick() === 'requestServiceUpdate') {
        await result.current.requestServiceUpdate('web.yml', 'socket-proxy');
      } else {
        await result.current.requestServiceRestore('web.yml', 'socket-proxy', 'rec-1');
      }
    });
    expect(overlayState.openDockerEndpointProtected).toHaveBeenCalledWith(expect.objectContaining({
      service: 'socket-proxy',
      nodeId: 1,
      stackFile: 'web.yml',
    }));
  });

  it('binds a sidebar action handoff to the stack that was refused, not the selected file', async () => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({
      error: 'This deploy would recreate socket-proxy, which carries Sencho\'s Docker connection.',
      code: 'docker_endpoint_protected',
      reason: 'provider',
    }), { status: 409 }));
    const { result, overlayState } = setup({
      stackList: { selectedFile: 'selected.yml', stackStatuses: { 'other.yml': 'running' } as never },
    });
    await act(async () => {
      await result.current.executeStackActionByFile('other.yml', 'deploy', 'deploy');
    });
    expect(overlayState.openDockerEndpointProtected).toHaveBeenCalledWith(expect.objectContaining({
      stackFile: 'other.yml',
    }));
  });

  it('opens reapply capture for eligible admin Save & Deploy on self-stack without posting deploy', async () => {
    vi.mocked(apiFetch).mockReset();
    const { result, overlayState } = setup({
      isAdmin: true,
      canReapplyCompose: true,
      activeNode: { id: 7, name: 'Gateway', type: 'local' } as Parameters<typeof useStackActions>[0]['activeNode'],
      stackList: {
        selectedFile: 'sencho.yml',
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    await act(async () => { await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent); });
    expect(overlayState.setComposeReapplyCapture).toHaveBeenCalledWith({
      nodeId: 7,
      nodeType: 'local',
      nodeName: 'Gateway',
      stackFile: 'sencho.yml',
    });
    expect(overlayState.openSelfStackProtected).not.toHaveBeenCalled();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('does not open reapply capture for ordinary stacks when canReapplyCompose is true', async () => {
    // Node eligibility alone must not retarget ordinary stacks; isSelfStackFile gates capture.
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ hasIssues: false }), { status: 200 }));
    const { result, overlayState, stackListState } = setup({
      isAdmin: true,
      canReapplyCompose: true,
      activeNode: { id: 7, name: 'Gateway', type: 'local' } as Parameters<typeof useStackActions>[0]['activeNode'],
      stackList: {
        selectedFile: 'web.yml',
        stackSelfFlags: { 'web.yml': false },
      },
    });
    await act(async () => {
      await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    });
    expect(overlayState.setComposeReapplyCapture).not.toHaveBeenCalled();
    expect(overlayState.openSelfStackProtected).not.toHaveBeenCalled();
    expect(stackListState.setStackAction).toHaveBeenCalled();
  });

  it('opens protected dialog for self-stack deploy when reapply is not eligible', async () => {
    const { result, overlayState } = setup({
      isAdmin: true,
      canReapplyCompose: false,
      stackList: {
        selectedFile: 'sencho.yml',
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    await act(async () => { await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent); });
    expect(overlayState.openSelfStackProtected).toHaveBeenCalled();
    expect(overlayState.setComposeReapplyCapture).not.toHaveBeenCalled();
  });

  it('refreshes a stale ineligible answer and opens the Reapply confirmation once the node recovered', async () => {
    vi.mocked(apiFetch).mockReset();
    const refresh = vi.fn().mockResolvedValue({ canReapply: true, reason: null });
    const { result, overlayState } = setup({
      isAdmin: true,
      canReapplyCompose: false,
      reapplyUnavailableReason: 'detecting',
      refreshReapplyEligibility: refresh,
      activeNode: { id: 7, name: 'Remote A', type: 'remote' } as ActiveNode,
      stackList: {
        selectedFile: 'sencho.yml',
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    await act(async () => { await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent); });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(overlayState.setComposeReapplyCapture).toHaveBeenCalledWith({
      nodeId: 7, nodeType: 'remote', nodeName: 'Remote A', stackFile: 'sencho.yml',
    });
    expect(overlayState.openSelfStackProtected).not.toHaveBeenCalled();
  });

  it('opens the dialog with the node and the reason when the re-read still refuses', async () => {
    vi.mocked(apiFetch).mockReset();
    const refresh = vi.fn().mockResolvedValue({ canReapply: false, reason: 'docker_unreachable' });
    const { result, overlayState } = setup({
      isAdmin: true,
      canReapplyCompose: false,
      reapplyUnavailableReason: 'detecting',
      refreshReapplyEligibility: refresh,
      activeNode: { id: 7, name: 'Remote A', type: 'remote' } as ActiveNode,
      stackList: {
        selectedFile: 'sencho.yml',
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    await act(async () => { await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent); });
    expect(overlayState.openSelfStackProtected).toHaveBeenCalledWith({
      nodeName: 'Remote A', reason: 'docker_unreachable',
    });
    expect(overlayState.setComposeReapplyCapture).not.toHaveBeenCalled();
  });

  it('does not retarget when the active node changes while eligibility is re-read', async () => {
    vi.mocked(apiFetch).mockReset();
    let resolveRefresh!: (value: { canReapply: boolean; reason: null } | null) => void;
    const refresh = vi.fn(() => new Promise<{ canReapply: boolean; reason: null } | null>((resolve) => {
      resolveRefresh = resolve;
    }));
    const { result, overlayState, activeNodeHolder, rerender } = setup({
      isAdmin: true,
      canReapplyCompose: false,
      reapplyUnavailableReason: 'detecting',
      refreshReapplyEligibility: refresh,
      activeNode: { id: 7, name: 'Remote A', type: 'remote' } as ActiveNode,
      stackList: {
        selectedFile: 'sencho.yml',
        stackSelfFlags: { 'sencho.yml': true },
      },
    });

    let deploy!: Promise<void>;
    act(() => {
      deploy = result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    });
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));

    activeNodeHolder.current = { id: 8, name: 'Remote B', type: 'remote' } as ActiveNode;
    rerender();

    await act(async () => {
      resolveRefresh({ canReapply: true, reason: null });
      await deploy;
    });

    expect(overlayState.setComposeReapplyCapture).not.toHaveBeenCalled();
    expect(overlayState.openSelfStackProtected).not.toHaveBeenCalled();
  });

  it('re-reads a cached eligible answer at the click and opens the Reapply confirmation when it still holds', async () => {
    vi.mocked(apiFetch).mockReset();
    const refresh = vi.fn().mockResolvedValue({ canReapply: true, reason: null });
    const { result, overlayState } = setup({
      isAdmin: true,
      canReapplyCompose: true,
      refreshReapplyEligibility: refresh,
      activeNode: { id: 7, name: 'Remote A', type: 'remote' } as ActiveNode,
      stackList: {
        selectedFile: 'sencho.yml',
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    await act(async () => { await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent); });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(overlayState.setComposeReapplyCapture).toHaveBeenCalledWith({
      nodeId: 7, nodeType: 'remote', nodeName: 'Remote A', stackFile: 'sencho.yml',
    });
    expect(overlayState.openSelfStackProtected).not.toHaveBeenCalled();
  });

  it('names the node and the reason when a cached eligible answer went stale', async () => {
    vi.mocked(apiFetch).mockReset();
    const refresh = vi.fn().mockResolvedValue({ canReapply: false, reason: 'compose_cli_unavailable' });
    const { result, overlayState } = setup({
      isAdmin: true,
      canReapplyCompose: true,
      refreshReapplyEligibility: refresh,
      activeNode: { id: 7, name: 'Remote A', type: 'remote' } as ActiveNode,
      stackList: {
        selectedFile: 'sencho.yml',
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    await act(async () => { await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent); });
    expect(overlayState.openSelfStackProtected).toHaveBeenCalledWith({
      nodeName: 'Remote A', reason: 'compose_cli_unavailable',
    });
    expect(overlayState.setComposeReapplyCapture).not.toHaveBeenCalled();
  });

  it('shows nothing when the click-time read of a cached eligible answer is superseded', async () => {
    vi.mocked(apiFetch).mockReset();
    const refresh = vi.fn().mockResolvedValue(null);
    const { result, overlayState } = setup({
      isAdmin: true,
      canReapplyCompose: true,
      refreshReapplyEligibility: refresh,
      activeNode: { id: 7, name: 'Remote A', type: 'remote' } as ActiveNode,
      stackList: {
        selectedFile: 'sencho.yml',
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    await act(async () => { await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent); });
    expect(overlayState.setComposeReapplyCapture).not.toHaveBeenCalled();
    expect(overlayState.openSelfStackProtected).not.toHaveBeenCalled();
  });

  it('keeps the cached answer when no re-read is wired', async () => {
    vi.mocked(apiFetch).mockReset();
    const { result, overlayState } = setup({
      isAdmin: true,
      canReapplyCompose: true,
      activeNode: { id: 7, name: 'Remote A', type: 'remote' } as ActiveNode,
      stackList: {
        selectedFile: 'sencho.yml',
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    await act(async () => { await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent); });
    expect(overlayState.setComposeReapplyCapture).toHaveBeenCalled();
  });

  describe('verifyReapplyEligibility (the endpoint-only and confirm-dialog entry points)', () => {
    const selfStack = { selectedFile: 'sencho.yml', stackSelfFlags: { 'sencho.yml': true } };
    const remote = { id: 7, name: 'Remote A', type: 'remote' } as ActiveNode;

    it('is true and shows nothing when the fresh read is eligible', async () => {
      const refresh = vi.fn().mockResolvedValue({ canReapply: true, reason: null });
      const { result, overlayState } = setup({
        isAdmin: true, canReapplyCompose: true, refreshReapplyEligibility: refresh, activeNode: remote, stackList: selfStack,
      });
      let ok: boolean | undefined;
      await act(async () => { ok = await result.current.verifyReapplyEligibility(); });
      expect(ok).toBe(true);
      expect(overlayState.openSelfStackProtected).not.toHaveBeenCalled();
    });

    it('is false and names the node and reason when the fresh read refuses', async () => {
      const refresh = vi.fn().mockResolvedValue({ canReapply: false, reason: 'compose_cli_unavailable' });
      const { result, overlayState } = setup({
        isAdmin: true, canReapplyCompose: true, refreshReapplyEligibility: refresh, activeNode: remote, stackList: selfStack,
      });
      let ok: boolean | undefined;
      await act(async () => { ok = await result.current.verifyReapplyEligibility(); });
      expect(ok).toBe(false);
      expect(overlayState.openSelfStackProtected).toHaveBeenCalledWith({
        nodeName: 'Remote A', reason: 'compose_cli_unavailable',
      });
    });

    it('is false and silent when the read was superseded', async () => {
      const refresh = vi.fn().mockResolvedValue(null);
      const { result, overlayState } = setup({
        isAdmin: true, canReapplyCompose: true, refreshReapplyEligibility: refresh, activeNode: remote, stackList: selfStack,
      });
      let ok: boolean | undefined;
      await act(async () => { ok = await result.current.verifyReapplyEligibility(); });
      expect(ok).toBe(false);
      expect(overlayState.openSelfStackProtected).not.toHaveBeenCalled();
    });

    it('is false for a non-admin without reading', async () => {
      const refresh = vi.fn();
      const { result, overlayState } = setup({
        isAdmin: false, canReapplyCompose: true, refreshReapplyEligibility: refresh, activeNode: remote, stackList: selfStack,
      });
      let ok: boolean | undefined;
      await act(async () => { ok = await result.current.verifyReapplyEligibility(); });
      expect(ok).toBe(false);
      expect(refresh).not.toHaveBeenCalled();
      expect(overlayState.openSelfStackProtected).not.toHaveBeenCalled();
    });
  });

  it('opens protected dialog for non-admin even when canReapplyCompose is true', async () => {
    const { result, overlayState } = setup({
      isAdmin: false,
      canReapplyCompose: true,
      stackList: {
        selectedFile: 'sencho.yml',
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    await act(async () => { await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent); });
    expect(overlayState.openSelfStackProtected).toHaveBeenCalled();
    expect(overlayState.setComposeReapplyCapture).not.toHaveBeenCalled();
  });

  it('cancels open reapply capture when the active node changes', async () => {
    const setComposeReapplyCapture = vi.fn();
    const activeNodeA = { id: 1, name: 'A', type: 'local' as const };
    const { rerender } = renderHook(
      ({ activeNode }: { activeNode: typeof activeNodeA }) =>
        useStackActions({
          editorState: makeEditorState(),
          stackListState: makeStackListState({
            selectedFile: 'sencho.yml',
            stackSelfFlags: { 'sencho.yml': true },
          }),
          navState: { activeView: 'editor', setActiveView: vi.fn() } as unknown as NavState,
          overlayState: makeOverlay({
            composeReapplyCapture: {
              nodeId: 1,
              nodeType: 'local',
              nodeName: 'A',
              stackFile: 'sencho.yml',
            },
            setComposeReapplyCapture,
          }),
          activeNode: activeNode as unknown as Parameters<typeof useStackActions>[0]['activeNode'],
          setActiveNode: vi.fn(),
          nodes: [],
          runWithLog,
          getLastDeployOutputLine: () => undefined,
          diffPreviewEnabled: false,
          canEditStack: () => true,
          onDeletedOpenStack: vi.fn(),
          isAdmin: true,
          canReapplyCompose: true,
        }),
      { initialProps: { activeNode: activeNodeA } },
    );
    rerender({ activeNode: { id: 2, name: 'B', type: 'local' as const } });
    expect(setComposeReapplyCapture).toHaveBeenCalledWith(null);
  });

  it('cancels open reapply capture when the selected stack changes', async () => {
    const setComposeReapplyCapture = vi.fn();
    const { rerender } = renderHook(
      ({ selectedFile }: { selectedFile: string }) =>
        useStackActions({
          editorState: makeEditorState(),
          stackListState: makeStackListState({
            selectedFile,
            stackSelfFlags: { 'sencho.yml': true, 'other.yml': true },
          }),
          navState: { activeView: 'editor', setActiveView: vi.fn() } as unknown as NavState,
          overlayState: makeOverlay({
            composeReapplyCapture: {
              nodeId: 1,
              nodeType: 'local',
              nodeName: 'A',
              stackFile: 'sencho.yml',
            },
            setComposeReapplyCapture,
          }),
          activeNode: { id: 1, name: 'A', type: 'local' } as unknown as Parameters<typeof useStackActions>[0]['activeNode'],
          setActiveNode: vi.fn(),
          nodes: [],
          runWithLog,
          getLastDeployOutputLine: () => undefined,
          diffPreviewEnabled: false,
          canEditStack: () => true,
          onDeletedOpenStack: vi.fn(),
          isAdmin: true,
          canReapplyCompose: true,
        }),
      { initialProps: { selectedFile: 'sencho.yml' } },
    );
    rerender({ selectedFile: 'other.yml' });
    expect(setComposeReapplyCapture).toHaveBeenCalledWith(null);
  });

  it('opens the self-stack modal instead of calling rollback on a protected stack', async () => {
    vi.mocked(apiFetch).mockReset();
    const { result, overlayState, stackListState } = setup({
      stackList: {
        selectedFile: 'sencho.yml',
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    await act(async () => { await result.current.rollbackStack(); });
    expect(overlayState.openSelfStackProtected).toHaveBeenCalled();
    expect(stackListState.setStackAction).not.toHaveBeenCalled();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('opens the self-stack modal for rollback 409 fallback', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ code: 'self_stack_protected' }), { status: 409 }));
    const { result, overlayState, stackListState } = setup();
    await act(async () => { await result.current.rollbackStack(); });
    expect(overlayState.openSelfStackProtected).toHaveBeenCalled();
    expect(stackListState.recordActionFailure).not.toHaveBeenCalled();
  });

  it('opens the self-stack modal instead of calling service stop on a protected stack', async () => {
    vi.mocked(apiFetch).mockReset();
    const { result, overlayState } = setup({
      stackList: {
        selectedFile: 'sencho.yml',
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    await act(async () => { await result.current.serviceAction('stop', 'web'); });
    expect(overlayState.openSelfStackProtected).toHaveBeenCalled();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('opens the self-stack modal for service stop 409 fallback', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ code: 'self_stack_protected' }), { status: 409 }));
    const { result, overlayState } = setup();
    await act(async () => { await result.current.serviceAction('stop', 'web'); });
    expect(overlayState.openSelfStackProtected).toHaveBeenCalled();
    // The request carries the node captured at call time, so a switch before the
    // refusal arrives cannot make the dialog describe another node.
    expect(apiFetch).toHaveBeenCalledWith('/stacks/web/services/web/stop', { method: 'POST', nodeId: 1 });
  });
});

describe('useStackActions overlapping reapply eligibility reads', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  // Wires the production eligibility hook to the production action hook, the way
  // EditorLayout does, so the generation bookkeeping that returns null on a
  // superseded read is the code under test rather than a stub.
  function setupOverlap() {
    const editorState = makeEditorState();
    const stackListState = makeStackListState({
      selectedFile: 'sencho.yml',
      stackSelfFlags: { 'sencho.yml': true },
    });
    const navState = { activeView: 'editor', setActiveView: vi.fn() } as unknown as NavState;
    const overlayState = makeOverlay();
    const pending: Array<(value: Response) => void> = [];
    vi.mocked(apiFetch).mockImplementation(() => new Promise<Response>((resolve) => {
      pending.push(resolve);
    }));
    const activeNode = { id: 7, name: 'Remote A', type: 'remote' } as NonNullable<ActiveNode>;
    const { result } = renderHook(() => {
      const eligibility = useActiveNodeReapplyEligibility(activeNode.id);
      const actions = useStackActions({
        editorState,
        stackListState,
        navState,
        overlayState,
        activeNode,
        setActiveNode: vi.fn(),
        nodes: [],
        runWithLog,
        getLastDeployOutputLine: () => undefined,
        diffPreviewEnabled: false,
        canEditStack: () => true,
        onDeletedOpenStack: vi.fn(),
        isAdmin: true,
        canReapplyCompose: eligibility.canReapply,
        reapplyUnavailableReason: eligibility.reason,
        refreshReapplyEligibility: eligibility.refresh,
      });
      return { eligibility, actions };
    });
    return { result, overlayState, pending };
  }

  const click = () => ({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
  const eligible = () => okJson({ nodes: [{ nodeId: 7, canReapplyCompose: true }] });
  const ineligible = () => okJson({
    nodes: [{ nodeId: 7, canReapplyCompose: false, reapplyUnavailableReason: 'detecting' }],
  });

  it('names the node and the reason when the node lost eligibility after the editor loaded as eligible', async () => {
    const { result, overlayState, pending } = setupOverlap();

    // The editor loads on an eligible answer, so the button reads Save & Reapply.
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => { pending[0](eligible()); });
    await vi.waitFor(() => expect(result.current.eligibility.canReapply).toBe(true));

    // The node then loses its Compose CLI; the click reads that, not the cache.
    let deploy!: Promise<void>;
    act(() => { deploy = result.current.actions.deployStack(click()); });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => {
      pending[1](okJson({
        nodes: [{ nodeId: 7, canReapplyCompose: false, reapplyUnavailableReason: 'compose_cli_unavailable' }],
      }));
      await deploy;
    });

    expect(overlayState.setComposeReapplyCapture).not.toHaveBeenCalled();
    expect(overlayState.openSelfStackProtected).toHaveBeenCalledTimes(1);
    expect(overlayState.openSelfStackProtected).toHaveBeenCalledWith({
      nodeName: 'Remote A', reason: 'compose_cli_unavailable',
    });
    expect(result.current.eligibility.canReapply).toBe(false);
  });

  it('still opens the Reapply confirmation when the click-time read fails on a node cached as eligible', async () => {
    const { result, overlayState, pending } = setupOverlap();

    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => { pending[0](eligible()); });
    await vi.waitFor(() => expect(result.current.eligibility.canReapply).toBe(true));

    let deploy!: Promise<void>;
    act(() => { deploy = result.current.actions.deployStack(click()); });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => {
      pending[1](new Response('{}', { status: 502 }));
      await deploy;
    });

    // The reapply route stays the authority: it names any real refusal.
    expect(overlayState.openSelfStackProtected).not.toHaveBeenCalled();
    expect(overlayState.setComposeReapplyCapture).toHaveBeenCalledTimes(1);
    expect(result.current.eligibility.canReapply).toBe(true);
  });

  it.each([
    { label: 'both reads recover, superseded read lands second', order: [1, 0] as const, verdicts: ['eligible', 'eligible'] as const, outcome: 'confirmation' as const },
    { label: 'both reads recover, superseded read lands first', order: [0, 1] as const, verdicts: ['eligible', 'eligible'] as const, outcome: 'confirmation' as const },
    { label: 'older read recovers but the newer refuses, superseded read lands second', order: [1, 0] as const, verdicts: ['eligible', 'ineligible'] as const, outcome: 'refusal' as const },
    { label: 'older read recovers but the newer refuses, superseded read lands first', order: [0, 1] as const, verdicts: ['eligible', 'ineligible'] as const, outcome: 'refusal' as const },
  ])('keeps the newest decision when $label', async ({ order, verdicts, outcome }) => {
    const { result, overlayState, pending } = setupOverlap();

    // Settle the initial effect read on a cached false.
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => { pending[0](ineligible()); });
    await vi.waitFor(() => expect(result.current.eligibility.reason).toBe('detecting'));

    // Two decisions for the same node start before either click-time read lands.
    let older!: Promise<void>;
    let newer!: Promise<void>;
    act(() => { older = result.current.actions.deployStack(click()); });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    act(() => { newer = result.current.actions.deployStack(click()); });
    await vi.waitFor(() => expect(pending).toHaveLength(3));

    const responses = { eligible, ineligible };
    const decisions = [
      { response: responses[verdicts[0]], done: older },
      { response: responses[verdicts[1]], done: newer },
    ];
    for (const index of order) {
      const decision = decisions[index];
      await act(async () => {
        pending[index + 1](decision.response());
        await decision.done;
      });
    }

    // Only the newer read owns the decision, so the older click never opens a
    // dialog of its own: the newer verdict alone decides which one appears.
    if (outcome === 'confirmation') {
      expect(overlayState.setComposeReapplyCapture).toHaveBeenCalledTimes(1);
      expect(overlayState.setComposeReapplyCapture).toHaveBeenCalledWith({
        nodeId: 7, nodeType: 'remote', nodeName: 'Remote A', stackFile: 'sencho.yml',
      });
      expect(overlayState.openSelfStackProtected).not.toHaveBeenCalled();
    } else {
      expect(overlayState.setComposeReapplyCapture).not.toHaveBeenCalled();
      expect(overlayState.openSelfStackProtected).toHaveBeenCalledTimes(1);
      expect(overlayState.openSelfStackProtected).toHaveBeenCalledWith({
        nodeName: 'Remote A', reason: 'detecting',
      });
    }
  });
});

describe('useStackActions.openStackApp', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({
      renderable: true,
      senchoLabels: CONTRACT,
      serviceUrls: {},
      ports: {},
      services: [],
      networks: [],
      volumes: {},
      restart: null,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
  });

  function blankPopup() {
    return { location: { href: '' }, close: vi.fn(), opener: null, closed: false };
  }

  async function openAndCaptureHref(over: Parameters<typeof setup>[0]): Promise<{
    href: string | undefined;
    openCount: number;
    closeCount: number;
  }> {
    const popup = blankPopup();
    const opened = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
    try {
      const { result } = setup(over);
      await act(async () => { result.current.openStackApp('web.yml'); });
      return {
        href: popup.location.href || undefined,
        openCount: opened.mock.calls.length,
        closeCount: popup.close.mock.calls.length,
      };
    } finally {
      opened.mockRestore();
    }
  }

  it('opens the published port on the browser host for a local node', async () => {
    const { href } = await openAndCaptureHref({ stackList: { stackPorts: { 'web.yml': 8989 } } });
    expect(href).toBe('http://localhost:8989');
  });

  it('opens on the remote node host derived from its api_url', async () => {
    const { href } = await openAndCaptureHref({
      stackList: { stackPorts: { 'web.yml': 8989 } },
      activeNode: { id: 2, type: 'remote', api_url: 'http://10.0.0.5:1852' } as Parameters<typeof useStackActions>[0]['activeNode'],
    });
    expect(href).toBe('http://10.0.0.5:8989');
  });

  it('does nothing for a remote node with no api_url (pilot) and does not throw', async () => {
    const { href, openCount, closeCount } = await openAndCaptureHref({
      stackList: { stackPorts: { 'web.yml': 8989 } },
      activeNode: { id: 3, type: 'remote', api_url: '' } as Parameters<typeof useStackActions>[0]['activeNode'],
    });
    expect(openCount).toBe(1);
    expect(closeCount).toBe(1);
    expect(href).toBeUndefined();
  });

  it('appends a known service path via the published port', async () => {
    const { href } = await openAndCaptureHref({ stackList: { stackPorts: { 'web.yml': 32400 } } });
    expect(href).toBe('http://localhost:32400/web');
  });

  it('audit F02: opens the runtime owner URL when another service declares the assigned port', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({
      renderable: true,
      senchoLabels: CONTRACT,
      serviceUrls: { app: 'https://app.example.com', stopped: 'https://stopped.example.com' },
      ports: {
        app: [{ host: '0', container: '80', proto: 'tcp' }],
        stopped: [{ host: '49152', container: '80', proto: 'tcp' }],
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const { href } = await openAndCaptureHref({
      stackList: { stackPorts: { 'web.yml': 49152 }, stackPortServices: { 'web.yml': 'app' } },
    });
    expect(href).toBe('https://app.example.com');
  });

  it('does nothing when the stack has no published port', async () => {
    const { href, openCount, closeCount } = await openAndCaptureHref({});
    expect(openCount).toBe(1);
    expect(closeCount).toBe(1);
    expect(href).toBeUndefined();
  });

  it('opens the tab before the service URL lookup finishes', async () => {
    const order: string[] = [];
    const popup = blankPopup();
    const opened = vi.spyOn(window, 'open').mockImplementation(() => {
      order.push('open');
      return popup as unknown as Window;
    });
    vi.mocked(apiFetch).mockImplementation(() => {
      order.push('fetch');
      return Promise.resolve(new Response(JSON.stringify({
        renderable: true,
        senchoLabels: CONTRACT,
        serviceUrls: {},
        ports: {},
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
    });
    try {
      const { result } = setup({ stackList: { stackPorts: { 'web.yml': 8989 } } });
      await act(async () => { result.current.openStackApp('web.yml'); });
      expect(order[0]).toBe('open');
      expect(order[1]).toBe('fetch');
      expect(popup.location.href).toBe('http://localhost:8989');
    } finally {
      opened.mockRestore();
    }
  });

  it('waits for the first lookup instead of opening the generated address while it is loading', async () => {
    // A fresh selection hands out an in-flight entry with no metadata yet. The
    // handler must not read that as "no override" and open the generated
    // address: the tab opens in the click and is navigated once the configured
    // URL is known.
    const loading: ServiceUrlEntry = {
      status: 'loading',
      nodeId: 1,
      stackName: 'web.yml',
      serviceUrls: {},
      serviceUrlEdit: {},
      serviceUrlClear: {},
      ports: {},
      renderable: false,
    };
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({
      renderable: true,
      senchoLabels: CONTRACT,
      serviceUrls: { web: 'https://web.example.com' },
      ports: { web: [{ host: '8989', proto: 'tcp' }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const popup = blankPopup();
    const opened = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
    try {
      const { result } = setup({
        stackList: { stackPorts: { 'web.yml': 8989 } },
        serviceUrlsRef: { current: loading },
      });
      await act(async () => { result.current.openStackApp('web.yml'); });
      expect(opened).toHaveBeenCalled();
      expect(apiFetch).toHaveBeenCalledWith('/stacks/web.yml/effective-anatomy', expect.objectContaining({ nodeId: 1 }));
      expect(popup.location.href).toBe('https://web.example.com');
    } finally {
      opened.mockRestore();
    }
  });

  it('does not open after the operator switches node', async () => {
    let resolveAnatomy: ((response: Response) => void) | null = null;
    vi.mocked(apiFetch).mockImplementation(() => new Promise(resolve => { resolveAnatomy = resolve; }));
    const popup = blankPopup();
    const opened = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
    try {
      const { result, rerender, activeNodeHolder } = setup({
        stackList: { stackPorts: { 'web.yml': 8989 } },
      });
      act(() => { result.current.openStackApp('web.yml'); });
      activeNodeHolder.current = { id: 2, type: 'remote', api_url: 'http://10.0.0.5:1852' } as ActiveNode;
      rerender();
      await act(async () => {
        resolveAnatomy?.(new Response(JSON.stringify({
          renderable: true,
          senchoLabels: CONTRACT,
          serviceUrls: { web: 'https://app.example.com' },
          ports: {},
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
        await Promise.resolve();
      });
      expect(popup.location.href).toBe('');
      expect(popup.close).toHaveBeenCalled();
      expect(opened).toHaveBeenCalled();
    } finally {
      opened.mockRestore();
    }
  });

  it('does not report a failed lookup after the operator switches node', async () => {
    let rejectAnatomy: ((error: Error) => void) | null = null;
    const opened = vi.spyOn(window, 'open').mockImplementation(() => blankPopup() as unknown as Window);
    vi.mocked(apiFetch).mockImplementation(() => new Promise((_resolve, reject) => { rejectAnatomy = reject; }));
    try {
      const { result, rerender, activeNodeHolder } = setup({
        stackList: { stackPorts: { 'web.yml': 8989 } },
      });
      act(() => { result.current.openStackApp('web.yml'); });
      activeNodeHolder.current = { id: 2, type: 'remote', api_url: 'http://10.0.0.5:1852' } as ActiveNode;
      rerender();
      await act(async () => {
        rejectAnatomy?.(new Error('offline'));
        await Promise.resolve();
      });
      expect(toast.error).not.toHaveBeenCalled();
    } finally {
      opened.mockRestore();
    }
  });
});


describe('container fetch contract', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  it('soft refresh prior empty transitions to error instead of confirmed empty', async () => {
    const setContainersLoadStatus = vi.fn();
    const setContainersLoadError = vi.fn();
    vi.mocked(apiFetch).mockResolvedValue(new Response('fail', { status: 500 }));
    const { result } = setup({
      editorState: {
        containers: [],
        containersLoadStatus: 'success',
        containersLoadError: null,
        setContainersLoadStatus,
        setContainersLoadError,
      } as never,
    });
    let ok: 'ok' | 'skipped' | 'failed' = 'ok';
    await act(async () => {
      ok = await result.current.refreshSelectedContainers('web', 'web.yml');
    });
    expect(ok).toBe('failed');
    expect(setContainersLoadStatus).toHaveBeenCalledWith('error');
    expect(setContainersLoadError).toHaveBeenCalled();
  });

  it('soft refresh preserves prior non-empty containers on failure', async () => {
    const setContainers = vi.fn();
    const prior = [{ Id: 'abc', Names: ['/web'], State: 'running' }];
    vi.mocked(apiFetch).mockResolvedValue(new Response('fail', { status: 500 }));
    const { result } = setup({
      editorState: {
        containers: prior,
        containersLoadStatus: 'success',
        containersLoadError: null,
        setContainers,
      } as never,
    });
    await act(async () => {
      await result.current.refreshSelectedContainers('web', 'web.yml');
    });
    expect(setContainers).not.toHaveBeenCalled();
  });

  describe('a refused compose file (409 compose_inputs_refused)', () => {
    const REASON = 'Sencho refused to read docker-compose.yml: the YAML aliases expand past the limit.';
    const refused = () => new Response(JSON.stringify({ error: REASON, code: 'compose_inputs_refused' }), {
      status: 409,
      headers: { 'Content-Type': 'application/json' },
    });

    it('foreground load shows the refusal text, not the bare status', async () => {
      const setContainersLoadStatus = vi.fn();
      const setContainersLoadError = vi.fn();
      vi.mocked(apiFetch).mockResolvedValue(refused());
      const { result } = setup({
        editorState: {
          containers: [],
          setContainersLoadStatus,
          setContainersLoadError,
          setContainers: vi.fn(),
        } as never,
      });
      await act(async () => {
        await result.current.retryContainersLoad();
      });
      expect(setContainersLoadStatus).toHaveBeenCalledWith('error');
      expect(setContainersLoadError).toHaveBeenLastCalledWith(REASON);
    });

    it('soft refresh (the 10 s poll) of a confirmed-empty list shows the refusal text', async () => {
      const setContainersLoadStatus = vi.fn();
      const setContainersLoadError = vi.fn();
      vi.mocked(apiFetch).mockResolvedValue(refused());
      const { result } = setup({
        editorState: {
          containers: [],
          containersLoadStatus: 'success',
          containersLoadError: null,
          setContainersLoadStatus,
          setContainersLoadError,
        } as never,
      });
      let outcome: 'ok' | 'skipped' | 'failed' = 'ok';
      await act(async () => {
        outcome = await result.current.refreshSelectedContainers('web', 'web.yml');
      });
      expect(outcome).toBe('failed');
      expect(setContainersLoadStatus).toHaveBeenCalledWith('error');
      expect(setContainersLoadError).toHaveBeenCalledWith(REASON);
    });

    it('a 409 without the refusal code keeps the status wording', async () => {
      const setContainersLoadError = vi.fn();
      vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ error: 'busy' }), { status: 409 }));
      const { result } = setup({
        editorState: {
          containers: [],
          setContainersLoadStatus: vi.fn(),
          setContainersLoadError,
          setContainers: vi.fn(),
        } as never,
      });
      await act(async () => {
        await result.current.retryContainersLoad();
      });
      expect(setContainersLoadError).toHaveBeenLastCalledWith('Could not load containers (409).');
    });

    it('a refusal body that is read after a newer fetch superseded it is dropped', async () => {
      const setContainersLoadError = vi.fn();
      let openBody: () => void = () => {};
      const bodyGate = new Promise<void>((resolve) => { openBody = resolve; });
      const slow = refused();
      const readBody = slow.json.bind(slow);
      slow.json = async () => { await bodyGate; return readBody(); };
      vi.mocked(apiFetch)
        .mockResolvedValueOnce(slow)
        .mockResolvedValue(new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }));
      const { result } = setup({
        editorState: {
          containers: [],
          setContainersLoadStatus: vi.fn(),
          setContainersLoadError,
          setContainers: vi.fn(),
        } as never,
      });
      let first: Promise<void> = Promise.resolve();
      await act(async () => {
        first = result.current.retryContainersLoad();
        await Promise.resolve();
      });
      // A newer fetch supersedes the first while its 409 body is still being read.
      await act(async () => {
        await result.current.refreshSelectedContainers('web', 'web.yml');
      });
      await act(async () => {
        openBody();
        await first;
      });
      expect(setContainersLoadError).not.toHaveBeenCalledWith(REASON);
    });
  });

  it('malformed 200 is not treated as success empty in foreground retry', async () => {
    const setContainersLoadStatus = vi.fn();
    const setContainersLoadError = vi.fn();
    vi.mocked(apiFetch).mockResolvedValue(
      new Response(JSON.stringify({ not: 'an-array' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const { result } = setup({
      editorState: {
        containers: [],
        setContainersLoadStatus,
        setContainersLoadError,
        setContainers: vi.fn(),
      } as never,
    });
    await act(async () => {
      await result.current.retryContainersLoad();
    });
    expect(setContainersLoadStatus).toHaveBeenCalledWith('error');
  });

  it('same-owner soft refreshes: older success does not overwrite newer', async () => {
    const resolvers: Array<(r: Response) => void> = [];
    vi.mocked(apiFetch).mockImplementation((endpoint: unknown) => {
      if (typeof endpoint === 'string' && endpoint.includes('/containers')) {
        return new Promise<Response>((resolve) => { resolvers.push(resolve); });
      }
      return Promise.resolve(new Response('[]', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
    });
    const setContainers = vi.fn();
    const setContainersLoadStatus = vi.fn();
    const { result } = setup({
      editorState: {
        containers: [],
        containersLoadStatus: 'success',
        containersLoadError: null,
        setContainers,
        setContainersLoadStatus,
        setContainersLoadError: vi.fn(),
      } as never,
    });

    let olderPromise!: Promise<'ok' | 'skipped' | 'failed'>;
    let newerPromise!: Promise<'ok' | 'skipped' | 'failed'>;
    await act(async () => {
      olderPromise = result.current.refreshSelectedContainers('web', 'web.yml');
    });
    await act(async () => {
      newerPromise = result.current.refreshSelectedContainers('web', 'web.yml');
    });
    expect(resolvers).toHaveLength(2);

    const older = [{ Id: 'old', Names: ['/old'], State: 'running' }];
    const newer = [{ Id: 'new', Names: ['/new'], State: 'running' }];
    const json = (body: unknown) => new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

    await act(async () => {
      resolvers[1](json(newer));
      await newerPromise;
    });
    expect(setContainers).toHaveBeenLastCalledWith(newer);
    expect(setContainersLoadStatus).toHaveBeenCalledWith('success');

    setContainers.mockClear();
    setContainersLoadStatus.mockClear();
    await act(async () => {
      resolvers[0](json(older));
      await olderPromise;
    });
    expect(setContainers).not.toHaveBeenCalled();
    expect(setContainersLoadStatus).not.toHaveBeenCalled();
  });

  it('deferred response after stack switch does not apply setters', async () => {
    let resolveContainers: ((r: Response) => void) | null = null;
    vi.mocked(apiFetch).mockImplementation((endpoint: unknown) => {
      if (typeof endpoint === 'string' && endpoint.includes('/containers')) {
        return new Promise<Response>((resolve) => { resolveContainers = resolve; });
      }
      return Promise.resolve(new Response('[]', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
    });
    const setContainers = vi.fn();
    const setContainersLoadStatus = vi.fn();
    const editorState = makeEditorState({
      containers: [],
      containersLoadStatus: 'success',
      containersLoadError: null,
      setContainers,
      setContainersLoadStatus,
      setContainersLoadError: vi.fn(),
    });
    const { result, rerender } = renderHook(
      ({ selectedFile }) =>
        useStackActions({
          editorState,
          stackListState: makeStackListState({ selectedFile }),
          navState: { setActiveView: vi.fn() } as unknown as NavState,
          overlayState: makeOverlay(),
          activeNode: { id: 1, type: 'local' } as Parameters<typeof useStackActions>[0]['activeNode'],
          setActiveNode: vi.fn(),
          nodes: [],
          runWithLog,
          getLastDeployOutputLine: () => undefined,
          diffPreviewEnabled: false,
          canEditStack: () => true,
          onDeletedOpenStack: vi.fn(),
        }),
      { initialProps: { selectedFile: 'web.yml' as string | null } },
    );

    let refreshPromise!: Promise<'ok' | 'skipped' | 'failed'>;
    await act(async () => {
      refreshPromise = result.current.refreshSelectedContainers('web', 'web.yml');
    });
    expect(resolveContainers).not.toBeNull();

    rerender({ selectedFile: 'api.yml' });
    await act(async () => { await Promise.resolve(); });

    await act(async () => {
      resolveContainers?.(new Response(JSON.stringify([{ Id: 'stale', Names: ['/web'], State: 'running' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
      await refreshPromise;
    });
    expect(setContainers).not.toHaveBeenCalled();
    expect(setContainersLoadStatus).not.toHaveBeenCalledWith('success');
  });

  it('deferred response after node switch does not apply setters', async () => {
    let resolveContainers: ((r: Response) => void) | null = null;
    vi.mocked(apiFetch).mockImplementation((endpoint: unknown) => {
      if (typeof endpoint === 'string' && endpoint.includes('/containers')) {
        return new Promise<Response>((resolve) => { resolveContainers = resolve; });
      }
      return Promise.resolve(new Response('[]', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
    });
    const setContainers = vi.fn();
    const setContainersLoadStatus = vi.fn();
    const editorState = makeEditorState({
      containers: [],
      containersLoadStatus: 'success',
      containersLoadError: null,
      setContainers,
      setContainersLoadStatus,
      setContainersLoadError: vi.fn(),
    });
    type NodeArg = Parameters<typeof useStackActions>[0]['activeNode'];
    const { result, rerender } = renderHook(
      ({ activeNode }) =>
        useStackActions({
          editorState,
          stackListState: makeStackListState({ selectedFile: 'web.yml' }),
          navState: { setActiveView: vi.fn() } as unknown as NavState,
          overlayState: makeOverlay(),
          activeNode,
          setActiveNode: vi.fn(),
          nodes: [],
          runWithLog,
          getLastDeployOutputLine: () => undefined,
          diffPreviewEnabled: false,
          canEditStack: () => true,
          onDeletedOpenStack: vi.fn(),
        }),
      {
        initialProps: {
          activeNode: { id: 1, type: 'local' } as NodeArg,
        },
      },
    );

    let refreshPromise!: Promise<'ok' | 'skipped' | 'failed'>;
    await act(async () => {
      refreshPromise = result.current.refreshSelectedContainers('web', 'web.yml');
    });

    rerender({ activeNode: { id: 2, type: 'remote', api_url: 'http://192.168.1.50:1852' } as NodeArg });
    await act(async () => { await Promise.resolve(); });

    await act(async () => {
      resolveContainers?.(new Response(JSON.stringify([{ Id: 'stale', Names: ['/web'], State: 'running' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
      await refreshPromise;
    });
    expect(setContainers).not.toHaveBeenCalled();
    expect(setContainersLoadStatus).not.toHaveBeenCalledWith('success');
  });
});

describe('useStackActions.deleteStack', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  it('leaves the editor for dashboard when deleting the open stack by filename', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }));
    const { result, stackListState, overlayState, navState, onDeletedOpenStack } = setup({
      overlay: { deleteTarget: { name: 'web.yml', nodeId: 1 } },
      stackList: { selectedFile: 'web.yml', files: ['web.yml'] },
      navState: { activeView: 'editor' },
    });

    await act(async () => {
      await result.current.deleteStack(false);
    });

    expect(apiFetch).toHaveBeenCalledWith('/stacks/web.yml', { method: 'DELETE', nodeId: 1 });
    expect(stackListState.setSelectedFile).toHaveBeenCalledWith(null);
    expect(navState.setActiveView).toHaveBeenCalledWith('dashboard');
    expect(navState.setActiveView).toHaveBeenCalledTimes(1);
    expect(onDeletedOpenStack).toHaveBeenCalledTimes(1);
    expect(overlayState.closeDeleteDialog).toHaveBeenCalled();
    expect(stackListState.refreshStacks).toHaveBeenCalled();
  });

  it('names the volumes a delete kept, and reports a plain success otherwise', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ success: true, keptVolumes: ['web_a', 'web_b'] }), { status: 200 }));
    const options = { overlay: { deleteTarget: { name: 'web.yml', nodeId: 1 } } };
    const { result, overlayState } = setup(options);
    vi.mocked(toast.warning).mockClear();
    vi.mocked(toast.success).mockClear();

    await act(async () => { await result.current.deleteStack(true); });

    expect(toast.warning).toHaveBeenCalledWith('Stack deleted. Volumes kept because they may belong to another project: web_a, web_b');
    expect(toast.success).not.toHaveBeenCalled();
    expect(overlayState.closeDeleteDialog).toHaveBeenCalled();

    vi.mocked(toast.warning).mockClear();
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    const plain = setup(options);
    await act(async () => { await plain.result.current.deleteStack(true); });

    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Stack deleted successfully!');
  });

  it('passes pruneVolumes=true through unconditionally, including on nodes without the capability', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }));
    const { result } = setup({
      overlay: { deleteTarget: { name: 'web.yml', nodeId: 1 } },
      stackList: { selectedFile: 'web.yml', files: ['web.yml'] },
      navState: { activeView: 'editor' },
    });

    await act(async () => {
      await result.current.deleteStack(true);
    });

    expect(apiFetch).toHaveBeenCalledWith('/stacks/web.yml?pruneVolumes=true', { method: 'DELETE', nodeId: 1 });
  });

  it('clears isFileLoading on delete-leave so the URL writer is not blocked', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }));
    const { result, editorState } = setup({
      overlay: { deleteTarget: { name: 'web.yml', nodeId: 1 } },
      stackList: { selectedFile: 'web.yml', files: ['web.yml'] },
      editorState: { isFileLoading: true },
      navState: { activeView: 'editor' },
    });

    await act(async () => {
      await result.current.deleteStack(false);
    });

    expect(editorState.setIsFileLoading).toHaveBeenCalledWith(false);
  });

  it('leaves the editor when sidebar delete passes a basename', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }));
    const { result, stackListState, navState, onDeletedOpenStack } = setup({
      overlay: { deleteTarget: { name: 'web', nodeId: 1 } },
      stackList: { selectedFile: 'web.yml', files: ['web.yml'] },
      navState: { activeView: 'editor' },
    });

    await act(async () => {
      await result.current.deleteStack(false);
    });

    expect(apiFetch).toHaveBeenCalledWith('/stacks/web', { method: 'DELETE', nodeId: 1 });
    expect(stackListState.setSelectedFile).toHaveBeenCalledWith(null);
    expect(navState.setActiveView).toHaveBeenCalledWith('dashboard');
    expect(onDeletedOpenStack).toHaveBeenCalledTimes(1);
  });

  it('does not navigate when deleting a different stack', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }));
    const { result, stackListState, navState, onDeletedOpenStack } = setup({
      overlay: { deleteTarget: { name: 'other.yml', nodeId: 1 } },
      stackList: {
        selectedFile: 'web.yml',
        files: ['web.yml', 'other.yml'],
      },
      navState: { activeView: 'editor' },
    });

    await act(async () => {
      await result.current.deleteStack(false);
    });

    expect(stackListState.setSelectedFile).not.toHaveBeenCalledWith(null);
    expect(navState.setActiveView).not.toHaveBeenCalled();
    expect(onDeletedOpenStack).not.toHaveBeenCalled();
    expect(stackListState.refreshStacks).toHaveBeenCalled();
  });

  it('clears selection without navigating when the matching stack is hidden behind another view', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }));
    const { result, stackListState, navState, onDeletedOpenStack } = setup({
      overlay: { deleteTarget: { name: 'web.yml', nodeId: 1 } },
      stackList: { selectedFile: 'web.yml', files: ['web.yml'] },
      navState: { activeView: 'resources' },
    });

    await act(async () => {
      await result.current.deleteStack(false);
    });

    expect(stackListState.setSelectedFile).toHaveBeenCalledWith(null);
    expect(navState.setActiveView).not.toHaveBeenCalled();
    expect(onDeletedOpenStack).not.toHaveBeenCalled();
    expect(stackListState.refreshStacks).toHaveBeenCalled();
  });

  it('does not reset or navigate on a non-OK delete response', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response('boom', { status: 500 }));
    const { toast } = await import('@/components/ui/toast-store');
    const { result, stackListState, overlayState, navState, onDeletedOpenStack } = setup({
      overlay: { deleteTarget: { name: 'web.yml', nodeId: 1 } },
      stackList: { selectedFile: 'web.yml', files: ['web.yml'] },
      navState: { activeView: 'editor' },
    });

    await act(async () => {
      await result.current.deleteStack(false);
    });

    expect(stackListState.setSelectedFile).not.toHaveBeenCalledWith(null);
    expect(navState.setActiveView).not.toHaveBeenCalled();
    expect(onDeletedOpenStack).not.toHaveBeenCalled();
    expect(overlayState.closeDeleteDialog).not.toHaveBeenCalled();
    expect(stackListState.refreshStacks).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });

  it('surfaces the parsed error message, not the raw JSON body, on a non-OK delete response', async () => {
    vi.mocked(apiFetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          error: 'This node cannot guarantee volumes are preserved on delete.',
          code: 'capability_unavailable',
        }),
        { status: 400 },
      ),
    );
    const { toast } = await import('@/components/ui/toast-store');
    const { result } = setup({
      overlay: { deleteTarget: { name: 'web.yml', nodeId: 1 } },
      stackList: { selectedFile: 'web.yml', files: ['web.yml'] },
      navState: { activeView: 'editor' },
    });

    await act(async () => {
      await result.current.deleteStack(true);
    });

    expect(toast.error).toHaveBeenCalledWith('This node cannot guarantee volumes are preserved on delete.');
  });

  it('does not navigate on a self-stack-protected response', async () => {
    vi.mocked(apiFetch).mockResolvedValue(
      new Response(JSON.stringify({ code: 'self_stack_protected' }), { status: 409 }),
    );
    const { result, stackListState, overlayState, navState, onDeletedOpenStack } = setup({
      overlay: { deleteTarget: { name: 'web.yml', nodeId: 1 } },
      stackList: { selectedFile: 'web.yml', files: ['web.yml'] },
      navState: { activeView: 'editor' },
    });

    await act(async () => {
      await result.current.deleteStack(false);
    });

    expect(overlayState.openSelfStackProtected).toHaveBeenCalled();
    expect(overlayState.closeDeleteDialog).toHaveBeenCalled();
    expect(stackListState.setSelectedFile).not.toHaveBeenCalledWith(null);
    expect(navState.setActiveView).not.toHaveBeenCalled();
    expect(onDeletedOpenStack).not.toHaveBeenCalled();
    expect(stackListState.refreshStacks).not.toHaveBeenCalled();
  });

  it('calls removeNotificationsForStack with node id and canonical name on success', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }));
    const removeNotificationsForStack = vi.fn();
    const { result } = setup({
      overlay: { deleteTarget: { name: 'web.yml', nodeId: 7 } },
      stackList: { selectedFile: 'web.yml', files: ['web.yml'] },
      navState: { activeView: 'editor' },
      activeNode: { id: 7, type: 'local' } as Parameters<typeof useStackActions>[0]['activeNode'],
      removeNotificationsForStack,
    });

    await act(async () => {
      await result.current.deleteStack(false);
    });

    expect(removeNotificationsForStack).toHaveBeenCalledTimes(1);
    expect(removeNotificationsForStack).toHaveBeenCalledWith(7, 'web');
  });

  it('does not call removeNotificationsForStack on a non-OK delete', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response('boom', { status: 500 }));
    const removeNotificationsForStack = vi.fn();
    const { result } = setup({
      overlay: { deleteTarget: { name: 'web.yml', nodeId: 1 } },
      stackList: { selectedFile: 'web.yml', files: ['web.yml'] },
      navState: { activeView: 'editor' },
      removeNotificationsForStack,
    });

    await act(async () => {
      await result.current.deleteStack(false);
    });

    expect(removeNotificationsForStack).not.toHaveBeenCalled();
  });
});

describe('useStackActions.openInspectImage', () => {
  it('builds a slim selection from the selected stack and active node', () => {
    const openInspectImage = vi.fn();
    const { result } = setup({
      overlay: { openInspectImage },
      stackList: { selectedFile: 'web.yml' },
      activeNode: { id: 3, name: 'Local', type: 'local' } as ActiveNode,
    });

    act(() => {
      result.current.openInspectImage('sha256:abc', 'nginx:latest');
    });

    expect(openInspectImage).toHaveBeenCalledWith({
      Id: 'sha256:abc',
      RepoTags: ['nginx:latest'],
      usedByStacks: ['web'],
      nodeId: 3,
    });
  });

  it('strips yaml suffix from selectedFile for usedByStacks', () => {
    const openInspectImage = vi.fn();
    const { result } = setup({
      overlay: { openInspectImage },
      stackList: { selectedFile: 'api.yaml' },
    });

    act(() => {
      result.current.openInspectImage('sha256:def', 'redis:7');
    });

    expect(openInspectImage).toHaveBeenCalledWith(expect.objectContaining({
      usedByStacks: ['api'],
      RepoTags: ['redis:7'],
    }));
  });

  it('no-ops when no stack is selected', () => {
    const openInspectImage = vi.fn();
    const { result } = setup({
      overlay: { openInspectImage },
      stackList: { selectedFile: null },
    });

    act(() => {
      result.current.openInspectImage('sha256:abc', 'nginx:latest');
    });

    expect(openInspectImage).not.toHaveBeenCalled();
  });

  it('no-ops when there is no active node', () => {
    const openInspectImage = vi.fn();
    const { result } = setup({
      overlay: { openInspectImage },
      stackList: { selectedFile: 'web.yml' },
      activeNode: null,
    });

    act(() => {
      result.current.openInspectImage('sha256:abc', 'nginx:latest');
    });

    expect(openInspectImage).not.toHaveBeenCalled();
  });
});

describe('useStackActions hydration readiness gates', () => {
  it('fails all lifecycle actions closed while readiness is absent', () => {
    const { result } = setup({ stackList: { hydrationReady: () => false } as never });
    expect(result.current.getStackMenuVisibility('web.yml')).toEqual({
      showDeploy: false, showStop: false, showRestart: false, showUpdate: false, showTakeDown: false,
    });
  });

  it('blocks openStackApp without opening the self-stack modal while readiness is absent', () => {
    const { result, overlayState } = setup({ stackList: { hydrationReady: () => false } as never });
    result.current.openStackApp('web.yml');
    expect(overlayState.openSelfStackProtected).not.toHaveBeenCalled();
  });

  it('blocks restartStack while readiness is absent without starting an operation session', async () => {
    lastRunWithLogParams = null;
    const { result } = setup({ stackList: { hydrationReady: () => false } as never });
    await result.current.restartStack();
    expect(result.current.getStackMenuVisibility('web.yml')).toEqual({
      showDeploy: false, showStop: false, showRestart: false, showUpdate: false, showTakeDown: false,
    });
    // No deploy-feedback session may start while blocked.
    expect(lastRunWithLogParams).toBeNull();
  });

  it('keeps restart available for a confirmed self stack when ready', () => {
    const { result } = setup({
      stackList: {
        stackStatuses: { 'sencho.yml': 'running' } as never,
        stackSelfFlags: { 'sencho.yml': true },
      },
    });
    const v = result.current.getStackMenuVisibility('sencho.yml');
    expect(v.showRestart).toBe(true);
    expect(v.showDeploy).toBe(false);
  });
});

describe('useStackActions deferred readiness-loss guards', () => {
  it('blocks the update-readiness proceed when readiness was lost after the dialog opened', async () => {
    lastRunWithLogParams = null;
    const { result, overlayState, stackListState } = setup({ hasUpdateGuard: true });
    await act(async () => {
      await result.current.updateStack();
    });
    // The mock was invoked with the object form (never the setter form).
    const proceed = (
      vi.mocked(overlayState.setUpdateReadiness).mock.calls[0][0] as { proceed: () => void }
    ).proceed;
    // Readiness lost while the dialog is open (node switch, failed refresh).
    vi.mocked(stackListState.hydrationReady).mockReturnValue(false);
    await act(async () => {
      proceed();
    });
    // No operation session may start against either the current or captured node.
    expect(lastRunWithLogParams).toBeNull();
  });

  it('blocks a deferred service update when readiness was lost after the dialog opened', async () => {
    lastRunWithLogParams = null;
    const { result, overlayState, stackListState } = setup({ hasUpdateGuard: true });
    await act(async () => {
      await result.current.requestServiceUpdate('web.yml', 'web');
    });
    const proceed = (
      vi.mocked(overlayState.setUpdateReadiness).mock.calls[0][0] as { proceed: () => void }
    ).proceed;
    vi.mocked(stackListState.hydrationReady).mockReturnValue(false);
    await act(async () => {
      proceed();
    });
    expect(lastRunWithLogParams).toBeNull();
  });

  it('blocks a deferred stack update captured for node A after the switch to node B is fully hydrated', async () => {
    lastRunWithLogParams = null;
    const { result, overlayState, stackListState, rerender, activeNodeHolder } = setup({ hasUpdateGuard: true });
    await act(async () => {
      await result.current.updateStack();
    });
    const proceed = (
      vi.mocked(overlayState.setUpdateReadiness).mock.calls[0][0] as { proceed: () => void }
    ).proceed;
    // Switch to node B and let it finish hydrating: readiness is true for B,
    // but the captured operation node is still A.
    activeNodeHolder.current = { id: 2, name: 'B', type: 'remote' } as ActiveNode;
    rerender();
    vi.mocked(stackListState.hydrationReady).mockReturnValue(true);
    await act(async () => {
      proceed();
    });
    expect(lastRunWithLogParams).toBeNull();
  });

  it('blocks a deferred service update captured for node A after the switch to node B is fully hydrated', async () => {
    lastRunWithLogParams = null;
    const { result, overlayState, stackListState, rerender, activeNodeHolder } = setup({ hasUpdateGuard: true });
    await act(async () => {
      await result.current.requestServiceUpdate('web.yml', 'web');
    });
    const proceed = (
      vi.mocked(overlayState.setUpdateReadiness).mock.calls[0][0] as { proceed: () => void }
    ).proceed;
    activeNodeHolder.current = { id: 2, name: 'B', type: 'remote' } as ActiveNode;
    rerender();
    vi.mocked(stackListState.hydrationReady).mockReturnValue(true);
    await act(async () => {
      proceed();
    });
    expect(lastRunWithLogParams).toBeNull();
  });

  it('blocks a deferred deploy captured for node A after the switch to node B is fully hydrated', async () => {
    lastRunWithLogParams = null;
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch).mockResolvedValue(
      new Response(JSON.stringify({ enabled: true, images: [{}] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const { result, overlayState, stackListState, rerender, activeNodeHolder } = setup();
    await act(async () => {
      await result.current.deployStack();
    });
    // The advisory dialog opened; its proceed is the deferred continuation.
    const proceed = (
      vi.mocked(overlayState.setPreDeployAdvisory).mock.calls[0][0] as { proceed: () => void }
    ).proceed;
    // Switch to node B and let it finish hydrating: readiness is true for B,
    // but the captured operation node is still A.
    activeNodeHolder.current = { id: 2, name: 'B', type: 'remote' } as ActiveNode;
    rerender();
    vi.mocked(stackListState.hydrationReady).mockReturnValue(true);
    await act(async () => {
      proceed();
    });
    expect(lastRunWithLogParams).toBeNull();
  });
});

describe('useStackActions external-network ownership guards', () => {
  function okJson(payload: unknown): Response {
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('does not create networks on the captured node from the proactive dialog after a switch', async () => {
    lastRunWithLogParams = null;
    vi.mocked(apiFetch).mockReset();
    const networkPosts: string[] = [];
    vi.mocked(apiFetch).mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/security/stacks/web/pre-deploy-summary') {
        return okJson({ enabled: false });
      }
      if (url === '/stacks/web/missing-external-networks') {
        return okJson({
          status: 'ok',
          stackName: 'web',
          networks: [{ name: 'ext-net', safe: false }],
          autoCreateEnabled: false,
          declaredExternalCount: 1,
        });
      }
      if (url === '/system/networks' && init?.method === 'POST') {
        networkPosts.push(url);
        return new Response(null, { status: 201 });
      }
      return new Response(null, { status: 200 });
    });
    const { result, overlayState, stackListState, rerender, activeNodeHolder } = setup({
      hasGuidedExternalNetworkPreflight: true,
    });
    await act(async () => {
      await result.current.deployStack();
    });
    const dialog = (
      vi.mocked(overlayState.setMissingExternalNetworks).mock.calls[0][0] as unknown as {
        createAndContinue: () => Promise<void>;
      }
    );
    // Switch to node B and let it finish hydrating: readiness is true for B,
    // but the dialog was captured for node A.
    activeNodeHolder.current = { id: 2, name: 'B', type: 'remote' } as ActiveNode;
    rerender();
    vi.mocked(stackListState.hydrationReady).mockReturnValue(true);
    await act(async () => {
      await dialog.createAndContinue();
    });
    expect(networkPosts).toEqual([]);
    expect(lastRunWithLogParams).toBeNull();
  });

  it('does not create networks on the captured node from the reactive 409 dialog after a switch', async () => {
    lastRunWithLogParams = null;
    vi.mocked(apiFetch).mockReset();
    const networkPosts: string[] = [];
    vi.mocked(apiFetch).mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/security/stacks/web/pre-deploy-summary') {
        return okJson({ enabled: false });
      }
      if (url === '/stacks/web/deploy') {
        // Reactive 409: the backend reports missing external networks.
        return new Response(JSON.stringify({ code: 'missing_external_networks' }), { status: 409 });
      }
      if (url === '/stacks/web/missing-external-networks') {
        return okJson({
          status: 'ok',
          stackName: 'web',
          networks: [{ name: 'ext-net', safe: false }],
          autoCreateEnabled: false,
          declaredExternalCount: 1,
        });
      }
      if (url === '/system/networks' && init?.method === 'POST') {
        networkPosts.push(url);
        return new Response(null, { status: 201 });
      }
      return new Response(null, { status: 200 });
    });
    const { result, overlayState, stackListState, rerender, activeNodeHolder } = setup({
      hasGuidedExternalNetworkPreflight: true,
    });
    await act(async () => {
      await result.current.deployStack();
    });
    const dialog = (
      vi.mocked(overlayState.setMissingExternalNetworks).mock.calls[0][0] as unknown as {
        createAndContinue: () => Promise<void>;
      }
    );
    activeNodeHolder.current = { id: 2, name: 'B', type: 'remote' } as ActiveNode;
    rerender();
    vi.mocked(stackListState.hydrationReady).mockReturnValue(true);
    await act(async () => {
      await dialog.createAndContinue();
    });
    expect(networkPosts).toEqual([]);
    expect(lastRunWithLogParams).toBeNull();
  });
});

describe('useStackActions delete/take-down node-bound confirmations', () => {
  it('blocks delete confirmed for node A after the switch to node B is fully hydrated', async () => {
    vi.mocked(apiFetch).mockReset();
    const { result, stackListState, rerender, activeNodeHolder } = setup({
      overlay: { deleteTarget: { name: 'web.yml', nodeId: 1 } },
      stackList: { selectedFile: 'web.yml', files: ['web.yml'] },
    });
    // The dialog opened on node 1; the operator switched to node 2, which
    // finished hydrating (readiness true for node 2).
    activeNodeHolder.current = { id: 2, type: 'remote' } as ActiveNode;
    rerender();
    vi.mocked(stackListState.hydrationReady).mockReturnValue(true);
    await act(async () => {
      await result.current.deleteStack(false);
    });
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('blocks take down confirmed for node A after the switch to node B is fully hydrated', async () => {
    vi.mocked(apiFetch).mockReset();
    const { result, stackListState, rerender, activeNodeHolder } = setup({
      overlay: { takeDownTarget: { name: 'web.yml', nodeId: 1 } },
      stackList: { selectedFile: 'web.yml', files: ['web.yml'] },
    });
    activeNodeHolder.current = { id: 2, type: 'remote' } as ActiveNode;
    rerender();
    vi.mocked(stackListState.hydrationReady).mockReturnValue(true);
    await act(async () => {
      await result.current.takeDownStack(false);
    });
    expect(apiFetch).not.toHaveBeenCalled();
  });
});

describe('useStackActions reactive external-network retry ownership', () => {
  it('prevents the reactive retry from starting after ownership changes during creation', async () => {
    lastRunWithLogParams = null;
    vi.mocked(apiFetch).mockReset();
    let resolveNetworkCreate: (r: Response) => void;
    const networkCreateGate = new Promise<Response>((r) => { resolveNetworkCreate = r; });
    let missingNetworksCalls = 0;
    const deployCalls: string[] = [];
    vi.mocked(apiFetch).mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/security/stacks/web/pre-deploy-summary') {
        return okJson({ enabled: false });
      }
      if (url === '/stacks/web/missing-external-networks') {
        missingNetworksCalls += 1;
        if (missingNetworksCalls === 1) {
          // Proactive preflight: nothing missing, deploy proceeds.
          return okJson({ status: 'ok', stackName: 'web', networks: [], autoCreateEnabled: true, declaredExternalCount: 0 });
        }
        if (missingNetworksCalls === 2) {
          // Reactive refetch after the 409: networks are missing.
          return okJson({ status: 'ok', stackName: 'web', networks: [{ name: 'ext-net', safe: false }], autoCreateEnabled: false, declaredExternalCount: 1 });
        }
        // Post-create verification: everything present.
        return okJson({ status: 'ok', stackName: 'web', networks: [{ name: 'ext-net', safe: true }], autoCreateEnabled: true, declaredExternalCount: 1 });
      }
      if (url === '/stacks/web/deploy') {
        deployCalls.push(url);
        if (deployCalls.length === 1) {
          // The original deploy hits the reactive 409.
          return new Response(JSON.stringify({ code: 'missing_external_networks' }), { status: 409 });
        }
        return new Response(null, { status: 200 });
      }
      if (url === '/system/networks' && init?.method === 'POST') {
        return networkCreateGate;
      }
      return new Response(null, { status: 200 });
    });
    const { result, overlayState, stackListState, rerender, activeNodeHolder } = setup({
      hasGuidedExternalNetworkPreflight: true,
    });
    await act(async () => {
      await result.current.deployStack();
    });
    // The reactive 409 opened the dialog (second missing-networks call).
    expect(missingNetworksCalls).toBe(2);
    const dialog = (
      vi.mocked(overlayState.setMissingExternalNetworks).mock.calls[0][0] as unknown as {
        createAndContinue: () => Promise<void>;
      }
    );
    // Start create-and-continue; the network creation is pending when the
    // operator switches to node B and node B finishes hydrating.
    let createPromise: Promise<void> | undefined;
    await act(async () => {
      createPromise = dialog.createAndContinue();
      await new Promise((r) => setTimeout(r, 0));
    });
    activeNodeHolder.current = { id: 2, type: 'remote' } as ActiveNode;
    rerender();
    vi.mocked(stackListState.hydrationReady).mockReturnValue(true);
    await act(async () => {
      resolveNetworkCreate!(new Response(null, { status: 201 }));
      await createPromise;
    });
    // The create succeeded and reached the guarded retry callback: the retry
    // (a second deploy POST) must NOT start. The single deploy call is the
    // original attempt that hit the 409.
    expect(deployCalls).toHaveLength(1);
  });
});

describe('useStackActions missing required variable guardrail message propagation', () => {
  function okJson(payload: unknown): Response {
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('prefers guardrail-on renderError in missingExternalBlocksDeploy', async () => {
    vi.mocked(apiFetch).mockReset();
    const { result } = setup({ hasGuidedExternalNetworkPreflight: true });
    vi.mocked(apiFetch).mockImplementation(async (url: string) => {
      if (url.endsWith('/missing-external-networks')) {
        return okJson({
          status: 'render_unavailable',
          stackName: 'test-stack',
          networks: [],
          autoCreateEnabled: false,
          declaredExternalCount: 0,
          renderError: 'Deploy blocked: required environment variable DB_PASSWORD is missing. Define it in a .env or env_file, then deploy again.',
        });
      }
      return okJson({});
    });

    await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    expect(toast.error).toHaveBeenCalledWith('Deploy blocked: required environment variable DB_PASSWORD is missing. Define it in a .env or env_file, then deploy again.');
    // Should NOT have called /deploy (blocked by missingExternalBlocksDeploy)
    expect(apiFetch).not.toHaveBeenCalledWith(expect.stringContaining('/deploy'), expect.any(Object));
  });

  it('prefers guardrail-off neutral diagnostic in missingExternalBlocksDeploy', async () => {
    vi.mocked(apiFetch).mockReset();
    const { result } = setup({ hasGuidedExternalNetworkPreflight: true });
    vi.mocked(apiFetch).mockImplementation(async (url: string) => {
      if (url.endsWith('/missing-external-networks')) {
        return okJson({
          status: 'render_unavailable',
          stackName: 'test-stack',
          networks: [],
          autoCreateEnabled: false,
          declaredExternalCount: 0,
          renderError: 'Required variable DB_PASSWORD has no value, so the effective model cannot be rendered.',
        });
      }
      return okJson({});
    });

    await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    expect(toast.error).toHaveBeenCalledWith('Required variable DB_PASSWORD has no value, so the effective model cannot be rendered.');
    // Should NOT have called /deploy (blocked by missingExternalBlocksDeploy)
    expect(apiFetch).not.toHaveBeenCalledWith(expect.stringContaining('/deploy'), expect.any(Object));
  });

  it('falls back to generic message when renderError missing (older-node compatibility)', async () => {
    vi.mocked(apiFetch).mockReset();
    const { result } = setup({ hasGuidedExternalNetworkPreflight: true });
    vi.mocked(apiFetch).mockImplementation(async (url: string) => {
      if (url.endsWith('/missing-external-networks')) {
        return okJson({
          status: 'render_unavailable',
          stackName: 'test-stack',
          networks: [],
          autoCreateEnabled: false,
          declaredExternalCount: 0,
          // No renderError field - older node
        });
      }
      return okJson({});
    });

    await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    expect(toast.error).toHaveBeenCalledWith('Sencho could not render this stack\'s Compose model to check external networks.');
    // Should NOT have called /deploy (blocked by missingExternalBlocksDeploy)
    expect(apiFetch).not.toHaveBeenCalledWith(expect.stringContaining('/deploy'), expect.any(Object));
  });

  it('falls back to generic message when renderError is empty string', async () => {
    vi.mocked(apiFetch).mockReset();
    const { result } = setup({ hasGuidedExternalNetworkPreflight: true });
    vi.mocked(apiFetch).mockImplementation(async (url: string) => {
      if (url.endsWith('/missing-external-networks')) {
        return okJson({
          status: 'render_unavailable',
          stackName: 'test-stack',
          networks: [],
          autoCreateEnabled: false,
          declaredExternalCount: 0,
          renderError: '', // empty string - should fallback
        });
      }
      return okJson({});
    });

    await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    expect(toast.error).toHaveBeenCalledWith('Sencho could not render this stack\'s Compose model to check external networks.');
    // Should NOT have called /deploy (blocked by missingExternalBlocksDeploy)
    expect(apiFetch).not.toHaveBeenCalledWith(expect.stringContaining('/deploy'), expect.any(Object));
  });

  it('does not call /deploy when guardrail blocks with exact message', async () => {
    vi.mocked(apiFetch).mockReset();
    const { result } = setup({ hasGuidedExternalNetworkPreflight: true });
    vi.mocked(apiFetch).mockImplementation(async (url: string) => {
      if (url.endsWith('/missing-external-networks')) {
        return okJson({
          status: 'render_unavailable',
          stackName: 'test-stack',
          networks: [],
          autoCreateEnabled: false,
          declaredExternalCount: 0,
          renderError: 'Deploy blocked: required environment variable DB_PASSWORD is missing. Define it in a .env or env_file, then deploy again.',
        });
      }
      if (url.endsWith('/deploy')) {
        return okJson({}); // This should NOT be called
      }
      return okJson({});
    });

    await result.current.deployStack({ preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent);
    expect(toast.error).toHaveBeenCalledWith('Deploy blocked: required environment variable DB_PASSWORD is missing. Define it in a .env or env_file, then deploy again.');
    expect(apiFetch).not.toHaveBeenCalledWith(expect.stringContaining('/deploy'), expect.any(Object));
  });
});

describe('useStackActions.refreshGitSourcePending', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
  });

  function gitSourceRow(stackName: string, revision: unknown, pendingSha: string | null = null) {
    return { stack_name: stackName, pending_commit_sha: pendingSha, gitopsRevision: revision };
  }

  it('records the derived state of each waiting candidate', async () => {
    vi.mocked(apiFetch).mockResolvedValue(okJson([
      gitSourceRow('web', sourceRevision('candidate_ready')),
      gitSourceRow('api', sourceRevision('source_conflict_blocker')),
    ]));
    const { result, editorState } = setup();
    await result.current.refreshGitSourcePending();
    expect(editorState.setGitSourcePendingMap).toHaveBeenCalledWith({
      web: 'candidate_ready',
      api: 'source_conflict_blocker',
    });
  });

  it('skips a stack whose projection has no candidate waiting', async () => {
    // The raw pointer is set, but the model says the candidate is gone. The
    // model wins: this is the conflation the derived read exists to remove.
    vi.mocked(apiFetch).mockResolvedValue(okJson([
      gitSourceRow('web', sourceRevision('source_reconcile_required', { candidateGenerationId: null }), 'a1b2c3d'),
    ]));
    const { result, editorState } = setup();
    await result.current.refreshGitSourcePending();
    expect(editorState.setGitSourcePendingMap).toHaveBeenCalledWith({});
  });

  it('falls back to the raw pointer only when there is no projection to read', async () => {
    vi.mocked(apiFetch).mockResolvedValue(okJson([
      gitSourceRow('web', absentRevision(), 'a1b2c3d'),
      gitSourceRow('api', absentRevision(), null),
    ]));
    const { result, editorState } = setup();
    await result.current.refreshGitSourcePending();
    expect(editorState.setGitSourcePendingMap).toHaveBeenCalledWith({ web: 'candidate_ready' });
  });

  it('keeps reading the rest of the list when a row predates the revision model', async () => {
    // /git-sources is proxied, so an older node answers rows with no
    // projection at all. Throwing on one row would abandon the whole map.
    vi.mocked(apiFetch).mockResolvedValue(okJson([
      { stack_name: 'legacy', pending_commit_sha: 'a1b2c3d' },
      gitSourceRow('web', sourceRevision('candidate_ready')),
    ]));
    const { result, editorState } = setup();
    await result.current.refreshGitSourcePending();
    expect(editorState.setGitSourcePendingMap).toHaveBeenCalledWith({
      legacy: 'candidate_ready',
      web: 'candidate_ready',
    });
  });

  it('does not fabricate a ready candidate when the projection reports a fault', async () => {
    // A fault means an application was expected and could not be read, so the
    // flat pointer is not evidence that anything is ready to apply.
    vi.mocked(apiFetch).mockResolvedValue(okJson([
      gitSourceRow('web', absentRevision([missingApplicationLimitation]), 'a1b2c3d'),
    ]));
    const { result, editorState } = setup();
    await result.current.refreshGitSourcePending();
    expect(editorState.setGitSourcePendingMap).toHaveBeenCalledWith({});
  });

  it('leaves the prior map alone when the request fails', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response('boom', { status: 500 }));
    const { result, editorState } = setup();
    await result.current.refreshGitSourcePending();
    expect(editorState.setGitSourcePendingMap).not.toHaveBeenCalled();
  });

  it('leaves the prior map alone when the request throws', async () => {
    vi.mocked(apiFetch).mockRejectedValue(new Error('offline'));
    const { result, editorState } = setup();
    await result.current.refreshGitSourcePending();
    expect(editorState.setGitSourcePendingMap).not.toHaveBeenCalled();
  });
});

describe('useStackActions.openAuthoredLocation', () => {
  const location = {
    file: 'compose.yaml', line: 3, column: 5, endLine: 3, endColumn: 12,
    fileHash: sha256Hex('disk content'),
  };

  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(toast.info).mockReset();
    vi.mocked(toast.error).mockReset();
  });

  it('refuses a compose range while the buffer has unsaved edits', () => {
    const { result, editorState } = setup({
      editorState: { content: 'edited content', originalContent: 'disk content' },
    });

    result.current.openAuthoredLocation(location);

    expect(apiFetch).not.toHaveBeenCalled();
    expect(editorState.setPendingReveal).toHaveBeenCalledWith(null);
    expect(editorState.setEditingCompose).toHaveBeenCalledWith(true);
    expect(editorState.setActiveTab).toHaveBeenCalledWith('compose');
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/save or discard/i));
  });

  it('refreshes a clean stale buffer and pins the reveal to the revision it read', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response('fresh disk content\n', {
      status: 200,
      headers: { etag: 'W/"2"', 'x-compose-file': 'compose.yaml' },
    }));
    const { result, editorState } = setup({
      editorState: { content: 'stale content\n', originalContent: 'stale content\n' },
    });

    await act(async () => {
      result.current.openAuthoredLocation({ ...location, fileHash: sha256Hex('fresh disk content\n') });
    });

    expect(editorState.setContent).toHaveBeenCalledWith('fresh disk content\n');
    expect(editorState.setOriginalContent).toHaveBeenCalledWith('fresh disk content\n');
    expect(editorState.setComposeEtag).toHaveBeenCalledWith('W/"2"');
    expect(editorState.setComposeFilename).toHaveBeenCalledWith('compose.yaml');
    expect(editorState.setPendingReveal).toHaveBeenCalledWith({
      target: { surface: 'compose', file: 'compose.yaml' },
      location: { ...location, fileHash: sha256Hex('fresh disk content\n') },
      revision: 'fresh disk content\n',
    });
  });

  it('refuses a range when the file changed after the location was computed', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response('new disk content\n', { status: 200 }));
    const { result, editorState } = setup({
      editorState: { content: 'disk content', originalContent: 'disk content' },
    });

    await act(async () => {
      result.current.openAuthoredLocation(location);
    });

    expect(editorState.setContent).not.toHaveBeenCalled();
    expect(editorState.setPendingReveal).toHaveBeenCalledWith(null);
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/no longer current/i));
  });

  it('opens a range in a BOM-prefixed primary file the server hashed with the BOM', async () => {
    // The server hashes the decoded file text, which keeps a leading U+FEFF;
    // `Response.text()` drops it, so hashing that would refuse a valid link.
    const bomContent = '\uFEFFservices:\n  web:\n    image: nginx:alpine\n';
    // The normal load read the file with `res.text()`, so the clean buffer is
    // the BOM-less text the click must refresh to the revision it verified.
    const loadedContent = bomContent.slice(1);
    vi.mocked(apiFetch).mockResolvedValue(new Response(bomContent, { status: 200 }));
    const bomLocation = { ...location, fileHash: sha256Hex(bomContent) };
    const { result, editorState } = setup({
      editorState: { content: loadedContent, originalContent: loadedContent },
    });

    await act(async () => {
      result.current.openAuthoredLocation(bomLocation);
    });

    expect(editorState.setContent).toHaveBeenCalledWith(bomContent);
    expect(editorState.setOriginalContent).toHaveBeenCalledWith(bomContent);
    expect(editorState.setPendingReveal).toHaveBeenCalledWith({
      target: { surface: 'compose', file: 'compose.yaml' },
      location: bomLocation,
      revision: bomContent,
    });
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('still refuses a range when the leading BOM was removed after it was computed', async () => {
    const bomContent = '\uFEFFservices:\n  web:\n    image: nginx:alpine\n';
    vi.mocked(apiFetch).mockResolvedValue(new Response(bomContent.slice(1), { status: 200 }));
    const { result, editorState } = setup({
      editorState: { content: bomContent.slice(1), originalContent: bomContent.slice(1) },
    });

    await act(async () => {
      result.current.openAuthoredLocation({ ...location, fileHash: sha256Hex(bomContent) });
    });

    expect(editorState.setPendingReveal).toHaveBeenCalledWith(null);
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/no longer current/i));
  });

  it('refuses a range that carries no source revision', () => {
    const { result, editorState } = setup({
      editorState: { content: 'disk content', originalContent: 'disk content' },
    });

    result.current.openAuthoredLocation({ file: 'compose.yaml', line: 3, column: 5, endLine: 3, endColumn: 12 });

    expect(apiFetch).not.toHaveBeenCalled();
    expect(editorState.setPendingReveal).toHaveBeenCalledWith(null);
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/verified file revision/i));
  });

  it('does not apply a range when the stack changes while the file read is in flight', async () => {
    let resolveRead: ((response: Response) => void) | undefined;
    vi.mocked(apiFetch).mockImplementation(() => new Promise<Response>((resolve) => { resolveRead = resolve; }));
    const { result, rerender, stackListState, editorState } = setup({
      editorState: { content: 'disk content', originalContent: 'disk content' },
    });

    act(() => {
      result.current.openAuthoredLocation(location);
    });
    (stackListState as unknown as { selectedFile: string | null }).selectedFile = 'other.yml';
    rerender();
    await act(async () => {
      resolveRead?.(new Response('fresh disk content\n', { status: 200 }));
    });

    expect(editorState.setPendingReveal).not.toHaveBeenCalledWith(expect.objectContaining({
      target: { surface: 'compose', file: 'compose.yaml' },
    }));
    expect(editorState.setPendingReveal).toHaveBeenLastCalledWith(null);
  });

  it('clears a pending reveal when the node changes', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response('disk content', { status: 200 }));
    const { result, rerender, activeNodeHolder, editorState } = setup({
      editorState: { content: 'disk content', originalContent: 'disk content' },
    });

    await act(async () => {
      result.current.openAuthoredLocation(location);
    });
    expect(editorState.setPendingReveal).toHaveBeenCalledWith(expect.objectContaining({
      target: { surface: 'compose', file: 'compose.yaml' },
    }));

    activeNodeHolder.current = { id: 2, name: 'Remote', type: 'remote' } as Parameters<typeof useStackActions>[0]['activeNode'];
    rerender();
    expect(editorState.setPendingReveal).toHaveBeenLastCalledWith(null);
  });

  it('clears a pending reveal when the compose read fails', async () => {
    vi.mocked(apiFetch).mockRejectedValue(new Error('unreachable'));
    const { result, editorState } = setup({
      editorState: { content: 'disk content', originalContent: 'disk content' },
    });

    await act(async () => {
      result.current.openAuthoredLocation(location);
    });

    expect(editorState.setPendingReveal).toHaveBeenCalledWith(null);
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/could not confirm/i));
  });

  it('clears a pending reveal when the stack changes', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response('disk content', { status: 200 }));
    const { result, rerender, stackListState, editorState } = setup({
      editorState: { content: 'disk content', originalContent: 'disk content' },
    });

    await act(async () => {
      result.current.openAuthoredLocation(location);
    });
    expect(editorState.setPendingReveal).toHaveBeenCalledWith(expect.objectContaining({
      target: { surface: 'compose', file: 'compose.yaml' },
    }));

    (stackListState as unknown as { selectedFile: string | null }).selectedFile = 'other.yml';
    rerender();
    expect(editorState.setPendingReveal).toHaveBeenLastCalledWith(null);
  });

  it('leaves edits typed while the file read was in flight untouched', async () => {
    let resolveRead: ((response: Response) => void) | undefined;
    vi.mocked(apiFetch).mockImplementation(() => new Promise<Response>((resolve) => { resolveRead = resolve; }));
    const { result, rerender, editorState } = setup({
      editorState: { content: 'disk content', originalContent: 'disk content' },
    });

    act(() => {
      result.current.openAuthoredLocation(location);
    });
    (editorState as unknown as { content: string }).content = 'typed while reading';
    rerender();
    await act(async () => {
      resolveRead?.(new Response('fresh disk content\n', { status: 200 }));
    });

    expect(editorState.setContent).not.toHaveBeenCalled();
    expect(editorState.setPendingReveal).toHaveBeenCalledWith(null);
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/save or discard/i));
  });
});
