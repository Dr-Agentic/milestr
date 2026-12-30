import type { DashboardData, KPI, Metrics, Task, TaskStatus, TaskType, TrendDirection } from '../types';
import { VALID_STATUSES } from '../types';
import { CliError, ConflictError } from '../errors';
import { CURRENT_DATA_VERSION } from '../data/migrations';
import { addActivityLog, cascadeUpdate, getTaskOrThrow, recalculateProgress, updateParentStatus } from './utils';

export type Mutation =
  | { op: 'create_task'; id: string; title: string; type?: TaskType | undefined; parent?: string | undefined; due?: string | null | undefined; icon?: string | undefined; subtitle?: string | undefined }
  | { op: 'set_task_status'; id: string; status: string; note?: string | undefined }
  | { op: 'set_task_progress'; id: string; progress: number }
  | { op: 'set_task_title'; id: string; title: string }
  | { op: 'set_task_due'; id: string; due: string }
  | { op: 'update_task'; id: string; title?: string | undefined; subtitle?: string | undefined; icon?: string | undefined; dueDate?: string | null | undefined }
  | { op: 'add_task_log'; id: string; note: string }
  | { op: 'delete_task'; id: string }
  | { op: 'recalculate_progress'; id: string }
  | { op: 'create_kpi'; id: string; title: string; value?: string | number | undefined; unit?: string | undefined; trend?: TrendDirection | undefined; source?: string | undefined; icon?: string | undefined }
  | { op: 'update_kpi'; id: string; title?: string | undefined; value?: string | number | undefined; unit?: string | undefined; trend?: TrendDirection | undefined; source?: string | undefined; icon?: string | undefined }
  | { op: 'update_field'; id: string; field: string; value: string };

export interface MutationResult {
  data: DashboardData;
  affected: Array<Task | KPI>;
  changeNote: string;
  oldValue?: string | number | undefined;
}

export const ALLOWED_TASK_FIELDS = new Set(['title', 'subtitle', 'icon', 'dueDate']);
export const ALLOWED_KPI_FIELDS = new Set(['title', 'unit', 'source', 'icon']);

export function ensureType(type: string): TaskType {
  if (type === 'goal' || type === 'milestone' || type === 'initiative' || type === 'task') return type;
  throw new CliError('Invalid type: ' + type);
}

export function ensureStatus(status: string): TaskStatus {
  if (VALID_STATUSES.includes(status as TaskStatus)) return status as TaskStatus;
  throw new CliError('Invalid status: ' + status + '. Valid: ' + VALID_STATUSES.join(', '));
}

export function resolveUpdateTarget(data: DashboardData, id: string, field: string): { isTask: boolean; target: Record<string, unknown> } {
  const isTask = !!data.tasks[id];
  const isKpi = !isTask && !!data.kpis && !!data.kpis[id];
  if (!isTask && !isKpi) throw new CliError('update: ' + id + ' not found in tasks or kpis');
  const allowlist = isTask ? ALLOWED_TASK_FIELDS : ALLOWED_KPI_FIELDS;
  if (!allowlist.has(field)) {
    throw new CliError(
      'update: field "' + field + '" not in allowlist for ' +
      (isTask ? 'tasks' : 'kpis') + '. Allowed: ' + Array.from(allowlist).join(', ') +
      '. For status / progress / title use the dedicated actions; this command is for optional fields only.'
    );
  }
  const target = isTask
    ? data.tasks[id] as unknown as Record<string, unknown>
    : data.kpis![id] as unknown as Record<string, unknown>;
  return { isTask, target };
}

function setField(data: DashboardData, actor: string, id: string, field: string, value: string | null): string {
  const { isTask, target } = resolveUpdateTarget(data, id, field);
  const oldValue = target[field];
  const newValue: unknown = field === 'dueDate' && value === '' ? null : value;
  target[field] = newValue;
  if (isTask) {
    addActivityLog(data, id, 'Field "' + field + '" updated: ' + JSON.stringify(oldValue) + ' → ' + JSON.stringify(newValue), actor);
  }
  return 'update ' + id + '.' + field + ': ' + JSON.stringify(oldValue) + ' → ' + JSON.stringify(newValue);
}

