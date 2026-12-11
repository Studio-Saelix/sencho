import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { AlertTriangle, Check, RefreshCw, ShieldAlert, X } from 'lucide-react';
import { EnvironmentChecks } from '@/components/settings/EnvironmentChecks';
import { IconBusyButton } from '@/components/ui/icon-busy-button';
import { Skeleton } from '@/components/ui/skeleton';
import { StatusPath } from '@/components/ui/status-path';
import { SheetSection, SystemSheet } from '@/components/ui/system-sheet';
import { useOperatorTrust } from '@/hooks/useOperatorTrust';
import { apiFetch } from '@/lib/api';
import { cn } from '@/lib/utils';
import {
    nodeDiagnosticsBlocker,
    nodeDiagnosticsFailure,
    sanitizeDiagnosticsReport,
    sanitizeEnvironmentReport,
    type NodeDiagnosticsBlocker,
    type NodeDiagnosticsReport,
} from '@/lib/nodeDiagnostics';

const KICKER_CLASS = 'font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle';
const PHONE_TARGET_CLASS = 'max-md:min-h-11';

export interface NodeDiagnosticsSheetNode {
    id: number;
    name: string;
    type: 'local' | 'remote';
    mode?: string;
}

export interface NodeDiagnosticsSheetProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    node: NodeDiagnosticsSheetNode | null;
    /** The node's Sencho version, when Fleet already knows it. */
    version?: string | null;
    /** The node's advertised capabilities, when the metadata probe has run. */
    capabilities?: readonly string[] | null;
    /** Diagnostics is admin-only on the node, so a viewer never sends a request. */
    isAdmin: boolean;
    /** Re-reads the capability report when it is missing or unreadable. */
    onRetryCapabilities?: () => void | Promise<void>;
}

type ReadFailure = { message: string } | null;

function timestamp(value: number | null): string {
    return value === null ? 'Not recorded' : new Date(value).toLocaleString();
}

function responseFailure(response: Response, fallback: string): Promise<ReadFailure> {
    return response.json()
        .then((body) => {
            const payload = (body && typeof body === 'object' ? body : {}) as { error?: unknown; code?: unknown };
            return {
                message: nodeDiagnosticsFailure(
                    typeof payload.code === 'string' ? payload.code : null,
                    typeof payload.error === 'string' ? payload.error : null,
                    fallback,
                ),
            };
        })
        .catch(() => ({ message: fallback }));
}

function causeMessage(cause: unknown, fallback: string): string {
    if (!(cause instanceof Error)) return fallback;
    return cause.message === 'Unauthorized'
        ? 'The request was refused as unauthorized. Sign in on the hub again, then retry.'
        : cause.message;
}

function HealthValue({ health, children }: { health: 'ok' | 'warn' | 'error'; children: ReactNode }) {
    const Icon = health === 'ok' ? Check : health === 'warn' ? AlertTriangle : X;
    return (
        <span
            className={cn(
                'inline-flex items-center gap-1.5 font-mono text-xs tabular-nums',
                health === 'ok' ? 'text-success' : health === 'warn' ? 'text-warning' : 'text-destructive',
            )}
        >
            <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
            {children}
        </span>
    );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)] items-baseline gap-2">
            <span className={KICKER_CLASS}>{label}</span>
            <span className="min-w-0 break-words text-xs text-stat-value">{children}</span>
        </div>
    );
}

function DiagnosticsReportView({ report }: { report: NodeDiagnosticsReport }) {
    const dbHealth = report.database.ok ? 'ok' : 'error';
    const keyHealth = report.encryptionKey.present && report.encryptionKey.valid ? 'ok' : 'error';
    const dockerHealth = report.docker.reachable ? 'ok' : 'warn';
    const adminHealth = report.auth.adminCount > 0 ? 'ok' : 'warn';
    return (
        <div className="space-y-2" data-testid="node-diagnostics-report">
            <Fact label="Version">
                <span className="font-mono">{report.version ?? 'unknown'}</span>
            </Fact>
            <Fact label="Database">
                <HealthValue health={dbHealth}>{report.database.ok ? 'Healthy' : 'Problem detected'}</HealthValue>
                {!report.database.ok && (
                    <span className="mt-0.5 block font-mono text-[11px] text-stat-subtitle">
                        Integrity: {report.database.integrity}
                    </span>
                )}
            </Fact>
            <Fact label="Encryption key">
                <HealthValue health={keyHealth}>
                    {!report.encryptionKey.present ? 'Missing' : report.encryptionKey.valid ? 'Present' : 'Invalid'}
                </HealthValue>
            </Fact>
            <Fact label="Docker">
                <HealthValue health={dockerHealth}>{report.docker.reachable ? 'Reachable' : 'Unreachable'}</HealthValue>
                {!report.docker.reachable && (
                    <span className="mt-0.5 block font-mono text-[11px] text-stat-subtitle">
                        {report.docker.error ?? 'Sencho reconnects on its own once Docker is back.'}
                    </span>
                )}
            </Fact>
            <Fact label="Administrators">
                <HealthValue health={adminHealth}>
                    {report.auth.adminCount} of {report.auth.userCount} users
                </HealthValue>
            </Fact>
            <Fact label="Two-factor enrolled">
                <span className="font-mono tabular-nums">{report.auth.mfaEnrolledCount} user(s)</span>
            </Fact>
            <Fact label="SSO providers">
                {report.auth.ssoProviders.length > 0
                    ? report.auth.ssoProviders.map(provider => `${provider.provider} (${provider.enabled ? 'on' : 'off'})`).join(', ')
                    : 'None configured'}
            </Fact>
            <p className="pt-1 text-[11px] leading-relaxed text-stat-subtitle">
                This report is read-only and secret-free. The node answers both reads under the same delegated operator session.
            </p>
        </div>
    );
}

