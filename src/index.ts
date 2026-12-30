#!/usr/bin/env node

import path from 'node:path';

import { ACTIONS } from './actions/handlers';
import { resolvePaths } from './data/config';
import { FileLock } from './data/lock';
import { logCalled } from './data/logger';
import { CliError, DashboardError } from './errors';
import type { ParsedArgs } from './types';

export function parseArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = { _: [] };
  let i = 0;

  while (i < argv.length) {
    const arg = argv[i];
    if (!arg) {
      i += 1;
      continue;
    }
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        args[key] = next;
        i += 2;
      } else {
        args[key] = true;
        i += 1;
      }
      continue;
    }

    if (arg.startsWith('-')) {
      const key = arg.slice(1);
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        args[key] = next;
        i += 2;
      } else {
        args[key] = true;
        i += 1;
      }
      continue;
    }

    args._.push(arg);
    i += 1;
  }

  return args;
}

function printHelp(): void {
  console.log([
    '',
    'Milestr Dashboard Manager (TypeScript)',
    '',
    'Usage: npm run dev -- --agent <name> <action> [options]',
    '',
    'REQUIRED: --agent <name>   Track who is executing the command',
    '                         (e.g., --agent planner, --agent builder, --agent operator)',
    '',
    'Global options:',
    '  --data <dir>                Read/write data.json in <dir> instead of CWD',
    '  --json                      Emit machine-readable JSON (view, list, list-kpis, metrics)',
    '',
    'Task Actions:',
        '  create --id <id> --title <title> [--type task|initiative|milestone|goal] [--parent <id>] [--due YYYY-MM-DD] [--icon emoji] [--subtitle <s>]',
        '  status <id> <status> [note]           Status: not_started, analyzing, ongoing, done, blocked',
        '  progress <id> <0-100>                  Set progress percentage',
        '  title <id> <new title>                 Rename task',
        '  due <id> <YYYY-MM-DD>                  Set due date',
        '  update <id> --field <name> [--value <v>]   Generic field setter (allowlist: title, subtitle, icon, dueDate for tasks; title, unit, source, icon for kpis). Reports current value if --value omitted.',
        '  log <id> "<message>"                   Append a free-text entry to the task activity log',
    '  delete <id>                            Delete task (no children allowed)',
    '  recalc <id>                            Recalculate parent progress from children',
    '  view <id>                              Show task details',
    '  list [--type type] [--status status]   List tasks with filters',
    '',
    'KPI Actions:',
    '  create-kpi --id <id> --title <title> [--value <val>] [--unit <unit>] [--trend up|down|neutral] [--source <src>] [--icon emoji]',
    '  update-kpi --id <id> [--value <val>] [--unit <unit>] [--trend up|down|neutral] [--source <src>]',
    '  list-kpis                              List all KPIs',
    '',
    'Dashboard Actions:',
    '  mcp [--allow-publish | --remote --server <url>]  Start local MCP or stdio bridge to hosted MCP',
    '  init [--id <id>] [--title <title>] [--icon <emoji>] [--minimal|--seed <path>] [--force]  Bootstrap a new data.json',
    '  init --data-file <path> [--seed <path>] [--force]                                Bootstrap at a specific path',
    '  backup                                 Create backup',
    '  restore <timestamp>                    Restore from backup',
    '  backups                                List available backups',
    '  metrics                                Show dashboard statistics',
    '  export                                 Export HTML dashboard (KPIs/Timeline/Kanban/List views)',
    '  publish [--project <name>]            Publish the static dashboard to Cloudflare Pages',
  '                                         --project <name>: change the Cloudflare Pages project name (updates .milestr-cloudflare.json, creates the project if missing, warns if URL will change)',
    '',
    'Cloud Actions:',
    '  login --server <url> [--no-browser|--token-stdin]  Sign in via browser OAuth (PKCE) or stdin token',
    '  whoami | logout                        Show or revoke the current cloud credential',
    '  cloud import [--dry-run]               Import the local dashboard into the cloud',
    '  cloud pull | checkout <id> | detach    Refresh, check out, or detach a linked dashboard',
    '',
    'Skill Actions:',
    '  install-skill [--target <dir>] [--skill-name <name>] [--force]',
    '                                         Install the bundled agent skill into <dir>/<name>/SKILL.md',
    '                                         (default name: milestr-dashboard; refuses to overwrite unless --force)',
    '  update-skill [--target <dir>] [--skill-name <name>] [--force]',
    '                                         Refresh an installed skill from the bundled copy; logs a CHANGE row',
    '                                         (refuses to overwrite a drifted copy unless --force)',
    '',
    'Examples:',
    '  npm run dev -- --agent planner status I1.2 ongoing "Working on it"',
    '  npm run dev -- --agent builder create --id I1.4 --title "New Feature" --type initiative --parent M1',
    '  npm run dev -- --agent operator create-kpi --id kpi-signups --title "Weekly Sign-ups" --value 0 --unit users --source "Product analytics" --icon "people"',
    '  npm run dev -- --agent operator update-kpi --id kpi-signups --value 12 --trend up',
    '  npm run dev -- --agent operator list-kpis',
    ''
  ].join('\n'));
}

