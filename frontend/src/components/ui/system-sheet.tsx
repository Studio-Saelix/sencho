import * as React from 'react';
import { X, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Sheet, SheetContent, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Button } from '@/components/ui/button';
import { useVisualBusy } from '@/hooks/useVisualBusy';
import { hitTarget } from '@/lib/hit-target';

const KICKER_CLASS = 'font-mono text-[10px] uppercase tracking-[0.22em]';
const CRUMB_CLASS = `${KICKER_CLASS} text-stat-subtitle`;

type SystemSheetSize = 'sm' | 'md' | 'lg' | 'xl';

const SIZE_CLASS: Record<SystemSheetSize, string> = {
  sm: 'sm:max-w-[420px]',
  md: 'sm:max-w-[560px]',
  lg: 'sm:max-w-[720px]',
  xl: 'sm:max-w-[960px]',
};

export interface SystemSheetAction {
  label: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  icon?: LucideIcon;
  /**
   * Immediate interaction lock for async work. The button disables at once and,
   * after the busy delay, its own icon spins (a refresh circle turns rather than
   * being swapped for a spinner). The label stays caller-owned.
   */
  pending?: boolean;
  /** Extra classes on the button, e.g. the brand fill for the sheet's commit action. */
  className?: string;
}

export interface SystemSheetTab {
  id: string;
  label: string;
  count?: number;
  dot?: boolean;
}

export interface SystemSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;

  // Header
  crumb: string[];
  name: React.ReactNode;
  meta?: React.ReactNode;

  // Toolbar band (omit entirely when no actions provided)
  primaryAction?: SystemSheetAction;
  /** Return focus to the commit action after an outside confirmation it opened closes. */
  primaryActionRef?: React.Ref<HTMLButtonElement>;
  secondaryActions?: SystemSheetAction[];
  destructiveAction?: SystemSheetAction;

  // Tabs band (omit entirely when undefined)
  tabs?: SystemSheetTab[];
  activeTab?: string;
  onTabChange?: (id: string) => void;
  /** Accessible name of the tab strip. Defaults to "Sheet sections". */
  tabsLabel?: string;

  // Footer freshness band (omit entirely when undefined)
  footerContext?: React.ReactNode;

  size?: SystemSheetSize;
  /**
   * Skip wrapping the body in `<ScrollArea>`. Use when the sheet body manages its own
   * scroll regions (e.g. multi-pane file browsers). The caller is responsible for
   * keeping scrollbars to `<ScrollArea>` per §10 Scrollbars, AND for adding their own
   * body padding (`noScroll` skips the default `px-6 py-5` wrapper).
   */
  noScroll?: boolean;
  /**
   * Where keyboard focus goes when the sheet closes. Radix returns it to a
   * registered trigger; a sheet opened from a control outside the dialog has no
   * trigger, so the caller may take over the close-auto-focus here.
   */
  onCloseAutoFocus?: (event: Event) => void;
  /**
   * Constrain the scrolling body to the sheet width and let any wider child scroll
   * horizontally instead of overflowing the sheet. Use when the body contains a
   * fixed-layout widget that forces its own min-width (e.g. the Monaco editor),
   * which otherwise pushes the body past the sheet edge and gets clipped. Ignored
   * when `noScroll` is set.
   */
  constrainBodyWidth?: boolean;
  children?: React.ReactNode;
}

export function SystemSheet({
  open,
  onOpenChange,
  crumb,
  name,
  meta,
  primaryAction,
  primaryActionRef,
  secondaryActions,
  destructiveAction,
  tabs,
  activeTab,
  onTabChange,
  tabsLabel = 'Sheet sections',
  footerContext,
  size = 'md',
  noScroll = false,
  onCloseAutoFocus,
  constrainBodyWidth = false,
  children,
}: SystemSheetProps) {
  const hasToolbar = !!(primaryAction || (secondaryActions && secondaryActions.length > 0) || destructiveAction);
  const hasTabs = !!(tabs && tabs.length > 0);
  const hasFooter = footerContext !== undefined && footerContext !== null;
  const tabsId = React.useId();
  const currentTab = hasTabs ? (activeTab ?? tabs[0].id) : undefined;
  // The live panel keeps one stable element so the body (disclosures, inputs) stays mounted across
  // tab changes; only its id and label follow the active tab. Inactive tabs get empty hidden panels
  // so each tab's aria-controls still resolves to its own panel.
  const renderBody = (className: string) => {
    if (!hasTabs) return <div className={className}>{children}</div>;
    return (
      <>
        <div
          key="live-panel"
          role="tabpanel"
          id={tabPanelId(tabsId, currentTab as string)}
          aria-labelledby={tabId(tabsId, currentTab as string)}
          // Focusable so Tab reaches a read-only panel (APG); focusable children still follow it.
          tabIndex={0}
          className={cn(className, 'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/50')}
        >
          {children}
        </div>
        {tabs
          .filter((tab) => tab.id !== currentTab)
          .map((tab) => (
            <div
              key={tab.id}
              role="tabpanel"
              id={tabPanelId(tabsId, tab.id)}
              aria-labelledby={tabId(tabsId, tab.id)}
              hidden
            />
          ))}
      </>
    );
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        showClose={false}
        onCloseAutoFocus={onCloseAutoFocus}
        className={cn(
          'w-full p-0 flex flex-col gap-0 border-glass-border',
          SIZE_CLASS[size],
        )}
      >
        <SheetDescription className="sr-only">{crumb.join(' › ')}</SheetDescription>

        <SheetHeaderBand
          crumb={crumb}
          name={name}
          meta={meta}
          onDismiss={() => onOpenChange(false)}
        />

        {hasToolbar && (
          <ToolbarBand
            primary={primaryAction}
            primaryRef={primaryActionRef}
            secondaries={secondaryActions}
            destructive={destructiveAction}
          />
        )}

        {hasTabs && (
          <TabsBand
            idBase={tabsId}
            tabs={tabs}
            label={tabsLabel}
            activeTab={currentTab as string}
            onTabChange={onTabChange}
          />
        )}

        {noScroll ? (
          <>{renderBody('flex-1 min-h-0 flex flex-col')}</>
        ) : (
          <ScrollArea className="flex-1" block={constrainBodyWidth}>
            <>{renderBody('px-6 py-5')}</>
          </ScrollArea>
        )}

        {hasFooter && <FooterBand context={footerContext} />}
      </SheetContent>
    </Sheet>
  );
}

