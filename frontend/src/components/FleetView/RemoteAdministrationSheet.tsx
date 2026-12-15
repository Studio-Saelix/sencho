import { useEffect, useMemo, useRef, useState, type Ref } from 'react';
import {
    ArrowUpCircle,
    Check,
    Copy,
    Loader2,
    RefreshCw,
    ShieldAlert,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { BusyButton } from '@/components/ui/busy-button';
import { Button } from '@/components/ui/button';
import { IconBusyButton } from '@/components/ui/icon-busy-button';
import { Skeleton } from '@/components/ui/skeleton';
import { StatusPath } from '@/components/ui/status-path';
import { SheetSection, SystemSheet } from '@/components/ui/system-sheet';
import { toast } from '@/components/ui/toast-store';
import { useOperatorTrust } from '@/hooks/useOperatorTrust';
import { useRetiredKeyStates } from '@/hooks/useRetiredKeyStates';
import { apiFetch } from '@/lib/api';
import { copyToClipboard } from '@/lib/clipboard';
import {
    MIN_OPERATOR_ADMIN_VERSION,
    operatorPinEnvironmentLines,
    operatorPinIsCopyable,
    operatorTrustAnswer,
    operatorTrustAsOf,
    resolveOperatorTrustState,
    type OperatorIdentityView,
    type OperatorPinView,
    type OperatorTrustStateId,
} from '@/lib/operatorTrust';
import {
    RETIREMENT_STATE_BADGE,
    RETIREMENT_STATE_LABEL,
    retirementStateLine,
    stillAcceptedCount,
    updateClosesGap,
    type RetiredKeyOnNode,
} from '@/lib/operatorKeyRetirement';
import { cn } from '@/lib/utils';

const KICKER_CLASS = 'font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle';
const ID_CLASS = 'break-all font-mono text-xs text-stat-value';
const PHONE_TARGET_CLASS = 'max-md:min-h-11';

export interface RemoteAdministrationNode {
    id: number;
    name: string;
    type: 'local' | 'remote';
    mode?: string;
}

export interface RemoteAdministrationSheetProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    node: RemoteAdministrationNode | null;
    /** Matches the node:manage guard on both read and refresh routes. */
    canManage: boolean;
    /** The node's Sencho version, when Fleet already knows it. */
    version?: string | null;
    /** The node's advertised capabilities, when the metadata probe has run. */
    capabilities?: readonly string[] | null;
    /** Read the capability report again, for a proxy whose report is missing. */
    onRefreshCapabilities?: () => void;
    /** When the Fleet chip asked for the pin step, focus it once the state is known. */
    focusPinOnOpen?: boolean;
    /**
     * Start the existing fleet update for this node (it opens the update
     * confirmation). Passed only when the node is behind the latest release.
     */
    onUpdateNode?: () => void;
}

interface IdentityResult {
    tone: 'success' | 'error';
    message: string;
    installationId?: string | null;
}

function timestamp(value: number | null): string {
    return value === null ? 'Not recorded' : new Date(value).toLocaleString();
}

function IdentityEvidence({ identity }: { identity: OperatorIdentityView }) {
    const rows: Array<[string, string, boolean]> = [
        ['Installation identity', identity.bound ?? 'Not bound', true],
        ['Bound at', timestamp(identity.boundAt), false],
        ['Pending identity', identity.pending ?? 'None', true],
        ['Pending since', timestamp(identity.pendingAt), false],
        ['Reported key ids', identity.reportedKeyIds.length > 0 ? identity.reportedKeyIds.join(', ') : 'None', true],
        ['Reported at', timestamp(identity.reportedAt), false],
        ['Active key id', identity.activeKid, true],
        ['Active fingerprint', identity.activeFingerprint, true],
        ['Retired key ids', identity.retiredKids.length > 0 ? identity.retiredKids.join(', ') : 'None', true],
    ];
    return (
        <dl className="grid gap-1.5" data-testid="operator-trust-evidence">
            {rows.map(([label, value, mono]) => (
                <div key={label} className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-2">
                    <dt className={KICKER_CLASS}>{label}</dt>
                    <dd className={mono ? ID_CLASS : 'text-xs text-stat-value'}>{value}</dd>
                </div>
            ))}
        </dl>
    );
}

