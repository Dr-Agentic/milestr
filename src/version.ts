import fs from 'node:fs';
import path from 'node:path';

interface PackageMetadata {
  version: string;
}

function readPackageVersion(): string {
  // Bundled Lambda code places package.json beside the bundle.
  const adjacent = path.resolve(__dirname, 'package.json');
  const packagePath = fs.existsSync(adjacent) ? adjacent : path.resolve(__dirname, '..', 'package.json');
  const packageMetadata = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as PackageMetadata;
  return packageMetadata.version;
}

export const MILESTR_VERSION = readPackageVersion();
