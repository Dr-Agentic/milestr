import { z, ZodError } from 'zod';
import type { DashboardData } from '../types';
import { VALID_STATUSES, VALID_TYPES } from '../types';
import { CliError, ConflictError, LockError, MigrationError, NotFoundError, ValidationError } from '../errors';
import type { Mutation } from '../actions/operations';
import { applyMutation, dashboardMetrics, filterTasks } from '../actions/operations';
import { getTaskOrThrow } from '../actions/utils';

export type ErrorCode = 'VALIDATION_ERROR' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT' | 'REVISION_CONFLICT' | 'RATE_LIMITED' | 'UNAVAILABLE';
export type Mode = 'local' | 'hosted';
export type ToolInput = Record<string, any>;
export type ToolOutput = Record<string, any>;

export class McpOperationError extends Error {
  constructor(public readonly code: ErrorCode, message: string, public readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'McpOperationError';
  }
}

export const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
export function isSafeId(id: string): boolean {
  return id.length > 0 && !FORBIDDEN_IDS.has(id);
}

const text = z.string().max(2000);
const nonempty = z.string().trim().min(1).max(2000);
const existingId = z.string().min(1).max(200).refine(isSafeId, 'Invalid identifier');
const newId = existingId;
export const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected a YYYY-MM-DD date').refine((value) => {
  const d = new Date(value + 'T00:00:00.000Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}, 'Invalid calendar date');

const pagination = {
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().max(1000).optional()
};
const kpiValue = z.union([z.string().max(2000), z.number().finite()]);
const trend = z.enum(['up', 'down', 'neutral']);

export type ToolKind = 'read' | 'write';
export interface ToolDefinition {
  description: string;
  kind: ToolKind;
  shape: Record<string, z.ZodTypeAny>;
  destructive?: boolean;
  hostedOnly?: boolean;
}

const id = { id: existingId };

export const TOOLS: Record<string, ToolDefinition> = {
  milestr_list_dashboards: { description: 'List accessible dashboards.', kind: 'read', shape: { ...pagination } },
  milestr_get_dashboard: { description: 'Get the dashboard root, metadata, counts, and revision.', kind: 'read', shape: {} },
  milestr_list_tasks: { description: 'List task summaries with optional filters and pagination.', kind: 'read', shape: { type: z.enum(VALID_TYPES).optional(), status: z.enum(VALID_STATUSES).optional(), parent: existingId.optional(), ...pagination } },
  milestr_get_task: { description: 'Get one task and its recent activity.', kind: 'read', shape: id },
  milestr_list_kpis: { description: 'List KPI values and metadata.', kind: 'read', shape: {} },
  milestr_get_metrics: { description: 'Get dashboard task and KPI metrics.', kind: 'read', shape: {} },
  milestr_list_backups: { description: 'List available backups.', kind: 'read', shape: { ...pagination } },
  milestr_list_activity: { description: 'List hosted audit history.', kind: 'read', hostedOnly: true, shape: { task: existingId.optional(), actor: z.string().min(1).max(200).optional(), ...pagination } },
  milestr_create_dashboard: { description: 'Create a new dashboard.', kind: 'write', shape: { title: nonempty, icon: z.string().max(100).optional() } },
  milestr_create_task: { description: 'Create a task.', kind: 'write', shape: { id: newId, title: nonempty, type: z.enum(VALID_TYPES).optional(), parent: existingId.optional(), due: dateSchema.optional(), icon: z.string().max(100).optional(), subtitle: text.optional() } },
  milestr_set_task_status: { description: 'Set a task status and optionally add a note.', kind: 'write', shape: { ...id, status: z.enum(VALID_STATUSES), note: text.optional() } },
  milestr_set_task_progress: { description: 'Set task progress to an integer from 0 to 100.', kind: 'write', shape: { ...id, progress: z.number().int().min(0).max(100) } },
  milestr_update_task: { description: 'Update task title, subtitle, icon, or due date. A null dueDate clears it.', kind: 'write', shape: { ...id, title: nonempty.optional(), subtitle: text.optional(), icon: z.string().max(100).optional(), dueDate: dateSchema.nullable().optional() } },
  milestr_add_task_log: { description: 'Append a note to a task activity log.', kind: 'write', shape: { ...id, note: nonempty } },
  milestr_delete_task: { description: 'Delete a leaf task. The root cannot be deleted.', kind: 'write', destructive: true, shape: id },
  milestr_recalculate_progress: { description: 'Recalculate task progress and cascade to its parents.', kind: 'write', shape: id },
  milestr_create_kpi: { description: 'Create a KPI.', kind: 'write', shape: { id: newId, title: nonempty, value: kpiValue.optional(), unit: z.string().max(200).optional(), trend: trend.optional(), source: text.optional(), icon: z.string().max(100).optional() } },
  milestr_update_kpi: { description: 'Update a KPI.', kind: 'write', shape: { ...id, title: nonempty.optional(), value: kpiValue.optional(), trend: trend.optional(), unit: z.string().max(200).optional(), source: text.optional(), icon: z.string().max(100).optional() } },
  milestr_create_backup: { description: 'Save a named checkpoint of the current dashboard.', kind: 'write', shape: { name: z.string().trim().min(1).max(200) } },
  milestr_restore_backup: { description: 'Restore a backup after saving the current state.', kind: 'write', destructive: true, shape: { backupId: z.string().min(1).max(200), confirm: z.literal(true) } },
  milestr_export_dashboard: { description: 'Export local HTML or return the private hosted dashboard URL.', kind: 'read', shape: {} },
  milestr_publish_dashboard: { description: 'Publish the local dashboard to the previously configured Cloudflare Pages project.', kind: 'write', destructive: true, shape: { confirm: z.literal(true) } }
};

export function getTool(name: string): ToolDefinition {
  if (!Object.prototype.hasOwnProperty.call(TOOLS, name)) throw new McpOperationError('NOT_FOUND', 'Unknown tool: ' + name);
  return TOOLS[name]!;
}

export function toolSchema(name: string, mode: Mode): z.ZodObject<Record<string, z.ZodTypeAny>> {
  const tool = getTool(name);
  const shape: Record<string, z.ZodTypeAny> = { ...tool.shape };
  if (name !== 'milestr_list_dashboards' && name !== 'milestr_create_dashboard') {
    shape.dashboardId = mode === 'hosted' ? existingId : existingId.optional();
  } else if (mode === 'local' && name === 'milestr_create_dashboard') {
    shape.dashboardId = existingId.optional();
  }
  if (tool.kind === 'write') {
    const key = z.string().min(1).max(200);
    shape.idempotencyKey = mode === 'hosted' ? key : key.optional();
    if (name !== 'milestr_create_dashboard') {
      const rev = mode === 'hosted' ? z.number().int().min(1) : z.union([z.string().min(1).max(200), z.number().int().min(1)]);
      const required = mode === 'hosted' && name !== 'milestr_add_task_log';
      shape.expectedRevision = required ? rev : rev.optional();
    }
  }
  return z.object(shape).strict();
}

export function parseToolInput(name: string, mode: Mode, input: unknown): ToolInput {
  const result = toolSchema(name, mode).safeParse(input ?? {});
  if (!result.success) {
    throw new McpOperationError('VALIDATION_ERROR', result.error.issues.map((i) => (i.path.length ? i.path.join('.') + ': ' : '') + i.message).join('; '));
  }
  return result.data as ToolInput;
}

const MUTATIONS: Record<string, Mutation['op']> = {
  milestr_create_task: 'create_task',
  milestr_set_task_status: 'set_task_status',
  milestr_set_task_progress: 'set_task_progress',
  milestr_update_task: 'update_task',
  milestr_add_task_log: 'add_task_log',
  milestr_delete_task: 'delete_task',
  milestr_recalculate_progress: 'recalculate_progress',
  milestr_create_kpi: 'create_kpi',
  milestr_update_kpi: 'update_kpi'
};

export function isDocumentMutation(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(MUTATIONS, name);
}

export function mutateDocument(data: DashboardData, actor: string, name: string, input: ToolInput) {
  const op = MUTATIONS[name];
  if (!op) throw new McpOperationError('VALIDATION_ERROR', 'Not a document mutation: ' + name);
  const { dashboardId, expectedRevision, idempotencyKey, ...fields } = input;
  if (name === 'milestr_delete_task' && input.id === data.root.id) {
    throw new McpOperationError('VALIDATION_ERROR', 'Cannot delete ROOT');
  }
  if (name === 'milestr_update_kpi' && !['title', 'value', 'trend', 'unit', 'source', 'icon'].some((k) => fields[k] !== undefined)) {
    throw new McpOperationError('VALIDATION_ERROR', 'Provide at least one KPI field to change');
  }
  return applyMutation(data, actor, { op, ...fields } as Mutation);
}

export function paginate<T>(items: T[], input: ToolInput): { items: T[]; nextCursor: string | null; total: number } {
  let offset = 0;
  if (input.cursor !== undefined) {
    if (!/^\d+$/.test(input.cursor)) throw new McpOperationError('VALIDATION_ERROR', 'Invalid cursor');
    offset = Number(input.cursor);
    if (!Number.isSafeInteger(offset)) throw new McpOperationError('VALIDATION_ERROR', 'Invalid cursor');
  }
  const limit = input.limit ?? 50;
  const page = items.slice(offset, offset + limit);
  return { items: page, nextCursor: offset + limit < items.length ? String(offset + limit) : null, total: items.length };
}

export function readDocument(data: DashboardData, dashboardId: string, revision: string | number, name: string, input: ToolInput): ToolOutput {
  const base = { dashboardId, revision };
  switch (name) {
    case 'milestr_get_dashboard': {
      const metrics = dashboardMetrics(data);
      return { ...base, root: data.root, meta: data.meta, counts: { tasks: metrics.total, kpis: Object.keys(data.kpis ?? {}).length, completed: metrics.completed, byStatus: metrics.byStatus, byType: metrics.byType } };
    }
    case 'milestr_list_tasks': {
      const tasks = filterTasks(data, input).map(({ activityLog, ...summary }) => summary);
      const page = paginate(tasks, input);
      return { ...base, tasks: page.items, nextCursor: page.nextCursor, total: page.total };
    }
    case 'milestr_get_task':
      return { ...base, task: getTaskOrThrow(data, input.id) };
    case 'milestr_list_kpis':
      return { ...base, kpis: Object.values(data.kpis ?? {}) };
    case 'milestr_get_metrics':
      return { ...base, metrics: dashboardMetrics(data) };
    default:
      throw new McpOperationError('VALIDATION_ERROR', 'Unsupported read: ' + name);
  }
}

export function normalizeError(error: unknown): McpOperationError {
  if (error instanceof McpOperationError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof NotFoundError) return new McpOperationError('NOT_FOUND', message);
  if (error instanceof ConflictError || error instanceof LockError) return new McpOperationError('CONFLICT', message);
  if (error instanceof ZodError || error instanceof ValidationError || error instanceof MigrationError) return new McpOperationError('VALIDATION_ERROR', message);
  if (error instanceof CliError) {
    if (/not found/i.test(message)) return new McpOperationError('NOT_FOUND', message);
    return new McpOperationError('VALIDATION_ERROR', message);
  }
  return new McpOperationError('UNAVAILABLE', 'The operation could not be completed');
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value as object).sort().filter((k) => (value as any)[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canonicalJson((value as any)[k])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}
