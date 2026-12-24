import { useEffect, useRef } from 'react';
import { Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { Badge, badgeVariants } from '@/components/ui/badge';
import { useOperatorTrust } from '@/hooks/useOperatorTrust';
import { PILOT_CANNOT_ENFORCE_LABEL, pilotCannotEnforceLine } from '@/lib/operatorKeyRetirement';
import {
    OPERATOR_TRUST_BADGE_VARIANT,
    OPERATOR_TRUST_LABEL,
    resolveOperatorTrustState,
    type OperatorTrustStateId,
} from '@/lib/operatorTrust';
import { cn } from '@/lib/utils';

export interface OperatorTrustIndicatorProps {
    nodeId: number;
    enabled: boolean;
    version?: string | null;
    capabilities?: readonly string[] | null;
    /** A proxy is judged by its capability probe; a Pilot by its key-id report. */
    mode?: string | null;
    /** `pin` asks the sheet to open on the pin step, for a node that needs one. */
    onOpen: (nodeId: number, intent?: 'pin') => void;
    /** Read the capability report for a proxy whose metadata has not loaded yet. */
    onLoadCapabilities?: () => void;
    /** A phone row can make the chip a sibling control instead of nesting a button. */
    interactive?: boolean;
    /** Read the state again when this changes: the node reconnected, or the operator asked. */
    refreshKey?: string;
}

const STATE_ICON: Record<OperatorTrustStateId, typeof ShieldCheck> = {
    pinned: ShieldCheck,
    unpinned: ShieldAlert,
    identity_unbound: ShieldAlert,
    pending: ShieldAlert,
    retired: ShieldAlert,
    foreign: ShieldAlert,
    too_old: ShieldAlert,
    unknown: ShieldAlert,
    unavailable: ShieldAlert,
};

/**
 * A compact, clickable trust state on a remote node row.
 *
 * Reading and loading are their own states: neither is allowed to read as
 * offline or unpinned. The chip opens the full panel, where the missing
 * condition and its resolving action live.
 *
 * A Pilot that cannot stop accepting a retired hub key gets a second chip. It
 * only reports: the update that fixes it is offered in the panel it opens.
 */
export function OperatorTrustIndicator({
    nodeId,
    enabled,
    version,
    capabilities,
    mode,
    onOpen,
    onLoadCapabilities,
    interactive = true,
    refreshKey,
}: OperatorTrustIndicatorProps) {
    const trust = useOperatorTrust({ nodeId, enabled, readPinBlock: false });
    const { reload } = trust;
    const readKey = useRef(refreshKey);
    useEffect(() => {
        if (readKey.current === refreshKey) return;
        readKey.current = refreshKey;
        void reload();
    }, [refreshKey, reload]);
    const intent = mode === 'pilot_agent' ? 'pin' as const : undefined;
    const capabilitiesRequested = useRef(false);

    useEffect(() => {
        capabilitiesRequested.current = false;
    }, [nodeId]);

    // A proxy's truth is the capability report. Fleet does not read every
    // remote node's metadata up front, so ask once from the chip itself;
    // otherwise a capable proxy would read unknown until its details opened.
    useEffect(() => {
        if (!enabled || mode !== 'proxy' || Array.isArray(capabilities)) return;
        if (capabilitiesRequested.current) return;
        capabilitiesRequested.current = true;
        onLoadCapabilities?.();
    }, [enabled, mode, capabilities, onLoadCapabilities]);

    if (!enabled) return null;

    if (!trust.identity) {
        if (trust.loading) {
            return (
                <Badge variant="muted" size="compact" className="gap-1" data-testid="operator-trust-indicator" data-state="loading">
                    <Loader2 className="h-2.5 w-2.5 animate-spin" strokeWidth={1.5} aria-hidden />
                    Trust reading
                </Badge>
            );
        }
        if (trust.error) {
            const content = (
                <>
                    <ShieldAlert className="h-2.5 w-2.5" strokeWidth={1.5} aria-hidden />
                    Trust unknown
                </>
            );
            const className = cn(
                badgeVariants({ variant: 'warning', size: 'compact' }),
                'gap-1',
                interactive && 'cursor-pointer max-md:min-h-11 max-md:px-2',
            );
            return interactive ? (
                <button
                    type="button"
                    onClick={() => (intent ? onOpen(nodeId, intent) : onOpen(nodeId))}
                    className={className}
                    data-testid="operator-trust-indicator"
                    data-state="unknown"
                    title={trust.error}
                >
                    {content}
                </button>
            ) : (
                <span
                    className={className}
                    data-testid="operator-trust-indicator"
                    data-state="unknown"
                    title={trust.error}
                >
                    {content}
                </span>
            );
        }
        return null;
    }

    const state = resolveOperatorTrustState(trust.identity, { version, capabilities, mode });
    const Icon = STATE_ICON[state];
    const label = OPERATOR_TRUST_LABEL[state];
    const stale = trust.error !== null;
    const content = (
        <>
            <Icon className="h-2.5 w-2.5" strokeWidth={1.5} aria-hidden />
            {label}
            {stale && <span className="font-mono text-[9px] opacity-80">stale</span>}
        </>
    );
    const className = cn(
        badgeVariants({ variant: OPERATOR_TRUST_BADGE_VARIANT[state], size: 'compact' }),
        'gap-1',
        interactive && 'cursor-pointer max-md:min-h-11 max-md:px-2',
    );

    const chip = interactive ? (
        <button
            type="button"
            onClick={() => (intent ? onOpen(nodeId, intent) : onOpen(nodeId))}
            className={className}
            data-testid="operator-trust-indicator"
            data-state={state}
            aria-label={`Remote administration: ${label}${stale ? ', stale' : ''}`}
            title={stale ? `${label}. ${trust.error}` : label}
        >
            {content}
        </button>
    ) : (
        <span
            className={className}
            data-testid="operator-trust-indicator"
            data-state={state}
            title={stale ? `${label}. ${trust.error}` : label}
        >
            {content}
        </span>
    );

    const unenforced = mode === 'pilot_agent'
        ? trust.identity.retiredKeys.filter((key) => key.state === 'cannot_enforce').length
        : 0;
    if (unenforced === 0) return chip;
    return (
        <>
            {chip}
            <UnenforcedRetirementChip count={unenforced} onOpen={interactive ? () => onOpen(nodeId) : undefined} />
        </>
    );
}

/** Reports that this Pilot still accepts retired hub keys. Opening the panel is all it does. */
function UnenforcedRetirementChip({ count, onOpen }: { count: number; onOpen?: () => void }) {
    const line = pilotCannotEnforceLine(count === 1 ? '1 retired hub key' : `${count} retired hub keys`);
    const className = cn(
        badgeVariants({ variant: 'warning', size: 'compact' }),
        // Longer than a narrow card is wide, so it wraps rather than overflows.
        'h-auto min-h-4 max-w-full shrink gap-1 whitespace-normal text-left',
        onOpen && 'cursor-pointer max-md:min-h-11 max-md:px-2',
    );
    const content = (
        <>
            <ShieldAlert className="h-2.5 w-2.5 shrink-0" strokeWidth={1.5} aria-hidden />
            {PILOT_CANNOT_ENFORCE_LABEL}
        </>
    );
    return onOpen ? (
        <button
            type="button"
            onClick={onOpen}
            className={className}
            data-testid="retirement-unenforced-chip"
            aria-label={`${PILOT_CANNOT_ENFORCE_LABEL}. ${line}`}
            title={line}
        >
            {content}
        </button>
    ) : (
        <span className={className} data-testid="retirement-unenforced-chip" title={line}>{content}</span>
    );
}
