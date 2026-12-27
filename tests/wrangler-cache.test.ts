import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wranglerCacheEnv } from '../src/data/wranglerCache';

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('Wrangler cache selection', () => {
  let dir: string;
  let modules: string;

  beforeEach(() => {
    vi.stubEnv('WRANGLER_CACHE_DIR', undefined);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milestr-cache-test-'));
    modules = path.join(dir, 'node_modules');
    fs.mkdirSync(modules);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    const defaultCache = path.join(modules, '.cache', 'wrangler');
    if (fs.existsSync(defaultCache)) fs.chmodSync(defaultCache, 0o755);
    fs.chmodSync(modules, 0o755);
    fs.chmodSync(dir, 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('leaves a writable default cache unchanged', () => {
    expect(wranglerCacheEnv(dir)).toEqual({});
    expect(fs.existsSync(path.join(dir, '.wrangler'))).toBe(false);
  });

  it('copies readable cached account settings into the dashboard fallback', () => {
    const defaultCache = path.join(modules, '.cache', 'wrangler');
    fs.mkdirSync(defaultCache, { recursive: true });
    const content = JSON.stringify({ account_id: 'test-account' });
    fs.writeFileSync(path.join(defaultCache, 'pages.json'), content);
    fs.chmodSync(defaultCache, 0o555);

    const local = path.join(dir, '.wrangler', 'cache');
    expect(wranglerCacheEnv(dir)).toEqual({ WRANGLER_CACHE_DIR: local });
    expect(fs.readFileSync(path.join(local, 'pages.json'), 'utf8')).toBe(content);
  });

  it('uses a private temporary cache instead of following a symlink in the dashboard', () => {
    fs.chmodSync(modules, 0o555);
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(dir, '.wrangler'));

    const fallback = wranglerCacheEnv(dir).WRANGLER_CACHE_DIR;
    expect(fallback).toBeDefined();
    try {
      expect(path.dirname(fallback!)).toBe(os.tmpdir());
      expect(path.basename(fallback!)).toMatch(/^milestr-wrangler-cache-/);
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      if (fallback) fs.rmSync(fallback, { recursive: true, force: true });
    }
  });

  it('preserves an explicitly provided cache directory', () => {
    fs.chmodSync(modules, 0o555);
    vi.stubEnv('WRANGLER_CACHE_DIR', '/user/cache');
    expect(wranglerCacheEnv(dir)).toEqual({});
    expect(process.env.WRANGLER_CACHE_DIR).toBe('/user/cache');
    expect(fs.existsSync(path.join(dir, '.wrangler'))).toBe(false);
  });
});
