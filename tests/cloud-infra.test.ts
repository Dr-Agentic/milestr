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

function makeAssets(name: string): string {
  const dir = path.join(temp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lambda.js'), 'exports.handler = async () => {};');
  return dir;
}

describe('AWS infrastructure synthesis', () => {
  it('synthesizes separate stacks with restricted service permissions and acyclic SSM dependencies', () => {
    const assets = makeAssets('assets-default');
    const app = new App({ outdir: path.join(temp, 'cdk.out-default') });
    buildInfrastructure(app, { environment: 'staging', assetDirectory: assets });
    const assembly = app.synth();
    const names = assembly.stacks.map((s) => s.stackName);
    expect(names).toEqual(expect.arrayContaining([
      'milestr-staging-shared', 'milestr-staging-auth', 'milestr-staging-dashboards',
      'milestr-staging-mcp', 'milestr-staging-rendering', 'milestr-staging-static',
      'milestr-staging-edge', 'milestr-staging-edge-permissions', 'milestr-staging-demo',
      'milestr-staging-backups'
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

    // Verify acyclic SSM parameter + CDK stack dependency graph across all stacks
    const ssmWriter = new Map<string, string>();
    const ssmReads = new Map<string, string[]>();
    for (const stack of assembly.stacks) {
      const resources = (stack.template.Resources ?? {}) as Record<string, any>;
      for (const res of Object.values(resources)) {
        if (res.Type === 'AWS::SSM::Parameter') {
          ssmWriter.set(res.Properties.Name, stack.stackName);
        }
      }
      const params = (stack.template.Parameters ?? {}) as Record<string, any>;
      const reads: string[] = [];
      for (const param of Object.values(params)) {
        if (param.Type === 'AWS::SSM::Parameter::Value<String>' && typeof param.Default === 'string' && param.Default.startsWith('/milestr-staging/')) {
          reads.push(param.Default);
        }
      }
      ssmReads.set(stack.stackName, reads);
    }

    // Backups stack must not read any SSM parameters (breaks the dashboards <-> backups cycle)
    expect(ssmReads.get('milestr-staging-backups')).toEqual([]);

    // Build combined dependency graph (SSM reads + CDK stack dependencies) and verify it is a DAG
    const stackNames = new Set(names);
    const deps = new Map<string, Set<string>>();
    for (const stack of assembly.stacks) {
      const set = new Set<string>(stack.dependencies.map((d) => d.id).filter((id) => stackNames.has(id)));
      for (const paramName of ssmReads.get(stack.stackName) ?? []) {
        const writer = ssmWriter.get(paramName);
        expect(writer, `SSM parameter ${paramName} read by ${stack.stackName} has a writer`).toBeDefined();
        expect(writer).not.toBe(stack.stackName);
        set.add(writer!);
      }
      deps.set(stack.stackName, set);
    }
    expect(deps.get('milestr-staging-dashboards')?.has('milestr-staging-backups')).toBe(true);

    // Kahn's algorithm: every stack must be visited if the dependency graph is acyclic
    const inDegree = new Map<string, number>();
    const reverse = new Map<string, string[]>();
    for (const name of deps.keys()) {
      inDegree.set(name, 0);
      reverse.set(name, []);
    }
    for (const [node, nodeDeps] of deps.entries()) {
      inDegree.set(node, nodeDeps.size);
      for (const dep of nodeDeps) {
        reverse.get(dep)!.push(node);
      }
    }
    const queue = [...inDegree.entries()].filter(([, d]) => d === 0).map(([n]) => n);
    const visited: string[] = [];
    while (queue.length > 0) {
      const current = queue.shift()!;
      visited.push(current);
      for (const next of reverse.get(current) ?? []) {
        const remaining = inDegree.get(next)! - 1;
        inDegree.set(next, remaining);
        if (remaining === 0) queue.push(next);
      }
    }
    expect(visited).toHaveLength(assembly.stacks.length);

    // Default synthesis (without googleClientId) creates secret and uses COGNITO client provider
    const authResources = Object.values(assembly.getStackByName('milestr-staging-auth').template.Resources as Record<string, any>);
    expect(authResources.some((r) => r.Type === 'AWS::SecretsManager::Secret')).toBe(true);
    expect(authResources.some((r) => r.Type === 'AWS::Cognito::UserPoolIdentityProvider')).toBe(false);
    const defaultClient = authResources.find((r) => r.Type === 'AWS::Cognito::UserPoolClient');
    expect(defaultClient.Properties.SupportedIdentityProviders).toEqual(['COGNITO']);
  }, 60000);

  it('synthesizes with googleClientId without Cognito circular dependencies and supports existing secret import', () => {
    const assets = makeAssets('assets-google');
    const app = new App({
      outdir: path.join(temp, 'cdk.out-google'),
      context: { environment: 'staging', googleClientId: 'test-google-client-id' }
    });
    buildInfrastructure(app, { environment: 'staging', assetDirectory: assets });
    const assembly = app.synth();
    const authTemplate = assembly.getStackByName('milestr-staging-auth').template;
    const entries = Object.entries(authTemplate.Resources as Record<string, any>);

    const googleEntry = entries.find(([, r]) => r.Type === 'AWS::Cognito::UserPoolIdentityProvider');
    expect(googleEntry).toBeDefined();
    const [googleLogicalId, googleResource] = googleEntry!;
    expect(googleResource.Properties.ProviderName).toBe('Google');
    expect(googleResource.Properties.ProviderDetails.client_id).toBe('test-google-client-id');

    const userPoolEntry = entries.find(([, r]) => r.Type === 'AWS::Cognito::UserPool');
    expect(userPoolEntry).toBeDefined();
    const userPoolDependsOn = Array.isArray(userPoolEntry![1].DependsOn)
      ? userPoolEntry![1].DependsOn
      : userPoolEntry![1].DependsOn ? [userPoolEntry![1].DependsOn] : [];
    expect(userPoolDependsOn).not.toContain(googleLogicalId);

    const clientEntry = entries.find(([, r]) => r.Type === 'AWS::Cognito::UserPoolClient');
    expect(clientEntry).toBeDefined();
    expect(clientEntry![1].Properties.SupportedIdentityProviders).toEqual(['Google']);
    const clientDependsOn = Array.isArray(clientEntry![1].DependsOn)
      ? clientEntry![1].DependsOn
      : clientEntry![1].DependsOn ? [clientEntry![1].DependsOn] : [];
    expect(clientDependsOn).toContain(googleLogicalId);

    // Importing an existing Secrets Manager secret via googleSecretArn avoids creating a new secret
    const importApp = new App({
      outdir: path.join(temp, 'cdk.out-google-import'),
      context: {
        environment: 'staging',
        googleClientId: 'test-google-client-id',
        googleSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:milestr-staging/google-oauth-AbCdEf'
      }
    });
    buildInfrastructure(importApp, { environment: 'staging', assetDirectory: assets });
    const importAssembly = importApp.synth();
    const importAuthResources = Object.values(
      importAssembly.getStackByName('milestr-staging-auth').template.Resources as Record<string, any>
    );
    expect(importAuthResources.some((r) => r.Type === 'AWS::SecretsManager::Secret')).toBe(false);
    expect(importAuthResources.some((r) => r.Type === 'AWS::Cognito::UserPoolIdentityProvider')).toBe(true);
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
