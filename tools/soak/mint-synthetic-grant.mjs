// Mint one hub test grant for synthetic soak (prepare job only; never log token or payload).
import { appendFileSync } from 'node:fs';
import { mintTestGrant } from '../ledger.mjs';
import { digest, payload, repositoryId } from './synthetic-payload.mjs';

let config;
try { config = JSON.parse(process.env.APC_CONFIG ?? ''); } catch { console.log('apc-soak: mint_fail=config_invalid'); process.exit(1); }
const hubUrl = (process.env.APC_HUB_URL || config?.url)?.replace(/\/$/, '');
if (!hubUrl?.startsWith('https://')) {
  console.log('apc-soak: mint_skip=config');
  process.exit(0);
}
const token = process.env.APC_TOKEN;
if (!token || token.length < 16) { console.log('apc-soak: mint_fail=no_token'); process.exit(1); }

const runId = process.env.GITHUB_RUN_ID;
const baseSha = process.env.GITHUB_SHA;
const taskId = process.env.APC_SOAK_TASK_ID || config?.soak_task_id;
const submissionId = process.env.APC_SOAK_SUBMISSION_ID || config?.soak_submission_id;
if (!taskId || !submissionId || typeof baseSha !== 'string' || !/^[0-9a-f]{40}$/.test(baseSha) || !runId) {
  console.log('apc-soak: mint_skip=missing_binding');
  process.exit(0);
}

const env = { GITHUB_REPOSITORY_ID: repositoryId, GITHUB_RUN_ID: String(runId) };
try {
  const ref = await mintTestGrant(fetch, { url: hubUrl, ...config }, {
    digest, payload, env, authHeader: `Bearer ${token}`,
    task_id: taskId, submission_id: submissionId, base_sha: baseSha, bound_run_id: String(runId)
  });
  console.log('apc-soak: grant_minted');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `digest=${digest}\ntest_ref=${ref}\n`);
} catch (error) {
  console.log(`apc-soak: mint_fail=${error?.code ?? 'error'}`);
  process.exit(1);
}