/** Apply one dashboard mutation to a copy. No filesystem, console, or network access. */
export function applyMutation(original: DashboardData, actor: string, input: Mutation): MutationResult {
  const data = structuredClone(original);
  let changeNote = '';
  let oldValue: string | number | undefined;

  switch (input.op) {
    case 'create_task': {
      const { id, title, parent } = input;
      const type = ensureType(input.type ?? 'task');
      if (!id || !title) throw new CliError('create requires --id and --title');
      if (data.tasks[id]) throw new ConflictError('Task already exists: ' + id);
      if (parent && !data.tasks[parent]) throw new CliError('Parent task not found: ' + parent);
      const task: Task = {
        id, title, subtitle: input.subtitle ?? '', type,
        status: 'not_started', progress: 0, dueDate: input.due ?? null,
        icon: input.icon ?? '📋', parent: parent ?? null, children: [],
        activityLog: [{ date: new Date().toISOString(), agent: actor, note: 'Task created' }]
      };
      Object.defineProperty(data.tasks, id, { value: task, enumerable: true, writable: true, configurable: true });
      if (parent) {
        const parentTask = getTaskOrThrow(data, parent);
        if (!parentTask.children.includes(id)) parentTask.children.push(id);
        if (parent === data.root.id && !data.root.children.includes(id)) data.root.children.push(id);
        cascadeUpdate(data, parent);
      }
      changeNote = 'create task ' + id + ': ' + title;
      break;
    }
    case 'set_task_status': {
      const { id } = input;
      const status = ensureStatus(input.status);
      const task = getTaskOrThrow(data, id);
      oldValue = task.status;
      task.status = status;
      if (status === 'done') task.progress = 100;
      else if (status === 'not_started') task.progress = 0;
      const note = (input.note ?? '').trim();
      if (note) addActivityLog(data, id, note, actor);
      addActivityLog(data, id, 'Status: ' + oldValue + ' → ' + status + (note ? ' (' + note + ')' : ''), actor);
      updateParentStatus(data, id);
      cascadeUpdate(data, id);
      changeNote = 'status ' + id + ': ' + oldValue + ' → ' + status;
      break;
    }
    case 'set_task_progress': {
      const { id, progress: pct } = input;
      const task = getTaskOrThrow(data, id);
      oldValue = task.progress;
      task.progress = pct;
      if (pct === 100) task.status = 'done';
      else if (pct > 0) task.status = 'ongoing';
      addActivityLog(data, id, 'Progress: ' + oldValue + '% → ' + pct + '%', actor);
      updateParentStatus(data, id);
      cascadeUpdate(data, id);
      changeNote = 'progress ' + id + ': ' + oldValue + '% → ' + pct + '%';
      break;
    }
    case 'set_task_title': {
      const { id, title } = input;
      const task = getTaskOrThrow(data, id);
      oldValue = task.title;
      task.title = title;
      if (id === 'ROOT') data.root.title = title;
      addActivityLog(data, id, 'Title changed: "' + oldValue + '" → "' + title + '"', actor);
      changeNote = 'title ' + id + ': "' + oldValue + '" → "' + title + '"';
      break;
    }
    case 'set_task_due': {
      const { id, due } = input;
      const task = getTaskOrThrow(data, id);
      const oldDue = task.dueDate;
      task.dueDate = due;
      addActivityLog(data, id, 'Due date: ' + (oldDue ?? 'none') + ' → ' + due, actor);
      changeNote = 'due ' + id + ': ' + (oldDue ?? 'none') + ' → ' + due;
      break;
    }
    case 'update_task': {
      const { id } = input;
      getTaskOrThrow(data, id);
      const notes: string[] = [];
      if (input.title !== undefined) {
        const task = getTaskOrThrow(data, id);
        const oldTitle = task.title;
        task.title = input.title;
        if (id === 'ROOT' || id === data.root.id) data.root.title = input.title;
        addActivityLog(data, id, 'Title changed: "' + oldTitle + '" → "' + input.title + '"', actor);
        notes.push('title ' + id + ': "' + oldTitle + '" → "' + input.title + '"');
      }
      if (input.subtitle !== undefined) notes.push(setField(data, actor, id, 'subtitle', input.subtitle));
      if (input.icon !== undefined) notes.push(setField(data, actor, id, 'icon', input.icon));
      if (input.dueDate !== undefined) notes.push(setField(data, actor, id, 'dueDate', input.dueDate));
      if (!notes.length) throw new CliError('update_task requires at least one field to change');
      changeNote = notes.join('; ');
      break;
    }
    case 'update_field':
      changeNote = setField(data, actor, input.id, input.field, input.value);
      break;
    case 'add_task_log': {
      const task = getTaskOrThrow(data, input.id);
      if (!task.activityLog) task.activityLog = [];
      addActivityLog(data, input.id, input.note, actor);
      changeNote = 'log ' + input.id;
      break;
    }
    case 'delete_task': {
      const { id } = input;
      if (id === 'ROOT') throw new CliError('Cannot delete ROOT');
      const task = getTaskOrThrow(data, id);
      if (task.children.length > 0) throw new CliError('Cannot delete ' + id + ': has children. Delete children first.');
      const parentId = task.parent;
      if (parentId && data.tasks[parentId]) {
        data.tasks[parentId]!.children = data.tasks[parentId]!.children.filter((childId) => childId !== id);
      }
      if (parentId && parentId === data.root.id) {
        data.root.children = data.root.children.filter((childId) => childId !== id);
      }
      delete data.tasks[id];
      if (parentId) cascadeUpdate(data, parentId);
      changeNote = 'delete task ' + id;
      return { data, affected: [task], changeNote };
    }
    case 'recalculate_progress':
      recalculateProgress(data, input.id);
      cascadeUpdate(data, input.id);
      changeNote = 'recalc ' + input.id;
      break;
    case 'create_kpi': {
      const { id, title } = input;
      if (!id || !title) throw new CliError('create-kpi requires --id and --title');
      if (!data.kpis) data.kpis = {};
      if (data.kpis[id]) throw new ConflictError('KPI already exists: ' + id);
      const kpi: KPI = {
        id, title, value: input.value ?? '0', icon: input.icon ?? '📊',
        lastUpdated: new Date().toISOString()
      };
      if (input.unit !== undefined) kpi.unit = input.unit;
      if (input.trend !== undefined) kpi.trend = input.trend;
      if (input.source !== undefined) kpi.source = input.source;
      Object.defineProperty(data.kpis, id, { value: kpi, enumerable: true, writable: true, configurable: true });
      changeNote = 'create KPI ' + id + ': ' + title + ' = ' + kpi.value + (input.unit ? ' ' + input.unit : '');
      break;
    }
    case 'update_kpi': {
      const { id } = input;
      if (!data.kpis || !data.kpis[id]) throw new CliError('KPI not found: ' + id);
      const kpi = data.kpis[id]!;
      oldValue = kpi.value;
      if (input.title !== undefined) kpi.title = input.title;
      if (input.value !== undefined) kpi.value = input.value;
      if (input.unit !== undefined) kpi.unit = input.unit;
      if (input.trend !== undefined) kpi.trend = input.trend;
      if (input.source !== undefined) kpi.source = input.source;
      if (input.icon !== undefined) kpi.icon = input.icon;
      kpi.lastUpdated = new Date().toISOString();
      changeNote = 'update KPI ' + id + ': ' + oldValue + ' → ' + kpi.value;
      break;
    }
  }

  const affected: Array<Task | KPI> = [];
  const isKpi = input.op === 'create_kpi' || input.op === 'update_kpi' ||
    (input.op === 'update_field' && !Object.prototype.hasOwnProperty.call(data.tasks, input.id));
  const item = isKpi ? data.kpis?.[input.id] : data.tasks[input.id];
  if (item) affected.push(item);
  return { data, affected, changeNote, oldValue };
}

