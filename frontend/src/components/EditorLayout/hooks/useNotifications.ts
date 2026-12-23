import { useEffect, useRef, useState } from 'react';
import { apiFetch, fetchForNode, type ApiFetchOptions } from '@/lib/api';
import { beginSpan, endSpan, markMilestone } from '@/lib/hydrationTiming';
import { announceNotificationsConnection } from '@/lib/notificationsConnection';
import { toast } from '@/components/ui/toast-store';
import type { Node } from '@/context/NodeContext';
import type { NotificationItem } from '../../dashboard/types';

interface UseNotificationsOptions {
  nodes: Node[];
  onStateInvalidate: () => void;
  onImageUpdatesChange: () => void;
  /**
   * A GitOps transition committed somewhere. Every stage is worth a refetch,
   * so unlike image updates there is no action filter: the surfaces that read
   * GitOps state derive it from the projection, and any stage can move it.
   * The callback is expected to coalesce, since a single operation commits
   * several transitions in a row.
   */
  onGitOpsChange: () => void;
}

/**
 * The id this instance's own feed must be asked for by name, or null when a
 * request that names no node already reaches it. Such a request goes to the
 * default node, so with a remote default it would answer with that node's feed.
 */
function namedOwnNodeId(nodes: Node[]): number | null {
  if (!nodes.some(n => n.is_default && n.type === 'remote')) return null;
  return nodes.find(n => n.type === 'local')?.id ?? null;
}

/** Local stack-updated and preview-reconcile clears both refresh the update map. */
function isImageUpdatesRefreshAction(action: unknown): boolean {
  return action === 'stack-updated' || action === 'update-status-reconciled';
}

