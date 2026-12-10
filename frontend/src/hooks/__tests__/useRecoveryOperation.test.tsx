import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useRecoveryOperation, RECOVERY_OPERATION_POLL_MS } from '../useRecoveryOperation';
import type { RecoveryOperation, RecoveryOperationDetail } from '@/lib/api/recovery';

const getMock = vi.hoisted(() => vi.fn());
const cancelMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/api/recovery', () => ({
  getRecoveryOperation: getMock,
  cancelRecoveryOperation: cancelMock,
}));

let hidden = false;

function setHidden(value: boolean): void {
  hidden = value;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
}

function operation(state: RecoveryOperation['state']): RecoveryOperation {
  return {
    id: 'op-1',
    idempotencyKey: 'key-1',
    kind: 'create_point',
    storageId: 'storage-1',
    pointId: null,
    actor: 'admin',
    transport: 'local',
    state,
    errorClass: null,
    errorDetail: null,
    processEpoch: 'epoch',
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
  };
}

function detail(state: RecoveryOperation['state']): RecoveryOperationDetail {
  return { operation: operation(state), progress: null, result: null };
}

function ok(state: RecoveryOperation['state']) {
  return { ok: true as const, data: detail(state) };
}

async function settle(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  vi.useFakeTimers();
  getMock.mockReset();
  cancelMock.mockReset();
  setHidden(false);
});

afterEach(() => {
  vi.useRealTimers();
  setHidden(false);
});

describe('useRecoveryOperation polling', () => {
  it('polls until the operation reaches a terminal state and then stops', async () => {
    getMock
      .mockResolvedValueOnce(ok('running'))
      .mockResolvedValueOnce(ok('succeeded'));

    const { result } = renderHook(() => useRecoveryOperation('op-1'));
    await settle();

    expect(getMock).toHaveBeenCalledTimes(1);
    expect(result.current.operation?.state).toBe('running');
    expect(result.current.loading).toBe(false);

    await act(async () => { await vi.advanceTimersByTimeAsync(RECOVERY_OPERATION_POLL_MS); });
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(result.current.operation?.state).toBe('succeeded');

    await act(async () => { await vi.advanceTimersByTimeAsync(RECOVERY_OPERATION_POLL_MS * 4); });
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it('aborts the in-flight read on unmount', async () => {
    let signal: AbortSignal | undefined;
    getMock.mockImplementation((_id: string, options: { signal?: AbortSignal }) => {
      signal = options.signal;
      return new Promise(() => {});
    });

    const { unmount } = renderHook(() => useRecoveryOperation('op-1'));
    await settle();

    expect(getMock).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
  });

  it('does not poll while the document is hidden and resumes when it is visible', async () => {
    setHidden(true);
    getMock.mockResolvedValue(ok('running'));

    const { unmount } = renderHook(() => useRecoveryOperation('op-1'));
    await settle();
    expect(getMock).not.toHaveBeenCalled();

    setHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(getMock).toHaveBeenCalledTimes(1);

    setHidden(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(RECOVERY_OPERATION_POLL_MS * 2); });
    expect(getMock).toHaveBeenCalledTimes(1);

    setHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(getMock).toHaveBeenCalledTimes(2);

    unmount();
  });

  it('stops polling after a terminal refusal such as update_required', async () => {
    getMock.mockResolvedValue({
      ok: false as const,
      error: {
        kind: 'update_required' as const,
        status: 409,
        errorClass: 'update_required' as const,
        code: 'UPDATE_REQUIRED',
        reason: 'node_contract_older',
        message: 'The node needs a newer contract.',
      },
    });

    const { result } = renderHook(() => useRecoveryOperation('op-1'));
    await settle();

    expect(result.current.failure?.kind).toBe('update_required');
    await act(async () => { await vi.advanceTimersByTimeAsync(RECOVERY_OPERATION_POLL_MS * 3); });
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  it('retries while the node is still starting', async () => {
    getMock
      .mockResolvedValueOnce({
        ok: false as const,
        error: {
          kind: 'capability_unavailable' as const,
          status: 503,
          errorClass: 'capability_unavailable' as const,
          code: 'CAPABILITY_UNAVAILABLE',
          reason: 'engine_starting',
          message: 'The recovery engine is still starting.',
        },
      })
      .mockResolvedValueOnce(ok('succeeded'));

    const { result } = renderHook(() => useRecoveryOperation('op-1'));
    await settle();
    expect(getMock).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(RECOVERY_OPERATION_POLL_MS); });
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(result.current.operation?.state).toBe('succeeded');
  });

  it('does not start a second read while the first is still in flight', async () => {
    let resolveFirst: ((value: unknown) => void) | undefined;
    getMock.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
    getMock.mockResolvedValue(ok('succeeded'));

    renderHook(() => useRecoveryOperation('op-1'));
    await act(async () => { await Promise.resolve(); });
    expect(getMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(getMock).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(RECOVERY_OPERATION_POLL_MS * 3); });
    expect(getMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst?.(ok('running'));
      await Promise.resolve();
    });
    expect(getMock).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(RECOVERY_OPERATION_POLL_MS); });
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it('clears the pending poll timer on unmount', async () => {
    getMock.mockResolvedValueOnce(ok('running'));
    const clearSpy = vi.spyOn(window, 'clearTimeout');

    const { unmount } = renderHook(() => useRecoveryOperation('op-1'));
    await settle();
    unmount();

    expect(clearSpy).toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(RECOVERY_OPERATION_POLL_MS * 3); });
    expect(getMock).toHaveBeenCalledTimes(1);
    clearSpy.mockRestore();
  });

  it('binds reads to the node that owns the operation', async () => {
    getMock.mockResolvedValue(ok('running'));

    renderHook(() => useRecoveryOperation('op-1', { nodeId: 7 }));
    await settle();

    expect(getMock).toHaveBeenCalledWith('op-1', expect.objectContaining({ nodeId: 7 }));
  });

  it('turns a malformed success answer into a typed failure instead of an unhandled rejection', async () => {
    getMock.mockResolvedValue({ ok: true, data: {} });

    const { result } = renderHook(() => useRecoveryOperation('op-1'));
    await settle();

    expect(result.current.failure?.kind).toBe('malformed');
    expect(result.current.operation).toBeNull();
  });
});

