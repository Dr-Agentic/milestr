import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalPlatform, startLocalServers } from '../src/cloud/local';
import type { LocalPlatform } from '../src/cloud/local';
import { TABLES, TransactionCanceled } from '../src/cloud/common';
import type { HttpRequest } from '../src/cloud/common';
import { canonicalJson } from '../src/mcp/contract';
import { sha256 } from '../src/cloud/common';
import { inspectImport } from '../src/cloud/import';
import { createSampleData } from './helpers';
import type { DashboardData } from '../src/types';

const alice = { sub: 'alice', email: 'alice@example.test', name: 'Alice' };
const bob = { sub: 'bob', email: 'bob@example.test', name: 'Bob' };

interface User {
  cookie: string;
  csrf: string;
  userId: string;
  cli: string;
}

describe('local AWS backend', () => {
  let p: LocalPlatform;
  let clock: number;
  let servers: Awaited<ReturnType<typeof startLocalServers>> | undefined;
  let dirs: string[];

  beforeEach(() => {
    clock = Date.now();
    p = createLocalPlatform({ now: () => clock });
    servers = undefined;
    dirs = [];
  });

  afterEach(async () => {
    if (servers) await servers.close();
    for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
  });

  async function request(method: string, route: string, options: { user?: User; token?: string; body?: unknown; headers?: Record<string, string>; view?: boolean } = {}) {
    const url = new URL(route, 'http://local');
    const headers: Record<string, string> = { 'content-type': 'application/json', ...options.headers };
    if (options.user) {
      headers.cookie = options.user.cookie;
      headers['x-csrf-token'] = options.user.csrf;
    }
    if (options.token) headers.authorization = 'Bearer ' + options.token;
    const req: HttpRequest = {
      method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers,
      ...(options.body !== undefined ? { body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body) } : {})
    };
    const response = await (options.view ? p.view(req) : p.app(req));
    let data: any = null;
    try { data = response.body ? JSON.parse(response.body) : null; } catch { data = response.body; }
    return { ...response, data };
  }

  async function login(identity = alice): Promise<User> {
    const start = await p.app({ method: 'GET', path: '/auth/google' });
    expect(start.status).toBe(302);
    const callback = new URL(p.oidc.authorize(start.headers.location!, identity));
    const binding = start.cookies![0]!.split(';')[0]!;
    const result = await p.app({
      method: 'GET', path: callback.pathname, query: Object.fromEntries(callback.searchParams),
      headers: { cookie: binding }
    });
    expect(result.status, result.body).toBe(302);
    const cookie = result.cookies!.find((c) => c.startsWith('__Host-milestr_session='))!;
    const user: User = { cookie: cookie.split(';')[0]!, csrf: '', userId: '', cli: '' };
    const me = await request('GET', '/api/v1/me', { user });
    user.csrf = me.data.csrfToken;
    user.userId = me.data.userId;
    const cli = await request('POST', '/api/v1/sessions/cli', { user, body: {} });
    expect(cli.status).toBe(201);
    user.cli = cli.data.token;
    return user;
  }

  let counter = 0;
  const key = () => 'key-' + (++counter);

  async function dashboard(user: User, title = 'Board') {
    const result = await request('POST', '/api/v1/dashboards', { user, body: { title, idempotencyKey: key() } });
    expect(result.status, result.body).toBe(201);
    return result.data as { dashboardId: string; revision: number };
  }

  async function agent(user: User, grants: Array<{ dashboardId: string; permissions: string[] }>, name = 'Builder') {
    const result = await request('POST', '/api/v1/agents', { user, body: { name, grants } });
    expect(result.status, result.body).toBe(201);
    return result.data as { agentId: string; token: string };
  }

  async function op(token: string, id: string, operation: string, input: Record<string, unknown> = {}) {
    return request('POST', '/api/v1/dashboards/' + id + '/operations', { token, body: { operation, input } });
  }

  async function mcp(token: string | undefined, method: string, params: unknown = {}, headers: Record<string, string> = {}) {
    return request('POST', '/mcp', {
      ...(token ? { token } : {}),
      headers: { accept: 'application/json, text/event-stream', ...headers },
      body: { jsonrpc: '2.0', id: 1, method, params }
    });
  }

  async function realData(): Promise<DashboardData> {
    return JSON.parse(await fs.readFile(path.resolve(__dirname, '../sample-data.json'), 'utf8')) as DashboardData;
  }

  it('signs in through OIDC, enforces allowlists and CSRF, and separates credentials', async () => {
    const a = await login();
    const b = await login({ ...bob, email: alice.email.replace('alice', 'bob') });
    expect(a.userId).not.toBe(b.userId);
    const again = await login();
    expect(again.userId).toBe(a.userId);

    const csrf = await request('PATCH', '/api/v1/me', { headers: { cookie: a.cookie }, body: { displayName: 'X' } });
    expect(csrf.status).toBe(403);
    const patched = await request('PATCH', '/api/v1/me', { user: a, body: { displayName: 'Alice Updated' } });
    expect(patched.data.displayName).toBe('Alice Updated');

    const start = await p.app({ method: 'GET', path: '/auth/google' });
    const cb = new URL(p.oidc.authorize(start.headers.location!, { sub: 'eve', email: 'eve@example.test', name: 'Eve' }));
    const denied = await p.app({ method: 'GET', path: cb.pathname, query: Object.fromEntries(cb.searchParams), headers: { cookie: start.cookies![0]!.split(';')[0]! } });
    expect(denied.status).toBe(403);

    const cookieMcp = await request('POST', '/mcp', { user: a, body: {} });
    expect(cookieMcp.status).toBe(401);
    expect((await mcp(a.cli, 'tools/list')).status).toBe(401);
    expect((await request('GET', '/api/v1/me?token=' + a.cli)).status).toBe(400);

    const stored = JSON.stringify(await p.db.scan(TABLES.auth));
    expect(stored).not.toContain(a.cli);
    expect(stored).not.toContain(a.cookie.split('=')[1]!);

    await request('POST', '/auth/logout', { user: a });
    expect((await request('GET', '/api/v1/me', { user: a })).status).toBe(401);
  });

  it('isolates users and enforces agent permissions, rotation, expiry, and revocation', async () => {
    const a = await login(alice);
    const b = await login(bob);
    const da = await dashboard(a, 'Alice board');
    const db = await dashboard(b, 'Bob board');
    const reader = await agent(a, [{ dashboardId: da.dashboardId, permissions: ['read'] }]);
    const writer = await agent(a, [{ dashboardId: da.dashboardId, permissions: ['read', 'write'] }]);

    expect((await request('GET', '/api/v1/dashboards/' + da.dashboardId, { user: b })).status).toBe(404);
    expect((await request('GET', '/api/v1/dashboards/' + db.dashboardId, { token: writer.token, headers: { 'x-user-id': b.userId } })).status).toBe(404);
    const list = await request('GET', '/api/v1/dashboards', { token: reader.token });
    expect(list.data.dashboards.map((d: any) => d.dashboardId)).toEqual([da.dashboardId]);

    const create = { id: 'T1', title: 'Task', parent: 'ROOT', expectedRevision: 1, idempotencyKey: key() };
    expect((await op(reader.token, da.dashboardId, 'milestr_create_task', create)).status).toBe(403);
    expect((await op(writer.token, da.dashboardId, 'milestr_create_task', create)).status).toBe(200);
    expect((await op(writer.token, da.dashboardId, 'milestr_delete_task', { id: 'T1', expectedRevision: 2, idempotencyKey: key() })).status).toBe(403);
    expect((await request('POST', '/api/v1/agents', { token: writer.token, body: { name: 'Escalation' } })).status).toBe(403);
    expect((await request('POST', '/api/v1/dashboards', { token: writer.token, body: { title: 'No', idempotencyKey: key() } })).status).toBe(403);
    expect((await request('POST', '/api/v1/agents', { user: b, body: { name: 'Cross', grants: [{ dashboardId: da.dashboardId, permissions: ['read'] }] } })).status).toBe(404);

    const rotated = await request('POST', '/api/v1/agents/' + writer.agentId + '/rotate', { user: a, body: {} });
    expect(rotated.status).toBe(200);
    expect((await request('GET', '/api/v1/dashboards/' + da.dashboardId, { token: writer.token })).status).toBe(401);
    expect((await request('GET', '/api/v1/dashboards/' + da.dashboardId, { token: rotated.data.token })).status).toBe(200);

    await request('DELETE', '/api/v1/agents/' + writer.agentId, { user: a });
    expect((await mcp(rotated.data.token, 'tools/list')).status).toBe(401);

    clock += 91 * 24 * 60 * 60 * 1000;
    expect((await request('GET', '/api/v1/dashboards/' + da.dashboardId, { token: reader.token })).status).toBe(401);
  });

  it('handles concurrent writes, idempotent retries, backups, and restores', async () => {
    const a = await login();
    const d = await dashboard(a);
    const one = await agent(a, [{ dashboardId: d.dashboardId, permissions: ['read', 'write', 'delete', 'restore'] }], 'One');
    const two = await agent(a, [{ dashboardId: d.dashboardId, permissions: ['read', 'write'] }], 'Two');
    const id = d.dashboardId;

    const firstInput = { id: 'T1', title: 'One', parent: 'ROOT', expectedRevision: 1, idempotencyKey: 'same' };
    const [r1, r2] = await Promise.all([
      op(one.token, id, 'milestr_create_task', firstInput),
      op(two.token, id, 'milestr_create_task', { ...firstInput, id: 'T2', idempotencyKey: 'other' })
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const winner = r1.status === 200 ? r1 : r2;
    const winnerToken = r1.status === 200 ? one.token : two.token;
    const winnerInput = r1.status === 200 ? firstInput : { ...firstInput, id: 'T2', idempotencyKey: 'other' };
    const retry = await op(winnerToken, id, 'milestr_create_task', winnerInput);
    expect(retry.data).toEqual(winner.data);
    const reused = await op(winnerToken, id, 'milestr_create_task', { ...winnerInput, title: 'Changed' });
    expect(reused.data.error.code).toBe('CONFLICT');

    const taskId = winnerInput.id;
    const logs = await Promise.all([one, two].map((ag, i) =>
      op(ag.token, id, 'milestr_add_task_log', { id: taskId, note: 'parallel ' + i, idempotencyKey: key() })));
    expect(logs.map((l) => l.status)).toEqual([200, 200]);

    let snapshot = (await request('GET', route(id), { user: a })).data;
    expect(snapshot.revision).toBe(4);
    expect(snapshot.data.tasks[taskId].activityLog.filter((e: any) => e.note.startsWith('parallel'))).toHaveLength(2);

    const etag = await request('GET', route(id), { user: a });
    expect((await request('GET', route(id), { user: a, headers: { 'if-none-match': etag.headers.etag! } })).status).toBe(304);

    const backup = await request('POST', route(id) + '/backups', { user: a, body: { name: 'Before done', expectedRevision: 4, idempotencyKey: key() } });
    expect(backup.status, backup.body).toBe(201);
    const done = await op(one.token, id, 'milestr_set_task_status', { id: taskId, status: 'done', expectedRevision: 4, idempotencyKey: key() });
    expect(done.data.revision).toBe(5);

    const restoreInput = { confirm: true, expectedRevision: 5, idempotencyKey: key() };
    expect((await request('POST', route(id) + '/backups/' + backup.data.backupId + '/restore', { token: two.token, body: restoreInput })).status).toBe(403);
    const restored = await request('POST', route(id) + '/backups/' + backup.data.backupId + '/restore', { token: one.token, body: restoreInput });
    expect(restored.status, restored.body).toBe(200);
    snapshot = (await request('GET', route(id), { user: a })).data;
    expect(snapshot.revision).toBe(6);
    expect(snapshot.data.tasks[taskId].status).toBe('not_started');

    const backups = (await request('GET', route(id) + '/backups', { user: a })).data.backups;
    expect(backups.map((b: any) => b.kind).sort()).toEqual(['manual', 'pre-restore']);
    const changes = await request('GET', route(id) + '/changes?after=4', { user: a });
    expect(changes.data.changes.map((c: any) => c.revision)).toEqual([5, 6]);
    const activity = await op(a.cli, id, 'milestr_list_activity', { task: taskId });
    expect(activity.data.activity.length).toBeGreaterThan(0);

    const meta = await p.db.get(TABLES.dashboards, 'DASH#' + id, 'META');
    expect(meta!.document.key).toContain('dashboards/' + id + '/objects/');
    expect(JSON.stringify(meta)).not.toContain('"tasks"');
  });

  it('rejects a write if the credential is revoked before the transaction commits', async () => {
    const a = await login();
    const d = await dashboard(a);
    const writer = await agent(a, [{ dashboardId: d.dashboardId, permissions: ['read', 'write'] }]);
    let revoked = false;
    p.db.beforeTransact = async (actions) => {
      if (!revoked && actions.some((x) => x.table === TABLES.history && x.kind === 'put' && x.key.sk.startsWith('REV#'))) {
        revoked = true;
        const result = await request('DELETE', '/api/v1/agents/' + writer.agentId, { user: a });
        expect(result.status).toBe(200);
      }
    };
    const result = await op(writer.token, d.dashboardId, 'milestr_create_task', {
      id: 'T1', title: 'Blocked', parent: 'ROOT', expectedRevision: 1, idempotencyKey: key()
    });
    p.db.beforeTransact = undefined as any;
    expect(result.status).toBe(401);
    const snapshot = await request('GET', route(d.dashboardId), { user: a });
    expect(snapshot.data.revision).toBe(1);

    clock += 25 * 60 * 60 * 1000;
    const cleanup = await p.dashboards.cleanup();
    expect(cleanup.deletedObjects).toBe(1);
  });

  it('serves remote MCP tools and resources and renders private views with single-use tickets', async () => {
    const a = await login();
    const b = await login(bob);
    const d = await dashboard(a, '<Private>');
    const ag = await agent(a, [{ dashboardId: d.dashboardId, permissions: ['read', 'write'] }]);

    const init = await mcp(ag.token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(init.status, init.body).toBe(200);
    expect(init.data.result.serverInfo.name).toBe('milestr');
    const tools = await mcp(ag.token, 'tools/list');
    expect(tools.data.result.tools.map((t: any) => t.name)).toContain('milestr_list_activity');

    const call = await mcp(ag.token, 'tools/call', {
      name: 'milestr_create_task',
      arguments: { dashboardId: d.dashboardId, id: 'T1', title: 'Remote', parent: 'ROOT', expectedRevision: 1, idempotencyKey: key() }
    });
    expect(call.data.result.isError, call.body).toBeUndefined();
    expect(call.data.result.structuredContent.revision).toBe(2);

    const resource = await mcp(ag.token, 'resources/read', { uri: 'milestr://dashboards/' + d.dashboardId + '/data' });
    expect(JSON.parse(resource.data.result.contents[0].text).data.tasks.T1.title).toBe('Remote');

    const bobAgent = await agent(b, []);
    const denied = await mcp(bobAgent.token, 'resources/read', { uri: 'milestr://dashboards/' + d.dashboardId + '/data' });
    expect(denied.data.error).toBeDefined();
    expect((await mcp(ag.token, 'tools/list', {}, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await request('GET', '/mcp', { token: ag.token })).status).toBe(405);

    const exported = await op(ag.token, d.dashboardId, 'milestr_export_dashboard');
    expect(exported.data.url).toContain('/dashboards/' + d.dashboardId);
    expect((await request('POST', route(d.dashboardId) + '/view-tickets', { user: b, body: {} })).status).toBe(404);
    const ticket = await request('POST', route(d.dashboardId) + '/view-tickets', { user: a, body: {} });
    const body = new URLSearchParams({ ticket: ticket.data.ticket }).toString();
    const headers = { 'content-type': 'application/x-www-form-urlencoded' };
    const view = await request('POST', '/view/' + d.dashboardId, { view: true, body, headers });
    expect(view.status, view.body).toBe(200);
    expect(view.body).toContain('<html');
    expect(view.headers['cache-control']).toBe('private, no-store');
    expect(view.headers['content-security-policy']).toContain("default-src 'none'");
    expect((await request('POST', '/view/' + d.dashboardId, { view: true, body, headers })).status).toBe(403);
  });

  it('validates imported graphs and makes repeated imports idempotent', async () => {
    const a = await login();
    const data = await realData();
    expect(inspectImport(data).valid).toBe(true);
    expect(inspectImport(createSampleData()).valid).toBe(false);
    const legacy = JSON.parse(await fs.readFile(path.resolve(__dirname, 'fixtures/milestr-real-data.json'), 'utf8')) as DashboardData;
    legacy.meta.version = '1.1.0';
    expect(inspectImport(legacy).problems).toContain('Root title does not match the root task');

    const send = (document: unknown, importKey: string) => request('POST', '/api/v1/imports', {
      user: a, body: { importKey, sourceHash: sha256(canonicalJson(document)), document }
    });
    const first = await send(data, 'import-1');
    expect(first.status, first.body).toBe(200);
    expect(first.data.revision).toBe(1);
    const second = await send(data, 'import-1');
    expect(second.data.dashboardId).toBe(first.data.dashboardId);

    const changed = structuredClone(data);
    changed.root.title = 'Changed';
    changed.tasks.ROOT!.title = 'Changed';
    expect((await send(changed, 'import-1')).status).toBe(409);

    const cycle = structuredClone(data);
    cycle.tasks.M1!.parent = 'I1.1';
    cycle.tasks['I1.1']!.children.push('M1');
    expect(inspectImport(cycle).problems.join(' ')).toContain('cycle');
    expect((await send(cycle, 'import-cycle')).status).toBe(400);

    const unknown = { ...structuredClone(data), extra: true };
    expect(inspectImport(unknown).unknownFields).toContain('extra');
    const importedUnknown = await send(unknown, 'import-unknown');
    expect(importedUnknown.status).toBe(200);
    const backups = (await request('GET', route(importedUnknown.data.dashboardId) + '/backups', { user: a })).data.backups;
    expect(backups[0].kind).toBe('import');

    const exported = await request('GET', route(first.data.dashboardId) + '/export?format=json', { user: a });
    expect(exported.data).toEqual(first.data.data);
  });

  it('runs the CLI import, linked commands, pull, checkout, and detach flows', async () => {
    const a = await login();
    servers = await startLocalServers(p);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-cloud-cli-'));
    const other = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-cloud-checkout-'));
    dirs.push(dir, other);
    const data = await realData();
    const original = JSON.stringify(data, null, 2) + '\n';
    await fs.writeFile(path.join(dir, 'data.json'), original);
    await fs.writeFile(path.join(dir, 'dashboard.log'), 'private local log\n');

    const root = path.resolve(__dirname, '..');
    const cli = (cwd: string, args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env, MILESTR_TOKEN: a.cli, MILESTR_CLOUD_URL: servers!.appOrigin,
        XDG_CONFIG_HOME: path.join(other, '.config')
      };
      delete env.MILESTR_DATA;
      const child = spawn(process.execPath, [path.join(root, 'node_modules/tsx/dist/cli.mjs'), path.join(root, 'src/index.ts'), '--agent', 'tester', ...args], { cwd, env });
      let stdout = '', stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });

    const dry = await cli(dir, ['cloud', 'import', '--dry-run']);
    expect(dry.status, dry.stderr).toBe(0);
    expect(JSON.parse(dry.stdout).valid).toBe(true);
    expect((await request('GET', '/api/v1/dashboards', { user: a })).data.dashboards).toHaveLength(0);

    const imported = await cli(dir, ['cloud', 'import']);
    expect(imported.status, imported.stderr).toBe(0);
    const info = JSON.parse(imported.stdout);
    expect(await fs.readFile(info.backup, 'utf8')).toBe(original);
    const link = await fs.readFile(path.join(dir, '.milestr-cloud.json'), 'utf8');
    expect(link).not.toContain(a.cli);

    const changed = await cli(dir, ['status', 'I1.1', 'done']);
    expect(changed.status, changed.stderr).toBe(0);
    const remote = await request('GET', route(info.dashboardId), { user: a });
    expect(remote.data.data.tasks['I1.1'].status).toBe('done');

    const checkout = await cli(other, ['cloud', 'checkout', info.dashboardId]);
    expect(checkout.status, checkout.stderr).toBe(0);
    expect(JSON.parse(await fs.readFile(path.join(other, 'data.json'), 'utf8')).tasks['I1.1'].status).toBe('done');

    const local = JSON.parse(await fs.readFile(path.join(dir, 'data.json'), 'utf8'));
    local.tasks['I1.1'].title = 'Manual edit';
    await fs.writeFile(path.join(dir, 'data.json'), JSON.stringify(local));
    const pull = await cli(dir, ['cloud', 'pull']);
    expect(pull.status).toBe(1);
    expect(pull.stderr).toContain('Nothing was overwritten');

    const detached = await cli(dir, ['cloud', 'detach', '--keep', 'local']);
    expect(detached.status, detached.stderr).toBe(0);
    await expect(fs.access(path.join(dir, '.milestr-cloud.json'))).rejects.toThrow();
    expect(JSON.parse(await fs.readFile(path.join(dir, 'data.json'), 'utf8')).tasks['I1.1'].title).toBe('Manual edit');
  }, 60000);

  it('enforces transaction atomicity in the local DynamoDB substitute', async () => {
    const item = { pk: 'A', sk: 'B', schemaVersion: 1 };
    await p.db.transact([{ table: TABLES.auth, kind: 'put', key: { pk: 'A', sk: 'B' }, item, condition: { type: 'absent' } }]);
    await expect(p.db.transact([
      { table: TABLES.auth, kind: 'put', key: { pk: 'C', sk: 'D' }, item: { pk: 'C', sk: 'D' } },
      { table: TABLES.auth, kind: 'put', key: { pk: 'A', sk: 'B' }, item, condition: { type: 'absent' } }
    ])).rejects.toBeInstanceOf(TransactionCanceled);
    expect(await p.db.get(TABLES.auth, 'C', 'D')).toBeUndefined();
  });
});

function route(id: string): string {
  return '/api/v1/dashboards/' + id;
}
