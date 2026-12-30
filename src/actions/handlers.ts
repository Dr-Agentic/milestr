import fs from 'node:fs/promises';
import path from 'node:path';
import type { ActionContext, DashboardData, ParsedArgs, Task, TrendDirection } from '../types';
import { CliError, ConflictError } from '../errors';
import { createBackup, listBackups, restoreBackup } from '../data/backup';
import { log } from '../data/logger';
import { loadData, publishAfterLocalWrite, saveData, saveStaticSite, validateData } from '../data/store';
import { CURRENT_DATA_VERSION } from '../data/migrations';
import { publishDashboard } from '../data/publish';
import { actionInstallSkill, actionUpdateSkill } from './skill';
import { getTaskOrThrow } from './utils';
import { applyMutation, createDashboardData, dashboardMetrics, ensureStatus, ensureType, filterTasks, resolveUpdateTarget } from './operations';

export type ActionHandler = (ctx: ActionContext, args: ParsedArgs) => Promise<void>;

function parseProgress(raw: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed < 0 || parsed > 100) {
    throw new CliError('Progress must be 0-100');
  }
  return parsed;
}

function taskIcon(task: Task): string {
  return task.icon || '📋';
}

function logPublishedUrl(publishedUrl: string | null): void {
  if (publishedUrl) {
    log('Published: ' + publishedUrl);
    console.log(publishedUrl);
  }
}

export const actionCreate: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const id = typeof args.id === 'string' ? args.id : undefined;
  const title = typeof args.title === 'string' ? args.title : undefined;
  const type = typeof args.type === 'string' ? ensureType(args.type) : 'task';
  const parent = typeof args.parent === 'string' ? args.parent : undefined;
  const due = typeof args.due === 'string' ? args.due : null;
  const icon = typeof args.icon === 'string' ? args.icon : '📋';

  if (!id || !title) throw new CliError('create requires --id and --title');
  const changed = applyMutation(data, ctx.agent, { op: 'create_task', id, title, type, parent, due, icon });
  const result = await saveData(ctx.paths, changed.data, ctx.agent, changed.changeNote);
  log('Created task: ' + id + ' (' + title + ')');
  logPublishedUrl(result.publishedUrl);
};

export const actionStatus: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const [id, rawStatus, ...noteParts] = args._;
  if (!id || !rawStatus) throw new CliError('status requires <id> <status> [note]');
  const status = ensureStatus(rawStatus);
  const note = noteParts.join(' ').trim();
  const changed = applyMutation(data, ctx.agent, { op: 'set_task_status', id, status, note });
  const result = await saveData(ctx.paths, changed.data, ctx.agent, changed.changeNote);
  log('Updated ' + id + ': ' + changed.oldValue + ' → ' + status);
  logPublishedUrl(result.publishedUrl);
};

export const actionProgress: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const [id, rawProgress] = args._;
  if (!id || rawProgress === undefined) throw new CliError('progress requires <id> <percentage>');
  getTaskOrThrow(data, id);
  const pct = parseProgress(rawProgress);
  const changed = applyMutation(data, ctx.agent, { op: 'set_task_progress', id, progress: pct });
  const result = await saveData(ctx.paths, changed.data, ctx.agent, changed.changeNote);
  log('Updated ' + id + ': ' + changed.oldValue + '% → ' + pct + '%');
  logPublishedUrl(result.publishedUrl);
};

export const actionTitle: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const [id, ...titleParts] = args._;
  const title = titleParts.join(' ').trim();
  if (!id || !title) throw new CliError('title requires <id> <new title>');
  const changed = applyMutation(data, ctx.agent, { op: 'set_task_title', id, title });
  const result = await saveData(ctx.paths, changed.data, ctx.agent, changed.changeNote);
  log('Updated ' + id + ' title');
  logPublishedUrl(result.publishedUrl);
};