describe('useRecoveryOperation cancel', () => {
  it('sends the cancel request and shows the settled answer', async () => {
    getMock.mockResolvedValue(ok('running'));
    cancelMock.mockResolvedValue({
      ok: true as const,
      data: { operation: operation('cancelled'), operationId: 'op-1' },
    });

    const { result } = renderHook(() => useRecoveryOperation('op-1'));
    await settle();

    await act(async () => {
      const answer = await result.current.cancel();
      expect(answer.ok).toBe(true);
    });

    expect(cancelMock).toHaveBeenCalledWith('op-1', expect.anything());
    expect(result.current.operation?.state).toBe('cancelled');
  });

  it('returns a typed failure when no operation is selected', async () => {
    const { result } = renderHook(() => useRecoveryOperation(null));

    await act(async () => {
      const answer = await result.current.cancel();
      expect(answer.ok).toBe(false);
      if (!answer.ok) expect(answer.error.kind).toBe('recovery');
    });

    expect(cancelMock).not.toHaveBeenCalled();
  });

  it('does not mark a healthy operation failed when the cancel request is refused', async () => {
    getMock.mockResolvedValue(ok('running'));
    cancelMock.mockResolvedValue({
      ok: false as const,
      error: {
        kind: 'recovery' as const,
        status: 409,
        errorClass: 'not_cancellable' as const,
        code: 'NOT_CANCELLABLE',
        reason: null,
        message: 'This operation cannot be cancelled.',
      },
    });

    const { result } = renderHook(() => useRecoveryOperation('op-1'));
    await settle();

    await act(async () => {
      const answer = await result.current.cancel();
      expect(answer.ok).toBe(false);
    });

    expect(result.current.failure).toBeNull();
    expect(result.current.operation?.state).toBe('running');
  });
});
