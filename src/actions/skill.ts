import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import type { ActionContext, ParsedArgs } from '../types';
import { CliError, ConflictError } from '../errors';
import { log } from '../data/logger';
import { MILESTR_VERSION } from '../version';

/**
 * install-skill / update-skill (issue #22).
 *
 * Ships the SKILL.md bundled inside the npm package (dist/skill/) into an
 * agent's skill directory so the installed skill cannot drift from the CLI.
 */

export const DEFAULT_SKILL_NAME = 'milestr-dashboard';
const BUNDLED_DIRS = ['references', 'scripts', 'templates'] as const;
const SKILL_FILE = 'SKILL.md';

export interface BundledSkill {
  /** Directory holding the bundled SKILL.md (and optional references/ etc.). */
  dir: string;
  version: string;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** Extracts `version:` from the YAML frontmatter of a SKILL.md, or null. */
export function readSkillVersion(content: string): string | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match || match[1] === undefined) return null;
  for (const line of match[1].split(/\r?\n/)) {
    const m = /^version:\s*(.+?)\s*$/.exec(line);
    if (m && m[1] !== undefined) {
      return m[1].replace(/^['"]|['"]$/g, '');
    }
  }
  return null;
}

/**
 * Locates the bundled skill. Candidates, in order:
 *   1. MILESTR_SKILL_BUNDLE (override, mainly for tests)
 *   2. <package>/dist/skill   (compiled: __dirname is dist/actions)
 *   3. <repo>/SKILL.md        (running from source via tsx: __dirname is src/actions)
 */
export async function resolveBundledSkill(): Promise<BundledSkill> {
  const candidates: string[] = [];
  if (process.env.MILESTR_SKILL_BUNDLE) {
    candidates.push(path.resolve(process.env.MILESTR_SKILL_BUNDLE));
  }
  candidates.push(path.resolve(__dirname, '..', 'skill'));

  for (const dir of candidates) {
    if (await exists(path.join(dir, SKILL_FILE))) {
      const content = await fs.readFile(path.join(dir, SKILL_FILE), 'utf8');
      return { dir, version: readSkillVersion(content) ?? MILESTR_VERSION };
    }
  }

  const repoRoot = path.resolve(__dirname, '..', '..');
  if (await exists(path.join(repoRoot, SKILL_FILE))) {
    const content = await fs.readFile(path.join(repoRoot, SKILL_FILE), 'utf8');
    return { dir: repoRoot, version: readSkillVersion(content) ?? MILESTR_VERSION };
  }

  throw new CliError('Bundled skill not found. Reinstall milestr (npm install -g milestr@latest) or run npm run build from source.');
}

/** Relative paths of every file in the bundled skill (SKILL.md + bundled dirs). */
async function listBundleFiles(bundleDir: string, fromSourceRoot: boolean): Promise<string[]> {
  const files: string[] = [SKILL_FILE];
  for (const dir of BUNDLED_DIRS) {
    const abs = path.join(bundleDir, dir);
    if (!(await isDirectory(abs))) continue;
    // When falling back to the repo root, scripts/ is engine tooling, not skill
    // content, unless explicitly marked with a .skill-bundle file.
    if (fromSourceRoot && dir === 'scripts' && !(await exists(path.join(abs, '.skill-bundle')))) continue;
    await walk(abs, dir, files);
  }
  return files.sort();
}

async function walk(abs: string, rel: string, out: string[]): Promise<void> {
  for (const entry of await fs.readdir(abs, { withFileTypes: true })) {
    const childAbs = path.join(abs, entry.name);
    const childRel = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) {
      await walk(childAbs, childRel, out);
    } else if (entry.isFile()) {
      out.push(childRel);
    }
  }
}

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Default --target when none is given. Detects the agent framework from
 * well-known skill directories in the home folder; falls back to the current
 * working directory.
 */
export async function defaultTargetDir(home: string = os.homedir()): Promise<{ dir: string; framework: string }> {
  const candidates: Array<{ framework: string; probe: string; dir: string }> = [
    { framework: 'hermes', probe: path.join(home, '.hermes'), dir: path.join(home, '.hermes', 'skills', 'productivity') },
    { framework: 'claude', probe: path.join(home, '.claude'), dir: path.join(home, '.claude', 'skills') },
    { framework: 'codex', probe: path.join(home, '.codex'), dir: path.join(home, '.codex', 'skills') }
  ];
  for (const c of candidates) {
    if (await isDirectory(c.probe)) {
      return { dir: c.dir, framework: c.framework };
    }
  }
  return { dir: process.cwd(), framework: 'cwd' };
}

interface SkillTarget {
  targetDir: string;
  skillName: string;
  skillDir: string;
  skillFile: string;
  defaultedTarget: string | null;
}

async function resolveTarget(args: ParsedArgs): Promise<SkillTarget> {
  let defaultedTarget: string | null = null;
  let targetDir: string;
  if (args.target !== undefined && typeof args.target !== 'string') {
    throw new CliError('--target requires a directory path');
  }
  if (typeof args.target === 'string' && args.target) {
    targetDir = path.resolve(expandHome(args.target));
  } else {
    const d = await defaultTargetDir();
    targetDir = d.dir;
    defaultedTarget = d.framework;
  }

  if (args['skill-name'] !== undefined && typeof args['skill-name'] !== 'string') {
    throw new CliError('--skill-name requires a name');
  }
  const skillName = typeof args['skill-name'] === 'string' && args['skill-name']
    ? args['skill-name']
    : DEFAULT_SKILL_NAME;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(skillName) || skillName.includes('..')) {
    throw new CliError(`Invalid --skill-name "${skillName}". Use letters, digits, dots, dashes, or underscores (no path separators).`);
  }

  if ((await exists(targetDir)) && !(await isDirectory(targetDir))) {
    throw new CliError(`--target is not a directory: ${targetDir}`);
  }

  const skillDir = path.join(targetDir, skillName);
  return { targetDir, skillName, skillDir, skillFile: path.join(skillDir, SKILL_FILE), defaultedTarget };
}

