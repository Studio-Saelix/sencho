import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { apiFetchMock } = vi.hoisted(() => ({
    apiFetchMock: vi.fn(),
}));

vi.mock('@/lib/api', () => ({ apiFetch: apiFetchMock }));
vi.mock('@/components/ui/toast-store', () => ({
    toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

import { NodeDiagnosticsSheet } from '../NodeDiagnosticsSheet';
import type { OperatorIdentityView } from '@/lib/operatorTrust';

const NODE = { id: 7, name: 'edge-01', type: 'remote' as const, mode: 'pilot_agent' };
const PINNED_CAPABILITIES = ['operator-sessions-v1', 'operator-assertion-v1'];
const REPORTED_AT = Date.UTC(2026, 0, 2, 3, 4, 5);

const IDENTITY: OperatorIdentityView = {
    bound: 'installation-1',
    boundAt: Date.UTC(2026, 0, 1, 2, 3, 4),
    pending: null,
    pendingAt: null,
    reportedKeyIds: ['hk_0123456789abcdef0123456789abcdef'],
    reportedAt: REPORTED_AT,
    activeKid: 'hk_0123456789abcdef0123456789abcdef',
    activeFingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    retiredKids: [],
    retiredKeys: [],
    state: 'pinned',
};

const REPORT = {
    version: '0.98.7',
    database: { ok: true, integrity: 'ok', path: '/data/sencho.db', missingTables: [] },
    encryptionKey: { present: true, valid: true },
    docker: { reachable: true },
    auth: { adminCount: 2, userCount: 5, mfaEnrolledCount: 1, ssoProviders: [] },
    config: {},
};

const ENVIRONMENT = {
    checks: [
        { id: 'docker_socket' as const, label: 'Docker engine', status: 'pass' as const, detail: 'Docker answers.' },
        { id: 'tls' as const, label: 'TLS', status: 'warn' as const, detail: 'Plain HTTP.', remediation: 'Terminate TLS in front.' },
    ],
    generatedAt: REPORTED_AT,
};

function json(status: number, body: unknown): Promise<Response> {
    return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    } as unknown as Response);
}

function identity(overrides: Partial<OperatorIdentityView> = {}): OperatorIdentityView {
    return { ...IDENTITY, ...overrides };
}

function renderSheet(overrides: Partial<React.ComponentProps<typeof NodeDiagnosticsSheet>> = {}) {
    return render(
        <NodeDiagnosticsSheet
            open
            onOpenChange={() => {}}
            node={NODE}
            isAdmin
            version="0.98.7"
            capabilities={PINNED_CAPABILITIES}
            onRetryCapabilities={vi.fn()}
            {...overrides}
        />,
    );
}

beforeEach(() => {
    apiFetchMock.mockReset();
});

describe('NodeDiagnosticsSheet', () => {
    it('reads both node routes and renders the report and environment for a capable node', async () => {
        apiFetchMock.mockImplementation((url: string) => {
            if (url === '/nodes/7/operator-identity') return json(200, identity());
            if (url === '/diagnostics') return json(200, REPORT);
            if (url === '/diagnostics/environment') return json(200, ENVIRONMENT);
            return json(404, { error: 'not found' });
        });

        renderSheet();

        expect(await screen.findByTestId('node-diagnostics-report')).toHaveTextContent('0.98.7');
        expect(screen.getByTestId('node-diagnostics-report')).toHaveTextContent('2 of 5 users');
        expect(await screen.findByText('Docker engine')).toBeInTheDocument();
        expect(screen.getByText('Terminate TLS in front.')).toBeInTheDocument();

        await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/diagnostics', { nodeId: 7 }));
        expect(apiFetchMock).toHaveBeenCalledWith('/diagnostics/environment', { nodeId: 7 });
        const diagnosticsCall = apiFetchMock.mock.calls.find(([url]) => url === '/diagnostics');
        expect(diagnosticsCall?.[1]).not.toHaveProperty('localOnly');
    });

    it('names an unpinned node and sends no diagnostics request', async () => {
        apiFetchMock.mockImplementation((url: string) => {
            if (url === '/nodes/7/operator-identity') {
                return json(200, identity({ state: 'unpinned', bound: null, boundAt: null, reportedKeyIds: [] }));
            }
            return json(200, REPORT);
        });

        renderSheet();

        await waitFor(() => expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'unpinned'));
        expect(screen.getByTestId('status-answer')).toHaveTextContent('Hub key not pinned');
        expect(screen.queryByRole('button', { name: /read capabilities again/i })).not.toBeInTheDocument();
        expect(apiFetchMock.mock.calls.map(([url]) => String(url))).not.toContain('/diagnostics');
        expect(apiFetchMock.mock.calls.map(([url]) => String(url))).not.toContain('/diagnostics/environment');
    });

    it('names an unbound installation identity and sends no diagnostics request', async () => {
        apiFetchMock.mockImplementation((url: string) => {
            if (url === '/nodes/7/operator-identity') {
                return json(200, identity({ state: 'identity_unbound', bound: null, boundAt: null }));
            }
            return json(200, REPORT);
        });

        renderSheet();

        await waitFor(() => expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'identity_unbound'));
        const answer = screen.getByTestId('status-answer');
        expect(answer).toHaveTextContent('Installation identity not bound');
        expect(answer).toHaveTextContent('Open Remote administration for this node, bind the installation identity, then retry.');
        expect(answer).not.toHaveTextContent('below');
        expect(screen.queryByRole('button', { name: /read capabilities again/i })).not.toBeInTheDocument();
        expect(apiFetchMock.mock.calls.map(([url]) => String(url))).not.toContain('/diagnostics');
    });

    it('names the upgrade for a legacy node without the session capability', () => {
        apiFetchMock.mockImplementation(() => json(200, REPORT));

        renderSheet({ capabilities: ['stacks', 'fleet'], version: '0.98.5' });

        const answer = screen.getByTestId('status-answer');
        expect(answer).toHaveAttribute('data-state', 'legacy');
        expect(answer).toHaveTextContent('Node upgrade required');
        expect(answer).toHaveTextContent('0.98.6 or later');
        expect(screen.queryByRole('button', { name: /read capabilities again/i })).not.toBeInTheDocument();
        expect(apiFetchMock).not.toHaveBeenCalled();
    });

    it('names the upgrade for a node without operator-assertion-v1', () => {
        apiFetchMock.mockImplementation(() => json(200, REPORT));

        renderSheet({ capabilities: ['operator-sessions-v1'], version: '0.98.6' });

        const answer = screen.getByTestId('status-answer');
        expect(answer).toHaveAttribute('data-state', 'capability');
        expect(answer).toHaveTextContent('operator-assertion-v1');
        expect(answer).toHaveTextContent('Upgrade Sencho on the node');
        expect(screen.getByRole('button', { name: /read capabilities again/i })).toBeInTheDocument();
        expect(apiFetchMock).not.toHaveBeenCalled();
    });

    it('offers a capability re-read when the node capability report is missing', () => {
        const onRetryCapabilities = vi.fn();
        apiFetchMock.mockImplementation(() => json(200, REPORT));

        renderSheet({ capabilities: [], onRetryCapabilities });

        const answer = screen.getByTestId('status-answer');
        expect(answer).toHaveAttribute('data-state', 'capability_unknown');
        expect(answer).toHaveTextContent('Node capabilities not read');
        const retry = screen.getByRole('button', { name: /read capabilities again/i });
        expect(retry.className).toContain('max-md:min-h-11');
        retry.click();
        expect(onRetryCapabilities).toHaveBeenCalledTimes(1);
        expect(apiFetchMock).not.toHaveBeenCalled();
    });

    it('refuses a viewer without admin and sends no request at all', () => {
        apiFetchMock.mockImplementation(() => json(200, REPORT));

        renderSheet({ isAdmin: false });

        const answer = screen.getByTestId('status-answer');
        expect(answer).toHaveAttribute('data-state', 'not_admin');
        expect(answer).toHaveTextContent('Administrator role required');
        expect(answer).toHaveTextContent('no request was sent');
        expect(apiFetchMock).not.toHaveBeenCalled();
    });

    it('keeps loading honest before either node report answers', async () => {
        let resolveReport!: (value: Response) => void;
        apiFetchMock.mockImplementation((url: string) => {
            if (url === '/nodes/7/operator-identity') return json(200, identity());
            if (url === '/diagnostics') return new Promise<Response>((resolve) => { resolveReport = resolve; });
            if (url === '/diagnostics/environment') return json(200, ENVIRONMENT);
            return json(404, { error: 'not found' });
        });

        renderSheet();

        const loading = await screen.findByTestId('node-diagnostics-loading');
        expect(loading).toHaveTextContent('Reading diagnostics');
        expect(screen.queryByTestId('node-diagnostics-report')).not.toBeInTheDocument();

        resolveReport({ ok: true, status: 200, json: async () => REPORT } as Response);
        expect(await screen.findByTestId('node-diagnostics-report')).toBeInTheDocument();
    });

    it('shows a failed read and retries only the failed report', async () => {
        let reportReads = 0;
        apiFetchMock.mockImplementation((url: string) => {
            if (url === '/nodes/7/operator-identity') return json(200, identity());
            if (url === '/diagnostics') {
                reportReads += 1;
                return reportReads === 1
                    ? json(503, { error: 'The node did not answer.', code: 'REMOTE_UNREACHABLE' })
                    : json(200, REPORT);
            }
            if (url === '/diagnostics/environment') return json(200, ENVIRONMENT);
            return json(404, { error: 'not found' });
        });

        renderSheet();

        expect(await screen.findByText('Could not read this report')).toBeInTheDocument();
        expect(screen.getByText('The node did not answer. Check that it is online, then retry.')).toBeInTheDocument();
        expect(screen.getByText('Docker engine')).toBeInTheDocument();

        await userEvent.click(within(screen.getByTestId('node-diagnostics-sheet')).getByRole('button', { name: 'Retry' }));

        expect(await screen.findByTestId('node-diagnostics-report')).toHaveTextContent('0.98.7');
        expect(reportReads).toBe(2);
        const envReads = apiFetchMock.mock.calls.filter(([url]) => url === '/diagnostics/environment').length;
        expect(envReads).toBe(1);
    });

    it('never renders a prohibited secret value from either response', async () => {
        const secretReport = {
            ...REPORT,
            docker: { reachable: false, error: 'auth_jwt_secret=super-secret-jwt' },
            config: {
                auth_jwt_secret: 'super-secret-jwt',
                'encryption.key': 'super-secret-encryption',
                'pilot.jwt': 'super-secret-pilot',
                SENCHO_HUB_OPERATOR_KEY_B64: 'super-secret-operator-key',
            },
        };
        const secretEnvironment = {
            ...ENVIRONMENT,
            checks: [
                {
                    id: 'tls' as const,
                    label: 'TLS',
                    status: 'fail' as const,
                    detail: 'pilot.jwt=super-secret-pilot and SENCHO_HUB_OPERATOR_KID=super-secret-kid',
                    remediation: 'encryption.key=super-secret-encryption',
                },
            ],
            generatedAt: REPORTED_AT,
        };
        apiFetchMock.mockImplementation((url: string) => {
            if (url === '/nodes/7/operator-identity') return json(200, identity());
            if (url === '/diagnostics') return json(200, secretReport);
            if (url === '/diagnostics/environment') return json(200, secretEnvironment);
            return json(404, { error: 'not found' });
        });

        renderSheet();

        await screen.findByTestId('node-diagnostics-report');
        await screen.findByText('TLS');
        const sheetText = screen.getByTestId('node-diagnostics-sheet').textContent ?? '';
        for (const secret of [
            'super-secret-jwt',
            'super-secret-encryption',
            'super-secret-pilot',
            'super-secret-operator-key',
            'super-secret-kid',
        ]) {
            expect(sheetText).not.toContain(secret);
        }
        expect(sheetText).toContain('[redacted]');
    });
});
