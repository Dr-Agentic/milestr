import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  AwsDynamoStore,
  AwsLambdaBus,
  AwsObjectStore,
  awsTableNames,
  lambdaHandler
} from '../src/cloud/aws';
import { TABLES, TransactionCanceled, sha256 } from '../src/cloud/common';
import { McpOperationError } from '../src/mcp/contract';

describe('AwsDynamoStore', () => {
  it('supports get, query, queryIndex, scan with pagination and table name mapping', async () => {
    const sent: any[] = [];
    const realClient = new DynamoDBClient({ region: 'us-west-2', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    const store = new AwsDynamoStore({ [TABLES.auth]: 'custom-auth' }, realClient);
    vi.spyOn((store as any).client, 'send').mockImplementation(async (cmd: any) => {
        sent.push(cmd);
        const name = cmd.constructor.name;
        if (name === 'GetCommand') {
          return { Item: { pk: 'p1', sk: 's1', val: 1 } };
        }
        if (name === 'QueryCommand') {
          if (cmd.input.ExclusiveStartKey) {
            return { Items: [{ pk: 'p1', sk: 's2' }] };
          }
          return { Items: [{ pk: 'p1', sk: 's1' }], LastEvaluatedKey: { pk: 'p1', sk: 's1' } };
        }
        if (name === 'ScanCommand') {
          if (cmd.input.ExclusiveStartKey) {
            return { Items: [{ pk: 'p2', sk: 's2' }] };
          }
          return { Items: [{ pk: 'p1', sk: 's1' }], LastEvaluatedKey: { pk: 'p1', sk: 's1' } };
        }
        return {};
      });
    expect(await store.get(TABLES.auth, 'p1', 's1')).toEqual({ pk: 'p1', sk: 's1', val: 1 });
    expect(sent[0].input.TableName).toBe('custom-auth');

    const q1 = await store.query('unmapped', 'p1', 'pre#');
    expect(q1).toHaveLength(2);
    expect(sent[1].input.TableName).toBe('unmapped');
    expect(sent[1].input.KeyConditionExpression).toContain('begins_with');

    const q2 = await store.query(TABLES.auth, 'p1');
    expect(q2).toHaveLength(2);
    expect(sent[3].input.KeyConditionExpression).toBe('#pk = :pk');

    const qi = await store.queryIndex(TABLES.auth, 'g1');
    expect(qi).toHaveLength(2);
    expect(sent[5].input.IndexName).toBe('gsi1');

    const sc = await store.scan(TABLES.auth);
    expect(sc).toHaveLength(2);
  });

  it('builds TransactWrite items for all condition types and maps errors', async () => {
    let lastCmd: any;
    let nextError: any = null;
    const realClient = new DynamoDBClient({ region: 'us-west-2', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    const store = new AwsDynamoStore({}, realClient);
    vi.spyOn((store as any).client, 'send').mockImplementation(async (cmd: any) => {
        lastCmd = cmd;
        if (nextError) {
          const e = nextError;
          nextError = null;
          throw e;
        }
        return {};
      });
    await store.transact([
      { kind: 'put', table: 't', item: { pk: '1', sk: '1' }, condition: { type: 'absent' } },
      { kind: 'put', table: 't', item: { pk: '2', sk: '2' }, condition: { type: 'exists' } },
      { kind: 'put', table: 't', item: { pk: '3', sk: '3' }, condition: { type: 'expiredOrAbsent', field: 'exp', now: 100 } },
      { kind: 'put', table: 't', item: { pk: '4', sk: '4' }, condition: { type: 'equals', values: { rev: 1, deleted: null } } },
      { kind: 'put', table: 't', item: { pk: '5', sk: '5' }, condition: { type: 'equals', values: {} } },
      { kind: 'delete', table: 't', key: { pk: '6', sk: '6' } },
      { kind: 'check', table: 't', key: { pk: '7', sk: '7' } }
    ]);
    expect(lastCmd.input.TransactItems).toHaveLength(7);
    expect(lastCmd.input.TransactItems[0].Put.ConditionExpression).toBe('attribute_not_exists(#pk)');
    expect(lastCmd.input.TransactItems[2].Put.ConditionExpression).toContain('#field <= :now');
    expect(lastCmd.input.TransactItems[3].Put.ConditionExpression).toContain('attribute_not_exists(#n1)');
    expect(lastCmd.input.TransactItems[4].Put.ConditionExpression).toBe('attribute_exists(pk)');
    expect(lastCmd.input.TransactItems[5].Delete).toBeDefined();
    expect(lastCmd.input.TransactItems[6].ConditionCheck.ConditionExpression).toBe('attribute_exists(#pk)');

    // Transient TransactionCanceledException
    nextError = Object.assign(new Error('canceled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'TransactionConflict' }]
    });
    await expect(store.transact([])).rejects.toMatchObject({ transient: true });

    // Non-transient TransactionCanceledException
    nextError = Object.assign(new Error('cond failed'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'ConditionalCheckFailed' }]
    });
    await expect(store.transact([])).rejects.toMatchObject({ transient: false });

    // TransactionConflictException
    nextError = Object.assign(new Error('conflict'), { name: 'TransactionConflictException' });
    await expect(store.transact([])).rejects.toBeInstanceOf(TransactionCanceled);

    // ProvisionedThroughputExceededException
    nextError = Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
    await expect(store.transact([])).rejects.toMatchObject({ transient: true });

    // Generic error rethrows
    nextError = new Error('boom');
    await expect(store.transact([])).rejects.toThrow('boom');
  });
});

describe('AwsObjectStore', () => {
  it('handles put, get, delete and validation errors', async () => {
    let putResult: any = { VersionId: 'v1' };
    let getResult: any = { Body: { transformToString: async () => '{"ok":true}' } };
    const fakeS3: any = {
      send: vi.fn(async (cmd: any) => {
        if (cmd.constructor.name === 'PutObjectCommand') return putResult;
        if (cmd.constructor.name === 'GetObjectCommand') return getResult;
        return {};
      })
    };
    const store = new AwsObjectStore('my-bucket', fakeS3);
    const body = '{"hello":"world"}';
    const sum = sha256(body);

    await expect(store.put('k', body, 'bad-checksum')).rejects.toThrow('Object checksum mismatch');

    const stored = await store.put('k', body, sum);
    expect(stored).toEqual({ key: 'k', versionId: 'v1', checksum: sum, size: Buffer.byteLength(body) });

    putResult = {};
    await expect(store.put('k', body, sum)).rejects.toThrow('S3 bucket versioning is required');

    expect(await store.get('k', 'v1')).toBe('{"ok":true}');
    getResult = {};
    await expect(store.get('k', 'v1')).rejects.toThrow('Object not found');

    await store.delete('k');
    expect(fakeS3.send).toHaveBeenCalled();
  });
});

describe('AwsLambdaBus', () => {
  it('invokes target functions and handles errors', async () => {
    let handler: (cmd: any) => Promise<any> = async () => ({
      Payload: Buffer.from(JSON.stringify({ result: { ok: true } }))
    });
    const fakeLambda: any = { send: vi.fn((cmd: any) => handler(cmd)) };
    const bus = new AwsLambdaBus({ auth: 'fn-auth', dashboards: 'fn-dash' }, fakeLambda);

    expect(await bus.invoke('mcp', 'auth', 'ping', { a: 1 })).toEqual({ ok: true });
    expect(await bus.invoke('mcp', 'dashboards', 'list')).toEqual({ ok: true });

    await expect(bus.invoke('mcp', 'rendering', 'render')).rejects.toMatchObject({ code: 'UNAVAILABLE' });

    handler = async () => { throw new Error('network'); };
    await expect(bus.invoke('mcp', 'auth', 'ping')).rejects.toMatchObject({ code: 'UNAVAILABLE' });

    handler = async () => ({ FunctionError: 'Unhandled', Payload: Buffer.from('{}') });
    await expect(bus.invoke('mcp', 'auth', 'ping')).rejects.toMatchObject({ code: 'UNAVAILABLE' });

    handler = async () => ({ Payload: Buffer.from(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'missing', details: { id: 'x' } } })) });
    await expect(bus.invoke('mcp', 'auth', 'ping')).rejects.toBeInstanceOf(McpOperationError);
  });
});

