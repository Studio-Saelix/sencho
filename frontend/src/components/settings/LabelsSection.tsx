import { useState, useEffect, useCallback, useId, useRef } from 'react';
import { Plus, Pencil, Trash2, BellOff, AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal, ModalHeader, ModalBody, ModalFooter, ConfirmModal } from '@/components/ui/modal';
import { apiFetch } from '@/lib/api';
import { LABEL_NAME_HINT, MAX_LABEL_NAME_LENGTH, validateLabelName } from '@/lib/labelName';
import { toast } from '@/components/ui/toast-store';
import { SENCHO_LABELS_CHANGED } from '@/lib/events';
import { useAuth } from '@/context/AuthContext';
import { CapabilityGate } from '../CapabilityGate';
import { LabelDot } from '../LabelPill';
import { LABEL_COLORS, MAX_LABELS_PER_NODE, type Label, type LabelColor } from '../label-types';
import { SettingsCallout } from './SettingsCallout';
import { SettingsPrimaryButton } from './SettingsActions';
import { useMastheadStats } from './MastheadStatsContext';
import { labelMuteAllDraft, type MuteRuleDraft } from '@/lib/muteRules';
import { useCanMuteNotifications } from '@/hooks/useMuteRuleActions';

interface LabelsSectionProps {
    onLabelsChanged?: () => void;
    onOpenMuteRulesWithPrefill?: (draft: MuteRuleDraft) => void;
}

const MAX_API_ERROR_LENGTH = 160;
const LOCAL_AUTH_ERROR = 'Session expired. Please sign in again.';
const PROXIED_AUTH_ERROR = 'Authentication failed for this node.';

type EndpointLoadResult<T> =
    | { ok: true; data: T }
    | { ok: false; kind: 'auth' | 'http' | 'transport'; message: string };

function hasControlChars(text: string): boolean {
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return true;
    }
    return false;
}

/**
 * Extract a bounded, single-line string `error` from an expected JSON error
 * payload (`{ error: string }`). Rejects malformed bodies, non-strings,
 * control characters (including multi-line stack traces), stack frames,
 * bearer tokens, and HTML fragments.
 */
function extractSafeApiError(body: unknown): string | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const raw = (body as { error?: unknown }).error;
    if (typeof raw !== 'string') return null;
    if (hasControlChars(raw)) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/<\/?[a-z][^>]*>/i.test(trimmed)) return null;
    if (/\bBearer\s+\S+/i.test(trimmed)) return null;
    if (/\bat\s+\S+\s*\([^)]*:\d+:\d+\)/.test(trimmed)) return null;
    if (trimmed.length > MAX_API_ERROR_LENGTH) {
        return `${trimmed.slice(0, MAX_API_ERROR_LENGTH - 3).trimEnd()}...`;
    }
    return trimmed;
}

function classifyUnauthorizedRejection(reason: unknown): { unauthorized: boolean; proxied: boolean } {
    if (!reason || typeof reason !== 'object') {
        return { unauthorized: false, proxied: false };
    }
    const candidate = reason as {
        response?: { status?: unknown; headers?: { get?: (name: string) => string | null } };
        message?: unknown;
    };
    if (candidate.response?.status === 401) {
        const proxied = Boolean(candidate.response.headers?.get?.('x-sencho-proxy'));
        return { unauthorized: true, proxied };
    }
    if (reason instanceof Error && reason.message === 'Unauthorized') {
        return { unauthorized: true, proxied: false };
    }
    return { unauthorized: false, proxied: false };
}

function formatEndpointFailure(subject: 'labels' | 'assignments', detail: string | null, status?: number): string {
    if (detail) {
        if (detail.toLowerCase().startsWith('failed to ')) {
            return detail;
        }
        return subject === 'labels'
            ? `Failed to load labels: ${detail}`
            : `Failed to load label assignments: ${detail}`;
    }
    if (status === 403) {
        return subject === 'labels'
            ? 'You do not have permission to view labels.'
            : 'You do not have permission to view label assignments.';
    }
    return subject === 'labels'
        ? 'Failed to load labels.'
        : 'Failed to load label assignments.';
}

