import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema, ReadResourceRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { MILESTR_VERSION } from '../version';
import { McpOperationError, TOOLS, normalizeError, parseToolInput, toolSchema } from './contract';
import type { Mode, ToolInput, ToolOutput } from './contract';

export interface McpBackend {
  mode: Mode;
  allowPublish?: boolean;
  call(name: string, input: ToolInput): Promise<ToolOutput>;
  resource(dashboardId: string, kind: 'summary' | 'data'): Promise<ToolOutput>;
}

export function createMcpServer(backend: McpBackend): Server {
  const server = new Server(
    { name: 'milestr', version: MILESTR_VERSION },
    { capabilities: { tools: {}, resources: {} } }
  );
  const available = () => Object.entries(TOOLS).filter(([name, tool]) => {
    if (tool.hostedOnly && backend.mode !== 'hosted') return false;
    if (name === 'milestr_publish_dashboard') return backend.mode === 'local' && backend.allowPublish === true;
    return true;
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: available().map(([name, tool]) => {
      const schema = toJsonSchemaCompat(toolSchema(name, backend.mode) as any);
      delete schema.$schema;
      return {
        name,
        description: tool.description,
        inputSchema: { ...schema, type: 'object' as const, additionalProperties: false },
        annotations: {
          readOnlyHint: tool.kind === 'read' && name !== 'milestr_export_dashboard',
          destructiveHint: tool.destructive === true,
          idempotentHint: tool.kind === 'read',
          openWorldHint: name === 'milestr_publish_dashboard'
        }
      };
    })
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const name = request.params.name;
      if (name === 'milestr_publish_dashboard' && !(backend.mode === 'local' && backend.allowPublish)) {
        throw new McpOperationError('FORBIDDEN', 'Publishing through MCP is disabled');
      }
      const input = parseToolInput(name, backend.mode, request.params.arguments ?? {});
      const output = await backend.call(name, input);
      const clean = JSON.parse(JSON.stringify(output)) as ToolOutput;
      return {
        content: [{ type: 'text', text: name + ' succeeded' + (clean.revision !== undefined ? ' (revision ' + clean.revision + ')' : '') }],
        structuredContent: clean
      };
    } catch (error) {
      const normalized = normalizeError(error);
      if (normalized.code === 'UNAVAILABLE' && !(error instanceof McpOperationError)) {
        console.error('[milestr mcp] ' + (error instanceof Error ? error.message : String(error)));
      }
      const payload = { error: { code: normalized.code, message: normalized.message, ...normalized.details } };
      return {
        isError: true,
        content: [{ type: 'text', text: normalized.code + ': ' + normalized.message }],
        structuredContent: payload
      };
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    const list = await backend.call('milestr_list_dashboards', { limit: 200 });
    const resources: Array<{ uri: string; name: string; mimeType: string }> = [];
    for (const d of list.dashboards as Array<{ dashboardId: string }>) {
      const id = encodeURIComponent(d.dashboardId);
      resources.push(
        { uri: 'milestr://dashboards/' + id + '/summary', name: 'Dashboard ' + d.dashboardId + ' summary', mimeType: 'application/json' },
        { uri: 'milestr://dashboards/' + id + '/data', name: 'Dashboard ' + d.dashboardId + ' data', mimeType: 'application/json' }
      );
    }
    return { resources };
  });

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: [
      { uriTemplate: 'milestr://dashboards/{dashboardId}/summary', name: 'Dashboard summary', mimeType: 'application/json' },
      { uriTemplate: 'milestr://dashboards/{dashboardId}/data', name: 'Dashboard data', mimeType: 'application/json' }
    ]
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    const match = /^milestr:\/\/dashboards\/([^/]+)\/(summary|data)$/.exec(uri);
    if (!match) throw new Error('NOT_FOUND: Unknown resource');
    try {
      const id = decodeURIComponent(match[1]!);
      const result = await backend.resource(id, match[2] as 'summary' | 'data');
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(result) }] };
    } catch (error) {
      const e = normalizeError(error);
      throw new Error(e.code + ': ' + e.message);
    }
  });

  return server;
}
