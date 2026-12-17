import { CronExpressionParser } from 'cron-parser';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';

/**
 * The one rule set for a cron expression the scheduler will accept. Scheduled
 * Operations and the image-update check both validate through it, and the
 * frontend preview applies the same rules with the same parser, so an
 * expression is never described in the editor and then refused on save.
 *
 * The scheduler ticks once per minute, so a leading seconds field (6 or more
 * fields) is rejected. Nicknames such as `@daily` are a single token and pass.
 * Returns the message to show the operator, or null when the expression is
 * valid. The `.next()` call is a latent check (the parser has already
 * accepted the expression by then); it is kept so an expression that parses but
 * cannot produce a fire time is still refused. The parser's own reason is
 * included so the operator learns what to fix. The expression is judged and
 * stored exactly as given, with no trimming: surrounding whitespace is refused
 * around a nickname such as `@daily`, which the scheduler's parser cannot
 * resolve, so clients send the trimmed value.
 */
export function validateCronExpression(cron: unknown): string | null {
  if (typeof cron !== 'string' || !cron.trim()) {
    return 'Cron expression is required.';
  }
  if (cron.trim().split(/\s+/).length >= 6) {
    return 'Cron expression must use 5 fields (minute hour day month weekday). The seconds field is not supported.';
  }
  try {
    CronExpressionParser.parse(cron).next();
  } catch (e) {
    const reason = getErrorMessage(e, 'unknown');
    console.warn('[Scheduler] Invalid cron expression rejected:', sanitizeForLog(cron), sanitizeForLog(reason));
    return `Invalid cron expression: ${reason}`;
  }
  return null;
}