interface SheetHeaderBandProps {
  crumb: string[];
  name: React.ReactNode;
  meta?: React.ReactNode;
  onDismiss: () => void;
}

function SheetHeaderBand({ crumb, name, meta, onDismiss }: SheetHeaderBandProps) {
  const lastIdx = crumb.length - 1;
  return (
    <div className="relative bg-popover/95 backdrop-blur-md border-b border-card-border/60 px-6 pt-5 pb-4 pr-14 max-md:pr-20" data-sn-glass="panel">
      <span aria-hidden className="absolute inset-y-0 left-0 w-[2px] bg-brand" />

      {/* Below md the ESC keycap is hidden and the band reserves 80 px, clear of the 44 px close target; above md pr-7 plus pr-14 clears the ESC + close slot. */}
      <nav aria-label="Sheet location" className={cn(CRUMB_CLASS, 'flex flex-wrap items-center gap-x-1.5 gap-y-1.5 pr-7 leading-none')}>
        {crumb.map((segment, idx) => {
          const isFirst = idx === 0;
          const isLast = idx === lastIdx;
          return (
            <React.Fragment key={`${segment}-${idx}`}>
              {isFirst ? (
                <button
                  type="button"
                  onClick={onDismiss}
                  className={hitTarget('grow', 'hover:text-stat-value transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/50 rounded-sm')}
                >
                  {segment}
                </button>
              ) : (
                <span className={cn(isLast && 'text-stat-value')}>{segment}</span>
              )}
              {!isLast && <span aria-hidden className="text-stat-subtitle/60">›</span>}
            </React.Fragment>
          );
        })}
      </nav>

      <SheetTitle className="mt-2 font-heading text-[1.5rem] leading-tight text-stat-value text-left">
        {name}
      </SheetTitle>

      {meta && (
        <div className="mt-1.5 font-mono text-xs text-stat-subtitle tabular-nums">{meta}</div>
      )}

      <CloseSlot onDismiss={onDismiss} />
    </div>
  );
}

function CloseSlot({ onDismiss }: { onDismiss: () => void }) {
  return (
    <div className="absolute right-4 top-4 flex items-center gap-1.5">
      <span
        aria-hidden
        className="font-mono text-[9px] tracking-[0.18em] uppercase border border-card-border rounded px-1.5 py-0.5 text-stat-subtitle leading-none max-md:hidden"
      >
        ESC
      </span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Close"
        className="inline-flex items-center justify-center h-6 w-6 rounded-sm text-stat-subtitle hover:text-stat-value hover:bg-glass-highlight transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/50 max-md:min-h-11 max-md:min-w-11"
      >
        <X className="h-4 w-4" strokeWidth={1.5} />
      </button>
    </div>
  );
}

interface ToolbarBandProps {
  primary?: SystemSheetAction;
  primaryRef?: React.Ref<HTMLButtonElement>;
  secondaries?: SystemSheetAction[];
  destructive?: SystemSheetAction;
}

function ToolbarBand({ primary, primaryRef, secondaries, destructive }: ToolbarBandProps) {
  return (
    <div className="bg-popover/95 backdrop-blur-md flex items-center gap-2 border-b border-card-border/60 px-6 py-3" data-sn-glass="panel">
      {primary && <ToolbarActionButton action={primary} buttonRef={primaryRef} />}
      {secondaries?.map((action, idx) => (
        <ToolbarActionButton key={idx} action={action} variant="outline" />
      ))}
      <span className="flex-1" />
      {destructive && (
        <ToolbarActionButton
          action={destructive}
          variant="ghost"
          className="text-destructive/60 hover:bg-destructive hover:text-destructive-foreground"
        />
      )}
    </div>
  );
}

