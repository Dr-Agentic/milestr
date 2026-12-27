import { AuthService } from './auth';
import { DashboardService } from './dashboards';
import { RemoteMcpService, RenderingService } from './remote';
import { AwsDynamoStore, AwsLambdaBus, AwsObjectStore, awsTableNames, lambdaHandler } from './aws';
import type { ServiceName } from './common';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error('Missing environment variable: ' + name);
  return value;
}

function bus(): AwsLambdaBus {
  const functions: Partial<Record<ServiceName, string>> = {};
  if (process.env.MILESTR_AUTH_FUNCTION) functions.auth = process.env.MILESTR_AUTH_FUNCTION;
  if (process.env.MILESTR_DASHBOARDS_FUNCTION) functions.dashboards = process.env.MILESTR_DASHBOARDS_FUNCTION;
  return new AwsLambdaBus(functions);
}

function dashboardService(): DashboardService {
  return new DashboardService({
    db: new AwsDynamoStore(awsTableNames()),
    objects: new AwsObjectStore(required('MILESTR_DOCUMENTS_BUCKET')),
    bus: bus(),
    appOrigin: required('MILESTR_APP_ORIGIN')
  });
}

export const auth = lambdaHandler(() => {
  const issuer = required('MILESTR_COGNITO_ISSUER');
  const domain = required('MILESTR_COGNITO_DOMAIN');
  const appOrigin = required('MILESTR_APP_ORIGIN');
  return new AuthService({
    db: new AwsDynamoStore(awsTableNames()),
    bus: bus(),
    appOrigin,
    allowedEmails: JSON.parse(required('MILESTR_ALLOWED_EMAILS')) as string[],
    oidc: {
      issuer,
      authorizationEndpoint: domain + '/oauth2/authorize',
      tokenEndpoint: domain + '/oauth2/token',
      clientId: required('MILESTR_COGNITO_CLIENT_ID'),
      redirectUri: appOrigin + '/auth/google/callback',
      keys: async () => {
        const response = await fetch(issuer + '/.well-known/jwks.json', { signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error('Could not load identity provider keys');
        return (await response.json() as { keys: any[] }).keys;
      }
    }
  });
});

export const dashboards = lambdaHandler(() => dashboardService());
export const mcp = lambdaHandler(() => new RemoteMcpService({ bus: bus(), appOrigin: required('MILESTR_APP_ORIGIN') }));
export const rendering = lambdaHandler(() => new RenderingService({ bus: bus(), appOrigin: required('MILESTR_APP_ORIGIN') }));

export async function cleanup(): Promise<unknown> {
  return dashboardService().cleanup();
}
