# Changelog

All notable changes to Milestr are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.1] - 2026-12-26

### Fixed
- Publishing reports the stable Cloudflare Pages project URL and warns only when Cloudflare assigned a different project subdomain.
- Restoring a backup updates `meta.lastUpdated` so the restore is not logged as a manual edit.
- Automatic publishing failures after a local write now print a warning and leave the command successful. Explicit `publish` still fails on publishing errors.
- Wrangler uses a writable fallback cache when its default cache cannot be written, unless `WRANGLER_CACHE_DIR` is set by the user.

### Changed
- Updated the README and package description to present Milestr as a local project and milestone tracking CLI for AI coding agents and AI agents generally.

## [1.4.0] - 2026-12-26

### Added
- **`milestr install-skill` and `milestr update-skill`.** Install or refresh the bundled `milestr-dashboard` skill into a target folder (`--target`, `--skill-name`, `--force`). The skill ships inside the npm package as `dist/skill/SKILL.md`.

### Changed
- Moved the skill to `skills/milestr-dashboard/SKILL.md` so `npx skills add` copies the skill folder instead of the whole repository.

### Security
- `update.sh` passes task id, status, and note through `process.argv` instead of interpolating them into `node -e`.
- Backup restore accepts only generated timestamp ids, keeps resolved paths inside the backups folder, and validates the backup before overwriting `data.json`.
- The release workflow builds and packs in a read-only job, then publishes that tarball from a separate job with `id-token: write`. Workflow inputs are passed through `env` and checked as semver.

## [1.3.0] - 2026-09-13

### Added
- **Light theme (default) + theme toggle.** CSS palette now lives in `:root` custom properties; light is the default and dark is opt-in via the 🌙/☀️ button in the header. Preference persists in `localStorage` under `milestr-theme`.
- **Detail drawer (Tree + Kanban + List).** Click any task card to open a side drawer with the full status, type, parent, due date, progress, subtitle, and **complete** activity log (not truncated). Press <kbd>Esc</kbd> or click the backdrop to close.
- **Tree view: LTR rendering.** Reverts the v1.2.1 RTL direction. Root sits on the left, children branch to the right, dashed connectors point into the page.
- **Tree view: click-to-expand card body.** Title click → zoom (existing behavior preserved). Card body click → expand/collapse children. New "Details" button on each card opens the drawer.
- **List view: full hierarchical depth.** Every task in the data renders as a row with `data-depth` and inline padding proportional to depth. With 200+ rows, a scroll-based virtualization pass hides off-screen rows.
- **Kanban: depth indicator.** Cards now carry a `data-depth` attribute, a logarithmic dot-badge (`● ● ○ ○ ○` for depth 2 of 5), and a left-border thickness that scales 2px → 6px from depth 0 → 4. Sort within each column by depth ascending so parents always sit above their children.
- **Timeline v2: achieved vs upcoming swimlanes.** New timeline renderer splits tasks into two lanes. "Achieved" = status `done` OR all-descendants-`done`. "Upcoming" = everything else, sorted by status priority (blocked > ongoing > analyzing > not_started) then by axis value. Axis is `dueDate` if any task has one; otherwise falls back to a sequence axis (`T1 → T2 → T3`). Bars are absolutely positioned with width proportional to subtree size.
- **`depthOf(taskId, data)`** — exported helper from `src/ui/dashboardHtml.ts`. Walks parent chain with cycle protection (cap 64) so badges and borders always have a bounded depth.

### Changed
- `src/ui/dashboardHtml.ts` rewritten as a single template-generator module with CSS custom properties, embedded JSON for client-side drawer hydration, and inline `<script>` blocks that wire up theme, tree, drawer, and list virtualization. No new runtime dependencies.
- `tests/dashboardHtml.test.ts` updated to assert LTR direction, light-theme defaults, drawer presence, kanban depth badge, list depth attribute, timeline swimlanes, sequence fallback, and 1000-node stress.

