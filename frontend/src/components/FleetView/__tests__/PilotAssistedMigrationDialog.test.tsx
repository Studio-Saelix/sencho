import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
vi.mock('@/components/ui/toast-store', () => ({
    toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

import { apiFetch } from '@/lib/api';
import { PilotAssistedMigrationDialog } from '../PilotAssistedMigrationDialog';

const mockedFetch = apiFetch as unknown as ReturnType<typeof vi.fn>;

function jsonResponse(status: number, body: unknown): Response {
    return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

function migration(overrides: Record<string, unknown> = {}) {
    return {
        applicable: true,
        state: 'not_started',
        armedAt: null,
        expiresAt: null,
        windowSeconds: null,
        authorizedBy: null,
        attestation: null,
        legacyFingerprintPrefix: null,
        acceptedAt: null,
        acceptedPeer: null,
        acceptedAgentVersion: null,
        newGenerationPrefix: null,
        verifiedAt: null,
        verifiedPeer: null,
        verifiedAgentVersion: null,
        failedAt: null,
        failureReason: null,
        raceSignal: null,
        lateVerifiedAt: null,
        lateVerifiedPeer: null,
        lateVerifiedAgentVersion: null,
        canArm: true,
        armBlockedReason: null,
        events: [],
        ...overrides,
    };
}

function status(overrides: Record<string, unknown> = {}) {
    return {
        nodeId: 7,
        name: 'legacy-edge',
        type: 'remote',
        mode: 'pilot_agent',
        status: 'offline',
        connectivity: 'offline',
        credential: { state: 'legacy' },
        migration: migration(),
        ...overrides,
    };
}

beforeEach(() => {
    vi.clearAllMocks();
    mockedFetch.mockImplementation((url: string) => {
        if (url === '/nodes/7/pilot/migrate') return Promise.resolve(jsonResponse(200, status()));
        if (url === '/nodes/7/pilot/migrate/arm') {
            return Promise.resolve(jsonResponse(200, {
                success: true,
                migration: migration({ state: 'armed', expiresAt: Date.now() + 180_000, windowSeconds: 180 }),
            }));
        }
        return Promise.resolve(jsonResponse(404, {}));
    });
});

const noop = () => {};

afterEach(() => { vi.useRealTimers(); });

describe('PilotAssistedMigrationDialog', () => {
    it('states the risk and keeps identity unverified for the operator path', async () => {
        render(<PilotAssistedMigrationDialog open onOpenChange={noop} nodeId={7} nodeName="legacy-edge" onChanged={noop} onRouteToWorkflowB={noop} />);
        await waitFor(() => expect(screen.getByText('legacy-edge is being moved off an older Pilot credential. You are accepting a risk, not removing it.')).toBeInTheDocument());
        expect(screen.getByText(/whichever agent presents the old credential first/i)).toBeInTheDocument();
        expect(screen.getByText(/a copied credential can win/i)).toBeInTheDocument();
        expect(screen.getByText(/a failed reconnect means manual recovery/i)).toBeInTheDocument();
        expect(screen.getByText(/the agent data directory must be writable/i)).toBeInTheDocument();
        expect(screen.getAllByText(/a restart with an unwritten token locks the node out/i).length).toBeGreaterThan(0);
        expect(screen.getByText('Not confirmed')).toBeInTheDocument();
        expect(screen.getByText('Credential')).toBeInTheDocument();
        expect(screen.getByText('This confirmation does not verify who controls the host.')).toBeInTheDocument();
        expect(screen.queryByText('Identity')).not.toBeInTheDocument();
        expect(screen.queryByText(/authenticated/i)).not.toBeInTheDocument();
        expect(screen.getByText('Not started')).toBeInTheDocument();
    });

    it('requires the per-node attestation, recovery path and writable-data confirmation before arming', async () => {
        const user = userEvent.setup();
        render(<PilotAssistedMigrationDialog open onOpenChange={noop} nodeId={7} nodeName="legacy-edge" onChanged={noop} onRouteToWorkflowB={noop} />);
        await waitFor(() => expect(screen.getByText('Confirm before starting')).toBeInTheDocument());

        const arm = screen.getByRole('button', { name: /start migration/i });
        expect(arm).toBeDisabled();
        await user.click(screen.getByLabelText(/host evidence confirmation/i));
        await user.click(screen.getByLabelText(/recovery path confirmation/i));
        expect(arm).toBeDisabled();
        await user.click(screen.getByLabelText(/data directory writable confirmation/i));
        await user.type(screen.getByLabelText(/what you checked/i), 'Checked the host console out of band; re-enrollment is ready.');
        expect(arm).toBeEnabled();
        await user.click(arm);

        await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/nodes/7/pilot/migrate/arm', expect.anything()));
        const call = mockedFetch.mock.calls.find((entry) => entry[0] === '/nodes/7/pilot/migrate/arm')!;
        const body = JSON.parse(String((call[1] as RequestInit).body));
        expect(body).toMatchObject({
            hostNotCompromised: true,
            recoveryPath: true,
            dataDirWritable: true,
            windowSeconds: 180,
        });
        expect(body.attestation).toContain('re-enrollment is ready');
    });

    it('keeps a session refusal visible instead of replacing it with the new wording', async () => {
        mockedFetch.mockResolvedValue(jsonResponse(403, { error: 'This action requires a user session on this instance.' }));
        render(<PilotAssistedMigrationDialog open onOpenChange={noop} nodeId={7} nodeName="legacy-edge" onChanged={noop} onRouteToWorkflowB={noop} />);
        await waitFor(() => expect(screen.getByText('This action requires a user session on this instance.')).toBeInTheDocument());
    });

    it('shows a failed migration with the enrollment change and routes to re-enrollment', async () => {
        const user = userEvent.setup();
        const route = vi.fn();
        mockedFetch.mockImplementation((url: string) => {
            if (url === '/nodes/7/pilot/migrate') {
                return Promise.resolve(jsonResponse(200, status({
                    migration: migration({
                        state: 'failed',
                        failureReason: 'source_changed',
                        raceSignal: 'source_changed',
                        canArm: false,
                        armBlockedReason: 'This migration failed and cannot be retried. Re-enroll this node with a fresh token from the control instance.',
                        events: [{ at: Date.now(), actor: 'operator', action: 'replaced', legacyFingerprintPrefix: null, generationPrefix: null, peerAddress: null, agentVersion: null, detail: 'enrollment regenerated while a migration window was open' }],
                    }),
                })));
            }
            return Promise.resolve(jsonResponse(404, {}));
        });
        render(<PilotAssistedMigrationDialog open onOpenChange={noop} nodeId={7} nodeName="legacy-edge" onChanged={noop} onRouteToWorkflowB={route} />);
        await waitFor(() => expect(screen.getAllByText('Failed').length).toBeGreaterThan(0));
        expect(screen.getByText(/this node's enrollment changed while the migration was open/i)).toBeInTheDocument();
        expect(screen.getByText(/check whether the node was re-enrolled elsewhere/i)).toBeInTheDocument();
        expect(screen.getByText('Migration')).toBeInTheDocument();
        expect(screen.queryByText(/race signal/i)).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /start migration/i })).not.toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: /re-enroll this node/i }));
        expect(route).toHaveBeenCalledWith(7);
    });

    it('shows a late reconnect after a failed migration without reviving the row', async () => {
        mockedFetch.mockImplementation((url: string) => {
            if (url === '/nodes/7/pilot/migrate') {
                return Promise.resolve(jsonResponse(200, status({
                    migration: migration({
                        state: 'failed',
                        failureReason: 'timeout',
                        canArm: false,
                        armBlockedReason: 'This migration failed and cannot be retried. Re-enroll this node with a fresh token from the control instance.',
                        lateVerifiedAt: Date.now(),
                        lateVerifiedPeer: '10.0.0.9',
                        lateVerifiedAgentVersion: '0.98.5',
                    }),
                })));
            }
            return Promise.resolve(jsonResponse(404, {}));
        });
        render(<PilotAssistedMigrationDialog open onOpenChange={noop} nodeId={7} nodeName="legacy-edge" onChanged={noop} onRouteToWorkflowB={noop} />);
        await waitFor(() => expect(screen.getAllByText('Failed').length).toBeGreaterThan(0));
        expect(screen.getByText(/after the allowed time ended/i)).toBeInTheDocument();
        expect(screen.getByText(/record stays failed/i)).toBeInTheDocument();
        expect(screen.getByText(/10\.0\.0\.9/)).toBeInTheDocument();
        expect(screen.getByText(/0\.98\.5/)).toBeInTheDocument();
    });

    it('reports verified only for a reconnect with the new credential', async () => {
        mockedFetch.mockImplementation((url: string) => {
            if (url === '/nodes/7/pilot/migrate') {
                return Promise.resolve(jsonResponse(200, status({
                    connectivity: 'online',
                    migration: migration({
                        state: 'verified',
                        canArm: false,
                        armBlockedReason: 'This node has already completed assisted migration.',
                        newGenerationPrefix: 'abcdef12',
                        verifiedAt: Date.now(),
                        events: [{ at: Date.now(), actor: 'pilot-agent', action: 'verify', legacyFingerprintPrefix: null, generationPrefix: 'abcdef12', peerAddress: '10.0.0.4', agentVersion: '0.98.5', detail: 'new credential exercised on a reconnect' }],
                    }),
                })));
            }
            return Promise.resolve(jsonResponse(404, {}));
        });
        render(<PilotAssistedMigrationDialog open onOpenChange={noop} nodeId={7} nodeName="legacy-edge" onChanged={noop} onRouteToWorkflowB={noop} />);
        await waitFor(() => expect(screen.getAllByText('New credential confirmed').length).toBeGreaterThan(0));
        expect(screen.getByText(/the new credential was used on a reconnect/i)).toBeInTheDocument();
        expect(screen.getByText(/this migration is complete and cannot be started again/i)).toBeInTheDocument();
        expect(screen.queryByText('Not confirmed')).not.toBeInTheDocument();
    });
    it.each(['verified', 'failed'])('notifies the open sheet when a polled migration becomes %s', async (nextState) => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
        let currentState = 'armed';
        const onChanged = vi.fn();
        mockedFetch.mockImplementation(() => Promise.resolve(jsonResponse(200, status({
            migration: migration({ state: currentState }),
        }))));
        render(<PilotAssistedMigrationDialog open onOpenChange={noop} nodeId={7} nodeName="legacy-edge" onChanged={onChanged} onRouteToWorkflowB={noop} />);
        await screen.findByText('Waiting for reconnect');
        onChanged.mockClear();
        currentState = nextState;
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        expect(onChanged).toHaveBeenCalledTimes(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        expect(onChanged).toHaveBeenCalledTimes(1);
    });

});
