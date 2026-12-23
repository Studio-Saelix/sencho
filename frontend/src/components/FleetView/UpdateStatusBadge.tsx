import { RotateCcw, X, Loader2, Check } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { NodeUpdateStatus } from './types';
import { cardActionLabel } from '@/lib/a11yLabels';

interface UpdateStatusBadgeProps {
    status: NodeUpdateStatus['updateStatus'];
    /** Names the Dismiss button, which repeats on every node's card. */
    nodeName: string;
    error?: string | null;
    onRetry?: () => void;
    onDismiss?: () => void;
    operationKind?: NodeUpdateStatus['operationKind'];
}

export function UpdateStatusBadge({ status, nodeName, error, onRetry, onDismiss, operationKind }: UpdateStatusBadgeProps) {
    const isReapply = operationKind === 'reapply_configuration';
    if (status === 'updating') return (
        <Badge variant="brand" size="compact">
            <Loader2 className="w-2.5 h-2.5 mr-0.5 animate-spin" /> {isReapply ? 'Reapplying' : 'Updating'}
        </Badge>
    );
    if (status === 'completed') return (
        <Badge variant="success" size="compact">
            <Check className="w-2.5 h-2.5 mr-0.5" /> {isReapply ? 'Reapplied' : 'Updated'}
        </Badge>
    );
    if (status === 'timeout' || status === 'failed') {
        const label = status === 'timeout' ? 'Timed out' : 'Failed';
        return (
            <div className="flex min-w-0 flex-col items-start gap-1">
                <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="destructive" size="compact">{label}</Badge>
                    {onRetry && (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={(e) => { e.stopPropagation(); onRetry(); }}
                            className="h-5 gap-1 px-1.5 text-[10px] max-md:min-h-11 max-md:px-2.5"
                            title={isReapply ? 'Retry reapply' : 'Retry update'}
                            aria-label={isReapply ? 'Retry reapply' : 'Retry update'}
                        >
                            <RotateCcw className="w-3 h-3" strokeWidth={1.5} />
                            Retry
                        </Button>
                    )}
                    {onDismiss && (
                        <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); onDismiss(); }}
                            className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground max-md:h-11 max-md:w-11"
                            title="Dismiss"
                            aria-label={cardActionLabel('Dismiss', nodeName)}
                        >
                            <X className="w-3 h-3" strokeWidth={1.5} />
                        </button>
                    )}
                </div>
                {error && (
                    <p className="max-w-[32ch] break-words text-[11px] leading-tight text-destructive">
                        {error}
                    </p>
                )}
            </div>
        );
    }
    return null;
}
