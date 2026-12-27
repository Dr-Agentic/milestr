import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalPlatform, startLocalServers } from '../src/cloud/local';
import { browserLogin } from '../src/cloud-cli';
import { randomToken, sha256 } from '../src/cloud/common';

const root = path.resolve(__dirname, '..');

async function followLocalBrowserFlow(authorizeUrl: string, decision: 'approve' | 'deny' = 'approve'): Promise<{ status: number; body: string }> {
  let cookie = '';
  const extractCookie = (res: Response) => {
    const raw = (res.headers as any).getSetCookie?.() as string[] | undefined;
    const list = raw ?? (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : []);
    const map = new Map<string, string>();
    if (cookie) {
      for (const pair of cookie.split('; ')) {
        const [k, ...rest] = pair.split('=');
        if (k) map.set(k, rest.join('='));
      }
    }
    for (const c of list) {
      const first = c.split(';')[0]!;
      const eq = first.indexOf('=');
      if (eq > 0) {
        const k = first.slice(0, eq);
        const v = first.slice(eq + 1);
        if (v) map.set(k, v);
        else map.delete(k);
      }
    }
    cookie = [...map.entries()].map(([k, v]) => k + '=' + v).join('; ');
  };

  // 1. Visit /auth/cli/authorize (unauthenticated) -> 302 to /auth/google?return_to=...
  const r1 = await fetch(authorizeUrl, { redirect: 'manual' });
  expect(r1.status).toBe(302);
  const googleStart = r1.headers.get('location')!;
  expect(googleStart).toContain('/auth/google?return_to=');

  // 2. Visit /auth/google -> 302 to /local-oidc/authorize + login binding cookie
  const r2 = await fetch(googleStart, { redirect: 'manual' });
  expect(r2.status).toBe(302);
  extractCookie(r2);
  const idpUrl = r2.headers.get('location')!;
  expect(idpUrl).toContain('/local-oidc/authorize');

  // 3. Load fake IdP page and click "Sign in as Alice"
  const r3 = await fetch(idpUrl);
  expect(r3.status).toBe(200);
  const idpHtml = await r3.text();
  const match = /href="([^"]+)">Sign in as Alice</.exec(idpHtml);
  expect(match).toBeTruthy();
  const callbackUrl = match![1]!.replace(/&amp;/g, '&');

  // 4. Hit /auth/google/callback -> 302 back to /auth/cli/authorize?... with session cookie
  const r4 = await fetch(callbackUrl, { redirect: 'manual', headers: { cookie } });
  expect(r4.status).toBe(302);
  extractCookie(r4);
  const backToAuthorize = r4.headers.get('location')!;
  expect(backToAuthorize).toContain('/auth/cli/authorize?');

  // 5. Load consent page
  const r5 = await fetch(backToAuthorize, { headers: { cookie } });
  expect(r5.status).toBe(200);
  const consentHtml = await r5.text();
  expect(consentHtml).toContain('Approve Milestr CLI sign-in');

  const inputVal = (name: string) => {
    const m = new RegExp('name="' + name + '" value="([^"]*)"').exec(consentHtml);
    if (!m) throw new Error('Missing hidden input: ' + name);
    return m[1]!.replace(/&amp;/g, '&');
  };

  // 6. Submit consent form
  const origin = new URL(authorizeUrl).origin;
  const form = new URLSearchParams({
    _csrf: inputVal('_csrf'),
    redirect_uri: inputVal('redirect_uri'),
    state: inputVal('state'),
    code_challenge: inputVal('code_challenge'),
    code_challenge_method: inputVal('code_challenge_method'),
    decision
  });
  const r6 = await fetch(origin + '/auth/cli/authorize', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      cookie,
      origin,
      'content-type': 'application/x-www-form-urlencoded'
    },
    body: form.toString()
  });
  expect(r6.status).toBe(302);
  const loopbackUrl = r6.headers.get('location')!;
  expect(loopbackUrl).toContain('http://127.0.0.1:');

  // 7. Follow redirect to CLI loopback server
  const r7 = await fetch(loopbackUrl);
  return { status: r7.status, body: await r7.text() };
}

