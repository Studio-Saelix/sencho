import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, KeyRound, Loader2, RefreshCw, ShieldAlert, ShieldOff } from 'lucide-react';
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { IconBusyButton } from '@/components/ui/icon-busy-button';
import { Checkbox } from '@/components/ui/checkbox';
import { Disclosure } from '@/components/ui/disclosure';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { StatusPath, type StatusPathStage } from '@/components/ui/status-path';
import { apiFetch } from '@/lib/api';
import type { StatusTone } from '@/lib/statusTone';
import { toast } from '@/components/ui/toast-store';

const PHONE_TARGET_CLASS = 'max-md:min-h-11';
const BRAND_CTA_CLASS = 'bg-brand text-brand-foreground shadow-btn-glow hover:bg-brand/90';
const TEXTAREA_CLASS = 'flex min-h-[88px] w-full rounded-md border border-input bg-transparent px-3 py-2 font-mono text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/50';
const DEFAULT_WINDOW_MINUTES = 3;
const WINDOW_OPTIONS = [
    { value: '2', label: '2 min' },
    { value: '3', label: '3 min' },
    { value: '5', label: '5 min' },
    { value: '10', label: '10 min' },
];

type MigrationState = 'not_started' | 'armed' | 'accepted' | 'verified' | 'failed';

interface MigrationEvent {
    at: number;
    actor: string;
    action: 'arm' | 'send' | 'accept' | 'verify' | 'fail' | 'replaced' | 'refused';
    legacyFingerprintPrefix: string | null;
    generationPrefix: string | null;
    peerAddress: string | null;
    agentVersion: string | null;
    detail: string | null;
}

interface MigrationReading {
    applicable: boolean;
    state: MigrationState;
    armedAt: number | null;
    expiresAt: number | null;
    windowSeconds: number | null;
    authorizedBy: string | null;
    attestation: string | null;
    legacyFingerprintPrefix: string | null;
    acceptedAt: number | null;
    acceptedPeer: string | null;
    acceptedAgentVersion: string | null;
    newGenerationPrefix: string | null;
    verifiedAt: number | null;
    verifiedPeer: string | null;
    verifiedAgentVersion: string | null;
    failedAt: number | null;
    failureReason: string | null;
    raceSignal: string | null;
    lateVerifiedAt: number | null;
    lateVerifiedPeer: string | null;
    lateVerifiedAgentVersion: string | null;
    canArm: boolean;
    armBlockedReason: string | null;
    events: MigrationEvent[];
}

interface MigrationStatusResponse {
    nodeId: number;
    name: string;
    type: string;
    mode: string;
    status: string;
    connectivity: 'online' | 'offline';
    credential: { state: string };
    migration: MigrationReading;
}

const FAILURE_TEXT: Record<string, string> = {
    expired: 'The allowed time ran out before this node connected. Generate a new enrollment token in Fleet → Pilot credentials, deliver it through your trusted channel, and redeploy the agent.',
    timeout: 'The node received a new credential but did not reconnect before the allowed time ended. Re-enroll this node with a fresh token delivered through your trusted channel.',
    source_changed: 'This node\'s enrollment changed while the migration was open, before the node finished reconnecting. The migration did not finish and cannot be restarted. Check whether the node was re-enrolled elsewhere, then re-enroll it with a fresh token.',
    signing_secret_changed: 'The control instance\'s signing secret changed, so the old credential is no longer valid. Re-enroll this node with a fresh token from the control instance.',
    delivery_failed: 'The new credential could not be delivered. Re-enroll this node with a fresh token from the control instance.',
};

const ACTION_LABEL: Record<MigrationEvent['action'], string> = {
    arm: 'Migration started',
    accept: 'Old credential accepted',
    send: 'New credential sent',
    verify: 'New credential confirmed on reconnect',
    fail: 'Migration failed',
    replaced: 'Enrollment changed',
    refused: 'Refused',
};

function remainingLabel(expiresAt: number | null, now: number): string {
    if (!expiresAt) return 'No time limit';
    const remaining = Math.max(0, Math.ceil((expiresAt - now) / 1000));
    return `${remaining}s left`;
}

interface PilotAssistedMigrationDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    nodeId: number | null;
    nodeName: string;
    onChanged: () => void;
    onRouteToWorkflowB: (nodeId: number) => void;
}

