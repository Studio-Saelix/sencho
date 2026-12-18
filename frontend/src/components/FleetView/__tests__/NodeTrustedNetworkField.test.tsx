import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NodeTrustedNetworkField } from '../NodeTrustedNetworkField';

const setNodeTrustedNetwork = vi.fn();
vi.mock('@/lib/blueprintEnvApi', () => ({
    setNodeTrustedNetwork: (...args: unknown[]) => setNodeTrustedNetwork(...args),
}));

describe('NodeTrustedNetworkField', () => {
    beforeEach(() => {
        setNodeTrustedNetwork.mockReset();
        setNodeTrustedNetwork.mockResolvedValue(true);
    });

    it('confirms before marking a node trusted', async () => {
        const onChanged = vi.fn();
        render(<NodeTrustedNetworkField nodeId={4} nodeName="lan-node" trusted={false} canManage onChanged={onChanged} />);

        fireEvent.click(screen.getByRole('switch', { name: 'Trusted network' }));
        expect(setNodeTrustedNetwork).not.toHaveBeenCalled();
        fireEvent.click(await screen.findByRole('button', { name: 'Mark trusted' }));

        await waitFor(() => expect(setNodeTrustedNetwork).toHaveBeenCalledWith(4, true));
        await waitFor(() => expect(onChanged).toHaveBeenCalled());
    });

    it('clears the mark in one click', async () => {
        render(<NodeTrustedNetworkField nodeId={4} nodeName="lan-node" trusted canManage onChanged={vi.fn()} />);
        fireEvent.click(screen.getByRole('switch', { name: 'Trusted network' }));
        await waitFor(() => expect(setNodeTrustedNetwork).toHaveBeenCalledWith(4, false));
    });

    it('shows the state without a control to someone who cannot manage the node', () => {
        render(<NodeTrustedNetworkField nodeId={4} nodeName="lan-node" trusted canManage={false} onChanged={vi.fn()} />);
        expect(screen.queryByRole('switch')).toBeNull();
        expect(screen.getByText('Marked')).toBeTruthy();
    });
});