function KeyFacts({ identity }: { identity: OperatorIdentityView }) {
    return (
        <dl className="space-y-2" data-testid="operator-key-facts">
            <div>
                <dt className={KICKER_CLASS}>Active key id</dt>
                <dd className={ID_CLASS} data-testid="operator-active-kid">{identity.activeKid}</dd>
            </div>
            <div>
                <dt className={KICKER_CLASS}>Active fingerprint</dt>
                <dd className={ID_CLASS} data-testid="operator-active-fingerprint">{identity.activeFingerprint}</dd>
            </div>
        </dl>
    );
}

function CopyButton({ text, label, testId }: { text: string; label: string; testId: string }) {
    const [copied, setCopied] = useState(false);
    const copy = async () => {
        try {
            await copyToClipboard(text);
            setCopied(true);
            toast.success(`${label} copied`);
            window.setTimeout(() => setCopied(false), 1500);
        } catch {
            toast.error('Could not copy automatically. Select the values and copy them manually.');
        }
    };
    return (
        <Button
            type="button"
            size="sm"
            variant="outline"
            className={cn('gap-1.5', PHONE_TARGET_CLASS)}
            onClick={() => void copy()}
            data-testid={testId}
        >
            {copied
                ? <Check className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden />
                : <Copy className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden />}
            {copied ? 'Copied' : label}
        </Button>
    );
}

function PinBlock({ pin }: { pin: OperatorPinView }) {
    const environmentLines = useMemo(
        () => (pin.environment ? operatorPinEnvironmentLines(pin.environment) : ''),
        [pin.environment],
    );
    const yaml = useMemo(() => (pin.yamlLines ? pin.yamlLines.join('\n') : ''), [pin.yamlLines]);

    if (!operatorPinIsCopyable(pin)) {
        return (
            <div
                role="note"
                data-testid="operator-pin-informational"
                className="space-y-3 rounded-md border border-warning/40 bg-warning/[0.06] p-3"
            >
                <p className="font-mono text-[11px] leading-relaxed text-warning">
                    {pin.warning ?? 'This response was served over plain HTTP. Read the pin on the hub host before installing it.'}
                </p>
                <div>
                    <span className={KICKER_CLASS}>Authority</span>
                    <p className="font-mono text-xs text-stat-value" data-testid="operator-pin-authority">
                        {pin.authority ?? 'hub_host_cli_or_file'}
                    </p>
                </div>
                <div>
                    <span className={KICKER_CLASS}>Read the pin on the hub host</span>
                    <pre className="mt-1 overflow-x-auto rounded-md border border-card-border bg-card px-3 py-2 font-mono text-[11px] text-stat-value" data-testid="operator-pin-cli">
                        docker compose exec sencho node dist/cli/operatorKey.js show
                    </pre>
                </div>
                <p className="text-xs leading-relaxed text-stat-subtitle">
                    This response carries no copyable environment values or YAML. Use the hub host or a verified TLS
                    session; a page served over plain HTTP is not a trust anchor and a comparison against it proves nothing.
                </p>
            </div>
        );
    }

    return (
        <div className="space-y-4" data-testid="operator-pin-block">
            <p className="text-xs leading-relaxed text-stat-value">
                Add these four lines to the environment of the existing <code className="font-mono">sencho-agent</code> service.
                Keep <code className="font-mono">SENCHO_ENROLL_TOKEN</code> and the existing <code className="font-mono">pilot.jwt</code> volume
                unchanged. Then recreate the container with <code className="font-mono">docker compose up -d</code>.
            </p>
            <div className="rounded-md border border-card-border bg-card">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-card-border px-3 py-2">
                    <span className={KICKER_CLASS}>Environment lines</span>
                    <CopyButton
                        text={environmentLines}
                        label="Copy environment lines"
                        testId="copy-operator-pin-environment"
                    />
                </div>
                <pre className="overflow-x-auto px-3 py-2 font-mono text-[11px] leading-relaxed text-stat-value" data-testid="operator-pin-environment">
                    {environmentLines}
                </pre>
            </div>
            <div className="rounded-md border border-card-border bg-card">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-card-border px-3 py-2">
                    <span className={KICKER_CLASS}>Compose YAML</span>
                    <CopyButton text={yaml} label="Copy YAML" testId="copy-operator-pin-yaml" />
                </div>
                <pre className="overflow-x-auto px-3 py-2 font-mono text-[11px] leading-relaxed text-stat-value" data-testid="operator-pin-yaml">
                    {yaml}
                </pre>
            </div>
            <div>
                <span className={KICKER_CLASS}>Compare with the agent log</span>
                <p className="mt-1 break-all font-mono text-xs text-stat-value" data-testid="operator-pin-fingerprint">{pin.fingerprint}</p>
                <p className="mt-1 text-xs leading-relaxed text-stat-subtitle">
                    After the recreate, read the agent log line that starts with <code className="font-mono">Hub operator key pinned</code> and
                    compare its fingerprint with this value. They must match exactly.
                </p>
            </div>
            <div className="flex flex-wrap gap-2">
                <Badge variant="outline" className="font-mono text-[10px]">instance {pin.instanceId}</Badge>
                <Badge variant="outline" className="font-mono text-[10px]">kid {pin.kid}</Badge>
            </div>
            {pin.warning && (
                <p className="text-xs text-warning" data-testid="operator-pin-warning">{pin.warning}</p>
            )}
        </div>
    );
}

