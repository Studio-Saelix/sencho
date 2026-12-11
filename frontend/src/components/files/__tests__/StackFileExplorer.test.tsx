/**
 * Coverage for StackFileExplorer's unsaved-changes interception.
 *
 * The viewer reports its dirty state up via onDirtyChange. When the user
 * clicks a sibling file in the tree, the explorer must intercept the switch
 * and show a confirm dialog if there are unsaved edits. The viewer mock
 * exposes a "Mark dirty" button so the test can drive the dirty signal
 * without instantiating Monaco.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FileEntry, FileRoot } from '@/lib/stackFilesApi';
import type { PendingAuthoredReveal } from '@/lib/authoredLocation';
import { downloadBlob } from '@/lib/download';

// Holder for the renameStackPath mock and the captured onMove callback, so tests
// can drive the shared move handler directly (the DnD path passes it as onMove).
const h = vi.hoisted(() => ({
  renameMock: vi.fn<(stack: string, from: string, to: string) => Promise<void>>(),
  copyMock: vi.fn<(stack: string, from: string, to: string, rootId?: string) => Promise<void>>(),
  listMock: vi.fn<(stack: string, dir: string, rootId?: string) => Promise<FileEntry[]>>(),
  listRootsMock: vi.fn<() => Promise<import('@/lib/stackFilesApi').FileRoot[]>>(async () => []),
  listOwnedVolumesMock: vi.fn<() => Promise<Set<string>>>(async () => new Set()),
  bulkDeleteMock: vi.fn<(stack: string, paths: string[], rootId?: string) => Promise<{ deleted: string[]; failed: { path: string; error: string }[] }>>(),
  bulkMoveMock: vi.fn<(stack: string, from: string[], toDir: string, rootId?: string) => Promise<{ moved: string[]; failed: { path: string; error: string }[] }>>(),
  bulkDownloadMock: vi.fn<(stack: string, paths: string[], rootId?: string) => Promise<Response>>(),
  onMove: null as null | ((fromRel: string, entryName: string, destDir: string) => void),
  onCopy: null as null | ((fromRel: string, entryName: string, destDir: string) => boolean | Promise<boolean>),
  onConfirmDestination: null as null | ((destDir: string) => boolean | Promise<boolean>),
  onSelectionChange: null as null | ((next: Set<string>) => void),
  newFileProps: null as null | { open: boolean; currentDir: string; rootId?: string },
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  fileViewerReveal: null as unknown,
  fileViewerReloadKey: 0,
}));

vi.mock('@/lib/stackFilesApi', () => ({
  STACK_SOURCE_ROOT_ID: 'stack-source',
  listStackDirectory: h.listMock,
  listFileRoots: h.listRootsMock,
  downloadStackFile: vi.fn(),
  readStackFile: vi.fn(),
  writeStackFile: vi.fn(),
  renameStackPath: h.renameMock,
  copyStackFile: h.copyMock,
  bulkDeleteStackPaths: h.bulkDeleteMock,
  bulkMoveStackPaths: h.bulkMoveMock,
  bulkDownloadStackFiles: h.bulkDownloadMock,
  relPathParentDir: (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''),
  nextDuplicateName: (n: string) => `${n} copy`,
  isProtectedRootRelPath: (rel: string) =>
    ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml', '.env'].includes(rel),
  normalizeSelection: (paths: string[]) => {
    const set = new Set(paths);
    return [...set].filter((p) => {
      const seg = p.split('/');
      for (let i = 1; i < seg.length; i++) if (set.has(seg.slice(0, i).join('/'))) return false;
      return true;
    });
  },
}));

vi.mock('@/lib/download', () => ({ downloadBlob: vi.fn() }));

vi.mock('@/lib/volumeInventory', () => ({
  listSenchoOwnedVolumeNames: h.listOwnedVolumesMock,
}));

vi.mock('@/components/ui/toast-store', () => ({
  toast: { error: h.toastError, success: h.toastSuccess, loading: vi.fn(() => 'id'), dismiss: vi.fn() },
}));

vi.mock('../FileUploadDropzone', () => ({
  FileUploadDropzone: () => <div data-testid="upload-dropzone" />,
}));

vi.mock('../NewFolderDialog', () => ({ NewFolderDialog: () => null }));
// Capture the dialog props so the toolbar button's open/dir/root wiring is testable.
vi.mock('../NewFileDialog', () => ({
  NewFileDialog: (props: { open: boolean; currentDir: string; rootId?: string }) => {
    h.newFileProps = { open: props.open, currentDir: props.currentDir, rootId: props.rootId };
    return null;
  },
}));
vi.mock('../DeleteFileConfirm', () => ({ DeleteFileConfirm: () => null }));
vi.mock('../RenameDialog', () => ({ RenameDialog: () => null }));
// Capture the copy-mode dialog's confirm callback so handleCopy can be driven
// directly (the move-mode instance is exercised via the drag-and-drop onMove).
vi.mock('../MoveFileDialog', () => ({
  MoveFileDialog: ({ mode, onMove, onConfirmDestination }: {
    mode?: 'move' | 'copy';
    onMove?: (fromRel: string, entryName: string, destDir: string) => boolean | Promise<boolean>;
    onConfirmDestination?: (destDir: string) => boolean | Promise<boolean>;
  }) => {
    if (mode === 'copy') h.onCopy = onMove ?? null;
    if (onConfirmDestination) h.onConfirmDestination = onConfirmDestination; // the bulk-move instance
    return null;
  },
}));
vi.mock('../FilePermissionsDialog', () => ({ FilePermissionsDialog: () => null }));

// FileTree mock: selection buttons (two siblings + one nested file) plus capture
// of the onMove callback so move-handler behaviour can be driven directly.
vi.mock('../FileTree', () => ({
  FileTree: ({ sourceKey, onSelectFile, onMove, onContextMenuDuplicate, onSelectionChange }: {
    sourceKey?: string;
    onSelectFile: (rel: string, entry: FileEntry) => void;
    onMove?: (fromRel: string, entryName: string, destDir: string) => void;
    onContextMenuDuplicate?: (relPath: string, entry: FileEntry) => void;
    onSelectionChange?: (next: Set<string>) => void;
  }) => {
    h.onMove = onMove ?? null;
    h.onSelectionChange = onSelectionChange ?? null;
    return (
      <div>
        <div data-testid="tree-root">{sourceKey ?? ''}</div>
        <button onClick={() => onSelectionChange?.(new Set(['a.txt', 'b.txt']))}>bulk-select-two</button>
        <button onClick={() => onSelectionChange?.(new Set(['compose.yaml', 'a.txt']))}>bulk-select-protected</button>
        <button onClick={() => onSelectFile('a.txt', { name: 'a.txt', type: 'file', size: 1, mtime: 0, isProtected: false })}>
          select-a
        </button>
        <button onClick={() => onSelectFile('b.txt', { name: 'b.txt', type: 'file', size: 1, mtime: 0, isProtected: false })}>
          select-b
        </button>
        <button onClick={() => onSelectFile('dir/a.txt', { name: 'a.txt', type: 'file', size: 1, mtime: 0, isProtected: false })}>
          select-nested
        </button>
        <button onClick={() => onContextMenuDuplicate?.('configs/app.conf', { name: 'app.conf', type: 'file', size: 1, mtime: 0, isProtected: false })}>
          ctx-duplicate
        </button>
      </div>
    );
  },
}));

// FileViewer mock exposes a button that flips its dirty signal and captures
// the reveal request so navigation tests can assert what the viewer receives.
vi.mock('../FileViewer', () => ({
  FileViewer: ({ selectedPath, onDirtyChange, reveal, reloadKey }: {
    selectedPath: string | null;
    onDirtyChange?: (dirty: boolean) => void;
    reveal?: unknown;
    reloadKey?: number;
  }) => {
    h.fileViewerReveal = reveal;
    h.fileViewerReloadKey = reloadKey ?? 0;
    return (
      <div>
        <div data-testid="viewer-selected">{selectedPath ?? '(none)'}</div>
        <button onClick={() => onDirtyChange?.(true)}>mark-dirty</button>
        <button onClick={() => onDirtyChange?.(false)}>mark-clean</button>
      </div>
    );
  },
}));

import { StackFileExplorer } from '../StackFileExplorer';

function setup() {
  return render(
    <StackFileExplorer stackName="my-stack" canEdit isDarkMode={false} />,
  );
}

describe('StackFileExplorer unsaved-changes interception', () => {
  it('switches files immediately when the viewer is clean', async () => {
    const user = userEvent.setup();
    setup();

    await user.click(screen.getByText('select-a'));
    expect(screen.getByTestId('viewer-selected').textContent).toBe('a.txt');

    await user.click(screen.getByText('select-b'));
    expect(screen.getByTestId('viewer-selected').textContent).toBe('b.txt');
    expect(screen.queryByText(/discard unsaved changes/i)).not.toBeInTheDocument();
  });

  it('intercepts the switch when the viewer is dirty and applies on confirm', async () => {
    const user = userEvent.setup();
    setup();

    await user.click(screen.getByText('select-a'));
    await user.click(screen.getByText('mark-dirty'));

    // Switching siblings while dirty must NOT swap the selection immediately.
    await user.click(screen.getByText('select-b'));
    expect(screen.getByTestId('viewer-selected').textContent).toBe('a.txt');
    expect(screen.getByText(/discard unsaved changes/i)).toBeInTheDocument();

    // Confirming the dialog applies the pending selection.
    await user.click(screen.getByRole('button', { name: /discard and switch/i }));
    expect(screen.getByTestId('viewer-selected').textContent).toBe('b.txt');
  });

  it('intercepts the switch when dirty and preserves the original on cancel', async () => {
    const user = userEvent.setup();
    setup();

    await user.click(screen.getByText('select-a'));
    await user.click(screen.getByText('mark-dirty'));

    await user.click(screen.getByText('select-b'));
    expect(screen.getByText(/discard unsaved changes/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.getByTestId('viewer-selected').textContent).toBe('a.txt');
  });

  it('clicking the already-selected file does not prompt even when dirty', async () => {
    const user = userEvent.setup();
    setup();

    await user.click(screen.getByText('select-a'));
    await user.click(screen.getByText('mark-dirty'));

    await user.click(screen.getByText('select-a'));
    expect(screen.queryByText(/discard unsaved changes/i)).not.toBeInTheDocument();
  });
});

describe('StackFileExplorer move handling', () => {
  beforeEach(() => {
    h.renameMock.mockReset().mockResolvedValue(undefined);
    h.toastError.mockReset();
    h.toastSuccess.mockReset();
  });

  it('moves an unaffected entry and reports success without deselecting', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('select-a'));

    h.onMove?.('other.txt', 'other.txt', 'sub');

    await waitFor(() => expect(h.renameMock).toHaveBeenCalledWith('my-stack', 'other.txt', 'sub/other.txt', 'stack-source'));
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith('Moved successfully.'));
    // The open file was not the one moved, so the viewer keeps its selection.
    expect(screen.getByTestId('viewer-selected').textContent).toBe('a.txt');
  });

  it('blocks the move and warns when the open file has unsaved edits', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('select-a'));
    await user.click(screen.getByText('mark-dirty'));

    h.onMove?.('a.txt', 'a.txt', 'sub');

    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(expect.stringMatching(/save or discard/i)));
    expect(h.renameMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('viewer-selected').textContent).toBe('a.txt');
  });

  it('deselects the viewer when the open file itself is moved', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('select-a'));

    h.onMove?.('a.txt', 'a.txt', 'sub');

    await waitFor(() => expect(h.renameMock).toHaveBeenCalledWith('my-stack', 'a.txt', 'sub/a.txt', 'stack-source'));
    await waitFor(() => expect(screen.getByTestId('viewer-selected').textContent).toBe('(none)'));
  });

  it('deselects the viewer when a folder containing the open file is moved', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('select-nested'));
    expect(screen.getByTestId('viewer-selected').textContent).toBe('dir/a.txt');

    h.onMove?.('dir', 'dir', 'other');

    await waitFor(() => expect(h.renameMock).toHaveBeenCalledWith('my-stack', 'dir', 'other/dir', 'stack-source'));
    await waitFor(() => expect(screen.getByTestId('viewer-selected').textContent).toBe('(none)'));
  });

  it('surfaces an error toast when the move fails', async () => {
    h.renameMock.mockRejectedValueOnce(new Error('Cannot move across a storage boundary'));
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('select-a'));

    // Move a different file so the open file is unaffected; only the toast matters.
    h.onMove?.('other.txt', 'other.txt', 'sub');

    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Cannot move across a storage boundary'));
    expect(screen.getByTestId('viewer-selected').textContent).toBe('a.txt');
  });
});

describe('StackFileExplorer copy and duplicate handling', () => {
  beforeEach(() => {
    h.copyMock.mockReset().mockResolvedValue(undefined);
    h.listMock.mockReset().mockResolvedValue([]);
    h.toastError.mockReset();
    h.toastSuccess.mockReset();
  });

  it('duplicates into the same folder under a non-colliding "copy" name', async () => {
    h.listMock.mockResolvedValue([
      { name: 'app.conf', type: 'file', size: 1, mtime: 0, isProtected: false },
    ]);
    const user = userEvent.setup();
    setup();

    await user.click(screen.getByText('ctx-duplicate'));

    // Siblings are listed from the entry's parent dir, then copied to the derived name.
    await waitFor(() => expect(h.listMock).toHaveBeenCalledWith('my-stack', 'configs', 'stack-source'));
    await waitFor(() => expect(h.copyMock).toHaveBeenCalledWith('my-stack', 'configs/app.conf', 'configs/app.conf copy', 'stack-source'));
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith('Duplicated successfully.'));
  });

  it('surfaces an error toast when the sibling listing for duplicate fails', async () => {
    h.listMock.mockRejectedValueOnce(new Error('Failed to load folders.'));
    const user = userEvent.setup();
    setup();

    await user.click(screen.getByText('ctx-duplicate'));

    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Failed to load folders.'));
    expect(h.copyMock).not.toHaveBeenCalled();
  });

  it('copies via the copy-to dialog handler and reports success', async () => {
    setup();
    await waitFor(() => expect(h.onCopy).not.toBeNull());

    const result = await h.onCopy?.('a.txt', 'a.txt', 'sub');
    expect(result).toBe(true);
    expect(h.copyMock).toHaveBeenCalledWith('my-stack', 'a.txt', 'sub/a.txt', 'stack-source');
    expect(h.toastSuccess).toHaveBeenCalledWith('Copied successfully.');
  });

  it('surfaces an error toast and stays open when the copy fails', async () => {
    h.copyMock.mockRejectedValueOnce(new Error('already exists'));
    setup();
    await waitFor(() => expect(h.onCopy).not.toBeNull());

    const result = await h.onCopy?.('a.txt', 'a.txt', 'sub');
    expect(result).toBe(false);
    expect(h.toastError).toHaveBeenCalledWith('already exists');
  });
});

describe('StackFileExplorer bulk selection', () => {
  beforeEach(() => {
    h.bulkDeleteMock.mockReset().mockResolvedValue({ deleted: [], failed: [] });
    h.bulkMoveMock.mockReset().mockResolvedValue({ moved: [], failed: [] });
    h.bulkDownloadMock.mockReset();
    h.onConfirmDestination = null;
    h.toastError.mockReset();
    h.toastSuccess.mockReset();
    vi.mocked(downloadBlob).mockReset();
  });

  it('shows the bulk action bar with a count once files are selected', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('bulk-select-two'));
    expect(screen.getByText('2 selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download selection' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move selection' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete selection' })).toBeInTheDocument();
  });

  it('downloads the selection as an archive', async () => {
    h.bulkDownloadMock.mockResolvedValue({ ok: true, blob: async () => new Blob(['x']) } as unknown as Response);
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('bulk-select-two'));
    await user.click(screen.getByRole('button', { name: 'Download selection' }));
    await waitFor(() => expect(h.bulkDownloadMock).toHaveBeenCalledWith('my-stack', ['a.txt', 'b.txt'], 'stack-source'));
    await waitFor(() => expect(vi.mocked(downloadBlob)).toHaveBeenCalled());
  });

  it('moves the selection through the destination picker', async () => {
    h.bulkMoveMock.mockResolvedValue({ moved: ['a.txt', 'b.txt'], failed: [] });
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('bulk-select-two'));
    expect(h.onConfirmDestination).not.toBeNull();

    const ok = await h.onConfirmDestination?.('dest');
    expect(ok).toBe(true);
    expect(h.bulkMoveMock).toHaveBeenCalledWith('my-stack', ['a.txt', 'b.txt'], 'dest', 'stack-source');
    expect(h.toastSuccess).toHaveBeenCalledWith('Moved 2 items.');
  });

  it('deletes the selection but excludes protected files from the request', async () => {
    h.bulkDeleteMock.mockResolvedValue({ deleted: ['a.txt'], failed: [] });
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('bulk-select-protected')); // compose.yaml + a.txt
    expect(screen.getByText('2 selected')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Delete selection' }));
    const confirm = await screen.findByRole('button', { name: /^delete$/i });
    await user.click(confirm);

    // compose.yaml (protected) is excluded; only a.txt is sent.
    await waitFor(() => expect(h.bulkDeleteMock).toHaveBeenCalledWith('my-stack', ['a.txt'], 'stack-source'));
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith('Deleted 1 item.'));
  });

  it('reports a partial delete failure with detail and keeps the failed item selected', async () => {
    h.bulkDeleteMock.mockResolvedValue({ deleted: ['a.txt'], failed: [{ path: 'b.txt', error: 'locked' }] });
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('bulk-select-two'));
    await user.click(screen.getByRole('button', { name: 'Delete selection' }));
    await user.click(await screen.findByRole('button', { name: /^delete$/i }));

    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(expect.stringContaining('b.txt (locked)')));
    // The failed item stays selected so the user can retry it.
    await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument());
  });

  it('surfaces the server message when the bulk download is rejected (e.g. a volume symlink)', async () => {
    h.bulkDownloadMock.mockResolvedValue({
      ok: false, status: 400, json: async () => ({ error: '"x" cannot be downloaded from this volume' }),
    } as unknown as Response);
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('bulk-select-two'));
    await user.click(screen.getByRole('button', { name: 'Download selection' }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('"x" cannot be downloaded from this volume'));
  });

  it('falls back to a too-large message when a 413 body cannot be parsed', async () => {
    // No json() on the response: the parse fails and the per-status default shows.
    h.bulkDownloadMock.mockResolvedValue({ ok: false, status: 413 } as unknown as Response);
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('bulk-select-two'));
    await user.click(screen.getByRole('button', { name: 'Download selection' }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(expect.stringMatching(/too large/i)));
  });

  it('clears the selection with the Clear button', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('bulk-select-two'));
    expect(screen.getByText('2 selected')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(screen.queryByText('2 selected')).not.toBeInTheDocument();
  });
});

describe('StackFileExplorer root visibility by role', () => {
  const stackSourceRoot: FileRoot = {
    id: 'stack-source',
    kind: 'stack-source',
    label: 'Stack source',
    hostPathOrName: '',
    mounts: [],
    readonly: false,
    accessible: true,
    browsable: true,
    writable: true,
    chmodable: true,
    dangerous: false,
    managedSourceOverlap: false,
    warning: null,
    backend: 'fs',
  };

  function root(over: Pick<FileRoot, 'id' | 'kind'> & Partial<FileRoot>): FileRoot {
    return {
      label: over.id,
      hostPathOrName: over.id,
      mounts: [],
      readonly: false,
      accessible: true,
      browsable: true,
      writable: true,
      chmodable: over.kind !== 'volume',
      dangerous: false,
      managedSourceOverlap: false,
      warning: null,
      backend: over.kind === 'volume' ? 'helper' : 'fs',
      ...over,
    };
  }

  const openVolume = root({ id: 'volume-open', kind: 'volume', hostPathOrName: 'app-config', label: 'App config' });
  const ownVolume = root({ id: 'volume-own', kind: 'volume', hostPathOrName: 'sencho-data', label: 'Sencho data' });
  const bindRoot = root({ id: 'bind-config', kind: 'bind', hostPathOrName: '/srv/app/config', label: 'Bind config' });

  function renderExplorer(isAdmin: boolean) {
    return render(
      <StackFileExplorer stackName="my-stack" canEdit isAdmin={isAdmin} isDarkMode={false} />,
    );
  }

  async function expectSelectedRoot(rootId: string): Promise<void> {
    await waitFor(() => expect(screen.getByTestId('tree-root').textContent).toBe(`my-stack:${rootId}`));
  }

  async function rootOptionLabels(): Promise<string[]> {
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: 'File root' }));
    const options = await screen.findAllByRole('option');
    return options.map((option) => (option.textContent ?? '').trim());
  }

  beforeEach(() => {
    h.listRootsMock.mockReset();
    h.listOwnedVolumesMock.mockReset().mockResolvedValue(new Set());
  });

  it('offers an admin the named volumes that are not Sencho\'s own', async () => {
    h.listRootsMock.mockResolvedValue([stackSourceRoot, ownVolume, openVolume]);
    h.listOwnedVolumesMock.mockResolvedValue(new Set(['sencho-data']));

    renderExplorer(true);

    await expectSelectedRoot('volume-open');
    expect(await rootOptionLabels()).toEqual(['App config', 'Stack source']);
    expect(h.listOwnedVolumesMock).toHaveBeenCalledTimes(1);
  });

  it('does not offer Sencho\'s own volume to an admin', async () => {
    h.listRootsMock.mockResolvedValue([stackSourceRoot, ownVolume]);
    h.listOwnedVolumesMock.mockResolvedValue(new Set(['sencho-data']));

    renderExplorer(true);

    await expectSelectedRoot('stack-source');
    expect(await rootOptionLabels()).toEqual(['Stack source']);
  });

  it('does not offer named volumes to a non-admin', async () => {
    h.listRootsMock.mockResolvedValue([stackSourceRoot, openVolume]);

    renderExplorer(false);

    await expectSelectedRoot('stack-source');
    expect(await rootOptionLabels()).toEqual(['Stack source']);
    expect(h.listOwnedVolumesMock).not.toHaveBeenCalled();
  });

  it('keeps bind roots available to a non-admin', async () => {
    h.listRootsMock.mockResolvedValue([stackSourceRoot, openVolume, bindRoot]);

    renderExplorer(false);

    await expectSelectedRoot('bind-config');
    expect(await rootOptionLabels()).toEqual(['Bind config', 'Stack source']);
  });

  it('keeps bind roots and the stack source available to an admin', async () => {
    h.listRootsMock.mockResolvedValue([stackSourceRoot, bindRoot, openVolume]);

    renderExplorer(true);

    await expectSelectedRoot('bind-config');
    expect(await rootOptionLabels()).toEqual(['Bind config', 'App config', 'Stack source']);
  });

  it('keeps the stack source when the only volume is Sencho\'s own', async () => {
    h.listRootsMock.mockResolvedValue([stackSourceRoot, ownVolume]);
    h.listOwnedVolumesMock.mockResolvedValue(new Set(['sencho-data']));

    renderExplorer(true);

    await expectSelectedRoot('stack-source');
    expect(await rootOptionLabels()).toEqual(['Stack source']);
  });

  it('offers no named volume when the owned-volume read fails', async () => {
    h.listRootsMock.mockResolvedValue([stackSourceRoot, openVolume]);
    h.listOwnedVolumesMock.mockRejectedValue(new Error('inventory unavailable'));

    renderExplorer(true);

    await expectSelectedRoot('stack-source');
    expect(await rootOptionLabels()).toEqual(['Stack source']);
  });
});

describe('StackFileExplorer source navigation and late root discovery', () => {
  const volumeRoot: FileRoot = {
    id: 'volume-a',
    kind: 'volume',
    label: 'volume-a',
    hostPathOrName: 'volume-a',
    mounts: [],
    readonly: false,
    accessible: true,
    browsable: true,
    writable: true,
    chmodable: false,
    dangerous: false,
    managedSourceOverlap: false,
    warning: null,
    backend: 'fs',
  };

  const reveal: PendingAuthoredReveal = {
    target: { surface: 'files', file: 'app.labels' },
    location: { file: 'app.labels', line: 2, column: 1, endLine: 2, endColumn: 8 },
  };

  it('keeps a completed source reveal when the root list resolves afterwards', async () => {
    let resolveRoots: ((roots: FileRoot[]) => void) | undefined;
    h.listRootsMock.mockImplementationOnce(() => new Promise<FileRoot[]>((resolve) => { resolveRoots = resolve; }));
    const { rerender } = render(
      <StackFileExplorer
        stackName="my-stack"
        canEdit
        isDarkMode={false}
        reveal={reveal}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('viewer-selected').textContent).toBe('app.labels'));
    expect(screen.getByTestId('tree-root').textContent).toBe('my-stack:stack-source');

    // The real parent clears the one-shot request once it is applied; reproduce
    // that before the late roots arrive so the old reveal cannot self-heal.
    rerender(<StackFileExplorer stackName="my-stack" canEdit isDarkMode={false} reveal={null} />);

    resolveRoots?.([volumeRoot]);
    await waitFor(() => expect(h.listRootsMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByTestId('tree-root').textContent).toBe('my-stack:stack-source');
    expect(screen.getByTestId('viewer-selected').textContent).toBe('app.labels');
  });

  it('keeps the stack source when a file is selected before roots resolve', async () => {
    let resolveRoots: ((roots: FileRoot[]) => void) | undefined;
    h.listRootsMock.mockImplementationOnce(() => new Promise<FileRoot[]>((resolve) => { resolveRoots = resolve; }));
    render(<StackFileExplorer stackName="my-stack" canEdit isDarkMode={false} />);

    fireEvent.click(screen.getByText('select-a'));
    expect(screen.getByTestId('viewer-selected').textContent).toBe('a.txt');
    expect(screen.getByTestId('tree-root').textContent).toBe('my-stack:stack-source');

    resolveRoots?.([volumeRoot]);
    await waitFor(() => expect(h.listRootsMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByTestId('tree-root').textContent).toBe('my-stack:stack-source');
    expect(screen.getByTestId('viewer-selected').textContent).toBe('a.txt');
  });

  it('rereads an already-selected path before applying a fresh range', async () => {
    const samePath: PendingAuthoredReveal = {
      target: { surface: 'files', file: 'a.txt' },
      location: { file: 'a.txt', line: 3, column: 2, endLine: 3, endColumn: 9 },
    };
    const { rerender } = render(<StackFileExplorer stackName="my-stack" canEdit isDarkMode={false} reveal={null} />);
    fireEvent.click(screen.getByText('select-a'));
    await waitFor(() => expect(screen.getByTestId('viewer-selected').textContent).toBe('a.txt'));
    const before = h.fileViewerReloadKey;

    rerender(<StackFileExplorer stackName="my-stack" canEdit isDarkMode={false} reveal={samePath} />);

    await waitFor(() => expect(h.fileViewerReveal).toEqual(samePath.location));
    // The viewer gets a new reload epoch even though the selected path did not
    // change, so a buffer loaded before the edit cannot receive the new range.
    expect(h.fileViewerReloadKey).toBeGreaterThan(before);
    expect(screen.queryByText(/discard unsaved changes/i)).not.toBeInTheDocument();
  });

  it('guards an already-selected path while the viewer is dirty', async () => {
    const samePath: PendingAuthoredReveal = {
      target: { surface: 'files', file: 'a.txt' },
      location: { file: 'a.txt', line: 3, column: 2, endLine: 3, endColumn: 9 },
    };
    const { rerender } = render(<StackFileExplorer stackName="my-stack" canEdit isDarkMode={false} reveal={null} />);
    fireEvent.click(screen.getByText('select-a'));
    fireEvent.click(screen.getByText('mark-dirty'));
    const before = h.fileViewerReloadKey;

    rerender(<StackFileExplorer stackName="my-stack" canEdit isDarkMode={false} reveal={samePath} />);

    expect(await screen.findByText(/discard unsaved changes/i)).toBeInTheDocument();
    expect(h.fileViewerReveal).toBeNull();
    expect(h.fileViewerReloadKey).toBe(before);

    await userEvent.click(screen.getByRole('button', { name: /discard and open/i }));
    // Confirmation is the only path that replaces the dirty buffer.
    expect(h.fileViewerReloadKey).toBeGreaterThan(before);

    // Once the viewer reports the reread as clean, it receives the range.
    fireEvent.click(screen.getByText('mark-clean'));
    await waitFor(() => expect(h.fileViewerReveal).toEqual(samePath.location));
  });
});

describe('StackFileExplorer new file affordance', () => {
  beforeEach(() => { h.newFileProps = null; });

  it('opens the New file dialog at the stack root from the toolbar button', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole('button', { name: 'New file' }));
    expect(h.newFileProps).toMatchObject({ open: true, currentDir: '', rootId: 'stack-source' });
  });

  it('targets the current directory once a nested file is selected', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByText('select-nested')); // dir/a.txt -> currentDir 'dir'
    await user.click(screen.getByRole('button', { name: 'New file' }));
    expect(h.newFileProps).toMatchObject({ open: true, currentDir: 'dir' });
  });

  it('hides the New file button on a non-editable root', () => {
    render(<StackFileExplorer stackName="my-stack" canEdit={false} isDarkMode={false} />);
    expect(screen.queryByRole('button', { name: 'New file' })).not.toBeInTheDocument();
  });
});

describe('StackFileExplorer resizable tree pane', () => {
  const TREE_WIDTH_KEY = 'sencho.fileExplorer.treeWidth';
  const OriginalResizeObserver = globalThis.ResizeObserver;
  const observed: { el: Element; cb: ResizeObserverCallback }[] = [];
  let explorerWidth = 0;

  function treePane(): HTMLElement {
    return screen.getByTestId('file-explorer-tree-pane');
  }

  function separator(): HTMLElement {
    return screen.getByRole('separator', { name: 'Resize file tree' });
  }

  function dragSeparator(fromX: number, toX: number): void {
    const sep = separator();
    fireEvent.pointerDown(sep, { pointerId: 1, clientX: fromX });
    fireEvent.pointerMove(sep, { pointerId: 1, clientX: toX });
    fireEvent.pointerUp(sep, { pointerId: 1, clientX: toX });
  }

  function explorerRect(width: number): DOMRect {
    return {
      width,
      height: 400,
      top: 0,
      left: 0,
      bottom: 400,
      right: width,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  }

  function notifyExplorerResize(): void {
    for (const { el, cb } of [...observed]) {
      cb(
        [{
          target: el,
          contentRect: el.getBoundingClientRect(),
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: [],
        } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    }
  }

  beforeEach(() => {
    localStorage.clear();
    explorerWidth = 0;
    observed.length = 0;
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'file-explorer') return explorerRect(explorerWidth);
      return origRect.call(this);
    });
    globalThis.ResizeObserver = class MockExplorerResizeObserver {
      cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(el: Element) {
        observed.push({ el, cb: this.cb });
        this.cb(
          [{
            target: el,
            contentRect: el.getBoundingClientRect(),
            borderBoxSize: [],
            contentBoxSize: [],
            devicePixelContentBoxSize: [],
          } as unknown as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    globalThis.ResizeObserver = OriginalResizeObserver;
    vi.restoreAllMocks();
  });

  it('defaults to 224px with shrink-0 when nothing is stored', () => {
    setup();
    const pane = treePane();
    expect(pane.style.width).toBe('224px');
    expect(pane.className).toMatch(/\bshrink-0\b/);
    expect(pane.className).toMatch(/\bmin-w-0\b/);
    expect(pane.className).toMatch(/\boverflow-hidden\b/);
    expect(pane.className).not.toMatch(/\bw-56\b/);
  });

  it('restores a stored in-range width', () => {
    localStorage.setItem(TREE_WIDTH_KEY, '360');
    setup();
    expect(treePane().style.width).toBe('360px');
  });

  it('accepts stored exact min and max bounds', () => {
    localStorage.setItem(TREE_WIDTH_KEY, '160');
    const { unmount } = setup();
    expect(treePane().style.width).toBe('160px');
    unmount();

    localStorage.setItem(TREE_WIDTH_KEY, '560');
    setup();
    expect(treePane().style.width).toBe('560px');
  });

  it('falls back to 224 for out-of-range or corrupt storage', () => {
    for (const raw of ['99', '9999', 'nope', '{bad']) {
      localStorage.setItem(TREE_WIDTH_KEY, raw);
      const { unmount } = setup();
      expect(treePane().style.width).toBe('224px');
      unmount();
    }
  });

  it('widens by the drag delta and persists the pointer-up position', () => {
    setup();
    const sep = separator();
    fireEvent.pointerDown(sep, { pointerId: 1, clientX: 400 });
    fireEvent.pointerMove(sep, { pointerId: 1, clientX: 420 });
    expect(treePane().style.width).toBe('244px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBeNull();
    fireEvent.pointerUp(sep, { pointerId: 1, clientX: 460 });
    expect(treePane().style.width).toBe('284px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('284');
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
  });

  it('clamps a far-left drag to 160 and persists that bound', () => {
    setup();
    dragSeparator(400, 0);
    expect(treePane().style.width).toBe('160px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('160');
  });

  it('clamps a far-right drag to 560 and persists that bound', () => {
    setup();
    dragSeparator(400, 2000);
    expect(treePane().style.width).toBe('560px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('560');
  });

  it('caps the tree so a narrow explorer still leaves room for the viewer', async () => {
    explorerWidth = 500;
    setup();
    await waitFor(() => expect(separator()).toHaveAttribute('aria-valuemax', '260'));
    dragSeparator(400, 2000);
    expect(treePane().style.width).toBe('260px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('260');
  });

  it('shrinks the live pane on a narrow layout without rewriting storage', async () => {
    localStorage.setItem(TREE_WIDTH_KEY, '560');
    explorerWidth = 500;
    setup();
    await waitFor(() => expect(treePane().style.width).toBe('260px'));
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('560');
    explorerWidth = 900;
    notifyExplorerResize();
    await waitFor(() => expect(treePane().style.width).toBe('560px'));
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('560');
  });

  it('tears down the gesture and persists on pointercancel', () => {
    setup();
    const sep = separator();
    fireEvent.pointerDown(sep, { pointerId: 1, clientX: 400 });
    fireEvent.pointerMove(sep, { pointerId: 1, clientX: 420 });
    expect(treePane().style.width).toBe('244px');
    expect(document.body.style.cursor).toBe('col-resize');
    expect(document.body.style.userSelect).toBe('none');
    fireEvent.pointerCancel(sep, { pointerId: 1, clientX: 0 });
    expect(treePane().style.width).toBe('244px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('244');
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
    fireEvent.pointerMove(sep, { pointerId: 1, clientX: 600 });
    fireEvent.pointerUp(sep, { pointerId: 1, clientX: 600 });
    expect(treePane().style.width).toBe('244px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('244');
  });

  it('finishes the gesture on lostpointercapture using the last live width', () => {
    setup();
    const sep = separator();
    fireEvent.pointerDown(sep, { pointerId: 1, clientX: 400 });
    fireEvent.pointerMove(sep, { pointerId: 1, clientX: 420 });
    fireEvent.lostPointerCapture(sep, { pointerId: 1, clientX: 0 });
    expect(treePane().style.width).toBe('244px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('244');
    expect(document.body.style.cursor).toBe('');
    fireEvent.pointerMove(sep, { pointerId: 1, clientX: 500 });
    expect(treePane().style.width).toBe('244px');
  });

  it('ignores a trailing lostpointercapture after pointerup', () => {
    setup();
    const sep = separator();
    fireEvent.pointerDown(sep, { pointerId: 1, clientX: 400 });
    fireEvent.pointerMove(sep, { pointerId: 1, clientX: 420 });
    fireEvent.pointerUp(sep, { pointerId: 1, clientX: 420 });
    fireEvent.lostPointerCapture(sep, { pointerId: 1, clientX: 0 });
    expect(treePane().style.width).toBe('244px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('244');
  });

  it('clears body resize styles if the explorer unmounts mid-drag', () => {
    const { unmount } = setup();
    fireEvent.pointerDown(separator(), { pointerId: 1, clientX: 400 });
    expect(document.body.style.cursor).toBe('col-resize');
    expect(document.body.style.userSelect).toBe('none');
    unmount();
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
  });

  it('nudges 8px on ArrowRight and stops at the max bound', async () => {
    const user = userEvent.setup();
    const { unmount } = setup();
    separator().focus();
    await user.keyboard('{ArrowRight}');
    expect(treePane().style.width).toBe('232px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('232');
    unmount();

    localStorage.setItem(TREE_WIDTH_KEY, '556');
    setup();
    separator().focus();
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(treePane().style.width).toBe('560px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('560');
  });

  it('nudges 8px on ArrowLeft and stops at the min bound', async () => {
    const user = userEvent.setup();
    const { unmount } = setup();
    separator().focus();
    await user.keyboard('{ArrowLeft}');
    expect(treePane().style.width).toBe('216px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('216');
    unmount();

    localStorage.setItem(TREE_WIDTH_KEY, '164');
    setup();
    separator().focus();
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(treePane().style.width).toBe('160px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('160');
  });

  it('jumps to min and max on Home and End', async () => {
    const user = userEvent.setup();
    setup();
    separator().focus();
    await user.keyboard('{Home}');
    expect(treePane().style.width).toBe('160px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('160');
    await user.keyboard('{End}');
    expect(treePane().style.width).toBe('560px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('560');
  });

  it('caps End at the live layout max', async () => {
    const user = userEvent.setup();
    explorerWidth = 500;
    setup();
    await waitFor(() => expect(separator()).toHaveAttribute('aria-valuemax', '260'));
    separator().focus();
    await user.keyboard('{End}');
    expect(treePane().style.width).toBe('260px');
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('260');
  });
});
