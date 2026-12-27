import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import readline from 'node:readline/promises';
import type { CloudflarePublishConfig, DashboardData, DataPaths } from '../types';
import { CliError } from '../errors';
import { wranglerCacheEnv } from './wranglerCache';

interface WranglerResult {
  code: number;
  stdout: string;
  stderr: string;
}

import { AsyncLocalStorage } from 'node:async_hooks';

const publishContext = new AsyncLocalStorage<{ nonInteractive: boolean }>();
function nonInteractive(): boolean {
  return publishContext.getStore()?.nonInteractive === true;
}

function runWrangler(args: string[], cwd: string, inherit = false, extraEnv?: NodeJS.ProcessEnv): WranglerResult {
  const quiet = nonInteractive();
  const result = spawnSync('npx', quiet ? ['--no-install', 'wrangler', ...args] : ['wrangler', ...args], {
    cwd,
    env: {
      ...process.env,
      ...wranglerCacheEnv(cwd),
      ...extraEnv,
      ...(quiet ? { CI: 'true', WRANGLER_SEND_METRICS: 'false' } : {})
    },
    encoding: 'utf8',
    stdio: quiet ? ['ignore', 'pipe', 'pipe'] : inherit ? 'inherit' : 'pipe'
  });

  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? ''
  };
}

async function loadConfig(paths: DataPaths): Promise<CloudflarePublishConfig | null> {
  try {
    const raw = await fs.readFile(paths.cloudflareConfigFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CloudflarePublishConfig>;
    if (typeof parsed.projectName === 'string' && parsed.projectName.trim()) {
      return { projectName: parsed.projectName.trim() };
    }
  } catch {
    return null;
  }

  return null;
}

async function saveConfig(paths: DataPaths, config: CloudflarePublishConfig): Promise<void> {
  await fs.writeFile(paths.cloudflareConfigFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

function slugifyProjectName(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 58);
}

function projectTitle(data: DashboardData): string {
  return data.tasks.ROOT?.title ?? data.root.title;
}

function isValidProjectName(projectName: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?$/.test(projectName);
}

async function promptProjectName(defaultName: string): Promise<string> {
  if (nonInteractive()) {
    throw new CliError('Cloudflare Pages project is not configured. Run milestr publish from a terminal first.');
  }
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  try {
    const answer = (await rl.question(`Cloudflare Pages project name [${defaultName}]: `)).trim();
    return answer || defaultName;
  } finally {
    rl.close();
  }
}

function extractProjectNames(stdout: string): string[] {
  try {
    const parsed = JSON.parse(stdout) as Array<{ name?: unknown; ['Project Name']?: unknown }>;
    return parsed
      .map((entry) => {
        if (typeof entry.name === 'string') {
          return entry.name;
        }
        if (typeof entry['Project Name'] === 'string') {
          return entry['Project Name'];
        }
        return null;
      })
      .filter((entry): entry is string => entry !== null);
  } catch {
    return [];
  }
}

async function ensureLoggedIn(paths: DataPaths): Promise<void> {
  const whoami = runWrangler(['whoami'], paths.dashboardDir);
  if (whoami.code === 0) {
    return;
  }

  if (nonInteractive()) {
    throw new CliError('Cloudflare login required. Run wrangler login from a terminal first.');
  }
  console.log('[dashboard] Cloudflare login required. Opening wrangler login...');
  const login = runWrangler(['login'], paths.dashboardDir, true);
  if (login.code !== 0) {
    throw new CliError('wrangler login failed');
  }
}

async function resolveProjectName(paths: DataPaths, data: DashboardData, override?: string): Promise<string> {
  const existing = await loadConfig(paths);

  if (override) {
    if (!isValidProjectName(override)) {
      throw new CliError(`Invalid --project name "${override}": must match [a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?`);
    }

    const projects = runWrangler(['pages', 'project', 'list', '--json'], paths.dashboardDir);
    if (projects.code !== 0) {
      throw new CliError(projects.stderr.trim() || 'Failed to list Cloudflare Pages projects');
    }
    const projectNames = new Set(extractProjectNames(projects.stdout));

    if (!projectNames.has(override)) {
      const create = runWrangler(['pages', 'project', 'create', override, '--production-branch=main'], paths.dashboardDir);
      if (create.code !== 0) {
        throw new CliError(create.stderr.trim() || create.stdout.trim() || `Failed to create Cloudflare Pages project "${override}"`);
      }
    }

    if (existing && existing.projectName !== override) {
      console.log(`[dashboard] WARNING: project name changed from "${existing.projectName}" to "${override}". URL will change.`);
    }

    await saveConfig(paths, { projectName: override });
    return override;
  }

  if (existing) {
    return existing.projectName;
  }

  const derived = slugifyProjectName(projectTitle(data));
  let candidate = derived || 'milestr-dashboard';

  if (!isValidProjectName(candidate)) {
    candidate = await promptProjectName('milestr-dashboard');
  }

  const projects = runWrangler(['pages', 'project', 'list', '--json'], paths.dashboardDir);
  if (projects.code !== 0) {
    throw new CliError(projects.stderr.trim() || 'Failed to list Cloudflare Pages projects');
  }

  const projectNames = new Set(extractProjectNames(projects.stdout));
  if (!projectNames.has(candidate)) {
    const create = runWrangler(['pages', 'project', 'create', candidate, '--production-branch=main'], paths.dashboardDir);
    if (create.code !== 0) {
      const prompted = await promptProjectName(candidate);
      if (!isValidProjectName(prompted)) {
        throw new CliError('Invalid Cloudflare Pages project name');
      }
      const createWithPrompt = runWrangler(['pages', 'project', 'create', prompted, '--production-branch=main'], paths.dashboardDir);
      if (createWithPrompt.code !== 0) {
        throw new CliError(createWithPrompt.stderr.trim() || createWithPrompt.stdout.trim() || 'Failed to create Cloudflare Pages project');
      }
      candidate = prompted;
    }
  }

  await saveConfig(paths, { projectName: candidate });
  return candidate;
}

function collectUrls(value: unknown, found: string[]): void {
  if (typeof value === 'string') {
    const matches = value.match(/https?:\/\/[^\s"'<>]+/g);
    if (matches) {
      found.push(...matches);
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      collectUrls(entry, found);
    }
    return;
  }

  if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) {
      collectUrls(entry, found);
    }
  }
}

async function parsePagesDeployUrl(outputFilePath: string, stdout: string, stderr: string): Promise<string> {
  const raw = await fs.readFile(outputFilePath, 'utf8');
  const entries = raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string });

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== 'pages-deploy') {
      continue;
    }

    const urls: string[] = [];
    collectUrls(entry, urls);
    const preferred = urls.find((url) => url.includes('.pages.dev')) ?? urls[0];
    if (preferred) {
      return preferred;
    }
  }

  const combined = `${stdout}\n${stderr}`;
  const fallback = combined.match(/https?:\/\/[^\s"'<>]+/g)?.find((url) => url.includes('.pages.dev'));
  if (fallback) {
    return fallback;
  }

  throw new CliError('Cloudflare deploy succeeded but no deployment URL was found');
}

async function isPreviewDeployment(outputFilePath: string): Promise<boolean> {
  const raw = await fs.readFile(outputFilePath, 'utf8');
  let preview = false;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as { type?: string; environment?: string } | null;
    if (entry?.type === 'pages-deploy-detailed') {
      preview = entry.environment === 'preview';
    }
  }
  return preview;
}

