import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CURRENT_DATA_VERSION } from '../src/data/migrations';
import { resolvePaths } from '../src/data/config';
import { createBackup, listBackups } from '../src/data/backup';
import { createSampleData, readJson, writeData } from './helpers';
import type { DashboardData, DataPaths } from '../src/types';

const repoRoot = path.resolve(__dirname, '..');

describe.skipIf(process.platform === 'win32')('CLI publishing failures after local writes', () => {
  let paths: DataPaths;
  let bin: string;

  beforeEach(async () => {
    paths = resolvePaths(await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-publish-failure-')));
    bin = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-fake-npx-'));
    await fs.writeFile(path.join(bin, 'npx'), '#!/bin/sh\necho "simulated Cloudflare failure" >&2\nexit 1\n', { mode: 0o755 });
  });

  afterEach(async () => {
    await fs.rm(paths.dashboardDir, { recursive: true, force: true });
    await fs.rm(bin, { recursive: true, force: true });
  });

  function cli(args: string[]) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`
    };
    delete env.MILESTR_DATA;
    return spawnSync(path.join(repoRoot, 'node_modules', '.bin', 'tsx'), [
      path.join(repoRoot, 'src', 'index.ts'), '--agent', 'test', ...args
    ], { cwd: paths.dashboardDir, env, encoding: 'utf8' });
  }

  async function seed(): Promise<DashboardData> {
    const data = createSampleData();
    data.meta.version = CURRENT_DATA_VERSION;
    data.meta.lastUpdated = new Date().toISOString();
    return writeData(paths, data);
  }

  function expectSavedWarning(result: ReturnType<typeof cli>) {
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toContain('WARNING: Local dashboard was saved, but publishing to Cloudflare failed');
    expect(result.stderr).toContain('wrangler login failed');
    expect(result.stderr).toContain('milestr publish');
    expect(result.stdout).not.toContain('Published:');
  }

  it('init keeps the new dashboard and exits successfully', async () => {
    const result = cli(['init', '--title', 'New dashboard', '--minimal']);
    expectSavedWarning(result);
    const data = await readJson<DashboardData>(paths.dataFile);
    expect(data.root.title).toBe('New dashboard');
    expect(result.stdout).toContain('Initialized:');
    expect(await fs.readFile(paths.siteIndexFile, 'utf8')).toContain('New dashboard');
  });

  it.each([
    { args: ['update', 'I1', '--field', 'title', '--value', 'Updated locally'] },
    { args: ['create-kpi', '--id', 'new-kpi', '--title', 'New KPI', '--value', '9'] }
  ])('$args keeps the local change and exits successfully', async ({ args }) => {
    await seed();
    const result = cli(args);
    expectSavedWarning(result);
    const data = await readJson<DashboardData>(paths.dataFile);
    if (args[0] === 'update') {
      expect(data.tasks.I1.title).toBe('Updated locally');
    } else {
      expect(data.kpis?.['new-kpi']?.title).toBe('New KPI');
    }
  });

  it('restore keeps the restored dashboard, exits successfully, and does not log MANUAL_EDIT', async () => {
    const original = await seed();
    original.meta.lastUpdated = '2020-01-01T00:00:00.000Z';
    await writeData(paths, original);
    await createBackup(paths);
    const [backup] = await listBackups(paths);

    const changed = structuredClone(original);
    changed.tasks.I1.title = 'Changed';
    changed.meta.lastUpdated = new Date().toISOString();
    await writeData(paths, changed);

    const result = cli(['restore', backup!.id]);
    expectSavedWarning(result);
    expect(result.stdout).toContain('Restored from backup');
    const data = await readJson<DashboardData>(paths.dataFile);
    expect(data.tasks).toEqual(original.tasks);

    expect(cli(['list']).status).toBe(0);
    expect(await fs.readFile(paths.logFile, 'utf8')).not.toContain('MANUAL_EDIT');
  });

  it('reports the underlying deployment error after saving', async () => {
    await seed();
    await fs.writeFile(paths.cloudflareConfigFile, JSON.stringify({ projectName: 'test-dashboard' }));
    await fs.writeFile(path.join(bin, 'npx'),
      '#!/bin/sh\nif [ "$2" = "whoami" ]; then exit 0; fi\necho "simulated Cloudflare deployment failure" >&2\nexit 1\n',
      { mode: 0o755 });
    const result = cli(['title', 'I1', 'Saved title']);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('simulated Cloudflare deployment failure');
    expect((await readJson<DashboardData>(paths.dataFile)).tasks.I1.title).toBe('Saved title');
  });

  it('explicit publish still exits with an error when publishing fails', async () => {
    await seed();
    const result = cli(['publish']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('wrangler login failed');
  });

  it('local mutation errors still exit with an error', async () => {
    await seed();
    const result = cli(['restore', 'missing']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Backup not found or unreadable');
    expect(result.stderr).not.toContain('Local dashboard was saved');
  });
});
