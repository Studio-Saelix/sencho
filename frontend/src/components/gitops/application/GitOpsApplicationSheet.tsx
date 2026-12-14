import { useEffect, useRef } from 'react';
import { RefreshCw } from 'lucide-react';

import { Skeleton } from '@/components/ui/skeleton';
import { SystemSheet } from '@/components/ui/system-sheet';
import { useIsMobile } from '@/hooks/use-is-mobile';
import { useWorkplaceCapabilities } from '../portfolio/useWorkplaceCapabilities';
import {
  closeGitOpsApplication,
  hasBlueprintSheet,
  hasGitSourceSheet,
  openBlueprintInPlace,
  openGitSourceInPlace,
} from '../portfolio/portfolioNavigation';
import GitOpsApplicationDetail from './GitOpsApplicationDetail';
import { ApplicationLoadError } from './ApplicationLoadError';
import { BlueprintOperations } from './BlueprintOperations';
import { useGitOpsApplication } from './useGitOpsApplication';

/**
 * A GitOps application that has no sheet of its own to open: a node-scoped
 * Blueprint application, or a Blueprint application the session cannot open the
 * Blueprint for (no Fleet read). It opens over the portfolio list so the list
 * stays where it was. Closing returns to the list; the address keeps the
 * `?application=` deep link.
 *
 * A Direct application is its stack's Git source, and a hub-level Blueprint
 * application is its Blueprint, so a link that names either hands off to that
 * sheet instead of showing a second copy of it.
 */
export function GitOpsApplicationSheet({ id }: { id: string }) {
  const { data, loading, error, staleSince, refreshing, refresh } = useGitOpsApplication(id);
  const row = data?.application ?? null;
  const { canOpenFleet } = useWorkplaceCapabilities();
  const isMobile = useIsMobile();
  const redirectsToGitSource = row !== null && hasGitSourceSheet(row);
  const redirectsToBlueprint = row !== null && hasBlueprintSheet(row) && canOpenFleet && !isMobile;
  const redirects = redirectsToGitSource || redirectsToBlueprint;

  // Once per mount: closing pops history asynchronously, and a refresh that lands
  // before it settles must not pop it a second time and leave GitOps.
  const handedOff = useRef(false);
  useEffect(() => {
    if (handedOff.current || !row) return;
    if (hasGitSourceSheet(row)) {
      openGitSourceInPlace(row);
    } else if (redirectsToBlueprint && hasBlueprintSheet(row)) {
      openBlueprintInPlace({ kind: 'open', blueprintId: row.blueprintId });
    } else {
      return;
    }
    handedOff.current = true;
    closeGitOpsApplication();
  }, [row, redirectsToBlueprint]);

  return (
    <SystemSheet
      open
      onOpenChange={(open) => { if (!open) closeGitOpsApplication(); }}
      size="xl"
      crumb={['GitOps', 'Application']}
      name={row?.name ?? 'Application'}
      meta={(
        <span className="flex flex-wrap items-center gap-2">
          {refreshing && (
            <RefreshCw className="h-3 w-3 animate-spin" strokeWidth={1.5} aria-label="Refreshing" />
          )}
          {staleSince !== null && (
            <span className="rounded-sm border border-warning/30 bg-warning/10 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-warning">
              last refresh failed · showing last-known
            </span>
          )}
        </span>
      )}
    >
      <div data-testid="gitops-application-sheet">
        {(loading && !data) || redirects ? (
          <div className="flex flex-col gap-4" aria-busy="true">
            <Skeleton className="h-16 w-full rounded-lg" />
            <Skeleton className="h-48 w-full rounded-lg" />
          </div>
        ) : error ? (
          <ApplicationLoadError error={error} onRetry={refresh} />
        ) : data ? (
          <GitOpsApplicationDetail
            detail={data}
            actions={<BlueprintOperations data={data} refresh={refresh} />}
          />
        ) : null}
      </div>
    </SystemSheet>
  );
}
