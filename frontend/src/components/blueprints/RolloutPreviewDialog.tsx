import { useEffect, useRef, useState } from 'react';
import { Modal, ModalHeader, ModalBody, ModalFooter } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast-store';
import { GitOpsStatus } from '@/components/gitops/GitOpsStatus';
import { IdentityRow } from '@/components/gitops/GitOpsIdentityRow';
import { ShortId } from '@/components/gitops/GitOpsShortId';
import { GitOpsTargetCard } from '@/components/gitops/GitOpsTargetCard';
import { absentFault, liveSourceFacet } from '@/lib/gitopsState';
import { nameList } from '@/lib/blueprintStatus';
import {
    type ApplyBlueprintResult,
    type BlueprintPreview,
    previewBlueprint,
    applyBlueprint,
} from '@/lib/blueprintsApi';
import {
    approveGitOpsPlacement,
    blueprintApplicationId,
    type GitOpsAuthorityError,
} from '@/lib/gitopsAuthorityApi';

interface RolloutPreviewDialogProps {
    blueprintId: number;
    blueprintName: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onApplied: () => void;
}

/**
 * Whether this preview's confirm is a placement approval rather than an inline
 * apply. A Git-managed Blueprint refuses inline apply outright, so its preview
 * is the reviewed placement plan and the confirm records the decomposed
 * placement approval; an Inline Blueprint keeps the combined Apply flow.
 */
function isGitManagedPreview(preview: BlueprintPreview | null): boolean {
    return preview?.gitops != null && preview.gitops.targetMode === 'blueprint';
}

function isBlueprintPreview(value: unknown): value is BlueprintPreview {
    return typeof value === 'object'
        && value !== null
        && typeof (value as { planFingerprint?: unknown }).planFingerprint === 'string';
}

/**
 * Whether the plan redeploys a node on the strength of this confirm alone. A
 * policy only ever authorizes a check there, so its approval must not be said
 * to cover the redeploy.
 */
function redeploysUnconfirmed(preview: BlueprintPreview): boolean {
    return preview.changes.some(c => c.action === 'redeploy_unconfirmed');
}

/** The nodes an Apply left undone, every one counted, with the first one's reason. */
function skippedNote(outcomes: ApplyBlueprintResult['outcomes']): string {
    const skipped = (outcomes ?? []).filter(o => o.status === 'skipped');
    const explained = skipped.find(o => o.error);
    const names = skipped.length > 1 ? `. Not completed on ${nameList(skipped.map(o => o.nodeName))}` : '';
    return `${names}${explained ? `. ${explained.nodeName}: ${explained.error}` : ''}`;
}

/**
 * The authority that made the plan effective, named as such. The legacy
 * combined approval stays separate from the decomposed authority chips; it is
 * only called combined rather than legacy when the Blueprint has no live
 * application, where it is the whole approval mechanism. A plan covered by a
 * configured policy's placement approval is approved, but calling that a
 * combined approval would be false.
 */
function approvalLabel(preview: BlueprintPreview): string {
    const value = preview.effectiveApproval === 'reapproval_required'
        ? 'reapproval required'
        : preview.effectiveApproval;
    if (preview.approvalAuthority === 'configured_policy') {
        return `placement policy: ${value}${redeploysUnconfirmed(preview) ? ' except redeploys' : ''}`;
    }
    // A hold names why the plan is waiting. Calling that wait a legacy combined
    // approval would point at an authority that is not the one holding it.
    if (preview.approvalHoldReason) return value;
    const hasLiveApplication = preview.gitops != null && preview.gitops.targetMode !== 'not_applicable';
    return hasLiveApplication ? `legacy combined: ${value}` : value;
}

function sectionBorderClass(tone: 'destructive' | 'warning' | 'neutral'): string {
    if (tone === 'destructive') return 'border-destructive/30 bg-destructive/5';
    if (tone === 'warning') return 'border-warning/30 bg-warning/5';
    return 'border-card-border bg-glass-highlight';
}

