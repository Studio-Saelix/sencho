/**
 * The Settings action that rotates the instance signing secret.
 *
 * The confirmation states every consequence before the request runs, and a
 * successful rotation returns the operator to sign-in because their own
 * session was signed with the replaced value.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
vi.mock('@/components/ui/toast-store', () => ({
    toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));

import { apiFetch } from '@/lib/api';
import { toast } from '@/components/ui/toast-store';
import { SIGNING_SECRET_ROTATION_CONSEQUENCES } from '@/lib/signingSecretRotation';
import { RecoverySection } from '../RecoverySection';

const mockedFetch = apiFetch as unknown as ReturnType<typeof vi.fn>;

const DIAGNOSTICS = {
    version: '1.0.0',
    database: { ok: true, integrity: 'ok', path: '', missingTables: [] },
    encryptionKey: { present: true, valid: true },
    docker: { reachable: true },
    auth: { adminCount: 1, userCount: 1, mfaEnrolledCount: 0, ssoProviders: [] },
    config: {},
};

function jsonResponse(status: number, body: unknown): Response {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(),
        json: async () => body,
        clone() { return this as Response; },
    } as unknown as Response;
}

async function renderReady(rotateResponse: () => Response): Promise<void> {
    mockedFetch.mockImplementation(async (path: string) => {
        if (String(path).includes('/diagnostics/environment')) {
            return jsonResponse(200, { checks: [] });
        }
        if (String(path) === '/system/rotate-signing-secret') {
            return rotateResponse();
        }
        return jsonResponse(200, DIAGNOSTICS);
    });
    render(<RecoverySection />);
    await screen.findByText('Instance signing secret');
}

describe('RecoverySection: rotate the instance signing secret', () => {
    const unauthorized = vi.fn();

    beforeEach(() => {
        mockedFetch.mockReset();
        vi.mocked(toast.error).mockClear();
        vi.mocked(toast.success).mockClear();
        unauthorized.mockReset();
        window.addEventListener('sencho-unauthorized', unauthorized);
    });

    afterEach(() => {
        window.removeEventListener('sencho-unauthorized', unauthorized);
    });

    it('states every consequence before confirming, then returns to sign-in', async () => {
        await renderReady(() => jsonResponse(200, { success: true, consequences: [] }));
        const user = userEvent.setup();

        await user.click(screen.getByRole('button', { name: 'Rotate signing secret' }));

        expect(await screen.findByText('Rotate the signing secret?')).toBeInTheDocument();
        for (const consequence of SIGNING_SECRET_ROTATION_CONSEQUENCES) {
            expect(screen.getByText(consequence)).toBeInTheDocument();
        }

        const confirm = screen.getByRole('button', { name: 'Rotate signing secret' });
        expect(confirm).toBeDisabled();

        // Nothing is sent until the operator confirms.
        expect(mockedFetch.mock.calls.some((call) => call[0] === '/system/rotate-signing-secret')).toBe(false);

        await user.type(screen.getByLabelText('Type ROTATE to confirm'), 'ROTATE');
        expect(confirm).toBeEnabled();
        await user.click(confirm);

        await waitFor(() => {
            expect(mockedFetch).toHaveBeenCalledWith(
                '/system/rotate-signing-secret',
                expect.objectContaining({ method: 'POST', localOnly: true }),
            );
        });
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Signing secret rotated. Sign in again.'));
        await waitFor(() => expect(unauthorized).toHaveBeenCalled());
    });

    it('keeps the dialog open and reports the error when the write fails', async () => {
        await renderReady(() => jsonResponse(500, { error: 'Failed to rotate the instance signing secret.' }));
        const user = userEvent.setup();

        await user.click(screen.getByRole('button', { name: 'Rotate signing secret' }));
        await user.type(screen.getByLabelText('Type ROTATE to confirm'), 'ROTATE');
        await user.click(screen.getByRole('button', { name: 'Rotate signing secret' }));

        await waitFor(() => {
            expect(toast.error).toHaveBeenCalledWith('Failed to rotate the instance signing secret.');
        });
        expect(screen.getByText('Rotate the signing secret?')).toBeInTheDocument();
        expect(unauthorized).not.toHaveBeenCalled();
    });
});