export const actionUpdate: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const [id] = args._;
  const field = typeof args.field === 'string' ? args.field : undefined;
  const value = typeof args.value === 'string' ? args.value : undefined;
  if (!id || !field) throw new CliError('update requires <id> --field <name> [--value <v>]');
  const { target } = resolveUpdateTarget(data, id, field);
  if (value === undefined) {
    log(id + '.' + field + ' = ' + JSON.stringify(target[field]));
    return;
  }
  const changed = applyMutation(data, ctx.agent, { op: 'update_field', id, field, value });
  const result = await saveData(ctx.paths, changed.data, ctx.agent, changed.changeNote);
  log('Updated ' + id + '.' + field);
  logPublishedUrl(result.publishedUrl);
};

export const actionDue: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const [id, due] = args._;
  if (!id || !due) throw new CliError('due requires <id> <YYYY-MM-DD>');
  const changed = applyMutation(data, ctx.agent, { op: 'set_task_due', id, due });
  const result = await saveData(ctx.paths, changed.data, ctx.agent, changed.changeNote);
  log('Updated ' + id + ' due date: ' + due);
  logPublishedUrl(result.publishedUrl);
};

export const actionLog: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const [id, ...noteParts] = args._;
  const note = noteParts.join(' ').trim();
  if (!id || !note) throw new CliError('log requires <id> "<message>"');
  const changed = applyMutation(data, ctx.agent, { op: 'add_task_log', id, note });
  const result = await saveData(ctx.paths, changed.data, ctx.agent, changed.changeNote);
  log('Logged action on ' + id);
  logPublishedUrl(result.publishedUrl);
};

export const actionDelete: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const [id] = args._;
  if (!id) throw new CliError('delete requires <id>');
  const changed = applyMutation(data, ctx.agent, { op: 'delete_task', id });
  const result = await saveData(ctx.paths, changed.data, ctx.agent, changed.changeNote);
  log('Deleted task: ' + id);
  logPublishedUrl(result.publishedUrl);
};

export const actionRecalc: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const [id] = args._;
  if (!id) throw new CliError('recalc requires <id>');
  const changed = applyMutation(data, ctx.agent, { op: 'recalculate_progress', id });
  const result = await saveData(ctx.paths, changed.data, ctx.agent, changed.changeNote);
  log('Recalculated ' + id);
  logPublishedUrl(result.publishedUrl);
};

function isJsonMode(args: ParsedArgs): boolean {
  return args.json === true || args.json === 'true';
}

export const actionView: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const [id] = args._;

  if (!id) {
    throw new CliError('view requires <id>');
  }

  const task = getTaskOrThrow(data, id);

  if (isJsonMode(args)) {
    console.log(JSON.stringify(task, null, 2));
    return;
  }

  console.log('\n' + JSON.stringify(task, null, 2));
};

export const actionList: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const type = typeof args.type === 'string' ? args.type : undefined;
  const status = typeof args.status === 'string' ? args.status : undefined;
  const parent = typeof args.parent === 'string' ? args.parent : undefined;

  const tasks = filterTasks(data, { type, status, parent });

  if (isJsonMode(args)) {
    const json = tasks.map((task) => ({
      id: task.id,
      type: task.type,
      status: task.status,
      progress: task.progress,
      title: task.title,
      parent: task.parent,
      icon: task.icon
    }));
    console.log(JSON.stringify(json, null, 2));
    return;
  }

  console.log('\nFound ' + tasks.length + ' tasks:\n');
  for (const task of tasks) {
    console.log('  ' + taskIcon(task) + ' ' + task.id + ' | ' + task.status.padEnd(12) + ' | ' + String(task.progress).padStart(3) + '% | ' + task.title);
  }
  console.log('');
};

export const actionBackup: ActionHandler = async (ctx) => {
  await loadData(ctx.paths);
  const name = await createBackup(ctx.paths);
  log('Backup complete: ' + name);
};

