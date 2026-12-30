import { z } from 'zod';
import { DAY, TABLES, TransactionCanceled, bodyJson, check, cookies, create, fail, header, item, json, match, parse, put, rateLimit, randomToken, rejectUrlTokens, remove, requireHuman, safeEqual, sha256, uuid, validateEnvelope } from './common';
import type { AuthCheck, Bus, Credential, DynamoStore, Envelope, HttpRequest, HttpResponse, Item, Permission, Principal, ServiceName } from './common';
import { verifyIdToken } from './oidc';
import type { OidcProvider, VerifiedIdentity } from './oidc';

const A = TABLES.auth;

export interface AuthOptions {
  db: DynamoStore;
  bus: Bus;
  oidc: OidcProvider;
  appOrigin: string;
  allowedEmails: string[];
  now?: () => number;
  rateLimit?: number;
}

export function credentialFromRequest(req: HttpRequest, channel: 'api' | 'mcp', appOrigin: string): Credential {
  const authorization = header(req, 'authorization');
  if (authorization !== undefined) {
    const m = /^Bearer ([A-Za-z0-9_-]+)$/.exec(authorization);
    if (!m) return fail('FORBIDDEN', 'Invalid authorization header', { unauthenticated: true });
    return { token: m[1]!, channel };
  }
  if (channel === 'api') {
    const session = cookies(req)['__Host-milestr_session'];
    if (session) {
      if (!['GET', 'HEAD'].includes(req.method.toUpperCase())) {
        const origin = header(req, 'origin');
        const csrf = header(req, 'x-csrf-token');
        if ((origin !== undefined && origin !== appOrigin) || !csrf || !safeEqual(csrf, csrfToken(session))) {
          fail('FORBIDDEN', 'CSRF validation failed');
        }
      }
      return { token: session, channel: 'browser' };
    }
  }
  return fail('FORBIDDEN', 'Authentication required', { unauthenticated: true });
}

export function csrfToken(session: string): string {
  return sha256('milestr-csrf:' + session);
}


function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function validateLoopbackRedirect(uri: string): string {
  let url: URL;
  try { url = new URL(uri); } catch { return fail('VALIDATION_ERROR', 'Invalid redirect_uri'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'http:' || !loopback || !url.port || url.username || url.password || url.search || url.hash || url.pathname !== '/callback') {
    return fail('VALIDATION_ERROR', 'CLI redirect_uri must be a loopback http://<host>:<port>/callback URL');
  }
  return url.origin + '/callback';
}

function validateReturnTo(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.length > 2048 || /[\r\n]/.test(value) || value.startsWith('//')) {
    return fail('VALIDATION_ERROR', 'Invalid return_to');
  }
  if (!value.startsWith('/auth/cli/authorize?') && !value.startsWith('/oauth/authorize?')) {
    return fail('VALIDATION_ERROR', 'Unsupported return_to destination');
  }
  return value;
}

function parseFormOrJson(req: HttpRequest): Record<string, string> {
  const type = (header(req, 'content-type') ?? '').toLowerCase();
  if (type.startsWith('application/x-www-form-urlencoded')) {
    const out: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(req.body ?? '')) out[k] = v;
    return out;
  }
  const parsed = bodyJson(req);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('VALIDATION_ERROR', 'Invalid request body');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}


const PRE_REGISTERED_OAUTH_CLIENTS = new Set(['milestr-mcp-client', 'milestr-cli']);

function validateOAuthClientId(clientId: string): string {
  if (PRE_REGISTERED_OAUTH_CLIENTS.has(clientId)) return clientId;
  let url: URL;
  try { url = new URL(clientId); } catch { return fail('VALIDATION_ERROR', 'Invalid OAuth client_id'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || !url.pathname || url.pathname === '/') {
    return fail('VALIDATION_ERROR', 'OAuth client_id must be a pre-registered client or an HTTPS Client ID Metadata Document URL');
  }
  return url.toString();
}

function validateOAuthRedirect(uri: string): string {
  let url: URL;
  try { url = new URL(uri); } catch { return fail('VALIDATION_ERROR', 'Invalid OAuth redirect_uri'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  const okScheme = url.protocol === 'https:' || (url.protocol === 'http:' && loopback && Boolean(url.port));
  if (!okScheme || url.username || url.password || url.hash) {
    return fail('VALIDATION_ERROR', 'OAuth redirect_uri must use HTTPS or a loopback HTTP URL with a port');
  }
  return url.toString();
}

function parseFormMulti(req: HttpRequest): { single: Record<string, string>; multi: Record<string, string[]>; json?: any } {
  const type = (header(req, 'content-type') ?? '').toLowerCase();
  if (type.startsWith('application/x-www-form-urlencoded')) {
    const single: Record<string, string> = {};
    const multi: Record<string, string[]> = {};
    for (const [k, v] of new URLSearchParams(req.body ?? '')) {
      if (!(k in single)) single[k] = v;
      (multi[k] ??= []).push(v);
    }
    return { single, multi };
  }
  const parsed = bodyJson(req);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('VALIDATION_ERROR', 'Invalid request body');
  const single: Record<string, string> = {};
  const multi: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'string') { single[k] = v; multi[k] = [v]; }
    else if (Array.isArray(v)) multi[k] = v.filter((x): x is string => typeof x === 'string');
  }
  return { single, multi, json: parsed };
}

const pkceChallenge = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/, 'Invalid PKCE code_challenge');
const cliAuthorizeSchema = z.object({
  redirect_uri: z.string().min(1).max(500),
  state: z.string().min(1).max(200),
  code_challenge: pkceChallenge,
  code_challenge_method: z.literal('S256')
});

const permission = z.enum(['read', 'write', 'delete', 'restore']);
const grantSchema = z.object({
  dashboardId: z.string().min(1).max(200),
  permissions: z.array(permission).min(1).max(4)
}).strict();

export class AuthService {
  private now: () => number;
  constructor(private readonly options: AuthOptions) {
    this.now = options.now ?? Date.now;
  }
  private get db() { return this.options.db; }
  private iso() { return new Date(this.now()).toISOString(); }

  private audit(userId: string, action: string, target: string | null = null) {
    const eventId = uuid();
    return create(A, item('USER#' + userId, 'AUDIT#' + this.iso() + '#' + eventId, {
      eventId, userId, action, target, time: this.iso(), outcome: 'success'
    }));
  }

  async internal(caller: ServiceName, envelope: Envelope): Promise<any> {
    validateEnvelope(envelope, caller, ['dashboards', 'mcp', 'rendering']);
    if (envelope.operation === 'verify') return this.verify(envelope.payload.credential);
    if (envelope.operation === 'verifyReference' && caller === 'dashboards') {
      return this.verifyReference(envelope.payload.reference);
    }
    return fail('VALIDATION_ERROR', 'Unknown auth operation');
  }

  async verifyReference(reference: { userId: string; credentialId: string; type: string }): Promise<Principal> {
    if (!reference || typeof reference.userId !== 'string' || typeof reference.credentialId !== 'string') {
      return fail('FORBIDDEN', 'Invalid credential reference', { unauthenticated: true });
    }
    const browser = reference.type === 'browser';
    const record = await this.db.get(A, 'USER#' + reference.userId, (browser ? 'SESSION#' : 'CRED#') + reference.credentialId);
    if (!record) return fail('FORBIDDEN', 'Invalid credential reference', { unauthenticated: true });
    const channel = browser ? 'browser' : Array.isArray(record.audience) && !record.audience.includes('api') && record.audience.includes('mcp') ? 'mcp' : 'api';
    return this.verifyInternal({ token: '', channel }, reference);
  }

  async verify(credential: Credential): Promise<Principal> {
    return this.verifyInternal(credential);
  }