function BlockerAnswer({
    blocker,
    nodeName,
    onRetryCapabilities,
}: {
    blocker: NodeDiagnosticsBlocker;
    nodeName: string;
    onRetryCapabilities?: () => void | Promise<void>;
}) {
    return (
        <StatusPath
            stages={[]}
            answer={{
                tone: blocker.kind === 'trust' ? 'warning' : 'destructive',
                status: blocker.kind === 'trust' ? blocker.state : blocker.kind,
                icon: blocker.kind === 'not_admin' ? ShieldAlert : AlertTriangle,
                title: blocker.title,
                line: blocker.line,
                detail: `Node: ${nodeName}. No diagnostics request was sent to it.`,
                action: blocker.retry && onRetryCapabilities ? (
                    <IconBusyButton
                        size="sm"
                        variant="outline"
                        icon={RefreshCw}
                        label="Read capabilities again"
                        pending={false}
                        onClick={() => { void onRetryCapabilities(); }}
                        className={PHONE_TARGET_CLASS}
                    />
                ) : undefined,
            }}
        />
    );
}

function LoadingSection({ label }: { label: string }) {
    return (
        <div className="space-y-2" data-testid="node-diagnostics-loading" aria-busy="true">
            <span className={KICKER_CLASS}>{label}</span>
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-4/5" />
        </div>
    );
}

function FailedSection({ cause, onRetry }: { cause: string; onRetry: () => void }) {
    return (
        <StatusPath
            stages={[]}
            answer={{
                tone: 'destructive',
                status: 'load_failed',
                icon: AlertTriangle,
                title: 'Could not read this report',
                line: cause,
                action: (
                    <IconBusyButton
                        size="sm"
                        variant="outline"
                        icon={RefreshCw}
                        label="Retry"
                        pending={false}
                        onClick={onRetry}
                        className={PHONE_TARGET_CLASS}
                    />
                ),
            }}
        />
    );
}

/**
 * Read-only diagnostics for one remote node.
 *
 * The panel reads the node's advisory trust state and advertised capabilities
 * first, and only sends the node-targeted diagnostics reads when the node is
 * pinned, bound, admin-ready and advertises operator-assertion-v1. The hub's
 * own diagnostics stays in Settings > Recovery, still local-only.
 */