describe('lambdaHandler and awsTableNames', () => {
  it('dispatches internal and HTTP events and handles errors', async () => {
    const fn = lambdaHandler(() => ({
      internal: async (caller, env) => {
        if (env.operation === 'fail') throw new McpOperationError('CONFLICT', 'bad state');
        return { caller, op: env.operation };
      },
      http: async (req) => {
        if (req.path === '/err') throw new McpOperationError('NOT_FOUND', 'nope');
        return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: req.method, path: req.path, body: req.body, cookies: req.cookies }), cookies: ['a=1'] };
      }
    }));

    // Internal valid
    expect(await fn({ internal: { version: 1, operation: 'hello' } }, { invokedFunctionArn: 'arn:aws:lambda:us-west-2:123:function:f:from-mcp' }))
      .toEqual({ result: { caller: 'mcp', op: 'hello' } });

    // Internal invalid alias
    await expect(fn({ internal: { version: 1, operation: 'hello' } }, { invokedFunctionArn: 'arn:aws:lambda:us-west-2:123:function:f:latest' }))
      .resolves.toMatchObject({ error: { code: 'FORBIDDEN' } });

    // Internal throws
    await expect(fn({ internal: { version: 1, operation: 'fail' } }, { invokedFunctionArn: 'arn:aws:lambda:us-west-2:123:function:f:from-auth' }))
      .resolves.toEqual({ error: { code: 'CONFLICT', message: 'bad state', details: {} } });

    // HTTP base64 + cookies
    const res1: any = await fn({
      requestContext: { http: { method: 'POST' } },
      rawPath: '/test',
      queryStringParameters: { q: '1' },
      headers: { 'x-a': '1' },
      body: Buffer.from('hello').toString('base64'),
      isBase64Encoded: true,
      cookies: ['c=2']
    }, {});
    expect(res1.statusCode).toBe(200);
    expect(res1.cookies).toEqual(['a=1']);
    expect(JSON.parse(res1.body)).toMatchObject({ method: 'POST', path: '/test', body: 'hello', cookies: ['c=2'] });

    // HTTP plain body + defaults
    const res2: any = await fn({ body: 'plain' }, {});
    expect(res2.statusCode).toBe(200);
    expect(JSON.parse(res2.body)).toMatchObject({ method: 'GET', path: '/', body: 'plain' });

    // HTTP error
    const res3: any = await fn({ rawPath: '/err' }, {});
    expect(res3.statusCode).toBe(404);

    // Unsupported internal / http
    const emptyFn = lambdaHandler(() => ({}));
    await expect(emptyFn({ internal: { version: 1, operation: 'x' } }, { invokedFunctionArn: 'a:from-mcp' }))
      .resolves.toMatchObject({ error: { code: 'FORBIDDEN' } });
    const res4: any = await emptyFn({ rawPath: '/' }, {});
    expect(res4.statusCode).toBe(404);
  });

  it('resolves awsTableNames with defaults and overrides', () => {
    expect(awsTableNames({})).toEqual({
      [TABLES.auth]: TABLES.auth,
      [TABLES.dashboards]: TABLES.dashboards,
      [TABLES.history]: TABLES.history
    });
    expect(awsTableNames({
      MILESTR_AUTH_TABLE: 'a',
      MILESTR_DASHBOARDS_TABLE: 'd',
      MILESTR_HISTORY_TABLE: 'h'
    })).toEqual({
      [TABLES.auth]: 'a',
      [TABLES.dashboards]: 'd',
      [TABLES.history]: 'h'
    });
  });
});

