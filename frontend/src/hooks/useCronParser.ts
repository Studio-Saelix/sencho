import { useLayoutEffect, useSyncExternalStore } from 'react';
import { getCronParserStatus, loadCronParser, subscribeCronParserStatus } from '@/lib/scheduling';

export interface CronParserState {
  ready: boolean;
  failed: boolean;
}

/**
 * Starts loading the cron parser on mount and re-renders the caller whenever the
 * parser status changes, so `getCronError` and `getCronDraftDescription` apply
 * the scheduler's full rules. `failed` is true only while the last load attempt
 * has failed (a retry in flight reads as loading); every mount retries a failed
 * load (failures are always logged, even if the consumer has unmounted), and a mounted caller picks up another caller's recovery.
 */
export function useCronParser(): CronParserState {
  const status = useSyncExternalStore(subscribeCronParserStatus, getCronParserStatus);
  // A layout effect starts the retry before paint, so a failed state left from
  // an earlier mount never flashes the notice.
  useLayoutEffect(() => {
    loadCronParser().catch((e) => {
      console.error('Failed to load the cron parser:', e);
    });
  }, []);
  return { ready: status === 'ready', failed: status === 'failed' };
}