function reportedPagesUrl(deployedUrl: string, expectedProject: string, preview: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(deployedUrl);
  } catch {
    return deployedUrl;
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname.endsWith('.pages.dev')) {
    return deployedUrl;
  }

  // Production and preview deployments use <deployment>.<project>.pages.dev.
  // The deployment prefix is normal and does not mean the project name was taken.
  const labels = hostname.slice(0, -'.pages.dev'.length).split('.');
  if (labels.length < 1 || labels.length > 2 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
    return deployedUrl;
  }

  const actualProject = labels[labels.length - 1]!;
  const expected = expectedProject.toLowerCase();
  const stableUrl = `https://${actualProject}.pages.dev`;

  // Cloudflare adds a hyphenated suffix to the project subdomain when the
  // requested pages.dev name is already used by another account.
  if (actualProject !== expected && actualProject.startsWith(`${expected}-`)) {
    console.log(`[dashboard] WARNING: requested project name "${expectedProject}" was not available`);
    console.log(`[dashboard]          on Cloudflare Pages; deploying to "${stableUrl}".`);
    console.log('[dashboard]          To use the unprefixed name, change the project with `milestr publish --project <unique-name>` or pick a different pin in .milestr-cloudflare.json.');
  }

  // A preview deployment does not update the production URL.
  if (preview) {
    return deployedUrl;
  }
  return stableUrl;
}

export interface PublishOptions {
  /** Override the Cloudflare Pages project name (persists in the pin file). */
  project?: string;
  nonInteractive?: boolean;
}

export async function publishDashboard(
  paths: DataPaths,
  data: DashboardData,
  options: PublishOptions = {}
): Promise<string> {
  if (options.nonInteractive) {
    return publishContext.run({ nonInteractive: true }, async () => {
      const config = await loadConfig(paths);
      if (!config) {
        throw new CliError('Cloudflare Pages project is not configured. Run milestr publish from a terminal first.');
      }
      return publishDashboardInner(paths, data, options);
    });
  }
  return publishDashboardInner(paths, data, options);
}

async function publishDashboardInner(paths: DataPaths, data: DashboardData, options: PublishOptions): Promise<string> {
  await ensureLoggedIn(paths);
  const projectName = await resolveProjectName(paths, data, options.project);

  const outputFilePath = path.join(os.tmpdir(), `milestr-wrangler-${Date.now()}.jsonl`);
  const deploy = runWrangler(
    ['pages', 'deploy', paths.siteDir, `--project-name=${projectName}`],
    paths.dashboardDir,
    false,
    { WRANGLER_OUTPUT_FILE_PATH: outputFilePath }
  );

  if (deploy.code !== 0) {
    throw new CliError(deploy.stderr.trim() || deploy.stdout.trim() || 'Cloudflare Pages deploy failed');
  }

  try {
    const deployedUrl = await parsePagesDeployUrl(outputFilePath, deploy.stdout, deploy.stderr);
    const preview = await isPreviewDeployment(outputFilePath);
    return reportedPagesUrl(deployedUrl, projectName, preview);
  } finally {
    await fs.rm(outputFilePath, { force: true });
  }
}
