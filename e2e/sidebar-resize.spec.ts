/**
 * Desktop shell: resizable stacks sidebar journeys.
 *
 * Covers the Resizable default, a saved Fixed choice surviving (no separator,
 * 256px pane), switching to Resizable with drag + keyboard resize, one preference write per drag (release is the
 * persistence boundary), viewport clamping without persisting the clamped
 * width, the targeted sidebar reset (mode + width only; other appearance
 * values survive), account scoping, and the mobile layout showing no handle.
 *
 * Seeding uses the shared preference helpers; drag writes are asserted on the
 * network (PUT /api/user-preferences/appearance) because the 400ms debounce
 * makes DOM-only timing flaky. The tests run serially and hand state to each
 * other deliberately: the keyboard test starts from the 320px the drag test
 * committed, and later tests re-seed a known document before asserting.
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { loginAs, waitForShellReady, TEST_PASSWORD } from './helpers';
import {
  APPEARANCE_DOC, adminApiContext, currentUserId, disposePrefUser, getPreferences, putDomain,
  seedPrefUser,
} from './preferences-helpers';

const SUITE_USER = 'sidebar-resize-e2e';

/** The sidebar pane; rendered only on desktop in Resizable mode. */
function pane(page: Page) {
  return page.getByTestId('sidebar-resize-pane');
}
/** The draggable separator handle; rendered only on desktop in Resizable mode. */
function separator(page: Page) {
  return page.getByTestId('sidebar-resize-separator');
}

/** Navigate to Settings > Appearance (desktop path via the profile menu). */
async function openAppearanceSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: /profile/i }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sidebar layout' })).toBeVisible();
}

function sidebarModeOption(page: Page, name: 'Fixed' | 'Resizable') {
  return page.getByRole('radiogroup', { name: 'Sidebar mode' }).getByRole('radio', { name });
}

/**
 * Poll the server-side appearance document until it matches, so the sync
 * bus's debounce and any request ordering cannot produce a fixed-sleep race.
 * Retries cover 429s from the shared per-minute limiter.
 */
async function expectStoredAppearance(
  request: APIRequestContext,
  userId: number,
  expected: Record<string, unknown>,
): Promise<void> {
  await expect.poll(async () => {
    const rows = await getPreferences(request, userId);
    return rows.preferences.appearance?.data ?? null;
  }, { timeout: 15_000 }).toMatchObject(expected);
}

