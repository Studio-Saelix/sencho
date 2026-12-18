/**
 * A CSS transform scales the hit area of the element it sits on. A switch or
 * button with `scale-75` is 25% smaller to the finger even when it declares a
 * 44px minimum, so below md the scale must be reset on the interactive element
 * itself (`max-md:scale-100`); a visual scale belongs on an inner, non-interactive
 * element.
 */
import { describe, expect, it } from 'vitest';

const SOURCES = import.meta.glob<string>(
  ['../**/*.tsx', '!../**/*.test.tsx', '!../**/__tests__/**'],
  { query: '?raw', import: 'default', eager: true },
);

const INTERACTIVE = /<(TogglePill|Button|button|a|Slider|Checkbox)\b|role="(switch|button|checkbox)"/;
// An unprefixed scale-N token (hover:, group-hover:, data-[..]: and max-md: variants are fine).
const UNPREFIXED_SCALE = /(^|[\s"'`{])scale-(?!100\b)[0-9]+(?=[\s"'`}])/;

export function scaledInteractiveLines(text: string): number[] {
  const hits: number[] = [];
  text.split('\n').forEach((line, i) => {
    if (INTERACTIVE.test(line) && UNPREFIXED_SCALE.test(line) && !line.includes('max-md:scale-100')) hits.push(i + 1);
  });
  return hits;
}

describe('no transform scale on phone controls', () => {
  it('scans the component sources', () => {
    expect(Object.keys(SOURCES).length).toBeGreaterThan(100);
  });

  it('no interactive element keeps a scale below md', () => {
    const hits = Object.entries(SOURCES).flatMap(([file, text]) =>
      scaledInteractiveLines(text).map((line) => `${file.slice('../'.length)}:${line}`),
    );
    expect(hits).toEqual([]);
  });

  it('flags a scaled switch and accepts the phone reset', () => {
    expect(scaledInteractiveLines('<TogglePill checked className="scale-75" />')).toEqual([1]);
    expect(scaledInteractiveLines('<TogglePill checked className="scale-75 max-md:scale-100" />')).toEqual([]);
    expect(scaledInteractiveLines('<Button className="hover:scale-105" />')).toEqual([]);
    expect(scaledInteractiveLines('<span className="scale-110" />')).toEqual([]);
  });
});
