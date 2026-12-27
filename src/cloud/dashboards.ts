import { z } from 'zod';
import type { DashboardData } from '../types';
import { createDashboardData } from '../actions/operations';
import { canonicalJson, isDocumentMutation, McpOperationError, mutateDocument, paginate, parseToolInput, readDocument } from '../mcp/contract';
import type { ToolInput, ToolOutput } from '../mcp/contract';
import { CURRENT_DATA_VERSION, migrateData } from '../data/migrations';
import { validateDashboardData } from '../data/schema';
import { exportDashboardHtml } from '../ui/dashboardHtml';
import { credentialFromRequest } from './auth';
import { assertHostedDocument, inspectImport } from './import';
import {
  DAY, MAX_DOCUMENT_BYTES, TABLES, TransactionCanceled, actorOf, bodyJson, check, create, fail,
  header, item, json, match, parse, put, randomToken, rateLimit, rejectUrlTokens, remove, requireHuman,
  revKey, sha256, uuid, validateEnvelope
} from './common';
import type {
  Bus, Credential, DynamoStore, Envelope, HttpRequest, HttpResponse, Item, ObjectPointer,
  ObjectStore, Permission, Principal, ServiceName, TxAction
} from './common';

const D = TABLES.dashboards;
const H = TABLES.history;
const A = TABLES.auth;

export interface DashboardOptions {
  db: DynamoStore;
  objects: ObjectStore;
  bus: Bus;
  appOrigin: string;
  now?: () => number;
  dashboardQuota?: number;
  rateLimit?: number;
}

interface Access {
  meta: Item;
  access: Item;
  permissions: Permission[];
}

export const importRequestSchema = z.object({
  importKey: z.string().min(1).max(200),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  document: z.unknown(),
  dryRun: z.boolean().optional()
}).strict();

function rolePermissions(role: string): Permission[] {
  if (role === 'owner') return ['read', 'write', 'delete', 'restore'];
  if (role === 'editor') return ['read', 'write', 'delete'];
  if (role === 'viewer') return ['read'];
  return [];
}

function requiredPermission(name: string): Permission {
  if (name === 'milestr_delete_task') return 'delete';
  if (name === 'milestr_restore_backup') return 'restore';
  if (isDocumentMutation(name) || name === 'milestr_create_backup') return 'write';
  return 'read';
}

function pointer(value: Item): ObjectPointer {
  return value.document as ObjectPointer;
}

function versionParts(v: string): number[] {
  if (!/^\d+\.\d+\.\d+$/.test(v)) return fail('VALIDATION_ERROR', 'Invalid client data version');
  return v.split('.').map(Number);
}

function older(a: string, b: string): boolean {
  const x = versionParts(a), y = versionParts(b);
  for (let i = 0; i < 3; i++) {
    if (x[i]! !== y[i]!) return x[i]! < y[i]!;
  }
  return false;
}

export class DashboardService {
  private now: () => number;
  constructor(private readonly options: DashboardOptions) {
    this.now = options.now ?? Date.now;
  }
  private get db() { return this.options.db; }
  private iso() { return new Date(this.now()).toISOString(); }

  private async authenticate(credential: Credential): Promise<Principal> {
    const p = await this.options.bus.invoke<Principal>('dashboards', 'auth', 'verify', { credential });
    await rateLimit(this.db, D, p.principalId, this.now(), this.options.rateLimit ?? 600);
    return p;
  }

  private authChecks(p: Principal, dashboardId?: string): TxAction[] {
    const checks = [...p.checks];
    if (p.type === 'agent' && dashboardId) {
      const grant = p.grants.find((g) => g.dashboardId === dashboardId);
      if (!grant) fail('NOT_FOUND', 'Dashboard not found');
      checks.push(grant.check);
    }
    return checks.map((c) => check(A, c, c.values));
  }

  private async access(p: Principal, dashboardId: string, permission: Permission = 'read'): Promise<Access> {
    const missing = (): never => fail('NOT_FOUND', 'Dashboard not found');
    if (typeof dashboardId !== 'string' || !/^[A-Za-z0-9-]{1,200}$/.test(dashboardId)) return missing();
    const [meta, access] = await Promise.all([
      this.db.get(D, 'DASH#' + dashboardId, 'META'),
      this.db.get(D, 'DASH#' + dashboardId, 'ACCESS#' + p.userId)
    ]);
    if (!meta || meta.deletedAt || meta.dashboardId !== dashboardId || !access || !access.active || access.dashboardId !== dashboardId) return missing();
    let permissions = rolePermissions(access.role);
    if (p.type === 'agent') {
      const grant = p.grants.find((g) => g.dashboardId === dashboardId);
      if (!grant || grant.accessGeneration !== access.accessGeneration) return missing();
      permissions = permissions.filter((perm) => grant.permissions.includes(perm));
      if (!permissions.includes('read')) return missing();
    }
    if (!permissions.includes(permission)) fail('FORBIDDEN', 'Missing ' + permission + ' permission for this dashboard');
    return { meta, access, permissions };
  }

  private accessCheck(a: Access): TxAction {
    return check(D, a.access, { accessGeneration: a.access.accessGeneration, active: true, role: a.access.role });
  }

  private async readObject(dashboardId: string, doc: ObjectPointer): Promise<DashboardData> {
    if (!doc || !doc.key.startsWith('dashboards/' + dashboardId + '/objects/') ||
        !/^dashboards\/[A-Za-z0-9-]+\/objects\/[A-Za-z0-9-]+\.json$/.test(doc.key)) {
      return fail('UNAVAILABLE', 'Stored dashboard reference is invalid');
    }
    let body: string;
    try {
      body = await this.options.objects.get(doc.key, doc.versionId);
    } catch {
      return fail('UNAVAILABLE', 'Dashboard document is unavailable');
    }
    if (Buffer.byteLength(body) !== doc.size || doc.size > MAX_DOCUMENT_BYTES || sha256(body) !== doc.checksum) {
      return fail('UNAVAILABLE', 'Dashboard document failed integrity verification');
    }
    try {
      return validateDashboardData(JSON.parse(body));
    } catch {
      return fail('UNAVAILABLE', 'Stored dashboard document is invalid');
    }
  }

  private async stage(dashboardId: string, data: DashboardData): Promise<{ doc: ObjectPointer; object: Item }> {
    const body = JSON.stringify(data);
    if (Buffer.byteLength(body) > MAX_DOCUMENT_BYTES) fail('VALIDATION_ERROR', 'Dashboard exceeds 1 MiB');
    const validated = validateDashboardData(data);
    assertHostedDocument(validated);
    const objectId = uuid();
    const key = 'dashboards/' + dashboardId + '/objects/' + objectId + '.json';
    const checksum = sha256(body);
    const pending = item('OBJ#' + dashboardId + '#' + objectId, 'OBJECT', {
      dashboardId, objectId, key, state: 'pending', refCount: 0,
      checksum, size: Buffer.byteLength(body), createdAtMs: this.now()
    });
    await this.db.transact([create(D, pending)]);
    const doc = await this.options.objects.put(key, body, checksum);
    return { doc, object: { ...pending, versionId: doc.versionId } };
  }

  private objectPk(dashboardId: string, doc: ObjectPointer): string {
    const matchKey = /^dashboards\/([A-Za-z0-9-]+)\/objects\/([A-Za-z0-9-]+)\.json$/.exec(doc.key);
    if (!matchKey || matchKey[1] !== dashboardId) return fail('UNAVAILABLE', 'Stored dashboard reference is invalid');
    return 'OBJ#' + dashboardId + '#' + matchKey[2];
  }

