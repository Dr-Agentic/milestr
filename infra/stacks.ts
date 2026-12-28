import * as fs from 'node:fs';
import * as path from 'node:path';
import { App, CfnOutput, Duration, Fn, RemovalPolicy, Stack } from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secrets from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';

export interface InfraOptions {
  environment: 'staging' | 'production';
  assetDirectory: string;
  appOrigin?: string;
  allowedEmails?: string[];
  googleClientId?: string;
  googleSecretArn?: string;
  /** Optional custom domains. Each domain needs a matching us-east-1 ACM certificate ARN. */
  appDomainName?: string;
  appCertificateArn?: string;
  viewDomainName?: string;
  viewCertificateArn?: string;
  demoDomainName?: string;
  demoCertificateArn?: string;
}

type Service = 'auth' | 'dashboards' | 'mcp' | 'rendering';

function contextString(app: App, key: string): string | undefined {
  const value = app.node.tryGetContext(key);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * Optional CloudFront custom domain. Returns no alias unless both the domain and its
 * us-east-1 ACM certificate ARN are supplied, so default *.cloudfront.net URLs stay unchanged.
 */
function customDomain(
  stack: Stack,
  id: string,
  domainName: string | undefined,
  certificateArn: string | undefined
): Pick<cloudfront.DistributionProps, 'domainNames' | 'certificate' | 'minimumProtocolVersion'> {
  if (!domainName && !certificateArn) return {};
  if (!domainName || !certificateArn) {
    throw new Error(id + ' custom domain requires both a domain name and a us-east-1 ACM certificate ARN');
  }
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domainName)) {
    throw new Error('Invalid domain name for ' + id + ': ' + domainName);
  }
  if (!/^arn:aws[a-z-]*:acm:us-east-1:\d{12}:certificate\/[A-Za-z0-9-]+$/.test(certificateArn)) {
    throw new Error(id + ' certificate must be an ACM certificate ARN in us-east-1');
  }
  return {
    domainNames: [domainName],
    certificate: acm.Certificate.fromCertificateArn(stack, id + 'Certificate', certificateArn),
    minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021
  };
}


