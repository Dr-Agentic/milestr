import path from 'node:path';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSampleData, createTempPaths } from './helpers';

const spawnSyncMock = vi.fn();
const questionMock = vi.fn();
const closeMock = vi.fn();

vi.mock('node:child_process', () => ({
  spawnSync: spawnSyncMock
}));

vi.mock('node:readline/promises', () => ({
  default: {
    createInterface: vi.fn(() => ({
      question: questionMock,
      close: closeMock
    }))
  }
}));

describe('publishDashboard', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses saved config and extracts the deployed pages url from wrangler output metadata', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    const data = createSampleData();
    await fs.writeFile(paths.cloudflareConfigFile, JSON.stringify({ projectName: 'saved-name' }), 'utf8');

    spawnSyncMock.mockImplementation((_cmd, args, options) => {
      if (args[1] === 'whoami') {
        return { status: 0, stdout: 'ok', stderr: '' };
      }
      if (args[1] === 'pages' && args[2] === 'deploy') {
        const outputPath = options.env.WRANGLER_OUTPUT_FILE_PATH as string;
        syncFs.writeFileSync(outputPath, `${JSON.stringify({ type: 'pages-deploy', deployment: { url: 'https://saved-name.pages.dev' } })}\n`, 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      }
      throw new Error(`Unexpected wrangler call: ${args.join(' ')}`);
    });

    const url = await publishDashboard(paths, data);

    expect(url).toBe('https://saved-name.pages.dev');
    expect(spawnSyncMock).toHaveBeenCalledTimes(2);
  });

  it('logs in, creates a project, saves derived config, and falls back to stdout url parsing', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    const data = createSampleData();

    spawnSyncMock
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: '' })
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockReturnValueOnce({ status: 0, stdout: '[]', stderr: '' })
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockImplementationOnce((_cmd, _args, options) => {
        const outputPath = options.env.WRANGLER_OUTPUT_FILE_PATH as string;
        syncFs.writeFileSync(outputPath, `${JSON.stringify({ type: 'pages-deploy', result: {} })}\n`, 'utf8');
        return { status: 0, stdout: 'visit https://ai-agent-project.pages.dev now', stderr: '' };
      });

    const url = await publishDashboard(paths, data);

    expect(url).toBe('https://ai-agent-project.pages.dev');
    expect(JSON.parse(await fs.readFile(paths.cloudflareConfigFile, 'utf8'))).toEqual({ projectName: 'ai-agent-project' });
    expect(spawnSyncMock.mock.calls[1]?.[1]).toEqual(['wrangler', 'login']);
    expect(spawnSyncMock.mock.calls[3]?.[1]).toEqual(['wrangler', 'pages', 'project', 'create', 'ai-agent-project', '--production-branch=main']);
  });

  it('prompts for an alternate project name when creation fails', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    const data = createSampleData();
    data.root.title = '!!!';
    data.tasks.ROOT.title = '!!!';
    questionMock.mockResolvedValue('fallback-name');

    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockReturnValueOnce({ status: 0, stdout: '[]', stderr: '' })
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: 'already exists' })
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockImplementationOnce((_cmd, _args, options) => {
        const outputPath = options.env.WRANGLER_OUTPUT_FILE_PATH as string;
        syncFs.writeFileSync(outputPath, `${JSON.stringify({ type: 'pages-deploy', deployment: { aliases: ['https://fallback-name.pages.dev'] } })}\n`, 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      });

    const url = await publishDashboard(paths, data);

    expect(url).toBe('https://fallback-name.pages.dev');
    expect(closeMock).toHaveBeenCalled();
  });

  it('throws when deploy succeeds but no url can be found', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    const data = createSampleData();
    await fs.writeFile(paths.cloudflareConfigFile, JSON.stringify({ projectName: 'saved-name' }), 'utf8');

    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockImplementationOnce((_cmd, _args, options) => {
        const outputPath = options.env.WRANGLER_OUTPUT_FILE_PATH as string;
        syncFs.writeFileSync(outputPath, `${JSON.stringify({ type: 'pages-deploy', deployment: {} })}\n`, 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      });

    await expect(publishDashboard(paths, data)).rejects.toThrow('Cloudflare deploy succeeded but no deployment URL was found');
  });

  it('throws when login fails', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();

    spawnSyncMock
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: '' })
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: '' });

    await expect(publishDashboard(paths, createSampleData())).rejects.toThrow('wrangler login failed');
  });

  it('throws when project listing fails', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();

    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: 'nope' });

    await expect(publishDashboard(paths, createSampleData())).rejects.toThrow('nope');
  });

  it('throws when prompted project name is invalid or second creation fails', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    const data = createSampleData();
    questionMock.mockResolvedValueOnce('bad name').mockResolvedValueOnce('fallback-name');

    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockReturnValueOnce({ status: 0, stdout: '[]', stderr: '' })
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: 'exists' });

    await expect(publishDashboard(paths, data)).rejects.toThrow('Invalid Cloudflare Pages project name');

    vi.clearAllMocks();
    questionMock.mockResolvedValue('fallback-name');
    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockReturnValueOnce({ status: 0, stdout: '[]', stderr: '' })
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: 'exists' })
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: 'still exists' });

    await expect(publishDashboard(paths, data)).rejects.toThrow('still exists');
  });

  it('throws when deploy itself fails', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    await fs.writeFile(paths.cloudflareConfigFile, JSON.stringify({ projectName: 'saved-name' }), 'utf8');

    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: 'deploy failed' });

    await expect(publishDashboard(paths, createSampleData())).rejects.toThrow('deploy failed');
  });

  it('uses --project override when the project already exists on CF', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    const data = createSampleData();
    await fs.writeFile(paths.cloudflareConfigFile, JSON.stringify({ projectName: 'old-name' }), 'utf8');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockReturnValueOnce({ status: 0, stdout: JSON.stringify([{ name: 'new-name' }]), stderr: '' })
      .mockImplementationOnce((_cmd, args, options) => {
        expect(args).toContain('--project-name=new-name');
        const outputPath = options.env.WRANGLER_OUTPUT_FILE_PATH as string;
        syncFs.writeFileSync(outputPath, `${JSON.stringify({ type: 'pages-deploy', deployment: { url: 'https://new-name.pages.dev' } })}\n`, 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      });

    const url = await publishDashboard(paths, data, { project: 'new-name' });
    expect(url).toBe('https://new-name.pages.dev');
    expect(spawnSyncMock).toHaveBeenCalledTimes(3);
    expect(logSpy.mock.calls.flat().join(' ')).toContain('WARNING: project name changed from "old-name" to "new-name"');
    const saved = JSON.parse(await fs.readFile(paths.cloudflareConfigFile, 'utf8'));
    expect(saved.projectName).toBe('new-name');
  });

  it('creates the project on CF when --project override is not yet pinned', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    const data = createSampleData();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockReturnValueOnce({ status: 0, stdout: '[]', stderr: '' })
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockImplementationOnce((_cmd, _args, options) => {
        const outputPath = options.env.WRANGLER_OUTPUT_FILE_PATH as string;
        syncFs.writeFileSync(outputPath, `${JSON.stringify({ type: 'pages-deploy', deployment: { url: 'https://fresh-name.pages.dev' } })}\n`, 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      });

    const url = await publishDashboard(paths, data, { project: 'fresh-name' });
    expect(url).toBe('https://fresh-name.pages.dev');
    expect(spawnSyncMock.mock.calls[2]?.[1]).toEqual(['wrangler', 'pages', 'project', 'create', 'fresh-name', '--production-branch=main']);
    expect(logSpy.mock.calls.flat().join(' ')).not.toContain('WARNING: project name changed');
    const saved = JSON.parse(await fs.readFile(paths.cloudflareConfigFile, 'utf8'));
    expect(saved.projectName).toBe('fresh-name');
  });

  it('rejects an invalid --project override before calling wrangler', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    const data = createSampleData();

    spawnSyncMock.mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });

    await expect(publishDashboard(paths, data, { project: 'Bad Name!' })).rejects.toThrow('Invalid --project name');
  });

  it('reports the stable project url without warning for a normal hex-prefixed deployment', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    const data = createSampleData();
    await fs.writeFile(paths.cloudflareConfigFile, JSON.stringify({ projectName: 'cache-test-dashboard' }), 'utf8');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockImplementationOnce((_cmd, args, options) => {
        expect(args).toContain('--project-name=cache-test-dashboard');
        const outputPath = options.env.WRANGLER_OUTPUT_FILE_PATH as string;
        const url = 'https://583bdaa4.cache-test-dashboard.pages.dev';
        syncFs.writeFileSync(outputPath, [
          JSON.stringify({ type: 'pages-deploy', pages_project: 'cache-test-dashboard', url }),
          JSON.stringify({ type: 'pages-deploy-detailed', pages_project: 'cache-test-dashboard', url, environment: 'production' })
        ].join('\n') + '\n', 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      });

    const url = await publishDashboard(paths, data);
    expect(url).toBe('https://cache-test-dashboard.pages.dev');
    expect(logSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('WARNING');
  });

  it('does not warn for a non-prefixed deployment url', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    const data = createSampleData();
    await fs.writeFile(paths.cloudflareConfigFile, JSON.stringify({ projectName: 'ai-agent-project' }), 'utf8');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockImplementationOnce((_cmd, _args, options) => {
        const outputPath = options.env.WRANGLER_OUTPUT_FILE_PATH as string;
        syncFs.writeFileSync(outputPath, `${JSON.stringify({ type: 'pages-deploy', deployment: { url: 'https://ai-agent-project.pages.dev' } })}\n`, 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      });

    const url = await publishDashboard(paths, data);
    expect(url).toBe('https://ai-agent-project.pages.dev');
    const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).not.toContain('WARNING');
  });

  it('does not false-positive on slugs that incidentally contain hex-looking characters', async () => {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    const data = createSampleData();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    // a slug whose first 8 chars look hex-ish but the prefix is *not* exactly
    // 8 hex chars followed by a "." — this is the false-positive trap.
    const weirdProject = 'abc123-pages-dev';
    await fs.writeFile(paths.cloudflareConfigFile, JSON.stringify({ projectName: weirdProject }), 'utf8');

    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' })
      .mockImplementationOnce((_cmd, _args, options) => {
        const outputPath = options.env.WRANGLER_OUTPUT_FILE_PATH as string;
        syncFs.writeFileSync(outputPath, `${JSON.stringify({ type: 'pages-deploy', deployment: { url: `https://${weirdProject}.pages.dev` } })}\n`, 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      });

    const url = await publishDashboard(paths, data);
    expect(url).toBe(`https://${weirdProject}.pages.dev`);
    const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).not.toContain('WARNING');
  });
});

