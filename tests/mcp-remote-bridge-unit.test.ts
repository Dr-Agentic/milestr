import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePaths } from '../src/data/config';
import { forwardMcpMessage } from '../src/mcp/remote-bridge';

const transportInstances: any[] = [];

vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => {
  return {
    StdioServerTransport: class MockStdioServerTransport {
      onmessage?: (msg: any) => void;
      onerror?: (err: Error) => void;
      sent: any[] = [];
      started = false;
      closed = false;
      constructor(public stdin: any, public stdout: any) {
        transportInstances.push(this);
      }
      async start() { this.started = true; }
      async send(msg: any) { this.sent.push(msg); }
      async close() { this.closed = true; }
    }
  };
});

describe('remote-bridge unit tests', () => {
  const savedEnv = { ...process.env };
  const savedFetch = globalThis.fetch;
  let tempDir: string;

  beforeEach(async () => {
    transportInstances.length = 0;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'milestr-rb-unit-'));
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'xdg');
  });

  afterEach(async () => {
    process.env = { ...savedEnv };
    globalThis.fetch = savedFetch;
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('parses SSE responses, JSON arrays, 202 empty responses, and error payloads', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    // SSE with multiple events, array payload, malformed data, and empty lines
    const sseBody = [
      'event: message',
      'data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}',
      '',
      'data: [{"jsonrpc":"2.0","id":2,"result":{"ok":2}}]',
      '',
      'data: {not-json}',
      '',
      'data:   ',
      ''
    ].join('\r\n');

    const res1 = await forwardMcpMessage(
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      {
        serverUrl: 'http://127.0.0.1:8787',
        token: 'tok',
        fetchImpl: async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
      '2025-06-18'
    );
    expect(res1).toHaveLength(2);

    // JSON array response
    const res2 = await forwardMcpMessage(
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      {
        serverUrl: 'http://127.0.0.1:8787',
        token: 'tok',
        fetchImpl: async () => new Response(JSON.stringify([{ jsonrpc: '2.0', id: 2, result: {} }]), {
          status: 200, headers: { 'content-type': 'application/json' }
        })
      }
    );
    expect(res2).toHaveLength(1);

    // 202 empty response
    const res3 = await forwardMcpMessage(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      {
        serverUrl: 'http://127.0.0.1:8787',
        token: 'tok',
        fetchImpl: async () => new Response('', { status: 202 })
      }
    );
    expect(res3).toEqual([]);

    // Non-OK JSON error with code+message for notification (no id)
    const res4 = await forwardMcpMessage(
      { jsonrpc: '2.0', method: 'notifications/ping' },
      {
        serverUrl: 'http://127.0.0.1:8787',
        token: 'tok',
        fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'denied' } }), { status: 403 })
      }
    );
    expect(res4).toEqual([]);
    expect(errSpy).toHaveBeenCalledWith('[milestr mcp --remote] FORBIDDEN: denied');

    // Non-OK plain text error for request with id
    const res5 = await forwardMcpMessage(
      { jsonrpc: '2.0', id: 5, method: 'ping' },
      {
        serverUrl: 'http://127.0.0.1:8787',
        token: 'tok',
        fetchImpl: async () => new Response('plain error', { status: 502 })
      }
    );
    expect(res5[0]).toMatchObject({ id: 5, error: { code: -32000, message: 'Remote MCP request failed (502)' } });

    // Network failure for notification (no id)
    const res6 = await forwardMcpMessage(
      { jsonrpc: '2.0', method: 'notifications/ping' },
      {
        serverUrl: 'http://127.0.0.1:8787',
        token: 'tok',
        fetchImpl: async () => { throw new Error('conn refused'); }
      }
    );
    expect(res6).toEqual([]);
    expect(errSpy).toHaveBeenCalledWith('[milestr mcp --remote] Unavailable: conn refused');
  });

  it('runs startRemoteStdio in-process, forwards messages, and closes on stdin end', async () => {
    const savedStdoutWrite = process.stdout.write;
    const savedLog = console.log;
    const savedInfo = console.info;
    const savedDebug = console.debug;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as any);

    const { startRemoteStdio } = await import('../src/mcp/remote-bridge');
    const paths = resolvePaths(tempDir);

    // Missing server / token throws
    delete process.env.MILESTR_TOKEN;
    delete process.env.MILESTR_CLOUD_URL;
    await expect(startRemoteStdio(paths)).rejects.toThrow();

    process.env.MILESTR_TOKEN = 'agent-tok';
    let seenProto: string | null = null;
    globalThis.fetch = (async (_url: any, init: any) => {
      seenProto = (init?.headers as any)?.['mcp-protocol-version'] ?? null;
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }) as any;

    let endCb: (() => void) | undefined;
    const onceSpy = vi.spyOn(process.stdin, 'once').mockImplementation(((ev: string, cb: any) => {
      if (ev === 'end') endCb = cb;
      return process.stdin;
    }) as any);

    try {
      const done = startRemoteStdio(paths, 'http://127.0.0.1:8787');
      await new Promise((r) => setTimeout(r, 20));
      const t = transportInstances[0];
      expect(t?.started).toBe(true);

      // Write to redirected stdout to cover wrapper
      process.stdout.write('redirected');
      expect(stderrSpy).toHaveBeenCalled();

      // Send initialize then a normal request
      t.onmessage?.({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
      t.onmessage?.({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      t.onerror?.(new Error('socket glitch'));
      expect(errSpy).toHaveBeenCalledWith('[milestr mcp --remote] Transport error: socket glitch');

      await new Promise((r) => setTimeout(r, 30));
      expect(seenProto).toBe('2025-06-18');
      expect(t.sent).toHaveLength(2);

      // Trigger transport.send failure to cover catch branch
      t.send = async () => { throw new Error('send failed'); };
      t.onmessage?.({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
      await new Promise((r) => setTimeout(r, 20));
      expect(errSpy).toHaveBeenCalledWith('[milestr mcp --remote] send failed');

      endCb?.();
      await done;
      expect(t.closed).toBe(true);
      expect(onceSpy).toHaveBeenCalledWith('end', expect.any(Function));
    } finally {
      process.stdout.write = savedStdoutWrite;
      console.log = savedLog;
      console.info = savedInfo;
      console.debug = savedDebug;
    }
  });
});
