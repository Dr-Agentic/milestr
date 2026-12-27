import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePaths } from '../src/data/config';
import { createLocalPlatform, startLocalServers } from '../src/cloud/local';
import {
  CloudClient,
  CloudUnavailable,
  assertCacheUnchanged,
  browserLogin,
  clientFor,
  normalizeServer,
  pullLinked,
  readLink,
  resolveMcpCredential,
  runCloudCommand,
  writeCache
} from '../src/cloud-cli';
import { runLinkedAction } from '../src/cloud/linked-cli';
import { createDashboardData } from '../src/actions/operations';

vi.mock('../src/data/publish', () => ({
  publishDashboard: vi.fn(async () => 'https://example.pages.dev')
}));

async function signInAs(appOrigin: string, label: 'Alice' | 'Bob' = 'Alice'): Promise<{ cookie: string; csrf: string; cliToken: string }> {
  const r1 = await fetch(appOrigin + '/auth/google', { redirect: 'manual' });
  const loginCookie = r1.headers.get('set-cookie')!.split(';')[0]!;
  const r2 = await fetch(r1.headers.get('location')!);
  const html = await r2.text();
  const cbUrl = new RegExp('href="([^"]+)">Sign in as ' + label + '<').exec(html)![1]!.replace(/&amp;/g, '&');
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

describe('cloud-cli and linked-cli unit tests', () => {
  const savedEnv = { ...process.env };
  let tempDir: string;
  let servers: Awaited<ReturnType<typeof startLocalServers>> | undefined;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-cloud-cli-'));
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'xdg');
    delete process.env.MILESTR_TOKEN;
    delete process.env.MILESTR_CLOUD_URL;
  });

  afterEach(async () => {
    process.env = { ...savedEnv };
    if (servers) await servers.close();
    servers = undefined;
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('validates normalizeServer, readLink, credentials, and CloudClient errors', async () => {
    expect(normalizeServer('https://app.milestr.dev')).toBe('https://app.milestr.dev');
    expect(normalizeServer('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(normalizeServer('http://localhost:8787/')).toBe('http://localhost:8787');
    expect(() => normalizeServer('not a url')).toThrow('Invalid cloud server URL');
    expect(() => normalizeServer('http://example.com')).toThrow('HTTPS');
    expect(() => normalizeServer('https://user:pass@example.com')).toThrow('origin');
    expect(() => normalizeServer('https://example.com/path')).toThrow('origin');
    expect(() => normalizeServer('https://example.com?a=1')).toThrow('origin');

    const paths = resolvePaths(tempDir);
    expect(await readLink(paths)).toBeUndefined();

    await fs.writeFile(path.join(tempDir, '.milestr-cloud.json'), '{bad', 'utf8');
    await expect(readLink(paths)).rejects.toThrow('.milestr-cloud.json is invalid');

    await fs.writeFile(path.join(tempDir, '.milestr-cloud.json'), JSON.stringify({ serverUrl: 'http://127.0.0.1:8787', dashboardId: '../bad', lastPulledHash: 'x' }), 'utf8');
    await expect(readLink(paths)).rejects.toThrow('.milestr-cloud.json is invalid');

    await fs.rm(path.join(tempDir, '.milestr-cloud.json'));

    // Missing server / credentials
    await expect(clientFor()).rejects.toThrow('No cloud server configured');
    await expect(resolveMcpCredential()).rejects.toThrow('No cloud server configured');
    await expect(clientFor('http://127.0.0.1:8787')).rejects.toThrow('Not signed in');
    await expect(resolveMcpCredential('http://127.0.0.1:8787')).rejects.toThrow('Not signed in for remote MCP');

    // Corrupt credentials file
    const credDir = path.join(process.env.XDG_CONFIG_HOME!, 'milestr');
    await fs.mkdir(credDir, { recursive: true });
    await fs.writeFile(path.join(credDir, 'credentials.json'), '{bad', 'utf8');
    await expect(clientFor('http://127.0.0.1:8787')).rejects.toThrow('Could not read the Milestr credentials file');
    await fs.rm(path.join(credDir, 'credentials.json'));

    // CloudClient network failure -> CloudUnavailable
    const badClient = new CloudClient('http://127.0.0.1:1', 'tok');
    await expect(badClient.request('GET', '/api/v1/me')).rejects.toBeInstanceOf(CloudUnavailable);

    // pullLinked when not linked
    await expect(pullLinked(paths)).rejects.toThrow('not linked');
  });

  it('covers login (--token-stdin & errors), whoami, logout, import, pull, checkout, detach, discard-import', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const platform = createLocalPlatform({ dataDir: path.join(tempDir, 'cloud') });
    servers = await startLocalServers(platform);
    const alice = await signInAs(servers.appOrigin, 'Alice');

    const dir1 = path.join(tempDir, 'dir1');
    await fs.mkdir(dir1, { recursive: true });
    const paths1 = resolvePaths(dir1);

    // login missing server
    await expect(runCloudCommand(paths1, 'login', { _: [] })).rejects.toThrow('login requires --server');

    // login invalid --timeout
    await expect(runCloudCommand(paths1, 'login', { _: [], server: servers.appOrigin, timeout: '10' })).rejects.toThrow('--timeout');
    await expect(runCloudCommand(paths1, 'login', { _: [], server: true as any })).rejects.toThrow('--server requires a value');

    // login --token-stdin with valid token
    const origStdin = process.stdin;
    Object.defineProperty(process, 'stdin', {
      value: Readable.from([alice.cliToken + '\n']),
      configurable: true
    });
    try {
      await runCloudCommand(paths1, 'login', { _: [], server: servers.appOrigin, 'token-stdin': true });
    } finally {
      Object.defineProperty(process, 'stdin', { value: origStdin, configurable: true });
    }
    expect(JSON.parse(logs[logs.length - 1]!).serverUrl).toBe(servers.appOrigin);

    // login --token-stdin empty
    Object.defineProperty(process, 'stdin', {
      value: Readable.from(['   \n']),
      configurable: true
    });
    try {
      await expect(runCloudCommand(paths1, 'login', { _: [], server: servers.appOrigin, 'token-stdin': true }))
        .rejects.toThrow('No credential was provided');
    } finally {
      Object.defineProperty(process, 'stdin', { value: origStdin, configurable: true });
    }

    // whoami
    await runCloudCommand(paths1, 'whoami', { _: [] });
    expect(JSON.parse(logs[logs.length - 1]!).displayName).toBe('Alice');

    // cloud unknown subcommand
    await expect(runCloudCommand(paths1, 'cloud', { _: ['bogus'] })).rejects.toThrow('Usage:');

    // cloud import invalid JSON
    await fs.writeFile(paths1.dataFile, '{invalid', 'utf8');
    await expect(runCloudCommand(paths1, 'cloud', { _: ['import'] })).rejects.toThrow('not valid JSON');

    // cloud import invalid dashboard
    await fs.writeFile(paths1.dataFile, JSON.stringify({ nope: true }), 'utf8');
    await expect(runCloudCommand(paths1, 'cloud', { _: ['import'] })).rejects.toThrow('Cannot import dashboard');

    // cloud import --dry-run
    const sample = createDashboardData({ title: 'Importable Dash' });
    await fs.writeFile(paths1.dataFile, JSON.stringify(sample, null, 2) + '\n', 'utf8');
    await runCloudCommand(paths1, 'cloud', { _: ['import'], 'dry-run': true });
    expect(JSON.parse(logs[logs.length - 1]!).valid).toBe(true);

    // cloud import with cloudflare config warning
    await fs.writeFile(paths1.cloudflareConfigFile, '{}', 'utf8');
    await runCloudCommand(paths1, 'cloud', { _: ['import'] });
    const importOut = JSON.parse(logs[logs.length - 1]!);
    expect(importOut.dashboardId).toBeTruthy();

    // cloud import when already linked -> Conflict
    await expect(runCloudCommand(paths1, 'cloud', { _: ['import'] })).rejects.toThrow('already linked');

    // cloud pull
    await runCloudCommand(paths1, 'cloud', { _: ['pull'] });
    expect(JSON.parse(logs[logs.length - 1]!).dashboardId).toBe(importOut.dashboardId);

    // cloud discard-import
    await runCloudCommand(paths1, 'cloud', { _: ['discard-import'] });
    expect(JSON.parse(logs[logs.length - 1]!).discardedPendingImport).toBe(true);

    // cloud checkout errors & success
    await expect(runCloudCommand(paths1, 'cloud', { _: ['checkout'] })).rejects.toThrow('requires a dashboard id');
    await expect(runCloudCommand(paths1, 'cloud', { _: ['checkout', importOut.dashboardId] })).rejects.toThrow('already linked');

    const dir2 = path.join(tempDir, 'dir2');
    await fs.mkdir(dir2, { recursive: true });
    const paths2 = resolvePaths(dir2);
    await fs.writeFile(paths2.dataFile, '{}', 'utf8');
    await expect(runCloudCommand(paths2, 'cloud', { _: ['checkout', importOut.dashboardId] })).rejects.toThrow('data.json already exists');
    await fs.rm(paths2.dataFile);

    await runCloudCommand(paths2, 'cloud', { _: ['checkout', importOut.dashboardId] });
    expect(JSON.parse(logs[logs.length - 1]!).dashboardId).toBe(importOut.dashboardId);

    // detach validation & branches
    await expect(runCloudCommand(paths2, 'cloud', { _: ['detach'], keep: 'both' })).rejects.toThrow('--keep must be local or cloud');

    // modify local data.json to trigger unsynced edits
    await fs.writeFile(paths2.dataFile, '{"modified":true}', 'utf8');
    await expect(runCloudCommand(paths2, 'cloud', { _: ['detach'] })).rejects.toThrow('unsynced edits');

    // detach --keep cloud saves backup of local edits
    await runCloudCommand(paths2, 'cloud', { _: ['detach'], keep: 'cloud' });
    expect(JSON.parse(logs[logs.length - 1]!).kept).toBe('cloud');

    // detach when not linked
    await expect(runCloudCommand(paths2, 'cloud', { _: ['detach'] })).rejects.toThrow('not linked');

    // checkout again and detach --keep local (both missing file error and valid keep local)
    await fs.rm(paths2.dataFile);
    await runCloudCommand(paths2, 'cloud', { _: ['checkout', importOut.dashboardId] });
    await fs.rm(paths2.dataFile);
    await expect(runCloudCommand(paths2, 'cloud', { _: ['detach'], keep: 'local' })).rejects.toThrow('no local data.json to keep');
    await fs.writeFile(paths2.dataFile, '{"localEdit":true}', 'utf8');
    await runCloudCommand(paths2, 'cloud', { _: ['detach'], keep: 'local' });
    expect(JSON.parse(logs[logs.length - 1]!).kept).toBe('local');

    // clean detach on dir1
    await runCloudCommand(paths1, 'cloud', { _: ['detach'] });
    expect(JSON.parse(logs[logs.length - 1]!).detached).toBe(true);

    // logout
    await runCloudCommand(paths1, 'logout', { _: [] });
    expect(JSON.parse(logs[logs.length - 1]!).signedOut).toBe(true);
  });

  it('covers all runLinkedAction read, write, error, and offline fallback paths plus index.ts dispatch', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const platform = createLocalPlatform({ dataDir: path.join(tempDir, 'cloud') });
    servers = await startLocalServers(platform);
    const alice = await signInAs(servers.appOrigin, 'Alice');
    process.env.MILESTR_TOKEN = alice.cliToken;
    process.env.MILESTR_CLOUD_URL = servers.appOrigin;

    const workDir = path.join(tempDir, 'linked');
    await fs.mkdir(workDir, { recursive: true });
    const paths = resolvePaths(workDir);

    // Not linked -> error
    await expect(runLinkedAction(paths, 'list', { _: [] })).rejects.toThrow('not linked');

    // Create cloud dashboard and checkout
    const created = await (await fetch(servers.appOrigin + '/api/v1/dashboards', {
      method: 'POST',
      headers: {
        cookie: alice.cookie,
        origin: servers.appOrigin,
        'content-type': 'application/json',
        'x-csrf-token': alice.csrf
      },
      body: JSON.stringify({ title: 'Linked CLI Dash', idempotencyKey: 'lcli-1' })
    })).json();
    const dashboardId = created.dashboardId;
    await runCloudCommand(paths, 'cloud', { _: ['checkout', dashboardId] });

    // Write actions
    await runLinkedAction(paths, 'create', { _: [], id: 't1', title: 'Task One', type: 'milestone', parent: 'ROOT', due: '2026-12-31', icon: '🎯' });
    await runLinkedAction(paths, 'status', { _: ['t1', 'ongoing', 'starting', 'work'] });
    await expect(runLinkedAction(paths, 'progress', { _: ['t1', '200'] })).rejects.toThrow('Progress must be 0-100');
    await runLinkedAction(paths, 'progress', { _: ['t1', '50'] });
    await runLinkedAction(paths, 'title', { _: ['t1', 'Task', 'One', 'Renamed'] });
    await runLinkedAction(paths, 'due', { _: ['t1', '2027-01-15'] });
    await runLinkedAction(paths, 'log', { _: ['t1', 'logged', 'note'] });
    await runLinkedAction(paths, 'recalc', { _: ['ROOT'] });

    // update branches: missing args, not found, disallowed field, inspect without --value, update dueDate empty -> null, update title
    await expect(runLinkedAction(paths, 'update', { _: [] })).rejects.toThrow('update requires');
    await expect(runLinkedAction(paths, 'update', { _: ['missing'], field: 'title' })).rejects.toThrow('not found');
    await expect(runLinkedAction(paths, 'update', { _: ['t1'], field: 'status' })).rejects.toThrow('not in allowlist');
    await runLinkedAction(paths, 'update', { _: ['t1'], field: 'title' });
    await runLinkedAction(paths, 'update', { _: ['t1'], field: 'dueDate', value: '' });
    await runLinkedAction(paths, 'update', { _: ['t1'], field: 'subtitle', value: 'Sub' });

    // KPIs
    await runLinkedAction(paths, 'create-kpi', { _: [], id: 'k1', title: 'Users', value: '100', unit: 'u', trend: 'up', source: 'db', icon: '📈' });
    await runLinkedAction(paths, 'update-kpi', { _: [], id: 'k1', value: '150' });
    await runLinkedAction(paths, 'update', { _: ['k1'], field: 'title', value: 'Active Users' });

    // Backups & restore
    await runLinkedAction(paths, 'backup', { _: [], name: 'Snap A' });
    await runLinkedAction(paths, 'backups', { _: [] });
    const backups = JSON.parse(logs[logs.length - 1]!);
    expect(backups.length).toBeGreaterThanOrEqual(1);
    await runLinkedAction(paths, 'restore', { _: [backups[0].backupId] });

    // Read actions (json & text)
    await expect(runLinkedAction(paths, 'view', { _: [] })).rejects.toThrow('view requires <id>');
    await runLinkedAction(paths, 'view', { _: ['ROOT'], json: true });
    await runLinkedAction(paths, 'view', { _: ['ROOT'] });
    await runLinkedAction(paths, 'list', { _: [], json: true });
    await runLinkedAction(paths, 'list', { _: [] });
    await runLinkedAction(paths, 'list-kpis', { _: [], json: true });
    await runLinkedAction(paths, 'list-kpis', { _: [] });
    await runLinkedAction(paths, 'metrics', { _: [], json: true });
    await runLinkedAction(paths, 'metrics', { _: [] });
    await runLinkedAction(paths, 'export', { _: [] });
    await runLinkedAction(paths, 'publish', { _: [], project: 'my-proj' });

    // init & unknown action errors
    await expect(runLinkedAction(paths, 'init', { _: [] })).rejects.toThrow('Cannot initialize a linked directory');
    await expect(runLinkedAction(paths, 'unknown-op', { _: [] })).rejects.toThrow('Unknown action');

    // delete task
    await runLinkedAction(paths, 'create', { _: [], id: 't2', title: 'To Delete', parent: 'ROOT' });
    await runLinkedAction(paths, 'delete', { _: ['t2'] });

    // Offline fallback: close server
    await servers.close();
    servers = undefined;

    await runLinkedAction(paths, 'list', { _: [] });
    await expect(runLinkedAction(paths, 'publish', { _: [] })).rejects.toBeInstanceOf(CloudUnavailable);
    await expect(runLinkedAction(paths, 'create', { _: [], id: 't3', title: 'Offline' })).rejects.toThrow('Nothing was saved');
  });

  it('covers browserLogin happy path, 404, invalid state, error callback, timeout, and pending import conflicts', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const platform = createLocalPlatform({ dataDir: path.join(tempDir, 'cloud-bl') });
    servers = await startLocalServers(platform);
    const alice = await signInAs(servers.appOrigin, 'Alice');

    // 1. Timeout
    await expect(browserLogin(servers.appOrigin, {
      open: false,
      timeoutMs: 40,
      onAuthorizeUrl: () => undefined
    })).rejects.toThrow('Timed out');

    // 2. Callback 404, bad state (400), and cancel (error param)
    await expect(browserLogin(servers.appOrigin, {
      open: false,
      timeoutMs: 5000,
      onAuthorizeUrl: (authUrl) => {
        const u = new URL(authUrl);
        const redirectUri = u.searchParams.get('redirect_uri')!;
        const state = u.searchParams.get('state')!;
        const base = new URL(redirectUri).origin;
        void (async () => {
          const r404 = await fetch(base + '/wrong');
          expect(r404.status).toBe(404);
          const rBadState = await fetch(redirectUri + '?state=wrong&code=abc');
          expect(rBadState.status).toBe(400);
          const rCancel = await fetch(redirectUri + '?state=' + encodeURIComponent(state) + '&error=access_denied');
          expect(rCancel.status).toBe(200);
        })();
      }
    })).rejects.toThrow('access_denied');

    // 3. Callback with fake code -> token exchange error from server
    await expect(browserLogin(servers.appOrigin, {
      open: false,
      timeoutMs: 5000,
      onAuthorizeUrl: (authUrl) => {
        const u = new URL(authUrl);
        const redirectUri = u.searchParams.get('redirect_uri')!;
        const state = u.searchParams.get('state')!;
        void fetch(redirectUri + '?state=' + encodeURIComponent(state) + '&code=invalid-code');
      }
    })).rejects.toThrow();

    // 4. Happy path browserLogin completing full PKCE + consent flow
    const loggedIn = await browserLogin(servers.appOrigin, {
      open: false,
      timeoutMs: 10000,
      onAuthorizeUrl: (authUrl) => {
        void (async () => {
          const r1 = await fetch(authUrl, { redirect: 'manual', headers: { cookie: alice.cookie } });
          const html = await r1.text();
          const val = (n: string) => new RegExp('name="' + n + '" value="([^"]*)"').exec(html)![1]!.replace(/&amp;/g, '&');
          const form = new URLSearchParams({
            _csrf: val('_csrf'),
            redirect_uri: val('redirect_uri'),
            state: val('state'),
            code_challenge: val('code_challenge'),
            code_challenge_method: val('code_challenge_method'),
            decision: 'approve'
          });
          const r2 = await fetch(servers!.appOrigin + '/auth/cli/authorize', {
            method: 'POST',
            redirect: 'manual',
            headers: {
              cookie: alice.cookie,
              origin: servers!.appOrigin,
              'content-type': 'application/x-www-form-urlencoded'
            },
            body: form.toString()
          });
          await fetch(r2.headers.get('location')!);
        })();
      }
    });
    expect(loggedIn.displayName).toBe('Alice');
    expect(loggedIn.serverUrl).toBe(servers.appOrigin);

    // 5. Pending import conflict + pre-import copy mismatch + assertCacheUnchanged conflict
    const dirImp = path.join(tempDir, 'imp-conflict');
    await fs.mkdir(dirImp, { recursive: true });
    const pathsImp = resolvePaths(dirImp);
    const sample = createDashboardData({ title: 'Pending Dash' });
    await fs.writeFile(pathsImp.dataFile, JSON.stringify(sample, null, 2) + '\n', 'utf8');
    await fs.writeFile(
      path.join(dirImp, '.milestr-cloud-import.json'),
      JSON.stringify({ serverUrl: servers.appOrigin, importKey: 'k1', sourceHash: 'different-hash', dashboardId: 'd-old' }),
      'utf8'
    );
    await expect(runCloudCommand(pathsImp, 'cloud', { _: ['import'] })).rejects.toThrow('A previous import is pending');

    // Pre-import copy differs
    const { canonicalJson } = await import('../src/mcp/contract');
    const { sha256 } = await import('../src/cloud/common');
    await fs.writeFile(
      path.join(dirImp, '.milestr-cloud-import.json'),
      JSON.stringify({ serverUrl: servers.appOrigin, importKey: 'k2', sourceHash: sha256(canonicalJson(sample)) }),
      'utf8'
    );
    await fs.writeFile(path.join(dirImp, 'data.before-import-k2.json'), '{"different":true}', 'utf8');
    await expect(runCloudCommand(pathsImp, 'cloud', { _: ['import'] })).rejects.toThrow('pre-import copy differs');

    // assertCacheUnchanged failure
    await expect(assertCacheUnchanged(pathsImp, {
      serverUrl: servers.appOrigin,
      dashboardId: 'd1',
      lastPulledRevision: 1,
      lastPulledHash: 'not-matching'
    })).rejects.toThrow('differs from the last pulled cloud copy');
  });
});
