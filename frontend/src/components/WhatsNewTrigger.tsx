import { Sparkles } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/tooltip';
import { useWhatsNewPreference } from '@/hooks/useWhatsNewPreference';
import { cn } from '@/lib/utils';
import { hitTarget } from '@/lib/hit-target';

interface WhatsNewTriggerProps {
  onClick: () => void;
}

export function WhatsNewTrigger({ onClick }: WhatsNewTriggerProps) {
  const { enabled, version, hasUnseen } = useWhatsNewPreference();

  // Turning the feature off removes the affordance entirely, which is what
  // "Never show again" means everywhere else. Settings > About is the way back.
  if (!enabled) return null;

  // Only a published release has notes to read; dev and preview builds (and the
  // moment before build info loads) keep the icon out of the top bar.
  if (version === null) return null;

  return (
    <TooltipProvider delayDuration={300} disableHoverableContent>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={onClick}
            aria-label="What's new"
            // Matches the sibling search trigger in the same TopBar cluster.
            className={hitTarget('grow', 'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-foreground/80 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background')}
          >
            <Sparkles
              className={cn('h-4 w-4', hasUnseen && 'animate-whats-new-breathe')}
              strokeWidth={1.5}
            />
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">What's new</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
