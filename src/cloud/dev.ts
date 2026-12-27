import path from 'node:path';
import { createLocalPlatform, startLocalServers } from './local';

async function main(): Promise<void> {
  const directory = path.resolve(process.env.MILESTR_LOCAL_CLOUD_DIR || '.milestr-local-cloud');
  const platform = createLocalPlatform({ directory });
  const servers = await startLocalServers(platform, {
    app: Number(process.env.MILESTR_LOCAL_APP_PORT || 8787),
    view: Number(process.env.MILESTR_LOCAL_VIEW_PORT || 8788)
  });
  console.log('Milestr local backend: ' + servers.appOrigin);
  console.log('Private dashboard view: ' + servers.viewOrigin);
  console.log('Local data: ' + directory);
  const stop = () => { void servers.close().then(() => process.exit(0)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
