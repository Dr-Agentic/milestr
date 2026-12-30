import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DashboardData, DataPaths, ParsedArgs } from './types';
import { CliError, ConflictError } from './errors';
import { FileLock } from './data/lock';
import { canonicalJson } from './mcp/contract';
import { inspectImport } from './cloud/import';
import { randomToken, safeEqual, sha256 } from './cloud/common';
import { exportDashboardHtml } from './ui/dashboardHtml';
import { CURRENT_DATA_VERSION } from './data/migrations';

export interface CloudLink {
  serverUrl: string;
  dashboardId: string;
  lastPulledRevision: number;
  lastPulledHash: string;
}

interface PendingImport {
  serverUrl: string;
  importKey: string;
  sourceHash: string;
  dashboardId?: string;
}

export const linkFile = (paths: DataPaths) => path.join(paths.dashboardDir, '.milestr-cloud.json');
const pendingFile = (paths: DataPaths) => path.join(paths.dashboardDir, '.milestr-cloud-import.json');

export async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function atomicWrite(file: string, content: string, mode = 0o644): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(temp, content, { encoding: 'utf8', mode, flag: 'wx' });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

export function normalizeServer(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new CliError('Invalid cloud server URL'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new CliError('Cloud server must use HTTPS, except for loopback development servers');
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new CliError('Cloud server URL must be an origin without credentials, path, or query');
  }
  return url.origin;
}

function credentialsFile(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'milestr', 'credentials.json');
}

interface StoredCredentials {
  defaultServer?: string;
  servers: Record<string, string>;
  mcpServers?: Record<string, string>;
}

async function loadCredentials(): Promise<StoredCredentials> {
  const raw = await readOptional(credentialsFile());
  if (!raw) return { servers: {} };
  try {
    const parsed = JSON.parse(raw) as StoredCredentials;
    return { ...parsed, servers: parsed.servers ?? {} };
  } catch {
    throw new CliError('Could not read the Milestr credentials file');
  }
}

async function saveCredentials(credentials: StoredCredentials): Promise<void> {
  const file = credentialsFile();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await atomicWrite(file, JSON.stringify(credentials, null, 2) + '\n', 0o600);
  await fs.chmod(file, 0o600);
}

export class CloudUnavailable extends CliError {}

export class CloudClient {
  constructor(readonly serverUrl: string, private readonly token: string) {}

  async request<T = any>(method: string, route: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(this.serverUrl + route, {
        method,
        headers: {
          authorization: 'Bearer ' + this.token,
          'content-type': 'application/json',
          'x-milestr-data-version': CURRENT_DATA_VERSION
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(15000)
      });
    } catch {
      throw new CloudUnavailable('Cloud backend is unavailable');
    }
    let data: any;
    try { data = await response.json(); } catch { data = {}; }
    if (!response.ok) {
      if (response.status >= 500) throw new CloudUnavailable('Cloud backend is unavailable: ' + (data.error?.message ?? response.status));
      const error = new CliError((data.error?.code ?? 'ERROR') + ': ' + (data.error?.message ?? 'Cloud request failed'));
      throw error;
    }
    return data as T;
  }
}

export async function readLink(paths: DataPaths): Promise<CloudLink | undefined> {
  const raw = await readOptional(linkFile(paths));
  if (raw === undefined) return undefined;
  let link: CloudLink;
  try { link = JSON.parse(raw); } catch { throw new CliError('.milestr-cloud.json is invalid'); }
  if (!link || typeof link.serverUrl !== 'string' || typeof link.dashboardId !== 'string' ||
      !/^[A-Za-z0-9-]{1,200}$/.test(link.dashboardId) || typeof link.lastPulledHash !== 'string') {
    throw new CliError('.milestr-cloud.json is invalid');
  }
  return { ...link, serverUrl: normalizeServer(link.serverUrl) };
}


export async function resolveMcpCredential(server?: string): Promise<{ serverUrl: string; token: string }> {
  const credentials = await loadCredentials();
  const selected = server || process.env.MILESTR_CLOUD_URL || credentials.defaultServer;
  if (!selected) throw new CliError('No cloud server configured. Use --server <url> or MILESTR_CLOUD_URL.');
  const serverUrl = normalizeServer(selected);
  const token = process.env.MILESTR_TOKEN || credentials.mcpServers?.[serverUrl] || credentials.servers[serverUrl];
  if (!token) throw new CliError('Not signed in for remote MCP. Set MILESTR_TOKEN to an agent or MCP OAuth token.');
  return { serverUrl, token };
}

