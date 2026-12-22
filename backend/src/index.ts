import express, { Request, Response } from 'express';
import { applyPwaStaticHeaders, normalizeStaticRequestPath } from './helpers/pwaStatic';
import './types/express';
import { authGate, auditLog } from './middleware/authGate';
import { enforceApiTokenScope } from './middleware/apiTokenScope';
import { hubOnlyGuard } from './middleware/hubOnlyGuard';
import { registryDeliveryMiddleware } from './middleware/registryDelivery';
import { errorHandler } from './middleware/errorHandler';
import { operatorReadAudit } from './services/operatorAssertion/audit';
import { operatorIdempotency } from './services/operatorAssertion/idempotency';
import { createApp } from './app';
import { createRemoteProxyMiddleware } from './proxy/remoteNodeProxy';
import { createServer } from './server';
import { attachUpgrade } from './websocket/upgradeHandler';
import { startServer } from './bootstrap/startup';
import { installShutdownHandlers } from './bootstrap/shutdown';
import { metaRouter } from './routes/meta';
import { blueprintsRouter } from './routes/blueprints';
import { nodeLabelsRouter } from './routes/nodeLabels';
import { authRouter } from './routes/auth';
import { mfaRouter } from './routes/mfa';
import { ssoRouter } from './routes/sso';
import { licenseRouter, systemUpdateRouter } from './routes/license';
import { imageChannelRouter } from './routes/imageChannel';
import { buildInfoRouter } from './routes/buildInfo';
import { webhooksRouter } from './routes/webhooks';
import { gitProviderHooksRouter } from './routes/gitProviderHooks';
import { gitopsApplicationsRouter } from './routes/gitopsApplications';
import { usersRouter } from './routes/users';
import { gitSourcesRouter, stackGitSourceRouter } from './routes/gitSources';
import { blueprintTargetKeysRouter } from './routes/blueprintTargetKeys';
import { fleetRouter } from './routes/fleet';
import { fleetObservationRouter } from './routes/fleetObservation';
import { findingDismissalsRouter } from './routes/findingDismissals';
import { fleetActionsRouter } from './routes/fleetActions';
import { readinessRouter } from './routes/readiness';
import { recoveryRouter } from './routes/recovery';
import { cloudBackupRouter } from './routes/cloudBackup';
import { permissionsRouter } from './routes/permissions';
import { convertRouter } from './routes/convert';
import { alertsRouter } from './routes/alerts';
import { labelsRouter, stackLabelsRouter } from './routes/labels';
import { apiTokensRouter } from './routes/apiTokens';
import { auditLogRouter } from './routes/auditLog';
import { settingsRouter } from './routes/settings';
import { userPreferencesRouter } from './routes/userPreferences';
import { communitySupportRouter } from './routes/communitySupport';
import { scheduledTasksRouter } from './routes/scheduledTasks';
import { meshRouter } from './routes/mesh';
import { agentsRouter } from './routes/agents';
import { metricsRouter } from './routes/metrics';
import { imageUpdatesRouter, autoUpdateRouter } from './routes/imageUpdates';
import { checkedAutoUpdateRouter } from './routes/checkedAutoUpdate';
import { autoHealRouter } from './routes/autoHeal';
import { notificationsRouter, notificationRoutesRouter, notificationSuppressionRouter } from './routes/notifications';
import { consoleRouter } from './routes/console';
import { ssoConfigRouter } from './routes/ssoConfig';
import { authModeRouter } from './routes/authMode';
import { registriesRouter } from './routes/registries';
import { systemMaintenanceRouter } from './routes/systemMaintenance';
import { volumesRouter } from './routes/volumes';
import { templatesRouter } from './routes/templates';
import { securityRouter } from './routes/security';
import { socketRouter } from './routes/socket';
import { dashboardRouter } from './routes/dashboard';
import { containersRouter, portsRouter } from './routes/containers';
import { nodesRouter } from './routes/nodes';
import { nodeBootstrapRouter } from './routes/nodeBootstrap';
import { pilotReadinessRouter } from './routes/pilotReadiness';
import { stacksRouter } from './routes/stacks';
import { stackObservationRouter } from './routes/stackObservation';
import { stackActivityRouter } from './routes/stackActivity';
import { stackMetricsRouter } from './routes/stackMetrics';
import { gitopsMetricsRouter } from './routes/gitopsMetrics';
import { fileExplorerMetricsRouter } from './routes/fileExplorerMetrics';
import { stackActivityMetricsRouter } from './routes/stackActivityMetrics';
import { secretsRouter } from './routes/secrets';
import { diagnosticsRouter } from './routes/diagnostics';
import { dependencyMapRouter } from './routes/dependencyMap';
import { networkingRouter } from './routes/networking';
import { registryDeliveryRouter } from './routes/registryDelivery';
import { sealedSecretsRouter } from './routes/sealedSecrets';
import { operatorTrustRouter } from './routes/operatorTrust';
import { publicExposureRouter } from './routes/publicExposure';

