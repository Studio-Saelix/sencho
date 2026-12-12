import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
vi.mock('@/lib/clipboard', () => ({ copyToClipboard: vi.fn(async () => {}) }));
vi.mock('@/components/ui/toast-store', () => ({
    toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

import { apiFetch } from '@/lib/api';
import { PilotReenrollmentSheet } from '../PilotReenrollmentSheet';

const mockedFetch = apiFetch as unknown as ReturnType<typeof vi.fn>;

function jsonResponse(status: number, body: unknown): Response {
    return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

function reading(overrides: Record<string, unknown> = {}) {
    return {
        eligible: true,
        state: 'pending',
        generationPrefix: 'abcdef12',
        verifiedAt: null,
        lastSeen: Date.now() - 60_000,
        agentVersion: '1.2.3',
        pendingExpiresAt: Date.now() + 600_000,
        pendingReason: null,
        lastFailure: null,
        ...overrides,
    };
}

const rows = [
    {
        nodeId: 1, name: 'legacy-edge', type: 'remote', mode: 'pilot_agent', status: 'offline',
        credential: reading({ state: 'legacy', generationPrefix: 'deadbeef', verifiedAt: null }),
    },
    {
        nodeId: 2, name: 'waiting-edge', type: 'remote', mode: 'pilot_agent', status: 'offline',
        credential: reading({ state: 'pending', generationPrefix: 'cafebabe' }),
    },
    {
        nodeId: 3, name: 'current-edge', type: 'remote', mode: 'pilot_agent', status: 'online',
        credential: reading({ state: 'verified', generationPrefix: 'feedc0de', verifiedAt: Date.now() }),
    },
    {
        nodeId: 4, name: 'central', type: 'local', mode: 'proxy', status: 'online',
        credential: reading({ eligible: false, state: 'not_applicable', generationPrefix: null }),
    },
];

const bulkResponse = {
    success: true,
    nodeCount: 1,
    warning: 'These enrollment tokens are secrets for 1 node. Deliver each over your own trusted channel. They are shown once in this response and are not recorded.',
    once: true,
    results: [
        {
            nodeId: 2, name: 'waiting-edge', status: 'generated', error: null,
            enrollment: { token: 'one-time-token-value', expiresAt: Date.now() + 900_000 },
            credential: reading({ state: 'pending' }),
        },
        {
            nodeId: 4, name: 'central', status: 'ineligible', error: 'Enrollment only applies to Pilot Agent nodes.',
            enrollment: null, credential: reading({ eligible: false, state: 'not_applicable' }),
        },
    ],
    export: { format: 'csv', filename: 'pilot-reenrollment.csv', content: 'node_id,node_name\n2,waiting-edge\n' },
};

beforeEach(() => {
    vi.clearAllMocks();
    mockedFetch.mockImplementation((url: string) => {
        if (url === '/nodes/pilot/credentials') return Promise.resolve(jsonResponse(200, rows));
        if (url === '/nodes/pilot/re-enroll') return Promise.resolve(jsonResponse(200, bulkResponse));
        return Promise.resolve(jsonResponse(404, {}));
    });
});

afterEach(() => { vi.useRealTimers(); });

describe('PilotReenrollmentSheet', () => {
    it.each([
        'Waiting for reconnect', 'Current credential', 'Older credential', 'Failed', 'Offline', 'Not a Pilot',
        'Not started', 'Migration started', 'New credential sent', 'Credential confirmed',
    ])('keeps the "%s" badge label on one line', async (label) => {
        mockedFetch.mockResolvedValue(jsonResponse(200, [
            ...rows.map((row, index) => ({
                ...row,
                migration: { state: ['not_started', 'armed', 'verified', 'not_started'][index] },
            })),
            { ...rows[0], nodeId: 5, name: 'failed-edge', credential: reading({ state: 'failed' }), migration: { state: 'failed' } },
            { ...rows[0], nodeId: 6, name: 'offline-edge', credential: reading({ state: 'offline' }), migration: { state: 'accepted' } },
        ]));
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await screen.findByText('waiting-edge');

        // jsdom has no layout engine; assert the no-wrap contract here and
        // verify text/border geometry in a browser against the production CSS.
        for (const badge of screen.getAllByText(label)) {
            expect(badge).toHaveClass('whitespace-nowrap');
        }
    });

    it('lists every node, including offline and ineligible, with credential state, generation, last seen and agent version', async () => {
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await waitFor(() => expect(screen.getByText('legacy-edge')).toBeInTheDocument());
        expect(screen.getByText('waiting-edge')).toBeInTheDocument();
        expect(screen.getByText('current-edge')).toBeInTheDocument();
        expect(screen.getByText('central')).toBeInTheDocument();
        expect(screen.getByText('Older credential')).toBeInTheDocument();
        expect(screen.getByText('Waiting for reconnect')).toBeInTheDocument();
        expect(screen.getByText('Current credential')).toBeInTheDocument();
        expect(screen.getByText('Not a Pilot')).toBeInTheDocument();
        expect(screen.getByText('Re-enrolled outside this screen')).toBeInTheDocument();
        expect(screen.getByText('deadbeef…')).toBeInTheDocument();
        expect(screen.getAllByText('v1.2.3').length).toBeGreaterThan(0);
        expect(screen.getByText('Credential ID')).toBeInTheDocument();
        // Re-enrollment verifies the credential, not host identity.
        expect(screen.queryByText(/identity verified/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/pilot-tunnel audience/i)).not.toBeInTheDocument();
    });

    it('leaves the migration cell empty on ineligible rows while keeping their eligibility reason', async () => {
        mockedFetch.mockResolvedValue(jsonResponse(200, [
            rows[0],
            {
                ...rows[3],
                migration: { applicable: false, state: 'not_started', expiresAt: null, failureReason: null, armBlockedReason: 'Not a Pilot node' },
            },
            {
                nodeId: 5, name: 'proxy-node', type: 'remote', mode: 'proxy', status: 'online',
                credential: reading({ eligible: false, state: 'not_applicable', generationPrefix: null }),
                migration: { applicable: false, state: 'not_started', expiresAt: null, failureReason: null, armBlockedReason: 'Not a Pilot node' },
            },
        ]));
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await screen.findByText('legacy-edge');

        const localRow = screen.getByText('central').closest('tr')!;
        expect(within(localRow).getByText('Not a Pilot')).toBeInTheDocument();
        expect(within(localRow).getByText('Local')).toBeInTheDocument();
        expect(within(localRow).queryByText('Not started')).not.toBeInTheDocument();
        expect(within(localRow).getAllByRole('cell')[3]).toBeEmptyDOMElement();

        const proxyRow = screen.getByText('proxy-node').closest('tr')!;
        expect(within(proxyRow).getByText('Not a Pilot')).toBeInTheDocument();
        expect(within(proxyRow).getByText('API proxy')).toBeInTheDocument();
        expect(within(proxyRow).queryByText('Not started')).not.toBeInTheDocument();
        expect(within(proxyRow).getAllByRole('cell')[3]).toBeEmptyDOMElement();

        // The stage still applies to an eligible row, so its honest state stays.
        const legacyRow = screen.getByText('legacy-edge').closest('tr')!;
        expect(within(legacyRow).getByText('Not started')).toBeInTheDocument();
    });

    it('derives bulk response tone and heading from generated and failed counts and shows per-node results', async () => {
        const user = userEvent.setup();

        const submitBulk = async (responseBody: Record<string, unknown>) => {
            mockedFetch.mockImplementation((url: string) => {
                if (url === '/nodes/pilot/credentials') return Promise.resolve(jsonResponse(200, rows));
                if (url === '/nodes/pilot/re-enroll') return Promise.resolve(jsonResponse(200, responseBody));
                return Promise.resolve(jsonResponse(404, {}));
            });
            const view = render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
            await screen.findByText('waiting-edge');
            await user.click(screen.getByLabelText('Select waiting-edge'));
            await user.click(screen.getByRole('button', { name: 'Re-enroll selected' }));
            await user.click(screen.getByLabelText(/I understand the tokens are shown once/i));
            await user.click(screen.getByRole('button', { name: 'Generate 1 token' }));
            return view;
        };

        // 1. All-failed response: destructive tone, no success chrome, per-node failure shown.
        const failedView = await submitBulk({
            success: true,
            nodeCount: 0,
            warning: 'No enrollment tokens were generated.',
            once: true,
            results: [
                {
                    nodeId: 2, name: 'waiting-edge', status: 'failed', error: 'Database write refused',
                    enrollment: null, credential: reading({ state: 'pending' }),
                },
            ],
            export: { format: 'csv', filename: 'pilot-reenrollment.csv', content: 'node_id,node_name\n2,waiting-edge\n' },
        });
        const failedPanel = await screen.findByTestId('pilot-bulk-result');
        expect(failedPanel).toHaveAttribute('data-tone', 'destructive');
        expect(failedPanel.className).not.toContain('border-success');
        expect(failedPanel.className).not.toContain('bg-success');
        expect(within(failedPanel).getByText(/re-enrollment failed/i)).toBeInTheDocument();
        expect(within(failedPanel).getByText('waiting-edge')).toBeInTheDocument();
        expect(within(failedPanel).getByText('Failed')).toBeInTheDocument();
        expect(within(failedPanel).getByText('Database write refused')).toBeInTheDocument();
        expect(within(failedPanel).queryByRole('button', { name: /export csv/i })).not.toBeInTheDocument();
        expect(within(failedPanel).queryByText(/only place the tokens appear/i)).not.toBeInTheDocument();
        failedView.unmount();

        // 2. All-ineligible response: warning tone, no success chrome, per-node reason shown.
        const ineligibleView = await submitBulk({
            success: true,
            nodeCount: 0,
            warning: 'No enrollment tokens were generated.',
            once: true,
            results: [
                {
                    nodeId: 4, name: 'central', status: 'ineligible', error: 'Enrollment only applies to Pilot Agent nodes.',
                    enrollment: null, credential: reading({ eligible: false, state: 'not_applicable' }),
                },
            ],
            export: { format: 'csv', filename: 'pilot-reenrollment.csv', content: 'node_id,node_name\n4,central\n' },
        });
        const ineligiblePanel = await screen.findByTestId('pilot-bulk-result');
        expect(ineligiblePanel).toHaveAttribute('data-tone', 'warning');
        expect(ineligiblePanel.className).not.toContain('border-success');
        expect(ineligiblePanel.className).not.toContain('bg-success');
        expect(within(ineligiblePanel).getByText(/no enrollment tokens generated/i)).toBeInTheDocument();
        expect(within(ineligiblePanel).getByText('central')).toBeInTheDocument();
        expect(within(ineligiblePanel).getByText('Ineligible')).toBeInTheDocument();
        expect(within(ineligiblePanel).getByText('Enrollment only applies to Pilot Agent nodes.')).toBeInTheDocument();
        expect(within(ineligiblePanel).queryByRole('button', { name: /export csv/i })).not.toBeInTheDocument();
        ineligibleView.unmount();

        // 3. Partial response (1 generated, 1 failed): warning tone, counts in heading, both nodes shown.
        const partialView = await submitBulk({
            success: true,
            nodeCount: 1,
            warning: 'These enrollment tokens are secrets for 1 node.',
            once: true,
            results: [
                {
                    nodeId: 2, name: 'waiting-edge', status: 'generated', error: null,
                    enrollment: { token: 'partial-token', expiresAt: Date.now() + 900_000 },
                    credential: reading({ state: 'pending' }),
                },
                {
                    nodeId: 1, name: 'legacy-edge', status: 'failed', error: 'Key generation failed',
                    enrollment: null, credential: reading({ state: 'legacy' }),
                },
            ],
            export: { format: 'csv', filename: 'pilot-reenrollment.csv', content: 'node_id,node_name\n2,waiting-edge\n' },
        });
        const partialPanel = await screen.findByTestId('pilot-bulk-result');
        expect(partialPanel).toHaveAttribute('data-tone', 'warning');
        expect(partialPanel.className).not.toContain('border-success');
        expect(within(partialPanel).getByText(/1 generated, 1 failed/i)).toBeInTheDocument();
        expect(within(partialPanel).getByText('partial-token')).toBeInTheDocument();
        expect(within(partialPanel).getByText('Key generation failed')).toBeInTheDocument();
        expect(within(partialPanel).getByRole('button', { name: /export csv/i })).toBeInTheDocument();
        partialView.unmount();

        // 4. All-generated response: success tone, token and export shown.
        const successView = await submitBulk({
            success: true,
            nodeCount: 1,
            warning: 'These enrollment tokens are secrets for 1 node.',
            once: true,
            results: [
                {
                    nodeId: 2, name: 'waiting-edge', status: 'generated', error: null,
                    enrollment: { token: 'full-success-token', expiresAt: Date.now() + 900_000 },
                    credential: reading({ state: 'pending' }),
                },
            ],
            export: { format: 'csv', filename: 'pilot-reenrollment.csv', content: 'node_id,node_name\n2,waiting-edge\n' },
        });
        const successPanel = await screen.findByTestId('pilot-bulk-result');
        expect(successPanel).toHaveAttribute('data-tone', 'success');
        expect(successPanel.className).toContain('border-success');
        expect(within(successPanel).getByText(/generated 1 enrollment token/i)).toBeInTheDocument();
        expect(within(successPanel).getByText('full-success-token')).toBeInTheDocument();
        expect(within(successPanel).getByRole('button', { name: /export csv/i })).toBeInTheDocument();
        successView.unmount();
    });

    it('shows Could not load credential state with response error and Retry on initial read failure without rendering an empty table', async () => {
        const user = userEvent.setup();
        let rejectFirst!: (res: Response) => void;
        mockedFetch.mockImplementationOnce(() => new Promise<Response>((resolve) => { rejectFirst = resolve; }));
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);

        // Before the first reading settles, never invent an empty "No nodes configured." table.
        expect(screen.getAllByText('Reading credential state…').length).toBeGreaterThan(0);
        expect(screen.queryByText('No nodes configured.')).not.toBeInTheDocument();
        expect(screen.queryByRole('table')).not.toBeInTheDocument();

        rejectFirst(jsonResponse(503, { error: 'Key store offline' }));

        const alert = await screen.findByTestId('credential-load-error');
        expect(within(alert).getByText('Could not load credential state')).toBeInTheDocument();
        expect(within(alert).getByText('Key store offline')).toBeInTheDocument();
        expect(screen.queryByText('No nodes configured.')).not.toBeInTheDocument();
        expect(screen.queryByRole('table')).not.toBeInTheDocument();

        mockedFetch.mockResolvedValueOnce(jsonResponse(200, rows));
        await user.click(within(alert).getByRole('button', { name: 'Retry' }));
        expect(await screen.findByText('legacy-edge')).toBeInTheDocument();
        expect(screen.queryByTestId('credential-load-error')).not.toBeInTheDocument();
    });

    it('keeps previous rows behind a stale marker with Retry when a later credential read fails', async () => {
        const user = userEvent.setup();
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await screen.findByText('legacy-edge');

        mockedFetch.mockResolvedValueOnce(jsonResponse(503, { error: 'Hub database busy' }));
        await user.click(screen.getByRole('button', { name: 'Refresh' }));

        const alert = await screen.findByTestId('credential-load-error');
        expect(within(alert).getByText('Could not load credential state')).toBeInTheDocument();
        expect(within(alert).getByText('Hub database busy')).toBeInTheDocument();
        expect(screen.getByTestId('credential-state-stale')).toHaveTextContent(/stale/i);
        expect(screen.getByText('legacy-edge')).toBeInTheDocument();
        expect(screen.queryByText('No nodes configured.')).not.toBeInTheDocument();

        mockedFetch.mockResolvedValueOnce(jsonResponse(200, rows));
        await user.click(within(alert).getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(screen.queryByTestId('credential-load-error')).not.toBeInTheDocument());
        expect(screen.queryByTestId('credential-state-stale')).not.toBeInTheDocument();
    });

    it('lists only the nodes in the requested scope and says what it is showing', async () => {
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} scopeNodeIds={[1, 3]} />);
        await screen.findByText('legacy-edge');
        expect(screen.getByText('current-edge')).toBeInTheDocument();
        expect(screen.queryByText('waiting-edge')).not.toBeInTheDocument();
        expect(screen.queryByText('central')).not.toBeInTheDocument();
        expect(screen.getByTestId('pilot-credentials-scope')).toHaveTextContent('Showing the 2 Pilot nodes that need re-enrolment or a key pin.');
    });

    it('uses operator wording for the migration states and keeps raw detail in diagnostic proof', async () => {
        mockedFetch.mockResolvedValue(jsonResponse(200, [{
            ...rows[0],
            migration: { state: 'armed', expiresAt: Date.now() + 60_000, failureReason: null, armBlockedReason: null },
        }, {
            ...rows[1],
            credential: reading({ state: 'failed', lastFailure: { reason: 'legacy token iat did not match', at: Date.now() } }),
        }, {
            ...rows[2],
            migration: { state: 'not_started', expiresAt: null, failureReason: null, armBlockedReason: null },
        }]));
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);

        await screen.findByText('legacy-edge');
        expect(screen.getByText('Migration started')).toBeInTheDocument();
        expect(screen.getByText(/waiting for this node to reconnect with the new credential/i)).toBeInTheDocument();
        expect(screen.getByText('A node becomes current only after it reconnects with the new credential. Adding a node back, or a health check, does not mark it current.')).toBeInTheDocument();
        expect(screen.queryByText(/legacy token iat did not match/i)).not.toBeVisible();
        expect(screen.getByText(/last refusal legacy token iat did not match/i)).toBeInTheDocument();
        const proof = screen.getByText('Diagnostic proof').closest('details')!;
        expect(within(proof).getByText(/legacy-edge/)).toBeInTheDocument();
        expect(within(proof).queryByText(/current-edge/)).not.toBeInTheDocument();
    });

    it('distinguishes a started migration from a pending credential in the same row', async () => {
        mockedFetch.mockResolvedValue(jsonResponse(200, [{
            ...rows[0],
            credential: reading({ state: 'pending' }),
            migration: { state: 'armed', expiresAt: Date.now() + 60_000, failureReason: null, armBlockedReason: null },
        }]));
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);

        await screen.findByText('legacy-edge');
        expect(screen.getByText('Migration started')).toBeInTheDocument();
        expect(screen.getByText('Waiting for reconnect')).toBeInTheDocument();
        expect(screen.getByText(/waiting for this node to reconnect with the new credential/i)).toBeInTheDocument();
    });

    it('requires confirmation of immediate disconnection before it sends, then shows results once', async () => {
        const user = userEvent.setup();
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await waitFor(() => expect(screen.getByText('waiting-edge')).toBeInTheDocument());

        await user.click(screen.getByLabelText('Select waiting-edge'));
        await user.click(screen.getByRole('button', { name: /re-enroll selected/i }));
        expect(screen.getAllByText('Generating tokens disconnects this 1 Pilot node now. They stay offline until you apply the fresh token and redeploy each agent.').find((element) => !element.classList.contains('sr-only'))).toBeVisible();
        const generate = screen.getByRole('button', { name: /generate 1 token/i });
        expect(generate).toBeDisabled();
        expect(mockedFetch).not.toHaveBeenCalledWith('/nodes/pilot/re-enroll', expect.anything());

        await user.click(screen.getByLabelText(/I understand the tokens are shown once/i));
        await user.click(generate);
        await waitFor(() => expect(screen.getByText('one-time-token-value')).toBeInTheDocument());
        const post = mockedFetch.mock.calls.find((call) => call[0] === '/nodes/pilot/re-enroll');
        expect(post).toBeTruthy();
        expect(JSON.parse(String((post![1] as RequestInit).body))).toEqual({ nodeIds: [2], confirm: true });
        expect(screen.getByRole('button', { name: /export csv/i })).toBeInTheDocument();
        expect(screen.getByText(/secrets for 1 node/i)).toBeInTheDocument();
        // Nothing is selected once every result is generated, so the commit action
        // is unavailable and focus returns to the toolbar's other action.
        await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toHaveFocus());
    });

    it('renders in the system sheet with the Fleet crumb, toolbar actions and a freshness footer', async () => {
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await screen.findByText('legacy-edge');
        const nav = screen.getByRole('navigation', { name: 'Sheet location' });
        expect(nav).toHaveTextContent('Fleet');
        expect(nav).toHaveTextContent('Pilot credentials');
        expect(screen.getByRole('button', { name: 'Re-enroll selected' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument();
        expect(screen.getByRole('checkbox', { name: 'Select all Pilot nodes' })).toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent(/last read/i);
        expect(screen.getAllByText('Pilot credentials').length).toBeGreaterThan(0);
    });

    it('names the row actions Migrate credential and Re-enroll', async () => {
        const user = userEvent.setup();
        mockedFetch.mockImplementation((url: string) => {
            if (url === '/nodes/pilot/credentials') {
                return Promise.resolve(jsonResponse(200, [
                    rows[0],
                    {
                        nodeId: 6, name: 'broken-edge', type: 'remote', mode: 'pilot_agent', status: 'offline',
                        credential: reading({
                            state: 'failed', generationPrefix: 'dead0000',
                            lastFailure: { reason: 'token_expired', at: Date.now() - 60_000 },
                        }),
                    },
                ]));
            }
            if (url === '/nodes/1/pilot/migrate') {
                return Promise.resolve(jsonResponse(200, {
                    nodeId: 1, name: 'legacy-edge', type: 'remote', mode: 'pilot_agent', status: 'offline',
                    connectivity: 'offline', credential: { state: 'legacy' },
                    migration: {
                        applicable: true, state: 'not_started', armedAt: null, expiresAt: null, windowSeconds: null,
                        authorizedBy: null, attestation: null, legacyFingerprintPrefix: null, acceptedAt: null,
                        acceptedPeer: null, acceptedAgentVersion: null, newGenerationPrefix: null, verifiedAt: null,
                        verifiedPeer: null, verifiedAgentVersion: null, failedAt: null, failureReason: null,
                        raceSignal: null, lateVerifiedAt: null, lateVerifiedPeer: null, lateVerifiedAgentVersion: null,
                        canArm: true, armBlockedReason: null, events: [],
                    },
                }));
            }
            return Promise.resolve(jsonResponse(404, {}));
        });
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await screen.findByText('broken-edge');

        const migrate = screen.getByRole('button', { name: 'Migrate credential' });
        const reenroll = screen.getByRole('button', { name: 'Re-enroll' });

        // Re-enroll on a failed row goes straight to the confirmation for that node.
        await user.click(reenroll);
        const dialog = screen.getByRole('alertdialog', { name: 'Confirm bulk re-enrollment' });
        expect(within(dialog).getByRole('listitem')).toHaveTextContent('broken-edge');
        await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

        // The legacy row opens the migration dialog from the same verb that commits it.
        await user.click(migrate);
        const migrationDialog = await screen.findByRole('dialog', { name: /move this node to a new pilot credential/i });
        expect(await within(migrationDialog).findByRole('button', { name: /migrate credential/i })).toBeInTheDocument();
    });

    it('offers Re-enroll directly on a row whose migration failed instead of a generic Open', async () => {
        const user = userEvent.setup();
        mockedFetch.mockResolvedValue(jsonResponse(200, [
            {
                ...rows[0],
                migration: { state: 'failed', expiresAt: null, failureReason: 'source_changed', armBlockedReason: null },
            },
        ]));
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await screen.findByText('legacy-edge');
        expect(screen.getByText(/migration cannot be retried/i)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Open' })).not.toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Re-enroll' }));
        const dialog = screen.getByRole('alertdialog', { name: 'Confirm bulk re-enrollment' });
        expect(within(dialog).getByRole('listitem')).toHaveTextContent('legacy-edge');
    });

    it('drops the one-time tokens when the sheet is closed', async () => {
        const user = userEvent.setup();
        const view = render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await waitFor(() => expect(screen.getByText('waiting-edge')).toBeInTheDocument());
        await user.click(screen.getByLabelText('Select waiting-edge'));
        await user.click(screen.getByRole('button', { name: /re-enroll selected/i }));
        await user.click(screen.getByLabelText(/I understand the tokens are shown once/i));
        await user.click(screen.getByRole('button', { name: /generate 1 token/i }));
        await waitFor(() => expect(screen.getByText('one-time-token-value')).toBeInTheDocument());

        view.rerender(<PilotReenrollmentSheet open={false} onOpenChange={() => {}} />);
        view.rerender(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await waitFor(() => expect(screen.getByText('waiting-edge')).toBeInTheDocument());
        expect(screen.queryByText('one-time-token-value')).not.toBeInTheDocument();
    });
    it('names all targets, traps focus, and dismisses only the confirmation with Escape or Cancel', async () => {
        const user = userEvent.setup();
        const onOpenChange = vi.fn();
        render(<PilotReenrollmentSheet open onOpenChange={onOpenChange} />);
        await screen.findByText('waiting-edge');
        await user.click(screen.getByRole('checkbox', { name: 'Select all Pilot nodes' }));
        const trigger = screen.getByRole('button', { name: 'Re-enroll selected' });
        await user.click(trigger);

        const dialog = screen.getByRole('alertdialog', { name: 'Confirm bulk re-enrollment' });
        expect(within(dialog).getAllByText('Generating tokens disconnects these 3 Pilot nodes now. They stay offline until you apply the fresh token and redeploy each agent.').find((element) => !element.classList.contains('sr-only'))).toBeVisible();
        expect(within(dialog).getByText(/replaces that node.s current enrollment/)).toBeInTheDocument();
        expect(within(dialog).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['legacy-edge', 'waiting-edge', 'current-edge']);
        expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
        for (let i = 0; i < 6; i++) {
            await user.tab();
            expect(dialog).toContainElement(document.activeElement as HTMLElement);
        }
        for (let i = 0; i < 6; i++) {
            await user.tab({ shift: true });
            expect(dialog).toContainElement(document.activeElement as HTMLElement);
        }
        expect(screen.getByLabelText('Select waiting-edge')).toBeDisabled();
        expect(screen.getByLabelText('Select all Pilot nodes')).toBeDisabled();
        await user.keyboard('{Escape}');
        await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
        expect(onOpenChange).not.toHaveBeenCalled();
        await waitFor(() => expect(trigger).toHaveFocus());

        await user.click(trigger);
        await user.click(screen.getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(trigger).toHaveFocus());
        expect(onOpenChange).not.toHaveBeenCalled();
        expect(mockedFetch).not.toHaveBeenCalledWith('/nodes/pilot/re-enroll', expect.anything());
    });

    it('generates for the acknowledged snapshot even if a refresh changes names and eligibility', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
        const user = userEvent.setup();
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await screen.findByText('waiting-edge');
        await user.click(screen.getByLabelText('Select waiting-edge'));
        await user.click(screen.getByRole('button', { name: 'Re-enroll selected' }));
        mockedFetch.mockImplementation((url: string) => {
            if (url === '/nodes/pilot/credentials') return Promise.resolve(jsonResponse(200, rows.map((row) =>
                row.nodeId === 2 ? { ...row, name: 'renamed-edge', credential: reading({ eligible: false }) } : row)));
            return Promise.resolve(jsonResponse(200, bulkResponse));
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        const dialog = screen.getByRole('alertdialog');
        expect(within(dialog).getByRole('listitem')).toHaveTextContent('waiting-edge');
        expect(within(dialog).queryByText('renamed-edge')).not.toBeInTheDocument();
        await user.click(within(dialog).getByLabelText(/I understand the tokens are shown once/));
        await user.click(within(dialog).getByRole('button', { name: 'Generate 1 token' }));
        const post = mockedFetch.mock.calls.find((call) => call[0] === '/nodes/pilot/re-enroll')!;
        expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({ nodeIds: [2], confirm: true });
    });

    it('observes reconnects automatically and on Refresh while retaining the one-time result', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
        const user = userEvent.setup();
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await screen.findByText('waiting-edge');
        await user.click(screen.getByLabelText('Select waiting-edge'));
        await user.click(screen.getByRole('button', { name: 'Re-enroll selected' }));
        await user.click(screen.getByLabelText(/I understand the tokens are shown once/));
        await user.click(screen.getByRole('button', { name: 'Generate 1 token' }));
        await screen.findByText('one-time-token-value');
        const firstRead = screen.getByRole('status').querySelector('time')!.dateTime;
        mockedFetch.mockImplementation((url: string) => {
            if (url === '/nodes/pilot/credentials') return Promise.resolve(jsonResponse(200, rows.map((row) =>
                row.nodeId === 2 ? { ...row, status: 'online', credential: reading({ state: 'verified' }) } : row)));
            return Promise.resolve(jsonResponse(404, {}));
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        expect(screen.queryByText('Waiting for reconnect')).not.toBeInTheDocument();
        expect(screen.getAllByText('Current credential')).toHaveLength(2);
        expect(screen.getByText('one-time-token-value')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Export CSV' })).toBeInTheDocument();
        expect(screen.getByRole('status').querySelector('time')!.dateTime).not.toBe(firstRead);
        const readsAfterReconnect = mockedFetch.mock.calls.length;
        await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
        expect(mockedFetch.mock.calls).toHaveLength(readsAfterReconnect);

        await user.click(screen.getByRole('button', { name: 'Refresh' }));
        expect(mockedFetch.mock.calls).toHaveLength(readsAfterReconnect + 1);
        expect(screen.getByText('one-time-token-value')).toBeInTheDocument();
        const successfulRead = screen.getByRole('status').querySelector('time')!.dateTime;
        mockedFetch.mockResolvedValue(jsonResponse(503, {}));
        await user.click(screen.getByRole('button', { name: 'Refresh' }));
        expect(screen.getByText('Could not load credential state')).toBeInTheDocument();
        expect(screen.getByTestId('credential-state-stale')).toBeInTheDocument();
        expect(screen.getByText('one-time-token-value')).toBeInTheDocument();
        expect(screen.getByRole('status').querySelector('time')!.dateTime).toBe(successfulRead);
    });

    it('bounds pending refreshes and stops them when closed', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
        const user = userEvent.setup();
        const view = render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await screen.findByText('waiting-edge');
        await act(async () => { await vi.advanceTimersByTimeAsync(15 * 60_000); });
        const readsAtLimit = mockedFetch.mock.calls.length;
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(mockedFetch.mock.calls).toHaveLength(readsAtLimit);
        await user.click(screen.getByRole('button', { name: 'Refresh' }));
        const readsAfterManual = mockedFetch.mock.calls.length;
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        expect(mockedFetch.mock.calls).toHaveLength(readsAfterManual + 1);
        view.rerender(<PilotReenrollmentSheet open={false} onOpenChange={() => {}} />);
        const readsAtClose = mockedFetch.mock.calls.length;
        await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
        expect(mockedFetch.mock.calls).toHaveLength(readsAtClose);
    });

    it.each(['armed', 'accepted'])('refreshes an open %s migration without a pending re-enrollment', async (state) => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
        mockedFetch.mockResolvedValue(jsonResponse(200, [{
            ...rows[0], migration: { state, expiresAt: Date.now() + 60_000, failureReason: null, armBlockedReason: null },
        }]));
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await screen.findByText('legacy-edge');
        const initialReads = mockedFetch.mock.calls.length;
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        expect(mockedFetch.mock.calls).toHaveLength(initialReads + 1);
    });

});