  /** Build reference updates, combining additions to the same object. */
  private async references(dashboardId: string, staged: { doc: ObjectPointer; object: Item } | undefined,
    refs: Array<{ doc: ObjectPointer; ref: string }>): Promise<TxAction[]> {
    const groups = new Map<string, { object: Item; refs: string[]; fresh: boolean }>();
    for (const ref of refs) {
      const pk = this.objectPk(dashboardId, ref.doc);
      let group = groups.get(pk);
      if (!group) {
        const fresh = staged?.object.pk === pk;
        const object = fresh ? staged!.object : await this.db.get(D, pk, 'OBJECT');
        if (!object || object.dashboardId !== dashboardId ||
            (fresh ? object.state !== 'pending' : object.state !== 'committed')) {
          return fail('CONFLICT', 'Dashboard document is no longer available');
        }
        group = { object, refs: [], fresh };
        groups.set(pk, group);
      }
      group.refs.push(ref.ref);
    }
    const actions: TxAction[] = [];
    for (const [pk, group] of groups) {
      actions.push(put(D, { ...group.object, state: 'committed', refCount: group.object.refCount + group.refs.length },
        match({ state: group.fresh ? 'pending' : 'committed', refCount: group.object.refCount })));
      for (const ref of group.refs) actions.push(create(D, item(pk, 'REF#' + ref, { dashboardId, ref, createdAt: this.iso() })));
    }
    return actions;
  }

  private audit(p: Principal, dashboardId: string, workspaceId: string, action: string, target: string | null, revision: number, extra: Record<string, unknown> = {}): TxAction {
    const eventId = uuid();
    const time = this.iso();
    return create(H, item('DASH#' + dashboardId, 'AUDIT#' + time + '#' + eventId, {
      eventId, dashboardId, workspaceId, userId: p.userId, agentId: p.agentId ?? null,
      actor: actorOf(p), action, target, revision, requestId: uuid(), outcome: 'success', time, ...extra
    }));
  }

  private idemKey(p: Principal, scope: string, key: string): string {
    return 'IDEM#' + sha256(canonicalJson([p.principalId, scope, key]));
  }

  private async previous(p: Principal, scope: string, key: string, requestHash: string): Promise<{ record?: Item; response?: ToolOutput }> {
    const record = await this.db.get(H, this.idemKey(p, scope, key), 'RESULT');
    if (!record || record.expiresAtMs <= this.now()) return {};
    if (record.requestHash !== requestHash) fail('CONFLICT', 'Idempotency key was already used with different input');
    return { record, response: record.response };
  }

  private idemAction(p: Principal, scope: string, key: string, requestHash: string, response: ToolOutput): TxAction {
    const expiresAtMs = this.now() + 30 * DAY;
    return put(H, item(this.idemKey(p, scope, key), 'RESULT', {
      dashboardId: response.dashboardId, requestHash, response, expiresAtMs, expiresAt: Math.floor(expiresAtMs / 1000)
    }), { type: 'expiredOrAbsent', field: 'expiresAtMs', now: this.now() });
  }

