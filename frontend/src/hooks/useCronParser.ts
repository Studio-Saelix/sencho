import { useEffect, useSyncExternalStore } from 'react';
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
 * load, and a mounted caller picks up another caller's recovery.
 */
export function useCronParser(): CronParserState {
  const status = useSyncExternalStore(subscribeCronParserStatus, getCronParserStatus);
  useEffect(() => {
    loadCronParser().catch((e) => {
      console.error('Failed to load the cron parser:', e);
    });
  }, []);
  return { ready: status === 'ready', failed: status === 'failed' };
}
