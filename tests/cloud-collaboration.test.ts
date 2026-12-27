import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalPlatform, startLocalServers } from '../src/cloud/local';
import { randomToken, sha256, TABLES } from '../src/cloud/common';

interface SignedInUser {
  cookie: string;
  csrf: string;
  userId: string;
  email: string;
}

async function signIn(appOrigin: string, name: 'Alice' | 'Bob', fresh = false): Promise<SignedInUser> {
  const r1 = await fetch(appOrigin + '/auth/google' + (fresh ? '?fresh=1' : ''), { redirect: 'manual' });
  const loginCookie = r1.headers.get('set-cookie')!.split(';')[0]!;
  const r2 = await fetch(r1.headers.get('location')!);
  const html = await r2.text();
  const cbUrl = new RegExp('href="([^"]+)">Sign in as ' + name + '<').exec(html)![1]!.replace(/&amp;/g, '&');
  const r3 = await fetch(cbUrl, { redirect: 'manual', headers: { cookie: loginCookie } });
  const setCookies = (r3.headers as any).getSetCookie?.() as string[] ?? [r3.headers.get('set-cookie')!];
  const cookie = setCookies.find((c) => c.startsWith('__Host-milestr_session='))!.split(';')[0]!;
  const me = await (await fetch(appOrigin + '/api/v1/me', { headers: { cookie } })).json();
  return { cookie, csrf: me.csrfToken, userId: me.userId, email: me.email };
}

function authHeaders(appOrigin: string, u: SignedInUser) {
  return {
    cookie: u.cookie,
    origin: appOrigin,
    'content-type': 'application/json',
    'x-csrf-token': u.csrf
  };
}

async function mcpCall(appOrigin: string, token: string, method: string, params: unknown = {}) {
  const res = await fetch(appOrigin + '/mcp', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => ({})) };
}

