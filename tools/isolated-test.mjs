// Runs submitted tests in a minimal OS environment (contract §2.3). Invoked only from the trusted test job wrapper.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTests } from './publish.mjs';

const dir = process.argv[2];
if (!dir) process.exit(2);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
if (!manifest?.digest || !manifest?.payload) process.exit(2);
for (const key of ['APC_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL']) {
  if (process.env[key]) {
    if (process.env.APC_SOAK_DIAG === '1') console.error('isolated_fail:env_token');
    process.exit(3);
  }
}
for (const [path, content] of Object.entries(JSON.parse(Buffer.from(manifest.baseFiles, 'base64')))) {
  writeFileSync(join(dir, path), content);
}
try {
  runTests({ dir, payload: manifest.payload });
  process.exit(0);
} catch (error) {
  if (process.env.APC_SOAK_DIAG === '1') console.error(`isolated_fail:${error?.code ?? 'unknown'}`);
  process.exit(1);
}