import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildSync } from 'esbuild';

export function bundleLambda(): string {
  const root = path.resolve(__dirname, '..');
  const out = path.join(root, 'infra', 'lambda-bundle');
  fs.mkdirSync(out, { recursive: true });
  buildSync({
    entryPoints: [path.join(root, 'src', 'cloud', 'lambda.ts')],
    outfile: path.join(out, 'lambda.js'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    logLevel: 'silent'
  });
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: 'milestr-cloud', version: pkg.version }));
  return out;
}
