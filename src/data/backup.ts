import fs from 'node:fs/promises';
import path from 'node:path';
import type { DataPaths, DashboardData } from '../types';
import { ValidationError } from '../errors';
import { validateDashboardData } from './schema';
import { migrateData } from './migrations';

export function backupTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

/**
 * Backup ids are the timestamp portion of `data-<id>.json` as returned by
 * listBackups(): an ISO timestamp with `:` and `.` replaced by `-`, optionally
 * prefixed with `pre-restore-` for the emergency copy written before a restore.
 * Anything else (path separators, `..`, null bytes, nested paths) is rejected.
 */
const BACKUP_ID_PATTERN = /^(?:pre-restore-)?\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Resolves a backup id to a file path that is guaranteed to live directly inside the backup directory. */
export async function resolveBackupFile(paths: DataPaths, timestamp: string): Promise<string> {
  if (typeof timestamp !== 'string' || timestamp.includes('\0') || !BACKUP_ID_PATTERN.test(timestamp)) {
    throw new ValidationError(`Invalid backup timestamp: ${JSON.stringify(timestamp)}`);
  }

  const backupDir = path.resolve(paths.backupDir);
  const target = path.resolve(backupDir, `data-${timestamp}.json`);
  if (!isInside(backupDir, target) || path.dirname(target) !== backupDir) {
    throw new ValidationError(`Invalid backup timestamp: ${JSON.stringify(timestamp)}`);
  }

  // Guard against symlinks inside the backup directory that point elsewhere.
  try {
    const [realDir, realTarget] = await Promise.all([fs.realpath(backupDir), fs.realpath(target)]);
    if (!isInside(realDir, realTarget)) {
      throw new ValidationError(`Backup ${timestamp} resolves outside the backup directory`);
    }
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    // Missing file/dir: let the read below produce the usual "not found" error.
  }

  return target;
}

async function uniqueBackupTime(paths: DataPaths, prefix = ''): Promise<string> {
  let time = Date.now();
  while (true) {
    const stamp = backupTimestamp(new Date(time));
    try {
      await fs.access(path.join(paths.backupDir, `data-${prefix}${stamp}.json`));
      time += 1;
    } catch {
      return stamp;
    }
  }
}

export async function createBackup(paths: DataPaths, limit: number = 10, unique = false): Promise<string> {
  await fs.mkdir(paths.backupDir, { recursive: true });

  const fileName = `data-${unique ? await uniqueBackupTime(paths) : backupTimestamp()}.json`;
  const backupFile = path.join(paths.backupDir, fileName);
  await fs.copyFile(paths.dataFile, backupFile);

  const backups = (await fs.readdir(paths.backupDir))
    .filter((name) => name.startsWith('data-') && name.endsWith('.json'))
    .sort()
    .reverse();

  for (const stale of backups.slice(limit)) {
    await fs.unlink(path.join(paths.backupDir, stale));
  }

  return fileName;
}

export async function listBackups(paths: DataPaths): Promise<Array<{ id: string; mtime: string }>> {
  try {
    const entries = (await fs.readdir(paths.backupDir))
      .filter((name) => name.startsWith('data-') && name.endsWith('.json'))
      .sort()
      .reverse();

    const result: Array<{ id: string; mtime: string }> = [];
    for (const name of entries) {
      const stats = await fs.stat(path.join(paths.backupDir, name));
      result.push({
        id: name.replace('data-', '').replace('.json', ''),
        mtime: stats.mtime.toISOString().replace('T', ' ').slice(0, 19)
      });
    }
    return result;
  } catch {
    return [];
  }
}

export async function restoreBackup(paths: DataPaths, timestamp: string, unique = false): Promise<DashboardData> {
  const targetBackup = await resolveBackupFile(paths, timestamp);
  const rawBackup = await fs.readFile(targetBackup, 'utf8');

  // Validate the backup BEFORE touching the live data file, so a corrupt or
  // malformed backup can never overwrite (and corrupt) data.json. Older
  // backups are run through the same migration chain loadData() applies, so
  // restoring a legacy backup still works.
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBackup);
  } catch (error) {
    throw new ValidationError(`Backup ${timestamp} is not valid JSON: ${(error as Error).message}`);
  }

  let validated: DashboardData;
  try {
    validated = validateDashboardData(migrateData(parsed).data);
  } catch (error) {
    throw new ValidationError(`Backup ${timestamp} is not a valid Milestr data file: ${(error as Error).message}`);
  }

  await fs.mkdir(paths.backupDir, { recursive: true });
  const currentRaw = await fs.readFile(paths.dataFile, 'utf8');
  const emergencyName = `data-pre-restore-${unique ? await uniqueBackupTime(paths, 'pre-restore-') : backupTimestamp()}.json`;
  await fs.writeFile(path.join(paths.backupDir, emergencyName), currentRaw, 'utf8');

  // Restoring is a CLI write. Stamp only the metadata timestamp so loadData()
  // does not report the restored file as a manual edit. Keep the original
  // backup payload otherwise intact, including legacy versions and extra fields.
  const restoredAt = new Date().toISOString();
  const original = parsed as Record<string, unknown>;
  const originalMeta = original.meta && typeof original.meta === 'object' && !Array.isArray(original.meta)
    ? original.meta as Record<string, unknown>
    : {};
  const restoredRaw = {
    ...original,
    meta: {
      ...originalMeta,
      lastUpdated: restoredAt
    }
  };
  await fs.writeFile(paths.dataFile, `${JSON.stringify(restoredRaw, null, 2)}\n`, 'utf8');
  validated.meta.lastUpdated = restoredAt;
  return validated;
}