export async function clientFor(server?: string): Promise<CloudClient> {
  const credentials = await loadCredentials();
  const selected = server || process.env.MILESTR_CLOUD_URL || credentials.defaultServer;
  if (!selected) throw new CliError('No cloud server configured. Use --server <url> or MILESTR_CLOUD_URL.');
  const serverUrl = normalizeServer(selected);
  const token = process.env.MILESTR_TOKEN || credentials.servers[serverUrl];
  if (!token) throw new CliError('Not signed in. Set MILESTR_TOKEN or run milestr login --token-stdin.');
  return new CloudClient(serverUrl, token);
}

function serialize(data: DashboardData): string {
  return JSON.stringify(data, null, 2) + '\n';
}

export async function assertCacheUnchanged(paths: DataPaths, link: CloudLink): Promise<void> {
  const current = await readOptional(paths.dataFile);
  if (current === undefined || sha256(current) !== link.lastPulledHash) {
    throw new ConflictError(
      'Local data.json differs from the last pulled cloud copy. Nothing was overwritten. ' +
      'Save a separate copy, or use milestr cloud detach --keep local|cloud.'
    );
  }
}

export async function writeCache(paths: DataPaths, serverUrl: string, snapshot: { dashboardId: string; revision: number; data: DashboardData }, expected?: CloudLink): Promise<void> {
  if (expected) await assertCacheUnchanged(paths, expected);
  const content = serialize(snapshot.data);
  const html = exportDashboardHtml(snapshot.data);
  await atomicWrite(paths.dataFile, content);
  await atomicWrite(paths.htmlFile, html);
  await atomicWrite(paths.siteIndexFile, html);
  const link: CloudLink = {
    serverUrl, dashboardId: snapshot.dashboardId,
    lastPulledRevision: snapshot.revision, lastPulledHash: sha256(content)
  };
  await atomicWrite(linkFile(paths), JSON.stringify(link, null, 2) + '\n');
}

export async function pullLinked(paths: DataPaths): Promise<{ dashboardId: string; revision: number; data: DashboardData; role: string }> {
  const link = await readLink(paths);
  if (!link) throw new CliError('This directory is not linked to a cloud dashboard');
  await assertCacheUnchanged(paths, link);
  const client = await clientFor(link.serverUrl);
  const snapshot = await client.request('GET', '/api/v1/dashboards/' + link.dashboardId);
  if (snapshot.dashboardId !== link.dashboardId) throw new CliError('Cloud server returned a different dashboard');
  await writeCache(paths, link.serverUrl, snapshot, link);
  return snapshot;
}

function output(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function option(args: ParsedArgs, name: string): string | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value) throw new CliError('--' + name + ' requires a value');
  return value;
}

async function readStdin(): Promise<string> {
  let value = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    value += chunk;
    if (value.length > 4096) throw new CliError('Credential input is too long');
  }
  return value.trim();
}


function openBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // Ignore; the URL is printed on stderr for manual opening.
  }
}

export async function browserLogin(serverUrl: string, options: { open?: boolean; timeoutMs?: number; onAuthorizeUrl?: (url: string) => void } = {}): Promise<{
  serverUrl: string;
  userId: string;
  displayName: string;
  type: string;
}> {
  const normalized = normalizeServer(serverUrl);
  const verifier = randomToken();
  const challenge = Buffer.from(sha256(verifier), 'hex').toString('base64url');
  const state = randomToken();
  const timeoutMs = options.timeoutMs ?? 120000;

  let resolveCallback!: (value: { code?: string; error?: string; state?: string }) => void;
  let rejectCallback!: (reason: unknown) => void;
  const callbackPromise = new Promise<{ code?: string; error?: string; state?: string }>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || url.pathname !== '/callback') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const returnedState = url.searchParams.get('state') ?? undefined;
    const code = url.searchParams.get('code') ?? undefined;
    const error = url.searchParams.get('error') ?? undefined;
    if (!returnedState || !safeEqual(returnedState, state)) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><title>Milestr CLI</title><h1>Invalid sign-in state</h1><p>You may close this tab.</p>');
      return;
    }
    if (error || !code) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><title>Milestr CLI</title><h1>Sign-in canceled</h1><p>You may close this tab.</p>');
      resolveCallback({ error: error ?? 'missing_code', state: returnedState });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<!doctype html><title>Milestr CLI</title><h1>Milestr CLI signed in</h1><p>You may close this tab and return to your terminal.</p>');
    resolveCallback({ code, state: returnedState });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const port = (server.address() as AddressInfo).port;
  const redirectUri = 'http://127.0.0.1:' + port + '/callback';
  const authorizeUrl = normalized + '/auth/cli/authorize?' + new URLSearchParams({
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256'
  }).toString();

  const timer = setTimeout(() => {
    rejectCallback(new CliError('Timed out waiting for browser sign-in'));
  }, timeoutMs);
  timer.unref?.();

  try {
    if (options.onAuthorizeUrl) {
      options.onAuthorizeUrl(authorizeUrl);
    } else {
      process.stderr.write('Open this URL in your browser to sign in:\n' + authorizeUrl + '\n');
    }
    if (options.open !== false) openBrowser(authorizeUrl);

    const callbackResult = await callbackPromise;
    if (callbackResult.error || !callbackResult.code) {
      throw new CliError('Browser sign-in failed: ' + (callbackResult.error ?? 'missing authorization code'));
    }

    let tokenResponse: Response;
    try {
      tokenResponse = await fetch(normalized + '/auth/cli/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code: callbackResult.code,
          redirect_uri: redirectUri,
          code_verifier: verifier
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(15000)
      });
    } catch {
      throw new CloudUnavailable('Cloud backend is unavailable');
    }
    let payload: any;
    try { payload = await tokenResponse.json(); } catch { payload = {}; }
    if (!tokenResponse.ok || typeof payload.access_token !== 'string' || !payload.access_token) {
      throw new CliError((payload.error?.code ?? 'ERROR') + ': ' + (payload.error?.message ?? 'Token exchange failed'));
    }

    const token = payload.access_token as string;
    const me = await new CloudClient(normalized, token).request('GET', '/api/v1/me');
    const credentials = await loadCredentials();
    credentials.servers[normalized] = token;
    credentials.defaultServer = normalized;
    await saveCredentials(credentials);
    return { serverUrl: normalized, userId: me.userId, displayName: me.displayName, type: me.type };
  } finally {
    clearTimeout(timer);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
}

