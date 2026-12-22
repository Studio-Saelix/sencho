import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { ExternalLink, Star, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useDeployFeedback } from '@/context/DeployFeedbackContext';
import { useCommunitySupport } from '@/context/CommunitySupportContext';
import {
  COMMUNITY_SUPPORT_REPOSITORY_URL,
  isCommunitySupportCardVisible,
  shouldShowCommunitySupportCard,
} from '@/lib/communitySupport';
import { hitTarget } from '@/lib/hit-target';

/**
 * One global, dismissible Community Support card. It is browser-only: the
 * repository link opens GitHub in a new tab and records an opened outcome. It
 * never claims a confirmed star and never marks the campaign complete.
 */
export function CommunitySupportCard() {
  const { state, error, later, dismiss, optOut, recordOpen, reserveDisplay } = useCommunitySupport();
  const { panelState } = useDeployFeedback();
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [announcement, setAnnouncement] = useState('');

  // Never interrupt a deploy, recovery or failed operation with a support card.
  const operationSuppressed = panelState.isOpen
    && (panelState.status === 'preparing'
      || panelState.status === 'streaming'
      || panelState.status === 'failed');

  // A state can be due before it owns a prompt id (slow /shown). The card is
  // only actionable once the reservation returned an id, so it stays hidden
  // until then and there are no dismissal controls to lose an intent on.
  const due = shouldShowCommunitySupportCard(state);
  const visible = isCommunitySupportCardVisible({ state, error, operationSuppressed });
  const repositoryUrl = state?.repositoryUrl ?? COMMUNITY_SUPPORT_REPOSITORY_URL;

  useEffect(() => {
    if (!due || !state) return;
    if (state.promptActive || state.promptId !== null) return;
    // One reservation per due state; the provider dedupes and the backend
    // keeps it atomic across mounts and tabs.
    void reserveDisplay();
  }, [due, state, reserveDisplay]);

  const runAction = useCallback(async (action: () => Promise<unknown>) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    try {
      await action();
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }, []);

  const handleLater = useCallback(() => {
    void runAction(later);
  }, [later, runAction]);

  const handleDismiss = useCallback(() => {
    void runAction(dismiss);
  }, [dismiss, runAction]);

  const handleOptOut = useCallback(() => {
    void runAction(optOut);
  }, [optOut, runAction]);

  const handleOpen = useCallback(() => {
    setAnnouncement('Opened the Sencho repository on GitHub in a new tab.');
    void recordOpen();
  }, [recordOpen]);

  // Escape acts only while focus is inside the card, so a click on the card's
  // text must put focus on the card itself. Controls keep their own focus: a
  // click on a button or link must not be pulled back to the region.
  const handleCardClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest('a, button, input, select, textarea, [role="button"], [contenteditable="true"]')) return;
    cardRef.current?.focus();
  }, []);

  // Escape dismisses only while focus is inside the card. A global listener
  // used to close it when Escape closed another surface, losing the prompt the
  // operator never answered.
  useEffect(() => {
    if (!visible) return;
    const card = cardRef.current;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || pendingRef.current) return;
      if (!card || !(event.target instanceof Node) || !card.contains(event.target)) return;
      event.preventDefault();
      handleDismiss();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visible, handleDismiss]);

  if (!visible) return null;

  const titleId = 'community-support-card-title';

  return (
    <Card
      ref={cardRef}
      role="region"
      aria-labelledby={titleId}
      aria-live="polite"
      aria-busy={pending}
      tabIndex={0}
      onClick={handleCardClick}
      data-testid="community-support-card"
      data-sn-glass="panel"
      className="fixed bottom-4 right-4 z-40 w-[calc(100%-2rem)] max-w-sm animate-fade-up border border-glass-border border-t-[color:var(--glass-border)] bg-popover/95 !shadow-none ring-1 ring-glass-border backdrop-blur-[10px] backdrop-saturate-[1.15] drop-shadow-xl transition-colors hover:border-t-[color:var(--glass-border)] focus:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:bottom-[calc(var(--sn-mobile-tabbar-h)_+_env(safe-area-inset-bottom)_+_0.75rem)] max-md:left-0 max-md:right-0 max-md:w-full max-md:max-w-none"
    >
      <div className="p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <Star className="h-4 w-4 text-brand" aria-hidden />
            <h2 id={titleId} className="text-sm font-medium text-stat-value">
              Support Sencho
            </h2>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Dismiss support card"
            phoneTarget="extend"
            className="-mr-2 -mt-2 h-8 w-8 shrink-0"
            onClick={handleDismiss}
            disabled={pending}
          >
            <X aria-hidden />
          </Button>
        </div>

        <p className="mt-3 text-sm leading-relaxed text-stat-subtitle">
          Sencho is built in the open. If it has been useful, a GitHub star helps other
          operators find it.
        </p>

        <div className="mt-4">
          <Button asChild size="sm" phoneTarget="extend">
            <a
              href={repositoryUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={handleOpen}
            >
              Open on GitHub
              <ExternalLink aria-hidden />
            </a>
          </Button>
        </div>

        <p className="mt-3 text-xs leading-relaxed text-stat-subtitle">
          Opens the repository in a new tab. Sencho cannot confirm a star from the browser.
        </p>

        <div className="mt-3 flex flex-wrap items-center gap-4">
          <button
            type="button"
            className={hitTarget('extend', 'inline-flex items-center text-xs text-stat-subtitle underline-offset-4 hover:text-stat-value hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring')}
            onClick={handleLater}
            disabled={pending}
          >
            Maybe later
          </button>
          <button
            type="button"
            className={hitTarget('extend', 'inline-flex items-center text-xs text-stat-subtitle underline-offset-4 hover:text-stat-value hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring')}
            onClick={handleOptOut}
            disabled={pending}
          >
            Don&apos;t show again
          </button>
        </div>

        <p role="status" aria-live="polite" className="sr-only">
          {announcement}
        </p>
      </div>
    </Card>
  );
}
