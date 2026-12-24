import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SKILL_NAME,
  defaultTargetDir,
  readSkillVersion,
  resolveBundledSkill,
  resolveChangeLogFile
} from '../src/actions/skill';
import { createSampleData } from './helpers';

const repoRoot = path.resolve(__dirname, '..');
const distEntry = path.join(repoRoot, 'dist', 'index.js');
const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
const srcEntry = path.join(repoRoot, 'src', 'index.ts');

interface CliResult { stdout: string; stderr: string; status: number }

function run(entry: 'dist' | 'src', args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): CliResult {
  const cmd = entry === 'dist' ? process.execPath : tsxBin;
  const file = entry === 'dist' ? distEntry : srcEntry;
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env, MILESTR_AGENT: 'tester', ...env };
  delete cleanEnv.MILESTR_DATA;
  const result = spawnSync(cmd, [file, ...args], { cwd, env: cleanEnv, encoding: 'utf8' });
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', status: result.status ?? 1 };
}

async function readOrEmpty(p: string): Promise<string> {
  try { return await fs.readFile(p, 'utf8'); } catch { return ''; }
}

async function exists(p: string): Promise<boolean> {
  try { await fs.access(p); return true; } catch { return false; }
}

describe('readSkillVersion', () => {
  it('reads version from YAML frontmatter', () => {
    expect(readSkillVersion('---\nname: x\nversion: 1.2.3\n---\nbody')).toBe('1.2.3');
    expect(readSkillVersion('---\r\nversion: "2.0.0"\r\n---\r\n')).toBe('2.0.0');
  });

  it('returns null without frontmatter or version', () => {
    expect(readSkillVersion('# no frontmatter\nversion: 9')).toBeNull();
    expect(readSkillVersion('---\nname: x\n---\n')).toBeNull();
  });
});

describe('resolveBundledSkill', () => {
  const saved = process.env.MILESTR_SKILL_BUNDLE;
  afterEach(() => {
    if (saved === undefined) delete process.env.MILESTR_SKILL_BUNDLE;
    else process.env.MILESTR_SKILL_BUNDLE = saved;
  });

  it('finds a bundled SKILL.md whose version matches package.json', async () => {
    delete process.env.MILESTR_SKILL_BUNDLE;
    const bundle = await resolveBundledSkill();
    const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string };
    expect(bundle.version).toBe(pkg.version);
    expect(await exists(path.join(bundle.dir, 'SKILL.md'))).toBe(true);
  });

  it('honours MILESTR_SKILL_BUNDLE override', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-bundle-'));
    await fs.writeFile(path.join(dir, 'SKILL.md'), '---\nversion: 0.0.1\n---\ncustom\n');
    process.env.MILESTR_SKILL_BUNDLE = dir;
    const bundle = await resolveBundledSkill();
    expect(bundle.dir).toBe(dir);
    expect(bundle.version).toBe('0.0.1');
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe('defaultTargetDir', () => {
  let home: string;
  beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-home-')); });
  afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

  it('prefers Hermes when ~/.hermes exists', async () => {
    await fs.mkdir(path.join(home, '.hermes'));
    await fs.mkdir(path.join(home, '.claude'));
    expect(await defaultTargetDir(home)).toEqual({ dir: path.join(home, '.hermes', 'skills', 'productivity'), framework: 'hermes' });
  });

  it('detects Claude and Codex', async () => {
    await fs.mkdir(path.join(home, '.claude'));
    expect((await defaultTargetDir(home)).framework).toBe('claude');
    await fs.rm(path.join(home, '.claude'), { recursive: true });
    await fs.mkdir(path.join(home, '.codex'));
    expect(await defaultTargetDir(home)).toEqual({ dir: path.join(home, '.codex', 'skills'), framework: 'codex' });
  });

  it('falls back to the current working directory', async () => {
    expect(await defaultTargetDir(home)).toEqual({ dir: process.cwd(), framework: 'cwd' });
  });
});

describe('resolveChangeLogFile', () => {
  let dir: string;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-log-')); });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it('uses dashboard.log when the target is inside an instance', async () => {
    await fs.writeFile(path.join(dir, 'data.json'), '{}');
    const nested = path.join(dir, 'skills', 'nested');
    await fs.mkdir(nested, { recursive: true });
    expect(await resolveChangeLogFile(nested)).toEqual({ file: path.join(dir, 'dashboard.log'), inInstance: true });
    expect(await resolveChangeLogFile(dir)).toEqual({ file: path.join(dir, 'dashboard.log'), inInstance: true });
  });

  it('uses a sibling skill-update.log outside an instance', async () => {
    expect(await resolveChangeLogFile(dir)).toEqual({ file: path.join(dir, 'skill-update.log'), inInstance: false });
  });
});