export async function runCloudCommand(paths: DataPaths, action: string, args: ParsedArgs): Promise<void> {
  if (action === 'login') {
    const existing = await loadCredentials();
    const server = option(args, 'server') || process.env.MILESTR_CLOUD_URL || existing.defaultServer;
    if (!server) throw new CliError('login requires --server <url>');
    const serverUrl = normalizeServer(server);
    if (args['token-stdin'] === true) {
      const token = await readStdin();
      if (!token) throw new CliError('No credential was provided on standard input');
      const me = await new CloudClient(serverUrl, token).request('GET', '/api/v1/me');
      const credentials = await loadCredentials();
      credentials.servers[serverUrl] = token;
      credentials.defaultServer = serverUrl;
      await saveCredentials(credentials);
      output({ serverUrl, userId: me.userId, displayName: me.displayName, type: me.type });
      return;
    }
    const timeoutRaw = option(args, 'timeout');
    const timeoutMs = timeoutRaw ? Number(timeoutRaw) : undefined;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000)) {
      throw new CliError('--timeout must be between 1000 and 600000 milliseconds');
    }
    const result = await browserLogin(serverUrl, {
      open: args['no-browser'] !== true,
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    });
    output(result);
    return;
  }
  if (action === 'whoami') {
    const link = await readLink(paths);
    const client = await clientFor(option(args, 'server') ?? link?.serverUrl);
    output(await client.request('GET', '/api/v1/me'));
    return;
  }
  if (action === 'logout') {
    const link = await readLink(paths);
    const client = await clientFor(option(args, 'server') ?? link?.serverUrl);
    await client.request('POST', '/auth/logout', {});
    const credentials = await loadCredentials();
    delete credentials.servers[client.serverUrl];
    if (credentials.defaultServer === client.serverUrl) delete credentials.defaultServer;
    await saveCredentials(credentials);
    output({ signedOut: true });
    return;
  }

  const [subcommand, ...rest] = args._;
  const lock = new FileLock(paths.lockFile);
  await lock.acquire();
  try {
    switch (subcommand) {
      case 'import':
        await importLocal(paths, args);
        break;
      case 'pull': {
        const snapshot = await pullLinked(paths);
        output({ dashboardId: snapshot.dashboardId, revision: snapshot.revision });
        break;
      }
      case 'checkout': {
        const id = rest[0];
        if (!id || !/^[A-Za-z0-9-]{1,200}$/.test(id)) throw new CliError('cloud checkout requires a dashboard id');
        if (await readLink(paths)) throw new ConflictError('This directory is already linked to a cloud dashboard');
        if (await readOptional(paths.dataFile) !== undefined) throw new ConflictError('data.json already exists; checkout into an empty directory');
        const client = await clientFor(option(args, 'server'));
        const snapshot = await client.request('GET', '/api/v1/dashboards/' + id);
        if (snapshot.dashboardId !== id) throw new CliError('Cloud server returned a different dashboard');
        await writeCache(paths, client.serverUrl, snapshot);
        output({ dashboardId: id, revision: snapshot.revision });
        break;
      }
      case 'detach': {
        const link = await readLink(paths);
        if (!link) throw new CliError('This directory is not linked to a cloud dashboard');
        const keep = option(args, 'keep');
        if (keep !== undefined && keep !== 'local' && keep !== 'cloud') throw new CliError('--keep must be local or cloud');
        const current = await readOptional(paths.dataFile);
        const changed = current === undefined || sha256(current) !== link.lastPulledHash;
        if (changed && !keep) {
          throw new ConflictError('Local data.json has unsynced edits. Use --keep local or --keep cloud.');
        }
        if (keep === 'local' && changed) {
          if (current === undefined) throw new CliError('There is no local data.json to keep');
        } else {
          const client = await clientFor(link.serverUrl);
          const snapshot = await client.request('GET', '/api/v1/dashboards/' + link.dashboardId);
          if (changed && current !== undefined) {
            await fs.writeFile(path.join(paths.dashboardDir, 'data.before-detach-' + randomUUID() + '.json'), current, { flag: 'wx' });
          }
          await writeCache(paths, link.serverUrl, snapshot);
        }
        await fs.unlink(linkFile(paths));
        await fs.rm(pendingFile(paths), { force: true });
        output({ detached: true, dashboardId: link.dashboardId, kept: keep === 'local' && changed ? 'local' : 'cloud' });
        break;
      }
      case 'discard-import': {
        await fs.rm(pendingFile(paths), { force: true });
        output({ discardedPendingImport: true });
        break;
      }
      default:
        throw new CliError('Usage: milestr cloud import [--dry-run] | pull | checkout <dashboard-id> | detach [--keep local|cloud] | discard-import');
    }
  } finally {
    await lock.release();
  }
}

