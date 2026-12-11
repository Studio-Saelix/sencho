import { requireAdmin, requireLocalUserSession } from '../middleware/tierGates';
import { Router, type Request, type Response } from 'express';
import crypto from 'crypto';
import { API_TOKEN_SCOPES, DatabaseService, type ApiTokenScope } from '../services/DatabaseService';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/permissions';
import { rejectApiTokenScope } from '../middleware/apiTokenScope';
import { isDebugEnabled } from '../utils/debug';
import { parseIntParam } from '../utils/parseIntParam';
import { generateApiToken } from '../utils/apiTokenFormat';

const MAX_ACTIVE_TOKENS_PER_USER = 25;

const API_TOKEN_SCOPE_MESSAGE = 'API tokens cannot manage other API tokens.';

export const apiTokensRouter = Router();

apiTokensRouter.post('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (rejectApiTokenScope(req, res, API_TOKEN_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  if (!requirePermission(req, res, 'system:tokens')) return;
  try {
    const { name, scope, expires_in } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      res.status(400).json({ error: 'Token name is required.' });
      return;
    }
    if (name.trim().length > 100) {
      res.status(400).json({ error: 'Token name must be 100 characters or fewer.' });
      return;
    }
    const validScopes: readonly string[] = API_TOKEN_SCOPES;
    if (!scope || !validScopes.includes(scope)) {
      res.status(400).json({ error: `Scope must be one of: ${validScopes.join(', ')}` });
      return;
    }
    const validExpiry = [30, 60, 90, 365];
    if (expires_in !== undefined && expires_in !== null && !validExpiry.includes(expires_in)) {
      res.status(400).json({ error: `expires_in must be one of: ${validExpiry.join(', ')} (days), or null for no expiry.` });
      return;
    }
    // An agent credential is the one scope handed to software no human watches,
    // so it must expire. A non-expiring observer token would outlive its reason
    // to exist with nothing but revocation to stop it.
    if (scope === 'observe-only' && (expires_in === undefined || expires_in === null)) {
      res.status(400).json({ error: `An Observe Only token must expire; expires_in must be one of: ${validExpiry.join(', ')} (days).` });
      return;
    }
    const expiresAt = typeof expires_in === 'number' ? Date.now() + expires_in * 24 * 60 * 60 * 1000 : null;

    const db = DatabaseService.getInstance();
    const user = db.getUserByUsername(req.user!.username);
    if (!user) {
      res.status(500).json({ error: 'User not found.' });
      return;
    }

    const activeCount = db.getActiveApiTokenCountByUser(user.id);
    if (activeCount >= MAX_ACTIVE_TOKENS_PER_USER) {
      res.status(400).json({ error: `Maximum of ${MAX_ACTIVE_TOKENS_PER_USER} active API tokens per user.` });
      return;
    }

    if (db.getActiveApiTokenByNameAndUser(name.trim(), user.id)) {
      res.status(409).json({ error: 'An active token with this name already exists.' });
      return;
    }

    const rawToken = generateApiToken();
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    const id = db.addApiToken({
      token_hash: tokenHash,
      name: name.trim(),
      scope: scope as ApiTokenScope,
      user_id: user.id,
      created_at: Date.now(),
      expires_at: expiresAt,
    });

    if (isDebugEnabled()) console.log('[ApiTokens:diag] Token created:', { name: name.trim(), scope, expires_in, user: req.user!.username });
    res.status(201).json({ id, token: rawToken });
  } catch (error) {
    console.error('[ApiTokens] Create error:', error);
    res.status(500).json({ error: 'Failed to create API token' });
  }
});

apiTokensRouter.get('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (rejectApiTokenScope(req, res, API_TOKEN_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  if (!requirePermission(req, res, 'system:tokens')) return;
  try {
    const user = DatabaseService.getInstance().getUserByUsername(req.user!.username);
    if (!user) { res.status(500).json({ error: 'User not found.' }); return; }
    const tokens = DatabaseService.getInstance().getApiTokensByUser(user.id);
    // Never expose token hashes to the client. The grant is a boolean in the
    // API even though SQLite stores it as 0 or 1.
    const sanitized = tokens.map(({ token_hash: _hash, ...rest }) => ({
      ...rest,
      node_administration: rest.node_administration === 1,
    }));
    res.json(sanitized);
  } catch (error) {
    console.error('[ApiTokens] List error:', error);
    res.status(500).json({ error: 'Failed to list API tokens' });
  }
});

