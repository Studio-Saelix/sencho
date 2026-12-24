import {
  Modal,
  ModalDestructiveHeader,
  ModalBody,
  ModalFooter,
} from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { SeverityChip } from '@/components/VulnerabilityScanSheet';
import type { VulnSeverity } from '@/types/security';
import { buildEvidenceLines, candidateEvidenceFor, shortDigest } from './policyBlockEvidence';
import { hitTarget } from '@/lib/hit-target';

/** Risk inputs a deploy gate can block on; mirrors the backend reason set. */
export type PolicyBlockReason = 'severity' | 'kev' | 'fixable';

export interface PolicyBlockViolation {
  imageRef: string;
  severity: VulnSeverity | string;
  criticalCount: number;
  highCount: number;
  kevCount: number;
  fixableCount: number;
  /** Which inputs matched (empty when the image could not be evaluated). */
  reasons: PolicyBlockReason[];
  scanId: number;
  /**
   * The platform variant this row is about, when the gate resolved or tried to
   * resolve a registry candidate. One ref shared by services with different
   * `platform:` overrides has one row per variant, so the row pairs with its own
   * evidence record.
   */
  platform?: string | null;
  /** Set when the gate blocked because the image could not be evaluated, which
   *  covers a scan or parse failure and an evaluation that threw. The message
   *  names which, so the row's subtitle does not have to distinguish them. */
  error?: string;
}

/** One configured rule the gate applied to one piece of evidence. */
export interface PolicyBlockEvidenceApplication {
  source: string;
  state: string;
  outcome: 'allow' | 'warn' | 'block';
  rule: string;
  /** Present when the application is about one image rather than the whole node. */
  target?: string;
  /** The platform variant of `target` the application is about, when known. */
  platform?: string | null;
}

/** One piece of evidence the gate obtained, or failed to. */
export interface PolicyBlockEvidenceRecord {
  source: string;
  state: string;
  target: string;
  collectedAt?: number | null;
  reason?: string;
  /** The image digest this evidence is bound to (the index digest for a candidate). */
  digest?: string | null;
  /**
   * Which image the evidence describes. `candidate` is the registry image an
   * update or first deploy would pull, resolved before anything is pulled; `installed` is the
   * one already on the node. Absent on older payloads, which only ever described
   * the installed image.
   */
  subject?: 'installed' | 'candidate';
  /** The exact manifest that was scanned (the platform child of an index). */
  platformDigest?: string | null;
  /** The platform the candidate was resolved for. */
  platform?: string | null;
  /** Trivy vulnerability-database build time the findings came from. */
  databaseUpdatedAt?: number | null;
}


export interface PolicyBlockPayload {
  error: string;
  policy:
    | {
        id: number;
        name: string;
        maxSeverity: string;
        // Active inputs (0/1). Absent on older control payloads, where the
        // dialog falls back to severity-only wording.
        blockOnSeverity?: number;
        blockOnKev?: number;
        blockOnFixable?: number;
      }
    | null;
  violations: PolicyBlockViolation[];
  /**
   * Why the gate lacked the evidence it needed, and which setting turned that
   * into a refusal. Absent on older control payloads and whenever the block was
   * a genuine policy match, which needs no explanation beyond the findings.
   */
  evidence?: {
    outcome: 'allow' | 'warn' | 'block';
    summary: string;
    records?: PolicyBlockEvidenceRecord[];
    applications?: PolicyBlockEvidenceApplication[];
  };
}

const REASON_LABEL: Record<PolicyBlockReason, string> = {
  severity: 'Severity',
  kev: 'KEV',
  fixable: 'Fixable',
};


/** Plain-language list of the inputs a policy blocks on, for the dialog copy. */
function describePolicyInputs(policy: PolicyBlockPayload['policy']): string {
  if (!policy) return 'its scan policy conditions';
  const parts: string[] = [];
  if (policy.blockOnSeverity) parts.push(`severity at or above ${policy.maxSeverity}`);
  if (policy.blockOnKev) parts.push('a known-exploited CVE (KEV)');
  if (policy.blockOnFixable) parts.push('a fixable Critical/High finding');
  // Older payloads omit the flags entirely; describe the severity threshold.
  return parts.length > 0 ? parts.join(', ') : `severity at or above ${policy.maxSeverity}`;
}

/** The only stack operations the backend scan-policy gate can reject. */
export type PolicyBlockableAction = 'deploy' | 'update' | 'rollback';

/** What the operator is told about the operation the bypass would run. */
const OPERATION_COPY: Record<PolicyBlockableAction, {
  title: string;
  /** The operation as a noun, as in "This deploy was not stopped". */
  noun: string;
  /** The plural, as in "Policy X blocks deploys on". */
  plural: string;
  again: string;
  bypass: string;
  bypassing: string;
}> = {
  deploy: { title: 'Deploy', noun: 'deploy', plural: 'deploys', again: 'deploy again', bypass: 'Deploy anyway', bypassing: 'Deploying…' },
  update: { title: 'Update', noun: 'update', plural: 'updates', again: 'update again', bypass: 'Update anyway', bypassing: 'Updating…' },
  rollback: { title: 'Rollback', noun: 'rollback', plural: 'rollbacks', again: 'roll back again', bypass: 'Roll back anyway', bypassing: 'Rolling back…' },
};

