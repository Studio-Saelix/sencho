import { useCallback, useEffect, useRef, useState } from 'react';
import {
  cancelRecoveryOperation,
  getRecoveryOperation,
  type RecoveryErrorClass,
  type RecoveryFailure,
  type RecoveryOperation,
  type RecoveryOperationAccepted,
  type RecoveryOperationDetail,
  type RecoveryOperationResult,
  type RecoveryOperationState,
  type RecoveryProgress,
  type RecoveryResult,
} from '@/lib/api/recovery';

/** How long the hook waits between progress reads. */
export const RECOVERY_OPERATION_POLL_MS = 2_000;
/** A node that asks for a longer wait is honoured up to this ceiling. */
export const RECOVERY_OPERATION_MAX_POLL_MS = 30_000;
/** How many consecutive transient failures are retried before the hook stops. */
export const RECOVERY_OPERATION_MAX_RETRIES = 10;

const TERMINAL_STATES: ReadonlySet<RecoveryOperationState> = new Set([
  'succeeded',
  'partial',
  'failed',
  'cancelled',
  'completion_unknown',
]);

const RETRYABLE_ERROR_CLASSES: ReadonlySet<RecoveryErrorClass> = new Set([
  'transport_unreachable',
  'node_refused',
  'node_error',
]);

export interface UseRecoveryOperationOptions {
  /** Keep reads and cancel on the node that started the operation; null means the local node. */
  nodeId?: number | null;
}

export interface UseRecoveryOperation {
  operation: RecoveryOperation | null;
  progress: RecoveryProgress | null;
  result: RecoveryOperationResult | null;
  failure: RecoveryFailure | null;
  /** True until the first answer for the current operation arrives. */
  loading: boolean;
  /** Ask the node to stop the operation. The next poll reads the settled state. */
  cancel: () => Promise<RecoveryResult<RecoveryOperationAccepted>>;
}

function missingOperationFailure(): RecoveryFailure {
  return {
    kind: 'recovery',
    status: null,
    errorClass: 'invalid_request',
    code: 'INVALID_REQUEST',
    reason: null,
    message: 'No recovery operation is selected.',
  };
}

function unexpectedFailure(): RecoveryFailure {
  return {
    kind: 'malformed',
    status: null,
    errorClass: null,
    code: null,
    reason: null,
    message: 'The node sent a recovery operation Sencho could not read.',
  };
}

function retryableFailure(failure: RecoveryFailure): boolean {
  if (failure.kind === 'network') return true;
  if (failure.kind === 'capability_unavailable') return failure.reason === 'engine_starting';
  if (failure.kind === 'recovery') {
    if (failure.errorClass !== null) return RETRYABLE_ERROR_CLASSES.has(failure.errorClass);
    // A proxy in front of the node can answer 5xx with HTML instead of a
    // recovery error; that is transient until the node answers again.
    return failure.status !== null && failure.status >= 500;
  }
  return false;
}

function retryDelay(failure: RecoveryFailure, attempt: number): number {
  const backoff = RECOVERY_OPERATION_POLL_MS * (2 ** Math.min(attempt, 4));
  const requested = (failure.retryAfterSeconds ?? 0) * 1_000;
  return Math.min(Math.max(backoff, requested), RECOVERY_OPERATION_MAX_POLL_MS);
}

interface OperationPollState {
  id: string;
  detail: RecoveryOperationDetail | null;
  failure: RecoveryFailure | null;
  loading: boolean;
}

/**
 * Follow one recovery operation while it runs.
 *
 * Reads are spaced by `RECOVERY_OPERATION_POLL_MS`, never overlap, stop on a
 * terminal state, and pause while the tab is hidden. The pending read is
 * aborted and the timer cleared when the operation changes or the hook
 * unmounts.
 */
export function useRecoveryOperation(
  operationId: string | null | undefined,
  options: UseRecoveryOperationOptions = {},
): UseRecoveryOperation {
  const nodeId = options.nodeId;
  const [pollState, setPollState] = useState<OperationPollState | null>(null);
  const mounted = useRef(true);
  const id = operationId ?? null;
  const idRef = useRef(id);
  const current = pollState && pollState.id === id ? pollState : null;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    idRef.current = id;
  }, [id]);

  useEffect(() => {
    const activeId = operationId ?? null;
    let cancelled = false;
    let stopped = false;
    let reading = false;
    let retries = 0;
    let timer: number | null = null;
    let controller: AbortController | null = null;

    if (!activeId) return;

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const schedule = (delay: number) => {
      if (cancelled || stopped || document.hidden) return;
      timer = window.setTimeout(() => {
        timer = null;
        void tick();
      }, delay);
    };

    const tick = async (): Promise<void> => {
      if (cancelled || stopped || reading) return;
      if (document.hidden) return;

      reading = true;
      clearTimer();
      controller?.abort();
      const requestController = new AbortController();
      controller = requestController;

      try {
        const answer = await getRecoveryOperation(activeId, { signal: requestController.signal, nodeId });
        if (cancelled || requestController.signal.aborted) return;

        if (!answer.ok) {
          setPollState((previous) => previous && previous.id === activeId
            ? { ...previous, failure: answer.error, loading: false }
            : { id: activeId, detail: null, failure: answer.error, loading: false });
          if (retryableFailure(answer.error) && retries < RECOVERY_OPERATION_MAX_RETRIES) {
            retries += 1;
            schedule(retryDelay(answer.error, retries - 1));
          } else {
            stopped = true;
          }
          return;
        }

        retries = 0;
        setPollState({ id: activeId, detail: answer.data, failure: null, loading: false });
        if (TERMINAL_STATES.has(answer.data.operation.state)) {
          stopped = true;
          return;
        }
        schedule(RECOVERY_OPERATION_POLL_MS);
      } catch {
        if (!cancelled) {
          setPollState((previous) => previous && previous.id === activeId
            ? { ...previous, failure: unexpectedFailure(), loading: false }
            : { id: activeId, detail: null, failure: unexpectedFailure(), loading: false });
          stopped = true;
        }
      } finally {
        reading = false;
      }
    };

    const onVisibilityChange = () => {
      if (cancelled || stopped || document.hidden || timer !== null || reading) return;
      void tick();
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    void tick();

    return () => {
      cancelled = true;
      stopped = true;
      clearTimer();
      controller?.abort();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [operationId, nodeId]);

  const cancel = useCallback(async (): Promise<RecoveryResult<RecoveryOperationAccepted>> => {
    const activeId = operationId ?? null;
    if (!activeId) return { ok: false, error: missingOperationFailure() };
    const answer = await cancelRecoveryOperation(activeId, { nodeId });
    if (!answer.ok) return answer;
    // The operator may have moved to another operation while this answer was
    // in flight; that operation owns the screen now.
    if (!mounted.current || idRef.current !== activeId) return answer;
    setPollState((previous) => ({
      id: activeId,
      detail: previous && previous.id === activeId && previous.detail
        ? { ...previous.detail, operation: answer.data.operation }
        : { operation: answer.data.operation, progress: null, result: null },
      failure: null,
      loading: false,
    }));
    return answer;
  }, [nodeId, operationId]);

  const detail = current?.detail ?? null;
  return {
    operation: detail?.operation ?? null,
    progress: detail?.progress ?? null,
    result: detail?.result ?? null,
    failure: current?.failure ?? null,
    loading: id ? (current?.loading ?? true) : false,
    cancel,
  };
}
