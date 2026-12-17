import { describe, it, expect, vi, afterEach } from 'vitest';

let mode: 'ok' | 'fail' | 'gated' = 'ok';
let releaseGate: () => void = () => {};
let factoryCalls = 0;

const cleanups: Array<() => void> = [];

async function fresh() {
  vi.resetModules();
  factoryCalls = 0;
  vi.doMock('cron-parser', async () => {
    factoryCalls++;
    if (mode === 'fail') throw new Error('Failed to fetch dynamically imported module');
    if (mode === 'gated') await new Promise<void>((resolve) => { releaseGate = resolve; });
    return await vi.importActual<typeof import('cron-parser')>('cron-parser');
  });
  const rtl = await import('@testing-library/react');
  cleanups.push(rtl.cleanup);
  const { useCronParser } = await import('./useCronParser');
  const scheduling = await import('@/lib/scheduling');
  return { ...rtl, useCronParser, scheduling };
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.doUnmock('cron-parser');
  vi.restoreAllMocks();
  mode = 'ok';
});

describe('useCronParser', () => {
  it('re-renders the consumer with the real parser once it settles', async () => {
    const { renderHook, waitFor, useCronParser, scheduling } = await fresh();
    mode = 'gated';
    const { result } = renderHook(() => useCronParser());
    expect(result.current).toEqual({ ready: false, failed: false });
    expect(scheduling.getCronError('0 0 31 2 *')).toBeNull();
    await waitFor(() => expect(factoryCalls).toBe(1));
    releaseGate();
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(scheduling.getCronError('0 0 31 2 *')).toMatch(/^Invalid cron expression: /);
  });

  it('reports failed when the parser chunk cannot load', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { renderHook, waitFor, useCronParser } = await fresh();
    mode = 'fail';
    const { result } = renderHook(() => useCronParser());
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.ready).toBe(false);
    expect(err).toHaveBeenCalledWith('Failed to load the cron parser:', expect.any(Error));
  });

  it('starts ready when the parser is already loaded', async () => {
    const { renderHook, useCronParser, scheduling } = await fresh();
    await scheduling.loadCronParser();
    const { result } = renderHook(() => useCronParser());
    expect(result.current.ready).toBe(true);
  });

  it('does not render or log after the consumer unmounts before the load settles', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { renderHook, waitFor, useCronParser } = await fresh();
    mode = 'gated';
    let renders = 0;
    const { unmount } = renderHook(() => { renders++; return useCronParser(); });
    await waitFor(() => expect(factoryCalls).toBe(1));
    const before = renders;
    unmount();
    releaseGate();
    await new Promise((r) => setTimeout(r, 20));
    expect(renders).toBe(before);
    expect(err).not.toHaveBeenCalled();
  });

  it('retries on remount after a failure and ends ready', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { renderHook, waitFor, useCronParser } = await fresh();
    mode = 'fail';
    const first = renderHook(() => useCronParser());
    await waitFor(() => expect(first.result.current.failed).toBe(true));
    first.unmount();
    expect(factoryCalls).toBe(1);

    mode = 'ok';
    const second = renderHook(() => useCronParser());
    await waitFor(() => expect(second.result.current.ready).toBe(true));
    expect(factoryCalls).toBe(2);
    expect(second.result.current.failed).toBe(false);
  });

  it('does not show failed while a retry is in flight, and a mounted consumer picks up recovery', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { renderHook, waitFor, act, useCronParser, scheduling } = await fresh();
    mode = 'fail';
    const mounted = renderHook(() => useCronParser());
    await waitFor(() => expect(mounted.result.current.failed).toBe(true));

    mode = 'gated';
    let retry: Promise<unknown> = Promise.resolve();
    act(() => { retry = scheduling.loadCronParser(); });
    expect(mounted.result.current).toEqual({ ready: false, failed: false });
    await waitFor(() => expect(factoryCalls).toBe(2));
    await act(async () => { releaseGate(); await retry; });
    expect(mounted.result.current.ready).toBe(true);
  });
});
