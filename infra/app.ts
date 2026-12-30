import { App } from 'aws-cdk-lib';
import { buildInfrastructure } from './stacks';
import { bundleLambda } from './bundle';

const app = new App({ outdir: process.env.CDK_OUTDIR || 'cdk.out' });
const environment = (app.node.tryGetContext('environment') ?? 'staging') as 'staging' | 'production';
if (environment !== 'staging' && environment !== 'production') throw new Error('environment must be staging or production');
const contextString = (key: string): string | undefined => {
  const value = app.node.tryGetContext(key);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
};
const appOrigin = contextString('appOrigin');
const optional = (key: 'appDomainName' | 'appCertificateArn' | 'viewDomainName' | 'viewCertificateArn' | 'demoDomainName' | 'demoCertificateArn') => {
  const value = contextString(key);
  return value ? { [key]: value } : {};
};
buildInfrastructure(app, {
  environment,
  assetDirectory: bundleLambda(),
  ...(appOrigin ? { appOrigin } : {}),
  ...optional('appDomainName'),
  ...optional('appCertificateArn'),
  ...optional('viewDomainName'),
  ...optional('viewCertificateArn'),
  ...optional('demoDomainName'),
  ...optional('demoCertificateArn'),
  allowedEmails: (app.node.tryGetContext('allowedEmails') ?? []) as string[]
});
app.synth();
