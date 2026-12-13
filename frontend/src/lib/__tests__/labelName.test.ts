import { describe, it, expect } from 'vitest';
import { MAX_LABEL_NAME_LENGTH, validateLabelName } from '../labelName';

describe('validateLabelName', () => {
  it('accepts ASCII letters, digits, spaces, and hyphens after trimming', () => {
    expect(validateLabelName('prod')).toEqual({ valid: true, trimmed: 'prod', error: null });
    expect(validateLabelName('  Staging 01-eu  ')).toEqual({
      valid: true,
      trimmed: 'Staging 01-eu',
      error: null,
    });
    expect(validateLabelName('a'.repeat(MAX_LABEL_NAME_LENGTH))).toEqual({
      valid: true,
      trimmed: 'a'.repeat(MAX_LABEL_NAME_LENGTH),
      error: null,
    });
    expect(validateLabelName(`  ${'b'.repeat(MAX_LABEL_NAME_LENGTH)}  `)).toEqual({
      valid: true,
      trimmed: 'b'.repeat(MAX_LABEL_NAME_LENGTH),
      error: null,
    });
  });

  it('rejects empty and whitespace-only strings without an error banner', () => {
    expect(validateLabelName('')).toEqual({ valid: false, trimmed: '', error: null });
    expect(validateLabelName('   \t\n  ')).toEqual({ valid: false, trimmed: '', error: null });
  });

  it('rejects disallowed characters after trimming', () => {
    for (const bad of ['prod_1', 'team/ops', 'prod!', 'café', 'foo.bar', 'a\tb']) {
      const result = validateLabelName(bad);
      expect(result.valid).toBe(false);
      expect(result.error).toMatch(/letters, numbers, spaces, and hyphens/i);
    }
  });

  it('rejects trimmed names longer than MAX_LABEL_NAME_LENGTH', () => {
    const tooLong = 'x'.repeat(MAX_LABEL_NAME_LENGTH + 1);
    const result = validateLabelName(tooLong);
    expect(result.valid).toBe(false);
    expect(result.error).toContain(String(MAX_LABEL_NAME_LENGTH));
  });
});
