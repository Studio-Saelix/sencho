import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { apiFetch } from '@/lib/api';
import { useFleetLabels, labelPaletteKey } from './useFleetLabels';
import { useNodeLabels } from './useNodeLabels';
import {
    attentionRank,
    isCritical,
    getNodeCpu,
    getNodeMem,
    getNodeCpuUsage,
    getNodeMemUsage,
    getNodeMemUsed,
    getNodeDiskUsage,
} from '../nodeUtils';
import type { FleetNode, ViewMode, FleetPreferences, NodeUpdateStatus } from '../types';

interface MastheadStats {
    nodeCount: number;
    onlineCount: number;
    criticalCount: number;
    totalContainers: number;
    totalContainersAll: number;
    /** Null when no online node can report CPU usage (all nested, no cgroup mount). */
    avgCpuNum: number | null;
    /** Null when no online node can report memory usage. */
    totalMemUsed: number | null;
}

interface UseFleetOverviewOptions {
    prefs: FleetPreferences;
    updatePrefs: (updates: Partial<FleetPreferences>) => void;
    updateStatuses: NodeUpdateStatus[];
}

export function useFleetOverview({ prefs, updatePrefs, updateStatuses }: UseFleetOverviewOptions) {
    const [nodes, setNodes] = useState<FleetNode[]>([]);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
    const [viewMode, setViewMode] = useState<ViewMode>('grid');
    const [labelFilters, setLabelFilters] = useState<Set<string>>(new Set());
    // Per-node networking signals (which nodes have an exposed / unknown-exposure
    // / network-drift stack), for the networking filter. Loaded fail-soft.
    const [networkingByNode, setNetworkingByNode] = useState<Map<number, { exposed: boolean; unknown: boolean; drift: boolean }>>(new Map());
    // Applications needing GitOps attention per node, from the hub portfolio's
    // summary. Loaded fail-soft like the networking summary: no count, no chip.
    const [gitopsAttentionByNode, setGitopsAttentionByNode] = useState<Map<number, number>>(new Map());
    const gitopsLoadedRef = useRef(false);
    // One controller per request kind: a new overview poll must not cancel the
    // networking or GitOps request it did not start, and vice versa.
    const abortRef = useRef<AbortController | null>(null);
    const networkingAbortRef = useRef<AbortController | null>(null);
    const networkingBusyRef = useRef(false);
    const gitopsAbortRef = useRef<AbortController | null>(null);

    useEffect(() => () => {
        abortRef.current?.abort();
        networkingAbortRef.current?.abort();
        gitopsAbortRef.current?.abort();
    }, []);

    const { fleetPalette, fleetStackLabelMap } = useFleetLabels({ nodes });
    const { labelsByNodeId, distinctLabels } = useNodeLabels({ nodes });

    // The networking summary fans out to every remote (each with its own
    // timeout), so it is loaded detached: it must never gate the overview's
    // loading state, and a failure just leaves the networking filter empty.
    const loadNetworkingSummary = useCallback(async () => {
        // One at a time: restarting it on every fast poll would abort a slow
        // summary (a half-open remote holds it for its whole budget) each time.
        if (networkingBusyRef.current) return;
        networkingBusyRef.current = true;
        const controller = new AbortController();
        networkingAbortRef.current = controller;
        try {
            const res = await apiFetch('/fleet/networking-summary', { localOnly: true, signal: controller.signal });
            if (!res.ok) return;
            const data = await res.json() as { nodes?: { nodeId: number; summary: { exposed: { count: number }; unknownExposure: { count: number }; networkDrift: { count: number }; unreadable?: { count: number } } | null }[] };
            const map = new Map<number, { exposed: boolean; unknown: boolean; drift: boolean }>();
            for (const n of data.nodes ?? []) {
                if (n.summary) map.set(n.nodeId, { exposed: n.summary.exposed.count > 0, unknown: n.summary.unknownExposure.count > 0 || (n.summary.unreadable?.count ?? 0) > 0, drift: n.summary.networkDrift.count > 0 });
            }
            setNetworkingByNode(map);
        } catch (error) {
            if (!(error instanceof DOMException && error.name === 'AbortError')) console.warn('Failed to fetch fleet networking summary:', error);
        } finally {
            networkingBusyRef.current = false;
        }
    }, []);

    // One portfolio request (limit=1: only the summary is read). The hub still
    // aggregates the whole portfolio, probing remotes within a bound, so this
    // runs on the first load and on a manual refresh, not on every heartbeat.
    // A count is shown only for a node the hub could read; an unreachable node
    // gets no chip rather than one that could read as "nothing needs you".
    // `gitopsLoadedRef` flips only once the request settles, so an aborted
    // request is retried by the next overview instead of staying empty.
    const loadGitopsAttention = useCallback(async () => {
        gitopsAbortRef.current?.abort();
        const controller = new AbortController();
        gitopsAbortRef.current = controller;
        try {
            const res = await apiFetch('/gitops/applications?limit=1', { localOnly: true, signal: controller.signal });
            gitopsLoadedRef.current = true;
            if (!res.ok) {
                setGitopsAttentionByNode(new Map());
                return;
            }
            const data = await res.json() as {
                summary?: { attentionByNode?: Record<string, number> };
                coverage?: { nodeId: number; state: string }[];
            };
            const covered = new Set((data.coverage ?? []).filter(entry => entry.state === 'ok').map(entry => entry.nodeId));
            const map = new Map<number, number>();
            for (const [nodeId, count] of Object.entries(data.summary?.attentionByNode ?? {})) {
                const id = Number(nodeId);
                if (count > 0 && covered.has(id)) map.set(id, count);
            }
            setGitopsAttentionByNode(map);
        } catch (error) {
            if (error instanceof DOMException && error.name === 'AbortError') return;
            gitopsLoadedRef.current = true;
            console.warn('Failed to fetch GitOps attention summary:', error);
            setGitopsAttentionByNode(new Map());
        }
    }, []);

    const fetchOverview = useCallback(async (showRefresh = false) => {
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;

        if (showRefresh) setRefreshing(true);
        try {
            const res = await apiFetch('/fleet/overview', { localOnly: true, signal: controller.signal });
            if (res.ok) {
                setNodes(await res.json());
                setLastSyncAt(Date.now());
            } else {
                console.error('Failed to fetch fleet overview: HTTP', res.status);
            }
            // Detached: it must never gate the loading state cleared in `finally`.
            void loadNetworkingSummary();
            if (!gitopsLoadedRef.current || showRefresh) void loadGitopsAttention();
        } catch (error) {
            if (error instanceof DOMException && error.name === 'AbortError') return;
            console.error('Failed to fetch fleet overview:', error);
        } finally {
            // An aborted call was replaced by a newer one that still owns the
            // loading state; clearing it here would flash an empty fleet.
            if (abortRef.current === controller) {
                setLoading(false);
                setRefreshing(false);
            }
        }
    }, [loadNetworkingSummary, loadGitopsAttention]);

    const onlineNodes = useMemo(() => nodes.filter(n => n.status === 'online'), [nodes]);

    const mastheadStats = useMemo((): MastheadStats => {
        const onlineCount = onlineNodes.length;
        const criticalCount = onlineNodes.filter(isCritical).length;
        const totalContainers = nodes.reduce((sum, n) => sum + (n.stats?.active ?? 0), 0);
        const totalContainersAll = nodes.reduce((sum, n) => sum + (n.stats?.total ?? 0), 0);
        // Unknown usage is left out of both the numerator and the denominator:
        // counting it as 0% would report a fleet load nobody measured.
        const cpuReadings = onlineNodes
            .map(getNodeCpuUsage)
            .filter((value): value is number => value !== null);
        const avgCpuNum = cpuReadings.length > 0
            ? cpuReadings.reduce((sum, value) => sum + value, 0) / cpuReadings.length
            : null;
        const memReadings = onlineNodes
            .map(getNodeMemUsed)
            .filter((value): value is number => value !== null);
        const totalMemUsed = memReadings.length > 0
            ? memReadings.reduce((sum, value) => sum + value, 0)
            : null;
        return {
            nodeCount: nodes.length,
            onlineCount,
            criticalCount,
            totalContainers,
            totalContainersAll,
            avgCpuNum,
            totalMemUsed,
        };
    }, [nodes, onlineNodes]);

    const updateStatusMap = useMemo(
        () => new Map(updateStatuses.map(s => [s.nodeId, s])),
        [updateStatuses]
    );

    const processedNodes = useMemo(() => {
        let filtered = [...nodes];

        if (searchQuery.trim()) {
            const q = searchQuery.toLowerCase();
            filtered = filtered.filter(n =>
                n.name.toLowerCase().includes(q) ||
                n.stacks?.some(s => s.toLowerCase().includes(q))
            );
        }

        if (prefs.filterStatus === 'online') filtered = filtered.filter(n => n.status === 'online');
        if (prefs.filterStatus === 'offline') filtered = filtered.filter(n => n.status !== 'online');
        if (prefs.filterType === 'local') filtered = filtered.filter(n => n.type === 'local');
        if (prefs.filterType === 'remote') filtered = filtered.filter(n => n.type !== 'local');
        if (prefs.filterCritical) filtered = filtered.filter(isCritical);

        if (prefs.filterNetworking !== 'all') {
            const signal = prefs.filterNetworking;
            filtered = filtered.filter(n => {
                const s = networkingByNode.get(n.id);
                if (!s) return false;
                switch (signal) {
                    case 'exposed': return s.exposed;
                    case 'unknown': return s.unknown;
                    case 'drift': return s.drift;
                }
            });
        }

        if (labelFilters.size > 0) {
            filtered = filtered.filter(n => {
                const nodeStackLabels = fleetStackLabelMap[n.id] ?? {};
                return n.stacks?.some(s => {
                    const sLabels = nodeStackLabels[s] ?? [];
                    return sLabels.some(l => labelFilters.has(labelPaletteKey(l.name, l.color)));
                });
            });
        }

        filtered.sort((a, b) => {
            let cmp = 0;
            switch (prefs.sortBy) {
                case 'attention':
                    cmp = attentionRank(a) - attentionRank(b) || a.name.localeCompare(b.name);
                    break;
                case 'name':
                    cmp = a.name.localeCompare(b.name);
                    break;
                case 'cpu':
                    cmp = getNodeCpu(b) - getNodeCpu(a);
                    break;
                case 'memory':
                    cmp = getNodeMem(b) - getNodeMem(a);
                    break;
                case 'containers':
                    cmp = (b.stats?.active ?? 0) - (a.stats?.active ?? 0);
                    break;
                case 'status':
                    cmp = (a.status === 'online' ? 0 : 1) - (b.status === 'online' ? 0 : 1);
                    break;
            }
            return prefs.sortDir === 'desc' ? -cmp : cmp;
        });

        return filtered;
    }, [nodes, searchQuery, prefs, labelFilters, fleetStackLabelMap, networkingByNode]);

    const localNode = useMemo(
        () => processedNodes.find(n => n.type === 'local') ?? null,
        [processedNodes]
    );
    const remoteNodes = useMemo(
        () => processedNodes.filter(n => n.type !== 'local'),
        [processedNodes]
    );
    const topologyNodes = useMemo(
        () => processedNodes.map(n => ({
            id: n.id,
            name: n.name,
            type: n.type,
            status: n.status,
            cpuPercent: getNodeCpuUsage(n),
            memPercent: getNodeMemUsage(n),
            diskPercent: getNodeDiskUsage(n),
            stackCount: n.stacks?.length ?? 0,
            runningCount: n.stats?.active ?? 0,
            critical: n.status === 'online' && isCritical(n),
            labels: labelsByNodeId[n.id] ?? [],
            cordoned: n.cordoned,
            cordonedReason: n.cordoned_reason,
            latencyMs: n.latency_ms ?? null,
            pilotLastSeen: n.pilot_last_seen ?? null,
            nodeMode: n.mode ?? null,
        })),
        [processedNodes, labelsByNodeId]
    );
    const allNodes = useMemo(
        () => (localNode ? [localNode, ...remoteNodes] : remoteNodes),
        [localNode, remoteNodes]
    );

    const activeFilterCount = useMemo(() => {
        let count = 0;
        if (prefs.filterStatus !== 'all') count++;
        if (prefs.filterType !== 'all') count++;
        if (prefs.filterCritical) count++;
        if (prefs.filterNetworking !== 'all') count++;
        count += labelFilters.size;
        return count;
    }, [prefs, labelFilters]);

    const clearFilters = useCallback(() => {
        updatePrefs({ filterStatus: 'all', filterType: 'all', filterCritical: false, filterNetworking: 'all' });
        setLabelFilters(new Set());
    }, [updatePrefs]);

    return {
        nodes,
        loading,
        refreshing,
        searchQuery,
        setSearchQuery,
        lastSyncAt,
        viewMode,
        setViewMode,
        labelFilters,
        setLabelFilters,
        fetchOverview,
        processedNodes,
        localNode,
        remoteNodes,
        topologyNodes,
        allNodes,
        mastheadStats,
        updateStatusMap,
        fleetPalette,
        fleetStackLabelMap,
        labelsByNodeId,
        distinctNodeLabels: distinctLabels,
        activeFilterCount,
        clearFilters,
        networkingByNode,
        gitopsAttentionByNode,
    };
}
