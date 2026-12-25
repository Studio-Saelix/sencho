import { useMemo, useState, Fragment } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, Lock, RefreshCw, Search, SlidersHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { IconBusyButton } from '@/components/ui/icon-busy-button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { LabelBehaviorStatus } from '@/components/stack/LabelBehaviorBadge';
import { useAuth } from '@/context/AuthContext';
import { useFleetContainerLabels, type LabelsNodeRef } from './useFleetContainerLabels';
import {
  LABELS_LEFT_OUT_COPY,
  LABEL_DISAMBIGUATION_COPY,
  SOURCE_LABELS,
  SOURCE_FACET_LABELS,
  matchesSearch,
  sourcesPresent,
  type ContainerLabelRow,
  type LabelIndexRow,
  type LabelSource,
  type LabelValue,
} from '@/lib/labelInventory';
import { containerDetailsLabel } from '@/lib/a11yLabels';

type ViewMode = 'container' | 'label';

const FILTER_SECTION_LABEL_CLASS = 'text-[10px] leading-3 font-mono uppercase tracking-[0.18em] text-stat-subtitle';

interface ContainerLabelsTabProps {
  onNavigateToNode: (nodeId: number, stackName: string) => void;
  /** The fleet's nodes, read one at a time so each answer draws as it lands. */
  nodes: readonly LabelsNodeRef[];
  /** True while the node registry is still loading, so an empty list is not final. */
  nodesLoading?: boolean;
}

function LabelValueCell({ label, onReveal }: { label: LabelValue; onReveal?: () => void }) {
  const { isAdmin } = useAuth();
  return (
    <span className="inline-flex items-center gap-1 font-mono text-xs text-foreground/90">
      {label.redacted && <Lock className="h-3 w-3 text-stat-subtitle" strokeWidth={1.5} />}
      <span>{label.value}</span>
      {label.redacted && isAdmin && onReveal && (
        <button
          type="button"
          onClick={onReveal}
          className="font-mono text-[10px] uppercase tracking-wide text-brand hover:underline"
        >
          Reveal
        </button>
      )}
    </span>
  );
}