for (const entry of ['dist', 'src'] as const) {
  describe(`install-skill / update-skill via ${entry}`, () => {
    let workspace: string;
    let target: string;
    let bundled: string;
    const installed = () => path.join(target, DEFAULT_SKILL_NAME, 'SKILL.md');

    beforeEach(async () => {
      workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-skill-'));
      target = path.join(workspace, 'preview');
      bundled = await fs.readFile(path.join(repoRoot, 'skills', 'milestr-dashboard', 'SKILL.md'), 'utf8');
    });

    afterEach(async () => {
      await fs.rm(workspace, { recursive: true, force: true });
    });

    const cli = (args: string[], cwd = workspace, env: NodeJS.ProcessEnv = {}) => run(entry, args, cwd, env);

    it('fresh install writes <target>/<default name>/SKILL.md, prints path + version, exits 0', async () => {
      const r = cli(['install-skill', '--target', target]);
      expect(r.status).toBe(0);
      expect(await fs.readFile(installed(), 'utf8')).toBe(bundled);
      expect(r.stdout).toContain(installed());
      expect(r.stdout).toMatch(/version 1\.\d+\.\d+/);
    });

    it('resolves the bundled skill (dist/skill when built)', async () => {
      if (entry === 'dist') {
        expect(await exists(path.join(repoRoot, 'dist', 'skill', 'SKILL.md'))).toBe(true);
      }
      const r = cli(['install-skill', '--target', target]);
      expect(r.status).toBe(0);
      const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string };
      expect(r.stdout).toContain(`version ${pkg.version}`);
    });

    it('refuses to overwrite an existing copy without --force', async () => {
      await fs.mkdir(path.dirname(installed()), { recursive: true });
      await fs.writeFile(installed(), 'local edits\n');
      const r = cli(['install-skill', '--target', target]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('already installed');
      expect(r.stderr).toContain('--force');
      expect(await fs.readFile(installed(), 'utf8')).toBe('local edits\n');
    });

    it('overwrites an existing copy with --force', async () => {
      await fs.mkdir(path.dirname(installed()), { recursive: true });
      await fs.writeFile(installed(), 'local edits\n');
      const r = cli(['install-skill', '--target', target, '--force']);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('overwritten');
      expect(await fs.readFile(installed(), 'utf8')).toBe(bundled);
    });

    it('installs under --skill-name', async () => {
      const r = cli(['install-skill', '--target', target, '--skill-name', 'milestr-cli']);
      expect(r.status).toBe(0);
      const p = path.join(target, 'milestr-cli', 'SKILL.md');
      expect(await fs.readFile(p, 'utf8')).toBe(bundled);
      expect(r.stdout).toContain(p);
      expect(r.stdout).toContain('Skill "milestr-cli"');
    });

    it('rejects a --skill-name with path separators or traversal', async () => {
      for (const bad of ['../evil', 'a/b', '..']) {
        const r = cli(['install-skill', '--target', target, '--skill-name', bad]);
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(/skill-name/);
      }
      expect(await exists(path.join(workspace, 'evil'))).toBe(false);
    });

    it('rejects --target pointing at a file and missing flag values', async () => {
      const file = path.join(workspace, 'afile');
      await fs.writeFile(file, 'x');
      let r = cli(['install-skill', '--target', file]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('not a directory');
      r = cli(['install-skill', '--target']);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('--target requires');
      r = cli(['install-skill', '--skill-name']);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('--skill-name requires');
    });

    it('expands ~ in --target', async () => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-home-'));
      try {
        const r = cli(['install-skill', '--target', '~/skills'], workspace, { HOME: home });
        expect(r.status).toBe(0);
        expect(await exists(path.join(home, 'skills', DEFAULT_SKILL_NAME, 'SKILL.md'))).toBe(true);
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    });

    it('update-skill installs when no copy exists', async () => {
      const r = cli(['update-skill', '--target', target]);
      expect(r.status).toBe(0);
      expect(await fs.readFile(installed(), 'utf8')).toBe(bundled);
      expect(r.stdout).toContain('none was present');
      expect(await exists(path.join(target, 'skill-update.log'))).toBe(false);
    });

    it('update-skill is a no-op when up to date (no CHANGE row)', async () => {
      expect(cli(['install-skill', '--target', target]).status).toBe(0);
      const before = await fs.stat(installed());
      const r = cli(['update-skill', '--target', target, '--force']);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('already up to date');
      expect(r.stdout).toContain(installed());
      expect((await fs.stat(installed())).mtimeMs).toBe(before.mtimeMs);
      expect(await exists(path.join(target, 'skill-update.log'))).toBe(false);
    });

    it('update-skill refuses a drifted copy without --force (non-interactive)', async () => {
      await fs.mkdir(path.dirname(installed()), { recursive: true });
      const old = bundled.replace(/^version: .*$/m, 'version: 1.1.1');
      await fs.writeFile(installed(), old);
      const r = cli(['update-skill', '--target', target]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('differs from the bundled skill');
      expect(r.stderr).toContain('installed 1.1.1');
      expect(r.stderr).toContain('--force');
      expect(await fs.readFile(installed(), 'utf8')).toBe(old);
      expect(await exists(path.join(target, 'skill-update.log'))).toBe(false);
    });

    it('update-skill --force overwrites a drifted copy and logs CHANGE to sibling skill-update.log', async () => {
      await fs.mkdir(path.dirname(installed()), { recursive: true });
      await fs.writeFile(installed(), bundled.replace(/^version: .*$/m, 'version: 1.1.1'));
      const r = cli(['update-skill', '--target', target, '--force']);
      expect(r.status).toBe(0);
      expect(await fs.readFile(installed(), 'utf8')).toBe(bundled);
      expect(r.stdout).toContain('Updated skill: ' + installed());
      const log = await readOrEmpty(path.join(target, 'skill-update.log'));
      expect(log).toMatch(/CHANGE: tester \| update-skill milestr-dashboard: 1\.1\.1 -> \d+\.\d+\.\d+ at /);
      expect(log).toContain('changed: SKILL.md');
    });

    it('update-skill logs CHANGE to dashboard.log when --target is inside a Milestr instance', async () => {
      const instance = path.join(workspace, 'instance');
      await fs.mkdir(instance);
      await fs.writeFile(path.join(instance, 'data.json'), JSON.stringify(createSampleData(), null, 2) + '\n');
      const t = path.join(instance, 'skills');
      const file = path.join(t, DEFAULT_SKILL_NAME, 'SKILL.md');
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'stale\n');
      const r = cli(['update-skill', '--target', t, '--force']);
      expect(r.status).toBe(0);
      const log = await readOrEmpty(path.join(instance, 'dashboard.log'));
      expect(log).toMatch(/CHANGE: tester \| update-skill milestr-dashboard: unknown -> /);
      expect(await exists(path.join(t, 'skill-update.log'))).toBe(false);
    });

    it('update-skill respects --skill-name', async () => {
      const file = path.join(target, 'milestr-cli', 'SKILL.md');
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'stale\n');
      const r = cli(['update-skill', '--target', target, '--skill-name', 'milestr-cli', '--force']);
      expect(r.status).toBe(0);
      expect(await fs.readFile(file, 'utf8')).toBe(bundled);
      expect(await readOrEmpty(path.join(target, 'skill-update.log'))).toContain('update-skill milestr-cli');
    });

    it('copies bundled references/ directories alongside SKILL.md and detects drift in them', async () => {
      const bundle = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-bundle-'));
      try {
        await fs.writeFile(path.join(bundle, 'SKILL.md'), '---\nversion: 9.9.9\n---\nbundle\n');
        await fs.mkdir(path.join(bundle, 'references', 'deep'), { recursive: true });
        await fs.writeFile(path.join(bundle, 'references', 'deep', 'a.md'), 'ref\n');
        const env = { MILESTR_SKILL_BUNDLE: bundle };
        let r = cli(['install-skill', '--target', target], workspace, env);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain('version 9.9.9 (2 files)');
        const ref = path.join(target, DEFAULT_SKILL_NAME, 'references', 'deep', 'a.md');
        expect(await fs.readFile(ref, 'utf8')).toBe('ref\n');

        await fs.writeFile(ref, 'edited\n');
        r = cli(['update-skill', '--target', target], workspace, env);
        expect(r.status).toBe(1);
        r = cli(['update-skill', '--target', target, '--force'], workspace, env);
        expect(r.status).toBe(0);
        expect(await fs.readFile(ref, 'utf8')).toBe('ref\n');
        expect(await readOrEmpty(path.join(target, 'skill-update.log'))).toContain('changed: references/deep/a.md');
      } finally {
        await fs.rm(bundle, { recursive: true, force: true });
      }
    });

    it('lists both commands in help', () => {
      const r = cli(['help']);
      expect(r.stdout).toContain('install-skill [--target <dir>] [--skill-name <name>] [--force]');
      expect(r.stdout).toContain('update-skill [--target <dir>] [--skill-name <name>] [--force]');
    });
  });
}
