import { hitTarget } from '@/lib/hit-target';
import { cn } from '@/lib/utils';
import type { LabelColor } from '@/components/label-types';

interface ColorSwatchProps {
  /** Name of the color, as used by the `--label-<name>` CSS variable. */
  color: LabelColor;
  selected: boolean;
  /** Zero-based position among the swatches, for the accessible name. */
  index: number;
  total: number;
  onSelect: () => void;
  size?: 'sm' | 'md';
}

/**
 * One choice in a color picker. The visible dot keeps its desktop size; below
 * md the outer button grows to the 44px phone target and the dot sits inside
 * it. On phones the selected dot is enlarged on the child (a scale on the
 * button itself would shrink its hit area); from md up the button is scaled
 * as before.
 */
export function ColorSwatch({ color, selected, index, total, onSelect, size = 'md' }: ColorSwatchProps) {
  const box = size === 'sm' ? 'h-5 w-5' : 'h-7 w-7';
  return (
    <button
      type="button"
      aria-label={`Color ${index + 1} of ${total}, ${color}`}
      aria-pressed={selected}
      onClick={onSelect}
      className={hitTarget('grow', cn('inline-flex items-center justify-center rounded-full', box, selected && size === 'md' && 'md:scale-110'))}
    >
      <span
        aria-hidden
        className={cn(
          'block rounded-full border-2 transition-colors',
          box,
          selected ? 'border-foreground' : 'border-transparent hover:border-muted-foreground/30',
          selected && size === 'md' && 'max-md:scale-110',
        )}
        style={{ backgroundColor: `var(--label-${color})` }}
      />
    </button>
  );
}
