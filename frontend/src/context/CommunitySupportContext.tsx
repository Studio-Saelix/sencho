import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  deferCommunitySupportPrompt,
  dismissCommunitySupportPrompt,
  fetchCommunitySupportState,
  optOutCommunitySupport,
  recordCommunitySupportRepoOpened,
  selfReportCommunitySupport,
  type CommunitySupportState,
} from '@/lib/communitySupport';

interface CommunitySupportContextValue {
  state: CommunitySupportState | null;
  loading: boolean;
  error: string | null;
  refresh: (options?: { manual?: boolean }) => Promise<void>;
  later: () => Promise<CommunitySupportState | null>;
  dismiss: () => Promise<CommunitySupportState | null>;
  optOut: () => Promise<CommunitySupportState | null>;
  selfReport: () => Promise<CommunitySupportState | null>;
  recordOpen: () => Promise<CommunitySupportState | null>;
}

const CommunitySupportContext = createContext<CommunitySupportContextValue | undefined>(undefined);

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

/**
 * Owns the per-user Community Support campaign state for the signed-in app
 * shell. It reads once on mount, refreshes once after a value action, and never
 * polls. A browser open is recorded only; it is not a confirmed star.
 */
export function CommunitySupportProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<CommunitySupportState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const initialLoadRef = useRef(false);

  const refresh = useCallback((options: { manual?: boolean } = {}): Promise<void> => {
    if (inFlightRef.current) return inFlightRef.current;

    const run = (async () => {
      try {
        const next = await fetchCommunitySupportState(options);
        if (!mountedRef.current) return;
        setState(next);
        setError(null);
      } catch (err) {
        if (!mountedRef.current) return;
        // An error response must never leave a card on screen.
        setState(null);
        setError(messageOf(err, 'Could not load Community Support.'));
      } finally {
        if (mountedRef.current) setLoading(false);
        inFlightRef.current = null;
      }
    })();

    inFlightRef.current = run;
    return run;
  }, []);

  const applyTransition = useCallback(
    async (
      transition: () => Promise<CommunitySupportState>,
      fallback: string,
    ): Promise<CommunitySupportState | null> => {
      try {
        const next = await transition();
        if (!mountedRef.current) return null;
        setState(next);
        setError(null);
        return next;
      } catch (err) {
        if (mountedRef.current) setError(messageOf(err, fallback));
        return null;
      }
    },
    [],
  );

  const later = useCallback(
    () => applyTransition(deferCommunitySupportPrompt, 'Could not defer the Community Support prompt.'),
    [applyTransition],
  );

  const dismiss = useCallback(
    () => applyTransition(dismissCommunitySupportPrompt, 'Could not dismiss the Community Support prompt.'),
    [applyTransition],
  );

  const optOut = useCallback(
    () => applyTransition(optOutCommunitySupport, 'Could not opt out of the Community Support campaign.'),
    [applyTransition],
  );

  const selfReport = useCallback(
    () => applyTransition(selfReportCommunitySupport, 'Could not record the Community Support self-report.'),
    [applyTransition],
  );

  const recordOpen = useCallback(async (): Promise<CommunitySupportState | null> => {
    try {
      const result = await recordCommunitySupportRepoOpened();
      if (!mountedRef.current) return null;
      setState(result.state);
      setError(null);
      return result.state;
    } catch (err) {
      if (mountedRef.current) setError(messageOf(err, 'Could not record the repository open.'));
      return null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (initialLoadRef.current) return;
    initialLoadRef.current = true;
    void refresh();
  }, [refresh]);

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

  return (
    <CommunitySupportContext.Provider
      value={{ state, loading, error, refresh, later, dismiss, optOut, selfReport, recordOpen }}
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
