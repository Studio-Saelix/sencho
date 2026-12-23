import { useState } from 'react';
import { flushSync } from 'react-dom';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useLogStreamKey } from './useLogStreamKey';

const open = () => renderHook(() => {
  const [reloadKey, setReloadKey] = useState(0);
  const stream = useLogStreamKey({ stackName: 'duo', reloadKey, containerCount: 2, containersStarting: false });
  return { ...stream, setReloadKey };
}).result;

describe('useLogStreamKey', () => {
  it('ignores a late line from the stream it replaced', () => {
    const result = open();
    const lineFromTheOldStream = result.current.markFound;
    act(() => lineFromTheOldStream());
    act(() => result.current.setReloadKey(1));
    expect(result.current).toMatchObject({ streamKey: 1, nodeLooking: true });

    act(() => lineFromTheOldStream());
    expect(result.current.nodeLooking).toBe(true);
    act(() => result.current.markFound());
    expect(result.current).toMatchObject({ streamKey: 1, nodeLooking: false });
  });

  // A click renders before the effects it causes, unlike a log line.
  it('reopens once when the user reloads a stack that has logged several lines', () => {
    const result = open();
    for (let line = 0; line < 3; line += 1) act(() => result.current.markFound());
    act(() => { flushSync(() => result.current.setReloadKey(1)); });
    for (let line = 0; line < 3; line += 1) act(() => result.current.markFound());
    expect(result.current.streamKey).toBe(1);
  });
});
