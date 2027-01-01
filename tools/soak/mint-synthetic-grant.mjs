// Mint one hub test grant for synthetic soak (prepare job only; never log token or payload).
import { appendFileSync } from 'node:fs';
import { mintTestGrant } from '../ledger.mjs';
import { digest, payload, repositoryId } from './synthetic-payload.mjs';

const hubUrl = process.env.APC_HUB_URL?.replace(/\/$/, '');
if (!hubUrl?.startsWith('https://')) {
  console.log('apc-soak: mint_skip=config');
  process.exit(0);
}
let config;
try { config = JSON.parse(process.env.APC_CONFIG ?? ''); } catch { console.log('apc-soak: mint_fail=config_invalid'); process.exit(1); }
const token = process.env.APC_TOKEN;
if (!token || token.length < 16) { console.log('apc-soak: mint_fail=no_token'); process.exit(1); }
const env = { GITHUB_REPOSITORY_ID: repositoryId };
try {
  const ref = await mintTestGrant(fetch, { url: hubUrl, ...config }, {
    digest, payload, env, authHeader: `Bearer ${token}`
  });
  console.log('apc-soak: grant_minted');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `digest=${digest}\ntest_ref=${ref}\n`);
} catch (error) {
  console.log(`apc-soak: mint_fail=${error?.code ?? 'error'}`);
  process.exit(1);
}