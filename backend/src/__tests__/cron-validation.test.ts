import { describe, it, expect } from 'vitest';
import { validateCronExpression } from '../helpers/cronValidation';

describe('validateCronExpression', () => {
  it.each(['0 3 * * *', '@daily', '0 0 * * 7', '*/15 * * * *', '0 0 L * *', '1/5 * * * *', '0 0 * JAN MON-FRI'])(
    'accepts %s',
    (expr) => {
      expect(validateCronExpression(expr)).toBeNull();
    },
  );

  it('judges the value as given: whitespace around a nickname is refused, around fields is accepted', () => {
    expect(validateCronExpression('@daily ')).toMatch(/^Invalid cron expression: .*alias/i);
    expect(validateCronExpression(' @hourly')).toMatch(/^Invalid cron expression: .*alias/i);
    expect(validateCronExpression('\t@daily ')).toMatch(/^Invalid cron expression: .*alias/i);
    expect(validateCronExpression(' 0 3 * * * ')).toBeNull();
  });

  it('requires a non-empty string', () => {
    expect(validateCronExpression('  ')).toBe('Cron expression is required.');
    expect(validateCronExpression(undefined)).toBe('Cron expression is required.');
  });

  it('rejects a seconds field', () => {
    expect(validateCronExpression('30 0 3 * * *')).toMatch(/5 fields/);
  });

  it.each([
    ['0 0 31 2 *', /day of month/i],
    ['0 0 30 2 *', /day of month/i],
    ['0 0 1W * *', /1W/],
    ['0 0 LW * *', /LW/],
    ['5-1 * * * *', /5-1/],
    ['@reboot', /reb/],
    ['0 24 * * *', /24.*0-23/],
    ['*/0 * * * *', /every 0/],
  ])('refuses %s and names the reason', (expr, reason) => {
    const err = validateCronExpression(expr);
    expect(err).toMatch(/^Invalid cron expression: /);
    expect(err).toMatch(reason);
  });
});
