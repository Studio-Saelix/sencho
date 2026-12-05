/**
 * Strict parsers for numeric global settings.
 *
 * `z.coerce.number()` runs its input through JavaScript's `Number()`, which
 * accepts far more than an operator meant to type: `true` becomes 1, `"0x10"`
 * becomes 16, `"1e1"` becomes 10 and `" 7 "` becomes 7. For a setting that
 * controls how much history to delete, `true` silently becomes a one-day
 * window. These parsers accept only a JSON number or a plain decimal string, so
 * anything else is rejected instead of being stored as an arbitrary value.
 */

// Plain decimal text only: no surrounding whitespace, no leading zeros, no
// plus sign, no hex prefix and no exponent.
const INTEGER_TEXT = /^(?:0|-?[1-9]\d*)$/;
const DECIMAL_TEXT = /^(?:0|-?[1-9]\d*)(?:\.\d+)?$/;

export interface StrictSettingNumberOptions {
  /** Reject fractional values. Defaults to true. */
  integer?: boolean;
  min?: number;
  max?: number;
}

export type StrictSettingNumberResult =
  | { ok: true; value: number }
  | { ok: false; message: string };

/**
 * Format a finite number as plain decimal text, never in exponent notation.
 *
 * `String(value)` already gives plain decimal for ordinary magnitudes, but it
 * switches to exponent notation at or above 1e21 and below 1e-6. Those strings
 * do not match the decimal grammar above, so a value accepted on write would
 * not be accepted if the stored string came back as input. Expand the shortest
 * round-trip representation instead of rounding, so the text denotes the same
 * number the parser accepted.
 */
export function formatSettingNumber(value: number): string {
  const text = String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!match) return text;

  const [, sign, integerPart, fractionPart = '', exponentText] = match;
  const digits = integerPart + fractionPart;
  const pointIndex = integerPart.length + Number(exponentText);

  let plain: string;
  if (pointIndex <= 0) {
    plain = `0.${'0'.repeat(-pointIndex)}${digits}`;
  } else if (pointIndex >= digits.length) {
    plain = digits + '0'.repeat(pointIndex - digits.length);
  } else {
    plain = `${digits.slice(0, pointIndex)}.${digits.slice(pointIndex)}`;
  }
  return sign + plain;
}

/** Describe the accepted shape and range for error messages. */
function expectedValue(options: StrictSettingNumberOptions): string {
  const integer = options.integer !== false;
  const kind = integer ? 'whole number' : 'decimal number';
  const { min, max } = options;
  if (min !== undefined && max !== undefined) return `Must be a ${kind} from ${min} to ${max}`;
  if (min !== undefined) return `Must be a ${kind} of at least ${min}`;
  if (max !== undefined) return `Must be a ${kind} of at most ${max}`;
  return `Must be a ${kind}`;
}

/**
 * Parse a numeric setting from a JSON number or a plain decimal string.
 * Values outside `min`/`max` and non-finite numbers are rejected, as are
 * booleans, arrays, objects, null, empty strings, hex, exponent notation and
 * whitespace-padded strings.
 */
export function parseStrictSettingNumber(
  raw: unknown,
  options: StrictSettingNumberOptions = {},
): StrictSettingNumberResult {
  const { integer = true, min, max } = options;
  const message = expectedValue(options);

  let value: number;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { ok: false, message };
    value = raw;
  } else if (typeof raw === 'string') {
    if (!(integer ? INTEGER_TEXT : DECIMAL_TEXT).test(raw)) return { ok: false, message };
    value = Number(raw);
    if (!Number.isFinite(value)) return { ok: false, message };
  } else {
    return { ok: false, message };
  }

  if (integer && !Number.isInteger(value)) return { ok: false, message };
  if (min !== undefined && value < min) return { ok: false, message };
  if (max !== undefined && value > max) return { ok: false, message };
  return { ok: true, value };
}