function PinResolution({
    identity,
    pin,
    loading,
    error,
    onRetry,
    onVerify,
    verifying,
    state,
    sectionRef,
}: {
    identity: OperatorIdentityView;
    pin: OperatorPinView | null;
    loading: boolean;
    error: string | null;
    onRetry: () => void;
    onVerify: () => void;
    verifying: boolean;
    state: OperatorTrustStateId;
    sectionRef?: Ref<HTMLDivElement>;
}) {
    return (
        <SheetSection title={state === 'retired' ? 'Re-pin the node' : 'Resolve on the node'}>
            <div ref={sectionRef} tabIndex={-1} className="space-y-4 outline-none" data-testid="operator-pin-step">
                <p className="text-xs leading-relaxed text-stat-subtitle" data-testid="operator-pin-guidance">
                    {state === 'retired'
                        ? 'The node pins only a key this hub has retired. It must be re-pinned with the active key below before delegated administration can verify.'
                        : 'The active hub key is the value the node needs. The tunnel credential is separate, so no re-enrollment is needed for a pin change.'}
                </p>
                <KeyFacts identity={identity} />
                {loading && (
                    <div className="space-y-2" data-testid="operator-pin-loading" aria-busy="true">
                        <Skeleton className="h-4 w-40" />
                        <Skeleton className="h-24 w-full" />
                    </div>
                )}
                {!loading && error && (
                    <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/[0.06] px-3 py-3" data-testid="operator-pin-error">
                        <p className="text-xs text-destructive" role="alert">{error}</p>
                        <IconBusyButton
                            size="sm"
                            variant="outline"
                            icon={RefreshCw}
                            label="Retry pin block"
                            pending={loading}
                            onClick={onRetry}
                            className={PHONE_TARGET_CLASS}
                        />
                    </div>
                )}
                {!loading && !error && pin && <PinBlock pin={pin} />}
                <div className="space-y-2 rounded-md border border-card-border bg-card px-3 py-3" data-testid="operator-pin-verify">
                    <p className="text-xs leading-relaxed text-stat-subtitle">
                        The state changes only when the agent reconnects and reports the key. A check before that reconnect
                        cannot show it as pinned, so a failed check here is not a failed install.
                    </p>
                    <IconBusyButton
                        size="sm"
                        variant="outline"
                        icon={RefreshCw}
                        label="Verify pin"
                        pending={verifying}
                        onClick={onVerify}
                        className={PHONE_TARGET_CLASS}
                    />
                </div>
            </div>
        </SheetSection>
    );
}

