import { dashboardDataSchema } from '../data/schema';
import { migrateData } from '../data/migrations';
import type { DashboardData } from '../types';
import { FORBIDDEN_IDS } from '../mcp/contract';
import { MAX_DOCUMENT_BYTES, fail } from './common';

export interface ImportReport {
  valid: boolean;
  sourceVersion: string | null;
  migrations: string[];
  tasks: number;
  kpis: number;
  problems: string[];
  unknownFields: string[];
  data?: DashboardData;
}

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isRecord = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function graphProblems(data: DashboardData): string[] {
  const problems: string[] = [];
  const tasks = data.tasks;
  const rootId = data.root.id;
  const root = own(tasks, rootId) ? tasks[rootId] : undefined;
  if (!root) problems.push('Root task is missing: ' + rootId);
  else {
    if (root.parent !== null) problems.push('Root task must not have a parent');
    if (root.title !== data.root.title) problems.push('Root title does not match the root task');
    if (JSON.stringify([...root.children].sort()) !== JSON.stringify([...data.root.children].sort())) {
      problems.push('Root children do not match the root task');
    }
  }

  for (const [id, task] of Object.entries(tasks)) {
    if (FORBIDDEN_IDS.has(id)) problems.push('Unsafe task identifier: ' + id);
    if (task.id !== id) problems.push('Task map key ' + id + ' does not match task id ' + task.id);
    if (new Set(task.children).size !== task.children.length) problems.push('Task ' + id + ' has duplicate children');
    for (const child of task.children) {
      if (!own(tasks, child)) problems.push('Task ' + id + ' references missing child ' + child);
      else if (tasks[child]!.parent !== id) problems.push('Child ' + child + ' does not point back to parent ' + id);
    }
    if (task.parent !== null) {
      if (!own(tasks, task.parent)) problems.push('Task ' + id + ' references missing parent ' + task.parent);
      else if (!tasks[task.parent]!.children.includes(id)) problems.push('Parent ' + task.parent + ' does not list child ' + id);
    }
  }

  const done = new Set<string>();
  for (const id of Object.keys(tasks)) {
    const path = new Set<string>();
    let current: string | null = id;
    while (current !== null && own(tasks, current) && !done.has(current)) {
      if (path.has(current)) {
        problems.push('Task graph contains a cycle at ' + current);
        break;
      }
      path.add(current);
      current = tasks[current]!.parent;
    }
    for (const seen of path) done.add(seen);
  }

  for (const [id, kpi] of Object.entries(data.kpis ?? {})) {
    if (FORBIDDEN_IDS.has(id)) problems.push('Unsafe KPI identifier: ' + id);
    if (kpi.id !== id) problems.push('KPI map key ' + id + ' does not match KPI id ' + kpi.id);
  }
  return problems;
}

export function documentProblems(data: DashboardData): string[] {
  const problems = graphProblems(data);
  if (Object.keys(data.tasks).length > 2000) problems.push('Dashboard exceeds 2,000 tasks');
  if (Object.keys(data.kpis ?? {}).length > 200) problems.push('Dashboard exceeds 200 KPIs');
  if (Buffer.byteLength(JSON.stringify(data)) > MAX_DOCUMENT_BYTES) problems.push('Dashboard exceeds 1 MiB');

  const walk = (value: unknown, path: string): void => {
    if (typeof value === 'string') {
      if (value.length > 10000 && problems.length < 100) problems.push('Text is too long at ' + path);
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, path + '[' + i + ']'));
    } else if (isRecord(value)) {
      for (const [k, v] of Object.entries(value)) walk(v, path ? path + '.' + k : k);
    }
  };
  walk(data, '');
  return problems;
}

export function assertHostedDocument(data: DashboardData): void {
  const problems = documentProblems(data);
  if (problems.length) fail('VALIDATION_ERROR', problems.slice(0, 10).join('; '), { problems: problems.slice(0, 100) });
}

function unknownFields(raw: unknown): string[] {
  const result: string[] = [];
  const compare = (value: unknown, allowed: string[], path: string) => {
    if (!isRecord(value)) return;
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) result.push(path ? path + '.' + key : key);
    }
  };
  if (!isRecord(raw)) return result;
  compare(raw, ['meta', 'root', 'tasks', 'kpis'], '');
  compare(raw.meta, ['lastUpdated', 'updateFrequency', 'version'], 'meta');
  compare(raw.root, ['id', 'title', 'type', 'status', 'dueDate', 'icon', 'parent', 'children'], 'root');
  if (isRecord(raw.tasks)) {
    for (const [id, task] of Object.entries(raw.tasks)) {
      compare(task, ['id', 'title', 'subtitle', 'type', 'status', 'progress', 'dueDate', 'icon', 'parent', 'children', 'activityLog'], 'tasks.' + id);
      if (isRecord(task) && Array.isArray(task.activityLog)) {
        task.activityLog.forEach((entry: unknown, i: number) => compare(entry, ['date', 'agent', 'note'], 'tasks.' + id + '.activityLog[' + i + ']'));
      }
    }
  }
  if (isRecord(raw.kpis)) {
    for (const [id, kpi] of Object.entries(raw.kpis)) {
      compare(kpi, ['id', 'title', 'value', 'unit', 'trend', 'source', 'icon', 'lastUpdated'], 'kpis.' + id);
    }
  }
  return result;
}

export function inspectImport(raw: unknown): ImportReport {
  const report: ImportReport = {
    valid: false,
    sourceVersion: isRecord(raw) && isRecord(raw.meta) && typeof raw.meta.version === 'string' ? raw.meta.version : null,
    migrations: [], tasks: 0, kpis: 0, problems: [], unknownFields: []
  };
  try {
    const serialized = JSON.stringify(raw);
    if (serialized === undefined) throw new Error('Document is not JSON');
    if (Buffer.byteLength(serialized) > MAX_DOCUMENT_BYTES) throw new Error('Dashboard exceeds 1 MiB');
    const migration = migrateData(structuredClone(raw));
    report.migrations = migration.path ?? [];
    report.unknownFields = unknownFields(migration.data);
    const parsed = dashboardDataSchema.safeParse(migration.data);
    if (!parsed.success) {
      report.problems.push(...parsed.error.issues.map((i) => (i.path.length ? i.path.join('.') + ': ' : '') + i.message));
      return report;
    }
    const data = parsed.data as DashboardData;
    report.tasks = Object.keys(data.tasks).length;
    report.kpis = Object.keys(data.kpis ?? {}).length;
    report.problems.push(...documentProblems(data));
    report.valid = report.problems.length === 0;
    if (report.valid) report.data = data;
  } catch (error) {
    report.problems.push(error instanceof Error ? error.message : String(error));
  }
  return report;
}
