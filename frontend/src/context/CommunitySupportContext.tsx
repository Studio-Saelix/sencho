import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useAuth } from '@/context/AuthContext';
import {
  CommunitySupportRequestError,
  deferCommunitySupportPrompt,
  dismissCommunitySupportPrompt,
  fetchCommunitySupportState,
  optOutCommunitySupport,
  recordCommunitySupportRepoOpened,
  reserveCommunitySupportPrompt,
  selfReportCommunitySupport,
  type CommunitySupportState,
} from '@/lib/communitySupport';

interface CommunitySupportContextValue {
  state: CommunitySupportState | null;
  loading: boolean;
  error: string | null;
  refresh: (options?: { manual?: boolean }) => Promise<void>;
  reserveDisplay: () => Promise<CommunitySupportState | null>;
  later: () => Promise<CommunitySupportState | null>;
  dismiss: () => Promise<CommunitySupportState | null>;
  optOut: () => Promise<CommunitySupportState | null>;
  selfReport: () => Promise<CommunitySupportState | null>;
  recordOpen: () => Promise<CommunitySupportState | null>;
}

const CommunitySupportContext = createContext<CommunitySupportContextValue | undefined>(undefined);

const BROADCAST_CHANNEL = 'community-support';
const RESUME_STALE_MS = 30_000;
const RESUME_DEDUPE_MS = 1_000;

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

function isCommunitySupportState(value: unknown): value is CommunitySupportState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Partial<CommunitySupportState>;
  return typeof state.campaignId === 'string'
    && typeof state.revision === 'number'
    && typeof state.eligible === 'boolean'
    && typeof state.promptCount === 'number';
}

/**
 * Owns the per-user Community Support campaign state for the signed-in app
 * shell. It reads once per account, refreshes on value actions and explicit
 * resume events, and never polls. A browser open is recorded only; it is not a
 * confirmed star.
 */
