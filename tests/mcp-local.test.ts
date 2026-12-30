import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSampleData } from './helpers';
import { CURRENT_DATA_VERSION } from '../src/data/migrations';
import { parseToolInput, TOOLS } from '../src/mcp/contract';

const root = path.resolve(__dirname, '..');
const tsx = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');

class Session {
  child: ChildProcessWithoutNullStreams;
  stdout = '';
  stderr = '';
  buffer = '';
  next = 1;
  pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  parseErrors: string[] = [];

  constructor(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [tsx, path.join(root, 'src', 'index.ts'), ...args], { cwd, env });
    this.child.stdout.on('data', (chunk) => {
      const text = String(chunk);
      this.stdout += text;
      this.buffer += text;
      let index: number;
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        try {
          const msg = JSON.parse(line);
          if (msg.jsonrpc !== '2.0') this.parseErrors.push(line);
          const pending = this.pending.get(msg.id);
          if (pending) {
            this.pending.delete(msg.id);
            pending.resolve(msg);
          }
        } catch {
          this.parseErrors.push(line);
        }
      }
    });
    this.child.stderr.on('data', (chunk) => { this.stderr += String(chunk); });
    this.child.on('exit', (code) => {
      for (const p of this.pending.values()) p.reject(new Error('MCP exited ' + code + ': ' + this.stderr));
      this.pending.clear();
    });
  }

  request(method: string, params: unknown = {}): Promise<any> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out: ' + method + '\n' + this.stderr)), 10000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async init(): Promise<this> {
    const result = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'milestr-test', version: '1.0.0' }
    });
    if (result.error) throw new Error(JSON.stringify(result.error));
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return this;
  }

  async raw(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const response = await this.request('tools/call', { name, arguments: args });
    if (response.error) throw new Error(JSON.stringify(response.error));
    return response.result;
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const result = await this.raw(name, args);
    if (result.isError) throw new Error(JSON.stringify(result.structuredContent));
    return result.structuredContent;
  }

  async error(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const result = await this.raw(name, args);
    expect(result.isError).toBe(true);
    return result.structuredContent.error;
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { this.child.kill('SIGKILL'); }, 2000);
      this.child.once('exit', () => { clearTimeout(timer); resolve(); });
      this.child.stdin.end();
    });
  }
}

function normalize(value: any): any {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = ['date', 'lastUpdated'].includes(k) ? '<time>' : normalize(v);
    }
    return out;
  }
  return value;
}

