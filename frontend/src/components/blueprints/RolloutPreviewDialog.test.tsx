/**
 * RolloutPreviewDialog rendering: reachability notes, full warning lists, and
 * the composed GitOps authority evidence bound to the confirmation.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BlueprintPreview } from '@/lib/blueprintsApi';
import type { GitOpsRevisionLive } from '@/types/gitops';
import { absentRevision, facets, liveArtifact, liveRevision, missingApplicationLimitation, noApprovals, plainSource } from '@/__tests__/gitopsFixtures';

vi.mock('@/lib/blueprintsApi', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/blueprintsApi')>();
    return { ...actual, previewBlueprint: vi.fn(), applyBlueprint: vi.fn() };
});

vi.mock('@/lib/gitopsAuthorityApi', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/gitopsAuthorityApi')>();
    return { ...actual, approveGitOpsPlacement: vi.fn() };
});

vi.mock('@/components/ui/toast-store', () => ({
    toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));

import { toast } from '@/components/ui/toast-store';
import { previewBlueprint, applyBlueprint } from '@/lib/blueprintsApi';
import { approveGitOpsPlacement } from '@/lib/gitopsAuthorityApi';
import { RolloutPreviewDialog } from './RolloutPreviewDialog';

/** An Inline Blueprint application with a recorded placement approval. */
function boundApplication(): GitOpsRevisionLive {
    return liveRevision({
        targetMode: 'inline_blueprint',
        applicationId: 'bp-app-1',
        stackName: null,
        blueprintId: 1,
        facets: facets({
            source: { status: 'not_applicable' },
            artifact: { status: 'not_applicable' },
            placement: { status: 'blueprint_bound', completion: 'unknown' },
            rollout: { status: 'rollout_not_executable', rolloutCandidateId: 'candidate-1' },
        }),
        approvals: { ...noApprovals, placementApprovalRef: 'placement-approval-1' },
    });
}

function previewFixture(overrides: Partial<BlueprintPreview> = {}): BlueprintPreview {
    return {
        blueprintId: 1,
        classification: 'stateless',
        matchedNodes: [{ id: 2, name: 'edge', type: 'remote' }],
        plannedDeployments: [],
        plannedDriftChecks: [],
        plannedEvictions: [],
        name: 'web',
        revision: 1,
        updatedAt: 0,
        driftMode: 'observe',
        stackName: 'web',
        approvalStatus: 'pending',
        effectiveApproval: 'pending',
        planFingerprint: 'abc',
        generatedAt: Date.now(),
        summary: { safe: 0, warning: 2, blocker: 1, total: 1 },
        changes: [{
            nodeId: 2,
            nodeName: 'edge',
            nodeType: 'remote',
            status: 'offline',
            action: 'create',
            severity: 'blocker',
            kind: 'executor',
            detail: 'New placement',
            reachabilityNote: 'Remote node cached as offline or unknown',
        }],
        confirmableActions: [{ nodeId: 2, action: 'create' }],
        executorActions: [{ nodeId: 2, action: 'create' }],
        unauthorizedActions: [],
        requirements: { variables: [], envFiles: [], composeSecrets: [] },
        compatibilityWarnings: ['uses named volumes'],
        healthNote: 'Reachability is from cached node status',
        blockers: [{
            id: 'change:2:create',
            message: 'edge: New placement [remote/offline: Remote node cached as offline or unknown]',
        }],
        warnings: [
            { id: 'compat:1', message: 'uses named volumes' },
            { id: 'req:1', message: 'Required variable DB_PASSWORD' },
        ],
        gitops: absentRevision(),
        gitopsFingerprint: null,
        ...overrides,
    };
}

/**
 * A Git-managed Blueprint whose placement is waiting for review: the composed
 * evidence carries a real source and artifact facet, which the Inline fixture
 * cannot exercise.
 */
function gitManagedPlacementPending(): GitOpsRevisionLive {
    return liveRevision({
        targetMode: 'blueprint',
        applicationId: 'git-app-1',
        stackName: null,
        blueprintId: 1,
        facets: facets({
            source: plainSource('application_generation_accepted', { candidateGenerationId: null }),
            artifact: liveArtifact(),
            placement: { status: 'placement_review_pending' },
            rollout: { status: 'rollout_not_executable', rolloutCandidateId: 'candidate-9' },
        }),
        approvals: { ...noApprovals, sourceAcceptanceRef: 'source-acceptance-1' },
    });
}

