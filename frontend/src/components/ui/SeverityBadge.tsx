import { useState, useEffect } from 'react';
import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { SEVERITY_BADGE_CLASSES, SEVERITY_DOT_CLASSES, getSeverityKey } from '@/lib/severityStyles';
import { SCAN_BLIND_SPOTS, SCAN_COVERAGE_NOTE } from '@/lib/scanCoverage';
import type { ScanSummary } from '@/types/security';
import { hitTarget } from '@/lib/hit-target';

/**
 * Severity pill for a scanned image's latest summary. Shows the highest
 * severity (or "No known vulns"/"Findings"/"Not verified") with a state dot. By default it carries a
 * cursor-follow tooltip with the last-scanned time and a severity breakdown;
 * pass `tooltip={false}` where those facts already have dedicated columns.
 * Shared by the Resources view and the Security page so the badge stays
 * identical everywhere.
 */
const SEVERITY_LABELS: Partial<Record<string, string>> = {
    CLEAN: 'No known vulns',
    FINDINGS: 'Findings',
    UNVERIFIED: 'Not verified',
};

export function SeverityBadge({ summary, onClick, tooltip = true }: { summary: ScanSummary; onClick: () => void; tooltip?: boolean }) {
    const key = getSeverityKey(summary);
    const hasNonVulnFindings = key === 'FINDINGS';
    const label = SEVERITY_LABELS[key] ?? key;
    const [relative, setRelative] = useState<string>('');
    useEffect(() => {
        if (!tooltip) return;
        const compute = () => {
            const scanAge = Math.round((Date.now() - summary.scanned_at) / 60000);
            setRelative(
                scanAge < 1 ? 'just now'
                    : scanAge < 60 ? `${scanAge}m ago`
                    : scanAge < 1440 ? `${Math.round(scanAge / 60)}h ago`
                    : `${Math.round(scanAge / 1440)}d ago`,
            );
        };
        compute();
        const id = setInterval(compute, 60000);
        return () => clearInterval(id);
    }, [summary.scanned_at, tooltip]);

    const pill = (
        <button
            type="button"
            onClick={onClick}
            className={hitTarget('extend', cn(
                'inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium cursor-pointer hover:brightness-110 transition',
                SEVERITY_BADGE_CLASSES[key],
            ))}
        >
            <span className={cn('w-1.5 h-1.5 rounded-full shrink-0', SEVERITY_DOT_CLASSES[key])} />
            {label}
        </button>
    );

    if (!tooltip) return pill;

    return (
        <TooltipProvider delayDuration={300}>
            <Tooltip>
                <TooltipTrigger asChild>{pill}</TooltipTrigger>
                <TooltipContent side="bottom" align="end" sideOffset={8}>
                    <div className="font-mono tabular-nums text-xs space-y-1">
                        <div className="text-stat-subtitle uppercase tracking-wide">Last scanned</div>
                        <div className="text-stat-value">{relative}</div>
                        {summary.total > 0 && (
                            <div className="flex gap-3 mt-1">
                                {summary.critical > 0 && <span className="text-destructive">{summary.critical}C</span>}
                                {summary.high > 0 && <span className="text-warning">{summary.high}H</span>}
                                {summary.medium > 0 && <span className="text-warning">{summary.medium}M</span>}
                                {summary.low > 0 && <span className="text-muted-foreground">{summary.low}L</span>}
                            </div>
                        )}
                        {summary.total === 0 && hasNonVulnFindings && (
                            <div className="flex gap-3 mt-1 text-warning">
                                {(summary.secret_count ?? 0) > 0 && <span>{summary.secret_count} secret</span>}
                                {(summary.misconfig_count ?? 0) > 0 && <span>{summary.misconfig_count} misconfig</span>}
                            </div>
                        )}
                        {summary.total === 0 && key === 'CLEAN' && (
                            <div className="max-w-[240px] space-y-1">
                                <div className="text-success">No known vulnerabilities</div>
                                <div className="text-stat-subtitle font-sans normal-case">{SCAN_COVERAGE_NOTE}</div>
                            </div>
                        )}
                        {key === 'UNVERIFIED' && (
                            <div className="max-w-[240px] text-stat-subtitle font-sans normal-case">
                                No packages were read from this image, or the scan did not say, so the empty result is not a pass. {SCAN_BLIND_SPOTS}
                            </div>
                        )}
                    </div>
                </TooltipContent>
            </Tooltip>
        </TooltipProvider>
    );
}