export function NodeDiagnosticsSheet({
    open,
    onOpenChange,
    node,
    version,
    capabilities,
    isAdmin,
    onRetryCapabilities,
}: NodeDiagnosticsSheetProps) {
    const isRemote = node?.type === 'remote';
    const nodeId = node?.id ?? null;
    const capabilityBlocker = node
        ? nodeDiagnosticsBlocker({ isAdmin, version, capabilities, mode: node.mode, identity: null })
        : null;
    const shouldReadIdentity = Boolean(open && isRemote && isAdmin && capabilityBlocker === null);
    const trust = useOperatorTrust({
        nodeId: node?.id ?? null,
        enabled: shouldReadIdentity,
        readPinBlock: false,
    });

    const [report, setReport] = useState<NodeDiagnosticsReport | null>(null);
    const [environment, setEnvironment] = useState<ReturnType<typeof sanitizeEnvironmentReport> | null>(null);
    const [reportLoading, setReportLoading] = useState(false);
    const [environmentLoading, setEnvironmentLoading] = useState(false);
    const [reportError, setReportError] = useState<string | null>(null);
    const [environmentError, setEnvironmentError] = useState<string | null>(null);

    const reset = useCallback(() => {
        setReport(null);
        setEnvironment(null);
        setReportLoading(false);
        setEnvironmentLoading(false);
        setReportError(null);
        setEnvironmentError(null);
    }, []);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- a new node must not inherit the previous report
        reset();
    }, [nodeId, open, reset]);

    const loadReport = useCallback(async () => {
        if (nodeId === null || !isRemote) return;
        setReportLoading(true);
        setReportError(null);
        try {
            const response = await apiFetch('/diagnostics', { nodeId });
            if (!response.ok) {
                const failure = await responseFailure(response, 'The node diagnostics report could not be read.');
                setReport(null);
                setReportError(failure?.message ?? 'The node diagnostics report could not be read.');
                return;
            }
            setReport(sanitizeDiagnosticsReport(await response.json()));
        } catch (cause) {
            setReport(null);
            setReportError(causeMessage(cause, 'The node diagnostics report could not be read.'));
        } finally {
            setReportLoading(false);
        }
    }, [nodeId, isRemote]);

    const loadEnvironment = useCallback(async () => {
        if (nodeId === null || !isRemote) return;
        setEnvironmentLoading(true);
        setEnvironmentError(null);
        try {
            const response = await apiFetch('/diagnostics/environment', { nodeId });
            if (!response.ok) {
                const failure = await responseFailure(response, 'The node environment report could not be read.');
                setEnvironment(null);
                setEnvironmentError(failure?.message ?? 'The node environment report could not be read.');
                return;
            }
            setEnvironment(sanitizeEnvironmentReport(await response.json()));
        } catch (cause) {
            setEnvironment(null);
            setEnvironmentError(causeMessage(cause, 'The node environment report could not be read.'));
        } finally {
            setEnvironmentLoading(false);
        }
    }, [nodeId, isRemote]);

    const blocker = node
        ? nodeDiagnosticsBlocker({ isAdmin, version, capabilities, mode: node.mode, identity: trust.identity })
        : null;
    const ready = Boolean(open && isRemote && isAdmin && blocker === null && trust.identity !== null);

    useEffect(() => {
        if (!open || !ready || nodeId === null) return;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- the loaders set their own loading state before awaiting
        void loadReport();
        void loadEnvironment();
    }, [open, ready, nodeId, loadReport, loadEnvironment]);

    if (!node) return null;

    const meta = `${node.type === 'remote' ? 'remote' : 'local'} · ${node.mode === 'pilot_agent' ? 'pilot agent' : 'proxy'} · read-only`;
    const asOf = trust.identity
        ? `As of the last connect · ${timestamp(trust.identity.reportedAt)}`
        : 'As of the last connect · not read yet';

    return (
        <SystemSheet
            open={open}
            onOpenChange={onOpenChange}
            crumb={['Fleet', 'Node', node.name]}
            name="Node diagnostics"
            meta={meta}
            footerContext={asOf}
            size="lg"
        >
            <div className="space-y-6" data-testid="node-diagnostics-sheet">
                {blocker && (
                    <SheetSection title="Diagnostics availability">
                        <BlockerAnswer blocker={blocker} nodeName={node.name} onRetryCapabilities={onRetryCapabilities} />
                    </SheetSection>
                )}

                {!blocker && trust.loading && (
                    <SheetSection title="Diagnostics availability">
                        <StatusPath
                            stages={[]}
                            answer={{
                                tone: 'neutral',
                                status: 'loading',
                                icon: RefreshCw,
                                title: 'Reading node administration state',
                                line: 'Waiting for the hub to read this node identity and capability report. This is not an offline or unpinned state.',
                            }}
                        />
                    </SheetSection>
                )}

                {!blocker && !trust.loading && trust.error && (
                    <SheetSection title="Diagnostics availability">
                        <FailedSection cause={trust.error} onRetry={() => { void trust.reload(); }} />
                    </SheetSection>
                )}

                {!blocker && trust.identity && (
                    <>
                        <SheetSection title="Node report">
                            {reportLoading && !report ? (
                                <LoadingSection label="Reading diagnostics" />
                            ) : reportError ? (
                                <FailedSection cause={reportError} onRetry={() => { void loadReport(); }} />
                            ) : report ? (
                                <DiagnosticsReportView report={report} />
                            ) : (
                                <Skeleton className="h-24 w-full" />
                            )}
                        </SheetSection>

                        <SheetSection title="Environment">
                            {environmentLoading && !environment ? (
                                <LoadingSection label="Reading environment checks" />
                            ) : environmentError ? (
                                <FailedSection cause={environmentError} onRetry={() => { void loadEnvironment(); }} />
                            ) : environment ? (
                                <EnvironmentChecks
                                    report={environment}
                                    isLoading={environmentLoading}
                                    onRerun={() => { void loadEnvironment(); }}
                                />
                            ) : (
                                <Skeleton className="h-24 w-full" />
                            )}
                        </SheetSection>
                    </>
                )}

                {!blocker && !trust.identity && !trust.loading && !trust.error && shouldReadIdentity && (
                    <SheetSection title="Diagnostics availability">
                        <Skeleton className="h-16 w-full" />
                    </SheetSection>
                )}

                <p className="px-1 text-[11px] leading-relaxed text-stat-subtitle" data-testid="node-diagnostics-advisory">
                    Read-only. The node enforces the Admin role and the operator assertion; this panel never grants authority.
                    The hub&apos;s own diagnostics stays in Settings &gt; Recovery and is not redirected here.
                </p>
            </div>
        </SystemSheet>
    );
}
