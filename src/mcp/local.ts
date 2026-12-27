import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { DashboardData, DataPaths } from '../types';
import { FileLock } from '../data/lock';
import { createBackup, listBackups, resolveBackupFile, restoreBackup } from '../data/backup';
import { loadData, saveData, saveStaticSite } from '../data/store';
import { publishDashboard } from '../data/publish';
import { logChange } from '../data/logger';
import { createDashboardData } from '../actions/operations';
import { McpOperationError, canonicalJson, isDocumentMutation, mutateDocument, paginate, readDocument } from './contract';
import type { ToolInput, ToolOutput } from './contract';
import { createMcpServer } from './server';
import { randomUUID } from 'node:crypto';
import { CloudUnavailable, assertCacheUnchanged, clientFor, pullLinked, readLink } from '../cloud-cli';
import type { CloudClient } from '../cloud-cli';
import { TOOLS } from './contract';
import type { McpBackend } from './server';

export const LOCAL_DASHBOARD_ID = 'local';

export function hashContent(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

interface BackupMeta {
  name?: string;
  actor: string;
  revision: string;
  time: string;
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export class LocalMcpBackend implements McpBackend {
  readonly mode = 'local' as const;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly completed = new Map<string, { request: string; output: ToolOutput }>();

  constructor(private readonly paths: DataPaths, private readonly actor: string, readonly allowPublish = false) {}

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = async () => {
      const lock = new FileLock(this.paths.lockFile);
      await lock.acquire();
      try {
        if (await exists(path.join(this.paths.dashboardDir, '.milestr-cloud.json'))) {
          throw new McpOperationError('CONFLICT', 'This directory is linked to a cloud dashboard. Use the remote MCP server.');
        }
        return await fn();
      } finally {
        await lock.release();
      }
    };
    // FileLock is reentrant within one process, so serialize this server's calls.
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private checkId(id: unknown): void {
    if (id !== undefined && id !== LOCAL_DASHBOARD_ID) {
      throw new McpOperationError('NOT_FOUND', 'Dashboard not found: ' + String(id));
    }
  }

  private async revision(): Promise<string> {
    try {
      return hashContent(await fs.readFile(this.paths.dataFile));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new McpOperationError('NOT_FOUND', 'No dashboard exists in this directory. Create one with milestr_create_dashboard.');
      }
      throw error;
    }
  }

  private async load(): Promise<{ data: DashboardData; revision: string }> {
    await this.revision();
    const data = await loadData(this.paths);
    return { data, revision: await this.revision() };
  }

  private metadataFile(): string {
    return path.join(this.paths.backupDir, 'mcp-metadata.json');
  }

  private async metadata(): Promise<Record<string, BackupMeta>> {
    try {
      return JSON.parse(await fs.readFile(this.metadataFile(), 'utf8')) as Record<string, BackupMeta>;
    } catch {
      return {};
    }
  }

  private async recordBackup(fileName: string, meta: BackupMeta): Promise<string> {
    const id = fileName.replace(/^data-/, '').replace(/\.json$/, '');
    const all = await this.metadata();
    const retained = new Set((await listBackups(this.paths)).map((b) => b.id));
    for (const key of Object.keys(all)) if (!retained.has(key)) delete all[key];
    all[id] = meta;
    await fs.writeFile(this.metadataFile(), JSON.stringify(all, null, 2) + '\n', 'utf8');
    return id;
  }

  async resource(dashboardId: string, kind: 'summary' | 'data'): Promise<ToolOutput> {
    this.checkId(dashboardId);
    return this.locked(async () => {
      const { data, revision } = await this.load();
      return kind === 'data'
        ? { dashboardId: LOCAL_DASHBOARD_ID, revision, data }
        : readDocument(data, LOCAL_DASHBOARD_ID, revision, 'milestr_get_dashboard', {});
    });
  }

  async call(name: string, input: ToolInput): Promise<ToolOutput> {
    this.checkId(input.dashboardId);
    return this.locked(async () => {
      const key = input.idempotencyKey as string | undefined;
      const request = canonicalJson({ name, input });
      if (key && this.completed.has(key)) {
        const previous = this.completed.get(key)!;
        if (previous.request !== request) throw new McpOperationError('CONFLICT', 'Idempotency key was already used with different input');
        return previous.output;
      }
      const output = await this.execute(name, input);
      if (key) {
        this.completed.set(key, { request, output });
        if (this.completed.size > 1000) {
          const first = this.completed.keys().next().value;
          if (first !== undefined) this.completed.delete(first);
        }
      }
      return output;
    });
  }

  private async execute(name: string, input: ToolInput): Promise<ToolOutput> {
    const dashboardId = LOCAL_DASHBOARD_ID;
    if (name === 'milestr_list_activity') {
      throw new McpOperationError('VALIDATION_ERROR', 'milestr_list_activity is only available on the hosted server');
    }
    if (name === 'milestr_list_dashboards') {
      if (!(await exists(this.paths.dataFile))) return { dashboards: [], revision: null, nextCursor: null };
      const { data, revision } = await this.load();
      const page = paginate([{ dashboardId, title: data.root.title, role: 'owner', revision, lastUpdated: data.meta.lastUpdated }], input);
      return { dashboards: page.items, revision, nextCursor: page.nextCursor };
    }
    if (name === 'milestr_create_dashboard') {
      if (await exists(this.paths.dataFile)) throw new McpOperationError('CONFLICT', 'data.json already exists in this directory');
      const data = createDashboardData({ title: input.title, ...(input.icon !== undefined ? { icon: input.icon } : {}) });
      await fs.writeFile(this.paths.dataFile, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      await saveStaticSite(this.paths, data);
      await logChange(this.paths, this.actor, 'create dashboard: ' + input.title);
      return readDocument(data, dashboardId, await this.revision(), 'milestr_get_dashboard', {});
    }

    const { data, revision } = await this.load();
    const base = { dashboardId, revision };

    if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
      let current: unknown;
      if (typeof input.id === 'string') {
        current = name.includes('_kpi') ? data.kpis?.[input.id] : data.tasks[input.id];
      }
      throw new McpOperationError('REVISION_CONFLICT', 'Dashboard revision has changed', {
        currentRevision: revision,
        ...(current !== undefined ? { current } : {})
      });
    }

    if (isDocumentMutation(name)) {
      const changed = mutateDocument(data, this.actor, name, input);
      const before = new Set((await listBackups(this.paths)).map((b) => b.id));
      await saveData(this.paths, changed.data, this.actor, changed.changeNote, { publish: false });
      for (const backup of await listBackups(this.paths)) {
        if (!before.has(backup.id)) {
          await this.recordBackup('data-' + backup.id + '.json', { actor: this.actor, revision, time: new Date().toISOString() });
        }
      }
      return {
        dashboardId,
        revision: await this.revision(),
        affected: changed.affected.map((item) => {
          if ('activityLog' in item) {
            const { activityLog, ...summary } = item;
            return summary;
          }
          return item;
        })
      };
    }

    switch (name) {
      case 'milestr_list_backups': {
        const meta = await this.metadata();
        const backups = [];
        for (const backup of await listBackups(this.paths)) {
          let backupRevision: string | null = null;
          try {
            backupRevision = hashContent(await fs.readFile(await resolveBackupFile(this.paths, backup.id)));
          } catch {
            // Keep unreadable backups visible; restoring them will fail validation.
          }
          const info = meta[backup.id];
          backups.push({
            backupId: backup.id,
            name: info?.name ?? null,
            revision: backupRevision,
            time: info?.time ?? backup.mtime,
            actor: info?.actor ?? null
          });
        }
        const page = paginate(backups, input);
        return { ...base, backups: page.items, nextCursor: page.nextCursor, total: page.total };
      }
      case 'milestr_create_backup': {
        const file = await createBackup(this.paths, 10, true);
        const backupId = await this.recordBackup(file, { name: input.name, actor: this.actor, revision, time: new Date().toISOString() });
        await logChange(this.paths, this.actor, 'backup ' + input.name);
        return { ...base, backupId, name: input.name };
      }
      case 'milestr_restore_backup': {
        const file = await resolveBackupFile(this.paths, input.backupId);
        if (!(await exists(file))) throw new McpOperationError('NOT_FOUND', 'Backup not found: ' + input.backupId);
        const before = new Set((await listBackups(this.paths)).map((b) => b.id));
        await restoreBackup(this.paths, input.backupId, true);
        for (const backup of await listBackups(this.paths)) {
          if (!before.has(backup.id) && backup.id.startsWith('pre-restore-')) {
            await this.recordBackup('data-' + backup.id + '.json', { name: 'Before restore', actor: this.actor, revision, time: new Date().toISOString() });
          }
        }
        const restored = await loadData(this.paths);
        await saveStaticSite(this.paths, restored);
        await logChange(this.paths, this.actor, 'restore ' + input.backupId);
        return { dashboardId, revision: await this.revision(), restoredBackupId: input.backupId };
      }
      case 'milestr_export_dashboard':
        await saveStaticSite(this.paths, data);
        return { ...base, files: [this.paths.htmlFile, this.paths.siteIndexFile] };
      case 'milestr_publish_dashboard': {
        if (!this.allowPublish) throw new McpOperationError('FORBIDDEN', 'Publishing through MCP is disabled');
        await saveStaticSite(this.paths, data);
        const url = await publishDashboard(this.paths, data, { nonInteractive: true });
        return { ...base, url };
      }
      default:
        return readDocument(data, dashboardId, revision, name, input);
    }
  }
}


class LinkedMcpBackend implements McpBackend {
  readonly mode = 'local' as const;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly paths: DataPaths) {}

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => this.acquireAndRun(fn));
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async acquireAndRun<T>(fn: () => Promise<T>): Promise<T> {
    const lock = new FileLock(this.paths.lockFile);
    await lock.acquire();
    try { return await fn(); }
    finally { await lock.release(); }
  }

  private checkId(id: unknown, actual: string): void {
    if (id !== undefined && id !== LOCAL_DASHBOARD_ID && id !== actual) {
      throw new McpOperationError('NOT_FOUND', 'Dashboard not found: ' + String(id));
    }
  }

  async call(name: string, input: ToolInput): Promise<ToolOutput> {
    return this.locked(async () => {
      const link = (await readLink(this.paths))!;
      this.checkId(input.dashboardId, link.dashboardId);
      await assertCacheUnchanged(this.paths, link);
      const client = await clientFor(link.serverUrl);
      const tool = TOOLS[name];
      if (name === 'milestr_create_dashboard') throw new McpOperationError('CONFLICT', 'This directory is already linked to a cloud dashboard');
      if (name === 'milestr_publish_dashboard') throw new McpOperationError('FORBIDDEN', 'Publish linked dashboards explicitly with the CLI');

      const forwarded: ToolInput = { ...input };
      if (name !== 'milestr_list_dashboards') forwarded.dashboardId = link.dashboardId;
      try {
        if (tool?.kind === 'write') {
          forwarded.idempotencyKey ??= randomUUID();
          if (name !== 'milestr_add_task_log' && forwarded.expectedRevision === undefined) {
            const snapshot = await pullLinked(this.paths);
            forwarded.expectedRevision = snapshot.revision;
          }
        }
        const result = await this.remote(client, name, forwarded);
        if (tool?.kind === 'write') {
          try { await pullLinked(this.paths); }
          catch (error) {
            console.error('[milestr mcp] Cloud change saved; cache refresh failed: ' + (error as Error).message);
          }
        } else if (name !== 'milestr_list_dashboards') {
          await pullLinked(this.paths);
        }
        return result;
      } catch (error) {
        if (error instanceof CloudUnavailable && tool?.kind === 'read') {
          const data = await loadData(this.paths);
          if (['milestr_get_dashboard', 'milestr_list_tasks', 'milestr_get_task', 'milestr_list_kpis', 'milestr_get_metrics'].includes(name)) {
            return { ...readDocument(data, link.dashboardId, link.lastPulledRevision, name, input), stale: true, warning: 'Cloud backend is unavailable. Showing a stale cached copy.' };
          }
        }
        if (error instanceof CloudUnavailable) {
          throw new McpOperationError('UNAVAILABLE', error.message + (tool?.kind === 'write' ? '. The write was not confirmed.' : ''));
        }
        throw error;
      }
    });
  }

  private async remote(client: CloudClient, name: string, input: ToolInput): Promise<ToolOutput> {
    // The REST API exposes the same validated operations.
    if (name === 'milestr_list_dashboards') {
      const link = (await readLink(this.paths))!;
      const snapshot = await client.request('GET', '/api/v1/dashboards/' + link.dashboardId);
      const { data, ...summary } = snapshot;
      return { dashboards: [summary], revision: snapshot.revision, nextCursor: null };
    }
    const { dashboardId, ...rest } = input;
    try {
      return await client.request('POST', '/api/v1/dashboards/' + dashboardId + '/operations', { operation: name, input: rest });
    } catch (error) {
      if (error instanceof CloudUnavailable) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const match = /^(VALIDATION_ERROR|NOT_FOUND|FORBIDDEN|CONFLICT|REVISION_CONFLICT|RATE_LIMITED|UNAVAILABLE): (.*)$/s.exec(message);
      if (match) throw new McpOperationError(match[1] as any, match[2]!);
      throw error;
    }
  }

  async resource(dashboardId: string, kind: 'summary' | 'data'): Promise<ToolOutput> {
    if (kind === 'summary') return this.call('milestr_get_dashboard', { dashboardId });
    return this.locked(async () => {
      const link = (await readLink(this.paths))!;
      this.checkId(dashboardId, link.dashboardId);
      const snapshot = await pullLinked(this.paths);
      return { dashboardId: link.dashboardId, revision: snapshot.revision, data: snapshot.data };
    });
  }
}
/** Keep protocol output separate from diagnostics, including logs from dependencies. */
export async function startStdio(paths: DataPaths, actor: string, allowPublish = false): Promise<void> {
  const write = process.stdout.write.bind(process.stdout);
  const protocol = new Writable({
    write(chunk, encoding, callback) {
      write(chunk, encoding, callback);
    }
  });
  process.stdout.write = ((chunk: any, encoding?: any, callback?: any) => {
    return (process.stderr.write as any)(chunk, encoding, callback);
  }) as typeof process.stdout.write;
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;

  const local = new LocalMcpBackend(paths, actor, allowPublish);
  const linked = new LinkedMcpBackend(paths);
  const select = async (): Promise<McpBackend> => await readLink(paths) ? linked : local;
  const server = createMcpServer({
    mode: 'local',
    allowPublish,
    call: async (name, input) => (await select()).call(name, input),
    resource: async (id, kind) => (await select()).resource(id, kind)
  });
  const transport = new StdioServerTransport(process.stdin, protocol);
  await server.connect(transport);
  process.stdin.once('end', () => {
    void server.close();
  });
}
