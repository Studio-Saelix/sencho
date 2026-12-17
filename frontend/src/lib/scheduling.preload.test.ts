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
  vi.restoreAllMocks();
});

const REFUSED = ['0 0 31 2 *', '0 0 30 2 *', '0 0 31 4 *', '0 0 1W * *', '0 0 LW * *', '0 0 * * 5-1', '@reboot'];

describe('before the cron parser has loaded', () => {
  it('still applies the field-count rule and nothing else', async () => {
    const s = await freshScheduling();
    expect(s.getCronError('30 0 3 * * *')).toMatch(/5 fields/);
    expect(s.getCronError('0 0 31 2 *')).toBeNull();
  });

  it.each(REFUSED)('gives a typed %s no description', async (expr) => {
    const s = await freshScheduling();
    expect(s.getCronDraftDescription(expr)).toBe('');
  });

  it('gives a typed valid expression no description until the parser is ready', async () => {
    const s = await freshScheduling();
    expect(s.getCronDraftDescription('0 3 * * *')).toBe('');
  });

  it('describes a stored expression with the plain library', async () => {
    const s = await freshScheduling();
    expect(s.getCronReadOnlyDescription('0 3 * * *')).toMatch(/3:00 AM|03:00 AM/);
    expect(s.getCronReadOnlyDescription('H * * * *')).toBe('Custom schedule');
  });

  it('returns an empty description for blank input on both surfaces', async () => {
    const s = await freshScheduling();
    expect(s.getCronDraftDescription('   ')).toBe('');
    expect(s.getCronReadOnlyDescription('   ')).toBe('');
  });

  it('starts describing and refusing drafts once it has loaded', async () => {
    const s = await freshScheduling();
    await s.loadCronParser();
    expect(s.getCronDraftDescription('0 0 31 2 *')).toBe('Invalid expression');
    expect(s.getCronDraftDescription('0 3 * * *')).toMatch(/3:00 AM|03:00 AM/);
  });
});

describe('when the parser chunk fails to load', () => {
  it('reports a failed state, keeps drafts undescribed and stored schedules described', async () => {
    failImport = true;
    const s = await freshScheduling();
    expect(s.getCronParserStatus()).toBe('idle');
    await expect(s.loadCronParser()).rejects.toThrow();
    expect(s.getCronParserStatus()).toBe('failed');
    expect(s.getCronDraftDescription('0 0 31 2 *')).toBe('');
    expect(s.getCronReadOnlyDescription('0 3 * * *')).toMatch(/3:00 AM|03:00 AM/);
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

  it('reads as loading, not failed, while a retry is in flight, and notifies subscribers', async () => {
    failImport = true;
    const s = await freshScheduling();
    const seen: string[] = [];
    s.subscribeCronParserStatus(() => seen.push(s.getCronParserStatus()));
    await expect(s.loadCronParser()).rejects.toThrow();
    failImport = false;
    const retry = s.loadCronParser();
    expect(s.getCronParserStatus()).toBe('loading');
    await retry;
    expect(seen).toEqual(['loading', 'failed', 'loading', 'ready']);
  });
});

describe('parse cache', () => {
  it('parses the same expression once, including whitespace variants', async () => {
    const s = await freshScheduling();
    const parser = await s.loadCronParser();
    const parse = vi.spyOn(parser.CronExpressionParser, 'parse');
    s.getCronError('0 0 31 2 *');
    s.getCronError('0 0 31 2 *');
    s.getCronError('  0 0 31 2 *  ');
    s.getCronDraftDescription('0 0 31 2 *');
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('stays within its bound across many distinct expressions', async () => {
    const s = await freshScheduling();
    await s.loadCronParser();
    for (let i = 0; i < 450; i++) s.getCronError(`${i % 60} ${Math.floor(i / 60)} * * *`);
    expect(s.getCronErrorCacheSize()).toBeGreaterThan(0);
    expect(s.getCronErrorCacheSize()).toBeLessThanOrEqual(200);
  });
});