/**
 * The remediation for a proxy node. The hub cannot install a pin on a proxy,
 * and the node has no operator trust settings surface: a local administrator
 * posts the key through the node's own API, then the capability report proves it.
 */
function ProxyResolution({
    identity,
    state,
}: {
    identity: OperatorIdentityView;
    state: OperatorTrustStateId;
}) {
    return (
        <SheetSection title="Pin the hub key on the node">
            <div className="space-y-3" data-testid="operator-pin-proxy">
                <p className="text-xs leading-relaxed text-stat-value">
                    {state === 'unknown'
                        ? 'The hub has not read this proxy node capability report, so it cannot tell whether the hub key is pinned. If it is already pinned, read the capabilities again; otherwise a local administrator on the node posts the active hub key through the node API.'
                        : 'This proxy node does not advertise delegated administration. A local administrator on the node posts the active hub key through the node API, then the capability report proves the pin.'}
                </p>
                <KeyFacts identity={identity} />
                <div>
                    <span className={KICKER_CLASS}>On the proxy node, signed in as a local administrator</span>
                    <pre className="mt-1 overflow-x-auto rounded-md border border-card-border bg-card px-3 py-2 font-mono text-[11px] leading-relaxed text-stat-value" data-testid="operator-pin-proxy-cli">
{`curl -X POST https://<node>/api/operator-trust/trusted-hubs \\
  -H "Cookie: sencho_token=$NODE_SESSION" \\
  -H "Content-Type: application/json" \\
  -d '{
    "kid": "${identity.activeKid}",
    "hubInstanceId": "<hub instance id>",
    "publicKeyPem": "<hub public key>",
    "fingerprint": "${identity.activeFingerprint}"
  }'`}
                    </pre>
                </div>
                <p className="text-xs leading-relaxed text-stat-subtitle">
                    Read the hub key and instance id from <code className="font-mono">GET /api/operator-trust/hub-key</code> on
                    the hub, then read the node pins back with <code className="font-mono">GET /api/operator-trust/trusted-hubs</code>.
                    The fingerprint and instance id must match. The hub cannot install a pin on a proxy remotely, and this panel
                    does not try to.
                </p>
            </div>
        </SheetSection>
    );
}

function BindIdentity({
    pending,
    onSubmit,
}: {
    pending: boolean;
    onSubmit: () => void;
}) {
    return (
        <SheetSection title="Bind the installation identity">
            <div className="space-y-3">
                <p className="text-xs leading-relaxed text-stat-subtitle">
                    The hub reads this node&apos;s installation identity once and records it. That identity is the audience
                    for every delegated action on this node, so nothing is minted without it.
                </p>
                <BusyButton
                    pending={pending}
                    busyLabel="Binding…"
                    onClick={onSubmit}
                    className={PHONE_TARGET_CLASS}
                >
                    Bind installation identity
                </BusyButton>
            </div>
        </SheetSection>
    );
}

function ConfirmPending({
    identity,
    pending,
    onSubmit,
}: {
    identity: OperatorIdentityView;
    pending: boolean;
    onSubmit: () => void;
}) {
    return (
        <SheetSection title="Confirm the recorded identity">
            <div className="space-y-3">
                <p className="text-xs leading-relaxed text-stat-subtitle">
                    The node presented a different installation identity. The hub recorded it and stopped minting until an
                    operator agrees it is the expected value.
                </p>
                <div>
                    <span className={KICKER_CLASS}>Recorded pending identity</span>
                    <p className={ID_CLASS} data-testid="operator-pending-id">{identity.pending}</p>
                    <p className="mt-1 text-xs text-stat-subtitle" data-testid="operator-pending-at">
                        Recorded {timestamp(identity.pendingAt)}
                    </p>
                </div>
                <p className="text-xs leading-relaxed text-stat-subtitle">
                    Confirmation means you agree this is the node you expect. The hub uses this recorded value, never a
                    fresh probe, so a reconnect loop cannot walk a changed value in.
                </p>
                <BusyButton
                    pending={pending}
                    busyLabel="Confirming…"
                    onClick={onSubmit}
                    className={PHONE_TARGET_CLASS}
                >
                    Confirm installation identity
                </BusyButton>
            </div>
        </SheetSection>
    );
}

