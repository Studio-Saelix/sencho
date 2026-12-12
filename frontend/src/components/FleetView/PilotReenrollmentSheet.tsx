import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    AlertTriangle, CheckCircle2, Download, KeyRound, Loader2, RefreshCw, ShieldAlert,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { IconBusyButton } from '@/components/ui/icon-busy-button';
import { ConfirmModal } from '@/components/ui/modal';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { SheetSection, SystemSheet } from '@/components/ui/system-sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { apiFetch } from '@/lib/api';
import { copyToClipboard } from '@/lib/clipboard';
import { toast } from '@/components/ui/toast-store';
import { formatTimeAgo } from '@/lib/relativeTime';
import { formatVersion } from '@/lib/version';
import { PilotAssistedMigrationDialog } from './PilotAssistedMigrationDialog';

const REFRESH_INTERVAL_MS = 3_000;
const AUTO_REFRESH_WINDOW_MS = 15 * 60_000;
const PHONE_TARGET_CLASS = 'max-md:min-h-11';

type CredentialState = 'legacy' | 'pending' | 'verified' | 'failed' | 'offline' | 'not_applicable';
type MigrationState = 'not_started' | 'armed' | 'accepted' | 'verified' | 'failed';

interface MigrationSummary {
    applicable?: boolean;
    state: MigrationState;
    expiresAt: number | null;
    failureReason: string | null;
    armBlockedReason: string | null;
}

interface CredentialReading {
    eligible: boolean;
    state: CredentialState;
    generationPrefix: string | null;
    verifiedAt: number | null;
    lastSeen: number | null;
    agentVersion: string | null;
    pendingExpiresAt: number | null;
    pendingReason: 'expired' | null;
    lastFailure: { reason: string; at: number } | null;
}

interface CredentialRow {
    nodeId: number;
    name: string;
    type: 'local' | 'remote';
    mode: string;
    status: 'online' | 'offline' | 'unknown';
    credential: CredentialReading;
    migration?: MigrationSummary;
}

interface BulkResultRow {
    nodeId: number;
    name: string | null;
    status: 'generated' | 'ineligible' | 'failed';
    error: string | null;
    enrollment: { token: string; expiresAt: number } | null;
    credential: CredentialReading | null;
}

interface BulkResponse {
    success: boolean;
    nodeCount: number;
    warning: string;
    once: boolean;
    results: BulkResultRow[];
    export: { format: 'csv'; filename: string; content: string };
}

const STATE_LABELS: Record<CredentialState, string> = {
    legacy: 'Older credential',
    pending: 'Waiting for reconnect',
    verified: 'Current credential',
    failed: 'Failed',
    offline: 'Offline',
    not_applicable: 'Not a Pilot',
};

const STATE_TONE: Record<CredentialState, 'secondary' | 'outline' | 'destructive' | 'success' | 'warning'> = {
    legacy: 'warning',
    pending: 'outline',
    verified: 'success',
    failed: 'destructive',
    offline: 'secondary',
    not_applicable: 'secondary',
};

const MIGRATION_LABEL: Record<MigrationState, string> = {
    not_started: 'Not started',
    armed: 'Migration started',
    accepted: 'New credential sent',
    verified: 'Credential confirmed',
    failed: 'Failed',
};

const MIGRATION_TONE: Record<MigrationState, 'secondary' | 'outline' | 'destructive' | 'success' | 'warning'> = {
    not_started: 'secondary',
    armed: 'warning',
    accepted: 'outline',
    verified: 'success',
    failed: 'destructive',
};

type BulkTone = 'success' | 'warning' | 'destructive';

interface BulkSummary {
    tone: BulkTone;
    heading: string;
    generatedCount: number;
    failedCount: number;
    ineligibleCount: number;
}

const BULK_PANEL_CLASS: Record<BulkTone, string> = {
    success: 'border-success/40 bg-success/5',
    warning: 'border-warning/40 bg-warning/5',
    destructive: 'border-destructive/40 bg-destructive/5',
};

