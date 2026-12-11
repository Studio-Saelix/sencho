import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock3, Loader2, Radio, ShieldAlert, ShieldOff } from 'lucide-react';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { apiFetch } from '@/lib/api';
import { toast } from '@/components/ui/toast-store';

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

const STATE_LABEL: Record<MigrationState, string> = {
    not_started: 'Not started',
    armed: 'Waiting for reconnect',
    accepted: 'New credential sent',
    verified: 'New credential confirmed',
    failed: 'Failed',
};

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
    const [windowMinutes, setWindowMinutes] = useState(3);
    const [now, setNow] = useState(() => Date.now());
    const loadSeq = useRef(0);
    const observedState = status?.migration.state;
    useEffect(() => {
        if (open && observedState) onChanged();
    }, [open, observedState, onChanged]);

    const load = useCallback(async (silent = false) => {
        if (nodeId == null) return;
        const started = ++loadSeq.current;
        if (!silent) setLoading(true);
        setLoadError(null);
        try {
            const res = await apiFetch(`/nodes/${nodeId}/pilot/migrate`, { localOnly: true });
            const body = await res.json().catch(() => null) as MigrationStatusResponse & { error?: string } | null;
            if (!res.ok) throw new Error(body?.error ?? 'Failed to read migration state');
            if (started === loadSeq.current) setStatus(body);
        } catch (error) {
            if (started === loadSeq.current) setLoadError((error as Error).message || 'Failed to read migration state');
        } finally {
            if (!silent && started === loadSeq.current) setLoading(false);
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

    const state = status?.migration.state ?? 'not_started';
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

    const credentialVerified = state === 'verified';

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        <ShieldAlert className="w-5 h-5" strokeWidth={1.5} />
                        Move this node to a new Pilot credential
                    </DialogTitle>
                    <DialogDescription>
                        {nodeName} is being moved off an older Pilot credential. You are accepting a risk, not removing it.
                    </DialogDescription>
                </DialogHeader>

                <div className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm">
                    <div className="flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-warning" strokeWidth={1.5} />
                        <div className="space-y-1">
                            <p>The new credential goes to whichever agent presents the old credential first.</p>
                            <p>A copied credential can win, and the real agent can then be locked out.</p>
                            <p>A failed reconnect means manual recovery.</p>
                            <p>The agent data directory must be writable.</p>
                            <p>A restart with an unwritten token locks the node out.</p>
                        </div>
                    </div>
                </div>

                {loadError && (
                    <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
                        {loadError}
                    </div>
                )}

                <div className="grid gap-3 sm:grid-cols-3">
                    <div className="rounded-lg border p-3">
                        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                            <Radio className="w-3.5 h-3.5" strokeWidth={1.5} /> Connectivity
                        </div>
                        <div className="mt-1 text-sm font-medium">
                            {status?.connectivity === 'online' ? 'Online' : 'Offline'}
                        </div>
                    </div>
                    <div className="rounded-lg border p-3">
                        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                            <Clock3 className="w-3.5 h-3.5" strokeWidth={1.5} /> Migration
                        </div>
                        <div className="mt-1 text-sm font-medium">{STATE_LABEL[state]}</div>
                        {state === 'armed' && status?.migration.expiresAt && (
                            <div className="text-xs text-muted-foreground">
                                Expires {new Date(status.migration.expiresAt).toLocaleTimeString()} · {remainingLabel(status.migration.expiresAt, now)}
                            </div>
                        )}
                    </div>
                    <div className="rounded-lg border p-3">
                        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                            {credentialVerified
                                ? <CheckCircle2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                                : <ShieldOff className="w-3.5 h-3.5" strokeWidth={1.5} />}
                            Credential
                        </div>
                        <div className="mt-1 text-sm font-medium">
                            {credentialVerified ? 'New credential confirmed' : 'Not confirmed'}
                        </div>
                        <div className="text-xs text-muted-foreground">
                            {credentialVerified
                                ? 'The new credential was used on a reconnect.'
                                : 'This confirmation does not verify who controls the host.'}
                        </div>
                    </div>
                </div>

                {status?.migration.attestation && (
                    <div className="rounded-lg border p-3 text-sm">
                        <div className="text-xs text-muted-foreground">Confirmation recorded by {status.migration.authorizedBy ?? 'an operator'}</div>
                        <p className="mt-1 whitespace-pre-wrap break-words">{status.migration.attestation}</p>
                    </div>
                )}

                {state === 'not_started' && (
                    <div className="rounded-lg border p-4 space-y-3">
                        <p className="text-sm font-medium">Confirm before starting</p>
                        <label className="flex items-start gap-2 text-sm">
                            <Checkbox
                                checked={hostNotCompromised}
                                onCheckedChange={(value) => setHostNotCompromised(value === true)}
                                aria-label="Host evidence confirmation"
                            />
                            <span>I have evidence from outside this instance that this host is not compromised.</span>
                        </label>
                        <label className="flex items-start gap-2 text-sm">
                            <Checkbox
                                checked={recoveryPath}
                                onCheckedChange={(value) => setRecoveryPath(value === true)}
                                aria-label="Recovery path confirmation"
                            />
                            <span>I can access this host through a trusted channel and redeploy its Pilot agent with a fresh enrollment token if migration fails.</span>
                        </label>
                        <label className="flex items-start gap-2 text-sm">
                            <Checkbox
                                checked={dataDirWritable}
                                onCheckedChange={(value) => setDataDirWritable(value === true)}
                                aria-label="Data directory writable confirmation"
                            />
                            <span>The agent data directory is writable. A restart with an unwritten token locks the node out.</span>
                        </label>
                        <div className="space-y-1">
                            <label htmlFor="pilot-migration-attestation" className="text-sm font-medium">
                                What you checked
                            </label>
                            <textarea
                                id="pilot-migration-attestation"
                                className="w-full min-h-20 rounded-md border border-input bg-transparent px-3 py-2 text-sm"
                                value={attestation}
                                onChange={(event) => setAttestation(event.target.value)}
                                placeholder="What evidence did you check separately, and how would you recover this node?"
                            />
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <label htmlFor="pilot-migration-window" className="text-sm">Time allowed</label>
                            <select
                                id="pilot-migration-window"
                                className="h-9 rounded-md border border-input bg-transparent px-2 text-sm"
                                value={windowMinutes}
                                onChange={(event) => setWindowMinutes(Number(event.target.value))}
                            >
                                <option value={2}>2 minutes</option>
                                <option value={3}>3 minutes</option>
                                <option value={5}>5 minutes</option>
                                <option value={10}>10 minutes (maximum)</option>
                            </select>
                            <span className="text-xs text-muted-foreground">
                                One node at a time. There is no bulk action and no automatic path.
                            </span>
                        </div>
                        {status?.migration.armBlockedReason && (
                            <p className="text-sm text-destructive">{status.migration.armBlockedReason}</p>
                        )}
                        <div className="flex justify-end">
                            <Button
                                size="sm"
                                disabled={!canSubmit || !status?.migration.canArm}
                                onClick={() => { void arm(); }}
                            >
                                {submitting ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : null}
                                Start migration
                            </Button>
                        </div>
                    </div>
                )}

                {state === 'armed' && (
                    <div className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm">
                        Waiting for this node to reconnect. The first agent that presents the old credential receives the new
                        one; a second attempt with the old credential is refused.
                    </div>
                )}

                {state === 'accepted' && (
                    <div className="rounded-lg border p-3 text-sm">
                        The old credential was accepted and the new credential was sent. This is not finished: the node must
                        reconnect with the new credential before the migration is confirmed.
                    </div>
                )}

                {state === 'verified' && (
                    <div className="rounded-lg border border-success/40 bg-success/5 p-3 text-sm">
                        The node reconnected with the new credential. This migration is complete and cannot be started again.
                    </div>
                )}

                {state === 'failed' && (
                    <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 space-y-2 text-sm">
                        <Badge variant="destructive" size="compact">Failed</Badge>
                        <p>{FAILURE_TEXT[status?.migration.failureReason ?? ''] ?? 'This migration failed and cannot be restarted.'}</p>
                        {status?.migration.raceSignal && status.migration.failureReason !== 'source_changed' && (
                            <p className="text-destructive">
                                The node&apos;s enrollment changed after the new credential was accepted but before the node
                                reconnected. Check whether the node was re-enrolled elsewhere, then re-enroll it with a fresh token.
                            </p>
                        )}
                        {status?.migration.lateVerifiedAt && (
                            <p className="text-xs text-muted-foreground">
                                The new credential was confirmed on a reconnect after the allowed time ended; the migration
                                record stays failed. Peer and agent details are in Diagnostic proof.
                            </p>
                        )}
                        <Button variant="outline" size="sm" onClick={() => nodeId != null && onRouteToWorkflowB(nodeId)}>
                            Re-enroll this node
                        </Button>
                    </div>
                )}

                {loading && (
                    <div className="flex items-center gap-2 text-sm text-muted-foreground">
                        <Loader2 className="w-4 h-4 animate-spin" /> Reading migration state…
                    </div>
                )}

                {status && (status.migration.events.length > 0 || status.migration.lateVerifiedAt || status.migration.legacyFingerprintPrefix) && (
                    <details className="min-w-0 rounded-md border px-3 py-2 text-xs text-muted-foreground">
                        <summary className="cursor-pointer select-none max-md:min-h-11">Diagnostic proof</summary>
                        {status.migration.legacyFingerprintPrefix && (
                            <p className="mt-2 font-mono break-words">
                                Old credential <span className="break-all">{status.migration.legacyFingerprintPrefix}…</span>
                                {status.migration.newGenerationPrefix ? (
                                    <> · new credential <span className="break-all">{status.migration.newGenerationPrefix}…</span></>
                                ) : null}
                            </p>
                        )}
                        {status.migration.lateVerifiedAt && (
                            <p className="mt-2 font-mono break-all">
                                late reconnect peer {status.migration.lateVerifiedPeer ?? 'unknown'}
                                {status.migration.lateVerifiedAgentVersion ? ` · agent ${status.migration.lateVerifiedAgentVersion}` : ''}
                            </p>
                        )}
                        {status.migration.events.length > 0 && (
                            <div className="mt-2 min-w-0 overflow-x-auto">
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
                                        {status.migration.events.map((event, index) => (
                                            <tr key={`${event.at}-${event.action}-${index}`} className="border-b last:border-0">
                                                <td className="p-2 whitespace-nowrap">{new Date(event.at).toLocaleTimeString()}</td>
                                                <td className="p-2">{ACTION_LABEL[event.action]}</td>
                                                <td className="p-2">{event.actor}</td>
                                                <td className="p-2">
                                                    {event.peerAddress ?? '—'}
                                                    {event.agentVersion ? ` · ${event.agentVersion}` : ''}
                                                </td>
                                                <td className="p-2 font-mono break-all">
                                                    {event.generationPrefix ? <span>{event.generationPrefix}… </span> : null}
                                                    {event.legacyFingerprintPrefix ? <span>{event.legacyFingerprintPrefix}… </span> : null}
                                                    {event.detail ?? ''}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </details>
                )}

                <DialogFooter>
                    <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>Close</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