function confirmablePreview(): Partial<BlueprintPreview> {
    return {
        gitops: boundApplication(),
        gitopsFingerprint: 'deadbeefcafebabe',
        summary: { safe: 1, warning: 0, blocker: 0, total: 1 },
        blockers: [],
        warnings: [],
        changes: [{
            nodeId: 2,
            nodeName: 'edge',
            nodeType: 'remote',
            status: 'online',
            action: 'create',
            severity: 'safe',
            kind: 'executor',
            detail: 'New placement',
            reachabilityNote: 'Local node',
        }],
    };
}

beforeEach(() => {
    vi.mocked(previewBlueprint).mockResolvedValue(previewFixture());
});

describe('RolloutPreviewDialog', () => {
    it('shows reachability note and does not truncate compatibility warnings', async () => {
        render(
            <RolloutPreviewDialog
                blueprintId={1}
                blueprintName="web"
                open
                onOpenChange={() => {}}
                onApplied={() => {}}
            />,
        );

        await waitFor(() => {
            expect(screen.getAllByText(/Remote node cached as offline/i).length).toBeGreaterThanOrEqual(1);
        });
        expect(screen.getByText(/Warnings \(2\)/i)).toBeInTheDocument();
        expect(screen.getByText('uses named volumes')).toBeInTheDocument();
        expect(screen.getByText('Required variable DB_PASSWORD')).toBeInTheDocument();
        expect(screen.getByText(/Blockers \(1\)/i)).toBeInTheDocument();
        expect(screen.getByText(/\(remote\/offline\)/i)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /confirm apply/i })).toBeDisabled();
    });

    it('renders the composed GitOps evidence and the evidence snapshot id', async () => {
        vi.mocked(previewBlueprint).mockResolvedValue(previewFixture(confirmablePreview()));

        render(
            <RolloutPreviewDialog
                blueprintId={1}
                blueprintName="web"
                open
                onOpenChange={() => {}}
                onApplied={() => {}}
            />,
        );

        await waitFor(() => expect(screen.getByTestId('gitops-placement')).toBeInTheDocument());
        // The recorded grants are evidence behind the path, one click away.
        await userEvent.click(screen.getByRole('button', { name: 'Evidence' }));
        expect(screen.getByTestId('gitops-approvals')).toBeInTheDocument();
        expect(screen.getByTestId('gitops-placement')).toHaveAttribute('data-state', 'blueprint_bound');
        expect(screen.getByTestId('gitops-rollout')).toHaveAttribute('data-state', 'rollout_not_executable');
        // An Inline Blueprint has no Git source or executable artifact set: the
        // facets are not applicable and must not be rendered as cards.
        expect(screen.queryByTestId('gitops-source')).toBeNull();
        expect(screen.queryByTestId('gitops-artifact')).toBeNull();
        expect(screen.getByText('deadbeef')).toBeInTheDocument();
    });

    it('does not report success for a check that was not done', async () => {
        const user = userEvent.setup();
        vi.mocked(previewBlueprint).mockResolvedValue(previewFixture(confirmablePreview()));
        vi.mocked(applyBlueprint).mockResolvedValue({
            message: 'Rollout confirmed; some actions or checks were not completed',
            blueprintId: 1,
            effectiveApproval: 'approved',
            outcomes: [{ nodeId: 1, nodeName: 'edge', action: 'check_observe', status: 'skipped', error: 'Not checked: node unreachable' }],
            outcomeSummary: { total: 1, ok: 0, failed: 0, pending: 0, skipped: 1 },
        });
        vi.mocked(toast.success).mockClear();

        render(
            <RolloutPreviewDialog blueprintId={1} blueprintName="web" open onOpenChange={() => {}} onApplied={() => {}} />,
        );
        await user.click(await screen.findByRole('button', { name: 'Confirm Apply' }));

        await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
            'Rollout confirmed; some actions or checks were not completed. edge: Not checked: node unreachable',
        ));
        expect(toast.success).not.toHaveBeenCalled();
    });

    it.each([
        ['two nodes were left out', 'Some not completed', 'approved', { pending: 0, failed: 0 }],
        ['another node is still in progress', 'Some in progress', 'approved', { pending: 1, failed: 0 }],
        ['another node failed', 'Some failed', 'approved', { pending: 0, failed: 1 }],
        ['the approval is no longer current', 'Approval is stale', 'pending', { pending: 0, failed: 0 }],
    ])('accounts for every node Apply left out when %s', async (_name, message, effectiveApproval, counts) => {
        const user = userEvent.setup();
        vi.mocked(previewBlueprint).mockResolvedValue(previewFixture(confirmablePreview()));
        vi.mocked(applyBlueprint).mockResolvedValue({
            message,
            blueprintId: 1,
            effectiveApproval,
            outcomes: [
                { nodeId: 1, nodeName: 'edge', action: 'check_observe', status: 'skipped', error: 'Check not completed: offline' },
                { nodeId: 2, nodeName: 'lab', action: 'check_observe', status: 'skipped', error: 'Check not completed: refused' },
            ],
            outcomeSummary: { total: 3, ok: 0, skipped: 2, ...counts },
        });
        vi.mocked(toast.info).mockClear();

        render(
            <RolloutPreviewDialog blueprintId={1} blueprintName="web" open onOpenChange={() => {}} onApplied={() => {}} />,
        );
        await user.click(await screen.findByRole('button', { name: 'Confirm Apply' }));

        await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
            `${message}. Not completed on edge and lab. edge: Check not completed: offline`,
        ));
        expect(toast.info).not.toHaveBeenCalled();
    });

    it('confirms with the evidence fingerprint the preview was reviewed against', async () => {
        const user = userEvent.setup();
        vi.mocked(previewBlueprint).mockResolvedValue(previewFixture(confirmablePreview()));
        vi.mocked(applyBlueprint).mockResolvedValue({
            message: 'Rollout confirmed',
            blueprintId: 1,
            effectiveApproval: 'approved',
            outcomes: [],
            outcomeSummary: { total: 0, ok: 0, failed: 0, pending: 0, skipped: 0 },
        });

        render(
            <RolloutPreviewDialog
                blueprintId={1}
                blueprintName="web"
                open
                onOpenChange={() => {}}
                onApplied={() => {}}
            />,
        );

        const confirm = screen.getByRole('button', { name: /confirm apply/i });
        await waitFor(() => expect(confirm).toBeEnabled());
        await user.click(confirm);

        await waitFor(() => expect(applyBlueprint).toHaveBeenCalledWith(1, {
            planFingerprint: 'abc',
            gitopsFingerprint: 'deadbeefcafebabe',
            actions: [{ nodeId: 2, action: 'create' }],
        }));
    });

    it('qualifies the combined approval as legacy when the Blueprint has a live application', async () => {
        vi.mocked(previewBlueprint).mockResolvedValue(previewFixture(confirmablePreview()));

        render(
            <RolloutPreviewDialog
                blueprintId={1}
                blueprintName="web"
                open
                onOpenChange={() => {}}
                onApplied={() => {}}
            />,
        );

        await waitFor(() => expect(screen.getByText(/legacy combined: pending/i)).toBeInTheDocument());
    });

    it('names the policy placement, not the combined approval, when the policy approved the plan', async () => {
        vi.mocked(previewBlueprint).mockResolvedValue(previewFixture({
            ...confirmablePreview(),
            effectiveApproval: 'approved',
            approvalAuthority: 'configured_policy',
        }));

        render(
            <RolloutPreviewDialog
                blueprintId={1}
                blueprintName="web"
                open
                onOpenChange={() => {}}
                onApplied={() => {}}
            />,
        );

        await waitFor(() => expect(screen.getByText(/placement policy: approved/i)).toBeInTheDocument());
        expect(screen.queryByText(/legacy combined/i)).toBeNull();
        // The dialog used to claim the fleet cannot change until it is confirmed,
        // which is false the moment a policy has approved the plan on its own.
        expect(screen.queryByText(/need this confirmation before the reconciler mutates/i)).toBeNull();
        expect(screen.getByText(/placement policy already approves this plan/i)).toBeInTheDocument();
    });

    it('does not attribute the redeploy of an unconfirmed deployment to the policy', async () => {
        const base = confirmablePreview();
        vi.mocked(previewBlueprint).mockResolvedValue(previewFixture({
            ...base,
            effectiveApproval: 'approved',
            approvalAuthority: 'configured_policy',
            changes: [...base.changes!, { ...base.changes![0], nodeId: 3, nodeName: 'lab', action: 'redeploy_unconfirmed' }],
        }));

        render(
            <RolloutPreviewDialog blueprintId={1} blueprintName="web" open onOpenChange={() => {}} onApplied={() => {}} />,
        );

        expect(await screen.findByText(/policy does not cover redeploying the nodes listed as redeploy_unconfirmed\. Confirming approves that redeploy/i)).toBeInTheDocument();
        expect(screen.getByText('placement policy: approved except redeploys')).toBeInTheDocument();
        expect(screen.queryByText(/already approves this plan/i)).toBeNull();
    });

    it('states why an Enforce plan the policy approved is waiting', async () => {
        vi.mocked(previewBlueprint).mockResolvedValue(previewFixture({
            ...confirmablePreview(),
            effectiveApproval: 'pending',
            approvalHoldReason: 'Enforce waits for Apply. Automatic placement acts in Observe or Suggest. In Enforce, a place, a withdrawal, or a repair under a policy approval stays pending until you confirm it.',
        }));

        render(
            <RolloutPreviewDialog
                blueprintId={1}
                blueprintName="web"
                open
                onOpenChange={() => {}}
                onApplied={() => {}}
            />,
        );

        await waitFor(() => expect(screen.getByText(
            'Enforce waits for Apply. Automatic placement acts in Observe or Suggest. In Enforce, a place, a withdrawal, or a repair under a policy approval stays pending until you confirm it.',
        )).toBeInTheDocument());
        expect(screen.queryByText(/legacy combined/i)).toBeNull();
    });

    it('closes instead of arming a stale preview when the 409 refresh fails', async () => {
        const user = userEvent.setup();
        const onOpenChange = vi.fn();
        vi.mocked(previewBlueprint)
            .mockResolvedValueOnce(previewFixture(confirmablePreview()))
            .mockRejectedValueOnce(new Error('refresh failed'));
        const conflict = new Error('Preview is stale') as Error & { status: number };
        conflict.status = 409;
        vi.mocked(applyBlueprint).mockRejectedValueOnce(conflict);

        render(
            <RolloutPreviewDialog
                blueprintId={1}
                blueprintName="web"
                open
                onOpenChange={onOpenChange}
                onApplied={() => {}}
            />,
        );

        const confirm = screen.getByRole('button', { name: /confirm apply/i });
        await waitFor(() => expect(confirm).toBeEnabled());
        await user.click(confirm);

        await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    });

    it('shows the projection fault when the application could not be derived', async () => {
        vi.mocked(previewBlueprint).mockResolvedValue(previewFixture({
            ...confirmablePreview(),
            gitops: absentRevision([missingApplicationLimitation]),
            gitopsFingerprint: 'faultdigest',
        }));

        render(
            <RolloutPreviewDialog
                blueprintId={1}
                blueprintName="web"
                open
                onOpenChange={() => {}}
                onApplied={() => {}}
            />,
        );

        await waitFor(() => expect(screen.getByTestId('gitops-fault')).toBeInTheDocument());
        expect(screen.getByText(/could not be read/i)).toBeInTheDocument();
        expect(screen.getByText('faultdig')).toBeInTheDocument();
    });

    it('re-arms on a refreshed preview after a stale refusal', async () => {
        const user = userEvent.setup();
        const onOpenChange = vi.fn();
        vi.mocked(previewBlueprint)
            .mockResolvedValueOnce(previewFixture(confirmablePreview()))
            .mockResolvedValueOnce(previewFixture({
                ...confirmablePreview(),
                planFingerprint: 'refreshed-plan',
                gitopsFingerprint: 'refresheddigest',
            }));
        const conflict = new Error('Preview is stale') as Error & { status: number };
        conflict.status = 409;
        vi.mocked(applyBlueprint)
            .mockRejectedValueOnce(conflict)
            .mockResolvedValueOnce({
                message: 'Rollout confirmed',
                blueprintId: 1,
                effectiveApproval: 'approved',
                outcomes: [],
                outcomeSummary: { total: 0, ok: 0, failed: 0, pending: 0, skipped: 0 },
            });

        render(
            <RolloutPreviewDialog
                blueprintId={1}
                blueprintName="web"
                open
                onOpenChange={onOpenChange}
                onApplied={() => {}}
            />,
        );

        const confirm = screen.getByRole('button', { name: /confirm apply/i });
        await waitFor(() => expect(confirm).toBeEnabled());
        await user.click(confirm);

        // The refreshed preview replaces the stale one and the dialog stays open.
        await waitFor(() => expect(screen.getByText('refreshe')).toBeInTheDocument());
        expect(onOpenChange).not.toHaveBeenCalledWith(false);

        await user.click(confirm);
        await waitFor(() => expect(applyBlueprint).toHaveBeenLastCalledWith(1, {
            planFingerprint: 'refreshed-plan',
            gitopsFingerprint: 'refresheddigest',
            actions: [{ nodeId: 2, action: 'create' }],
        }));
    });

    it('renders no evidence block and binds nothing when the Blueprint has no live application', async () => {
        const user = userEvent.setup();
        vi.mocked(previewBlueprint).mockResolvedValue(previewFixture({
            ...confirmablePreview(),
            gitops: absentRevision(),
            gitopsFingerprint: null,
        }));
        vi.mocked(applyBlueprint).mockResolvedValue({
            message: 'Rollout confirmed',
            blueprintId: 1,
            effectiveApproval: 'approved',
            outcomes: [],
            outcomeSummary: { total: 0, ok: 0, failed: 0, pending: 0, skipped: 0 },
        });

        render(
            <RolloutPreviewDialog
                blueprintId={1}
                blueprintName="web"
                open
                onOpenChange={() => {}}
                onApplied={() => {}}
            />,
        );

        const confirm = screen.getByRole('button', { name: /confirm apply/i });
        await waitFor(() => expect(confirm).toBeEnabled());
        expect(screen.queryByTestId('gitops-approvals')).toBeNull();
        expect(screen.queryByTestId('gitops-placement')).toBeNull();
        expect(screen.queryByText(/evidence snapshot/i)).toBeNull();
        expect(screen.queryByText(/legacy combined/i)).toBeNull();

        await user.click(confirm);
        await waitFor(() => expect(applyBlueprint).toHaveBeenCalledWith(1, {
            planFingerprint: 'abc',
            gitopsFingerprint: null,
            actions: [{ nodeId: 2, action: 'create' }],
        }));
    });

    it('renders the Git-managed source and artifact evidence and approves placement instead of applying', async () => {
        const user = userEvent.setup();
        const onApplied = vi.fn();
        vi.mocked(previewBlueprint).mockResolvedValue(previewFixture({
            ...confirmablePreview(),
            gitops: gitManagedPlacementPending(),
            gitopsFingerprint: 'gitmanageddigest',
        }));
        vi.mocked(approveGitOpsPlacement).mockResolvedValue(undefined);

        render(
            <RolloutPreviewDialog
                blueprintId={1}
                blueprintName="web"
                open
                onOpenChange={() => {}}
                onApplied={onApplied}
            />,
        );

        await waitFor(() => expect(screen.getByTestId('gitops-source')).toBeInTheDocument());
        expect(screen.getByTestId('gitops-artifact')).toBeInTheDocument();
        expect(screen.getByTestId('gitops-placement')).toHaveAttribute('data-state', 'placement_review_pending');

        const confirm = screen.getByRole('button', { name: /approve placement/i });
        await waitFor(() => expect(confirm).toBeEnabled());
        await user.click(confirm);

        await waitFor(() => expect(approveGitOpsPlacement).toHaveBeenCalledWith('bp:1', {
            planFingerprint: 'abc',
            actions: [{ nodeId: 2, action: 'create' }],
        }));
        expect(applyBlueprint).not.toHaveBeenCalled();
        expect(onApplied).toHaveBeenCalled();
    });

    it('re-arms with the server fresh preview after a stale placement refusal', async () => {
        const user = userEvent.setup();
        vi.mocked(previewBlueprint).mockResolvedValue(previewFixture({
            ...confirmablePreview(),
            gitops: gitManagedPlacementPending(),
            gitopsFingerprint: 'gitmanageddigest',
        }));
        const conflict = new Error('Preview is stale; refresh and confirm again') as Error & {
            status: number;
            preview?: unknown;
        };
        conflict.status = 409;
        conflict.preview = previewFixture({
            ...confirmablePreview(),
            gitops: gitManagedPlacementPending(),
            gitopsFingerprint: 'freshdigest',
            planFingerprint: 'fresh-plan',
        });
        vi.mocked(approveGitOpsPlacement).mockRejectedValueOnce(conflict);

        render(
            <RolloutPreviewDialog
                blueprintId={1}
                blueprintName="web"
                open
                onOpenChange={() => {}}
                onApplied={() => {}}
            />,
        );

        await waitFor(() => expect(screen.getByRole('button', { name: /approve placement/i })).toBeEnabled());
        await user.click(screen.getByRole('button', { name: /approve placement/i }));

        // The refusal carried the fresh preview, which replaces the stale one.
        await waitFor(() => expect(screen.getByText('freshdig')).toBeInTheDocument());
    });
});
