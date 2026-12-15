import { describe, it, expect } from 'vitest';
import { hitTarget } from './hit-target';

describe('hitTarget', () => {
  it('grows the control to 44px on phones only by default', () => {
    expect(hitTarget()).toBe('max-md:min-h-11 max-md:min-w-11');
  });

  it('extends through a centred ::after layer on phones only', () => {
    const cls = hitTarget('extend');
    expect(cls).toContain('relative');
    expect(cls).toContain('max-md:after:absolute');
    expect(cls).toContain('max-md:after:inset-[calc(50%_-_22px)]');
    // Every pseudo-element class is phone-scoped.
    expect(cls.split(' ').filter((c) => c.includes('after:') && !c.startsWith('max-md:'))).toEqual([]);
  });

  it('merges caller classes after the primitive', () => {
    expect(hitTarget('grow', 'rounded-lg')).toBe('max-md:min-h-11 max-md:min-w-11 rounded-lg');
  });
});