  private async verifyInternal(credential: Credential, reference?: { userId: string; credentialId: string; type: string }): Promise<Principal> {
    const deny = (): never => fail('FORBIDDEN', 'Invalid, expired, or revoked credential', { unauthenticated: true });
    if (!credential || typeof credential.token !== 'string' || credential.token.length > 500) return deny();
    let hash = sha256(credential.token);
    if (reference) {
      const record = await this.db.get(A, 'USER#' + reference.userId,
        (reference.type === 'browser' ? 'SESSION#' : 'CRED#') + reference.credentialId);
      if (!record) return deny();
      hash = record.tokenHash;
    }
    const now = this.now();
    const checks: AuthCheck[] = [];

    let userId: string;
    let credentialItem: Item;
    let agent: Item | undefined;

    if (credential.channel === 'browser') {
      const lookup = await this.db.get(A, 'SESSION#' + hash, 'LOOKUP');
      if (!lookup) return deny();
      userId = lookup.userId;
      const session = await this.db.get(A, 'USER#' + userId, 'SESSION#' + lookup.sessionId);
      if (!session || session.revokedAt || session.expiresAtMs <= now || session.tokenHash !== hash) return deny();
      credentialItem = session;
    } else if (credential.channel === 'api' || credential.channel === 'mcp') {
      const lookup = await this.db.get(A, 'TOKEN#' + hash, 'LOOKUP');
      if (!lookup) return deny();
      userId = lookup.userId;
      const cred = await this.db.get(A, 'USER#' + userId, 'CRED#' + lookup.credentialId);
      if (!cred || cred.revokedAt || cred.expiresAtMs <= now || cred.tokenHash !== hash) return deny();
      if (!Array.isArray(cred.audience) || !cred.audience.includes(credential.channel)) return deny();
      if (credential.channel === 'mcp' && cred.resource && cred.resource !== this.options.appOrigin + '/mcp') return deny();
      credentialItem = cred;
      if (cred.credentialType === 'agent') {
        agent = await this.db.get(A, 'USER#' + userId, 'AGENT#' + cred.agentId);
        if (!agent || agent.disabledAt) return deny();
        checks.push(this.authCheck(agent));
      } else if (cred.credentialType !== 'cli' || credential.channel !== 'api') {
        return deny();
      }
    } else {
      return deny();
    }

    const user = await this.db.get(A, 'USER#' + userId, 'PROFILE');
    if (!user || user.status !== 'active') return deny();
    checks.unshift(this.authCheck(user), this.authCheck(credentialItem));

    const grants: Principal['grants'] = [];
    if (agent) {
      for (const grant of await this.db.query(A, 'USER#' + userId, 'GRANT#' + agent.agentId + '#')) {
        if (grant.active) {
          grants.push({
            dashboardId: grant.dashboardId,
            permissions: grant.permissions as Permission[],
            accessGeneration: grant.accessGeneration,
            check: this.authCheck(grant)
          });
        }
      }
    }

    const principalId = agent ? 'agent:' + agent.agentId : 'user:' + userId;
    const limit = this.options.rateLimit ?? 300;
    await rateLimit(this.db, A, 'user:' + userId, now, limit * 4);
    if (agent) await rateLimit(this.db, A, principalId, now, limit);

    if (!credentialItem.lastUsedMs || now - credentialItem.lastUsedMs > 5 * 60 * 1000) {
      try {
        await this.db.transact([put(A, { ...credentialItem, lastUsed: this.iso(), lastUsedMs: now },
          match({ authorizationVersion: credentialItem.authorizationVersion }))]);
      } catch (error) {
        if (!(error instanceof TransactionCanceled)) throw error;
        // Re-read on the next request; the write transaction still checks authorization.
        const latest = await this.db.get(A, credentialItem.pk, credentialItem.sk);
        if (!latest || latest.revokedAt || latest.authorizationVersion !== credentialItem.authorizationVersion) return deny();
      }
    }

    const principal: Principal = {
      type: credential.channel === 'browser' ? 'browser' : agent ? 'agent' : 'cli',
      userId,
      principalId,
      displayName: agent ? agent.name : user.displayName,
      email: user.email,
      emailVerified: user.emailVerified,
      workspaceId: user.workspaceId,
      credentialId: credentialItem.credentialId ?? credentialItem.sessionId,
      checks,
      grants
    };
    if (agent) principal.agentId = agent.agentId;
    if (credentialItem.authTime !== undefined) principal.authTime = credentialItem.authTime;
    return principal;
  }

  private authCheck(value: Item): AuthCheck {
    return { pk: value.pk, sk: value.sk, values: { authorizationVersion: value.authorizationVersion } };
  }

