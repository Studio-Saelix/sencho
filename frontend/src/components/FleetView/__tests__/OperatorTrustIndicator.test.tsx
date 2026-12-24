import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));
vi.mock('@/lib/api', () => ({ apiFetch: (...args: unknown[]) => apiFetchMock(...args) }));

import { OperatorTrustIndicator } from '../OperatorTrustIndicator';
import type { OperatorIdentityView } from '@/lib/operatorTrust';

function identity(overrides: Partial<OperatorIdentityView> = {}): OperatorIdentityView {
    return {
        bound: 'installation-1',
        boundAt: Date.UTC(2026, 0, 1),
        pending: null,
        pendingAt: null,
        reportedKeyIds: ['hk_active'],
        reportedAt: Date.UTC(2026, 0, 2),
        activeKid: 'hk_active',
        activeFingerprint: 'SHA256:AAAA',
        retiredKids: [],
        retiredKeys: [],
        state: 'pinned',
        ...overrides,
    };
}

function json(status: number, body: unknown): Promise<Response> {
    return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    } as unknown as Response);
}

beforeEach(() => apiFetchMock.mockReset());

describe('OperatorTrustIndicator', () => {
    it('says it is reading instead of guessing offline or unpinned', async () => {
        let resolveRead!: (value: Response) => void;
        apiFetchMock.mockReturnValue(new Promise<Response>((resolve) => { resolveRead = resolve; }));
        render(<OperatorTrustIndicator nodeId={7} enabled onOpen={vi.fn()} />);
        const chip = screen.getByTestId('operator-trust-indicator');
        expect(chip).toHaveAttribute('data-state', 'loading');
        expect(chip).toHaveTextContent('Trust reading');
        expect(chip).not.toHaveTextContent('Key not pinned');
        expect(chip).not.toHaveTextContent('Offline');
        resolveRead({ ok: true, status: 200, json: async () => identity() } as Response);
        await waitFor(() => expect(screen.getByTestId('operator-trust-indicator')).toHaveAttribute('data-state', 'pinned'));
    });

    it('shows the compact state for a pinned node', async () => {
        apiFetchMock.mockReturnValue(json(200, identity()));
        render(<OperatorTrustIndicator nodeId={7} enabled onOpen={vi.fn()} />);
        await waitFor(() => expect(screen.getByTestId('operator-trust-indicator')).toHaveAttribute('data-state', 'pinned'));
        expect(screen.getByTestId('operator-trust-indicator')).toHaveTextContent('Admin ready');
    });

    it('shows the compact state for an unpinned node', async () => {
        apiFetchMock.mockReturnValue(json(200, identity({ bound: null, boundAt: null, reportedKeyIds: [], state: 'unpinned' })));
        render(<OperatorTrustIndicator nodeId={7} enabled onOpen={vi.fn()} />);
        await waitFor(() => expect(screen.getByTestId('operator-trust-indicator')).toHaveAttribute('data-state', 'unpinned'));
        expect(screen.getByTestId('operator-trust-indicator')).toHaveTextContent('Key not pinned');
    });

    it('shows an unknown state, with the cause, when the read fails', async () => {
        apiFetchMock.mockReturnValue(json(503, { error: 'The hub could not read the node identity.' }));
        render(<OperatorTrustIndicator nodeId={7} enabled onOpen={vi.fn()} />);
        await waitFor(() => expect(screen.getByTestId('operator-trust-indicator')).toHaveAttribute('data-state', 'unknown'));
        const chip = screen.getByTestId('operator-trust-indicator');
        expect(chip).toHaveTextContent('Trust unknown');
        expect(chip).toHaveAttribute('title', 'The hub could not read the node identity.');
    });

    it('opens the panel from the row chip', async () => {
        apiFetchMock.mockReturnValue(json(200, identity()));
        const onOpen = vi.fn();
        render(<OperatorTrustIndicator nodeId={7} enabled onOpen={onOpen} />);
        await waitFor(() => expect(screen.getByTestId('operator-trust-indicator')).toHaveAttribute('data-state', 'pinned'));
        await userEvent.click(screen.getByTestId('operator-trust-indicator'));
        expect(onOpen).toHaveBeenCalledWith(7);
    });

    it('opens a Pilot chip on the pin step in one action', async () => {
        apiFetchMock.mockReturnValue(json(200, identity({ bound: null, boundAt: null, reportedKeyIds: [], state: 'unpinned' })));
        const onOpen = vi.fn();
        render(<OperatorTrustIndicator nodeId={7} enabled mode="pilot_agent" onOpen={onOpen} />);
        await waitFor(() => expect(screen.getByTestId('operator-trust-indicator')).toHaveAttribute('data-state', 'unpinned'));
        await userEvent.click(screen.getByTestId('operator-trust-indicator'));
        expect(onOpen).toHaveBeenCalledWith(7, 'pin');
    });

    describe('a retired hub key the node cannot stop accepting', () => {
        const LINE = 'This node has not confirmed that it can retire keys, so it still accepts 1 retired hub key. Update it to 0.98.7 or later if it is older, and reconnect it.';
        const held = (...states: Array<'enforced' | 'pending' | 'cannot_enforce' | 'unknown'>) =>
            identity({ retiredKeys: states.map((state, index) => ({ kid: `hk_${index}`, state })) });

        it('says so beside an otherwise healthy Pilot, and only opens the panel', async () => {
            apiFetchMock.mockReturnValue(json(200, held('cannot_enforce', 'enforced')));
            const onOpen = vi.fn();
            render(<OperatorTrustIndicator nodeId={7} enabled mode="pilot_agent" onOpen={onOpen} />);
            const chip = await screen.findByTestId('retirement-unenforced-chip');
            expect(chip).toHaveTextContent('Key retirement cannot be enforced');
            expect(chip).toHaveAttribute('title', LINE);
            expect(chip).toHaveAccessibleName(`Key retirement cannot be enforced. ${LINE}`);
            expect(screen.getByTestId('operator-trust-indicator')).toHaveTextContent('Admin ready');

            await userEvent.click(chip);
            expect(onOpen).toHaveBeenCalledWith(7);
            expect(apiFetchMock).toHaveBeenCalledTimes(1);
        });

        it('counts every key it still accepts', async () => {
            apiFetchMock.mockReturnValue(json(200, held('cannot_enforce', 'cannot_enforce')));
            render(<OperatorTrustIndicator nodeId={7} enabled mode="pilot_agent" onOpen={vi.fn()} />);
            expect(await screen.findByTestId('retirement-unenforced-chip')).toHaveAttribute('title', expect.stringContaining('2 retired hub keys'));
        });

        it.each([
            { why: 'a Pilot that enforces it, or will at its next connect', mode: 'pilot_agent', body: held('enforced', 'pending', 'unknown') },
            { why: 'a proxy node, which has its own remedy in the panel', mode: 'proxy', body: held('cannot_enforce') },
        ])('is not shown for $why', async ({ mode, body }) => {
            apiFetchMock.mockReturnValue(json(200, body));
            render(<OperatorTrustIndicator nodeId={7} enabled mode={mode} onOpen={vi.fn()} />);
            await waitFor(() => expect(screen.getByTestId('operator-trust-indicator')).not.toHaveAttribute('data-state', 'loading'));
            expect(screen.queryByTestId('retirement-unenforced-chip')).not.toBeInTheDocument();
        });
    });

    it('drops "Key retired" once the node has reconnected under a current key', async () => {
        apiFetchMock.mockReturnValueOnce(json(200, identity({ reportedKeyIds: ['hk_old'], retiredKids: ['hk_old'], state: 'retired' })));
        const props = { nodeId: 7, enabled: true, mode: 'pilot_agent', onOpen: vi.fn() };
        const { rerender } = render(<OperatorTrustIndicator {...props} refreshKey="100:0" />);
        await waitFor(() => expect(screen.getByTestId('operator-trust-indicator')).toHaveTextContent('Key retired'));

        // The same connect is not read twice, however often Fleet polls.
        rerender(<OperatorTrustIndicator {...props} refreshKey="100:0" />);
        expect(apiFetchMock).toHaveBeenCalledTimes(1);

        apiFetchMock.mockReturnValueOnce(json(200, identity()));
        rerender(<OperatorTrustIndicator {...props} refreshKey="160:0" />);
        await waitFor(() => expect(screen.getByTestId('operator-trust-indicator')).toHaveTextContent('Admin ready'));
        expect(apiFetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not render a capable proxy as unpinned just because it reports no key ids', async () => {
        apiFetchMock.mockReturnValue(json(200, identity({ reportedKeyIds: [], state: 'unpinned' })));
        render(
            <OperatorTrustIndicator
                nodeId={7}
                enabled
                mode="proxy"
                capabilities={['operator-sessions-v1', 'operator-assertion-v1']}
                onOpen={vi.fn()}
            />,
        );
        await waitFor(() => expect(screen.getByTestId('operator-trust-indicator')).toHaveAttribute('data-state', 'pinned'));
        expect(screen.getByTestId('operator-trust-indicator')).toHaveTextContent('Admin ready');
        expect(screen.getByTestId('operator-trust-indicator')).not.toHaveTextContent('Key not pinned');
    });

    it('renders a proxy with no capability report as unknown, not unpinned, and asks for the report', async () => {
        apiFetchMock.mockReturnValue(json(200, identity({ bound: null, boundAt: null, reportedKeyIds: [], state: 'unpinned' })));
        const onLoadCapabilities = vi.fn();
        render(
            <OperatorTrustIndicator
                nodeId={7}
                enabled
                mode="proxy"
                capabilities={null}
                onLoadCapabilities={onLoadCapabilities}
                onOpen={vi.fn()}
            />,
        );
        await waitFor(() => expect(screen.getByTestId('operator-trust-indicator')).toHaveAttribute('data-state', 'unknown'));
        expect(screen.getByTestId('operator-trust-indicator')).toHaveTextContent('Trust unknown');
        expect(screen.getByTestId('operator-trust-indicator')).not.toHaveTextContent('Key not pinned');
        expect(onLoadCapabilities).toHaveBeenCalledTimes(1);
    });

    it('still renders a Pilot with no reported key ids as unpinned', async () => {
        apiFetchMock.mockReturnValue(json(200, identity({ bound: null, boundAt: null, reportedKeyIds: [], state: 'unpinned' })));
        render(
            <OperatorTrustIndicator
                nodeId={7}
                enabled
                mode="pilot_agent"
                capabilities={['operator-sessions-v1', 'operator-assertion-v1']}
                onOpen={vi.fn()}
            />,
        );
        await waitFor(() => expect(screen.getByTestId('operator-trust-indicator')).toHaveAttribute('data-state', 'unpinned'));
        expect(screen.getByTestId('operator-trust-indicator')).toHaveTextContent('Key not pinned');
    });

    it('does not read or render when it is not enabled', () => {
        render(<OperatorTrustIndicator nodeId={7} enabled={false} onOpen={vi.fn()} />);
        expect(screen.queryByTestId('operator-trust-indicator')).not.toBeInTheDocument();
        expect(apiFetchMock).not.toHaveBeenCalled();
    });
});
