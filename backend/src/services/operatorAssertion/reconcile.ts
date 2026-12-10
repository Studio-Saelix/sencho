import { sanitizeForLog } from '../../utils/safeLog';
import { DatabaseService } from '../DatabaseService';
import { HubOperatorKeyService, type HubOperatorKeySet } from './hubKey';

/** Stable log tags, so an operator can grep the key-store events by name. */
export const HUB_OPERATOR_KEY_RESTORED_WARNING = 'HUB_OPERATOR_KEY_RESTORED';
export const HUB_OPERATOR_KEY_SET_RESTORED_WARNING = 'HUB_OPERATOR_KEY_SET_RESTORED';
export const HUB_OPERATOR_KEY_UNKNOWN_WARNING = 'HUB_OPERATOR_KEY_UNKNOWN';

export interface HubOperatorKeyStartupResult {
  activeKid: string;
  previousKid: string | null;
  /** True only when a recorded id existed and differed from the active id. */
  changed: boolean;
  /** The current trusted set identity (a hash of the sorted non-retired ids). */
  trustedSet: string;
  previousTrustedSet: string | null;
  /** True only when a recorded set existed and differed from the current set. */
  setChanged: boolean;
}

const MAX_SET_KIDS_IN_TEXT = 8;

/** A bounded, non-secret description of a trusted set for a log line or audit row. */
function setSummary(set: HubOperatorKeySet): string {
  const shown = set.kids.slice(0, MAX_SET_KIDS_IN_TEXT).map((kid) => sanitizeForLog(kid));
  const extra = set.kids.length - shown.length;
  const ids = shown.length === 0
    ? 'no trusted keys'
    : `${shown.join(',')}${extra > 0 ? `,+${extra} more` : ''}`;
  return `sha256:${sanitizeForLog(set.hash)} (${set.kids.length} keys: ${ids})`;
}

/**
 * Make the hub's operator key store safe to serve from, then reconcile it with
 * the active id and trusted key set the last boot recorded.
 *
 * A corrupt, undecryptable or substituted key store throws a named
 * `HubOperatorKeyStoreError` and is never rewritten. A missing store still
 * generates the first key. When a recorded value exists and differs, the hub
 * continues with the restored store (there is deliberately no minting hold),
 * logs one named warning and writes one audit row. A changed active id, a
 * changed trusted set, or both are detected; both changes share one warning and
 * one audit row rather than two. The new pair is recorded after the warning so
 * the next boot is silent; if the change was not intended the operator rotates
 * and re-pins.
 */
export function reconcileHubOperatorKeyAtStartup(
  db: DatabaseService = DatabaseService.getInstance(),
  hub: HubOperatorKeyService = HubOperatorKeyService.getInstance(),
): HubOperatorKeyStartupResult {
  hub.validateAtStartup();
  const activeKid = hub.getActiveKeyId();
  const trustedSet = hub.getTrustedKeySet();
  const previousKid = db.getRecordedHubOperatorKeyId();
  const previousSet = db.getRecordedHubOperatorKeySet();

  const activeChanged = previousKid !== null && previousKid !== activeKid;
  const setChanged = previousSet !== null && previousSet.hash !== trustedSet.hash;

  const result: HubOperatorKeyStartupResult = {
    activeKid,
    previousKid,
    changed: activeChanged,
    trustedSet: trustedSet.hash,
    previousTrustedSet: previousSet?.hash ?? null,
    setChanged,
  };

  if (!activeChanged && !setChanged) {
    // A database from an older build has the active id but no set row: record
    // it here, with no warning. The same path commits an unchanged boot.
    db.recordHubOperatorKeyIdentity(activeKid, trustedSet);
    return result;
  }

  const audit = (summary: string): void => {
    try {
      db.insertAuditLog({
        timestamp: Date.now(),
        username: 'system',
        method: 'STARTUP',
        path: '/startup/operator-key',
        status_code: 200,
        node_id: null,
        ip_address: '',
        summary,
      });
    } catch (error) {
      console.warn(
        '[Startup] Hub operator key restore audit write failed:',
        sanitizeForLog(error instanceof Error ? error.message : 'unknown'),
      );
    }
  };

  if (activeChanged && setChanged) {
    console.warn(
      `[Startup] ${HUB_OPERATOR_KEY_RESTORED_WARNING}: recorded hub operator key id ${sanitizeForLog(previousKid)} `
      + `and recorded trusted key set ${setSummary(previousSet!)} differ from the active id ${sanitizeForLog(activeKid)} `
      + `and current trusted set ${setSummary(trustedSet)}. The key store was restored or replaced. `
      + 'The hub resumes signing with the restored active key and distributing the current trusted key set. '
      + 'If this change was not intended, rotate the hub operator key now and re-pin the nodes.',
    );
    audit(
      `operator_key.restored_or_replaced: previous_kid=${sanitizeForLog(previousKid)} active_kid=${sanitizeForLog(activeKid)} `
      + `previous_set=${sanitizeForLog(previousSet!.hash)} current_set=${sanitizeForLog(trustedSet.hash)}; `
      + 'the hub resumes with the restored active key and trusted key set',
    );
  } else if (activeChanged) {
    console.warn(
      `[Startup] ${HUB_OPERATOR_KEY_RESTORED_WARNING}: recorded hub operator key id ${sanitizeForLog(previousKid)} `
      + `differs from the active id ${sanitizeForLog(activeKid)}. The key store was restored or replaced. `
      + 'The hub resumes signing with the restored active key. If this change was not intended, rotate the hub operator key now and re-pin the nodes.',
    );
    audit(
      `operator_key.restored_or_replaced: previous_kid=${sanitizeForLog(previousKid)} active_kid=${sanitizeForLog(activeKid)}; `
      + 'the hub resumes with the restored active key',
    );
  } else {
    // The active id is unchanged but the trusted set is not. A backup restored
    // after a rollover but before a retirement brings a retired key back this
    // way, so the active-id check alone would stay silent.
    console.warn(
      `[Startup] ${HUB_OPERATOR_KEY_SET_RESTORED_WARNING}: recorded trusted key set ${setSummary(previousSet!)} `
      + `differs from the current trusted set ${setSummary(trustedSet)} while the active id ${sanitizeForLog(activeKid)} is unchanged. `
      + 'The trusted key set was restored or replaced. The hub resumes signing with and distributing the current trusted key set. '
      + 'If this change was not intended, rotate the hub operator key now and re-pin the nodes.',
    );
    audit(
      `operator_key.set_restored_or_replaced: active_kid=${sanitizeForLog(activeKid)} `
      + `previous_set=${sanitizeForLog(previousSet!.hash)} current_set=${sanitizeForLog(trustedSet.hash)}; `
      + 'the hub resumes with the restored trusted key set',
    );
  }

  db.recordHubOperatorKeyIdentity(activeKid, trustedSet);
  return result;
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
