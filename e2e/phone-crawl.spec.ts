/**
 * Phone hit-area crawl (390px wide).
 *
 * Logs in with the synthetic test admin, seeds a few synthetic stacks and rows,
 * opens the screens listed in phoneCrawlScreens.ts, clicks the non-destructive
 * controls on each (tabs, expanders, menus, dialogs, sheets, popovers), and
 * measures the hit area of every interactive element it meets with
 * elementFromPoint along the element's centre lines. Anything under 44px on
 * either axis fails, listed with its screen, route, selector and size. The only
 * exclusions are the documented ones in phone-crawl.allowlist.json, each with a
 * reason. A control a popover or sheet lies over is counted as covered, not short.
 *
 * Two modes:
 *   - Default (runs in CI): a fixed subset of screens (CI_SCREEN_IDS) at the
 *     default Text size, and a smaller one at the smallest Text size (0.88).
 *   - Full: every route, tab and section. Run it by hand after a phone layout
 *     change and before a release:
 *       PHONE_CRAWL=full npx playwright test e2e/phone-crawl.spec.ts --project=chromium --reporter=list
 *     It takes about 12 minutes. Options (environment variables):
 *       PHONE_CRAWL_ONLY=settings,stack-compose   only screens with these ids or id prefixes
 *       PHONE_CRAWL_TEXT_SCALE=0.88               the whole crawl at the smallest Text size
 *       PHONE_CRAWL_REPORT=/path/report.txt       also write the per-screen table and findings
 *
 * Both modes need the dev servers (backend :1852, frontend :5173), like the rest
 * of the suite. CI starts the backend with the Support card disabled, so the card
 * is only crawled when it is enabled on the backend you point this at.
 */
import { test, expect, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { loginAs } from './helpers';
import { crawl, formatCrawl, loadAllowlist, measureNow } from './phoneCrawl';
import { CI_SCREEN_IDS, crawlScreens, seedCrawlData } from './phoneCrawlScreens';

const FULL = process.env.PHONE_CRAWL === 'full';
/** Screens the smallest-Text-size test covers: the shell, a list row, a sheet and a settings form. */
const SMALL_TEXT_SCREEN_IDS = ['stacks-list', 'settings-webhooks'];

/** Runs the crawl over the chosen screens and fails on anything under 44px. */
async function crawlAndExpectClean(page: Page, ids: readonly string[] | null, scale: number): Promise<void> {
  // The Text size setting scales the root font size; a control sized in rem shrinks with it.
  if (scale !== 1) {
    await page.addInitScript((px) => {
      const style = document.createElement('style');
      style.textContent = `html { font-size: ${px}px !important; }`;
      document.addEventListener('DOMContentLoaded', () => document.head.appendChild(style));
    }, 16 * scale);
  }
  await loginAs(page);
  const cleanup = await seedCrawlData(page);
  try {
    const all = crawlScreens();
    const only = process.env.PHONE_CRAWL_ONLY?.split(',').map((id) => id.trim()).filter(Boolean);
    const screens = only?.length
      ? all.filter((s) => only.some((id) => s.id === id || s.id.startsWith(`${id}-`)))
      : ids
        ? all.filter((s) => ids.includes(s.id))
        : all;
    expect(screens.length).toBeGreaterThan(0);
    const result = await crawl(page, screens, {
      allowlist: loadAllowlist(),
      onScreen: (s) => process.stdout.write(`crawled ${s.screen}: ${s.measured} measured, ${s.clicks} clicks, ${s.findings} under 44\n`),
    });
    const report = formatCrawl(result);
    if (process.env.PHONE_CRAWL_REPORT) writeFileSync(process.env.PHONE_CRAWL_REPORT, `${report}\n`);
    const measured = result.screens.reduce((n, s) => n + s.measured, 0);
    expect(measured, 'the crawl measured too few controls to be the covered surface').toBeGreaterThan(screens.length * 3);
    expect(result.findings, report).toEqual([]);
  } finally {
    await cleanup();
  }
}

test.describe('phone hit-area crawl', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test.setTimeout(FULL ? 45 * 60_000 : 4 * 60_000);

  test(FULL ? 'every screen at 390px has no control under 44px' : 'fixed screens at 390px have no control under 44px', async ({ page }) => {
    await crawlAndExpectClean(page, FULL ? null : CI_SCREEN_IDS, Number(process.env.PHONE_CRAWL_TEXT_SCALE) || 1);
  });

  test('the same holds at the smallest Text size (0.88)', async ({ page }) => {
    test.skip(FULL, 'the full run takes PHONE_CRAWL_TEXT_SCALE=0.88 instead');
    await crawlAndExpectClean(page, SMALL_TEXT_SCREEN_IDS, 0.88);
  });
});

/**
 * The crawl is only worth trusting if it fails on a short control. These run on a
 * static page, so they need no server: each case is a control a finger meets.
 */