  async http(req: HttpRequest): Promise<HttpResponse> {
    rejectUrlTokens(req);
    const method = req.method.toUpperCase();
    const path = req.path;
    if (method === 'GET' && path === '/auth/google') return this.startLogin(req);
    if (method === 'GET' && path === '/auth/google/callback') return this.callback(req);
    if (method === 'GET' && path === '/auth/cli/authorize') return this.cliAuthorizePage(req);
    if (method === 'POST' && path === '/auth/cli/authorize') return this.cliAuthorizeApprove(req);
    if (method === 'POST' && path === '/auth/cli/token') return this.cliToken(req);
    if (method === 'GET' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')) {
      return this.oauthProtectedResourceMetadata();
    }
    if (method === 'GET' && path === '/.well-known/oauth-authorization-server') {
      return this.oauthAuthorizationServerMetadata();
    }
    if (method === 'GET' && path === '/oauth/authorize') return this.mcpOAuthAuthorizePage(req);
    if (method === 'POST' && path === '/oauth/authorize') return this.mcpOAuthAuthorizeApprove(req);
    if (method === 'POST' && path === '/oauth/token') return this.mcpOAuthToken(req);
    if (method === 'POST' && path === '/oauth/revoke') return this.mcpOAuthRevoke(req);

    const credential = credentialFromRequest(req, 'api', this.options.appOrigin);
    const p = await this.verify(credential);
    const userPk = 'USER#' + p.userId;

    if (method === 'POST' && path === '/auth/logout') {
      await this.revokeCurrent(p);
      const response = json(200, { signedOut: true });
      response.cookies = [this.cookie('__Host-milestr_session', '', 0)];
      return response;
    }
    if (path === '/api/v1/me' && method === 'GET') {
      const user = await this.db.get(A, userPk, 'PROFILE');
      return json(200, {
        userId: p.userId, displayName: p.displayName, email: p.type === 'agent' ? undefined : user!.email,
        workspaceId: p.workspaceId, type: p.type,
        ...(p.type === 'browser' ? { csrfToken: csrfToken(credential.token) } : {})
      });
    }
    if (path === '/api/v1/me' && method === 'PATCH') {
      requireHuman(p);
      const body = parse(z.object({ displayName: z.string().trim().min(1).max(200) }).strict(), bodyJson(req));
      const user = (await this.db.get(A, userPk, 'PROFILE'))!;
      await this.db.transact([
        put(A, { ...user, displayName: body.displayName, updatedAt: this.iso() }, match({ authorizationVersion: user.authorizationVersion })),
        this.audit(p.userId, 'profile.update')
      ]);
      return json(200, { userId: p.userId, displayName: body.displayName });
    }
    if (path === '/api/v1/me/export' && method === 'GET') {
      requireHuman(p);
      return this.exportAccount(p);
    }
    if (path === '/api/v1/me' && method === 'DELETE') {
      requireHuman(p);
      return this.deleteAccount(p);
    }

    requireHuman(p);

    if (path === '/api/v1/sessions' && method === 'GET') {
      const sessions = await this.db.query(A, userPk, 'SESSION#');
      const credentials = (await this.db.query(A, userPk, 'CRED#')).filter((c) => c.credentialType === 'cli');
      return json(200, {
        sessions: [
          ...sessions.map((s) => ({ sessionId: s.sessionId, type: 'browser', createdAt: s.createdAt, expiresAt: s.expiresAt, revokedAt: s.revokedAt ?? null, current: s.sessionId === p.credentialId })),
          ...credentials.map((c) => ({ sessionId: c.credentialId, type: 'cli', createdAt: c.createdAt, expiresAt: c.expiresAt, revokedAt: c.revokedAt ?? null, current: c.credentialId === p.credentialId }))
        ]
      });
    }
    if (path === '/api/v1/sessions/cli' && method === 'POST') {
      if (p.type !== 'browser') fail('FORBIDDEN', 'Create CLI credentials from a signed-in browser session');
      const issued = this.newCredential(p.userId, 'cli', null, 30);
      await this.db.transact([...issued.actions, ...this.principalChecks(p), this.audit(p.userId, 'cli.create', issued.credentialId)]);
      return json(201, { credentialId: issued.credentialId, token: issued.token, expiresAt: issued.expiresAt });
    }
    if (path === '/api/v1/sessions' && method === 'DELETE') {
      const sessions = await this.db.query(A, userPk, 'SESSION#');
      const credentials = (await this.db.query(A, userPk, 'CRED#')).filter((c) => c.credentialType === 'cli');
      const active = [...sessions, ...credentials].filter((s) => !s.revokedAt);
      // Revoke in bounded batches; each batch includes an audit event.
      for (let i = 0; i < active.length; i += 90) {
        await this.db.transact([
          ...active.slice(i, i + 90).map((s) => put(A, this.revoked(s))),
          this.audit(p.userId, 'sessions.revoke_all')
        ]);
      }
      const response = json(200, { revoked: active.length });
      response.cookies = [this.cookie('__Host-milestr_session', '', 0)];
      return response;
    }
    const sessionMatch = /^\/api\/v1\/sessions\/([A-Za-z0-9-]+)$/.exec(path);
    if (sessionMatch && method === 'DELETE') {
      const id = sessionMatch[1]!;
      const session = await this.db.get(A, userPk, 'SESSION#' + id);
      const cred = await this.db.get(A, userPk, 'CRED#' + id);
      const target = session ?? (cred?.credentialType === 'cli' ? cred : undefined);
      if (!target) return fail('NOT_FOUND', 'Session not found');
      await this.db.transact([put(A, this.revoked(target)), this.audit(p.userId, 'session.revoke', id)]);
      return json(200, { revoked: true });
    }

    if (path === '/api/v1/agents' && method === 'GET') {
      const agents = await this.db.query(A, userPk, 'AGENT#');
      const grants = await this.db.query(A, userPk, 'GRANT#');
      const credentials = await this.db.query(A, userPk, 'CRED#');
      return json(200, {
        agents: agents.map((a) => ({
          agentId: a.agentId, name: a.name, kind: a.kind, disabledAt: a.disabledAt ?? null,
          grants: grants.filter((g) => g.agentId === a.agentId && g.active).map((g) => ({ dashboardId: g.dashboardId, permissions: g.permissions })),
          credentials: credentials.filter((c) => c.agentId === a.agentId).map((c) => ({
            credentialId: c.credentialId, expiresAt: c.expiresAt, revokedAt: c.revokedAt ?? null, lastUsed: c.lastUsed ?? null
          }))
        }))
      });
    }

    if (path === '/api/v1/agents' && method === 'POST') {
      const body = parse(z.object({
        name: z.string().trim().min(1).max(200),
        grants: z.array(grantSchema).max(50).default([]),
        expiresInDays: z.number().int().min(1).max(365).default(90),
        audience: z.array(z.enum(['api', 'mcp'])).min(1).max(2).default(['api', 'mcp'])
      }).strict(), bodyJson(req));
      if (new Set(body.grants.map((g) => g.dashboardId)).size !== body.grants.length) fail('VALIDATION_ERROR', 'Duplicate dashboard grant');
      const agentId = uuid();
      const agent = item(userPk, 'AGENT#' + agentId, {
        agentId, name: body.name, kind: 'manual', disabledAt: null, authorizationVersion: 1, createdAt: this.iso()
      });
      const grants = [];
      for (const g of body.grants) grants.push(await this.grantItem(p, credential, agentId, g, 0));
      const issued = this.newCredential(p.userId, 'agent', agentId, body.expiresInDays, body.audience);
      await this.db.transact([
        create(A, agent), ...grants.map((g) => create(A, g)), ...issued.actions,
        ...this.principalChecks(p), this.audit(p.userId, 'agent.create', agentId)
      ]);
      return json(201, { agentId, name: body.name, credentialId: issued.credentialId, token: issued.token, expiresAt: issued.expiresAt });
    }

    const agentMatch = /^\/api\/v1\/agents\/([A-Za-z0-9-]+)(?:\/(rotate|grants)(?:\/([A-Za-z0-9-]+))?)?$/.exec(path);
    if (agentMatch) {
      const agentId = agentMatch[1]!;
      const agent = await this.db.get(A, userPk, 'AGENT#' + agentId);
      if (!agent) return fail('NOT_FOUND', 'Agent not found');
      const sub = agentMatch[2];
      const dashboardId = agentMatch[3];

      if (!sub && method === 'DELETE') {
        const credentials = (await this.db.query(A, userPk, 'CRED#')).filter((c) => c.agentId === agentId && !c.revokedAt);
        await this.db.transact([
          put(A, { ...agent, disabledAt: this.iso(), authorizationVersion: agent.authorizationVersion + 1 }, match({ authorizationVersion: agent.authorizationVersion })),
          ...credentials.slice(0, 90).map((c) => put(A, this.revoked(c))),
          ...this.principalChecks(p),
          this.audit(p.userId, 'agent.revoke', agentId)
        ]);
        return json(200, { agentId, revoked: true });
      }
      if (agent.disabledAt) fail('CONFLICT', 'Agent is disabled');

      if (sub === 'rotate' && !dashboardId && method === 'POST') {
        const body = parse(z.object({ expiresInDays: z.number().int().min(1).max(365).default(90) }).strict(), bodyJson(req));
        const credentials = (await this.db.query(A, userPk, 'CRED#')).filter((c) => c.agentId === agentId && !c.revokedAt);
        const audience = credentials[0]?.audience ?? ['api', 'mcp'];
        const issued = this.newCredential(p.userId, 'agent', agentId, body.expiresInDays, audience);
        await this.db.transact([
          put(A, { ...agent, authorizationVersion: agent.authorizationVersion + 1 }, match({ authorizationVersion: agent.authorizationVersion })),
          ...credentials.map((c) => put(A, this.revoked(c))),
          ...issued.actions, ...this.principalChecks(p),
          this.audit(p.userId, 'agent.rotate', agentId)
        ]);
        return json(200, { agentId, credentialId: issued.credentialId, token: issued.token, expiresAt: issued.expiresAt });
      }

      if (sub === 'grants' && dashboardId && (method === 'PUT' || method === 'DELETE')) {
        const existing = await this.db.get(A, userPk, 'GRANT#' + agentId + '#' + dashboardId);
        let next: Item;
        if (method === 'PUT') {
          const body = parse(z.object({ permissions: z.array(permission).min(1).max(4) }).strict(), bodyJson(req));
          next = await this.grantItem(p, credential, agentId, { dashboardId, permissions: body.permissions }, existing?.authorizationVersion ?? 0);
        } else {
          if (!existing) return fail('NOT_FOUND', 'Grant not found');
          next = { ...existing, active: false, authorizationVersion: existing.authorizationVersion + 1 };
        }
        await this.db.transact([
          put(A, next, existing ? match({ authorizationVersion: existing.authorizationVersion }) : { type: 'absent' }),
          check(A, agent, { authorizationVersion: agent.authorizationVersion }),
          ...this.principalChecks(p),
          this.audit(p.userId, method === 'PUT' ? 'agent.grant' : 'agent.ungrant', agentId + ':' + dashboardId)
        ]);
        return json(200, { agentId, dashboardId, active: next.active, permissions: next.permissions });
      }
    }
    return fail('NOT_FOUND', 'Route not found');
  }