// Suppress [DEP0060] DeprecationWarning emitted by http-proxy@1.18.1 which calls
// util._extend internally. The warning fires at runtime when createProxyServer() is
// first invoked (NOT at import time), so intercepting process.emitWarning here -
// before the proxy instances are created below - fully prevents it.
// http-proxy has no compatible update; this suppression is intentional and safe.
const _origEmitWarning = process.emitWarning.bind(process);
(process as any).emitWarning = (warning: any, ...args: any[]) => {
  const code = typeof args[0] === 'object' ? args[0]?.code : args[1];
  if (code === 'DEP0060') return;
  _origEmitWarning(warning, ...args);
};

const app = createApp();

// Public /api/health and /api/meta (no auth). Mounted before authGate.
app.use('/api', metaRouter);

// Auth / MFA / SSO routers. Mounted before authGate because some paths are
// public (login, setup, SSO callbacks); handlers that need auth use
// authMiddleware directly.
app.use('/api/auth', authRouter);
app.use('/api/auth', mfaRouter);
app.use('/api/auth/sso', ssoRouter);

// Auth gate on all /api/* routes (exempts /auth/* and webhook triggers).
app.use('/api', authGate);

// Audit-log every mutating /api/* action (POST/PUT/DELETE/PATCH).
app.use('/api', auditLog);
// Administrative reads by a hub operator are new volume, so they get their own
// middleware: a local user's reads stay unlogged, and the row names the hub user
// in its own fields.
app.use('/api', operatorReadAudit);
// Return the first outcome for a retried mutating operator hop instead of
// applying it twice. Reads are exempt.
app.use('/api', operatorIdempotency);

app.use('/api', enforceApiTokenScope);

// Hub-only guard: reject requests whose nodeId resolves to a remote node
// when the path is hub-only (e.g. /api/scheduled-tasks, /api/audit-log,
// /api/notification-routes). Without this, the proxy would forward the
// request and process it on the remote as a local call, crossing a
// node-authority boundary that the UI hides. See helpers/proxyExemptPaths.ts
// for the prefix list and middleware/hubOnlyGuard.ts for the rationale.
app.use('/api', hubOnlyGuard);

// Registry delivery envelope capture/scrub on classified target routes.
app.use('/api', registryDeliveryMiddleware);

// Remote Node HTTP Proxy (see proxy/remoteNodeProxy.ts). Mounted BEFORE the
// per-group routers so a request targeting a remote node short-circuits into
// the proxy instead of hitting a local handler that would read local state.
// Gateway-level paths (auth, nodes, license, fleet, webhooks, meta) are listed
// in helpers/proxyExemptPaths.ts and bypass the proxy back to the local
// handlers below.
app.use('/api/', createRemoteProxyMiddleware());