export function createDashboardData(input: { id?: string; title?: string; icon?: string } = {}): DashboardData {
  const id = input.id ?? 'ROOT';
  const title = input.title ?? 'My Dashboard';
  const icon = input.icon ?? '🎯';
  const now = new Date().toISOString();
  const task: Task = {
    id, title, subtitle: 'Initialized with milestr init',
    type: 'goal', status: 'ongoing', progress: 0,
    dueDate: null, icon, parent: null, children: [], activityLog: []
  };
  return {
    meta: { lastUpdated: now, updateFrequency: 'hourly', version: CURRENT_DATA_VERSION },
    root: { id, title, type: 'goal', status: 'ongoing', dueDate: null, icon, parent: null, children: [] },
    tasks: { [id]: task },
    kpis: {}
  };
}

export function filterTasks(data: DashboardData, filter: { type?: string | undefined; status?: string | undefined; parent?: string | undefined }): Task[] {
  let tasks = Object.values(data.tasks);
  if (filter.type) tasks = tasks.filter((task) => task.type === filter.type);
  if (filter.status) tasks = tasks.filter((task) => task.status === filter.status);
  if (filter.parent) tasks = tasks.filter((task) => task.parent === filter.parent);
  return tasks;
}

export function dashboardMetrics(data: DashboardData): Metrics {
  const metrics: Metrics = { total: Object.keys(data.tasks).length, byStatus: {}, byType: {}, completed: 0 };
  for (const task of Object.values(data.tasks)) {
    metrics.byStatus[task.status] = (metrics.byStatus[task.status] ?? 0) + 1;
    metrics.byType[task.type] = (metrics.byType[task.type] ?? 0) + 1;
    if (task.status === 'done') metrics.completed += 1;
  }
  if (data.kpis) metrics.kpis = Object.keys(data.kpis).length;
  return metrics;
}
