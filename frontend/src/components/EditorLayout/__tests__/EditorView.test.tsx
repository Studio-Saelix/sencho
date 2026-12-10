import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { EditorView } from '../EditorView';
import type { EditorViewProps } from '../EditorView';

// Capture Monaco language/value/readOnly props.
let lastLanguage: string | undefined;
let lastValue: string | undefined;
let lastReadOnly: boolean | undefined;
const revealSpy = vi.hoisted(() => ({ revealLocation: vi.fn() }));
vi.mock('@/lib/monacoLoader', async () => {
  const React = await import('react');
  function MockEditor({ language, value, options, onMount }: {
    language?: string;
    value?: string;
    options?: { readOnly?: boolean };
    onMount?: (editor: unknown) => void;
  }) {
    lastLanguage = language;
    lastValue = value;
    lastReadOnly = options?.readOnly;
    React.useEffect(() => {
      onMount?.({
        revealRangeInCenter: vi.fn(),
        setSelection: vi.fn(),
        focus: vi.fn(),
        layout: vi.fn(),
        getModel: () => null,
      });
      // The editor instance is registered once per mount, like Monaco.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="monaco-editor" />;
  }
  return { Editor: MockEditor };
});
vi.mock('@/lib/authoredLocation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/authoredLocation')>();
  return { ...actual, revealLocation: revealSpy.revealLocation };
});

// Capture StackLogsSection props for showServiceChips wiring tests.
let lastShowServiceChips: boolean | undefined;
// Capture the scoped deploy permission handed to the service lifecycle menus.
let lastContainersHealthCanDeploy: boolean | undefined;
// Capture which containers' stats failures reach the health pane.
let lastContainersHealthFailures: EditorViewProps['containerStatsFailures'];
vi.mock('../editor-view-blocks', () => ({
  StackIdentityHeader: () => <div>identity-header</div>,
  ContainersHealth: ({ canDeploy, containerStatsFailures }: { canDeploy: boolean; containerStatsFailures?: EditorViewProps['containerStatsFailures'] }) => {
    lastContainersHealthCanDeploy = canDeploy;
    lastContainersHealthFailures = containerStatsFailures;
    return <div>health-pane</div>;
  },
  StackLogsSection: ({ showServiceChips }: { showServiceChips: boolean }) => {
    lastShowServiceChips = showServiceChips;
    return <div>logs-pane</div>;
  },
}));
vi.mock('../../StackAnatomyPanel', () => ({
  default: () => <div>anatomy-pane</div>,
}));
vi.mock('@/components/stack/AnatomyResizePane', () => ({
  AnatomyResizePane: ({ children }: { children: ReactNode }) => <div data-testid="anatomy-resize-wrapper">{children}</div>,
}));
vi.mock('../StackOperationBanner', () => ({ StackOperationBanner: () => null }));
vi.mock('../../ErrorBoundary', () => ({ default: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/hooks/use-is-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../../files/StackFileExplorer', () => ({
  StackFileExplorer: () => <div data-testid="file-explorer" />,
}));

const nodesState = vi.hoisted(() => ({ hasCapability: vi.fn(() => true) }));
vi.mock('@/context/NodeContext', () => ({ useNodes: () => nodesState }));

function makeProps(over: Partial<EditorViewProps> = {}): EditorViewProps {
  return {
    stackName: 'web',
    isDarkMode: false,
    activeNode: null,
    containers: [],
    containerStats: {},
    containerStatsError: null,
    content: '',
    envContent: '',
    envExists: false,
    envInventoryFailed: false,
    envFiles: [],
    selectedEnvFile: '',
    isFileLoading: false,
    backupInfo: { exists: false, timestamp: null },
    gitSourcePendingMap: {},
    notifications: [],
    loadingAction: null,
    stackMisconfigScanning: false,
    activeTab: 'compose',
    isEditing: false,
    editingCompose: false,
    logsMode: 'structured',
    can: () => true,
    isAdmin: false,
    trivy: { available: false },
    deployStack: vi.fn(),
    restartStack: vi.fn(),
    stopStack: vi.fn(),
    updateStack: vi.fn(),
    rollbackStack: vi.fn(),
    scanStackConfig: vi.fn(),
    openComposeEditor: vi.fn(),
    closeComposeEditor: vi.fn(),
    requestSave: vi.fn(),
    requestSaveAndDeploy: vi.fn(),
    requestSaveAndPullImages: vi.fn(),
    discardChanges: vi.fn(),
    setContent: vi.fn(),
    setEnvContent: vi.fn(),
    changeEnvFile: vi.fn(),
    openLogViewer: vi.fn(),
    openBashModal: vi.fn(),
    serviceAction: vi.fn(),
    setActiveTab: vi.fn(),
    setLogsMode: vi.fn(),
    setEditingCompose: vi.fn(),
    setGitSourceOpen: vi.fn(),
    requestDeleteStack: vi.fn(),
    requestTakeDownStack: vi.fn(),
    showTakeDown: false,
    onRefreshState: vi.fn(),
    onDismissRecovery: vi.fn(),
    panelStartedAt: null,
    onMobileBack: vi.fn(),
    onCloseEditor: vi.fn(),
    hasUnsavedChanges: () => false,
    ...over,
  };
}

