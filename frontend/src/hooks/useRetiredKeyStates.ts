import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { parseHubKeyListing, retiredKeysOnNode, type RetiredKeyOnNode } from '@/lib/operatorKeyRetirement';

export interface RetiredKeyStatesResult {
    keys: RetiredKeyOnNode[] | null;
    loading: boolean;
    error: string | null;
    reload: () => Promise<void>;
}

/**
 * Read how each retired hub key stands on one node. A failed read yields an
 * error and no keys, so the caller can never show a missing answer as a pass.
 */
export function useRetiredKeyStates(nodeId: number | null, enabled: boolean): RetiredKeyStatesResult {
    // Results carry the node they were read for, so a different node never
    // inherits the previous node's retirement state.
    const [result, setResult] = useState<{ nodeId: number; keys: RetiredKeyOnNode[] | null; error: string | null } | null>(null);
    const [loading, setLoading] = useState(false);
    const sequenceRef = useRef(0);

    const reload = useCallback(async () => {
        if (!enabled || nodeId === null) return;
        const sequence = ++sequenceRef.current;
        setLoading(true);
        try {
            const response = await apiFetch('/operator-trust/hub-keys', { localOnly: true });
            if (!response.ok) {
                if (sequence === sequenceRef.current) {
                    setResult({ nodeId, keys: null, error: 'Could not read the retirement state of the hub keys.' });
                }
                return;
            }
            const parsed = parseHubKeyListing(await response.json());
            if (sequence !== sequenceRef.current) return;
            setResult({ nodeId, keys: retiredKeysOnNode(parsed, nodeId), error: null });
        } catch (cause) {
            if (sequence === sequenceRef.current) {
                setResult({
                    nodeId,
                    keys: null,
                    error: cause instanceof Error ? cause.message : 'Could not read the retirement state of the hub keys.',
                });
            }
        } finally {
            if (sequence === sequenceRef.current) setLoading(false);
        }
    }, [enabled, nodeId]);

    useEffect(() => {
        if (!enabled) return;
        void reload();
        return () => { sequenceRef.current += 1; };
    }, [enabled, nodeId, reload]);

    const current = result && result.nodeId === nodeId ? result : null;
    return { keys: current?.keys ?? null, loading, error: current?.error ?? null, reload };
}