function IdentityResultNote({ result }: { result: IdentityResult | null }) {
    if (!result) return null;
    if (result.tone === 'error') {
        return (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/[0.06] px-3 py-2 text-xs text-destructive" data-testid="operator-identity-error">
                {result.message}
            </p>
        );
    }
    return (
        <p role="status" className="rounded-md border border-success/40 bg-success/[0.06] px-3 py-2 text-xs text-success" data-testid="operator-identity-result">
            {result.message}
        </p>
    );
}

function ForeignResolution({ identity }: { identity: OperatorIdentityView }) {
    return (
        <SheetSection title="Remove the other pin on the node">
            <div className="space-y-3">
                <p className="text-xs leading-relaxed text-stat-value">
                    This node reports a key id this hub does not know, so it trusts a different hub key or a substituted
                    pin. The hub cannot remove that pin remotely.
                </p>
                <div>
                    <span className={KICKER_CLASS}>Keys the node reported</span>
                    <p className={ID_CLASS} data-testid="operator-foreign-ids">
                        {identity.reportedKeyIds.length > 0 ? identity.reportedKeyIds.join(', ') : 'None'}
                    </p>
                </div>
                <div>
                    <span className={KICKER_CLASS}>On a proxy node</span>
                    <p className="mt-1 text-xs leading-relaxed text-stat-subtitle">
                        Sign in on the node, list its pins, then remove the one this hub does not know before adding this
                        hub key again.
                    </p>
                    <pre className="mt-2 overflow-x-auto rounded-md border border-card-border bg-card px-3 py-2 font-mono text-[11px] leading-relaxed text-stat-value" data-testid="operator-foreign-cli">
{`curl -s https://<node>/api/operator-trust/trusted-hubs \\
  -H "Cookie: sencho_token=$NODE_SESSION"

curl -X DELETE https://<node>/api/operator-trust/trusted-hubs/<foreign_kid> \\
  -H "Cookie: sencho_token=$NODE_SESSION"`}
                    </pre>
                </div>
                <p className="text-xs leading-relaxed text-stat-subtitle">
                    A Pilot has no local UI. Remove the foreign pin from <code className="font-mono">DATA_DIR/operator/keyring.json</code> on
                    the node, or re-enroll it from a compose file generated by {MIN_OPERATOR_ADMIN_VERSION} or later, then read this state again.
                </p>
            </div>
        </SheetSection>
    );
}

function UpgradeResolution({ version, isPilot }: { version?: string | null; isPilot: boolean }) {
    return (
        <SheetSection title="Upgrade this node">
            <div className="space-y-3">
                <p className="text-xs leading-relaxed text-stat-value">
                    This node does not advertise remote administration, so the hub refuses before it forwards any delegated
                    action. {isPilot
                        ? 'A Pilot has no local UI, so upgrading is its only path.'
                        : 'A proxy node can also pin this hub key through its local API once it runs a release that advertises delegated administration.'}
                </p>
                {version && (
                    <p className="font-mono text-xs text-stat-subtitle" data-testid="operator-too-old-version">
                        Current version: {version}
                    </p>
                )}
                <p className="text-xs leading-relaxed text-stat-subtitle">
                    Upgrade Sencho on the node to {MIN_OPERATOR_ADMIN_VERSION} or later, then reconnect. The probe is cached for
                    a few minutes, so the new capability can take one more contact to appear.
                </p>
                <a
                    href="https://docs.sencho.io/operations/upgrade"
                    target="_blank"
                    rel="noreferrer"
                    className={cn(
                        'inline-flex items-center gap-1.5 text-xs font-medium text-brand underline-offset-4 hover:underline',
                        PHONE_TARGET_CLASS,
                    )}
                >
                    <ArrowUpCircle className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden />
                    Upgrade guidance
                </a>
            </div>
        </SheetSection>
    );
}

