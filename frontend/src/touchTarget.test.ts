/**
 * The 44px touch target must not depend on the Text size setting, which scales
 * the root font size. Spacing step 11 (min-h-11, h-11, w-11) is the step phone
 * targets are written in, and it is 2.75rem unless the theme says otherwise.
 * jsdom lays nothing out, so this checks the stylesheet that supplies it; the
 * measured result is e2e/hit-target.spec.ts at the smallest Text size.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');

describe('touch target token', () => {
  it('maps spacing step 11 to the touch-target variable', () => {
    expect(css).toMatch(/@theme inline \{[^}]*--spacing-11:\s*var\(--touch-target\);/s);
  });

  it('is 2.75rem by default, so desktop keeps the size the step computes to', () => {
    expect(css).toMatch(/--touch-target:\s*2\.75rem;/);
    expect(2.75).toBe(0.25 * 11);
  });

  it('is 44px below md, where the Text size setting must not shrink it', () => {
    const phone = css.match(/@media \(max-width: 767\.98px\) \{\s*:root \{([^}]*)\}/s);
    expect(phone?.[1]).toMatch(/--touch-target:\s*44px;/);
  });
});
