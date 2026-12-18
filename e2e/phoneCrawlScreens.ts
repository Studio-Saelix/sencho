/**
 * The screens the phone hit-area crawl opens, and the synthetic data it needs.
 *
 * Every screen is reached from a URL (the app routes by URL), so a screen can
 * be reopened after a click that navigated away. Data is synthetic: three
 * stacks, one webhook, one notification route and one mute rule, all removed by
 * the cleanup function seedCrawlData returns.
 */
import type { Page } from '@playwright/test';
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

const go =
  (path: string) =>
  async (page: Page): Promise<void> => {
    await page.goto(path);
    await page.waitForLoadState('networkidle').catch(() => undefined);
    await page.waitForTimeout(500);
  };

const NODE = '/nodes/local';

const SETTINGS_SECTIONS = [
  'account', 'appearance', 'license', 'users', 'sso', 'api-tokens', 'nodes', 'stacks', 'gitops', 'fleet-mesh',
  'registries', 'cloud-backup', 'app-store', 'host-alerts', 'container-alerts', 'docker-storage', 'notifications',
  'notification-routing', 'notification-suppression', 'image-updates', 'webhooks', 'labels', 'data-retention',
  'developer', 'recovery', 'support', 'about',
] as const;
const SECURITY_TABS = ['overview', 'images', 'compose', 'secrets', 'policies', 'suppressions', 'history', 'scanner'] as const;
const FLEET_TABS = [
  'overview', 'snapshots', 'readiness', 'dependencies', 'container-labels', 'deployments', 'routing',
  'federation', 'actions', 'secrets',
] as const;

/** A fixed subset that is quick and deterministic enough for CI. */
export const CI_SCREEN_IDS = [
  'stacks-list', 'networking', 'settings-webhooks', 'settings-notification-routing',
  'settings-notification-suppression', 'stack-compose', 'toast',
] as const;

export function crawlScreens(): CrawlScreen[] {
  const stack = CRAWL_STACKS[0];
  const screens: CrawlScreen[] = [
    { id: 'home', open: go(`${NODE}/dashboard`) },
    { id: 'stacks-list', open: go(`${NODE}/stacks`) },
    ...FLEET_TABS.map((t) => ({ id: `fleet-${t}`, open: go(`${NODE}/fleet/${t}`) })),
    { id: 'gitops', open: go(`${NODE}/gitops`) },
    { id: 'resources', open: go(`${NODE}/resources`) },
    { id: 'networking', open: go(`${NODE}/networking`) },
    ...SECURITY_TABS.map((t) => ({ id: `security-${t}`, open: go(`${NODE}/security/${t}`) })),
    { id: 'app-store', open: go(`${NODE}/templates`) },
    { id: 'logs', open: go(`${NODE}/logs`) },
    { id: 'updates', open: go(`${NODE}/updates`) },
    { id: 'schedules', open: go(`${NODE}/schedules`) },
    { id: 'console', open: go(`${NODE}/host-console`), explore: false },
    { id: 'audit', open: go(`${NODE}/audit`) },
    { id: 'settings-list', open: go(`${NODE}/settings`) },
    ...SETTINGS_SECTIONS.map((s) => ({ id: `settings-${s}`, open: go(`${NODE}/settings/${s}`) })),
    { id: 'stack-detail', open: go(`${NODE}/stacks/${stack}`) },
    { id: 'stack-compose', open: composeSegment(stack) },
    { id: 'stack-compose-editor', open: go(`${NODE}/stacks/${stack}/compose`) },
    { id: 'stack-env-editor', open: go(`${NODE}/stacks/${stack}/env`) },
    { id: 'stack-files', open: go(`${NODE}/stacks/${stack}/files`) },
    { id: 'toast', open: openToast, explore: false },
  ];
  return screens;
}

function composeSegment(stack: string) {
  return async (page: Page): Promise<void> => {
    await go(`${NODE}/stacks/${stack}`)(page);
    const seg = page.getByRole('tab', { name: /^compose$/i }).or(page.getByRole('button', { name: /^compose$/i }));
    await seg.first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(400);
  };
}

/** Copying a webhook URL raises a toast, which carries the dismiss control. */
async function openToast(page: Page): Promise<void> {
  await go(`${NODE}/settings/webhooks`)(page);
  await page.getByRole('button', { name: /copy url/i }).first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(500);
}
