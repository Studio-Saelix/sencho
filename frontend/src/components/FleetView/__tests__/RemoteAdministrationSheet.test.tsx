import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

const { apiFetchMock, copyToClipboardMock } = vi.hoisted(() => ({
    apiFetchMock: vi.fn(),
    copyToClipboardMock: vi.fn(async () => {}),
}));

vi.mock('@/lib/api', () => ({ apiFetch: apiFetchMock }));
vi.mock('@/lib/clipboard', () => ({ copyToClipboard: copyToClipboardMock }));
vi.mock('@/components/ui/toast-store', () => ({
    toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

import { RemoteAdministrationSheet } from '../RemoteAdministrationSheet';
import type { OperatorIdentityView, OperatorPinView } from '@/lib/operatorTrust';

const REPORTED_AT = Date.UTC(2026, 0, 2, 3, 4, 5);
const BOUND_AT = Date.UTC(2026, 0, 1, 2, 3, 4);
const PENDING_AT = Date.UTC(2026, 0, 3, 4, 5, 6);

const ACTIVE_KID = 'hk_0123456789abcdef0123456789abcdef';
const ACTIVE_FP = 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const NODE = { id: 7, name: 'edge-01', type: 'remote' as const, mode: 'pilot_agent' };

function identity(overrides: Partial<OperatorIdentityView> = {}): OperatorIdentityView {
    return {
        bound: 'installation-1',
        boundAt: BOUND_AT,
        pending: null,
        pendingAt: null,
        reportedKeyIds: [ACTIVE_KID],
        reportedAt: REPORTED_AT,
        activeKid: ACTIVE_KID,
        activeFingerprint: ACTIVE_FP,
        retiredKids: ['hk_retired'],
        state: 'pinned',
        ...overrides,
    };
}

const UNBOUND = identity({ bound: null, boundAt: null, state: 'identity_unbound' });
const PENDING = identity({ pending: 'installation-2', pendingAt: PENDING_AT });
const UNPINNED = identity({ bound: null, boundAt: null, reportedKeyIds: [], state: 'unpinned' });
const RETIRED = identity({ reportedKeyIds: ['hk_retired'], state: 'retired' });
const FOREIGN = identity({ reportedKeyIds: ['hk_unknown'], state: 'foreign' });

const PIN_COPYABLE: OperatorPinView = {
    instanceId: '11111111-1111-4111-8111-111111111111',
    kid: ACTIVE_KID,
    fingerprint: ACTIVE_FP,
    activatedAt: BOUND_AT,
    confidentialRequest: true,
    warning: null,
    state: 'unpinned',
    stateAsOf: REPORTED_AT,
    publicKeyPem: '-----BEGIN PUBLIC KEY-----',
    environment: {
        SENCHO_HUB_OPERATOR_INSTANCE: '11111111-1111-4111-8111-111111111111',
        SENCHO_HUB_OPERATOR_KID: ACTIVE_KID,
        SENCHO_HUB_OPERATOR_KEY_B64: 'base64-spki-der',
        SENCHO_HUB_OPERATOR_ACTIVATED_AT: String(BOUND_AT),
    },
    yamlLines: [
        `      SENCHO_HUB_OPERATOR_INSTANCE: "11111111-1111-4111-8111-111111111111"`,
        `      SENCHO_HUB_OPERATOR_KID: "${ACTIVE_KID}"`,
        `      SENCHO_HUB_OPERATOR_KEY_B64: "base64-spki-der"`,
        `      SENCHO_HUB_OPERATOR_ACTIVATED_AT: "${BOUND_AT}"`,
    ],
};

const PIN_INFORMATIONAL: OperatorPinView = {
    instanceId: PIN_COPYABLE.instanceId,
    kid: ACTIVE_KID,
    fingerprint: ACTIVE_FP,
    activatedAt: BOUND_AT,
    confidentialRequest: false,
    warning: 'This response was served over plain HTTP to a non-loopback client. A plain HTTP hub page is not a trust anchor.',
    state: 'unpinned',
    stateAsOf: REPORTED_AT,
    authority: 'hub_host_cli_or_file',
};

function json(status: number, body: unknown): Promise<Response> {
    return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    } as unknown as Response);
}

function reads(identityBody: OperatorIdentityView, pinBody: OperatorPinView | null = null) {
    apiFetchMock.mockImplementation((url: string) => {
        if (url.endsWith('/operator-identity')) return json(200, identityBody);
        if (url.endsWith('/operator-pin') && pinBody) return json(200, pinBody);
        return json(404, { error: 'not found' });
    });
}

const RETIRED_KID = 'hk_fedcba9876543210fedcba9876543210';

function readsWithKeys(keys: unknown[] | null, identityBody: OperatorIdentityView = identity()) {
    apiFetchMock.mockImplementation((url: string) => {
        if (url.endsWith('/operator-identity')) return json(200, identityBody);
        if (url.endsWith('/operator-trust/hub-keys')) {
            return keys === null ? json(500, { error: 'boom' }) : json(200, { activeKid: ACTIVE_KID, keys });
        }
        return json(404, { error: 'not found' });
    });
}

function retiredKey(state: unknown, nodes?: unknown[]) {
    return {
        kid: RETIRED_KID,
        fingerprint: ACTIVE_FP,
        retiredAt: REPORTED_AT,
        active: false,
        nodes: nodes ?? [{ nodeId: NODE.id, name: NODE.name, state }],
    };
}

function renderPanel(overrides: Partial<React.ComponentProps<typeof RemoteAdministrationSheet>> = {}) {
    return render(
        <RemoteAdministrationSheet
            open
            onOpenChange={() => {}}
            node={NODE}
            canManage
            version="0.98.7"
            {...overrides}
        />,
    );
}

async function answer() {
    return screen.findByTestId('status-answer');
}

beforeEach(() => {
    apiFetchMock.mockReset();
    copyToClipboardMock.mockClear();
});
afterEach(() => {
    vi.useRealTimers();
});

describe('RemoteAdministrationSheet', () => {
    it.each([
        ['pinned', identity(), 'Administration available within your role', '0.98.7'],
        ['unpinned', UNPINNED, 'Hub key not pinned', '0.98.7'],
        ['identity_unbound', UNBOUND, 'Installation identity not bound', '0.98.7'],
        ['pending', PENDING, 'Identity change waiting for confirmation', '0.98.7'],
        ['retired', RETIRED, 'Key retired, re-pin needed', '0.98.7'],
        ['foreign', FOREIGN, 'The node trusts a different hub key', '0.98.7'],
        ['too_old', identity(), 'Node version too old, upgrade needed', '0.98.5'],
    ] as const)('renders the %s state in plain words', async (state, identityBody, title, version) => {
        reads(identityBody, PIN_COPYABLE);
        renderPanel({ version });
        await waitFor(() => expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', state));
        const el = screen.getByTestId('status-answer');
        expect(within(el).getByText(title)).toBeInTheDocument();
        expect(screen.getByTestId('operator-trust-advisory')).toHaveTextContent('As of the last connect');
        expect(screen.getByTestId('operator-trust-advisory')).toHaveTextContent(new Date(REPORTED_AT).toLocaleString());
        expect(screen.getByTestId('operator-trust-advisory')).toHaveTextContent('advisory');
        expect(screen.getByTestId('operator-trust-advisory')).toHaveTextContent('server enforces authority');
    });

    it('shows the active key id and fingerprint when the node is pinned', async () => {
        reads(identity());
        renderPanel();
        expect(await screen.findByTestId('operator-active-kid')).toHaveTextContent(ACTIVE_KID);
        expect(screen.getByTestId('operator-active-fingerprint')).toHaveTextContent(ACTIVE_FP);
        expect(screen.getByTestId('operator-bound-id')).toHaveTextContent('installation-1');
    });

    it('uses the advertised capabilities to name an upgrade even when the version looks current', async () => {
        reads(identity());
        renderPanel({ version: '0.98.7', capabilities: ['stacks', 'fleet'] });
        await waitFor(() => expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'too_old'));
        expect(screen.getByTestId('status-answer')).toHaveTextContent('Node version too old, upgrade needed');
        expect(screen.getByRole('link', { name: 'Upgrade guidance' })).toHaveAttribute('href', 'https://docs.sencho.io/operations/upgrade');
    });

    it('tells a proxy node to pin through its own API and never names a trust settings UI', async () => {
        reads(UNPINNED);
        renderPanel({ node: { ...NODE, mode: 'proxy' }, capabilities: null });
        await waitFor(() => expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'unknown'));
        const proxy = await screen.findByTestId('operator-pin-proxy');
        expect(proxy).toHaveTextContent(/local administrator on the node posts the active hub key/);
        expect(proxy).toHaveTextContent('/api/operator-trust/trusted-hubs');
        expect(proxy).not.toHaveTextContent(/trust settings/i);
        expect(screen.queryByTestId('operator-pin-block')).not.toBeInTheDocument();
        expect(apiFetchMock.mock.calls.map(([url]) => String(url))).not.toContain('/nodes/7/operator-pin');
    });

    it('renders a proxy with the capability advertised as admin ready, not unpinned', async () => {
        reads(identity({ reportedKeyIds: [], state: 'unpinned' }));
        renderPanel({
            node: { ...NODE, mode: 'proxy' },
            capabilities: ['operator-sessions-v1', 'operator-assertion-v1'],
        });
        await waitFor(() => expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'pinned'));
        expect(screen.getByTestId('status-answer')).toHaveTextContent('Administration available within your role');
        expect(screen.queryByText('Hub key not pinned')).not.toBeInTheDocument();
        expect(screen.queryByTestId('operator-pin-proxy')).not.toBeInTheDocument();
    });

    it('keeps the compose pin block for a Pilot and does not offer the proxy API path', async () => {
        reads(UNPINNED, PIN_COPYABLE);
        renderPanel();
        await screen.findByTestId('operator-pin-block');
        expect(screen.getByTestId('operator-pin-block')).toHaveTextContent(/sencho-agent/);
        expect(screen.queryByTestId('operator-pin-proxy')).not.toBeInTheDocument();
        expect(screen.queryByTestId('operator-pin-proxy-cli')).not.toBeInTheDocument();
    });

    it('offers a verify verb that says the state waits for an agent reconnect', async () => {
        reads(UNPINNED, PIN_COPYABLE);
        renderPanel();
        const verify = await screen.findByTestId('operator-pin-verify');
        expect(verify).toHaveTextContent(/changes only when the agent reconnects and reports the key/);
        const button = within(verify).getByRole('button', { name: 'Verify pin' });
        apiFetchMock.mockClear();
        await userEvent.click(button);
        await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/nodes/7/operator-identity', { localOnly: true }));
    });

    it('opens on the pin step when the Fleet chip asked for it', async () => {
        reads(UNPINNED, PIN_COPYABLE);
        renderPanel({ focusPinOnOpen: true });
        await waitFor(() => expect(screen.getByTestId('operator-pin-step')).toHaveFocus());
        expect(screen.getByTestId('operator-pin-environment')).toBeInTheDocument();
    });

    it('keeps loading honest: it is not offline and not unpinned', async () => {
        let resolveRead!: (value: Response) => void;
        apiFetchMock.mockReturnValue(new Promise<Response>((resolve) => { resolveRead = resolve; }));
        renderPanel();
        const el = await answer();
        expect(el).toHaveAttribute('data-state', 'loading');
        expect(within(el).getByText('Reading administration state')).toBeInTheDocument();
        expect(screen.queryByText('Hub key not pinned')).not.toBeInTheDocument();
        expect(screen.queryByText('Offline')).not.toBeInTheDocument();
        resolveRead({ ok: true, status: 200, json: async () => identity() } as Response);
        await waitFor(() => expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'pinned'));
    });

    it('shows the informational-only pin view with the warning, authority and CLI, and no copy action', async () => {
        reads(UNPINNED, PIN_INFORMATIONAL);
        renderPanel();
        const info = await screen.findByTestId('operator-pin-informational');
        expect(info).toHaveTextContent(/not a trust anchor/);
        expect(screen.getByTestId('operator-pin-authority')).toHaveTextContent('hub_host_cli_or_file');
        expect(screen.getByTestId('operator-pin-cli')).toHaveTextContent('node dist/cli/operatorKey.js show');
        expect(screen.queryByTestId('operator-pin-environment')).not.toBeInTheDocument();
        expect(screen.queryByTestId('operator-pin-yaml')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /copy/i })).not.toBeInTheDocument();
    });

    it('copies the four environment lines and the YAML from a confidential pin block', async () => {
        reads(UNPINNED, PIN_COPYABLE);
        renderPanel();
        await screen.findByTestId('operator-pin-block');

        const expectedEnvironment = [
            `SENCHO_HUB_OPERATOR_INSTANCE=11111111-1111-4111-8111-111111111111`,
            `SENCHO_HUB_OPERATOR_KID=${ACTIVE_KID}`,
            'SENCHO_HUB_OPERATOR_KEY_B64=base64-spki-der',
            `SENCHO_HUB_OPERATOR_ACTIVATED_AT=${BOUND_AT}`,
        ].join('\n');
        const envCopy = screen.getByRole('button', { name: 'Copy environment lines' });
        expect(envCopy.className).toContain('max-md:min-h-11');
        await userEvent.click(envCopy);
        await waitFor(() => expect(copyToClipboardMock).toHaveBeenLastCalledWith(expectedEnvironment));

        const yamlCopy = screen.getByRole('button', { name: 'Copy YAML' });
        await userEvent.click(yamlCopy);
        await waitFor(() => expect(copyToClipboardMock).toHaveBeenLastCalledWith(PIN_COPYABLE.yamlLines!.join('\n')));
    });

    it('binds an unbound identity through the refresh route and shows the result', async () => {
        let identityReads = 0;
        apiFetchMock.mockImplementation((url: string) => {
            if (url.endsWith('/operator-identity/refresh')) {
                return json(200, { success: true, installationId: 'installation-1', boundAt: BOUND_AT, confirmed: false });
            }
            if (url.endsWith('/operator-identity')) {
                identityReads += 1;
                return json(200, identityReads === 1 ? UNBOUND : identity());
            }
            return json(404, { error: 'not found' });
        });
        renderPanel();

        const bind = await screen.findByRole('button', { name: 'Bind installation identity' });
        expect(bind.className).toContain('max-md:min-h-11');
        await userEvent.click(bind);

        await waitFor(() => expect(screen.getByTestId('operator-identity-result')).toHaveTextContent('installation-1'));
        const post = apiFetchMock.mock.calls.find(([url]) => String(url).endsWith('/operator-identity/refresh'));
        expect(post).toBeTruthy();
        expect(post![1]).toMatchObject({ method: 'POST', localOnly: true });
        expect(JSON.parse(String((post![1] as RequestInit).body))).toEqual({});
        await waitFor(() => expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'pinned'));
    });

    it('shows the bind failure and keeps the state unbound', async () => {
        apiFetchMock.mockImplementation((url: string) => {
            if (url.endsWith('/operator-identity/refresh')) {
                return json(503, { error: 'The node did not answer, so its installation identity cannot be read right now.', code: 'NODE_IDENTITY_UNAVAILABLE' });
            }
            if (url.endsWith('/operator-identity')) return json(200, UNBOUND);
            return json(404, { error: 'not found' });
        });
        renderPanel();

        await userEvent.click(await screen.findByRole('button', { name: 'Bind installation identity' }));
        const error = await screen.findByTestId('operator-identity-error');
        expect(error).toHaveTextContent('The node did not answer');
        expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'identity_unbound');
    });

    it('confirms a pending identity with the recorded value and shows the result', async () => {
        let identityReads = 0;
        apiFetchMock.mockImplementation((url: string) => {
            if (url.endsWith('/operator-identity/refresh')) {
                return json(200, { success: true, installationId: 'installation-2', boundAt: BOUND_AT, confirmed: true });
            }
            if (url.endsWith('/operator-identity')) {
                identityReads += 1;
                return json(200, identityReads === 1 ? PENDING : identity({ bound: 'installation-2' }));
            }
            return json(404, { error: 'not found' });
        });
        renderPanel();

        expect(await screen.findByTestId('operator-pending-id')).toHaveTextContent('installation-2');
        await userEvent.click(screen.getByRole('button', { name: 'Confirm installation identity' }));

        await waitFor(() => expect(screen.getByTestId('operator-identity-result')).toHaveTextContent('installation-2'));
        const post = apiFetchMock.mock.calls.find(([url]) => String(url).endsWith('/operator-identity/refresh'));
        expect(JSON.parse(String((post![1] as RequestInit).body))).toEqual({ confirm: true, installationId: 'installation-2' });
        await waitFor(() => expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'pinned'));
    });

    it('shows a refused confirmation and re-reads the pending state', async () => {
        apiFetchMock.mockImplementation((url: string) => {
            if (url.endsWith('/operator-identity/refresh')) {
                return json(409, { error: 'The confirmed value does not match the identity the node presented.', code: 'NODE_IDENTITY_CHANGED' });
            }
            if (url.endsWith('/operator-identity')) return json(200, PENDING);
            return json(404, { error: 'not found' });
        });
        renderPanel();

        await userEvent.click(await screen.findByRole('button', { name: 'Confirm installation identity' }));
        expect(await screen.findByTestId('operator-identity-error')).toHaveTextContent('does not match the identity');
        expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'pending');
    });

    it('keeps the previous state marked stale when a later read fails, and retries', async () => {
        let identityReads = 0;
        apiFetchMock.mockImplementation((url: string) => {
            if (url.endsWith('/operator-identity')) {
                identityReads += 1;
                if (identityReads === 1) return json(200, identity());
                if (identityReads === 2) return json(503, { error: 'The hub could not read the node identity.' });
                return json(200, identity({ bound: 'installation-9' }));
            }
            return json(404, { error: 'not found' });
        });
        renderPanel();
        await waitFor(() => expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'pinned'));

        await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
        await waitFor(() => expect(screen.getByTestId('status-marker')).toHaveTextContent('stale'));
        expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'pinned');
        expect(screen.getByTestId('status-answer-detail')).toHaveTextContent('The hub could not read the node identity.');

        await userEvent.click(within(screen.getByTestId('status-answer')).getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(screen.queryByTestId('status-marker')).not.toBeInTheDocument());
        expect(screen.getByTestId('operator-bound-id')).toHaveTextContent('installation-9');
    });

    it('shows a failed first read with its cause and a working Retry', async () => {
        let identityReads = 0;
        apiFetchMock.mockImplementation((url: string) => {
            if (url.endsWith('/operator-identity')) {
                identityReads += 1;
                if (identityReads === 1) return json(503, { error: 'The hub could not read the node identity.' });
                return json(200, identity());
            }
            return json(404, { error: 'not found' });
        });
        renderPanel();
        await waitFor(() => expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'load_failed'));
        const el = screen.getByTestId('status-answer');
        expect(el).toHaveTextContent('Could not read administration state');
        expect(el).toHaveTextContent('The hub could not read the node identity.');
        expect(screen.queryByText('Hub key not pinned')).not.toBeInTheDocument();

        await userEvent.click(within(el).getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(screen.getByTestId('status-answer')).toHaveAttribute('data-state', 'pinned'));
    });

    it('traps focus inside the panel, closes on Escape and returns focus to the trigger', async () => {
        reads(identity());
        function Harness() {
            const [open, setOpen] = useState(false);
            return (
                <>
                    <button type="button" onClick={() => setOpen(true)}>Open remote administration</button>
                    <RemoteAdministrationSheet
                        open={open}
                        onOpenChange={setOpen}
                        node={NODE}
                        canManage
                        version="0.98.7"
                    />
                </>
            );
        }
        const user = userEvent.setup();
        render(<Harness />);
        const trigger = screen.getByRole('button', { name: 'Open remote administration' });
        await user.click(trigger);
        const dialog = await screen.findByRole('dialog');
        await answer();
        await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
        for (let index = 0; index < 5; index += 1) {
            await user.tab();
            expect(dialog).toContainElement(document.activeElement as HTMLElement);
        }
        for (let index = 0; index < 5; index += 1) {
            await user.tab({ shift: true });
            expect(dialog).toContainElement(document.activeElement as HTMLElement);
        }
        await user.keyboard('{Escape}');
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        // The sheet has no Radix trigger of its own (it is opened from a Fleet
        // action), so keyboard focus re-enters the page at its first control.
        await user.tab();
        expect(trigger).toHaveFocus();
    });

    describe('retired hub keys on this node', () => {
        it.each([
            ['enforced', 'Refused by this node'],
            ['pending', 'Waiting for the node'],
            ['cannot_enforce', 'Cannot be enforced'],
            ['unknown', 'Not reported'],
        ] as const)('names the %s state in plain words', async (state, label) => {
            readsWithKeys([retiredKey(state)]);
            renderPanel();
            const row = await screen.findByTestId('retired-key-row');
            expect(row).toHaveAttribute('data-state', state);
            expect(row).toHaveTextContent(RETIRED_KID);
            expect(row).toHaveTextContent(label);
        });

        it('never shows cannot enforce or unknown as a pass', async () => {
            readsWithKeys([retiredKey('cannot_enforce')]);
            renderPanel();
            const row = await screen.findByTestId('retired-key-row');
            expect(row).toHaveTextContent('still accepts this key');
            expect(screen.getByTestId('retired-key-summary')).toHaveTextContent('may still accept 1 retired hub key');
            expect(row).not.toHaveTextContent(/refused|enforced by|no longer trusts/i);
        });

        it('reads a node the hub did not list, and an unrecognised state, as unknown', async () => {
            readsWithKeys([
                retiredKey('enforced', [{ nodeId: 99, name: 'other', state: 'enforced' }]),
                { ...retiredKey('totally_new'), kid: 'hk_00000000000000000000000000000001' },
            ]);
            renderPanel();
            await waitFor(() => expect(screen.getAllByTestId('retired-key-row')).toHaveLength(2));
            for (const row of screen.getAllByTestId('retired-key-row')) {
                expect(row).toHaveAttribute('data-state', 'unknown');
            }
            expect(screen.getByTestId('retired-key-summary')).toHaveTextContent('may still accept 2 retired hub keys');
        });

        it('tells a Pilot that cannot enforce to update then reconnect, and offers the update', async () => {
            readsWithKeys([retiredKey('cannot_enforce')]);
            renderPanel({ onUpdateNode: vi.fn() });
            const row = await screen.findByTestId('retired-key-row');
            expect(row).toHaveTextContent('Update the node, then reconnect it.');
            expect(screen.getByTestId('retired-key-update')).toBeInTheDocument();
        });

        it('tells a proxy node that cannot receive a retirement to update, or remove the pin, and offers the update', async () => {
            readsWithKeys([retiredKey('cannot_enforce')]);
            renderPanel({ node: { ...NODE, mode: 'proxy' }, onUpdateNode: vi.fn() });
            const row = await screen.findByTestId('retired-key-row');
            expect(row).toHaveTextContent('cannot receive a retirement from the hub');
            expect(row).toHaveTextContent('Update the node to 0.100.0 or later');
            expect(row).toHaveTextContent(`DELETE /api/operator-trust/trusted-hubs/${RETIRED_KID}`);
            expect(screen.getByTestId('retired-key-update')).toBeInTheDocument();
        });

        it('words a proxy node the hub has not heard from, and one it cannot reach, without a pass', async () => {
            readsWithKeys([retiredKey('pending')]);
            const { unmount } = renderPanel({ node: { ...NODE, mode: 'proxy' }, onUpdateNode: vi.fn() });
            const pendingRow = await screen.findByTestId('retired-key-row');
            expect(pendingRow).toHaveTextContent('has not had a confirmation from this node yet');
            expect(pendingRow).not.toHaveTextContent(/refused|no longer trusts/i);
            unmount();
            readsWithKeys([retiredKey('unknown')]);
            renderPanel({ node: { ...NODE, mode: 'proxy' }, onUpdateNode: vi.fn() });
            const unknownRow = await screen.findByTestId('retired-key-row');
            expect(unknownRow).toHaveTextContent('has not been able to reach this node');
            expect(unknownRow).not.toHaveTextContent(/refused|no longer trusts/i);
        });

        it('words pending as the node being able to enforce the retirement', async () => {
            readsWithKeys([retiredKey('pending')]);
            renderPanel({ onUpdateNode: vi.fn() });
            expect(await screen.findByTestId('retired-key-row')).toHaveTextContent('This node can enforce the retirement but still trusts the key.');
            expect(screen.queryByTestId('retired-key-update')).not.toBeInTheDocument();
        });

        it('shows no summary and no update action when every retired key is refused', async () => {
            readsWithKeys([retiredKey('enforced')]);
            renderPanel({ onUpdateNode: vi.fn() });
            expect(await screen.findByTestId('retired-key-row')).toHaveAttribute('data-state', 'enforced');
            expect(screen.queryByTestId('retired-key-summary')).not.toBeInTheDocument();
            expect(screen.queryByTestId('retired-key-update')).not.toBeInTheDocument();
        });

        it('ignores the active key and shows nothing when no key is retired', async () => {
            readsWithKeys([{ kid: ACTIVE_KID, fingerprint: ACTIVE_FP, retiredAt: null, active: true, nodes: [] }]);
            renderPanel();
            await screen.findByTestId('operator-active-kid');
            await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/operator-trust/hub-keys', expect.anything()));
            expect(screen.queryByTestId('retired-key-states')).not.toBeInTheDocument();
        });

        it('offers the existing update action for a node that is behind and not for one that is current', async () => {
            const user = userEvent.setup();
            const onUpdateNode = vi.fn();
            readsWithKeys([retiredKey('cannot_enforce')]);
            const { unmount } = renderPanel({ onUpdateNode });
            await user.click(await screen.findByTestId('retired-key-update'));
            expect(onUpdateNode).toHaveBeenCalledTimes(1);
            unmount();

            readsWithKeys([retiredKey('cannot_enforce')]);
            renderPanel();
            await screen.findByTestId('retired-key-row');
            expect(screen.queryByTestId('retired-key-update')).not.toBeInTheDocument();
        });

        it('says a failed read is not a pass and retries on demand', async () => {
            const user = userEvent.setup();
            readsWithKeys(null);
            renderPanel();
            const error = await screen.findByTestId('retired-key-error');
            expect(error).toHaveTextContent('This is not a pass');
            readsWithKeys([retiredKey('pending')]);
            await user.click(within(error).getByRole('button', { name: /retry/i }));
            expect(await screen.findByTestId('retired-key-row')).toHaveAttribute('data-state', 'pending');
        });

        it('is hidden from a reader without node management', async () => {
            readsWithKeys([retiredKey('cannot_enforce')]);
            renderPanel({ canManage: false });
            await screen.findByText('Read only');
            expect(screen.queryByTestId('retired-key-states')).not.toBeInTheDocument();
        });
    });
});
