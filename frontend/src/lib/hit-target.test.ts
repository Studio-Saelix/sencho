import { describe, it, expect } from 'vitest';
import { hitTarget } from './hit-target';

describe('hitTarget', () => {
  it('grows the control to 44px on phones only by default', () => {
    expect(hitTarget()).toBe('max-md:min-h-[44px] max-md:min-w-[44px]');
  });

  it('extends through a centred ::after layer on phones only', () => {
    const cls = hitTarget('extend');
    // Phone only: the unprefixed class would change the control's desktop position.
    expect(cls).toContain('max-md:relative');
    expect(cls.split(' ')).not.toContain('relative');
    expect(cls).toContain('max-md:after:absolute');
    expect(cls).toContain('max-md:after:inset-[calc(50%_-_22px)]');
    // Every pseudo-element class is phone-scoped.
    expect(cls.split(' ').filter((c) => !c.startsWith('max-md:'))).toEqual([]);
  });

  it('states the minimum in px, so the Text size setting cannot shrink it', () => {
    for (const mode of ['grow', 'extend'] as const) {
      const cls = hitTarget(mode);
      // A rem-based step (min-h-11) is 2.75rem and falls to 38.7px at the smallest Text size.
      expect(cls).not.toMatch(/min-[hw]-11\b/);
      expect(cls).not.toMatch(/rem/);
    }
    expect(hitTarget('grow').split(' ').every((c) => /^max-md:min-[hw]-\[44px\]$/.test(c))).toBe(true);
    expect(hitTarget('extend')).toContain('22px');
  });

  it('merges caller classes after the primitive', () => {
    expect(hitTarget('grow', 'rounded-lg')).toBe('max-md:min-h-[44px] max-md:min-w-[44px] rounded-lg');
  });
});
