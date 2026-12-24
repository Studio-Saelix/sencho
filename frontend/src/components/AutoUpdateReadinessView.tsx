import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Badge } from '@/components/ui/badge';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SortableTableHead } from '@/components/ui/sortable-table';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { RefreshCw, Shield, AlertTriangle, ShieldAlert, CircleSlash, Clock, Play, CalendarClock, Monitor, Globe, ChevronRight, SquarePen } from 'lucide-react';
import { toast } from '@/components/ui/toast-store';
import { apiFetch, fetchForNode } from '@/lib/api';
import { formatTimeAgo } from '@/lib/relativeTime';
import type { ImageUpdateStatus, StackUpdateInfo, StackUnattendedPolicy, SemverBump, UpdatePreview as SharedUpdatePreview } from '@/types/imageUpdates';
import { isAuthoritativeNegativePreview } from '@/types/imageUpdates';
import { fetchUpdatePreview } from '@/lib/fetchUpdatePreview';
import {
  isActionableUpdatePreview,
  isClearedUpdatePreview,
  isLegacyPreview,
  isPreviewUncertain,
  isReviewRequiredUpdatePreview,
  isServiceApplyActionable,
  isTagOnlyAdvisory,
  isVerificationOnlyPreview,
} from '@/lib/updatePreviewActionability';
import { DigestRebuildHint } from '@/components/DigestRebuildHint';
import { useNodes } from '@/context/NodeContext';
import { useAuth } from '@/context/AuthContext';
import { useIsMobile } from '@/hooks/use-is-mobile';
import { useVisualBusy } from '@/hooks/useVisualBusy';
import { cn } from '@/lib/utils';
import { useTableSort } from '@/hooks/useTableSort';
import { useReadinessViewMode } from '@/hooks/useReadinessViewMode';
import { Masthead, Kicker } from '@/components/mobile/mobile-ui';
import { ImageSourceMenu } from './ImageSourceMenu';
import type { ScheduledTask } from '@/types/scheduling';
import { SERVICE_SCOPED_UPDATE_CAPABILITY } from '@/lib/capabilities';
import { requestServiceUpdate } from '@/lib/serviceUpdate';
import { openEndpointRefusalInEditor } from '@/lib/endpointRefusalHandoff';
import { openStackEditor, toastUpdatePolicyRefusal } from '@/lib/updatePolicyRefusal';
import { useDeployFeedback } from '@/context/DeployFeedbackContext';
import { useStackUpdate } from '@/hooks/useStackUpdate';
import { UpdateServiceNotes } from './updates/UpdateServiceNotes';

type UpdatePreview = SharedUpdatePreview;

function declaredServiceCount(preview: UpdatePreview | null | undefined): number {
  if (!preview) return 0;
  const names = new Set<string>();
  for (const img of preview.images) names.add(img.service);
  for (const name of preview.build_services ?? []) names.add(name);
  return names.size;
}

/** Append `: reason` when present, otherwise end the lead-in with a period. */
function withErrorDetail(lead: string, error: string | null | undefined): string {
  return error ? `${lead}: ${error}` : `${lead}.`;
}

/** The node's unattended-policy note, read defensively from a proxied detail body. */
function readUnattendedPolicy(value: unknown): StackUnattendedPolicy | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (raw.decision !== 'allow' && raw.decision !== 'skip') return null;
  const ineligible: StackUnattendedPolicy['ineligible'] = [];
  if (Array.isArray(raw.ineligible)) {
    for (const item of raw.ineligible) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.service !== 'string' || typeof entry.policy !== 'string') continue;
      ineligible.push({ service: entry.service, policy: entry.policy });
    }
  }
  return { decision: raw.decision, ineligible };
}

export interface StackCard {
  stack: string;
  nodeId: number;
  preview: UpdatePreview | null;
  previewLoaded: boolean;
  scheduledTask: ScheduledTask | null;
  applying: boolean;
  // True when at least one enabled action='update' scheduled task covers this
  // stack on this node (per-stack row or fleet row). Drives the Auto: Off pill
  // and the hero "ready to apply automatically" count. Manual Apply now is
  // schedule-independent and does not read this field.
  autoUpdateEnabled: boolean;
  // Name of the service currently applying a per-service update on this card,
  // or null when none is in flight. Distinct from `applying` (full-stack).
  applyingService: string | null;
  // Post-Apply verification note when Compose succeeded but clearance could
  // not be confirmed (distinct from a failed preview fetch).
  verificationNote: string | null;
  // What an unattended refresh would do for this stack, when the node recorded
  // it. Absent on an older node, which shows no policy note.
  unattendedPolicy?: StackUnattendedPolicy | null;
}

interface NodeGroup {
  nodeId: number;
  nodeName: string;
  nodeType: 'local' | 'remote';
  cards: StackCard[];
}

interface FleetUpdateResponse {
  [nodeId: string]: Record<string, boolean>;
}

/**
 * Detection-cadence status for the control instance's scanner, shown by the
 * readiness card: when the last registry check ran, when the next is due, and
 * how long the manual-recheck cooldown has left (ticking once a second).
 */
export function CadenceStrip({ cadence, className, settleUnknown = false }: {
  cadence: ImageUpdateStatus | null;
  className?: string;
  /** A manual Recheck ended without a usable answer; do not keep reading it as running. */
  settleUnknown?: boolean;
}) {
  const [remainingMs, setRemainingMs] = useState(0);
  useEffect(() => {
    setRemainingMs(cadence?.manualCooldownRemainingMs ?? 0);
  }, [cadence]);
  const cooling = remainingMs > 0;
  useEffect(() => {
    if (!cooling) return;
    const id = setInterval(() => setRemainingMs(prev => Math.max(0, prev - 1000)), 1000);
    return () => clearInterval(id);
  }, [cooling]);

  if (!cadence) return null;

  const checksOff = cadence.enabled === false;
  const lastChecked = cadence.lastCheckedAt != null ? formatTimeAgo(cadence.lastCheckedAt) : 'never';
  const lastCheckError = cadence.lastCheckError ?? null;
  const lastCheckErrorAt = cadence.lastCheckErrorAt != null
    ? formatTimeAgo(cadence.lastCheckErrorAt)
    : 'recently';
  const nextCheck = checksOff
    ? 'disabled'
    : settleUnknown
      ? 'status unknown'
      : cadence.checking
        ? 'checking now'
        : cadence.nextCheckAt != null
          ? formatRelative(cadence.nextCheckAt)
          : 'not scheduled';
  const cooldown = checksOff
    ? 'Detection off'
    : cooling
      ? `Recheck available in ${Math.ceil(remainingMs / 1000)}s`
      : 'Recheck ready';

  return (
    <div className={`flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-stat-subtitle/90 ${className ?? ''}`}>
      {lastCheckError ? (
        <span className="text-warning" title={lastCheckError}>Last check failed {lastCheckErrorAt}</span>
      ) : (
        <span>Last checked {lastChecked}</span>
      )}
      <span aria-hidden="true">·</span>
      <span>Next check {nextCheck}</span>
      <span aria-hidden="true">·</span>
      <span>{cooldown}</span>
    </div>
  );
}