describe('EditorView recovery surface capability', () => {
  const recoveryResult = {
    action: 'update' as const,
    rolledBack: false,
    errorMessage: 'pull failed: connection reset',
    startedAt: 1000,
    endedAt: 4000,
  };

  afterEach(() => { nodesState.hasCapability.mockReturnValue(true); });

  it('renders the recovery chip when the node advertises volume protection', () => {
    render(<EditorView {...makeProps({ recoveryResult })} />);
    expect(screen.getByTestId('recovery-chip')).toBeInTheDocument();
  });

  it('omits the recovery chip when the node lacks volume protection', () => {
    nodesState.hasCapability.mockReturnValue(false);
    render(<EditorView {...makeProps({ recoveryResult })} />);
    expect(screen.queryByTestId('recovery-chip')).not.toBeInTheDocument();
  });
});

describe('EditorView Anatomy layout', () => {
  afterEach(() => localStorage.clear());

  it('keeps the existing equal-pane layout in Fixed mode', () => {
    render(<EditorView {...makeProps()} />);
    expect(screen.getByText('anatomy-pane').parentElement).toHaveClass('lg:grid-cols-2');
    expect(screen.queryByTestId('anatomy-resize-wrapper')).not.toBeInTheDocument();
  });

  it('wraps only the Anatomy view when Resizable mode is active', () => {
    localStorage.setItem('sencho.appearance.anatomyMode', 'resizable');
    render(<EditorView {...makeProps()} />);
    expect(screen.getByTestId('anatomy-resize-wrapper')).toContainElement(screen.getByText('anatomy-pane'));
  });

  it('does not apply the Anatomy resizer while the compose editor is open', () => {
    localStorage.setItem('sencho.appearance.anatomyMode', 'resizable');
    render(<EditorView {...makeProps({ editingCompose: true })} />);
    expect(screen.queryByTestId('anatomy-resize-wrapper')).not.toBeInTheDocument();
  });
});

describe('EditorView editor full screen', () => {
  it.each(['compose', 'env', 'files'] as const)('offers the toggle on the %s tab', (activeTab) => {
    render(<EditorView {...makeProps({ editingCompose: true, activeTab })} />);
    expect(screen.getByRole('button', { name: 'Full screen' })).toBeInTheDocument();
  });

  it('collapses the left column, keeps it across tabs, and resets when the editor closes', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<EditorView {...makeProps({ editingCompose: true, activeTab: 'compose' })} />);
    expect(screen.getByTestId('stack-detail-primary-pane')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Full screen' }));
    expect(screen.queryByTestId('stack-detail-primary-pane')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Exit full screen' })).toBeInTheDocument();

    rerender(<EditorView {...makeProps({ editingCompose: true, activeTab: 'env' })} />);
    expect(screen.queryByTestId('stack-detail-primary-pane')).not.toBeInTheDocument();

    rerender(<EditorView {...makeProps({ editingCompose: false, activeTab: 'env' })} />);
    expect(screen.getByTestId('stack-detail-primary-pane')).toBeInTheDocument();
  });
});

