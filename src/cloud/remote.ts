import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createMcpServer } from '../mcp/server';
import type { McpBackend } from '../mcp/server';
import { readDocument } from '../mcp/contract';
import { exportDashboardHtml } from '../ui/dashboardHtml';
import { credentialFromRequest } from './auth';
import { errorResponse, fail, header, json, rejectUrlTokens } from './common';
import type { Bus, HttpRequest, HttpResponse } from './common';

export class RemoteMcpService {
  constructor(private readonly options: { bus: Bus; appOrigin: string }) {}

  async http(req: HttpRequest): Promise<HttpResponse> {
    try {
      return await this.handle(req);
    } catch (error) {
      // Match the local server: unauthenticated /mcp responses advertise OAuth resource metadata.
      const response = errorResponse(error);
      if (response.status === 401 && req.path === '/mcp') {
        response.headers['www-authenticate'] = 'Bearer resource_metadata="' + this.options.appOrigin + '/.well-known/oauth-protected-resource"';
      }
      return response;
    }
  }

  private async handle(req: HttpRequest): Promise<HttpResponse> {
    rejectUrlTokens(req);
    if (req.path !== '/mcp') return fail('NOT_FOUND', 'Route not found');
    const origin = header(req, 'origin');
    if (origin !== undefined && origin !== this.options.appOrigin) fail('FORBIDDEN', 'Origin is not allowed');
    const credential = credentialFromRequest(req, 'mcp', this.options.appOrigin);
    await this.options.bus.invoke('mcp', 'auth', 'verify', { credential });

    if (req.method.toUpperCase() !== 'POST') {
      return json(405, { error: { code: 'VALIDATION_ERROR', message: 'Method not allowed' } }, { allow: 'POST' });
    }

    const bus = this.options.bus;
    const backend: McpBackend = {
      mode: 'hosted',
      call: (name, input) => bus.invoke('mcp', 'dashboards', 'execute', { credential, name, input }),
      resource: async (dashboardId, kind) => {
        const snapshot = await bus.invoke('mcp', 'dashboards', 'snapshot', { credential, dashboardId });
        return kind === 'data'
          ? { dashboardId, revision: snapshot.revision, data: snapshot.data }
          : readDocument(snapshot.data, dashboardId, snapshot.revision, 'milestr_get_dashboard', {});
      }
    };

    const server = createMcpServer(backend);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined as any,
      enableJsonResponse: true
    });
    try {
      await server.connect(transport);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers ?? {})) {
        if (v !== undefined && ['content-type', 'accept', 'mcp-protocol-version'].includes(k.toLowerCase())) headers.set(k, v);
      }
      const request = new Request(this.options.appOrigin + '/mcp', {
        method: 'POST', headers, body: req.body ?? ''
      });
      const response = await transport.handleRequest(request);
      const outHeaders: Record<string, string> = { 'cache-control': 'private, no-store' };
      response.headers.forEach((value, key) => {
        if (key !== 'cache-control') outHeaders[key] = value;
      });
      return { status: response.status, headers: outHeaders, body: await response.text() };
    } finally {
      await server.close();
    }
  }
}

export class RenderingService {
  constructor(private readonly options: { bus: Bus; appOrigin: string }) {}

  async http(req: HttpRequest): Promise<HttpResponse> {
    rejectUrlTokens(req);
    const shareMatch = /^\/share\/([A-Za-z0-9_-]{16,500})$/.exec(req.path);
    if (shareMatch) {
      if (req.method.toUpperCase() !== 'GET') {
        return json(405, { error: { code: 'VALIDATION_ERROR', message: 'Method not allowed' } }, { allow: 'GET' });
      }
      const snapshot = await this.options.bus.invoke('rendering', 'dashboards', 'resolveShareLink', {
        token: shareMatch[1]
      });
      return {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'private, no-store',
          'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-scripts",
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'x-robots-tag': 'noindex, nofollow'
        },
        body: exportDashboardHtml(snapshot.data)
      };
    }
    const match = /^\/view\/([A-Za-z0-9-]+)$/.exec(req.path);
    if (!match) return fail('NOT_FOUND', 'Route not found');
    if (req.method.toUpperCase() !== 'POST') {
      return json(405, { error: { code: 'VALIDATION_ERROR', message: 'Submit a viewing ticket with POST' } }, { allow: 'POST' });
    }
    const origin = header(req, 'origin');
    if (origin !== undefined && origin !== this.options.appOrigin) fail('FORBIDDEN', 'Origin is not allowed');
    const type = (header(req, 'content-type') ?? '').toLowerCase();
    let ticket: unknown;
    if (type.startsWith('application/x-www-form-urlencoded')) {
      ticket = new URLSearchParams(req.body ?? '').get('ticket');
    } else if (type.startsWith('application/json')) {
      try {
        ticket = JSON.parse(req.body ?? '{}').ticket;
      } catch {
        return fail('VALIDATION_ERROR', 'Invalid viewing request');
      }
    } else {
      return fail('VALIDATION_ERROR', 'Unsupported content type');
    }
    const snapshot = await this.options.bus.invoke('rendering', 'dashboards', 'consumeViewTicket', {
      ticket, dashboardId: match[1]
    });
    return {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'private, no-store',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-scripts",
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'x-robots-tag': 'noindex, nofollow'
      },
      body: exportDashboardHtml(snapshot.data)
    };
  }
}
