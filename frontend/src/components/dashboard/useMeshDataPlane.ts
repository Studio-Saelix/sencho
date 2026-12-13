import { useState, useEffect } from 'react';
import { apiFetch } from '@/lib/api';
import { useExperimental } from '@/hooks/useExperimental';
import { visibilityInterval } from '@/lib/utils';
import type { MeshDataPlaneStatus } from '@/types/mesh';

export interface MeshDataPlaneResult {
    status: MeshDataPlaneStatus | null;
    unavailable: { code: string; message: string } | null;
    loading: boolean;
}

/**
 * Poll `/mesh/status` for the local data-plane health so dashboard surfaces
 * can flag a down mesh without opening the Routing tab. Discovery requires
 * SENCHO_EXPERIMENTAL; the hook short-circuits when it is off (no request
 * fired, no banner rendered). A 403 (user without `node:read`) leaves
 * `status` and `unavailable` at null. Failed polls expose unavailable
 * diagnostics instead of retaining confirmed health. The 30 s cadence
 * matches `useFleetHeartbeat`.
 */
export function useMeshDataPlane(): MeshDataPlaneResult {
    const { experimental, experimentalReady } = useExperimental();
    const canDiscover = experimentalReady && experimental;
    const [status, setStatus] = useState<MeshDataPlaneStatus | null>(null);
    const [unavailable, setUnavailable] = useState<MeshDataPlaneResult['unavailable']>(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        if (!canDiscover) {
            setStatus(null);
            setUnavailable(null);
            setLoading(false);
            return;
        }
        let active = true;
        let requestId = 0;
        const fetchStatus = async () => {
            if (!active) return;
            const currentRequestId = ++requestId;
            const isCurrent = () => active && currentRequestId === requestId;
            try {
                const res = await apiFetch('/mesh/status', { localOnly: true });
                if (!isCurrent()) return;
                if (res.status === 403) {
                    setStatus(null);
                    setUnavailable(null);
                    return;
                }
                if (!res.ok) {
                    const body: unknown = await res.json().catch(() => null);
                    if (!isCurrent()) return;
                    setStatus(null);
                    setUnavailable({
                        code: body && typeof body === 'object' && 'code' in body && typeof body.code === 'string'
                            ? body.code : 'http_error',
                        message: body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
                            ? body.error : 'Failed to load mesh status',
                    });
                    return;
                }
                const body = await res.json() as { localDataPlane?: MeshDataPlaneStatus };
                if (!isCurrent()) return;
                setStatus(body.localDataPlane ?? null);
                setUnavailable(null);
            } catch {
                if (!isCurrent()) return;
                setStatus(null);
                setUnavailable({ code: 'network_error', message: 'Failed to load mesh status' });
            } finally {
                if (isCurrent()) setLoading(false);
            }
        };

        void fetchStatus();
        const stopPolling = visibilityInterval(() => { void fetchStatus(); }, 30_000);
        return () => {
            active = false;
            stopPolling();
        };
    }, [canDiscover]);

    return { status, unavailable, loading };
}
