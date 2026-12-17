import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Scheduling = typeof import('./scheduling');

let failImport = false;

async function freshScheduling(): Promise<Scheduling> {
  vi.resetModules();
  vi.doMock('cron-parser', async () => {
    if (failImport) throw new Error('Failed to fetch dynamically imported module');
    return await vi.importActual<typeof import('cron-parser')>('cron-parser');
  });
  return import('./scheduling');
}

beforeEach(() => {
  failImport = false;
});

afterEach(() => {
  vi.doUnmock('cron-parser');
});

describe('before the cron parser has loaded', () => {
  it('still applies the field-count rule', async () => {
    const s = await freshScheduling();
    expect(s.getCronError('30 0 3 * * *')).toMatch(/5 fields/);
    expect(s.getCronError('0 0 31 2 *')).toBeNull();
  });

  it('describes with the plain description library instead of going blank', async () => {
    const s = await freshScheduling();
    expect(s.getCronDescription('0 3 * * *')).toMatch(/3:00 AM|03:00 AM/);
  });

  it('never describes a seconds-field expression', async () => {
    const s = await freshScheduling();
    expect(s.getCronDescription('30 0 3 * * *')).toBe('Invalid expression');
  });

  it('returns an empty description for blank input', async () => {
    const s = await freshScheduling();
    expect(s.getCronDescription('')).toBe('');
    expect(s.getCronDescription('   ')).toBe('');
  });

  it('stops describing an expression the parser refuses once it has loaded', async () => {
    const s = await freshScheduling();
    await s.loadCronParser();
    expect(s.getCronDescription('0 0 31 2 *')).toBe('Invalid expression');
    expect(s.getCronDescription('')).toBe('');
    expect(s.getCronDescription('   ')).toBe('');
  });
});

describe('when the parser chunk fails to load', () => {
  it('reports a failed state and keeps the permissive preview', async () => {
    failImport = true;
    const s = await freshScheduling();
    expect(s.getCronParserStatus()).toBe('idle');
    await expect(s.loadCronParser()).rejects.toThrow();
    expect(s.getCronParserStatus()).toBe('failed');
    expect(s.getCronDescription('0 3 * * *')).toMatch(/3:00 AM|03:00 AM/);
    expect(s.getCronError('0 0 31 2 *')).toBeNull();
  });

  it('retries on the next call instead of caching the rejection', async () => {
    failImport = true;
    const s = await freshScheduling();
    await expect(s.loadCronParser()).rejects.toThrow();
    failImport = false;
    await expect(s.loadCronParser()).resolves.toBeTruthy();
    expect(s.getCronParserStatus()).toBe('ready');
    expect(s.getCronError('0 0 31 2 *')).toMatch(/^Invalid cron expression: /);
  });
});
