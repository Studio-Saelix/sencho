import { CronExpressionParser } from 'cron-parser';
import { RETENTION_SETTINGS_CRON_TIMEZONE } from './retentionSettings';

/**
 * Cron arithmetic for the retention schedule, always in UTC.
 *
 * The schedule is read by the scheduler and by the maintenance status. Keeping
 * the arithmetic here means the next run a status shows is the occurrence the
 * scheduler will actually handle.
 */

function parse(cron: string, fromMs: number) {
  return CronExpressionParser.parse(cron, {
    tz: RETENTION_SETTINGS_CRON_TIMEZONE,
    currentDate: new Date(fromMs),
  });
}

/** The most recent occurrence at or before `atMs`, or null when the cron is unreadable. */
export function latestRetentionOccurrence(cron: string, atMs: number): number | null {
  try {
    // `prev()` is strictly before its current date. One millisecond after `atMs`
    // makes a slot at exactly `atMs` count as due, while a slot a fraction later
    // stays in the future.
    return parse(cron, atMs + 1).prev().getTime();
  } catch {
    return null;
  }
}

/** The occurrence immediately before `slotMs`. */
export function previousRetentionOccurrence(cron: string, slotMs: number): number | null {
  try {
    return parse(cron, slotMs).prev().getTime();
  } catch {
    return null;
  }
}

/** The next occurrence strictly after `atMs`. */
export function nextRetentionOccurrence(cron: string, atMs: number): number | null {
  try {
    return parse(cron, atMs).next().getTime();
  } catch {
    return null;
  }
}