describe('lambda.ts entrypoints', () => {
  const savedEnv = { ...process.env };
  const savedFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    globalThis.fetch = savedFetch;
  });

  it('initializes auth, dashboards, mcp, rendering, and cleanup handlers with env vars', async () => {
    process.env.MILESTR_APP_ORIGIN = 'https://app.example.test';
    process.env.MILESTR_DOCUMENTS_BUCKET = 'docs-bucket';
    process.env.MILESTR_AUTH_FUNCTION = 'fn-auth';
    process.env.MILESTR_DASHBOARDS_FUNCTION = 'fn-dash';
    process.env.MILESTR_COGNITO_ISSUER = 'https://cognito.example.test/pool';
    process.env.MILESTR_COGNITO_DOMAIN = 'https://auth.example.test';
    process.env.MILESTR_COGNITO_CLIENT_ID = 'client-123';
    process.env.MILESTR_ALLOWED_EMAILS = JSON.stringify(['alice@example.test']);

    const mod = await import('../src/cloud/lambda');

    // Hit simple HTTP routes that don't require real AWS network calls (e.g. 404 or health/metadata)
    const authRes: any = await mod.auth({ rawPath: '/.well-known/oauth-authorization-server', requestContext: { http: { method: 'GET' } } }, {});
    expect(authRes.statusCode).toBe(200);

    const mcpRes: any = await mod.mcp({ rawPath: '/mcp', requestContext: { http: { method: 'POST' } }, body: '{}' }, {});
    expect(mcpRes.statusCode).toBe(401);

    const dashRes: any = await mod.dashboards({ rawPath: '/unknown-route', requestContext: { http: { method: 'GET' } } }, {});
    expect(dashRes.statusCode).toBe(401);

    const renderRes: any = await mod.rendering({ rawPath: '/unknown-route', requestContext: { http: { method: 'GET' } } }, {});
    expect(renderRes.statusCode).toBe(404);

    // cleanup calls dashboardService().cleanup() which calls Dynamo scan (fails without AWS creds, exercising the code path)
    await expect(mod.cleanup()).rejects.toThrow();
  });

  it('throws when required environment variables are missing', async () => {
    delete process.env.MILESTR_APP_ORIGIN;
    const mod = await import('../src/cloud/lambda');
    await expect(mod.mcp({ rawPath: '/' }, {})).rejects.toThrow('Missing environment variable: MILESTR_APP_ORIGIN');
  });
});