function ToolbarActionButton({ action, variant, className, buttonRef }: {
  action: SystemSheetAction;
  variant?: 'outline' | 'ghost';
  className?: string;
  buttonRef?: React.Ref<HTMLButtonElement>;
}) {
  const pending = action.pending ?? false;
  const { showBusy } = useVisualBusy(pending);
  const Icon = action.icon;
  return (
    <Button
      ref={buttonRef}
      size="sm"
      variant={variant}
      onClick={action.onClick}
      disabled={action.disabled || pending}
      aria-busy={pending || undefined}
      className={cn('gap-1.5 max-md:min-h-11', className, action.className)}
    >
      {Icon && <Icon className={cn('h-3.5 w-3.5', showBusy && 'animate-spin')} strokeWidth={1.5} />}
      {action.label}
    </Button>
  );
}

function tabId(idBase: string, id: string) {
  return `${idBase}-tab-${id}`;
}

function tabPanelId(idBase: string, id: string) {
  return `${idBase}-panel-${id}`;
}

interface TabsBandProps {
  idBase: string;
  label: string;
  tabs: SystemSheetTab[];
  activeTab: string;
  onTabChange?: (id: string) => void;
}

function TabsBand({ idBase, label, tabs, activeTab, onTabChange }: TabsBandProps) {
  const tabRefs = React.useRef(new Map<string, HTMLButtonElement>());

  // Focus follows the controlled selection: a caller that refuses the change (e.g. a stage that
  // is not ready) keeps focus where it is instead of landing on an unselected tab.
  const pendingFocus = React.useRef<string | null>(null);

  React.useLayoutEffect(() => {
    if (pendingFocus.current === activeTab) {
      tabRefs.current.get(activeTab)?.focus();
      pendingFocus.current = null;
    }
  });

  const activate = (id: string) => {
    if (id === activeTab) {
      tabRefs.current.get(id)?.focus();
      return;
    }
    pendingFocus.current = id;
    onTabChange?.(id);
    queueMicrotask(() => {
      pendingFocus.current = null;
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = tabs.length - 1;
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
        next = index === last ? 0 : index + 1;
        break;
      case 'ArrowLeft':
        next = index === 0 ? last : index - 1;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = last;
        break;
      default:
        return;
    }
    event.preventDefault();
    activate(tabs[next].id);
  };

  return (
    <div role="tablist" aria-label={label} className="bg-popover/95 backdrop-blur-md flex items-stretch gap-0 border-b border-card-border/60 px-4" data-sn-glass="panel">
      {tabs.map((tab, index) => {
        const isActive = tab.id === activeTab;
        return (
          <button
            key={tab.id}
            ref={(node) => {
              if (node) tabRefs.current.set(tab.id, node);
              else tabRefs.current.delete(tab.id);
            }}
            id={tabId(idBase, tab.id)}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-controls={tabPanelId(idBase, tab.id)}
            tabIndex={isActive ? 0 : -1}
            onKeyDown={(event) => handleKeyDown(event, index)}
            onClick={() => onTabChange?.(tab.id)}
            className={cn(
              hitTarget('grow', 'relative inline-flex items-center gap-1.5 px-3 py-2.5'),
              'font-mono text-[10px] uppercase tracking-[0.18em] transition-colors',
              'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/50',
              isActive ? 'text-stat-value' : 'text-stat-subtitle hover:text-stat-value',
            )}
          >
            {tab.label}
            {tab.dot && (
              <span aria-hidden className="relative inline-flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-brand opacity-60" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-brand" />
              </span>
            )}
            {tab.count !== undefined && (
              <span className="font-mono text-[10px] tabular-nums text-stat-subtitle">{tab.count}</span>
            )}
            {isActive && (
              <span aria-hidden className="pointer-events-none absolute inset-x-2 -bottom-px h-[2px] bg-brand" />
            )}
          </button>
        );
      })}
    </div>
  );
}

function FooterBand({ context }: { context: React.ReactNode }) {
  return (
    <div className="bg-popover/95 backdrop-blur-md border-t border-card-border/60 px-6 py-3" data-sn-glass="panel">
      <div className={cn(KICKER_CLASS, 'text-stat-subtitle leading-none')}>{context}</div>
    </div>
  );
}

export interface SheetSectionProps {
  title: string;
  /** Hide the title rule + label (useful when a section is the only one in a tab). */
  hideHeader?: boolean;
  /** Optional right-aligned mono meta on the section header row (count, scope, freshness). */
  meta?: string;
  className?: string;
  children: React.ReactNode;
}

export function SheetSection({ title, hideHeader, meta, className, children }: SheetSectionProps) {
  return (
    <section className={cn('first:pt-0 first:border-t-0 -mx-6 px-6 py-4 border-t border-card-border/40', className)}>
      {!hideHeader && (
        <div className="mb-3 flex items-baseline justify-between gap-3 leading-none">
          <h3 className={cn(KICKER_CLASS, 'text-stat-subtitle')}>{title}</h3>
          {meta && (
            <span className={cn(KICKER_CLASS, 'text-stat-subtitle/80 shrink-0')}>{meta}</span>
          )}
        </div>
      )}
      {children}
    </section>
  );
}
