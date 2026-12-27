import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { backupTimestamp, createBackup, listBackups, restoreBackup } from '../src/data/backup';
import { createSampleData, createTempPaths, readJson, writeData } from './helpers';

describe('backup helpers', () => {
  it('formats timestamps for filenames', () => {
    expect(backupTimestamp(new Date('2026-04-24T06:00:01.123Z'))).toBe('2026-04-24T06-00-01-123Z');
  });

  it('creates and trims backups', async () => {
    const paths = await createTempPaths();
    await writeData(paths);

    const names: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      names.push(await createBackup(paths, 2));
      await fs.writeFile(paths.dataFile, JSON.stringify({ index: i }), 'utf8');
    }

    const files = (await fs.readdir(paths.backupDir)).filter((name) => name.endsWith('.json')).sort();
    expect(names).toHaveLength(4);
    expect(files).toHaveLength(2);
  });

  it('lists backups and returns empty when the directory is missing', async () => {
    const emptyPaths = await createTempPaths();
    await expect(listBackups(emptyPaths)).resolves.toEqual([]);

    const paths = await createTempPaths();
    await writeData(paths);
    const fileName = await createBackup(paths);

    const backups = await listBackups(paths);
    expect(backups).toHaveLength(1);
    expect(backups[0]?.id).toBe(fileName.replace('data-', '').replace('.json', ''));
  });

  it('restores a backup and preserves the previous data as an emergency copy', async () => {
    const paths = await createTempPaths();
    const original = await writeData(paths);
    await createBackup(paths);

    const replacement = createSampleData();
    replacement.tasks.I1.title = 'Changed';
    await fs.writeFile(paths.dataFile, `${JSON.stringify(replacement, null, 2)}\n`, 'utf8');

    const [{ id }] = await listBackups(paths);
    const restored = await restoreBackup(paths, id);

    expect(restored.tasks.I1.title).toBe(original.tasks.I1.title);
    expect((await readJson<typeof original>(paths.dataFile)).tasks.I1.title).toBe(original.tasks.I1.title);

    const files = await fs.readdir(paths.backupDir);
    expect(files.some((name) => name.startsWith('data-pre-restore-'))).toBe(true);
    expect(await fs.readFile(path.join(paths.backupDir, files.find((name) => name.startsWith('data-pre-restore-'))!), 'utf8')).toContain('Changed');
  });
});