/**
 * Per-node risk-acceptance dialog for a legacy Pilot credential.
 *
 * The wording is deliberate. The migration can hand the new credential to
 * whoever presents the old one first; a copied credential can win, and the real
 * agent can be locked out. "Verified" is reserved for the new credential being
 * exercised on a reconnect, never for an operator assertion or a sent message.
 *
 * One Answer states what is true now; the stage row carries connectivity and
 * the credential, and attestation, fingerprints and the event table sit behind
 * the closed Evidence disclosure.
 */
export function PilotAssistedMigrationDialog({
    open,
    onOpenChange,
    nodeId,
    nodeName,
    onChanged,
    onRouteToWorkflowB,
}: PilotAssistedMigrationDialogProps) {
    const [status, setStatus] = useState<MigrationStatusResponse | null>(null);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [submitting, setSubmitting] = useState(false);
    const [attestation, setAttestation] = useState('');
    const [hostNotCompromised, setHostNotCompromised] = useState(false);
    const [recoveryPath, setRecoveryPath] = useState(false);
    const [dataDirWritable, setDataDirWritable] = useState(false);
    const [windowMinutes, setWindowMinutes] = useState(DEFAULT_WINDOW_MINUTES);
    const [now, setNow] = useState(() => Date.now());
    const loadSeq = useRef(0);
    const foregroundLoads = useRef(0);
    const observedState = status?.migration.state;
    useEffect(() => {
        if (open && observedState) onChanged();
    }, [open, observedState, onChanged]);

    const load = useCallback(async (silent = false) => {
        if (nodeId == null) return;
        const started = ++loadSeq.current;
        if (!silent) {
            foregroundLoads.current += 1;
            setLoading(true);
        }
        try {
            const res = await apiFetch(`/nodes/${nodeId}/pilot/migrate`, { localOnly: true });
            const body = await res.json().catch(() => null) as MigrationStatusResponse & { error?: string } | null;
            if (!res.ok) throw new Error(body?.error ?? 'Failed to read migration state');
            if (!body || !body.migration) throw new Error('Failed to read migration state');
            if (started === loadSeq.current) {
                setStatus(body);
                setLoadError(null);
            }
        } catch (error) {
            if (started === loadSeq.current) setLoadError((error as Error).message || 'Failed to read migration state');
        } finally {
            if (!silent) {
                foregroundLoads.current = Math.max(0, foregroundLoads.current - 1);
                if (foregroundLoads.current === 0) setLoading(false);
            }
        }
    }, [nodeId]);

    useEffect(() => {
        if (!open || nodeId == null) return;
        void load();
    }, [open, nodeId, load]);

    // Keep the countdown honest while a window is open, and re-read so a
    // server-side expiry becomes visible instead of a stale "armed".
    useEffect(() => {
        if (!open) return;
        const tick = setInterval(() => {
            setNow(Date.now());
            const state = status?.migration.state;
            if (state === 'armed' || state === 'accepted') void load(true);
        }, 3_000);
        return () => clearInterval(tick);
    }, [open, status?.migration.state, load]);

    const migration = status?.migration ?? null;
    const state = migration?.state ?? null;
    const stale = status !== null && loadError !== null;
    const credentialVerified = state === 'verified';
    const canSubmit = useMemo(
        () => hostNotCompromised && recoveryPath && dataDirWritable && attestation.trim().length >= 10 && !submitting,
        [hostNotCompromised, recoveryPath, dataDirWritable, attestation, submitting],
    );

    const arm = async () => {
        if (nodeId == null) return;
        setSubmitting(true);
        try {
            const res = await apiFetch(`/nodes/${nodeId}/pilot/migrate/arm`, {
                method: 'POST',
                localOnly: true,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    attestation: attestation.trim(),
                    hostNotCompromised: true,
                    recoveryPath: true,
                    dataDirWritable: true,
                    windowSeconds: windowMinutes * 60,
                }),
            });
            const body = await res.json().catch(() => null) as { migration?: MigrationReading; error?: string } | null;
            if (!res.ok) throw new Error(body?.error ?? 'Failed to start the migration');
            if (body?.migration) {
                setStatus((current) => current ? { ...current, migration: body.migration! } : current);
            }
            toast.success('Migration started for this node.');
        } catch (error) {
            toast.error((error as Error).message || 'Failed to start the migration');
        } finally {
            setSubmitting(false);
        }
    };

    const reenrollAction = nodeId != null && (
        <Button
            variant="outline"
            size="sm"
            className={PHONE_TARGET_CLASS}
            onClick={() => onRouteToWorkflowB(nodeId)}
        >
            Re-enroll this node
        </Button>
    );

    const retryAction = (
        <IconBusyButton
            size="sm"
            variant="outline"
            icon={RefreshCw}
            label="Retry"
            pending={loading}
            onClick={() => { void load(); }}
            className={PHONE_TARGET_CLASS}
        />
    );

    const answer = (() => {
        if (status === null) {
            if (loadError) {
                return {
                    tone: 'destructive' as StatusTone,
                    status: 'unknown',
                    title: 'Unknown',
                    line: 'Could not read migration state. Connectivity and credential status are unknown until a reading succeeds.',
                    detail: loadError,
                    action: retryAction,
                };
            }
            return {
                tone: 'neutral' as StatusTone,
                status: 'unknown',
                title: 'Unknown',
                line: 'Reading migration state. Connectivity and credential status are unknown until the server responds.',
                detail: null,
            };
        }
        switch (state) {
            case 'armed':
                return {
                    tone: 'warning' as StatusTone,
                    status: state,
                    title: 'Waiting for reconnect',
                    line: 'Waiting for this node to reconnect. The first agent that presents the old credential receives the new one; a second attempt with the old credential is refused.',
                    detail: migration?.expiresAt
                        ? `Expires ${new Date(migration.expiresAt).toLocaleTimeString()} · ${remainingLabel(migration.expiresAt, now)}`
                        : null,
                };
            case 'accepted':
                return {
                    tone: 'brand' as StatusTone,
                    status: state,
                    title: 'New credential sent',
                    line: 'The old credential was accepted and the new credential was sent. This is not finished: the node must reconnect with the new credential before the migration is confirmed.',
                    detail: migration?.acceptedPeer
                        ? `Accepted peer ${migration.acceptedPeer}${migration.acceptedAgentVersion ? ` · agent ${migration.acceptedAgentVersion}` : ''}`
                        : null,
                };
            case 'verified':
                return {
                    tone: 'success' as StatusTone,
                    status: state,
                    title: 'New credential confirmed',
                    line: 'The node reconnected with the new credential. This migration is complete and cannot be started again.',
                    detail: migration?.verifiedPeer
                        ? `Peer ${migration.verifiedPeer}${migration.verifiedAgentVersion ? ` · agent ${migration.verifiedAgentVersion}` : ''}`
                        : null,
                };
            case 'failed':
                return {
                    tone: 'destructive' as StatusTone,
                    status: state,
                    title: 'Failed',
                    line: FAILURE_TEXT[migration?.failureReason ?? ''] ?? 'This migration failed and cannot be restarted.',
                    detail: null,
                    action: reenrollAction,
                };
            case 'not_started':
            default:
                return {
                    tone: 'neutral' as StatusTone,
                    status: 'not_started',
                    title: 'Not started',
                    line: 'No migration is open for this node yet. Confirm below, then start the migration.',
                    detail: null,
                };
        }
    })();

    const connectivity = status?.connectivity ?? 'unknown';
    const stages: StatusPathStage[] = [
        {
            id: 'connectivity',
            label: 'connectivity',
            tone: connectivity === 'online' ? 'success' : 'neutral',
            word: connectivity === 'online' ? 'online' : connectivity === 'offline' ? 'offline' : 'unknown',
            status: connectivity,
        },
        status === null
            ? {
                id: 'credential',
                label: 'credential',
                tone: 'neutral',
                word: 'unknown',
                status: 'unknown',
            }
            : {
                id: 'credential',
                label: 'credential',
                tone: credentialVerified ? 'success' : 'warning',
                word: credentialVerified ? 'verified' : 'unverified',
                status: credentialVerified ? 'verified' : 'unverified',
                line: credentialVerified ? undefined : 'This confirmation does not verify who controls the host.',
            },
    ];

    const hasEvidence = Boolean(migration?.attestation)
        || Boolean(migration?.legacyFingerprintPrefix)
        || Boolean(migration?.newGenerationPrefix)
        || Boolean(migration?.lateVerifiedAt)
        || (migration?.events.length ?? 0) > 0;

    const evidence = (
        <div className="space-y-3">
            {migration?.attestation && (
                <div className="rounded-md border border-card-border bg-card/40 p-3 text-sm">
                    <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle">
                        Confirmation recorded by {migration.authorizedBy ?? 'an operator'}
                    </div>
                    <p className="mt-1 whitespace-pre-wrap break-words">{migration.attestation}</p>
                </div>
            )}
            {(migration?.legacyFingerprintPrefix || migration?.newGenerationPrefix) && (
                <p className="font-mono text-xs text-stat-subtitle break-words">
                    {migration.legacyFingerprintPrefix ? (
                        <>Old credential <span className="break-all">{migration.legacyFingerprintPrefix}…</span></>
                    ) : ''}
                    {migration.newGenerationPrefix ? (
                        <>{migration.legacyFingerprintPrefix ? ' · ' : ''}new credential <span className="break-all">{migration.newGenerationPrefix}…</span></>
                    ) : ''}
                </p>
            )}
            {migration?.lateVerifiedAt && (
                <p className="font-mono text-xs text-stat-subtitle break-words">
                    late reconnect peer {migration.lateVerifiedPeer ?? 'unknown'}
                    {migration.lateVerifiedAgentVersion ? ` · agent ${migration.lateVerifiedAgentVersion}` : ''}
                </p>
            )}
            {(migration?.events.length ?? 0) > 0 && (
                <div className="rounded-md border overflow-x-auto">
                    <table className="w-full text-xs">
                        <thead>
                            <tr className="border-b text-left text-muted-foreground">
                                <th className="p-2">Time</th>
                                <th className="p-2">Step</th>
                                <th className="p-2">Actor</th>
                                <th className="p-2">Peer / agent</th>
                                <th className="p-2">Evidence</th>
                            </tr>
                        </thead>
                        <tbody>
                            {migration!.events.map((event, index) => (
                                <tr key={`${event.at}-${event.action}-${index}`} className="border-b last:border-0">
                                    <td className="p-2 whitespace-nowrap">{new Date(event.at).toLocaleTimeString()}</td>
                                    <td className="p-2">{ACTION_LABEL[event.action]}</td>
                                    <td className="p-2">{event.actor}</td>
                                    <td className="p-2">
                                        {event.peerAddress ?? '—'}
                                        {event.agentVersion ? ` · ${event.agentVersion}` : ''}
                                    </td>
                                    <td className="p-2">
                                        {event.generationPrefix ? <span className="font-mono">{event.generationPrefix}… </span> : null}
                                        {event.legacyFingerprintPrefix ? <span className="font-mono">{event.legacyFingerprintPrefix}… </span> : null}
                                        {event.detail ?? ''}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );

    const close = () => onOpenChange(false);

    return (
        <Modal open={open} onOpenChange={onOpenChange} size="xl">
            <ModalHeader
                kicker="Fleet · Pilot credentials"
                title={(
                    <span className="flex items-center gap-2">
                        <ShieldAlert className="h-5 w-5 shrink-0" strokeWidth={1.5} aria-hidden />
                        Move this node to a new Pilot credential
                    </span>
                )}
                description={`${nodeName} Pilot credential migration.`}
            />
            <ModalBody>
                <div className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm">
                    <div className="flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-warning" strokeWidth={1.5} />
                        <div className="space-y-1">
                            <p>
                                {nodeName} is being moved off an older Pilot credential. You are accepting a risk, not removing it.
                            </p>
                            <p>The new credential goes to whichever agent presents the old credential first.</p>
                            <p>A copied credential can win, and the real agent can then be locked out.</p>
                            <p>A failed reconnect means manual recovery.</p>
                            <p>The agent data directory must be writable.</p>
                            <p>A restart with an unwritten token locks the node out.</p>
                        </div>
                    </div>
                </div>

                {stale && (
                    <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive flex flex-wrap items-center justify-between gap-2">
                        <span>{loadError}</span>
                        {retryAction}
                    </div>
                )}

                <StatusPath
                    answer={{ ...answer, marker: stale ? 'stale' : undefined, 'data-testid': 'pilot-migration-answer' }}
                    stages={stages}
                    proof={hasEvidence ? { label: 'Diagnostic proof', children: evidence } : undefined}
                    data-testid="pilot-migration-status"
                />

                {state === 'failed' && migration?.raceSignal && migration.failureReason !== 'source_changed' && (
                    <p className="text-sm text-destructive">
                        The node&apos;s enrollment changed after the new credential was accepted but before the node
                        reconnected. Check whether the node was re-enrolled elsewhere, then re-enroll it with a fresh token.
                    </p>
                )}

                {state === 'failed' && migration?.lateVerifiedAt && (
                    <p className="text-xs text-muted-foreground">
                        The new credential was confirmed on a reconnect after the allowed time ended; the migration
                        record stays failed. Peer and agent details are in Diagnostic proof.
                    </p>
                )}

                {state === 'not_started' && (
                    <div className="space-y-4">
                        <div className="flex items-center gap-1.5 text-sm font-medium">
                            <ShieldOff className="h-4 w-4 text-warning" strokeWidth={1.5} aria-hidden />
                            Confirm before starting
                        </div>
                        <label className="flex items-start gap-2 text-sm">
                            <Checkbox
                                checked={hostNotCompromised}
                                onCheckedChange={(value) => setHostNotCompromised(value === true)}
                                className="max-md:h-11 max-md:w-11"
                                aria-label="Host evidence confirmation"
                            />
                            <span>I have evidence from outside this instance that this host is not compromised.</span>
                        </label>
                        <label className="flex items-start gap-2 text-sm">
                            <Checkbox
                                checked={recoveryPath}
                                onCheckedChange={(value) => setRecoveryPath(value === true)}
                                className="max-md:h-11 max-md:w-11"
                                aria-label="Recovery path confirmation"
                            />
                            <span>I can access this host through a trusted channel and redeploy its Pilot agent with a fresh enrollment token if migration fails.</span>
                        </label>
                        <label className="flex items-start gap-2 text-sm">
                            <Checkbox
                                checked={dataDirWritable}
                                onCheckedChange={(value) => setDataDirWritable(value === true)}
                                className="max-md:h-11 max-md:w-11"
                                aria-label="Data directory writable confirmation"
                            />
                            <span>The agent data directory is writable. A restart with an unwritten token locks the node out.</span>
                        </label>
                        <div className="space-y-2">
                            <Label htmlFor="pilot-migration-attestation">What you checked</Label>
                            <textarea
                                id="pilot-migration-attestation"
                                className={TEXTAREA_CLASS}
                                value={attestation}
                                onChange={(event) => setAttestation(event.target.value)}
                                placeholder="What evidence did you check separately, and how would you recover this node?"
                            />
                        </div>
                        <Disclosure
                            label="Advanced configuration"
                            variant="row"
                            meta={windowMinutes !== DEFAULT_WINDOW_MINUTES ? `${windowMinutes} min allowed` : undefined}
                            data-testid="pilot-migration-advanced"
                            contentTestId="pilot-migration-advanced-content"
                        >
                            <div className="space-y-2">
                                <Label id="pilot-migration-window-label">Time allowed</Label>
                                <SegmentedControl
                                    value={String(windowMinutes)}
                                    options={WINDOW_OPTIONS}
                                    onChange={(value) => setWindowMinutes(Number(value))}
                                    ariaLabel="Time allowed"
                                    className="max-md:[&>button]:min-h-11"
                                />
                                <p className="text-xs text-muted-foreground">
                                    The time starts when the migration starts and ends automatically. Three minutes is the default.
                                </p>
                            </div>
                        </Disclosure>
                        {migration?.armBlockedReason && (
                            <p className="text-sm text-destructive">{migration.armBlockedReason}</p>
                        )}
                        <p className="text-xs text-muted-foreground">
                            One node at a time. There is no bulk action and no automatic path.
                        </p>
                    </div>
                )}

                {loading && (
                    <div className="flex items-center gap-2 text-sm text-muted-foreground">
                        <Loader2 className="w-4 h-4 animate-spin" /> Reading migration state…
                    </div>
                )}
            </ModalBody>
            <ModalFooter
                hint={state === 'not_started' ? 'ONE NODE AT A TIME' : undefined}
                hintAccent={state === 'not_started' ? `${windowMinutes} min allowed` : undefined}
                secondary={state === 'not_started' ? (
                    <Button variant="outline" size="sm" className={PHONE_TARGET_CLASS} onClick={close}>
                        Cancel
                    </Button>
                ) : undefined}
                primary={state === 'not_started' ? (
                    <Button
                        size="sm"
                        className={`${BRAND_CTA_CLASS} ${PHONE_TARGET_CLASS}`}
                        disabled={!canSubmit || !migration?.canArm}
                        onClick={() => { void arm(); }}
                    >
                        {submitting ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <KeyRound className="w-3.5 h-3.5 mr-1.5" strokeWidth={1.5} />}
                        Migrate credential
                    </Button>
                ) : (
                    <Button variant="outline" size="sm" className={PHONE_TARGET_CLASS} onClick={close}>
                        Close
                    </Button>
                )}
            />
        </Modal>
    );
}
