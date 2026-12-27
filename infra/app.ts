import { App } from 'aws-cdk-lib';
import { buildInfrastructure } from './stacks';
import { bundleLambda } from './bundle';

const app = new App({ outdir: process.env.CDK_OUTDIR || 'cdk.out' });
const environment = (app.node.tryGetContext('environment') ?? 'staging') as 'staging' | 'production';
if (environment !== 'staging' && environment !== 'production') throw new Error('environment must be staging or production');
const appOrigin = app.node.tryGetContext('appOrigin') as string | undefined;
buildInfrastructure(app, {
  environment,
  assetDirectory: bundleLambda(),
  ...(appOrigin ? { appOrigin } : {}),
  allowedEmails: (app.node.tryGetContext('allowedEmails') ?? []) as string[]
});
app.synth();