test.describe('phone hit-area crawl (measurement)', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  const measure = async (page: Page, html: string) => {
    await page.setContent(`<body style="margin:0">${html}</body>`);
    return measureNow(page, { allowlist: loadAllowlist() });
  };

  test('flags a button under 44px and names it', async ({ page }) => {
    const m = await measure(page, '<button style="display:block;margin:40px;width:120px;height:26px">Short</button>');
    expect(m.bad).toHaveLength(1);
    expect(m.bad[0].name).toBe('Short');
    expect(m.bad[0].height).toBeLessThan(44);
  });

  test('passes a 44px button and a checkbox whose whole label row is 44px', async ({ page }) => {
    const m = await measure(
      page,
      `<button style="display:block;margin:40px;width:120px;height:44px">Tall</button>
       <label style="display:flex;align-items:center;gap:8px;margin:0 40px;width:240px;height:44px"><input type="checkbox" style="width:16px;height:16px" aria-label="Box"><span>Row text</span></label>`,
    );
    expect(m.bad).toEqual([]);
    expect(m.keys.length).toBe(2);
  });

  test('flags a checkbox whose label row is short, even though the label wraps it', async ({ page }) => {
    const m = await measure(
      page,
      '<label style="display:flex;align-items:center;gap:8px;margin:40px;width:240px;height:28px"><input type="checkbox" style="width:16px;height:16px" aria-label="Box"><span>Row text</span></label>',
    );
    expect(m.bad.map((b) => b.name)).toEqual(['Box']);
  });

  test('counts a full-size control that another element covers as covered, not short', async ({ page }) => {
    const m = await measure(
      page,
      `<button style="position:absolute;left:40px;top:100px;width:120px;height:44px">Under</button>
       <div style="position:absolute;left:0;top:120px;width:390px;height:60px;background:#888"></div>`,
    );
    expect(m.bad).toEqual([]);
    expect(m.obscured).toBe(1);
  });

  test('flags a control that a clipping ancestor cuts below 44px', async ({ page }) => {
    const m = await measure(
      page,
      '<div style="margin:40px;height:30px;overflow:hidden"><button style="display:block;width:120px;height:44px">Clipped</button></div>',
    );
    expect(m.bad.map((b) => b.name)).toEqual(['Clipped']);
  });

  test('honours the allowlist: a slider thumb passes through its 44px root, a short root fails', async ({ page }) => {
    const ok = await measure(
      page,
      '<span data-slot="slider" style="display:block;margin:40px;width:200px;height:44px"><span role="slider" aria-label="Level" style="display:block;width:16px;height:16px;margin:14px"></span></span>',
    );
    expect(ok.bad).toEqual([]);
    const short = await measure(
      page,
      '<span data-slot="slider" style="display:block;margin:40px;width:200px;height:20px"><span role="slider" aria-label="Level" style="display:block;width:16px;height:16px;margin:2px"></span></span>',
    );
    expect(short.bad.map((b) => b.name)).toEqual(['Level']);
  });

  test('a control that passed earlier is skipped only when it is the same size: a short control with the same name is still flagged', async ({ page }) => {
    const first = await measure(page, '<button style="display:block;margin:40px;width:120px;height:44px">Edit</button>');
    expect(first.bad).toEqual([]);
    expect(first.passed.length).toBe(1);

    await page.setContent('<body style="margin:0"><button style="display:block;margin:40px;width:120px;height:20px">Edit</button></body>');
    const later = await measureNow(page, { allowlist: loadAllowlist(), skip: first.passed });
    expect(later.bad.map((b) => b.name)).toEqual(['Edit']);
    expect(later.bad[0].height).toBeLessThan(44);

    // The identical full-size control is not walked a second time, but still counts as measured.
    await page.setContent('<body style="margin:0"><button style="display:block;margin:40px;width:120px;height:44px">Edit</button></body>');
    const same = await measureNow(page, { allowlist: loadAllowlist(), skip: first.passed });
    expect(same.bad).toEqual([]);
    expect(same.keys.length).toBe(1);
    expect(same.passed).toEqual([]);
  });

  test('a passed control is measured again when a clipping ancestor cuts it in a later state', async ({ page }) => {
    const first = await measure(page, '<button style="display:block;margin:40px;width:120px;height:44px">Update</button>');
    expect(first.bad).toEqual([]);
    await page.setContent(
      '<body style="margin:0"><div style="margin:40px;height:30px;overflow:hidden"><button style="display:block;width:120px;height:44px">Update</button></div></body>',
    );
    const later = await measureNow(page, { allowlist: loadAllowlist(), skip: first.passed });
    expect(later.bad.map((b) => b.name)).toEqual(['Update']);
  });

  test('the allowlist documents a reason for every exception', () => {
    const list = loadAllowlist();
    expect(list.length).toBeGreaterThan(0);
    for (const entry of list) {
      expect(entry.reason.length, entry.id).toBeGreaterThan(20);
      expect(['exclude', 'through']).toContain(entry.kind);
    }
  });
});
