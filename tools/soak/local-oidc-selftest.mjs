#!/usr/bin/env node
// Local runner-internal synthetic OIDC/redeem self-test (Miniflare + RS256 mock JWKS). No GHA secrets.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const source = process.env.APC_SOURCE && resolve(process.env.APC_SOURCE);
if (!source) {
  console.log('local-oidc-selftest: skip APC_SOURCE unset');
  process.exit(0);
}
const tests = [
  'tools/test/soak-run-docker-probes.test.mjs',
  'tools/test/soak-synthetic-redeem.test.mjs',
  'tools/test/adversarial-r7.test.mjs',
  'tools/test/adversarial-r7-e2e.test.mjs',
  'tools/test/adversarial-r6.test.mjs'
];
const child = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...tests], {
  cwd: root, env: { ...process.env, APC_SOURCE: source }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
});
if (child.stdout) process.stdout.write(child.stdout);
if (child.stderr) process.stderr.write(child.stderr);
process.exit(child.status ?? 1);