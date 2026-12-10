import { Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { Badge, badgeVariants } from '@/components/ui/badge';
import { useOperatorTrust } from '@/hooks/useOperatorTrust';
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
    onOpen: (nodeId: number) => void;
    /** A phone row is itself a button; render a static chip there to avoid nesting controls. */
    interactive?: boolean;
}

const STATE_ICON: Record<OperatorTrustStateId, typeof ShieldCheck> = {
    pinned: ShieldCheck,
    unpinned: ShieldAlert,
    identity_unbound: ShieldAlert,
    pending: ShieldAlert,
    retired: ShieldAlert,
    foreign: ShieldAlert,
    too_old: ShieldAlert,
};

/**
 * A compact, clickable trust state on a remote node row.
 *
 * Reading and loading are their own states: neither is allowed to read as
 * offline or unpinned. The chip opens the full panel, where the missing
 * condition and its resolving action live.
 */
export function OperatorTrustIndicator({
    nodeId,
    enabled,
    version,
    capabilities,
    onOpen,
    interactive = true,
}: OperatorTrustIndicatorProps) {
    const trust = useOperatorTrust({ nodeId, enabled, readPinBlock: false });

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
                    onClick={() => onOpen(nodeId)}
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

    const state = resolveOperatorTrustState(trust.identity, { version, capabilities });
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

    if (!interactive) {
        return (
            <span
                className={className}
                data-testid="operator-trust-indicator"
                data-state={state}
                title={stale ? `${label}. ${trust.error}` : label}
            >
                {content}
            </span>
        );
    }

    return (
        <button
            type="button"
            onClick={() => onOpen(nodeId)}
            className={className}
            data-testid="operator-trust-indicator"
            data-state={state}
            aria-label={`Remote administration: ${label}${stale ? ', stale' : ''}`}
            title={stale ? `${label}. ${trust.error}` : label}
        >
            {content}
        </button>
    );
}