export function useNotifications({ nodes, onStateInvalidate, onImageUpdatesChange, onGitOpsChange }: UseNotificationsOptions) {
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [tickerConnected, setTickerConnected] = useState(false);
  // Nodes whose latest feed leg did not land (fetch failed, non-OK, undecodable,
  // or skipped because the node is offline). Their rows, if any, are retained
  // from an earlier fetch, so an absence of rows from them is not an all-clear.
  // Null until the first fetch settles: before then nothing has reported.
  const [unreportedNodeIds, setUnreportedNodeIds] = useState<ReadonlySet<number> | null>(null);
  const markUnreported = (ids: number[]) => setUnreportedNodeIds(prev => (
    prev !== null && prev.size === ids.length && ids.every(id => prev.has(id)) ? prev : new Set(ids)
  ));

  // Stable refs so long-lived WS callbacks always read the latest values
  // without needing them in the zero-dep effect dependency arrays.
  const nodesRef = useRef<Node[]>([]);
  nodesRef.current = nodes;
  const ownNodeId = namedOwnNodeId(nodes);
  const ownNodeTarget = (): Pick<ApiFetchOptions, 'localOnly' | 'nodeId'> => {
    const nodeId = namedOwnNodeId(nodesRef.current);
    return nodeId === null ? { localOnly: true } : { nodeId };
  };
  const remoteNotifWsRef = useRef<Map<number, () => void>>(new Map());
  const onStateInvalidateRef = useRef(onStateInvalidate);
  onStateInvalidateRef.current = onStateInvalidate;
  const onImageUpdatesChangeRef = useRef(onImageUpdatesChange);
  onImageUpdatesChangeRef.current = onImageUpdatesChange;
  const onGitOpsChangeRef = useRef(onGitOpsChange);
  onGitOpsChangeRef.current = onGitOpsChange;
  // One-shot: the notifications_ready milestone reflects the first local settle.
  // Its spans instrument only that first fetch so later polls do not pollute the
  // report.
  const notificationsReadyRef = useRef(false);
  // Monotonic generation so a slow pre-removal fetch cannot overwrite state
  // after removeNotificationsForStack (or a newer fetch) has already run.
  const notificationFetchGeneration = useRef(0);

  const fetchNotifications = async () => {
    const generation = ++notificationFetchGeneration.current;
    try {
      const currentNodes = nodesRef.current;
      const localNode = currentNodes.find(n => n.type === 'local');
      // Skip offline nodes: polling a removed/unreachable node only yields 502s.
      const remoteNodes = currentNodes.filter(n => n.type === 'remote' && n.status !== 'offline');

      // Launch every request concurrently, but settle the local one first so the
      // notifications_ready milestone is not held back by the slowest remote.
      const localPromise = apiFetch('/notifications', ownNodeTarget());
      const remotePromises = remoteNodes.map(n => fetchForNode('/notifications', n.id));

      // Only successful legs replace their node slice. A failed/non-OK/decode-failed
      // leg is not treated as an empty list; that node's cached rows stay until a
      // later successful response (including an intentional empty list).
      const successfulSlices = new Map<number, NotificationItem[]>();

      const instrument = !notificationsReadyRef.current;
      const headersSpan = instrument ? beginSpan('fetch_headers', { background: true }) : null;
      let bodySpan: ReturnType<typeof beginSpan> | null = null;
      try {
        const localRes = await localPromise;
        if (headersSpan !== null) endSpan(headersSpan, { detail: { status: localRes.status } });
        if (localRes.ok) {
          bodySpan = instrument ? beginSpan('body_decode', { background: true }) : null;
          const data = await localRes.json() as Omit<NotificationItem, 'nodeId' | 'nodeName'>[];
          if (bodySpan !== null) endSpan(bodySpan);
          bodySpan = null;
          const dispatchSpan = instrument ? beginSpan('state_dispatch', { background: true }) : null;
          const localId = localNode?.id ?? -1;
          const localName = localNode?.name ?? 'Local';
          successfulSlices.set(
            localId,
            data.map(n => ({ ...n, nodeId: localId, nodeName: localName })),
          );
          if (dispatchSpan !== null) endSpan(dispatchSpan);
        } else {
          console.error(`[Notifications] local fetch HTTP ${localRes.status}`);
        }
      } catch (e) {
        if (headersSpan !== null) endSpan(headersSpan, { outcome: 'error' });
        if (bodySpan !== null) endSpan(bodySpan, { outcome: 'error' });
        console.error('[Notifications] local fetch error:', e);
      } finally {
        if (!notificationsReadyRef.current) {
          notificationsReadyRef.current = true;
          markMilestone('notifications_ready');
        }
      }

      // Remotes settle in the background; they never gate the milestone above.
      const remoteNodeResults = await Promise.allSettled(remotePromises);
      for (const [i, rn] of remoteNodes.entries()) {
        const result = remoteNodeResults[i];
        if (result.status !== 'fulfilled') {
          console.error(`[Notifications] remote fetch error (${rn.name}):`, result.reason);
          continue;
        }
        if (!result.value.ok) {
          console.error(`[Notifications] remote fetch HTTP ${result.value.status} (${rn.name})`);
          continue;
        }
        try {
          const data = await result.value.json() as Omit<NotificationItem, 'nodeId' | 'nodeName'>[];
          successfulSlices.set(
            rn.id,
            data.map(n => ({ ...n, nodeId: rn.id, nodeName: rn.name })),
          );
        } catch (e) {
          console.error(`[Notifications] remote fetch decode error (${rn.name}):`, e);
        }
      }

      if (generation !== notificationFetchGeneration.current) return;
      markUnreported(currentNodes.filter(n => !successfulSlices.has(n.id)).map(n => n.id));
      // Keep failed/offline node slices; drop rows for nodes no longer in the roster.
      const activeNodeIds = new Set(currentNodes.map(n => n.id));
      setNotifications(prev => {
        const preserved = prev.filter(n =>
          n.nodeId == null
          || (activeNodeIds.has(n.nodeId) && !successfulSlices.has(n.nodeId)),
        );
        const replaced = [...successfulSlices.values()].flat();
        return [...preserved, ...replaced].sort((a, b) => b.timestamp - a.timestamp);
      });
    } catch (e) {
      console.error('[Notifications] fetch error:', e);
      // Nothing is known to have landed, so no node's silence may read as clear.
      if (generation === notificationFetchGeneration.current) {
        markUnreported(nodesRef.current.map(n => n.id));
      }
    }
  };

  const fetchNotificationsRef = useRef(fetchNotifications);
  fetchNotificationsRef.current = fetchNotifications;

  const purgeStackNotifications = (nodeId: number, stackName: string) => {
    notificationFetchGeneration.current += 1;
    setNotifications(prev =>
      prev.filter(n => n.nodeId !== nodeId || n.stack_name !== stackName),
    );
  };

  const tryPurgeDeletedStackFromInvalidate = (
    msg: { action?: unknown; nodeId?: unknown; stackName?: unknown },
    fallbackNodeId?: number,
  ) => {
    if (msg.action !== 'stack-deleted' || typeof msg.stackName !== 'string') return;
    const nodeId = typeof msg.nodeId === 'number' ? msg.nodeId : fallbackNodeId;
    if (nodeId === undefined) return;
    purgeStackNotifications(nodeId, msg.stackName);
  };

  const reconcileNotificationsInvalidate = (
    msg: { action?: unknown; nodeId?: unknown; stackName?: unknown },
    fallbackNodeId?: number,
  ) => {
    tryPurgeDeletedStackFromInvalidate(msg, fallbackNodeId);
    void fetchNotificationsRef.current();
  };
  const reconcileNotificationsInvalidateRef = useRef(reconcileNotificationsInvalidate);
  reconcileNotificationsInvalidateRef.current = reconcileNotificationsInvalidate;

  // Local notification WebSocket with exponential-backoff reconnect. Reopened
  // only when the id it has to name changes, which a local default never does.
  useEffect(() => {
    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsBase = `${wsProtocol}//${window.location.host}`;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let isMounted = true;
    let retryCount = 0;
    const MAX_RETRY_DELAY_MS = 30000;

    const connect = () => {
      if (!isMounted) return;
      ws = new WebSocket(`${wsBase}/ws/notifications${ownNodeId === null ? '' : `?nodeId=${ownNodeId}`}`);

      ws.onopen = () => {
        if (!isMounted) { ws?.close(); return; }
        setTickerConnected(true);
        retryCount = 0;
        announceNotificationsConnection(true);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string);
          if (msg.type === 'notification' && msg.payload) {
            const localNode = nodesRef.current.find(n => n.type === 'local');
            const tagged: NotificationItem = {
              ...(msg.payload as Omit<NotificationItem, 'nodeId' | 'nodeName'>),
              nodeId: localNode?.id ?? -1,
              nodeName: localNode?.name ?? 'Local',
            };
            setNotifications(prev => [tagged, ...prev].sort((a, b) => b.timestamp - a.timestamp));
          } else if (msg.type === 'state-invalidate') {
            const hubLocal = nodesRef.current.find(n => n.type === 'local');
            const nodeId = hubLocal?.id
              ?? (typeof msg.nodeId === 'number' ? msg.nodeId : undefined);
            window.dispatchEvent(new CustomEvent('sencho:state-invalidate', {
              detail: { ...msg, nodeId },
            }));
            onStateInvalidateRef.current();
            if (msg.scope === 'notifications') {
              reconcileNotificationsInvalidateRef.current(msg);
            } else if (msg.scope === 'image-updates' && isImageUpdatesRefreshAction(msg.action)) {
              onImageUpdatesChangeRef.current();
            } else if (msg.scope === 'gitops') {
              onGitOpsChangeRef.current();
            }
          }
        } catch (e) {
          console.error('[WS notifications] parse error', e);
        }
      };

      ws.onclose = (event) => {
        // A socket closed by this effect's cleanup was replaced or the hook unmounted, so its close is not an outage.
        if (!isMounted) return;
        setTickerConnected(false);
        announceNotificationsConnection(false);
        const delay = Math.min(1000 * Math.pow(2, retryCount), MAX_RETRY_DELAY_MS);
        retryCount++;
        console.debug(`[WS notifications] closed (code=${event.code}), reconnecting in ${delay}ms`);
        reconnectTimer = setTimeout(connect, delay);
      };

      ws.onerror = (event) => { console.warn('[WS notifications] error event', event); };
    };

    connect();

    return () => {
      isMounted = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    };
  }, [ownNodeId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Re-fetch all notifications when the nodes list changes.
  useEffect(() => {
    fetchNotifications();
  }, [nodes]); // eslint-disable-line react-hooks/exhaustive-deps

  // Open/close per-remote-node WebSocket connections as the nodes list changes.
  useEffect(() => {
    // Skip offline nodes: an offline node leaves the active set, so the cleanup
    // loop below closes its socket instead of reconnecting to a dead 503 forever.
    const remoteNodes = nodes.filter(n => n.type === 'remote' && n.status !== 'offline');
    const currentIds = new Set(remoteNotifWsRef.current.keys());
    const newIds = new Set(remoteNodes.map(n => n.id));

    for (const id of currentIds) {
      if (!newIds.has(id)) {
        remoteNotifWsRef.current.get(id)?.();
        remoteNotifWsRef.current.delete(id);
      }
    }

    for (const rn of remoteNodes) {
      if (remoteNotifWsRef.current.has(rn.id)) continue;

      let ws: WebSocket | null = null;
      let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
      let active = true;
      let retryCount = 0;

      const connect = () => {
        if (!active) return;
        const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(`${wsProtocol}//${window.location.host}/ws/notifications?nodeId=${rn.id}`);

        ws.onopen = () => {
          if (!active) { ws?.close(); return; }
          retryCount = 0;
          // Invalidations sent while this socket was down are gone. The local
          // socket's connection event cannot say so for a remote node, and it
          // must not be reused here: its disconnect edge reads as the local
          // feed being down. The hub's node ID, not the remote's, names it.
          window.dispatchEvent(new CustomEvent('sencho:node-notifications-open', { detail: { nodeId: rn.id } }));
        };

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data as string);
            if (msg.type === 'notification' && msg.payload) {
              const current = nodesRef.current.find(n => n.id === rn.id);
              setNotifications(prev =>
                [{ ...msg.payload as Omit<NotificationItem, 'nodeId' | 'nodeName'>, nodeId: rn.id, nodeName: current?.name ?? rn.name }, ...prev]
                  .sort((a, b) => b.timestamp - a.timestamp),
              );
            } else if (msg.type === 'state-invalidate') {
              window.dispatchEvent(new CustomEvent('sencho:state-invalidate', { detail: { ...msg, nodeId: rn.id } }));
              onStateInvalidateRef.current();
              if (msg.scope === 'notifications') {
                // Remote payloads use the remote's local DB node ID. Hub UI state
                // is keyed by rn.id, so always reconcile with the hub node ID.
                reconcileNotificationsInvalidateRef.current({ ...msg, nodeId: rn.id });
              } else if (msg.scope === 'image-updates' && isImageUpdatesRefreshAction(msg.action)) {
                onImageUpdatesChangeRef.current();
              } else if (msg.scope === 'gitops') {
                // The payload's own nodeId is the remote's numbering, which is
                // meaningless here. The refresh is fleet-wide anyway, so it is
                // dropped rather than translated.
                onGitOpsChangeRef.current();
              }
            }
          } catch (e) {
            console.error(`[WS notifications:${rn.name}] parse error`, e);
          }
        };

        ws.onclose = () => {
          if (!active) return;
          const delay = Math.min(1000 * Math.pow(2, retryCount), 30000);
          retryCount++;
          reconnectTimer = setTimeout(connect, delay);
        };

        ws.onerror = (e) => console.warn(`[WS notifications:${rn.name}] error`, e);
      };

      connect();

      remoteNotifWsRef.current.set(rn.id, () => {
        active = false;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        if (ws && ws.readyState === WebSocket.OPEN) ws.close();
      });
    }
  }, [nodes]); // eslint-disable-line react-hooks/exhaustive-deps

  // Cleanup all remote notification WebSocket connections on unmount.
  useEffect(() => {
    return () => {
      for (const cleanup of remoteNotifWsRef.current.values()) cleanup();
      remoteNotifWsRef.current.clear();
    };
  }, []);

  // Safety-net poll: reconciles the list every 60 s.
  useEffect(() => {
    const id = setInterval(() => { fetchNotificationsRef.current(); }, 60_000);
    return () => clearInterval(id);
  }, []);

  const markAllRead = async () => {
    try {
      const localNode = nodesRef.current.find(n => n.type === 'local');
      const unreadNodeIds = [...new Set(notifications.filter(n => !n.is_read && n.nodeId != null).map(n => n.nodeId as number))];
      if (unreadNodeIds.length === 0) return;

      const results = await Promise.allSettled(unreadNodeIds.map(nodeId =>
        nodeId === localNode?.id
          ? apiFetch('/notifications/read', { method: 'POST', ...ownNodeTarget() })
          : fetchForNode('/notifications/read', nodeId, { method: 'POST' }),
      ));

      const succeededNodeIds = new Set<number>();
      let hadFailure = false;
      for (let i = 0; i < results.length; i++) {
        const result = results[i];
        const nodeId = unreadNodeIds[i];
        if (result.status === 'fulfilled' && result.value.ok) {
          succeededNodeIds.add(nodeId);
        } else {
          hadFailure = true;
        }
      }

      if (succeededNodeIds.size > 0) {
        setNotifications(prev => prev.map(n =>
          n.nodeId != null && succeededNodeIds.has(n.nodeId) ? { ...n, is_read: 1 } : n,
        ));
      }

      if (hadFailure) {
        toast.error('Some notifications could not be marked as read');
      }

      void fetchNotificationsRef.current();
    } catch (e: unknown) {
      const err = e as { message?: string; error?: string };
      toast.error(err?.message || err?.error || 'Failed to mark notifications as read');
    }
  };

  /**
   * Marks one row read on the node that owns it. Notification ids are per-node,
   * so the write is addressed by the row's own `nodeId`; the row flips locally
   * only once that node confirms.
   */
  const markRead = async (notif: NotificationItem) => {
    if (notif.nodeId == null) return;
    try {
      const localNode = nodesRef.current.find(n => n.type === 'local');
      const path = `/notifications/${notif.id}/read`;
      const res = notif.nodeId === localNode?.id
        ? await apiFetch(path, { method: 'POST', ...ownNodeTarget() })
        : await fetchForNode(path, notif.nodeId, { method: 'POST' });
      if (!res.ok) {
        toast.error('Could not mark the notification as read');
        return;
      }
      setNotifications(prev => prev.map(n =>
        n.id === notif.id && n.nodeId === notif.nodeId ? { ...n, is_read: 1 } : n,
      ));
      // A feed request that started before the write could land after the flip and restore the stale row.
      void fetchNotificationsRef.current();
    } catch (e: unknown) {
      const err = e as { message?: string; error?: string };
      toast.error(err?.message || err?.error || 'Failed to mark notification as read');
    }
  };

  const deleteNotification = async (notif: NotificationItem) => {
    try {
      const localNode = nodesRef.current.find(n => n.type === 'local');
      if (notif.nodeId === localNode?.id) {
        await apiFetch(`/notifications/${notif.id}`, { method: 'DELETE', ...ownNodeTarget() });
      } else if (notif.nodeId != null) {
        await fetchForNode(`/notifications/${notif.id}`, notif.nodeId, { method: 'DELETE' });
      }
      setNotifications(prev => prev.filter(n => !(n.id === notif.id && n.nodeId === notif.nodeId)));
    } catch (e: unknown) {
      const err = e as { message?: string; error?: string };
      toast.error(err?.message || err?.error || 'Failed to delete notification');
    }
  };

  const clearAllNotifications = async () => {
    try {
      const localNode = nodesRef.current.find(n => n.type === 'local');
      const uniqueNodeIds = [...new Set(notifications.filter(n => n.nodeId != null).map(n => n.nodeId as number))];
      await Promise.allSettled(uniqueNodeIds.map(nodeId =>
        nodeId === localNode?.id
          ? apiFetch('/notifications', { method: 'DELETE', ...ownNodeTarget() })
          : fetchForNode('/notifications', nodeId, { method: 'DELETE' }),
      ));
      setNotifications([]);
    } catch (e: unknown) {
      const err = e as { message?: string; error?: string };
      toast.error(err?.message || err?.error || 'Failed to clear notifications');
    }
  };

  return {
    notifications,
    unreportedNodeIds,
    tickerConnected,
    markAllRead,
    markRead,
    deleteNotification,
    clearAllNotifications,
    removeNotificationsForStack: purgeStackNotifications,
  } as const;
}