### Fixed
- Tree view no longer flips the reading direction (was RTL since v1.2.1).
- Detail activity log was capped at 5 entries in the tree card; now the full log is available via the drawer.
- Pre-existing test flake in `tests/handlers.test.ts > "reports current value when --value is omitted"` asserted `mtime < 5ms` to detect "no rewrite." APFS mtime resolution is coarser than that threshold on most macOS configurations. Replaced with a byte-content comparison (`Buffer.compare`) and pre-loadData baseline so the test now reliably detects a no-mutation call regardless of filesystem timing.

## [1.3.2] - 2026-10-23

### Fixed
- **Dashboard: every interactive feature was dead (tab switcher, tree view, detail drawer, theme toggle).**
  The inline `<script>` block in the generated dashboard contained a JavaScript
  syntax error and therefore failed to parse **as a whole**. Because it is a
  single `<script>` element, the parse error killed every handler in it at
  once — the KPI/Timeline/Tree/Kanban/List tab switcher never switched, the
  tree never zoomed, the drawer never opened, and the theme toggle never
  responded.
  Root cause: v1.3.0 (`d98830e`) rebuilt the generator so the inline script
  was assembled from single-quoted TypeScript string literals. In such a
  literal, `\"` collapses to a bare `"`, so a line intended as
  `'<span class="sep">/</span>'` was emitted as
  `"<span class="sep">/</span>"` — an unterminated string literal. The
  emitted JavaScript was invalid, so the browser discarded the entire block.
  This shipped in `milestr@1.3.1` (npm, 2026-09-29) and had been live on the
  published dashboards ever since. It is fixed here in the generator, so any
  dashboard generated with 1.3.2 works.
- **Tree breadcrumb never showed the focused node.** `zoomTo()` set
  `path = ancestorsOf(id)`, which returns only the ancestors, so the focused
  node was never appended. The last crumb was always missing and `Esc` popped
  the focused node instead of its parent.
- **`showView()` blanked the dashboard on an unknown view id.** It removed
  `active` from every view *before* resolving the target, so a bad id left
  the page with no visible view at all. The target is now resolved first.
- **XSS in the tree breadcrumb.** Task titles were interpolated into
  `innerHTML` without escaping, so a task title containing HTML was parsed as
  markup. The breadcrumb, drawer subtitle, and drawer activity-log notes are
  now escaped.
- **Stale parent rollups after an out-of-band `data.json` edit.** If an agent
  wrote `data.json` directly (bypassing the CLI), a parent's `progress` and
  `status` could diverge from its children — e.g. all 29 children at 100% but
  the milestone at 75%. `loadData()` now runs `healParentRollups()` on every
  load and re-derives each parent's rollups from its children. Fixes are
  logged as `HEAL:` lines in `dashboard.log`; a consistent file produces no
  log line and no rewrite.
- **Migration path missing for data stamped `1.1.1`.** The first migration
  step's `from` list omitted `1.1.1`, so any dashboard written by
  `milestr v1.1.1` failed to load with *"No migration path from data version
  1.1.1"*. Note the error message says "Upgrade Milestr" but upgrading did not
  help — v1.2.1 through v1.3.1 all shipped the same gap.
- **Migration writes did not stamp `meta.lastUpdated`.** The manual-edit
  drift detector consequently fired a false alarm on every load.

### Added
- **`src/ui/dashboardScript.ts`** — the dashboard's inline JavaScript now
  lives in its own module as a plain template literal, where quotes need no
  escaping at all. This removes the encoding trap that caused the outage.
- **Export-time parse guard.** `exportDashboardHtml()` calls
  `assertDashboardScriptParses()`, which throws with the parser message if the
  inline script is ever malformed. A broken script can no longer be published
  silently.
- **`healParentRollups()`** in `src/actions/utils.ts`, wired into
  `loadData()`. Recomputes parent `progress` and `status` from children on
  every load, idempotent on a consistent file.