async function importLocal(paths: DataPaths, args: ParsedArgs): Promise<void> {
  if (await readLink(paths)) throw new ConflictError('This directory is already linked to a cloud dashboard');
  const raw = await fs.readFile(paths.dataFile, 'utf8');
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    throw new CliError('data.json is not valid JSON');
  }
  const report = inspectImport(document);
  const { data: expected, ...summary } = report;
  if (args['dry-run'] === true) {
    output(summary);
    return;
  }
  if (!report.valid || !expected) {
    throw new CliError('Cannot import dashboard: ' + report.problems.join('; '));
  }

  const client = await clientFor(option(args, 'server'));
  const sourceHash = sha256(canonicalJson(document));
  const pendingRaw = await readOptional(pendingFile(paths));
  let pending: PendingImport;
  if (pendingRaw) {
    pending = JSON.parse(pendingRaw) as PendingImport;
    if (pending.serverUrl !== client.serverUrl || pending.sourceHash !== sourceHash) {
      throw new ConflictError(
        'A previous import is pending for different content or another server' +
        (pending.dashboardId ? ' (dashboard ' + pending.dashboardId + ')' : '') +
        '. Retry with the original content, or run milestr cloud discard-import to start a new import.'
      );
    }
  } else {
    pending = { serverUrl: client.serverUrl, importKey: randomUUID(), sourceHash };
    await atomicWrite(pendingFile(paths), JSON.stringify(pending, null, 2) + '\n', 0o600);
  }

  const copy = path.join(paths.dashboardDir, 'data.before-import-' + pending.importKey + '.json');
  const existingCopy = await readOptional(copy);
  if (existingCopy === undefined) await fs.writeFile(copy, raw, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  else if (existingCopy !== raw) throw new ConflictError('The saved pre-import copy differs from the current file');

  const result = await client.request('POST', '/api/v1/imports', {
    importKey: pending.importKey, sourceHash, document
  });
  pending.dashboardId = result.dashboardId;
  await atomicWrite(pendingFile(paths), JSON.stringify(pending, null, 2) + '\n', 0o600);

  const after = await readOptional(paths.dataFile);
  if (after !== raw) {
    throw new ConflictError('Local data.json changed during upload. The directory remains local. Imported cloud dashboard: ' + result.dashboardId);
  }
  if (canonicalJson(result.data) !== canonicalJson(expected)) {
    throw new ConflictError('The cloud dashboard differs from the uploaded content. The directory remains local. Imported cloud dashboard: ' + result.dashboardId);
  }
  await writeCache(paths, client.serverUrl, result as any);
  await fs.rm(pendingFile(paths), { force: true });
  if (await readOptional(paths.cloudflareConfigFile) !== undefined) {
    console.error('[dashboard] WARNING: Previously published Cloudflare Pages remain public and will no longer receive automatic updates.');
  }
  output({ dashboardId: result.dashboardId, revision: result.revision, backup: copy, unknownFields: report.unknownFields });
}
