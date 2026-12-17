import { useEffect, useState } from 'react';
import { isCronParserLoaded, loadCronParser } from '@/lib/scheduling';

/**
 * Starts loading the cron parser and re-renders the caller once it is ready, so
 * `getCronError` and `getCronDescription` apply the scheduler's full rules.
 * Returns whether the parser is loaded.
 */
export function useCronParser(): boolean {
  const [ready, setReady] = useState(isCronParserLoaded);
  useEffect(() => {
    if (ready) return;
    let active = true;
    loadCronParser().then(() => { if (active) setReady(true); }).catch((e) => {
      console.error('Failed to load the cron parser:', e);
    });
    return () => { active = false; };
  }, [ready]);
  return ready;
}
