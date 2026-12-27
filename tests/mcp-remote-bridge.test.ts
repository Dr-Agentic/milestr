import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createLocalPlatform, startLocalServers } from '../src/cloud/local';
import { forwardMcpMessage } from '../src/mcp/remote-bridge';

const root = path.resolve(__dirname, '..');

async function signInAsAlice(appOrigin: string): Promise<{ cookie: string; csrf: string }> {
  const r1 = await fetch(appOrigin + '/auth/google', { redirect: 'manual' });
  const loginCookie = r1.headers.get('set-cookie')!.split(';')[0]!;
  const r2 = await fetch(r1.headers.get('location')!);
  const html = await r2.text();
  const cbUrl = /href="([^"]+)">Sign in as Alice</.exec(html)![1]!.replace(/&amp;/g, '&');
  const r3 = await fetch(cbUrl, { redirect: 'manual', headers: { cookie: loginCookie } });
  const setCookies = (r3.headers as any).getSetCookie?.() as string[] ?? [r3.headers.get('set-cookie')!];
  const cookie = setCookies.find((c) => c.startsWith('__Host-milestr_session='))!.split(';')[0]!;
  const me = await (await fetch(appOrigin + '/api/v1/me', { headers: { cookie } })).json();
  return { cookie, csrf: me.csrfToken };
}

describe('Dedicated stdio bridge to hosted MCP (milestr mcp --remote)', () => {
  let tempDir: string;
  let servers: Awaited<ReturnType<typeof startLocalServers>>;
  let agentToken: string;
  let cliToken: string;
  let dashboardId: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-bridge-'));
    const platform = createLocalPlatform({ dataDir: path.join(tempDir, 'cloud') });
    servers = await startLocalServers(platform);

    const alice = await signInAsAlice(servers.appOrigin);
    const headers = { cookie: alice.cookie, origin: servers.appOrigin, 'content-type': 'application/json', 'x-csrf-token': alice.csrf };

    // Create a cloud dashboard
    const created = await (await fetch(servers.appOrigin + '/api/v1/dashboards', {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Bridge Test Dashboard', idempotencyKey: 'bridge-init-1' })
    })).json();
    dashboardId = created.dashboardId;

    // Create an agent with read+write grants
    const agent = await (await fetch(servers.appOrigin + '/api/v1/agents', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Bridge Bot',
        grants: [{ dashboardId, permissions: ['read', 'write'] }]
      })
    })).json();
    agentToken = agent.token;

    // Also create a CLI token (audience: api only) to verify rejection on /mcp
    const cli = await (await fetch(servers.appOrigin + '/api/v1/sessions/cli', {
      method: 'POST',
      headers,
      body: '{}'
    })).json();
    cliToken = cli.token;
  });

  afterAll(async () => {
    await servers?.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('bridges an MCP stdio client to the hosted /mcp endpoint for tools and resources', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        path.join(root, 'node_modules/tsx/dist/cli.mjs'),
        path.join(root, 'src/index.ts'),
        'mcp', '--remote', '--server', servers.appOrigin
      ],
      cwd: tempDir,
      env: { ...process.env, MILESTR_TOKEN: agentToken, MILESTR_CLOUD_URL: '' },
      stderr: 'pipe'
    });
    const client = new Client({ name: 'bridge-test-client', version: '1.0.0' });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.some((t) => t.name === 'milestr_list_dashboards')).toBe(true);
      expect(tools.tools.some((t) => t.name === 'milestr_create_task')).toBe(true);

      const listRes = await client.callTool({ name: 'milestr_list_dashboards', arguments: {} });
      expect(listRes.isError).toBeFalsy();
      const listed = listRes.structuredContent as any;
      expect(listed.dashboards).toHaveLength(1);
      expect(listed.dashboards[0].dashboardId).toBe(dashboardId);

      const createdTask = await client.callTool({
        name: 'milestr_create_task',
        arguments: {
          dashboardId,
          id: 'T1',
          title: 'Created over stdio bridge',
          type: 'task',
          parent: 'ROOT',
          expectedRevision: listed.dashboards[0].revision,
          idempotencyKey: 'bridge-task-1'
        }
      });
      expect(createdTask.isError).toBeFalsy();
      expect((createdTask.structuredContent as any).revision).toBe(2);

      const resources = await client.listResources();
      expect(resources.resources.some((r) => r.uri.includes(dashboardId))).toBe(true);
      const readRes = await client.readResource({ uri: 'milestr://dashboards/' + encodeURIComponent(dashboardId) + '/summary' });
      const summary = JSON.parse((readRes.contents[0] as any).text);
      expect(summary.dashboardId).toBe(dashboardId);
      expect(summary.revision).toBe(2);
    } finally {
      await client.close();
    }
  }, 30000);

  it('returns structured JSON-RPC errors for unauthorized tokens and unreachable servers', async () => {
    const unauth = await forwardMcpMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { serverUrl: servers.appOrigin, token: cliToken }
    );
    expect(unauth).toHaveLength(1);
    expect((unauth[0] as any).error).toBeDefined();
    expect((unauth[0] as any).error.message).toContain('FORBIDDEN');

    const offline = await forwardMcpMessage(
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      {
        serverUrl: 'http://127.0.0.1:1',
        token: agentToken,
        fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
      }
    );
    expect(offline).toHaveLength(1);
    expect((offline[0] as any).error.message).toContain('UNAVAILABLE');
  });
});
