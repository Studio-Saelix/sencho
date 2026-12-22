/**
 * After a Git-managed Blueprint is withdrawn from a node, the node keeps its
 * keys for that Blueprint unless the person opted in to removing them. The
 * offer exists only for someone who may edit keys on that node, and a failed
 * withdrawal removes nothing.
 */
import { useEffect } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { BlueprintSummary } from '@/lib/blueprintsApi';
import type { BlueprintEnvDelivery } from '@/lib/blueprintEnvApi';

vi.mock('@/lib/blueprintsApi', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/blueprintsApi')>();
    return { ...actual, getBlueprint: vi.fn(), withdrawDeployment: vi.fn() };
});
vi.mock('@/lib/blueprintEnvApi', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/blueprintEnvApi')>();
    return { ...actual, removeBlueprintKey: vi.fn(async () => undefined) };
});
vi.mock('@/context/NodeContext', () => ({ useNodes: () => ({ nodes: [{ id: 7, name: 'edge-node' }] }) }));
vi.mock('@/components/ui/toast-store', () => ({
    toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));
vi.mock('./BlueprintDeploymentTable', () => ({
    BlueprintDeploymentTable: ({ onWithdraw }: { onWithdraw: (nodeId: number) => void }) => (
        <button type="button" onClick={() => onWithdraw(7)}>withdraw-7</button>
    ),
}));

const delivery: BlueprintEnvDelivery = {
    encryptedFiles: [],
    nodes: [{
        nodeId: 7, nodeName: 'edge-node', local: false, placed: true, readiness: 'ready', reason: null,
        plaintextTransport: null, keysError: null,
        keys: [
            { id: 'k-this', recipient: 'age1this', label: null, createdAt: 0, pin: 'this' },
            { id: 'k-other', recipient: 'age1other', label: null, createdAt: 0, pin: 'other' },
        ],
    }],
};
vi.mock('./BlueprintEnvironmentSection', () => ({
    BlueprintEnvironmentSection: ({ onLoaded }: { onLoaded: (d: BlueprintEnvDelivery) => void }) => {
        useEffect(() => { onLoaded(delivery); }, [onLoaded]);
        return <div data-testid="env-section" />;
    },
}));
vi.mock('./EvictionDialog', () => ({
    EvictionDialog: ({ open, keysLeftBehind, onRemoveKeysChange, onConfirm }: {
        open: boolean;
        keysLeftBehind: Array<{ recipient: string }>;
        onRemoveKeysChange?: (next: boolean) => void;
        onConfirm: (mode: 'standard') => void;
    }) => (open ? (
        <div data-testid="eviction-dialog">
            <span data-testid="left-behind">{keysLeftBehind.map((k) => k.recipient).join(',')}</span>
            {onRemoveKeysChange && <button type="button" onClick={() => onRemoveKeysChange(true)}>remove-keys</button>}
            <button type="button" onClick={() => onConfirm('standard')}>confirm-withdraw</button>
        </div>
    ) : null),
}));

import { getBlueprint, withdrawDeployment } from '@/lib/blueprintsApi';
import { removeBlueprintKey } from '@/lib/blueprintEnvApi';
import { BlueprintDetail } from './BlueprintDetail';
import { absentRevision } from '@/__tests__/gitopsFixtures';

function gitSummary(): BlueprintSummary {
    return {
        blueprint: {
            id: 1, name: 'web', description: null, compose_content: 'services: {}\n',
            selector: { type: 'labels', any: ['prod'], all: [] }, drift_mode: 'suggest',
            classification: 'stateless', classification_reasons: [], enabled: true, revision: 1,
            created_at: 0, updated_at: 0, created_by: 'admin', pinned_node_id: null,
            content_origin: 'git', application_id: 'app-web',
        },
        deployments: [{
            id: 1, blueprint_id: 1, node_id: 7, status: 'active', applied_revision: 1, last_deployed_at: 0,
            last_checked_at: 0, last_drift_at: null, drift_summary: null, last_error: null,
        }],
        statusCounts: {},
        effectiveApproval: 'pending',
        gitopsRevision: absentRevision(),
    };
}

function renderDetail(can: (action: string) => boolean) {
    render(<BlueprintDetail blueprintId={1} open onOpenChange={() => {}} onChanged={() => {}} canEdit={false} can={can} nodeLabels={{}} />);
}

beforeEach(() => {
    vi.mocked(getBlueprint).mockResolvedValue(gitSummary());
    vi.mocked(withdrawDeployment).mockReset();
    vi.mocked(removeBlueprintKey).mockClear();
});

describe('BlueprintDetail withdraw and the keys left behind', () => {
    it('removes only the keys pinned to this Blueprint, after a successful withdrawal the person opted in to', async () => {
        vi.mocked(withdrawDeployment).mockResolvedValue({ status: 'withdrawn', error: null, snapshotPolicy: 'standard', snapshotId: null });
        renderDetail(() => true);
        fireEvent.click(await screen.findByText('withdraw-7'));
        expect(screen.getByTestId('left-behind').textContent).toBe('age1this');
        fireEvent.click(screen.getByText('remove-keys'));
        fireEvent.click(screen.getByText('confirm-withdraw'));
        await waitFor(() => expect(removeBlueprintKey).toHaveBeenCalledWith(1, 7, 'k-this'));
        expect(removeBlueprintKey).toHaveBeenCalledTimes(1);
    });

    it('keeps the keys when the withdrawal fails', async () => {
        vi.mocked(withdrawDeployment).mockResolvedValue({ status: 'failed', error: 'compose down failed', snapshotPolicy: 'standard', snapshotId: null });
        renderDetail(() => true);
        fireEvent.click(await screen.findByText('withdraw-7'));
        fireEvent.click(screen.getByText('remove-keys'));
        fireEvent.click(screen.getByText('confirm-withdraw'));
        await waitFor(() => expect(withdrawDeployment).toHaveBeenCalled());
        expect(removeBlueprintKey).not.toHaveBeenCalled();
    });

    it('shows the environment files after a detach, and not to someone without node read', async () => {
        const detached = gitSummary();
        detached.blueprint = { ...detached.blueprint, content_origin: 'inline', application_id: null };
        vi.mocked(getBlueprint).mockResolvedValue(detached);
        const { unmount } = render(<BlueprintDetail blueprintId={1} open onOpenChange={() => {}} onChanged={() => {}} canEdit={false} can={() => true} nodeLabels={{}} />);
        expect(await screen.findByTestId('env-section')).toBeTruthy();
        fireEvent.click(await screen.findByText('withdraw-7'));
        expect(screen.getByTestId('left-behind').textContent).toBe('age1this');
        unmount();

        renderDetail((action) => action !== 'node:read');
        await screen.findByText('withdraw-7');
        expect(screen.queryByTestId('env-section')).toBeNull();
    });

    it('names the keys but offers no removal to someone who may withdraw but not edit keys', async () => {
        vi.mocked(withdrawDeployment).mockResolvedValue({ status: 'withdrawn', error: null, snapshotPolicy: 'standard', snapshotId: null });
        renderDetail((action) => action !== 'stack:edit');
        fireEvent.click(await screen.findByText('withdraw-7'));
        expect(screen.getByTestId('left-behind').textContent).toBe('age1this');
        expect(screen.queryByText('remove-keys')).toBeNull();
        fireEvent.click(screen.getByText('confirm-withdraw'));
        await waitFor(() => expect(withdrawDeployment).toHaveBeenCalled());
        expect(removeBlueprintKey).not.toHaveBeenCalled();
    });
});