export function buildInfrastructure(app: App, options: InfraOptions): Record<string, Stack> {
  const env = options.environment;
  const prefix = 'milestr-' + env;
  const stacks: Record<string, Stack> = {};
  const make = (name: string) => {
    const props: StackProps = { stackName: prefix + '-' + name };
    const stack = new Stack(app, prefix + '-' + name, props);
    stacks[name] = stack;
    return stack;
  };
  const retain = RemovalPolicy.RETAIN;

  // KMS aliases are resolved through SSM; key ARNs are referenced by alias in grants where supported.
  const shared = make('shared');
  const authKey = new kms.Key(shared, 'AuthKey', { alias: prefix + '-auth', enableKeyRotation: true, removalPolicy: retain });
  const dataKey = new kms.Key(shared, 'DataKey', { alias: prefix + '-data', enableKeyRotation: true, removalPolicy: retain });
  const backupKey = new kms.Key(shared, 'BackupKey', { alias: prefix + '-backup', enableKeyRotation: true, removalPolicy: retain });

  for (const key of [authKey, dataKey, backupKey]) {
    key.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('logs.' + shared.region + '.amazonaws.com')],
      actions: ['kms:Encrypt*', 'kms:Decrypt*', 'kms:ReEncrypt*', 'kms:GenerateDataKey*', 'kms:Describe*'],
      resources: ['*'],
      conditions: { ArnLike: { 'kms:EncryptionContext:aws:logs:arn': 'arn:aws:logs:' + shared.region + ':' + shared.account + ':log-group:/aws/milestr/' + env + '/*' } }
    }));
  }

  const importKey = (stack: Stack, key: kms.Key): kms.IKey => {
    const existing = stack.node.tryFindChild('Key-' + key.node.id) as kms.IKey | undefined;
    return existing ?? kms.Key.fromKeyArn(stack, 'Key-' + key.node.id, key.keyArn);
  };

  const bucket = (stack: Stack, id: string, key?: kms.IKey) => new s3.Bucket(stack, id, {
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    enforceSSL: true,
    versioned: true,
    encryption: key ? s3.BucketEncryption.KMS : s3.BucketEncryption.S3_MANAGED,
    ...(key ? { encryptionKey: key } : {}),
    removalPolicy: retain,
    autoDeleteObjects: false
  });

  const table = (stack: Stack, id: string, name: string, key: kms.IKey, index = false) => new dynamodb.Table(stack, id, {
    tableName: prefix + '-' + name,
    partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
    encryptionKey: key,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true, recoveryPeriodInDays: 30 },
    deletionProtection: env === 'production',
    removalPolicy: retain,
    timeToLiveAttribute: 'expiresAt',
    stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
    ...(index ? {
      globalSecondaryIndexes: [{
        indexName: 'gsi1',
        partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
        sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.STRING },
        projectionType: dynamodb.ProjectionType.INCLUDE,
        nonKeyAttributes: ['dashboardId', 'role']
      }]
    } : {})
  });

  const parameter = (stack: Stack, name: string, value: string) => new ssm.StringParameter(stack, 'Param-' + name.replace(/[^A-Za-z0-9]/g, '-'), {
    parameterName: '/' + prefix + '/' + name, stringValue: value
  });
  const lookup = (stack: Stack, name: string) => ssm.StringParameter.valueForStringParameter(stack, '/' + prefix + '/' + name);

  const functionArn = (stack: Stack, name: string) =>
    'arn:aws:lambda:' + stack.region + ':' + stack.account + ':function:' + prefix + '-' + name;

  function createFunction(stack: Stack, name: string, handler: string, key: kms.IKey, environment: Record<string, string>) {
    const role = new iam.Role(stack, name + '-role', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    const logGroup = new logs.LogGroup(stack, name + '-logs', {
      logGroupName: '/aws/milestr/' + env + '/' + name,
      retention: logs.RetentionDays.ONE_MONTH,
      encryptionKey: key,
      removalPolicy: retain
    });
    logGroup.grantWrite(role);
    const fn = new lambda.Function(stack, name, {
      functionName: prefix + '-' + name,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'lambda.' + handler,
      code: lambda.Code.fromAsset(options.assetDirectory),
      role,
      timeout: Duration.seconds(20),
      memorySize: 512,
      environment,
      logGroup
    });
    const version = fn.currentVersion;
    const live = new lambda.Alias(stack, name + '-live', { aliasName: 'live', version });
    new cloudwatch.Alarm(stack, name + '-errors', {
      metric: fn.metricErrors(), threshold: 1, evaluationPeriods: 1,
      alarmDescription: 'Errors from ' + prefix + '-' + name
    });
    return { fn, role, version, live };
  }

  function api(stack: Stack, name: string, target: lambda.IFunction, key: kms.IKey) {
    const httpApi = new apigw.HttpApi(stack, name + '-api', {
      apiName: prefix + '-' + name,
      defaultIntegration: new integrations.HttpLambdaIntegration(name + '-integration', target)
    });
    const stage = httpApi.defaultStage!.node.defaultChild as apigw.CfnStage;
    stage.defaultRouteSettings = { throttlingBurstLimit: 100, throttlingRateLimit: 50 };
    const accessLogs = new logs.LogGroup(stack, name + '-api-logs', {
      logGroupName: '/aws/milestr/' + env + '/' + name + '-api',
      retention: logs.RetentionDays.ONE_MONTH,
      encryptionKey: key,
      removalPolicy: retain
    });
    stage.accessLogSettings = {
      destinationArn: accessLogs.logGroupArn,
      format: JSON.stringify({
        requestId: '$context.requestId', routeKey: '$context.routeKey',
        status: '$context.status', responseLength: '$context.responseLength'
      })
    };
    // apiEndpoint is an unresolved token at synth time, so strip the scheme with CloudFormation intrinsics.
    parameter(stack, name + '-api-domain', Fn.select(1, Fn.split('://', httpApi.apiEndpoint)));
    return httpApi;
  }

  // Shared edge parameters are created after the APIs; each service publishes its own endpoint.
  const authStack = make('auth');
  const authKms = importKey(authStack, authKey);
  const authTable = table(authStack, 'AuthTable', 'auth', authKms);
  parameter(authStack, 'auth-table', authTable.tableName);

  const googleSecretArn = options.googleSecretArn ?? (app.node.tryGetContext('googleSecretArn') as string | undefined);
  const googleSecret: secrets.ISecret = googleSecretArn
    ? secrets.Secret.fromSecretCompleteArn(authStack, 'GoogleSecret', googleSecretArn)
    : new secrets.Secret(authStack, 'GoogleSecret', {
        secretName: prefix + '/google-oauth',
        encryptionKey: authKms,
        description: 'Google OAuth client secret; populate outside the repository',
        removalPolicy: retain
      });
  const googleClientId = options.googleClientId ?? (app.node.tryGetContext('googleClientId') as string | undefined);
  const userPool = new cognito.UserPool(authStack, 'Users', {
    userPoolName: prefix + '-users',
    selfSignUpEnabled: false,
    signInAliases: { email: true },
    removalPolicy: retain
  });
  const cognitoDomain = new cognito.UserPoolDomain(authStack, 'Domain', {
    userPool,
    cognitoDomain: { domainPrefix: prefix + '-' + authStack.account }
  });
  let googleProvider: cognito.UserPoolIdentityProviderGoogle | undefined;
  if (googleClientId) {
    googleProvider = new cognito.UserPoolIdentityProviderGoogle(authStack, 'Google', {
      userPool,
      clientId: googleClientId,
      clientSecretValue: googleSecret.secretValue,
      scopes: ['openid', 'email', 'profile'],
      attributeMapping: {
        email: cognito.ProviderAttribute.GOOGLE_EMAIL,
        emailVerified: cognito.ProviderAttribute.GOOGLE_EMAIL_VERIFIED,
        fullname: cognito.ProviderAttribute.GOOGLE_NAME
      }
    });
  }

  const appDomainName = options.appDomainName ?? contextString(app, 'appDomainName');
  const appCertificateArn = options.appCertificateArn ?? contextString(app, 'appCertificateArn');
  const viewDomainName = options.viewDomainName ?? contextString(app, 'viewDomainName');
  const viewCertificateArn = options.viewCertificateArn ?? contextString(app, 'viewCertificateArn');
  const demoDomainName = options.demoDomainName ?? contextString(app, 'demoDomainName');
  const demoCertificateArn = options.demoCertificateArn ?? contextString(app, 'demoCertificateArn');
  // An explicit appOrigin wins. Otherwise a configured app domain becomes the public origin
  // used by Cognito callbacks, OAuth metadata, and the Lambda MILESTR_APP_ORIGIN setting.
  const appOrigin = options.appOrigin ?? contextString(app, 'appOrigin')
    ?? (appDomainName ? 'https://' + appDomainName : 'https://app.example.invalid');
  const client = new cognito.UserPoolClient(authStack, 'WebClient', {
    userPool,
    generateSecret: false,
    oAuth: {
      flows: { authorizationCodeGrant: true },
      scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
      callbackUrls: [appOrigin + '/auth/google/callback']
    },
    supportedIdentityProviders: googleProvider
      ? [cognito.UserPoolClientIdentityProvider.GOOGLE]
      : [cognito.UserPoolClientIdentityProvider.COGNITO],
    preventUserExistenceErrors: true
  });
  if (googleProvider) client.node.addDependency(googleProvider);

  const authFn = createFunction(authStack, 'auth', 'auth', authKms, {
    MILESTR_AUTH_TABLE: authTable.tableName,
    MILESTR_APP_ORIGIN: appOrigin,
    MILESTR_COGNITO_ISSUER: 'https://cognito-idp.' + authStack.region + '.amazonaws.com/' + userPool.userPoolId,
    MILESTR_COGNITO_DOMAIN: cognitoDomain.baseUrl(),
    MILESTR_COGNITO_CLIENT_ID: client.userPoolClientId,
    MILESTR_ALLOWED_EMAILS: JSON.stringify(options.allowedEmails ?? []),
    MILESTR_DASHBOARDS_FUNCTION: functionArn(authStack, 'dashboards')
  });
  authTable.grantReadWriteData(authFn.role);
  authFn.role.addToPolicy(new iam.PolicyStatement({
    actions: ['lambda:InvokeFunction'],
    resources: [functionArn(authStack, 'dashboards') + ':from-auth']
  }));
  const authApi = api(authStack, 'auth', authFn.live, authKms);

  const dashStack = make('dashboards');
  const dataKms = importKey(dashStack, dataKey);
  const dashAuthKms = importKey(dashStack, authKey);
  const dashTable = table(dashStack, 'DashboardsTable', 'dashboards', dataKms, true);
  const historyTable = table(dashStack, 'HistoryTable', 'dashboard-history', dataKms);
  const documents = bucket(dashStack, 'Documents', dataKms);
  const backupBucketName = lookup(dashStack, 'backup-bucket');
  const backupKmsForDash = importKey(dashStack, backupKey);
  // S3 replication role lives alongside Documents so backups can deploy first without reading documents-bucket.
  const replicationRole = new iam.Role(dashStack, 'DocumentReplicationRole', {
    assumedBy: new iam.ServicePrincipal('s3.amazonaws.com')
  });
  replicationRole.addToPolicy(new iam.PolicyStatement({
    actions: ['s3:GetReplicationConfiguration', 's3:ListBucket'],
    resources: [documents.bucketArn]
  }));
  replicationRole.addToPolicy(new iam.PolicyStatement({
    actions: ['s3:GetObjectVersionForReplication', 's3:GetObjectVersionAcl', 's3:GetObjectVersionTagging'],
    resources: [documents.arnForObjects('dashboards/*')]
  }));
  replicationRole.addToPolicy(new iam.PolicyStatement({
    actions: ['s3:ReplicateObject', 's3:ReplicateDelete', 's3:ReplicateTags'],
    resources: ['arn:aws:s3:::' + backupBucketName + '/dashboards/*']
  }));
  dataKms.grantDecrypt(replicationRole);
  backupKmsForDash.grantEncrypt(replicationRole);

  const cfnDocuments = documents.node.defaultChild as s3.CfnBucket;
  cfnDocuments.replicationConfiguration = {
    role: replicationRole.roleArn,
    rules: [
      {
        id: 'replicate-dashboard-documents-to-dr',
        status: 'Enabled',
        priority: 1,
        filter: { prefix: 'dashboards/' },
        deleteMarkerReplication: { status: 'Disabled' },
        sourceSelectionCriteria: {
          sseKmsEncryptedObjects: { status: 'Enabled' }
        },
        destination: {
          bucket: 'arn:aws:s3:::' + backupBucketName,
          encryptionConfiguration: {
            replicaKmsKeyId: backupKmsForDash.keyArn
          }
        }
      }
    ]
  };
  parameter(dashStack, 'dashboards-table', dashTable.tableName);
  parameter(dashStack, 'history-table', historyTable.tableName);
  parameter(dashStack, 'documents-bucket', documents.bucketName);

  const dashEnv = {
    MILESTR_AUTH_TABLE: prefix + '-auth',
    MILESTR_DASHBOARDS_TABLE: dashTable.tableName,
    MILESTR_HISTORY_TABLE: historyTable.tableName,
    MILESTR_DOCUMENTS_BUCKET: documents.bucketName,
    MILESTR_APP_ORIGIN: appOrigin,
    MILESTR_AUTH_FUNCTION: functionArn(dashStack, 'auth')
  };
  const dashFn = createFunction(dashStack, 'dashboards', 'dashboards', dataKms, dashEnv);
  dashTable.grantReadWriteData(dashFn.role);
  dashFn.role.addToPolicy(new iam.PolicyStatement({
    actions: ['dynamodb:Query'],
    resources: [dashTable.tableArn + '/index/gsi1']
  }));
  historyTable.grantReadWriteData(dashFn.role);
  documents.grantRead(dashFn.role, 'dashboards/*');
  documents.grantPut(dashFn.role, 'dashboards/*');
  const authTableArn = 'arn:aws:dynamodb:' + dashStack.region + ':' + dashStack.account + ':table/' + prefix + '-auth';
  dashFn.role.addToPolicy(new iam.PolicyStatement({
    actions: ['dynamodb:ConditionCheckItem'], resources: [authTableArn]
  }));
  dashAuthKms.grantDecrypt(dashFn.role);
  dashFn.role.addToPolicy(new iam.PolicyStatement({
    actions: ['lambda:InvokeFunction'], resources: [functionArn(dashStack, 'auth') + ':from-dashboards']
  }));
  const dashApi = api(dashStack, 'dashboards', dashFn.live, dataKms);

  const cleanupQueue = new sqs.Queue(dashStack, 'CleanupDeadLetters', {
    encryption: sqs.QueueEncryption.KMS, encryptionMasterKey: dataKms,
    retentionPeriod: Duration.days(14)
  });
  const cleanupFn = createFunction(dashStack, 'dashboard-cleanup', 'cleanup', dataKms, {
    MILESTR_DASHBOARDS_TABLE: dashTable.tableName,
    MILESTR_HISTORY_TABLE: historyTable.tableName,
    MILESTR_DOCUMENTS_BUCKET: documents.bucketName,
    MILESTR_APP_ORIGIN: appOrigin
  });
  dashTable.grantReadWriteData(cleanupFn.role);
  historyTable.grantReadWriteData(cleanupFn.role);
  documents.grantDelete(cleanupFn.role, 'dashboards/*');
  cleanupFn.fn.configureAsyncInvoke({ onFailure: new destinations.SqsDestination(cleanupQueue) });
  new events.Rule(dashStack, 'DailyCleanup', {
    schedule: events.Schedule.rate(Duration.days(1)),
    targets: [new targets.LambdaFunction(cleanupFn.live)]
  });
  new cloudwatch.Alarm(dashStack, 'CleanupFailures', {
    metric: cleanupQueue.metricApproximateNumberOfMessagesVisible(),
    threshold: 1, evaluationPeriods: 1
  });

  const mcpStack = make('mcp');
  const mcpFn = createFunction(mcpStack, 'mcp', 'mcp', importKey(mcpStack, dataKey), {
    MILESTR_APP_ORIGIN: appOrigin,
    MILESTR_AUTH_FUNCTION: functionArn(mcpStack, 'auth'),
    MILESTR_DASHBOARDS_FUNCTION: functionArn(mcpStack, 'dashboards')
  });
  mcpFn.role.addToPolicy(new iam.PolicyStatement({
    actions: ['lambda:InvokeFunction'],
    resources: [functionArn(mcpStack, 'auth') + ':from-mcp', functionArn(mcpStack, 'dashboards') + ':from-mcp']
  }));
  const mcpApi = api(mcpStack, 'mcp', mcpFn.live, importKey(mcpStack, authKey));

  const renderStack = make('rendering');
  const renderFn = createFunction(renderStack, 'rendering', 'rendering', importKey(renderStack, dataKey), {
    MILESTR_APP_ORIGIN: appOrigin,
    MILESTR_DASHBOARDS_FUNCTION: functionArn(renderStack, 'dashboards')
  });
  renderFn.role.addToPolicy(new iam.PolicyStatement({
    actions: ['lambda:InvokeFunction'],
    resources: [functionArn(renderStack, 'dashboards') + ':from-rendering']
  }));
  const renderApi = api(renderStack, 'rendering', renderFn.live, importKey(renderStack, dataKey));

  const internalCallers: Record<Service, Service[]> = {
    auth: ['dashboards', 'mcp', 'rendering'],
    dashboards: ['auth', 'mcp', 'rendering'],
    mcp: [],
    rendering: []
  };
  const functions = { auth: authFn, dashboards: dashFn, mcp: mcpFn, rendering: renderFn };
  for (const target of Object.keys(internalCallers) as Service[]) {
    const stack = stacks[target]!;
    for (const caller of internalCallers[target]) {
      new lambda.Alias(stack, target + '-from-' + caller, {
        aliasName: 'from-' + caller,
        version: functions[target].version
      });
    }
  }

  const staticStack = make('static');
  const web = new s3.Bucket(staticStack, 'Web', {
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    versioned: true,
    encryption: s3.BucketEncryption.S3_MANAGED,
    removalPolicy: retain,
    autoDeleteObjects: false
  });
  parameter(staticStack, 'web-bucket', web.bucketName);

  const edge = make('edge');
  const dynamic = (name: string, api: apigw.HttpApi): cloudfront.BehaviorOptions => ({
    origin: new origins.HttpOrigin(lookup(edge, name + '-api-domain'), {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY
    }),
    viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
    allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
    cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
    originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER
  });

  const webOrigin = origins.S3BucketOrigin.withOriginAccessControl(
    s3.Bucket.fromBucketName(edge, 'WebBucket', lookup(edge, 'web-bucket'))
  );
  const appDistribution = new cloudfront.Distribution(edge, 'AppDistribution', {
    defaultBehavior: {
      origin: webOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED
    },
    defaultRootObject: 'index.html',
    ...customDomain(edge, 'App', appDomainName, appCertificateArn),
    additionalBehaviors: {
      '/auth/*': dynamic('auth', authApi),
      '/oauth/*': dynamic('auth', authApi),
      '/.well-known/*': dynamic('auth', authApi),
      '/api/v1/me': dynamic('auth', authApi),
      '/api/v1/me/*': dynamic('auth', authApi),
      '/api/v1/agents': dynamic('auth', authApi),
      '/api/v1/agents/*': dynamic('auth', authApi),
      '/api/v1/sessions': dynamic('auth', authApi),
      '/api/v1/sessions/*': dynamic('auth', authApi),
      '/api/*': dynamic('dashboards', dashApi),
      '/mcp': dynamic('mcp', mcpApi)
    }
  });
  const viewDistribution = new cloudfront.Distribution(edge, 'ViewDistribution', {
    defaultBehavior: dynamic('rendering', renderApi),
    ...customDomain(edge, 'View', viewDomainName, viewCertificateArn)
  });

  // Imported buckets do not receive bucket policies automatically; create the edge
  // permissions in a dedicated policy stack after the distribution exists.
  const edgePermissions = make('edge-permissions');
  new s3.CfnBucketPolicy(edgePermissions, 'WebPolicy', {
    bucket: lookup(edgePermissions, 'web-bucket'),
    policyDocument: {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow', Principal: { Service: 'cloudfront.amazonaws.com' },
          Action: 's3:GetObject',
          Resource: 'arn:aws:s3:::' + lookup(edgePermissions, 'web-bucket') + '/*',
          Condition: { StringEquals: { 'AWS:SourceArn': 'arn:aws:cloudfront::' + edgePermissions.account + ':distribution/' + appDistribution.distributionId } }
        },
        {
          Effect: 'Deny', Principal: '*', Action: 's3:*',
          Resource: [
            'arn:aws:s3:::' + lookup(edgePermissions, 'web-bucket'),
            'arn:aws:s3:::' + lookup(edgePermissions, 'web-bucket') + '/*'
          ],
          Condition: { Bool: { 'aws:SecureTransport': 'false' } }
        }
      ]
    }
  });

  const demo = make('demo');
  const demoBucket = bucket(demo, 'DemoBucket');
  const rewrite = new cloudfront.Function(demo, 'RewriteRoot', {
    code: cloudfront.FunctionCode.fromInline(
      "function handler(event) { var r = event.request; if (r.uri === '/') { r.uri = '/index.html'; } return r; }"
    ),
    runtime: cloudfront.FunctionRuntime.JS_2_0
  });
  const demoDistribution = new cloudfront.Distribution(demo, 'DemoDistribution', {
    defaultRootObject: 'index.html',
    ...customDomain(demo, 'Demo', demoDomainName, demoCertificateArn),
    defaultBehavior: {
      origin: origins.S3BucketOrigin.withOriginAccessControl(demoBucket),
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      functionAssociations: [{ function: rewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }]
    }
  });
  const demoRole = new iam.Role(demo, 'DemoDeployRole', {
    assumedBy: new iam.AccountPrincipal(demo.account),
    description: 'Assumable role for publishing only the Milestr demo'
  });
  demoBucket.grantPut(demoRole);
  demoRole.addToPolicy(new iam.PolicyStatement({
    actions: ['cloudfront:CreateInvalidation'],
    resources: ['arn:aws:cloudfront::' + demo.account + ':distribution/' + demoDistribution.distributionId]
  }));
  parameter(demo, 'demo-bucket', demoBucket.bucketName);

  const backups = make('backups');
  const backupKms = importKey(backups, backupKey);
  const backupAuthKms = importKey(backups, authKey);
  const backupDataKms = importKey(backups, dataKey);
  const backupBucket = bucket(backups, 'BackupBucket', backupKms);
  backupBucket.addLifecycleRule({ expiration: Duration.days(30), noncurrentVersionExpiration: Duration.days(30) });

  // Deletion ledger retained longer than the 30-day backup window so restores never resurrect deleted accounts.
  const deletionLedger = bucket(backups, 'DeletionLedgerBucket', backupKms);
  deletionLedger.addLifecycleRule({ expiration: Duration.days(365), noncurrentVersionExpiration: Duration.days(365) });

  const backupDlq = new sqs.Queue(backups, 'BackupDeadLetters', {
    encryption: sqs.QueueEncryption.KMS,
    encryptionMasterKey: backupKms,
    retentionPeriod: Duration.days(14)
  });
  new cloudwatch.Alarm(backups, 'BackupFailures', {
    metric: backupDlq.metricApproximateNumberOfMessagesVisible(),
    threshold: 1,
    evaluationPeriods: 1
  });

  const exportRole = new iam.Role(backups, 'ExportRole', { assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com') });
  const exportTables = [
    { id: 'Auth', name: 'auth', minute: 0 },
    { id: 'Dashboards', name: 'dashboards', minute: 15 },
    { id: 'DashboardHistory', name: 'dashboard-history', minute: 30 }
  ] as const;

  for (const t of exportTables) {
    exportRole.addToPolicy(new iam.PolicyStatement({
      actions: ['dynamodb:ExportTableToPointInTime', 'dynamodb:DescribeTable'],
      resources: ['arn:aws:dynamodb:' + backups.region + ':' + backups.account + ':table/' + prefix + '-' + t.name]
    }));
  }
  exportRole.addToPolicy(new iam.PolicyStatement({
    actions: ['s3:PutObject', 's3:AbortMultipartUpload'],
    resources: [backupBucket.arnForObjects('dynamodb/*')]
  }));
  backupKms.grantEncrypt(exportRole);
  backupAuthKms.grantDecrypt(exportRole);
  backupDataKms.grantDecrypt(exportRole);
  backupDlq.grantSendMessages(exportRole);

  const scheduleGroup = new scheduler.CfnScheduleGroup(backups, 'BackupScheduleGroup', {
    name: prefix + '-backups'
  });

  for (const t of exportTables) {
    const schedule = new scheduler.CfnSchedule(backups, 'DailyExport' + t.id, {
      name: prefix + '-daily-export-' + t.name,
      groupName: scheduleGroup.name,
      description: 'Daily encrypted DynamoDB point-in-time export for ' + prefix + '-' + t.name,
      scheduleExpression: 'cron(' + t.minute + ' 3 * * ? *)',
      scheduleExpressionTimezone: 'UTC',
      flexibleTimeWindow: { mode: 'FLEXIBLE', maximumWindowInMinutes: 15 },
      state: 'ENABLED',
      target: {
        arn: 'arn:aws:scheduler:::aws-sdk:dynamodb:exportTableToPointInTime',
        roleArn: exportRole.roleArn,
        deadLetterConfig: { arn: backupDlq.queueArn },
        retryPolicy: { maximumRetryAttempts: 3, maximumEventAgeInSeconds: 3600 },
        input: JSON.stringify({
          TableArn: 'arn:aws:dynamodb:' + backups.region + ':' + backups.account + ':table/' + prefix + '-' + t.name,
          S3Bucket: backupBucket.bucketName,
          S3Prefix: 'dynamodb/' + t.name,
          S3SseAlgorithm: 'KMS',
          S3SseKmsKeyId: backupKms.keyArn,
          ExportFormat: 'DYNAMODB_JSON'
        })
      }
    });
    schedule.addResourceDependency(scheduleGroup);
  }

  parameter(backups, 'backup-bucket', backupBucket.bucketName);
  parameter(backups, 'deletion-ledger-bucket', deletionLedger.bucketName);

  // Explicit cross-stack deploy order matching SSM parameter reads so a fresh account deploys in a single pass.
  dashStack.addStackDependency(backups);
  edge.addStackDependency(staticStack);
  edge.addStackDependency(authStack);
  edge.addStackDependency(dashStack);
  edge.addStackDependency(mcpStack);
  edge.addStackDependency(renderStack);
  edgePermissions.addStackDependency(staticStack);

  new CfnOutput(edge, 'AppUrl', { value: 'https://' + appDistribution.distributionDomainName });
  new CfnOutput(edge, 'ViewUrl', { value: 'https://' + viewDistribution.distributionDomainName });
  new CfnOutput(demo, 'DemoUrl', { value: 'https://' + demoDistribution.distributionDomainName });
  if (appDomainName) new CfnOutput(edge, 'AppCustomDomain', { value: 'https://' + appDomainName });
  if (viewDomainName) new CfnOutput(edge, 'ViewCustomDomain', { value: 'https://' + viewDomainName });
  if (demoDomainName) new CfnOutput(demo, 'DemoCustomDomain', { value: 'https://' + demoDomainName });
  new CfnOutput(staticStack, 'WebBucketName', {
    value: web.bucketName,
    description: 'Upload web/index.html to this bucket as index.html so AppDistribution GET / returns 200'
  });

  if (!fs.existsSync(options.assetDirectory)) throw new Error('Missing Lambda asset directory: ' + path.resolve(options.assetDirectory));
  return stacks;
}
