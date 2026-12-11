import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));

vi.mock('@/lib/api', () => ({ apiFetch: apiFetchMock }));
vi.mock('@/components/ui/toast-store', () => ({
    toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

import { RecoverySection } from '../RecoverySection';

const REPORT = {
    version: '0.98.7',
    database: { ok: true, integrity: 'ok', path: '/data/sencho.db', missingTables: [] },
    encryptionKey: { present: true, valid: true },
    docker: { reachable: true },
    auth: { adminCount: 1, userCount: 1, mfaEnrolledCount: 0, ssoProviders: [] },
    config: {},
};

function json(body: unknown): Promise<Response> {
    return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => body,
    } as unknown as Response);
}

beforeEach(() => {
    apiFetchMock.mockReset();
    localStorage.clear();
});

describe('RecoverySection diagnostics', () => {
    it('still opens the hub diagnostics with no node id even when a remote node is selected', async () => {
        localStorage.setItem('sencho-active-node', '7');
        apiFetchMock.mockImplementation((url: string) => {
            if (url === '/diagnostics') return json(REPORT);
            if (url === '/diagnostics/environment') return json({ checks: [], generatedAt: 1 });
            return json({});
        });

        render(<RecoverySection />);

        await waitFor(() => expect(screen.getByText('System health')).toBeInTheDocument());
        const diagnostics = apiFetchMock.mock.calls.find(([url]) => url === '/diagnostics');
        expect(diagnostics).toBeTruthy();
        expect(diagnostics?.[1]).toMatchObject({ localOnly: true });
        expect(diagnostics?.[1]).not.toHaveProperty('nodeId');

        const environment = apiFetchMock.mock.calls.find(([url]) => url === '/diagnostics/environment');
        expect(environment?.[1]).toMatchObject({ localOnly: true });
        expect(environment?.[1]).not.toHaveProperty('nodeId');
    });
});
