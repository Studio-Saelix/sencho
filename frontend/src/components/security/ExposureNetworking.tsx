import type { ReactElement } from 'react';
import { SetExposureIntentPopover } from '@/components/networking/SetExposureIntentPopover';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useAuth } from '@/context/AuthContext';
import { cn } from '@/lib/utils';
import { SENCHO_OPEN_STACK_EVENT, type SenchoOpenStackDetail } from '@/lib/events';
import { tunnelPathLabel } from '@/lib/tunnelExposure';
import { isProvider, PROXY_PROVIDER_LABEL } from '@/lib/proxyRoutes';
import type { ImageExposureContext } from '@/types/security';
import type { ImageExposureContextRef, IntentSavedHandler } from './imagesTargeting';

function openNetworking(nodeId: number | undefined, stackName: string) {
  if (nodeId === undefined) return;
  window.dispatchEvent(new CustomEvent<SenchoOpenStackDetail>(SENCHO_OPEN_STACK_EVENT, {
    detail: { nodeId, stackName, destination: 'anatomy-networking' },
  }));
}

/** The badge is the one-click trigger, so below the md breakpoint it takes the 44 px touch target (inline-flex, or an inline button ignores the height); from md up it stays plain inline text. */
const BADGE_TRIGGER_CLASS = 'hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center';

function networkingActionLabel(ctx: ImageExposureContext): string {
  return ctx.intentConflict ? 'Review networking' : 'View networking';
}

/** The proxy a context is exposed through, in copy, or null when it is not a proxy context. */
function proxyViaLabel(proxy: ImageExposureContext['proxy']): string | null {
  if (!proxy) return null;
  const provider = isProvider(proxy.provider) ? PROXY_PROVIDER_LABEL[proxy.provider] : null;
  return `via ${provider ?? 'a reverse proxy'}`;
}

/**
 * The verb that resolves this context where it is listed, or null when it
 * cannot run here: the intent could not be read, or the session may not edit
 * the stack (the route checks `stack:edit`). The context then keeps its named
 * navigation.
 */
function useIntentVerb(nodeId: number) {
  const { can } = useAuth();
  return (ctx: ImageExposureContext): string | null => {
    if (ctx.intentStatus === 'unavailable') return null;
    if (!can('stack:edit', 'stack', ctx.stackName, nodeId)) return null;
    return ctx.intentStatus === 'set' ? 'Change intent' : 'Set intent';
  };
}

/** The work that lives in the stack (ports, networks) is a named navigation, never the verb. */
function OpenNetworkingLink({ nodeId, stackName }: { nodeId: number; stackName: string }) {
  return (
    <button
      type="button"
      className="text-xs font-medium text-brand hover:underline max-md:min-h-11"
      onClick={() => openNetworking(nodeId, stackName)}
    >
      Open stack networking
    </button>
  );
}

function ContextIntentPopover({ ctx, nodeId, onIntentSaved, trigger, align }: {
  ctx: ImageExposureContextRef;
  nodeId: number;
  onIntentSaved: IntentSavedHandler;
  trigger: ReactElement;
  align?: 'start' | 'end';
}) {
  return (
    <SetExposureIntentPopover
      stack={ctx.stackName}
      service={ctx.serviceName}
      nodeId={nodeId}
      onSaved={(saved) => onIntentSaved(ctx.stackName, saved, {
        imageRef: ctx.imageRef,
        context: ctx,
      })}
      trigger={trigger}
      align={align}
      footer={<OpenNetworkingLink nodeId={nodeId} stackName={ctx.stackName} />}
    />
  );
}

