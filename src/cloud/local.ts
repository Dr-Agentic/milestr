import http from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { AuthService } from './auth';
import { DashboardService } from './dashboards';
import { RemoteMcpService, RenderingService } from './remote';
import { LocalDynamoStore, LocalObjectStore } from './local-storage';
import { errorResponse, fail, json, withTimeout } from './common';
import type { Bus, Envelope, HttpRequest, HttpResponse, ServiceName } from './common';
import type { OidcProvider } from './oidc';

export interface FakeUser {
  sub: string;
  email: string;
  name: string;
  emailVerified?: boolean;
}

/** Local OpenID Connect provider used only for development and tests. */
export class FakeOidcProvider {
  private keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  private codes = new Map<string, { user: FakeUser; nonce: string; challenge: string; redirectUri: string }>();
  readonly issuer = 'http://127.0.0.1/fake-oidc';
  readonly clientId = 'milestr-local';

  constructor(private now: () => number = Date.now) {}

  authorize(authorizationUrl: string, user: FakeUser): string {
    const url = new URL(authorizationUrl);
    const code = randomBytes(24).toString('base64url');
    this.codes.set(code, {
      user,
      nonce: url.searchParams.get('nonce') ?? '',
      challenge: url.searchParams.get('code_challenge') ?? '',
      redirectUri: url.searchParams.get('redirect_uri') ?? ''
    });
    const callback = new URL(url.searchParams.get('redirect_uri')!);
    callback.searchParams.set('code', code);
    callback.searchParams.set('state', url.searchParams.get('state') ?? '');
    return callback.toString();
  }

  provider(appOrigin: string): OidcProvider {
    return {
      issuer: this.issuer,
      authorizationEndpoint: appOrigin + '/local-oidc/authorize',
      tokenEndpoint: this.issuer + '/token',
      clientId: this.clientId,
      redirectUri: appOrigin + '/auth/google/callback',
      keys: async () => [{ ...this.keys.publicKey.export({ format: 'jwk' }), kid: 'local-key' }],
      fetch: async (_input, init) => {
        const params = new URLSearchParams(String(init?.body ?? ''));
        const code = params.get('code') ?? '';
        const saved = this.codes.get(code);
        this.codes.delete(code);
        if (!saved) return new Response('{}', { status: 400 });
        const verifier = params.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (challenge !== saved.challenge || params.get('redirect_uri') !== saved.redirectUri) {
          return new Response('{}', { status: 400 });
        }
        const seconds = Math.floor(this.now() / 1000);
        const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
        const head = encode({ alg: 'RS256', kid: 'local-key', typ: 'JWT' });
        const payload = encode({
          iss: this.issuer, aud: this.clientId, sub: 'cognito-' + saved.user.sub,
          token_use: 'id', iat: seconds, exp: seconds + 300, auth_time: seconds,
          nonce: saved.nonce, email: saved.user.email,
          email_verified: saved.user.emailVerified ?? true, name: saved.user.name,
          identities: [{ providerName: 'Google', userId: saved.user.sub }]
        });
        const signature = sign('RSA-SHA256', Buffer.from(head + '.' + payload), this.keys.privateKey).toString('base64url');
        return new Response(JSON.stringify({ id_token: head + '.' + payload + '.' + signature }), {
          status: 200, headers: { 'content-type': 'application/json' }
        });
      }
    };
  }
}

export interface LocalPlatformOptions {
  directory?: string;
  appOrigin?: string;
  now?: () => number;
  allowedEmails?: string[];
  rateLimit?: number;
  dashboardQuota?: number;
}