describe('dev.ts entrypoint', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('starts local servers and registers signal handlers', async () => {
    const close = vi.fn(async () => undefined);
    const startLocalServers = vi.fn(async () => ({
      appOrigin: 'http://127.0.0.1:8787',
      viewOrigin: 'http://127.0.0.1:8788',
      close
    }));
    const createLocalPlatform = vi.fn(() => ({} as any));

    vi.doMock('../src/cloud/local', () => ({ createLocalPlatform, startLocalServers }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
    const handlers: Record<string, () => void> = {};
    const onSpy = vi.spyOn(process, 'on').mockImplementation(((ev: string, fn: any) => {
      handlers[ev] = fn;
      return process;
    }) as any);

    process.env.MILESTR_LOCAL_CLOUD_DIR = '/tmp/milestr-dev-test';
    process.env.MILESTR_LOCAL_APP_PORT = '9787';
    process.env.MILESTR_LOCAL_VIEW_PORT = '9788';

    await import('../src/cloud/dev');
    await new Promise((r) => setTimeout(r, 20));

    expect(createLocalPlatform).toHaveBeenCalled();
    expect(startLocalServers).toHaveBeenCalledWith(expect.anything(), { app: 9787, view: 9788 });
    expect(logSpy).toHaveBeenCalledWith('Milestr local backend: http://127.0.0.1:8787');
    expect(onSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
    expect(onSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));

    handlers.SIGINT?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(close).toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('logs error and exits with 1 on startup failure', async () => {
    vi.doMock('../src/cloud/local', () => ({
      createLocalPlatform: () => ({}),
      startLocalServers: async () => { throw new Error('port in use'); }
    }));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any);

    await import('../src/cloud/dev');
    await new Promise((r) => setTimeout(r, 20));

    expect(errSpy).toHaveBeenCalledWith('port in use');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

describe('hosted MCP 401 challenge', () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('adds WWW-Authenticate resource metadata on unauthenticated Lambda /mcp responses', async () => {
    process.env.MILESTR_APP_ORIGIN = 'https://app.example.test';
    vi.resetModules();
    const mod = await import('../src/cloud/lambda');
    const missing: any = await mod.mcp({ rawPath: '/mcp', requestContext: { http: { method: 'POST' } }, body: '{}' }, {});
    expect(missing.statusCode).toBe(401);
    expect(missing.headers['www-authenticate']).toBe(
      'Bearer resource_metadata="https://app.example.test/.well-known/oauth-protected-resource"'
    );

    const invalid: any = await mod.mcp({
      rawPath: '/mcp',
      requestContext: { http: { method: 'POST' } },
      headers: { authorization: 'Bearer' },
      body: '{}'
    }, {});
    expect(invalid.statusCode).toBe(401);
    expect(invalid.headers['www-authenticate']).toContain('resource_metadata="https://app.example.test/.well-known/oauth-protected-resource"');

    const other: any = await mod.mcp({ rawPath: '/not-mcp', requestContext: { http: { method: 'GET' } } }, {});
    expect(other.statusCode).toBe(404);
    expect(other.headers['www-authenticate']).toBeUndefined();
  });
});
