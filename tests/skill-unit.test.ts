import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SKILL_NAME,
  actionInstallSkill,
  actionUpdateSkill,
  resolveBundledSkill
} from '../src/actions/skill';
import { ACTIONS } from '../src/actions/handlers';
import { resolvePaths } from '../src/data/config';
import { ConflictError } from '../src/errors';
import type { ActionContext, ParsedArgs } from '../src/types';

let workspace: string;
let target: string;
let logs: string[];
const savedBundle = process.env.MILESTR_SKILL_BUNDLE;
const savedTTY = process.stdin.isTTY;

function ctx(): ActionContext {
  return { agent: 'unit', paths: resolvePaths(workspace) };
}
function args(extra: Record<string, string | boolean> = {}): ParsedArgs {
  return { _: [], target, ...extra };
}
const installed = (name = DEFAULT_SKILL_NAME) => path.join(target, name, 'SKILL.md');
async function exists(p: string): Promise<boolean> {
  try { await fs.access(p); return true; } catch { return false; }
}
async function readOrEmpty(p: string): Promise<string> {
  try { return await fs.readFile(p, 'utf8'); } catch { return ''; }
}

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-skill-unit-'));
  target = path.join(workspace, 'preview');
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedBundle === undefined) delete process.env.MILESTR_SKILL_BUNDLE;
  else process.env.MILESTR_SKILL_BUNDLE = savedBundle;
  Object.defineProperty(process.stdin, 'isTTY', { value: savedTTY, configurable: true });
  await fs.rm(workspace, { recursive: true, force: true });
});

describe('skill actions (in-process)', () => {
  it('registers both actions', () => {
    expect(ACTIONS['install-skill']).toBe(actionInstallSkill);
    expect(ACTIONS['update-skill']).toBe(actionUpdateSkill);
  });

  it('installs fresh and prints path and version', async () => {
    await actionInstallSkill(ctx(), args());
    expect(await exists(installed())).toBe(true);
    const out = logs.join('\n');
    expect(out).toContain('Installed skill: ' + installed());
    expect(out).toMatch(/version \d+\.\d+\.\d+/);
  });

  it('refuses to overwrite without --force and overwrites with it', async () => {
    await fs.mkdir(path.dirname(installed()), { recursive: true });
    await fs.writeFile(installed(), 'mine');
    await expect(actionInstallSkill(ctx(), args())).rejects.toBeInstanceOf(ConflictError);
    expect(await fs.readFile(installed(), 'utf8')).toBe('mine');
    await actionInstallSkill(ctx(), args({ force: true }));
    expect(logs.join('\n')).toContain('overwritten');
    expect(await fs.readFile(installed(), 'utf8')).not.toBe('mine');
  });

  it('rejects invalid flag values and targets', async () => {
    await expect(actionInstallSkill(ctx(), { _: [], target: true })).rejects.toThrow('--target requires');
    await expect(actionInstallSkill(ctx(), { _: [], target, 'skill-name': true })).rejects.toThrow('--skill-name requires');
    await expect(actionInstallSkill(ctx(), args({ 'skill-name': '../x' }))).rejects.toThrow('Invalid --skill-name');
    const file = path.join(workspace, 'f');
    await fs.writeFile(file, 'x');
    await expect(actionInstallSkill(ctx(), { _: [], target: file })).rejects.toThrow('not a directory');
  });

  it('uses a framework default target when --target is omitted', async () => {
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(target);
    try {
      await actionInstallSkill(ctx(), { _: [] });
    } finally {
      cwdSpy.mockRestore();
    }
    // On this machine no ~/.hermes, ~/.claude or ~/.codex is assumed only if absent;
    // whichever default was chosen, the summary reports it.
    expect(logs.join('\n')).toContain('No --target given; used default for');
  });

  it('update-skill installs when missing, no-ops when current', async () => {
    await actionUpdateSkill(ctx(), args());
    expect(logs.join('\n')).toContain('none was present');
    logs = [];
    await actionUpdateSkill(ctx(), args());
    expect(logs.join('\n')).toContain('already up to date');
  });

  it('update-skill refuses drift without --force when not a TTY, then updates with --force', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    await fs.mkdir(path.dirname(installed()), { recursive: true });
    await fs.writeFile(installed(), '---\nversion: 1.0.0\n---\nold\n');
    await expect(actionUpdateSkill(ctx(), args())).rejects.toThrow('Re-run with --force');
    await actionUpdateSkill(ctx(), args({ force: true }));
    const out = logs.join('\n');
    expect(out).toContain('Updated skill');
    expect(out).toContain('Previous version: 1.0.0');
    expect(await readOrEmpty(path.join(target, 'skill-update.log'))).toContain('CHANGE: unit | update-skill milestr-dashboard: 1.0.0 ->');
  });

  it('update-skill prompts on a TTY and honours yes / no answers', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    await fs.mkdir(path.dirname(installed()), { recursive: true });
    await fs.writeFile(installed(), 'stale');

    const readline = await import('node:readline/promises');
    const answers = ['n', 'yes'];
    vi.spyOn(readline.default, 'createInterface').mockImplementation(() => ({
      question: async () => answers.shift() ?? '',
      close: () => undefined
    }) as unknown as ReturnType<typeof readline.default.createInterface>);

    await expect(actionUpdateSkill(ctx(), args())).rejects.toThrow('Update cancelled');
    expect(await fs.readFile(installed(), 'utf8')).toBe('stale');
    await actionUpdateSkill(ctx(), args());
    expect(await fs.readFile(installed(), 'utf8')).not.toBe('stale');
    expect(logs.join('\n')).toContain('Updated skill');
  });

  it('falls back to the package version when the bundled skill has no version', async () => {
    const bundle = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-bundle-'));
    try {
      await fs.writeFile(path.join(bundle, 'SKILL.md'), '# no frontmatter\n');
      await fs.mkdir(path.join(bundle, 'templates'));
      await fs.writeFile(path.join(bundle, 'templates', 't.md'), 'tpl');
      process.env.MILESTR_SKILL_BUNDLE = bundle;
      const b = await resolveBundledSkill();
      const pkg = JSON.parse(await fs.readFile(path.resolve(__dirname, '..', 'package.json'), 'utf8')) as { version: string };
      expect(b.version).toBe(pkg.version);
      await actionInstallSkill(ctx(), args());
      expect(await exists(path.join(target, DEFAULT_SKILL_NAME, 'templates', 't.md'))).toBe(true);
    } finally {
      await fs.rm(bundle, { recursive: true, force: true });
    }
  });
});
