import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePaths } from '../src/data/config';
import { createLocalPlatform, startLocalServers } from '../src/cloud/local';
import { writeCache } from '../src/cloud-cli';
import { createSampleData } from './helpers';

const transportInstances: any[] = [];

vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => {
  return {
    StdioServerTransport: class MockStdioServerTransport {
      onmessage?: (msg: any) => void;
      onerror?: (err: Error) => void;
      onclose?: () => void;
      sent: any[] = [];
      started = false;
      closed = false;
      constructor(public stdin: any, public stdout: any) {
        transportInstances.push(this);
      }
      async start() { this.started = true; }
      async send(msg: any) { this.sent.push(msg); }
      async close() { this.closed = true; this.onclose?.(); }
    }
  };
});

vi.mock('../src/data/publish', () => ({
  publishDashboard: vi.fn(async () => 'https://example.pages.dev')
}));

import { LocalMcpBackend, LOCAL_DASHBOARD_ID, hashContent, startStdio } from '../src/mcp/local';
import { McpOperationError } from '../src/mcp/contract';

async function signInAsAlice(appOrigin: string): Promise<{ cookie: string; csrf: string; cliToken: string }> {
  const r1 = await fetch(appOrigin + '/auth/google', { redirect: 'manual' });
  const loginCookie = r1.headers.get('set-cookie')!.split(';')[0]!;
  const r2 = await fetch(r1.headers.get('location')!);
  const html = await r2.text();
  const cbUrl = /href="([^"]+)">Sign in as Alice</.exec(html)![1]!.replace(/&amp;/g, '&');
  const r3 = await fetch(cbUrl, { redirect: 'manual', headers: { cookie: loginCookie } });
  const setCookies = (r3.headers as any).getSetCookie?.() as string[] ?? [r3.headers.get('set-cookie')!];
  const cookie = setCookies.find((c) => c.startsWith('__Host-milestr_session='))!.split(';')[0]!;
  const me = await (await fetch(appOrigin + '/api/v1/me', { headers: { cookie } })).json();
  const cli = await (await fetch(appOrigin + '/api/v1/sessions/cli', {
    method: 'POST',
    headers: { cookie, origin: appOrigin, 'content-type': 'application/json', 'x-csrf-token': me.csrfToken },
    body: '{}'
  })).json();
  return { cookie, csrf: me.csrfToken, cliToken: cli.token };
}

