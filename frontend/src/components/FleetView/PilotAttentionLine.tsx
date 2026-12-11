import { KeyRound } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface PilotAttentionLineProps {
    /** Eligible Pilots needing re-enrolment or a key pin. Zero renders nothing. */
    count: number;
    onOpen: () => void;
}

/**
 * The one Fleet-level answer for Pilot nodes that still need their operator
 * key or credential settled. It is shown only while the count is above zero:
 * when nothing needs doing there is no line, no badge and no all-clear copy.
 */
export function PilotAttentionLine({ count, onOpen }: PilotAttentionLineProps) {
    if (count <= 0) return null;

    return (
        <div
            role="status"
            data-testid="pilot-attention-line"
            className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-warning/30 bg-warning/[0.06] px-3 py-2 text-sm text-warning"
        >
            <KeyRound className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden />
            <span>
                <span className="font-medium">{count} Pilot {count === 1 ? 'node needs' : 'nodes need'}</span>{' '}
                re-enrolment or a key pin.
            </span>
            <Button
                variant="ghost"
                size="sm"
                className="ml-auto shrink-0 text-warning max-md:min-h-11"
                onClick={onOpen}
            >
                Re-enrol or pin
            </Button>
        </div>
    );
}
