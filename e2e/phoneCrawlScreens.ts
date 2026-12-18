/**
 * The screens the phone hit-area crawl opens, and the synthetic data it needs.
 *
 * Every screen is reached from a URL (the app routes by URL), so a screen can
 * be reopened after a click that navigated away. Data is synthetic: three
 * stacks, one webhook, one notification route and one mute rule, all removed by
 * the cleanup function seedCrawlData returns.
 */
import type { Locator, Page } from '@playwright/test';
import type { CrawlScreen } from './phoneCrawl';

export const CRAWL_STACKS = ['crawl-web', 'crawl-db', 'crawl-cache'] as const;
const COMPOSE = (name: string): string =>
  `services:\n  ${name}:\n    image: nginx:1.27\n    environment:\n      - MODE=\${MODE}\n    networks:\n      - crawl-net\nnetworks:\n  crawl-net: {}\n`;

interface SeedIds {
  routeId: number | null;
  ruleId: number | null;
  webhookId: number | null;
}

/** Creates the synthetic data through the API as the signed-in admin. Returns a cleanup. */
export async function seedCrawlData(page: Page): Promise<() => Promise<void>> {
  const ids = await page.evaluate(
    async ({ stacks, composeBodies }) => {
      const post = async (url: string, body: unknown, method = 'POST'): Promise<Response> =>
        fetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify(body),
        });
      for (const name of stacks) {
        await fetch(`/api/stacks/${name}`, { method: 'DELETE', credentials: 'include' }).catch(() => undefined);
        await post('/api/stacks', { stackName: name });
        await post(`/api/stacks/${name}`, { content: composeBodies[name] }, 'PUT');
        await post(`/api/stacks/${name}/env`, { content: 'MODE=crawl\n' }, 'PUT');
      }
      const idOf = async (res: Response): Promise<number | null> =>
        res.ok ? (((await res.json()) as { id?: number }).id ?? null) : null;
      // Rows left by an interrupted run would show up twice; clear them by name first.
      const clearByName = async (list: string, name: string): Promise<void> => {
        const res = await fetch(list, { credentials: 'include' });
        if (!res.ok) return;
        const rows = (await res.json()) as Array<{ id: number; name: string }>;
        for (const row of Array.isArray(rows) ? rows : []) {
          if (row.name === name) await fetch(`${list}/${row.id}`, { method: 'DELETE', credentials: 'include' }).catch(() => undefined);
        }
      };
      await clearByName('/api/notification-routes', 'crawl-route');
      await clearByName('/api/notification-suppression-rules', 'crawl-rule');
      await clearByName('/api/webhooks', 'crawl-hook');
      const route = await post('/api/notification-routes', {
        name: 'crawl-route', channel_type: 'webhook', channel_url: 'https://example.com/hook',
        categories: ['deploy_failure'], levels: ['error'], label_ids: [], stack_patterns: ['web*'],
        priority: 0, enabled: true,
      });
      const rule = await post('/api/notification-suppression-rules', {
        name: 'crawl-rule', enabled: true, applies_to: 'both', categories: ['deploy_failure'], levels: ['error'],
        label_ids: [], stack_patterns: ['web*'], schedule: null, expires_at: null,
      });
      const hook = await post('/api/webhooks', { name: 'crawl-hook', stack_name: stacks[0], action: 'deploy' });
      return { routeId: await idOf(route), ruleId: await idOf(rule), webhookId: await idOf(hook) };
    },
    {
      stacks: [...CRAWL_STACKS],
      composeBodies: Object.fromEntries(CRAWL_STACKS.map((n) => [n, COMPOSE(n)])) as Record<string, string>,
    },
  );
  return async () => {
    await page.evaluate(
      async ({ stacks, seed }: { stacks: string[]; seed: SeedIds }) => {
        const del = (url: string): Promise<unknown> =>
          fetch(url, { method: 'DELETE', credentials: 'include' }).catch(() => undefined);
        if (seed.routeId) await del(`/api/notification-routes/${seed.routeId}`);
        if (seed.ruleId) await del(`/api/notification-suppression-rules/${seed.ruleId}`);
        if (seed.webhookId) await del(`/api/webhooks/${seed.webhookId}`);
        for (const name of stacks) await del(`/api/stacks/${name}`);
      },
      { stacks: [...CRAWL_STACKS], seed: ids },
    );
  };
}

/** What proves a screen rendered, as a locator: its own content, not the app shell around it. */
export type Ready = (page: Page) => Locator;

const READY_TIMEOUT_MS = 15_000;

const pathOf = (url: string): string => new URL(url, 'http://crawl.invalid').pathname;

/**
 * Opens a route and waits for its ready element, then checks the page landed where it
 * was sent. A navigation the app redirected (a tab or route that does not exist on
 * phones) or a screen that never rendered throws here, naming the route; the crawl
 * records that as a failure instead of measuring whatever page is left.
 */
export async function openRoute(page: Page, path: string, ready: Ready, expectPath = pathOf(path)): Promise<void> {
  await page.goto(path);
  try {
    await ready(page).first().waitFor({ state: 'visible', timeout: READY_TIMEOUT_MS });
  } catch {
    throw new Error(`${path}: the ready element was not visible within ${READY_TIMEOUT_MS / 1000}s (page is at ${pathOf(page.url())})`);
  }
  const landed = pathOf(page.url());
  if (landed !== expectPath) throw new Error(`${path}: landed on ${landed}, expected ${expectPath}`);
}