  private principalChecks(p: Principal) {
    return p.checks.map((c) => check(A, c, c.values));
  }

  private async grantItem(p: Principal, credential: Credential, agentId: string, grant: { dashboardId: string; permissions: Permission[] }, version: number): Promise<Item> {
    const access = await this.options.bus.invoke('auth', 'dashboards', 'access', { credential, dashboardId: grant.dashboardId });
    const allowed = new Set<Permission>(access.permissions);
    for (const perm of grant.permissions) {
      if (!allowed.has(perm)) fail('FORBIDDEN', 'Cannot grant a permission you do not have');
    }
    const permissions = [...new Set<Permission>(['read', ...grant.permissions])];
    return item('USER#' + p.userId, 'GRANT#' + agentId + '#' + grant.dashboardId, {
      agentId, dashboardId: grant.dashboardId, permissions,
      accessGeneration: access.accessGeneration, active: true, authorizationVersion: version + 1
    });
  }

  private revoked(value: Item): Item {
    return { ...value, revokedAt: this.iso(), authorizationVersion: value.authorizationVersion + 1 };
  }

  private async revokeCurrent(p: Principal): Promise<void> {
    const sk = p.type === 'browser' ? 'SESSION#' + p.credentialId : 'CRED#' + p.credentialId;
    const current = await this.db.get(A, 'USER#' + p.userId, sk);
    if (!current) return;
    await this.db.transact([put(A, this.revoked(current)), this.audit(p.userId, 'logout', p.credentialId)]);
  }

  private newCredential(
    userId: string,
    type: 'agent' | 'cli',
    agentId: string | null,
    days: number,
    audience: string[] = ['api'],
    extra: { expiresInMs?: number; resource?: string; oauthFamilyId?: string; scopes?: string[] } = {}
  ) {
    const token = randomToken(type === 'agent' ? 'mls_agent_' : 'mls_cli_');
    const tokenHash = sha256(token);
    const credentialId = uuid();
    const expiresAtMs = this.now() + (extra.expiresInMs ?? days * DAY);
    const expiresAt = new Date(expiresAtMs).toISOString();
    const cred = item('USER#' + userId, 'CRED#' + credentialId, {
      credentialId, agentId, credentialType: type, tokenHash, audience,
      scopes: extra.scopes ?? [],
      ...(extra.resource ? { resource: extra.resource } : {}),
      ...(extra.oauthFamilyId ? { oauthFamilyId: extra.oauthFamilyId } : {}),
      expiresAt, expiresAtMs, expiresAtTtl: Math.floor(expiresAtMs / 1000),
      lastUsed: null, revokedAt: null, authorizationVersion: 1, createdAt: this.iso()
    });
    return {
      token, credentialId, expiresAt,
      actions: [
        create(A, cred),
        create(A, item('TOKEN#' + tokenHash, 'LOOKUP', { userId, credentialId }))
      ]
    };
  }

  private cookie(name: string, value: string, maxAge: number): string {
    return name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + maxAge;
  }

  private async startLogin(req: HttpRequest): Promise<HttpResponse> {
    const returnTo = validateReturnTo(req.query?.return_to);
    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken();
    const binding = randomToken();
    await this.db.transact([create(A, item('OAUTH#' + sha256(state), 'STATE', {
      nonce, verifier, bindingHash: sha256(binding), ...(returnTo ? { returnTo } : {}),
      expiresAtMs: this.now() + 10 * 60 * 1000,
      expiresAt: Math.floor((this.now() + 10 * 60 * 1000) / 1000)
    }))]);
    const o = this.options.oidc;
    const url = new URL(o.authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', o.clientId);
    url.searchParams.set('redirect_uri', o.redirectUri);
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('identity_provider', 'Google');
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', Buffer.from(sha256(verifier), 'hex').toString('base64url'));
    url.searchParams.set('code_challenge_method', 'S256');
    if (req.query?.fresh === '1') url.searchParams.set('prompt', 'login');
    return {
      status: 302,
      headers: { location: url.toString(), 'cache-control': 'private, no-store' },
      body: '',
      cookies: [this.cookie('__Host-milestr_login', binding, 600)]
    };
  }

  private async callback(req: HttpRequest): Promise<HttpResponse> {
    const state = req.query?.state;
    const code = req.query?.code;
    const binding = cookies(req)['__Host-milestr_login'];
    if (!state || !code || !binding) return fail('FORBIDDEN', 'Invalid sign-in callback');
    const stored = await this.db.get(A, 'OAUTH#' + sha256(state), 'STATE');
    if (!stored || stored.expiresAtMs <= this.now() || !safeEqual(stored.bindingHash, sha256(binding))) {
      return fail('FORBIDDEN', 'Invalid or expired sign-in state');
    }
    try {
      await this.db.transact([remove(A, stored, { type: 'exists' })]);
    } catch (error) {
      if (error instanceof TransactionCanceled) return fail('FORBIDDEN', 'Sign-in state was already used');
      throw error;
    }

    const o = this.options.oidc;
    const params = new URLSearchParams({
      grant_type: 'authorization_code', code, client_id: o.clientId,
      redirect_uri: o.redirectUri, code_verifier: stored.verifier
    });
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
    if (o.clientSecret) headers.authorization = 'Basic ' + Buffer.from(o.clientId + ':' + o.clientSecret).toString('base64');
    let tokenResponse: Response;
    try {
      tokenResponse = await (o.fetch ?? fetch)(o.tokenEndpoint, { method: 'POST', headers, body: params.toString(), signal: AbortSignal.timeout(5000) });
    } catch {
      return fail('UNAVAILABLE', 'Identity provider is unavailable');
    }
    if (!tokenResponse.ok) return fail('FORBIDDEN', 'Identity provider rejected the sign-in');
    const tokens = await tokenResponse.json() as { id_token?: string };
    if (!tokens.id_token) return fail('FORBIDDEN', 'Identity provider did not return an ID token');
    const identity = await verifyIdToken(o, tokens.id_token, stored.nonce, this.now());
    if (!identity.emailVerified || !this.options.allowedEmails.map((e) => e.toLowerCase()).includes(identity.email)) {
      return fail('FORBIDDEN', 'This account is not allowed to sign in');
    }

    const user = await this.loadOrCreateUser(identity);
    if (user.status !== 'active') return fail('FORBIDDEN', 'Account is not active');
    const token = randomToken('mls_session_');
    const tokenHash = sha256(token);
    const sessionId = uuid();
    const expiresAtMs = this.now() + 7 * DAY;
    const actions = [
      create(A, item(user.pk, 'SESSION#' + sessionId, {
        sessionId, tokenHash, createdAt: this.iso(), lastUsed: null,
        expiresAt: new Date(expiresAtMs).toISOString(), expiresAtMs,
        revokedAt: null, authorizationVersion: 1, authTime: identity.authTime
      })),
      create(A, item('SESSION#' + tokenHash, 'LOOKUP', { userId: user.userId, sessionId })),
      check(A, user, { authorizationVersion: user.authorizationVersion }),
      this.audit(user.userId, 'signin')
    ];
    const previous = cookies(req)['__Host-milestr_session'];
    if (previous) {
      const lookup = await this.db.get(A, 'SESSION#' + sha256(previous), 'LOOKUP');
      if (lookup) {
        const old = await this.db.get(A, 'USER#' + lookup.userId, 'SESSION#' + lookup.sessionId);
        if (old) actions.push(put(A, this.revoked(old)));
      }
    }
    await this.db.transact(actions);
    return {
      status: 302,
      headers: { location: this.options.appOrigin + (typeof stored.returnTo === 'string' ? stored.returnTo : '/'), 'cache-control': 'private, no-store' },
      body: '',
      cookies: [this.cookie('__Host-milestr_session', token, 7 * 24 * 3600), this.cookie('__Host-milestr_login', '', 0)]
    };
  }


  private async tryBrowserSession(req: HttpRequest): Promise<{ principal: Principal; sessionToken: string } | null> {
    const session = cookies(req)['__Host-milestr_session'];
    if (!session) return null;
    try {
      const principal = await this.verify({ token: session, channel: 'browser' });
      return { principal, sessionToken: session };
    } catch {
      return null;
    }
  }

  private async cliAuthorizePage(req: HttpRequest): Promise<HttpResponse> {
    const params = parse(cliAuthorizeSchema, {
      redirect_uri: req.query?.redirect_uri,
      state: req.query?.state,
      code_challenge: req.query?.code_challenge,
      code_challenge_method: req.query?.code_challenge_method
    });
    const redirectUri = validateLoopbackRedirect(params.redirect_uri);
    const session = await this.tryBrowserSession(req);
    if (!session) {
      const returnTo = '/auth/cli/authorize?' + new URLSearchParams({
        redirect_uri: redirectUri,
        state: params.state,
        code_challenge: params.code_challenge,
        code_challenge_method: params.code_challenge_method
      }).toString();
      return {
        status: 302,
        headers: {
          location: this.options.appOrigin + '/auth/google?return_to=' + encodeURIComponent(returnTo),
          'cache-control': 'private, no-store'
        },
        body: ''
      };
    }
    const csrf = csrfToken(session.sessionToken);
    const body = '<!doctype html><html><head><meta charset="utf-8"><title>Approve Milestr CLI sign-in</title></head><body>' +
      '<h1>Approve Milestr CLI sign-in</h1>' +
      '<p>Signed in as <strong>' + escapeHtml(session.principal.displayName) + '</strong> (' + escapeHtml(session.principal.email) + ').</p>' +
      '<p>Allow the local Milestr CLI to access your account with a revocable 30-day CLI credential?</p>' +
      '<form method="POST" action="/auth/cli/authorize">' +
      '<input type="hidden" name="_csrf" value="' + escapeHtml(csrf) + '">' +
      '<input type="hidden" name="redirect_uri" value="' + escapeHtml(redirectUri) + '">' +
      '<input type="hidden" name="state" value="' + escapeHtml(params.state) + '">' +
      '<input type="hidden" name="code_challenge" value="' + escapeHtml(params.code_challenge) + '">' +
      '<input type="hidden" name="code_challenge_method" value="S256">' +
      '<button type="submit" name="decision" value="approve">Approve CLI sign-in</button> ' +
      '<button type="submit" name="decision" value="deny">Cancel</button>' +
      '</form></body></html>';
    return {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'private, no-store',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
        'referrer-policy': 'no-referrer'
      },
      body
    };
  }

