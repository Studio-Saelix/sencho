import { CronExpressionParser } from 'cron-parser';
import { recoveryDb } from './recoveryDb';
import {
  DEFAULT_RETENTION_POLICY,
  RETENTION_POLICY_VERSION,
  type RetentionPolicy,
} from './retention';

/**
 * The persisted retention policy and schedule, one row.
 *
 * This store is deliberately separate from the Compose rollback settings
 * `recovery_retention_days` and `recovery_max_generations`. Those describe how
 * many rollback generations a Compose update keeps; this row describes how long
 * recovery points stay in the restic repository. Neither reads nor writes the
 * other.
 *
 * The defaults are locked and match `DEFAULT_RETENTION_POLICY`: path points are
 * kept 14 days and capped at 100, root points 30 days and capped at 10. The
 * schedule is off until an administrator turns it on, and its cron is read in
 * UTC.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const RETENTION_SETTINGS_DEFAULT_CRON = '0 3 * * *';
export const RETENTION_SETTINGS_DEFAULT_CAPACITY_WARN_PERCENT = 85;
export const RETENTION_SETTINGS_CRON_TIMEZONE = 'UTC';
export const RETENTION_SETTINGS_CRON_FIELDS = 5;

export const RETENTION_SETTINGS_BOUNDS = Object.freeze({
  capacityWarnPercent: Object.freeze({ min: 1, max: 100 }),
  cron: Object.freeze({ fields: RETENTION_SETTINGS_CRON_FIELDS, timezone: RETENTION_SETTINGS_CRON_TIMEZONE }),
  pathPoints: Object.freeze({
    maxAgeDays: Object.freeze({ min: 1, max: 3650 }),
    maxCount: Object.freeze({ min: 1, max: 10000 }),
  }),
  rootPoints: Object.freeze({
    maxAgeDays: Object.freeze({ min: 1, max: 3650 }),
    maxCount: Object.freeze({ min: 1, max: 10000 }),
  }),
});

export interface RetentionRuleSettings {
  maxAgeDays: number;
  maxCount: number;
}

/** The policy as an administrator reads and writes it: days, not milliseconds. */
export interface RetentionPolicySettings {
  version: number;
  pathPoints: RetentionRuleSettings;
  rootPoints: RetentionRuleSettings;
}

export interface RetentionSettingsValues {
  enabled: boolean;
  cron: string;
  capacityWarnPercent: number;
  policy: RetentionPolicySettings;
}

export interface RetentionSettings extends RetentionSettingsValues {
  /** Null when no row has ever been written; the defaults are in force. */
  updatedAt: number | null;
  updatedBy: string | null;
}

export interface RetentionSettingsRead {
  settings: RetentionSettings;
  bounds: typeof RETENTION_SETTINGS_BOUNDS;
  /** The row version (its `updated_at`), or 0 when no row exists. */
  version: number;
}

/** A partial update. Nested policy objects may be partial too. */
export interface RetentionSettingsPatch {
  enabled?: boolean;
  cron?: string;
  capacityWarnPercent?: number;
  policy?: {
    version?: number;
    pathPoints?: Partial<RetentionRuleSettings>;
    rootPoints?: Partial<RetentionRuleSettings>;
  };
}

interface RetentionSettingsRow {
  id: number;
  enabled: number;
  cron: string;
  capacity_warn_percent: number;
  policy_json: string;
  updated_at: number;
  updated_by: string;
}

const DEFAULT_POLICY_SETTINGS: Readonly<RetentionPolicySettings> = Object.freeze({
  version: RETENTION_POLICY_VERSION,
  pathPoints: Object.freeze({
    maxAgeDays: DEFAULT_RETENTION_POLICY.pathPoints.maxAgeMs / DAY_MS,
    maxCount: DEFAULT_RETENTION_POLICY.pathPoints.maxCount,
  }),
  rootPoints: Object.freeze({
    maxAgeDays: DEFAULT_RETENTION_POLICY.rootPoints.maxAgeMs / DAY_MS,
    maxCount: DEFAULT_RETENTION_POLICY.rootPoints.maxCount,
  }),
});

export const DEFAULT_RETENTION_SETTINGS: Readonly<RetentionSettings> = Object.freeze({
  enabled: false,
  cron: RETENTION_SETTINGS_DEFAULT_CRON,
  capacityWarnPercent: RETENTION_SETTINGS_DEFAULT_CAPACITY_WARN_PERCENT,
  policy: DEFAULT_POLICY_SETTINGS,
  updatedAt: null,
  updatedBy: null,
});

