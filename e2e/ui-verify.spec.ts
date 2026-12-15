/**
 * Single-surface UI verification, run by `npm run verify:ui`.
 *
 * Signs in with the shared test admin, opens the global search palette (the
 * most stable overlay in the shell), asserts it is actually showing its Pages
 * group, and writes a screenshot to UI_VERIFY_SCREENSHOT. The test fails when
 * the surface is not reached, so a non-zero exit means the UI did not render
 * the expected surface, not merely that a page loaded. It only reads state:
 * it creates nothing on the server.
 */
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { loginAs, waitForStacksLoaded } from './helpers';

const UI_VERIFY_SCREENSHOT = path.join(__dirname, 'artifacts', 'ui-verify.png');

test('app shell opens the search palette', async ({ page }) => {
  await loginAs(page);
  await waitForStacksLoaded(page);

  await page.keyboard.press('Control+k');
  await expect(page.locator('input[placeholder="Search the app..."]')).toBeVisible({ timeout: 5_000 });
  await expect(page.getByRole('dialog').getByText('Pages', { exact: true })).toBeVisible();

  await page.screenshot({ path: UI_VERIFY_SCREENSHOT });
});
