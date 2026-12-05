import { parseStrictSettingNumber } from './strictSettingNumber';

/**
 * Strict parser for notification_dispatch_retries (extra attempts, 0..3).
 * Accepts JSON number integers or plain decimal strings "0".."3" only.
 * Rejects null, booleans, empty/whitespace, decimals, and out-of-range values.
 */
export function parseNotificationDispatchRetries(raw: unknown): number | null {
  const parsed = parseStrictSettingNumber(raw, { min: 0, max: 3 });
  return parsed.ok ? parsed.value : null;
}