export function CommunitySupportProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const accountId = user?.userId ?? null;

  const [state, setState] = useState<CommunitySupportState | null>(null);
  const [stateAccount, setStateAccount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const accountRef = useRef<number | null>(null);
  const hasAccountRef = useRef(false);
  const stateRef = useRef<CommunitySupportState | null>(null);
  const requestSeqRef = useRef(0);
  const refreshInFlightRef = useRef<Promise<void> | null>(null);
  const refreshTokenRef = useRef<object | null>(null);
  const mutationCountByAccountRef = useRef(new Map<number, number>());
  const reserveKeyRef = useRef<string | null>(null);
  const lastSyncAtRef = useRef(0);
  const lastResumeRefreshAtRef = useRef(0);
  const channelRef = useRef<BroadcastChannel | null>(null);

  const applyState = useCallback((
    next: CommunitySupportState,
    account: number,
    options: { fromBroadcast?: boolean } = {},
  ): boolean => {
    if (accountRef.current !== account) return false;
    const current = stateRef.current;
    const accept = current === null
      ? true
      : options.fromBroadcast
        ? next.revision > current.revision
        : next.revision >= current.revision;
    if (!accept) return false;
    stateRef.current = next;
    setStateAccount(account);
    setState(next);
    setError(null);
    lastSyncAtRef.current = Date.now();
    return true;
  }, []);

  const broadcastState = useCallback((next: CommunitySupportState, account: number) => {
    try {
      channelRef.current?.postMessage({ accountId: account, state: next });
    } catch {
      // Cross-tab sync is best-effort; the listening tab also refreshes on resume.
    }
  }, []);

  const refresh = useCallback((options: { manual?: boolean } = {}): Promise<void> => {
    const account = accountRef.current;
    if (account === null) return Promise.resolve();
    if ((mutationCountByAccountRef.current.get(account) ?? 0) > 0) return Promise.resolve();
    if (refreshInFlightRef.current) return refreshInFlightRef.current;

    const seq = ++requestSeqRef.current;
    const token = {};
    refreshTokenRef.current = token;

    const run = (async () => {
      try {
        const next = await fetchCommunitySupportState(options);
        if (!mountedRef.current) return;
        if (seq !== requestSeqRef.current || accountRef.current !== account) return;
        applyState(next, account);
      } catch (err) {
        if (!mountedRef.current) return;
        if (seq !== requestSeqRef.current || accountRef.current !== account) return;
        lastSyncAtRef.current = 0;
        setError(messageOf(err, 'Could not load Community Support.'));
      } finally {
        if (refreshTokenRef.current === token) {
          refreshTokenRef.current = null;
          refreshInFlightRef.current = null;
          if (mountedRef.current && accountRef.current === account) setLoading(false);
        }
      }
    })();

    refreshInFlightRef.current = run;
    return run;
  }, [applyState]);

  const runMutation = useCallback(async (
    action: (account: number) => Promise<CommunitySupportState>,
    fallback: string,
  ): Promise<CommunitySupportState | null> => {
    const account = accountRef.current;
    if (account === null) return null;

    // A mutation is the latest intent: any older read is now stale.
    requestSeqRef.current += 1;
    refreshInFlightRef.current = null;
    refreshTokenRef.current = null;
    const seq = requestSeqRef.current;
    const mutationCount = mutationCountByAccountRef.current.get(account) ?? 0;
    mutationCountByAccountRef.current.set(account, mutationCount + 1);
    let refetch = false;

    try {
      const next = await action(account);
      if (!mountedRef.current) return null;
      if (seq !== requestSeqRef.current || accountRef.current !== account) return null;
      const current = stateRef.current;
      if (current && next.revision < current.revision) {
        refetch = true;
        return null;
      }
      const applied = applyState(next, account);
      if (applied) broadcastState(next, account);
      return applied ? next : null;
    } catch (err) {
      if (!mountedRef.current) return null;
      if (seq !== requestSeqRef.current || accountRef.current !== account) return null;
      if (err instanceof CommunitySupportRequestError && err.status === 409) {
        // The cookie now belongs to a different account. Discard this answer
        // and reconcile against the session's current identity.
        refetch = true;
        return null;
      }
      lastSyncAtRef.current = 0;
      setError(messageOf(err, fallback));
      return null;
    } finally {
      const remaining = (mutationCountByAccountRef.current.get(account) ?? 1) - 1;
      if (remaining <= 0) mutationCountByAccountRef.current.delete(account);
      else mutationCountByAccountRef.current.set(account, remaining);
      if (mountedRef.current && accountRef.current === account) setLoading(false);
      if (refetch && mountedRef.current && accountRef.current === account) void refresh();
    }
  }, [applyState, broadcastState, refresh]);

  const beginAccount = useCallback((account: number | null) => {
    // Invalidate every response captured for the previous account before the
    // first request for the new one starts.
    requestSeqRef.current += 1;
    refreshInFlightRef.current = null;
    refreshTokenRef.current = null;
    reserveKeyRef.current = null;
    stateRef.current = null;
    setStateAccount(account);
    lastSyncAtRef.current = 0;
    lastResumeRefreshAtRef.current = 0;
    setState(null);
    setError(null);
    setLoading(account !== null);
  }, []);

  const later = useCallback((): Promise<CommunitySupportState | null> => {
    const current = stateRef.current;
    if (!current?.promptId) return Promise.resolve(current);
    const promptId = current.promptId;
    return runMutation(
      (account) => deferCommunitySupportPrompt({ promptId, expectedUserId: account }),
      'Could not defer the Community Support prompt.',
    );
  }, [runMutation]);

  const dismiss = useCallback((): Promise<CommunitySupportState | null> => {
    const current = stateRef.current;
    if (!current?.promptId) return Promise.resolve(current);
    const promptId = current.promptId;
    return runMutation(
      (account) => dismissCommunitySupportPrompt({ promptId, expectedUserId: account }),
      'Could not dismiss the Community Support prompt.',
    );
  }, [runMutation]);

  const optOut = useCallback(
    () => runMutation(optOutCommunitySupport, 'Could not opt out of the Community Support campaign.'),
    [runMutation],
  );

  const selfReport = useCallback(
    () => runMutation(selfReportCommunitySupport, 'Could not record the Community Support self-report.'),
    [runMutation],
  );

  const recordOpen = useCallback(
    () => runMutation(
      async (account) => (await recordCommunitySupportRepoOpened(account)).state,
      'Could not record the repository open.',
    ),
    [runMutation],
  );

  const reserveDisplay = useCallback(async (): Promise<CommunitySupportState | null> => {
    const current = stateRef.current;
    const account = accountRef.current;
    if (!current || account === null) return current;
    if (current.promptActive || current.promptId !== null) return current;
    if (!current.eligible || current.enabled === false || !current.promptDue) return current;

    const key = `${current.campaignId}:${current.eligibleAt ?? 'null'}:${current.promptCount}`;
    if (reserveKeyRef.current === key) return current;
    reserveKeyRef.current = key;

    const next = await runMutation(
      (accountIdForRequest) => reserveCommunitySupportPrompt(accountIdForRequest),
      'Could not reserve the Community Support prompt.',
    );
    if (next === null && stateRef.current === current) reserveKeyRef.current = null;
    return next;
  }, [runMutation]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (hasAccountRef.current && accountRef.current === accountId) return;
    hasAccountRef.current = true;
    accountRef.current = accountId;
    beginAccount(accountId);
    if (accountId !== null) void refresh();
  }, [accountId, beginAccount, refresh]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onValueAction = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void refresh();
      }, 500);
    };
    window.addEventListener('sencho:value-action', onValueAction);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('sencho:value-action', onValueAction);
    };
  }, [refresh]);

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    let channel: BroadcastChannel;
    try {
      channel = new BroadcastChannel(BROADCAST_CHANNEL);
    } catch {
      return;
    }
    channelRef.current = channel;
    channel.onmessage = (event: MessageEvent) => {
      const payload = event.data as { accountId?: unknown; state?: unknown } | null;
      if (!payload || typeof payload.accountId !== 'number') return;
      if (payload.accountId !== accountRef.current) return;
      if (!isCommunitySupportState(payload.state)) return;
      applyState(payload.state, payload.accountId, { fromBroadcast: true });
    };
    return () => {
      channel.onmessage = null;
      channel.close();
      if (channelRef.current === channel) channelRef.current = null;
    };
  }, [applyState]);

  const maybeRefreshOnResume = useCallback(() => {
    const account = accountRef.current;
    if (account === null) return;
    if ((mutationCountByAccountRef.current.get(account) ?? 0) > 0) return;
    const current = stateRef.current;
    const now = Date.now();
    const stale = current === null
      || !current.promptActive
      || now - lastSyncAtRef.current > RESUME_STALE_MS;
    if (!stale) return;
    if (now - lastResumeRefreshAtRef.current < RESUME_DEDUPE_MS) return;
    lastResumeRefreshAtRef.current = now;
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') maybeRefreshOnResume();
    };
    const onFocus = () => maybeRefreshOnResume();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
    };
  }, [maybeRefreshOnResume]);

  return (
    <CommunitySupportContext.Provider
      value={{
        state: stateAccount === accountId ? state : null,
        loading: stateAccount === accountId ? loading : true,
        error: stateAccount === accountId ? error : null,
        refresh,
        reserveDisplay,
        later,
        dismiss,
        optOut,
        selfReport,
        recordOpen,
      }}
    >
      {children}
    </CommunitySupportContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useCommunitySupport(): CommunitySupportContextValue {
  const context = useContext(CommunitySupportContext);
  if (context === undefined) {
    throw new Error('useCommunitySupport must be used within a CommunitySupportProvider');
  }
  return context;
}