describe('local stdio MCP', () => {
  let dir: string;
  let other: string;
  let bin: string;
  let sessions: Session[];
  let env: NodeJS.ProcessEnv;

  async function seed(target: string) {
    const data = createSampleData();
    data.meta.version = CURRENT_DATA_VERSION;
    data.meta.lastUpdated = new Date().toISOString();
    await fs.writeFile(path.join(target, 'data.json'), JSON.stringify(data, null, 2) + '\n');
  }

  async function start(args: string[] = [], cwd = dir, extra: NodeJS.ProcessEnv = {}) {
    const s = new Session(['--agent', 'tester', 'mcp', ...args], cwd, { ...env, ...extra });
    sessions.push(s);
    return s.init();
  }

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-mcp-'));
    other = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-mcp-other-'));
    bin = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-mcp-bin-'));
    sessions = [];
    await fs.writeFile(path.join(bin, 'npx'),
      '#!/bin/sh\necho "$@" >> "' + path.join(bin, 'calls') + '"\necho simulated failure >&2\nexit 1\n',
      { mode: 0o755 });
    env = { ...process.env, PATH: bin + path.delimiter + (process.env.PATH ?? '') };
    delete env.MILESTR_DATA;
    delete env.MILESTR_AGENT;
  });

  afterEach(async () => {
    for (const s of sessions) await s.close();
    for (const d of [dir, other, bin]) await fs.rm(d, { recursive: true, force: true });
  });

  it('creates a dashboard and exposes tools and resources without holding the lock', async () => {
    const s = await start();
    expect((await s.call('milestr_list_dashboards')).dashboards).toEqual([]);
    const tools = (await s.request('tools/list')).result.tools;
    const names = tools.map((t: any) => t.name);
    expect(names).toContain('milestr_create_task');
    expect(names).not.toContain('milestr_publish_dashboard');
    expect(names).not.toContain('milestr_list_activity');
    expect(tools.find((t: any) => t.name === 'milestr_get_task').annotations.readOnlyHint).toBe(true);
    expect(tools.find((t: any) => t.name === 'milestr_delete_task').annotations.destructiveHint).toBe(true);
    expect(tools.every((t: any) => t.inputSchema.additionalProperties === false)).toBe(true);

    const created = await s.call('milestr_create_dashboard', { title: 'New board' });
    expect(created.root.title).toBe('New board');
    expect((await s.error('milestr_create_dashboard', { title: 'Again' })).code).toBe('CONFLICT');
    await expect(fs.access(path.join(dir, '.dashboard.lock'))).rejects.toThrow();

    const resources = (await s.request('resources/list')).result.resources;
    expect(resources).toHaveLength(2);
    const data = (await s.request('resources/read', { uri: 'milestr://dashboards/local/data' })).result;
    expect(JSON.parse(data.contents[0].text).data.root.title).toBe('New board');
    const summary = (await s.request('resources/read', { uri: 'milestr://dashboards/local/summary' })).result;
    expect(JSON.parse(summary.contents[0].text).revision).toBe(created.revision);

    const exported = await s.call('milestr_export_dashboard');
    expect(exported.files).toHaveLength(2);
    await fs.access(path.join(dir, 'site', 'index.html'));
    expect((await s.error('milestr_publish_dashboard', { confirm: true })).code).toBe('FORBIDDEN');
    await expect(fs.access(path.join(bin, 'calls'))).rejects.toThrow();
    expect(s.parseErrors).toEqual([]);
  });

  it('produces the same dashboard changes as the CLI', async () => {
    await seed(dir);
    await seed(other);
    const s = await start();
    const steps: Array<[string[], string, Record<string, unknown>]> = [
      [['create', '--id', 'T1', '--title', 'First', '--parent', 'I1', '--due', '2026-06-01'], 'milestr_create_task', { id: 'T1', title: 'First', parent: 'I1', due: '2026-06-01' }],
      [['progress', 'T1', '40'], 'milestr_set_task_progress', { id: 'T1', progress: 40 }],
      [['status', 'T1', 'done', 'Finished'], 'milestr_set_task_status', { id: 'T1', status: 'done', note: 'Finished' }],
      [['title', 'ROOT', 'Renamed'], 'milestr_update_task', { id: 'ROOT', title: 'Renamed' }],
      [['due', 'T1', '2026-07-01'], 'milestr_update_task', { id: 'T1', dueDate: '2026-07-01' }],
      [['log', 'T1', 'A note'], 'milestr_add_task_log', { id: 'T1', note: 'A note' }],
      [['recalc', 'M1'], 'milestr_recalculate_progress', { id: 'M1' }],
      [['create-kpi', '--id', 'k1', '--title', 'KPI', '--value', '3'], 'milestr_create_kpi', { id: 'k1', title: 'KPI', value: '3' }],
      [['update-kpi', '--id', 'k1', '--value', '4', '--trend', 'up'], 'milestr_update_kpi', { id: 'k1', value: '4', trend: 'up' }],
      [['delete', 'T1'], 'milestr_delete_task', { id: 'T1' }]
    ];
    for (const [cliArgs, tool, input] of steps) {
      const cli = spawnSync(process.execPath, [tsx, path.join(root, 'src', 'index.ts'), '--agent', 'tester', ...cliArgs], { cwd: other, env, encoding: 'utf8' });
      expect(cli.status, cli.stderr).toBe(0);
      await s.call(tool, input);
      const a = normalize(JSON.parse(await fs.readFile(path.join(dir, 'data.json'), 'utf8')));
      const b = normalize(JSON.parse(await fs.readFile(path.join(other, 'data.json'), 'utf8')));
      if (tool === 'milestr_update_task' && input.dueDate !== undefined) {
        // The dedicated CLI due command and generic field updates use different log wording.
        expect(a.tasks.T1.dueDate).toBe(b.tasks.T1.dueDate);
        a.tasks.T1.activityLog = b.tasks.T1.activityLog;
        const disk = JSON.parse(await fs.readFile(path.join(dir, 'data.json'), 'utf8'));
        const cliDisk = JSON.parse(await fs.readFile(path.join(other, 'data.json'), 'utf8'));
        disk.tasks.T1.activityLog = cliDisk.tasks.T1.activityLog;
        await fs.writeFile(path.join(dir, 'data.json'), JSON.stringify(disk, null, 2) + '\n');
      }
      expect(a, tool).toEqual(b);
    }
    const metrics = await s.call('milestr_get_metrics');
    expect(metrics.metrics.total).toBe(3);
    const page = await s.call('milestr_list_tasks', { limit: 1 });
    expect(page.tasks).toHaveLength(1);
    expect(page.tasks[0].activityLog).toBeUndefined();
    expect(page.nextCursor).toBe('1');
    expect((await s.call('milestr_list_kpis')).kpis).toHaveLength(2);
    expect((await s.call('milestr_get_task', { id: 'I1' })).task.id).toBe('I1');
    expect(s.parseErrors).toEqual([]);
  }, 60000);

  it('validates input, revisions, backups, and restores', async () => {
    await seed(dir);
    const s = await start();
    const initial = await s.call('milestr_get_dashboard');
    for (const [tool, input] of [
      ['milestr_set_task_progress', { id: 'I1', progress: 1.5 }],
      ['milestr_create_task', { id: 'T2', title: 'Bad date', due: '2026-02-30' }],
      ['milestr_create_task', { id: '__proto__', title: 'Bad id' }],
      ['milestr_get_task', { id: 'I1', agent: 'someone' }],
      ['milestr_create_dashboard', { title: 'x', force: true }],
      ['milestr_update_task', { id: 'I1' }]
    ] as Array<[string, Record<string, unknown>]>) {
      expect((await s.error(tool, input)).code).toBe('VALIDATION_ERROR');
    }
    expect((await s.error('milestr_get_dashboard', { dashboardId: 'elsewhere' })).code).toBe('NOT_FOUND');
    expect((await s.error('milestr_delete_task', { id: 'ROOT' })).code).toBe('VALIDATION_ERROR');
    expect((await s.error('milestr_delete_task', { id: 'M1' })).code).toBe('VALIDATION_ERROR');

    const backup = await s.call('milestr_create_backup', { name: 'Checkpoint' });
    const changed = await s.call('milestr_update_task', { id: 'I1', dueDate: null, expectedRevision: initial.revision, idempotencyKey: 'one' });
    const repeated = await s.call('milestr_update_task', { id: 'I1', dueDate: null, expectedRevision: initial.revision, idempotencyKey: 'one' });
    expect(repeated).toEqual(changed);
    expect((await s.error('milestr_update_task', { id: 'I1', title: 'Different', idempotencyKey: 'one' })).code).toBe('CONFLICT');
    const conflict = await s.error('milestr_set_task_status', { id: 'I1', status: 'done', expectedRevision: initial.revision });
    expect(conflict.code).toBe('REVISION_CONFLICT');
    expect(conflict.currentRevision).toBe(changed.revision);

    const backups = (await s.call('milestr_list_backups')).backups;
    expect(backups.find((b: any) => b.backupId === backup.backupId)).toMatchObject({ name: 'Checkpoint', actor: 'tester', revision: initial.revision });
    expect((await s.error('milestr_restore_backup', { backupId: backup.backupId, confirm: false })).code).toBe('VALIDATION_ERROR');
    expect((await s.error('milestr_restore_backup', { backupId: '../data', confirm: true })).code).toBe('VALIDATION_ERROR');
    await s.call('milestr_restore_backup', { backupId: backup.backupId, confirm: true });
    expect((await s.call('milestr_get_task', { id: 'I1' })).task.dueDate).toBe('2026-04-20');
    expect((await s.call('milestr_list_backups')).backups.some((b: any) => b.backupId.startsWith('pre-restore-'))).toBe(true);
  });

  it('respects locks held by other processes and serializes concurrent calls', async () => {
    await seed(dir);
    const s = await start();
    await fs.writeFile(path.join(dir, '.dashboard.lock'), String(process.pid));
    expect((await s.error('milestr_get_dashboard')).code).toBe('CONFLICT');
    expect(await fs.readFile(path.join(dir, '.dashboard.lock'), 'utf8')).toBe(String(process.pid));
    await fs.unlink(path.join(dir, '.dashboard.lock'));

    await Promise.all([1, 2, 3, 4].map((n) => s.call('milestr_add_task_log', { id: 'I1', note: 'note ' + n })));
    const task = (await s.call('milestr_get_task', { id: 'I1' })).task;
    expect(task.activityLog.map((e: any) => e.note).sort()).toEqual(['note 1', 'note 2', 'note 3', 'note 4']);
    await expect(fs.access(path.join(dir, '.dashboard.lock'))).rejects.toThrow();
    await s.error('milestr_get_task', { id: 'missing' });
    await expect(fs.access(path.join(dir, '.dashboard.lock'))).rejects.toThrow();
  });

  it('uses --data before MILESTR_DATA and never prompts for Wrangler', async () => {
    await seed(dir);
    const s = await start(['--data', dir, '--allow-publish'], other, { MILESTR_DATA: other });
    expect((await s.call('milestr_get_dashboard')).root.title).toBe('AI Agent Project');
    const missing = await s.error('milestr_publish_dashboard', { confirm: true });
    expect(missing.message).toContain('not configured');
    await fs.writeFile(path.join(dir, '.milestr-cloudflare.json'), JSON.stringify({ projectName: 'test-project' }));
    const login = await s.error('milestr_publish_dashboard', { confirm: true });
    expect(login.message).toContain('Cloudflare login required');
    const calls = await fs.readFile(path.join(bin, 'calls'), 'utf8');
    expect(calls).toContain('whoami');
    expect(calls).not.toMatch(/\blogin\b/);
    expect(s.parseErrors).toEqual([]);

    const second = await start([], other, { MILESTR_DATA: dir });
    expect((await second.call('milestr_get_dashboard')).dashboardId).toBe('local');
  });

  it('shares tool names and requires hosted revision and idempotency fields', () => {
    for (const name of Object.keys(TOOLS)) {
      expect(name.startsWith('milestr_')).toBe(true);
    }
    expect(() => parseToolInput('milestr_set_task_progress', 'hosted', { dashboardId: 'd1', id: 'I1', progress: 2 })).toThrow();
    expect(parseToolInput('milestr_add_task_log', 'hosted', { dashboardId: 'd1', id: 'I1', note: 'n', idempotencyKey: 'k' }).note).toBe('n');
  });
});