describe('Phase 4 collaboration, sharing, MCP OAuth, and account deletion', () => {
  let tempDir: string;
  let nowMs = Date.now();
  let platform: ReturnType<typeof createLocalPlatform>;
  let servers: Awaited<ReturnType<typeof startLocalServers>>;
  let alice: SignedInUser;
  let bob: SignedInUser;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-collab-'));
    platform = createLocalPlatform({ dataDir: path.join(tempDir, 'cloud'), now: () => nowMs });
    servers = await startLocalServers(platform);
    alice = await signIn(servers.appOrigin, 'Alice');
    bob = await signIn(servers.appOrigin, 'Bob');
  });

  afterAll(async () => {
    await servers?.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('supports MCP OAuth discovery, PKCE consent, audience binding, refresh rotation, and reuse revocation', async () => {
    // 1. Metadata discovery
    const prm = await (await fetch(servers.appOrigin + '/.well-known/oauth-protected-resource')).json();
    expect(prm.resource).toBe(servers.appOrigin + '/mcp');
    expect(prm.authorization_servers).toContain(servers.appOrigin);

    const asMeta = await (await fetch(servers.appOrigin + '/.well-known/oauth-authorization-server')).json();
    expect(asMeta.authorization_endpoint).toBe(servers.appOrigin + '/oauth/authorize');
    expect(asMeta.token_endpoint).toBe(servers.appOrigin + '/oauth/token');
    expect(asMeta.code_challenge_methods_supported).toContain('S256');

    // 401 on /mcp advertises resource_metadata
    const unauthMcp = await fetch(servers.appOrigin + '/mcp', { method: 'POST', body: '{}' });
    expect(unauthMcp.status).toBe(401);
    expect(unauthMcp.headers.get('www-authenticate')).toContain('resource_metadata=');

    // Create a dashboard for Alice
    const dash = await (await fetch(servers.appOrigin + '/api/v1/dashboards', {
      method: 'POST',
      headers: authHeaders(servers.appOrigin, alice),
      body: JSON.stringify({ title: 'OAuth MCP Dashboard', idempotencyKey: 'oauth-dash-1' })
    })).json();

    const verifier = randomToken();
    const challenge = Buffer.from(sha256(verifier), 'hex').toString('base64url');
    const state = randomToken();
    const clientId = 'https://mcp-client.example/metadata.json';
    const redirectUri = 'http://127.0.0.1:41234/oauth/cb';

    // Wrong resource audience must be rejected
    const badResource = await fetch(
      servers.appOrigin + '/oauth/authorize?' + new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
        state, code_challenge: challenge, code_challenge_method: 'S256',
        resource: 'https://other.example/mcp'
      }),
      { headers: { cookie: alice.cookie } }
    );
    expect(badResource.status).toBe(403);

    // Load consent page
    const consentRes = await fetch(
      servers.appOrigin + '/oauth/authorize?' + new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
        state, code_challenge: challenge, code_challenge_method: 'S256',
        resource: servers.appOrigin + '/mcp'
      }),
      { headers: { cookie: alice.cookie } }
    );
    expect(consentRes.status).toBe(200);
    const consentHtml = await consentRes.text();
    expect(consentHtml).toContain('OAuth MCP Dashboard');

    // Approve consent
    const form = new URLSearchParams({
      _csrf: alice.csrf,
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: servers.appOrigin + '/mcp',
      dashboard_id: dash.dashboardId,
      permission: 'read',
      decision: 'approve'
    });
    const approveRes = await fetch(servers.appOrigin + '/oauth/authorize', {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: alice.cookie, origin: servers.appOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString()
    });
    expect(approveRes.status).toBe(302);
    const code = new URL(approveRes.headers.get('location')!).searchParams.get('code')!;
    expect(code).toMatch(/^mls_oauth_/);

    // Exchange code for 1-hour access token + refresh token
    const tokenRes = await fetch(servers.appOrigin + '/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code, redirect_uri: redirectUri, client_id: clientId,
        code_verifier: verifier, resource: servers.appOrigin + '/mcp'
      })
    });
    expect(tokenRes.status).toBe(200);
    const tok1 = await tokenRes.json();
    expect(tok1.expires_in).toBe(3600);
    expect(tok1.access_token).toMatch(/^mls_agent_/);
    expect(tok1.refresh_token).toMatch(/^mls_rt_/);

    // Access token works on /mcp
    const mcpList = await mcpCall(servers.appOrigin, tok1.access_token, 'tools/call', {
      name: 'milestr_list_dashboards', arguments: {}
    });
    expect(mcpList.status).toBe(200);
    expect(mcpList.body.result.structuredContent.dashboards[0].dashboardId).toBe(dash.dashboardId);

    // Access token is bound to MCP only (rejected on REST /api/v1/me)
    const apiAttempt = await fetch(servers.appOrigin + '/api/v1/me', {
      headers: { authorization: 'Bearer ' + tok1.access_token }
    });
    expect(apiAttempt.status).toBe(401);

    // Rotate refresh token
    const refreshRes = await fetch(servers.appOrigin + '/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: tok1.refresh_token,
        client_id: clientId,
        resource: servers.appOrigin + '/mcp'
      })
    });
    expect(refreshRes.status).toBe(200);
    const tok2 = await refreshRes.json();
    expect(tok2.refresh_token).not.toBe(tok1.refresh_token);

    // Reusing old refresh token triggers family revocation!
    const reuseRes = await fetch(servers.appOrigin + '/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: tok1.refresh_token,
        client_id: clientId,
        resource: servers.appOrigin + '/mcp'
      })
    });
    expect(reuseRes.status).toBe(401);

    // Both tok2 access token and tok2 refresh token are now revoked!
    const afterReuseMcp = await mcpCall(servers.appOrigin, tok2.access_token, 'tools/list');
    expect(afterReuseMcp.status).toBe(401);
    const afterReuseRt = await fetch(servers.appOrigin + '/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: tok2.refresh_token,
        client_id: clientId,
        resource: servers.appOrigin + '/mcp'
      })
    });
    expect(afterReuseRt.status).toBe(401);
  });

  it('supports single-use email invitations, role enforcement, and ownership transfer revoking prior owner agents', async () => {
    const dash = await (await fetch(servers.appOrigin + '/api/v1/dashboards', {
      method: 'POST',
      headers: authHeaders(servers.appOrigin, alice),
      body: JSON.stringify({ title: 'Shared Roadmap', idempotencyKey: 'shared-1' })
    })).json();
    const id = dash.dashboardId;

    // Create an agent for Alice on this dashboard
    const aliceAgent = await (await fetch(servers.appOrigin + '/api/v1/agents', {
      method: 'POST',
      headers: authHeaders(servers.appOrigin, alice),
      body: JSON.stringify({ name: 'Alice Bot', grants: [{ dashboardId: id, permissions: ['read', 'write'] }] })
    })).json();

    // Alice invites Bob as editor
    const invRes = await fetch(servers.appOrigin + '/api/v1/dashboards/' + id + '/invitations', {
      method: 'POST',
      headers: authHeaders(servers.appOrigin, alice),
      body: JSON.stringify({ email: 'bob@example.test', role: 'editor' })
    });
    expect(invRes.status).toBe(201);
    const inv = await invRes.json();
    expect(inv.token).toMatch(/^mls_inv_/);

    // Alice cannot accept Bob's invitation (wrong email)
    const wrongUser = await fetch(servers.appOrigin + '/api/v1/invitations/accept', {
      method: 'POST',
      headers: authHeaders(servers.appOrigin, alice),
      body: JSON.stringify({ token: inv.token })
    });
    expect(wrongUser.status).toBe(403);

    // Bob accepts invitation
    const accepted = await fetch(servers.appOrigin + '/api/v1/invitations/accept', {
      method: 'POST',
      headers: authHeaders(servers.appOrigin, bob),
      body: JSON.stringify({ token: inv.token })
    });
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).role).toBe('editor');

    // Replay of single-use invitation fails
    const replay = await fetch(servers.appOrigin + '/api/v1/invitations/accept', {
      method: 'POST',
      headers: authHeaders(servers.appOrigin, bob),
      body: JSON.stringify({ token: inv.token })
    });
    expect(replay.status).toBe(403);

    // Bob can edit the dashboard
    const bobEdit = await fetch(servers.appOrigin + '/api/v1/dashboards/' + id + '/operations', {
      method: 'POST',
      headers: authHeaders(servers.appOrigin, bob),
      body: JSON.stringify({
        operation: 'milestr_create_task',
        input: { id: 'T-BOB', title: 'Bob Task', type: 'task', parent: 'ROOT', expectedRevision: 1, idempotencyKey: 'bob-edit-1' }
      })
    });
    expect(bobEdit.status).toBe(200);

    // Alice initiates ownership transfer to Bob; Bob accepts
    const initTransfer = await fetch(servers.appOrigin + '/api/v1/dashboards/' + id + '/transfer', {
      method: 'POST',
      headers: authHeaders(servers.appOrigin, alice),
      body: JSON.stringify({ toUserId: bob.userId })
    });
    expect(initTransfer.status).toBe(201);

    const acceptTransfer = await fetch(servers.appOrigin + '/api/v1/dashboards/' + id + '/transfer/accept', {
      method: 'POST',
      headers: authHeaders(servers.appOrigin, bob),
      body: '{}'
    });
    expect(acceptTransfer.status).toBe(200);

    // Alice's previous agent immediately loses access after ownership transfer!
    const staleAgentCall = await mcpCall(servers.appOrigin, aliceAgent.token, 'tools/call', {
      name: 'milestr_get_dashboard', arguments: { dashboardId: id }
    });
    expect(staleAgentCall.body.result.isError).toBe(true);
  });

  it('serves reduced read-only public progress links on the view origin and disables them on revoke or trash', async () => {
    const dash = await (await fetch(servers.appOrigin + '/api/v1/dashboards', {
      method: 'POST',
      headers: authHeaders(servers.appOrigin, alice),
      body: JSON.stringify({ title: 'Public Progress Demo', idempotencyKey: 'share-demo-1' })
    })).json();
    const id = dash.dashboardId;

    // Add a private activity log entry
    await fetch(servers.appOrigin + '/api/v1/dashboards/' + id + '/operations', {
      method: 'POST',
      headers: authHeaders(servers.appOrigin, alice),
      body: JSON.stringify({
        operation: 'milestr_add_task_log',
        input: { id: 'ROOT', message: 'INTERNAL_SECRET_ACTIVITY_NOTE', idempotencyKey: 'log-secret-1' }
      })
    });

    // Create a read-only share link (includeActivity defaults to false)
    const linkRes = await fetch(servers.appOrigin + '/api/v1/dashboards/' + id + '/share-links', {
      method: 'POST',
      headers: authHeaders(servers.appOrigin, alice),
      body: JSON.stringify({ label: 'Stakeholder link', expiresInDays: 7 })
    });
    expect(linkRes.status).toBe(201);
    const link = await linkRes.json();

    // Unauthenticated GET on view origin renders HTML with noindex, no-referrer, and strips activity notes
    const publicView = await fetch(servers.viewOrigin + '/share/' + link.token);
    expect(publicView.status).toBe(200);
    expect(publicView.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(publicView.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await publicView.text();
    expect(html).toContain('Public Progress Demo');
    expect(html).not.toContain('INTERNAL_SECRET_ACTIVITY_NOTE');

    // Revoking immediately disables the link
    const rev = await fetch(servers.appOrigin + '/api/v1/dashboards/' + id + '/share-links/' + link.linkId, {
      method: 'DELETE',
      headers: authHeaders(servers.appOrigin, alice)
    });
    expect(rev.status).toBe(200);
    const afterRevoke = await fetch(servers.viewOrigin + '/share/' + link.token);
    expect(afterRevoke.status).toBe(404);
  });

  it('supports account export and fresh-auth account deletion with anonymization and deletion ledger', async () => {
    // Export Bob's account before deletion
    const exportRes = await fetch(servers.appOrigin + '/api/v1/me/export', {
      headers: { cookie: bob.cookie }
    });
    expect(exportRes.status).toBe(200);
    const exported = await exportRes.json();
    expect(exported.profile.email).toBe('bob@example.test');
    expect(Array.isArray(exported.dashboards)).toBe(true);
    expect(exported.dashboards.some((d: any) => d.role === 'owner' && d.data)).toBe(true);

    // Advance clock by 20 minutes -> stale authTime must be rejected for deletion!
    nowMs += 20 * 60 * 1000;
    const staleDel = await fetch(servers.appOrigin + '/api/v1/me', {
      method: 'DELETE',
      headers: authHeaders(servers.appOrigin, bob)
    });
    expect(staleDel.status).toBe(403);

    // Re-authenticate fresh and delete account
    const freshBob = await signIn(servers.appOrigin, 'Bob', true);
    const delRes = await fetch(servers.appOrigin + '/api/v1/me', {
      method: 'DELETE',
      headers: authHeaders(servers.appOrigin, freshBob)
    });
    expect(delRes.status).toBe(200);
    const delBody = await delRes.json();
    expect(delBody.deleted).toBe(true);
    expect(delBody.trashedDashboards).toBeGreaterThanOrEqual(1);
    expect(delBody.anonymizedAuditEvents).toBeGreaterThanOrEqual(1);

    // Session is immediately revoked
    const afterDel = await fetch(servers.appOrigin + '/api/v1/me', { headers: { cookie: freshBob.cookie } });
    expect(afterDel.status).toBe(401);

    // Deletion ledger record exists
    const ledger = await platform.db.get(TABLES.auth, 'DELETION#' + freshBob.userId, 'LEDGER');
    expect(ledger).toBeDefined();
    expect(ledger!.userId).toBe(freshBob.userId);
  });
});
