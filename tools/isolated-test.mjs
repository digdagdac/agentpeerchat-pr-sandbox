// Runs submitted tests in a minimal OS environment (contract §2.3). Invoked only from test-run.
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTests } from './publish.mjs';

const dir = process.argv[2];
if (!dir) process.exit(2);
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
if (!manifest?.digest || !manifest?.payload) process.exit(2);
for (const key of ['APC_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL']) {
  if (process.env[key]) process.exit(3);
}
for (const [path, content] of Object.entries(JSON.parse(Buffer.from(manifest.baseFiles, 'base64')))) {
  writeFileSync(join(dir, path), content);
}
runTests({ dir, payload: manifest.payload });
unlinkSync(join(dir, 'manifest.json'));
process.exit(0);