async function resolveEndpointError(
    subject: 'labels' | 'assignments',
    settled: PromiseSettledResult<Response>,
): Promise<{ kind: 'auth' | 'http' | 'transport'; message: string } | null> {
    if (settled.status === 'rejected') {
        const auth = classifyUnauthorizedRejection(settled.reason);
        if (auth.unauthorized) {
            return {
                kind: 'auth',
                message: auth.proxied ? PROXIED_AUTH_ERROR : LOCAL_AUTH_ERROR,
            };
        }
        return {
            kind: 'transport',
            message: formatEndpointFailure(subject, null),
        };
    }

    if (!settled.value.ok) {
        const body = await settled.value.json().catch(() => null);
        const detail = extractSafeApiError(body);
        return {
            kind: 'http',
            message: formatEndpointFailure(subject, detail, settled.value.status),
        };
    }

    return null;
}

async function readSafeMutationError(res: Response, fallback: string): Promise<string> {
    const body = await res.json().catch(() => null);
    return extractSafeApiError(body) ?? fallback;
}

function parseAssignmentCounts(body: unknown): Record<number, number> | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const counts: Record<number, number> = {};
    for (const stackLabels of Object.values(body as Record<string, unknown>)) {
        if (!Array.isArray(stackLabels)) return null;
        for (const item of stackLabels) {
            if (!item || typeof item !== 'object' || typeof (item as { id?: unknown }).id !== 'number') {
                return null;
            }
            const id = (item as { id: number }).id;
            counts[id] = (counts[id] || 0) + 1;
        }
    }
    return counts;
}

