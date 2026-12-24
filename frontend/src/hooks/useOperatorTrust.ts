import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { parseRetiredKeys } from '@/lib/operatorKeyRetirement';
import type { OperatorIdentityView, OperatorPinView } from '@/lib/operatorTrust';

interface ReadError {
    message: string;
    code: string | null;
}

async function responseError(response: Response, fallback: string): Promise<ReadError> {
    try {
        const body = await response.json() as { error?: unknown; code?: unknown };
        return {
            message: typeof body.error === 'string' ? body.error : fallback,
            code: typeof body.code === 'string' ? body.code : null,
        };
    } catch {
        return { message: fallback, code: null };
    }
}

const IDENTITY_STATES = new Set(['pinned', 'unpinned', 'retired', 'foreign', 'identity_unbound']);

/**
 * A malformed or older response becomes an honest read failure, never an
 * undefined state that a chip could mislabel as pinned or unpinned.
 */
function parseIdentity(value: unknown): OperatorIdentityView {
    const candidate = value as Partial<OperatorIdentityView> | null;
    if (
        !candidate
        || typeof candidate !== 'object'
        || typeof candidate.state !== 'string'
        || !IDENTITY_STATES.has(candidate.state)
        || typeof candidate.activeKid !== 'string'
        || typeof candidate.activeFingerprint !== 'string'
        || !Array.isArray(candidate.reportedKeyIds)
        || !Array.isArray(candidate.retiredKids)
        || !Array.isArray(candidate.retiredKeys)
    ) {
        throw new Error('The hub returned an unreadable administration state.');
    }
    return { ...candidate, retiredKeys: parseRetiredKeys(candidate.retiredKeys) } as OperatorIdentityView;
}

export interface OperatorTrustOptions {
    nodeId: number | null;
    /** Only fetch while the surface is open. A closed panel must not poll. */
    enabled: boolean;
    /** A proxy node pins itself, so the hub has no pin block to read. */
    readPinBlock: boolean;
}

export interface OperatorTrustResult {
    identity: OperatorIdentityView | null;
    pin: OperatorPinView | null;
    /** The first read is in flight and there is no previous value. */
    loading: boolean;
    /** A later read is in flight while a previous value stays on screen. */
    refreshing: boolean;
    pinLoading: boolean;
    error: string | null;
    pinError: string | null;
    lastReadAt: number | null;
    reload: () => Promise<void>;
    reloadPin: () => Promise<void>;
}

/**
 * Read the advisory operator identity, and the pin block only when it applies.
 *
 * A failed later read keeps the previous identity on screen and reports the
 * error so the caller can mark it stale. A failed first read is an error, never
 * an offline or unpinned state: the hook returns no identity at all.
 */
export function useOperatorTrust({ nodeId, enabled, readPinBlock }: OperatorTrustOptions): OperatorTrustResult {
    const [identity, setIdentity] = useState<OperatorIdentityView | null>(null);
    const [pin, setPin] = useState<OperatorPinView | null>(null);
    const [loading, setLoading] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [pinLoading, setPinLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [pinError, setPinError] = useState<string | null>(null);
    const [lastReadAt, setLastReadAt] = useState<number | null>(null);

    const identityRef = useRef<OperatorIdentityView | null>(null);
    const sequenceRef = useRef(0);
    const pinSequenceRef = useRef(0);

    const reset = useCallback(() => {
        sequenceRef.current += 1;
        pinSequenceRef.current += 1;
        identityRef.current = null;
        setIdentity(null);
        setPin(null);
        setLoading(false);
        setRefreshing(false);
        setPinLoading(false);
        setError(null);
        setPinError(null);
        setLastReadAt(null);
    }, []);

    const reloadPin = useCallback(async () => {
        if (!enabled || nodeId === null || !readPinBlock) return;
        const sequence = ++pinSequenceRef.current;
        setPinLoading(true);
        setPinError(null);
        try {
            const response = await apiFetch(`/nodes/${nodeId}/operator-pin`, { localOnly: true });
            if (!response.ok) {
                const failure = await responseError(response, 'Could not read the pin block.');
                if (sequence === pinSequenceRef.current) setPinError(failure.message);
                return;
            }
            const next = await response.json() as OperatorPinView;
            if (sequence === pinSequenceRef.current) setPin(next);
        } catch (cause) {
            if (sequence === pinSequenceRef.current) {
                setPinError(cause instanceof Error ? cause.message : 'Could not read the pin block.');
            }
        } finally {
            if (sequence === pinSequenceRef.current) setPinLoading(false);
        }
    }, [enabled, nodeId, readPinBlock]);

    const reload = useCallback(async () => {
        if (!enabled || nodeId === null) return;
        const sequence = ++sequenceRef.current;
        setRefreshing(true);
        if (identityRef.current === null) setLoading(true);
        try {
            const response = await apiFetch(`/nodes/${nodeId}/operator-identity`, { localOnly: true });
            if (!response.ok) {
                const failure = await responseError(response, 'Could not read administration state.');
                if (sequence === sequenceRef.current) setError(failure.message);
                return;
            }
            const next = parseIdentity(await response.json());
            if (sequence !== sequenceRef.current) return;
            identityRef.current = next;
            setIdentity(next);
            setError(null);
            setLastReadAt(Date.now());
            if (next.state === 'unpinned' || next.state === 'retired') {
                void reloadPin();
            } else {
                pinSequenceRef.current += 1;
                setPin(null);
                setPinError(null);
                setPinLoading(false);
            }
        } catch (cause) {
            if (sequence === sequenceRef.current) {
                setError(cause instanceof Error ? cause.message : 'Could not read administration state.');
            }
        } finally {
            if (sequence === sequenceRef.current) {
                setLoading(false);
                setRefreshing(false);
            }
        }
    }, [enabled, nodeId, reloadPin]);

    // A different node never inherits the previous node's trust state.
    useEffect(() => {
        reset();
    }, [nodeId, reset]);

    useEffect(() => {
        if (!enabled) return;
        void reload();
        return () => { sequenceRef.current += 1; };
    }, [enabled, reload]);

    return {
        identity,
        pin,
        loading,
        refreshing,
        pinLoading,
        error,
        pinError,
        lastReadAt,
        reload,
        reloadPin,
    };
}
