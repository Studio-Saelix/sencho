/**
 * Auto-follow in the structured log pane. jsdom has no layout, so the scroll
 * area gets a small model of one: rows have a fixed height, the pane height is
 * set by the test, and scrollTop is clamped the way a browser clamps it. A
 * browser delivers scroll events a frame after the position changed, so the
 * tests fire them by hand at the moment they would arrive.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import StructuredLogViewer from '../StructuredLogViewer';

const ROW = 20;

class FakeSocket {
  static last: FakeSocket;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();
  constructor() { FakeSocket.last = this; }
}

let resizeCallbacks: Set<() => void>;
class FakeResizeObserver {
  private readonly run: () => void;
  constructor(callback: () => void) { this.run = callback; }
  observe() { resizeCallbacks.add(this.run); }
  unobserve() {}
  disconnect() { resizeCallbacks.delete(this.run); }
}

function openPane(initialHeight: number) {
  const { container } = render(<StructuredLogViewer stackName="quad" />);
  const el = container.querySelector<HTMLElement>('.overflow-y-auto')!;
  let height = initialHeight;
  let rowHeight = ROW;
  let top = 0;
  const all = () => el.querySelectorAll('.grid').length * rowHeight;
  const end = () => Math.max(0, all() - height);
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, get: () => Math.max(all(), height) },
    clientHeight: { configurable: true, get: () => height },
    scrollTop: {
      configurable: true,
      get: () => Math.min(top, end()),
      set: (value: number) => { top = Math.min(Math.max(0, value), end()); },
    },
  });
  const notifyResize = () => act(() => { resizeCallbacks.forEach((run) => run()); });
  return {
    el,
    log: (count: number) => act(() => {
      FakeSocket.last.onmessage?.({ data: Array.from({ length: count }, (_, i) => `line ${i}`).join('\n') });
    }),
    scrollEvent: () => { fireEvent.scroll(el); },
    scrollBy: (delta: number) => { el.scrollTop += delta; fireEvent.scroll(el); },
    /** Change the pane height without telling the viewer yet. */
    setHeight: (next: number) => { height = next; top = Math.min(top, end()); },
    setRowHeight: (next: number) => { rowHeight = next; },
    notifyResize,
    gap: () => el.scrollHeight - el.scrollTop - el.clientHeight,
  };
}

const isFollowing = () => screen.queryByText('following') !== null;

describe('StructuredLogViewer auto-follow', () => {
  beforeEach(() => {
    resizeCallbacks = new Set();
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([['shrinks', 100], ['grows', 300]])(
    'keeps following when a scroll event arrives after the pane %s', (_label, height) => {
      const pane = openPane(200);
      pane.log(100);
      pane.setHeight(height);
      pane.scrollEvent();
      expect(isFollowing()).toBe(true);
      expect(pane.gap()).toBe(0);
    });

  it('keeps following when its own scroll event arrives after the log has grown', () => {
    const pane = openPane(200);
    pane.log(20);
    // Taller rows stand for content the pane has not scrolled to yet.
    pane.setRowHeight(ROW * 2);
    pane.scrollEvent();
    expect(isFollowing()).toBe(true);
    expect(pane.gap()).toBe(0);
  });

  it('stays at the newest line when the pane is resized on a quiet stack', () => {
    const pane = openPane(200);
    pane.log(100);
    pane.setHeight(160);
    pane.notifyResize();
    expect(pane.gap()).toBe(0);
  });

  it('pauses when the user scrolls up, and stays put as lines arrive and the pane resizes', () => {
    const pane = openPane(200);
    pane.log(100);
    pane.scrollBy(-300);
    expect(isFollowing()).toBe(false);

    const reading = pane.el.scrollTop;
    pane.log(50);
    pane.setHeight(160);
    pane.notifyResize();
    pane.scrollEvent();
    expect(isFollowing()).toBe(false);
    expect(pane.el.scrollTop).toBe(reading);
  });

  it('pauses on a slow scroll up, before the next line pulls the pane back', () => {
    const pane = openPane(200);
    pane.log(100);
    pane.scrollBy(-5);
    expect(isFollowing()).toBe(false);
    pane.log(1);
    pane.scrollBy(-5);
    expect(isFollowing()).toBe(false);
  });

  it('pauses on a wheel up even when auto-scroll cancels the movement', () => {
    const pane = openPane(200);
    pane.log(100);
    fireEvent.wheel(pane.el, { deltaY: -120 });
    // The event of the last auto-scroll is still on its way.
    pane.scrollEvent();
    const reading = pane.el.scrollTop;
    pane.log(10);
    expect(isFollowing()).toBe(false);
    expect(pane.el.scrollTop).toBe(reading);
  });

  it('ignores a wheel up when every line is already visible', () => {
    const pane = openPane(200);
    pane.log(3);
    fireEvent.wheel(pane.el, { deltaY: -120 });
    expect(isFollowing()).toBe(true);
  });

  it('stays paused while the user scrolls down through older lines', () => {
    const pane = openPane(200);
    pane.log(100);
    pane.scrollBy(-600);
    pane.scrollBy(100);
    expect(isFollowing()).toBe(false);
  });

  it('resumes from the button and from scrolling back to the end', () => {
    const pane = openPane(200);
    pane.log(100);
    pane.scrollBy(-300);
    fireEvent.click(screen.getByRole('button', { name: 'resume follow' }));
    expect(isFollowing()).toBe(true);
    expect(pane.gap()).toBe(0);

    pane.scrollBy(-300);
    expect(isFollowing()).toBe(false);
    pane.scrollBy(300);
    expect(isFollowing()).toBe(true);
    pane.log(30);
    expect(pane.gap()).toBe(0);
  });

  it('stops watching the pane size when it closes', () => {
    openPane(200);
    expect(resizeCallbacks.size).toBeGreaterThan(0);
    cleanup();
    expect(resizeCallbacks.size).toBe(0);
  });
});