function summarizeBulkResult(result: BulkResponse): BulkSummary {
    let generatedCount = 0;
    let failedCount = 0;
    let ineligibleCount = 0;
    for (const row of result.results) {
        if (row.status === 'generated') generatedCount += 1;
        else if (row.status === 'failed') failedCount += 1;
        else ineligibleCount += 1;
    }

    if (generatedCount > 0 && failedCount === 0 && ineligibleCount === 0) {
        return {
            tone: 'success',
            heading: `Generated ${generatedCount} enrollment ${generatedCount === 1 ? 'token' : 'tokens'}`,
            generatedCount,
            failedCount,
            ineligibleCount,
        };
    }

    if (generatedCount > 0) {
        const counts = [
            `${generatedCount} generated`,
            failedCount > 0 ? `${failedCount} failed` : null,
            ineligibleCount > 0 ? `${ineligibleCount} ineligible` : null,
        ].filter(Boolean).join(', ');
        return {
            tone: 'warning',
            heading: `Partial re-enrollment: ${counts}`,
            generatedCount,
            failedCount,
            ineligibleCount,
        };
    }

    if (failedCount > 0) {
        return {
            tone: 'destructive',
            heading: ineligibleCount > 0
                ? `Re-enrollment failed (${failedCount} failed, ${ineligibleCount} ineligible)`
                : `Re-enrollment failed for ${failedCount} ${failedCount === 1 ? 'node' : 'nodes'}`,
            generatedCount,
            failedCount,
            ineligibleCount,
        };
    }

    return {
        tone: 'warning',
        heading: ineligibleCount > 0
            ? `No enrollment tokens generated (${ineligibleCount} ineligible)`
            : 'No enrollment tokens generated',
        generatedCount,
        failedCount,
        ineligibleCount,
    };
}

function isMigrationApplicable(row: CredentialRow): boolean {
    return row.credential.eligible && row.migration?.applicable !== false;
}

function stateDetail(row: CredentialRow, migrationApplicable: boolean): string | null {
    if (migrationApplicable) {
        if (row.migration?.state === 'armed') return 'Waiting for this node to reconnect with the new credential';
        if (row.migration?.state === 'accepted') return 'New credential sent; waiting for the node to reconnect';
        if (row.migration?.state === 'verified') return 'New credential confirmed on reconnect';
        if (row.migration?.state === 'failed') return 'Migration failed. Re-enroll this node with a fresh token.';
    }
    if (row.credential.state === 'pending' && row.credential.pendingReason === 'expired') return 'Token expired; generate a new one';
    if (row.credential.state === 'pending') return 'Token generated; apply it on the node';
    if (row.credential.state === 'legacy') return 'Older credential; migrate this node or re-enroll it';
    if (row.credential.state === 'failed') return 'The last attempt was refused. Re-enroll this node with a fresh token.';
    if (row.credential.state === 'offline') return 'Current credential, node not connected';
    if (row.credential.state === 'verified') return 'Re-enrolled outside this screen';
    return null;
}

interface PilotReenrollmentSheetProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /**
     * Narrow the table to these nodes while the sheet is open. The Fleet
     * overview line passes the nodes it counted; the node management menu
     * omits it so the sheet still lists every node.
     */
    scopeNodeIds?: readonly number[] | null;
}

