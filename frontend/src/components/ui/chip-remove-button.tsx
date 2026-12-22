import { X } from 'lucide-react';
import { hitTarget } from '@/lib/hit-target';

/**
 * The small "x" at the end of a removable chip. On phones the chip grows so the
 * button reaches the 44px target; the desktop box is untouched.
 */
export function ChipRemoveButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className={hitTarget(
        'grow',
        'ml-0.5 rounded-full p-0.5 hover:bg-foreground/10 max-md:inline-flex max-md:items-center max-md:justify-center',
      )}
    >
      <X className="w-3 h-3" aria-hidden />
    </button>
  );
}