export function ContainerLabelsTab({ onNavigateToNode, nodes, nodesLoading = false }: ContainerLabelsTabProps) {
  const { isAdmin } = useAuth();
  const [viewMode, setViewMode] = useState<ViewMode>('container');
  const [search, setSearch] = useState('');
  const [revealSecrets, setRevealSecrets] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [excludedSources, setExcludedSources] = useState<Set<LabelSource>>(new Set());

  const { data, loading, progress, refresh, retryFailed } = useFleetContainerLabels(nodes, revealSecrets);
  // The registry is the tab's own input, so its load counts as this tab's load.
  const busy = loading || (nodes.length === 0 && nodesLoading);
  const noNodes = nodes.length === 0 && !nodesLoading;

  const allContainers = useMemo(() => {
    if (!data) return [] as Array<ContainerLabelRow & { nodeId: number; nodeName: string }>;
    const rows: Array<ContainerLabelRow & { nodeId: number; nodeName: string }> = [];
    for (const node of data.nodes) {
      if (node.status !== 'ok' || !node.inventory) continue;
      for (const c of node.inventory.containers) {
        rows.push({ ...c, nodeId: node.nodeId, nodeName: node.nodeName });
      }
    }
    return rows;
  }, [data]);

  const filteredContainers = useMemo(() => {
    return allContainers.filter(c =>
      matchesSearch(search, c.name, c.stack, c.service, c.state, c.nodeName)
      || c.labels.some(l => matchesSearch(search, l.key, l.value)),
    );
  }, [allContainers, search]);

  // Sources present across the aggregated index, for the data-driven facet row. Derived from
  // the unfiltered data so toggling a facet off never removes the facet itself.
  const labelSourceFacets = useMemo(
    () => sourcesPresent((data?.aggregatedByLabel ?? []).map(r => r.source)),
    [data],
  );

  const filteredByLabel = useMemo(() => {
    const source = data?.aggregatedByLabel ?? [];
    return source.filter(row =>
      !excludedSources.has(row.source)
      && (matchesSearch(search, row.key, row.value)
        || row.containers.some(c => matchesSearch(search, c.name, c.stack, c.nodeName))),
    );
  }, [data, search, excludedSources]);

  const toggleSource = (s: LabelSource) => {
    setExcludedSources(prev => {
      const next = new Set(prev);
      if (next.has(s)) next.delete(s); else next.add(s);
      return next;
    });
  };

  // Nodes whose read failed (with whatever reason the failure carried) or whose
  // inventory came back partial (some containers or images could not be
  // inspected). Named so the warning is truthful.
  const degradedNodes = useMemo(() => {
    const unread: Array<{ name: string; error: string }> = [];
    const partial: string[] = [];
    let hasData = false;
    if (data) {
      const nameById = new Map(data.nodes.map(n => [n.nodeId, n.nodeName] as const));
      for (const [idStr, error] of Object.entries(data.nodeErrors)) {
        unread.push({ name: nameById.get(Number(idStr)) ?? `node ${idStr}`, error });
      }
      for (const n of data.nodes) {
        if (n.status === 'ok' && n.inventory !== null) hasData = true;
        if (n.status === 'ok' && n.inventory?.partial) partial.push(n.nodeName);
      }
    }
    return { unread, partial, hasData };
  }, [data]);

  const toggleExpanded = (id: string) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleReveal = () => {
    setRevealSecrets(true);
  };

  if (noNodes) {
    return (
      <div className="space-y-4" data-testid="container-labels-tab">
        <p className="text-xs text-stat-subtitle leading-relaxed max-w-3xl">{LABEL_DISAMBIGUATION_COPY}</p>
        <p className="text-sm text-stat-subtitle">No nodes could be listed. Reload the page to try again.</p>
      </div>
    );
  }

  // No node answered and none of them has an inventory to fall back on: the
  // banner owns that fact, and Retry sits in it, so the empty table below does
  // not repeat either one.
  const noFleetData = degradedNodes.unread.length > 0 && !degradedNodes.hasData;

  return (
    <div className="space-y-4" data-testid="container-labels-tab">
      <p className="text-xs text-stat-subtitle leading-relaxed max-w-3xl">{LABEL_DISAMBIGUATION_COPY}</p>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle">Docker label audit</p>
          <SegmentedControl
            className="mt-2"
            value={viewMode}
            onChange={(v) => setViewMode(v as ViewMode)}
            options={[
              { value: 'container', label: 'By container' },
              { value: 'label', label: 'By label' },
            ]}
          />
        </div>
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" strokeWidth={1.5} />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter labels, containers, stacks..."
              className="h-9 w-56 pl-8 max-md:w-full"
            />
          </div>
          {viewMode === 'label' && labelSourceFacets.length > 0 && (
            <Popover>
              <PopoverTrigger asChild>
                <Button variant={excludedSources.size > 0 ? 'default' : 'outline'} size="sm" className="h-9 gap-2 shrink-0">
                  <SlidersHorizontal className="w-4 h-4" />
                  Filters
                  {excludedSources.size > 0 && (
                    <Badge variant="secondary" className="h-5 min-w-[1.25rem] px-1.5 text-[10px] tabular-nums">{excludedSources.size}</Badge>
                  )}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-64 space-y-4">
                <div className="space-y-1.5">
                  <label className={FILTER_SECTION_LABEL_CLASS}>Defined by</label>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {labelSourceFacets.map((s) => (
                      <Button
                        key={s}
                        variant={!excludedSources.has(s) ? 'default' : 'outline'}
                        size="sm"
                        className="h-7 text-xs px-2.5"
                        aria-pressed={!excludedSources.has(s)}
                        onClick={() => toggleSource(s)}
                      >
                        {SOURCE_FACET_LABELS[s]}
                      </Button>
                    ))}
                  </div>
                </div>
                {excludedSources.size > 0 && (
                  <Button variant="ghost" size="sm" className="w-full h-8 text-xs" onClick={() => setExcludedSources(new Set())}>
                    Clear filters
                  </Button>
                )}
              </PopoverContent>
            </Popover>
          )}
          <IconBusyButton variant="outline" size="sm" icon={RefreshCw} className="h-9 w-9 p-0" onClick={refresh} pending={busy} aria-label="Refresh" />
        </div>
      </div>

      {loading && progress && (
        <p className="text-xs text-stat-subtitle">Checking {progress.done} of {progress.total} nodes...</p>
      )}

      {busy && !data && (
        <p className="text-sm text-stat-subtitle">Loading Docker label audit...</p>
      )}

      {data && (degradedNodes.unread.length > 0 || degradedNodes.partial.length > 0) && (
        <p className="text-xs text-warning">
          {degradedNodes.unread.length > 0 && `Could not read ${degradedNodes.unread.map(n => `${n.name} (${n.error})`).join(', ')}. `}
          {degradedNodes.partial.length > 0 && `Some containers or images could not be inspected on ${degradedNodes.partial.join(', ')}. `}
          {degradedNodes.hasData ? 'Showing partial fleet data.' : 'No fleet data could be read.'}
          {degradedNodes.unread.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="ml-1 h-5 px-1.5 align-baseline text-xs"
              onClick={retryFailed}
              disabled={loading}
            >
              Retry
            </Button>
          )}
        </p>
      )}

      {viewMode === 'container' && (
        <div className="rounded-lg border border-card-border border-t-card-border-top bg-card shadow-card-bevel overflow-hidden max-md:overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8" />
                <TableHead>Container</TableHead>
                <TableHead>Stack</TableHead>
                <TableHead>Node</TableHead>
                <TableHead>State</TableHead>
                <TableHead className="text-right">Labels</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredContainers.map((c) => {
                const rowKey = `${c.nodeId}:${c.id}`;
                const isOpen = expanded.has(rowKey);
                return (
                  <Fragment key={rowKey}>
                    <TableRow className="hover:bg-muted/30">
                      <TableCell>
                        <button aria-label={containerDetailsLabel(c.name, c.id, c.nodeName)} aria-expanded={isOpen} type="button" onClick={() => toggleExpanded(rowKey)} className="text-muted-foreground">
                          {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                        </button>
                      </TableCell>
                      <TableCell className="font-mono text-xs">{c.name || c.id.slice(0, 12)}</TableCell>
                      <TableCell className="text-xs">{c.stack ?? '—'}</TableCell>
                      <TableCell className="text-xs">{c.nodeName}</TableCell>
                      <TableCell className="text-xs">{c.state}</TableCell>
                      <TableCell className="text-right text-xs tabular-nums">{c.labels.length}</TableCell>
                      <TableCell className="text-right">
                        {c.stack && (
                          <Button variant="ghost" size="sm" className="h-7 text-[10px]" onClick={() => onNavigateToNode(c.nodeId, c.stack!)}>
                            <ExternalLink className="h-3 w-3 mr-1" /> Open stack
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                    {isOpen && (
                      <TableRow key={`${rowKey}-detail`}>
                        <TableCell colSpan={7} className="bg-card/40 p-0">
                          <Table>
                            <TableBody>
                              {c.labels.map((label) => (
                                <TableRow key={`${rowKey}-${label.key}`}>
                                  <TableCell className="font-mono text-xs text-muted-foreground w-[40%]">{label.key}</TableCell>
                                  <TableCell>
                                    <LabelValueCell label={label} onReveal={isAdmin && !revealSecrets ? handleReveal : undefined} />
                                  </TableCell>
                                  <TableCell className="text-[10px] text-stat-subtitle">
                                    <span className="inline-flex flex-wrap items-center gap-1.5">
                                      {SOURCE_LABELS[label.source]}
                                      <LabelBehaviorStatus label={label} />
                                    </span>
                                  </TableCell>
                                </TableRow>
                              ))}
                              {(c.labels.length === 0 || c.labelsLeftOut) && (
                                <TableRow>
                                  <TableCell colSpan={3} className="text-xs text-stat-subtitle py-3">{c.labelsLeftOut ? LABELS_LEFT_OUT_COPY : 'No labels on this container.'}</TableCell>
                                </TableRow>
                              )}
                            </TableBody>
                          </Table>
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                );
              })}
              {filteredContainers.length === 0 && !busy && !noFleetData && (
                <TableRow>
                  <TableCell colSpan={7} className="text-sm text-stat-subtitle py-6 text-center">
                    No containers match this filter.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}

      {viewMode === 'label' && (
        <p className="text-[10px] text-stat-subtitle leading-relaxed max-w-3xl">
          Fleet shows container-level provenance and cannot distinguish Compose-declared labels from other container-set labels, so those appear as "Present at runtime".
        </p>
      )}

      {viewMode === 'label' && (
        <div className="space-y-3">
          {filteredByLabel.map((row) => (
            <LabelGroupCard key={`${row.key}=${row.value}=${row.source}`} row={row} onReveal={isAdmin && !revealSecrets ? handleReveal : undefined} onNavigateToNode={onNavigateToNode} />
          ))}
          {filteredByLabel.length === 0 && !busy && !noFleetData && (
            <p className="text-sm text-stat-subtitle py-4 text-center">
              No labels match this filter.
            </p>
          )}
        </div>
      )}

      <p className="text-[10px] text-stat-subtitle leading-relaxed max-w-3xl">
        Runtime labels are static until the container is recreated. Changes in Compose require save and redeploy.
      </p>
    </div>
  );
}

function LabelGroupCard({
  row,
  onReveal,
  onNavigateToNode,
}: {
  row: LabelIndexRow;
  onReveal?: () => void;
  onNavigateToNode: (nodeId: number, stackName: string) => void;
}) {
  return (
    <div className="rounded-lg border border-card-border bg-card/40 p-3">
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <span className="font-mono text-xs font-medium">{row.key}</span>
        <span className="text-muted-foreground">=</span>
        <LabelValueCell label={{ key: row.key, value: row.value, source: row.source, redacted: row.redacted }} onReveal={onReveal} />
        <Badge variant="outline" className="text-[10px]">{SOURCE_LABELS[row.source]}</Badge>
        <LabelBehaviorStatus label={row} />
      </div>
      <ul className="space-y-1">
        {row.containers.map((c) => (
          <li key={`${c.nodeId ?? 'local'}:${c.id}`} className="flex flex-wrap items-center gap-2 text-xs text-stat-subtitle">
            <span className="font-mono text-foreground/80">{c.name}</span>
            {c.nodeName && <Badge variant="secondary" className="text-[10px] h-5">{c.nodeName}</Badge>}
            {c.stack && (
              <>
                <span>· {c.stack}</span>
                {c.nodeId !== undefined && (
                  <button
                    type="button"
                    className="text-brand hover:underline font-mono text-[10px] uppercase"
                    onClick={() => onNavigateToNode(c.nodeId!, c.stack!)}
                  >
                    Open stack
                  </button>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
