import { useEffect } from 'react';
import { ChevronDown, ChevronLeft, Download, Save, Rocket } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '../ui/button';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { StackAction } from './EditorView';
import { ENV_READ_FAILED_NOTICE } from './envNotice';
import { hitTarget } from '@/lib/hit-target';

interface MobileComposeEditorProps {
    content: string;
    envContent: string;
    setContent: (next: string) => void;
    setEnvContent: (next: string) => void;
    activeTab: 'compose' | 'env' | 'files';
    setActiveTab: (tab: 'compose' | 'env' | 'files') => void;
    envExists: boolean;
    /** The env inventory request failed; unknown is not the same as absent. */
    envInventoryFailed: boolean;
    envFiles: string[];
    selectedEnvFile: string;
    changeEnvFile: (file: string) => Promise<void>;
    isFileLoading: boolean;
    loadingAction: StackAction | null;
    canEdit: boolean;
    requestSave: () => void;
    requestSaveAndDeploy: (e: React.MouseEvent) => void;
    requestSaveAndPullImages: (e: React.MouseEvent) => void;
    canSaveAndReapply?: boolean;
    /** Both stack:edit and stack:deploy on this stack, and not the self stack:
     *  gates the image-pull item on the save menu. */
    canPullImages?: boolean;
    /** False while status evidence is not authoritative; disables Save & Deploy
     *  (Save Only stays available). */
    actionsReady?: boolean;
    onClose: () => void;
    hasUnsavedChanges: () => boolean;
}

