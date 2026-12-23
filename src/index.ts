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
    await handler({ agent, paths }, args);
    return 0;
  } finally {
    await lock.release();
  }
}

async function main(): Promise<void> {
  try {
    const exitCode = await run(process.argv.slice(2));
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