/**
 * Set or clear the explicit node-administration grant on one token.
 *
 * Enabling is the direction that grants authority, so it requires
 * `confirm: true` in the body. Clearing it is always allowed. The acting
 * administrator, token id, token name at the time and the new state are written
 * to the audit log in the same request. Managing tokens stays instance-local
 * and admin-only, and no API token can call this route.
 */
apiTokensRouter.patch('/:id/node-administration', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (rejectApiTokenScope(req, res, API_TOKEN_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  if (!requireAdmin(req, res)) return;
  try {
    const id = parseIntParam(req, res, 'id', 'token ID');
    if (id === null) return;

    const enabled = req.body?.node_administration;
    if (typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'node_administration must be a boolean.', code: 'INVALID_NODE_ADMINISTRATION' });
      return;
    }
    if (enabled && req.body?.confirm !== true) {
      res.status(400).json({
        error: 'Enabling node administration requires confirm: true. The token will reach settings, maintenance, restore and security policy on capable nodes.',
        code: 'CONFIRMATION_REQUIRED',
      });
      return;
    }

    const db = DatabaseService.getInstance();
    const apiToken = db.getApiTokenById(id);
    if (!apiToken) { res.status(404).json({ error: 'API token not found.' }); return; }

    // The grant is only meaningful on a token that can mint: Full Admin scope,
    // not revoked, not expired, and an owner who still has the Admin role.
    // Clearing stays allowed in every state so an administrator can remove a
    // stale grant from a token that can no longer use it.
    if (enabled) {
      if (apiToken.revoked_at) {
        res.status(409).json({
          error: 'This API token is revoked and cannot be granted node administration.',
          code: 'NODE_ADMINISTRATION_TOKEN_REVOKED',
        });
        return;
      }
      if (apiToken.expires_at && apiToken.expires_at < Date.now()) {
        res.status(409).json({
          error: 'This API token has expired and cannot be granted node administration.',
          code: 'NODE_ADMINISTRATION_TOKEN_EXPIRED',
        });
        return;
      }
      if (apiToken.scope !== 'full-admin') {
        res.status(409).json({
          error: 'Only a Full Admin API token can be granted node administration.',
          code: 'NODE_ADMINISTRATION_REQUIRES_FULL_ADMIN',
        });
        return;
      }
      const owner = db.getUserById(apiToken.user_id);
      if (!owner || owner.role !== 'admin') {
        res.status(409).json({
          error: 'The token owner no longer has the Admin role, so this token cannot be granted node administration.',
          code: 'NODE_ADMINISTRATION_OWNER_NOT_ADMIN',
        });
        return;
      }
    }

    db.setApiTokenNodeAdministration(id, enabled);
    const state = enabled ? 'enabled' : 'disabled';
    db.insertAuditLog({
      timestamp: Date.now(),
      username: req.user?.username ?? 'unknown',
      method: req.method,
      path: req.originalUrl,
      status_code: 200,
      node_id: null,
      ip_address: req.ip || '',
      summary: `api_token.node_administration.${state}: token_id=${apiToken.id} token_name=${JSON.stringify(apiToken.name)} state=${state}`,
    });

    if (isDebugEnabled()) {
      console.log('[ApiTokens:diag] Node administration changed:', { id, state, by: req.user?.username });
    }
    res.json({
      id: apiToken.id,
      name: apiToken.name,
      scope: apiToken.scope,
      node_administration: enabled,
    });
  } catch (error) {
    console.error('[ApiTokens] Node administration update error:', error);
    res.status(500).json({ error: 'Failed to update API token' });
  }
});

apiTokensRouter.delete('/:id', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (rejectApiTokenScope(req, res, API_TOKEN_SCOPE_MESSAGE)) return;
  if (!requireLocalUserSession(req, res)) return;
  if (!requirePermission(req, res, 'system:tokens')) return;
  try {
    const id = parseIntParam(req, res, 'id', 'token ID');
    if (id === null) return;

    const apiToken = DatabaseService.getInstance().getApiTokenById(id);
    if (!apiToken) { res.status(404).json({ error: 'API token not found.' }); return; }

    const user = DatabaseService.getInstance().getUserByUsername(req.user!.username);
    if (!user || apiToken.user_id !== user.id) {
      res.status(403).json({ error: 'You can only revoke your own tokens.' });
      return;
    }

    DatabaseService.getInstance().revokeApiToken(id);
    if (isDebugEnabled()) console.log('[ApiTokens:diag] Token revoked:', { id, name: apiToken.name, user: req.user!.username });
    res.json({ success: true });
  } catch (error) {
    console.error('[ApiTokens] Revoke error:', error);
    res.status(500).json({ error: 'Failed to revoke API token' });
  }
});