export const actionRestore: ActionHandler = async (ctx, args) => {
  const [timestamp] = args._;
  if (!timestamp) {
    throw new CliError('restore requires <timestamp> (e.g., 2026-02-21-15-30-00)');
  }

  let restored: DashboardData;
  try {
    restored = await restoreBackup(ctx.paths, timestamp);
  } catch (error) {
    throw new CliError('Backup not found or unreadable: ' + timestamp + ' (' + (error as Error).message + ')');
  }

  // Re-load through the normal data path so restoring an older backup also
  // receives the same automatic migration as every other CLI command.
  restored = await loadData(ctx.paths);
  await saveStaticSite(ctx.paths, restored);
  const publishedUrl = await publishAfterLocalWrite(ctx.paths, restored);
  log('Restored from backup: ' + timestamp);
  logPublishedUrl(publishedUrl);
};

export const actionListBackups: ActionHandler = async (ctx) => {
  const backups = await listBackups(ctx.paths);
  if (backups.length === 0) {
    console.log('No backups yet');
    return;
  }

  console.log('\nAvailable backups:\n');
  for (const backup of backups) {
    console.log('  ' + backup.id + '  ' + backup.mtime);
  }
  console.log('');
};

export const actionMetrics: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const metrics = dashboardMetrics(data);

  if (isJsonMode(args)) {
    console.log(JSON.stringify(metrics, null, 2));
    return;
  }

  console.log('\n📊 Dashboard Metrics:\n');
  console.log('  Total tasks: ' + metrics.total);
  console.log('  Completed: ' + metrics.completed);
  console.log('  \n  By Status:');
  for (const [status, count] of Object.entries(metrics.byStatus)) {
    console.log('    ' + status + ': ' + count);
  }
  console.log('  \n  By Type:');
  for (const [type, count] of Object.entries(metrics.byType)) {
    console.log('    ' + type + ': ' + count);
  }
  if (metrics.kpis !== undefined) {
    console.log('\n  KPIs: ' + metrics.kpis);
  }
  console.log('');
};

export const actionExport: ActionHandler = async (ctx) => {
  const data = await loadData(ctx.paths);
  await saveStaticSite(ctx.paths, data);
  log('Exported dashboard.html');
};

export const actionPublish: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  await saveStaticSite(ctx.paths, data);
  const overrideProject = typeof args.project === 'string' && args.project ? args.project : null;
  const publishedUrl = overrideProject
    ? await publishDashboard(ctx.paths, data, { project: overrideProject })
    : await publishDashboard(ctx.paths, data);
  logPublishedUrl(publishedUrl);
};

// --- KPI Actions ---

export const actionCreateKpi: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const id = typeof args.id === 'string' ? args.id : undefined;
  const title = typeof args.title === 'string' ? args.title : undefined;
  const rawValue = args.value;
  const value: string | number = typeof rawValue === 'string' || typeof rawValue === 'number' ? rawValue : '0';
  const unit = typeof args.unit === 'string' ? args.unit : undefined;
  const trend = typeof args.trend === 'string' ? args.trend as TrendDirection : undefined;
  const source = typeof args.source === 'string' ? args.source : undefined;
  const icon = typeof args.icon === 'string' ? args.icon : '📊';

  if (!id || !title) {
    throw new CliError('create-kpi requires --id and --title');
  }

  const changed = applyMutation(data, ctx.agent, { op: 'create_kpi', id, title, value, unit, trend, source, icon });
  const result = await saveData(ctx.paths, changed.data, ctx.agent, changed.changeNote);
  log('Created KPI: ' + id + ' (' + title + ')');
  logPublishedUrl(result.publishedUrl);
};

export const actionUpdateKpi: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const id = typeof args.id === 'string' ? args.id : undefined;
  const rawValue = args.value;
  const value: string | number | undefined = typeof rawValue === 'string' || typeof rawValue === 'number' ? rawValue : undefined;
  const unit = typeof args.unit === 'string' ? args.unit : undefined;
  const trend = typeof args.trend === 'string' ? args.trend as TrendDirection : undefined;
  const source = typeof args.source === 'string' ? args.source : undefined;
  const icon = typeof args.icon === 'string' ? args.icon : undefined;

  if (!id) {
    throw new CliError('update-kpi requires --id');
  }

  const changed = applyMutation(data, ctx.agent, { op: 'update_kpi', id, value, unit, trend, source, icon });
  const kpi = changed.data.kpis![id]!;
  const result = await saveData(ctx.paths, changed.data, ctx.agent, changed.changeNote);
  log('Updated KPI ' + id + ': ' + changed.oldValue + ' → ' + kpi.value);
  logPublishedUrl(result.publishedUrl);
};

