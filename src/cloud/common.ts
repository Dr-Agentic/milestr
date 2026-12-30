import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { McpOperationError, canonicalJson, normalizeError } from '../mcp/contract';

export type Item = Record<string, any> & { pk: string; sk: string };
export interface Key { pk: string; sk: string }

export const TABLES = {
  auth: 'milestr-auth',
  dashboards: 'milestr-dashboards',
  history: 'milestr-dashboard-history'
} as const;

/**
 * A transaction action. Conditions compare whole snapshots or selected attributes.
 * Every action targets a distinct item, as DynamoDB requires.
 */
export type Condition =
  | { type: 'absent' }
  | { type: 'exists' }
  | { type: 'match'; values: Record<string, unknown> }
  | { type: 'expiredOrAbsent'; field: string; now: number };

export interface TxAction {
  table: string;
  kind: 'put' | 'delete' | 'check';
  key: Key;
  item?: Item;
  condition?: Condition;
}

export class TransactionCanceled extends Error {
  constructor(message = 'Transaction canceled', public readonly transient = false) {
    super(message);
    this.name = 'TransactionCanceled';
  }
}

export interface DynamoStore {
  get(table: string, pk: string, sk: string): Promise<Item | undefined>;
  query(table: string, pk: string, prefix?: string): Promise<Item[]>;
  queryIndex(table: string, gsi1pk: string): Promise<Item[]>;
  scan(table: string): Promise<Item[]>;
  transact(actions: TxAction[]): Promise<void>;
}

export interface ObjectPointer {
  key: string;
  versionId: string;
  checksum: string;
  size: number;
}

export interface ObjectStore {
  put(key: string, body: string, checksum: string): Promise<ObjectPointer>;
  get(key: string, versionId: string): Promise<string>;
  delete(key: string): Promise<void>;
}

export const keyOf = (pk: string, sk: string): Key => ({ pk, sk });
export function item(pk: string, sk: string, fields: Record<string, unknown> = {}): Item {
  return { ...fields, pk, sk, schemaVersion: 1 };
}
export function put(table: string, value: Item, condition?: Condition): TxAction {
  return { table, kind: 'put', key: keyOf(value.pk, value.sk), item: value, ...(condition ? { condition } : {}) };
}
export function create(table: string, value: Item): TxAction {
  return put(table, value, { type: 'absent' });
}
export function check(table: string, value: Key, values: Record<string, unknown>): TxAction {
  return { table, kind: 'check', key: keyOf(value.pk, value.sk), condition: { type: 'match', values } };
}
export function remove(table: string, value: Key, condition?: Condition): TxAction {
  return { table, kind: 'delete', key: keyOf(value.pk, value.sk), ...(condition ? { condition } : {}) };
}
export function match(values: Record<string, unknown>): Condition {
  return { type: 'match', values };
}

export function conditionHolds(current: Item | undefined, condition?: Condition): boolean {
  if (!condition) return true;
  switch (condition.type) {
    case 'absent': return current === undefined;
    case 'exists': return current !== undefined;
    case 'expiredOrAbsent': return current === undefined || (typeof current[condition.field] === 'number' && current[condition.field] <= condition.now);
    case 'match':
      if (!current) return false;
      return Object.entries(condition.values).every(([k, v]) => {
        if (v === null) return current[k] === null || current[k] === undefined;
        return current[k] !== undefined && canonicalJson(current[k]) === canonicalJson(v);
      });
  }
}

export const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
export const randomToken = (prefix = ''): string => prefix + randomBytes(32).toString('base64url');
export const uuid = (): string => randomUUID();
export const DAY = 24 * 60 * 60 * 1000;
export const MAX_DOCUMENT_BYTES = 1024 * 1024;

export function revKey(revision: number): string {
  return String(revision).padStart(12, '0');
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function fail(code: McpOperationError['code'], message: string, details: Record<string, unknown> = {}): never {
  throw new McpOperationError(code, message, details);
}

export function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    return fail('VALIDATION_ERROR', result.error.issues.map((i) => (i.path.length ? i.path.join('.') + ': ' : '') + i.message).join('; '));
  }
  return result.data;
}

export interface HttpRequest {
  method: string;
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string | undefined>;
  body?: string;
  cookies?: string[];
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  cookies?: string[];
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store', ...headers },
    body: JSON.stringify(body)
  };
}