async function loadBundle(): Promise<{ bundle: BundledSkill; files: string[] }> {
  const bundle = await resolveBundledSkill();
  const fromSourceRoot = path.basename(bundle.dir) !== 'skill';
  const files = await listBundleFiles(bundle.dir, fromSourceRoot);
  return { bundle, files };
}

/** Returns the list of bundled-relative files that differ between bundle and install. */
async function diffInstall(bundleDir: string, files: string[], skillDir: string): Promise<string[]> {
  const changed: string[] = [];
  for (const rel of files) {
    const src = await fs.readFile(path.join(bundleDir, rel));
    let dst: Buffer | null = null;
    try {
      dst = await fs.readFile(path.join(skillDir, rel));
    } catch {
      dst = null;
    }
    if (dst === null || !src.equals(dst)) changed.push(rel);
  }
  return changed;
}

async function writeBundle(bundleDir: string, files: string[], skillDir: string): Promise<void> {
  for (const rel of files) {
    const dest = path.join(skillDir, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(path.join(bundleDir, rel), dest);
  }
}

function printSummary(verb: string, target: SkillTarget, version: string, files: string[]): void {
  log(`${verb}: ${target.skillFile}`);
  log(`Skill "${target.skillName}" version ${version} (${files.length} file${files.length === 1 ? '' : 's'})`);
  if (target.defaultedTarget) {
    log(`No --target given; used default for ${target.defaultedTarget}: ${target.targetDir}`);
  }
}

async function appendLogLine(file: string, message: string): Promise<void> {
  await fs.appendFile(file, `${new Date().toISOString()} ${message}\n`, 'utf8');
}

/**
 * Decides where an update-skill CHANGE row goes: the instance's dashboard.log
 * when --target is inside a Milestr instance (a directory holding data.json,
 * found by walking up from the target), otherwise a sibling skill-update.log
 * in the target directory.
 */
export async function resolveChangeLogFile(targetDir: string): Promise<{ file: string; inInstance: boolean }> {
  let dir = targetDir;
  for (;;) {
    if (await exists(path.join(dir, 'data.json'))) {
      return { file: path.join(dir, 'dashboard.log'), inInstance: true };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { file: path.join(targetDir, 'skill-update.log'), inInstance: false };
}

async function confirmOverwrite(skillFile: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`Installed skill at ${skillFile} differs from the bundled skill. Overwrite? [y/N] `)).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

export async function actionInstallSkill(_ctx: ActionContext, args: ParsedArgs): Promise<void> {
  const target = await resolveTarget(args);
  const { bundle, files } = await loadBundle();
  const force = args.force === true;

  const existedBefore = await exists(target.skillFile);
  if (existedBefore) {
    if (!force) {
      throw new ConflictError(
        `Skill already installed at ${target.skillFile}. ` +
        `Run update-skill to refresh it, or re-run install-skill with --force to overwrite.`
      );
    }
  }

  await writeBundle(bundle.dir, files, target.skillDir);
  printSummary(existedBefore ? 'Installed skill (overwritten)' : 'Installed skill', target, bundle.version, files);
}

export async function actionUpdateSkill(ctx: ActionContext, args: ParsedArgs): Promise<void> {
  const target = await resolveTarget(args);
  const { bundle, files } = await loadBundle();
  const force = args.force === true;

  if (!(await exists(target.skillFile))) {
    // Nothing installed yet: behave like a fresh install (no CHANGE row).
    await writeBundle(bundle.dir, files, target.skillDir);
    printSummary('Installed skill (none was present)', target, bundle.version, files);
    return;
  }

  const previous = await fs.readFile(target.skillFile, 'utf8');
  const previousVersion = readSkillVersion(previous) ?? 'unknown';
  const changed = await diffInstall(bundle.dir, files, target.skillDir);

  if (changed.length === 0) {
    printSummary('Skill already up to date', target, bundle.version, files);
    return;
  }

  if (!force) {
    const confirmed = await confirmOverwrite(target.skillFile);
    if (!confirmed) {
      throw new ConflictError(
        `Installed skill at ${target.skillFile} differs from the bundled skill ` +
        `(installed ${previousVersion}, bundled ${bundle.version}; changed: ${changed.join(', ')}). ` +
        (process.stdin.isTTY ? 'Update cancelled.' : 'Re-run with --force to overwrite.')
      );
    }
  }

  await writeBundle(bundle.dir, files, target.skillDir);

  const logTarget = await resolveChangeLogFile(target.targetDir);
  await fs.mkdir(path.dirname(logTarget.file), { recursive: true });
  await appendLogLine(
    logTarget.file,
    `CHANGE: ${ctx.agent} | update-skill ${target.skillName}: ${previousVersion} -> ${bundle.version} at ${target.skillFile} (changed: ${changed.join(', ')})`
  );

  printSummary('Updated skill', target, bundle.version, files);
  log(`Previous version: ${previousVersion}; logged to ${logTarget.file}`);
}
