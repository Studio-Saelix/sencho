import { cn } from '@/lib/utils';

/** Class string of the cyan-filled settings primary; shared with BusyButton call sites. */
export const SETTINGS_PRIMARY_CLASS = cn(
    'bg-brand text-brand-foreground shadow-btn-glow hover:bg-brand/90',
    'font-mono uppercase tracking-[0.18em] text-[10px] leading-3',
);
