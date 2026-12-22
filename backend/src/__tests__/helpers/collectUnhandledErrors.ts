import { afterEach, beforeEach } from 'vitest';

/**
 * Collect errors and rejections that nothing handled during a test, for the tests of the
 * enclosing describe or file. The runner's own handlers are set aside while a
 * test runs, so the test that caused one can assert on it.
 */
export function collectUnhandledErrors(): Error[] {
  const unhandled: Error[] = [];
  let runnerListeners: NodeJS.UncaughtExceptionListener[] = [];
  let runnerRejectionListeners: NodeJS.UnhandledRejectionListener[] = [];
  beforeEach(() => {
    unhandled.length = 0;
    runnerListeners = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', (err) => { unhandled.push(err); });
    runnerRejectionListeners = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', (reason) => {
      unhandled.push(reason instanceof Error ? reason : new Error(String(reason)));
    });
  });
  afterEach(() => {
    process.removeAllListeners('uncaughtException');
    for (const listener of runnerListeners) process.on('uncaughtException', listener);
    process.removeAllListeners('unhandledRejection');
    for (const listener of runnerRejectionListeners) process.on('unhandledRejection', listener);
  });
  return unhandled;
}