describe('restoreBackup hardening', () => {
  async function setup() {
    const paths = await createTempPaths();
    const original = await writeData(paths);
    await fs.mkdir(paths.backupDir, { recursive: true });
    const before = await fs.readFile(paths.dataFile, 'utf8');
    return { paths, original, before };
  }

  const traversalIds = [
    '../secret',
    '../../etc/passwd',
    '..',
    '../../../etc/passwd',
    'nested/2026-04-24T06-00-01-123Z',
    'nested\\2026-04-24T06-00-01-123Z',
    '..\\..\\secret',
    '2026-04-24T06-00-01-123Z/../../x',
    '2026-04-24T06-00-01-123Z\0',
    '/etc/passwd',
    '',
    'missing',
    '2026-04-24T06:00:01.123Z'
  ];

  it.each(traversalIds)('rejects unsafe timestamp %j and leaves data.json intact', async (id) => {
    const { paths, before } = await setup();
    // Plant a valid-looking JSON file where a traversal could land.
    const outside = path.join(paths.backupDir, '..', 'secret.json');
    await fs.writeFile(outside, JSON.stringify(createSampleData()), 'utf8');

    await expect(restoreBackup(paths, id)).rejects.toThrow(/Invalid backup timestamp/);
    expect(await fs.readFile(paths.dataFile, 'utf8')).toBe(before);
    const files = await fs.readdir(paths.backupDir);
    expect(files.some((name) => name.startsWith('data-pre-restore-'))).toBe(false);
  });

  it('rejects a backup that is a symlink pointing outside the backup directory', async () => {
    const { paths, before } = await setup();
    const id = '2026-01-01T00-00-00-000Z';
    const outside = path.join(paths.backupDir, '..', `data-${id}.json`);
    const planted = createSampleData();
    planted.tasks.I1.title = 'Outside';
    await fs.writeFile(outside, JSON.stringify(planted), 'utf8');
    await fs.symlink(outside, path.join(paths.backupDir, `data-${id}.json`));

    await expect(restoreBackup(paths, id)).rejects.toThrow(/outside the backup directory/);
    expect(await fs.readFile(paths.dataFile, 'utf8')).toBe(before);
  });

  const badContents: Array<[string, string]> = [
    ['truncated JSON', '{ "meta": '],
    ['not JSON at all', 'hello world'],
    ['empty file', ''],
    ['JSON array', '[]'],
    ['JSON null', 'null'],
    ['empty object', '{}'],
    ['wrong schema', JSON.stringify({ meta: { lastUpdated: 'x', version: '1.3.2' }, root: {}, tasks: {} })],
    ['invalid task status', (() => {
      const d = createSampleData() as unknown as { meta: { version: string }; tasks: Record<string, { status: string }> };
      d.meta.version = '1.3.2';
      d.tasks.I1!.status = 'exploded';
      return JSON.stringify(d);
    })()]
  ];

  it.each(badContents)('refuses to restore a backup with %s and leaves data.json intact', async (_label, content) => {
    const { paths, before } = await setup();
    const id = '2026-02-02T00-00-00-000Z';
    await fs.writeFile(path.join(paths.backupDir, `data-${id}.json`), content, 'utf8');

    await expect(restoreBackup(paths, id)).rejects.toThrow(/not valid JSON|not a valid Milestr data file/);
    expect(await fs.readFile(paths.dataFile, 'utf8')).toBe(before);
    const files = await fs.readdir(paths.backupDir);
    expect(files.some((name) => name.startsWith('data-pre-restore-'))).toBe(false);
  });

  it('rejects a backup whose data version is newer than this executable', async () => {
    const { paths, before } = await setup();
    const id = '2026-02-03T00-00-00-000Z';
    const future = createSampleData();
    future.meta.version = '99.0.0';
    await fs.writeFile(path.join(paths.backupDir, `data-${id}.json`), JSON.stringify(future), 'utf8');

    await expect(restoreBackup(paths, id)).rejects.toThrow(/not a valid Milestr data file/);
    expect(await fs.readFile(paths.dataFile, 'utf8')).toBe(before);
  });

  it('still restores a legacy backup that needs migration', async () => {
    const { paths } = await setup();
    const id = '2026-02-04T00-00-00-000Z';
    const legacy = createSampleData();
    legacy.meta.version = '1.2.1';
    await fs.writeFile(path.join(paths.backupDir, `data-${id}.json`), JSON.stringify(legacy), 'utf8');

    const restored = await restoreBackup(paths, id);
    expect(restored.tasks.I1.title).toBe(legacy.tasks.I1.title);
  });

  it('can restore the emergency pre-restore copy', async () => {
    const { paths, original } = await setup();
    await createBackup(paths);
    const changed = createSampleData();
    changed.tasks.I1.title = 'Changed';
    await fs.writeFile(paths.dataFile, JSON.stringify(changed), 'utf8');
    const [{ id }] = await listBackups(paths);
    await restoreBackup(paths, id!);

    const pre = (await listBackups(paths)).find((b) => b.id.startsWith('pre-restore-'))!;
    const restored = await restoreBackup(paths, pre.id);
    expect(restored.tasks.I1.title).toBe('Changed');
    expect(original).toBeDefined();
  });
});

describe('restore write detection', () => {
  it.each(['1.4.0', '1.2.1'])('stamps a restored %s backup without changing dashboard content or logging MANUAL_EDIT', async (version) => {
    const { loadData } = await import('../src/data/store');
    const paths = await createTempPaths();
    const backup = createSampleData();
    backup.meta.version = version;
    backup.meta.lastUpdated = '2020-01-01T00:00:00.000Z';
    const backupWithExtra = { ...backup, customField: 'preserve me' };
    await writeData(paths, backup);
    await fs.mkdir(paths.backupDir, { recursive: true });
    const id = '2020-01-01T00-00-00-000Z';
    const backupFile = path.join(paths.backupDir, `data-${id}.json`);
    const backupRaw = JSON.stringify(backupWithExtra, null, 2);
    await fs.writeFile(backupFile, backupRaw, 'utf8');

    const changed = createSampleData();
    changed.tasks.I1.title = 'Changed after backup';
    await writeData(paths, changed);

    const before = Date.now();
    const restored = await restoreBackup(paths, id);
    const written = await readJson<typeof backupWithExtra>(paths.dataFile);
    const stamped = Date.parse(written.meta.lastUpdated);
    expect(stamped).toBeGreaterThanOrEqual(before);
    expect(stamped).toBeLessThanOrEqual(Date.now());
    expect(written).toEqual({
      ...backupWithExtra,
      meta: { ...backup.meta, lastUpdated: written.meta.lastUpdated }
    });
    expect(restored.meta.lastUpdated).toBe(written.meta.lastUpdated);
    expect(await fs.readFile(backupFile, 'utf8')).toBe(backupRaw);

    const loaded = await loadData(paths);
    await loadData(paths);
    expect(loaded.tasks).toEqual(backup.tasks);
    expect(loaded.kpis).toEqual(backup.kpis);
    const log = await fs.readFile(paths.logFile, 'utf8').catch(() => '');
    expect(log).not.toContain('MANUAL_EDIT');

    // A later out-of-band edit must still be detected.
    const later = new Date(Date.now() + 10000);
    await fs.utimes(paths.dataFile, later, later);
    await loadData(paths);
    expect(await fs.readFile(paths.logFile, 'utf8')).toContain('MANUAL_EDIT');
  });
});
