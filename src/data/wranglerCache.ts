import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let temporaryCache: string | undefined;

function defaultWranglerCache(cwd: string): string {
  let closest: string | null = null;
  let current = path.resolve(cwd);
  while (true) {
    const candidate = path.join(current, 'node_modules');
    try {
      if (fs.statSync(candidate).isDirectory()) {
        closest = candidate;
        break;
      }
    } catch {
      // Keep walking toward the filesystem root, as Wrangler does.
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const nodeModulesCache = closest ? path.join(closest, '.cache', 'wrangler') : null;
  const localCache = path.join(cwd, '.wrangler', 'cache');
  if (nodeModulesCache && fs.existsSync(nodeModulesCache)) return nodeModulesCache;
  if (fs.existsSync(localCache)) return localCache;
  return nodeModulesCache ?? localCache;
}

function isWritableCache(dir: string): boolean {
  try {
    let current = path.resolve(dir);
    while (true) {
      let stat: fs.Stats | undefined;
      try {
        stat = fs.statSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
      if (stat) {
        if (!stat.isDirectory()) return false;
        fs.accessSync(current, fs.constants.W_OK | fs.constants.X_OK);
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) return false;
      current = parent;
    }

    const pagesCache = path.join(dir, 'pages.json');
    if (fs.existsSync(pagesCache)) {
      fs.accessSync(pagesCache, fs.constants.W_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function ensureLocalDirectory(dir: string): void {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Unsafe cache directory: ${dir}`);
  }
  fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
}

function copyExistingPagesCache(from: string, to: string): void {
  try {
    const source = path.join(from, 'pages.json');
    const target = path.join(to, 'pages.json');
    if (fs.existsSync(target)) return;
    const content = fs.readFileSync(source, 'utf8');
    JSON.parse(content);
    fs.writeFileSync(target, content, { flag: 'wx', mode: 0o600 });
  } catch {
    // The previous cache is optional; Wrangler can recreate its settings.
  }
}

/**
 * Keep Wrangler's default cache when it is writable, because it also remembers
 * the Cloudflare account. Otherwise use a cache outside the published site.
 * The override applies only to the child process.
 */
export function wranglerCacheEnv(cwd: string): NodeJS.ProcessEnv {
  if (process.env.WRANGLER_CACHE_DIR !== undefined) {
    return {};
  }

  const defaultCache = defaultWranglerCache(cwd);
  if (isWritableCache(defaultCache)) {
    return {};
  }

  try {
    const parent = path.join(cwd, '.wrangler');
    const local = path.join(parent, 'cache');
    ensureLocalDirectory(parent);
    ensureLocalDirectory(local);
    if (!isWritableCache(local)) {
      throw new Error('Dashboard Wrangler cache is not writable');
    }
    copyExistingPagesCache(defaultCache, local);
    return { WRANGLER_CACHE_DIR: local };
  } catch {
    // Fall back to a private temporary directory if the dashboard is unwritable.
  }

  try {
    if (!temporaryCache || !fs.existsSync(temporaryCache) || !isWritableCache(temporaryCache)) {
      temporaryCache = fs.mkdtempSync(path.join(os.tmpdir(), 'milestr-wrangler-cache-'));
    }
    copyExistingPagesCache(defaultCache, temporaryCache);
    return { WRANGLER_CACHE_DIR: temporaryCache };
  } catch {
    return {};
  }
}
