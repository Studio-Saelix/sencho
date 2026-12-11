/**
 * Coverage for the node-administration grant on the API tokens surface.
 *
 * The control is off by default, exists only for Full Admin tokens, and writes
 * through PATCH /api-tokens/{id}/node-administration. Enabling shows the
 * plain-words warning first; clearing asks for a brief confirmation. A refused
 * or unreachable request must leave the row on its previous state and say why.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/lib/api', () => ({
    apiFetch: vi.fn(),
}));

vi.mock('@/components/ui/toast-store', () => ({
    toast: {
        error: vi.fn(),
        success: vi.fn(),
        warning: vi.fn(),
        info: vi.fn(),
        loading: vi.fn(),
        dismiss: vi.fn(),
    },
}));

// Render CapabilityGate's children directly: the capability gate is not under test.
vi.mock('@/context/NodeContext', () => ({
    useNodes: () => ({
        hasCapability: () => true,
        activeNode: { id: 1, name: 'local' },
        activeNodeMeta: { version: '1.0.0', capabilities: ['api-tokens'], fetchedAt: 0 },
    }),
}));

// The masthead stats hook depends on a provider that is not mounted here.
vi.mock('../settings/MastheadStatsContext', () => ({
    useMastheadStats: () => {},
}));

import { apiFetch } from '@/lib/api';
import { toast } from '@/components/ui/toast-store';
import { ApiTokensSection } from '../ApiTokensSection';

const mockedFetch = apiFetch as unknown as ReturnType<typeof vi.fn>;
const mockedToast = toast as unknown as {
    error: ReturnType<typeof vi.fn>;
    success: ReturnType<typeof vi.fn>;
};

function tokenRow(overrides: Record<string, unknown> = {}) {
    return {
        id: 1,
        name: 'admin-token',
        scope: 'full-admin',
        created_at: 1_700_000_000_000,
        last_used_at: null,
        expires_at: null,
        revoked_at: null,
        node_administration: false,
        ...overrides,
    };
}

function listResponse(tokens: Array<Record<string, unknown>>) {
    return { ok: true, status: 200, json: async () => tokens };
}

function patchResponse(data: Record<string, unknown>) {
    return { ok: true, status: 200, json: async () => data };
}

function errorResponse(status: number, body: Record<string, unknown>) {
    return { ok: false, status, json: async () => body };
}

/** Load one token, then return its node-administration switch. */
async function renderWithToken(overrides: Record<string, unknown> = {}) {
    mockedFetch.mockResolvedValueOnce(listResponse([tokenRow(overrides)]));
    render(<ApiTokensSection />);
    return await screen.findByRole('switch', { name: `Node administration for ${(overrides.name as string) ?? 'admin-token'}` });
}

function patchedBody(): Record<string, unknown> {
    const patch = mockedFetch.mock.calls.find(([, init]) => (init as { method?: string } | undefined)?.method === 'PATCH');
    expect(patch).toBeDefined();
    return JSON.parse((patch![1] as { body: string }).body) as Record<string, unknown>;
}