export function errorResponse(error: unknown): HttpResponse {
  const e = normalizeError(error);
  const statuses: Record<string, number> = {
    VALIDATION_ERROR: 400, NOT_FOUND: 404, FORBIDDEN: 403, CONFLICT: 409,
    REVISION_CONFLICT: 409, RATE_LIMITED: 429, UNAVAILABLE: 503
  };
  const status = e.details.unauthenticated === true ? 401 : statuses[e.code] ?? 500;
  return json(status, { error: { code: e.code, message: e.message, ...e.details } });
}

export function header(req: HttpRequest, name: string): string | undefined {
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (k.toLowerCase() === name.toLowerCase()) return v;
  }
  return undefined;
}

export function cookies(req: HttpRequest): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  const parts = [...(header(req, 'cookie') ?? '').split(';'), ...(req.cookies ?? [])];
  for (const part of parts) {
    const i = part.indexOf('=');
    if (i > 0) result[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return result;
}

export function bodyJson(req: HttpRequest): any {
  if (!req.body) return {};
  if (Buffer.byteLength(req.body) > 3 * MAX_DOCUMENT_BYTES) fail('VALIDATION_ERROR', 'Request body is too large');
  try {
    return JSON.parse(req.body);
  } catch {
    return fail('VALIDATION_ERROR', 'Request body is not valid JSON');
  }
}

export function rejectUrlTokens(req: HttpRequest): void {
  for (const key of Object.keys(req.query ?? {})) {
    if (['token', 'access_token', 'id_token', 'ticket', 'authorization'].includes(key.toLowerCase())) {
      fail('VALIDATION_ERROR', 'Credentials must not be sent in URLs');
    }
  }
}

export type ServiceName = 'auth' | 'dashboards' | 'mcp' | 'rendering' | 'auth-admin';

export interface Envelope {
  version: 1;
  operation: string;
  payload: any;
}

export type InternalHandler = (caller: ServiceName, envelope: Envelope) => Promise<any>;

export interface Bus {
  invoke<T = any>(caller: ServiceName, target: ServiceName, operation: string, payload?: any): Promise<T>;
}

export function validateEnvelope(envelope: Envelope, caller: ServiceName, allowed: ServiceName[]): void {
  if (!envelope || envelope.version !== 1 || typeof envelope.operation !== 'string') {
    fail('VALIDATION_ERROR', 'Invalid internal request envelope');
  }
  if (!allowed.includes(caller)) fail('FORBIDDEN', 'Internal caller is not allowed');
}

export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new McpOperationError('UNAVAILABLE', 'Internal service timed out')), ms);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function rateLimit(db: DynamoStore, table: string, subject: string, now: number, limit: number): Promise<void> {
  const window = Math.floor(now / 60000);
  const pk = 'RATE#' + sha256(subject);
  const sk = String(window);
  for (let attempt = 0; attempt < 20; attempt++) {
    const current = await db.get(table, pk, sk);
    const count = current?.count ?? 0;
    if (count >= limit) fail('RATE_LIMITED', 'Too many requests');
    try {
      await db.transact([put(table, item(pk, sk, { count: count + 1, expiresAt: Math.floor((window + 2) * 60000 / 1000) }),
        current ? match({ count }) : { type: 'absent' })]);
      return;
    } catch (error) {
      if (!(error instanceof TransactionCanceled)) throw error;
    }
  }
  fail('UNAVAILABLE', 'Rate limit check conflicted; retry the request');
}

export interface Credential {
  token: string;
  channel: 'browser' | 'api' | 'mcp';
}

export type Permission = 'read' | 'write' | 'delete' | 'restore';

export interface AuthCheck {
  pk: string;
  sk: string;
  values: Record<string, unknown>;
}

export interface Principal {
  type: 'browser' | 'cli' | 'agent';
  userId: string;
  principalId: string;
  displayName: string;
  email: string;
  emailVerified: boolean;
  workspaceId: string;
  agentId?: string;
  credentialId: string;
  authTime?: number;
  checks: AuthCheck[];
  grants: Array<{
    dashboardId: string;
    permissions: Permission[];
    accessGeneration: number;
    check: AuthCheck;
  }>;
}

export function actorOf(p: Principal): { userId: string; agentId: string | null; name: string } {
  return { userId: p.userId, agentId: p.agentId ?? null, name: p.displayName };
}

export function requireHuman(p: Principal): void {
  if (p.type === 'agent') fail('FORBIDDEN', 'This action requires a signed-in person');
}