interface PolicyBlockDialogProps {
  open: boolean;
  payload: PolicyBlockPayload | null;
  stackName: string;
  /** The operation that was blocked, which is also the one the bypass runs. */
  action: PolicyBlockableAction;
  canBypass: boolean;
  /** Whether the viewer may change the Evidence availability settings the block points at. */
  canEditSettings: boolean;
  bypassing: boolean;
  onClose: () => void;
  /**
   * Open the Evidence availability settings on the node the block came from.
   * Returns false when nothing could be started, so the explanation stays up.
   */
  onOpenSettings: () => boolean;
  onBypass: () => void;
}

const KNOWN_SEVERITIES: VulnSeverity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'];

function normalizeSeverity(value: string): VulnSeverity {
  const upper = value.toUpperCase();
  return (KNOWN_SEVERITIES as string[]).includes(upper) ? (upper as VulnSeverity) : 'UNKNOWN';
}

export function PolicyBlockDialog({
  open,
  payload,
  stackName,
  action,
  canBypass,
  canEditSettings,
  bypassing,
  onClose,
  onOpenSettings,
  onBypass,
}: PolicyBlockDialogProps) {
  const copy = OPERATION_COPY[action];
  const policyName = payload?.policy?.name ?? 'policy';
  const inputsText = describePolicyInputs(payload?.policy ?? null);
  const violations = payload?.violations ?? [];
  // Anything the gate could not obtain is worth explaining. Applications name
  // the configured rule that produced the outcome; records cover a state no
  // policy governs, such as partial evidence the gate fails closed on by
  // definition. Together they mean the dialog never shows a bare refusal.
  const evidenceLines = buildEvidenceLines(payload?.evidence);
  // A payload can carry both a genuine match and an evidence gap. The gap is
  // still worth naming, but the "not a proven vulnerability" sentence is a claim
  // about the whole block and is false when any image matched on the merits.
  const genuineCount = violations.filter((v) => !v.error).length;
  const hasGenuineViolation = genuineCount > 0;
  // A setting governs the block only when a rule that refused was applied. An
  // evaluation that threw after a completed scan has no rule, and a rule that
  // allowed or warned did not stop anything, so pointing at the settings would
  // send the operator to a control that changes nothing for this block.
  const governedBySetting = (payload?.evidence?.applications ?? []).some((a) => a.outcome === 'block');

  // The block records the node the operation was sent to, which may no longer be
  // the active node, so the shell opens the settings on that node. The dialog
  // closes once the shell has started that navigation; when it could not start
  // (the node is gone) the explanation stays up beside the shell's error. A
  // navigation the operator then declines, such as discarding unsaved edits, is
  // theirs to decline.
  const openEvidenceSettings = () => {
    if (onOpenSettings()) onClose();
  };

  return (
    <Modal open={open} onOpenChange={(next) => { if (!next) onClose(); }} size="xl">
      <ModalDestructiveHeader
        kicker={`${stackName.toUpperCase()} · SCAN POLICY · BLOCKED`}
        title={`${copy.title} blocked by security policy`}
        description={`Policy ${policyName} blocks ${copy.plural} on ${inputsText}.`}
      />
      <ModalBody>
        <p className="text-sm text-muted-foreground">
          Policy <span className="font-medium text-foreground">{policyName}</span> blocks {copy.plural}{' '}
          on <span className="font-medium text-foreground">{inputsText}</span>.{' '}
          {hasGenuineViolation
            ? // Counted over the genuine matches only. On a mixed payload the
              // remaining rows are evidence placeholders, which did not trigger
              // anything on the merits.
              `The following ${genuineCount === 1 ? 'image' : `${genuineCount} images`} triggered the block.`
            : `No image was found to match those conditions. The ${copy.noun} was stopped because the images could not be checked against them.`}
        </p>
        <div className="border border-glass-border bg-card/60 shadow-card-bevel divide-y divide-glass-border">
          {violations.length === 0 ? (
            <div className="px-4 py-3 text-sm text-muted-foreground">
              No violation details were returned. Check the scan history for this stack for more context.
            </div>
          ) : (
            violations.map((v) => {
              // The image this operation would pull, when the gate resolved it.
              // Shown under the authored tag so the operator can see which new
              // image was evaluated instead of the one already on the node.
              // An error row with no platform could not name a variant (an
              // invalid or unknown override). Falling back to another variant's
              // record would label it with an image it never evaluated.
              const candidate = v.error && !v.platform
                ? null
                : candidateEvidenceFor(payload?.evidence, v.imageRef, v.platform);
              const candidateDigest = shortDigest(candidate?.digest);
              return (
              <div key={`${v.imageRef}-${v.platform ?? ''}-${v.scanId}-${v.error ?? ''}`} className="px-4 py-3 flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="font-mono text-sm truncate">{v.imageRef}</div>
                  {candidateDigest && (
                    <div className="font-mono text-[10px] text-stat-subtitle mt-0.5">
                      New image {candidateDigest}
                      {candidate?.platform ? ` · ${candidate.platform}` : ''}
                    </div>
                  )}
                  {v.error ? (
                    <>
                      <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle">
                        Could not be evaluated
                      </div>
                      <div className="text-xs text-muted-foreground mt-1 break-words">{v.error}</div>
                    </>
                  ) : (
                    <>
                      <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle tabular-nums">
                        {v.criticalCount} critical &middot; {v.highCount} high
                        {v.kevCount > 0 && <> &middot; {v.kevCount} KEV</>}
                        {v.fixableCount > 0 && <> &middot; {v.fixableCount} fixable</>}
                      </div>
                      {(v.reasons ?? []).length > 0 && (
                        <div className="flex flex-wrap gap-1 mt-1.5">
                          {(v.reasons ?? []).map((r) => (
                            <Badge key={r} variant="destructive" className="text-[10px]">
                              {REASON_LABEL[r]}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
                <SeverityChip severity={normalizeSeverity(String(v.severity))} />
              </div>
              );
            })
          )}
        </div>
        {violations.some((v) => v.error) && (
          <p className="text-sm text-muted-foreground mt-3">
            {hasGenuineViolation
              ? // On a mixed payload this banner is additional context, not the
                // reason for the block, and saying otherwise would be the same
                // false whole-block claim the paragraph above avoids. Said as two
                // facts the operator can act on rather than one about what the
                // block "may rest on": which images are unevaluated, and that the
                // counts above do not cover them. "Unevaluated" rather than
                // "unscanned" because a row here also covers an image whose scan
                // completed and whose policy evaluation failed, and calling that a
                // scan failure would point at the wrong thing. The recovery hint
                // still applies either way.
                `Some images could not be evaluated. They are listed above without a finding count, so the counts above do not cover them. Resolve the failure and ${copy.again}, or bypass if you accept the risk.`
              : // "Evaluated" rather than "scanned" for the same reason as the mixed
              // branch: a row here can be a scan that completed and a policy
              // evaluation that threw, and each row above states its own cause.
              `The ${copy.noun} was blocked because the images above could not be evaluated. Resolve the issue above and ${copy.again}, or bypass if you accept the risk.`}
          </p>
        )}
        {evidenceLines.length > 0 && (
          <div className="mt-3 rounded-lg border border-glass-border bg-card/60 shadow-card-bevel px-3 py-2.5">
            <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle">
              Evidence unavailable
            </div>
            <p className="text-xs text-muted-foreground mt-1">
              {hasGenuineViolation
                ? governedBySetting
                  ? `This ${copy.noun} was also affected by missing evidence. Alongside the findings above, the evidence below could not be obtained, and your settings say what to do in that case.`
                  : `This ${copy.noun} was also affected by evidence that could not be checked. Alongside the findings above, see the details below.`
                : governedBySetting
                  ? `This ${copy.noun} was not stopped by a proven vulnerability. It was stopped because the evidence the policy needs could not be obtained, and your settings say what to do in that case.`
                  : `This ${copy.noun} was not stopped by a proven vulnerability. It was stopped because the images could not be evaluated.`}
            </p>
            <ul className="mt-2 space-y-1">
              {evidenceLines.map((line) => (
                <li key={line.key} className="text-xs text-muted-foreground break-words">
                  {line.text}
                </li>
              ))}
            </ul>
            {governedBySetting && (
              <p className="text-xs text-muted-foreground mt-2">
                This setting belongs to the node that ran this {copy.noun}, not to the whole fleet.{' '}
                {canEditSettings ? (
                  <button
                    type="button"
                    onClick={openEvidenceSettings}
                    className={hitTarget('extend', 'font-medium text-brand hover:underline')}
                  >
                    Open Evidence availability &rarr;
                  </button>
                ) : (
                  'An administrator can change it under Evidence availability on the Security page.'
                )}
              </p>
            )}
          </div>
        )}
      </ModalBody>
      <ModalFooter
        secondary={
          <Button variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
        }
        primary={
          canBypass ? (
            <Button
              variant="destructive"
              size="sm"
              disabled={bypassing}
              onClick={(e) => {
                e.preventDefault();
                onBypass();
              }}
            >
              {bypassing ? copy.bypassing : copy.bypass}
            </Button>
          ) : (
            <Button variant="outline" size="sm" disabled>
              Admin required to bypass
            </Button>
          )
        }
      />
    </Modal>
  );
}