  private async cliAuthorizeApprove(req: HttpRequest): Promise<HttpResponse> {
    const session = cookies(req)['__Host-milestr_session'];
    if (!session) return fail('FORBIDDEN', 'Authentication required', { unauthenticated: true });
    const origin = header(req, 'origin');
    if (origin !== undefined && origin !== this.options.appOrigin) return fail('FORBIDDEN', 'CSRF validation failed');
    const fields = parseFormOrJson(req);
    const csrf = header(req, 'x-csrf-token') ?? fields._csrf;
    if (!csrf || !safeEqual(csrf, csrfToken(session))) return fail('FORBIDDEN', 'CSRF validation failed');
    const p = await this.verify({ token: session, channel: 'browser' });
    requireHuman(p);

    const params = parse(cliAuthorizeSchema, {
      redirect_uri: fields.redirect_uri,
      state: fields.state,
      code_challenge: fields.code_challenge,
      code_challenge_method: fields.code_challenge_method
    });
    const redirectUri = validateLoopbackRedirect(params.redirect_uri);

    if (fields.decision === 'deny') {
      const target = new URL(redirectUri);
      target.searchParams.set('error', 'access_denied');
      target.searchParams.set('state', params.state);
      return { status: 302, headers: { location: target.toString(), 'cache-control': 'private, no-store' }, body: '' };
    }

    const code = randomToken('mls_code_');
    const expiresAtMs = this.now() + 5 * 60 * 1000;
    await this.db.transact([
      create(A, item('CLICODE#' + sha256(code), 'CODE', {
        userId: p.userId,
        redirectUri,
        codeChallenge: params.code_challenge,
        expiresAtMs,
        expiresAt: Math.floor(expiresAtMs / 1000)
      })),
      ...this.principalChecks(p),
      this.audit(p.userId, 'cli.authorize')
    ]);
    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    target.searchParams.set('state', params.state);
    return { status: 302, headers: { location: target.toString(), 'cache-control': 'private, no-store' }, body: '' };
  }

  private async cliToken(req: HttpRequest): Promise<HttpResponse> {
    const fields = parseFormOrJson(req);
    const body = parse(z.object({
      grant_type: z.literal('authorization_code'),
      code: z.string().min(1).max(500),
      redirect_uri: z.string().min(1).max(500),
      code_verifier: z.string().min(43).max(200)
    }), fields);
    const redirectUri = validateLoopbackRedirect(body.redirect_uri);
    const stored = await this.db.get(A, 'CLICODE#' + sha256(body.code), 'CODE');
    if (!stored || stored.expiresAtMs <= this.now()) {
      return fail('FORBIDDEN', 'Invalid or expired authorization code', { unauthenticated: true });
    }
    try {
      await this.db.transact([remove(A, stored, { type: 'exists' })]);
    } catch (error) {
      if (error instanceof TransactionCanceled) {
        return fail('FORBIDDEN', 'Authorization code was already used', { unauthenticated: true });
      }
      throw error;
    }
    const expectedChallenge = Buffer.from(sha256(body.code_verifier), 'hex').toString('base64url');
    if (stored.redirectUri !== redirectUri || !safeEqual(expectedChallenge, stored.codeChallenge)) {
      return fail('FORBIDDEN', 'PKCE verification failed', { unauthenticated: true });
    }
    const user = await this.db.get(A, 'USER#' + stored.userId, 'PROFILE');
    if (!user || user.status !== 'active') return fail('FORBIDDEN', 'Account is not active', { unauthenticated: true });

    const issued = this.newCredential(user.userId, 'cli', null, 30, ['api']);
    await this.db.transact([
      ...issued.actions,
      check(A, user, { authorizationVersion: user.authorizationVersion }),
      this.audit(user.userId, 'cli.token', issued.credentialId)
    ]);
    return json(200, {
      access_token: issued.token,
      token_type: 'Bearer',
      expires_at: issued.expiresAt,
      credential_id: issued.credentialId,
      user: { userId: user.userId, displayName: user.displayName, email: user.email, type: 'cli' }
    });
  }


  private oauthProtectedResourceMetadata(): HttpResponse {
    return json(200, {
      resource: this.options.appOrigin + '/mcp',
      authorization_servers: [this.options.appOrigin],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp:read', 'mcp:write', 'mcp:delete', 'mcp:restore']
    });
  }

  private oauthAuthorizationServerMetadata(): HttpResponse {
    return json(200, {
      issuer: this.options.appOrigin,
      authorization_endpoint: this.options.appOrigin + '/oauth/authorize',
      token_endpoint: this.options.appOrigin + '/oauth/token',
      revocation_endpoint: this.options.appOrigin + '/oauth/revoke',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['mcp:read', 'mcp:write', 'mcp:delete', 'mcp:restore']
    });
  }

