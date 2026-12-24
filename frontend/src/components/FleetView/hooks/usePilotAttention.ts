import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { nodesNeedingPilotAction, type PilotAttentionRow } from '../pilotAttention';

export interface PilotAttentionState {
    needingAction: PilotAttentionRow[];
    count: number;
    refresh: () => Promise<void>;
}

/**
 * One read of the Pilot credential and pin state for the Fleet overview line.
 *
 * The endpoint is admin-only and returns every node in one response, so this
 * hook runs only for an admin and makes a single request. It fails soft: a
 * read error leaves the count at zero, because the line is a prompt to act,
 * never a place to report that the hub could not be read. It reads again when
 * `connectKey` changes, because a Pilot that reconnected may need nothing now.
 */
export function usePilotAttention(enabled: boolean, connectKey = ''): PilotAttentionState {
    const [rows, setRows] = useState<PilotAttentionRow[]>([]);
    const sequence = useRef(0);

    const refresh = useCallback(async () => {
        if (!enabled) return;
        const request = ++sequence.current;
        try {
            const response = await apiFetch('/nodes/pilot/credentials', { localOnly: true });
            if (!response.ok) return;
            const next = await response.json() as PilotAttentionRow[];
            if (request === sequence.current && Array.isArray(next)) setRows(next);
        } catch {
            // The line is advisory. A failed read must not become false copy.
        }
    }, [enabled]);

    useEffect(() => {
        if (!enabled) return;
        void refresh();
        return () => { sequence.current += 1; };
    }, [enabled, refresh]);

    // The first listing is not a change: the mount read above already covers it.
    const readKey = useRef(connectKey);
    useEffect(() => {
        const previous = readKey.current;
        readKey.current = connectKey;
        if (previous !== '' && previous !== connectKey) void refresh();
    }, [connectKey, refresh]);

    // A session that loses admin no longer gets a count from rows it may still
    // hold, so the line disappears with the permission rather than the request.
    const needingAction = useMemo(
        () => (enabled ? nodesNeedingPilotAction(rows) : []),
        [enabled, rows],
    );

    return {
        needingAction,
        count: needingAction.length,
        refresh,
    };
}
