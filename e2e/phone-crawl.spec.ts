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
 * A clean report must mean every screen was really reached, so the run also fails when a
 * screen does not open (its ready element never shows, or the app sends it to another
 * route) or when a screen measures no control at all. The failure names the screen and
 * the step. A screen that legitimately has nothing to measure needs an entry in the
 * "emptyScreens" list of phone-crawl.allowlist.json, with a reason.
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
import { crawl, formatCrawl, loadAllowlist, loadEmptyScreens, measureNow, type CrawlScreen } from './phoneCrawl';
import { CI_SCREEN_IDS, crawlScreens, openRoute, seedCrawlData } from './phoneCrawlScreens';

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
      emptyScreens: loadEmptyScreens(),
      onScreen: (s) => process.stdout.write(`crawled ${s.screen}: ${s.measured} measured, ${s.clicks} clicks, ${s.findings} under 44\n`),
    });
    const report = formatCrawl(result);
    if (process.env.PHONE_CRAWL_REPORT) writeFileSync(process.env.PHONE_CRAWL_REPORT, `${report}\n`);
    const measured = result.screens.reduce((n, s) => n + s.measured, 0);
    expect(measured, 'the crawl measured too few controls to be the covered surface').toBeGreaterThan(screens.length * 3);
    // A screen that did not open, or measured nothing, fails the run even when no control is short.
    expect(result.failures, report).toEqual([]);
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
    for (const entry of loadEmptyScreens()) {
      expect(entry.reason.length, entry.id).toBeGreaterThan(20);
    }
  });
});

/**
 * The run must not be green because a screen never opened. These drive crawl() and
 * openRoute() with a fake page, so they need no browser or server.
 */
test.describe('phone hit-area crawl (guard against unopened screens)', () => {
  const measurePage = (keys: string[], route = '/nodes/local/x') => ({ keys, passed: keys, bad: [], obscured: 0, route });

  /** The calls crawl() makes on a screen that does not explore: the settle wait and the measurement. */
  const fakePage = (measure: () => ReturnType<typeof measurePage>): Page =>
    ({
      waitForTimeout: async () => undefined,
      evaluate: async (_fn: unknown, arg: unknown) => (arg && typeof arg === 'object' && 'flagBelow' in arg ? measure() : undefined),
    }) as unknown as Page;

  const screen = (id: string, open: CrawlScreen['open'] = async () => undefined): CrawlScreen => ({ id, open, explore: false });
  const run = (screens: CrawlScreen[], measure: () => ReturnType<typeof measurePage>, emptyScreens: { id: string; reason: string }[] = []) =>
    crawl(fakePage(measure), screens, { allowlist: [], emptyScreens, settleMs: 0 });

  test('a screen whose open step throws fails the run, naming the screen and the step', async () => {
    const result = await run(
      [screen('settings-webhooks', async () => { throw new Error('/nodes/local/settings/webhooks: the ready element was not visible within 15s'); })],
      () => measurePage(['a']),
    );
    expect(result.screens[0].opened).toBe(false);
    expect(result.failures).toEqual([
      { screen: 'settings-webhooks', step: 'open', message: '/nodes/local/settings/webhooks: the ready element was not visible within 15s' },
    ]);
    const report = formatCrawl(result);
    expect(report).toContain('settings-webhooks :: step "open" :: /nodes/local/settings/webhooks');
    expect(report).toContain('settings-webhooks | NO |');
  });

  test('a screen that opens but measures 0 controls fails the run', async () => {
    const result = await run([screen('networking')], () => measurePage([]));
    expect(result.screens[0].opened).toBe(true);
    expect(result.failures.map((f) => [f.screen, f.step])).toEqual([['networking', 'open']]);
    expect(result.failures[0].message).toContain('measured 0 controls');
  });

  test('an allowlisted empty screen passes, and a different empty screen still fails', async () => {
    const reason = 'The screen is intentionally blank on this synthetic profile, so there is no control to measure.';
    const result = await run([screen('blank-ok'), screen('blank-bad')], () => measurePage([]), [{ id: 'blank-ok', reason }]);
    expect(result.failures.map((f) => f.screen)).toEqual(['blank-bad']);
  });

  test('a screen that measures controls has no failure', async () => {
    const result = await run([screen('home')], () => measurePage(['button|Edit']));
    expect(result.failures).toEqual([]);
    expect(result.screens[0].opened).toBe(true);
  });

  const fakeRoutePage = (url: string, _ready: "shows" | "never"): Page =>
    ({
      goto: async () => undefined,
      url: () => url,
    }) as unknown as Page;
  const readyLocator = (kind: 'shows' | 'never') => () =>
    ({ first: () => ({ waitFor: async () => { if (kind === 'never') throw new Error('Timeout 15000ms exceeded'); } }) }) as never;

  test('openRoute throws when the ready element never shows, naming the route', async () => {
    await expect(openRoute(fakeRoutePage('http://x/nodes/local/fleet', 'never'), '/nodes/local/fleet/snapshots', readyLocator('never'))).rejects.toThrow(
      '/nodes/local/fleet/snapshots: the ready element was not visible within 15s (page is at /nodes/local/fleet)',
    );
  });

  test('openRoute throws when the app sends the screen to another route', async () => {
    await expect(openRoute(fakeRoutePage('http://x/nodes/local/fleet', 'shows'), '/nodes/local/fleet/snapshots', readyLocator('shows'))).rejects.toThrow(
      '/nodes/local/fleet/snapshots: landed on /nodes/local/fleet, expected /nodes/local/fleet/snapshots',
    );
  });

  test('openRoute passes when the ready element shows on the requested route', async () => {
    await openRoute(fakeRoutePage('http://x/nodes/local/settings/webhooks', 'shows'), '/nodes/local/settings/webhooks', readyLocator('shows'));
  });
});
