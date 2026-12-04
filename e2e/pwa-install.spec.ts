import { test, expect } from '@playwright/test';
import { loginAs } from './helpers';

test.describe('installable app shell', () => {
  test('serves a valid standalone manifest', async ({ request }) => {
    const response = await request.get('/manifest.webmanifest');

    expect(response.ok()).toBe(true);
    expect(response.headers()['content-type']).toMatch(/json/);
    const manifest = await response.json();

    expect(manifest.name).toBe('Sencho');
    expect(manifest.short_name).toBe('Sencho');
    expect(manifest.id).toBe('/');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sizes: '192x192', type: 'image/png' }),
        expect.objectContaining({ sizes: '512x512', type: 'image/png' }),
        expect.objectContaining({ sizes: '512x512', purpose: 'maskable' }),
      ]),
    );
    for (const icon of manifest.icons) {
      expect(icon.src.startsWith('/')).toBe(true);
    }
  });

  test('index.html opts into the safe-area insets', async ({ page }) => {
    await page.goto('/');

    await expect(page.locator('meta[name="viewport"]')).toHaveAttribute(
      'content',
      /width=device-width, initial-scale=1\.0, viewport-fit=cover/,
    );
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
      'href',
      '/manifest.webmanifest',
    );
  });

  test('registers the service worker and controls the page after a reload', async ({ page }) => {
    await page.goto('/');
    // The Playwright suite runs on the Vite dev server, where PROD is false by
    // design, so the app deliberately does not register there. The spec drives
    // the worker directly to exercise sw.js itself.
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
    });

    await page.reload();
    await expect
      .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null), {
        timeout: 10_000,
      })
      .toBe(true);
  });

  test('the mobile tab bar clears the safe-area inset in standalone mode', async ({ page, context }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', {
      insets: { top: 47, left: 0, bottom: 34, right: 0 },
    });
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'display-mode', value: 'standalone' }],
    });

    await loginAs(page);
    const tabBar = page.locator('[data-sn-glass="mobile-tabbar"]');
    await expect(tabBar).toBeVisible();

    const metrics = await tabBar.evaluate((element) => {
      const items = Array.from(element.querySelectorAll('button'));
      return {
        paddingBottom: Number.parseFloat(getComputedStyle(element).paddingBottom),
        tallestContentBottom: Math.max(
          ...items.map((item) => item.getBoundingClientRect().bottom),
        ),
        viewportHeight: window.innerHeight,
      };
    });

    expect(metrics.paddingBottom).toBeGreaterThanOrEqual(34);
    expect(metrics.tallestContentBottom).toBeLessThanOrEqual(metrics.viewportHeight - 34 + 1);
    await page.screenshot({ path: testInfo.outputPath('pwa-standalone-390x844.png') });
  });
});
