import React, { createContext, useContext, useState, useRef, useCallback, useEffect } from 'react';
import { apiFetch } from '../lib/api';
import { type ParsedLogRow, parseLogChunk } from '../components/log-rendering/composeLogParser';
import { useDeployFeedbackEnabled } from '../hooks/use-deploy-feedback-enabled';
import { readDeployFeedbackStyle } from '../hooks/use-deploy-feedback-style';
import { toast } from '../components/ui/toast-store';
import { fetchActiveServiceRecovery, fetchStackRecoveries, requestServiceRestore, type StackRecoveryEntry } from '../lib/serviceUpdate';
import { openEndpointRefusalInEditor } from '../lib/endpointRefusalHandoff';

export type ActionVerb = 'deploy' | 'update' | 'down' | 'restart' | 'stop' | 'install' | 'scan' | 'pull';

// eslint-disable-next-line react-refresh/only-export-components
export const VERB_LABELS: Record<ActionVerb, { present: string; past: string }> = {
  deploy:  { present: 'Deploying',  past: 'Deployed'  },
  update:  { present: 'Updating',   past: 'Updated'   },
  down:    { present: 'Taking down', past: 'Took down'   },
  restart: { present: 'Restarting', past: 'Restarted' },
  stop:    { present: 'Stopping',   past: 'Stopped'   },
  install: { present: 'Installing', past: 'Installed' },
  scan:    { present: 'Scanning',   past: 'Scanned'   },
  // Acquiring registry images: nothing about the running workload changes, so
  // this verb never reaches the health gate. No `startGatePolling` call below
  // passes 'pull': the two that forward a user action are guarded on 'update' or
  // 'deploy', and the service-restore path hardcodes 'update'.
  pull:    { present: 'Pulling images', past: 'Pulled images' },
};

export interface DeployPanelState {
  isOpen: boolean;
  stackName: string;
  /**
   * Node the operation runs on (null = local), captured at runWithLog start.
   * The inline banner filters on it so an operation never bleeds onto a
   * same-named stack after an active-node switch.
   */
  nodeId: number | null;
  action: ActionVerb;
  status: 'preparing' | 'streaming' | 'succeeded' | 'failed';
  errorMessage?: string;
  /**
   * True once the progress socket has failed to connect or dropped. The deploy
   * is owned by its HTTP request, so it still runs to completion; this only
   * tells the UI that live output is no longer arriving.
   */
  progressUnavailable: boolean;
  /**
   * Per-deploy correlation id sent to the backend on both the `connectTerminal`
   * WebSocket message and the deploy POST header, so concurrent deploys never
   * cross-stream output. Empty until the first runWithLog call.
   */
  deploySessionId: string;
  /**
   * Monotonic id incremented on every runWithLog call. Lets external
   * consumers (e.g. the sidebar footer elapsed-time tracker) detect a new
   * deploy of the same stack+action even when isOpen stays true across the
   * transition.
   */
  sessionId: number;
}

interface RunResult {
  ok: boolean;
  errorMessage?: string;
  /**
   * Health gate run id from the success response, when the backend started a
   * post-update observation. Its presence is the feature signal: an older
   * node never returns one, so no gate UI appears.
   */
  healthGateId?: string | null;
  /** Service-scoped recovery snapshot id, when one was captured. */
  recoveryId?: string | null;
}

/** Post-update health gate state for the current deploy session. */
export interface HealthGateUiState {
  stackName: string;
  /** Node the gate runs on (null = local), captured from the operation. Polled
   *  on this node and matched against the active node before its failure routes
   *  into recovery, so a same-named stack on another node never inherits it. */
  nodeId: number | null;
  gateId: string;
  trigger: 'update' | 'deploy';
  status: 'observing' | 'passed' | 'failed' | 'unknown';
  reason: string | null;
  windowSeconds: number | null;
  startedAt: number | null;
  /** 'service' for a service-scoped update/restore gate; 'stack' otherwise. Absent on older gates. */
  targetScope?: 'stack' | 'service';
  /** Set only for a service-scoped gate; null/absent for a full-stack gate. */
  serviceName?: string | null;
  /** Which side of a service-scoped gate failed; null/absent for full-stack gates and non-failures. */
  failureSource?: 'primary' | 'collateral' | null;
  /** Recovery snapshot to offer restore after a failed service gate. */
  recoveryId?: string | null;
}

const GATE_POLL_INTERVAL_MS = 4_000;

/**
 * How long a stack watch keeps retrying after its first failed read before it
 * gives up. Sized to outlast the API rate limiter's one-minute window, so one
 * burst of 429s (or a 5xx, a proxy blip, or a node predating this route) cannot
 * cancel every pending Restore offer. A node that will never answer still stops
 * being polled, one budget later rather than four polls in.
 */
const SIBLING_POLL_GIVE_UP_MS = 70_000;

