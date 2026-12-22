/**
 * Phone hit-target check.
 *
 * At a 390px viewport (below the md breakpoint) every tappable control on the
 * covered screens has a live hit area of at least 44 x 44 CSS pixels,
 * pseudo-element layers included. The measurement runs in the browser
 * (see hitTarget.ts); jsdom cannot lay anything out, and a class string is a
 * claim, not a measurement.
 *
 * The fixture tests prove the check itself: it must fail on a control whose
 * pseudo-element was sized against the wrong box.
 */
import { test, expect, type Locator, type Page } from '@playwright/test';
import { loginAs, waitForStacksLoaded } from './helpers';
import { formatViolations, measureHitTargets, MIN_HIT_PX, PHONE_VIEWPORT } from './hitTarget';
import {
  ADJACENT_EXTENDED_OVERLAP_ALLOWED,
  CORRECT_PSEUDO_HIT_TARGET,
  EXTENDED_COVERS_NEIGHBOUR,
  SHORT_PLAIN_HIT_TARGET,
  SHORT_PSEUDO_HIT_TARGET,
} from './hitTargetFixtures';

const STACK = 'hit-target-check';

async function expectNoViolations(page: Page, minimumControls: number): Promise<void> {
  const report = await measureHitTargets(page);
  expect(report.measured.length, 'the screen exposed too few controls to be the covered surface').toBeGreaterThanOrEqual(
    minimumControls,
  );
  expect(report.violations, formatViolations(report)).toEqual([]);
}

test.describe('hit-target check (fixtures)', () => {
  test.use({ viewport: PHONE_VIEWPORT });

  test('passes a pseudo-element control centred in its padding box', async ({ page }) => {
    await page.setContent(CORRECT_PSEUDO_HIT_TARGET);
    const report = await measureHitTargets(page);
    expect(report.measured).toHaveLength(1);
    const [m] = report.measured;
    expect(m.usesPseudo).toBe(true);
    expect(m.own.width).toBe(16);
    expect(m.effective.width).toBeCloseTo(MIN_HIT_PX, 2);
    expect(m.effective.height).toBeCloseTo(MIN_HIT_PX, 2);
    expect(report.violations).toEqual([]);
  });

  test('fails a pseudo-element control sized against the border box (2px short)', async ({ page }) => {
    await page.setContent(SHORT_PSEUDO_HIT_TARGET);
    const report = await measureHitTargets(page);
    const [m] = report.measured;
    expect(m.usesPseudo).toBe(true);
    // The class "claims" 44 (16 + 2 x 14) but the live box is 14 + 2 x 14.
    expect(m.effective.width).toBeCloseTo(42, 2);
    expect(m.effective.height).toBeCloseTo(42, 2);
    expect(report.violations.map((v) => v.kind)).toEqual(['too-small']);
    expect(report.violations[0].detail).toContain('42.00 x 42.00');
  });

  test('fails a plain control with no pseudo-element that is under 44px', async ({ page }) => {
    await page.setContent(SHORT_PLAIN_HIT_TARGET);
    const report = await measureHitTargets(page);
    expect(report.violations.map((v) => v.kind)).toEqual(['too-small']);
    expect(report.violations[0].detail).toContain('36.00 x 36.00');
  });

  test('allows extended hit areas to overlap each other', async ({ page }) => {
    await page.setContent(ADJACENT_EXTENDED_OVERLAP_ALLOWED);
    const report = await measureHitTargets(page);
    expect(report.measured).toHaveLength(2);
    expect(report.violations).toEqual([]);
  });

  test('fails an extended hit area that covers a neighbour visible box', async ({ page }) => {
    await page.setContent(EXTENDED_COVERS_NEIGHBOUR);
    const report = await measureHitTargets(page);
    expect(report.violations.length).toBeGreaterThan(0);
    expect(report.violations.every((v) => v.kind === 'overlaps-visible-box')).toBe(true);
  });
});