function RetiredKeysSection({
    keys,
    error,
    loading,
    onRetry,
    onUpdateNode,
    nodeMode,
}: {
    nodeMode?: string | null;
    keys: RetiredKeyOnNode[] | null;
    error: string | null;
    loading: boolean;
    onRetry: () => void;
    onUpdateNode?: () => void;
}) {
    if (keys === null && !error) {
        return loading ? (
            <SheetSection title="Retired hub keys">
                <Skeleton className="h-10 w-full" />
            </SheetSection>
        ) : null;
    }
    if (keys !== null && keys.length === 0) return null;
    const accepted = keys ? stillAcceptedCount(keys) : 0;
    return (
        <SheetSection title="Retired hub keys">
            <div className="space-y-3" data-testid="retired-key-states">
                {error && (
                    <div className="space-y-2" data-testid="retired-key-error">
                        <p className="text-xs leading-relaxed text-stat-subtitle">
                            {error} This is not a pass: the hub cannot say whether this node still accepts a retired key.
                        </p>
                        <IconBusyButton
                            size="sm"
                            variant="outline"
                            icon={RefreshCw}
                            label="Retry"
                            pending={loading}
                            onClick={onRetry}
                            className={PHONE_TARGET_CLASS}
                        />
                    </div>
                )}
                {keys && accepted > 0 && (
                    <p className="text-xs leading-relaxed text-stat-value" data-testid="retired-key-summary">
                        {accepted === 1
                            ? 'This node may still accept 1 retired hub key.'
                            : `This node may still accept ${accepted} retired hub keys.`}
                    </p>
                )}
                {keys && keys.map((key) => (
                    <div key={key.kid} className="space-y-1.5" data-testid="retired-key-row" data-state={key.state}>
                        <div className="flex flex-wrap items-center gap-2">
                            <span className={ID_CLASS}>{key.kid}</span>
                            <Badge variant={RETIREMENT_STATE_BADGE[key.state]} size="compact">
                                {RETIREMENT_STATE_LABEL[key.state]}
                            </Badge>
                        </div>
                        <p className="text-xs leading-relaxed text-stat-subtitle">{retirementStateLine(key.state, nodeMode, key.kid)}</p>
                    </div>
                ))}
                {keys && onUpdateNode && updateClosesGap(keys, nodeMode) && (
                    <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={cn('gap-1.5', PHONE_TARGET_CLASS)}
                        onClick={onUpdateNode}
                        data-testid="retired-key-update"
                    >
                        <ArrowUpCircle className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden />
                        Update node
                    </Button>
                )}
            </div>
        </SheetSection>
    );
}

function PinnedResolution({ identity }: { identity: OperatorIdentityView }) {
    return (
        <SheetSection title="Active key">
            <div className="space-y-4">
                <p className="text-xs leading-relaxed text-stat-subtitle">
                    This node and this hub agree on the active operator key, and the node&apos;s installation identity is bound.
                    Administration is available within your hub role; this panel does not grant authority.
                </p>
                <KeyFacts identity={identity} />
                <dl className="space-y-2">
                    <div>
                        <dt className={KICKER_CLASS}>Bound installation identity</dt>
                        <dd className={ID_CLASS} data-testid="operator-bound-id">{identity.bound ?? 'Not bound'}</dd>
                    </div>
                    <div>
                        <dt className={KICKER_CLASS}>Bound at</dt>
                        <dd className="text-xs text-stat-value">{timestamp(identity.boundAt)}</dd>
                    </div>
                </dl>
            </div>
        </SheetSection>
    );
}

async function readIdentityResponse(response: Response): Promise<{
    error?: string;
    code?: string;
    installationId?: string;
    confirmed?: boolean;
}> {
    try {
        return await response.json() as {
            error?: string;
            code?: string;
            installationId?: string;
            confirmed?: boolean;
        };
    } catch {
        return {};
    }
}

/**
 * The advisory trust and pin panel for one remote node.
 *
 * The panel reads the state the hub derives from the node's last authenticated
 * connect and puts the resolving action next to the missing condition. It never
 * implies the UI grants authority: the server enforces every gate, and the state
 * is labelled advisory as of the last connect.
 */