export async function run(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const [action, ...rest] = args._;
  const agent = typeof args.agent === 'string'
    ? args.agent
    : (process.env.MILESTR_AGENT ?? 'unknown');
  // Resolve data directory. Priority: --data flag > MILESTR_DATA env > CWD.
  // Per-command --data is preferred for multi-instance users so each invocation
  // can target a different data.json without env-var juggling.
  const dataDir = typeof args.data === 'string' && args.data
    ? path.resolve(args.data)
    : process.env.MILESTR_DATA
      ? path.resolve(process.env.MILESTR_DATA)
      : null;
  if (dataDir) {
    try {
      process.chdir(dataDir);
    } catch (error) {
      throw new CliError(
        `Could not chdir to data directory "${dataDir}" (from ${typeof args.data === 'string' ? '--data flag' : 'MILESTR_DATA env'}): ${(error as Error).message}`
      );
    }
  }

  const paths = resolvePaths();

  if (action === 'mcp') {
    for (const key of Object.keys(args)) {
      if (!['_', 'agent', 'data', 'allow-publish', 'remote', 'server'].includes(key)) {
        throw new CliError('Unknown mcp option: --' + key);
      }
    }
    if (rest.length) throw new CliError('Unexpected mcp argument: ' + rest.join(' '));
    if (args['allow-publish'] !== undefined && args['allow-publish'] !== true) {
      throw new CliError('--allow-publish does not take a value');
    }
    if (args.remote !== undefined && args.remote !== true) {
      throw new CliError('--remote does not take a value');
    }
    if (args.server !== undefined && typeof args.server !== 'string') {
      throw new CliError('--server requires a URL');
    }
    if (args.remote === true) {
      if (args['allow-publish'] === true) {
        throw new CliError('--allow-publish cannot be used with --remote');
      }
      const bridge = require('./mcp/remote-bridge') as typeof import('./mcp/remote-bridge');
      await bridge.startRemoteStdio(paths, typeof args.server === 'string' ? args.server : undefined);
      return 0;
    }
    if (args.server !== undefined) {
      throw new CliError('--server can only be used with --remote');
    }
    if (args.agent !== undefined && typeof args.agent !== 'string') {
      throw new CliError('--agent requires a name');
    }
    const label = typeof args.agent === 'string' ? args.agent : (process.env.MILESTR_AGENT || 'mcp');
    // Load the MCP SDK only when this command is used.
    const mcp = require('./mcp/local') as typeof import('./mcp/local');
    await mcp.startStdio(paths, label, args['allow-publish'] === true);
    return 0;
  }

  if (action === 'login' || action === 'logout' || action === 'whoami' || action === 'cloud') {
    const cloud = require('./cloud-cli') as typeof import('./cloud-cli');
    args._ = rest;
    await cloud.runCloudCommand(paths, action, args);
    return 0;
  }

  if (!args.agent && !process.env.MILESTR_AGENT && action !== 'help' && action !== undefined) {
    throw new CliError('--agent is required (e.g., --agent planner, --agent builder, --agent operator). Set MILESTR_AGENT env var to set a default.');
  }

  await logCalled(paths, agent, action, args);

  if (!action || action === 'help') {
    printHelp();
    return 0;
  }

  const handler = ACTIONS[action];
  if (!handler) {
    throw new CliError('Unknown action: ' + action);
  }

  args._ = rest;
  const lock = new FileLock(paths.lockFile);

  try {
    await lock.acquire();
    const fs = require('node:fs') as typeof import('node:fs');
    if (fs.existsSync(path.join(paths.dashboardDir, '.milestr-cloud.json')) &&
        action !== 'install-skill' && action !== 'update-skill') {
      const linked = require('./cloud/linked-cli') as typeof import('./cloud/linked-cli');
      await linked.runLinkedAction(paths, action, args);
      return 0;
    }
    await handler({ agent, paths }, args);
    return 0;
  } finally {
    await lock.release();
  }
}

async function main(): Promise<void> {
  try {
    const exitCode = await run(process.argv.slice(2));
    if (parseArgs(process.argv.slice(2))._[0] === 'mcp') {
      process.exitCode = exitCode;
      return;
    }
    process.exit(exitCode);
  } catch (error) {
    const message = error instanceof DashboardError ? error.message : (error as Error).message;
    console.error('[dashboard] ERROR: ' + message);
    process.exit(1);
  }
}

if (require.main === module) {
  void main();
}
