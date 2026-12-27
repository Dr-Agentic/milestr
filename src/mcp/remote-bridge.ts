import { Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { DataPaths } from '../types';
import { CliError } from '../errors';
import { normalizeServer, readLink, resolveMcpCredential } from '../cloud-cli';

export interface RemoteBridgeOptions {
  serverUrl: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function parseSseMessages(body: string): JSONRPCMessage[] {
  const out: JSONRPCMessage[] = [];
  let dataLines: string[] = [];
  const flush = () => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) out.push(...parsed);
      else out.push(parsed);
    } catch {
      // Ignore malformed SSE event data
    }
  };
  for (const line of body.split(/\r?\n/)) {
    if (line === '') {
      flush();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  flush();
  return out;
}

export async function forwardMcpMessage(
  message: JSONRPCMessage,
  options: RemoteBridgeOptions,
  protocolVersion?: string
): Promise<JSONRPCMessage[]> {
  const serverUrl = normalizeServer(options.serverUrl);
  const headers: Record<string, string> = {
    authorization: 'Bearer ' + options.token,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream'
  };
  if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion;

  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(serverUrl + '/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? 30000)
    });
  } catch (error) {
    if ('id' in message && message.id !== undefined) {
      return [{
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32000, message: 'UNAVAILABLE: Remote MCP server is unavailable' }
      }];
    }
    console.error('[milestr mcp --remote] Unavailable: ' + (error as Error).message);
    return [];
  }

  const text = await response.text();
  if (!response.ok) {
    let errMsg = 'Remote MCP request failed (' + response.status + ')';
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error?.message) {
        errMsg = (parsed.error.code ? parsed.error.code + ': ' : '') + parsed.error.message;
      }
    } catch {
      // Keep status message
    }
    if ('id' in message && message.id !== undefined) {
      return [{
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32000, message: errMsg }
      }];
    }
    console.error('[milestr mcp --remote] ' + errMsg);
    return [];
  }

  if (response.status === 202 || !text.trim()) return [];

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    return parseSseMessages(text);
  }
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

export async function startRemoteStdio(paths: DataPaths, serverArg?: string): Promise<void> {
  const link = await readLink(paths);
  const { serverUrl, token } = await resolveMcpCredential(serverArg ?? link?.serverUrl);
  if (!token) {
    throw new CliError('No MCP credential found. Set MILESTR_TOKEN to an agent or MCP OAuth token.');
  }

  const write = process.stdout.write.bind(process.stdout);
  const protocol = new Writable({
    write(chunk, encoding, callback) {
      write(chunk, encoding, callback);
    }
  });
  process.stdout.write = ((chunk: any, encoding?: any, callback?: any) => {
    return (process.stderr.write as any)(chunk, encoding, callback);
  }) as typeof process.stdout.write;
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;

  const transport = new StdioServerTransport(process.stdin, protocol);
  let protocolVersion: string | undefined;
  let chain: Promise<void> = Promise.resolve();

  transport.onmessage = (message: JSONRPCMessage) => {
    if ('method' in message && message.method === 'initialize' && message.params && typeof (message.params as any).protocolVersion === 'string') {
      protocolVersion = (message.params as any).protocolVersion;
    }
    chain = chain.then(async () => {
      const responses = await forwardMcpMessage(message, { serverUrl, token }, protocolVersion);
      for (const res of responses) {
        await transport.send(res);
      }
    }).catch((error) => {
      console.error('[milestr mcp --remote] ' + (error as Error).message);
    });
  };

  transport.onerror = (error) => {
    console.error('[milestr mcp --remote] Transport error: ' + error.message);
  };

  await transport.start();
  await new Promise<void>((resolve) => {
    process.stdin.once('end', () => {
      void chain.finally(async () => {
        await transport.close();
        resolve();
      });
    });
  });
}