describe('Browser-based CLI OAuth login', () => {
  let tempDir: string;
  let servers: Awaited<ReturnType<typeof startLocalServers>>;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-login-'));
    const platform = createLocalPlatform({ dataDir: path.join(tempDir, 'cloud') });
    servers = await startLocalServers(platform);
  });

  afterAll(async () => {
    await servers?.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('completes browser PKCE login via CLI subprocess, stores 0600 credentials, and never prints tokens', async () => {
    const xdg = path.join(tempDir, 'xdg-cli');
    const child = spawn(
      process.execPath,
      [path.join(root, 'node_modules/tsx/dist/cli.mjs'), path.join(root, 'src/index.ts'), 'login', '--server', servers.appOrigin, '--no-browser'],
      {
        cwd: tempDir,
        env: { ...process.env, XDG_CONFIG_HOME: xdg, MILESTR_TOKEN: '', MILESTR_CLOUD_URL: '' }
      }
    );

    let stdout = '';
    let stderr = '';
    let browserStarted = false;
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      const urlMatch = /(http:\/\/127\.0\.0\.1:\d+\/auth\/cli\/authorize\?[^\s]+)/.exec(stderr);
      if (urlMatch && !browserStarted) {
        browserStarted = true;
        void followLocalBrowserFlow(urlMatch[1]!, 'approve');
      }
    });

    const exitCode = await new Promise<number | null>((resolve) => child.on('close', resolve));
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.serverUrl).toBe(servers.appOrigin);
    expect(parsed.displayName).toBe('Alice');
    expect(parsed.type).toBe('cli');

    // Verify credentials file permissions and content
    const credPath = path.join(xdg, 'milestr', 'credentials.json');
    const stat = await fs.stat(credPath);
    expect(stat.mode & 0o777).toBe(0o600);
    const creds = JSON.parse(await fs.readFile(credPath, 'utf8'));
    const savedToken = creds.servers[servers.appOrigin];
    expect(savedToken).toMatch(/^mls_cli_/);
    expect(stdout).not.toContain(savedToken);
    expect(stderr).not.toContain(savedToken);

    // Verify whoami works with stored credentials
    const whoami = await new Promise<{ status: number | null; stdout: string }>((resolve) => {
      const c = spawn(
        process.execPath,
        [path.join(root, 'node_modules/tsx/dist/cli.mjs'), path.join(root, 'src/index.ts'), 'whoami'],
        { cwd: tempDir, env: { ...process.env, XDG_CONFIG_HOME: xdg, MILESTR_TOKEN: '', MILESTR_CLOUD_URL: '' } }
      );
      let out = '';
      c.stdout.on('data', (d) => { out += String(d); });
      c.on('close', (status) => resolve({ status, stdout: out }));
    });
    expect(whoami.status).toBe(0);
    expect(JSON.parse(whoami.stdout).displayName).toBe('Alice');
  }, 30000);

  it('rejects canceled browser login cleanly', async () => {
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'xdg-deny');
    try {
      await expect(
        browserLogin(servers.appOrigin, {
          open: false,
          timeoutMs: 10000,
          onAuthorizeUrl: (url) => { void followLocalBrowserFlow(url, 'deny'); }
        })
      ).rejects.toThrow(/access_denied/);
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
  });

  it('enforces loopback redirect_uri, PKCE verifier, and single-use authorization codes', async () => {
    const verifier = randomToken();
    const challenge = Buffer.from(sha256(verifier), 'hex').toString('base64url');
    const state = randomToken();

    // Non-loopback redirect_uri must be rejected
    const badRedirect = await fetch(
      servers.appOrigin + '/auth/cli/authorize?' + new URLSearchParams({
        redirect_uri: 'https://evil.example/callback',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256'
      })
    );
    expect(badRedirect.status).toBe(400);

    // Get a real authorization code without exchanging it via loopback
    const redirectUri = 'http://127.0.0.1:45555/callback';
    const startUrl = servers.appOrigin + '/auth/cli/authorize?' + new URLSearchParams({
      redirect_uri: redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256'
    });
    const r1 = await fetch(startUrl, { redirect: 'manual' });
    const r2 = await fetch(r1.headers.get('location')!, { redirect: 'manual' });
    const loginCookie = r2.headers.get('set-cookie')!.split(';')[0]!;
    const r3 = await fetch(r2.headers.get('location')!);
    const idpHtml = await r3.text();
    const cbUrl = /href="([^"]+)">Sign in as Alice</.exec(idpHtml)![1]!.replace(/&amp;/g, '&');
    const r4 = await fetch(cbUrl, { redirect: 'manual', headers: { cookie: loginCookie } });
    const sessionCookie = ((r4.headers as any).getSetCookie?.() as string[] ?? [r4.headers.get('set-cookie')!])
      .find((c) => c.startsWith('__Host-milestr_session='))!.split(';')[0]!;
    const r5 = await fetch(r4.headers.get('location')!, { headers: { cookie: sessionCookie } });
    const html = await r5.text();
    const csrf = /name="_csrf" value="([^"]*)"/.exec(html)![1]!;

    // Wrong CSRF must fail
    const badCsrf = await fetch(servers.appOrigin + '/auth/cli/authorize', {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: sessionCookie, origin: servers.appOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: 'wrong', redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256', decision: 'approve' }).toString()
    });
    expect(badCsrf.status).toBe(403);

    // Valid approval -> code
    const approved = await fetch(servers.appOrigin + '/auth/cli/authorize', {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: sessionCookie, origin: servers.appOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf, redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256', decision: 'approve' }).toString()
    });
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
    expect(code).toMatch(/^mls_code_/);

    // Wrong verifier consumes code and fails
    const wrongVerifier = await fetch(servers.appOrigin + '/auth/cli/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: randomToken() })
    });
    expect(wrongVerifier.status).toBe(401);

    // Replaying the same code with the right verifier must still fail (single-use)
    const replay = await fetch(servers.appOrigin + '/auth/cli/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier })
    });
    expect(replay.status).toBe(401);
  });
});