describe('publishDashboard URL and cache handling', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function publishWith(deployedUrl: string, options: { preview?: boolean; fallback?: boolean; create?: boolean } = {}) {
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    const data = createSampleData();
    data.tasks.ROOT.title = 'Cache Test Dashboard';
    if (!options.create) {
      await fs.writeFile(paths.cloudflareConfigFile, JSON.stringify({ projectName: 'cache-test-dashboard' }), 'utf8');
    }
    const envs: NodeJS.ProcessEnv[] = [];
    spawnSyncMock.mockImplementation((_cmd, args, opts) => {
      envs.push(opts.env);
      if (args[1] === 'whoami') return { status: 0, stdout: 'ok', stderr: '' };
      if (args[1] === 'pages' && args[2] === 'project' && args[3] === 'list') {
        return { status: 0, stdout: '[]', stderr: '' };
      }
      if (args[1] === 'pages' && args[2] === 'project' && args[3] === 'create') {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[1] === 'pages' && args[2] === 'deploy') {
        const entries = options.fallback ? [] : [
          { type: 'pages-deploy', url: deployedUrl },
          ...(options.preview ? [{ type: 'pages-deploy-detailed', url: deployedUrl, environment: 'preview' }] : [])
        ];
        syncFs.writeFileSync(opts.env.WRANGLER_OUTPUT_FILE_PATH as string, entries.map((entry) => JSON.stringify(entry)).join('\n'));
        return { status: 0, stdout: options.fallback ? `Deployment complete: ${deployedUrl}` : '', stderr: '' };
      }
      throw new Error(`Unexpected wrangler call: ${args.join(' ')}`);
    });
    const url = await publishDashboard(paths, data);
    return { url, paths, envs };
  }

  it('creates a project and reports its stable url from stdout without a false warning', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { url } = await publishWith('https://583bdaa4.cache-test-dashboard.pages.dev', { fallback: true, create: true });
    expect(url).toBe('https://cache-test-dashboard.pages.dev');
    expect(logSpy.mock.calls.flat().join('\n')).not.toContain('WARNING');
  });

  it.each([
    'https://583bdaa4.cache-test-dashboard-abc.pages.dev',
    'https://cache-test-dashboard-abc.pages.dev'
  ])('reports the actual assigned subdomain and warns for %s', async (deployed) => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { url } = await publishWith(deployed);
    expect(url).toBe('https://cache-test-dashboard-abc.pages.dev');
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('WARNING: requested project name "cache-test-dashboard" was not available');
    expect(logged).toContain('https://cache-test-dashboard-abc.pages.dev');
  });

  it.each([
    'https://dashboard.example.com',
    'https://cache-test-dashboard.account.workers.dev'
  ])('preserves a non-Pages url %s without warning', async (deployed) => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { url } = await publishWith(deployed);
    expect(url).toBe(deployed);
    expect(logSpy.mock.calls.flat().join('\n')).not.toContain('WARNING');
  });

  it('keeps the deployment url for a preview that did not update production', async () => {
    const deployed = 'https://583bdaa4.cache-test-dashboard.pages.dev';
    const { url } = await publishWith(deployed, { preview: true });
    expect(url).toBe(deployed);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('uses a writable dashboard cache when the default is unwritable', async () => {
    vi.stubEnv('WRANGLER_CACHE_DIR', undefined);
    const { publishDashboard } = await import('../src/data/publish');
    const paths = await createTempPaths();
    const modules = path.join(paths.dashboardDir, 'node_modules');
    await fs.mkdir(modules);
    await fs.chmod(modules, 0o555);
    try {
      const envs: NodeJS.ProcessEnv[] = [];
      spawnSyncMock.mockImplementation((_cmd, args, opts) => {
        envs.push(opts.env);
        if (args[1] === 'whoami') return { status: 0, stdout: 'ok', stderr: '' };
        if (args[2] === 'list') return { status: 0, stdout: '[]', stderr: '' };
        if (args[2] === 'project') return { status: 0, stdout: '', stderr: '' };
        if (args[2] === 'deploy') {
          syncFs.writeFileSync(opts.env.WRANGLER_OUTPUT_FILE_PATH as string,
            JSON.stringify({ type: 'pages-deploy', url: 'https://583bdaa4.ai-agent-project.pages.dev' }));
          return { status: 0, stdout: '', stderr: '' };
        }
        throw new Error(`Unexpected wrangler call: ${args.join(' ')}`);
      });

      await publishDashboard(paths, createSampleData());
      const expected = path.join(paths.dashboardDir, '.wrangler', 'cache');
      expect(envs).toHaveLength(4);
      expect(envs[0]?.WRANGLER_CACHE_DIR).toBe(expected);
      for (const env of envs) {
        // After the first call, Wrangler's own lookup also finds this local cache.
        expect(env.WRANGLER_CACHE_DIR ?? expected).toBe(expected);
      }
      expect(syncFs.statSync(expected).isDirectory()).toBe(true);
      expect(process.env.WRANGLER_CACHE_DIR).toBeUndefined();
    } finally {
      await fs.chmod(modules, 0o755);
      await fs.rm(paths.dashboardDir, { recursive: true, force: true });
    }
  });

  it('does not override a user-provided Wrangler cache directory', async () => {
    vi.stubEnv('WRANGLER_CACHE_DIR', '/custom/wrangler-cache');
    const { paths, envs } = await publishWith('https://583bdaa4.cache-test-dashboard.pages.dev', { create: true });
    for (const env of envs) expect(env.WRANGLER_CACHE_DIR).toBe('/custom/wrangler-cache');
    expect(syncFs.existsSync(path.join(paths.dashboardDir, '.wrangler'))).toBe(false);
  });
});
