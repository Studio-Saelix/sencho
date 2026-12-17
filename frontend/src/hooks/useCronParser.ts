import { useEffect, useState } from 'react';
import { getCronParserStatus, loadCronParser } from '@/lib/scheduling';

export interface CronParserState {
  ready: boolean;
  failed: boolean;
}

/**
 * Starts loading the cron parser and re-renders the caller once it settles, so
 * `getCronError` and `getCronDescription` apply the scheduler's full rules. A
 * failed load is reported as `failed` and retried the next time a component
 * using this hook mounts.
 */
export function useCronParser(): CronParserState {
  const [status, setStatus] = useState(getCronParserStatus);
  useEffect(() => {
    if (getCronParserStatus() === 'ready') {
      setStatus('ready');
      return;
    }
    let active = true;
    loadCronParser()
      .then(() => { if (active) setStatus('ready'); })
      .catch((e) => {
        console.error('Failed to load the cron parser:', e);
        if (active) setStatus('failed');
      });
    return () => { active = false; };
  }, []);
  return { ready: status === 'ready', failed: status === 'failed' };
}