export class RetentionSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetentionSettingsError';
  }
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** A cron this build reads: exactly five fields, parsed in UTC. */
export function isValidRetentionCron(cron: string): boolean {
  if (typeof cron !== 'string') return false;
  const trimmed = cron.trim();
  if (trimmed === '' || trimmed.split(/\s+/).length !== RETENTION_SETTINGS_CRON_FIELDS) return false;
  try {
    CronExpressionParser.parse(trimmed, { tz: RETENTION_SETTINGS_CRON_TIMEZONE });
    return true;
  } catch {
    return false;
  }
}

/**
 * Check the effective values, including values that came from merged defaults.
 * Unknown fields are refused by the HTTP schema before this runs; this function
 * is the single place that owns the ranges and the cron grammar.
 */
export function assertValidRetentionSettings(settings: RetentionSettingsValues): void {
  if (typeof settings.enabled !== 'boolean') throw new RetentionSettingsError('enabled must be a boolean');
  if (typeof settings.cron !== 'string' || !isValidRetentionCron(settings.cron)) {
    throw new RetentionSettingsError('cron must be a five-field expression');
  }
  if (!isIntegerInRange(settings.capacityWarnPercent, 1, 100)) {
    throw new RetentionSettingsError('capacityWarnPercent must be an integer between 1 and 100');
  }
  const policy = settings.policy;
  if (policy.version !== RETENTION_POLICY_VERSION) {
    throw new RetentionSettingsError(`policy version must be ${RETENTION_POLICY_VERSION}`);
  }
  for (const [name, rule] of [['pathPoints', policy.pathPoints], ['rootPoints', policy.rootPoints]] as const) {
    if (!isIntegerInRange(rule.maxAgeDays, 1, 3650)) {
      throw new RetentionSettingsError(`${name}.maxAgeDays must be an integer between 1 and 3650`);
    }
    if (!isIntegerInRange(rule.maxCount, 1, 10000)) {
      throw new RetentionSettingsError(`${name}.maxCount must be an integer between 1 and 10000`);
    }
  }
}

function clonePolicy(policy: RetentionPolicySettings): RetentionPolicySettings {
  return {
    version: policy.version,
    pathPoints: { ...policy.pathPoints },
    rootPoints: { ...policy.rootPoints },
  };
}

function cloneSettings(settings: RetentionSettings): RetentionSettings {
  return { ...settings, policy: clonePolicy(settings.policy) };
}

function policyFromJson(json: string): RetentionPolicySettings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new RetentionSettingsError('stored retention policy is not readable');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RetentionSettingsError('stored retention policy is not an object');
  }
  const value = parsed as Record<string, unknown>;
  const readRule = (name: string): RetentionRuleSettings => {
    const rule = value[name];
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      throw new RetentionSettingsError(`stored retention policy has no ${name}`);
    }
    const { maxAgeDays, maxCount } = rule as Record<string, unknown>;
    if (typeof maxAgeDays !== 'number' || typeof maxCount !== 'number') {
      throw new RetentionSettingsError(`stored retention policy has an invalid ${name}`);
    }
    return { maxAgeDays, maxCount };
  };
  return {
    version: typeof value.version === 'number' ? value.version : RETENTION_POLICY_VERSION,
    pathPoints: readRule('pathPoints'),
    rootPoints: readRule('rootPoints'),
  };
}

function policyToJson(policy: RetentionPolicySettings): string {
  return JSON.stringify({
    version: policy.version,
    pathPoints: { maxAgeDays: policy.pathPoints.maxAgeDays, maxCount: policy.pathPoints.maxCount },
    rootPoints: { maxAgeDays: policy.rootPoints.maxAgeDays, maxCount: policy.rootPoints.maxCount },
  });
}

