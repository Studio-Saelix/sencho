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

function renderDialog(onRouteToWorkflowB: (nodeId: number) => void = () => {}) {
    render(<PilotAssistedMigrationDialog open onOpenChange={noop} nodeId={7} nodeName="legacy-edge" onChanged={noop} onRouteToWorkflowB={onRouteToWorkflowB} />);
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
        renderDialog();
        await waitFor(() => expect(screen.getAllByText('legacy-edge is being moved off an older Pilot credential. You are accepting a risk, not removing it.')).toHaveLength(1));
        expect(screen.getByText(/whichever agent presents the old credential first/i)).toBeInTheDocument();
        expect(screen.getByText(/a copied credential can win/i)).toBeInTheDocument();
        expect(screen.getByText(/a failed reconnect means manual recovery/i)).toBeInTheDocument();
        expect(screen.getByText(/the agent data directory must be writable/i)).toBeInTheDocument();
        expect(screen.getAllByText(/a restart with an unwritten token locks the node out/i).length).toBeGreaterThan(0);
        expect(screen.getByText(/unverified/i)).toBeInTheDocument();
        expect(screen.getByText(/this confirmation does not verify who controls the host/i)).toBeInTheDocument();
        expect(screen.queryByText('Identity')).not.toBeInTheDocument();
        expect(screen.queryByText(/authenticated/i)).not.toBeInTheDocument();
        expect(screen.getByText('Not started')).toBeInTheDocument();
    });

    it('gives the dialog close control a phone-sized target', async () => {
        renderDialog();
        await waitFor(() => expect(screen.getByText('Confirm before starting')).toBeInTheDocument());
        const close = screen.getByRole('button', { name: 'Close' });
        expect(close.className).toContain('max-md:min-h-11');
        expect(close.className).toContain('max-md:min-w-11');
    });

    it('requires the per-node attestation, recovery path and writable-data confirmation before arming', async () => {
        const user = userEvent.setup();
        renderDialog();
        await waitFor(() => expect(screen.getByText('Confirm before starting')).toBeInTheDocument());

        const migrate = screen.getByRole('button', { name: /migrate credential/i });
        expect(migrate).toBeDisabled();
        await user.click(screen.getByLabelText(/host evidence confirmation/i));
        await user.click(screen.getByLabelText(/recovery path confirmation/i));
        expect(migrate).toBeDisabled();
        await user.click(screen.getByLabelText(/data directory writable confirmation/i));
        await user.type(screen.getByLabelText(/what you checked/i), 'Checked the host console out of band; re-enrollment is ready.');
        expect(migrate).toBeEnabled();
        await user.click(migrate);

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

    it('keeps the window override behind a closed Advanced configuration disclosure', async () => {
        const user = userEvent.setup();
        renderDialog();
        await waitFor(() => expect(screen.getByText('Confirm before starting')).toBeInTheDocument());

        const advanced = screen.getByRole('button', { name: /advanced configuration/i });
        expect(advanced).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByRole('radiogroup', { name: /time allowed/i })).not.toBeInTheDocument();
        // The default is not called out while the override is closed.
        expect(advanced).toHaveTextContent(/advanced configuration/i);
        expect(advanced).not.toHaveTextContent(/min allowed/i);

        await user.click(advanced);
        expect(advanced).toHaveAttribute('aria-expanded', 'true');
        const group = screen.getByRole('radiogroup', { name: /time allowed/i });
        expect(group).toBeInTheDocument();
        await user.click(screen.getByRole('radio', { name: '5 min' }));
        await user.click(advanced);

        // Re-collapsed, the non-default choice is still visible on the trigger.
        expect(advanced).toHaveAttribute('aria-expanded', 'false');
        expect(advanced).toHaveTextContent('5 min allowed');
    });

    it('sends the window chosen behind the Advanced configuration disclosure', async () => {
        const user = userEvent.setup();
        renderDialog();
        await waitFor(() => expect(screen.getByText('Confirm before starting')).toBeInTheDocument());
        await user.click(screen.getByRole('button', { name: /advanced configuration/i }));
        await user.click(screen.getByRole('radio', { name: '5 min' }));
        await user.click(screen.getByLabelText(/host evidence confirmation/i));
        await user.click(screen.getByLabelText(/recovery path confirmation/i));
        await user.click(screen.getByLabelText(/data directory writable confirmation/i));
        await user.type(screen.getByLabelText(/what you checked/i), 'Checked the host console out of band.');
        await user.click(screen.getByRole('button', { name: /migrate credential/i }));

        await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/nodes/7/pilot/migrate/arm', expect.anything()));
        const call = mockedFetch.mock.calls.find((entry) => entry[0] === '/nodes/7/pilot/migrate/arm')!;
        expect(JSON.parse(String((call[1] as RequestInit).body))).toMatchObject({ windowSeconds: 300 });
    });

    it('shows one Answer with the quiet stages and keeps the evidence behind a closed disclosure', async () => {
        const user = userEvent.setup();
        mockedFetch.mockImplementation((url: string) => {
            if (url === '/nodes/7/pilot/migrate') {
                return Promise.resolve(jsonResponse(200, status({
                    connectivity: 'online',
                    migration: migration({
                        state: 'verified',
                        canArm: false,
                        authorizedBy: 'operator',
                        attestation: 'Checked the host console out of band; redeploy is ready.',
                        legacyFingerprintPrefix: '4b1f9c02',
                        newGenerationPrefix: '2e6d40aa',
                        verifiedAt: Date.now(),
                        verifiedPeer: '10.0.0.4',
                        events: [{ at: Date.now(), actor: 'pilot-agent', action: 'verify', legacyFingerprintPrefix: null, generationPrefix: '2e6d40aa', peerAddress: '10.0.0.4', agentVersion: '0.98.7', detail: 'new credential exercised on a reconnect' }],
                    }),
                })));
            }
            return Promise.resolve(jsonResponse(404, {}));
        });
        renderDialog();

        const answer = await screen.findByTestId('pilot-migration-answer');
        expect(answer).toHaveAttribute('data-state', 'verified');
        expect(screen.getAllByTestId('pilot-migration-answer')).toHaveLength(1);
        expect(screen.queryAllByTestId('status-answer')).toHaveLength(0);
        // Verification appears once, in the Answer; the path only carries the stage word.
        expect(screen.getAllByText('New credential confirmed')).toHaveLength(1);
        expect(screen.queryByText('Credential accepted')).not.toBeInTheDocument();
        expect(screen.getByTestId('status-stage-connectivity')).toHaveAttribute('data-state', 'online');
        expect(screen.getByTestId('status-stage-credential')).toHaveAttribute('data-state', 'verified');

        const evidence = screen.getByRole('button', { name: /diagnostic proof/i });
        expect(evidence).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByText(/confirmation recorded by/i)).not.toBeInTheDocument();
        expect(screen.queryByText('New credential confirmed on reconnect')).not.toBeInTheDocument();

        await user.click(evidence);
        expect(screen.getByText(/confirmation recorded by/i)).toBeInTheDocument();
        const fingerprint = screen.getByText((_, element) => element?.tagName === 'P'
            && /Old credential 4b1f9c02/i.test(element.textContent ?? ''));
        expect(fingerprint).toHaveClass('break-words');
        expect(fingerprint.querySelector('.break-all')).toHaveTextContent('4b1f9c02');
        expect(fingerprint).toHaveTextContent(/new credential 2e6d40aa/i);
        expect(screen.getByText('New credential confirmed on reconnect')).toBeInTheDocument();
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
        renderDialog(route);
        await waitFor(() => expect(screen.getAllByText('Failed').length).toBeGreaterThan(0));
        expect(screen.getByTestId('pilot-migration-answer')).toHaveAttribute('data-state', 'failed');
        expect(screen.getByText(/this node's enrollment changed while the migration was open/i)).toBeInTheDocument();
        expect(screen.getByText(/check whether the node was re-enrolled elsewhere/i)).toBeInTheDocument();
        expect(screen.queryByText(/race signal/i)).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /migrate credential/i })).not.toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: /re-enroll this node/i }));
        expect(route).toHaveBeenCalledWith(7);
    });

    it('shows a late reconnect after a failed migration without reviving the row', async () => {
        const user = userEvent.setup();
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
        renderDialog();
        await waitFor(() => expect(screen.getAllByText('Failed').length).toBeGreaterThan(0));
        expect(screen.getByText(/after the allowed time ended/i)).toBeInTheDocument();
        expect(screen.getByText(/record stays failed/i)).toBeInTheDocument();
        expect(screen.getByText(/peer and agent details are in diagnostic proof/i)).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: /diagnostic proof/i }));
        expect(screen.getByText(/10\.0\.0\.9/)).toBeInTheDocument();
        expect(screen.getByText(/0\.98\.5/)).toBeInTheDocument();
    });

    it('reports confirmed only for a reconnect with the new credential', async () => {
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
        renderDialog();
        await waitFor(() => expect(screen.getByText('New credential confirmed')).toBeInTheDocument());
        expect(screen.getByText(/the node reconnected with the new credential/i)).toBeInTheDocument();
        expect(screen.getByText(/this migration is complete and cannot be started again/i)).toBeInTheDocument();
        expect(screen.queryByText(/unverified/i)).not.toBeInTheDocument();
    });

    it('puts the commit action in the footer only, with the one-node and time hint', async () => {
        renderDialog();
        await waitFor(() => expect(screen.getByText('Confirm before starting')).toBeInTheDocument());
        expect(screen.getAllByRole('button', { name: /migrate credential/i })).toHaveLength(1);
        expect(screen.getByRole('button', { name: /migrate credential/i })).toHaveClass('bg-brand');
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
        expect(screen.getByText('ONE NODE AT A TIME')).toBeInTheDocument();
        expect(screen.getByText('3 min allowed')).toBeInTheDocument();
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
        // The text can show before the effect that reports the first state has run.
        await act(async () => {});
        onChanged.mockClear();
        currentState = nextState;
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        expect(onChanged).toHaveBeenCalledTimes(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        expect(onChanged).toHaveBeenCalledTimes(1);
    });

    it('renders unknown instead of Offline before the initial migration status arrives', async () => {
        let resolveRead!: (res: Response) => void;
        mockedFetch.mockImplementation(() => new Promise<Response>((resolve) => { resolveRead = resolve; }));

        renderDialog();

        expect(screen.getByTestId('pilot-migration-answer')).toHaveAttribute('data-state', 'unknown');
        expect(screen.getByTestId('status-stage-connectivity')).toHaveAttribute('data-state', 'unknown');
        expect(screen.getByTestId('status-stage-connectivity')).toHaveTextContent(/unknown/i);
        expect(screen.getByTestId('status-stage-connectivity')).not.toHaveTextContent(/offline/i);
        expect(screen.getByTestId('status-stage-credential')).toHaveAttribute('data-state', 'unknown');
        expect(screen.queryByText(/\boffline\b/i)).not.toBeInTheDocument();
        expect(screen.queryByText('Confirm before starting')).not.toBeInTheDocument();

        resolveRead(jsonResponse(200, status({ connectivity: 'offline' })));
        await waitFor(() => expect(screen.getByTestId('pilot-migration-answer')).toHaveAttribute('data-state', 'not_started'));
        expect(screen.getByTestId('status-stage-connectivity')).toHaveAttribute('data-state', 'offline');
        expect(screen.getByTestId('status-stage-connectivity')).toHaveTextContent(/offline/i);
    });

    it('re-enables Retry after a manual refresh races with the armed-state silent poll', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTimeAsync });
        let resolveManual!: (res: Response) => void;
        let resolvePoll!: (res: Response) => void;
        let migrateCalls = 0;
        mockedFetch.mockImplementation((url: string) => {
            if (url !== '/nodes/7/pilot/migrate') return Promise.resolve(jsonResponse(404, {}));
            migrateCalls += 1;
            if (migrateCalls === 1) {
                return Promise.resolve(jsonResponse(200, status({
                    migration: migration({ state: 'armed', expiresAt: Date.now() + 180_000, windowSeconds: 180 }),
                })));
            }
            if (migrateCalls === 2) {
                return Promise.resolve(jsonResponse(503, { error: 'Poll read failed' }));
            }
            if (migrateCalls === 3) {
                return new Promise<Response>((resolve) => { resolveManual = resolve; });
            }
            if (migrateCalls === 4) {
                return new Promise<Response>((resolve) => { resolvePoll = resolve; });
            }
            return Promise.resolve(jsonResponse(200, status({
                migration: migration({ state: 'armed', expiresAt: Date.now() + 180_000, windowSeconds: 180 }),
            })));
        });

        renderDialog();
        await screen.findByText('Waiting for reconnect');

        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        await waitFor(() => expect(screen.getByText('Poll read failed')).toBeInTheDocument());

        const retryButtons = () => screen.getAllByRole('button', { name: 'Retry' });
        await user.click(retryButtons()[0]);
        expect(retryButtons()[0]).toBeDisabled();

        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });

        resolvePoll(jsonResponse(503, { error: 'Overlapping poll still failing' }));
        await act(async () => { await Promise.resolve(); });

        resolveManual(jsonResponse(200, status({
            migration: migration({ state: 'armed', expiresAt: Date.now() + 180_000, windowSeconds: 180 }),
        })));
        await act(async () => { await Promise.resolve(); });

        await waitFor(() => expect(screen.getByText('Overlapping poll still failing')).toBeInTheDocument());
        await waitFor(() => {
            retryButtons().forEach((button) => expect(button).toBeEnabled());
        });
        expect(screen.queryByText('Reading migration state…')).not.toBeInTheDocument();
    });

    it('renders unknown instead of Offline after an initial read failure and lets the operator retry', async () => {
        const user = userEvent.setup();
        mockedFetch.mockResolvedValueOnce(jsonResponse(503, { error: 'Migration store unavailable' }));

        renderDialog();

        await waitFor(() => expect(screen.getByText('Migration store unavailable')).toBeInTheDocument());
        expect(screen.getByTestId('pilot-migration-answer')).toHaveAttribute('data-state', 'unknown');
        expect(screen.getByTestId('status-stage-connectivity')).toHaveAttribute('data-state', 'unknown');
        expect(screen.getByTestId('status-stage-connectivity')).toHaveTextContent(/unknown/i);
        expect(screen.getByTestId('status-stage-connectivity')).not.toHaveTextContent(/offline/i);
        expect(screen.getByTestId('status-stage-credential')).toHaveAttribute('data-state', 'unknown');
        expect(screen.queryByText(/\boffline\b/i)).not.toBeInTheDocument();
        expect(screen.queryByText('Confirm before starting')).not.toBeInTheDocument();

        mockedFetch.mockResolvedValueOnce(jsonResponse(200, status({ connectivity: 'online' })));
        await user.click(screen.getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(screen.getByTestId('pilot-migration-answer')).toHaveAttribute('data-state', 'not_started'));
        expect(screen.getByTestId('status-stage-connectivity')).toHaveAttribute('data-state', 'online');
        expect(screen.getByText('Confirm before starting')).toBeInTheDocument();
    });

});
