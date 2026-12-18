import type { Request } from 'express';

/**
 * Role-free node_proxy calls made by hub services. Interactive proxy calls
 * always carry the actor's role. Match full API paths, including when auth is
 * mounted inside a router; never grant default admin to a route family.
 *
 * Callers: NodeRegistry/CapabilityRegistry and fleet overview; readiness,
 * networking, dependency-map, labels and recovery aggregators; FleetSyncService;
 * BlueprintService, SchedulerService, MeshService, SecretsService; image-update,
 * auto-heal and auto-update coordinators; registry and sealed-secret delivery;
 * provider hooks, notification replication, fleet updates and fleet pruning.
 */
const READ_ROUTES = [
  /^\/api\/(?:auth\/check|meta|stats|stacks|containers|git-sources|labels|labels\/assignments)$/,
  /^\/api\/system\/(?:stats|images|container-labels|endpoint-provider)$/,
  /^\/api\/(?:readiness\/evidence|stacks\/readiness-summary|networking\/summary|dependency-map\/node-graph|recovery\/node)$/,
  /^\/api\/(?:auto-heal\/policies|registry-delivery\/evidence|pilot\/readiness)$/,
  /^\/api\/stacks\/[^/]+\/(?:containers|envs|env|files\/content|health-observation)$/,
  /^\/api\/mesh\/local-(?:stacks|services\/[^/]+|declared-services\/[^/]+)$/,
];
const WRITE_ROUTES = [
  // FleetSyncService pushes; nodes.ts resets a replica's control anchor.
  ['POST', /^\/api\/fleet\/(?:sync\/[^/]+|role\/reanchor)$/],
  ['POST', /^\/api\/blueprints\/(?:apply-local|withdraw-local)$/],
  // A Blueprint's key create, import, delete and re-pin, and its preflight key
  // probe. The hub authorizes the person on its side first; the node sees the
  // hub's service.
  ['POST', /^\/api\/stacks\/[^/]+\/blueprint-target-keys(?:\/import)?$/],
  ['DELETE', /^\/api\/stacks\/[^/]+\/blueprint-target-keys\/[^/]+$/],
  ['POST', /^\/api\/stacks\/[^/]+\/blueprint-target-keys\/[^/]+\/pin$/],
  ['POST', /^\/api\/blueprints\/(?:sops-readiness|env-inputs-presence)$/],
  ['POST', /^\/api\/(?:auto-update\/execute-checked|image-updates\/(?:inspect-facts|refresh)|registry-delivery\/discover)$/],
  ['GET', /^\/api\/sealed-secrets(?:\/[^/]+){0,2}$/],
  ['POST', /^\/api\/sealed-secrets\/[^/]+$/],
  ['DELETE', /^\/api\/sealed-secrets\/[^/]+\/[^/]+$/],
  ['POST', /^\/api\/gitops\/internal\/hooks\/[^/]+$/],
  ['POST', /^\/api\/system\/(?:update|reapply-compose|image-pin-refresh|console-token|internal\/prune\/(?:plan|system)|prune\/estimate)$/],
  ['POST', /^\/api\/fleet-actions\/labels\/local-(?:stop|assign)$/],
  ['POST', /^\/api\/stacks\/[^/]+\/(?:deploy|stop|start|restart|down|pull|update|rollback|backup|fleet-snapshot-apply)$/],
  // Scheduler service restarts and WebhookService git pulls have nested paths.
  ['POST', /^\/api\/stacks\/[^/]+\/(?:services\/[^/]+\/restart|git-source\/webhook-pull)$/],
  ['POST', /^\/api\/containers\/[^/]+\/(?:start|stop|restart)$/],
  ['PUT', /^\/api\/stacks\/[^/]+\/(?:env|dossier)$/],
  ['PUT', /^\/api\/mesh\/local-override\/[^/]+$/],
  ['DELETE', /^\/api\/mesh\/local-override\/[^/]+$/],
  ['POST', /^\/api\/notification-suppression-rules\/replica$/],
  ['DELETE', /^\/api\/notification-suppression-rules\/replica\/[^/]+$/],
] as const;

export function isHubBackgroundRoute(req: Pick<Request, 'method' | 'originalUrl'>): boolean {
  const path = (typeof req.originalUrl === 'string' ? req.originalUrl : '').split('?')[0].replace(/\/$/, '');
  return ((req.method === 'GET' || req.method === 'HEAD') && READ_ROUTES.some(route => route.test(path)))
    || WRITE_ROUTES.some(([method, route]) => req.method === method && route.test(path));
}
