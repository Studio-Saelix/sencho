import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));
vi.mock('@/lib/api', () => ({ apiFetch: (...args: unknown[]) => apiFetchMock(...args) }));

import { usePilotAttention } from '../usePilotAttention';
import { pilotConnectKey } from '../../pilotAttention';

function rows(state: 'retired' | 'pinned') {
    return {
        ok: true,
        json: async () => [{
            nodeId: 2, name: 'edge', type: 'remote', mode: 'pilot_agent', status: 'online',
            credential: { eligible: true, state: 'verified' },
            operatorPin: { state, reportedAt: 1 },
        }],
    } as unknown as Response;
}

const listed = (seen: number | null) => pilotConnectKey([
    { id: 1, mode: 'proxy' },
    { id: 2, mode: 'pilot_agent', pilot_last_seen: seen },
]);

beforeEach(() => apiFetchMock.mockReset());

describe('usePilotAttention', () => {
    it('drops a Pilot from the count after it reconnects with a current key', async () => {
        apiFetchMock.mockResolvedValueOnce(rows('retired'));
        const { result, rerender } = renderHook(({ key }) => usePilotAttention(true, key), { initialProps: { key: pilotConnectKey([]) } });
        await waitFor(() => expect(result.current.count).toBe(1));

        // The first fleet listing, and a poll that finds the same connect, read nothing.
        rerender({ key: listed(null) });
        rerender({ key: listed(null) });
        expect(apiFetchMock).toHaveBeenCalledTimes(1);

        apiFetchMock.mockResolvedValueOnce(rows('pinned'));
        rerender({ key: listed(160) });
        await waitFor(() => expect(result.current.count).toBe(0));
        expect(apiFetchMock).toHaveBeenCalledTimes(2);
    });
});
