import fs from 'node:fs';
import path from 'node:path';
import { TABLES, TransactionCanceled, conditionHolds, sha256, uuid } from './common';
import type { DynamoStore, Item, ObjectPointer, ObjectStore, TxAction } from './common';

/** Local substitute for DynamoDB. Transactions are atomic and persisted before becoming visible. */
export class LocalDynamoStore implements DynamoStore {
  private tables = new Map<string, Map<string, Item>>();
  beforeTransact?: (actions: TxAction[]) => Promise<void>;

  constructor(private readonly directory?: string) {
    for (const table of Object.values(TABLES)) this.tables.set(table, new Map());
    if (directory) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = path.join(directory, 'dynamodb.json');
      if (fs.existsSync(file)) {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Item[]>;
        for (const [table, items] of Object.entries(saved)) {
          this.tables.set(table, new Map(items.map((i) => [this.id(i.pk, i.sk), i])));
        }
      }
    }
  }

  private id(pk: string, sk: string): string { return JSON.stringify([pk, sk]); }

  private table(name: string): Map<string, Item> {
    const table = this.tables.get(name);
    if (!table) throw new Error('Unknown table: ' + name);
    return table;
  }

  async get(table: string, pk: string, sk: string): Promise<Item | undefined> {
    const value = this.table(table).get(this.id(pk, sk));
    return value ? structuredClone(value) : undefined;
  }

  async query(table: string, pk: string, prefix = ''): Promise<Item[]> {
    return [...this.table(table).values()]
      .filter((i) => i.pk === pk && i.sk.startsWith(prefix))
      .sort((a, b) => a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0)
      .map((i) => structuredClone(i));
  }

  async queryIndex(table: string, gsi1pk: string): Promise<Item[]> {
    return [...this.table(table).values()]
      .filter((i) => i.gsi1pk === gsi1pk)
      .sort((a, b) => String(a.gsi1sk).localeCompare(String(b.gsi1sk)))
      .map((i) => structuredClone({
        pk: i.pk, sk: i.sk, gsi1pk: i.gsi1pk, gsi1sk: i.gsi1sk,
        dashboardId: i.dashboardId, role: i.role
      }));
  }

  async scan(table: string): Promise<Item[]> {
    return [...this.table(table).values()].map((i) => structuredClone(i));
  }

  async transact(actions: TxAction[]): Promise<void> {
    if (this.beforeTransact) await this.beforeTransact(actions);
    if (actions.length === 0 || actions.length > 100) throw new Error('A transaction must contain 1 to 100 actions');
    const seen = new Set<string>();
    for (const action of actions) {
      const id = action.table + ':' + this.id(action.key.pk, action.key.sk);
      if (seen.has(id)) throw new Error('Transaction contains multiple actions on the same item: ' + id);
      seen.add(id);
      const current = this.table(action.table).get(this.id(action.key.pk, action.key.sk));
      if (!conditionHolds(current, action.condition)) throw new TransactionCanceled();
      if (action.kind === 'put') {
        if (!action.item || action.item.pk !== action.key.pk || action.item.sk !== action.key.sk) throw new Error('Invalid transaction item');
        if (Buffer.byteLength(JSON.stringify(action.item)) > 400 * 1024) throw new Error('DynamoDB item exceeds 400 KB');
      }
    }

    if (this.directory) {
      const snapshot: Record<string, Item[]> = {};
      for (const [name, table] of this.tables) snapshot[name] = [...table.values()];
      const next = new Map(Object.entries(snapshot).map(([name, items]) => [name, new Map(items.map((i) => [this.id(i.pk, i.sk), i]))]));
      this.apply(next, actions);
      const file = path.join(this.directory, 'dynamodb.json');
      const temp = file + '.' + uuid() + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(Object.fromEntries([...next].map(([name, table]) => [name, [...table.values()]]))), { mode: 0o600 });
      fs.renameSync(temp, file);
    }
    this.apply(this.tables, actions);
  }

  private apply(tables: Map<string, Map<string, Item>>, actions: TxAction[]): void {
    for (const action of actions) {
      const table = tables.get(action.table)!;
      const id = this.id(action.key.pk, action.key.sk);
      if (action.kind === 'put') table.set(id, structuredClone(action.item!));
      if (action.kind === 'delete') table.delete(id);
    }
  }
}

/** Local versioned object store with conditional creation. */
export class LocalObjectStore implements ObjectStore {
  private objects = new Map<string, Map<string, string>>();

  constructor(private readonly directory?: string) {
    if (directory) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = path.join(directory, 's3.json');
      if (fs.existsSync(file)) {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Record<string, string>>;
        for (const [key, versions] of Object.entries(saved)) this.objects.set(key, new Map(Object.entries(versions)));
      }
    }
  }

  private persist(): void {
    if (!this.directory) return;
    const file = path.join(this.directory, 's3.json');
    const temp = file + '.' + uuid() + '.tmp';
    const data = Object.fromEntries([...this.objects].map(([k, v]) => [k, Object.fromEntries(v)]));
    fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  async put(key: string, body: string, checksum: string): Promise<ObjectPointer> {
    if (this.objects.has(key)) throw new Error('Object already exists: ' + key);
    if (sha256(body) !== checksum) throw new Error('Object checksum mismatch');
    const versionId = uuid();
    this.objects.set(key, new Map([[versionId, body]]));
    this.persist();
    return { key, versionId, checksum, size: Buffer.byteLength(body) };
  }

  async get(key: string, versionId: string): Promise<string> {
    const value = this.objects.get(key)?.get(versionId);
    if (value === undefined) throw new Error('Object not found');
    return value;
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
    this.persist();
  }
}