function rowToSettings(row: RetentionSettingsRow): RetentionSettings {
  return {
    enabled: row.enabled === 1,
    cron: row.cron,
    capacityWarnPercent: row.capacity_warn_percent,
    policy: policyFromJson(row.policy_json),
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

function settingsToValues(settings: RetentionSettings): RetentionSettingsValues {
  return {
    enabled: settings.enabled,
    cron: settings.cron,
    capacityWarnPercent: settings.capacityWarnPercent,
    policy: clonePolicy(settings.policy),
  };
}

/** Convert the stored days to the millisecond policy the evaluator takes. */
export function toRetentionPolicy(policy: RetentionPolicySettings): RetentionPolicy {
  return {
    version: policy.version,
    pathPoints: {
      maxAgeMs: policy.pathPoints.maxAgeDays * DAY_MS,
      maxCount: policy.pathPoints.maxCount,
    },
    rootPoints: {
      maxAgeMs: policy.rootPoints.maxAgeDays * DAY_MS,
      maxCount: policy.rootPoints.maxCount,
    },
  };
}

function mergeSettings(current: RetentionSettings, patch: RetentionSettingsPatch): RetentionSettingsValues {
  return {
    enabled: patch.enabled ?? current.enabled,
    cron: patch.cron !== undefined ? patch.cron.trim() : current.cron,
    capacityWarnPercent: patch.capacityWarnPercent ?? current.capacityWarnPercent,
    policy: {
      version: patch.policy?.version ?? current.policy.version,
      pathPoints: {
        maxAgeDays: patch.policy?.pathPoints?.maxAgeDays ?? current.policy.pathPoints.maxAgeDays,
        maxCount: patch.policy?.pathPoints?.maxCount ?? current.policy.pathPoints.maxCount,
      },
      rootPoints: {
        maxAgeDays: patch.policy?.rootPoints?.maxAgeDays ?? current.policy.rootPoints.maxAgeDays,
        maxCount: patch.policy?.rootPoints?.maxCount ?? current.policy.rootPoints.maxCount,
      },
    },
  };
}

function equalValues(a: RetentionSettingsValues, b: RetentionSettingsValues): boolean {
  return a.enabled === b.enabled
    && a.cron === b.cron
    && a.capacityWarnPercent === b.capacityWarnPercent
    && a.policy.version === b.policy.version
    && a.policy.pathPoints.maxAgeDays === b.policy.pathPoints.maxAgeDays
    && a.policy.pathPoints.maxCount === b.policy.pathPoints.maxCount
    && a.policy.rootPoints.maxAgeDays === b.policy.rootPoints.maxAgeDays
    && a.policy.rootPoints.maxCount === b.policy.rootPoints.maxCount;
}

export class RetentionSettingsStore {
  private static instance: RetentionSettingsStore;

  static getInstance(): RetentionSettingsStore {
    if (!RetentionSettingsStore.instance) RetentionSettingsStore.instance = new RetentionSettingsStore();
    return RetentionSettingsStore.instance;
  }

  /** The effective settings. A first read answers the defaults and writes nothing. */
  read(): RetentionSettingsRead {
    const row = recoveryDb().prepare(
      'SELECT * FROM recovery_retention_settings WHERE id = 1',
    ).get() as RetentionSettingsRow | undefined;
    if (!row) {
      return { settings: cloneSettings(DEFAULT_RETENTION_SETTINGS), bounds: RETENTION_SETTINGS_BOUNDS, version: 0 };
    }
    return { settings: rowToSettings(row), bounds: RETENTION_SETTINGS_BOUNDS, version: row.updated_at };
  }

  /** The effective policy as the plan evaluator needs it. */
  policy(): RetentionPolicy {
    return toRetentionPolicy(this.read().settings.policy);
  }

  /**
   * Merge one partial update over the effective values, validate it and write
   * the single row. An update that changes nothing leaves the row and its version
   * alone, so repeating the same PUT is idempotent.
   */
  update(patch: RetentionSettingsPatch, updatedBy: string, now = Date.now()): RetentionSettingsRead {
    const current = this.read();
    const merged = mergeSettings(current.settings, patch);
    assertValidRetentionSettings(merged);
    if (current.settings.updatedAt !== null && equalValues(settingsToValues(current.settings), merged)) {
      return current;
    }
    recoveryDb().prepare(`
      INSERT INTO recovery_retention_settings
        (id, enabled, cron, capacity_warn_percent, policy_json, updated_at, updated_by)
      VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        enabled = excluded.enabled,
        cron = excluded.cron,
        capacity_warn_percent = excluded.capacity_warn_percent,
        policy_json = excluded.policy_json,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
    `).run(
      merged.enabled ? 1 : 0,
      merged.cron,
      merged.capacityWarnPercent,
      policyToJson(merged.policy),
      now,
      updatedBy,
    );
    return this.read();
  }
}

/** Test seam: forget the singleton between test databases. */
export function resetRetentionSettingsStoreForTests(): void {
  delete (RetentionSettingsStore as unknown as { instance?: RetentionSettingsStore }).instance;
}
