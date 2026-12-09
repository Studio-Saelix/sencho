import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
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

describe('PilotReenrollmentSheet', () => {
    it('lists every node, including offline and ineligible, with credential state, generation, last seen and agent version', async () => {
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await waitFor(() => expect(screen.getByText('legacy-edge')).toBeInTheDocument());
        expect(screen.getByText('waiting-edge')).toBeInTheDocument();
        expect(screen.getByText('current-edge')).toBeInTheDocument();
        expect(screen.getByText('central')).toBeInTheDocument();
        expect(screen.getByText('Legacy credential')).toBeInTheDocument();
        expect(screen.getByText('Re-enrollment pending')).toBeInTheDocument();
        expect(screen.getByText('Current credential')).toBeInTheDocument();
        expect(screen.getByText('Not a Pilot')).toBeInTheDocument();
        expect(screen.getByText('Re-enrolled out-of-band')).toBeInTheDocument();
        expect(screen.getByText('deadbeef…')).toBeInTheDocument();
        expect(screen.getAllByText('v1.2.3').length).toBeGreaterThan(0);
        // Workflow B is a credential state, not an identity assertion.
        expect(screen.queryByText(/identity verified/i)).not.toBeInTheDocument();
    });

    it('requires the secret-for-N-nodes confirmation before it sends, then shows results once', async () => {
        const user = userEvent.setup();
        render(<PilotReenrollmentSheet open onOpenChange={() => {}} />);
        await waitFor(() => expect(screen.getByText('waiting-edge')).toBeInTheDocument());

        await user.click(screen.getByLabelText('Select waiting-edge'));
        await user.click(screen.getByRole('button', { name: /re-enroll selected/i }));
        expect(screen.getByText('This is a secret for 1 node.')).toBeInTheDocument();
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
});