/**
 * Services whose recovery is still observing, for one (node, stack) pair.
 *
 * A watch is owned by its stack, not by the deploy session that discovered it:
 * a new update, a panel close, or a Restore click must not cancel the Restore
 * offer a sibling's health gate is still going to earn. It ends on its own once
 * every watched service reaches a terminal state, expires, or disappears.
 */
interface SiblingWatch {
  stackName: string;
  nodeId: number | null;
  services: Set<string>;
  interval: ReturnType<typeof setInterval> | null;
  /**
   * When the current run of failed reads started, or null while reads succeed.
   * Only a successful read clears it, so a hand-off cannot keep a watch alive
   * that never manages to read the route.
   */
  failingSince: number | null;
  /** Single-flight guard: a slow remote node must not get overlapping polls. */
  inFlight: boolean;
}

const watchKey = (nodeId: number | null, stackName: string): string => `${nodeId ?? 'local'}:${stackName}`;

/**
 * Stack-scoped actions that end or replace the stack's running containers. After
 * one of these succeeds, a health gate still observing on the stack can no
 * longer say anything true about the runtime, and the service snapshots it was
 * watching are no longer a rollback target, so the stack's watches end with it.
 * A scan observes without changing anything and is deliberately absent.
 */
const STACK_RUNTIME_ENDING_ACTIONS: ReadonlySet<ActionVerb> =
  new Set<ActionVerb>(['deploy', 'update', 'install', 'down', 'stop', 'restart']);

/** Parameters identifying the operation a runWithLog call drives. */
export interface RunWithLogParams {
  stackName: string;
  action: ActionVerb;
  /** Node the operation runs on (null = local), for node-scoped surfaces. */
  nodeId: number | null;
  /** When set, this is a service-scoped update/restore; gate polling uses targetScope=service. */
  serviceName?: string;
}

interface DeployFeedbackContextValue {
  runWithLog: (
    params: RunWithLogParams,
    run: (deployStarted: Promise<void>, deploySessionId: string) => Promise<RunResult>
  ) => Promise<RunResult>;
  panelState: DeployPanelState;
  /**
   * Whether the modal surface is hidden for the current session. In Modal style
   * a session starts visible; in Inline style it starts hidden (the banner is
   * the surface) and the banner's "View output" sets this false to summon the
   * modal. Lifted here so the in-page banner and the portal share one source.
   */
  minimized: boolean;
  setMinimized: (next: boolean) => void;
  /**
   * Whether the in-page banner is currently showing this session (Inline style,
   * on the operation's own stack detail). The portal reads it to decide whether
   * the minimized pill is needed as the fallback surface: in Inline style the
   * pill shows only when the banner is not covering the session (App Store,
   * after navigating away, or a failed op the banner steps aside for), so the
   * two never overlap. The banner owns this flag.
   */
  bannerActive: boolean;
  setBannerActive: (next: boolean) => void;
  /** Gate state for the current session, or null when no gate was started. */
  healthGate: HealthGateUiState | null;
  logRows: ParsedLogRow[];
  /**
   * Epoch ms of the most recent activity for the current session: stamped when
   * the deploy starts, again when the stream connects, and on every output
   * chunk. The modal compares it against now to warn that an in-flight
   * operation has gone quiet (a possible stall), covering the no-first-line
   * case because it is seeded at start rather than at first output.
   */
  lastOutputAt: number;
  onTerminalReady: () => void;
  onTerminalError: () => void;
  onMessage: (text: string) => void;
  onPanelClose: () => void;
}

const DEFAULT_PANEL_STATE: DeployPanelState = {
  isOpen: false,
  stackName: '',
  nodeId: null,
  action: 'deploy',
  status: 'preparing',
  progressUnavailable: false,
  deploySessionId: '',
  sessionId: 0,
};

/**
 * Upper bound on the parsed rows kept in memory for one deploy. A verbose deploy
 * (many services, many image layers) can emit thousands of lines; past this cap
 * the oldest rows are dropped and a single sentinel row marks the truncation, so
 * state and the rendered DOM stay bounded. The xterm raw view keeps its own
 * 10k-line scrollback independently.
 */
const MAX_LOG_ROWS = 5000;
const TRUNCATION_ROW_ID = 'row-truncated';
/**
 * Bounded batching interval for incoming progress log chunks. Uses a timer
 * rather than requestAnimationFrame so background tabs still flush logs.
 */
const LOG_FLUSH_INTERVAL_MS = 50;

/**
 * Last-resort fallback: if the progress socket neither opens nor errors within
 * this window, release the deploy anyway so a silently stalled connection never
 * blocks the deploy itself. Connect failures normally resolve far sooner via
 * onTerminalError.
 */
const PROGRESS_CONNECT_TIMEOUT_MS = 8000;

const DeployFeedbackContext = createContext<DeployFeedbackContextValue | undefined>(undefined);

