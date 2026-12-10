import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { MobileStackDetail } from './MobileStackDetail';
import { parseServiceUrlResponse } from '@/lib/serviceUrlResolve';
import type { EditorViewProps } from './EditorView';
import type { ContainerInfo } from './EditorView';
import type { EffectiveServiceSpec } from '@/types/effectiveServices';

// The detail's heavy children stream logs, parse compose, and render container
// stats; stub them with markers so this test focuses on segment behavior and the
// mobile editing flow. Capture showServiceChips for wiring assertions.
let lastShowServiceChips: boolean | undefined;
// Capture the scoped deploy permission handed to the service lifecycle menus.
let lastContainersHealthCanDeploy: boolean | undefined;
// Capture which containers' stats failures reach the health pane.
let lastContainersHealthFailures: EditorViewProps['containerStatsFailures'];
// Capture the anatomy entry the shared health pane receives, so the phone gets
// the same service links as the desktop card.
let lastContainersHealthServiceUrlEntry: EditorViewProps['serviceUrlEntry'];
vi.mock('./editor-view-blocks', () => ({
    StackIdentityHeader: () => <div>identity-header</div>,
    ContainersHealth: ({ canDeploy, containerStatsFailures, serviceUrlEntry }: {
        canDeploy: boolean;
        containerStatsFailures?: EditorViewProps['containerStatsFailures'];
        serviceUrlEntry?: EditorViewProps['serviceUrlEntry'];
    }) => {
        lastContainersHealthCanDeploy = canDeploy;
        lastContainersHealthFailures = containerStatsFailures;
        lastContainersHealthServiceUrlEntry = serviceUrlEntry;
        return <div>health-pane</div>;
    },
    StackLogsSection: ({ showServiceChips }: { showServiceChips: boolean }) => {
        lastShowServiceChips = showServiceChips;
        return <div>logs-pane</div>;
    },
}));
// Prop-aware so the edit affordance (canEdit + onEditCompose) is exercised, not
// just the read-only marker.
vi.mock('../StackAnatomyPanel', () => ({
    default: ({ canEdit, onEditCompose }: { canEdit: boolean; onEditCompose: () => void }) => (
        <div>
            compose-pane
            {canEdit && (
                <button type="button" onClick={onEditCompose}>
                    edit-compose
                </button>
            )}
        </div>
    ),
}));
vi.mock('../ErrorBoundary', () => ({ default: ({ children }: { children: ReactNode }) => <>{children}</> }));
// The inline operation banner pulls in the deploy-feedback context; this suite
// covers segment + editor behavior, so stub it (it renders nothing in the
// default Modal style anyway).
vi.mock('./StackOperationBanner', () => ({ StackOperationBanner: () => null }));

const nodesState = vi.hoisted(() => ({ hasCapability: vi.fn(() => true) }));
vi.mock('@/context/NodeContext', () => ({ useNodes: () => nodesState }));

function makeProps(over: Partial<EditorViewProps> = {}): EditorViewProps {
    return {
        stackName: 'web',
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
        gitSourcePendingMap: {},
        notifications: [],
        loadingAction: null,
        stackMisconfigScanning: false,
        can: () => true,
        isAdmin: false,
        trivy: { available: false },
        backupInfo: { exists: false, timestamp: null },
        logsMode: 'structured',
        activeTab: 'compose',
        editingCompose: false,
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
        actionsReady: true,
        discardChanges: vi.fn(),
        setContent: vi.fn(),
        setEnvContent: vi.fn(),
        changeEnvFile: vi.fn(),
        openLogViewer: vi.fn(),
        openBashModal: vi.fn(),
        serviceAction: vi.fn(),
        setLogsMode: vi.fn(),
        setActiveTab: vi.fn(),
        setEditingCompose: vi.fn(),
        setGitSourceOpen: vi.fn(),
        requestDeleteStack: vi.fn(),
        requestTakeDownStack: vi.fn(),
        showTakeDown: false,
        onMobileBack: vi.fn(),
        onCloseEditor: vi.fn(),
        hasUnsavedChanges: () => false,
        isEditing: false,
        isDarkMode: false,
        copiedDigest: null,
        copiedDigestTimerRef: { current: null },
        setCopiedDigest: vi.fn(),
        ...over,
    } as unknown as EditorViewProps;
}