export function RemoteAdministrationSheet({
    open,
    onOpenChange,
    node,
    canManage,
    version,
    capabilities,
    onRefreshCapabilities,
    focusPinOnOpen = false,
    onUpdateNode,
}: RemoteAdministrationSheetProps) {
    const isPilot = node?.mode === 'pilot_agent';
    const trust = useOperatorTrust({
        nodeId: node?.id ?? null,
        enabled: open && node !== null,
        readPinBlock: isPilot,
    });
    const retired = useRetiredKeyStates(node?.id ?? null, open && node !== null);
    const [actionPending, setActionPending] = useState<'bind' | 'confirm' | null>(null);
    const [actionResult, setActionResult] = useState<IdentityResult | null>(null);
    const pinStepRef = useRef<HTMLDivElement | null>(null);

    const state = trust.identity
        ? resolveOperatorTrustState(trust.identity, { version, capabilities, mode: node?.mode })
        : null;

    useEffect(() => {
        setActionResult(null);
        setActionPending(null);
    }, [node?.id, open]);

    // A chip click that asks for the pin step lands on it in one action, after
    // the identity read has decided which section applies.
    useEffect(() => {
        if (!open || !focusPinOnOpen || (state !== 'unpinned' && state !== 'retired')) return;
        const handle = window.setTimeout(() => {
            pinStepRef.current?.scrollIntoView?.({ block: 'start' });
            pinStepRef.current?.focus();
        }, 0);
        return () => window.clearTimeout(handle);
    }, [open, focusPinOnOpen, state]);

    if (!node) return null;

    const answer = state ? operatorTrustAnswer({ state, version }) : null;
    const stale = trust.error !== null && trust.identity !== null;
    const asOf = trust.identity
        ? operatorTrustAsOf(trust.identity.reportedAt)
        : 'As of the last connect · not read yet';
    const meta = `${node.type === 'remote' ? 'remote' : 'local'} · ${node.mode === 'pilot_agent' ? 'pilot agent' : 'proxy'} · advisory`;

    const submitIdentity = async (body: Record<string, unknown>, kind: 'bind' | 'confirm') => {
        setActionPending(kind);
        setActionResult(null);
        try {
            const response = await apiFetch(`/nodes/${node.id}/operator-identity/refresh`, {
                method: 'POST',
                localOnly: true,
                body: JSON.stringify(body),
            });
            const payload = await readIdentityResponse(response);
            if (!response.ok) {
                setActionResult({
                    tone: 'error',
                    message: payload.error ?? 'The installation identity change was refused.',
                });
                if (payload.code === 'NODE_IDENTITY_CHANGED' || payload.code === 'NODE_IDENTITY_CONFLICT') {
                    await trust.reload();
                }
                return;
            }
            const installationId = typeof payload.installationId === 'string' ? payload.installationId : null;
            setActionResult({
                tone: 'success',
                installationId,
                message: installationId
                    ? `Identity ${payload.confirmed === true ? 'confirmed' : 'bound'} to ${installationId}.`
                    : 'The installation identity was updated.',
            });
            await trust.reload();
        } catch (cause) {
            setActionResult({
                tone: 'error',
                message: cause instanceof Error ? cause.message : 'The request failed.',
            });
        } finally {
            setActionPending(null);
        }
    };

    return (
        <SystemSheet
            open={open}
            onOpenChange={onOpenChange}
            crumb={['Fleet', 'Node', node.name]}
            name="Remote administration"
            meta={meta}
            secondaryActions={[{
                label: 'Refresh',
                icon: RefreshCw,
                onClick: () => {
                    onRefreshCapabilities?.();
                    void trust.reload();
                    void retired.reload();
                },
                pending: trust.refreshing,
                disabled: !canManage,
            }]}
            footerContext={asOf}
            size="lg"
            constrainBodyWidth
        >
            <div data-testid="remote-administration-sheet">
                <SheetSection title="Administration state">
                    {!trust.identity && trust.loading && (
                        <StatusPath
                            stages={[]}
                            answer={{
                                tone: 'neutral',
                                status: 'loading',
                                icon: Loader2,
                                title: 'Reading administration state',
                                line: 'Waiting for the hub to read this node identity. This is not an offline or unpinned state.',
                            }}
                        />
                    )}
                    {!trust.identity && !trust.loading && trust.error && (
                        <StatusPath
                            stages={[]}
                            answer={{
                                tone: 'destructive',
                                status: 'load_failed',
                                icon: ShieldAlert,
                                title: 'Could not read administration state',
                                line: trust.error,
                                action: (
                                    <IconBusyButton
                                        size="sm"
                                        variant="outline"
                                        icon={RefreshCw}
                                        label="Retry"
                                        pending={trust.refreshing}
                                        onClick={() => { void trust.reload(); }}
                                        className={PHONE_TARGET_CLASS}
                                    />
                                ),
                            }}
                        />
                    )}
                    {trust.identity && answer && (
                        <StatusPath
                            stages={[]}
                            answer={{
                                ...answer,
                                marker: stale ? 'stale' : undefined,
                                detail: stale ? trust.error : undefined,
                                action: stale ? (
                                    <IconBusyButton
                                        size="sm"
                                        variant="outline"
                                        icon={RefreshCw}
                                        label="Retry"
                                        pending={trust.refreshing}
                                        onClick={() => { void trust.reload(); }}
                                        className={PHONE_TARGET_CLASS}
                                    />
                                ) : undefined,
                            }}
                            proof={{
                                label: 'Technical evidence',
                                children: <IdentityEvidence identity={trust.identity} />,
                            }}
                        />
                    )}
                    <p className="mt-3 px-1 text-[11px] leading-relaxed text-stat-subtitle" data-testid="operator-trust-advisory">
                        {asOf}. This state is advisory; the server enforces authority, and this panel never grants it.
                    </p>
                </SheetSection>

                {canManage && (
                    <RetiredKeysSection
                        keys={retired.keys}
                        error={retired.error}
                        loading={retired.loading}
                        onRetry={() => { void retired.reload(); }}
                        onUpdateNode={onUpdateNode}
                        nodeMode={node.mode}
                    />
                )}

                {actionResult && (
                    <SheetSection title="Result">
                        <IdentityResultNote result={actionResult} />
                    </SheetSection>
                )}

                {trust.identity && state && canManage && (
                    <>
                        {isPilot && (state === 'unpinned' || state === 'retired') && (
                            <PinResolution
                                identity={trust.identity}
                                pin={trust.pin}
                                loading={trust.pinLoading}
                                error={trust.pinError}
                                onRetry={() => { void trust.reloadPin(); }}
                                onVerify={() => { void trust.reload(); }}
                                verifying={trust.refreshing}
                                state={state}
                                sectionRef={pinStepRef}
                            />
                        )}
                        {!isPilot && (state === 'unknown' || state === 'unavailable') && (
                            <ProxyResolution identity={trust.identity} state={state} />
                        )}
                        {state === 'identity_unbound' && (
                            <BindIdentity
                                pending={actionPending === 'bind'}
                                onSubmit={() => { void submitIdentity({}, 'bind'); }}
                            />
                        )}
                        {state === 'pending' && (
                            <ConfirmPending
                                identity={trust.identity}
                                pending={actionPending === 'confirm'}
                                onSubmit={() => { void submitIdentity({ confirm: true, installationId: trust.identity?.pending }, 'confirm'); }}
                            />
                        )}
                        {state === 'foreign' && <ForeignResolution identity={trust.identity} />}
                        {state === 'too_old' && <UpgradeResolution version={version} isPilot={isPilot} />}
                        {state === 'pinned' && <PinnedResolution identity={trust.identity} />}
                    </>
                )}

                {trust.identity && state && !canManage && (
                    <SheetSection title="Read only">
                        <p className="text-xs leading-relaxed text-stat-subtitle">
                            Administration requires <code className="font-mono">node:manage</code> on this node. The state is shown
                            for reference; no resolving action is offered.
                        </p>
                    </SheetSection>
                )}
            </div>
        </SystemSheet>
    );
}

