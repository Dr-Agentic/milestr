import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { McpOperationError, normalizeError } from '../mcp/contract';
import { TABLES, TransactionCanceled, errorResponse, fail, sha256 } from './common';
import type { Bus, Condition, DynamoStore, Envelope, HttpRequest, HttpResponse, Item, ObjectStore, ServiceName, TxAction } from './common';

/** AWS implementation. Constructing clients does not create any resources. */
export class AwsDynamoStore implements DynamoStore {
  private client: DynamoDBDocumentClient;
  constructor(private readonly names: Record<string, string> = {}, client = new DynamoDBClient({})) {
    this.client = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  }

  private table(name: string): string { return this.names[name] ?? name; }

  async get(table: string, pk: string, sk: string): Promise<Item | undefined> {
    const result = await this.client.send(new GetCommand({ TableName: this.table(table), Key: { pk, sk }, ConsistentRead: true }));
    return result.Item as Item | undefined;
  }

  async query(table: string, pk: string, prefix = ''): Promise<Item[]> {
    const items: Item[] = [];
    let start: Record<string, any> | undefined;
    do {
      const result = await this.client.send(new QueryCommand({
        TableName: this.table(table),
        KeyConditionExpression: prefix ? '#pk = :pk AND begins_with(#sk, :prefix)' : '#pk = :pk',
        ExpressionAttributeNames: prefix ? { '#pk': 'pk', '#sk': 'sk' } : { '#pk': 'pk' },
        ExpressionAttributeValues: prefix ? { ':pk': pk, ':prefix': prefix } : { ':pk': pk },
        ConsistentRead: true,
        ...(start ? { ExclusiveStartKey: start } : {})
      }));
      items.push(...(result.Items ?? []) as Item[]);
      start = result.LastEvaluatedKey;
    } while (start);
    return items;
  }

  async queryIndex(table: string, gsi1pk: string): Promise<Item[]> {
    const items: Item[] = [];
    let start: Record<string, any> | undefined;
    do {
      const result = await this.client.send(new QueryCommand({
        TableName: this.table(table), IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :pk',
        ExpressionAttributeValues: { ':pk': gsi1pk },
        ...(start ? { ExclusiveStartKey: start } : {})
      }));
      items.push(...(result.Items ?? []) as Item[]);
      start = result.LastEvaluatedKey;
    } while (start);
    return items;
  }

  async scan(table: string): Promise<Item[]> {
    const items: Item[] = [];
    let start: Record<string, any> | undefined;
    do {
      const result = await this.client.send(new ScanCommand({
        TableName: this.table(table), ConsistentRead: true,
        ...(start ? { ExclusiveStartKey: start } : {})
      }));
      items.push(...(result.Items ?? []) as Item[]);
      start = result.LastEvaluatedKey;
    } while (start);
    return items;
  }

  async transact(actions: TxAction[]): Promise<void> {
    const TransactItems = actions.map((action) => {
      const condition = expression(action.condition);
      const TableName = this.table(action.table);
      if (action.kind === 'put') return { Put: { TableName, Item: action.item!, ...condition } };
      if (action.kind === 'delete') return { Delete: { TableName, Key: action.key, ...condition } };
      return { ConditionCheck: { TableName, Key: action.key, ...expression(action.condition ?? { type: 'exists' }) } };
    });
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: TransactItems as any }));
    } catch (error: any) {
      if (error?.name === 'TransactionCanceledException') {
        const reasons: any[] = error.CancellationReasons ?? [];
        const transient = reasons.some((r) => r.Code === 'TransactionConflict' || r.Code === 'ThrottlingError' || r.Code === 'ProvisionedThroughputExceeded');
        throw new TransactionCanceled(error.message, transient);
      }
      if (error?.name === 'TransactionConflictException' || error?.name === 'ProvisionedThroughputExceededException') {
        throw new TransactionCanceled(error.message, true);
      }
      throw error;
    }
  }
}

function expression(condition?: Condition): Record<string, any> {
  if (!condition) return {};
  if (condition.type === 'absent') return { ConditionExpression: 'attribute_not_exists(#pk)', ExpressionAttributeNames: { '#pk': 'pk' } };
  if (condition.type === 'exists') return { ConditionExpression: 'attribute_exists(#pk)', ExpressionAttributeNames: { '#pk': 'pk' } };
  if (condition.type === 'expiredOrAbsent') {
    return {
      ConditionExpression: 'attribute_not_exists(#pk) OR #field <= :now',
      ExpressionAttributeNames: { '#pk': 'pk', '#field': condition.field },
      ExpressionAttributeValues: { ':now': condition.now }
    };
  }
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const parts: string[] = [];
  Object.entries(condition.values).forEach(([key, value], i) => {
    names['#n' + i] = key;
    if (value === null) {
      values[':v' + i] = null;
      parts.push('(attribute_not_exists(#n' + i + ') OR #n' + i + ' = :v' + i + ')');
    } else {
      values[':v' + i] = value;
      parts.push('#n' + i + ' = :v' + i);
    }
  });
  return {
    ConditionExpression: parts.join(' AND ') || 'attribute_exists(pk)',
    ...(Object.keys(names).length ? { ExpressionAttributeNames: names } : {}),
    ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {})
  };
}