  private assertMcpResource(resource: string | undefined): string {
    const expected = this.options.appOrigin + '/mcp';
    if (resource !== undefined && resource !== '' && resource !== expected) {
      return fail('FORBIDDEN', 'Token audience must be bound to the Milestr MCP endpoint');
    }
    return expected;
  }

  private async mcpOAuthAuthorizePage(req: HttpRequest): Promise<HttpResponse> {
    const params = parse(z.object({
      response_type: z.literal('code'),
      client_id: z.string().min(1).max(500),
      redirect_uri: z.string().min(1).max(500),
      state: z.string().min(1).max(200),
      code_challenge: pkceChallenge,
      code_challenge_method: z.literal('S256'),
      scope: z.string().max(200).optional(),
      resource: z.string().max(500).optional()
    }), req.query ?? {});
    const clientId = validateOAuthClientId(params.client_id);
    const redirectUri = validateOAuthRedirect(params.redirect_uri);
    const resource = this.assertMcpResource(params.resource);

    const session = await this.tryBrowserSession(req);
    if (!session) {
      const q = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        state: params.state,
        code_challenge: params.code_challenge,
        code_challenge_method: 'S256',
        resource,
        ...(params.scope ? { scope: params.scope } : {})
      });
      return {
        status: 302,
        headers: {
          location: this.options.appOrigin + '/auth/google?return_to=' + encodeURIComponent('/oauth/authorize?' + q.toString()),
          'cache-control': 'private, no-store'
        },
        body: ''
      };
    }

    const { dashboards } = await this.options.bus.invoke<{ dashboards: Array<{ dashboardId: string; title: string; role: string }> }>(
      'auth', 'dashboards', 'listForUser', { userId: session.principal.userId }
    );
    const csrf = csrfToken(session.sessionToken);
    const dashBoxes = dashboards.map((d) =>
      '<label><input type="checkbox" name="dashboard_id" value="' + escapeHtml(d.dashboardId) + '" checked> ' +
      escapeHtml(d.title) + ' (' + escapeHtml(d.role) + ')</label><br>'
    ).join('');
    const body = '<!doctype html><html><head><meta charset="utf-8"><title>Authorize MCP client</title></head><body>' +
      '<h1>Authorize MCP client</h1>' +
      '<p>Client: <strong>' + escapeHtml(clientId) + '</strong></p>' +
      '<p>Signed in as ' + escapeHtml(session.principal.displayName) + ' (' + escapeHtml(session.principal.email) + ').</p>' +
      '<form method="POST" action="/oauth/authorize">' +
      '<input type="hidden" name="_csrf" value="' + escapeHtml(csrf) + '">' +
      '<input type="hidden" name="client_id" value="' + escapeHtml(clientId) + '">' +
      '<input type="hidden" name="redirect_uri" value="' + escapeHtml(redirectUri) + '">' +
      '<input type="hidden" name="state" value="' + escapeHtml(params.state) + '">' +
      '<input type="hidden" name="code_challenge" value="' + escapeHtml(params.code_challenge) + '">' +
      '<input type="hidden" name="code_challenge_method" value="S256">' +
      '<input type="hidden" name="resource" value="' + escapeHtml(resource) + '">' +
      '<fieldset><legend>Dashboards</legend>' + (dashBoxes || '<p>No dashboards yet.</p>') + '</fieldset>' +
      '<fieldset><legend>Permissions</legend>' +
      '<label><input type="checkbox" name="permission" value="read" checked> Read</label> ' +
      '<label><input type="checkbox" name="permission" value="write"> Write</label> ' +
      '<label><input type="checkbox" name="permission" value="delete"> Delete</label> ' +
      '<label><input type="checkbox" name="permission" value="restore"> Restore</label>' +
      '</fieldset>' +
      '<button type="submit" name="decision" value="approve">Authorize</button> ' +
      '<button type="submit" name="decision" value="deny">Deny</button>' +
      '</form></body></html>';
    return {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'private, no-store',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
        'referrer-policy': 'no-referrer'
      },
      body
    };
  }

  private async mcpOAuthAuthorizeApprove(req: HttpRequest): Promise<HttpResponse> {
    const session = cookies(req)['__Host-milestr_session'];
    if (!session) return fail('FORBIDDEN', 'Authentication required', { unauthenticated: true });
    const origin = header(req, 'origin');
    if (origin !== undefined && origin !== this.options.appOrigin) return fail('FORBIDDEN', 'CSRF validation failed');
    const parsedForm = parseFormMulti(req);
    const csrf = header(req, 'x-csrf-token') ?? parsedForm.single._csrf;
    if (!csrf || !safeEqual(csrf, csrfToken(session))) return fail('FORBIDDEN', 'CSRF validation failed');
    const p = await this.verify({ token: session, channel: 'browser' });
    requireHuman(p);

    const params = parse(z.object({
      client_id: z.string().min(1).max(500),
      redirect_uri: z.string().min(1).max(500),
      state: z.string().min(1).max(200),
      code_challenge: pkceChallenge,
      code_challenge_method: z.literal('S256'),
      resource: z.string().max(500).optional()
    }), parsedForm.single);
    const clientId = validateOAuthClientId(params.client_id);
    const redirectUri = validateOAuthRedirect(params.redirect_uri);
    const resource = this.assertMcpResource(params.resource);

    if (parsedForm.single.decision === 'deny') {
      const target = new URL(redirectUri);
      target.searchParams.set('error', 'access_denied');
      target.searchParams.set('state', params.state);
      return { status: 302, headers: { location: target.toString(), 'cache-control': 'private, no-store' }, body: '' };
    }

    let grants: Array<{ dashboardId: string; permissions: Permission[] }> = [];
    if (parsedForm.json && Array.isArray(parsedForm.json.grants)) {
      grants = parse(z.array(grantSchema).max(50), parsedForm.json.grants);
    } else {
      const dashIds = [...new Set(parsedForm.multi.dashboard_id ?? [])];
      const rawPerms = parsedForm.multi.permission ?? ['read'];
      const perms = parse(z.array(permission).min(1).max(4), rawPerms);
      grants = dashIds.map((dashboardId) => ({ dashboardId, permissions: perms }));
    }

    const agentId = uuid();
    const credential: Credential = { token: session, channel: 'browser' };
    const grantActions = [];
    for (const grant of grants) {
      grantActions.push(create(A, await this.grantItem(p, credential, agentId, grant, 0)));
    }
    const scopes = [...new Set(grants.flatMap((g) => g.permissions).map((perm) => 'mcp:' + perm))];
    const code = randomToken('mls_oauth_');
    const expiresAtMs = this.now() + 5 * 60 * 1000;
    const agentName = 'MCP OAuth: ' + clientId.slice(0, 80);

    await this.db.transact([
      create(A, item('USER#' + p.userId, 'AGENT#' + agentId, {
        agentId, name: agentName, oauthClientId: clientId,
        createdAt: this.iso(), disabledAt: null, authorizationVersion: 1
      })),
      ...grantActions,
      create(A, item('OAUTH_CODE#' + sha256(code), 'CODE', {
        userId: p.userId, agentId, clientId, redirectUri, resource,
        codeChallenge: params.code_challenge, scopes,
        expiresAtMs, expiresAt: Math.floor(expiresAtMs / 1000)
      })),
      ...this.principalChecks(p),
      this.audit(p.userId, 'oauth.authorize', agentId)
    ]);

    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    target.searchParams.set('state', params.state);
    return { status: 302, headers: { location: target.toString(), 'cache-control': 'private, no-store' }, body: '' };
  }

  private async revokeOAuthFamily(userId: string, familyId: string, reason: string): Promise<void> {
    const userPk = 'USER#' + userId;
    const rts = await this.db.query(A, userPk, 'RT#' + familyId + '#');
    const creds = (await this.db.query(A, userPk, 'CRED#')).filter((c) => c.oauthFamilyId === familyId && !c.revokedAt);
    const toRevoke = [
      ...rts.filter((r) => !r.revokedAt).map((r) => put(A, { ...r, revokedAt: this.iso() })),
      ...creds.map((c) => put(A, this.revoked(c)))
    ];
    for (let i = 0; i < toRevoke.length; i += 90) {
      await this.db.transact([
        ...toRevoke.slice(i, i + 90),
        this.audit(userId, reason, familyId)
      ]);
    }
    if (toRevoke.length === 0) {
      await this.db.transact([this.audit(userId, reason, familyId)]);
    }
  }

  private async mcpOAuthToken(req: HttpRequest): Promise<HttpResponse> {
    const fields = parseFormOrJson(req);
    const grantType = fields.grant_type;

    if (grantType === 'authorization_code') {
      const body = parse(z.object({
        grant_type: z.literal('authorization_code'),
        code: z.string().min(1).max(500),
        redirect_uri: z.string().min(1).max(500),
        client_id: z.string().min(1).max(500),
        code_verifier: z.string().min(43).max(200),
        resource: z.string().max(500).optional()
      }), fields);
      const resource = this.assertMcpResource(body.resource);
      const stored = await this.db.get(A, 'OAUTH_CODE#' + sha256(body.code), 'CODE');
      if (!stored || stored.expiresAtMs <= this.now()) {
        return fail('FORBIDDEN', 'Invalid or expired authorization code', { unauthenticated: true });
      }
      try {
        await this.db.transact([remove(A, stored, { type: 'exists' })]);
      } catch (error) {
        if (error instanceof TransactionCanceled) {
          return fail('FORBIDDEN', 'Authorization code was already used', { unauthenticated: true });
        }
        throw error;
      }
      const expectedChallenge = Buffer.from(sha256(body.code_verifier), 'hex').toString('base64url');
      if (stored.clientId !== body.client_id || stored.redirectUri !== body.redirect_uri ||
          stored.resource !== resource || !safeEqual(expectedChallenge, stored.codeChallenge)) {
        return fail('FORBIDDEN', 'OAuth client or PKCE verification failed', { unauthenticated: true });
      }

      const [user, agent] = await Promise.all([
        this.db.get(A, 'USER#' + stored.userId, 'PROFILE'),
        this.db.get(A, 'USER#' + stored.userId, 'AGENT#' + stored.agentId)
      ]);
      if (!user || user.status !== 'active' || !agent || agent.disabledAt) {
        return fail('FORBIDDEN', 'Account or MCP connection is not active', { unauthenticated: true });
      }

      const familyId = uuid();
      const access = this.newCredential(user.userId, 'agent', agent.agentId, 1, ['mcp'], {
        expiresInMs: 3600 * 1000,
        resource,
        oauthFamilyId: familyId,
        scopes: stored.scopes ?? []
      });
      const refreshToken = randomToken('mls_rt_');
      const refreshHash = sha256(refreshToken);
      const rtExpiresAtMs = this.now() + 30 * DAY;

      await this.db.transact([
        ...access.actions,
        create(A, item('USER#' + user.userId, 'RT#' + familyId + '#1', {
          familyId, seq: 1, userId: user.userId, agentId: agent.agentId,
          clientId: stored.clientId, resource, scopes: stored.scopes ?? [],
          tokenHash: refreshHash, createdAt: this.iso(),
          expiresAtMs: rtExpiresAtMs, expiresAt: Math.floor(rtExpiresAtMs / 1000),
          usedAt: null, revokedAt: null
        })),
        create(A, item('OAUTH_RT#' + refreshHash, 'LOOKUP', { userId: user.userId, familyId, seq: 1 })),
        check(A, user, { authorizationVersion: user.authorizationVersion }),
        check(A, agent, { authorizationVersion: agent.authorizationVersion }),
        this.audit(user.userId, 'oauth.token', agent.agentId)
      ]);
      return json(200, {
        access_token: access.token,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: refreshToken,
        scope: (stored.scopes ?? []).join(' '),
        resource
      });
    }

    if (grantType === 'refresh_token') {
      const body = parse(z.object({
        grant_type: z.literal('refresh_token'),
        refresh_token: z.string().min(10).max(500),
        client_id: z.string().min(1).max(500),
        resource: z.string().max(500).optional()
      }), fields);
      const resource = this.assertMcpResource(body.resource);
      const lookup = await this.db.get(A, 'OAUTH_RT#' + sha256(body.refresh_token), 'LOOKUP');
      if (!lookup) return fail('FORBIDDEN', 'Invalid refresh token', { unauthenticated: true });
      const rt = await this.db.get(A, 'USER#' + lookup.userId, 'RT#' + lookup.familyId + '#' + lookup.seq);
      if (!rt || rt.clientId !== body.client_id || rt.resource !== resource) {
        return fail('FORBIDDEN', 'Invalid refresh token', { unauthenticated: true });
      }
      // Reuse detection: if a rotated or revoked refresh token is presented again, revoke the entire family!
      if (rt.usedAt || rt.revokedAt) {
        await this.revokeOAuthFamily(rt.userId, rt.familyId, 'oauth.reuse_revoked');
        return fail('FORBIDDEN', 'Refresh token reuse detected; token family revoked', { unauthenticated: true });
      }
      if (rt.expiresAtMs <= this.now()) {
        return fail('FORBIDDEN', 'Refresh token expired', { unauthenticated: true });
      }

      const [user, agent] = await Promise.all([
        this.db.get(A, 'USER#' + rt.userId, 'PROFILE'),
        this.db.get(A, 'USER#' + rt.userId, 'AGENT#' + rt.agentId)
      ]);
      if (!user || user.status !== 'active' || !agent || agent.disabledAt) {
        return fail('FORBIDDEN', 'Account or MCP connection is not active', { unauthenticated: true });
      }

      const nextSeq = (rt.seq as number) + 1;
      const access = this.newCredential(user.userId, 'agent', agent.agentId, 1, ['mcp'], {
        expiresInMs: 3600 * 1000,
        resource,
        oauthFamilyId: rt.familyId,
        scopes: rt.scopes ?? []
      });
      const nextRefresh = randomToken('mls_rt_');
      const nextHash = sha256(nextRefresh);
      const rtExpiresAtMs = this.now() + 30 * DAY;

      try {
        await this.db.transact([
          put(A, { ...rt, usedAt: this.iso() }, match({ usedAt: null, revokedAt: null })),
          ...access.actions,
          create(A, item('USER#' + user.userId, 'RT#' + rt.familyId + '#' + nextSeq, {
            familyId: rt.familyId, seq: nextSeq, userId: user.userId, agentId: agent.agentId,
            clientId: rt.clientId, resource, scopes: rt.scopes ?? [],
            tokenHash: nextHash, createdAt: this.iso(),
            expiresAtMs: rtExpiresAtMs, expiresAt: Math.floor(rtExpiresAtMs / 1000),
            usedAt: null, revokedAt: null
          })),
          create(A, item('OAUTH_RT#' + nextHash, 'LOOKUP', { userId: user.userId, familyId: rt.familyId, seq: nextSeq })),
          check(A, user, { authorizationVersion: user.authorizationVersion }),
          check(A, agent, { authorizationVersion: agent.authorizationVersion }),
          this.audit(user.userId, 'oauth.refresh', agent.agentId)
        ]);
      } catch (error) {
        if (error instanceof TransactionCanceled) {
          await this.revokeOAuthFamily(rt.userId, rt.familyId, 'oauth.reuse_revoked');
          return fail('FORBIDDEN', 'Refresh token reuse detected; token family revoked', { unauthenticated: true });
        }
        throw error;
      }

      return json(200, {
        access_token: access.token,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: nextRefresh,
        scope: (rt.scopes ?? []).join(' '),
        resource
      });
    }

    return fail('VALIDATION_ERROR', 'Unsupported grant_type');
  }

  private async mcpOAuthRevoke(req: HttpRequest): Promise<HttpResponse> {
    const fields = parseFormOrJson(req);
    const token = fields.token;
    if (typeof token === 'string' && token.length > 0 && token.length <= 500) {
      const hash = sha256(token);
      const rtLookup = await this.db.get(A, 'OAUTH_RT#' + hash, 'LOOKUP');
      if (rtLookup) {
        await this.revokeOAuthFamily(rtLookup.userId, rtLookup.familyId, 'oauth.revoke');
      } else {
        const tokLookup = await this.db.get(A, 'TOKEN#' + hash, 'LOOKUP');
        if (tokLookup) {
          const cred = await this.db.get(A, 'USER#' + tokLookup.userId, 'CRED#' + tokLookup.credentialId);
          if (cred && !cred.revokedAt) {
            await this.db.transact([put(A, this.revoked(cred)), this.audit(tokLookup.userId, 'oauth.revoke', cred.credentialId)]);
          }
        }
      }
    }
    return json(200, { revoked: true });
  }

  private async exportAccount(p: Principal): Promise<HttpResponse> {
    const userPk = 'USER#' + p.userId;
    const [profile, workspaces, agents, sessions, credentials, dashboardExport] = await Promise.all([
      this.db.get(A, userPk, 'PROFILE'),
      this.db.query(A, userPk, 'WORKSPACE#'),
      this.db.query(A, userPk, 'AGENT#'),
      this.db.query(A, userPk, 'SESSION#'),
      this.db.query(A, userPk, 'CRED#'),
      this.options.bus.invoke<{ dashboards: unknown[] }>('auth', 'dashboards', 'exportForUser', { userId: p.userId })
    ]);
    await this.db.transact([this.audit(p.userId, 'account.export')]);
    return json(200, {
      exportedAt: this.iso(),
      profile: profile ? {
        userId: profile.userId,
        displayName: profile.displayName,
        email: profile.email,
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt
      } : null,
      workspaces: workspaces.map((w) => ({ workspaceId: w.workspaceId, name: w.name })),
      agents: agents.map((a) => ({ agentId: a.agentId, name: a.name, createdAt: a.createdAt, disabledAt: a.disabledAt ?? null })),
      sessions: [
        ...sessions.map((s) => ({ sessionId: s.sessionId, type: 'browser', createdAt: s.createdAt, revokedAt: s.revokedAt ?? null })),
        ...credentials.filter((c) => c.credentialType === 'cli').map((c) => ({ sessionId: c.credentialId, type: 'cli', createdAt: c.createdAt, revokedAt: c.revokedAt ?? null }))
      ],
      dashboards: dashboardExport.dashboards
    });
  }

  private async deleteAccount(p: Principal): Promise<HttpResponse> {
    if (p.type !== 'browser') {
      return fail('FORBIDDEN', 'Account deletion requires a signed-in browser session');
    }
    if (p.authTime === undefined || this.now() - p.authTime > 10 * 60 * 1000) {
      return fail('FORBIDDEN', 'Recent sign-in required to delete account. Re-authenticate with /auth/google?fresh=1');
    }
    const userPk = 'USER#' + p.userId;
    const profile = await this.db.get(A, userPk, 'PROFILE');
    if (!profile || profile.status !== 'active') return fail('NOT_FOUND', 'Account not found');

    const time = this.iso();
    const [sessions, creds, agents, rts, identityRecord] = await Promise.all([
      this.db.query(A, userPk, 'SESSION#'),
      this.db.query(A, userPk, 'CRED#'),
      this.db.query(A, userPk, 'AGENT#'),
      this.db.query(A, userPk, 'RT#'),
      this.db.get(A, userPk, 'IDENTITY#google')
    ]);

    const firstActions = [
      put(A, {
        ...profile, status: 'deleting', deletedAt: time, updatedAt: time,
        authorizationVersion: profile.authorizationVersion + 1
      }, match({ authorizationVersion: profile.authorizationVersion, status: 'active' })),
      create(A, item('DELETION#' + p.userId, 'LEDGER', { userId: p.userId, deletedAt: time })),
      this.audit(p.userId, 'account.delete')
    ];
    if (identityRecord?.googleSub) {
      firstActions.push(remove(A, { pk: 'IDENTITY#google#' + identityRecord.googleSub, sk: 'IDENTITY' }));
    }
    await this.db.transact(firstActions);

    const revocations = [
      ...sessions.filter((s) => !s.revokedAt).map((s) => put(A, this.revoked(s))),
      ...creds.filter((c) => !c.revokedAt).map((c) => put(A, this.revoked(c))),
      ...rts.filter((r) => !r.revokedAt).map((r) => put(A, { ...r, revokedAt: time })),
      ...agents.filter((a) => !a.disabledAt).map((a) => put(A, { ...a, disabledAt: time, authorizationVersion: a.authorizationVersion + 1 }))
    ];
    for (let i = 0; i < revocations.length; i += 90) {
      await this.db.transact(revocations.slice(i, i + 90));
    }

    const purge = await this.options.bus.invoke<{ trashedDashboards: number; removedMemberships: number; anonymizedAuditEvents: number }>(
      'auth', 'dashboards', 'purgeUser', { userId: p.userId }
    );

    const response = json(200, { deleted: true, ...purge });
    response.cookies = [this.cookie('__Host-milestr_session', '', 0)];
    return response;
  }

  private async loadOrCreateUser(identity: VerifiedIdentity): Promise<Item> {
    const identityPk = 'IDENTITY#google#' + identity.googleSub;
    for (let attempt = 0; attempt < 3; attempt++) {
      const existing = await this.db.get(A, identityPk, 'IDENTITY');
      if (existing) {
        const user = await this.db.get(A, 'USER#' + existing.userId, 'PROFILE');
        if (!user) return fail('UNAVAILABLE', 'Account record is missing');
        const updated = { ...user, email: identity.email, emailVerified: identity.emailVerified, avatarUrl: identity.avatarUrl, updatedAt: this.iso() };
        try {
          await this.db.transact([put(A, updated, match({ authorizationVersion: user.authorizationVersion }))]);
          return updated;
        } catch (error) {
          if (!(error instanceof TransactionCanceled)) throw error;
          continue;
        }
      }
      const userId = uuid();
      const workspaceId = uuid();
      const time = this.iso();
      const user = item('USER#' + userId, 'PROFILE', {
        userId, workspaceId, displayName: identity.name, email: identity.email,
        emailVerified: identity.emailVerified, avatarUrl: identity.avatarUrl,
        status: 'active', createdAt: time, updatedAt: time, deletedAt: null, authorizationVersion: 1
      });
      try {
        await this.db.transact([
          create(A, user),
          create(A, item(identityPk, 'IDENTITY', { userId, cognitoSub: identity.cognitoSub })),
          create(A, item(user.pk, 'IDENTITY#google', { googleSub: identity.googleSub, cognitoSub: identity.cognitoSub })),
          create(A, item(user.pk, 'WORKSPACE#' + workspaceId, { workspaceId, name: 'Personal', owner: userId })),
          this.audit(userId, 'account.create')
        ]);
        return user;
      } catch (error) {
        if (!(error instanceof TransactionCanceled)) throw error;
      }
    }
    return fail('UNAVAILABLE', 'Could not create or load the account');
  }
}
