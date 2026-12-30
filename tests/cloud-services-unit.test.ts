import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalPlatform, startLocalServers } from '../src/cloud/local';
import type { LocalPlatform } from '../src/cloud/local';
import { LocalDynamoStore, LocalObjectStore } from '../src/cloud/local-storage';
import { TABLES, sha256, randomToken } from '../src/cloud/common';
import type { HttpRequest } from '../src/cloud/common';
import { normalizeError, readDocument, McpOperationError } from '../src/mcp/contract';
import { CliError, ConflictError, LockError, MigrationError, NotFoundError, ValidationError } from '../src/errors';
import { createDashboardData } from '../src/actions/operations';

const alice = { sub: 'alice', email: 'alice@example.test', name: 'Alice' };
const bob = { sub: 'bob', email: 'bob@example.test', name: 'Bob' };

interface User {
  cookie: string;
  csrf: string;
  userId: string;
  cli: string;
}

describe('cloud services, storage persistence, local server, and contract unit tests', () => {
  let tempDir: string;
  let clock: number;
  let p: LocalPlatform;
  let servers: Awaited<ReturnType<typeof startLocalServers>> | undefined;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-svc-unit-'));
    clock = Date.now();
    p = createLocalPlatform({ now: () => clock });
    servers = undefined;
  });

  afterEach(async () => {
    if (servers) await servers.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function req(method: string, route: string, opts: { user?: User; token?: string; body?: unknown; headers?: Record<string, string>; view?: boolean } = {}) {
    const url = new URL(route, 'http://local');
    const headers: Record<string, string> = { 'content-type': 'application/json', ...opts.headers };
    if (opts.user) {
      headers.cookie = opts.user.cookie;
      headers['x-csrf-token'] = opts.user.csrf;
    }
    if (opts.token) headers.authorization = 'Bearer ' + opts.token;
    const r: HttpRequest = {
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers,
      ...(opts.body !== undefined ? { body: typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body) } : {})
    };
    const res = await (opts.view ? p.view(r) : p.app(r));
    let data: any = null;
    try { data = res.body ? JSON.parse(res.body) : null; } catch { data = res.body; }
    return { ...res, data };
  }

  async function login(identity = alice): Promise<User> {
    const start = await p.app({ method: 'GET', path: '/auth/google' });
    const cb = new URL(p.oidc.authorize(start.headers.location!, identity));
    const binding = start.cookies![0]!.split(';')[0]!;
    const done = await p.app({
      method: 'GET',
      path: cb.pathname,
      query: Object.fromEntries(cb.searchParams),
      headers: { cookie: binding }
    });
    const cookie = done.cookies!.find((c) => c.startsWith('__Host-milestr_session='))!.split(';')[0]!;
    const user: User = { cookie, csrf: '', userId: '', cli: '' };
    const me = await req('GET', '/api/v1/me', { user });
    user.csrf = me.data.csrfToken;
    user.userId = me.data.userId;
    const cli = await req('POST', '/api/v1/sessions/cli', { user, body: {} });
    user.cli = cli.data.token;
    return user;
  }

  it('persists LocalDynamoStore and LocalObjectStore to disk and reloads', async () => {
    const dir = path.join(tempDir, 'persist');
    const db1 = new LocalDynamoStore(dir);
    await db1.transact([
      { kind: 'put', table: TABLES.auth, key: { pk: 'P1', sk: 'S1' }, item: { pk: 'P1', sk: 'S1', v: 42 } }
    ]);
    const db2 = new LocalDynamoStore(dir);
    expect(await db2.get(TABLES.auth, 'P1', 'S1')).toMatchObject({ v: 42 });

    const s3a = new LocalObjectStore(dir);
    const body = JSON.stringify({ hello: 'persist' });
    const ptr = await s3a.put('doc/1.json', body, sha256(body));
    const s3b = new LocalObjectStore(dir);
    expect(await s3b.get(ptr.key, ptr.versionId)).toBe(body);
    await s3b.delete(ptr.key);
  });

  it('serves local account pages and rejects invalid Host header', async () => {
    const platform = createLocalPlatform({ directory: path.join(tempDir, 'local-srv') });
    servers = await startLocalServers(platform);

    const home = await fetch(servers.appOrigin + '/');
    expect(home.status).toBe(200);
    expect(await home.text()).toContain('Milestr');

    const dashPage = await fetch(servers.appOrigin + '/dashboards/dash-123');
    expect(dashPage.status).toBe(200);
    expect(await dashPage.text()).toContain('dash-123');

    // Invalid host header via raw HTTP
    const http = await import('node:http');
    const port = Number(new URL(servers.appOrigin).port);
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: '/', headers: { Host: 'evil.example.com' } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      r.on('error', reject);
      r.end();
    });
    expect(badHostStatus).toBe(403);
  });

  it('covers sessions list/revoke/revoke-all, agents list/grant/ungrant, and OAuth unauthenticated redirect + revoke', async () => {
    const u = await login(alice);

    // Create a dashboard
    const d = await req('POST', '/api/v1/dashboards', { user: u, body: { title: 'Auth Coverage', idempotencyKey: 'ac-1' } });
    const dashId = d.data.dashboardId;

    // Sessions list
    const sessList = await req('GET', '/api/v1/sessions', { user: u });
    expect(sessList.status).toBe(200);
    expect(sessList.data.sessions.length).toBeGreaterThanOrEqual(2);
    const cliSess = sessList.data.sessions.find((s: any) => s.type === 'cli');

    // Revoke single session & 404
    const revOne = await req('DELETE', '/api/v1/sessions/' + cliSess.sessionId, { user: u });
    expect(revOne.status).toBe(200);
    const rev404 = await req('DELETE', '/api/v1/sessions/nonexistent-id', { user: u });
    expect(rev404.status).toBe(404);

    // Create agent, list agents, PUT grant, DELETE grant, unknown route 404
    const ag = await req('POST', '/api/v1/agents', {
      user: u,
      body: { name: 'Worker Bot', grants: [{ dashboardId: dashId, permissions: ['read'] }] }
    });
    expect(ag.status).toBe(201);
    const agentId = ag.data.agentId;

    const agList = await req('GET', '/api/v1/agents', { user: u });
    expect(agList.status).toBe(200);
    expect(agList.data.agents.length).toBeGreaterThanOrEqual(1);

    const putGrant = await req('PUT', '/api/v1/agents/' + agentId + '/grants/' + dashId, {
      user: u,
      body: { permissions: ['read', 'write'] }
    });
    expect(putGrant.status).toBe(200);
    expect(putGrant.data.permissions).toEqual(['read', 'write']);

    const delGrant = await req('DELETE', '/api/v1/agents/' + agentId + '/grants/' + dashId, { user: u });
    expect(delGrant.status).toBe(200);
    expect(delGrant.data.active).toBe(false);

    const delMissingGrant = await req('DELETE', '/api/v1/agents/' + agentId + '/grants/no-such-dash', { user: u });
    expect(delMissingGrant.status).toBe(404);

    const unknownRoute = await req('GET', '/api/v1/does-not-exist', { user: u });
    expect(unknownRoute.status).toBe(404);

    // OAuth unauthenticated /oauth/authorize redirect
    const clientId = 'https://client.example.test/oauth-client.json';
    const verifier = randomToken();
    const challenge = Buffer.from(sha256(verifier), 'hex').toString('base64url');

    const unauthAuthz = await req('GET', '/oauth/authorize?' + new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: 'http://127.0.0.1:43210/cb',
      state: 'st1',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: p.state.appOrigin + '/mcp',
      scope: 'mcp:read'
    }).toString());
    expect(unauthAuthz.status).toBe(302);
    expect(unauthAuthz.headers.location).toContain('/auth/google?return_to=');

    // Revoke agent access token via /oauth/revoke
    const revTok = await req('POST', '/oauth/revoke', { body: { token: ag.data.token } });
    expect(revTok.status).toBe(200);

    // Revoke all sessions
    const revAll = await req('DELETE', '/api/v1/sessions', { user: u });
    expect(revAll.status).toBe(200);
    expect(revAll.data.revoked).toBeGreaterThanOrEqual(1);
  });

  it('covers dashboard HTML export, members management, invitations list/revoke, share-links list, trash, and cleanup', async () => {
    const a = await login(alice);
    const b = await login(bob);

    const d = await req('POST', '/api/v1/dashboards', { user: a, body: { title: 'Dash Coverage', idempotencyKey: 'dc-1' } });
    const dashId = d.data.dashboardId;

    // Export HTML & invalid format
    const expHtml = await req('GET', '/api/v1/dashboards/' + dashId + '/export?format=html', { user: a });
    expect(expHtml.status).toBe(200);
    expect(expHtml.body).toContain('<!DOCTYPE html>');
    const expBad = await req('GET', '/api/v1/dashboards/' + dashId + '/export?format=csv', { user: a });
    expect(expBad.status).toBe(400);

    // Create two invitations, list invitations, accept one as Bob, revoke the other
    const inv1 = await req('POST', '/api/v1/dashboards/' + dashId + '/invitations', {
      user: a,
      body: { email: 'bob@example.test', role: 'editor' }
    });
    expect(inv1.status).toBe(201);
    const inv2 = await req('POST', '/api/v1/dashboards/' + dashId + '/invitations', {
      user: a,
      body: { email: 'charlie@example.test', role: 'viewer' }
    });
    expect(inv2.status).toBe(201);

    const invList = await req('GET', '/api/v1/dashboards/' + dashId + '/invitations', { user: a });
    expect(invList.status).toBe(200);
    expect(invList.data.invitations).toHaveLength(2);

    const revInv = await req('DELETE', '/api/v1/dashboards/' + dashId + '/invitations/' + inv2.data.invitationId, { user: a });
    expect(revInv.status).toBe(200);
    // Revoke already-revoked invitation (idempotent) & missing invitation (404)
    const revInvAgain = await req('DELETE', '/api/v1/dashboards/' + dashId + '/invitations/' + inv2.data.invitationId, { user: a });
    expect(revInvAgain.status).toBe(200);
    const revInv404 = await req('DELETE', '/api/v1/dashboards/' + dashId + '/invitations/no-such-inv', { user: a });
    expect(revInv404.status).toBe(404);

    // Accept inv1 as Bob
    const acc = await req('POST', '/api/v1/invitations/accept', { user: b, body: { token: inv1.data.token } });
    expect(acc.status).toBe(200);

    // Members list, update role, invalid owner edit, remove member, missing member 404
    const memList = await req('GET', '/api/v1/dashboards/' + dashId + '/members', { user: a });
    expect(memList.status).toBe(200);
    expect(memList.data.members.length).toBe(2);

    const editOwner = await req('PUT', '/api/v1/dashboards/' + dashId + '/members/' + a.userId, { user: a, body: { role: 'viewer' } });
    expect(editOwner.status).toBe(400);

    const putMem = await req('PUT', '/api/v1/dashboards/' + dashId + '/members/' + b.userId, { user: a, body: { role: 'viewer' } });
    expect(putMem.status).toBe(200);
    expect(putMem.data.role).toBe('viewer');

    const delMem = await req('DELETE', '/api/v1/dashboards/' + dashId + '/members/' + b.userId, { user: a });
    expect(delMem.status).toBe(200);
    expect(delMem.data.active).toBe(false);

    const delMemAgain = await req('DELETE', '/api/v1/dashboards/' + dashId + '/members/' + b.userId, { user: a });
    expect(delMemAgain.status).toBe(404);

    // Share links: create & list
    const sl = await req('POST', '/api/v1/dashboards/' + dashId + '/share-links', { user: a, body: { label: 'Public', includeActivity: false } });
    expect(sl.status).toBe(201);
    const slList = await req('GET', '/api/v1/dashboards/' + dashId + '/share-links', { user: a });
    expect(slList.status).toBe(200);
    expect(slList.data.shareLinks).toHaveLength(1);

    // Mutate dashboard to create an older revision, then advance clock and run cleanup()
    const op = await req('POST', '/api/v1/dashboards/' + dashId + '/operations', {
      user: a,
      body: { operation: 'milestr_create_task', input: { id: 't1', title: 'Task 1', idempotencyKey: 'op-1', expectedRevision: 1 } }
    });
    expect(op.status).toBe(200);

    // Advance 120 days -> expires old revision 1
    clock += 120 * 24 * 60 * 60 * 1000;
    const c1 = await p.dashboards.cleanup();
    expect(c1.expiredRevisions).toBeGreaterThanOrEqual(1);

    // Advance 35 more days -> deletes unreferenced object
    clock += 35 * 24 * 60 * 60 * 1000;
    const c2 = await p.dashboards.cleanup();
    expect(c2.deletedObjects).toBeGreaterThanOrEqual(1);

    // Re-login after clock jump and trash dashboard
    const a2 = await login(alice);
    const trashed = await req('DELETE', '/api/v1/dashboards/' + dashId, { user: a2 });
    expect(trashed.status).toBe(200);
    expect(trashed.data.deleted).toBe(true);
  });

  it('covers normalizeError and readDocument error paths in contract.ts', () => {
    expect(normalizeError(new McpOperationError('CONFLICT', 'x')).code).toBe('CONFLICT');
    expect(normalizeError(new NotFoundError('missing')).code).toBe('NOT_FOUND');
    expect(normalizeError(new ConflictError('dup')).code).toBe('CONFLICT');
    expect(normalizeError(new LockError('locked')).code).toBe('CONFLICT');
    expect(normalizeError(new ValidationError('bad')).code).toBe('VALIDATION_ERROR');
    expect(normalizeError(new MigrationError('mig')).code).toBe('VALIDATION_ERROR');
    expect(normalizeError(new CliError('Task not found')).code).toBe('NOT_FOUND');
    expect(normalizeError(new CliError('Invalid flag')).code).toBe('VALIDATION_ERROR');
    expect(normalizeError(new Error('unexpected')).code).toBe('UNAVAILABLE');
    expect(normalizeError('string-err').code).toBe('UNAVAILABLE');

    const data = createDashboardData({ title: 'Test' });
    expect(() => readDocument(data, 'local', 'r1', 'milestr_unknown_read', {})).toThrow('Unsupported read');
  });

  it('covers RenderingService method/content-type validation, contract mutations/pagination, and purgeUser with memberships', async () => {
    const a = await login(alice);
    const b = await login(bob);

    // RenderingService (p.view) validation paths
    const sharePost = await req('POST', '/share/abcdefghijklmnop', { view: true });
    expect(sharePost.status).toBe(405);
    const viewGet = await req('GET', '/view/dash-1', { view: true });
    expect(viewGet.status).toBe(405);
    const viewBadJson = await req('POST', '/view/dash-1', { view: true, body: '{bad', headers: { 'content-type': 'application/json' } });
    expect(viewBadJson.status).toBe(400);
    const viewBadCt = await req('POST', '/view/dash-1', { view: true, body: 'ticket=x', headers: { 'content-type': 'text/plain' } });
    expect(viewBadCt.status).toBe(400);
    const viewJson = await req('POST', '/view/dash-1', { view: true, body: JSON.stringify({ ticket: 'bad-ticket' }), headers: { 'content-type': 'application/json' } });
    expect(viewJson.status).toBeGreaterThanOrEqual(400);

    // OAuth unsupported grant_type
    const badGrant = await req('POST', '/oauth/token', { body: { grant_type: 'client_credentials' } });
    expect(badGrant.status).toBe(400);

    // Create dashboard as Alice, invite Bob, Bob accepts, create share link + pending invite, then delete Bob & Alice accounts
    const d1 = await req('POST', '/api/v1/dashboards', { user: a, body: { title: 'Purge Dash', idempotencyKey: 'pd-1' } });
    const dashId = d1.data.dashboardId;
    const invBob = await req('POST', '/api/v1/dashboards/' + dashId + '/invitations', { user: a, body: { email: 'bob@example.test', role: 'editor' } });
    await req('POST', '/api/v1/invitations/accept', { user: b, body: { token: invBob.data.token } });
    await req('POST', '/api/v1/dashboards/' + dashId + '/invitations', { user: a, body: { email: 'pending@example.test', role: 'viewer' } });
    await req('POST', '/api/v1/dashboards/' + dashId + '/share-links', { user: a, body: { label: 'Live' } });

    // Delete Bob (non-owner member -> removes membership)
    const delBob = await req('DELETE', '/api/v1/me', { user: b, body: { confirm: 'DELETE' } });
    expect(delBob.status).toBe(200);
    // Delete Alice (owner -> trashes dashboard, revokes share links & pending invitations)
    const delAlice = await req('DELETE', '/api/v1/me', { user: a, body: { confirm: 'DELETE' } });
    expect(delAlice.status).toBe(200);

    // Contract.ts uncovered paths: mutateDocument delete ROOT, update_kpi empty fields, paginate cursors, readDocument
    const { mutateDocument, paginate } = await import('../src/mcp/contract');
    const data = createDashboardData({ title: 'Contract Test' });
    expect(() => mutateDocument(data, 'tester', 'milestr_delete_task', { id: 'ROOT' })).toThrow('Cannot delete ROOT');
    expect(() => mutateDocument(data, 'tester', 'milestr_update_kpi', { id: 'k1' })).toThrow('Provide at least one KPI field');
    expect(() => paginate([1, 2, 3], { cursor: 'abc' })).toThrow('Invalid cursor');
    expect(() => paginate([1, 2, 3], { cursor: '99999999999999999999999999999' })).toThrow('Invalid cursor');
    expect(paginate([1, 2, 3], { cursor: '1', limit: 1 })).toEqual({ items: [2], nextCursor: '2', total: 3 });

    const listTasks: any = readDocument(data, 'local', 'r1', 'milestr_list_tasks', {});
    expect(listTasks.tasks.length).toBeGreaterThanOrEqual(1);
    const getTask: any = readDocument(data, 'local', 'r1', 'milestr_get_task', { id: 'ROOT' });
    expect(getTask.task.id).toBe('ROOT');
    const listKpis: any = readDocument(data, 'local', 'r1', 'milestr_list_kpis', {});
    expect(Array.isArray(listKpis.kpis)).toBe(true);
  });

  it('covers re-signin session rotation, OAuth/callback validation errors, upgradeRequired, and includeActivity share links', async () => {
    const a = await login(alice);
    const b = await login(bob);

    // Re-sign-in while passing existing session cookie -> rotates/revokes previous session (auth.ts 629-634)
    const start2 = await p.app({ method: 'GET', path: '/auth/google' });
    const cb2 = new URL(p.oidc.authorize(start2.headers.location!, alice));
    const binding2 = start2.cookies![0]!.split(';')[0]!;
    const done2 = await p.app({
      method: 'GET',
      path: cb2.pathname,
      query: Object.fromEntries(cb2.searchParams),
      headers: { cookie: binding2 + '; ' + a.cookie }
    });
    expect(done2.status).toBe(302);
    const aNewCookie = done2.cookies!.find((c) => c.startsWith('__Host-milestr_session='))!.split(';')[0]!;
    const me2 = await req('GET', '/api/v1/me', { headers: { cookie: aNewCookie } });
    const a2: User = { cookie: aNewCookie, csrf: me2.data.csrfToken, userId: me2.data.userId, cli: a.cli };

    // Invalid sign-in callback state (auth.ts 580-582)
    const badCb = await p.app({
      method: 'GET',
      path: '/auth/google/callback',
      query: { state: 'nonexistent', code: 'abc' },
      headers: { cookie: '__Host-milestr_login=wrong' }
    });
    expect(badCb.status).toBe(403);

    // Invalid return_to on /auth/google (auth.ts 64-68)
    const badReturn = await p.app({ method: 'GET', path: '/auth/google', query: { return_to: 'https://evil.example' } });
    expect(badReturn.status).toBe(400);
    const badReturn2 = await p.app({ method: 'GET', path: '/auth/google', query: { return_to: '/other?x=1' } });
    expect(badReturn2.status).toBe(400);

    // Invalid OAuth client_id (auth.ts 96-97) & invalid session cookie in tryBrowserSession (auth.ts 652-653)
    const verifier = randomToken();
    const challenge = Buffer.from(sha256(verifier), 'hex').toString('base64url');
    const badClient = await req('GET', '/oauth/authorize?' + new URLSearchParams({
      response_type: 'code',
      client_id: 'not-a-valid-client',
      redirect_uri: 'http://127.0.0.1:43210/cb',
      state: 'st',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: p.state.appOrigin + '/mcp'
    }).toString());
    expect(badClient.status).toBe(400);

    const revokedCookieAuthz = await req('GET', '/oauth/authorize?' + new URLSearchParams({
      response_type: 'code',
      client_id: 'https://client.example.test/oauth-client.json',
      redirect_uri: 'http://127.0.0.1:43210/cb',
      state: 'st',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: p.state.appOrigin + '/mcp'
    }).toString(), { headers: { cookie: a.cookie } });
    expect(revokedCookieAuthz.status).toBe(302);

    // OAuth token invalid authorization_code (auth.ts 1013-1014) and invalid refresh_token
    const badCode = await req('POST', '/oauth/token', {
      body: {
        grant_type: 'authorization_code',
        code: 'does-not-exist-code-value',
        redirect_uri: 'http://127.0.0.1:43210/cb',
        client_id: 'https://client.example.test/oauth-client.json',
        code_verifier: verifier,
        resource: p.state.appOrigin + '/mcp'
      }
    });
    expect(badCode.status).toBe(401);

    // Dashboard upgradeRequired header (dashboards.ts 620-621), no pending transfer (1014-1015), share link includeActivity (1106-1107)
    const d = await req('POST', '/api/v1/dashboards', { user: a2, body: { title: 'Edge Dash', idempotencyKey: 'ed-1' } });
    const dashId = d.data.dashboardId;

    const oldClient = await req('GET', '/api/v1/dashboards/' + dashId, { user: a2, headers: { 'x-milestr-data-version': '0.0.1' } });
    expect(oldClient.status).toBe(409);

    const noTransfer = await req('POST', '/api/v1/dashboards/' + dashId + '/transfer/accept', { user: a2, body: {} });
    expect(noTransfer.status).toBe(404);

    // Re-invite Bob after he already accepted (dashboards.ts 967)
    const invB1 = await req('POST', '/api/v1/dashboards/' + dashId + '/invitations', { user: a2, body: { email: 'bob@example.test', role: 'viewer' } });
    await req('POST', '/api/v1/invitations/accept', { user: b, body: { token: invB1.data.token } });
    const invB2 = await req('POST', '/api/v1/dashboards/' + dashId + '/invitations', { user: a2, body: { email: 'bob@example.test', role: 'editor' } });
    const accB2 = await req('POST', '/api/v1/invitations/accept', { user: b, body: { token: invB2.data.token } });
    expect(accB2.status).toBe(200);
    expect(accB2.data.role).toBe('editor');

    // Unsupported methods on invitations / share-links / members (934, 1088, 859)
    expect((await req('PUT', '/api/v1/dashboards/' + dashId + '/invitations/' + invB1.data.invitationId, { user: a2, body: {} })).status).toBe(404);
    expect((await req('PUT', '/api/v1/dashboards/' + dashId + '/share-links', { user: a2, body: {} })).status).toBe(404);
    expect((await req('POST', '/api/v1/dashboards/' + dashId + '/members/' + b.userId, { user: a2, body: {} })).status).toBe(404);

    // Share link with includeActivity: true + resolve via view server
    const slAct = await req('POST', '/api/v1/dashboards/' + dashId + '/share-links', {
      user: a2,
      body: { label: 'With Activity', includeActivity: true }
    });
    expect(slAct.status).toBe(201);
    const shareView = await req('GET', '/share/' + slAct.data.token, { view: true });
    expect(shareView.status).toBe(200);
    expect(shareView.body).toContain('<!DOCTYPE html>');
  });

  it('covers dashboard quota conflict recovery, transient tx retry, OAuth refresh revocation, and OIDC validation', async () => {
    const a = await login(alice);

    // 1. Dashboard quota exceeded recovery path (dashboards.ts 408-418)
    const pSmall = createLocalPlatform({ now: () => clock, dashboardQuota: 1 });
    const sStart = await pSmall.app({ method: 'GET', path: '/auth/google' });
    const sCb = new URL(pSmall.oidc.authorize(sStart.headers.location!, alice));
    const sBind = sStart.cookies![0]!.split(';')[0]!;
    const sDone = await pSmall.app({
      method: 'GET', path: sCb.pathname, query: Object.fromEntries(sCb.searchParams),
      headers: { cookie: sBind }
    });
    const sCookie = sDone.cookies!.find((c) => c.startsWith('__Host-milestr_session='))!.split(';')[0]!;
    const sMe = JSON.parse((await pSmall.app({ method: 'GET', path: '/api/v1/me', headers: { cookie: sCookie } })).body);
    const sHeaders = { cookie: sCookie, 'x-csrf-token': sMe.csrfToken, 'content-type': 'application/json' };

    const first = await pSmall.app({
      method: 'POST', path: '/api/v1/dashboards', headers: sHeaders,
      body: JSON.stringify({ title: 'First', idempotencyKey: 'q-1' })
    });
    expect(first.status).toBe(201);

    // Simulate TransactionCanceled during 2nd create when quota is already at limit
    const { TransactionCanceled } = await import('../src/cloud/common');
    pSmall.db.beforeTransact = async () => {
      pSmall.db.beforeTransact = undefined;
      throw new TransactionCanceled('quota conflict', false);
    };
    const second = await pSmall.app({
      method: 'POST', path: '/api/v1/dashboards', headers: sHeaders,
      body: JSON.stringify({ title: 'Second', idempotencyKey: 'q-2' })
    });
    expect(second.status).toBe(429);

    // 2. Transient TransactionCanceled retry during dashboard operation (dashboards.ts 587-595)
    const d = await req('POST', '/api/v1/dashboards', { user: a, body: { title: 'Retry Dash', idempotencyKey: 'rt-1' } });
    const dashId = d.data.dashboardId;
    let failCount = 0;
    p.db.beforeTransact = async () => {
      if (failCount < 1) {
        failCount++;
        throw new TransactionCanceled('concurrent refcount', false);
      }
    };
    const opRetry = await req('POST', '/api/v1/dashboards/' + dashId + '/operations', {
      user: a,
      body: { operation: 'milestr_create_task', input: { id: 'rt-t1', title: 'Retried', idempotencyKey: 'op-rt-1', expectedRevision: 1 } }
    });
    p.db.beforeTransact = undefined;
    expect(opRetry.status).toBe(200);

    // 3. Full OAuth MCP authorize -> token -> PKCE mismatch -> refresh token revoke via /oauth/revoke
    const clientId = 'https://client.example.test/oauth-client.json';
    const redirectUri = 'http://127.0.0.1:43210/cb';
    const resource = p.state.appOrigin + '/mcp';
    const verifier = randomToken();
    const challenge = Buffer.from(sha256(verifier), 'hex').toString('base64url');

    const authzPage = await req('GET', '/oauth/authorize?' + new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      state: 's-ok', code_challenge: challenge, code_challenge_method: 'S256', resource, scope: 'mcp:read'
    }).toString(), { user: a });
    expect(authzPage.status).toBe(200);
    const hidden = (n: string) => new RegExp('name="' + n + '" value="([^"]*)"').exec(authzPage.body)![1]!.replace(/&amp;/g, '&');

    const approved = await req('POST', '/oauth/authorize', {
      user: a,
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: p.state.appOrigin },
      body: new URLSearchParams({
        _csrf: hidden('_csrf'),
        client_id: clientId,
        redirect_uri: redirectUri,
        state: 's-ok',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource,
        scope: 'mcp:read',
        dashboard_id: dashId,
        decision: 'approve'
      }).toString()
    });
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.location!).searchParams.get('code')!;

    const tokRes = await req('POST', '/oauth/token', {
      body: {
        grant_type: 'authorization_code', code, redirect_uri: redirectUri,
        client_id: clientId, code_verifier: verifier, resource
      }
    });
    expect(tokRes.status).toBe(200);
    expect(tokRes.data.refresh_token).toBeTruthy();

    // Revoke the refresh token (covers auth.ts 1158)
    const revRt = await req('POST', '/oauth/revoke', { body: { token: tokRes.data.refresh_token } });
    expect(revRt.status).toBe(200);

    // Presenting revoked refresh token triggers reuse/revoked detection
    const reuseRes = await req('POST', '/oauth/token', {
      body: {
        grant_type: 'refresh_token', refresh_token: tokRes.data.refresh_token,
        client_id: clientId, resource
      }
    });
    expect(reuseRes.status).toBe(401);

    // 4. OIDC verifyIdToken malformed token error (oidc.ts)
    const { verifyIdToken } = await import('../src/cloud/oidc');
    await expect(verifyIdToken(p.oidc.config, 'not-a-jwt', 'nonce', clock)).rejects.toThrow();
    await expect(verifyIdToken(p.oidc.config, 'a.b.c', 'nonce', clock)).rejects.toThrow();
  });

  it('covers dashboard conflict/integrity errors and OAuth PKCE/refresh mismatch errors', async () => {
    const a = await login(alice);
    const { TransactionCanceled } = await import('../src/cloud/common');

    // 1. Dashboard create TransactionCanceled when quota NOT exceeded -> 409 CONFLICT (dashboards.ts 408-416)
    p.db.beforeTransact = async (actions) => {
      if (actions.length > 2) {
        p.db.beforeTransact = undefined;
        throw new TransactionCanceled('transient conflict', false);
      }
    };
    const conflictCreate = await req('POST', '/api/v1/dashboards', {
      user: a,
      body: { title: 'Conflict Dash', idempotencyKey: 'cc-1' }
    });
    expect(conflictCreate.status).toBe(409);

    // 2. Dashboard trash TransactionCanceled -> 409 CONFLICT (dashboards.ts 828-830)
    const d = await req('POST', '/api/v1/dashboards', { user: a, body: { title: 'Trash Conflict', idempotencyKey: 'tc-1' } });
    const dashId = d.data.dashboardId;
    p.db.beforeTransact = async (actions) => {
      if (actions.length > 2) {
        p.db.beforeTransact = undefined;
        throw new TransactionCanceled('changed', false);
      }
    };
    const trashConflict = await req('DELETE', '/api/v1/dashboards/' + dashId, { user: a });
    expect(trashConflict.status).toBe(409);

    // 3. OAuth PKCE mismatch + refresh token client mismatch + expired refresh token (auth.ts 1026-1027, 1084-1085, 1092-1093)
    const clientId = 'https://client.example.test/oauth-client.json';
    const redirectUri = 'http://127.0.0.1:43210/cb';
    const resource = p.state.appOrigin + '/mcp';
    const verifier = randomToken();
    const challenge = Buffer.from(sha256(verifier), 'hex').toString('base64url');

    const getCode = async () => {
      const page = await req('GET', '/oauth/authorize?' + new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
        state: 's-2', code_challenge: challenge, code_challenge_method: 'S256', resource, scope: 'mcp:read'
      }).toString(), { user: a });
      const hidden = (n: string) => new RegExp('name="' + n + '" value="([^"]*)"').exec(page.body)![1]!.replace(/&amp;/g, '&');
      const approved = await req('POST', '/oauth/authorize', {
        user: a,
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: p.state.appOrigin },
        body: new URLSearchParams({
          _csrf: hidden('_csrf'), client_id: clientId, redirect_uri: redirectUri,
          state: 's-2', code_challenge: challenge, code_challenge_method: 'S256',
          resource, scope: 'mcp:read', dashboard_id: dashId, decision: 'approve'
        }).toString()
      });
      return new URL(approved.headers.location!).searchParams.get('code')!;
    };

    const code1 = await getCode();
    const badPkce = await req('POST', '/oauth/token', {
      body: {
        grant_type: 'authorization_code', code: code1, redirect_uri: redirectUri,
        client_id: clientId, code_verifier: randomToken(), resource
      }
    });
    expect(badPkce.status).toBe(401);

    const code2 = await getCode();
    const goodTok = await req('POST', '/oauth/token', {
      body: {
        grant_type: 'authorization_code', code: code2, redirect_uri: redirectUri,
        client_id: clientId, code_verifier: verifier, resource
      }
    });
    expect(goodTok.status).toBe(200);

    // Wrong client_id on refresh
    const badClientRefresh = await req('POST', '/oauth/token', {
      body: {
        grant_type: 'refresh_token', refresh_token: goodTok.data.refresh_token,
        client_id: 'https://other.example.test/client.json', resource
      }
    });
    expect(badClientRefresh.status).toBe(401);

    // Expired refresh token
    clock += 60 * 24 * 60 * 60 * 1000;
    const expiredRefresh = await req('POST', '/oauth/token', {
      body: {
        grant_type: 'refresh_token', refresh_token: goodTok.data.refresh_token,
        client_id: clientId, resource
      }
    });
    expect(expiredRefresh.status).toBe(401);
  });
});
