import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { App } from 'aws-cdk-lib';
import { buildInfrastructure } from '../infra/stacks';
import { AwsDynamoStore, AwsObjectStore, lambdaHandler } from '../src/cloud/aws';
import { TABLES, TransactionCanceled, create, item } from '../src/cloud/common';
import { sha256 } from '../src/cloud/common';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'milestr-infra-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

describe('AWS infrastructure synthesis', () => {
  it('synthesizes separate stacks with restricted service permissions', () => {
    const assets = path.join(temp, 'assets');
    fs.mkdirSync(assets);
    fs.writeFileSync(path.join(assets, 'lambda.js'), 'exports.handler = async () => {};');
    const app = new App({ outdir: path.join(temp, 'cdk.out') });
    buildInfrastructure(app, { environment: 'staging', assetDirectory: assets });
    const assembly = app.synth();
    const names = assembly.stacks.map((s) => s.stackName);
    expect(names).toEqual(expect.arrayContaining([
      'milestr-staging-auth', 'milestr-staging-dashboards', 'milestr-staging-mcp',
      'milestr-staging-rendering', 'milestr-staging-edge', 'milestr-staging-demo', 'milestr-staging-backups'
    ]));

    const policies = (name: string): any[] => {
      const template = assembly.getStackByName('milestr-staging-' + name).template;
      return Object.values(template.Resources as Record<string, any>)
        .filter((r) => r.Type === 'AWS::IAM::Policy')
        .flatMap((r) => r.Properties.PolicyDocument.Statement);
    };
    const actions = (statement: any): string[] => Array.isArray(statement.Action) ? statement.Action : [statement.Action];

    for (const service of ['mcp', 'rendering']) {
      const all = policies(service).flatMap(actions);
      expect(all.some((a) => a.startsWith('dynamodb:') || a.startsWith('s3:'))).toBe(false);
      expect(all).toContain('lambda:InvokeFunction');
    }
    const dashboardAuth = policies('dashboards').filter((s) => JSON.stringify(s.Resource).includes('table/milestr-staging-auth'));
    expect(dashboardAuth).toHaveLength(1);
    expect(actions(dashboardAuth[0])).toEqual(['dynamodb:ConditionCheckItem']);

    for (const stack of assembly.stacks) {
      for (const resource of Object.values(stack.template.Resources as Record<string, any>)) {
        if (resource.Type === 'AWS::S3::Bucket') {
          expect(resource.Properties.PublicAccessBlockConfiguration).toEqual({
            BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true
          });
        }
      }
    }

    // Verify scheduled disaster-recovery backups in backups stack and S3 replication in dashboards stack
    const backupsTemplate = assembly.getStackByName('milestr-staging-backups').template;
    const backupResources = Object.values(backupsTemplate.Resources as Record<string, any>);
    const schedules = backupResources.filter((r) => r.Type === 'AWS::Scheduler::Schedule');
    expect(schedules).toHaveLength(3);
    for (const sched of schedules) {
      expect(sched.Properties.Target.Arn).toBe('arn:aws:scheduler:::aws-sdk:dynamodb:exportTableToPointInTime');
      expect(sched.Properties.Target.DeadLetterConfig.Arn).toBeDefined();
      expect(sched.Properties.ScheduleExpression).toMatch(/^cron\(/);
    }
    const backupBuckets = backupResources.filter((r) => r.Type === 'AWS::S3::Bucket');
    expect(backupBuckets).toHaveLength(2); // BackupBucket + DeletionLedgerBucket
    expect(backupResources.some((r) => r.Type === 'AWS::SQS::Queue')).toBe(true);
    expect(backupResources.some((r) => r.Type === 'AWS::CloudWatch::Alarm')).toBe(true);

    const dashTemplate = assembly.getStackByName('milestr-staging-dashboards').template;
    const dashBuckets = Object.values(dashTemplate.Resources as Record<string, any>).filter((r) => r.Type === 'AWS::S3::Bucket');
    expect(dashBuckets[0].Properties.ReplicationConfiguration.Rules[0].Status).toBe('Enabled');
  }, 60000);
});

describe('AWS storage adapters', () => {
  it('uses conditional transactions and conditional object writes', async () => {
    const sent: any[] = [];
    const fake: any = { send: async (command: any) => { sent.push(command); return {}; } };
    // DocumentClient.from requires a real client; inject through the private field for this unit test.
    const store = new AwsDynamoStore({ [TABLES.auth]: 'test-auth' });
    (store as any).client = fake;
    await store.transact([create(TABLES.auth, item('A', 'B', { value: 1 }))]);
    expect(sent[0].input.TransactItems[0].Put.TableName).toBe('test-auth');
    expect(sent[0].input.TransactItems[0].Put.ConditionExpression).toContain('attribute_not_exists');

    fake.send = async () => { throw Object.assign(new Error('canceled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] }); };
    await expect(store.transact([create(TABLES.auth, item('A', 'B'))])).rejects.toBeInstanceOf(TransactionCanceled);

    const s3: any = { send: async (command: any) => { sent.push(command); return { VersionId: 'v1' }; } };
    const objects = new AwsObjectStore('bucket', s3);
    await objects.put('dashboards/d/objects/o.json', '{}', sha256('{}'));
    expect(sent[sent.length - 1].input.IfNoneMatch).toBe('*');
  });

  it('derives the internal Lambda caller from the invoked alias', async () => {
    let caller = '';
    const handler = lambdaHandler(() => ({
      internal: async (who) => { caller = who; return { ok: true }; }
    }));
    const result = await handler(
      { internal: { version: 1, operation: 'verify', payload: {} } },
      { invokedFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:auth:from-mcp' }
    );
    expect(result).toEqual({ result: { ok: true } });
    expect(caller).toBe('mcp');
    const denied: any = await handler({ internal: { version: 1, operation: 'verify', payload: {} } }, {});
    expect(denied.error.code).toBe('FORBIDDEN');
  });
});
