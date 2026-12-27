#!/usr/bin/env node
// Generate the static documentation demo from the real Milestr dashboard.
// Usage: npm run demo:build [-- --check]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const demoDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(demoDir, '..');

// Render dates consistently regardless of the machine's timezone and locale.
if (process.env.TZ !== 'UTC') {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, TZ: 'UTC' },
  });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

for (const method of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
  const original = Date.prototype[method];
  Date.prototype[method] = function (locales, options) {
    return original.call(this, locales ?? 'en-US', options);
  };
}
const originalCompare = String.prototype.localeCompare;
String.prototype.localeCompare = function (that, locales, options) {
  return originalCompare.call(this, that, locales ?? 'en-US', options);
};

const { require: tsxRequire } = await import('tsx/cjs/api');
const { migrateData } = tsxRequire('../src/data/migrations/index.ts', import.meta.url);
const { validateDashboardData } = tsxRequire('../src/data/schema.ts', import.meta.url);
const { healParentRollups } = tsxRequire('../src/actions/utils.ts', import.meta.url);
const { exportDashboardHtml } = tsxRequire('../src/ui/dashboardHtml.ts', import.meta.url);

const sample = JSON.parse(fs.readFileSync(path.join(root, 'sample-data.json'), 'utf8'));
const data = validateDashboardData(migrateData(sample).data);
healParentRollups(data);

let html = exportDashboardHtml(data);
function replaceOnce(search, replacement) {
  if (html.split(search).length !== 2) {
    throw new Error('Expected exactly one occurrence of ' + search + ' in the dashboard HTML');
  }
  html = html.replace(search, () => replacement);
}

replaceOnce('<title>Milestr Dashboard</title>', [
  '<title>Milestr Demo — Interactive Project and Milestone Dashboard</title>',
  '  <meta name="description" content="Explore a sample Milestr dashboard for tracking project goals, milestones, tasks, and KPIs. No installation required.">',
  '  <style>',
  '    .milestr-demo-banner { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 20px; margin-bottom: 24px; padding: 12px 16px; border: 1px solid var(--border, #d1d5db); border-radius: 10px; background: #111827; color: #f9fafb; font-size: 14px; line-height: 1.5; }',
  '    .milestr-demo-banner a { color: #fff; font-weight: 600; text-decoration: underline; text-underline-offset: 3px; white-space: nowrap; }',
  '  </style>',
].join('\n'));

replaceOnce('<body>', [
  '<body>',
  '  <aside class="milestr-demo-banner" aria-label="About this demo">',
  '    <span><strong>Milestr demo</strong> · Sample data. Switch between KPIs, Timeline, Tree, Kanban, and List, and select an item to see its details.</span>',
  '    <a href="https://github.com/Dr-Agentic/milestr">Get Milestr on GitHub →</a>',
  '  </aside>',
].join('\n'));

const output = path.join(demoDir, 'index.html');
if (process.argv.includes('--check')) {
  if (!fs.existsSync(output) || fs.readFileSync(output, 'utf8') !== html) {
    console.error('demo/index.html is out of date. Run npm run demo:build.');
    process.exit(1);
  }
  console.log('demo/index.html is up to date.');
} else {
  fs.writeFileSync(output, html);
  console.log('Wrote demo/index.html');
}
