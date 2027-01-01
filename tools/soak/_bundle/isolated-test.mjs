// Runs submitted tests in a minimal OS environment (contract §2.3). Invoked only from the trusted test job wrapper.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runTests } from './publish.mjs';

const dir = process.argv[2];
if (!dir) process.exit(2);
if (process.env.APC_SOAK_PROBE_EMPTY_WORK === '1') {
  const { readdirSync } = await import('node:fs');
  const leftover = readdirSync(dir).filter((name) => name !== '.' && name !== '..');
  if (leftover.length) {
    process.stderr.write('apc-soak-isolated:work_not_empty\n');
    process.exit(1);
  }
  console.log('apc-soak-probe:empty_work');
  process.exit(0);
}
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
if (!manifest?.digest || !manifest?.payload) process.exit(2);
for (const key of ['APC_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL']) {
  if (process.env[key]) process.exit(3);
}
for (const [path, content] of Object.entries(JSON.parse(Buffer.from(manifest.baseFiles, 'base64')))) {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}
try {
  runTests({ dir, payload: manifest.payload });
  process.exit(0);
} catch (err) {
  const code = typeof err?.code === 'string' ? err.code : 'isolated_fail';
  process.stderr.write(`apc-soak-isolated:${code}\n`);
  process.exit(1);
}