/**
 * The rollout preview a Git-managed Blueprint opens from its review step, end
 * to end.
 *
 * The preview dialog is exercised in the component suites against projections
 * built by hand, and the Inline flow reaches it through Apply. What no test did
 * was open it the way an operator does for a Git-managed Blueprint and check
 * that the composed evidence renders from what the running server projects:
 * the repository and commits, the resolved artifact identity, the waiting
 * placement, and the rollout that has not been authorized yet.
 *
 * This spec builds that state through the product: a Direct source on a local
 * Git server, converted onto a Blueprint, its generation fetched and accepted,
 * which materializes it and resolves the artifact set. It then opens the
 * Blueprint sheet, presses Review and approve placement, and asserts the
 * evidence block in the dialog.
 *
 * Needs the system git binary and outbound access for the registry digest
 * resolve that acceptance performs. No Docker: nothing is deployed.
 */
import { test, expect, type Page } from '@playwright/test';
import { loginAs } from './helpers';
import { gitAvailable, buildFixtureRepo, serveRepos } from './gitServer.helper';

const COMPOSE = [
  'services:',
  '  web:',
  '    image: nginx:alpine',
  '',
].join('\n');

async function jsonRequest<T>(
  page: Page,
  url: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: T }> {
  return page.evaluate(async ({ url, method, payload }) => {
    const res = await fetch(url, {
      method,
      credentials: 'include',
      ...(payload === null
        ? {}
        : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
  }, { url, method: init.method ?? 'GET', payload: init.body === undefined ? null : init.body });
}

interface GitSourceView {
  gitopsRevision?: { applicationId?: string | null };
}

test.describe('Git-managed Blueprint rollout preview evidence', () => {
  test.skip(!gitAvailable(), 'system git binary is not available');

  let server: { url: string; close: () => void };
  let stackName: string;
  let blueprintName: string;
  let blueprintId: number | null = null;

  test.beforeAll(async () => {
    server = await serveRepos({ app: buildFixtureRepo({ 'compose.yaml': COMPOSE }) });
  });

  test.afterAll(() => {
    server?.close();
  });

  test.beforeEach(() => {
    const stamp = Date.now();
    stackName = `e2e-preview-src-${stamp}`;
    blueprintName = `e2e-preview-bp-${stamp}`;
    blueprintId = null;
  });

  test.afterEach(async ({ page }) => {
    await page.evaluate(async ({ bpId, stack }) => {
      if (bpId !== null) {
        // A Git-managed Blueprint refuses delete until it is detached, so hand
        // the content back first; detaching also releases the repository claim.
        await fetch(`/api/blueprints/${bpId}/content-binding`, {
          method: 'DELETE',
          credentials: 'include',
        }).catch(() => {});
        await fetch(`/api/blueprints/${bpId}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }
      await fetch(`/api/stacks/${stack}/git-source`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      await fetch(`/api/stacks/${stack}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
    }, { bpId: blueprintId, stack: stackName });
  });

  test('opens the preview and renders the composed source, artifact, placement and rollout evidence', async ({ page }) => {
    test.setTimeout(120_000);
    await loginAs(page);

    // A live Direct source, so conversion has a repository and a stack to bind.
    const createStack = await jsonRequest(page, '/api/stacks', { method: 'POST', body: { stackName } });
    expect(createStack.status).toBe(200);

    const saveSource = await jsonRequest(page, `/api/stacks/${stackName}/git-source`, {
      method: 'PUT',
      body: {
        repo_url: `${server.url}/app.git`,
        branch: 'main',
        compose_paths: ['compose.yaml'],
        sync_env: false,
        auth_type: 'none',
        auto_apply_on_webhook: false,
        auto_deploy_on_apply: false,
        source_policy: 'review',
      },
    });
    expect(saveSource.status, JSON.stringify(saveSource.body)).toBe(200);

    let sourceApplicationId: string | null = null;
    await expect.poll(async () => {
      const revision = await jsonRequest<GitSourceView>(page, `/api/stacks/${stackName}/git-source`);
      sourceApplicationId = revision.body.gitopsRevision?.applicationId ?? null;
      return sourceApplicationId;
    }, { timeout: 10_000, intervals: [250] }).toBeTruthy();

    const created = await jsonRequest<{ id?: number; error?: string }>(page, '/api/blueprints', {
      method: 'POST',
      body: {
        name: blueprintName,
        compose_content: COMPOSE,
        selector: { type: 'labels', any: [], all: [] },
        drift_mode: 'observe',
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    blueprintId = created.body.id as number;

    const convert = await jsonRequest(page, `/api/blueprints/${blueprintId}/content-binding`, {
      method: 'PUT',
      body: { applicationId: sourceApplicationId },
    });
    expect(convert.status, JSON.stringify(convert.body)).toBe(200);

    // Fetch stages the Blueprint's own candidate generation from the repository.
    const fetch = await jsonRequest<{ candidateGenerationId?: string | null }>(
      page,
      `/api/gitops/applications/bp:${blueprintId}/source/fetch`,
      { method: 'POST', body: {} },
    );
    expect(fetch.status, JSON.stringify(fetch.body)).toBe(200);
    const generationId = fetch.body.candidateGenerationId ?? null;
    expect(generationId, 'the fetch should stage a candidate generation').toBeTruthy();

    // Accepting materializes the generation and resolves its artifact set, which
    // is what gives the preview a real artifact facet rather than an empty one.
    const accept = await jsonRequest<{ ok?: boolean; artifactResolved?: boolean; note?: string }>(
      page,
      `/api/gitops/applications/bp:${blueprintId}/source/accept`,
      {
        method: 'POST',
        body: {
          generationId,
          confirmation: { placementApprovalRef: null, rolloutMayStart: false },
        },
      },
    );
    expect(accept.status, JSON.stringify(accept.body)).toBe(200);

    await expect.poll(async () => {
      const result = await jsonRequest<{
        gitops?: { facets?: { source?: { status?: string }; artifact?: { status?: string }; placement?: { status?: string }; rollout?: { status?: string } } } | null;
      }>(page, `/api/blueprints/${blueprintId}/preview`);
      expect(result.status).toBe(200);
      return result.body.gitops?.facets ?? null;
    }, { timeout: 60_000, intervals: [500] }).toMatchObject({
      source: { status: 'application_generation_accepted' },
      artifact: { status: expect.stringMatching(/^artifact_(qualified|exact)$/) },
      placement: { status: 'placement_review_pending' },
      rollout: { status: 'rollout_not_executable' },
    });

    // Open the sheet and the review the Git-managed path offers.
    await page.getByRole('button', { name: 'Fleet', exact: true }).click();
    await page.getByRole('tab', { name: /Blueprints/i }).click();
    const card = page.getByRole('button', { name: new RegExp(blueprintName) });
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.click();
    await expect(page.getByRole('heading', { name: blueprintName })).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('gitops-action-approve-placement').click();
    const dialog = page.getByRole('dialog').filter({
      has: page.getByRole('heading', { name: `Confirm rollout: ${blueprintName}` }),
    });
    await expect(dialog).toBeVisible({ timeout: 10_000 });

    // The composed evidence: the four facets state what is true right now.
    await expect(dialog.getByTestId('gitops-source')).toHaveAttribute('data-state', 'application_generation_accepted');
    await expect(dialog.getByTestId('gitops-artifact')).toHaveAttribute('data-state', /^artifact_(qualified|exact)$/);
    await expect(dialog.getByTestId('gitops-placement')).toHaveAttribute('data-state', 'placement_review_pending');
    await expect(dialog.getByTestId('gitops-rollout')).toHaveAttribute('data-state', 'rollout_not_executable');

    // Source identity rows come from the real projection, not from a fixture.
    await expect(dialog.getByText('Repository', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Ref', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Desired commit', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Fetched commit', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Accepted generation', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Rollout generation', { exact: true })).toBeVisible();

    // The recorded authority behind the plan, one click away.
    await dialog.getByRole('button', { name: 'Evidence' }).first().click();
    const approvals = dialog.getByTestId('gitops-approvals');
    await expect(approvals).toBeVisible();
    await expect(approvals.getByText('Source accepted', { exact: true })).toBeVisible();

    // The confirm is the placement approval, not an inline apply, and it is
    // bound to the evidence snapshot the dialog just rendered.
    await expect(dialog.getByText(/Confirmation is bound to this evidence snapshot/i)).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Approve placement' })).toBeEnabled();
    await expect(dialog.getByRole('button', { name: /Confirm Apply/i })).toHaveCount(0);
  });
});