function formatRelative(ts: number | null): string {
  if (ts == null) return '';
  const delta = ts - Date.now();
  if (delta <= 0) return 'due now';
  const mins = Math.round(delta / 60_000);
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `in ${hours}h ${remMins}m` : `in ${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `in ${days}d ${remHours}h` : `in ${days}d`;
}

function formatClock(ts: number | null): string {
  if (ts == null) return '';
  return new Date(ts).toLocaleString(undefined, {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function RiskBadge({
  bump,
  blocked,
  reviewRequired,
  uncertain,
  tagOnly,
}: {
  bump: SemverBump;
  blocked: boolean;
  reviewRequired?: boolean;
  uncertain?: boolean;
  tagOnly?: boolean;
}) {
  if (blocked || bump === 'major') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-destructive/40 bg-destructive/10 px-2.5 py-0.5 font-mono text-[10px] leading-3 uppercase tracking-[0.18em] text-destructive">
        <ShieldAlert className="h-3 w-3" strokeWidth={1.5} />
        Blocked · major
      </span>
    );
  }
  if (reviewRequired) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-warning/40 bg-warning/10 px-2.5 py-0.5 font-mono text-[10px] leading-3 uppercase tracking-[0.18em] text-warning">
        <AlertTriangle className="h-3 w-3" strokeWidth={1.5} />
        Review · unverified
      </span>
    );
  }
  if (uncertain) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-warning/40 bg-warning/10 px-2.5 py-0.5 font-mono text-[10px] leading-3 uppercase tracking-[0.18em] text-warning">
        <AlertTriangle className="h-3 w-3" strokeWidth={1.5} />
        Check uncertain
      </span>
    );
  }
  if (tagOnly) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-card-border bg-muted/30 px-2.5 py-0.5 font-mono text-[10px] leading-3 uppercase tracking-[0.18em] text-stat-subtitle">
        Newer tag · edit Compose
      </span>
    );
  }
  if (bump === 'minor') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-warning/40 bg-warning/10 px-2.5 py-0.5 font-mono text-[10px] leading-3 uppercase tracking-[0.18em] text-warning">
        <AlertTriangle className="h-3 w-3" strokeWidth={1.5} />
        Review · minor
      </span>
    );
  }
  if (bump === 'patch') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-success/40 bg-success/10 px-2.5 py-0.5 font-mono text-[10px] leading-3 uppercase tracking-[0.18em] text-success">
        <Shield className="h-3 w-3" strokeWidth={1.5} />
        Safe · patch
      </span>
    );
  }
  if (bump === 'unknown') {
    return (
      <DigestRebuildHint className="inline-flex items-center gap-1.5 rounded-full border border-card-border bg-muted/30 px-2.5 py-0.5 font-mono text-[10px] leading-3 uppercase tracking-[0.18em] text-stat-subtitle">
        Digest rebuild
      </DigestRebuildHint>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-card-border bg-muted/30 px-2.5 py-0.5 font-mono text-[10px] leading-3 uppercase tracking-[0.18em] text-stat-subtitle">
      None
    </span>
  );
}

function VersionDiff({ current, next }: { current: string | null; next: string | null }) {
  if (!current) return null;
  const changed = next && next !== current;
  return (
    <div className="flex items-baseline gap-2 font-mono text-sm">
      <span className="text-stat-subtitle">{current}</span>
      <span className="text-stat-subtitle/60">→</span>
      <span className={changed ? 'text-brand font-medium' : 'text-stat-subtitle'}>
        {next ?? current}
      </span>
    </div>
  );
}

/**
 * True when the recorded unattended decision keeps a covering schedule from
 * touching this stack. Every surface that would otherwise present a next-run
 * time (table, card footer, phone card) asks this first.
 */
function isPolicySkipped(unattendedPolicy?: StackUnattendedPolicy | null): boolean {
  return unattendedPolicy?.decision === 'skip';
}

/**
 * The auto-update pill. A policy skip is the more specific fact: the stack has
 * a covering schedule, but the label keeps unattended refreshes out of it. No
 * schedule still reads as Off, and a node with no recorded policy adds no note.
 */
export function AutoPill({
  autoUpdateEnabled,
  unattendedPolicy,
  compact = false,
}: {
  autoUpdateEnabled: boolean;
  unattendedPolicy?: StackUnattendedPolicy | null;
  compact?: boolean;
}) {
  const skipped = isPolicySkipped(unattendedPolicy);
  if (!skipped && autoUpdateEnabled) return null;
  const ineligible = (unattendedPolicy?.ineligible ?? []).map(s => `${s.service} (${s.policy})`).join(', ');
  // An empty list on a skip means the label could not be evaluated because the
  // Compose model did not render; do not send the operator looking for a label.
  const skipDetail = ineligible || 'the Compose model could not be rendered, so the policy could not be evaluated';
  // The compact pill sits beside the risk badge in the phone card header. The
  // full sentence does not fit next to a badge at 320-390px, so it says only
  // what the header needs; the tooltip and the card footer carry the detail.
  const label = skipped
    ? (compact ? 'Auto: skipped' : 'Auto: skipped by update policy')
    : 'Auto: Off';
  return (
    <span
      className={compact
        ? 'inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-card-border px-2 py-[3px] font-mono text-[10px] uppercase tracking-[0.1em] text-stat-subtitle'
        : 'inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-card-border bg-muted/30 px-2.5 py-0.5 font-mono text-[10px] leading-3 uppercase tracking-[0.18em] text-stat-subtitle'}
      title={skipped ? `Skipped by io.sencho.update: ${skipDetail}` : undefined}
      data-testid="auto-pill"
      data-state={skipped ? 'skipped' : 'off'}
    >
      <CircleSlash className="h-3 w-3 shrink-0" strokeWidth={1.5} />
      <span className="truncate">{label}</span>
    </span>
  );
}

/**
 * A newer tag, including a blocked major bump, has no update Sencho can apply:
 * the only resolution is the tag in the Compose file, so the row offers that
 * destination as its verb in place of a disabled Apply. An uncertain check and
 * a review-required stack keep the disabled Apply (the Risk badge says why, and
 * so does the Apply tooltip for a review-required stack), and a session without
 * edit authority keeps it too rather than get a verb that does nothing.
 */
function useComposeEditVerb(card: StackCard): boolean {
  const { can } = useAuth();
  const { preview, nodeId, stack } = card;
  return !!preview
    && isTagOnlyAdvisory(preview)
    && !isActionableUpdatePreview(preview)
    && !isPreviewUncertain(preview)
    && !isReviewRequiredUpdatePreview(preview)
    && can('stack:edit', 'stack', stack, nodeId);
}

function applyTitleFor(preview: UpdatePreview | null): string | undefined {
  if (preview?.summary.blocked) return preview.summary.blocked_reason ?? undefined;
  if (isVerificationOnlyPreview(preview)) return 'Digest verification failed';
  if (isReviewRequiredUpdatePreview(preview)) return 'Another image in this stack failed digest verification; apply the confirmed service individually or resolve verification first.';
  return undefined;
}

function OpenEditorButton({ stack, nodeId, title, className }: { stack: string; nodeId: number; title?: string; className?: string }) {
  return (
    <Button
      size="sm"
      variant="outline"
      onClick={() => openStackEditor(nodeId, stack)}
      title={title}
      aria-label={`Open stack editor for ${stack}`}
      className={cn('gap-1.5', className)}
    >
      <SquarePen className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
      Open stack editor
    </Button>
  );
}

function StackReadinessCard({
  card,
  nodeName,
  canServiceUpdate = false,
  onApply,
  onApplyService,
}: {
  card: StackCard;
  /** The same stack name can sit on several nodes, so names carry the node. */
  nodeName: string;
  canServiceUpdate?: boolean;
  onApply: (stack: string, nodeId: number) => void;
  onApplyService?: (stack: string, nodeId: number, serviceName: string) => void;
}) {
  const { stack, nodeId, preview, previewLoaded, scheduledTask, applying, applyingService, autoUpdateEnabled, verificationNote, unattendedPolicy } = card;
  const loading = !previewLoaded;
  const uncertain = previewLoaded && !!verificationNote;
  const failed = previewLoaded && preview === null && !verificationNote;
  const blocked = preview?.summary.blocked ?? false;
  const bump = preview?.summary.semver_bump ?? 'none';
  const updatingImages = preview?.images.filter(i => i.has_update) ?? [];
  const updatingImageCount = updatingImages.length;
  // Multi-service only: count declared Compose services (image-backed and
  // build-only), not preview.images.length (shared tags collapse that list).
  const showServiceApply = canServiceUpdate && declaredServiceCount(preview) > 1 && updatingImageCount > 0;
  const nextRun = scheduledTask?.next_run_at ?? null;
  const autoPillShown = isPolicySkipped(unattendedPolicy) || !autoUpdateEnabled;
  const composeEditVerb = useComposeEditVerb(card);
  const reviewRequired = isReviewRequiredUpdatePreview(preview);
  // Full-stack apply is held for review when another image in the same stack
  // failed digest verification: applying would pull/recreate that image as
  // collateral. Per-service apply targets only images with their own confirmed
  // update, so it is not gated by a different image's verification failure.
  const applyDisabled = !isActionableUpdatePreview(preview)
    || applying
    || applyingService !== null;

  return (
    <Card className="flex flex-col gap-4 p-5" data-testid="readiness-card">
      <div
        className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2"
        data-testid="readiness-card-header"
      >
        {/* A zero flex basis let the status group claim the whole row and
            collapse the name to 0px at 1024-1536px. The basis is the width
            below which the group wraps under the identity instead. */}
        <div className="flex min-w-0 grow basis-32 flex-col gap-1" data-testid="readiness-card-identity">
          <span className="font-mono text-[10px] uppercase tracking-[0.22em] text-stat-subtitle/80">
            Stack
          </span>
          <span
            className="font-heading text-2xl leading-tight tracking-tight text-stat-value truncate"
            data-testid="readiness-card-stack"
          >
            {stack}
          </span>
        </div>
        <div
          className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2"
          data-testid="readiness-card-status"
        >
          <AutoPill autoUpdateEnabled={autoUpdateEnabled} unattendedPolicy={unattendedPolicy} />
          {previewLoaded && preview && (
            <RiskBadge
              bump={bump}
              blocked={blocked}
              reviewRequired={reviewRequired}
              uncertain={isPreviewUncertain(preview)}
              tagOnly={isTagOnlyAdvisory(preview)}
            />
          )}
        </div>
      </div>

      {loading ? (
        <div className="font-mono text-xs text-stat-subtitle/80">Checking registry...</div>
      ) : uncertain ? (
        <div className="font-mono text-xs text-warning">
          {verificationNote}
        </div>
      ) : failed ? (
        <div className="font-mono text-xs text-destructive/80">
          Preview failed. Registry may be unreachable.
        </div>
      ) : (
        (() => {
          const p = preview!;
          const blockedReason = p.summary.blocked_reason;
          const verificationFailed = Boolean(p.summary.verification_failed);
          const verificationError = p.summary.verification_error;
          const applyTitle = applyTitleFor(p);

          let headline: ReactNode;
          if (verificationFailed && !p.summary.has_update) {
            headline = (
              <div className="font-mono text-xs text-warning" data-testid="readiness-verification-failed">
                {withErrorDetail('Digest verification failed', verificationError)}
              </div>
            );
          } else if (p.summary.update_kind === 'digest') {
            headline = (
              <div className="flex items-baseline gap-2 font-mono text-sm">
                <span className="text-stat-subtitle">{p.summary.current_tag}</span>
                <DigestRebuildHint className="text-brand text-[10px] leading-3 uppercase tracking-[0.18em]">
                  Rebuild available
                </DigestRebuildHint>
              </div>
            );
          } else {
            headline = (
              <VersionDiff
                current={p.summary.current_tag}
                next={p.summary.next_tag}
              />
            );
          }

          return (
            <>
              {headline}
              {verificationFailed && p.summary.has_update && (
                <div className="font-mono text-[11px] text-warning" data-testid="readiness-verification-warning">
                  {withErrorDetail('Digest check could not be verified', verificationError)}
                </div>
              )}

              <div className="flex items-center gap-1.5 font-mono text-[11px] text-stat-subtitle/80">
                <span>{p.summary.primary_image ?? '-'}</span>
                {updatingImageCount > 1 && (
                  <span className="text-stat-subtitle/60">
                    · {updatingImageCount} services
                  </span>
                )}
                <ImageSourceMenu imageRef={p.summary.primary_image} subject={`${stack} on ${nodeName}`} />
              </div>

              <UpdateServiceNotes
                preview={p}
                stack={stack}
                nodeId={nodeId}
                variant="list"
                className="border-t border-dashed border-card-border pt-3"
              />

              {blocked && blockedReason && (
                <div className="text-[11px] text-destructive/90">
                  {blockedReason}
                </div>
              )}

              {showServiceApply && (
                <div className="flex flex-col gap-1.5 rounded-md border border-card-border bg-muted/20 p-2">
                  {updatingImages.map(img => (
                    <div key={img.service} className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-[11px] text-stat-subtitle">{img.service}</span>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 gap-1 rounded-md px-2 text-[11px]"
                        onClick={() => onApplyService?.(stack, nodeId, img.service)}
                        disabled={blocked || applying || applyingService !== null || !isServiceApplyActionable(preview, img.service)}
                      >
                        {applyingService === img.service ? 'Applying...' : 'Apply'}
                      </Button>
                    </div>
                  ))}
                </div>
              )}

              <div className="mt-auto flex items-center justify-between gap-3 pt-1">
                {/* The header pill already says Off or skipped; the footer states only the schedule, or its absence. */}
                {!autoPillShown && (
                  <div className="flex items-center gap-1.5 font-mono text-[11px] text-stat-subtitle">
                    {nextRun ? (
                      <>
                        <CalendarClock className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
                        <span>Scheduled · <span className="text-stat-value">{formatClock(nextRun)}</span></span>
                        <span className="text-stat-subtitle/70">· {formatRelative(nextRun)}</span>
                      </>
                    ) : (
                      <>
                        <Clock className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
                        <span>No schedule</span>
                      </>
                    )}
                  </div>
                )}
                {composeEditVerb ? (
                  <OpenEditorButton stack={stack} nodeId={nodeId} title={applyTitle} className="ml-auto" />
                ) : (
                  <Button
                    size="sm"
                    onClick={() => onApply(stack, nodeId)}
                    disabled={applyDisabled}
                    title={applyTitle}
                    className="ml-auto gap-1.5"
                  >
                    <Play className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
                    {applying ? 'Applying...' : 'Apply now'}
                  </Button>
                )}
              </div>
            </>
          );
        })()
      )}
    </Card>
  );
}

/**
 * Recheck control shared by the desktop hero and the phone toolbar. The click
 * locks at once; the icon turns and the label reads "Rechecking..." only after
 * the visual-busy delay, so a fast answer never flashes busy chrome. The phone
 * button sits alone at the end of its row and simply grows. In the hero,
 * `holdBusyWidth` keeps an invisible copy of the busy button in the same grid
 * cell, so the row does not shift when the label changes while the idle button
 * keeps its natural size.
 */
function RecheckButton({
  refreshing,
  onClick,
  disabled = false,
  compact = false,
  holdBusyWidth = false,
}: {
  refreshing: boolean;
  onClick: () => void;
  disabled?: boolean;
  compact?: boolean;
  holdBusyWidth?: boolean;
}) {
  const { showBusy } = useVisualBusy(refreshing);
  const iconClass = compact ? 'h-3.5 w-3.5' : 'h-4 w-4';
  const gapClass = compact ? 'gap-1.5' : 'gap-2';
  const button = (
    <Button
      variant="outline"
      size="sm"
      onClick={onClick}
      disabled={disabled || refreshing}
      aria-busy={refreshing || undefined}
      aria-label="Recheck registries"
      className={cn(gapClass, holdBusyWidth && 'col-start-1 row-start-1 justify-self-end')}
    >
      <RefreshCw className={cn(iconClass, showBusy && 'animate-spin')} strokeWidth={1.5} aria-hidden="true" />
      {showBusy ? 'Rechecking...' : 'Recheck'}
    </Button>
  );
  if (!holdBusyWidth) return button;
  return (
    <span className="inline-grid">
      {button}
      <Button
        variant="outline"
        size="sm"
        disabled
        tabIndex={-1}
        aria-hidden="true"
        data-testid="recheck-width-holder"
        className={cn(gapClass, 'invisible pointer-events-none col-start-1 row-start-1')}
      >
        <RefreshCw className={iconClass} strokeWidth={1.5} />
        Rechecking...
      </Button>
    </span>
  );
}

/**
 * First-load placeholder that mirrors the loaded board's structure (the table's
 * column heads, the node card grid, or the phone cards) to limit layout shift.
 * Callers mount it only after the visual-busy delay. Keep the column heads in
 * sync with the readiness table head.
 */
function ReadinessLoadingSkeleton({ layout }: { layout: 'table' | 'cards' | 'phone' }) {
  const label = 'Loading readiness';
  if (layout === 'table') {
    return (
      <Card className="overflow-hidden" role="status" aria-busy="true" aria-label={label} data-testid="readiness-skeleton">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-8 pr-0"><span className="sr-only">Details</span></TableHead>
              <TableHead className={HEAD_CLASS}>Stack</TableHead>
              <TableHead className={HEAD_CLASS}>Node</TableHead>
              <TableHead className={`${HEAD_CLASS} max-2xl:hidden`}>Image</TableHead>
              <TableHead className={HEAD_CLASS}>Change</TableHead>
              <TableHead className={HEAD_CLASS}>Risk</TableHead>
              <TableHead className={HEAD_CLASS}>Schedule</TableHead>
              <TableHead className={`${HEAD_CLASS} text-right`}>Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {Array.from({ length: 4 }).map((_, i) => (
              <TableRow key={i} className="hover:bg-transparent">
                <TableCell className="w-8 pr-0"><Skeleton className="h-4 w-4" /></TableCell>
                <TableCell><Skeleton className="h-4 w-28" /></TableCell>
                <TableCell><Skeleton className="h-4 w-20" /></TableCell>
                <TableCell className="max-2xl:hidden"><Skeleton className="h-4 w-48" /></TableCell>
                <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                <TableCell><Skeleton className="h-5 w-16" /></TableCell>
                <TableCell><Skeleton className="h-4 w-32" /></TableCell>
                <TableCell><Skeleton className="ml-auto h-8 w-24" /></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    );
  }
  const phone = layout === 'phone';
  return (
    <div role="status" aria-busy="true" aria-label={label} data-testid="readiness-skeleton" className="flex flex-col gap-4">
      <Skeleton className={phone ? 'h-5 w-40' : 'h-6 w-48'} />
      <div className={phone ? 'flex flex-col gap-3' : 'grid gap-4 grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3'}>
        {Array.from({ length: phone ? 2 : 3 }).map((_, i) => (
          <Card key={i} className={cn('flex flex-col gap-4', phone ? 'p-4' : 'p-5')}>
            <Skeleton className="h-6 w-40" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-8 w-28" />
          </Card>
        ))}
      </div>
    </div>
  );
}

function ReadinessHero({
  total,
  ready,
  nodeCount,
  refreshing,
  onRefresh,
  canRefresh,
  unresolvedChecks = false,
  detectionDisabled = false,
  unanswered,
}: {
  total: number;
  ready: number;
  nodeCount: number;
  refreshing: boolean;
  onRefresh: () => void;
  canRefresh: boolean;
  unresolvedChecks?: boolean;
  detectionDisabled?: boolean;
  /**
   * No load has produced a count yet. `checking` while the attempt is in flight,
   * `unavailable` once it settled without an answer; either way there is nothing
   * to count, so an all-clear would be false.
   */
  unanswered?: 'checking' | 'unavailable';
}) {
  const headline = detectionDisabled
    ? 'Image update detection disabled'
    : unanswered === 'checking'
      ? 'Checking for updates'
      : unanswered === 'unavailable'
        ? 'Could not check for updates'
        : total === 0
          ? (unresolvedChecks ? 'No verified updates' : 'Everything is up to date')
          : total === 1
            ? '1 update pending'
            : `${total} updates pending`;
  const acrossNodes = nodeCount > 1
    ? ` across ${nodeCount} nodes`
    : nodeCount === 1
      ? ' across 1 node'
      : '';

  return (
    <div className="relative overflow-hidden rounded-lg border border-brand/25 border-t-brand/35 bg-card shadow-card-bevel">
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-brand/[0.10] via-brand/[0.02] to-transparent" />
      <div className="absolute inset-y-0 left-0 w-[3px] bg-brand" />
      <div className="relative grid grid-cols-[1fr_auto] items-center gap-6 py-5 pl-7 pr-6">
        <div className="flex flex-col gap-1 min-w-0">
          <span className="font-mono text-[10px] uppercase tracking-[0.22em] text-brand">
            Fleet readiness
          </span>
          <span className="font-heading text-3xl leading-tight tracking-tight text-stat-value">
            {headline}
          </span>
          {total > 0 && (
            <span className="font-mono text-[11px] text-stat-subtitle/90">
              {ready} of {total} ready to apply automatically{acrossNodes}
              {total - ready > 0 ? ` · ${total - ready} need a schedule or review` : ''}
            </span>
          )}
        </div>
        {canRefresh && (
          <RecheckButton holdBusyWidth refreshing={refreshing} onClick={onRefresh} />
        )}
      </div>
    </div>
  );
}

function NodeGroupSection({
  group,
  canServiceUpdate,
  onApply,
  onApplyService,
}: {
  group: NodeGroup;
  canServiceUpdate: boolean;
  onApply: (stack: string, nodeId: number) => void;
  onApplyService: (stack: string, nodeId: number, serviceName: string) => void;
}) {
  const TypeIcon = group.nodeType === 'local' ? Monitor : Globe;
  const stackCount = group.cards.length;
  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-baseline gap-3 border-b border-card-border/60 pb-2">
        <TypeIcon className="h-4 w-4 text-stat-subtitle self-center" strokeWidth={1.5} aria-hidden="true" />
        <span className="font-heading text-xl leading-tight tracking-tight text-stat-value truncate">
          {group.nodeName}
        </span>
        <Badge variant="outline" size="compact" className="self-center">
          {group.nodeType}
        </Badge>
        <span className="font-mono text-[11px] text-stat-subtitle/80">
          {stackCount} {stackCount === 1 ? 'stack' : 'stacks'}
        </span>
      </div>
      <div className="grid gap-4 grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3">
        {group.cards.map(card => (
          <StackReadinessCard
            key={`${card.nodeId}::${card.stack}`}
            card={card}
            nodeName={group.nodeName}
            canServiceUpdate={canServiceUpdate}
            onApply={onApply}
            onApplyService={onApplyService}
          />
        ))}
      </div>
    </section>
  );
}

// --- desktop table view -------------------------------------------------------

interface ReadinessRow {
  card: StackCard;
  nodeName: string;
  canServiceUpdate: boolean;
}

/** Higher means more attention needed; drives the default Risk sort. */
function riskRank(card: StackCard): number {
  if (!card.previewLoaded) return 0;
  if (card.verificationNote) return 4;
  const p = card.preview;
  if (!p) return 3;
  if (p.summary.blocked || p.summary.semver_bump === 'major') return 5;
  if (isReviewRequiredUpdatePreview(p) || isPreviewUncertain(p)) return 4;
  if (p.summary.semver_bump === 'minor') return 2;
  if (p.summary.semver_bump === 'patch') return 1;
  return 0;
}

const READINESS_COMPARATORS = {
  stack: (a: ReadinessRow, b: ReadinessRow) => a.card.stack.localeCompare(b.card.stack),
  node: (a: ReadinessRow, b: ReadinessRow) => a.nodeName.localeCompare(b.nodeName),
  risk: (a: ReadinessRow, b: ReadinessRow) => riskRank(a.card) - riskRank(b.card),
  schedule: (a: ReadinessRow, b: ReadinessRow) =>
    (a.card.scheduledTask?.next_run_at ?? Number.MAX_SAFE_INTEGER)
    - (b.card.scheduledTask?.next_run_at ?? Number.MAX_SAFE_INTEGER),
};

const HEAD_CLASS = 'font-mono text-[10px] uppercase tracking-[0.18em] [&_button]:uppercase';
const COLUMN_COUNT = 8;
// A manual Recheck runs the scan in the background. Read its status until it
// settles so the board that started it cannot stay on the old verdict.
const RECHECK_SETTLE_POLL_MS = 2500;
const RECHECK_SETTLE_POLL_INTERVAL_MS = 2000;
const RECHECK_SETTLE_LIMIT_MS = 5 * 60 * 1000;

function ReadinessTableRow({
  row,
  expanded,
  onToggle,
  onApply,
  onApplyService,
}: {
  row: ReadinessRow;
  expanded: boolean;
  onToggle: () => void;
  onApply: (stack: string, nodeId: number) => void;
  onApplyService: (stack: string, nodeId: number, serviceName: string) => void;
}) {
  const { card, nodeName, canServiceUpdate } = row;
  const { stack, nodeId, preview, previewLoaded, scheduledTask, applying, applyingService, autoUpdateEnabled, verificationNote, unattendedPolicy } = card;
  const loading = !previewLoaded;
  const uncertain = previewLoaded && !!verificationNote;
  const failed = previewLoaded && preview === null && !verificationNote;
  const hasDetail = previewLoaded && !verificationNote && preview !== null;
  const blocked = preview?.summary.blocked ?? false;
  const reviewRequired = isReviewRequiredUpdatePreview(preview);
  const updatingImages = preview?.images.filter(i => i.has_update) ?? [];
  const showServiceApply = canServiceUpdate && declaredServiceCount(preview) > 1 && updatingImages.length > 0;
  const nextRun = scheduledTask?.next_run_at ?? null;
  const applyDisabled = !isActionableUpdatePreview(preview) || applying || applyingService !== null;
  const composeEditVerb = useComposeEditVerb(card);
  const applyTitle = applyTitleFor(preview);

  let change: ReactNode;
  if (loading) {
    change = <span className="font-mono text-xs text-stat-subtitle/80">Checking registry...</span>;
  } else if (uncertain) {
    change = <span className="block max-w-[20rem] truncate font-mono text-xs text-warning" title={verificationNote ?? undefined}>{verificationNote}</span>;
  } else if (failed || !preview) {
    change = <span className="font-mono text-xs text-destructive/80">Preview failed. Registry may be unreachable.</span>;
  } else if (preview.summary.verification_failed && !preview.summary.has_update) {
    change = (
      <span className="font-mono text-xs text-warning" data-testid="readiness-verification-failed">
        {withErrorDetail('Digest verification failed', preview.summary.verification_error)}
      </span>
    );
  } else if (preview.summary.update_kind === 'digest') {
    change = (
      <span className="inline-flex items-baseline gap-2 font-mono text-xs">
        <span className="text-stat-subtitle">{preview.summary.current_tag}</span>
        <DigestRebuildHint className="text-brand text-[10px] leading-3 uppercase tracking-[0.18em]">
          Rebuild available
        </DigestRebuildHint>
      </span>
    );
  } else {
    change = <VersionDiff current={preview.summary.current_tag} next={preview.summary.next_tag} />;
  }

  let schedule: ReactNode = null;
  if (loading) {
    // Nothing to show until the registry check settles.
  } else if (isPolicySkipped(unattendedPolicy) || !autoUpdateEnabled) {
    // The label keeps this stack out of the schedule, so a next-run time would
    // claim an update that will not happen. The pill is the whole truth.
    schedule = (
      <span className="whitespace-nowrap">
        <AutoPill autoUpdateEnabled={autoUpdateEnabled} unattendedPolicy={unattendedPolicy} />
      </span>
    );
  } else if (hasDetail && nextRun) {
    schedule = (
      <span className="tabular-nums">
        <span className="text-stat-value">{formatClock(nextRun)}</span>
        <span className="text-stat-subtitle/70"> · {formatRelative(nextRun)}</span>
      </span>
    );
  } else if (hasDetail) {
    schedule = 'No schedule';
  }

  return (
    <>
      <TableRow data-testid="readiness-row">
        <TableCell className="w-8 pr-0">
          {hasDetail && (
            <button
              type="button"
              onClick={onToggle}
              aria-expanded={expanded}
              aria-label={`${expanded ? 'Hide' : 'Show'} details for ${stack} on ${nodeName}`}
              className="flex h-6 w-6 items-center justify-center rounded text-stat-subtitle hover:text-stat-value focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronRight
                className={`h-4 w-4 transition-transform duration-[var(--duration-base)] ${expanded ? 'rotate-90' : ''}`}
                strokeWidth={1.5}
                aria-hidden="true"
              />
            </button>
          )}
        </TableCell>
        <TableCell>
          <span className="font-mono text-sm text-stat-value whitespace-nowrap" data-testid="readiness-stack">{stack}</span>
        </TableCell>
        <TableCell className="font-mono text-xs text-stat-subtitle">
          {nodeName}
        </TableCell>
        <TableCell className="max-2xl:hidden">
          {preview && hasDetail && (
            <span className="inline-flex max-w-[18rem] items-center gap-1.5 font-mono text-[11px] text-stat-subtitle/80">
              <span className="truncate">{preview.summary.primary_image ?? '-'}</span>
              {updatingImages.length > 1 && (
                <span className="text-stat-subtitle/60">· {updatingImages.length} services</span>
              )}
              <ImageSourceMenu imageRef={preview.summary.primary_image} subject={`${stack} on ${nodeName}`} />
            </span>
          )}
        </TableCell>
        <TableCell className="whitespace-nowrap">{change}</TableCell>
        <TableCell className="whitespace-nowrap">
          {previewLoaded && preview && (
            <RiskBadge
              bump={preview.summary.semver_bump}
              blocked={blocked}
              reviewRequired={reviewRequired}
              uncertain={isPreviewUncertain(preview)}
              tagOnly={isTagOnlyAdvisory(preview)}
            />
          )}
        </TableCell>
        <TableCell className="font-mono text-[11px] text-stat-subtitle">
          {schedule}
        </TableCell>
        <TableCell className="text-right">
          {hasDetail && (composeEditVerb ? (
            <OpenEditorButton stack={stack} nodeId={nodeId} title={applyTitle} />
          ) : (
            <Button
              size="sm"
              onClick={() => onApply(stack, nodeId)}
              disabled={applyDisabled}
              title={applyTitle}
              aria-label={`Apply now to ${stack}`}
              className="gap-1.5"
            >
              <Play className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
              {applying ? 'Applying...' : 'Apply now'}
            </Button>
          ))}
        </TableCell>
      </TableRow>
      {hasDetail && expanded && preview && (
        <TableRow className="hover:bg-transparent bg-muted/10" data-testid="readiness-row-detail">
          <TableCell />
          <TableCell colSpan={COLUMN_COUNT - 1} className="space-y-3">
            <div className="inline-flex items-center gap-1.5 font-mono text-[11px] text-stat-subtitle/80 2xl:hidden">
              <span>{preview.summary.primary_image ?? '-'}</span>
              <ImageSourceMenu imageRef={preview.summary.primary_image} subject={`${stack} on ${nodeName}`} />
            </div>
            {preview.summary.verification_failed && preview.summary.has_update && (
              <div className="font-mono text-[11px] text-warning" data-testid="readiness-verification-warning">
                {withErrorDetail('Digest check could not be verified', preview.summary.verification_error)}
              </div>
            )}
            <UpdateServiceNotes preview={preview} stack={stack} nodeId={nodeId} variant="list" />
            {blocked && preview.summary.blocked_reason && (
              <div className="text-[11px] text-destructive/90">
                {preview.summary.blocked_reason}
              </div>
            )}
            {showServiceApply && (
              <div className="flex flex-col gap-1.5 rounded-md border border-card-border bg-muted/20 p-2">
                {updatingImages.map(img => (
                  <div key={img.service} className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-[11px] text-stat-subtitle">{img.service}</span>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-6 gap-1 rounded-md px-2 text-[11px]"
                      onClick={() => onApplyService(stack, nodeId, img.service)}
                      disabled={blocked || applying || applyingService !== null || !isServiceApplyActionable(preview, img.service)}
                    >
                      {applyingService === img.service ? 'Applying...' : 'Apply'}
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

function ReadinessTable({
  groups,
  serviceScopedNodeIds,
  onApply,
  onApplyService,
}: {
  groups: NodeGroup[];
  serviceScopedNodeIds: Set<number>;
  onApply: (stack: string, nodeId: number) => void;
  onApplyService: (stack: string, nodeId: number, serviceName: string) => void;
}) {
  const rows = useMemo<ReadinessRow[]>(
    () => groups.flatMap(g => g.cards.map(card => ({
      card,
      nodeName: g.nodeName,
      canServiceUpdate: serviceScopedNodeIds.has(g.nodeId),
    }))),
    [groups, serviceScopedNodeIds],
  );
  const { sorted, sortKey, sortDir, toggleSort } = useTableSort(rows, READINESS_COMPARATORS, 'risk', 'desc');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const toggleRow = (key: string) => setExpanded(prev => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  return (
    <Card className="overflow-hidden" data-testid="readiness-table">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="w-8 pr-0"><span className="sr-only">Details</span></TableHead>
            <SortableTableHead label="Stack" columnKey="stack" activeKey={sortKey} dir={sortDir} onSort={toggleSort} className={HEAD_CLASS} />
            <SortableTableHead label="Node" columnKey="node" activeKey={sortKey} dir={sortDir} onSort={toggleSort} className={HEAD_CLASS} />
            <TableHead className={`${HEAD_CLASS} max-2xl:hidden`}>Image</TableHead>
            <TableHead className={HEAD_CLASS}>Change</TableHead>
            <SortableTableHead label="Risk" columnKey="risk" activeKey={sortKey} dir={sortDir} onSort={toggleSort} className={HEAD_CLASS} />
            <SortableTableHead label="Schedule" columnKey="schedule" activeKey={sortKey} dir={sortDir} onSort={toggleSort} className={HEAD_CLASS} />
            <TableHead className={`${HEAD_CLASS} text-right`}>Action</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {sorted.map(row => {
            const key = `${row.card.nodeId}::${row.card.stack}`;
            return (
              <ReadinessTableRow
                key={key}
                row={row}
                expanded={expanded.has(key)}
                onToggle={() => toggleRow(key)}
                onApply={onApply}
                onApplyService={onApplyService}
              />
            );
          })}
        </TableBody>
      </Table>
    </Card>
  );
}

// --- mobile (<md) bespoke pieces ---------------------------------------------

/** One-up readiness card for the phone screen. Reuses RiskBadge + VersionDiff
 *  and the same apply/disabled logic as the desktop card. Exported for tests. */
export function MobileReadinessCard({
  card,
  canServiceUpdate = false,
  onApply,
  onApplyService,
}: {
  card: StackCard;
  canServiceUpdate?: boolean;
  onApply: (stack: string, nodeId: number) => void;
  onApplyService?: (stack: string, nodeId: number, serviceName: string) => void;
}) {
  const { stack, nodeId, preview, previewLoaded, scheduledTask, applying, applyingService, autoUpdateEnabled, verificationNote, unattendedPolicy } = card;
  const uncertain = previewLoaded && !!verificationNote;
  const failed = previewLoaded && preview === null && !verificationNote;
  const blocked = preview?.summary.blocked ?? false;
  const bump = preview?.summary.semver_bump ?? 'none';
  const updatingImages = preview?.images.filter(i => i.has_update) ?? [];
  const showServiceApply = canServiceUpdate && declaredServiceCount(preview) > 1 && updatingImages.length > 0;
  const nextRun = scheduledTask?.next_run_at ?? null;
  const verificationOnly = isVerificationOnlyPreview(preview);
  const reviewRequired = isReviewRequiredUpdatePreview(preview);
  const applyDisabled = !isActionableUpdatePreview(preview)
    || applying
    || applyingService !== null;
  const composeEditVerb = useComposeEditVerb(card);
  const applyTitle = applyTitleFor(preview);

  return (
    <div
      className="flex flex-col gap-[10px] rounded-xl border border-card-border border-t-card-border-top bg-card p-[14px] shadow-card-bevel"
      data-testid="mobile-readiness-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-[10px]" data-testid="mobile-readiness-header">
        <div className="min-w-0 grow basis-32" data-testid="mobile-readiness-identity">
          <Kicker>stack</Kicker>
          <div
            className="mt-px truncate font-heading text-[23px] leading-[26px] text-stat-value"
            data-testid="mobile-readiness-stack"
          >
            {stack}
          </div>
        </div>
        <div
          className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5"
          data-testid="mobile-readiness-status"
        >
          <AutoPill autoUpdateEnabled={autoUpdateEnabled} unattendedPolicy={unattendedPolicy} compact />
          {previewLoaded && preview && (
            <RiskBadge
              bump={bump}
              blocked={blocked}
              reviewRequired={reviewRequired}
              uncertain={isPreviewUncertain(preview)}
              tagOnly={isTagOnlyAdvisory(preview)}
            />
          )}
        </div>
      </div>

      {!previewLoaded ? (
        <div className="font-mono text-xs text-stat-subtitle/80">Checking registry...</div>
      ) : uncertain ? (
        <div className="font-mono text-xs text-warning">{verificationNote}</div>
      ) : failed ? (
        <div className="font-mono text-xs text-destructive/80">Preview failed. Registry may be unreachable.</div>
      ) : (() => {
        const p = preview!;
        const verificationFailed = Boolean(p.summary.verification_failed);
        const verificationError = p.summary.verification_error;

        let headline: ReactNode;
        if (verificationFailed && !p.summary.has_update) {
          headline = (
            <div className="font-mono text-xs text-warning" data-testid="readiness-verification-failed">
              {withErrorDetail('Digest verification failed', verificationError)}
            </div>
          );
        } else if (p.summary.update_kind === 'digest') {
          headline = (
            // The header's "Digest rebuild" chip can sit right above this hint: keep their 44px areas apart.
            <div className={cn('flex items-baseline gap-2 font-mono text-[13px]', bump === 'unknown' && 'mt-[15px]')}>
              <span className="text-stat-subtitle">{p.summary.current_tag}</span>
              <DigestRebuildHint className="text-[10px] uppercase tracking-[0.12em] text-brand">
                Rebuild available
              </DigestRebuildHint>
            </div>
          );
        } else {
          headline = <VersionDiff current={p.summary.current_tag} next={p.summary.next_tag} />;
        }

        return (
          <>
            {headline}
            {verificationFailed && p.summary.has_update && (
              <div className="font-mono text-[11px] text-warning" data-testid="readiness-verification-warning">
                {withErrorDetail('Digest check could not be verified', verificationError)}
              </div>
            )}
            <div className="truncate font-mono text-[11px] text-stat-subtitle">{p.summary.primary_image ?? '-'}</div>
            <UpdateServiceNotes
              preview={p}
              stack={stack}
              nodeId={nodeId}
              variant="list"
              className="border-t border-dashed border-card-border pt-[9px]"
            />
            {showServiceApply && (
              <div className="flex flex-col gap-1.5 rounded-md border border-card-border bg-muted/20 p-2">
                {updatingImages.map(img => (
                  <div key={img.service} className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-[11px] text-stat-subtitle">{img.service}</span>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 gap-1 rounded-md px-2 text-[11px]"
                      onClick={() => onApplyService?.(stack, nodeId, img.service)}
                      disabled={blocked || applying || applyingService !== null || !isServiceApplyActionable(preview, img.service)}
                    >
                      {applyingService === img.service ? 'Applying...' : 'Apply'}
                    </Button>
                  </div>
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-[10px] pt-0.5">
              <span className={`font-mono text-[11px] ${blocked || reviewRequired ? 'text-destructive' : 'text-stat-subtitle'}`}>
                {isPolicySkipped(unattendedPolicy)
                  ? 'Skipped by update policy'
                  : nextRun ? <>{formatClock(nextRun)} · {formatRelative(nextRun)}</> : (blocked || reviewRequired ? 'Held for review' : 'No schedule')}
              </span>
              {composeEditVerb ? (
                <OpenEditorButton stack={stack} nodeId={nodeId} title={applyTitle} className="ml-auto" />
              ) : (
                <Button
                  size="sm"
                  variant={blocked || verificationOnly || reviewRequired ? 'outline' : 'default'}
                  onClick={() => onApply(stack, nodeId)}
                  disabled={applyDisabled}
                  title={applyTitle}
                  className="ml-auto gap-1.5"
                >
                  <Play className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
                  {applying ? 'Applying...' : 'Apply now'}
                </Button>
              )}
            </div>
          </>
        );
      })()}
    </div>
  );
}

function MobileNodeSection({
  group,
  canServiceUpdate,
  onApply,
  onApplyService,
}: {
  group: NodeGroup;
  canServiceUpdate: boolean;
  onApply: (stack: string, nodeId: number) => void;
  onApplyService: (stack: string, nodeId: number, serviceName: string) => void;
}) {
  return (
    <section>
      <div className="mb-[13px] flex items-baseline gap-2 border-b border-hairline pb-2">
        <span className="truncate font-heading text-[19px] leading-tight text-stat-value">{group.nodeName}</span>
        <span className="shrink-0 rounded-[5px] border border-card-border px-1.5 py-px font-mono text-[10px] uppercase tracking-[0.1em] text-stat-subtitle">{group.nodeType}</span>
        <span className="shrink-0 font-mono text-[11px] text-stat-icon">{group.cards.length} {group.cards.length === 1 ? 'stack' : 'stacks'}</span>
      </div>
      <div className="flex flex-col gap-3">
        {group.cards.map(card => (
          <MobileReadinessCard
            key={`${card.nodeId}::${card.stack}`}
            card={card}
            canServiceUpdate={canServiceUpdate}
            onApply={onApply}
            onApplyService={onApplyService}
          />
        ))}
      </div>
    </section>
  );
}

/**
 * Advisory for local-node stacks whose latest image-update check could not
 * determine status. These never appear in the card grid (which lists only
 * confirmed updates), so without this they would be invisible here.
 */
function CheckFailuresNotice({ failures, scanFailure }: {
  failures: { stack: string; reason: string | null }[];
  scanFailure?: { reason: string; at: number | null } | null;
}) {
  if (failures.length === 0 && !scanFailure) return null;
  return (
    <div className="rounded-lg border border-card-border p-3">
      <div className="flex items-center gap-2 font-mono text-[11px] text-warning">
        <AlertTriangle className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
        {failures.length > 0
          ? `${failures.length} stack${failures.length !== 1 ? 's' : ''} could not be checked`
          : 'The last image update scan did not finish'}
      </div>
      {scanFailure && (
        <p className="mt-1.5 font-mono text-[11px] text-stat-subtitle">
          {scanFailure.reason}
          {scanFailure.at != null ? ` (${formatTimeAgo(scanFailure.at)})` : ''}
        </p>
      )}
      {failures.length > 0 && (
        <ul className="mt-1.5 space-y-0.5 pl-5">
          {failures.map(f => (
            <li key={f.stack} className="font-mono text-[11px] text-stat-subtitle">
              <span className="text-stat-value">{f.stack}</span>{f.reason ? `: ${f.reason}` : ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface AutoUpdateReadinessProps {
  /** Notifications + more-menu cluster for the mobile masthead, rehomed from the dropped TopBar. */
  headerActions?: ReactNode;
}

/**
 * The board's empty body once the first load has settled. With no count to show it
 * names what it knows: detection is off, the status could not be loaded, some
 * checks are unresolved, or everything is current.
 */
function ReadinessEmptyState({
  detectionDisabled,
  unavailable,
  unresolvedChecks,
  centered = false,
}: {
  detectionDisabled: boolean;
  unavailable: boolean;
  unresolvedChecks: boolean;
  centered?: boolean;
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-card-border bg-card/40 py-16', centered && 'text-center')}>
      <Shield
        className={`h-8 w-8 ${unavailable || unresolvedChecks ? 'text-warning/70' : 'text-success/70'}`}
        strokeWidth={1.5}
        aria-hidden="true"
      />
      <div className="font-display italic text-xl text-stat-value">
        {detectionDisabled
          ? 'Detection disabled'
          : unavailable
            ? 'Update readiness unavailable'
            : unresolvedChecks ? 'No verified updates pending' : 'All stacks on current builds'}
      </div>
      <div className="font-mono text-[11px] text-stat-subtitle">
        {detectionDisabled
          ? 'Turn image update checks back on in Settings when Sencho should monitor registries again.'
          : unavailable
            ? 'The fleet update status could not be loaded.'
            : unresolvedChecks
              ? 'Review the unresolved checks above, then recheck.'
              : 'Sencho rechecks registries on the configured interval.'}
      </div>
    </div>
  );
}

function AutoUpdateReadinessContent({ headerActions }: AutoUpdateReadinessProps) {
  const isMobile = useIsMobile();
  const { runWithLog } = useDeployFeedback();
  const updateStack = useStackUpdate();
  const { can } = useAuth();
  const canRefreshFleet = can('node:manage');
  const { nodes, nodeMeta, refreshNodeMeta } = useNodes();
  const [groups, setGroups] = useState<NodeGroup[]>([]);
  const [reachableNodeCount, setReachableNodeCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  // True once the latest load has settled (data or error). The skeleton belongs to
  // the first load only: a later reload, even over an empty list, keeps what is shown.
  const [hasLoaded, setHasLoaded] = useState(false);
  // True once a load has produced data. A failed first load leaves it false, so the
  // view says the status is unavailable instead of reporting a count it does not have.
  const [hasAnswered, setHasAnswered] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [cadence, setCadence] = useState<ImageUpdateStatus | null>(null);
  // A manual Recheck that timed out, lost its node list, or was cancelled by an
  // unmount has no answer. Keep that unknown apart from a real "checking now",
  // which would otherwise stay on screen forever.
  const [settleUnknown, setSettleUnknown] = useState(false);
  // Local-node stacks whose latest check could not determine status. The fleet
  // list only shows stacks with a confirmed update, so without this a stack
  // whose checks all fail would silently vanish from this view.
  const [checkFailures, setCheckFailures] = useState<{ stack: string; reason: string | null }[]>([]);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Deadline for reading a manual Recheck through settlement. It bounds the
  // status polling if a scan never reports a settled state.
  const settleDeadlineRef = useRef(0);
  // A poll is alive from the Recheck request until it settles, times out, the
  // node list changes, or the view unmounts. Every wait checks this token so a
  // late reply cannot write state or start a load on behalf of a dead poll.
  const settleTokenRef = useRef(0);
  const pollActiveRef = useRef(false);
  const mountedRef = useRef(true);
  // Monotonic token guards against stale setGroups from older fetches.
  const loadTokenRef = useRef(0);
  // Separate token for the cadence fetch: a slow initial /status must not
  // overwrite the fresher status a Recheck just loaded, and neither may set
  // state after unmount.
  const cadenceTokenRef = useRef(0);
  // Holds the latest nodes array so loadReadiness can reference it without
  // re-firing every time NodeContext rebuilds the array on a meta refresh.
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  // Stable signature: only changes when membership or node identity actually
  // changes, not when NodeContext reissues the same logical list.
  const nodesSignature = useMemo(
    () => nodes.map(n => `${n.id}:${n.type}:${n.status}`).sort().join('|'),
    [nodes],
  );

  const localNodeId = useMemo(() => nodes.find(n => n.type === 'local')?.id ?? null, [nodes]);
  const onlineNodeCount = useMemo(() => nodes.filter(n => n.status === 'online').length, [nodes]);

  const loadReadiness = useCallback(async () => {
    const token = ++loadTokenRef.current;
    setLoading(true);
    try {
      const [statusRes, tasksRes, detailRes] = await Promise.all([
        apiFetch('/image-updates/fleet', { localOnly: true }),
        apiFetch('/scheduled-tasks?action=update', { localOnly: true }),
        apiFetch('/image-updates/fleet/detail', { localOnly: true }),
      ]);
      if (token !== loadTokenRef.current) return;

      if (!statusRes.ok) {
        throw new Error('Failed to load fleet update status');
      }
      const fleetStatus = await statusRes.json() as FleetUpdateResponse;
      setReachableNodeCount(Object.keys(fleetStatus).length);

      // Local-node incomplete checks: surfaced separately because the fleet map
      // is boolean and the card grid only lists stacks with a confirmed update.
      // A partial check that confirmed an update on one service still belongs
      // in the grid; only partials with no confirmed service result, and failed
      // checks, stay in the advisory alone.
      let hiddenLocalStacks = new Set<string>();
      const confirmedLocalPartialStacks = new Set<string>();
      // The policy decision is evaluated by the instance that owns the stack
      // and persisted with its row, so the same view can show it for local,
      // proxy and Pilot nodes that advertise the inspect capability.
      const unattendedByNodeStack = new Map<string, StackUnattendedPolicy>();
      if (detailRes.ok) {
        const fleetDetail = await detailRes.json() as Record<string, Record<string, StackUpdateInfo>>;
        const currentLocalId = nodesRef.current.find(n => n.type === 'local')?.id ?? null;
        const localDetail = currentLocalId === null ? {} : (fleetDetail[String(currentLocalId)] ?? {});
        // Partial means the check did not finish (a failed image probe or an
        // unreadable Compose file), so it belongs beside a failed check in the
        // advisory. Neither can be treated as "up to date". Hub-owned remote
        // rows are included too: a direct refresh can fail on one node while
        // the control cadence and the local rows look clean.
        const localFailures = Object.entries(localDetail)
          .filter(([, info]) => info.checkStatus === 'failed' || info.checkStatus === 'partial')
          .map(([stack, info]) => ({ stack, reason: info.lastError }));
        const failures: { stack: string; reason: string | null }[] = [...localFailures];
        for (const [nodeIdStr, nodeDetail] of Object.entries(fleetDetail)) {
          if (nodeIdStr === String(currentLocalId) || !nodeDetail || typeof nodeDetail !== 'object') continue;
          const nodeName = nodesRef.current.find(n => String(n.id) === nodeIdStr)?.name ?? 'remote node';
          for (const [stack, info] of Object.entries(nodeDetail)) {
            if (info?.checkStatus !== 'failed' && info?.checkStatus !== 'partial') continue;
            failures.push({ stack: `${stack} (${nodeName})`, reason: info.lastError ?? null });
          }
        }
        failures.sort((a, b) => a.stack.localeCompare(b.stack));
        for (const [stack, info] of Object.entries(localDetail)) {
          if (info.checkStatus !== 'partial' || !info.hasUpdate) continue;
          if ((info.services ?? []).some(service => service.checkStatus === 'ok' && service.hasUpdate)) {
            confirmedLocalPartialStacks.add(stack);
          }
        }
        hiddenLocalStacks = new Set(localFailures
          .map(f => f.stack)
          .filter(stack => !confirmedLocalPartialStacks.has(stack)));
        // A node that does not record a decision (an older remote) shows no
        // note rather than an assumed allow.
        for (const [nodeIdStr, nodeDetail] of Object.entries(fleetDetail)) {
          if (!nodeDetail || typeof nodeDetail !== 'object') continue;
          for (const [stack, info] of Object.entries(nodeDetail)) {
            const policy = readUnattendedPolicy(info?.unattendedPolicy);
            if (policy) unattendedByNodeStack.set(`${nodeIdStr}::${stack}`, policy);
          }
        }
        setCheckFailures(failures);
      } else {
        // Clear stale failures rather than persist them across a load, but log:
        // an empty advisory must not silently stand in for "detail unavailable".
        console.error('[AutoUpdateReadiness] /image-updates/fleet/detail failed:', detailRes.status);
        setCheckFailures([]);
      }

      const tasks: ScheduledTask[] = tasksRes.ok ? await tasksRes.json() : [];
      // A stack is "covered" by an enabled action='update' row when either
      // a per-stack row targets it or a fleet row targets its node. We pick
      // the earliest next-run covering task so the readiness card renders
      // the next-run time accurately for both shapes.
      const taskByNodeStack = new Map<string, ScheduledTask>();
      const fleetTaskByNode = new Map<number, ScheduledTask>();
      for (const t of tasks) {
        if (!t.enabled) continue;
        // The fetch URL filters on action=update; this guard makes the
        // coverage check robust against a future regression there.
        if (t.action !== 'update') continue;
        const taskNodeId = t.node_id ?? localNodeId;
        if (taskNodeId == null) continue;
        if (t.target_type === 'fleet') {
          const existing = fleetTaskByNode.get(taskNodeId);
          if (!existing || (t.next_run_at ?? Infinity) < (existing.next_run_at ?? Infinity)) {
            fleetTaskByNode.set(taskNodeId, t);
          }
        } else if (t.target_type === 'stack' && t.target_id) {
          const key = `${taskNodeId}::${t.target_id}`;
          const existing = taskByNodeStack.get(key);
          if (!existing || (t.next_run_at ?? Infinity) < (existing.next_run_at ?? Infinity)) {
            taskByNodeStack.set(key, t);
          }
        }
      }

      const flatPairs: { nodeId: number; stack: string }[] = [];
      const initialGroups: NodeGroup[] = [];
      const currentNodes = nodesRef.current;
      for (const [nodeIdStr, stackMap] of Object.entries(fleetStatus)) {
        const nodeId = Number(nodeIdStr);
        const node = currentNodes.find(n => n.id === nodeId);
        if (!node) continue;
        // The fleet map is confirmed-only, but a partial row can carry a
        // confirmed service update. Include those from the detail response so
        // the card stays visible beside the incomplete-check advisory.
        const effectiveStackMap = node.type === 'local'
          ? {
            ...stackMap,
            ...Object.fromEntries([...confirmedLocalPartialStacks].map(stack => [stack, true])),
          }
          : stackMap;
        const stacks = Object.entries(effectiveStackMap)
          .filter(([stack, hasUpdate]) =>
            hasUpdate && !(node.type === 'local' && hiddenLocalStacks.has(stack)),
          )
          .map(([stack]) => stack)
          .sort();
        if (stacks.length === 0) continue;
        const cards: StackCard[] = stacks.map(stack => {
          flatPairs.push({ nodeId, stack });
          const stackTask = taskByNodeStack.get(`${nodeId}::${stack}`) ?? null;
          const fleetTask = fleetTaskByNode.get(nodeId) ?? null;
          // Prefer whichever covering task fires next.
          // Earliest next-run wins; on a tie, the per-stack row beats the
          // fleet row so the user sees the more specific schedule.
          const scheduledTask = stackTask && fleetTask
            ? ((stackTask.next_run_at ?? Infinity) <= (fleetTask.next_run_at ?? Infinity) ? stackTask : fleetTask)
            : (stackTask ?? fleetTask);
          return {
            stack,
            nodeId,
            preview: null,
            previewLoaded: false,
            scheduledTask,
            applying: false,
            applyingService: null,
            autoUpdateEnabled: scheduledTask !== null,
            verificationNote: null,
            unattendedPolicy: unattendedByNodeStack.get(`${nodeId}::${stack}`) ?? null,
          };
        });
        initialGroups.push({
          nodeId,
          nodeName: node.name,
          nodeType: node.type,
          cards,
        });
      }
      initialGroups.sort((a, b) => {
        if (a.nodeType !== b.nodeType) return a.nodeType === 'local' ? -1 : 1;
        return a.nodeName.localeCompare(b.nodeName);
      });

      if (token !== loadTokenRef.current) return;
      setGroups(initialGroups);
      // The fleet answer is in and the count is known; the per-stack previews
      // only refine how each card reads, so the headline no longer has to wait
      // for them (and must not call the load unavailable while they are pending).
      setHasAnswered(true);
      // Resolve service-scoped-update capability for every node in this fleet
      // view (not just the active one) so per-service Apply can gate on each
      // card's own node; skips nodes whose meta is already cached.
      for (const g of initialGroups) {
        void refreshNodeMeta(g.nodeId);
      }

      const previews = await Promise.all(
        flatPairs.map(async ({ nodeId, stack }) => {
          try {
            const result = await fetchUpdatePreview(stack, {
              fetchImpl: (path, init) => fetchForNode(path, nodeId, init),
            });
            if (!result.ok || !result.preview) return null;
            return result.preview as UpdatePreview;
          } catch {
            return null;
          }
        }),
      );
      if (token !== loadTokenRef.current) return;

      const previewByKey = new Map<string, UpdatePreview | null>();
      flatPairs.forEach((pair, idx) => {
        previewByKey.set(`${pair.nodeId}::${pair.stack}`, previews[idx]);
      });

      const previewAdvisory: { stack: string; reason: string | null }[] = [];
      const groupsWithPreview = initialGroups
        .map(g => {
          const cards: StackCard[] = [];
          for (const c of g.cards) {
            const preview = previewByKey.get(`${c.nodeId}::${c.stack}`) ?? null;
            if (isVerificationOnlyPreview(preview)) {
              previewAdvisory.push({
                stack: g.nodeType === 'remote' ? `${c.stack} (${g.nodeName})` : c.stack,
                reason: preview?.summary.verification_error ?? 'Digest verification failed',
              });
              continue;
            }
            // Sticky fleet booleans can outlive a successful no-update preview.
            // Drop those cards without treating them as check failures.
            if (isClearedUpdatePreview(preview)) continue;
            // A legacy preview (missing verification_failed entirely) is kept
            // rather than cleared, but that alone renders as a pending card
            // with nothing to explain it; flag why in the advisory too. Skip
            // this when the preview is already actionable on its own terms
            // (the remote's own has_update/rebuild_available): the card
            // already speaks for itself, and pairing it with "could not be
            // checked" would contradict the Apply affordance right next to it.
            if (isLegacyPreview(preview) && !isActionableUpdatePreview(preview)) {
              previewAdvisory.push({
                stack: g.nodeType === 'remote' ? `${c.stack} (${g.nodeName})` : c.stack,
                reason: 'This node\'s preview predates digest verification reporting',
              });
            }
            cards.push({ ...c, preview, previewLoaded: true });
          }
          return { ...g, cards };
        })
        .filter(g => g.cards.length > 0);

      if (previewAdvisory.length > 0) {
        setCheckFailures(prev => {
          const byStack = new Map(prev.map(f => [f.stack, f]));
          for (const entry of previewAdvisory) {
            if (!byStack.has(entry.stack)) byStack.set(entry.stack, entry);
          }
          return [...byStack.values()].sort((a, b) => a.stack.localeCompare(b.stack));
        });
      }

      setGroups(groupsWithPreview);
    } catch (err) {
      if (token !== loadTokenRef.current) return;
      toast.error((err as Error)?.message || 'Failed to load readiness');
    } finally {
      if (token === loadTokenRef.current) {
        setLoading(false);
        setHasLoaded(true);
      }
    }
  }, [localNodeId, refreshNodeMeta]);

  // Detection-cadence status for the control instance (localOnly): the readiness
  // list is fleet-wide, but the cadence shown by the card is this instance's own
  // scanner, configured in Settings. Each node runs its own scanner.
  const loadCadence = useCallback(async (): Promise<ImageUpdateStatus | null> => {
    const token = ++cadenceTokenRef.current;
    try {
      const res = await apiFetch('/image-updates/status', { localOnly: true });
      if (!res.ok) return null;
      const data = await res.json() as ImageUpdateStatus;
      // Drop the result if a newer cadence load started, or the view unmounted,
      // while this one was in flight.
      if (token === cadenceTokenRef.current) setCadence(data);
      return data;
    } catch (e) {
      console.error('[AutoUpdate] failed to load image-update cadence status', e);
      return null;
    }
  }, []);

  const cancelSettlementPoll = useCallback(() => {
    settleTokenRef.current++;
    pollActiveRef.current = false;
    settleDeadlineRef.current = 0;
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  /**
   * Read the scanner status until the manual Recheck settles, then reload the
   * rows. Rows alone cannot show an aborted scan: a discovery failure leaves
   * them unchanged, so a view that reloaded only rows would keep the previous
   * verdict (and the running indicator) indefinitely.
   *
   * Every exit is explicit. A status that never stops checking before the
   * deadline, or one that cannot be read, becomes the unknown state rather than
   * leaving "checking now" on screen. A late answer after the token changed (a
   * node list change or unmount) writes nothing and starts no load.
   */
  const pollScanSettlement = useCallback(async function poll(): Promise<void> {
    refreshTimerRef.current = null;
    const token = settleTokenRef.current;
    if (!mountedRef.current) return;
    const status = await loadCadence();
    if (!mountedRef.current || token !== settleTokenRef.current) return;
    const stillChecking = status?.checking === true;
    if (stillChecking && Date.now() < settleDeadlineRef.current) {
      refreshTimerRef.current = setTimeout(() => {
        void poll();
      }, RECHECK_SETTLE_POLL_INTERVAL_MS);
      return;
    }
    settleDeadlineRef.current = 0;
    pollActiveRef.current = false;
    setSettleUnknown(status === null || stillChecking);
    if (!mountedRef.current) return;
    await loadReadiness();
  }, [loadCadence, loadReadiness]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (nodesSignature === '') return;
    loadReadiness();
    void loadCadence();
    return () => {
      const wasPolling = pollActiveRef.current;
      // Invalidate any in-flight fetch and cancel pending refresh timers on
      // unmount or when the node list changes.
      loadTokenRef.current++;
      cadenceTokenRef.current++;
      cancelSettlementPoll();
      // A node list change ends the poll that was reading the old list. The
      // status it was following may belong to a node that is no longer shown,
      // so record unknown instead of leaving "checking now" behind. An unmount
      // is handled by mountedRef and must not set state.
      if (wasPolling && mountedRef.current) setSettleUnknown(true);
    };
  }, [loadReadiness, loadCadence, nodesSignature, cancelSettlementPoll]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await apiFetch('/image-updates/fleet/refresh', { method: 'POST', localOnly: true });
      if (!res.ok) {
        toast.error('Failed to trigger refresh');
        return;
      }
      const data = await res.json() as { triggered: number[]; rateLimited: number[]; failed: number[] };
      const tCount = data.triggered.length;
      const rCount = data.rateLimited.length;
      const fCount = data.failed.length;
      // Re-seed the cadence strip so the manual-cooldown countdown reflects the
      // recheck we just fired.
      void loadCadence();
      if (tCount > 0) {
        toast.success(`Rechecking ${tCount} ${tCount === 1 ? 'node' : 'nodes'}...`);
      }
      if (rCount > 0) {
        toast.warning(`${rCount} ${rCount === 1 ? 'node is' : 'nodes are'} rate-limited; try again shortly`);
      }
      if (fCount > 0) {
        toast.error(`${fCount} ${fCount === 1 ? 'node' : 'nodes'} failed to refresh`);
      }
      if (tCount === 0 && rCount === 0 && fCount === 0) {
        toast.info('No reachable nodes to refresh');
        return;
      }
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      // A new Recheck supersedes any poll still reading the previous one. Start
      // from a clean known-checking state, then move to unknown only if the
      // status cannot settle before the deadline.
      settleTokenRef.current++;
      setSettleUnknown(false);
      pollActiveRef.current = true;
      settleDeadlineRef.current = Date.now() + RECHECK_SETTLE_LIMIT_MS;
      refreshTimerRef.current = setTimeout(() => {
        void pollScanSettlement();
      }, RECHECK_SETTLE_POLL_MS);
    } catch (err) {
      toast.error((err as Error)?.message || 'Failed to trigger refresh');
    } finally {
      setRefreshing(false);
    }
  }, [pollScanSettlement, loadCadence]);

  const { mode: viewMode, setMode: setViewMode } = useReadinessViewMode();
  // A fast first answer never flashes the skeleton; the min-h wrapper holds the pane open until the data lands.
  // It ends when the first load settles or its rows arrive (their previews may still be fetching), so later reloads over an empty list keep the empty state.
  const firstLoad = loading && !hasLoaded && groups.length === 0;
  const { showBusy: showSkeleton } = useVisualBusy(firstLoad);
  // Nothing has been counted yet: the first attempt is in flight, or it settled
  // without an answer (a failed load), which is an unknown state, not an empty one.
  // A reload after that failure keeps the unavailable verdict until one answers.
  const unanswered: 'checking' | 'unavailable' | undefined = hasAnswered
    ? undefined
    : firstLoad ? 'checking' : 'unavailable';

  // Nodes that advertise service-scoped updates, resolved per node (not just
  // the active one) since this view spans the whole fleet.
  const serviceScopedNodeIds = useMemo(
    () => new Set(
      Array.from(nodeMeta.entries())
        .filter(([, meta]) => meta.capabilities.includes(SERVICE_SCOPED_UPDATE_CAPABILITY))
        .map(([id]) => id),
    ),
    [nodeMeta],
  );

  const handleApplyService = useCallback(async (stack: string, nodeId: number, serviceName: string) => {
    const setCardField = (predicate: (c: StackCard) => boolean, patch: Partial<StackCard>) =>
      setGroups(prev => prev.map(g => ({
        ...g,
        cards: g.cards.map(c => predicate(c) ? { ...c, ...patch } : c),
      })));

    setCardField(c => c.stack === stack && c.nodeId === nodeId, { applyingService: serviceName });
    const loadingId = toast.loading(`Applying update to "${serviceName}" in ${stack}...`);
    try {
      await runWithLog({ stackName: stack, action: 'update', nodeId, serviceName }, async (started, ds) => {
        await started;
        const result = await requestServiceUpdate({
          nodeId, stackName: stack, serviceName, mode: 'update', deploySessionId: ds,
        });
        if (!result.ok) {
          if (result.endpointRefusal) {
            const refusal = result.endpointRefusal;
            toast.error(result.error, {
              action: {
                label: 'Open stack editor',
                onClick: () => { openEndpointRefusalInEditor(nodeId, stack, refusal); },
              },
            });
          } else if (result.policyRefusal) {
            // Same shared handler the editor uses; this view has no Compose
            // file, so its action opens the editor at the stack.
            toastUpdatePolicyRefusal(result.policyRefusal, { nodeId, stackName: stack, inEditor: false });
          } else {
            toast.error(result.error);
          }
          return { ok: false as const, errorMessage: result.error };
        }
        if (result.recheckWarning) toast.info(result.recheckWarning);
        if (result.healthGateId && result.observing) {
          toast.info(`Service "${serviceName}" updated. Verifying health...`);
        } else {
          toast.success(`Service "${serviceName}" updated successfully`);
        }
        // Reload authoritative preview so summary / Apply affordances stay accurate.
        try {
          const result = await fetchUpdatePreview(stack, {
            fetchImpl: (path, init) => fetchForNode(path, nodeId, init),
          });
          if (result.ok && result.preview) {
            const next = result.preview as UpdatePreview;
            if (isAuthoritativeNegativePreview(next)) {
              setGroups(prev => prev
                .map(g => g.nodeId === nodeId
                  ? { ...g, cards: g.cards.filter(c => c.stack !== stack) }
                  : g)
                .filter(g => g.cards.length > 0));
            } else {
              setCardField(c => c.stack === stack && c.nodeId === nodeId, { preview: next, previewLoaded: true });
            }
          } else {
            console.error(`[AutoUpdateReadinessView] post-apply update-preview failed (${result.status})`);
          }
        } catch (err) {
          console.error('[AutoUpdateReadinessView] post-apply update-preview refresh failed', err);
        }
        return {
          ok: true as const,
          healthGateId: result.observing ? result.healthGateId : null,
          recoveryId: result.recoveryId,
        };
      });
    } catch (err) {
      toast.error((err as Error)?.message || 'Update failed');
    } finally {
      toast.dismiss(loadingId);
      setCardField(c => c.stack === stack && c.nodeId === nodeId, { applyingService: null });
    }
  }, [runWithLog]);

  const handleApply = useCallback(async (stack: string, nodeId: number) => {
    const setCardField = (predicate: (c: StackCard) => boolean, patch: Partial<StackCard>) =>
      setGroups(prev => prev.map(g => ({
        ...g,
        cards: g.cards.map(c => predicate(c) ? { ...c, ...patch } : c),
      })));
    const matchCard = (c: StackCard) => c.stack === stack && c.nodeId === nodeId;
    const removeCard = () => setGroups(prev => prev
      .map(g => g.nodeId === nodeId
        ? { ...g, cards: g.cards.filter(c => c.stack !== stack) }
        : g)
      .filter(g => g.cards.length > 0));
    const retainPreviewFailed = () => setCardField(matchCard, {
      applying: false,
      preview: null,
      previewLoaded: true,
      verificationNote: null,
    });
    const retainUncertain = (note: string) => setCardField(matchCard, {
      applying: false,
      preview: null,
      previewLoaded: true,
      verificationNote: note,
    });

    setCardField(matchCard, { applying: true, verificationNote: null });
    const loadingId = toast.loading(`Applying update to ${stack}...`);
    try {
      // The shared update executor tells the operator how it ended; this view
      // only reconciles its card.
      const update = await updateStack({ nodeId, stackName: stack });
      if (!update.ok) {
        setCardField(matchCard, { applying: false });
        return;
      }
      const recheckWarning = update.recheckWarning;

      // Authoritative live preview decides card removal. When it disagrees with
      // a backend recheckWarning (preview cleared, persisted check uncertain),
      // keep an uncertain card so Fleet does not diverge from the sidebar.
      try {
        const previewRes = await fetchForNode(
          `/stacks/${encodeURIComponent(stack)}/update-preview`,
          nodeId,
        );
        if (!previewRes.ok) {
          retainPreviewFailed();
          return;
        }
        const next = await previewRes.json() as UpdatePreview;
        if (typeof next?.summary?.has_update !== 'boolean') {
          retainPreviewFailed();
          return;
        }
        // Drop only when the live preview proves nothing remains (tag-only
        // advisories stay pending via isClearedUpdatePreview).
        const cleared = isAuthoritativeNegativePreview(next) || isClearedUpdatePreview(next);
        if (!cleared) {
          if (next.summary.has_update && !recheckWarning) {
            toast.info(
              'The update command completed, but Sencho still detects an available image update.',
            );
          }
          setCardField(matchCard, {
            applying: false,
            preview: next,
            previewLoaded: true,
            verificationNote: recheckWarning ?? null,
          });
          return;
        }
        if (recheckWarning) {
          retainUncertain(recheckWarning);
          return;
        }
        removeCard();
      } catch (previewErr) {
        console.error('[AutoUpdate] post-Apply preview reconciliation failed', previewErr);
        retainPreviewFailed();
      }
    } finally {
      toast.dismiss(loadingId);
    }
  }, [updateStack]);

  const flatCards = useMemo(() => groups.flatMap(g => g.cards), [groups]);
  const { total, ready } = useMemo(() => {
    const t = flatCards.length;
    // Schedule-covered and actionable (confirmed update/rebuild, not blocked),
    // and not a stack the recorded policy keeps the schedule from touching.
    const r = flatCards.filter(c =>
      c.autoUpdateEnabled
      && !isPolicySkipped(c.unattendedPolicy)
      && c.previewLoaded
      && c.preview !== null
      && isActionableUpdatePreview(c.preview),
    ).length;
    return { total: t, ready: r };
  }, [flatCards]);

  // A node-level scan abort leaves the saved rows untouched, so it is not a
  // stack failure. Surface it beside them so the board cannot read as freshly
  // and successfully checked. A Recheck that timed out or lost its poll has no
  // answer at all: say so instead of leaving the running indicator up.
  const settleUnknownFailure = settleUnknown
    ? {
      reason: 'The last image update check did not report a result, so its status is unknown. Recheck again to confirm.',
      at: null,
    }
    : null;
  const scanFailure = cadence?.lastCheckError
    ? { reason: cadence.lastCheckError, at: cadence.lastCheckErrorAt ?? null }
    : settleUnknownFailure;
  const unresolvedChecks = checkFailures.length > 0 || scanFailure !== null || settleUnknown;

  const showPartialBanner = reachableNodeCount != null
    && onlineNodeCount > 0
    && reachableNodeCount < onlineNodeCount;

  if (isMobile) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        {/* Mobile has no idle tone, so the unknown state stays off success green:
            brand, pulsed while checking; warning once the attempt has failed. */}
        <Masthead
          kicker="fleet · updates"
          state={cadence?.enabled === false
            ? 'Disabled'
            : unanswered === 'checking'
              ? 'Checking'
              : unanswered === 'unavailable'
                ? 'Unavailable'
                : total === 0
                  ? (unresolvedChecks ? 'No verified updates' : 'Up to date')
                  : `${total} pending`}
          stateTone={cadence?.enabled === false || unanswered === 'checking'
            ? 'brand'
            : unanswered === 'unavailable'
              ? 'warning'
              : total === 0 && checkFailures.length === 0 ? 'success' : 'warning'}
          live={cadence?.enabled !== false && (unanswered === 'checking' || total > 0)}
          meta={cadence?.enabled === false
            ? 'image update detection off'
            : unanswered
              ? undefined
              : total > 0
                ? `${ready} ready · ${total - ready} in review`
                : (unresolvedChecks ? 'some checks unresolved' : 'all stacks current')}
          right={headerActions}
        />
        <div className="flex-1 min-h-0 overflow-y-auto p-4 [&>*+*]:mt-4">
          <div className="flex justify-end">
            {canRefreshFleet && (
              <RecheckButton compact refreshing={refreshing} onClick={handleRefresh} disabled={cadence?.enabled === false} />
            )}
          </div>
          <CadenceStrip cadence={cadence} settleUnknown={settleUnknown} />

          {showPartialBanner && (
            <div className="font-mono text-[11px] text-stat-subtitle">
              {reachableNodeCount} of {onlineNodeCount} nodes reachable. Unreachable nodes are not shown.
            </div>
          )}
          <CheckFailuresNotice failures={checkFailures} scanFailure={scanFailure} />
          {firstLoad ? (
            <div className="min-h-[320px]">
              {showSkeleton && <ReadinessLoadingSkeleton layout="phone" />}
            </div>
          ) : groups.length === 0 ? (
            <ReadinessEmptyState
              detectionDisabled={cadence?.enabled === false}
              unavailable={unanswered === 'unavailable'}
              unresolvedChecks={unresolvedChecks}
              centered
            />
          ) : (
            groups.map(group => (
              <MobileNodeSection
                key={group.nodeId}
                group={group}
                canServiceUpdate={serviceScopedNodeIds.has(group.nodeId)}
                onApply={handleApply}
                onApplyService={handleApplyService}
              />
            ))
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6 p-6 max-w-[1600px] mx-auto w-full">
      <ReadinessHero
        total={total}
        ready={ready}
        nodeCount={groups.length}
        refreshing={refreshing}
        onRefresh={handleRefresh}
        canRefresh={canRefreshFleet}
        unresolvedChecks={unresolvedChecks}
        detectionDisabled={cadence?.enabled === false}
        unanswered={unanswered}
      />

      <CadenceStrip cadence={cadence} className="-mt-3 pl-7" settleUnknown={settleUnknown} />

      {showPartialBanner && (
        <div className="font-mono text-[11px] text-stat-subtitle/90 -mt-3 pl-7">
          {reachableNodeCount} of {onlineNodeCount} nodes reachable. Unreachable nodes are not shown.
        </div>
      )}

      <CheckFailuresNotice failures={checkFailures} scanFailure={scanFailure} />

      {firstLoad ? (
        <div className="min-h-[320px]">
          {showSkeleton && <ReadinessLoadingSkeleton layout={viewMode} />}
        </div>
      ) : groups.length === 0 ? (
        <ReadinessEmptyState
          detectionDisabled={cadence?.enabled === false}
          unavailable={unanswered === 'unavailable'}
          unresolvedChecks={unresolvedChecks}
        />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex justify-end">
            <SegmentedControl
              ariaLabel="Update view"
              value={viewMode}
              onChange={setViewMode}
              options={[
                { value: 'table', label: 'Table' },
                { value: 'cards', label: 'Cards' },
              ]}
            />
          </div>
          {viewMode === 'table' ? (
            <ReadinessTable
              groups={groups}
              serviceScopedNodeIds={serviceScopedNodeIds}
              onApply={handleApply}
              onApplyService={handleApplyService}
            />
          ) : (
            <div className="flex flex-col gap-8">
              {groups.map(group => (
                <NodeGroupSection
                  key={group.nodeId}
                  group={group}
                  canServiceUpdate={serviceScopedNodeIds.has(group.nodeId)}
                  onApply={handleApply}
                  onApplyService={handleApplyService}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function AutoUpdateReadinessView(props: AutoUpdateReadinessProps = {}) {
  return <AutoUpdateReadinessContent {...props} />;
}