  private async commit(actions: TxAction[]): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.db.transact(actions);
        return;
      } catch (error) {
        if (error instanceof TransactionCanceled && error.transient && attempt < 2) continue;
        throw error;
      }
    }
  }

  private summary(meta: Item, role: string) {
    return {
      dashboardId: meta.dashboardId, title: meta.title, role,
      revision: meta.revision, lastUpdated: meta.updatedAt, dataVersion: meta.dataVersion
    };
  }

  async execute(credential: Credential, name: string, rawInput: unknown): Promise<ToolOutput> {
    const p = await this.authenticate(credential);
    const input = parseToolInput(name, 'hosted', rawInput);
    if (name === 'milestr_publish_dashboard') fail('FORBIDDEN', 'Hosted dashboards are private; publishing is not supported');
    if (name === 'milestr_list_dashboards') {
      const candidates = await this.db.queryIndex(D, 'USER#' + p.userId);
      const dashboards = [];
      for (const candidate of candidates) {
        try {
          const a = await this.access(p, candidate.dashboardId);
          dashboards.push(this.summary(a.meta, a.access.role));
        } catch (error) {
          if (!(error instanceof McpOperationError && error.code === 'NOT_FOUND')) throw error;
        }
      }
      const page = paginate(dashboards, input);
      return { dashboards: page.items, nextCursor: page.nextCursor, total: page.total, revision: null };
    }
    if (name === 'milestr_create_dashboard') {
      requireHuman(p);
      const data = createDashboardData({ title: input.title, ...(input.icon !== undefined ? { icon: input.icon } : {}) });
      return this.createDashboard(p, credential, data, input.idempotencyKey, canonicalJson({ name, input }));
    }

    const dashboardId = input.dashboardId as string;
    const a = await this.access(p, dashboardId, requiredPermission(name));
    const base = { dashboardId, revision: a.meta.revision };

    switch (name) {
      case 'milestr_get_dashboard':
      case 'milestr_list_tasks':
      case 'milestr_get_task':
      case 'milestr_list_kpis':
      case 'milestr_get_metrics': {
        const data = await this.readObject(dashboardId, pointer(a.meta));
        return readDocument(data, dashboardId, a.meta.revision, name, input);
      }
      case 'milestr_export_dashboard':
        return { ...base, url: this.options.appOrigin + '/dashboards/' + encodeURIComponent(dashboardId) };
      case 'milestr_list_backups': {
        const backups = (await this.db.query(H, 'DASH#' + dashboardId, 'BACKUP#'))
          .map((b) => this.owned(b, dashboardId))
          .sort((x, y) => String(y.time).localeCompare(String(x.time)));
        const page = paginate(backups.map((b) => ({
          backupId: b.backupId, name: b.label, kind: b.kind, revision: b.revision,
          time: b.time, actor: b.creator
        })), input);
        return { ...base, backups: page.items, nextCursor: page.nextCursor, total: page.total };
      }
      case 'milestr_list_activity': {
        let events = (await this.db.query(H, 'DASH#' + dashboardId, 'AUDIT#')).map((e) => this.owned(e, dashboardId)).reverse();
        if (input.task) events = events.filter((e) => e.target === input.task);
        if (input.actor) events = events.filter((e) => e.userId === input.actor || e.agentId === input.actor || e.actor?.name === input.actor);
        const page = paginate(events.map((e) => ({
          eventId: e.eventId, time: e.time, actor: e.actor, action: e.action,
          target: e.target, revision: e.revision, outcome: e.outcome
        })), input);
        return { ...base, activity: page.items, nextCursor: page.nextCursor, total: page.total };
      }
      default:
        return this.mutate(p, credential, name, input);
    }
  }

  private owned(value: Item, dashboardId: string): Item {
    if (value.dashboardId !== dashboardId) return fail('UNAVAILABLE', 'Stored dashboard record is invalid');
    return value;
  }

  private async createDashboard(p: Principal, credential: Credential, data: DashboardData, key: string, request: string,
    imported?: { importKey: string; sourceHash: string; original: unknown }): Promise<ToolOutput> {
    const scope = imported ? 'imports' : 'create';
    const requestHash = sha256(request);
    const importPk = imported ? 'IMPORT#' + sha256(canonicalJson([p.userId, imported.importKey])) : undefined;

    const findPrevious = async (): Promise<ToolOutput | undefined> => {
      if (importPk) {
        const record = await this.db.get(H, importPk, 'RESULT');
        if (!record) return undefined;
        if (record.userId !== p.userId || record.sourceHash !== imported!.sourceHash) {
          return fail('CONFLICT', 'Import key was already used with different content');
        }
        const a = await this.access(p, record.dashboardId);
        const data = await this.readObject(record.dashboardId, pointer(a.meta));
        return { ...this.summary(a.meta, a.access.role), data, imported: true };
      }
      const previous = await this.previous(p, scope, key, requestHash);
      if (previous.response) {
        await this.access(p, previous.response.dashboardId);
        return previous.response;
      }
      return undefined;
    };

    const previous = await findPrevious();
    if (previous) return previous;

    const quotaPk = 'USER#' + p.userId;
    const quota = await this.db.get(D, quotaPk, 'QUOTA');
    const count = quota?.count ?? 0;
    if (count >= (this.options.dashboardQuota ?? 100)) fail('RATE_LIMITED', 'Dashboard quota exceeded');

    const dashboardId = uuid();
    const staged = await this.stage(dashboardId, data);
    const time = this.iso();
    const meta = item('DASH#' + dashboardId, 'META', {
      dashboardId, workspaceId: p.workspaceId, owner: p.userId, title: data.root.title,
      revision: 1, dataVersion: data.meta.version, document: staged.doc,
      createdAt: time, updatedAt: time, deletedAt: null
    });
    const access = item(meta.pk, 'ACCESS#' + p.userId, {
      dashboardId, userId: p.userId, role: 'owner', active: true, accessGeneration: 1,
      gsi1pk: 'USER#' + p.userId, gsi1sk: 'DASH#' + dashboardId
    });
    const refs = [{ doc: staged.doc, ref: 'REV#' + revKey(1) }];
    const actions: TxAction[] = [
      create(D, meta),
      create(D, access),
      create(H, item(meta.pk, 'REV#' + revKey(1), {
        dashboardId, revision: 1, document: staged.doc, actor: actorOf(p),
        operation: imported ? 'import' : 'create', changeSummary: imported ? 'Imported local dashboard' : 'Created dashboard',
        time, expiresAtMs: this.now() + 30 * DAY
      })),
      this.audit(p, dashboardId, p.workspaceId, imported ? 'import' : 'create', null, 1,
        imported ? { importedHistory: true, sourceHash: imported.sourceHash } : {}),
      put(D, item(quotaPk, 'QUOTA', { count: count + 1 }), quota ? match({ count }) : { type: 'absent' }),
      ...this.authChecks(p)
    ];

    const response: ToolOutput = imported
      ? { ...this.summary(meta, 'owner'), data, imported: true }
      : readDocument(data, dashboardId, 1, 'milestr_get_dashboard', {});

    if (imported && importPk) {
      // Preserve the original imported document, including any fields stripped during validation.
      const originalData = imported.original;
      let originalDoc = staged.doc;
      let originalStaged: { doc: ObjectPointer; object: Item } | undefined;
      if (canonicalJson(originalData) !== canonicalJson(data)) {
        originalStaged = await this.stageOriginal(dashboardId, originalData);
        originalDoc = originalStaged.doc;
      }
      const backupId = uuid();
      actions.push(create(H, item(meta.pk, 'BACKUP#' + backupId, {
        dashboardId, backupId, revision: 1, label: 'Original import', kind: 'import',
        document: originalDoc, creator: actorOf(p), time
      })));
      refs.push({ doc: originalDoc, ref: 'BACKUP#' + backupId });
      actions.push(create(H, item(importPk, 'RESULT', {
        userId: p.userId, sourceHash: imported.sourceHash, dashboardId, createdAt: time
      })));
      actions.push(...await this.references(dashboardId, staged, refs.filter((r) => r.doc.key === staged.doc.key)));
      if (originalStaged) {
        actions.push(...await this.references(dashboardId, originalStaged, refs.filter((r) => r.doc.key === originalStaged!.doc.key)));
      }
    } else {
      actions.push(...await this.references(dashboardId, staged, refs));
      actions.push(this.idemAction(p, scope, key, requestHash, response));
    }

    try {
      await this.commit(actions);
      return response;
    } catch (error) {
      const fresh = await this.authenticate(credential);
      if (fresh.principalId !== p.principalId) fail('FORBIDDEN', 'Credential changed');
      const recovered = await findPrevious();
      if (recovered) return recovered;
      if (error instanceof TransactionCanceled) {
        const latestQuota = await this.db.get(D, quotaPk, 'QUOTA');
        if ((latestQuota?.count ?? 0) >= (this.options.dashboardQuota ?? 100)) fail('RATE_LIMITED', 'Dashboard quota exceeded');
        return fail('CONFLICT', 'Dashboard creation conflicted; retry with the same idempotency key');
      }
      throw error;
    }
  }

  private async stageOriginal(dashboardId: string, original: unknown): Promise<{ doc: ObjectPointer; object: Item }> {
    const body = JSON.stringify(original);
    if (Buffer.byteLength(body) > MAX_DOCUMENT_BYTES) fail('VALIDATION_ERROR', 'Dashboard exceeds 1 MiB');
    const objectId = uuid();
    const key = 'dashboards/' + dashboardId + '/objects/' + objectId + '.json';
    const checksum = sha256(body);
    const pending = item('OBJ#' + dashboardId + '#' + objectId, 'OBJECT', {
      dashboardId, objectId, key, state: 'pending', refCount: 0, checksum,
      size: Buffer.byteLength(body), createdAtMs: this.now()
    });
    await this.db.transact([create(D, pending)]);
    const doc = await this.options.objects.put(key, body, checksum);
    return { doc, object: { ...pending, versionId: doc.versionId } };
  }

  async importDashboard(credential: Credential, raw: unknown): Promise<ToolOutput> {
    const p = await this.authenticate(credential);
    requireHuman(p);
    const input = parse(importRequestSchema, raw);
    if (sha256(canonicalJson(input.document)) !== input.sourceHash) fail('VALIDATION_ERROR', 'Source hash does not match the document');
    const report = inspectImport(input.document);
    if (input.dryRun) {
      const { data, ...rest } = report;
      return rest;
    }
    if (!report.valid || !report.data) {
      return fail('VALIDATION_ERROR', 'Imported dashboard is invalid', { problems: report.problems, unknownFields: report.unknownFields });
    }
    return this.createDashboard(p, credential, report.data, input.importKey, '', {
      importKey: input.importKey, sourceHash: input.sourceHash, original: input.document
    });
  }

  private async revisionConflict(p: Principal, dashboardId: string, meta: Item, input: ToolInput, name: string): Promise<never> {
    let current: unknown;
    if (typeof input.id === 'string') {
      const data = await this.readObject(dashboardId, pointer(meta));
      current = name.includes('_kpi') ? data.kpis?.[input.id] : data.tasks[input.id];
    }
    return fail('REVISION_CONFLICT', 'Dashboard revision has changed', {
      currentRevision: meta.revision, ...(current !== undefined ? { current } : {})
    });
  }

  private async mutate(initial: Principal, credential: Credential, name: string, input: ToolInput): Promise<ToolOutput> {
    const dashboardId: string = input.dashboardId;
    const requestHash = sha256(canonicalJson({ name, input }));
    const retryLatest = name === 'milestr_add_task_log' && input.expectedRevision === undefined;
    let p = initial;

    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) p = await this.authenticate(credential);
      const permission = requiredPermission(name);
      const a = await this.access(p, dashboardId, permission);
      const previous = await this.previous(p, dashboardId, input.idempotencyKey, requestHash);
      if (previous.response) return previous.response;
      const meta = a.meta;
      if (input.expectedRevision !== undefined && input.expectedRevision !== meta.revision) {
        return this.revisionConflict(p, dashboardId, meta, input, name);
      }

      const time = this.iso();
      const actions: TxAction[] = [];
      let response: ToolOutput;

      if (name === 'milestr_create_backup') {
        const backupId = uuid();
        const doc = pointer(meta);
        await this.readObject(dashboardId, doc);
        actions.push(
          check(D, meta, { revision: meta.revision, deletedAt: null }),
          create(H, item(meta.pk, 'BACKUP#' + backupId, {
            dashboardId, backupId, revision: meta.revision, label: input.name, kind: 'manual',
            document: doc, creator: actorOf(p), time
          })),
          this.audit(p, dashboardId, meta.workspaceId, name, backupId, meta.revision),
          ...await this.references(dashboardId, undefined, [{ doc, ref: 'BACKUP#' + backupId }])
        );
        response = { dashboardId, revision: meta.revision, backupId, name: input.name };
      } else {
        const revision = meta.revision + 1;
        let data: DashboardData;
        let doc: ObjectPointer;
        let staged: { doc: ObjectPointer; object: Item } | undefined;
        let changeSummary: string;
        let affected: unknown[] = [];
        const refs: Array<{ doc: ObjectPointer; ref: string }> = [];

        if (name === 'milestr_restore_backup') {
          const backup = await this.db.get(H, meta.pk, 'BACKUP#' + input.backupId);
          if (!backup) return fail('NOT_FOUND', 'Backup not found');
          this.owned(backup, dashboardId);
          const backupDoc = pointer(backup);
          // The original import may be an older or unknown-field-preserving document.
          const restored = await this.readRestorable(dashboardId, backupDoc);
          data = restored;
          if (canonicalJson(restored) === canonicalJson(await this.readRaw(dashboardId, backupDoc))) {
            doc = backupDoc;
          } else {
            staged = await this.stage(dashboardId, restored);
            doc = staged.doc;
          }
          const preId = uuid();
          actions.push(create(H, item(meta.pk, 'BACKUP#' + preId, {
            dashboardId, backupId: preId, revision: meta.revision, label: 'Before restore',
            kind: 'pre-restore', document: pointer(meta), creator: actorOf(p), time
          })));
          refs.push({ doc: pointer(meta), ref: 'BACKUP#' + preId });
          changeSummary = 'Restored backup ' + input.backupId;
        } else {
          if (!isDocumentMutation(name)) return fail('VALIDATION_ERROR', 'Unsupported operation: ' + name);
          const current = await this.readObject(dashboardId, pointer(meta));
          const changed = mutateDocument(current, p.displayName, name, input);
          data = changed.data;
          data.meta.lastUpdated = time;
          data.meta.version = CURRENT_DATA_VERSION;
          staged = await this.stage(dashboardId, data);
          doc = staged.doc;
          changeSummary = changed.changeNote.slice(0, 500);
          affected = changed.affected.map((entry) => {
            if ('activityLog' in entry) {
              const { activityLog, ...summary } = entry;
              return summary;
            }
            return entry;
          });
        }

        refs.push({ doc, ref: 'REV#' + revKey(revision) });
        const nextMeta = {
          ...meta, title: data.root.title, revision, dataVersion: data.meta.version,
          document: doc, updatedAt: time
        };
        actions.push(
          put(D, nextMeta, match({ revision: meta.revision, deletedAt: null })),
          create(H, item(meta.pk, 'REV#' + revKey(revision), {
            dashboardId, revision, document: doc, actor: actorOf(p), operation: name,
            changeSummary, time, expiresAtMs: this.now() + 30 * DAY
          })),
          this.audit(p, dashboardId, meta.workspaceId, name, input.id ?? input.backupId ?? null, revision),
          ...await this.references(dashboardId, staged, refs)
        );
        response = {
          dashboardId, revision, affected,
          ...(name === 'milestr_restore_backup' ? { restoredBackupId: input.backupId } : {})
        };
      }

      actions.push(
        this.idemAction(p, dashboardId, input.idempotencyKey, requestHash, response),
        this.accessCheck(a),
        ...this.authChecks(p, dashboardId)
      );

      try {
        await this.commit(actions);
        return response;
      } catch (error) {
        p = await this.authenticate(credential);
        const latest = await this.access(p, dashboardId, permission);
        const recovered = await this.previous(p, dashboardId, input.idempotencyKey, requestHash);
        if (recovered.response) return recovered.response;
        if (latest.meta.revision !== meta.revision) {
          if (retryLatest) continue;
          return this.revisionConflict(p, dashboardId, latest.meta, input, name);
        }
        if (error instanceof TransactionCanceled) {
          if (retryLatest || attempt < 2) {
            // A concurrent checkpoint can change only the object reference count.
            continue;
          }
          return fail('UNAVAILABLE', 'Transaction conflicted; retry the request');
        }
        throw error;
      }
    }
    return fail('UNAVAILABLE', 'Too many concurrent changes; retry the request');
  }

  private async readRaw(dashboardId: string, doc: ObjectPointer): Promise<unknown> {
    this.objectPk(dashboardId, doc);
    const body = await this.options.objects.get(doc.key, doc.versionId);
    if (Buffer.byteLength(body) !== doc.size || sha256(body) !== doc.checksum) {
      return fail('UNAVAILABLE', 'Dashboard document failed integrity verification');
    }
    return JSON.parse(body);
  }

  private async readRestorable(dashboardId: string, doc: ObjectPointer): Promise<DashboardData> {
    const raw = await this.readRaw(dashboardId, doc);
    const data = validateDashboardData(migrateData(raw).data);
    assertHostedDocument(data);
    return data;
  }

  async snapshot(credential: Credential, dashboardId: string, clientVersion?: string): Promise<ToolOutput> {
    const p = await this.authenticate(credential);
    const a = await this.access(p, dashboardId);
    if (clientVersion && older(clientVersion, a.meta.dataVersion)) {
      fail('CONFLICT', 'Upgrade Milestr to read dashboard data version ' + a.meta.dataVersion, { upgradeRequired: true });
    }
    return { ...this.summary(a.meta, a.access.role), data: await this.readObject(dashboardId, pointer(a.meta)) };
  }

  async internal(caller: ServiceName, envelope: Envelope): Promise<any> {
    validateEnvelope(envelope, caller, ['auth', 'mcp', 'rendering']);
    const payload = envelope.payload ?? {};
    if (caller === 'auth' && envelope.operation === 'access') {
      const p = await this.authenticate(payload.credential);
      requireHuman(p);
      const a = await this.access(p, payload.dashboardId);
      return { accessGeneration: a.access.accessGeneration, permissions: a.permissions, role: a.access.role };
    }
    if (caller === 'mcp' && envelope.operation === 'execute') {
      return this.execute(payload.credential, payload.name, payload.input);
    }
    if (caller === 'mcp' && envelope.operation === 'snapshot') {
      return this.snapshot(payload.credential, payload.dashboardId);
    }
    if (caller === 'rendering' && envelope.operation === 'consumeViewTicket') {
      return this.consumeTicket(payload.ticket, payload.dashboardId);
    }
    if (caller === 'rendering' && envelope.operation === 'resolveShareLink') {
      return this.resolveShareLink(payload.token);
    }
    if (caller === 'auth' && envelope.operation === 'listForUser') {
      return this.listForUser(payload.userId);
    }
    if (caller === 'auth' && envelope.operation === 'exportForUser') {
      return this.exportForUser(payload.userId);
    }
    if (caller === 'auth' && envelope.operation === 'purgeUser') {
      return this.purgeUser(payload.userId);
    }
    return fail('FORBIDDEN', 'Internal operation is not allowed');
  }

  private async consumeTicket(ticket: unknown, dashboardId: string): Promise<ToolOutput> {
    if (typeof ticket !== 'string' || ticket.length > 500) return fail('FORBIDDEN', 'Invalid viewing ticket');
    const record = await this.db.get(D, 'TICKET#' + sha256(ticket), 'LOOKUP');
    if (!record || record.dashboardId !== dashboardId || record.usedAt || record.expiresAtMs <= this.now()) {
      return fail('FORBIDDEN', 'Invalid or expired viewing ticket');
    }
    try {
      await this.db.transact([put(D, { ...record, usedAt: this.iso() }, match({ usedAt: null }))]);
    } catch (error) {
      if (error instanceof TransactionCanceled) return fail('FORBIDDEN', 'Viewing ticket was already used');
      throw error;
    }
    const p = await this.options.bus.invoke<Principal>('dashboards', 'auth', 'verifyReference', { reference: record.reference });
    const a = await this.access(p, dashboardId);
    return { dashboardId, revision: a.meta.revision, data: await this.readObject(dashboardId, pointer(a.meta)) };
  }

  async http(req: HttpRequest): Promise<HttpResponse> {
    rejectUrlTokens(req);
    const credential = credentialFromRequest(req, 'api', this.options.appOrigin);
    const method = req.method.toUpperCase();
    const path = req.path;
    const query = req.query ?? {};
    const clientVersion = header(req, 'x-milestr-data-version');

    if (path === '/api/v1/dashboards' && method === 'GET') {
      return json(200, await this.execute(credential, 'milestr_list_dashboards', this.pageQuery(query)));
    }
    if (path === '/api/v1/dashboards' && method === 'POST') {
      return json(201, await this.execute(credential, 'milestr_create_dashboard', bodyJson(req)));
    }
    if (path === '/api/v1/imports' && method === 'POST') {
      return json(200, await this.importDashboard(credential, bodyJson(req)));
    }
    if (path === '/api/v1/invitations/accept' && method === 'POST') {
      return this.acceptInvitation(credential, bodyJson(req));
    }

    const m = /^\/api\/v1\/dashboards\/([A-Za-z0-9-]+)(?:\/(.*))?$/.exec(path);
    if (!m) return fail('NOT_FOUND', 'Route not found');
    const id = m[1]!;
    const sub = m[2] ?? '';

    if (!sub && method === 'GET') {
      const snapshot = await this.snapshot(credential, id, clientVersion);
      const etag = '"' + id + '-' + snapshot.revision + '"';
      if (header(req, 'if-none-match') === etag) {
        return { status: 304, headers: { etag, 'cache-control': 'private, no-store' }, body: '' };
      }
      return json(200, snapshot, { etag });
    }
    if (!sub && method === 'DELETE') return this.trash(credential, id);

    if (sub === 'operations' && method === 'POST') {
      const body = parse(z.object({ operation: z.string(), input: z.record(z.unknown()).default({}) }).strict(), bodyJson(req));
      if (Object.prototype.hasOwnProperty.call(body.input, 'dashboardId')) fail('VALIDATION_ERROR', 'Specify the dashboard only in the URL');
      if (body.operation === 'milestr_create_dashboard' || body.operation === 'milestr_list_dashboards') {
        fail('VALIDATION_ERROR', 'Operation does not apply to a single dashboard');
      }
      return json(200, await this.execute(credential, body.operation, { ...body.input, dashboardId: id }));
    }
    if (sub === 'backups' && method === 'GET') {
      return json(200, await this.execute(credential, 'milestr_list_backups', { dashboardId: id, ...this.pageQuery(query) }));
    }
    if (sub === 'backups' && method === 'POST') {
      return json(201, await this.execute(credential, 'milestr_create_backup', { ...this.noDashboard(bodyJson(req)), dashboardId: id }));
    }
    const restore = /^backups\/([A-Za-z0-9-]+)\/restore$/.exec(sub);
    if (restore && method === 'POST') {
      return json(200, await this.execute(credential, 'milestr_restore_backup', {
        ...this.noDashboard(bodyJson(req)), dashboardId: id, backupId: restore[1]
      }));
    }
    if (sub === 'export' && method === 'GET') {
      const format = query.format ?? 'json';
      if (format !== 'json' && format !== 'html') fail('VALIDATION_ERROR', 'format must be json or html');
      const snapshot = await this.snapshot(credential, id, clientVersion);
      if (format === 'json') return json(200, snapshot.data, { 'content-disposition': 'attachment; filename="data.json"' });
      return {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store',
          'content-disposition': 'attachment; filename="dashboard.html"',
          'content-security-policy': "sandbox; default-src 'none'",
          'x-content-type-options': 'nosniff'
        },
        body: exportDashboardHtml(snapshot.data)
      };
    }
    if (sub === 'changes' && method === 'GET') {
      const p = await this.authenticate(credential);
      const a = await this.access(p, id);
      const after = query.after ?? '0';
      if (!/^\d+$/.test(after)) fail('VALIDATION_ERROR', 'after must be a revision number');
      const start = Number(after);
      if (start > a.meta.revision) fail('VALIDATION_ERROR', 'after is newer than the current revision');
      const revisions = (await this.db.query(H, 'DASH#' + id, 'REV#'))
        .map((r) => this.owned(r, id))
        .filter((r) => r.revision > start && r.revision <= a.meta.revision);
      const expired = revisions.length !== a.meta.revision - start || revisions.some((r) => r.expiresAtMs <= this.now());
      if (expired) return json(200, { dashboardId: id, revision: a.meta.revision, fullSnapshotRequired: true, changes: [] });
      return json(200, {
        dashboardId: id, revision: a.meta.revision, fullSnapshotRequired: false,
        changes: revisions.map((r) => ({ revision: r.revision, actor: r.actor, operation: r.operation, changeSummary: r.changeSummary, time: r.time }))
      });
    }
    if (sub === 'view-tickets' && method === 'POST') {
      const p = await this.authenticate(credential);
      const a = await this.access(p, id);
      const ticket = randomToken('mls_view_');
      const expiresAtMs = this.now() + 60 * 1000;
      await this.db.transact([
        create(D, item('TICKET#' + sha256(ticket), 'LOOKUP', {
          dashboardId: id, expiresAtMs, expiresAt: Math.floor(expiresAtMs / 1000), usedAt: null,
          reference: { userId: p.userId, credentialId: p.credentialId, type: p.type }
        })),
        this.accessCheck(a), ...this.authChecks(p, id)
      ]);
      return json(201, { ticket, expiresAt: new Date(expiresAtMs).toISOString() });
    }
    if (sub === 'members' || sub.startsWith('members/')) {
      return this.members(credential, id, method, sub.slice('members'.length + 1), req);
    }
    if (sub === 'invitations' || sub.startsWith('invitations/')) {
      return this.invitations(credential, id, method, sub.slice('invitations'.length + 1), req);
    }
    if (sub === 'share-links' || sub.startsWith('share-links/')) {
      return this.shareLinks(credential, id, method, sub.slice('share-links'.length + 1), req);
    }
    if (sub === 'transfer' && method === 'POST') {
      return this.initiateTransfer(credential, id, bodyJson(req));
    }
    if (sub === 'transfer/accept' && method === 'POST') {
      return this.acceptTransfer(credential, id);
    }
    return fail('NOT_FOUND', 'Route not found');
  }

  private noDashboard(body: any): Record<string, unknown> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('VALIDATION_ERROR', 'Expected a JSON object');
    if (Object.prototype.hasOwnProperty.call(body, 'dashboardId')) fail('VALIDATION_ERROR', 'Specify the dashboard only in the URL');
    return body;
  }

  private pageQuery(query: Record<string, string>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(query)) {
      if (key !== 'limit' && key !== 'cursor') fail('VALIDATION_ERROR', 'Unknown query parameter: ' + key);
    }
    if (query.limit !== undefined) result.limit = Number(query.limit);
    if (query.cursor !== undefined) result.cursor = query.cursor;
    return result;
  }

  private async trash(credential: Credential, id: string): Promise<HttpResponse> {
    const p = await this.authenticate(credential);
    requireHuman(p);
    const a = await this.access(p, id);
    if (a.access.role !== 'owner') fail('FORBIDDEN', 'Only the owner can delete this dashboard');
    const quota = await this.db.get(D, 'USER#' + p.userId, 'QUOTA');
    const time = this.iso();
    const actions: TxAction[] = [
      put(D, { ...a.meta, deletedAt: time, purgeAfterMs: this.now() + 30 * DAY }, match({ revision: a.meta.revision, deletedAt: null })),
      this.accessCheck(a), ...this.authChecks(p),
      this.audit(p, id, a.meta.workspaceId, 'dashboard.trash', id, a.meta.revision)
    ];
    if (quota) actions.push(put(D, { ...quota, count: Math.max(0, quota.count - 1) }, match({ count: quota.count })));
    try {
      await this.db.transact(actions);
    } catch (error) {
      if (error instanceof TransactionCanceled) fail('CONFLICT', 'Dashboard changed; retry deletion');
      throw error;
    }
    return json(200, { dashboardId: id, deleted: true });
  }

  private async members(credential: Credential, id: string, method: string, userId: string, req: HttpRequest): Promise<HttpResponse> {
    const p = await this.authenticate(credential);
    requireHuman(p);
    const a = await this.access(p, id);
    if (a.access.role !== 'owner') fail('FORBIDDEN', 'Only the owner can manage members');
    if (!userId && method === 'GET') {
      const members = await this.db.query(D, 'DASH#' + id, 'ACCESS#');
      return json(200, { members: members.filter((m) => m.active).map((m) => ({ userId: m.userId, role: m.role })) });
    }
    if (!userId || !/^[A-Za-z0-9-]{1,200}$/.test(userId)) return fail('VALIDATION_ERROR', 'Invalid member');
    if (userId === a.meta.owner) return fail('VALIDATION_ERROR', 'Cannot change the owner through member management');
    const existing = await this.db.get(D, 'DASH#' + id, 'ACCESS#' + userId);
    let role: string;
    let active: boolean;
    if (method === 'DELETE') {
      if (!existing || !existing.active) return fail('NOT_FOUND', 'Member not found');
      role = existing.role;
      active = false;
    } else if (method === 'PUT') {
      // Adding members by invitation belongs to the collaboration phase.
      // Existing members' roles can be changed by the owner.
      if (!existing || !existing.active) return fail('NOT_FOUND', 'Member not found');
      role = parse(z.object({ role: z.enum(['editor', 'viewer']) }).strict(), bodyJson(req)).role;
      active = true;
    } else {
      return fail('NOT_FOUND', 'Route not found');
    }
    const next = {
      ...existing!, role, active,
      accessGeneration: existing!.accessGeneration + 1
    };
    await this.db.transact([
      put(D, next, match({ accessGeneration: existing!.accessGeneration })),
      check(D, a.meta, { revision: a.meta.revision, deletedAt: null }),
      this.accessCheck(a), ...this.authChecks(p),
      this.audit(p, id, a.meta.workspaceId, active ? 'member.update' : 'member.remove', userId, a.meta.revision)
    ]);
    return json(200, { userId, role, active });
  }


  private async invitations(credential: Credential, id: string, method: string, inviteId: string, req: HttpRequest): Promise<HttpResponse> {
    const p = await this.authenticate(credential);
    requireHuman(p);
    const a = await this.access(p, id);
    if (a.access.role !== 'owner') fail('FORBIDDEN', 'Only the owner can manage invitations');

    if (!inviteId && method === 'GET') {
      const items = await this.db.query(D, 'DASH#' + id, 'INVITE#');
      return json(200, {
        invitations: items.map((inv) => ({
          invitationId: inv.invitationId,
          email: inv.email,
          role: inv.role,
          createdAt: inv.createdAt,
          expiresAt: inv.expiresAt,
          acceptedAt: inv.acceptedAt ?? null,
          revokedAt: inv.revokedAt ?? null
        }))
      });
    }
    if (!inviteId && method === 'POST') {
      const body = parse(z.object({
        email: z.string().trim().email().max(320),
        role: z.enum(['editor', 'viewer']),
        expiresInDays: z.number().int().min(1).max(30).default(7)
      }).strict(), bodyJson(req));
      const invitationId = uuid();
      const token = randomToken('mls_inv_');
      const tokenHash = sha256(token);
      const expiresAtMs = this.now() + body.expiresInDays * DAY;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const email = body.email.toLowerCase();
      await this.db.transact([
        create(D, item('DASH#' + id, 'INVITE#' + invitationId, {
          invitationId, dashboardId: id, email, role: body.role, tokenHash,
          createdBy: p.userId, createdAt: this.iso(), expiresAt, expiresAtMs,
          acceptedAt: null, revokedAt: null
        })),
        create(D, item('INVITE#' + tokenHash, 'LOOKUP', { invitationId, dashboardId: id })),
        check(D, a.meta, { revision: a.meta.revision, deletedAt: null }),
        this.accessCheck(a), ...this.authChecks(p),
        this.audit(p, id, a.meta.workspaceId, 'invitation.create', invitationId, a.meta.revision)
      ]);
      return json(201, {
        invitationId, token, email, role: body.role, expiresAt,
        inviteUrl: this.options.appOrigin + '/invitations/' + token
      });
    }
    if (inviteId && method === 'DELETE') {
      const inv = await this.db.get(D, 'DASH#' + id, 'INVITE#' + inviteId);
      if (!inv) return fail('NOT_FOUND', 'Invitation not found');
      if (inv.revokedAt || inv.acceptedAt) return json(200, { invitationId: inviteId, revoked: true });
      await this.db.transact([
        put(D, { ...inv, revokedAt: this.iso() }, match({ revokedAt: null, acceptedAt: null })),
        this.accessCheck(a), ...this.authChecks(p),
        this.audit(p, id, a.meta.workspaceId, 'invitation.revoke', inviteId, a.meta.revision)
      ]);
      return json(200, { invitationId: inviteId, revoked: true });
    }
    return fail('NOT_FOUND', 'Route not found');
  }

  private async acceptInvitation(credential: Credential, rawBody: unknown): Promise<HttpResponse> {
    const p = await this.authenticate(credential);
    requireHuman(p);
    const body = parse(z.object({ token: z.string().min(10).max(500) }).strict(), rawBody);
    const lookup = await this.db.get(D, 'INVITE#' + sha256(body.token), 'LOOKUP');
    if (!lookup) return fail('NOT_FOUND', 'Invitation not found');
    const [inv, meta] = await Promise.all([
      this.db.get(D, 'DASH#' + lookup.dashboardId, 'INVITE#' + lookup.invitationId),
      this.db.get(D, 'DASH#' + lookup.dashboardId, 'META')
    ]);
    if (!inv || !meta || meta.deletedAt) return fail('NOT_FOUND', 'Invitation not found');
    if (inv.revokedAt || inv.acceptedAt || inv.expiresAtMs <= this.now()) {
      return fail('FORBIDDEN', 'Invitation is expired, revoked, or already used');
    }
    if (!p.emailVerified || p.email.toLowerCase() !== inv.email) {
      return fail('FORBIDDEN', 'This invitation is for a different verified email address');
    }
    if (meta.owner === p.userId) return fail('CONFLICT', 'You already own this dashboard');

    const existing = await this.db.get(D, 'DASH#' + meta.dashboardId, 'ACCESS#' + p.userId);
    const nextAccess = item('DASH#' + meta.dashboardId, 'ACCESS#' + p.userId, {
      dashboardId: meta.dashboardId,
      userId: p.userId,
      role: inv.role,
      active: true,
      accessGeneration: existing ? existing.accessGeneration + 1 : 1,
      gsi1pk: 'USER#' + p.userId,
      gsi1sk: 'DASH#' + meta.dashboardId
    });
    const accessAction = existing
      ? put(D, nextAccess, match({ accessGeneration: existing.accessGeneration }))
      : create(D, nextAccess);

    try {
      await this.db.transact([
        put(D, { ...inv, acceptedAt: this.iso(), acceptedBy: p.userId }, match({ acceptedAt: null, revokedAt: null })),
        accessAction,
        check(D, meta, { revision: meta.revision, deletedAt: null }),
        ...this.authChecks(p),
        this.audit(p, meta.dashboardId, meta.workspaceId, 'member.invite_accept', p.userId, meta.revision)
      ]);
    } catch (error) {
      if (error instanceof TransactionCanceled) fail('CONFLICT', 'Invitation could not be accepted; it may have already been used');
      throw error;
    }
    return json(200, { dashboardId: meta.dashboardId, userId: p.userId, role: inv.role });
  }

  private async initiateTransfer(credential: Credential, id: string, rawBody: unknown): Promise<HttpResponse> {
    const p = await this.authenticate(credential);
    requireHuman(p);
    const a = await this.access(p, id);
    if (a.access.role !== 'owner') fail('FORBIDDEN', 'Only the owner can transfer ownership');
    const body = parse(z.object({ toUserId: z.string().regex(/^[A-Za-z0-9-]{1,200}$/) }).strict(), rawBody);
    if (body.toUserId === p.userId) fail('VALIDATION_ERROR', 'Cannot transfer ownership to yourself');
    const target = await this.db.get(D, 'DASH#' + id, 'ACCESS#' + body.toUserId);
    if (!target || !target.active) fail('NOT_FOUND', 'Recipient must be an active dashboard member');
    const expiresAtMs = this.now() + 7 * DAY;
    const expiresAt = new Date(expiresAtMs).toISOString();
    await this.db.transact([
      put(D, item('DASH#' + id, 'TRANSFER', {
        dashboardId: id, fromUserId: p.userId, toUserId: body.toUserId,
        createdAt: this.iso(), expiresAt, expiresAtMs
      })),
      check(D, a.meta, { revision: a.meta.revision, deletedAt: null }),
      this.accessCheck(a), ...this.authChecks(p),
      this.audit(p, id, a.meta.workspaceId, 'dashboard.transfer_initiate', body.toUserId, a.meta.revision)
    ]);
    return json(201, { dashboardId: id, fromUserId: p.userId, toUserId: body.toUserId, expiresAt });
  }

  private async acceptTransfer(credential: Credential, id: string): Promise<HttpResponse> {
    const p = await this.authenticate(credential);
    requireHuman(p);
    const a = await this.access(p, id);
    const transfer = await this.db.get(D, 'DASH#' + id, 'TRANSFER');
    if (!transfer || transfer.toUserId !== p.userId || transfer.expiresAtMs <= this.now()) {
      return fail('NOT_FOUND', 'No valid ownership transfer pending for this user');
    }
    const prevOwnerAccess = await this.db.get(D, 'DASH#' + id, 'ACCESS#' + transfer.fromUserId);
    if (!prevOwnerAccess || !prevOwnerAccess.active || a.meta.owner !== transfer.fromUserId) {
      return fail('CONFLICT', 'Ownership transfer is no longer valid');
    }
    await this.db.transact([
      put(D, { ...a.meta, owner: p.userId, updatedAt: this.iso() }, match({ owner: transfer.fromUserId, deletedAt: null })),
      put(D, { ...a.access, role: 'owner', accessGeneration: a.access.accessGeneration + 1 }, match({ accessGeneration: a.access.accessGeneration })),
      put(D, { ...prevOwnerAccess, role: 'editor', accessGeneration: prevOwnerAccess.accessGeneration + 1 }, match({ accessGeneration: prevOwnerAccess.accessGeneration })),
      remove(D, transfer, match({ fromUserId: transfer.fromUserId, toUserId: p.userId })),
      ...this.authChecks(p),
      this.audit(p, id, a.meta.workspaceId, 'dashboard.transfer_accept', p.userId, a.meta.revision)
    ]);
    return json(200, { dashboardId: id, owner: p.userId, previousOwner: transfer.fromUserId });
  }

  private async shareLinks(credential: Credential, id: string, method: string, linkId: string, req: HttpRequest): Promise<HttpResponse> {
    const p = await this.authenticate(credential);
    requireHuman(p);
    const a = await this.access(p, id);
    if (a.access.role !== 'owner') fail('FORBIDDEN', 'Only the owner can manage share links');

    if (!linkId && method === 'GET') {
      const items = await this.db.query(D, 'DASH#' + id, 'SHARELINK#');
      return json(200, {
        shareLinks: items.map((l) => ({
          linkId: l.linkId,
          label: l.label ?? null,
          includeActivity: Boolean(l.includeActivity),
          createdAt: l.createdAt,
          expiresAt: l.expiresAt ?? null,
          revokedAt: l.revokedAt ?? null
        }))
      });
    }
    if (!linkId && method === 'POST') {
      const body = parse(z.object({
        label: z.string().trim().min(1).max(120).optional(),
        expiresInDays: z.number().int().min(1).max(365).optional(),
        includeActivity: z.boolean().default(false)
      }).strict(), bodyJson(req));
      const newLinkId = uuid();
      const token = randomToken('mls_share_');
      const tokenHash = sha256(token);
      const expiresAtMs = body.expiresInDays ? this.now() + body.expiresInDays * DAY : null;
      const expiresAt = expiresAtMs ? new Date(expiresAtMs).toISOString() : null;
      await this.db.transact([
        create(D, item('DASH#' + id, 'SHARELINK#' + newLinkId, {
          linkId: newLinkId, dashboardId: id, label: body.label ?? null,
          includeActivity: body.includeActivity, tokenHash,
          createdBy: p.userId, createdAt: this.iso(), expiresAt, expiresAtMs, revokedAt: null
        })),
        create(D, item('SHARELINK#' + tokenHash, 'LOOKUP', { linkId: newLinkId, dashboardId: id })),
        check(D, a.meta, { revision: a.meta.revision, deletedAt: null }),
        this.accessCheck(a), ...this.authChecks(p),
        this.audit(p, id, a.meta.workspaceId, 'share_link.create', newLinkId, a.meta.revision)
      ]);
      return json(201, {
        linkId: newLinkId, token, label: body.label ?? null,
        includeActivity: body.includeActivity, expiresAt
      });
    }
    if (linkId && method === 'DELETE') {
      const link = await this.db.get(D, 'DASH#' + id, 'SHARELINK#' + linkId);
      if (!link) return fail('NOT_FOUND', 'Share link not found');
      if (link.revokedAt) return json(200, { linkId, revoked: true });
      await this.db.transact([
        put(D, { ...link, revokedAt: this.iso() }, match({ revokedAt: null })),
        this.accessCheck(a), ...this.authChecks(p),
        this.audit(p, id, a.meta.workspaceId, 'share_link.revoke', linkId, a.meta.revision)
      ]);
      return json(200, { linkId, revoked: true });
    }
    return fail('NOT_FOUND', 'Route not found');
  }

  private async resolveShareLink(token: unknown): Promise<{ dashboardId: string; revision: number; data: DashboardData }> {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,500}$/.test(token)) {
      return fail('NOT_FOUND', 'Share link not found');
    }
    const lookup = await this.db.get(D, 'SHARELINK#' + sha256(token), 'LOOKUP');
    if (!lookup) return fail('NOT_FOUND', 'Share link not found');
    const [link, meta] = await Promise.all([
      this.db.get(D, 'DASH#' + lookup.dashboardId, 'SHARELINK#' + lookup.linkId),
      this.db.get(D, 'DASH#' + lookup.dashboardId, 'META')
    ]);
    if (!link || !meta || meta.deletedAt || link.revokedAt) return fail('NOT_FOUND', 'Share link not found');
    if (link.expiresAtMs && link.expiresAtMs <= this.now()) return fail('NOT_FOUND', 'Share link has expired');

    const data = await this.readRestorable(meta.dashboardId, pointer(meta));
    if (link.includeActivity) {
      return { dashboardId: meta.dashboardId, revision: meta.revision, data };
    }
    const reducedTasks: DashboardData['tasks'] = {};
    for (const [taskId, task] of Object.entries(data.tasks)) {
      reducedTasks[taskId] = { ...task, activityLog: [] };
    }
    return {
      dashboardId: meta.dashboardId,
      revision: meta.revision,
      data: { ...data, tasks: reducedTasks }
    };
  }

  private async listForUser(userId: string): Promise<{ dashboards: Array<{ dashboardId: string; title: string; role: string; revision: number }> }> {
    if (typeof userId !== 'string' || !userId) return { dashboards: [] };
    const memberships = await this.db.queryIndex(D, 'USER#' + userId);
    const dashboards: Array<{ dashboardId: string; title: string; role: string; revision: number }> = [];
    for (const m of memberships) {
      const access = await this.db.get(D, 'DASH#' + m.dashboardId, 'ACCESS#' + userId);
      if (!access || !access.active) continue;
      const meta = await this.db.get(D, 'DASH#' + m.dashboardId, 'META');
      if (!meta || meta.deletedAt) continue;
      dashboards.push({ dashboardId: meta.dashboardId, title: meta.title, role: access.role, revision: meta.revision });
    }
    return { dashboards };
  }

  private async exportForUser(userId: string): Promise<{ dashboards: Array<{ dashboardId: string; title: string; role: string; revision: number; data?: DashboardData }> }> {
    const { dashboards } = await this.listForUser(userId);
    const out: Array<{ dashboardId: string; title: string; role: string; revision: number; data?: DashboardData }> = [];
    for (const d of dashboards) {
      if (d.role === 'owner') {
        const meta = await this.db.get(D, 'DASH#' + d.dashboardId, 'META');
        if (meta && !meta.deletedAt) {
          const data = await this.readRestorable(d.dashboardId, pointer(meta));
          out.push({ ...d, data });
          continue;
        }
      }
      out.push(d);
    }
    return { dashboards: out };
  }

  private async purgeUser(userId: string): Promise<{ trashedDashboards: number; removedMemberships: number; anonymizedAuditEvents: number }> {
    const memberships = await this.db.queryIndex(D, 'USER#' + userId);
    const time = this.iso();
    let trashedDashboards = 0;
    let removedMemberships = 0;

    for (const m of memberships) {
      const access = await this.db.get(D, 'DASH#' + m.dashboardId, 'ACCESS#' + userId);
      if (!access || !access.active) continue;
      const meta = await this.db.get(D, 'DASH#' + m.dashboardId, 'META');
      if (meta && !meta.deletedAt && access.role === 'owner') {
        const actions: TxAction[] = [
          put(D, { ...meta, deletedAt: time, purgeAfterMs: this.now() + 30 * DAY }, match({ deletedAt: null })),
          put(D, { ...access, active: false, accessGeneration: access.accessGeneration + 1 }, match({ accessGeneration: access.accessGeneration }))
        ];
        const shareLinks = await this.db.query(D, 'DASH#' + m.dashboardId, 'SHARELINK#');
        for (const link of shareLinks) {
          if (!link.revokedAt) actions.push(put(D, { ...link, revokedAt: time }));
        }
        const invites = await this.db.query(D, 'DASH#' + m.dashboardId, 'INVITE#');
        for (const inv of invites) {
          if (!inv.revokedAt && !inv.acceptedAt) actions.push(put(D, { ...inv, revokedAt: time }));
        }
        await this.db.transact(actions);
        trashedDashboards++;
      } else {
        await this.db.transact([
          put(D, { ...access, active: false, accessGeneration: access.accessGeneration + 1 }, match({ accessGeneration: access.accessGeneration }))
        ]);
        removedMemberships++;
      }
    }

    let anonymizedAuditEvents = 0;
    const history = await this.db.scan(H);
    for (const entry of history) {
      if (entry.sk.startsWith('AUDIT#') && entry.userId === userId) {
        await this.db.transact([
          put(H, { ...entry, userId: 'deleted-user', actor: 'Deleted user', agentId: null })
        ]);
        anonymizedAuditEvents++;
      }
    }

    return { trashedDashboards, removedMemberships, anonymizedAuditEvents };
  }

  /** Idempotent local equivalent of the scheduled retention and cleanup workers. */
  async cleanup(): Promise<{ expiredRevisions: number; deletedObjects: number }> {
    const now = this.now();
    let expiredRevisions = 0;
    let deletedObjects = 0;
    const history = await this.db.scan(H);
    for (const revision of history) {
      if (!revision.sk.startsWith('REV#') || revision.expiresAtMs > now) continue;
      const meta = await this.db.get(D, revision.pk, 'META');
      if (meta && meta.revision === revision.revision) continue;
      const pk = this.objectPk(revision.dashboardId, pointer(revision));
      const object = await this.db.get(D, pk, 'OBJECT');
      const ref = await this.db.get(D, pk, 'REF#' + revision.sk);
      if (!object || !ref) continue;
      const count = object.refCount - 1;
      try {
        await this.db.transact([
          remove(H, revision, { type: 'exists' }),
          remove(D, ref, { type: 'exists' }),
          put(D, {
            ...object, refCount: count,
            ...(count === 0 ? { state: 'unreferenced', deleteAfterMs: now + 30 * DAY } : {})
          }, match({ refCount: object.refCount, state: object.state }))
        ]);
        expiredRevisions++;
      } catch (error) {
        if (!(error instanceof TransactionCanceled)) throw error;
      }
    }

    for (const object of await this.db.scan(D)) {
      if (object.sk !== 'OBJECT' || !object.pk.startsWith('OBJ#')) continue;
      const stalePending = object.state === 'pending' && object.createdAtMs + DAY <= now;
      const expired = object.state === 'unreferenced' && object.refCount === 0 && object.deleteAfterMs <= now;
      if (!stalePending && !expired && object.state !== 'deleting') continue;
      try {
        if (object.state !== 'deleting') {
          await this.db.transact([put(D, { ...object, state: 'deleting' }, match({ state: object.state, refCount: object.refCount }))]);
        }
        await this.options.objects.delete(object.key);
        await this.db.transact([remove(D, object, match({ state: 'deleting' }))]);
        deletedObjects++;
      } catch (error) {
        if (!(error instanceof TransactionCanceled)) throw error;
      }
    }
    return { expiredRevisions, deletedObjects };
  }
}
