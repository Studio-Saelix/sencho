/**
 * The support card is fixed over the bottom of the screen. Its reservation
 * must extend the scroll area without taking height away from the view behind
 * it, on both the desktop settings pane and the narrow mobile settings surface.
 */
import { expect, test, type Page } from '@playwright/test';
import { loginAs } from './helpers';

const REPOSITORY_URL = 'https://github.com/Studio-Saelix/sencho';

interface SupportState {
  userId: number;
  campaignId: string;
  enabled: boolean;
  eligible: boolean;
  eligibleAt: number;
  status: string;
  promptCount: number;
  displayCount: number;
  promptActive: boolean;
  promptId: string | null;
  promptDue: boolean;
  lastPromptAt: number | null;
  nextPromptAt: number | null;
  suppressionUntil: number | null;
  optedOutAt: number | null;
  selfReportedAt: number | null;
  revision: number;
  repositoryUrl: string;
  manual: boolean;
}

function activeState(): SupportState {
  const now = Date.now();
  return {
    userId: 1,
    campaignId: 'community-support-2026',
    enabled: true,
    eligible: true,
    eligibleAt: now - 1_000,
    status: 'active',
    promptCount: 1,
    displayCount: 1,
    promptActive: true,
    promptId: 'community-support-2026:capture:1',
    promptDue: true,
    lastPromptAt: now,
    nextPromptAt: null,
    suppressionUntil: null,
    optedOutAt: null,
    selfReportedAt: null,
    revision: 2,
    repositoryUrl: REPOSITORY_URL,
    manual: false,
  };
}

function hiddenState(): SupportState {
  return {
    ...activeState(),
    status: 'opted_out',
    promptCount: 0,
    displayCount: 0,
    promptActive: false,
    promptId: null,
    promptDue: false,
    lastPromptAt: null,
    optedOutAt: Date.now(),
    revision: 3,
  };
}

/** Serve a fixed campaign state so the card's visibility is the test's choice. */
async function mockSupport(page: Page, state: () => SupportState) {
  await page.route('**/api/community-support/state*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(state()),
    });
  });
  await page.route('**/api/community-support/shown*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, state: activeState() }),
    });
  });
}

async function openDesktopSettings(page: Page) {
  await page.getByRole('button', { name: /profile/i }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByTestId('settings-page')).toBeVisible();
  // Pin the section so both measurements cover the same content.
  const appearance = page.getByRole('button', { name: 'Appearance', exact: true });
  await appearance.click();
  await expect(page.getByTestId('settings-section-scroll')).toContainText('Visual style');
}

async function openMobileSettings(page: Page) {
  await page
    .getByRole('navigation', { name: 'Primary mobile' })
    .getByRole('button', { name: 'Settings' })
    .click();
  await expect(page.getByTestId('mobile-settings-list')).toBeVisible();
}

async function heightOf(page: Page, testId: string, selector?: string): Promise<number> {
  const target = selector
    ? page.getByTestId(testId).locator(selector)
    : page.getByTestId(testId);
  return target.evaluate((element) => element.getBoundingClientRect().height);
}

async function scrollHeightOf(page: Page, testId: string, selector?: string): Promise<number> {
  const target = selector
    ? page.getByTestId(testId).locator(selector)
    : page.getByTestId(testId);
  return target.evaluate((element) => element.scrollHeight);
}

test('desktop settings keeps its height at 1440 and reserves scroll room', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  let state: SupportState = hiddenState();
  await mockSupport(page, () => state);
  await loginAs(page);

  await openDesktopSettings(page);
  const scroll = '[data-radix-scroll-area-viewport]';
  const hiddenSectionHeight = await heightOf(page, 'settings-section-scroll', scroll);
  const hiddenScrollHeight = await scrollHeightOf(page, 'settings-section-scroll', scroll);
  const hiddenPageHeight = await heightOf(page, 'settings-page');

  state = activeState();
  await page.reload();
  await openDesktopSettings(page);
  await expect(page.getByTestId('community-support-card')).toBeVisible();

  const shownSectionHeight = await heightOf(page, 'settings-section-scroll', scroll);
  const shownPageHeight = await heightOf(page, 'settings-page');
  const shownScrollHeight = await scrollHeightOf(page, 'settings-section-scroll', scroll);

  // The settings page and section keep the height they have without the card.
  expect(shownSectionHeight).toBeCloseTo(hiddenSectionHeight, 0);
  expect(shownPageHeight).toBeCloseTo(hiddenPageHeight, 0);
  // The section's own scroll area grows by roughly the card's reserved height.
  expect(shownScrollHeight - hiddenScrollHeight).toBeGreaterThan(240);
  await expect(page.getByTestId('support-card-scroll-reserve')).toBeVisible();
});

test('narrow settings keeps its height at 390 and reserves scroll room', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let state: SupportState = hiddenState();
  await mockSupport(page, () => state);
  await loginAs(page);

  await openMobileSettings(page);
  const hiddenHeight = await heightOf(page, 'mobile-settings-list');
  const hiddenScrollHeight = await scrollHeightOf(page, 'mobile-settings-list');

  state = activeState();
  await page.reload();
  await openMobileSettings(page);
  await expect(page.getByTestId('community-support-card')).toBeVisible();

  const shownHeight = await heightOf(page, 'mobile-settings-list');
  const shownScrollHeight = await scrollHeightOf(page, 'mobile-settings-list');

  expect(shownHeight).toBeCloseTo(hiddenHeight, 0);
  expect(shownScrollHeight - hiddenScrollHeight).toBeGreaterThan(240);
  await expect(page.getByTestId('support-card-scroll-reserve')).toBeVisible();
});

test('resources keeps its last rows clear of the card at 1440', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  let state: SupportState = hiddenState();
  await mockSupport(page, () => state);
  await loginAs(page);

  await page.getByRole('button', { name: /resources/i }).click();
  const resources = page.getByTestId('resources-page');
  await expect(resources).toBeVisible();

  state = activeState();
  await page.reload();
  await page.getByRole('button', { name: /resources/i }).click();
  const card = page.getByTestId('community-support-card');
  await expect(card).toBeVisible();

  const pageBox = await resources.boundingBox();
  const cardBox = await card.boundingBox();
  if (!pageBox || !cardBox) throw new Error('Resources page or support card has no box');

  // The self-scrolling Resources page ends above the card, so its last row's
  // Inspect and Scan controls cannot sit underneath it.
  expect(pageBox.y + pageBox.height).toBeLessThanOrEqual(cardBox.y + 0.5);

  const hit = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-testid="community-support-card"]') !== null,
    { x: pageBox.x + pageBox.width - 24, y: pageBox.y + pageBox.height - 12 },
  );
  expect(hit).toBe(false);

  // The page still scrolls to its own bottom.
  const scrolled = await resources.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    return {
      top: element.scrollTop,
      max: element.scrollHeight - element.clientHeight,
    };
  });
  expect(scrolled.top).toBeCloseTo(scrolled.max, 0);
});