describe('ApiTokensSection node administration', () => {
    beforeEach(() => {
        mockedFetch.mockReset();
        mockedToast.error.mockReset();
        mockedToast.success.mockReset();
    });

    it('renders the grant off for a Full Admin token and offers the control', async () => {
        const control = await renderWithToken();

        expect(control).toBeEnabled();
        expect(control).not.toBeChecked();
        expect(screen.getByText('Node administration')).toBeInTheDocument();
        expect(screen.queryByText('NODE ADMIN')).toBeNull();
    });

    it('renders an enabled grant as on with the compact list indicator', async () => {
        const control = await renderWithToken({ node_administration: true });

        expect(control).toBeChecked();
        expect(screen.getByText('NODE ADMIN')).toBeInTheDocument();
    });

    it('disables the control for a non-Full-Admin token and states the reason', async () => {
        const control = await renderWithToken({ scope: 'read-only' });

        expect(control).toBeDisabled();
        expect(control).not.toBeChecked();
        expect(control).toHaveAttribute('aria-describedby', 'node-admin-reason-1');
        expect(screen.getByText('Only a Full Admin token can administer nodes. This token is Read Only.')).toBeInTheDocument();
    });

    it('shows the plain-words warning before enabling and does not call the API yet', async () => {
        const user = userEvent.setup();
        const control = await renderWithToken();
        await user.click(control);

        const dialog = await screen.findByRole('alertdialog');
        expect(within(dialog).getByRole('heading', { name: 'Enable node administration' })).toBeInTheDocument();
        expect(dialog).toHaveTextContent(
            /will be able to administer remote nodes on a capable node: change settings, run maintenance and read diagnostics, within the operator session boundary/,
        );
        expect(dialog).toHaveTextContent(/does not cover restore, exports or security policy/i);
        expect(dialog).toHaveTextContent(/stack file content and downloads, the audit-log export, cloud backup download\/upload\/config\/import\/recover\/delete/i);
        expect(dialog).toHaveTextContent(
            /Trivy auto-update switch is part of security policy; installing, updating or removing the scanner binary is separate scanner management/i,
        );
        expect(dialog).toHaveTextContent(
            /still cannot manage users, API tokens, secrets, host bootstrap or signing-key rotation/,
        );
        expect(dialog).toHaveTextContent(
            /Browsing recovery metadata and point paths stays readable without this grant/,
        );
        expect(dialog).toHaveTextContent('TOKEN 1');
        expect(mockedFetch.mock.calls.filter(([, init]) => (init as { method?: string } | undefined)?.method === 'PATCH')).toHaveLength(0);
    });

    it('enables with an explicit confirm body and shows the resulting state', async () => {
        const user = userEvent.setup();
        const control = await renderWithToken();
        mockedFetch.mockResolvedValueOnce(patchResponse({
            id: 1,
            name: 'admin-token',
            scope: 'full-admin',
            node_administration: true,
        }));

        await user.click(control);
        const dialog = await screen.findByRole('alertdialog');
        await user.click(within(dialog).getByRole('button', { name: 'Enable node administration' }));

        await waitFor(() => expect(mockedToast.success).toHaveBeenCalledWith('Node administration enabled for admin-token.'));
        expect(patchedBody()).toEqual({ node_administration: true, confirm: true });
        expect(
            mockedFetch.mock.calls.find(([, init]) => (init as { method?: string } | undefined)?.method === 'PATCH')?.[0],
        ).toBe('/api-tokens/1/node-administration');
        await waitFor(() => expect(control).toBeChecked());
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        expect(screen.getByText('NODE ADMIN')).toBeInTheDocument();
    });

    it('clears with a brief confirmation, no confirm flag, and shows the resulting state', async () => {
        const user = userEvent.setup();
        const control = await renderWithToken({ node_administration: true });
        mockedFetch.mockResolvedValueOnce(patchResponse({
            id: 1,
            name: 'admin-token',
            scope: 'full-admin',
            node_administration: false,
        }));

        await user.click(control);
        const dialog = await screen.findByRole('alertdialog');
        expect(within(dialog).getByRole('heading', { name: 'Clear node administration' })).toBeInTheDocument();
        expect(dialog).toHaveTextContent(
            /can no longer change settings, run maintenance or read diagnostics on a remote node/,
        );
        expect(dialog).toHaveTextContent(/Restore and security policy writes were never part of the grant/);
        await user.click(within(dialog).getByRole('button', { name: 'Clear grant' }));

        await waitFor(() => expect(mockedToast.success).toHaveBeenCalledWith('Node administration cleared for admin-token.'));
        expect(patchedBody()).toEqual({ node_administration: false });
        await waitFor(() => expect(control).not.toBeChecked());
        expect(screen.queryByText('NODE ADMIN')).toBeNull();
    });

    it('reports a 400 refusal with the server message and keeps the grant off', async () => {
        const user = userEvent.setup();
        const control = await renderWithToken();
        const serverMessage = 'Enabling node administration requires confirm: true. The token will reach settings, maintenance, restore and security policy on capable nodes.';
        mockedFetch.mockResolvedValueOnce(errorResponse(400, { error: serverMessage, code: 'CONFIRMATION_REQUIRED' }));

        await user.click(control);
        const dialog = await screen.findByRole('alertdialog');
        await user.click(within(dialog).getByRole('button', { name: 'Enable node administration' }));

        await waitFor(() => expect(mockedToast.error).toHaveBeenCalledWith(serverMessage));
        expect(mockedToast.success).not.toHaveBeenCalled();
        expect(control).not.toBeChecked();
        expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    });

    it('reports a 403 refusal with the server message and keeps the grant off', async () => {
        const user = userEvent.setup();
        const control = await renderWithToken();
        mockedFetch.mockResolvedValueOnce(errorResponse(403, { error: 'Admin access required.', code: 'ADMIN_REQUIRED' }));

        await user.click(control);
        const dialog = await screen.findByRole('alertdialog');
        await user.click(within(dialog).getByRole('button', { name: 'Enable node administration' }));

        await waitFor(() => expect(mockedToast.error).toHaveBeenCalledWith('Admin access required.'));
        expect(mockedToast.success).not.toHaveBeenCalled();
        expect(control).not.toBeChecked();
    });

    it('reports a network failure honestly and keeps the grant off', async () => {
        const user = userEvent.setup();
        const control = await renderWithToken();
        mockedFetch.mockRejectedValueOnce(new Error('Failed to fetch'));

        await user.click(control);
        const dialog = await screen.findByRole('alertdialog');
        await user.click(within(dialog).getByRole('button', { name: 'Enable node administration' }));

        await waitFor(() => expect(mockedToast.error).toHaveBeenCalledWith('Network error. Node administration was not changed.'));
        expect(mockedToast.success).not.toHaveBeenCalled();
        expect(control).not.toBeChecked();
    });

    it('opens from the keyboard, traps focus in the confirmation, and closes on Escape', async () => {
        const user = userEvent.setup();
        const control = await renderWithToken();
        control.focus();
        expect(control).toHaveFocus();

        await user.keyboard(' ');
        const dialog = await screen.findByRole('alertdialog');
        await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
        expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();

        await user.keyboard('{Escape}');
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        expect(control).toHaveFocus();
        expect(mockedFetch.mock.calls.filter(([, init]) => (init as { method?: string } | undefined)?.method === 'PATCH')).toHaveLength(0);
    });
});