describe('EditorView full screen and deploy', () => {
  it('exits full screen when Save & Deploy is chosen so the deploy output is visible', async () => {
    const user = userEvent.setup();
    const requestSaveAndDeploy = vi.fn();
    render(<EditorView {...makeProps({ editingCompose: true, activeTab: 'compose', actionsReady: true, requestSaveAndDeploy })} />);
    await user.click(screen.getByRole('button', { name: 'Full screen' }));
    expect(screen.queryByTestId('stack-detail-primary-pane')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save & Deploy' }));
    expect(requestSaveAndDeploy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('stack-detail-primary-pane')).toBeInTheDocument();
  });
});

describe('EditorView service lifecycle permission', () => {
  afterEach(() => { lastContainersHealthCanDeploy = undefined; });

  it('passes the stack-and-node-scoped stack:deploy permission to ContainersHealth', () => {
    const can = vi.fn().mockReturnValue(true);
    render(<EditorView {...makeProps({ can })} />);
    expect(can).toHaveBeenCalledWith('stack:deploy', 'stack', 'web', undefined);
    expect(lastContainersHealthCanDeploy).toBe(true);
  });

  it('propagates a denied stack:deploy to ContainersHealth', () => {
    const can = vi.fn().mockReturnValue(false);
    render(<EditorView {...makeProps({ can })} />);
    expect(lastContainersHealthCanDeploy).toBe(false);
  });
});

describe('EditorView stats failures', () => {
  afterEach(() => { lastContainersHealthFailures = undefined; });
  const failures = new Map([['c1', 'stream' as const]]);
  const running = (id: string) => ({ Id: id, Names: [`/${id}`], State: 'running', Status: 'Up', Image: 'img' }) as unknown as EditorViewProps['containers'][number];

  it('hands the failed containers to the single-container health pane', () => {
    render(<EditorView {...makeProps({ containers: [running('c1')], containerStatsFailures: failures })} />);
    expect(lastContainersHealthFailures).toBe(failures);
  });

  it('hands the failed containers to the multi-container health pane', () => {
    render(<EditorView {...makeProps({ containers: [running('c1'), running('c2')], containerStatsFailures: failures })} />);
    expect(lastContainersHealthFailures).toBe(failures);
  });
});

describe('EditorView Monaco language prop', () => {
  afterEach(() => {
    lastLanguage = undefined;
    lastValue = undefined;
    lastReadOnly = undefined;
    lastShowServiceChips = undefined;
  });

  it('passes language="ini" when the env tab is active', () => {
    render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'env',
          envExists: true,
          envContent: 'KEY=val\n# a comment',
        })}
      />,
    );
    expect(lastLanguage).toBe('ini');
    expect(lastValue).toBe('KEY=val\n# a comment');
  });

  it('passes language="yaml" when the compose tab is active', () => {
    render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'compose',
          content: 'services:\n  web:\n    image: nginx',
        })}
      />,
    );
    expect(lastLanguage).toBe('yaml');
    expect(lastValue).toBe('services:\n  web:\n    image: nginx');
  });

  it('does not mount Monaco when the files tab is active', () => {
    render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'files',
        })}
      />,
    );
    // StackFileExplorer replaces Monaco in the files tab path.
    expect(lastLanguage).toBeUndefined();
    expect(lastValue).toBeUndefined();
  });
});

describe('EditorView single edit gate', () => {
  afterEach(() => {
    lastLanguage = undefined;
    lastValue = undefined;
    lastReadOnly = undefined;
    lastShowServiceChips = undefined;
  });

  it('shows Save & Deploy immediately without an Edit button when compose editor is open', () => {
    render(<EditorView {...makeProps({ editingCompose: true, activeTab: 'compose' })} />);
    expect(screen.getByRole('button', { name: 'Save & Deploy' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Edit$/ })).not.toBeInTheDocument();
    expect(lastReadOnly).toBe(false);
  });

  it('shows Save & Reapply when the self-stack is eligible for compose reapply', () => {
    render(<EditorView {...makeProps({
      editingCompose: true,
      activeTab: 'compose',
      isSelfStack: true,
      canSaveAndReapply: true,
    })} />);
    expect(screen.getByRole('button', { name: 'Save & Reapply' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save & Deploy' })).not.toBeInTheDocument();
  });

  it('disables the env file selector when hasUnsavedChanges is true', () => {
    render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'env',
          envExists: true,
          envFiles: ['.env', '.env.prod'],
          selectedEnvFile: '.env',
          hasUnsavedChanges: () => true,
        })}
      />,
    );
    // Radix Select trigger is a button; disabled when dirty.
    const trigger = screen.getByRole('combobox');
    expect(trigger).toBeDisabled();
  });

  it('routes Close through closeComposeEditor', () => {
    const closeComposeEditor = vi.fn();
    render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'compose',
          closeComposeEditor,
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Close editor' }));
    expect(closeComposeEditor).toHaveBeenCalledTimes(1);
  });
});