export function LabelsSection({ onLabelsChanged, onOpenMuteRulesWithPrefill }: LabelsSectionProps = {}) {
    const { can, isAdmin } = useAuth();
    const canMute = useCanMuteNotifications();
    // Mirrors the backend `requirePermission('stack:edit')` guard on
    // POST/PUT/DELETE /api/labels, keeping a viewer/deployer/auditor from
    // clicking through to a guaranteed 403.
    const canMutate = can('stack:edit');
    const [labels, setLabels] = useState<Label[]>([]);
    const [loading, setLoading] = useState(true);
    const [labelsError, setLabelsError] = useState<string | null>(null);
    const [assignmentsError, setAssignmentsError] = useState<string | null>(null);
    const [assignmentsLoaded, setAssignmentsLoaded] = useState(false);
    const [assignmentCounts, setAssignmentCounts] = useState<Record<number, number>>({});
    const loadSeqRef = useRef(0);
    const mountedRef = useRef(true);

    // Dialog state
    const [dialogOpen, setDialogOpen] = useState(false);
    const [editingLabel, setEditingLabel] = useState<Label | null>(null);
    const [formName, setFormName] = useState('');
    const [formColor, setFormColor] = useState<LabelColor>('teal');
    const [saving, setSaving] = useState(false);
    const nameHintId = useId();
    const nameValidation = validateLabelName(formName);

    // Delete state
    const [deleteTarget, setDeleteTarget] = useState<Label | null>(null);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const fetchLabels = useCallback(async () => {
        const seq = ++loadSeqRef.current;
        try {
            const [labelsSettled, assignmentsSettled] = await Promise.allSettled([
                apiFetch('/labels'),
                apiFetch('/labels/assignments'),
            ]);

            const [labelsFailure, assignmentsFailure] = await Promise.all([
                resolveEndpointError('labels', labelsSettled),
                resolveEndpointError('assignments', assignmentsSettled),
            ]);

            let labelsResult: EndpointLoadResult<Label[]>;
            if (labelsFailure) {
                labelsResult = { ok: false, ...labelsFailure };
            } else {
                const body = await (labelsSettled as PromiseFulfilledResult<Response>).value
                    .json()
                    .catch(() => null);
                if (Array.isArray(body)) {
                    labelsResult = { ok: true, data: body as Label[] };
                } else {
                    labelsResult = {
                        ok: false,
                        kind: 'http',
                        message: formatEndpointFailure('labels', null),
                    };
                }
            }

            let assignmentsResult: EndpointLoadResult<Record<number, number>>;
            if (assignmentsFailure) {
                assignmentsResult = { ok: false, ...assignmentsFailure };
            } else {
                const body = await (assignmentsSettled as PromiseFulfilledResult<Response>).value
                    .json()
                    .catch(() => null);
                const parsed = parseAssignmentCounts(body);
                if (parsed) {
                    assignmentsResult = { ok: true, data: parsed };
                } else {
                    assignmentsResult = {
                        ok: false,
                        kind: 'http',
                        message: formatEndpointFailure('assignments', null),
                    };
                }
            }

            if (!mountedRef.current || seq !== loadSeqRef.current) return;

            if (labelsResult.ok) {
                setLabels(labelsResult.data);
                setLabelsError(null);
            } else {
                setLabelsError(labelsResult.message);
            }

            if (assignmentsResult.ok) {
                setAssignmentCounts(assignmentsResult.data);
                setAssignmentsLoaded(true);
                setAssignmentsError(null);
            } else {
                setAssignmentsError(assignmentsResult.message);
            }

            if (!labelsResult.ok && !assignmentsResult.ok) {
                const toastMessage = labelsResult.kind === 'auth'
                    ? labelsResult.message
                    : assignmentsResult.kind === 'auth'
                        ? assignmentsResult.message
                        : labelsResult.message;
                toast.error(toastMessage);
            } else if (!labelsResult.ok) {
                toast.error(labelsResult.message);
            } else if (!assignmentsResult.ok) {
                toast.error(assignmentsResult.message);
            }
        } finally {
            if (mountedRef.current && seq === loadSeqRef.current) {
                setLoading(false);
            }
        }
    }, []);

    const handleRetryLoad = () => {
        setLoading(true);
        void fetchLabels();
    };

    useEffect(() => { void fetchLabels(); }, [fetchLabels]);

    useMastheadStats(
        loading || (labelsError !== null && labels.length === 0)
            ? null
            : [
                { label: 'LABELS', value: `${labels.length}/${MAX_LABELS_PER_NODE}` },
            ],
    );

    const openCreate = () => {
        setEditingLabel(null);
        setFormName('');
        setFormColor('teal');
        setDialogOpen(true);
    };

    const openEdit = (label: Label) => {
        setEditingLabel(label);
        setFormName(label.name);
        setFormColor(label.color);
        setDialogOpen(true);
    };

    const handleSave = async () => {
        if (saving) return;
        const check = validateLabelName(formName);
        if (!check.valid) return;
        const fallback = `Failed to ${editingLabel ? 'update' : 'create'} label.`;
        setSaving(true);
        try {
            const url = editingLabel ? `/labels/${editingLabel.id}` : '/labels';
            const method = editingLabel ? 'PUT' : 'POST';
            const res = await apiFetch(url, {
                method,
                body: JSON.stringify({ name: check.trimmed, color: formColor }),
            });
            if (!res.ok) {
                toast.error(await readSafeMutationError(res, fallback));
                return;
            }
            toast.success(`Label ${editingLabel ? 'updated' : 'created'}.`);
            setDialogOpen(false);
            void fetchLabels();
            onLabelsChanged?.();
            window.dispatchEvent(new Event(SENCHO_LABELS_CHANGED));
        } catch (err: unknown) {
            const auth = classifyUnauthorizedRejection(err);
            toast.error(auth.unauthorized ? (auth.proxied ? PROXIED_AUTH_ERROR : LOCAL_AUTH_ERROR) : fallback);
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = async () => {
        if (!deleteTarget) return;
        const fallback = 'Failed to delete label.';
        try {
            const res = await apiFetch(`/labels/${deleteTarget.id}`, { method: 'DELETE' });
            if (!res.ok) {
                toast.error(await readSafeMutationError(res, fallback));
                return;
            }
            toast.success('Label deleted.');
            void fetchLabels();
            onLabelsChanged?.();
            window.dispatchEvent(new Event(SENCHO_LABELS_CHANGED));
        } catch (err: unknown) {
            const auth = classifyUnauthorizedRejection(err);
            toast.error(auth.unauthorized ? (auth.proxied ? PROXIED_AUTH_ERROR : LOCAL_AUTH_ERROR) : fallback);
        } finally {
            setDeleteTarget(null);
        }
    };

    return (
        <CapabilityGate capability="labels" featureName="Stack Labels">
            <div className="space-y-4">
                {canMutate && (
                    <div className="flex justify-end">
                        <SettingsPrimaryButton size="sm" onClick={openCreate} disabled={labels.length >= MAX_LABELS_PER_NODE}>
                            <Plus className="w-4 h-4" strokeWidth={1.5} />
                            {labels.length >= MAX_LABELS_PER_NODE ? 'Limit reached' : 'New label'}
                        </SettingsPrimaryButton>
                    </div>
                )}

                {!loading && labelsError !== null && labels.length > 0 && (
                    <SettingsCallout
                        tone="error"
                        icon={<AlertTriangle className="h-4 w-4" />}
                        title="Could not refresh labels"
                        subtitle={labelsError}
                        action={
                            <Button variant="outline" size="sm" onClick={handleRetryLoad}>
                                Retry
                            </Button>
                        }
                    />
                )}

                {!loading && labelsError === null && assignmentsError !== null && (
                    <SettingsCallout
                        tone="warn"
                        icon={<AlertTriangle className="h-4 w-4" />}
                        title="Could not load stack counts"
                        subtitle={assignmentsError}
                        action={
                            <Button variant="outline" size="sm" onClick={handleRetryLoad}>
                                Retry
                            </Button>
                        }
                    />
                )}

                <div className="rounded-lg border border-card-border border-t-card-border-top bg-card shadow-card-bevel">
                    {loading ? (
                        <div className="p-6 text-center text-sm text-stat-subtitle">Loading…</div>
                    ) : labelsError !== null && labels.length === 0 ? (
                        <SettingsCallout
                            className="m-2"
                            tone="error"
                            icon={<AlertTriangle className="h-4 w-4" />}
                            title="Could not load labels"
                            subtitle={labelsError}
                            action={
                                <Button variant="outline" size="sm" onClick={handleRetryLoad}>
                                    Retry
                                </Button>
                            }
                        />
                    ) : labels.length === 0 ? (
                        <SettingsCallout
                            className="m-2"
                            title="No labels yet"
                            subtitle="Create one to start organizing your stacks."
                        />
                    ) : (
                        <div className="divide-y divide-border">
                            {labels.map(label => (
                                <div key={label.id} className="flex items-center gap-3 px-4 py-3 group transition-colors hover:bg-accent/5">
                                    <LabelDot color={label.color} />
                                    <span className="font-mono text-sm flex-1">{label.name}</span>
                                    <span className="text-xs text-muted-foreground tabular-nums">
                                        {assignmentsLoaded
                                            ? `${assignmentCounts[label.id] || 0} stack${(assignmentCounts[label.id] || 0) !== 1 ? 's' : ''}`
                                            : 'Count unavailable'}
                                    </span>
                                    {canMute && onOpenMuteRulesWithPrefill && isAdmin && (
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            className="h-7 w-7 opacity-0 group-hover:opacity-100 transition-opacity"
                                            title="Mute notifications for this label"
                                            onClick={() => onOpenMuteRulesWithPrefill(labelMuteAllDraft(label.id, label.name))}
                                        >
                                            <BellOff className="w-3.5 h-3.5" strokeWidth={1.5} />
                                        </Button>
                                    )}
                                    {canMutate && (
                                        <>
                                            <Button
                                                variant="ghost"
                                                size="icon"
                                                className="h-7 w-7 opacity-0 group-hover:opacity-100 transition-opacity"
                                                aria-label={`Edit label ${label.name}`}
                                                onClick={() => openEdit(label)}
                                            >
                                                <Pencil className="w-3.5 h-3.5" strokeWidth={1.5} />
                                            </Button>
                                            <Button
                                                variant="ghost"
                                                size="icon"
                                                className="h-7 w-7 text-destructive/60 hover:bg-destructive hover:text-destructive-foreground opacity-0 group-hover:opacity-100 transition-opacity"
                                                aria-label={`Delete label ${label.name}`}
                                                onClick={() => setDeleteTarget(label)}
                                            >
                                                <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                                            </Button>
                                        </>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            </div>

            {/* Create / Edit Modal */}
            <Modal open={dialogOpen} onOpenChange={setDialogOpen} size="sm">
                <ModalHeader
                    kicker={editingLabel ? 'LABELS · EDIT' : 'LABELS · NEW'}
                    title={editingLabel ? 'Edit label' : 'Create label'}
                    description="Manage label properties"
                />
                <ModalBody>
                    <div className="space-y-1.5">
                        <Input
                            placeholder="Label name"
                            value={formName}
                            onChange={e => setFormName(e.target.value)}
                            className="font-mono"
                            maxLength={MAX_LABEL_NAME_LENGTH}
                            aria-invalid={nameValidation.error !== null}
                            aria-describedby={nameHintId}
                            autoFocus
                            onKeyDown={e => {
                                if (e.key === 'Enter') {
                                    e.preventDefault();
                                    void handleSave();
                                }
                            }}
                        />
                        <p
                            id={nameHintId}
                            role={nameValidation.error ? 'alert' : undefined}
                            className={nameValidation.error ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}
                        >
                            {nameValidation.error ?? LABEL_NAME_HINT}
                        </p>
                    </div>
                    <div>
                        <div className="text-xs text-muted-foreground mb-2">Color</div>
                        <div className="flex flex-wrap gap-2">
                            {LABEL_COLORS.map(c => (
                                <button
                                    key={c}
                                    type="button"
                                    className={`w-7 h-7 rounded-full border-2 transition-colors ${c === formColor ? 'border-foreground scale-110' : 'border-transparent hover:border-muted-foreground/30'}`}
                                    style={{ backgroundColor: `var(--label-${c})` }}
                                    onClick={() => setFormColor(c)}
                                />
                            ))}
                        </div>
                    </div>
                </ModalBody>
                <ModalFooter
                    secondary={
                        <Button variant="outline" size="sm" onClick={() => setDialogOpen(false)} disabled={saving}>
                            Cancel
                        </Button>
                    }
                    primary={
                        <Button size="sm" onClick={() => { void handleSave(); }} disabled={saving || !nameValidation.valid}>
                            {saving ? 'Saving...' : editingLabel ? 'Save' : 'Create'}
                        </Button>
                    }
                />
            </Modal>

            {/* Delete Confirmation */}
            <ConfirmModal
                open={!!deleteTarget}
                onOpenChange={open => !open && setDeleteTarget(null)}
                variant="destructive"
                kicker="LABELS · DELETE · IRREVERSIBLE"
                title={`Delete label "${deleteTarget?.name ?? ''}"`}
                confirmLabel="Delete"
                onConfirm={handleDelete}
            >
                <p className="text-sm text-stat-subtitle">
                    Removes the label from every stack across the fleet.
                </p>
            </ConfirmModal>
        </CapabilityGate>
    );
}