const go =
  (path: string, ready: Ready, expectPath?: string) =>
  (page: Page): Promise<void> =>
    openRoute(page, path, ready, expectPath);

const byTestId = (id: string): Ready => (page) => page.getByTestId(id);
const byText = (text: RegExp): Ready => (page) => page.getByText(text);
const byTab = (name: string): Ready => (page) => page.getByRole('tab', { name, exact: true, selected: true });

const NODE = '/nodes/local';

const SETTINGS_SECTIONS = [
  'account', 'appearance', 'license', 'users', 'sso', 'api-tokens', 'nodes', 'stacks', 'gitops', 'fleet-mesh',
  'registries', 'cloud-backup', 'app-store', 'host-alerts', 'container-alerts', 'docker-storage', 'notifications',
  'notification-routing', 'notification-suppression', 'image-updates', 'webhooks', 'labels', 'data-retention',
  'developer', 'recovery', 'support', 'about',
] as const;
// The tab as the selected tab shows it on a phone.
const SECURITY_TABS = [
  ['overview', 'Overview'], ['images', 'Images'], ['compose', 'Compose risks'], ['secrets', 'Secrets'],
  ['policies', 'Policies'], ['suppressions', 'Suppressions'], ['history', 'History'], ['scanner', 'Scanner setup'],
] as const;

/** A fixed subset that is quick and deterministic enough for CI. */
export const CI_SCREEN_IDS = [
  'stacks-list', 'networking', 'settings-webhooks', 'settings-notification-routing',
  'settings-notification-suppression', 'stack-compose', 'toast',
] as const;

export function crawlScreens(): CrawlScreen[] {
  const stack = CRAWL_STACKS[0];
  const screens: CrawlScreen[] = [
    { id: 'home', open: go(`${NODE}/dashboard`, byText(/\d+ stacks? · \d+ up/i)) },
    { id: 'stacks-list', open: go(`${NODE}/stacks`, byTestId('stack-row')) },
    // The phone Fleet is one overview: a deep link to a Fleet tab lands on it, so there is
    // one screen here, not one per desktop tab.
    { id: 'fleet', open: go(`${NODE}/fleet`, byText(/fleet · overview/i)) },
    { id: 'gitops', open: go(`${NODE}/gitops`, byText(/gitops · portfolio/i)) },
    { id: 'resources', open: go(`${NODE}/resources`, (page) => page.getByRole('tab', { name: /^images/i })) },
    { id: 'networking', open: go(`${NODE}/networking`, (page) => page.getByRole('tab', { name: 'Topology', exact: true })) },
    ...SECURITY_TABS.map(([t, label]) => ({
      id: `security-${t}`,
      open: go(`${NODE}/security${t === 'overview' ? '' : `/${t}`}`, byTab(label)),
    })),
    { id: 'app-store', open: go(`${NODE}/templates`, byText(/app store/i)) },
    { id: 'logs', open: go(`${NODE}/logs`, byText(/logs · local/i)) },
    { id: 'updates', open: go(`${NODE}/updates`, byText(/fleet · updates/i)) },
    { id: 'schedules', open: go(`${NODE}/schedules`, byText(/schedules · \d+ active/i)) },
    { id: 'console', open: go(`${NODE}/host-console`, byText(/host console · local/i)), explore: false },
    { id: 'audit', open: go(`${NODE}/audit`, (page) => page.getByRole('tab', { name: 'Stream', exact: true })) },
    { id: 'settings-list', open: go(`${NODE}/settings`, byTestId('mobile-settings-list')) },
    ...SETTINGS_SECTIONS.map((s) => ({ id: `settings-${s}`, open: go(`${NODE}/settings/${s}`, byTestId('mobile-settings-section')) })),
    { id: 'stack-detail', open: go(`${NODE}/stacks/${stack}`, byTestId('stack-deploy-button')) },
    { id: 'stack-compose', open: composeSegment(stack) },
    { id: 'stack-compose-editor', open: go(`${NODE}/stacks/${stack}/compose`, byTestId('mobile-compose-editor')) },
    { id: 'stack-env-editor', open: go(`${NODE}/stacks/${stack}/env`, byTestId('mobile-compose-editor')) },
    // The stack Files browser is desktop only: on a phone /files falls back to the editor
    // or the list, so there is no phone screen to crawl for it.
    { id: 'toast', open: openToast, explore: false },
  ];
  return screens;
}

function composeSegment(stack: string) {
  return async (page: Page): Promise<void> => {
    await go(`${NODE}/stacks/${stack}`, byTestId('stack-deploy-button'))(page);
    const seg = page.getByRole('tab', { name: /^compose$/i }).or(page.getByRole('button', { name: /^compose$/i }));
    try {
      await seg.first().click({ timeout: 4000 });
      await page.getByTestId('doctor-tab').waitFor({ state: 'visible', timeout: READY_TIMEOUT_MS });
    } catch {
      throw new Error('opening the Compose segment: its sub-tabs did not appear');
    }
  };
}

/** Copying a webhook URL raises a toast, which carries the dismiss control. */
async function openToast(page: Page): Promise<void> {
  await go(`${NODE}/settings/webhooks`, byTestId('mobile-settings-section'))(page);
  try {
    await page.getByRole('button', { name: /copy url/i }).first().click({ timeout: 4000 });
    await page.getByRole('button', { name: 'Dismiss notification' }).first().waitFor({ state: 'visible', timeout: 5000 });
  } catch {
    throw new Error('copying a webhook URL did not raise a toast with a Dismiss control');
  }
}