- **`scripts/hotfix_dashboard.mjs`** — repairs an already-published
  `dashboard.html` in place by swapping the broken inline `<script>` for the
  fixed one. Guards: only the first non-JSON `<script>` block is replaced; the
  old script must *not* parse (otherwise it bails out as already-fixed); the
  replacement is parsed before and after writing; a non-script diff is
  verified empty.
- **`tests/dashboardInteraction.test.ts`** — 30 new tests that execute the
  generated dashboard in a real DOM (jsdom) and assert on *behaviour*:
  the script parses, the dashboard boots without throwing, every tab and
  every tab pair actually switches the visible view, the tree toggle and
  breadcrumb zoom work, the drawer opens and closes, the theme toggle
  persists, and hostile task titles / subtitles / log notes are escaped
  rather than executed. A meta-test feeds the exact v1.3.0 broken payload to
  the guard to prove the guard is not vacuous.

### Changed
- **`tests/dashboardHtml.test.ts`** — three assertions that matched a specific
  quote style (`'"Escape"'`, `'"milestr-theme"'`, `'addEventListener("scroll"'`)
  are now quote-agnostic regexes. They previously passed against a script that
  could not parse, which is how the outage shipped behind 122 green tests.
- Test environment: added `jsdom` (and `@types/jsdom`) as a dev dependency.
  The existing suite still runs under `environment: 'node'`; the new file
  constructs its own jsdom instances.
- `SKILL.md` documents the dashboard-script editing rules as pitfall #12 and
  the "NEVER edit `data.json` by hand" rule as a prominent section.

### Notes
- **Cascade quirk (deferred):** When a parent task is fully complete
  (`progress=100`, `status=done`) and a new child is added with
  `progress=0`, the parent's `progress` recomputes to a lower number
  (unweighted mean). The parent's `status` does not currently flip
  back to `ongoing` unless a sibling is `ongoing` — only `not_started`.
  Morsy's call: defer. The intended v1.2 behavior is that 100% is a
  deliberate signal and must be reset by the agent (`status ... ongoing`
  or `progress ... <100>`), not silently re-derived from children.
  Tracked for the v1.2 actions release.
- **`milestr migrate <subcommand>` CLI surface (CR-0001 §4.4, deferred):**
  The version registry, loader hardening, pre-migration backups, and
  `npm run check-migrations` gate all shipped in v1.2.1. The explicit
  `status | dry-run | run | rollback` CLI subcommands listed in
  `docs/CR-0001-data-version-migrations.md` §4.4 did not. Tracked for
  the v1.3 release.

## [Unreleased]

### Notes
- **Cascade quirk (deferred):** When a parent task is fully complete
  (`progress=100`, `status=done`) and a new child is added with
  `progress=0`, the parent's `progress` recomputes to a lower number
  (unweighted mean). The parent's `status` does not currently flip
  back to `ongoing` unless a sibling is `ongoing` — only `not_started`.
  Morsy's call: defer. The intended v1.2 behavior is that 100% is a
  deliberate signal and must be reset by the agent (`status ... ongoing`
  or `progress ... <100>`), not silently re-derived from children.
  Tracked for the v1.2 actions release.
- **`milestr migrate <subcommand>` CLI surface (CR-0001 §4.4, deferred):**
  The version registry, loader hardening, pre-migration backups, and
  `npm run check-migrations` gate all shipped in v1.2.1. The explicit
  `status | dry-run | run | rollback` CLI subcommands listed in
  `docs/CR-0001-data-version-migrations.md` §4.4 did not. Tracked for
  the v1.3 release.

## [1.2.1] - 2026-08-12

### Added
- **Automatic `data.json` versioning and migration on load**
  (`docs/CR-0001-data-version-migrations.md`). `meta.version` is now
  required and tracks the executable's version (sources from
  `src/version.ts`). Loading a `data.json` from an older version
  automatically applies the migration chain, creates a timestamped
  pre-migration backup under `backups/`, writes a `MIGRATION:` entry
  to `dashboard.log`, and re-validates with Zod before returning.
  Loading a `data.json` with a *newer* `meta.version` than the
  executable fails fast with an actionable `MigrationError`.