describe('EditorView env creation affordance', () => {
  afterEach(() => {
    lastLanguage = undefined;
    lastValue = undefined;
    lastReadOnly = undefined;
  });

  it('keeps the .env tab enabled without an env file and explains the creation', () => {
    render(<EditorView {...makeProps({ editingCompose: true, activeTab: 'env', envExists: false })} />);
    expect(screen.getByRole('tab', { name: '.env' })).toBeEnabled();
    expect(
      screen.getByText(/will be created in the stack directory when you save/),
    ).toBeInTheDocument();
  });

  it('hides the creation notice when the stack already has an env file', () => {
    render(<EditorView {...makeProps({ editingCompose: true, activeTab: 'env', envExists: true })} />);
    expect(
      screen.queryByText(/will be created in the stack directory when you save/),
    ).not.toBeInTheDocument();
  });

  it('shows an inventory-failure notice instead of the creation notice and locks the buffer', () => {
    render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'env',
          envExists: false,
          envInventoryFailed: true,
        })}
      />,
    );
    expect(
      screen.queryByText(/will be created in the stack directory when you save/),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/environment files could not be loaded/)).toBeInTheDocument();
    expect(lastReadOnly).toBe(true);
  });

  it('shows the plain no-file line to a user who cannot edit the stack', () => {
    render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'env',
          envExists: false,
          can: () => false,
        })}
      />,
    );
    expect(
      screen.queryByText(/will be created in the stack directory when you save/),
    ).not.toBeInTheDocument();
    expect(screen.getByText('This stack has no environment file yet.')).toBeInTheDocument();
  });
});

describe('EditorView image pull affordance', () => {
  const openSaveMenu = async () => {
    await userEvent.click(screen.getByRole('button', { name: 'More save actions' }));
  };

  it('offers Save & Pull Images when the user holds stack:edit and stack:deploy', async () => {
    render(<EditorView {...makeProps({ editingCompose: true, activeTab: 'compose' })} />);
    await openSaveMenu();
    expect(await screen.findByText('Save & Pull Images')).toBeInTheDocument();
  });

  it('hides the item for an edit-only user while Save Only stays available', async () => {
    render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'compose',
          can: (action) => action === 'stack:edit',
        })}
      />,
    );
    await openSaveMenu();
    expect(await screen.findByText('Save Only')).toBeInTheDocument();
    expect(screen.queryByText('Save & Pull Images')).not.toBeInTheDocument();
  });

  it('hides the item on the self stack, whose images update through their own channel', async () => {
    render(
      <EditorView
        {...makeProps({ editingCompose: true, activeTab: 'compose', isSelfStack: true })}
      />,
    );
    await openSaveMenu();
    expect(await screen.findByText('Save Only')).toBeInTheDocument();
    expect(screen.queryByText('Save & Pull Images')).not.toBeInTheDocument();
  });

  it('disables the save row and the pull item while a pull is in flight', async () => {
    // A pull holds the same per-stack lock a deploy does. If these stay live the
    // operator can dispatch a second save mid-pull and watch it fail on the lock.
    render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'compose',
          actionsReady: true,
          loadingAction: 'pull',
        })}
      />,
    );

    const deployButton = screen.getByRole('button', { name: /save & deploy/i });
    expect(deployButton).toBeDisabled();
    // The chevron shares the primary's disabled state, so the whole split control
    // is inert rather than half-open.
    expect(screen.getByRole('button', { name: 'More save actions' })).toBeDisabled();
  });

  it('leaves the save row live during an unrelated action', async () => {
    // The disable is scoped to the lifecycle actions, not every stack action:
    // over-disabling would strand the operator during a stop or a rollback.
    render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'compose',
          actionsReady: true,
          loadingAction: 'stop',
        })}
      />,
    );
    expect(screen.getByRole('button', { name: /save & deploy/i })).toBeEnabled();
  });

  it('disables Recreate Docker endpoint while the editor has unsaved changes', async () => {
    const onRecreate = vi.fn();
    render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'compose',
          actionsReady: true,
          onRecreateDockerEndpoint: onRecreate,
          hasUnsavedChanges: () => true,
        })}
      />,
    );
    await openSaveMenu();
    const item = await screen.findByText('Recreate Docker endpoint');
    expect(item).toHaveAttribute('aria-disabled', 'true');
  });

  it('offers Recreate Docker endpoint when the saved file is current', async () => {
    const onRecreate = vi.fn();
    render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'compose',
          actionsReady: true,
          onRecreateDockerEndpoint: onRecreate,
          hasUnsavedChanges: () => false,
        })}
      />,
    );
    await openSaveMenu();
    await userEvent.click(await screen.findByText('Recreate Docker endpoint'));
    expect(onRecreate).toHaveBeenCalledTimes(1);
  });
});

