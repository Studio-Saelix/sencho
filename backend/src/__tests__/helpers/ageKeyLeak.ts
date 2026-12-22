/**
 * Helpers for proving a pasted age key never reaches a log, a response or an
 * audit row. A key with one character wrong is the case that matters: its
 * parser quotes it whole, and its checksum can correct it back to the key.
 */
import { vi } from 'vitest';

const PREFIX = 'AGE-SECRET-KEY-1';
const BECH32 = 'QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L';

/** A freshly generated key with one data character changed, so it fails its checksum. */
export async function oneCharacterOffKey(): Promise<string> {
  const age = await import('age-encryption');
  const key = await age.generateIdentity();
  const at = PREFIX.length + 10;
  const swapped = BECH32[(BECH32.indexOf(key[at]) + 1) % BECH32.length];
  return `${key.slice(0, at)}${swapped}${key.slice(at + 1)}`;
}

/**
 * The first run of more than eight characters of the key that carries any of
 * its secret part and appears in the text, or null. Runs wholly inside the
 * public `AGE-SECRET-KEY-1` prefix are not counted: user-facing copy names it.
 */
export function leakedFragment(text: string, key: string): string | null {
  const width = 9;
  for (let start = PREFIX.length - width + 1; start + width <= key.length; start += 1) {
    const fragment = key.slice(start, start + width);
    if (text.includes(fragment)) return fragment;
  }
  return null;
}

/** Everything written to the console while capturing, as one string. */
export function captureConsole(): { text: () => string; restore: () => void } {
  const lines: string[] = [];
  const record = (...args: unknown[]): void => {
    lines.push(args.map((arg) => (arg instanceof Error ? `${arg.message}\n${arg.stack ?? ''}` : typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  };
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const)
    .map((level) => vi.spyOn(console, level).mockImplementation(record));
  return {
    text: () => lines.join('\n'),
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
}
