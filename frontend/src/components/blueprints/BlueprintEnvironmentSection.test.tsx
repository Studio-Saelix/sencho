import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { BlueprintEnvironmentSection } from './BlueprintEnvironmentSection';
import type { BlueprintEnvDelivery } from '@/lib/blueprintEnvApi';

const api = {
    getBlueprintEnvDelivery: vi.fn(),
    createBlueprintKey: vi.fn(),
    importBlueprintKey: vi.fn(),
    removeBlueprintKey: vi.fn(),
    pinBlueprintKeyHere: vi.fn(),
};
vi.mock('@/lib/blueprintEnvApi', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/blueprintEnvApi')>();
    return {
        ...actual,
        getBlueprintEnvDelivery: (...args: unknown[]) => api.getBlueprintEnvDelivery(...args),
        createBlueprintKey: (...args: unknown[]) => api.createBlueprintKey(...args),
        importBlueprintKey: (...args: unknown[]) => api.importBlueprintKey(...args),
        removeBlueprintKey: (...args: unknown[]) => api.removeBlueprintKey(...args),
        pinBlueprintKeyHere: (...args: unknown[]) => api.pinBlueprintKeyHere(...args),
    };
});

const delivery: BlueprintEnvDelivery = {
    encryptedFiles: [{ path: '.env', recipients: ['age1node', 'age1hub'] }],
    nodes: [
        { nodeId: 1, nodeName: 'hub', local: true, placed: true, readiness: 'ready', reason: null, plaintextTransport: null, keys: [], keysError: null },
        {
            nodeId: 2, nodeName: 'edge-a', local: false, placed: true, readiness: 'identity_not_on_target',
            reason: 'edge-a holds no key that opens ".env".', plaintextTransport: null, keys: [], keysError: null,
        },
        {
            nodeId: 3, nodeName: 'edge-b', local: false, placed: true, readiness: 'ready', reason: null, plaintextTransport: 'trusted_network',
            keys: [{ id: 'k1', recipient: 'age1node', label: null, createdAt: 1, pin: 'this' }], keysError: null,
        },
        {
            nodeId: 4, nodeName: 'old-node', local: false, placed: false, readiness: null, reason: null, plaintextTransport: null,
            keys: [{ id: 'k9', recipient: 'age1old', label: null, createdAt: 1, pin: 'this' }], keysError: null,
        },
    ],
};

describe('BlueprintEnvironmentSection', () => {
    beforeEach(() => {
        Object.values(api).forEach((fn) => fn.mockReset());
        api.getBlueprintEnvDelivery.mockResolvedValue(delivery);
    });

    it('shows each node, the hub on the source keys, the trusted network evidence and what is left behind', async () => {
        render(<BlueprintEnvironmentSection blueprintId={7} canEditOnNode={() => true} reloadKey={1} />);
        expect(await screen.findByText("uses the source's keys")).toBeTruthy();
        expect(screen.getByText('edge-a holds no key that opens ".env".')).toBeTruthy();
        expect(screen.getByText('Sent unencrypted: node marked as trusted network.')).toBeTruthy();
        expect(within(screen.getByTestId('blueprint-env-left')).getByText('old-node')).toBeTruthy();
    });

    it('creates a key in place and shows the recipient with the next step', async () => {
        api.createBlueprintKey.mockResolvedValue({ id: 'k2', recipient: 'age1fresh' });
        render(<BlueprintEnvironmentSection blueprintId={7} canEditOnNode={() => true} reloadKey={1} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Create key on edge-a' }));
        await waitFor(() => expect(api.createBlueprintKey).toHaveBeenCalledWith(7, 2));
        expect(await screen.findByText('age1fresh')).toBeTruthy();
    });

    it('names the files a removal stops decrypting before it removes', async () => {
        api.removeBlueprintKey.mockResolvedValue(undefined);
        render(<BlueprintEnvironmentSection blueprintId={7} canEditOnNode={() => true} reloadKey={1} />);
        await screen.findByText('edge-b');
        fireEvent.click(screen.getAllByRole('button', { name: 'Remove key' })[0]);
        expect(await screen.findByText(/\.env will no longer decrypt on edge-b/)).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Remove key' }));
        await waitFor(() => expect(api.removeBlueprintKey).toHaveBeenCalledWith(7, 3, 'k1'));
    });

    it('moves a key pinned elsewhere to this Blueprint only after a confirm that says what it stops opening', async () => {
        api.pinBlueprintKeyHere.mockResolvedValue({});
        const elsewhere: BlueprintEnvDelivery = {
            ...delivery,
            nodes: [{
                nodeId: 5, nodeName: 'edge-c', local: false, placed: true, readiness: 'identity_not_on_target', reason: null,
                plaintextTransport: null, keysError: null,
                keys: [{ id: 'k5', recipient: 'age1elsewhere', label: null, createdAt: 1, pin: 'other' }],
            }],
        };
        api.getBlueprintEnvDelivery.mockResolvedValue(elsewhere);
        render(<BlueprintEnvironmentSection blueprintId={7} canEditOnNode={() => true} reloadKey={1} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Use for this Blueprint' }));
        expect(api.pinBlueprintKeyHere).not.toHaveBeenCalled();
        expect(await screen.findByText(/stops opening files for the Blueprint it is pinned to now/)).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Use key here' }));
        await waitFor(() => expect(api.pinBlueprintKeyHere).toHaveBeenCalledWith(7, 5, 'k5'));
    });

    it('shows nothing while loading, and nothing once loaded, for a Blueprint with no keys or files', async () => {
        let resolve: (value: BlueprintEnvDelivery) => void = () => undefined;
        api.getBlueprintEnvDelivery.mockReturnValue(new Promise<BlueprintEnvDelivery>((r) => { resolve = r; }));
        const { container } = render(<BlueprintEnvironmentSection blueprintId={7} canEditOnNode={() => true} reloadKey={1} reserveSpace={false} />);
        expect(container.textContent).toBe('');
        resolve({ nodes: [], encryptedFiles: [] });
        await waitFor(() => expect(api.getBlueprintEnvDelivery).toHaveBeenCalled());
        await waitFor(() => expect(container.textContent).toBe(''));
    });

    it('holds its place while loading for a Git-managed Blueprint', () => {
        api.getBlueprintEnvDelivery.mockReturnValue(new Promise<BlueprintEnvDelivery>(() => undefined));
        render(<BlueprintEnvironmentSection blueprintId={7} canEditOnNode={() => true} reloadKey={1} reserveSpace />);
        expect(screen.getByText('Environment files')).toBeTruthy();
    });

    it('offers no key verbs to someone who cannot edit the stack on that node', async () => {
        render(<BlueprintEnvironmentSection blueprintId={7} canEditOnNode={() => false} reloadKey={1} />);
        await screen.findByText('edge-a');
        expect(screen.queryByRole('button', { name: /Create key/ })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Remove key' })).toBeNull();
    });
});