function containerStub(id: string, name: string): EditorViewProps['containers'][number] {
  return {
    Id: id,
    Names: [name],
    State: 'running',
    Status: 'Up 1 minute',
  };
}

function serviceStub(name: string) {
  return {
    name,
    declaredImage: `${name}:latest`,
    hasBuild: false,
    expectedReplicas: 1,
    dependsOn: [] as string[],
    hasHealthcheck: false,
  };
}

describe('EditorView showServiceChips wiring', () => {
  afterEach(() => {
    lastShowServiceChips = undefined;
  });

  it('passes false for one container and one declared service', () => {
    render(
      <EditorView
        {...makeProps({
          containers: [containerStub('c1', '/web')],
          effectiveServices: [serviceStub('web')],
        })}
      />,
    );
    expect(lastShowServiceChips).toBe(false);
  });

  it('passes true for two containers', () => {
    render(
      <EditorView
        {...makeProps({
          containers: [containerStub('c1', '/web'), containerStub('c2', '/db')],
          effectiveServices: [serviceStub('web')],
        })}
      />,
    );
    expect(lastShowServiceChips).toBe(true);
  });

  it('passes true for one container and two declared services', () => {
    render(
      <EditorView
        {...makeProps({
          containers: [containerStub('c1', '/web')],
          effectiveServices: [serviceStub('web'), serviceStub('db')],
        })}
      />,
    );
    expect(lastShowServiceChips).toBe(true);
  });
});

describe('EditorView authored reveal revision', () => {
  afterEach(() => revealSpy.revealLocation.mockReset());

  const pending = {
    target: { surface: 'compose' as const, file: 'compose.yaml' },
    location: { file: 'compose.yaml', line: 3, column: 5, endLine: 3, endColumn: 12 },
    revision: 'disk content',
  };

  it('does not apply a range while the buffer differs from the located revision', () => {
    const onRevealApplied = vi.fn();
    const { rerender } = render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'compose',
          content: 'edited content',
          pendingReveal: pending,
          onRevealApplied,
        })}
      />,
    );
    expect(revealSpy.revealLocation).not.toHaveBeenCalled();
    expect(onRevealApplied).not.toHaveBeenCalled();

    rerender(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'compose',
          content: 'disk content',
          pendingReveal: pending,
          onRevealApplied,
        })}
      />,
    );
    expect(revealSpy.revealLocation).toHaveBeenCalledTimes(1);
    expect(revealSpy.revealLocation.mock.calls[0][1]).toEqual(pending.location);
    expect(onRevealApplied).toHaveBeenCalledTimes(1);
  });

  it('does not apply a compose range to an editor mounted for the env tab', () => {
    const onRevealApplied = vi.fn();
    const { rerender } = render(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'env',
          content: 'disk content',
          pendingReveal: pending,
          onRevealApplied,
        })}
      />,
    );
    expect(revealSpy.revealLocation).not.toHaveBeenCalled();
    expect(onRevealApplied).not.toHaveBeenCalled();

    rerender(
      <EditorView
        {...makeProps({
          editingCompose: true,
          activeTab: 'compose',
          content: 'disk content',
          pendingReveal: pending,
          onRevealApplied,
        })}
      />,
    );
    expect(revealSpy.revealLocation).toHaveBeenCalledTimes(1);
    expect(onRevealApplied).toHaveBeenCalledTimes(1);
  });
});