export function RolloutPreviewDialog({
    blueprintId,
    blueprintName,
    open,
    onOpenChange,
    onApplied,
}: RolloutPreviewDialogProps) {
    const [preview, setPreview] = useState<BlueprintPreview | null>(null);
    const [loading, setLoading] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const onOpenChangeRef = useRef(onOpenChange);
    useEffect(() => { onOpenChangeRef.current = onOpenChange; }, [onOpenChange]);

    useEffect(() => {
        if (!open) {
            setPreview(null);
            setSubmitting(false);
            return;
        }
        let cancelled = false;
        setLoading(true);
        setPreview(null);
        previewBlueprint(blueprintId)
            .then((result) => {
                if (!cancelled) setPreview(result);
            })
            .catch((err) => {
                if (cancelled) return;
                toast.error(err instanceof Error ? err.message : 'Failed to preview rollout');
                onOpenChangeRef.current(false);
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => { cancelled = true; };
    }, [open, blueprintId]);

    const blocked = (preview?.summary.blocker ?? 0) > 0;
    const canConfirm = !!preview && !loading && !submitting && !blocked;
    const gitManaged = isGitManagedPreview(preview);
    // The plan is already effective under a configured policy's own approval, so
    // the reconciler runs it without this dialog. What the confirm adds is the
    // operator taking the decision over, which is what the sentence says.
    const policyApproved = preview != null && preview.approvalAuthority === 'configured_policy';

    async function refreshPreview(): Promise<void> {
        try {
            setPreview(await previewBlueprint(blueprintId));
        } catch (refreshErr) {
            // The preview just confirmed is no longer current and the refresh
            // could not replace it, so there is nothing here left to confirm
            // against. Close rather than leave a stale preview armed behind a
            // re-enabled Confirm button.
            toast.error(refreshErr instanceof Error ? refreshErr.message : 'Failed to refresh preview');
            setPreview(null);
            onOpenChangeRef.current(false);
        }
    }

    async function handleApprovalConfirm(confirmed: BlueprintPreview): Promise<void> {
        try {
            await approveGitOpsPlacement(blueprintApplicationId(blueprintId), {
                planFingerprint: confirmed.planFingerprint,
                actions: confirmed.confirmableActions,
            });
            toast.success('Placement approved');
            onApplied();
            onOpenChange(false);
        } catch (err) {
            const failure = err as GitOpsAuthorityError;
            if (failure.status === 409) {
                if (isBlueprintPreview(failure.preview)) setPreview(failure.preview);
                else await refreshPreview();
            }
            toast.error(err instanceof Error ? err.message : 'Failed to record the placement approval');
        } finally {
            setSubmitting(false);
        }
    }

    async function handleConfirm() {
        if (!preview) return;
        setSubmitting(true);
        if (gitManaged) {
            await handleApprovalConfirm(preview);
            return;
        }
        try {
            const result = await applyBlueprint(blueprintId, {
                planFingerprint: preview.planFingerprint,
                gitopsFingerprint: preview.gitopsFingerprint,
                actions: preview.confirmableActions,
            });
            const { failed = 0, pending = 0, skipped = 0 } = result.outcomeSummary ?? {};
            const note = skippedNote(result.outcomes);
            if (failed > 0) {
                toast.warning(`${result.message || 'Rollout confirmed with node failures'}${note}`);
            } else if (result.effectiveApproval !== 'approved') {
                toast.warning(`${result.message || 'Confirmed snapshot finished; approval is no longer current'}${note}`);
            } else if (skipped > 0) {
                toast.warning(`${result.message || 'Rollout confirmed; some actions or checks were not completed'}${note}`);
            } else if (pending > 0) {
                toast.info(result.message || 'Rollout confirmed; some actions are still in progress');
            } else {
                toast.success(result.message || 'Rollout confirmed');
            }
            onApplied();
            onOpenChange(false);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to apply blueprint';
            const status = (err as Error & { status?: number }).status;
            if (status === 409) await refreshPreview();
            toast.error(message);
        } finally {
            setSubmitting(false);
        }
    }

    const hasRequirements = !!preview && (
        preview.requirements.variables.length > 0
        || preview.requirements.envFiles.length > 0
        || preview.requirements.composeSecrets.length > 0
    );

    return (
        <Modal open={open} onOpenChange={onOpenChange} size="lg">
            <ModalHeader
                kicker="BLUEPRINT · ROLLOUT PREVIEW"
                title={`Confirm rollout: ${blueprintName}`}
                description="Review the blast radius before authorizing place or remove outcomes."
            />
            <ModalBody>
                {loading || !preview ? (
                    <p className="text-sm text-muted-foreground">Computing preview…</p>
                ) : (
                    <div className="space-y-4 max-md:max-h-[60vh] max-md:overflow-y-auto">
                        <p className="text-xs text-stat-subtitle">
                            {gitManaged
                                ? 'This approval covers the reviewed place and remove outcomes for this Blueprint. Rollout authorization is a separate step.'
                                : policyApproved
                                    // The old sentence here claimed the fleet cannot change without this
                                    // confirmation, which a policy approval had already made false: it
                                    // authorizes the reconciler on its own. What confirming adds is that
                                    // the decision becomes yours, so that is what this says.
                                    ? redeploysUnconfirmed(preview)
                                        ? 'The placement policy does not cover redeploying the nodes listed as redeploy_unconfirmed. Confirming approves that redeploy and records your own approval for the rest of this plan, which takes the decision over from the policy.'
                                        : 'The placement policy already approves this plan. Confirming records your own approval for the same outcomes, which takes the decision over from the policy.'
                                    : 'Enabled blueprints still need this confirmation before the reconciler mutates the fleet.'}
                        </p>
                        <div className="flex flex-wrap gap-3 text-xs font-mono uppercase tracking-[0.15em]">
                            <span className="text-stat-value">Safe {preview.summary.safe}</span>
                            <span className="text-warning">Warnings {preview.summary.warning}</span>
                            <span className="text-destructive">Blockers {preview.summary.blocker}</span>
                            <span className="text-stat-subtitle">{approvalLabel(preview)}</span>
                        </div>
                        {preview.approvalHoldReason ? (
                            <p className="text-xs text-warning">{preview.approvalHoldReason}</p>
                        ) : null}
                        <p className="text-xs text-stat-subtitle">{preview.healthNote}</p>
                        <GitOpsEvidenceSection preview={preview} />
                        {preview.gitopsFingerprint && (
                            <p className="text-xs text-stat-subtitle">
                                Confirmation is bound to this evidence snapshot (
                                <span className="font-mono" title={preview.gitopsFingerprint}>
                                    {preview.gitopsFingerprint.slice(0, 8)}
                                </span>
                                ). If any recorded authority fact changes first, the apply is refused and the preview refreshes.
                            </p>
                        )}
                        {preview.blockers.length > 0 && (
                            <Section title={`Blockers (${preview.blockers.length})`} tone="destructive">
                                {preview.blockers.map(b => (
                                    <li key={b.id} className="text-xs text-stat-value">{b.message}</li>
                                ))}
                            </Section>
                        )}
                        {preview.warnings.length > 0 && (
                            <Section title={`Warnings (${preview.warnings.length})`} tone="warning">
                                {preview.warnings.map(w => (
                                    <li key={w.id} className="text-xs text-stat-value">{w.message}</li>
                                ))}
                            </Section>
                        )}
                        <Section title="Changes" tone="neutral">
                            {preview.changes.map(c => {
                                const nodeMeta = [c.nodeType, c.status].filter(Boolean).join('/');
                                const reachNote = c.reachabilityNote && c.reachabilityNote !== 'Local node'
                                    ? c.reachabilityNote
                                    : null;
                                return (
                                    <li key={`${c.nodeId}:${c.action}`} className="text-xs text-stat-value">
                                        <span className="font-mono">{c.nodeName}</span>
                                        {nodeMeta ? (
                                            <span className="text-stat-subtitle"> ({nodeMeta})</span>
                                        ) : null}
                                        {' · '}
                                        {c.action}
                                        {' · '}
                                        {c.severity}
                                        {': '}
                                        {c.detail}
                                        {reachNote ? (
                                            <span className="text-stat-subtitle"> · {reachNote}</span>
                                        ) : null}
                                    </li>
                                );
                            })}
                            {preview.changes.length === 0 && (
                                <li className="text-xs text-stat-subtitle">No node actions in this plan.</li>
                            )}
                        </Section>
                        {hasRequirements && (
                            <Section title="Requirements" tone="neutral">
                                {preview.requirements.variables.map(v => (
                                    <li key={v.name} className="text-xs font-mono text-stat-value">
                                        {`\${${v.name}}`}
                                        {v.required ? ' required' : ''}
                                        {v.likelySecret ? ' (likely secret)' : ''}
                                    </li>
                                ))}
                                {preview.requirements.envFiles.map(f => (
                                    <li key={f.path} className="text-xs font-mono text-stat-value">
                                        env_file {f.path}{f.required ? ' required' : ''}
                                    </li>
                                ))}
                                {preview.requirements.composeSecrets.map(s => (
                                    <li key={s.name} className="text-xs font-mono text-stat-value">
                                        secret {s.name}
                                    </li>
                                ))}
                            </Section>
                        )}
                    </div>
                )}
            </ModalBody>
            <ModalFooter
                secondary={
                    <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={submitting}>
                        Cancel
                    </Button>
                }
                primary={
                    <Button size="sm" onClick={() => void handleConfirm()} disabled={!canConfirm}>
                        {gitManaged
                            ? (submitting ? 'Approving…' : 'Approve placement')
                            : (submitting ? 'Applying…' : 'Confirm Apply')}
                    </Button>
                }
            />
        </Modal>
    );
}

function Section({
    title,
    tone,
    children,
}: {
    title: string;
    tone: 'destructive' | 'warning' | 'neutral';
    children: React.ReactNode;
}) {
    return (
        <div className={`rounded-md border ${sectionBorderClass(tone)} px-3 py-2`}>
            <div className="font-mono text-[10px] uppercase tracking-[0.2em] text-stat-subtitle mb-1.5">{title}</div>
            <ul className="space-y-1 list-disc pl-4">{children}</ul>
        </div>
    );
}

/**
 * The composed GitOps evidence: recorded authority, source and artifact
 * identity, placement and rollout state, then per-target observations and the
 * caveats that qualify the whole reading.
 *
 * Presentation only. Every value is the projection the preview endpoint
 * returned, rendered through the same lookups and cards the Git source panel,
 * Drift tab, Blueprint sheet and application view use. A Blueprint with no live
 * application renders the fault card (a projection that could not reach an
 * application it had reason to believe exists) or nothing at all. Placement and
 * rollout are never inferred from source state, and configuration convergence
 * is never worded as executable convergence: the facet copy already carries
 * that distinction.
 */
function GitOpsEvidenceSection({ preview }: { preview: BlueprintPreview }) {
    const projection = preview.gitops ?? null;
    const live = projection && projection.targetMode !== 'not_applicable' ? projection : null;
    const faults = projection ? absentFault(projection) : [];
    const source = liveSourceFacet(projection);
    if (!live && faults.length === 0) return null;

    const nodeNames = new Map<number, string>();
    for (const node of preview.matchedNodes) nodeNames.set(node.id, node.name);
    for (const change of preview.changes) nodeNames.set(change.nodeId, change.nodeName);
    const nodeName = (id: number) => nodeNames.get(id) ?? `node ${id}`;

    return (
        <div className={`rounded-md border ${sectionBorderClass('neutral')} px-3 py-2`}>
            <div className="font-mono text-[10px] uppercase tracking-[0.2em] text-stat-subtitle mb-1.5">
                GitOps authority and evidence
            </div>
            <div className="space-y-2">
                <GitOpsStatus revision={projection} nodeName={nodeName} includeTargets={false} />
                {live && (
                    <>
                        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                            {source && (
                                <>
                                    <IdentityRow term="Repository" title={source.configuredRepoUrl}>
                                        {source.repoIdentity.host}{source.repoIdentity.pathname}
                                    </IdentityRow>
                                    <IdentityRow term="Ref">{source.configuredRef}</IdentityRow>
                                    <IdentityRow term="Desired commit">
                                        <ShortId value={source.desiredCommitSha} length={7} />
                                    </IdentityRow>
                                    <IdentityRow term="Fetched commit">
                                        <ShortId value={source.fetchedCommitSha} length={7} />
                                    </IdentityRow>
                                    <IdentityRow term="Candidate generation">
                                        <ShortId value={source.candidateGenerationId} />
                                    </IdentityRow>
                                    <IdentityRow term="Accepted generation">
                                        <ShortId value={source.acceptedGenerationId} />
                                    </IdentityRow>
                                </>
                            )}
                            <IdentityRow term="Rollout generation">
                                <ShortId value={live.rolloutGenerationId} />
                            </IdentityRow>
                        </dl>
                        {live.targets.length > 0 && (
                            <div className="space-y-2">
                                <div className="font-mono text-[10px] uppercase tracking-[0.15em] text-stat-subtitle">
                                    Targets · {live.targets.length}
                                </div>
                                {live.targets.map(t => (
                                    <GitOpsTargetCard key={t.nodeId} target={t} nodeName={nodeName(t.nodeId)} />
                                ))}
                            </div>
                        )}
                    </>
                )}
            </div>
        </div>
    );
}