// Controlled wrapper so clicking the edit affordance and the compose/.env toggle
// actually flips the editingCompose / activeTab state the parent owns.
function ControlledDetail({ over = {} }: { over?: Partial<EditorViewProps> }) {
    const [editingCompose, setEditingCompose] = useState(Boolean(over.editingCompose));
    const [activeTab, setActiveTab] = useState<'compose' | 'env' | 'files'>(over.activeTab ?? 'compose');
    return (
        <MobileStackDetail
            {...makeProps({
                ...over,
                editingCompose,
                setEditingCompose,
                activeTab,
                setActiveTab,
                openComposeEditor: () => {
                    setActiveTab('compose');
                    setEditingCompose(true);
                },
            })}
        />
    );
}

describe('MobileStackDetail segments', () => {
    it('defaults to the Logs segment', () => {
        render(<MobileStackDetail {...makeProps()} />);
        expect(screen.getByText('logs-pane')).toBeInTheDocument();
        expect(screen.queryByText('health-pane')).not.toBeInTheDocument();
        expect(screen.queryByText('compose-pane')).not.toBeInTheDocument();
        expect(screen.getByText('identity-header')).toBeInTheDocument();
    });

    it('switches to Health and Compose segments', () => {
        render(<MobileStackDetail {...makeProps()} />);
        fireEvent.click(screen.getByRole('tab', { name: 'Health' }));
        expect(screen.getByText('health-pane')).toBeInTheDocument();
        expect(screen.queryByText('logs-pane')).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('tab', { name: 'Compose' }));
        expect(screen.getByText('compose-pane')).toBeInTheDocument();
    });

    it('marks the active segment with aria-selected and round-trips back to Logs', () => {
        render(<MobileStackDetail {...makeProps()} />);
        expect(screen.getByRole('tab', { name: 'Logs' })).toHaveAttribute('aria-selected', 'true');
        fireEvent.click(screen.getByRole('tab', { name: 'Health' }));
        expect(screen.getByRole('tab', { name: 'Health' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('tab', { name: 'Logs' })).toHaveAttribute('aria-selected', 'false');
        fireEvent.click(screen.getByRole('tab', { name: 'Logs' }));
        expect(screen.getByRole('tab', { name: 'Logs' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByText('logs-pane')).toBeInTheDocument();
    });

    it('invokes the back handler', () => {
        const onMobileBack = vi.fn();
        render(<MobileStackDetail {...makeProps({ onMobileBack })} />);
        fireEvent.click(screen.getByRole('button', { name: 'Back to stacks' }));
        expect(onMobileBack).toHaveBeenCalledTimes(1);
    });
});

describe('MobileStackDetail recovery surface capability', () => {
    const recoveryResult = {
        action: 'update' as const,
        rolledBack: false,
        errorMessage: 'pull failed: connection reset',
        startedAt: 1000,
        endedAt: 4000,
    };

    afterEach(() => { nodesState.hasCapability.mockReturnValue(true); });

    it('renders the recovery panel when the node advertises volume protection', () => {
        render(<MobileStackDetail {...makeProps({ recoveryResult })} />);
        expect(screen.getByTestId('recovery-panel')).toBeInTheDocument();
    });

    it('omits the recovery panel when the node lacks volume protection', () => {
        nodesState.hasCapability.mockReturnValue(false);
        render(<MobileStackDetail {...makeProps({ recoveryResult })} />);
        expect(screen.queryByTestId('recovery-panel')).not.toBeInTheDocument();
    });
});

describe('MobileStackDetail service lifecycle permission', () => {
    afterEach(() => { lastContainersHealthCanDeploy = undefined; });

    it('passes the stack-and-node-scoped stack:deploy permission to the health pane', () => {
        const can = vi.fn().mockReturnValue(true);
        render(<MobileStackDetail {...makeProps({ can })} />);
        fireEvent.click(screen.getByRole('tab', { name: 'Health' }));
        expect(can).toHaveBeenCalledWith('stack:deploy', 'stack', 'web', undefined);
        expect(lastContainersHealthCanDeploy).toBe(true);
    });

    it('propagates a denied stack:deploy to the health pane', () => {
        const can = vi.fn().mockReturnValue(false);
        render(<MobileStackDetail {...makeProps({ can })} />);
        fireEvent.click(screen.getByRole('tab', { name: 'Health' }));
        expect(lastContainersHealthCanDeploy).toBe(false);
    });
});

describe('MobileStackDetail stats failures', () => {
    afterEach(() => { lastContainersHealthFailures = undefined; });
    it('hands the failed containers to the health pane', () => {
        const failures = new Map([['c1', 'stream' as const]]);
        render(<MobileStackDetail {...makeProps({ containerStatsFailures: failures })} />);
        fireEvent.click(screen.getByRole('tab', { name: 'Health' }));
        expect(lastContainersHealthFailures).toBe(failures);
    });
});

describe('MobileStackDetail reverse-proxy links', () => {
    afterEach(() => { lastContainersHealthServiceUrlEntry = undefined; });
    it('hands the rendered proxy routes to the shared health pane', () => {
        const entry = parseServiceUrlResponse(1, 'web', true, {
            renderable: true,
            serviceUrls: {},
            ports: {},
            senchoLabels: { renderable: true, services: {}, entries: [] },
            proxyRoutes: {
                web: [{ provider: 'traefik', name: 'web', urls: ['https://app.example.com'], wildcards: [], unreadHosts: false }],
            },
        });
        render(<MobileStackDetail {...makeProps({ serviceUrlEntry: entry })} />);
        fireEvent.click(screen.getByRole('tab', { name: 'Health' }));
        expect(lastContainersHealthServiceUrlEntry?.proxyRoutes?.web?.[0].urls).toEqual(['https://app.example.com']);
    });
});

describe('MobileStackDetail mobile editing', () => {
    it('exposes the edit affordance in Compose only when the user can edit', () => {
        const { rerender } = render(<MobileStackDetail {...makeProps({ can: () => true })} />);
        fireEvent.click(screen.getByRole('tab', { name: 'Compose' }));
        expect(screen.getByRole('button', { name: 'edit-compose' })).toBeInTheDocument();

        rerender(<MobileStackDetail {...makeProps({ can: () => false })} />);
        fireEvent.click(screen.getByRole('tab', { name: 'Compose' }));
        expect(screen.queryByRole('button', { name: 'edit-compose' })).not.toBeInTheDocument();
    });

    it('opens the full-screen editor from the Compose edit affordance', () => {
        render(<ControlledDetail />);
        fireEvent.click(screen.getByRole('tab', { name: 'Compose' }));
        fireEvent.click(screen.getByRole('button', { name: 'edit-compose' }));
        expect(screen.getByTestId('mobile-compose-editor')).toBeInTheDocument();
        // The full-screen editor replaces the segmented detail.
        expect(screen.queryByText('logs-pane')).not.toBeInTheDocument();
    });

    it('falls back to the read-only detail when editingCompose is set but the user cannot edit', () => {
        render(<MobileStackDetail {...makeProps({ editingCompose: true, can: () => false })} />);
        expect(screen.queryByTestId('mobile-compose-editor')).not.toBeInTheDocument();
        expect(screen.getByText('logs-pane')).toBeInTheDocument();
    });

    it('shows the compose buffer and routes edits to the right setter per tab', () => {
        const setContent = vi.fn();
        const setEnvContent = vi.fn();
        render(
            <ControlledDetail
                over={{
                    editingCompose: true,
                    content: 'compose-body',
                    envContent: 'env-body',
                    envExists: true,
                    envFiles: ['.env'],
                    selectedEnvFile: '.env',
                    setContent,
                    setEnvContent,
                }}
            />,
        );
        const textarea = screen.getByTestId('mobile-compose-editor') as HTMLTextAreaElement;
        expect(textarea.value).toBe('compose-body');
        fireEvent.change(textarea, { target: { value: 'compose-edited' } });
        expect(setContent).toHaveBeenCalledWith('compose-edited');

        fireEvent.click(screen.getByRole('tab', { name: '.env' }));
        const envArea = screen.getByTestId('mobile-compose-editor') as HTMLTextAreaElement;
        expect(envArea.value).toBe('env-body');
        fireEvent.change(envArea, { target: { value: 'env-edited' } });
        expect(setEnvContent).toHaveBeenCalledWith('env-edited');
    });

    it('disables the env-file selector while there are unsaved changes', () => {
        render(
            <ControlledDetail
                over={{
                    editingCompose: true,
                    activeTab: 'env',
                    envExists: true,
                    envFiles: ['.env', '.env.prod'],
                    selectedEnvFile: '.env',
                    hasUnsavedChanges: () => true,
                }}
            />,
        );
        expect(screen.getByRole('combobox')).toBeDisabled();
    });

    it('disables save actions while a deploy is running', () => {
        render(<MobileStackDetail {...makeProps({ editingCompose: true, loadingAction: 'deploy' })} />);
        expect(screen.getByTestId('mobile-editor-save')).toBeDisabled();
        expect(screen.getByTestId('mobile-editor-save-deploy')).toBeDisabled();
    });

    it('disables save actions while a pull is running', () => {
        // A pull takes the same per-stack lock a deploy does, so the phone row has
        // to disable for it too or a second save lands on a busy stack.
        render(<MobileStackDetail {...makeProps({ editingCompose: true, loadingAction: 'pull' })} />);
        expect(screen.getByTestId('mobile-editor-save')).toBeDisabled();
        expect(screen.getByTestId('mobile-editor-save-deploy')).toBeDisabled();
        expect(screen.getByTestId('mobile-editor-actions-menu')).toBeDisabled();
    });

    it('leaves save actions live during an unrelated action', () => {
        // Scoped to the lifecycle actions on purpose: a stop or a rollback must
        // not strand the operator on the phone editor.
        render(<MobileStackDetail {...makeProps({ editingCompose: true, loadingAction: 'stop' })} />);
        expect(screen.getByTestId('mobile-editor-save')).toBeEnabled();
        expect(screen.getByTestId('mobile-editor-save-deploy')).toBeEnabled();
    });

    it('routes Cancel through the close handler even after a save and a fresh edit', () => {
        const requestSave = vi.fn();
        const onCloseEditor = vi.fn();
        render(
            <ControlledDetail
                over={{
                    editingCompose: true,
                    content: 'compose-body',
                    requestSave,
                    onCloseEditor,
                }}
            />,
        );
        const textarea = screen.getByTestId('mobile-compose-editor');
        fireEvent.change(textarea, { target: { value: 'first-edit' } });
        fireEvent.click(screen.getByTestId('mobile-editor-save'));
        expect(requestSave).toHaveBeenCalledTimes(1);

        // Save clears isEditing on the real hook; Cancel must not depend on it.
        fireEvent.change(textarea, { target: { value: 'second-edit' } });
        fireEvent.click(screen.getByTestId('mobile-editor-close'));
        expect(onCloseEditor).toHaveBeenCalledTimes(1);
    });

    it('triggers save-and-deploy from the deploy action', () => {
        const requestSaveAndDeploy = vi.fn();
        render(<MobileStackDetail {...makeProps({ editingCompose: true, requestSaveAndDeploy })} />);
        fireEvent.click(screen.getByTestId('mobile-editor-save-deploy'));
        expect(requestSaveAndDeploy).toHaveBeenCalledTimes(1);
    });


    it('keeps plain Save available while Save & Deploy is blocked when readiness is absent', () => {
        render(<MobileStackDetail {...makeProps({ editingCompose: true, actionsReady: false })} />);
        expect(screen.getByTestId('mobile-editor-save')).toBeEnabled();
        expect(screen.getByTestId('mobile-editor-save-deploy')).toBeDisabled();
    });

    it('normalizes a files tab to compose so the visible edit saves to the visible file', () => {
        // Desktop can hand off activeTab='files' when it crosses into the mobile
        // breakpoint; the editor shows compose, so the shared tab must follow or
        // saveFile silently no-ops on 'files'.
        const setActiveTab = vi.fn();
        render(<MobileStackDetail {...makeProps({ editingCompose: true, activeTab: 'files', setActiveTab })} />);
        expect(setActiveTab).toHaveBeenCalledWith('compose');
    });

    it('keeps the env tab usable without an env file and explains the creation', () => {
        const setActiveTab = vi.fn();
        render(<MobileStackDetail {...makeProps({ editingCompose: true, activeTab: 'env', envExists: false, setActiveTab })} />);
        // No redirect to compose: the tab stays usable and its first save
        // creates the default .env.
        expect(setActiveTab).not.toHaveBeenCalled();
        expect(screen.getByRole('tab', { name: '.env' })).toHaveAttribute('aria-selected', 'true');
        expect(
            screen.getByText(/will be created in the stack directory when you save/),
        ).toBeInTheDocument();
    });

    it('hides the mobile creation notice while an env file exists', () => {
        render(<MobileStackDetail {...makeProps({ editingCompose: true, activeTab: 'env', envExists: true, envFiles: ['.env'] })} />);
        expect(
            screen.queryByText(/will be created in the stack directory when you save/),
        ).not.toBeInTheDocument();
    });

    it('shows the mobile inventory-failure notice instead of the creation notice', () => {
        render(
            <MobileStackDetail
                {...makeProps({ editingCompose: true, activeTab: 'env', envExists: false, envInventoryFailed: true })}
            />,
        );
        expect(
            screen.queryByText(/will be created in the stack directory when you save/),
        ).not.toBeInTheDocument();
        expect(screen.getByText(/environment files could not be loaded/)).toBeInTheDocument();
    });

    it('blocks textarea edits while an env-file load is in flight', () => {
        const setContent = vi.fn();
        const setEnvContent = vi.fn();
        render(
            <MobileStackDetail
                {...makeProps({
                    editingCompose: true,
                    activeTab: 'env',
                    envExists: true,
                    envFiles: ['.env'],
                    isFileLoading: true,
                    setContent,
                    setEnvContent,
                })}
            />,
        );
        const editor = screen.getByTestId('mobile-compose-editor');
        expect(editor).toHaveAttribute('readonly');
        fireEvent.change(editor, { target: { value: 'late-edit' } });
        expect(setEnvContent).not.toHaveBeenCalled();
        expect(setContent).not.toHaveBeenCalled();
    });
});

// The pull action lives behind a chevron attached to Save & Deploy rather than
// as a third button in the footer row, so the primary label never truncates.
describe('MobileStackDetail image pull affordance', () => {
    it('offers Save & Pull Images behind the chevron when the user holds both permissions', async () => {
        const requestSaveAndPullImages = vi.fn();
        render(
            <MobileStackDetail {...makeProps({ editingCompose: true, requestSaveAndPullImages })} />,
        );
        expect(screen.getByTestId('mobile-editor-save-deploy')).toHaveTextContent('Save & Deploy');
        await userEvent.click(screen.getByTestId('mobile-editor-actions-menu'));
        const item = await screen.findByText('Save & Pull Images');
        await userEvent.click(item);
        expect(requestSaveAndPullImages).toHaveBeenCalledTimes(1);
    });

    it('hides the chevron for an edit-only user while Save & Deploy stays available', () => {
        render(
            <MobileStackDetail
                {...makeProps({
                    editingCompose: true,
                    can: (action) => action === 'stack:edit',
                })}
            />,
        );
        expect(screen.queryByTestId('mobile-editor-actions-menu')).not.toBeInTheDocument();
        expect(screen.getByTestId('mobile-editor-save-deploy')).toBeInTheDocument();
    });

    it('hides the chevron on the self stack, whose images update through their own channel', () => {
        render(<MobileStackDetail {...makeProps({ editingCompose: true, isSelfStack: true })} />);
        expect(screen.queryByTestId('mobile-editor-actions-menu')).not.toBeInTheDocument();
    });
});

function containerStub(id: string, name: string): ContainerInfo {
    return {
        Id: id,
        Names: [name],
        State: 'running',
        Status: 'Up 1 minute',
    };
}

function serviceStub(name: string): EffectiveServiceSpec {
    return {
        name,
        declaredImage: `${name}:latest`,
        hasBuild: false,
        expectedReplicas: 1,
        dependsOn: [],
        hasHealthcheck: false,
    };
}

describe('MobileStackDetail showServiceChips wiring', () => {
    afterEach(() => {
        lastShowServiceChips = undefined;
    });

    it('passes false for one container and one declared service', () => {
        render(
            <MobileStackDetail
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
            <MobileStackDetail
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
            <MobileStackDetail
                {...makeProps({
                    containers: [containerStub('c1', '/web')],
                    effectiveServices: [serviceStub('web'), serviceStub('db')],
                })}
            />,
        );
        expect(lastShowServiceChips).toBe(true);
    });
});
