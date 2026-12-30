# Milestr — Project and Milestone Tracking CLI for AI Coding Agents

> Milestr is an open-source, local-first CLI that lets AI coding agents and other AI agents track goals, milestones, initiatives, tasks, and KPIs. Use it with Claude Code, Cursor, Codex, Grok Bot, or any agent that can run shell commands, and share progress through an auto-generated HTML dashboard.

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)
![TypeScript](https://img.shields.io/badge/typescript-5.0-blue)

**[Explore the interactive demo](demo/README.md)** — see goals, milestones, tasks, and KPIs in the Milestr dashboard using sample data, without installing Milestr. The demo is currently available locally; a public hosted link has not been added yet.

[![Milestr demo dashboard showing sample project milestones and tasks in the Kanban view](demo/preview.png)](demo/README.md)

---

## What is Milestr?

Milestr is a project management and progress tracking tool for AI agent workflows. Agents and humans update a local `data.json` file through the `milestr` command, and Milestr generates a `dashboard.html` file that people can open in a browser. The dashboard can also be published to Cloudflare Pages.

It gives agents a structured way to:
- **Track progress** across goals, milestones, initiatives, and tasks, with child progress rolling up to parent items
- **Log activity** with timestamps and agent attribution, so work remains reviewable across sessions and between agents
- **Visualize** project status in KPIs, Timeline, Tree, Kanban, and List views
- **Track KPIs** with values, trends, and data sources
- **Share the dashboard** by publishing it to Cloudflare Pages
- **Recover earlier state** with automatic backups and restore

To teach an agent how to use Milestr, install the bundled agent skill with `milestr install-skill` and refresh it after upgrading with `milestr update-skill`. Agents that do not load skills can run the same CLI commands directly.

---

## Installation

Milestr is distributed on npm. The fastest path for an agent or human is the global install:

```bash
npm install -g milestr
```

After install, verify the binary is on PATH:

```bash
which milestr          # → /usr/local/bin/milestr (or your npm global prefix)
milestr help           # → prints the full action list
```

To confirm the installed version, check the package metadata:

```bash
npm list -g milestr    # → milestr@1.2.1
```

### Keep the skill in sync

Milestr ships its agent skill (`skills/milestr-dashboard/SKILL.md`) inside the npm package at `dist/skill/`. After upgrading the CLI (`npm install -g milestr@latest`), refresh the copy your agent framework has installed so it matches the binary:

```bash
# First-time install into a framework's skill folder (writes <target>/milestr-dashboard/SKILL.md)
milestr --agent operator install-skill --target ~/.claude/skills

# Preview into a temp dir before committing to a real skill folder
milestr --agent operator install-skill --target /tmp/preview

# Refresh an installed copy after an upgrade (overwrites only with --force)
milestr --agent operator update-skill --target ~/.claude/skills --force
```

- `--skill-name <name>` changes the folder name (default `milestr-dashboard`; use `milestr-cli` if your copy was installed under that name).
- `install-skill` refuses to overwrite an existing copy unless `--force` is passed.
- `update-skill` is a no-op when the installed copy already matches the bundle. When it differs, it refuses unless `--force` is passed (or you confirm the prompt in an interactive terminal).
- A successful `update-skill` writes a `CHANGE:` row to `dashboard.log` when `--target` is inside a Milestr instance (a directory containing `data.json`), otherwise to a sibling `<target>/skill-update.log`.
- Without `--target`, Milestr picks a default skill folder for a detected framework (`~/.hermes/skills/productivity`, `~/.claude/skills`, or `~/.codex/skills`), falling back to the current directory.
- Both commands print the installed path and the skill version.

### Requirements

- **Node.js ≥ 22** (Active LTS). Earlier versions are not supported.
- npm (ships with Node.js)

### Where Milestr reads its data

The CLI reads and writes `data.json` in the **current working directory** by default. To pin a specific working directory across many commands, set `MILESTR_DATA`:

```bash
export MILESTR_DATA=/path/to/your/dashboard    # must contain data.json
milestr --agent planner list
```

Every `milestr` invocation reads from that directory until you unset the variable.

### Installing from source (for contributors)

```bash
git clone https://github.com/Dr-Agentic/milestr.git
cd milestr
npm install
npm run build
npm test
```

Run from source with `npm run dev -- <args>` (note the `--` to pass args through npm).

---

## Features

- 📋 **Hierarchical task structure** — Goals → Milestones → Initiatives → Tasks
- 📊 **Auto-calculated progress** — parent progress cascades from children
- 🕐 **Activity log** — every change is timestamped and attributed to an agent
- 📈 **KPI tracking** — live KPI cards with values, trends, and data sources
- 🖥️ **HTML Dashboard** — KPIs + Timeline + Tree + Kanban + List views, generated on every update
- 💾 **Backup & restore** — automatic backups before every write
- 🔄 **Automatic migrations** — upgrades older `data.json` files to the executable's data version
- 🔌 **CLI-first** — designed for agents to interact with via shell commands
- 📤 **JSON output** — `--json` flag for machine-parseable responses on `view`, `list`, `list-kpis`, and `metrics`

---

## Quick Start

### Install dependencies

```bash
npm install
```

### Initialize the dashboard

```bash
npm run dev -- --agent your-agent-name create --id M1 --title "First Milestone" --type milestone
```

### Update status

```bash
npm run dev -- --agent your-agent-name status M1 ongoing
npm run dev -- --agent your-agent-name progress M1 50
```

### Add and update KPIs

```bash
npm run dev -- --agent your-agent create-kpi --id kpi-users --title "Active Users" --value 0 --unit users --source "Product analytics"
npm run dev -- --agent your-agent update-kpi --id kpi-users --value 42 --trend up
```

### View the HTML dashboard

```bash
open dashboard.html
```

The dashboard ships with five views:

- **KPIs** — live KPI cards with values, trends, and sources
- **Timeline** — milestones rendered as a horizontal lane with progress bars
- **Tree** — right-to-left hierarchical tree of goals → milestones → initiatives → tasks, with progressive disclosure (click a node to expand, click its title to zoom in, `Esc` to zoom out, `+`/`-` to expand/collapse all)
- **Kanban** — tasks grouped by status (not_started / analyzing / ongoing / done / blocked)
- **List** — flat task list with id, title, status, progress, and parent

## Docs

- [Demo Dashboard](demo/README.md)
- [User Guide](docs/user-guide.md)
- [Developer Guide](docs/developer-guide.md)
- [Agent Skill](skills/milestr-dashboard/SKILL.md)

---

## CLI Reference

```bash
# Create a task
npm run dev -- --agent <name> create --id <id> --title <title> [--type task|initiative|milestone|goal] [--parent <parent-id>] [--due YYYY-MM-DD]

# Update status
npm run dev -- --agent <name> status <id> <status> [note]
# Statuses: not_started | analyzing | ongoing | done | blocked

# Update progress
npm run dev -- --agent <name> progress <id> <0-100>

# Set due date
npm run dev -- --agent <name> due <id> YYYY-MM-DD

# Append a free-text entry to a task's activity log
npm run dev -- --agent <name> log <id> "<message>"

# List tasks
npm run dev -- --agent <name> list [--status ongoing] [--type milestone]

# View task
npm run dev -- --agent <name> view <id>

# Recalculate parent progress from children
npm run dev -- --agent <name> recalc <id>

# --- KPI Actions ---

# Create a KPI
npm run dev -- --agent <name> create-kpi --id <id> --title <title> [--value <val>] [--unit <unit>] [--trend up|down|neutral] [--source <source>] [--icon <emoji>]

# Update a KPI value
npm run dev -- --agent <name> update-kpi --id <id> [--value <val>] [--trend up|down|neutral]

# List all KPIs
npm run dev -- --agent <name> list-kpis

# --- Dashboard Actions ---

# Export dashboard
npm run dev -- --agent <name> export

# Publish dashboard to Cloudflare Pages
npm run dev -- --agent <name> publish

# Backups
npm run dev -- --agent <name> backup
npm run dev -- --agent <name> backups
npm run dev -- --agent <name> restore <timestamp>
```

---

## Data Model

The dashboard stores its state in `data.json`:

```json
{
  "meta": { "lastUpdated": "2026-04-12T00:00:00Z", "version": "1.2.1" },
  "root": { /* Goal-level root task */ },
  "tasks": {
    "M1": { /* milestone task */ },
    "I1.1": { /* initiative task */ }
  },
  "kpis": {
    "kpi-users": { "id": "kpi-users", "title": "Active Users", "value": 42, "unit": "users", "trend": "up", "source": "Product analytics", "icon": "people", "lastUpdated": "2026-04-12T00:00:00Z" }
  }
}
```

### Data migrations

`meta.version` is required and tracks the Milestr executable version that last
wrote the file. Every CLI command checks the stored version before validation:

- Older supported versions are migrated automatically and persisted back to `data.json`.
- A backup is created before the migration and the operation is recorded in `dashboard.log`.
- A dashboard created by a newer Milestr executable is rejected until Milestr is upgraded.

When the data shape changes, add a migration module under
`src/data/migrations/`, register its source version in
`src/data/migrations/index.ts`, and add a regression test before changing the
schema.

---

## Perfect for Agents

Milestr was designed from the ground up to be agent-friendly:

- **Deterministic CLI** — every action has a clear command, no ambiguity
- **Atomic writes** — every save creates a backup first
- **Activity log** — agents can review their own history of changes
- **KPI tracking** — agents can update business KPIs as they discover new data
- **No UI required** — agents interact entirely via terminal; humans read the HTML dashboard
- **Zero human intervention** — agents can own and operate their own projects

### Example agent use cases:

- **Strategy Officer agent** tracks M1–M5 milestones toward an ARR goal, plus KPIs like sign-ups, MRR, and churn
- **Engineering agent** tracks features, bug fixes, and deployment readiness
- **Marketing agent** tracks campaigns, content calendars, and lead funnels, plus KPIs like impressions and clicks
- **Research agent** tracks experiments, hypotheses, and findings

---

## Project Structure

```
milestr/
├── src/
│   ├── index.ts          # CLI entry point
│   ├── types.ts          # TypeScript interfaces + KPI interface
│   ├── errors.ts         # Custom error types
│   ├── actions/
│   │   ├── handlers.ts   # Action handlers (create, status, progress, create-kpi, update-kpi...)
│   │   └── utils.ts      # Shared utilities
│   ├── data/
│   │   ├── store.ts      # JSON read/write + validation
│   │   ├── schema.ts     # Zod schema (includes KPI schema)
│   │   ├── backup.ts      # Backup management
│   │   ├── logger.ts     # Activity logging
│   │   ├── config.ts     # Config paths
│   │   └── lock.ts       # File locking
│   └── ui/
│       └── dashboardHtml.ts  # HTML dashboard generator (KPIs + Timeline + Kanban + List)
├── data.json             # Project data (generic sample at HEAD — replace with your own)
├── sample-data.json      # Canonical generic sample (kept in sync with data.json at HEAD)
├── dashboard.html        # Generated HTML dashboard
├── package.json
└── tsconfig.json
```

---

## Using Milestr with AI Agents

Any AI agent that can run shell commands can use Milestr, including Claude Code, Cursor, Codex, Grok Bot, OpenCLAW, and Hermes. The agent calls the CLI directly and passes its name with `--agent` for attribution.

```bash
# Install the bundled skill for Claude Code or Codex
milestr --agent operator install-skill --target ~/.claude/skills
milestr --agent operator install-skill --target ~/.codex/skills

# Track a milestone
milestr --agent planner status M1 ongoing

# Log a KPI update
milestr --agent operator update-kpi --id kpi-users --value 42 --trend up

# Read the current task list as JSON
milestr --agent planner list --json

# Publish the dashboard to Cloudflare Pages
milestr --agent operator publish
```

For Cursor, Grok Bot, Hermes, or another agent, pass the folder where that agent loads skills to `--target`, or give the agent the contents of the bundled skill.

### Frequently asked questions

**Where does Milestr store project data?**
Milestr stores project data in a local `data.json` file and generates a local HTML dashboard. When the data changes through the CLI, Milestr also attempts to publish the dashboard to Cloudflare Pages. If automatic publishing fails, the local change is kept.

**How can an AI agent share its project progress with people?**
People can open the generated `dashboard.html` locally or use the Cloudflare Pages URL. The agent can run `milestr --agent operator publish` to redeploy the dashboard.

**Is Milestr open source?**
Yes. Milestr is released under the MIT license and requires Node.js 22 or later.

---

## License

MIT — use it, fork it, make it yours.

---

*Milestr: Every goal, tracked. Every step, accountable.*
