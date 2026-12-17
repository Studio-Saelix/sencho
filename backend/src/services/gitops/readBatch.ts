/**
 * Bulk preload for a portfolio-wide projection loop.
 *
 * `projectApplication` answers one application with a handful of point reads,
 * which is right for a detail request and costs a query per application and per
 * target when a whole portfolio is projected. This builds the same reads for a
 * set of applications up front, in a few queries, so `runWithGitOpsReadBatch`
 * can serve them from memory. The projection code itself is unchanged: a read
 * the batch did not anticipate still goes to the database.
 */
import { DatabaseService, type HealthGateRunRow, type StackGitSource } from '../DatabaseService';
import { GitOpsStore, healthRunKey, type GitOpsReadBatch } from './store';
import type { GitOpsApplicationRow, GitOpsIntentRevisionRow } from './types';

/**
 * The stack a target's health run is read under. Mirrors the projection's own
 * resolution (`targetStackName` in derive.ts): a Direct application's stack, else
 * the target's acknowledged intent, else the configured source, else the
 * application's current intent.
 */
function healthStackName(
  app: GitOpsApplicationRow,
  currentIntent: GitOpsIntentRevisionRow | undefined,
  targetIntent: GitOpsIntentRevisionRow | undefined,
): string | null {
  if (app.target_mode === 'direct') return app.stack_name;
  return targetIntent?.deploy_stack_name
    ?? app.configured_source_stack_name
    ?? currentIntent?.deploy_stack_name
    ?? null;
}

/**
 * `applications` must be the exact rows the loop will project, read in the same
 * synchronous stretch, and `gitSources` must be every row in `stack_git_sources`:
 * a stack missing from it is treated as having no Git source.
 */
export function buildGitOpsReadBatch(
  applications: GitOpsApplicationRow[],
  gitSources: StackGitSource[],
): GitOpsReadBatch {
  const store = GitOpsStore.getInstance();
  const db = DatabaseService.getInstance();
  const targets = store.listTargetsForApplications(applications.map((app) => app.id));

  const intentIds = new Set<string>();
  const generationIds = new Set<string>();
  const candidateIds = new Set<string>();
  for (const app of applications) {
    if (app.intent_revision_id) intentIds.add(app.intent_revision_id);
    if (app.rollout_candidate_id) candidateIds.add(app.rollout_candidate_id);
    if (app.accepted_generation_id) generationIds.add(app.accepted_generation_id);
    if (app.candidate_generation_id) generationIds.add(app.candidate_generation_id);
    for (const target of targets.get(app.id) ?? []) {
      if (target.intent_revision_id) intentIds.add(target.intent_revision_id);
      if (target.lkg_generation_id) generationIds.add(target.lkg_generation_id);
    }
  }
  const intents = store.getIntentRevisions([...intentIds]);
  const generations = store.getGenerations([...generationIds]);
  const rolloutCandidates = store.getRolloutCandidates([...candidateIds]);

  const pairs = new Map<string, { nodeId: number; stackName: string }>();
  for (const app of applications) {
    const currentIntent = app.intent_revision_id ? intents.get(app.intent_revision_id) : undefined;
    for (const target of targets.get(app.id) ?? []) {
      const targetIntent = target.intent_revision_id ? intents.get(target.intent_revision_id) : undefined;
      const stackName = healthStackName(app, currentIntent, targetIntent);
      if (stackName) pairs.set(healthRunKey(target.node_id, stackName), { nodeId: target.node_id, stackName });
    }
  }
  const healthRuns = new Map<string, HealthGateRunRow | undefined>(
    [...pairs.keys()].map((key) => [key, undefined]),
  );
  for (const run of db.getLatestStackHealthGateRuns([...pairs.values()])) {
    healthRuns.set(healthRunKey(run.node_id, run.stack_name), run);
  }

  // A complete snapshot of the Git sources, so a stack the projection asks about
  // that has none is known absent rather than looked up again.
  const gitSourceByStack = new Map<string, StackGitSource | undefined>(
    gitSources.map((source) => [source.stack_name, source]),
  );
  const askedStacks = new Set<string>();
  for (const app of applications) {
    if (app.stack_name) askedStacks.add(app.stack_name);
    if (app.configured_source_stack_name) askedStacks.add(app.configured_source_stack_name);
    const currentIntent = app.intent_revision_id ? intents.get(app.intent_revision_id) : undefined;
    if (currentIntent?.deploy_stack_name) askedStacks.add(currentIntent.deploy_stack_name);
    for (const target of targets.get(app.id) ?? []) {
      const targetIntent = target.intent_revision_id ? intents.get(target.intent_revision_id) : undefined;
      if (targetIntent?.deploy_stack_name) askedStacks.add(targetIntent.deploy_stack_name);
    }
  }
  for (const stackName of askedStacks) {
    if (!gitSourceByStack.has(stackName)) gitSourceByStack.set(stackName, undefined);
  }

  return {
    applications: new Map(applications.map((app) => [app.id, app])),
    targets,
    intents,
    generations,
    rolloutCandidates,
    gitSources: gitSourceByStack,
    healthRuns,
  };
}