// Full-screen phone editing surface for the compose file and the selected .env.
// Deliberately a lightweight monospace textarea, not Monaco: the flow is scoped to
// small, safe edits, and the native keyboard plus reliable touch scrolling matter
// more than syntax highlighting here. Every save protection (ETag conflict, diff
// preview, save-and-deploy, dirty-navigation guard) is reused from useStackActions
// via the shared editor state, so this surface only renders the controls.
export function MobileComposeEditor(props: MobileComposeEditorProps) {
    const {
        content,
        envContent,
        setContent,
        setEnvContent,
        activeTab,
        setActiveTab,
        envExists,
        envInventoryFailed,
        envFiles,
        selectedEnvFile,
        changeEnvFile,
        isFileLoading,
        loadingAction,
        canEdit,
        requestSave,
        requestSaveAndDeploy,
        requestSaveAndPullImages,
        canSaveAndReapply = false,
        canPullImages = false,
        actionsReady = false,
        onClose,
        hasUnsavedChanges,
    } = props;

    // The save handlers (saveFile) key off the shared editorState.activeTab, so the
    // displayed buffer must match it. The desktop editor can hand off a 'files' tab
    // when it crosses into the mobile breakpoint; left alone the textarea would
    // show compose while a save silently no-ops on 'files'. Normalize to 'compose'
    // so the visible edit always saves to the visible file.
    useEffect(() => {
        if (activeTab === 'files') {
            setActiveTab('compose');
        }
    }, [activeTab, setActiveTab]);

    // The .env tab stays available without an env file: its first save creates
    // the default .env, same as the desktop editor.
    const tab: 'compose' | 'env' = activeTab === 'env' ? 'env' : 'compose';
    const value = tab === 'compose' ? content || '' : envContent || '';
    // Switching the env file refetches and overwrites the env buffer, so block it
    // while there are unsaved edits (matches the desktop selector being disabled
    // mid-edit). The compose <-> .env toggle stays free: both buffers persist.
    const envSwitchDisabled = hasUnsavedChanges() || isFileLoading;
    // Plain Save is never gated by status readiness (it is not a lifecycle
    // action); only Save & Deploy / Save & Reapply requires authoritative
    // runtime evidence. An image pull holds the same per-stack lock a deploy
    // does, so it disables the row too, or a second save could be dispatched
    // mid-pull.
    const saveDisabled = isFileLoading || loadingAction === 'deploy' || loadingAction === 'pull';
    const saveAndDeployDisabled = saveDisabled || !actionsReady;
    // Read-only while an env-file fetch is in flight: changeEnvFile overwrites the
    // buffer when it resolves, so edits typed during the load would be silently lost.
    const editorReadOnly = !canEdit || isFileLoading || (tab === 'env' && !envExists && envInventoryFailed);

    return (
        <div className="flex h-full min-h-0 flex-col">
            {/* Header: close + file selector */}
            <div className="shrink-0 border-b border-hairline px-4 pb-3 pt-3">
                <div className="flex items-center justify-between gap-2">
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label="Close editor"
                        data-testid="mobile-editor-close"
                        className="inline-flex min-h-11 items-center gap-1 pr-3 font-mono text-xs text-brand"
                    >
                        <ChevronLeft className="h-4 w-4" strokeWidth={1.6} />
                        Cancel
                    </button>
                    <div
                        role="tablist"
                        aria-label="File to edit"
                        className="flex gap-1 rounded-lg border border-card-border bg-well p-1 shadow-[var(--shadow-well)]"
                    >
                        {(['compose', 'env'] as const).map(id => {
                            const on = tab === id;
                            return (
                                <button
                                    key={id}
                                    type="button"
                                    role="tab"
                                    aria-selected={on}
                                    onClick={() => setActiveTab(id)}
                                    className={cn(
                                        hitTarget('grow', 'rounded-md px-3 py-1.5 font-mono text-[11px] lowercase tracking-[0.08em] transition-colors'),
                                        on
                                            ? 'bg-card text-stat-value shadow-card-bevel'
                                            : 'text-stat-subtitle hover:text-foreground',
                                    )}
                                >
                                    {id === 'compose' ? 'compose' : '.env'}
                                </button>
                            );
                        })}
                    </div>
                </div>

                {tab === 'env' && envFiles.length > 1 && (
                    <Select value={selectedEnvFile} onValueChange={changeEnvFile} disabled={envSwitchDisabled}>
                        <SelectTrigger className="mt-2 h-9 min-h-11 w-full border-card-border bg-input text-xs">
                            <SelectValue placeholder="Select environment file" />
                        </SelectTrigger>
                        <SelectContent>
                            {envFiles.map(file => (
                                <SelectItem key={file} value={file} className="text-xs">
                                    {file.split('/').pop()}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                )}
            </div>
            {tab === 'env' && !envExists && canEdit && (
                <p className="shrink-0 border-b border-hairline bg-brand/8 px-4 py-2 font-mono text-[11px] leading-snug text-brand">
                    {envInventoryFailed
                        ? ENV_READ_FAILED_NOTICE
                        : 'This stack has no environment file yet. It will be created in the stack directory when you save.'}
                </p>
            )}
            {/* Editor */}
            <div className="min-h-0 flex-1 overflow-hidden p-3">
                <Textarea
                    data-testid="mobile-compose-editor"
                    value={value}
                    onChange={e => {
                        if (editorReadOnly) return;
                        if (tab === 'compose') setContent(e.target.value);
                        else setEnvContent(e.target.value);
                    }}
                    readOnly={editorReadOnly}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    autoComplete="off"
                    wrap="off"
                    aria-label={tab === 'compose' ? 'Compose file content' : 'Environment file content'}
                    className="h-full min-h-0 resize-none overflow-auto whitespace-pre rounded-lg border-card-border py-2.5 font-mono text-[13px] md:text-[13px] leading-relaxed text-foreground shadow-[shadow:var(--card-bevel)]"
                />
            </div>

            {/* Safety note + save actions */}
            <div className="shrink-0 space-y-2.5 border-t border-hairline px-4 py-3">
                <p className="font-mono text-[11px] leading-snug text-stat-subtitle">
                    Mobile editing is for small, safe changes. For large rewrites, open this stack on desktop.
                </p>
                {canEdit && (
                    <div className="flex items-center gap-2">
                        <Button
                            type="button"
                            variant="outline"
                            onClick={requestSave}
                            disabled={saveDisabled}
                            data-testid="mobile-editor-save"
                            className="h-11 flex-1 rounded-lg"
                        >
                            <Save className="mr-2 h-4 w-4" strokeWidth={1.5} />
                            Save
                        </Button>
                        {/* Split control: a full-width primary plus a narrow menu
                            trigger, so adding an action never crowds the phone row
                            or truncates the primary label. */}
                        <div className="flex flex-1 items-center">
                            <Button
                                type="button"
                                variant="default"
                                onClick={requestSaveAndDeploy}
                                disabled={saveAndDeployDisabled}
                                data-testid="mobile-editor-save-deploy"
                                className={cn(
                                    'h-11 flex-1',
                                    canPullImages ? 'rounded-l-lg rounded-r-none' : 'rounded-lg',
                                )}
                            >
                                <Rocket className="mr-2 h-4 w-4" strokeWidth={1.5} />
                                {canSaveAndReapply ? 'Save & Reapply' : 'Save & Deploy'}
                            </Button>
                            {canPullImages && (
                                <DropdownMenu modal={false}>
                                    <DropdownMenuTrigger asChild>
                                        <Button
                                            type="button"
                                            variant="default"
                                            aria-label="More save actions"
                                            data-testid="mobile-editor-actions-menu"
                                            disabled={saveDisabled}
                                            className="h-11 rounded-l-none rounded-r-lg border-l border-primary-foreground/20 px-2"
                                        >
                                            <ChevronDown className="h-4 w-4" strokeWidth={1.6} />
                                        </Button>
                                    </DropdownMenuTrigger>
                                    <DropdownMenuContent align="end">
                                        <DropdownMenuItem
                                            onClick={requestSaveAndPullImages}
                                            disabled={!actionsReady}
                                        >
                                            <Download className="mr-2 h-4 w-4" strokeWidth={1.5} />
                                            {'Save & Pull Images'}
                                        </DropdownMenuItem>
                                    </DropdownMenuContent>
                                </DropdownMenu>
                            )}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
