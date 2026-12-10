import { sanitizeForLog } from '../../utils/safeLog';
import { DatabaseService } from '../DatabaseService';
import { HubOperatorKeyService } from './hubKey';

/** Stable log tags, so an operator can grep the two key-store events by name. */
export const HUB_OPERATOR_KEY_RESTORED_WARNING = 'HUB_OPERATOR_KEY_RESTORED';
export const HUB_OPERATOR_KEY_UNKNOWN_WARNING = 'HUB_OPERATOR_KEY_UNKNOWN';

export interface HubOperatorKeyStartupResult {
  activeKid: string;
  previousKid: string | null;
  /** True only when a recorded id existed and differed from the active id. */
  changed: boolean;
}

/**
 * Make the hub's operator key store safe to serve from, then reconcile it with
 * the id the last boot recorded.
 *
 * A corrupt or undecryptable store throws a named `HubOperatorKeyStoreError`
 * and is never rewritten. A missing store still generates the first key. When a
 * recorded id exists and differs, the hub continues with the restored key
 * (there is deliberately no minting hold), logs a named warning and writes one
 * audit row that names both ids. The new id is recorded so the next boot is
 * silent; if the change was not intended the operator rotates and re-pins.
 */
export function reconcileHubOperatorKeyAtStartup(
  db: DatabaseService = DatabaseService.getInstance(),
  hub: HubOperatorKeyService = HubOperatorKeyService.getInstance(),
): HubOperatorKeyStartupResult {
  hub.validateAtStartup();
  const activeKid = hub.getActiveKeyId();
  const previousKid = db.getRecordedHubOperatorKeyId();

  if (previousKid === null) {
    db.setRecordedHubOperatorKeyId(activeKid);
    return { activeKid, previousKid, changed: false };
  }
  if (previousKid === activeKid) {
    return { activeKid, previousKid, changed: false };
  }

  console.warn(
    `[Startup] ${HUB_OPERATOR_KEY_RESTORED_WARNING}: recorded hub operator key id ${sanitizeForLog(previousKid)} `
    + `differs from the active id ${sanitizeForLog(activeKid)}. The key store was restored or replaced. `
    + 'The hub resumes signing with the restored active key. If this change was not intended, rotate the hub operator key now and re-pin the nodes.',
  );

  try {
    db.insertAuditLog({
      timestamp: Date.now(),
      username: 'system',
      method: 'STARTUP',
      path: '/startup/operator-key',
      status_code: 200,
      node_id: null,
      ip_address: '',
      summary: `operator_key.restored_or_replaced: previous_kid=${sanitizeForLog(previousKid)} active_kid=${sanitizeForLog(activeKid)}; the hub resumes with the restored active key`,
    });
  } catch (error) {
    console.warn(
      '[Startup] Hub operator key restore audit write failed:',
      sanitizeForLog(error instanceof Error ? error.message : 'unknown'),
    );
  }

  db.setRecordedHubOperatorKeyId(activeKid);
  return { activeKid, previousKid, changed: true };
}

/**
 * One bounded warning per connect when a node reports an operator key id this
 * hub does not hold at all. A retired id is known and is not reported here; it
 * has its own recovery path. Ids are the only values logged: never a public key,
 * a private key or any encrypted material. The first unknown id is named and the
 * rest are counted, so a node cannot grow the line without bound.
 */
export function warnOnUnknownReportedHubOperatorKeys(
  nodeId: number,
  reportedKids: readonly string[] | null,
  hub: HubOperatorKeyService = HubOperatorKeyService.getInstance(),
): string[] {
  if (!reportedKids || reportedKids.length === 0) return [];
  const unknown = reportedKids.filter((kid) => !hub.isKnownKeyId(kid));
  if (unknown.length === 0) return [];

  const first = unknown[0].length > 64 ? `${unknown[0].slice(0, 64)}...` : unknown[0];
  const more = unknown.length > 1 ? ` (and ${unknown.length - 1} more)` : '';
  console.warn(
    `[Pilot] ${HUB_OPERATOR_KEY_UNKNOWN_WARNING}: node ${nodeId} reports an operator key id this hub does not know: `
    + `${sanitizeForLog(first)}${more}. The node may pin a different hub or a substituted key.`,
  );
  return unknown;
}