test.describe('hit-target check (phone screens)', () => {
  test.use({ viewport: PHONE_VIEWPORT });

  test('sign-in screen: inputs, Stay signed in checkbox and submit are 44px', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#password')).toBeVisible();
    await expect(page.getByRole('checkbox', { name: /stay signed in/i })).toBeVisible();
    // Controls expected: username, password, checkbox, submit.
    await expectNoViolations(page, 4);
    // The checkbox is the pseudo-element case: 16px visible, 44px effective.
    const report = await measureHitTargets(page);
    const checkbox = report.measured.find((m) => m.label.includes('role=checkbox'));
    expect(checkbox?.usesPseudo).toBe(true);
    expect(checkbox?.own.width).toBe(16);
    expect(checkbox?.effective.width).toBeCloseTo(MIN_HIT_PX, 1);
    expect(checkbox?.effective.height).toBeCloseTo(MIN_HIT_PX, 1);
  });

  test('stacks screen: masthead, list actions and filters are 44px', async ({ page }) => {
    await loginAs(page);
    await page.evaluate(async (name) => {
      await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      await fetch('/api/stacks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ stackName: name }),
      });
    }, STACK);
    try {
      await page.reload();
      await waitForStacksLoaded(page);
      await expect(page.getByRole('button', { name: 'More destinations' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Create Stack' })).toBeVisible();
      await expectNoViolations(page, 8);
    } finally {
      await page.evaluate(async (name) => {
        await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, STACK);
    }
  });

  test('stacks screen in bulk-select mode: row checkboxes are 44px', async ({ page }) => {
    await loginAs(page);
    await page.evaluate(async (name) => {
      await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      await fetch('/api/stacks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ stackName: name }),
      });
    }, STACK);
    try {
      await page.reload();
      await waitForStacksLoaded(page);
      const bulkToggle = page.locator('button[aria-pressed]').filter({ has: page.locator('.lucide-layout-list') });
      await bulkToggle.click();
      await expect(bulkToggle).toHaveAttribute('aria-pressed', 'true');
      const checkbox = page.getByRole('checkbox', { name: `Select ${STACK}` });
      await expect(checkbox).toBeVisible();
      // The row checkbox is a pseudo-element case: the visible box stays small
      // and the list edge must not clip the 44px layer.
      const report = await measureHitTargets(page);
      const measured = report.measured.find((m) => m.label.includes(`Select ${STACK}`));
      expect(measured?.usesPseudo).toBe(true);
      const size = `${measured?.effective.width.toFixed(2)} x ${measured?.effective.height.toFixed(2)}`;
      expect(measured?.effective.width, `row checkbox hit area ${size}, expected ${MIN_HIT_PX} x ${MIN_HIT_PX}`).toBeGreaterThanOrEqual(MIN_HIT_PX - 0.01);
      expect(measured?.effective.height, `row checkbox hit area ${size}, expected ${MIN_HIT_PX} x ${MIN_HIT_PX}`).toBeGreaterThanOrEqual(MIN_HIT_PX - 0.01);
      expect(report.violations, formatViolations(report)).toEqual([]);
    } finally {
      await page.evaluate(async (name) => {
        await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, STACK);
    }
  });

  test('stack editor: Compose and .env tabs and save actions are 44px', async ({ page }) => {
    await loginAs(page);
    await page.evaluate(async (name) => {
      await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      await fetch('/api/stacks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ stackName: name }),
      });
    }, STACK);
    try {
      await page.reload();
      await waitForStacksLoaded(page);
      await page.getByText(STACK).first().click();
      await page.getByRole('tab', { name: /compose/i }).first().click();
      await page.getByRole('button', { name: /edit compose/i }).click();
      await expect(page.getByRole('tab', { name: '.env' })).toBeVisible();
      await expectNoViolations(page, 8);
      await page.getByRole('tab', { name: '.env' }).click();
      await expectNoViolations(page, 8);
    } finally {
      await page.evaluate(async (name) => {
        await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, STACK);
    }
  });

  test('Support Sencho card: dismiss, open and snooze actions are 44px', async ({ page }) => {
    const supportState = (userId: number) => ({
      userId, campaignId: 'hit-target', enabled: true, eligible: true, eligibleAt: 1, status: 'active',
      promptCount: 1, displayCount: 1, promptActive: true, promptId: 'prompt-1', promptDue: true,
      lastPromptAt: 1, nextPromptAt: null, suppressionUntil: null, optedOutAt: null, selfReportedAt: null,
      revision: 1, repositoryUrl: 'https://github.com/Studio-Saelix/sencho', manual: false,
    });
    await page.route('**/api/community-support/state*', async (route) => {
      const userId = Number(new URL(route.request().url()).searchParams.get('expectedUserId') ?? 1);
      await route.fulfill({ json: supportState(userId) });
    });
    // The card reserves its display through /shown; serve the same state so no
    // real campaign row is written.
    await page.route('**/api/community-support/shown*', async (route) => {
      const body = route.request().postDataJSON() as { expectedUserId?: number } | null;
      await route.fulfill({ json: { ok: true, state: supportState(body?.expectedUserId ?? 1) } });
    });
    await loginAs(page);
    const card = page.getByTestId('community-support-card');
    await expect(card).toBeVisible();
    const report = await measureHitTargets(page, { rootSelector: '[data-testid="community-support-card"]' });
    // Dismiss, Open on GitHub, Maybe later, Don't show again.
    expect(report.measured.length).toBeGreaterThanOrEqual(4);
    expect(report.violations, formatViolations(report)).toEqual([]);
  });

  test('settings: the list and the Appearance section are 44px', async ({ page }) => {
    await loginAs(page);
    await page.getByRole('button', { name: /settings/i }).first().click();
    await expect(page.getByTestId('mobile-settings-list')).toBeVisible();
    await expectNoViolations(page, 20);
    await page.getByTestId('mobile-settings-list').getByRole('button', { name: /appearance/i }).click();
    await expect(page.getByRole('radiogroup', { name: 'Accent' })).toBeVisible();
    await expectNoViolations(page, 20);
  });

  test('settings: an ON/OFF switch keeps its width when toggled', async ({ page }) => {
    await loginAs(page);
    await page.getByRole('button', { name: /settings/i }).first().click();
    await page.getByTestId('mobile-settings-list').getByRole('button', { name: /appearance/i }).click();
    const toggle = page.getByRole('switch', { name: 'Reduced motion' });
    await toggle.scrollIntoViewIfNeeded();
    const widthOf = async () => (await toggle.boundingBox())?.width ?? 0;
    const before = await widthOf();
    expect(before).toBeGreaterThanOrEqual(60);
    await toggle.click();
    await expect.poll(widthOf).toBe(before);
    await toggle.click();
    await expect.poll(widthOf).toBe(before);
  });

  test('notification route and mute rule switches, Appearance slider and label swatch have a 44px hit area', async ({ page }) => {
    await loginAs(page);
    // What a finger reaches: walk outwards from the centre with elementFromPoint,
    // so a CSS transform that shrinks the element shows up as a smaller area.
    const hitSize = (locator: Locator) =>
      locator.evaluate((el) => {
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        const own = (n: Element | null) => !!n && (n === el || el.contains(n));
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        let x0 = Math.floor(cx);
        let x1 = x0;
        while (x0 > 0 && x1 - x0 < 80 && own(document.elementFromPoint(x0 - 1, cy))) x0 -= 1;
        while (x1 < innerWidth - 1 && x1 - Math.floor(cx) < 80 && own(document.elementFromPoint(x1 + 1, cy))) x1 += 1;
        let y0 = Math.floor(cy);
        let y1 = y0;
        while (y0 > 0 && y1 - y0 < 80 && own(document.elementFromPoint(cx, y0 - 1))) y0 -= 1;
        while (y1 < innerHeight - 1 && y1 - Math.floor(cy) < 80 && own(document.elementFromPoint(cx, y1 + 1))) y1 += 1;
        return { width: x1 - x0 + 1, height: y1 - y0 + 1 };
      });

    const routeId = await page.evaluate(async () => {
      const res = await fetch('/api/notification-routes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          name: 'hit-target-route', channel_type: 'webhook', channel_url: 'https://example.com/hook',
          categories: [], levels: [], label_ids: [], priority: 0, enabled: true,
        }),
      });
      return ((await res.json()) as { id: number }).id;
    });
    const ruleId = await page.evaluate(async () => {
      const res = await fetch('/api/notification-suppression-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          name: 'hit-target-rule', enabled: true, applies_to: 'both', categories: [], levels: [],
          label_ids: [], schedule: null, expires_at: null,
        }),
      });
      return ((await res.json()) as { id: number }).id;
    });
    try {
      await page.getByRole('button', { name: /settings/i }).first().click();
      const list = page.getByTestId('mobile-settings-list');
      await list.getByRole('button', { name: /mute rules/i }).click();
      const muteSwitch = page.getByRole('switch').first();
      await expect(muteSwitch).toBeVisible();
      const ms = await hitSize(muteSwitch);
      expect(ms.height, `mute rule switch hit area ${ms.width} x ${ms.height}`).toBeGreaterThanOrEqual(MIN_HIT_PX);
      expect(ms.width).toBeGreaterThanOrEqual(MIN_HIT_PX);

      await page.getByRole('button', { name: /settings/i }).first().click();
      await list.getByRole('button', { name: /routing/i }).click();
      const routeSwitch = page.getByRole('switch').first();
      await expect(routeSwitch).toBeVisible();
      const sw = await hitSize(routeSwitch);
      expect(sw.height, `route switch hit area ${sw.width} x ${sw.height}`).toBeGreaterThanOrEqual(MIN_HIT_PX);
      expect(sw.width).toBeGreaterThanOrEqual(MIN_HIT_PX);

      await page.getByRole('button', { name: /settings/i }).first().click();
      await list.getByRole('button', { name: /appearance/i }).click();
      const slider = page.getByRole('slider').first();
      await expect(slider).toBeVisible();
      const track = await hitSize(slider.locator('xpath=ancestor::span[contains(@class, "touch-none")][1]'));
      expect(track.height, `slider hit area ${track.width} x ${track.height}`).toBeGreaterThanOrEqual(MIN_HIT_PX);

      await page.getByRole('button', { name: /settings/i }).first().click();
      await list.getByRole('button', { name: /labels/i }).click();
      await page.getByRole('button', { name: /new label/i }).click();
      const swatch = page.getByRole('button', { name: /^Color 1 of \d+, / });
      await expect(swatch).toBeVisible();
      const dot = await hitSize(swatch);
      expect(dot.height, `swatch hit area ${dot.width} x ${dot.height}`).toBeGreaterThanOrEqual(MIN_HIT_PX);
      expect(dot.width).toBeGreaterThanOrEqual(MIN_HIT_PX);
    } finally {
      await page.evaluate(async (id) => {
        await fetch(`/api/notification-routes/${id}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, routeId);
      await page.evaluate(async (id) => {
        await fetch(`/api/notification-suppression-rules/${id}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }, ruleId);
    }
  });
});