test.describe('Resizable stacks sidebar', () => {
  test.describe.configure({ mode: 'serial' });

  let prefUser: Awaited<ReturnType<typeof seedPrefUser>> | undefined;
  let admin: Awaited<ReturnType<typeof adminApiContext>> | undefined;

  test.beforeAll(async () => {
    prefUser = await seedPrefUser(SUITE_USER, TEST_PASSWORD, 'viewer');
    admin = await adminApiContext();
    // The tests run serially and share one account, so a retried run can
    // leave a stale Resizable row from a previous pass; save a Fixed choice so
    // the first test always starts from the suite baseline.
    await putDomain(prefUser.request, prefUser.userId, 'appearance', APPEARANCE_DOC);
  });

  test.afterAll(async () => {
    await disposePrefUser(prefUser, admin);
  });

  test('a saved Fixed choice is kept: no separator and the pane is absent', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAs(page, SUITE_USER, TEST_PASSWORD, { viewerSafe: true });
    await waitForShellReady(page);
    await expect(separator(page)).toHaveCount(0);
    await expect(pane(page)).toHaveCount(0);
    await context.close();
  });

  test('switching from Fixed through Settings shows the separator and one PUT lands', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAs(page, SUITE_USER, TEST_PASSWORD, { viewerSafe: true });
    await waitForShellReady(page);

    const puts: { body: Record<string, unknown> }[] = [];
    page.on('request', (req) => {
      if (req.method() === 'PUT' && req.url().includes('/api/user-preferences/appearance')) {
        puts.push({ body: req.postDataJSON() as Record<string, unknown> });
      }
    });

    await openAppearanceSettings(page);
    await sidebarModeOption(page, 'Resizable').click();
    await expect(separator(page)).toBeVisible();

    const paneBox = await pane(page).boundingBox();
    const tickerBox = await page.getByTestId('activity-ticker').boundingBox();
    expect(paneBox).not.toBeNull();
    expect(tickerBox).not.toBeNull();
    expect(Math.abs(
      paneBox!.y + paneBox!.height - tickerBox!.y - tickerBox!.height,
    )).toBeLessThan(1);

    // Poll the captured requests rather than trusting the flush window: the
    // debounce only guarantees the PUT is late, never that it arrived early.
    await expect.poll(() => puts.filter((p) => p.body.sidebarMode === 'resizable').length).toBe(1);
    const writes = puts.filter((p) => p.body.sidebarMode === 'resizable');
    expect(writes[0].body.sidebarMode).toBe('resizable');
    expect(writes[0].body.sidebarWidth).toBe(256);

    // The serial tests hand state to each other, so prove the write actually
    // reached the server before this context closes: a captured request is
    // not a persisted one, and the next test hydrates from the server.
    await expectStoredAppearance(page.request, prefUser!.userId,
      { sidebarMode: 'resizable', sidebarWidth: 256 });

    await context.close();
  });

  test('dragging the separator resizes, persists after reload, and writes exactly once', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAs(page, SUITE_USER, TEST_PASSWORD, { viewerSafe: true });
    await waitForShellReady(page);

    let putCount = 0;
    page.on('request', (req) => {
      if (req.method() === 'PUT' && req.url().includes('/api/user-preferences/appearance')
        && (req.postDataJSON() as Record<string, unknown>).sidebarWidth !== undefined) {
        putCount += 1;
      }
    });

    const box = await separator(page).boundingBox();
    expect(box).not.toBeNull();
    const startX = box!.x + box!.width / 2;
    const startY = box!.y + box!.height / 2;

    // Drag right by 64px: release is the persistence boundary, so no PUT may
    // fire while the pointer is still down.
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 32, startY, { steps: 4 });
    await page.mouse.move(startX + 64, startY, { steps: 4 });
    expect(putCount).toBe(0);
    await page.mouse.up();
    await expect.poll(() => putCount).toBe(1);

    const widthDuringDrag = 256 + 64;
    await expect
      .poll(async () => parseInt(await pane(page).evaluate((el: HTMLElement) => el.style.width), 10))
      .toBe(widthDuringDrag);

    // The committed width survives a reload (server-backed preference).
    await page.reload();
    await waitForShellReady(page);
    await expect(pane(page)).toHaveAttribute('style', /width: 320px/);

    await context.close();
  });

  test('keyboard resize commits per key press', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAs(page, SUITE_USER, TEST_PASSWORD, { viewerSafe: true });
    await waitForShellReady(page);
    await expect(pane(page)).toHaveAttribute('style', /width: 320px/);

    await separator(page).focus();
    const before = Number(await pane(page).evaluate((el: HTMLElement) => parseInt(el.style.width, 10)));
    await page.keyboard.press('ArrowRight');
    await expect(pane(page)).toHaveAttribute('style', /width: 328px/);
    expect(before).toBe(320);
    await separator(page).focus();
    await page.keyboard.press('Home');
    await expect(pane(page)).toHaveAttribute('style', /width: 248px/);

    // Leave a comfortable width for the clamp and retention tests.
    await separator(page).focus();
    await page.keyboard.press('End');
    await expect(separator(page)).toHaveAttribute('aria-valuemax', '440');
    await expect(pane(page)).toHaveAttribute('style', /width: 440px/);

    // Same boundary proof as above: the clamp test below starts a fresh
    // context and hydrates from the server, so the keyboard commits must
    // have landed there first.
    await expectStoredAppearance(page.request, prefUser!.userId, { sidebarWidth: 440 });

    await context.close();
  });

  test('dragging past the viewport bound clamps live without persisting the clamp', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.setViewportSize({ width: 900, height: 800 });
    await loginAs(page, SUITE_USER, TEST_PASSWORD, { viewerSafe: true });
    await waitForShellReady(page);

    // effectiveMax = 900 - 560 (workspace) - 12 (handle) = 328, even though the
    // stored preference says 440. The clamp is viewport-derived, not persisted.
    await expect(pane(page)).toHaveAttribute('style', /width: 328px/);
    await expect(separator(page)).toHaveAttribute('aria-valuemax', '328');

    await expectStoredAppearance(page.request, prefUser!.userId, { sidebarWidth: 440 });

    // Dragging into the bound stops there and still persists the clamped value
    // the user actually landed on.
    const box = await separator(page).boundingBox();
    expect(box).not.toBeNull();
    const startX = box!.x + box!.width / 2;
    const startY = box!.y + box!.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 120, startY, { steps: 4 });
    await page.mouse.up();

    await expect(pane(page)).toHaveAttribute('style', /width: 328px/);
    await expectStoredAppearance(page.request, prefUser!.userId, { sidebarWidth: 328 });

    await context.close();
  });

  test('Fixed retains the width; returning to Resizable restores it', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAs(page, SUITE_USER, TEST_PASSWORD, { viewerSafe: true });
    await waitForShellReady(page);

    // Seed a known preferred width so the retained value is deterministic
    // regardless of what the clamp test committed before this test.
    await putDomain(page.request, prefUser!.userId, 'appearance',
      { ...APPEARANCE_DOC, sidebarMode: 'resizable', sidebarWidth: 440 });
    await page.reload();
    await waitForShellReady(page);
    // Confirm the seeded value actually hydrated before touching the mode
    // radio: clicking Fixed while the shell still holds a stale local width
    // would persist that stale value instead of the seeded one.
    await expect(pane(page)).toHaveAttribute('style', /width: 440px/);

    await openAppearanceSettings(page);
    await sidebarModeOption(page, 'Fixed').click();
    await expect(separator(page)).toHaveCount(0);
    await expect(pane(page)).toHaveCount(0);

    // Fixed keeps the preferred width in the stored document.
    await expectStoredAppearance(page.request, prefUser!.userId,
      { sidebarMode: 'fixed', sidebarWidth: 440 });

    // Back to Resizable: the retained width applies again (the default
    // viewport allows it, so no clamp rewrites it).
    await sidebarModeOption(page, 'Resizable').click();
    await expect(pane(page)).toBeVisible();
    await expect(pane(page)).toHaveAttribute('style', /width: 440px/);

    // The next test hydrates from the server, so prove the mode switch (and
    // the width it kept) reached storage before this context closes.
    await expectStoredAppearance(page.request, prefUser!.userId,
      { sidebarMode: 'resizable', sidebarWidth: 440 });

    await context.close();
  });

  test('targeted reset restores Resizable + default width and leaves theme/density untouched', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAs(page, SUITE_USER, TEST_PASSWORD, { viewerSafe: true });
    await waitForShellReady(page);

    // Seed appearance values that differ from the defaults on every axis the
    // reset must not touch (theme, density) plus the sidebar fields it must.
    // A default-valued seed would make "untouched" vacuous.
    const userId = await currentUserId(page.request);
    await putDomain(page.request, userId, 'appearance',
      { ...APPEARANCE_DOC, theme: 'oled', density: 'compact', sidebarMode: 'resizable', sidebarWidth: 400 });
    await page.reload();
    await waitForShellReady(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'oled');

    await openAppearanceSettings(page);
    await page.getByRole('button', { name: 'Reset sidebar layout' }).click();

    await expect(page.locator('html')).toHaveAttribute('data-theme', 'oled');
    await expect(separator(page)).toBeVisible();
    await expect(pane(page)).toHaveAttribute('style', /width: 256px/);

    await expectStoredAppearance(page.request, prefUser!.userId, {
      sidebarMode: 'resizable', sidebarWidth: 256, theme: 'oled', density: 'compact',
    });

    await context.close();
  });

  test('each account keeps its own layout: no leakage across users', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAs(page, SUITE_USER, TEST_PASSWORD, { viewerSafe: true });
    await waitForShellReady(page);

    // Contrast the two storage states: a fresh account has no appearance row
    // (Resizable at the default width), and the suite account's row is re-seeded
    // below with a non-default width so the contrast is observable. Neither
    // account's values reach the other's shell.
    const second = await seedPrefUser('sidebar-resize-e2e-2', TEST_PASSWORD, 'viewer');
    try {
      // Give the suite account a non-default layout so the fresh account's
      // defaults are provably its own, not leakage that happens to match.
      await putDomain(page.request, prefUser!.userId, 'appearance',
        { ...APPEARANCE_DOC, sidebarMode: 'resizable', sidebarWidth: 440 });
      await page.reload();
      await waitForShellReady(page);
      await expect(pane(page)).toHaveAttribute('style', /width: 440px/);

      const contextB = await browser.newContext();
      const pageB = await contextB.newPage();
      await loginAs(pageB, 'sidebar-resize-e2e-2', TEST_PASSWORD, { viewerSafe: true });
      await waitForShellReady(pageB);
      await expect(separator(pageB)).toBeVisible();
      await expect(pane(pageB)).toHaveAttribute('style', /width: 256px/);
      await contextB.close();

      // The suite account's row still carries its own values afterwards.
      await expectStoredAppearance(page.request, prefUser!.userId,
        { sidebarMode: 'resizable', sidebarWidth: 440 });
    } finally {
      const adminCtx = await adminApiContext();
      await disposePrefUser(second, adminCtx);
    }
    await context.close();
  });

  test('dragging the stack list scrollbar scrolls the list and keeps the width', async ({ browser }) => {
    const stackNames = Array.from({ length: 12 }, (_, i) => `sidebar-scroll-e2e-${i}`);
    // A short viewport so a dozen stacks overflow the list.
    const context = await browser.newContext({ viewport: { width: 1280, height: 500 } });
    try {
      for (const stackName of stackNames) {
        await admin!.delete(`/api/stacks/${stackName}`);
        const created = await admin!.post('/api/stacks', { data: { stackName } });
        expect(created.ok()).toBe(true);
      }
      await putDomain(prefUser!.request, prefUser!.userId, 'appearance',
        { ...APPEARANCE_DOC, sidebarMode: 'resizable', sidebarWidth: 256 });
      const page = await context.newPage();
      await loginAs(page, SUITE_USER, TEST_PASSWORD, { viewerSafe: true });
      await waitForShellReady(page);

      const list = pane(page).locator('[data-radix-scroll-area-viewport]');
      await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
      await list.hover();
      const scrollbar = pane(page).locator('[data-orientation="vertical"]');
      const bar = await scrollbar.boundingBox();
      const thumb = await scrollbar.locator('> div').boundingBox();
      expect(bar).not.toBeNull();
      expect(thumb).not.toBeNull();

      // Grab the thumb by its right side, the part nearest the sidebar divider.
      const x = bar!.x + bar!.width - 2;
      const y = thumb!.y + thumb!.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 6, y + 60, { steps: 4 });
      await page.mouse.up();

      await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      await expect(pane(page)).toHaveAttribute('style', /width: 256px/);
    } finally {
      await context.close();
      for (const stackName of stackNames) await admin!.delete(`/api/stacks/${stackName}`);
    }
  });

  test('mobile viewport shows no handle and unchanged layout', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    // Authenticate while the role-independent desktop readiness probe is
    // available, then switch the same page to the phone viewport.
    await loginAs(page, SUITE_USER, TEST_PASSWORD, { viewerSafe: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole('navigation', { name: 'Primary mobile' })).toBeVisible({ timeout: 15_000 });
    await expect(separator(page)).toHaveCount(0);
    await expect(pane(page)).toHaveCount(0);
    await expect(page.locator('[data-sn-chrome="sidebar"]')).toBeVisible();
    await context.close();
  });
});
