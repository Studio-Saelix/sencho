import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const loadCronParser = vi.fn();
let status: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';

vi.mock('@/lib/scheduling', () => ({
  loadCronParser: () => loadCronParser(),
  getCronParserStatus: () => status,
}));

import { useCronParser } from './useCronParser';

beforeEach(() => {
  loadCronParser.mockReset();
  status = 'idle';
});

describe('useCronParser', () => {
  it('reports loading, then ready once the parser resolves', async () => {
    loadCronParser.mockImplementation(async () => { status = 'ready'; });
    const { result } = renderHook(() => useCronParser());
    expect(result.current.ready).toBe(false);
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.failed).toBe(false);
  });

  it('reports failed when the parser chunk cannot load', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    loadCronParser.mockImplementation(async () => { status = 'failed'; throw new Error('chunk'); });
    const { result } = renderHook(() => useCronParser());
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.ready).toBe(false);
    err.mockRestore();
  });

  it('starts ready when the parser is already loaded', () => {
    status = 'ready';
    loadCronParser.mockResolvedValue(undefined);
    const { result } = renderHook(() => useCronParser());
    expect(result.current.ready).toBe(true);
  });
});
