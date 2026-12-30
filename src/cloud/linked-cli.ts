import { randomUUID } from 'node:crypto';
import type { DashboardData, DataPaths, ParsedArgs } from '../types';
import { CliError } from '../errors';
import { loadData, saveStaticSite } from '../data/store';
import { publishDashboard } from '../data/publish';
import { dashboardMetrics, filterTasks } from '../actions/operations';
import { getTaskOrThrow } from '../actions/utils';
import { CloudUnavailable, assertCacheUnchanged, clientFor, pullLinked, readLink } from '../cloud-cli';

const str = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined;

/** Execute a normal CLI action against the cloud when the directory is linked. Caller holds the lock. */
export async function runLinkedAction(paths: DataPaths, action: string, args: ParsedArgs): Promise<void> {
  const link = await readLink(paths);
  if (!link) throw new CliError('This directory is not linked to a cloud dashboard');
  await assertCacheUnchanged(paths, link);
  const json = args.json === true || args.json === 'true';
  const [id, ...rest] = args._;

  const reads = new Set(['view', 'list', 'list-kpis', 'metrics', 'export', 'publish']);
  if (reads.has(action)) {
    let data: DashboardData;
    let role: string | undefined;
    try {
      const snapshot = await pullLinked(paths);
      data = snapshot.data;
      role = snapshot.role;
    } catch (error) {
      if (!(error instanceof CloudUnavailable) || action === 'publish') throw error;
      console.error('[dashboard] WARNING: Cloud backend is unavailable. Showing a stale cached copy.');
      data = await loadData(paths);
    }
    if (action === 'view') {
      if (!id) throw new CliError('view requires <id>');
      console.log((json ? '' : '\n') + JSON.stringify(getTaskOrThrow(data, id), null, 2));
    } else if (action === 'list') {
      const tasks = filterTasks(data, { type: str(args.type), status: str(args.status), parent: str(args.parent) });
      if (json) console.log(JSON.stringify(tasks.map(({ id, type, status, progress, title, parent, icon }) => ({ id, type, status, progress, title, parent, icon })), null, 2));
      else {
        console.log('\nFound ' + tasks.length + ' tasks:');
        for (const t of tasks) console.log('  ' + (t.icon || '📋') + ' ' + t.id + ' | ' + t.status.padEnd(12) + ' | ' + String(t.progress).padStart(3, ' ') + '% | ' + t.title);
      }
    } else if (action === 'list-kpis') {
      const kpis = Object.values(data.kpis ?? {});
      if (json) console.log(JSON.stringify(kpis, null, 2));
      else for (const k of kpis) console.log(k.id + ' | ' + k.title + ' | ' + k.value);
    } else if (action === 'metrics') {
      const metrics = dashboardMetrics(data);
      console.log(json ? JSON.stringify(metrics, null, 2) : JSON.stringify(metrics));
    } else if (action === 'export') {
      await saveStaticSite(paths, data);
      console.log('[dashboard] Exported dashboard.html');
    } else if (action === 'publish') {
      if (role !== 'owner') throw new CliError('Only the owner can publish this cloud dashboard');
      await saveStaticSite(paths, data);
      const project = str(args.project);
      console.log(await publishDashboard(paths, data, project ? { project } : {}));
    }
    return;
  }

  const client = await clientFor(link.serverUrl);
  const route = '/api/v1/dashboards/' + link.dashboardId;

  if (action === 'backups') {
    const result = await client.request('GET', route + '/backups');
    console.log(JSON.stringify(result.backups, null, 2));
    return;
  }
  if (action === 'init') throw new CliError('Cannot initialize a linked directory. Use milestr cloud detach first.');

  let snapshot;
  try {
    snapshot = await pullLinked(paths);
  } catch (error) {
    if (error instanceof CloudUnavailable) throw new CliError(error.message + '. Nothing was saved.');
    throw error;
  }

  let operation: string;
  let input: Record<string, unknown>;
  const set = (target: Record<string, unknown>, key: string, value: unknown) => {
    if (value !== undefined) target[key] = value;
  };

  switch (action) {
    case 'create': {
      operation = 'milestr_create_task';
      input = { id: str(args.id), title: str(args.title) };
      set(input, 'type', str(args.type));
      set(input, 'parent', str(args.parent));
      set(input, 'due', str(args.due));
      set(input, 'icon', str(args.icon));
      break;
    }
    case 'status':
      operation = 'milestr_set_task_status';
      input = { id, status: rest[0] };
      if (rest.length > 1) input.note = rest.slice(1).join(' ').trim();
      break;
    case 'progress': {
      const progress = Number.parseInt(rest[0] ?? '', 10);
      if (Number.isNaN(progress) || progress < 0 || progress > 100) throw new CliError('Progress must be 0-100');
      operation = 'milestr_set_task_progress';
      input = { id, progress };
      break;
    }
    case 'title':
      operation = 'milestr_update_task';
      input = { id, title: rest.join(' ').trim() };
      break;
    case 'due':
      operation = 'milestr_update_task';
      input = { id, dueDate: rest[0] };
      break;
    case 'update': {
      const field = str(args.field);
      const value = str(args.value);
      if (!id || !field) throw new CliError('update requires <id> --field <name> [--value <v>]');
      const isTask = Object.prototype.hasOwnProperty.call(snapshot.data.tasks, id);
      const target: any = isTask ? snapshot.data.tasks[id] : snapshot.data.kpis?.[id];
      if (!target) throw new CliError('update: ' + id + ' not found in tasks or kpis');
      const allowed = isTask ? ['title', 'subtitle', 'icon', 'dueDate'] : ['title', 'unit', 'source', 'icon'];
      if (!allowed.includes(field)) throw new CliError('update: field "' + field + '" not in allowlist');
      if (value === undefined) {
        console.log('[dashboard] ' + id + '.' + field + ' = ' + JSON.stringify(target[field]));
        return;
      }
      operation = isTask ? 'milestr_update_task' : 'milestr_update_kpi';
      input = { id, [field]: field === 'dueDate' && value === '' ? null : value };
      break;
    }
    case 'log':
      operation = 'milestr_add_task_log';
      input = { id, note: rest.join(' ').trim() };
      break;
    case 'delete':
      operation = 'milestr_delete_task';
      input = { id };
      break;
    case 'recalc':
    case 'recalculate':
      operation = 'milestr_recalculate_progress';
      input = { id };
      break;
    case 'create-kpi':
    case 'update-kpi': {
      operation = action === 'create-kpi' ? 'milestr_create_kpi' : 'milestr_update_kpi';
      input = { id: str(args.id) };
      if (action === 'create-kpi') input.title = str(args.title);
      for (const field of ['value', 'unit', 'trend', 'source', 'icon']) set(input, field, str(args[field]));
      break;
    }
    case 'backup':
      operation = 'milestr_create_backup';
      input = { name: str(args.name) ?? 'Backup ' + new Date().toISOString() };
      break;
    case 'restore':
      operation = 'milestr_restore_backup';
      input = { backupId: id, confirm: true };
      break;
    default:
      throw new CliError('Unknown action: ' + action);
  }

  input.idempotencyKey = str(args['idempotency-key']) ?? randomUUID();
  if (operation !== 'milestr_add_task_log') input.expectedRevision = snapshot.revision;

  let result;
  try {
    result = await client.request('POST', route + '/operations', { operation, input });
  } catch (error) {
    if (error instanceof CloudUnavailable) {
      throw new CliError(error.message + '. The write was not confirmed; pull the dashboard before retrying.');
    }
    throw error;
  }
  try {
    await pullLinked(paths);
  } catch (error) {
    console.error('[dashboard] WARNING: Cloud change was saved, but the local cache could not be refreshed: ' + (error as Error).message);
  }
  console.log('[dashboard] Saved cloud revision ' + result.revision + (result.backupId ? ' (backup ' + result.backupId + ')' : ''));
}
