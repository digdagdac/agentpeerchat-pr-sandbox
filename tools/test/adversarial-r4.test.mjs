// Designer B1 / review-4: single-job OIDC consume, no claim-run, isolation probes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { check, testIsolated } from '../publish.mjs';
import { redeemTestGrantOidc } from '../ledger.mjs';
import { dockerOk } from '../isolation.mjs';
import * as f from './fixtures.mjs';

const yml = readFileSync(new URL('../../.github/workflows/apc-publish.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const common = {
  GITHUB_REPOSITORY: f.REPO, GITHUB_REPOSITORY_ID: String(f.REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: f.BASE, GITHUB_RUN_ID: f.GITHUB_RUN_ID,
  APC_TOKEN: f.HUB_TOKEN, APC_CONFIG: JSON.stringify(f.config)
};
const prepEnv = {
  GITHUB_REPOSITORY: f.REPO, GITHUB_REPOSITORY_ID: String(f.REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: f.BASE, GITHUB_RUN_ID: f.GITHUB_RUN_ID,
  APC_HUB_URL: f.config.url, APC_OIDC_JWT: 'stub-oidc-r4'
};

test('ADV_DSN_B1_NO_INTERJOB_SECRET: workflow has no claim secret between jobs', () => {
  const jobsBlock = yml.split('\njobs:\n')[1] ?? '';
  assert.deepEqual([...jobsBlock.matchAll(/^  ([\w-]+):\s*$/gm)].map(m => m[1]), ['check', 'test', 'publish']);
  assert.doesNotMatch(yml, /test_claim_secret|APC_TEST_CLAIM_SECRET|claim-run/i);
  assert.match(yml, /node tools\/publish\.mjs test/);
});

test('ADV_DSN_B1_CLAIM_RUN_DISABLED: claim-run returns gone on mock hub', async () => {
  const hub = f.mockHub();
  const out = await check({ fetch: hub.fetch, env: common, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {} });
  const res = await hub.fetch(`${f.config.url}/api/v1/publisher/test-grants/${out.testRef}/claim-run`, {
    method: 'POST', redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repository_id: String(f.REPO_ID), digest: out.digest })
  });
  assert.equal(res.status, 410);
});

test('ADV_DSN_B1_RESPONSE_LOSS: second OIDC redeem does not re-issue payload', async () => {
  const hub = f.mockHub();
  const out = await check({ fetch: hub.fetch, env: common, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {} });
  const payload = await redeemTestGrantOidc(hub.fetch, f.config.url, {
    ref: out.testRef, digest: out.digest, env: prepEnv, oidcJwt: 'stub-oidc-once'
  });
  assert.ok(payload.length);
  await assert.rejects(
    () => redeemTestGrantOidc(hub.fetch, f.config.url, { ref: out.testRef, digest: out.digest, env: prepEnv, oidcJwt: 'stub-oidc-twice' }),
    err => err.code === 'payload_invalid'
  );
});

test('ADV_DSN_B1_ISOLATION_HOST_READ: submitted test cannot read host files', async () => {
  const hub = f.mockHub();
  const hostFile = join(process.cwd(), 'tools', 'publish.mjs').replaceAll('\\', '/');
  const evilTest = `${f.baseFiles['test/sum.test.mjs']}
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
test('host read', () => readFileSync('${hostFile}'));
`;
  const digest = 'e'.repeat(64);
  const payload = Buffer.from(JSON.stringify({ 'src/sum.mjs': f.baseFiles['src/sum.mjs'], 'test/sum.test.mjs': evilTest })).toString('base64');
  const mint = await hub.fetch(`${f.config.url}/api/v1/publisher/test-grants`, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: `Bearer ${f.HUB_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      repository_id: String(f.REPO_ID), digest, payload,
      task_id: 'tsk_one', submission_id: 'sub_one', base_sha: f.BASE, bound_run_id: '99'
    })
  });
  assert.equal(mint.status, 201);
  const { ref } = await mint.json();
  await assert.rejects(
    () => testIsolated({
      fetch: hub.fetch, dir: process.cwd(), baseFiles: f.baseFiles, now: () => f.NOW,
      env: { ...prepEnv, APC_TEST_REF: ref, APC_DIGEST: digest, GITHUB_RUN_ID: 'r4-iso', APC_TEST_ISOLATION_MODE: 'permission' },
      log: () => {}
    }),
    err => err.code === 'tests_failed'
  );
});

test('ADV_DSN_B1_ISOLATION_FETCH: submitted test cannot use fetch', async () => {
  const hub = f.mockHub();
  const evilTest = `${f.baseFiles['test/sum.test.mjs']}
import { test } from 'node:test';
test('net', async () => fetch('http://127.0.0.1:9/exfil'));
`;
  const digest = 'f'.repeat(64);
  const payload = Buffer.from(JSON.stringify({ 'src/sum.mjs': f.baseFiles['src/sum.mjs'], 'test/sum.test.mjs': evilTest })).toString('base64');
  const mint = await hub.fetch(`${f.config.url}/api/v1/publisher/test-grants`, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: `Bearer ${f.HUB_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      repository_id: String(f.REPO_ID), digest, payload,
      task_id: 'tsk_one', submission_id: 'sub_one', base_sha: f.BASE, bound_run_id: '98'
    })
  });
  const { ref } = await mint.json();
  await assert.rejects(
    () => testIsolated({
      fetch: hub.fetch, dir: process.cwd(), baseFiles: f.baseFiles, now: () => f.NOW,
      env: { ...prepEnv, APC_TEST_REF: ref, APC_DIGEST: digest, GITHUB_RUN_ID: 'r4-net', APC_TEST_ISOLATION_MODE: 'permission' },
      log: () => {}
    }),
    err => err.code === 'tests_failed'
  );
});

test('ADV_DSN_B1_DOCKER_NOTE: Linux docker host availability', () => {
  assert.equal(typeof dockerOk(), 'boolean');
});