- **`milestr` init command enhancements** (`docs/CR-0002-init-command.md`).
  Adds `--force` (overwrite existing `data.json`), `--minimal` (root-only
  payload, skip `sample-data.json`), `--seed <path>` (bootstrap from a
  JSON file, with Zod validation), `--data-file <path>` (explicit output
  path), and `--json` (machine-readable emit). `meta.version` is always
  stamped to the current executable version regardless of seed contents.
- **Registry + CI gate for migrations** (`scripts/check-migrations.mjs`).
  Fails the build if `CURRENT_DATA_VERSION` doesn't match
  `package.json`, if the registry has no target, or if no chain exists
  from the previous package version. Wired into `.github/workflows/ci.yml`.
- **Contributor checklist** (`.github/pull_request_template.md`) requiring
  every PR to declare whether the persisted data shape changed and whether
  a migration step was added.
- **Migration author guide** (`src/data/migrations/README.md`) covering
  how to add a new step without breaking the registry contract.

### Tests
- Real-data fixture round-trip test using `tests/fixtures/milestr-real-data.json`
  (snapshot of Milestr's own dashboard at the time of the CR-0002 work).
- Migrated-data leaves `data.json` byte-identical on failure; future-version
  rejection produces typed errors with executable version in the message.
- 8 new `init` test cases (`--force`, `--minimal`, `--seed` good/bad,
  `--data-file`, real-data fixture, conflict refusal, schema validity).

## [1.2.0] - 2026-06-28

### Added
- `--data <dir>` CLI flag for per-command data directory. Takes
  precedence over `MILESTR_DATA` env var and CWD. Recommended for
  agents operating multiple Milestr instances — keeps each
  invocation explicit and avoids env-var cross-contamination.
- Two new subprocess tests covering `--data` precedence: flag wins
  over env var; flag works without env var.
- `--data` and `--json` documented in `milestr help` output under a
  new "Global options" section.

### Changed
- Data-directory resolution priority is now: `--data` flag >
  `MILESTR_DATA` env > CWD. Previously: env > CWD (no flag option).
- Error message when the directory cannot be chdir'd into now names
  the source (`--data flag` or `MILESTR_DATA env`) for faster
  debugging.
- `SKILL.md` install guide: `--data <dir>` is now the recommended
  pattern; `MILESTR_DATA` is positioned as a single-instance
  shortcut. Driven by feedback that env-var-based config is fragile
  when one agent operates multiple dashboards.

### Tests
- 55/55 passing (was 53). Two new smoke tests in
  `tests/cli-smoke.test.ts`. Coverage 96.57% (unchanged).

### Known issues filed for follow-up releases
- ROOT lives in two places (`data.root` + `data.tasks.ROOT`);
  `milestr title ROOT ...` only updates one half. See issue
  "ROOT double-storage bug".
- Cloudflare Pages project name is pinned after first publish and
  no CLI flag exists to change it; users must hand-edit
  `.milestr-cloudflare.json`. See issue
  "`milestr publish --project <name>` flag".
- CF Pages name collisions silently get hex prefixes; milestr should
  warn loudly. See issue "Cloudflare Pages name-collision warning".
- Changing the pinned project name requires deleting the config file
  and running `wrangler pages project create` manually. See issue
  "`milestr publish --reset-project` flag".

### CI fix (post-release)
- Restored `package-lock.json` (deleted earlier during the
  `dashboard-manager` -> `milestr` rename; `npm ci` requires it).
- Bumped matrix from `[20.x, 22.x]` to `[22.x, 24.x]`. Node 20 is
  deprecated on GitHub-hosted runners as of September 2025; Node 24
  is the current latest. Coverage gate moved from 22.x to 24.x.

## [1.1.1] - 2026-06-28

### Added
- `MILESTR_DATA` env var — agents can pin a working directory (containing
  `data.json`) instead of `cd`-ing before every command. Friendly
  `CliError` if the path doesn't exist. Works alongside `--agent` /
  `MILESTR_AGENT`. Flag > env > CWD priority matches existing patterns.
- npm distribution: package now published as `milestr` (was previously
  untracked; `package.json` had the wrong name `dashboard-manager` and
  `private: true`). Adds `bin: { "milestr": "dist/index.js" }` so
  global install puts `milestr` on PATH, plus `files`, `engines`,
  `repository`, `homepage`, `bugs`, and `keywords` metadata.
- `README.md` Installation section with global install, requirements,
  `MILESTR_DATA` setup, and source-install path. Node badge bumped
  from ≥18 to ≥22.
- `SKILL.md` "Install & Setup" section (6 numbered steps + 4-item
  troubleshooting). Lets an agent or human install and verify Milestr
  without consulting any external docs. Version bumped 1.1.0 → 1.1.1.

### Changed
- CI matrix: Node 18.x dropped (EOL April 2025, `actions/checkout@v4`
  no longer supports it on hosted runners). New matrix:
  `node-version: [20.x, 22.x]`. Coverage artifact still uploads on
  the highest available version (22.x).
- `package.json` `prepublishOnly` hook runs `npm run build` so the
  tarball always contains fresh `dist/`.

### Tests
- `MILESTR_DATA` smoke tests: env var resolves correctly from a non-CWD
  invocation; missing path produces a friendly `CliError`. Two new
  subprocess tests in `tests/cli-smoke.test.ts`. Total: 53 tests,
  coverage 96.57%.

## [1.1.0] - 2026-06-28

### Added
- `--json` output flag for `view`, `list`, `list-kpis`, and `metrics`.
  Emits machine-readable JSON instead of human-formatted console
  output. Human output is unchanged when the flag is absent.
- `MILESTR_AGENT` env var as a fallback for the `--agent` flag.
  Explicit `--agent` still wins; without either, the CLI throws
  `CliError` (no silent `agent=unknown` writes).
- `vitest.config.ts` coverage thresholds (statements 95%, branches
  80%, functions 95%, lines 95%). CI fails the build on regression.
- GitHub Actions CI workflow (`.github/workflows/ci.yml`) running
  `npm ci && npm run build && npm test` on Node 18.x, 20.x, 22.x.
  Coverage is uploaded as an artifact on Node 22.x.
- `CHANGELOG.md` (this file) in Keep-a-Changelog format.
- `SECURITY.md` with disclosure policy and threat-model notes.
- `.editorconfig` and `.gitattributes` for cross-platform formatting
  hygiene.

### Tests
- `tests/cli-smoke.test.ts` — end-to-end subprocess tests that spawn
  the CLI binary against a temp workspace and assert on stdout. These
  guard against wiring bugs that unit tests with mocks can miss (CLI
  parsing + handler dispatch + lock acquisition + file I/O together).
  Coverage: env var fallback, `--json` for view/list/list-kpis/metrics,
  human-readable output preservation, CliError on missing agent,
  explicit-flag-overrides-env precedence.

## [1.0.0] - 2026-04-24

### Added
- Initial public release on [Dr-Agentic/milestr](https://github.com/Dr-Agentic/milestr).
- Hierarchical task model: Goal → Milestone → Initiative → Task.
- KPIs as first-class entities (create-kpi, update-kpi, list-kpis).
- Auto-generated `dashboard.html` with KPIs, Timeline, Kanban, and List views.
- Cloudflare Pages publishing via `wrangler` (login flow, no API tokens).
- Atomic writes with PID-based file locking and 10-deep backup ring.
- 96.46% statement coverage across 41 tests.

[Unreleased]: https://github.com/Dr-Agentic/milestr/compare/v1.2.1...HEAD
[1.2.1]: https://github.com/Dr-Agentic/milestr/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/Dr-Agentic/milestr/compare/v1.1.1...v1.2.0
[1.1.1]: https://github.com/Dr-Agentic/milestr/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/Dr-Agentic/milestr/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/Dr-Agentic/milestr/releases/tag/v1.0.0