export function createLocalPlatform(options: LocalPlatformOptions = {}) {
  const db = new LocalDynamoStore(options.directory);
  const objects = new LocalObjectStore(options.directory);
  const now = options.now ?? Date.now;
  const oidc = new FakeOidcProvider(now);
  const state = { appOrigin: options.appOrigin ?? 'http://127.0.0.1:8787' };

  type Handler = { internal?: (caller: ServiceName, envelope: Envelope) => Promise<any> };
  const handlers: Partial<Record<ServiceName, Handler>> = {};
  const allowed: Record<string, ServiceName[]> = {
    auth: ['dashboards', 'mcp', 'rendering'],
    dashboards: ['auth', 'mcp', 'rendering']
  };
  const bus: Bus = {
    async invoke(caller, target, operation, payload) {
      if (!allowed[target]?.includes(caller)) return fail('FORBIDDEN', 'Internal caller is not allowed');
      const handler = handlers[target]?.internal;
      if (!handler) return fail('UNAVAILABLE', 'Service is unavailable');
      const envelope: Envelope = structuredClone({ version: 1, operation, payload });
      const result = await withTimeout(handler.call(handlers[target], caller, envelope), target === 'auth' ? 5000 : 15000);
      return structuredClone(result);
    }
  };

  const baseProvider = oidc.provider(state.appOrigin);
  const provider = {
    ...baseProvider,
    get authorizationEndpoint() { return state.appOrigin + '/local-oidc/authorize'; },
    get redirectUri() { return state.appOrigin + '/auth/google/callback'; }
  };
  const auth = new AuthService({
    db, bus, oidc: provider,
    get appOrigin() { return state.appOrigin; },
    allowedEmails: options.allowedEmails ?? ['alice@example.test', 'bob@example.test'],
    now,
    ...(options.rateLimit !== undefined ? { rateLimit: options.rateLimit } : {})
  });
  const dashboards = new DashboardService({
    db, objects, bus,
    get appOrigin() { return state.appOrigin; },
    now,
    ...(options.dashboardQuota !== undefined ? { dashboardQuota: options.dashboardQuota } : {}),
    ...(options.rateLimit !== undefined ? { rateLimit: options.rateLimit * 4 } : {})
  });
  const mcp = new RemoteMcpService({ bus, get appOrigin() { return state.appOrigin; } });
  const rendering = new RenderingService({ bus, get appOrigin() { return state.appOrigin; } });
  handlers.auth = auth;
  handlers.dashboards = dashboards;

  async function app(req: HttpRequest): Promise<HttpResponse> {
    try {
      const origin = Object.entries(req.headers ?? {}).find(([k]) => k.toLowerCase() === 'origin')?.[1];
      if (origin !== undefined && origin !== state.appOrigin) return fail('FORBIDDEN', 'Origin is not allowed');
      if (req.path === '/mcp') return await mcp.http(req);
      if (req.path.startsWith('/auth/') || req.path.startsWith('/oauth/') || req.path.startsWith('/.well-known/') || req.path === '/api/v1/me' || req.path.startsWith('/api/v1/me/') ||
          req.path === '/api/v1/agents' || req.path.startsWith('/api/v1/agents/') ||
          req.path === '/api/v1/sessions' || req.path.startsWith('/api/v1/sessions/')) {
        return await auth.http(req);
      }
      if (req.path.startsWith('/api/v1/')) return await dashboards.http(req);
      return json(404, { error: { code: 'NOT_FOUND', message: 'Route not found' } });
    } catch (error) {
      const response = errorResponse(error);
      if (response.status === 401 && req.path === '/mcp') response.headers['www-authenticate'] = 'Bearer resource_metadata="' + state.appOrigin + '/.well-known/oauth-protected-resource"';
      return response;
    }
  }

  async function view(req: HttpRequest): Promise<HttpResponse> {
    try {
      return await rendering.http(req);
    } catch (error) {
      return errorResponse(error);
    }
  }

  return { db, objects, bus, oidc, auth, dashboards, mcp, rendering, app, view, state };
}

export type LocalPlatform = ReturnType<typeof createLocalPlatform>;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 3 * 1024 * 1024) throw new Error('Request body is too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: http.ServerResponse, response: HttpResponse): void {
  res.writeHead(response.status, {
    ...response.headers,
    ...(response.cookies ? { 'set-cookie': response.cookies } : {})
  });
  res.end(response.body);
}

export async function startLocalServers(platform: LocalPlatform, ports: { app?: number; view?: number } = {}) {
  const users: FakeUser[] = [
    { sub: 'alice', email: 'alice@example.test', name: 'Alice' },
    { sub: 'bob', email: 'bob@example.test', name: 'Bob' }
  ];
  let viewOrigin = '';

  const handle = (view: boolean): http.RequestListener => async (req, res) => {
    try {
      const origin = view ? viewOrigin : platform.state.appOrigin;
      const url = new URL(req.url ?? '/', origin);
      if (req.headers.host !== new URL(origin).host) {
        send(res, json(403, { error: { code: 'FORBIDDEN', message: 'Invalid host' } }));
        return;
      }
      const body = await readBody(req);
      if (!view && url.pathname === '/local-oidc/authorize' && req.method === 'GET') {
        const links = users.map((user) => '<li><a href="' + escapeHtml(platform.oidc.authorize(url.toString(), user)) +
          '">Sign in as ' + escapeHtml(user.name) + '</a></li>').join('');
        send(res, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          body: '<!doctype html><title>Local sign-in</title><h1>Local development sign-in</h1><ul>' + links + '</ul>' });
        return;
      }
      const dashboardPage = /^\/dashboards\/([A-Za-z0-9-]+)$/.exec(url.pathname);
      if (!view && (url.pathname === '/' || dashboardPage) && req.method === 'GET') {
        send(res, {
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
            'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action " + viewOrigin
          },
          body: accountPage(viewOrigin, dashboardPage?.[1] ?? '')
        });
        return;
      }
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string') headers[key] = value;
      const request = { method: req.method ?? 'GET', path: url.pathname, query: Object.fromEntries(url.searchParams), headers, body };
      send(res, await (view ? platform.view(request) : platform.app(request)));
    } catch {
      if (!res.headersSent) send(res, json(400, { error: { code: 'VALIDATION_ERROR', message: 'Invalid request' } }));
      else res.end();
    }
  };

  const appServer = http.createServer(handle(false));
  const viewServer = http.createServer(handle(true));
  const listen = (server: http.Server, port: number) => new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
  const appPort = await listen(appServer, ports.app ?? 0);
  const viewPort = await listen(viewServer, ports.view ?? 0);
  platform.state.appOrigin = 'http://127.0.0.1:' + appPort;
  viewOrigin = 'http://127.0.0.1:' + viewPort;

  return {
    appOrigin: platform.state.appOrigin,
    viewOrigin,
    close: async () => {
      await Promise.all([appServer, viewServer].map((server) => new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })));
    }
  };
}

