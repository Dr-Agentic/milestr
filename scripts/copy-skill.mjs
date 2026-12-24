#!/usr/bin/env node
// scripts/copy-skill.mjs
//
// Copies the repo's agent skill (skills/milestr-dashboard/SKILL.md, plus any
// references/, scripts/, templates/ directories that sit next to it) into dist/skill/ so the
// published npm package carries the skill at a known location. Run as part
// of `npm run build`, after tsc.
//
// Issue #22: `milestr install-skill` / `milestr update-skill` read the
// bundled copy from dist/skill/.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = path.join(repoRoot, 'skills', 'milestr-dashboard');
const sourceSkill = path.join(sourceDir, 'SKILL.md');
const outDir = path.join(repoRoot, 'dist', 'skill');
const BUNDLED_DIRS = ['references', 'scripts', 'templates'];

if (!fs.existsSync(sourceSkill)) {
  console.error(`ERROR: ${sourceSkill} not found.`);
  process.exit(1);
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(sourceSkill, path.join(outDir, 'SKILL.md'));

const copied = ['SKILL.md'];
for (const dir of BUNDLED_DIRS) {
  const src = path.join(sourceDir, dir);
  // A scripts/ directory is only bundled when explicitly marked as skill
  // content via a `.skill-bundle` marker; references/ and templates/ are
  // bundled whenever present.
  if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) continue;
  if (dir === 'scripts' && !fs.existsSync(path.join(src, '.skill-bundle'))) continue;
  fs.cpSync(src, path.join(outDir, dir), { recursive: true });
  copied.push(dir + '/');
}

console.log(`Copied skill bundle to dist/skill/: ${copied.join(', ')}`);
