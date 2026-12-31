/**
 * Rollback restore eligibility (fail closed on known-bad evidence).
 *
 * Pure evaluateRollbackEligibility maps known signals to a verdict.
 * assessGenerationEligibility gathers best-effort evidence for a recovery row.
 * The security posture signal is advisory and cannot honor a bypass: it serves
 * read-only readiness. A restore decides posture in its own policy gate.
 */
import type { StackUpdateRecoveryGenerationRow } from './DatabaseService';
import { inspectLocalImage, resolveHeldImageTargets } from './capturedImageTarget';
import { enforcePolicyForCapturedImages } from './PolicyEnforcement';
import {
  collectImageIds,
  collectRollbackTags,
  parseServicesJsonStrict,
  type StackRecoveryServiceCapture,
} from './recoveryServicesJson';
import { RollbackGenerationStore } from './RollbackGenerationStore';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';

type HeldImagesParse =
  | { ok: true; services: StackRecoveryServiceCapture[]; ids: string[]; rollbackTags: string[] }
  | { ok: false };

function parseHeldImageState(servicesJson: string): HeldImagesParse {
  const parsed = parseServicesJsonStrict(servicesJson);
  if (!parsed.ok) return { ok: false };
  return {
    ok: true,
    services: parsed.services,
    ids: collectImageIds(parsed.services),
    rollbackTags: collectRollbackTags(parsed.services),
  };
}

export type RollbackEligibilityVerdict =
  | 'eligible'
  | 'eligible_with_warning'
  | 'prohibited'
  | 'unknown';

export interface RollbackEligibilityInput {
  /** null = unknown */
  generationIntegrityOk: boolean | null;
  heldImagesPresent: boolean | null;
  /** true when known blocked; null = unknown */
  securityPostureBlocked: boolean | null;
}

/**
 * Rules (fail closed on known bad):
 * - securityPostureBlocked === true → prohibited
 * - generationIntegrityOk === false → prohibited
 * - heldImagesPresent === false → eligible_with_warning
 * - any remaining null → unknown (unless already prohibited)
 * - else eligible
 */
export function evaluateRollbackEligibility(
  input: RollbackEligibilityInput,
): RollbackEligibilityVerdict {
  if (input.securityPostureBlocked === true || input.generationIntegrityOk === false) {
    return 'prohibited';
  }
  if (input.heldImagesPresent === false) return 'eligible_with_warning';
  if (
    input.generationIntegrityOk === null
    || input.heldImagesPresent === null
    || input.securityPostureBlocked === null
  ) {
    return 'unknown';
  }
  return 'eligible';
}

async function checkGenerationIntegrity(
  row: StackUpdateRecoveryGenerationRow,
): Promise<boolean | null> {
  // Only explicit content_path generations use the content store.
  const contentKey = row.content_path;
  if (!contentKey) return null;
  try {
    return await RollbackGenerationStore.verifyGenerationContent(
      row.node_id,
      row.stack_name,
      contentKey,
    );
  } catch (error) {
    console.warn(
      '[RollbackEligibility] Integrity check failed for %s: %s',
      sanitizeForLog(row.id),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
    return null;
  }
}

/**
 * Held recovery launch requires both underlying image ids and opaque rollback
 * tags used by the recovery override to still resolve locally.
 */
async function checkHeldImagesPresent(
  row: StackUpdateRecoveryGenerationRow,
  held: HeldImagesParse,
): Promise<boolean | null> {
  if (!held.ok) return null;
  const refs = [...new Set([...held.ids, ...held.rollbackTags])];
  if (refs.length === 0) return true;
  try {
    for (const ref of refs) {
      if (!(await inspectLocalImage(row.node_id, ref))) return false;
    }
    return true;
  } catch (error) {
    console.warn(
      '[RollbackEligibility] Docker check failed for %s: %s',
      sanitizeForLog(row.id),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
    return null;
  }
}

/**
 * Asks what the restore itself asks about the images its point captured, so
 * readiness and rollback cannot disagree on them. A service that only the
 * decrypted copy of an encrypted stack starts is judged by the restore alone:
 * a readiness read decrypts nothing.
 */
async function checkSecurityPostureBlocked(
  row: StackUpdateRecoveryGenerationRow,
  held: HeldImagesParse,
): Promise<boolean | null> {
  if (!held.ok) return null;
  try {
    const targets = await resolveHeldImageTargets(row, held.services);
    if (!targets.ok) return targets.reason === 'mismatch' ? true : null;
    if (targets.images.length === 0) return false;
    const gate = await enforcePolicyForCapturedImages(row.stack_name, row.node_id, targets.images, {
      bypass: false,
      actor: 'rollback-eligibility',
      auditMethod: 'GET',
      auditPath: '/api/stacks/rollback-eligibility',
      recordAllowedEvidence: false,
    });
    return !gate.ok;
  } catch (error) {
    console.warn(
      '[RollbackEligibility] Security posture check failed for %s: %s',
      sanitizeForLog(row.id),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
    return null;
  }
}

/** Best-effort eligibility for a recovery generation row. */
export async function assessGenerationEligibility(
  row: StackUpdateRecoveryGenerationRow,
  opts: {
    /**
     * Leave the security posture to the caller's own policy gate. The posture
     * check here evaluates with no bypass and no way to report why it blocked,
     * so a caller that holds the operator's bypass and renders the block must
     * not let it veto first. A deferred assessment never returns `eligible`
     * (the posture signal stays unknown); callers test for `prohibited`.
     */
    deferSecurityPosture?: boolean;
  } = {},
): Promise<RollbackEligibilityVerdict> {
  const held = parseHeldImageState(row.services_json);
  // Malformed recovery state cannot be assessed safely; refuse restore.
  if (!held.ok) return 'prohibited';
  const generationIntegrityOk = await checkGenerationIntegrity(row);
  const heldImagesPresent = await checkHeldImagesPresent(row, held);
  const securityPostureBlocked = opts.deferSecurityPosture ? null : await checkSecurityPostureBlocked(row, held);
  return evaluateRollbackEligibility({
    generationIntegrityOk,
    heldImagesPresent,
    securityPostureBlocked,
  });
}