export class AwsObjectStore implements ObjectStore {
  constructor(private readonly bucket: string, private readonly client = new S3Client({})) {}

  async put(key: string, body: string, checksum: string) {
    if (sha256(body) !== checksum) throw new Error('Object checksum mismatch');
    const response = await this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: body, ContentType: 'application/json',
      IfNoneMatch: '*', ChecksumSHA256: Buffer.from(checksum, 'hex').toString('base64')
    }));
    if (!response.VersionId) throw new Error('S3 bucket versioning is required');
    return { key, versionId: response.VersionId, checksum, size: Buffer.byteLength(body) };
  }

  async get(key: string, versionId: string): Promise<string> {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, VersionId: versionId }));
    if (!result.Body) throw new Error('Object not found');
    return result.Body.transformToString('utf-8');
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}

/**
 * Each caller invokes a distinct internal alias. The receiving Lambda determines
 * the caller from the alias in its invoked ARN, not from the request payload.
 */
export class AwsLambdaBus implements Bus {
  constructor(
    private readonly functions: Partial<Record<ServiceName, string>>,
    private readonly client = new LambdaClient({})
  ) {}

  async invoke<T = any>(caller: ServiceName, target: ServiceName, operation: string, payload?: any): Promise<T> {
    const fn = this.functions[target];
    if (!fn) return fail('UNAVAILABLE', 'Internal service is not configured');
    const envelope: Envelope = { version: 1, operation, payload };
    let result;
    try {
      result = await this.client.send(new InvokeCommand({
        FunctionName: fn,
        Qualifier: 'from-' + caller,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify({ internal: envelope }))
      }), { abortSignal: AbortSignal.timeout(target === 'auth' ? 5000 : 15000) });
    } catch {
      return fail('UNAVAILABLE', 'Internal service is unavailable');
    }
    if (result.FunctionError || !result.Payload) return fail('UNAVAILABLE', 'Internal service failed');
    const decoded = JSON.parse(Buffer.from(result.Payload).toString('utf8'));
    if (decoded.error) throw new McpOperationError(decoded.error.code, decoded.error.message, decoded.error.details ?? {});
    return decoded.result as T;
  }
}

export interface LambdaServices {
  http?: (req: HttpRequest) => Promise<HttpResponse>;
  internal?: (caller: ServiceName, envelope: Envelope) => Promise<any>;
}

export function lambdaHandler(factory: () => LambdaServices | Promise<LambdaServices>) {
  let services: Promise<LambdaServices> | undefined;
  return async (event: any, context: { invokedFunctionArn?: string }) => {
    services ??= Promise.resolve(factory());
    const service = await services;
    if (event?.internal) {
      try {
        if (!service.internal) return fail('FORBIDDEN', 'Internal requests are not supported');
        const alias = context.invokedFunctionArn?.split(':').pop() ?? '';
        const caller = alias.startsWith('from-') ? alias.slice(5) as ServiceName : undefined;
        if (!caller) return fail('FORBIDDEN', 'Internal requests require a caller-specific alias');
        return { result: await service.internal(caller, event.internal) };
      } catch (error) {
        const e = normalizeError(error);
        return { error: { code: e.code, message: e.message, details: e.details } };
      }
    }
    try {
      if (!service.http) return fail('NOT_FOUND', 'Route not found');
      const body = event.body === undefined ? undefined :
        event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : String(event.body);
      const response = await service.http({
        method: event.requestContext?.http?.method ?? 'GET',
        path: event.rawPath ?? '/',
        query: event.queryStringParameters ?? {},
        headers: event.headers ?? {},
        ...(body !== undefined ? { body } : {}),
        ...(event.cookies ? { cookies: event.cookies } : {})
      });
      return {
        statusCode: response.status, headers: response.headers, body: response.body,
        ...(response.cookies ? { cookies: response.cookies } : {})
      };
    } catch (error) {
      const response = errorResponse(error);
      return { statusCode: response.status, headers: response.headers, body: response.body };
    }
  };
}

export function awsTableNames(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return {
    [TABLES.auth]: env.MILESTR_AUTH_TABLE ?? TABLES.auth,
    [TABLES.dashboards]: env.MILESTR_DASHBOARDS_TABLE ?? TABLES.dashboards,
    [TABLES.history]: env.MILESTR_HISTORY_TABLE ?? TABLES.history
  };
}