describe('LocalMcpBackend unit tests', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-mcp-local-'));
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('covers dashboard lifecycle, mutations, idempotency, revisions, backups, export, publish, and errors', async () => {
    const paths = resolvePaths(tempDir);
    const backend = new LocalMcpBackend(paths, 'tester', false);

    expect(hashContent('abc')).toHaveLength(64);
    await expect(backend.call('milestr_list_activity', {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(backend.call('milestr_get_dashboard', { dashboardId: 'other' })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Empty directory
    expect(await backend.call('milestr_list_dashboards', {})).toEqual({ dashboards: [], revision: null, nextCursor: null });
    await expect(backend.call('milestr_get_dashboard', {})).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Create dashboard
    const created: any = await backend.call('milestr_create_dashboard', { title: 'Unit Dash', icon: '🚀' });
    expect(created.dashboardId).toBe(LOCAL_DASHBOARD_ID);
    expect(created.revision).toBeTruthy();

    // Duplicate create -> CONFLICT
    await expect(backend.call('milestr_create_dashboard', { title: 'Dup' })).rejects.toMatchObject({ code: 'CONFLICT' });

    // List dashboards
    const listed: any = await backend.call('milestr_list_dashboards', {});
    expect(listed.dashboards).toHaveLength(1);

    // Resources (summary & data)
    const sumRes: any = await backend.resource(LOCAL_DASHBOARD_ID, 'summary');
    expect(sumRes.dashboardId).toBe(LOCAL_DASHBOARD_ID);
    const dataRes: any = await backend.resource(LOCAL_DASHBOARD_ID, 'data');
    expect(dataRes.data.root.title).toBe('Unit Dash');

    // Mutation with idempotencyKey
    const m1: any = await backend.call('milestr_create_task', {
      id: 't1', title: 'Task 1', idempotencyKey: 'idem-1', expectedRevision: created.revision
    });
    expect(m1.affected[0].id).toBe('t1');
    expect(m1.affected[0].activityLog).toBeUndefined();

    // Replay same idempotencyKey returns cached output
    const m1Replay: any = await backend.call('milestr_create_task', {
      id: 't1', title: 'Task 1', idempotencyKey: 'idem-1', expectedRevision: created.revision
    });
    expect(m1Replay).toEqual(m1);

    // Same idempotencyKey with different input -> CONFLICT
    await expect(backend.call('milestr_create_task', {
      id: 't2', title: 'Task 2', idempotencyKey: 'idem-1'
    })).rejects.toMatchObject({ code: 'CONFLICT' });

    // Revision conflict includes current task / kpi
    await expect(backend.call('milestr_update_task', {
      id: 't1', title: 'Nope', expectedRevision: 'stale-rev'
    })).rejects.toMatchObject({ code: 'REVISION_CONFLICT', details: { currentRevision: m1.revision } });

    const kpiRes: any = await backend.call('milestr_create_kpi', { id: 'k1', title: 'KPI 1', value: '10' });
    await expect(backend.call('milestr_update_kpi', {
      id: 'k1', value: '20', expectedRevision: 'stale-rev'
    })).rejects.toMatchObject({ code: 'REVISION_CONFLICT', details: { currentRevision: kpiRes.revision } });

    // Backups: create, list (including unreadable backup file), restore (missing & valid)
    const b1: any = await backend.call('milestr_create_backup', { name: 'Snap 1' });
    expect(b1.backupId).toBeTruthy();

    // Add a dangling symlink or unreadable backup entry to cover catch branch in list_backups
    const badFile = path.join(paths.backupDir, 'data-2099-01-01T00-00-00-000Z.json');
    await fs.writeFile(badFile, '{bad', 'utf8');

    const bList: any = await backend.call('milestr_list_backups', {});
    expect(bList.backups.length).toBeGreaterThanOrEqual(2);

    await expect(backend.call('milestr_restore_backup', { backupId: '2000-01-01T00-00-00-000Z', confirm: true }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });

    const restored: any = await backend.call('milestr_restore_backup', { backupId: b1.backupId, confirm: true });
    expect(restored.restoredBackupId).toBe(b1.backupId);

    // Export
    const exp: any = await backend.call('milestr_export_dashboard', {});
    expect(exp.files).toEqual([paths.htmlFile, paths.siteIndexFile]);

    // Publish disabled
    await expect(backend.call('milestr_publish_dashboard', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Publish enabled
    const pubBackend = new LocalMcpBackend(paths, 'tester', true);
    const pubRes: any = await pubBackend.call('milestr_publish_dashboard', {});
    expect(pubRes.url).toBe('https://example.pages.dev');

    // Read default path
    const metrics: any = await backend.call('milestr_get_metrics', {});
    expect(metrics.dashboardId).toBe(LOCAL_DASHBOARD_ID);

    // Linked directory conflict on LocalMcpBackend
    await fs.writeFile(path.join(paths.dashboardDir, '.milestr-cloud.json'), '{}', 'utf8');
    await expect(backend.call('milestr_get_dashboard', {})).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('startStdio and LinkedMcpBackend unit tests', () => {
  const savedEnv = { ...process.env };
  let tempDir: string;
  let servers: Awaited<ReturnType<typeof startLocalServers>> | undefined;

  beforeEach(async () => {
    transportInstances.length = 0;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-mcp-linked-'));
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'xdg');
  });

  afterEach(async () => {
    process.env = { ...savedEnv };
    if (servers) await servers.close();
    servers = undefined;
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('starts stdio server and serves both local and linked cloud dashboards including offline fallback', async () => {
    const savedStdoutWrite = process.stdout.write;
    const savedLog = console.log;
    const savedInfo = console.info;
    const savedDebug = console.debug;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as any);

    let endCb: (() => void) | undefined;
    vi.spyOn(process.stdin, 'once').mockImplementation(((ev: string, cb: any) => {
      if (ev === 'end') endCb = cb;
      return process.stdin;
    }) as any);

    const platform = createLocalPlatform({ dataDir: path.join(tempDir, 'cloud') });
    servers = await startLocalServers(platform);
    const alice = await signInAsAlice(servers.appOrigin);
    process.env.MILESTR_TOKEN = alice.cliToken;

    const created = await (await fetch(servers.appOrigin + '/api/v1/dashboards', {
      method: 'POST',
      headers: {
        cookie: alice.cookie,
        origin: servers.appOrigin,
        'content-type': 'application/json',
        'x-csrf-token': alice.csrf
      },
      body: JSON.stringify({ title: 'Linked Dash', idempotencyKey: 'link-init-1' })
    })).json();
    const dashboardId = created.dashboardId;

    const workDir = path.join(tempDir, 'work');
    await fs.mkdir(workDir, { recursive: true });
    const paths = resolvePaths(workDir);
    const snap = await (await fetch(servers.appOrigin + '/api/v1/dashboards/' + dashboardId, {
      headers: { authorization: 'Bearer ' + alice.cliToken }
    })).json();
    await writeCache(paths, servers.appOrigin, snap);

    try {
      await startStdio(paths, 'tester', false);
      const t = transportInstances[0];
      expect(t?.started).toBe(true);
      process.stdout.write('redirect-check');

      const rpc = async (id: number, method: string, params: any = {}) => {
        const before = t.sent.length;
        t.onmessage?.({ jsonrpc: '2.0', id, method, params });
        for (let i = 0; i < 100; i++) {
          if (t.sent.length > before) return t.sent[t.sent.length - 1];
          await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error('Timed out waiting for RPC ' + method);
      };

      const init = await rpc(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0' }
      });
      expect(init.result).toBeDefined();

      // Linked list_dashboards
      const listRes = await rpc(2, 'tools/call', { name: 'milestr_list_dashboards', arguments: {} });
      expect(listRes.result.isError).toBeFalsy();

      // Linked get_dashboard
      const getRes = await rpc(3, 'tools/call', { name: 'milestr_get_dashboard', arguments: { dashboardId } });
      expect(getRes.result.isError).toBeFalsy();

      // Linked wrong dashboardId -> NOT_FOUND
      const badIdRes = await rpc(4, 'tools/call', { name: 'milestr_get_dashboard', arguments: { dashboardId: 'wrong-id' } });
      expect(badIdRes.result.isError).toBe(true);

      // Linked create_dashboard -> CONFLICT
      const createErr = await rpc(5, 'tools/call', { name: 'milestr_create_dashboard', arguments: { title: 'Nope' } });
      expect(createErr.result.isError).toBe(true);

      // Linked publish_dashboard -> FORBIDDEN
      const pubErr = await rpc(6, 'tools/call', { name: 'milestr_publish_dashboard', arguments: {} });
      expect(pubErr.result.isError).toBe(true);

      // Linked write (milestr_create_task)
      const writeRes = await rpc(7, 'tools/call', { name: 'milestr_create_task', arguments: { id: 'lt1', title: 'Linked Task' } });
      expect(writeRes.result.isError).toBeFalsy();

      // Linked remote error mapping (duplicate task -> CONFLICT)
      const dupRes = await rpc(8, 'tools/call', { name: 'milestr_create_task', arguments: { id: 'lt1', title: 'Dup' } });
      expect(dupRes.result.isError).toBe(true);

      // Linked resources (summary & data)
      const rSum = await rpc(9, 'resources/read', { uri: 'milestr://dashboards/local/summary' });
      expect(rSum.result.contents).toHaveLength(1);
      const rData = await rpc(10, 'resources/read', { uri: 'milestr://dashboards/local/data' });
      expect(rData.result.contents).toHaveLength(1);

      // Shut down server -> offline stale read fallback & write UNAVAILABLE
      await servers.close();
      servers = undefined;

      const staleRead = await rpc(11, 'tools/call', { name: 'milestr_get_dashboard', arguments: {} });
      expect(staleRead.result.isError).toBeFalsy();
      expect(staleRead.result.structuredContent.stale).toBe(true);

      const offlineWrite = await rpc(12, 'tools/call', { name: 'milestr_create_task', arguments: { id: 'lt2', title: 'Offline' } });
      expect(offlineWrite.result.isError).toBe(true);
      expect(offlineWrite.result.content[0].text).toContain('UNAVAILABLE');

      endCb?.();
      await new Promise((r) => setTimeout(r, 20));
      expect(t.closed).toBe(true);
    } finally {
      process.stdout.write = savedStdoutWrite;
      console.log = savedLog;
      console.info = savedInfo;
      console.debug = savedDebug;
    }
  });
});
