import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { IconBusyButton } from '@/components/ui/icon-busy-button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ChevronLeft, ChevronRight, GitCompare, RefreshCw, Search, ArrowUp, ArrowDown } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { toast } from '@/components/ui/toast-store';
import { cn } from '@/lib/utils';
import { useNodes } from '@/context/NodeContext';
import { useIsMobile } from '@/hooks/use-is-mobile';
import { formatShortDigest } from '@/lib/formatDigest';
import { FleetTabHeading } from '@/components/fleet/FleetEmptyState';
import { SeverityChip } from '../VulnerabilityScanSheet';
import { ScanComparisonSheet } from '../ScanComparisonSheet';
import { HistoryScanRow } from './SecurityMobile';
import { packageCoverage } from '@/lib/scanCoverage';
import type { VulnerabilityScan, ScanDetailTab, VulnSeverity } from '@/types/security';
import { cardActionLabel } from '@/lib/a11yLabels';
import { hitTarget } from '@/lib/hit-target';

const PAGE_SIZE = 100;
const SEVERITY_RANK: Record<VulnSeverity, number> = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1, UNKNOWN: 0 };

function scanIdentityLabel(scan: VulnerabilityScan): {
  primary: string;
  subtitle: string | null;
  title: string;
} {
  const digest = scan.image_digest?.trim();
  if (digest) {
    return {
      primary: formatShortDigest(digest),
      subtitle: scan.image_ref,
      title: digest,
    };
  }
  return { primary: scan.image_ref, subtitle: null, title: scan.image_ref };
}

type SortKey = 'scanned_at' | 'image_ref' | 'severity' | 'total';

/** Sortable column header. Module-scoped so it is a stable component. */
function SortHead({ label, k, sortKey, sortDir, onSort, align }: {
  label: string;
  k: SortKey;
  sortKey: SortKey;
  sortDir: 'asc' | 'desc';
  onSort: (k: SortKey) => void;
  align?: 'right';
}) {
  return (
    <TableHead className={cn('text-[11px] cursor-pointer select-none', align === 'right' && 'text-right')}>
      <button type="button" onClick={() => onSort(k)} className={hitTarget('grow', cn('inline-flex items-center gap-1 hover:text-stat-value', align === 'right' && 'flex-row-reverse'))}>
        {label}
        {sortKey === k && (sortDir === 'asc' ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />)}
      </button>
    </TableHead>
  );
}

interface HistoryTabProps {
  onInspect: (scanId: number, initialTab?: ScanDetailTab) => void;
}

/** Shared loading/error/empty state messages for the mobile and desktop branches. */
function HistoryStateMessage({ loading, error, search, isEmpty }: {
  loading: boolean;
  error: boolean;
  search: string;
  isEmpty: boolean;
}) {
  if (loading) {
    return <div className="py-12 text-center text-sm text-muted-foreground">Loading scan history...</div>;
  }
  if (error) {
    return <div className="py-12 text-center text-sm text-muted-foreground">Couldn't load scan history. Try again.</div>;
  }
  if (isEmpty) {
    return (
      <div className="py-12 text-center text-sm text-muted-foreground">
        {search ? 'No scans match your search.' : 'No completed scans yet. Scan an image from the Images tab.'}
      </div>
    );
  }
  return null;
}

/** Inline scan-history table: search, sortable columns, two-scan compare, and
 *  server-paginated completed scans. Replaces the former history sheet. */