export function PilotReenrollmentSheet({ open, onOpenChange, scopeNodeIds = null }: PilotReenrollmentSheetProps) {
    const [rows, setRows] = useState<CredentialRow[] | null>(null);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [selected, setSelected] = useState<Set<number>>(new Set());
    const [confirmationTargets, setConfirmationTargets] = useState<Pick<CredentialRow, 'nodeId' | 'name'>[]>([]);
    const [confirmOpen, setConfirmOpen] = useState(false);
    const confirmationTrigger = useRef<HTMLButtonElement>(null);
    const loadSequence = useRef(0);
    const readInFlight = useRef(false);
    const [lastReadAt, setLastReadAt] = useState<number | null>(null);
    const [refreshKey, setRefreshKey] = useState(0);
    const [confirmed, setConfirmed] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [result, setResult] = useState<BulkResponse | null>(null);
    const [migrationNode, setMigrationNode] = useState<CredentialRow | null>(null);

    const load = useCallback(async () => {
        const sequence = ++loadSequence.current;
        readInFlight.current = true;
        setLoading(true);
        try {
            const res = await apiFetch('/nodes/pilot/credentials', { localOnly: true });
            const body = await res.json().catch(() => null) as CredentialRow[] | { error?: unknown } | null;
            if (!res.ok) {
                const serverError = body && !Array.isArray(body) && typeof body.error === 'string' && body.error.trim()
                    ? body.error.trim()
                    : null;
                throw new Error(serverError ?? `Request failed (HTTP ${res.status})`);
            }
            if (!Array.isArray(body)) {
                throw new Error('The server returned an unreadable credential reading.');
            }
            if (sequence === loadSequence.current) {
                setRows(body);
                setLoadError(null);
                setLastReadAt(Date.now());
            }
        } catch (error) {
            if (sequence === loadSequence.current) {
                setLoadError(error instanceof Error && error.message ? error.message : 'Request failed');
            }
        } finally {
            if (sequence === loadSequence.current) {
                readInFlight.current = false;
                setLoading(false);
            }
        }
    }, []);

    useEffect(() => {
        if (!open) {
            // Tokens are one-time: reopening the sheet must not show the previous response.
            setRows(null);
            setLastReadAt(null);
            setLoadError(null);
            setResult(null);
            setConfirmOpen(false);
            setConfirmed(false);
            setSelected(new Set());
            setMigrationNode(null);
            return;
        }
        void load();
        return () => {
            loadSequence.current++;
            readInFlight.current = false;
        };
    }, [open, load]);

    const hasReading = rows !== null;
    const stale = hasReading && loadError !== null;
    const knownRows = useMemo(() => rows ?? [], [rows]);

    const hasPendingWork = knownRows.some((row) => row.credential.state === 'pending'
        || (isMigrationApplicable(row) && (row.migration?.state === 'armed' || row.migration?.state === 'accepted')));

    useEffect(() => {
        if (!open || !hasPendingWork) return;
        const deadline = Date.now() + AUTO_REFRESH_WINDOW_MS;
        const timer = setInterval(() => {
            if (Date.now() >= deadline) {
                clearInterval(timer);
                return;
            }
            if (!readInFlight.current) void load();
        }, REFRESH_INTERVAL_MS);
        return () => clearInterval(timer);
    }, [open, hasPendingWork, refreshKey, load]);

    const scopedRows = useMemo(() => {
        if (scopeNodeIds === null) return knownRows;
        const scope = new Set(scopeNodeIds);
        return knownRows.filter((row) => scope.has(row.nodeId));
    }, [knownRows, scopeNodeIds]);
    const eligibleRows = useMemo(() => scopedRows.filter((row) => row.credential.eligible), [scopedRows]);
    const selectedRows = useMemo(() => eligibleRows.filter((row) => selected.has(row.nodeId)), [eligibleRows, selected]);
    const diagnosticRows = useMemo(
        () => scopedRows.filter((row) => row.credential.lastFailure
            || (isMigrationApplicable(row) && row.migration && row.migration.state !== 'not_started')),
        [scopedRows],
    );
    const allEligibleSelected = eligibleRows.length > 0 && selectedRows.length === eligibleRows.length;

    const toggle = (nodeId: number) => {
        if (confirmOpen || submitting) return;
        setSelected((current) => {
            const next = new Set(current);
            if (next.has(nodeId)) next.delete(nodeId);
            else next.add(nodeId);
            return next;
        });
    };

    const toggleAll = () => {
        if (confirmOpen || submitting) return;
        setSelected(allEligibleSelected ? new Set() : new Set(eligibleRows.map((row) => row.nodeId)));
    };

    const openConfirmation = (targets: Pick<CredentialRow, 'nodeId' | 'name'>[]) => {
        setConfirmed(false);
        setConfirmationTargets(targets.map(({ nodeId, name }) => ({ nodeId, name })));
        setConfirmOpen(true);
    };

    const routeToWorkflowB = (nodeId: number) => {
        const target = knownRows.find((row) => row.nodeId === nodeId);
        if (!target) return;
        setMigrationNode(null);
        setSelected(new Set([nodeId]));
        openConfirmation([target]);
    };

    const generate = async () => {
        if (!confirmationTargets?.length || !confirmed || submitting) return;
        setSubmitting(true);
        try {
            const res = await apiFetch('/nodes/pilot/re-enroll', {
                method: 'POST',
                localOnly: true,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ nodeIds: confirmationTargets.map((row) => row.nodeId), confirm: true }),
            });
            const body = await res.json().catch(() => null) as BulkResponse & { error?: string } | null;
            if (!res.ok) throw new Error(body?.error ?? 'Failed to regenerate enrollment');
            setResult(body);
            setConfirmOpen(false);
            setConfirmed(false);
            const nextSelected = new Set<number>();
            for (const row of body!.results) {
                if (row.status === 'ineligible' || row.status === 'failed') nextSelected.add(row.nodeId);
            }
            setSelected(nextSelected);
            setRefreshKey((value) => value + 1);
            void load();
        } catch (error) {
            toast.error((error as Error).message || 'Failed to regenerate enrollment');
        } finally {
            setSubmitting(false);
        }
    };

    const confirmationWarning = `Generating tokens disconnects ${confirmationTargets.length === 1 ? 'this 1 Pilot node' : `these ${confirmationTargets.length} Pilot nodes`} now. They stay offline until you apply the fresh token and redeploy each agent.`;

    const downloadExport = () => {
        if (!result) return;
        const blob = new Blob([result.export.content], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = result.export.filename;
        anchor.click();
        URL.revokeObjectURL(url);
    };

    const copyToken = async (token: string) => {
        try {
            await copyToClipboard(token);
            toast.success('Enrollment token copied');
        } catch {
            toast.error('Could not copy automatically. Select the token and copy it manually.');
        }
    };

    const toolbarLocked = confirmOpen || submitting;
    const bulkSummary = useMemo(() => (result ? summarizeBulkResult(result) : null), [result]);
    const headerMeta = hasReading
        ? `${eligibleRows.length} eligible · ${selectedRows.length} selected${stale ? ' · stale' : ''}`
        : loadError
            ? 'Credential state unknown'
            : 'Reading credential state…';
    const sectionMeta = hasReading
        ? `${scopedRows.length} node${scopedRows.length === 1 ? '' : 's'}${stale ? ' · stale' : ''}`
        : loadError
            ? 'Unknown'
            : 'Reading…';
    const freshness = lastReadAt
        ? (
            <>
                Last read: <time dateTime={new Date(lastReadAt).toISOString()}>{new Date(lastReadAt).toLocaleTimeString()}</time>
                {stale ? ' · stale' : ''}
                {' · automatic refresh pauses after 15 minutes'}
            </>
        )
        : loadError
            ? 'Could not load credential state'
            : 'Reading credential state…';

    return (
        <>
            <SystemSheet
                open={open}
                onOpenChange={(next) => { if (!toolbarLocked) onOpenChange(next); }}
                crumb={['Fleet', 'Pilot credentials']}
                name="Pilot credentials"
                meta={headerMeta}
                size="xl"
                constrainBodyWidth
                primaryAction={{
                    label: 'Re-enroll selected',
                    icon: KeyRound,
                    onClick: () => { if (selectedRows.length > 0) openConfirmation(selectedRows); },
                    disabled: toolbarLocked || selectedRows.length === 0,
                    className: `bg-brand text-brand-foreground shadow-btn-glow hover:bg-brand/90 ${PHONE_TARGET_CLASS}`,
                }}
                primaryActionRef={confirmationTrigger}
                secondaryActions={[
                    {
                        label: 'Refresh',
                        icon: RefreshCw,
                        onClick: () => {
                            setRefreshKey((value) => value + 1);
                            void load();
                        },
                        pending: loading,
                        disabled: submitting,
                        className: PHONE_TARGET_CLASS,
                    },
                ]}
                footerContext={<span role="status">{freshness}</span>}
            >
                <div className="space-y-4">
                    <p className="text-sm text-muted-foreground">
                        Bulk re-enrollment generates one one-time enrollment token per selected Pilot and returns each token once.
                        A node becomes current only after it reconnects with the new credential; old credentials are never accepted.
                        Deliver each enrollment token to its host through your trusted channel, then redeploy the Pilot agent.
                    </p>

                    {scopeNodeIds !== null && hasReading && (
                        <p className="text-xs text-muted-foreground" data-testid="pilot-credentials-scope">
                            Showing the {scopedRows.length} Pilot {scopedRows.length === 1 ? 'node' : 'nodes'} that need
                            re-enrolment or a key pin.
                        </p>
                    )}

                    <div className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm">
                        <div className="flex items-start gap-2">
                            <ShieldAlert className="w-4 h-4 mt-0.5 shrink-0 text-warning" strokeWidth={1.5} />
                            <p>
                                The tokens are secrets. Deliver them over the operator&apos;s trusted channel, never over chat or email,
                                and apply them yourself with your own tooling.
                            </p>
                        </div>
                    </div>

                    <SheetSection title="Credential state" meta={sectionMeta}>
                        <div className="space-y-3">
                            {loadError && (
                                <div
                                    role="alert"
                                    data-testid="credential-load-error"
                                    className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm"
                                >
                                    <div className="flex flex-wrap items-start gap-2">
                                        <ShieldAlert className="w-4 h-4 mt-0.5 shrink-0 text-destructive" strokeWidth={1.5} aria-hidden />
                                        <div className="min-w-0 flex-1">
                                            <p className="font-medium text-destructive">Could not load credential state</p>
                                            <p className="text-xs text-muted-foreground mt-0.5">{loadError}</p>
                                        </div>
                                        <IconBusyButton
                                            size="sm"
                                            variant="outline"
                                            icon={RefreshCw}
                                            label="Retry"
                                            pending={loading}
                                            disabled={submitting}
                                            onClick={() => {
                                                setRefreshKey((value) => value + 1);
                                                void load();
                                            }}
                                            className={`shrink-0 ${PHONE_TARGET_CLASS}`}
                                        />
                                    </div>
                                </div>
                            )}

                            {!hasReading && !loadError && (
                                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                                    <Loader2 className="w-4 h-4 animate-spin" /> Reading credential state…
                                </div>
                            )}

                            {hasReading && (
                                <div className={`rounded-md border overflow-x-auto ${stale ? 'border-warning/40' : ''}`}>
                                    {stale && (
                                        <div
                                            data-testid="credential-state-stale"
                                            className="flex flex-wrap items-center gap-2 border-b border-warning/30 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                                        >
                                            <Badge variant="warning" size="compact" className="whitespace-nowrap">
                                                Stale
                                            </Badge>
                                            <span>
                                                Showing previous reading
                                                {lastReadAt ? ` from ${new Date(lastReadAt).toLocaleTimeString()}` : ''};
                                                refresh failed.
                                            </span>
                                        </div>
                                    )}
                                    <Table>
                                        <TableHeader>
                                            <TableRow>
                                                <TableHead className="w-10">
                                                    <Checkbox
                                                        checked={allEligibleSelected}
                                                        onCheckedChange={toggleAll}
                                                        disabled={eligibleRows.length === 0 || toolbarLocked}
                                                        className="max-md:h-11 max-md:w-11"
                                                        aria-label="Select all Pilot nodes"
                                                    />
                                                </TableHead>
                                                <TableHead>Node</TableHead>
                                                <TableHead>Credential</TableHead>
                                                <TableHead>Migration</TableHead>
                                                <TableHead>Credential ID</TableHead>
                                                <TableHead>Last seen</TableHead>
                                                <TableHead>Agent</TableHead>
                                            </TableRow>
                                        </TableHeader>
                                        <TableBody>
                                            {scopedRows.map((row) => {
                                                const migrationApplicable = isMigrationApplicable(row);
                                                const detail = stateDetail(row, migrationApplicable);
                                                const migrationState = row.migration?.state ?? 'not_started';
                                                return (
                                                    <TableRow key={row.nodeId}>
                                                        <TableCell>
                                                            <Checkbox
                                                                checked={selected.has(row.nodeId)}
                                                                onCheckedChange={() => toggle(row.nodeId)}
                                                                disabled={!row.credential.eligible || toolbarLocked}
                                                                className="max-md:h-11 max-md:w-11"
                                                                aria-label={`Select ${row.name}`}
                                                            />
                                                        </TableCell>
                                                        <TableCell>
                                                            <div className="font-medium">{row.name}</div>
                                                            <div className="text-xs text-muted-foreground">
                                                                {row.type === 'local' ? 'Local' : row.mode === 'pilot_agent' ? 'Pilot Agent' : 'API proxy'}
                                                            </div>
                                                        </TableCell>
                                                        <TableCell>
                                                            <Badge variant={STATE_TONE[row.credential.state]} size="compact" className="whitespace-nowrap">
                                                                {STATE_LABELS[row.credential.state]}
                                                            </Badge>
                                                            {detail && <div className="text-xs text-muted-foreground mt-1">{detail}</div>}
                                                            {row.credential.state === 'failed' && migrationState === 'not_started' && (
                                                                <Button
                                                                    variant="outline"
                                                                    size="sm"
                                                                    className={`mt-1.5 ${PHONE_TARGET_CLASS}`}
                                                                    onClick={() => routeToWorkflowB(row.nodeId)}
                                                                >
                                                                    Re-enroll
                                                                </Button>
                                                            )}
                                                        </TableCell>
                                                        <TableCell>
                                                            {migrationApplicable && (
                                                                <>
                                                                    <Badge variant={MIGRATION_TONE[migrationState]} size="compact" className="whitespace-nowrap">
                                                                        {MIGRATION_LABEL[migrationState]}
                                                                    </Badge>
                                                                    {migrationState === 'armed' && row.migration?.expiresAt && (
                                                                        <div className="text-xs text-muted-foreground mt-1">
                                                                            Expires {new Date(row.migration.expiresAt).toLocaleTimeString()}
                                                                        </div>
                                                                    )}
                                                                    {migrationState === 'failed' && (
                                                                        <div className="text-xs text-destructive mt-1">
                                                                            Migration cannot be retried. Re-enroll this node with a fresh token.
                                                                        </div>
                                                                    )}
                                                                    {migrationState === 'not_started' && row.credential.state === 'legacy' && (
                                                                        <Button
                                                                            variant="outline"
                                                                            size="sm"
                                                                            className={`mt-1 ${PHONE_TARGET_CLASS}`}
                                                                            onClick={() => setMigrationNode(row)}
                                                                        >
                                                                            Migrate credential
                                                                        </Button>
                                                                    )}
                                                                    {migrationState === 'failed' && (
                                                                        <Button
                                                                            variant="outline"
                                                                            size="sm"
                                                                            className={`mt-1 ${PHONE_TARGET_CLASS}`}
                                                                            onClick={() => routeToWorkflowB(row.nodeId)}
                                                                        >
                                                                            Re-enroll
                                                                        </Button>
                                                                    )}
                                                                    {(migrationState === 'armed' || migrationState === 'accepted' || migrationState === 'verified') && (
                                                                        <Button
                                                                            variant="ghost"
                                                                            size="sm"
                                                                            className={`mt-1 ${PHONE_TARGET_CLASS}`}
                                                                            onClick={() => setMigrationNode(row)}
                                                                        >
                                                                            Open
                                                                        </Button>
                                                                    )}
                                                                </>
                                                            )}
                                                        </TableCell>
                                                        <TableCell className="font-mono text-xs">
                                                            {row.credential.generationPrefix ? `${row.credential.generationPrefix}…` : '—'}
                                                        </TableCell>
                                                        <TableCell className="text-sm">
                                                            {row.credential.lastSeen ? formatTimeAgo(row.credential.lastSeen) : 'Never'}
                                                        </TableCell>
                                                        <TableCell className="text-sm">
                                                            {formatVersion(row.credential.agentVersion) ?? 'Unknown'}
                                                        </TableCell>
                                                    </TableRow>
                                                );
                                            })}
                                            {scopedRows.length === 0 && (
                                                <TableRow>
                                                    <TableCell colSpan={7} className="text-sm text-muted-foreground text-center py-6">
                                                        {scopeNodeIds === null ? 'No nodes configured.' : 'No Pilot nodes in this scope need action.'}
                                                    </TableCell>
                                                </TableRow>
                                            )}
                                        </TableBody>
                                    </Table>
                                </div>
                            )}
                        </div>
                    </SheetSection>

                    {result && bulkSummary && (
                        <div
                            data-testid="pilot-bulk-result"
                            data-tone={bulkSummary.tone}
                            className={`rounded-lg border p-4 space-y-3 ${BULK_PANEL_CLASS[bulkSummary.tone]}`}
                        >
                            <div className="flex flex-wrap items-start gap-2">
                                {bulkSummary.tone === 'success' && (
                                    <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-success" strokeWidth={1.5} aria-hidden />
                                )}
                                {bulkSummary.tone === 'warning' && (
                                    <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-warning" strokeWidth={1.5} aria-hidden />
                                )}
                                {bulkSummary.tone === 'destructive' && (
                                    <ShieldAlert className="w-4 h-4 mt-0.5 shrink-0 text-destructive" strokeWidth={1.5} aria-hidden />
                                )}
                                <div className="min-w-0 flex-1">
                                    <p className="text-sm font-medium">{bulkSummary.heading}</p>
                                    {result.warning && (
                                        <p className="text-xs text-muted-foreground mt-1">{result.warning}</p>
                                    )}
                                    {bulkSummary.generatedCount > 0 && (
                                        <p className="text-xs text-muted-foreground mt-1">
                                            This response is the only place the tokens appear. Export or copy them now.
                                        </p>
                                    )}
                                </div>
                                {bulkSummary.generatedCount > 0 && (
                                    <Button variant="outline" size="sm" className={`ml-auto ${PHONE_TARGET_CLASS}`} onClick={downloadExport}>
                                        <Download className="w-3.5 h-3.5 mr-1.5" strokeWidth={1.5} />
                                        Export CSV
                                    </Button>
                                )}
                            </div>
                            <div className="rounded-md border overflow-x-auto bg-background/40">
                                <Table>
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>Node</TableHead>
                                            <TableHead>Result</TableHead>
                                            <TableHead>Enrollment token</TableHead>
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {result.results.map((row) => (
                                            <TableRow key={row.nodeId}>
                                                <TableCell className="font-medium">{row.name ?? `Node ${row.nodeId}`}</TableCell>
                                                <TableCell>
                                                    <Badge
                                                        variant={row.status === 'generated' ? 'success' : row.status === 'failed' ? 'destructive' : 'secondary'}
                                                        size="compact"
                                                    >
                                                        {row.status === 'generated' ? 'Generated' : row.status === 'failed' ? 'Failed' : 'Ineligible'}
                                                    </Badge>
                                                    {row.error && <div className="text-xs text-muted-foreground mt-1">{row.error}</div>}
                                                </TableCell>
                                                <TableCell>
                                                    {row.enrollment ? (
                                                        <button
                                                            type="button"
                                                            className="font-mono text-xs break-all text-left hover:underline max-md:min-h-11 max-md:min-w-11"
                                                            onClick={() => { void copyToken(row.enrollment!.token); }}
                                                            title="Copy token"
                                                        >
                                                            {row.enrollment.token}
                                                        </button>
                                                    ) : (
                                                        <span className="text-sm text-muted-foreground">—</span>
                                                    )}
                                                </TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </div>
                            {bulkSummary.generatedCount > 0 && (
                                <p className="text-xs text-muted-foreground">
                                    Each token expires 15 minutes after it is created. A node that does not reconnect stays pending until you
                                    generate again; use the credential column to see what still needs attention.
                                </p>
                            )}
                        </div>
                    )}

                    <p className="text-xs text-muted-foreground">
                        A node becomes current only after it reconnects with the new credential.
                        Adding a node back, or a health check, does not mark it current.
                    </p>
                    {diagnosticRows.length > 0 && (
                        <details className="text-xs text-muted-foreground">
                            <summary className="cursor-pointer select-none max-md:min-h-11">Diagnostic proof</summary>
                            <ul className="mt-2 space-y-1 font-mono break-words">
                                {diagnosticRows.map((row) => (
                                    <li key={row.nodeId}>
                                        {row.name}: credential {row.credential.state}
                                        {row.credential.generationPrefix ? <> <span className="break-all">{row.credential.generationPrefix}…</span></> : ''}
                                        {row.credential.lastFailure
                                            ? ` · last refusal ${row.credential.lastFailure.reason} at ${new Date(row.credential.lastFailure.at).toLocaleString()}`
                                            : ''}
                                        {isMigrationApplicable(row) && row.migration
                                            ? ` · migration ${row.migration.state}${row.migration.failureReason ? ` (${row.migration.failureReason})` : ''}`
                                            : ''}
                                    </li>
                                ))}
                            </ul>
                        </details>
                    )}
                </div>
            </SystemSheet>
            <ConfirmModal
                open={confirmOpen}
                onOpenChange={(next) => { if (!next) setConfirmOpen(false); }}
                kicker="Pilot credentials"
                title="Confirm bulk re-enrollment"
                description={confirmationWarning}
                confirmLabel={`Generate ${confirmationTargets?.length ?? 0} token${confirmationTargets?.length === 1 ? '' : 's'}`}
                confirmDisabled={!confirmed}
                confirming={submitting}
                onConfirm={generate}
                onCloseAutoFocus={(event) => {
                    event.preventDefault();
                    const trigger = confirmationTrigger.current;
                    if (trigger && !trigger.disabled) {
                        trigger.focus();
                        return;
                    }
                    // The commit action is unavailable once every result is generated;
                    // return focus to the toolbar's next enabled control instead of the page body.
                    trigger?.closest('[data-sn-glass="panel"]')
                        ?.querySelector<HTMLButtonElement>('button:not([disabled])')
                        ?.focus();
                }}
            >
                <p className="text-sm font-medium">{confirmationWarning}</p>
                <p className="text-sm">
                    Each token is shown once, is not logged or written to the audit, and replaces that node&apos;s
                    current enrollment. Send each one over your trusted channel and apply it on the host.
                </p>
                <ul className="my-3 list-disc pl-5 text-sm">
                    {confirmationTargets?.map((target) => <li key={target.nodeId}>{target.name}</li>)}
                </ul>
                <label className="flex items-center gap-2 text-sm">
                    <Checkbox
                        checked={confirmed}
                        onCheckedChange={(value) => setConfirmed(value === true)}
                        disabled={submitting}
                        className="max-md:h-11 max-md:w-11"
                    />
                    I understand the tokens are shown once and must go over my trusted channel.
                </label>
            </ConfirmModal>
            <PilotAssistedMigrationDialog
                key={migrationNode?.nodeId ?? 'closed'}
                open={migrationNode != null}
                onOpenChange={(next) => { if (!next) setMigrationNode(null); }}
                nodeId={migrationNode?.nodeId ?? null}
                nodeName={migrationNode?.name ?? ''}
                onChanged={load}
                onRouteToWorkflowB={routeToWorkflowB}
            />
        </>
    );
}
