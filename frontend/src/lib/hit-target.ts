import { cn } from '@/lib/utils';

/**
 * The shared phone hit target. Below the md breakpoint every tappable control
 * needs an effective hit area of at least 44 by 44 CSS pixels. Use this for
 * any button, link or icon control instead of picking a short size by hand.
 *
 * - `grow` (default): the control itself becomes at least 44px on both axes on
 *   phones. Use it when the larger box fits the layout (toolbar buttons, rows).
 * - `extend`: the visible box keeps its size and an invisible ::after layer
 *   centred on the control supplies the 44px hit area. Use it for small
 *   visuals such as checkboxes and inline icon buttons. The layer is centred
 *   with `inset: calc(50% - 22px)`, so it is exactly 44px whatever the border
 *   or padding of the control is (offsets resolve against the padding box, so
 *   a hand-written `-inset-[n]` is easy to get 2px short). It also makes the
 *   control `relative` on phones only, so do not combine it with another
 *   positioning class; a control that is already `relative` on desktop says so
 *   itself, which keeps its desktop position unchanged.
 *
 * Nothing applies at md and above: the desktop size is whatever the control
 * declares itself. There is deliberately no switch to opt a control out of the
 * phone target; a control that must stay short on phones needs an
 * eslint-disable with the reason next to it.
 *
 * The check in e2e/hit-target.spec.ts measures the rendered result, so a class
 * written here is a claim the browser verifies, not proof.
 */
export type HitTargetMode = 'grow' | 'extend';

// Written in px, not rem: the Text size setting scales the root font size, and a
// rem minimum (2.75rem, which is what min-h-11 computes to) would fall to 38.7px at
// the smallest size. The theme maps spacing step 11 to 44px on phones as well (see
// --touch-target in index.css) for controls that spell the step out by hand.
const GROW = 'max-md:min-h-[44px] max-md:min-w-[44px]';
const EXTEND =
  "max-md:relative max-md:after:absolute max-md:after:inset-[calc(50%_-_22px)] max-md:after:content-['']";

export function hitTarget(mode: HitTargetMode = 'grow', className?: string): string {
  return cn(mode === 'extend' ? EXTEND : GROW, className);
}