export function HistoryTab({ onInspect }: HistoryTabProps) {
  const { activeNode } = useNodes();
  const nodeId = activeNode?.id;

  const [scans, setScans] = useState<VulnerabilityScan[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [page, setPage] = useState(0);
  const [searchDraft, setSearchDraft] = useState('');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<number[]>([]);
  const [compareIds, setCompareIds] = useState<[number, number] | null>(null);
  const [sortKey, setSortKey] = useState<SortKey>('scanned_at');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const isMobile = useIsMobile();

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);

  const load = useCallback(async (pageToLoad: number, term: string) => {
    setLoading(true);
    setError(false);
    try {
      const params = new URLSearchParams({
        status: 'completed',
        limit: String(PAGE_SIZE),
        offset: String(pageToLoad * PAGE_SIZE),
      });
      if (term.trim()) params.set('imageIdentityLike', term.trim());
      const res = await apiFetch(`/security/scans?${params.toString()}`);
      if (!res.ok) {
        setError(true);
        return;
      }
      const data = await res.json();
      if (!data || !Array.isArray(data.items)) {
        // A 200 with an unexpected shape must surface as an error, not as an
        // empty "no completed scans yet" state.
        setError(true);
        return;
      }
      setScans(data.items);
      setTotal(typeof data.total === 'number' ? data.total : data.items.length);
    } catch (err) {
      console.error('[Security] Failed to load scan history:', err);
      toast.error('Failed to load scan history');
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(safePage, search); }, [load, safePage, search, nodeId]);

  // Realtime search: apply the draft automatically a beat after typing stops (no
  // Enter), then refetch from page 0. Debounced rather than per-keystroke because
  // the list is server-paginated, so the query searches every completed scan, not
  // just the loaded page. Skip the initial mount so it does not reset pagination.
  const prevSearchDraftRef = useRef(searchDraft);
  useEffect(() => {
    if (prevSearchDraftRef.current === searchDraft) return;
    prevSearchDraftRef.current = searchDraft;
    const t = setTimeout(() => { setSearch(searchDraft); setPage(0); }, 250);
    return () => clearTimeout(t);
  }, [searchDraft]);

  const toggleSelect = (scanId: number) => {
    setSelected((prev) => {
      if (prev.includes(scanId)) return prev.filter((x) => x !== scanId);
      if (prev.length >= 2) return [prev[1], scanId];
      return [...prev, scanId];
    });
  };

  const compareSelected = () => {
    if (selected.length !== 2) return;
    const [aId, bId] = selected;
    const a = scans.find((s) => s.id === aId);
    const b = scans.find((s) => s.id === bId);
    if (!a || !b) return;
    const [older, newer] = a.scanned_at <= b.scanned_at ? [a, b] : [b, a];
    setCompareIds([older.id, newer.id]);
  };

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else { setSortKey(key); setSortDir(key === 'image_ref' ? 'asc' : 'desc'); }
  };

  const sorted = useMemo(() => {
    const dir = sortDir === 'asc' ? 1 : -1;
    return [...scans].sort((a, b) => {
      switch (sortKey) {
        case 'image_ref': return a.image_ref.localeCompare(b.image_ref) * dir;
        case 'severity': return (SEVERITY_RANK[a.highest_severity ?? 'UNKNOWN'] - SEVERITY_RANK[b.highest_severity ?? 'UNKNOWN']) * dir;
        case 'total': return (a.total_vulnerabilities - b.total_vulnerabilities) * dir;
        default: return (a.scanned_at - b.scanned_at) * dir;
      }
    });
  }, [scans, sortKey, sortDir]);

  return (
    <div className="space-y-4">
      <FleetTabHeading
        title="Scan history"
        subtitle="Completed scans across this node. Select two to compare."
        action={
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={compareSelected} disabled={selected.length !== 2}>
              <GitCompare className="w-4 h-4 mr-1.5" strokeWidth={1.5} />
              Compare ({selected.length}/2)
            </Button>
            <IconBusyButton
              variant="outline"
              size="sm"
              icon={RefreshCw}
              pending={loading}
              onClick={() => load(safePage, search)}
              aria-label="Refresh scan history"
            />
          </div>
        }
      />

      <div className="relative max-w-sm">
        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" strokeWidth={1.5} />
        <Input
          placeholder="Search by image or digest..."
          value={searchDraft}
          onChange={(e) => setSearchDraft(e.target.value)}
          className="pl-8"
        />
      </div>

      <div className="rounded-lg border border-card-border border-t-card-border-top bg-card shadow-card-bevel overflow-hidden">
        {isMobile ? (
          <div className="px-4">
            {!loading && !error && sorted.map((scan) => (
              <HistoryScanRow
                key={scan.id}
                scan={scan}
                selected={selected.includes(scan.id)}
                onToggle={() => toggleSelect(scan.id)}
                onInspect={() => onInspect(scan.id, 'vulns')}
              />
            ))}
            <HistoryStateMessage loading={loading} error={error} search={search} isEmpty={sorted.length === 0} />
          </div>
        ) : (
        <ScrollArea block className="h-[60vh]">
          <Table className="max-md:min-w-[720px]">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-[40px]" />
                <SortHead label="Image" k="image_ref" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
                <SortHead label="Last scanned" k="scanned_at" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
                <TableHead className="text-[11px]">Trigger</TableHead>
                <SortHead label="Severity" k="severity" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
                <SortHead label="Findings" k="total" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} align="right" />
                <TableHead className="text-right text-[11px]">Fixable</TableHead>
                <TableHead className="text-right text-[11px]">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!loading && !error && sorted.map((scan) => {
                const isSelected = selected.includes(scan.id);
                const identity = scanIdentityLabel(scan);
                return (
                  <TableRow key={scan.id} className={cn('hover:bg-muted/30 transition-colors', isSelected && 'bg-accent/30')}>
                    <TableCell>
                      <Checkbox checked={isSelected} onCheckedChange={() => toggleSelect(scan.id)} aria-label={cardActionLabel('Select scan to compare', `${scan.image_ref} ${new Date(scan.scanned_at).toLocaleString()}`)} />
                    </TableCell>
                    <TableCell className="max-w-[280px]">
                      <div className="font-mono text-xs truncate" title={identity.title}>
                        {identity.primary}
                      </div>
                      {identity.subtitle && (
                        <div className="font-mono text-[10px] text-muted-foreground truncate" title={identity.subtitle}>
                          {identity.subtitle}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="font-mono text-xs text-stat-subtitle whitespace-nowrap">{new Date(scan.scanned_at).toLocaleString()}</TableCell>
                    <TableCell className="font-mono text-xs capitalize text-stat-subtitle">{scan.triggered_by}</TableCell>
                    <TableCell>
                      {scan.highest_severity
                        ? <SeverityChip severity={scan.highest_severity} />
                        : packageCoverage(scan) === 'read'
                          ? <span className="text-xs text-success font-mono">none</span>
                          : <span className="text-xs text-stat-subtitle font-mono">not verified</span>}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">{scan.total_vulnerabilities}</TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums text-success">{scan.fixable_count}</TableCell>
                    <TableCell className="text-right">
                      <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => onInspect(scan.id, 'vulns')}>Open</Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          <HistoryStateMessage loading={loading} error={error} search={search} isEmpty={sorted.length === 0} />
        </ScrollArea>
        )}
      </div>

      {total > PAGE_SIZE && (
        <div className="flex items-center justify-end gap-1">
          <Button aria-label="Previous page" variant="ghost" size="icon" className="h-7 w-7" onClick={() => setPage(Math.max(0, safePage - 1))} disabled={safePage === 0}>
            <ChevronLeft className="w-4 h-4" strokeWidth={1.5} />
          </Button>
          <span className="text-xs text-stat-subtitle tabular-nums px-1">{safePage + 1} / {totalPages}</span>
          <Button aria-label="Next page" variant="ghost" size="icon" className="h-7 w-7" onClick={() => setPage(Math.min(totalPages - 1, safePage + 1))} disabled={safePage >= totalPages - 1}>
            <ChevronRight className="w-4 h-4" strokeWidth={1.5} />
          </Button>
        </div>
      )}

      <ScanComparisonSheet
        baselineScanId={compareIds?.[0] ?? null}
        currentScanId={compareIds?.[1] ?? null}
        onClose={() => setCompareIds(null)}
      />
    </div>
  );
}