function accountPage(viewOrigin: string, dashboardId: string): string {
  const script = [
    'let csrf="";',
    'const $=id=>document.getElementById(id);',
    'async function api(path,method="GET",body){const r=await fetch(path,{method,headers:{"content-type":"application/json","x-csrf-token":csrf},body:body===undefined?undefined:JSON.stringify(body)});const d=await r.json();if(!r.ok)throw new Error(d.error?.message||r.status);return d;}',
    'async function openView(id){const t=await api("/api/v1/dashboards/"+id+"/view-tickets","POST",{});const f=document.createElement("form");f.method="POST";f.action=viewOrigin+"/view/"+id;f.target="_blank";const i=document.createElement("input");i.type="hidden";i.name="ticket";i.value=t.ticket;f.append(i);document.body.append(f);f.submit();f.remove();}',
    'function button(label,fn){const b=document.createElement("button");b.textContent=label;b.onclick=()=>fn().catch(show);return b;}',
    'function show(e){$("status").textContent=String(e.message||e);}',
    'async function refresh(){',
    'const me=await api("/api/v1/me");csrf=me.csrfToken||"";$("status").textContent=JSON.stringify(me,null,2);',
    'const ds=(await api("/api/v1/dashboards")).dashboards;$("dashboards").replaceChildren();$("agentDashboard").replaceChildren();',
    'for(const d of ds){const li=document.createElement("li");li.textContent=d.title+" ("+d.role+", revision "+d.revision+") ";li.append(button("Open",()=>openView(d.dashboardId)));',
    'if(d.role==="owner")li.append(button("Trash",async()=>{if(confirm("Move dashboard to trash?")){await api("/api/v1/dashboards/"+d.dashboardId,"DELETE");await refresh();}}));',
    '$("dashboards").append(li);const o=document.createElement("option");o.value=d.dashboardId;o.textContent=d.title;$("agentDashboard").append(o);}',
    'const agents=(await api("/api/v1/agents")).agents;$("agents").replaceChildren();',
    'for(const a of agents){const div=document.createElement("div");div.textContent=a.name+(a.disabledAt?" (revoked)":"");if(!a.disabledAt)div.append(button("Revoke",async()=>{await api("/api/v1/agents/"+a.agentId,"DELETE");await refresh();}));$("agents").append(div);}',
    'const sessions=(await api("/api/v1/sessions")).sessions;$("sessions").replaceChildren();',
    'for(const s of sessions.filter(s=>!s.revokedAt)){const div=document.createElement("div");div.textContent=s.type+" "+s.createdAt+" ";div.append(button("Sign out",async()=>{await api("/api/v1/sessions/"+s.sessionId,"DELETE");await refresh();}));$("sessions").append(div);}',
    '}',
    '$("create").onsubmit=async e=>{e.preventDefault();try{await api("/api/v1/dashboards","POST",{title:$("title").value,idempotencyKey:crypto.randomUUID()});await refresh();}catch(e){show(e)}};',
    '$("profile").onsubmit=async e=>{e.preventDefault();try{await api("/api/v1/me","PATCH",{displayName:$("displayName").value});await refresh();}catch(e){show(e)}};',
    '$("agent").onsubmit=async e=>{e.preventDefault();try{const id=$("agentDashboard").value;const a=await api("/api/v1/agents","POST",{name:$("agentName").value,grants:id?[{dashboardId:id,permissions:$("agentWrite").checked?["read","write"]:["read"]}]:[]});await refresh();$("status").textContent="Agent token (shown once): "+a.token;}catch(e){show(e)}};',
    '$("logout").onclick=()=>api("/auth/logout","POST",{}).then(()=>location.reload()).catch(show);',
    'refresh().then(()=>{if(initial)document.body.append(button("Open selected dashboard",()=>openView(initial)));}).catch(show);'
  ].join('\n');
  return '<!doctype html><html><head><meta charset="utf-8"><title>Milestr local</title></head><body>' +
    '<h1>Milestr local development</h1><p><a href="/auth/google">Sign in</a> <button id="logout">Sign out</button></p>' +
    '<pre id="status"></pre><form id="profile"><input id="displayName" placeholder="Display name" required><button>Save name</button></form>' +
    '<form id="create"><input id="title" placeholder="Dashboard title" required><button>Create dashboard</button></form>' +
    '<ul id="dashboards"></ul><h2>Agents</h2><form id="agent"><input id="agentName" placeholder="Agent name" required>' +
    '<select id="agentDashboard"></select><label><input type="checkbox" id="agentWrite"> Write</label><button>Create agent</button></form>' +
    '<div id="agents"></div><h2>Sessions</h2><div id="sessions"></div>' +
    '<script>const viewOrigin=' + JSON.stringify(viewOrigin) + ';const initial=' + JSON.stringify(dashboardId) + ';' +
    script + '</script></body></html>';
}