function NetworkingContextList({
  contexts,
  nodeId,
  onIntentSaved,
  showConflictHint = false,
}: {
  contexts: ImageExposureContextRef[];
  nodeId: number;
  onIntentSaved: IntentSavedHandler;
  showConflictHint?: boolean;
}) {
  const intentVerb = useIntentVerb(nodeId);
  return (
    <ul className="space-y-1">
      {contexts.map((ctx) => {
        const verb = intentVerb(ctx);
        return (
          <li
            key={`${ctx.stackName}\0${ctx.serviceName}`}
            className="flex items-start justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-muted/40"
          >
            <button
              type="button"
              className="flex min-w-0 flex-1 items-start justify-between gap-2 text-left max-md:min-h-11"
              title="Open stack networking"
              onClick={() => openNetworking(nodeId, ctx.stackName)}
            >
              <span className="min-w-0">
                <span className="block truncate font-mono text-[11px] text-stat-value">
                  {ctx.stackName}/{ctx.serviceName}
                </span>
                {ctx.tunnel ? (
                  <span className="block font-mono text-[10px] text-stat-subtitle">{tunnelPathLabel(ctx.tunnel)}</span>
                ) : ctx.proxy ? (
                  <span className="block font-mono text-[10px] text-stat-subtitle">{proxyViaLabel(ctx.proxy)}</span>
                ) : null}
                {showConflictHint && ctx.intentConflict ? (
                  <span className="font-mono text-[10px] text-warning">Intent mismatch</span>
                ) : null}
              </span>
              {verb === null ? (
                <span className="shrink-0 font-mono text-[10px] text-brand whitespace-nowrap">
                  {networkingActionLabel(ctx)}
                </span>
              ) : null}
            </button>
            {verb !== null ? (
              <ContextIntentPopover
                ctx={ctx}
                nodeId={nodeId}
                onIntentSaved={onIntentSaved}
                trigger={(
                  <button
                    type="button"
                    className="shrink-0 font-mono text-[10px] text-brand whitespace-nowrap hover:underline max-md:min-h-11"
                    aria-label={`${verb} for ${ctx.stackName}/${ctx.serviceName}`}
                  >
                    {verb}
                  </button>
                )}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Network exposed badge. Where the session may edit the stack and the intent is
 * readable it sets the exposure intent in place; otherwise it names the stack's
 * networking. Several contexts open a list, each row carrying the same verb.
 */
export function NetworkExposedControl({
  contexts,
  imageRef,
  nodeId,
  onIntentSaved,
  className,
}: {
  contexts: ImageExposureContext[];
  /** The row's image, so a save the summary cap hides can still be projected. */
  imageRef: string;
  nodeId?: number;
  /** A confirmed save, with the stack's intents after it, so the exposure conclusions can reflect it before the reread lands. */
  onIntentSaved: IntentSavedHandler;
  className?: string;
}) {
  const intentVerb = useIntentVerb(nodeId ?? 0);
  // Every row shares this image, so a save the summary cap hides still names it.
  const refs = contexts.map((ctx) => ({ ...ctx, imageRef }));
  // With one context there is no list to open, so a tunnel or a reverse proxy says so on the badge itself.
  const singleTunnel = refs.length === 1 ? refs[0]!.tunnel : undefined;
  const singleProxy = refs.length === 1 ? refs[0]!.proxy : undefined;
  const badgeText = singleTunnel
    ? 'Network exposed · tunnel'
    : singleProxy
      ? 'Network exposed · reverse proxy'
      : 'Network exposed';
  const badge = (
    <span className={cn('font-mono text-[10px] uppercase tracking-[0.14em] text-warning whitespace-nowrap', className)}>
      {badgeText}
    </span>
  );

  if (refs.length === 0 || nodeId === undefined) {
    return badge;
  }

  if (refs.length === 1) {
    const only = refs[0]!;
    const verb = intentVerb(only);
    const tunnelLabel = only.tunnel ? tunnelPathLabel(only.tunnel) : undefined;
    const proxyLabel = proxyViaLabel(only.proxy) ?? undefined;
    const detail = tunnelLabel ?? proxyLabel;
    const via = detail ? `, ${detail}` : '';
    // A name that opens the picker starts with the badge's visible text, tunnel or proxy marker included, so a voice-control user can say what they read.
    const action = verb === null ? networkingActionLabel(only) : `${badgeText}: ${verb.toLowerCase()}`;
    const badgeButton = (
      <button
        type="button"
        className={BADGE_TRIGGER_CLASS}
        title={detail}
        onClick={(e) => {
          e.stopPropagation();
          if (verb === null) openNetworking(nodeId, only.stackName);
        }}
        aria-label={`${action} for ${only.stackName}/${only.serviceName}${via}`}
      >
        {badge}
      </button>
    );
    if (verb === null) return badgeButton;
    return (
      <ContextIntentPopover
        ctx={only}
        nodeId={nodeId}
        onIntentSaved={onIntentSaved}
        align="start"
        trigger={badgeButton}
      />
    );
  }

  // The list is where the service is chosen when its rows carry a verb, and a plain look at networking when they do not.
  const choosesService = refs.some((ctx) => intentVerb(ctx) !== null);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={BADGE_TRIGGER_CLASS}
          onClick={(e) => e.stopPropagation()}
          aria-label={`${choosesService ? 'Network exposed: choose a service' : 'View networking contexts'} for ${imageRef}`}
        >
          {badge}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-2" onClick={(e) => e.stopPropagation()}>
        <NetworkingContextList
          contexts={refs}
          nodeId={nodeId}
          onIntentSaved={onIntentSaved}
          showConflictHint
        />
      </PopoverContent>
    </Popover>
  );
}

const BANNER_VERB_CLASS = 'text-xs font-medium text-brand hover:underline whitespace-nowrap shrink-0 max-md:min-h-11';

/**
 * Banner control: one context sets its intent in place (or names the stack's
 * networking when it cannot), several open the list of contexts to choose from.
 */
export function ViewNetworkingAction({
  contexts,
  nodeId,
  onIntentSaved,
}: {
  contexts: ImageExposureContextRef[];
  nodeId?: number;
  onIntentSaved: IntentSavedHandler;
}) {
  const intentVerb = useIntentVerb(nodeId ?? 0);
  if (contexts.length === 0 || nodeId === undefined) return null;

  if (contexts.length === 1) {
    const only = contexts[0]!;
    const verb = intentVerb(only);
    if (verb !== null) {
      return (
        <ContextIntentPopover
          ctx={only}
          nodeId={nodeId}
          onIntentSaved={onIntentSaved}
          trigger={<button type="button" className={BANNER_VERB_CLASS}>{verb}</button>}
        />
      );
    }
    return (
      <button type="button" className={BANNER_VERB_CLASS} onClick={() => openNetworking(nodeId, only.stackName)}>
        View networking
      </button>
    );
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={BANNER_VERB_CLASS}>
          {contexts.some((ctx) => intentVerb(ctx) !== null) ? 'Choose service' : 'View networking'}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-2">
        <NetworkingContextList contexts={contexts} nodeId={nodeId} onIntentSaved={onIntentSaved} />
      </PopoverContent>
    </Popover>
  );
}