export function DeployFeedbackProvider({ children }: { children: React.ReactNode }): React.ReactElement {
  const [panelState, setPanelState] = useState<DeployPanelState>(DEFAULT_PANEL_STATE);
  const [healthGate, setHealthGate] = useState<HealthGateUiState | null>(null);
  const [logRows, setLogRows] = useState<ParsedLogRow[]>([]);
  const [lastOutputAt, setLastOutputAt] = useState<number>(0);

  // Poll timer for the current session's health gate; cleared when a watch
  // ends or a newer session starts. Closing the panel no longer stops a
  // service-scoped watch: recovery must stay discoverable after dismiss.
  const gatePollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const healthGateRef = useRef<HealthGateUiState | null>(null);
  const panelOpenRef = useRef(false);
  /** True when gate polling runs without the Deploy Progress panel (disabled setting or after dismiss). */
  const silentGateRef = useRef(false);
  const offerRestoreToastRef = useRef<(gate: HealthGateUiState) => void>(() => {});

  /** Recovery IDs that already had a Restore toast (cleared on session reset / panel abandon). */
  const watchedRecoveriesRef = useRef<Set<string>>(new Set());
  /** Live sibling watches, keyed by `${nodeId ?? 'local'}:${stackName}`. */
  const siblingWatchesRef = useRef<Map<string, SiblingWatch>>(new Map());

  useEffect(() => {
    healthGateRef.current = healthGate;
  }, [healthGate]);
  useEffect(() => {
    panelOpenRef.current = panelState.isOpen;
  }, [panelState.isOpen]);

  const stopGatePolling = useCallback(() => {
    if (gatePollRef.current !== null) {
      clearInterval(gatePollRef.current);
      gatePollRef.current = null;
    }
  }, []);

  /** Build a minimal HealthGateUiState for a failed service recovery toast. */
  const makeGateState = useCallback((
    stackName: string,
    nodeId: number | null,
    recovery: Pick<
      StackRecoveryEntry,
      'serviceName' | 'recoveryId' | 'healthGateId' | 'healthGateReason' | 'healthGateFailureSource'
    >,
  ): HealthGateUiState => ({
    stackName, nodeId,
    gateId: recovery.healthGateId ?? '', trigger: 'update',
    status: 'failed', reason: recovery.healthGateReason,
    windowSeconds: null, startedAt: null,
    targetScope: 'service', serviceName: recovery.serviceName,
    failureSource: recovery.healthGateFailureSource,
    recoveryId: recovery.recoveryId,
  }), []);

  /** Drops one watch and its interval (it emptied out, or its reads kept failing). */
  const stopSiblingWatch = useCallback((key: string) => {
    const watch = siblingWatchesRef.current.get(key);
    if (watch?.interval) clearInterval(watch.interval);
    siblingWatchesRef.current.delete(key);
  }, []);

  /** Drops one service from its stack's watch (its own gate now covers it). */
  const unwatchSibling = useCallback((stackName: string, nodeId: number | null, serviceName: string) => {
    const key = watchKey(nodeId, stackName);
    const watch = siblingWatchesRef.current.get(key);
    if (!watch) return;
    watch.services.delete(serviceName);
    if (watch.services.size === 0) stopSiblingWatch(key);
  }, [stopSiblingWatch]);

  /**
   * One poll of a stack's watch. A failed read is not "every sibling vanished":
   * the watch is kept and retried, so a rate limit, a 5xx, a proxy blip, or a
   * node predating the route cannot silently cancel a Restore offer the operator
   * is waiting for. Services that vanish, expire, or leave 'observing' are
   * dropped; one that reached 'failed' earns its Restore toast.
   */
  const pollSiblingWatch = useCallback((key: string) => {
    void (async () => {
      const watch = siblingWatchesRef.current.get(key);
      if (!watch || watch.inFlight) return;
      const { stackName, nodeId } = watch;
      watch.inFlight = true;
      try {
        const result = await fetchStackRecoveries({ nodeId, stackName });
        // This exact watch may be gone: a stack-scoped run that replaced the
        // images, a provider unmount, or a re-create of the same key. A response
        // for a watch that no longer exists must not offer anything.
        if (siblingWatchesRef.current.get(key) !== watch) return;
        if (!result.ok) {
          watch.failingSince ??= Date.now();
          console.warn('[DeployFeedback] sibling recovery poll failed:', result.error);
          if (Date.now() - watch.failingSince >= SIBLING_POLL_GIVE_UP_MS) stopSiblingWatch(key);
          return;
        }
        watch.failingSince = null;
        for (const serviceName of [...watch.services]) {
          const found = result.recoveries.find(r => r.serviceName === serviceName);
          if (!found || found.expiresAt <= Date.now() || found.healthGateStatus !== 'observing') {
            unwatchSibling(stackName, nodeId, serviceName);
            if (found?.healthGateStatus === 'failed') {
              offerRestoreToastRef.current(makeGateState(stackName, nodeId, found));
            }
          }
        }
        if (watch.services.size === 0) stopSiblingWatch(key);
      } finally {
        watch.inFlight = false;
      }
    })();
  }, [makeGateState, stopSiblingWatch, unwatchSibling]);

  /** Adds one service to its stack's watch, starting the poll if it is idle. */
  const watchSibling = useCallback((stackName: string, nodeId: number | null, serviceName: string) => {
    const key = watchKey(nodeId, stackName);
    let watch = siblingWatchesRef.current.get(key);
    if (!watch) {
      watch = { stackName, nodeId, services: new Set(), interval: null, failingSince: null, inFlight: false };
      siblingWatchesRef.current.set(key, watch);
    }
    watch.services.add(serviceName);
    if (watch.interval === null) {
      watch.interval = setInterval(() => pollSiblingWatch(key), GATE_POLL_INTERVAL_MS);
    }
  }, [pollSiblingWatch]);

  /**
   * Backs the outgoing primary service gate with a stack watch. Called from
   * every path that takes the single primary gate slot away from a gate that is
   * still observing (a new session, a Restore click): that gate can still fail,
   * and once nothing polls it the only way back is the snapshot it captured.
   */
  const watchPrimaryGate = useCallback(() => {
    const gate = healthGateRef.current;
    if (gate?.targetScope === 'service' && gate.serviceName && gate.status === 'observing') {
      watchSibling(gate.stackName, gate.nodeId, gate.serviceName);
    }
  }, [watchSibling]);

  // Pending progress chunks queued between timer flushes so bursts coalesce
  // into a single React state update.
  const pendingLogChunksRef = useRef<string[]>([]);
  const pendingLastOutputAtRef = useRef<number | null>(null);
  const logFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const discardPendingLogs = useCallback(() => {
    if (logFlushTimerRef.current !== null) {
      clearTimeout(logFlushTimerRef.current);
      logFlushTimerRef.current = null;
    }
    pendingLogChunksRef.current = [];
    pendingLastOutputAtRef.current = null;
  }, []);

  // The provider is app-root today, but do not let intervals or flush timers outlive unmount.
  useEffect(() => () => {
    stopGatePolling();
    discardPendingLogs();
    for (const key of [...siblingWatchesRef.current.keys()]) stopSiblingWatch(key);
  }, [stopGatePolling, discardPendingLogs, stopSiblingWatch]);

  // Idempotent resolver for the current session's deployStarted gate. Set at the
  // start of each runWithLog call; called by onTerminalReady (stream connected),
  // onTerminalError (stream failed/dropped), or the connect-timeout fallback.
  // Not state: changing it must not trigger a re-render.
  const settleStartRef = useRef<(() => void) | null>(null);

  // Whether the progress stream has connected for the current session. Lets
  // onTerminalError distinguish a connect failure (release the deploy gate) from
  // a mid-stream drop (gate already released; just mark output unavailable).
  const streamReadyRef = useRef(false);

  // Tracks whether a session is still active so a cancelled session
  // cannot mutate state for the new session that replaced it.
  const sessionIdRef = useRef(0);

  // Monotonically increasing counter for unique log row IDs.
  // Never reset between deploys so React keys remain globally unique.
  const idCounterRef = useRef(0);

  const [isEnabled] = useDeployFeedbackEnabled();

  // Whether the modal surface is hidden for the current session. Set per style
  // at session start (see runWithLog); the banner toggles it via setMinimized.
  const [minimized, setMinimized] = useState(false);

  // Whether the in-page banner is currently the visible surface (Inline style,
  // on the operation's stack detail). Owned by the banner; the portal reads it
  // to gate the fallback pill so the two never overlap.
  const [bannerActive, setBannerActive] = useState(false);

  const onTerminalReady = useCallback(() => {
    streamReadyRef.current = true;
    setLastOutputAt(Date.now());
    setPanelState((prev) => (prev.status === 'preparing' ? { ...prev, status: 'streaming' } : prev));
    // Give the connectTerminal handshake a beat to register on the backend
    // before the deploy POST fires, so the first lines are not missed.
    setTimeout(() => settleStartRef.current?.(), 50);
  }, []);

  const onTerminalError = useCallback(() => {
    // The progress socket failed to connect or dropped mid-stream. The deploy is
    // owned by its HTTP request, not this socket, so flag that live output is
    // gone and, if the stream never connected, release the gate so the deploy
    // still fires.
    setPanelState((prev) => (prev.isOpen ? { ...prev, progressUnavailable: true } : prev));
    if (!streamReadyRef.current) settleStartRef.current?.();
  }, []);

  const flushPendingLogs = useCallback(() => {
    if (logFlushTimerRef.current !== null) {
      clearTimeout(logFlushTimerRef.current);
      logFlushTimerRef.current = null;
    }
    const chunks = pendingLogChunksRef.current;
    const lastAt = pendingLastOutputAtRef.current;
    if (chunks.length === 0 && lastAt === null) return;
    pendingLogChunksRef.current = [];
    pendingLastOutputAtRef.current = null;

    const batchedRows: ParsedLogRow[] = [];
    for (const chunk of chunks) {
      const parsed = parseLogChunk(chunk, idCounterRef.current);
      idCounterRef.current += parsed.length;
      for (const row of parsed) {
        batchedRows.push(row);
      }
    }

    if (lastAt !== null) {
      setLastOutputAt(lastAt);
    }
    if (batchedRows.length === 0) return;

    setLogRows((prev) => {
      const existing = prev.length > 0 && prev[0].id === TRUNCATION_ROW_ID
        ? prev.slice(1)
        : prev;
      const totalLength = existing.length + batchedRows.length;
      if (totalLength <= MAX_LOG_ROWS) {
        return existing.length === 0 ? batchedRows : [...existing, ...batchedRows];
      }
      const kept = batchedRows.length >= MAX_LOG_ROWS
        ? batchedRows.slice(batchedRows.length - MAX_LOG_ROWS)
        : [...existing.slice(totalLength - MAX_LOG_ROWS), ...batchedRows];
      return [
        {
          id: TRUNCATION_ROW_ID,
          timestamp: kept[0].timestamp,
          stage: 'LOG',
          level: 'info',
          message: `... earlier output truncated (showing last ${MAX_LOG_ROWS} lines) ...`,
          raw: '',
        },
        ...kept,
      ];
    });
  }, []);

  const onMessage = useCallback((text: string) => {
    pendingLogChunksRef.current.push(text);
    pendingLastOutputAtRef.current = Date.now();
    if (logFlushTimerRef.current === null) {
      logFlushTimerRef.current = setTimeout(flushPendingLogs, LOG_FLUSH_INTERVAL_MS);
    }
  }, [flushPendingLogs]);

  const onPanelClose = useCallback(() => {
    const gate = healthGateRef.current;
    const keepServiceWatch = !!gate
      && gate.targetScope === 'service'
      && (gate.status === 'observing' || gate.status === 'failed');

    settleStartRef.current = null;
    streamReadyRef.current = false;
    discardPendingLogs();
    setPanelState(DEFAULT_PANEL_STATE);
    setMinimized(false);
    setBannerActive(false);
    setLogRows([]);

    if (keepServiceWatch) {
      // Keep polling (or a failed gate with recovery) so Restore stays reachable.
      silentGateRef.current = true;
      if (gate.status === 'failed') {
        offerRestoreToastRef.current(gate);
      }
      return;
    }

    sessionIdRef.current += 1;
    silentGateRef.current = false;
    watchedRecoveriesRef.current.clear();
    stopGatePolling();
    setHealthGate(null);
  }, [stopGatePolling, discardPendingLogs]);

  // Poll the by-id gate endpoint until a terminal status. The id-scoped read
  // means a superseded gate still resolves to its terminal unknown state
  // instead of this session showing a newer run's result. Mirrors the backend
  // gate's own degradation: repeated failures (or an absurdly long poll)
  // resolve to an honest client-side unknown rather than observing forever.
  const startGatePolling = useCallback((
    stackName: string,
    nodeId: number | null,
    gateId: string,
    trigger: 'update' | 'deploy',
    mySession: number,
    options?: { serviceName?: string; recoveryId?: string | null; silent?: boolean },
  ) => {
    stopGatePolling();
    silentGateRef.current = options?.silent === true;
    const targetScope = options?.serviceName ? 'service' : 'stack';
    setHealthGate({
      stackName, nodeId, gateId, trigger, status: 'observing', reason: null, windowSeconds: null, startedAt: null,
      targetScope,
      serviceName: options?.serviceName ?? null,
      failureSource: null,
      recoveryId: options?.recoveryId ?? null,
    });
    let strikes = 0;
    // Single-flight: skip a tick while one request is outstanding so two
    // overlapping responses cannot land out of order.
    let inFlight = false;
    // Latched once a terminal verdict is applied, so a slow earlier response
    // returning 'observing' can never roll the UI back from passed/failed.
    let settled = false;
    const pollStartedAt = Date.now();
    const giveUp = (reason: string) => {
      settled = true;
      stopGatePolling();
      setHealthGate(prev => (prev && prev.gateId === gateId ? { ...prev, status: 'unknown', reason } : prev));
      // An unresolved service gate may still have a live recovery row, and the
      // stack watch is what keeps that row's Restore offer reachable. It drops
      // the service on its first poll if the row is gone, expired, or terminal.
      if (targetScope === 'service' && options?.serviceName) {
        watchSibling(stackName, nodeId, options.serviceName);
      }
    };
    const tick = async () => {
      if (sessionIdRef.current !== mySession) {
        // Something else took the slot. Whatever took it hands this gate to its
        // stack watch on the way out (a new session, or a Restore click), so
        // there is nothing to rescue here.
        stopGatePolling();
        return;
      }
      if (inFlight || settled) return;
      // Backstop far beyond the largest configurable window (600s).
      if (Date.now() - pollStartedAt > 660_000) {
        giveUp('the observation did not report a result in time');
        return;
      }
      inFlight = true;
      try {
        const res = await apiFetch(`/stacks/${stackName}/health-gate?gateId=${encodeURIComponent(gateId)}`, { nodeId });
        const report = res.ok
          ? await res.json() as {
              id: string | null;
              status: 'observing' | 'passed' | 'failed' | 'unknown' | 'never-run';
              reason: string | null;
              windowSeconds: number | null;
              startedAt: number | null;
              targetScope?: 'stack' | 'service';
              serviceName?: string | null;
              failureSource?: 'primary' | 'collateral' | null;
            }
          : null;
        if (sessionIdRef.current !== mySession || settled) return;
        // A non-ok response or a missing run (node switched, stack removed, or
        // an older node answering) is a strike, not a retry-forever condition.
        if (!report || report.id !== gateId || report.status === 'never-run') {
          strikes += 1;
          if (!res.ok) console.warn('[DeployFeedback] health gate poll returned', res.status);
          if (strikes >= 4) giveUp('the gate result could not be retrieved');
          return;
        }
        strikes = 0;
        const status: HealthGateUiState['status'] =
          report.status === 'observing' || report.status === 'passed'
          || report.status === 'failed' || report.status === 'unknown'
            ? report.status
            : 'unknown';
        const nextGate: HealthGateUiState = {
          stackName, nodeId, gateId, trigger,
          status,
          reason: report.reason,
          windowSeconds: report.windowSeconds, startedAt: report.startedAt,
          targetScope: report.targetScope ?? targetScope,
          serviceName: report.serviceName ?? options?.serviceName ?? null,
          failureSource: report.failureSource ?? null,
          recoveryId: healthGateRef.current?.recoveryId ?? options?.recoveryId ?? null,
        };
        setHealthGate(nextGate);
        if (status !== 'observing') {
          settled = true;
          stopGatePolling();
          if (
            status === 'failed'
            && nextGate.targetScope === 'service'
            && nextGate.serviceName
            && (silentGateRef.current || !panelOpenRef.current)
          ) {
            offerRestoreToastRef.current(nextGate);
          }
        }
      } catch (e) {
        strikes += 1;
        console.warn('[DeployFeedback] health gate poll failed:', e);
        if (sessionIdRef.current === mySession && strikes >= 4) giveUp('the gate result could not be retrieved');
      } finally {
        inFlight = false;
      }
    };
    void tick();
    gatePollRef.current = setInterval(() => { void tick(); }, GATE_POLL_INTERVAL_MS);
  }, [stopGatePolling, watchSibling]);

  // Restore onClick factory for the toast action.
  const handleRestoreClick = useCallback((gate: HealthGateUiState) => () => {
    void (async () => {
      let recoveryId = gate.recoveryId ?? null;
      if (!recoveryId) {
        const lookup = await fetchActiveServiceRecovery({
          nodeId: gate.nodeId,
          stackName: gate.stackName,
          serviceName: gate.serviceName!,
        });
        if (!lookup.ok) {
          toast.error(lookup.error);
          return;
        }
        recoveryId = lookup.recovery?.id ?? null;
      }
      if (!recoveryId) {
        toast.error(`No recovery snapshot is available for "${gate.serviceName}".`);
        return;
      }
      // A restore takes over the single primary gate slot, so back the run's
      // still-observing service gate with a stack watch first. Restoring one
      // service's recovery must not be what cancels another service's Restore
      // offer: its gate can still fail, and then the snapshot is the way out.
      watchPrimaryGate();
      const loadingId = toast.loading(`Restoring "${gate.serviceName}"...`);
      try {
        const result = await requestServiceRestore({
          nodeId: gate.nodeId,
          stackName: gate.stackName,
          serviceName: gate.serviceName!,
          recoveryId,
        });
        toast.dismiss(loadingId);
        if (!result.ok) {
          if (result.endpointRefusal) {
            const refusal = result.endpointRefusal;
            toast.error(result.error, {
              action: {
                label: 'Open stack editor',
                onClick: () => { openEndpointRefusalInEditor(gate.nodeId, gate.stackName, refusal); },
              },
            });
          } else {
            toast.error(result.error);
          }
          return;
        }
        if (result.healthGateId && result.observing) {
          toast.info(`Service "${gate.serviceName}" restored. Verifying health...`);
          sessionIdRef.current += 1;
          startGatePolling(
            gate.stackName,
            gate.nodeId,
            result.healthGateId,
            'update',
            sessionIdRef.current,
            { serviceName: gate.serviceName!, recoveryId: result.recoveryId, silent: true },
          );
        } else {
          toast.success(`Service "${gate.serviceName}" restored successfully`);
          // Only clear the record for the gate this restore came from. Another
          // service's terminal banner belongs to its own run and must survive.
          setHealthGate(prev => (prev && prev.gateId === gate.gateId ? null : prev));
        }
      } catch (error) {
        toast.dismiss(loadingId);
        toast.error(error instanceof Error ? error.message : `Failed to restore "${gate.serviceName}"`);
      }
    })();
  }, [startGatePolling, watchPrimaryGate]);

  // Toast factory for a failed service gate. Assigned in an effect, not during
  // render, so the ref is never written as a side effect of rendering.
  useEffect(() => {
    offerRestoreToastRef.current = (gate: HealthGateUiState) => {
      const serviceName = gate.serviceName;
      if (!serviceName) return;
      // Every path that offers a Restore funnels through here, so this is the
      // one place that decides a snapshot has already been offered. The set is
      // cleared per session, which is what lets a later session re-offer a
      // still-failed recovery while keeping one offer per snapshot in between.
      if (gate.recoveryId) {
        if (watchedRecoveriesRef.current.has(gate.recoveryId)) return;
        watchedRecoveriesRef.current.add(gate.recoveryId);
      }

      const errorMessage = `Health gate failed for service "${serviceName}"${gate.reason ? `: ${gate.reason}` : ''}.`;
      toast.error(errorMessage, { duration: 120_000, action: { label: 'Restore', onClick: handleRestoreClick(gate) } });
    };
  }, [handleRestoreClick]);

  /**
   * Re-surfaces the stack's other recoveries after a service-scoped run: an
   * already-failed sibling gets its Restore toast, a still-observing one joins
   * that stack's watch. Deliberately independent of this run's own result, so a
   * failed or gate-less update cannot leave an earlier service unwatched.
   */
  const surfaceSiblingRecoveries = useCallback(
    async (stackName: string, nodeId: number | null, currentServiceName: string | undefined) => {
      // Bail out if a newer session started while the fetch was in flight: a
      // response from the replaced session would arm offers from a stale view.
      const session = sessionIdRef.current;
      const result = await fetchStackRecoveries({ nodeId, stackName });
      if (sessionIdRef.current !== session) return;
      if (!result.ok) {
        console.warn('[DeployFeedback] sibling recovery lookup failed:', result.error);
        return;
      }
      // This read answered, so the stack's watch is not on a failing run.
      const watch = siblingWatchesRef.current.get(watchKey(nodeId, stackName));
      if (watch) watch.failingSince = null;
      for (const recovery of result.recoveries) {
        if (recovery.serviceName === currentServiceName) continue;
        if (recovery.healthGateStatus === 'observing') {
          watchSibling(stackName, nodeId, recovery.serviceName);
        } else if (recovery.healthGateStatus === 'failed') {
          offerRestoreToastRef.current(makeGateState(stackName, nodeId, recovery));
        }
      }
    },
    [watchSibling, makeGateState]
  );

  /**
   * Stops the stack's watches after a stack-scoped run that ended or replaced
   * its running containers. The server settles the same operation on its side
   * (the gates end and the recovery rows retire), so this is polling hygiene
   * rather than correctness: it stops this tab reading a stack it is no longer
   * watching, instead of waiting for those reads to come back changed. A run
   * that changed nothing (it failed) leaves the watches running.
   */
  const abandonStackWatches = useCallback((params: RunWithLogParams, result: { ok: boolean }) => {
    if (!result.ok) return;
    if (!STACK_RUNTIME_ENDING_ACTIONS.has(params.action)) return;
    stopSiblingWatch(watchKey(params.nodeId, params.stackName));
  }, [stopSiblingWatch]);

  const runWithLog = useCallback(
    async (
      params: RunWithLogParams,
      run: (deployStarted: Promise<void>, deploySessionId: string) => Promise<RunResult>
    ): Promise<RunResult> => {
      // Unique, unguessable per-deploy id correlating the progress socket with
      // the deploy POST so concurrent deploys cannot read each other's output.
      // Uses crypto.getRandomValues (the one Crypto member available in insecure
      // contexts, so it works over LAN HTTP, unlike crypto.randomUUID). When the
      // feature is disabled the id is never registered on the backend, so output
      // simply streams nowhere.
      const idBytes = new Uint8Array(16);
      crypto.getRandomValues(idBytes);
      const deploySessionId = Array.from(idBytes, (b) => b.toString(16).padStart(2, '0')).join('');

      if (!isEnabled) {
        const result = await run(Promise.resolve(), deploySessionId);
        // Service-scoped updates still need gate polling and Restore discovery
        // when Deploy Progress is off; open no panel, watch silently.
        if (
          result.ok
          && result.healthGateId
          && params.serviceName
          && (params.action === 'update' || params.action === 'deploy')
        ) {
          // This gate takes the single primary slot, so the one it replaces is
          // handed to its stack watch first.
          watchPrimaryGate();
          sessionIdRef.current += 1;
          watchedRecoveriesRef.current.clear();
          startGatePolling(
            params.stackName,
            params.nodeId,
            result.healthGateId,
            params.action === 'deploy' ? 'deploy' : 'update',
            sessionIdRef.current,
            { serviceName: params.serviceName, recoveryId: result.recoveryId, silent: true },
          );
          unwatchSibling(params.stackName, params.nodeId, params.serviceName);
        }
        // Runs whatever this update did, so an earlier service still observing
        // keeps its Restore offer: see the enabled branch for why a stack-scoped
        // run is excluded.
        if (params.serviceName) {
          void surfaceSiblingRecoveries(params.stackName, params.nodeId, params.serviceName);
        } else {
          abandonStackWatches(params, result);
        }
        return result;
      }

      // Read the persisted style synchronously so this deploy uses the style in
      // effect when it starts. The surfaces read the style reactively as they
      // render, so flipping the Modal/Inline setting during an in-flight
      // operation is unsupported: it would hand the single progress socket
      // between the modal and the portal mid-stream and lose the gap. Change
      // the style between operations.
      const inlineStyle = readDeployFeedbackStyle() === 'inline';

      // Cancel any existing session before starting a new one. Only the primary
      // gate slot is torn down: sibling watches belong to their stack, so an
      // overlapping run cannot cancel another service's pending Restore offer.
      sessionIdRef.current += 1;
      const mySession = sessionIdRef.current;
      streamReadyRef.current = false;
      watchPrimaryGate();
      stopGatePolling();
      watchedRecoveriesRef.current.clear();
      setHealthGate(null);
      // Inline style starts with the modal hidden (the banner is the surface);
      // modal style starts visible.
      setMinimized(inlineStyle);

      // idCounterRef is intentionally not reset; keys must remain globally unique across sessions.
      discardPendingLogs();
      setLogRows([]);
      setLastOutputAt(Date.now());

      setPanelState({
        isOpen: true,
        stackName: params.stackName,
        nodeId: params.nodeId,
        action: params.action,
        status: 'preparing',
        progressUnavailable: false,
        deploySessionId,
        sessionId: mySession,
      });

      // Gate the deploy on the progress stream connecting (the modal owns it in
      // Modal style, the portal's hidden stream in Inline style), so the first
      // output lines are not missed. The timer is the last-resort release if it
      // neither connects nor errors.
      const deployStarted = new Promise<void>((resolve) => {
        let done = false;
        const settle = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        // settle only runs asynchronously (timer fire or onTerminalReady/Error),
        // by which point `timer` is assigned, so the forward reference is safe.
        const timer = setTimeout(() => {
          // The stream neither connected nor errored within the window. Mark live
          // output unavailable (so the surface stops showing "Connecting...") and
          // release the deploy so a silent stall never blocks it.
          setPanelState((prev) => (prev.isOpen ? { ...prev, progressUnavailable: true } : prev));
          settle();
        }, PROGRESS_CONNECT_TIMEOUT_MS);
        settleStartRef.current = settle;
      });

      let result: RunResult;
      try {
        result = await run(deployStarted, deploySessionId);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'An unexpected error occurred';
        result = { ok: false, errorMessage: message };
      }

      if (sessionIdRef.current === mySession) {
        flushPendingLogs();
        setPanelState((prev) => ({
          ...prev,
          status: result.ok ? 'succeeded' : 'failed',
          errorMessage: result.ok ? undefined : result.errorMessage,
        }));
        if (result.ok && result.healthGateId && (params.action === 'update' || params.action === 'deploy')) {
          startGatePolling(params.stackName, params.nodeId, result.healthGateId, params.action, mySession, {
            serviceName: params.serviceName,
            recoveryId: result.recoveryId,
          });
          if (params.serviceName) {
            // This run's own gate now covers its service, so the stack watch
            // for it is redundant polling of the same row.
            unwatchSibling(params.stackName, params.nodeId, params.serviceName);
          }
        }
        // Re-surface the stack's other recoveries whatever this run did, so a
        // failed or gate-less update leaves no earlier service unwatched. Only a
        // service-scoped run re-surfaces: a stack-scoped run that ended or
        // replaced the containers stops the stack's watches instead, since it
        // retired both those gates and the snapshots they would roll back to.
        if (params.serviceName) {
          void surfaceSiblingRecoveries(params.stackName, params.nodeId, params.serviceName);
        } else {
          abandonStackWatches(params, result);
        }
      } else if (result.ok && result.healthGateId && params.serviceName) {
        // This run finished with a gate, but a newer session already took the
        // slot, and the newer session's own read is guarded against this one. Hand
        // the gate to its stack watch directly, or an update that was replaced
        // mid-flight (a run on another stack, a panel closed before the gate
        // existed) would leave its service with no way back.
        watchSibling(params.stackName, params.nodeId, params.serviceName);
      }

      return result;
    },
    [isEnabled, startGatePolling, stopGatePolling, surfaceSiblingRecoveries, watchPrimaryGate, watchSibling, unwatchSibling, abandonStackWatches, discardPendingLogs, flushPendingLogs]
  );

  return (
    <DeployFeedbackContext.Provider
      value={{ runWithLog, panelState, minimized, setMinimized, bannerActive, setBannerActive, healthGate, logRows, lastOutputAt, onTerminalReady, onTerminalError, onMessage, onPanelClose }}
    >
      {children}
    </DeployFeedbackContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useDeployFeedback(): DeployFeedbackContextValue {
  const context = useContext(DeployFeedbackContext);
  if (context === undefined) {
    throw new Error('useDeployFeedback must be used within a DeployFeedbackProvider');
  }
  return context;
}