app.use('/api/license', licenseRouter);
app.use('/api/license/image-channel', imageChannelRouter);
app.use('/api/build-info', buildInfoRouter);
app.use('/api/system', systemUpdateRouter);
app.use('/api/permissions', permissionsRouter);
app.use('/api/convert', convertRouter);
app.use('/api/alerts', alertsRouter);
app.use('/api/labels', labelsRouter);
app.use('/api/stacks', stackLabelsRouter);
app.use('/api/secrets', secretsRouter);
app.use('/api/api-tokens', apiTokensRouter);
app.use('/api/audit-log', auditLogRouter);
// Mounted ahead of the fleet router so its exact paths are not swallowed.
app.use('/api/fleet/dismissals', findingDismissalsRouter);
// Read-only AI observation projections; mounted ahead of the fleet router so
// its exact paths are not swallowed.
app.use('/api/fleet/observation', fleetObservationRouter);
app.use('/api/fleet', fleetRouter);
app.use('/api/fleet-actions', fleetActionsRouter);
// Node-local readiness slices. Deliberately outside the `/api/fleet/` prefix:
// that prefix is proxy-exempt, so a request naming a remote node would be
// answered by this instance's own copy instead of by the node it names.
app.use('/api/readiness', readinessRouter);
app.use('/api/recovery', recoveryRouter);
// A Pilot agent's readiness report, read by the hub through the tunnel (404 outside Pilot mode).
app.use('/api/pilot', pilotReadinessRouter);
app.use('/api/cloud-backup', cloudBackupRouter);
app.use('/api/webhooks', webhooksRouter);
app.use('/api/gitops/applications', gitopsApplicationsRouter);
app.use('/api/gitops', gitProviderHooksRouter);
app.use('/api/users', usersRouter);
app.use('/api/git-sources', gitSourcesRouter);
app.use('/api/stacks', stackGitSourceRouter);
app.use('/api/stacks', blueprintTargetKeysRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/user-preferences', userPreferencesRouter);
// Per-user campaign state lives in the hub's SQLite database, keyed by hub user
// ids. Mounted like user-preferences: hub-only, never forwarded to a remote node.
app.use('/api/community-support', communitySupportRouter);
app.use('/api/scheduled-tasks', scheduledTasksRouter);
app.use('/api/mesh', meshRouter);
app.use('/api/blueprints', blueprintsRouter);
app.use('/api/node-labels', nodeLabelsRouter);
app.use('/api/agents', agentsRouter);
app.use('/api', metricsRouter);
app.use('/api/image-updates', imageUpdatesRouter);
app.use('/api/auto-update', autoUpdateRouter);
app.use('/api/auto-update', checkedAutoUpdateRouter);
app.use('/api/auto-heal', autoHealRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/notification-routes', notificationRoutesRouter);
app.use('/api/notification-suppression-rules', notificationSuppressionRouter);
app.use('/api/system', consoleRouter);
app.use('/api/sso/config', ssoConfigRouter);
app.use('/api/sso/auth-mode', authModeRouter);
app.use('/api/registries', registriesRouter);
app.use('/api/system', systemMaintenanceRouter);
app.use('/api/volumes', volumesRouter);
app.use('/api/templates', templatesRouter);
app.use('/api/security', securityRouter);
// Read-only Docker socket access discovery, computed by the node that owns the
// Docker daemon (ordinary remote-proxy route, never hub-held).
app.use('/api/socket', socketRouter);
app.use('/api/containers', containersRouter);
app.use('/api/ports', portsRouter);
app.use('/api/dashboard', dashboardRouter);
app.use('/api/diagnostics', diagnosticsRouter);
app.use('/api/dependency-map', dependencyMapRouter);
app.use('/api/networking', networkingRouter);
app.use('/api/registry-delivery', registryDeliveryRouter);
app.use('/api/sealed-secrets', sealedSecretsRouter);
// Local confirmation of a hub operator key on a proxy node. Exempt from the
// proxy and hub-only: it is the node administrator's own action.
app.use('/api/operator-trust', operatorTrustRouter);
// Hub-only: the hub's Cloudflare account and its zones (HUB_ONLY_PREFIXES).
app.use('/api/public-exposure', publicExposureRouter);
// Read-only bootstrap preflight. Mounted ahead of the nodes router so its exact
// paths are not matched by `/api/nodes/:id`.
app.use('/api/nodes/bootstrap', nodeBootstrapRouter);
app.use('/api/nodes', nodesRouter);
app.use('/api/stacks', stackActivityRouter);
// Read-only AI observation projections; ahead of the generic stacks router so
// its `/:stackName` handlers never see these paths.
app.use('/api/stacks', stackObservationRouter);
app.use('/api/stacks', stacksRouter);
app.use('/api/stack-metrics', stackMetricsRouter);
app.use('/api/gitops-metrics', gitopsMetricsRouter);
app.use('/api/file-explorer-metrics', fileExplorerMetricsRouter);
app.use('/api/stack-activity-metrics', stackActivityMetricsRouter);

const { server, wss, pilotTunnelWss } = createServer(app);
attachUpgrade(server, { wss, pilotTunnelWss });

// Static / SPA fallback. Production serves the built frontend; dev returns a
// JSON 404 for unmatched /api paths to prevent fetch hangs.
if (process.env.NODE_ENV === 'production') {
  app.use(express.static('public', { setHeaders: applyPwaStaticHeaders }));
  app.use((req: Request, res: Response) => {
    // These two files must fail as themselves. Serving index.html with a 200
    // would make the browser parse HTML as JSON or JavaScript. Normalize the
    // path first so encoding, repeated slashes and dot segments cannot hide a
    // missing worker or manifest from this guard.
    const missingPwaAsset = normalizeStaticRequestPath(req.path);
    if (missingPwaAsset === null) {
      res.status(400).type('text/plain').send('Bad request');
    } else if (missingPwaAsset === '/sw.js' || missingPwaAsset === '/manifest.webmanifest') {
      res.status(404).type('text/plain').send('Not found');
    } else if (!req.path.startsWith('/api')) {
      res.sendFile('index.html', { root: 'public' });
    } else {
      res.status(404).json({ error: 'API endpoint not found' });
    }
  });
} else {
  app.use((req: Request, res: Response) => {
    if (req.path.startsWith('/api')) {
      res.status(404).json({ error: 'API endpoint not found' });
    }
  });
}

// Central error handler: must be registered after all routes and static.
app.use(errorHandler);

installShutdownHandlers(server);

if (require.main === module) {
  void startServer(server).catch((err) => {
    console.error('[Startup] Fatal startup failure:', (err as Error).message);
    process.exit(1);
  });
}

// Exports used by tests (supertest requires the http.Server instance).
export { app, server };