export const actionListKpis: ActionHandler = async (ctx, args) => {
  const data = await loadData(ctx.paths);
  const kpis = data.kpis ? Object.values(data.kpis) : [];

  if (isJsonMode(args)) {
    const json = kpis.map((kpi) => ({
      id: kpi.id,
      title: kpi.title,
      value: kpi.value,
      unit: kpi.unit,
      trend: kpi.trend,
      source: kpi.source,
      icon: kpi.icon,
      lastUpdated: kpi.lastUpdated
    }));
    console.log(JSON.stringify(json, null, 2));
    return;
  }

  console.log('\nFound ' + kpis.length + ' KPIs:\n');
  for (const kpi of kpis) {
    const trend = kpi.trend ? ' (' + (kpi.trend === 'up' ? '↑' : kpi.trend === 'down' ? '↓' : '→') + ')' : '';
    const source = kpi.source ? ' [' + kpi.source + ']' : '';
    console.log('  ' + kpi.icon + ' ' + kpi.id + ' | ' + kpi.value + (kpi.unit ? ' ' + kpi.unit : '') + trend + ' | ' + kpi.title + source);
  }
  console.log('');
};

export const actionInit: ActionHandler = async (ctx, args) => {
  const id = typeof args.id === 'string' ? args.id : 'ROOT';
  const title = typeof args.title === 'string' ? args.title : 'My Dashboard';
  const icon = typeof args.icon === 'string' ? args.icon : '🎯';
  const force = args.force === true;
  const minimal = args.minimal === true;
  const seedPath = typeof args.seed === 'string' ? args.seed : null;
  const explicitFile = typeof args['data-file'] === 'string' ? args['data-file'] : null;
  const jsonMode = args.json === true || args.json === 'true';
  const targetPath = explicitFile
    ? path.resolve(explicitFile)
    : ctx.paths.dataFile;

  if (await dataExists(targetPath) && !force) {
    throw new ConflictError(
      `data.json already exists at ${targetPath}. ` +
      `Remove it first, or re-run with --force, or use --data <dir> to initialize a different directory.`
    );
  }

  const now = new Date().toISOString();
  let data: DashboardData;

  if (seedPath && !minimal) {
    const raw = await fs.readFile(seedPath, 'utf8');
    const parsed = JSON.parse(raw);
    data = validateData(parsed);
    data.meta = {
      lastUpdated: now,
      updateFrequency: data.meta?.updateFrequency ?? 'hourly',
      version: CURRENT_DATA_VERSION
    };
  } else {
    data = createDashboardData({ id, title, icon });
  }

  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await saveStaticSite(ctx.paths, data);
  const publishedUrl = await publishAfterLocalWrite(ctx.paths, data);

  if (jsonMode) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    log('Initialized: ' + targetPath);
    if (publishedUrl) log('Dashboard: ' + publishedUrl);
  }
};

async function dataExists(filePath: string): Promise<boolean> {
  try { await fs.access(filePath); return true; } catch { return false; }
}

export const ACTIONS: Record<string, ActionHandler> = {
  create: actionCreate,
  status: actionStatus,
  progress: actionProgress,
  title: actionTitle,
  due: actionDue,
  log: actionLog,
  delete: actionDelete,
  recalc: actionRecalc,
  recalculate: actionRecalc,
  view: actionView,
  list: actionList,
  update: actionUpdate,
  backup: actionBackup,
  restore: actionRestore,
  backups: actionListBackups,
  metrics: actionMetrics,
  export: actionExport,
  publish: actionPublish,
  'create-kpi': actionCreateKpi,
  'update-kpi': actionUpdateKpi,
  'list-kpis': actionListKpis,
  init: actionInit,
  'install-skill': actionInstallSkill,
  'update-skill': actionUpdateSkill
};
